import { timingSafeEqual } from "node:crypto";
import { actOnFinding, intelligenceAllowed, readIntelligence, runIntelligence, saveIntelligenceSettings, unreadIntelligenceCount } from "../lib/orin/intelligence.js";
import { confirmMoneyChange } from "../lib/orin/change-tools.js";
import { PERMISSION_CATALOG } from "../lib/orin/permissions.js";
// Sorin — the business assistant (lib/orin/). Separate from api/intake.js so
// nothing in the rest of the app depends on it: if Anthropic is down, the
// budget is spent or Sorin is switched off, only this endpoint says so.
//
// Auth: the same signed browser credential as the rest of the app (team PIN),
// plus the owner PIN for owner intelligence. Permissions are enforced here
// and in lib/orin/tools.js, never by the browser.
import { applyCors, checkPin, checkOwnerPin, deviceIdForCredential } from "../lib/security.js";
import { ensureSchema } from "../lib/db.js";
import { isReadOnlyDeployment } from "../lib/deployment.js";
import { ownerPinSource, verifyOwnerPin } from "../lib/owner-pin.js";
import { effectiveHidden } from "../lib/devices.js";
import { getOrinSettings, saveOrinSettings, orinDisabledByEnvironment, modelChain, may, OPENAI_MODEL_CHOICES } from "../lib/orin/config.js";
import { budgetStatus, usageBreakdown, openAiBudgetStatus, BudgetError } from "../lib/orin/budget.js";
import { askOrin, hasApiKey, apiKeyName } from "../lib/orin/agent.js";
import { listConversations, getMessages, ownsConversation, deleteConversation, purgeOldConversations } from "../lib/orin/store.js";
import { synthesizeSpeech, SpeechError, GEMINI_VOICES, isGeminiVoice } from "../lib/orin/speech.js";
import { geminiConfigured } from "../lib/orin/providers/gemini.js";
import { createLiveToken, runLiveTools, saveLiveTurn, LiveError } from "../lib/orin/live.js";
import { saveNoteFromChat } from "../lib/orin/notes.js";
import { liveSuggestions } from "../lib/orin/suggestions.js";
import { saveExpenseDraft, saveExpenseUpdate } from "../lib/orin/expense-draft.js";
import { getCiSettings, ciAllowed } from "../lib/ci/store.js";

export const maxDuration = 60;

function readBody(req) {
  if (req.body == null) return {};
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return req.body;
}

export default async function handler(req, res) {
  applyCors(req, res);
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method === "GET" && (req.query?.job || new URL(req.url || "/", "http://localhost").searchParams.get("job")) === "intelligence") {
    const expected = process.env.CRON_SECRET ? Buffer.from("Bearer " + process.env.CRON_SECRET) : null;
    const supplied = Buffer.from(String(req.headers.authorization || ""));
    if (!expected || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return res.status(403).json({ ok: false });
    }
    if (isReadOnlyDeployment() || orinDisabledByEnvironment()) return res.status(200).json({ ok: true, skipped: true });
    try {
      await ensureSchema();
      await runIntelligence();
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error("Sorin intelligence scheduled run failed:", err?.message || err);
      return res.status(500).json({ ok: false });
    }
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "POST only" });
  // Previews never reach production data through Sorin.
  if (isReadOnlyDeployment()) return res.status(403).json({ ok: false, error: "Sorin is off on preview deployments." });

  const body = readBody(req);
  const denied = checkPin(req, body.pin);
  if (denied) return res.status(denied.status).json({ ok: false, error: denied.error });
  const deviceId = deviceIdForCredential(body.pin);
  if (!deviceId) return res.status(403).json({ ok: false, error: "Sign in on this device to use Sorin." });

  try {
    await ensureSchema();
    const action = String(body.action || "status");
    const settings = await getOrinSettings();
    const managed = !!(await ownerPinSource());
    const hidden = await effectiveHidden(deviceId, { managed, userAgent: req.headers["user-agent"] });

    // Owner session: the owner PIN on this request. A master device alone grants nothing.
    let role = "employee";
    if (body.ownerPin) {
      const ownerDenied = await checkOwnerPin(req, body.ownerPin, verifyOwnerPin);
      if (ownerDenied) return res.status(ownerDenied.status).json({ ok: false, error: ownerDenied.error, ownerPinRejected: true });
      role = "owner";
    }
    const ciSettings = await getCiSettings();
    const ctx = { role, hidden, deviceId, canSeeMoney: !hidden.includes("invoiceFigures"), allowNotes: settings.allowNotes, allowExpenses: settings.allowExpenses, perms: settings.permissions, ciAllowed: ciAllowed({ role, deviceId }, ciSettings) };
    const ownerOnly = () => (role === "owner" ? null : res.status(403).json({ ok: false, error: "Owner PIN required." }));

    if (action.startsWith("intelligence")) {
      if (!intelligenceAllowed(ctx) || settings.disabledDevices.includes(deviceId)) {
        return res.status(403).json({ ok: false, error: "Sorin Intelligence requires owner access on an unrestricted business device." });
      }
      if (action === "intelligenceStatus") {
        return res.status(200).json({ ok: true, ...(await readIntelligence(settings, String(body.filter || ""))) });
      }
      if (action === "intelligenceSettings") {
        return res.status(200).json({ ok: true, settings: await saveIntelligenceSettings(body.settings, deviceId) });
      }
      if (action === "intelligenceFinding") {
        const key = await actOnFinding(body.key, body.do, deviceId);
        if (!key) return res.status(400).json({ ok: false, error: "Finding or action unavailable." });
        if (body.do === "investigate") {
          if (orinDisabledByEnvironment()) return res.status(403).json({ ok: false, error: "Sorin is disabled in this environment." });
          return res.status(200).json({ ok: true, key, ...(await runIntelligence({ manual: true })) });
        }
        return res.status(200).json({ ok: true, key });
      }
      if (action === "intelligenceRun") {
        if (orinDisabledByEnvironment()) return res.status(403).json({ ok: false, error: "Sorin is disabled in this environment." });
        return res.status(200).json({ ok: true, ...(await runIntelligence({ manual: true })) });
      }
      return res.status(400).json({ ok: false, error: "Unknown intelligence action." });
    }

    // Settings and usage stay reachable when Sorin is switched off, so the owner can turn it back on.
    if (action === "getSettings") {
      if (ownerOnly()) return;
      return res.status(200).json({ ok: true, settings, permissionCatalog: PERMISSION_CATALOG, connected: hasApiKey(settings), keyName: apiKeyName(settings), environmentDisabled: orinDisabledByEnvironment(), voices: GEMINI_VOICES, geminiVoiceReady: geminiConfigured(), models: { fast: modelChain(settings, "fast"), advanced: modelChain(settings, "advanced") },
        openaiChoices: Object.entries(OPENAI_MODEL_CHOICES).map(([id, m]) => ({ id, label: m.label, input: m.input, output: m.output })) });
    }
    if (action === "saveSettings") {
      if (ownerOnly()) return;
      const allowed = ["enabled", "provider", "openaiModels", "monthlyBudgetUsd", "defaultMode", "employeeAdvanced", "models", "geminiModels", "voice", "allowNotes", "allowExpenses", "permissions", "pricing", "limits", "disabledDevices", "retentionDays"];
      const patch = Object.fromEntries(Object.entries(body.settings || {}).filter(([k]) => allowed.includes(k)));
      return res.status(200).json({ ok: true, settings: await saveOrinSettings(patch) });
    }
    if (action === "usage") {
      if (ownerOnly()) return;
      return res.status(200).json({ ok: true, budget: await budgetStatus(settings), openAiBudget: await openAiBudgetStatus(), usage: await usageBreakdown() });
    }

    const switchedOff = orinDisabledByEnvironment() || !settings.enabled || settings.disabledDevices.includes(deviceId);
    // Opening suggestions from live records (no AI call): staff get the day's
    // work, the owner money and decisions. Empty when Sorin is off.
    if (action === "suggestions") {
      if (switchedOff) return res.status(200).json({ ok: true, suggestions: [] });
      try {
        return res.status(200).json({ ok: true, suggestions: await liveSuggestions(ctx, { limit: 4 }) });
      } catch (err) {
        console.warn("Sorin suggestions failed:", err?.message || err);
        return res.status(200).json({ ok: true, suggestions: [] });
      }
    }
    if (action === "status") {
      const allowIntelligence = intelligenceAllowed(ctx) && !settings.disabledDevices.includes(deviceId);
      const [budget, intelligenceUnread] = await Promise.all([
        budgetStatus(settings),
        allowIntelligence ? unreadIntelligenceCount(ctx) : undefined,
      ]);
      purgeOldConversations(settings.retentionDays).catch(() => {});
      return res.status(200).json({
        ok: true,
        enabled: !switchedOff,
        connected: hasApiKey(settings),
        keyName: apiKeyName(settings),
        provider: settings.provider,
        role,
        intelligenceAllowed: allowIntelligence,
        intelligenceUnread,
        ownerPinSet: managed,
        defaultMode: settings.defaultMode,
        advancedAvailable: (role === "owner" || settings.employeeAdvanced) && budget.advancedAllowed,
        allowNotes: settings.allowNotes,
        allowExpenses: settings.allowExpenses,
        // What this session may do (the chat's "Save as note" follows canSaveNote).
        canSaveNote: may(settings.permissions, "repairNotes", role),
        permissions: settings.permissions,
        // Staff see the budget's state, not its figures.
        budget: role === "owner" ? budget : { level: budget.level, message: budget.message, exhausted: budget.exhausted, resetsOn: budget.resetsOn },
        models: { fast: modelChain(settings, "fast")[0], advanced: modelChain(settings, "advanced")[0] },
        voice: {
          engine: settings.voice.engine === "gemini" && geminiConfigured() ? "gemini" : "device",
          name: settings.voice.name,
          live: settings.provider !== "openai" && settings.voice.realtime && geminiConfigured(),
        },
      });
    }
    if (switchedOff) return res.status(200).json({ ok: false, error: "Sorin is switched off. The owner can turn it on in Sorin Settings.", disabled: true });

    if (action === "conversations") {
      return res.status(200).json({ ok: true, conversations: await listConversations({ deviceId, role, query: body.query }) });
    }
    if (action === "conversation") {
      if (!(await ownsConversation(body.id, { deviceId, role }))) return res.status(404).json({ ok: false, error: "Conversation not found." });
      // meta.sent is the exact text sent to the model (context line included) — kept server-side.
      return res.status(200).json({ ok: true, messages: (await getMessages(body.id)).map(({ meta: { sent, ...meta } = {}, ...m }) => ({ ...m, meta })) });
    }
    if (action === "deleteConversation") {
      return res.status(200).json({ ok: await deleteConversation(body.id, { deviceId, role }) });
    }
    if (action === "ask") return streamAnswer(req, res, body, ctx);
    // ---- Live voice: token, tool calls, transcript --------------------------
    if (action === "liveToken") {
      if (settings.provider === "openai") return res.status(200).json({ ok: false, error: "OpenAI uses standard voice mode.", code: "off" });
      if (!settings.voice.realtime) return res.status(200).json({ ok: false, error: "Live voice is switched off in Sorin settings.", code: "off" });
      const page = body.page && typeof body.page === "object"
        ? {
            view: String(body.page.view || "").slice(0, 60), repairId: String(body.page.repairId || "").slice(0, 40) || undefined,
            customer: String(body.page.customer || "").slice(0, 80) || undefined,
            customerPhone: String(body.page.customerPhone || "").slice(0, 30) || undefined,
            customerChannel: String(body.page.customerChannel || "").slice(0, 40) || undefined,
          }
        : null;
      try {
        return res.status(200).json({ ok: true, ...(await createLiveToken({ settings, ctx, page })) });
      } catch (err) {
        if (!(err instanceof LiveError)) throw err;
        return res.status(200).json({ ok: false, error: err.message, code: err.code });
      }
    }
    if (action === "saveNote") {
      if (!may(settings.permissions, "repairNotes", role)) {
        return res.status(200).json({ ok: false, error: settings.permissions.repairNotes === "owner" ? "Only the owner can save repair notes from Sorin (Sorin settings)." : "Saving notes from Sorin is switched off in Sorin settings." });
      }
      const result = await saveNoteFromChat({ repair: body.repair, note: body.note });
      if (result.error) return res.status(200).json({ ok: false, error: result.error });
      return res.status(200).json({ ok: true, ...result });
    }
    if (action === "saveMoneyChange") {
      if (ownerOnly()) return;
      try {
        const record = await confirmMoneyChange(body.draft, ctx);
        return res.status(200).json({ ok: true, record });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message });
      }
    }
    if (action === "saveExpenseUpdate") {
      // The owner's tap on an edit card: same guards as saving a new expense.
      if (ownerOnly()) return;
      if (!may(settings.permissions, "editExpenses", role)) return res.status(200).json({ ok: false, error: "Changing expenses from Sorin is switched off in Sorin settings." });
      if (hidden.includes("accounting")) return res.status(403).json({ ok: false, error: "Accounting isn't available on this device." });
      try {
        const expense = await saveExpenseUpdate(body.draft, settings.permissions);
        return res.status(200).json({ ok: true, expense: { id: expense.id, date: expense.date, category: expense.category, vendor: expense.vendor, amount: expense.amount } });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message || "The expense couldn't be changed." });
      }
    }
    if (action === "saveExpense") {
      // The owner's tap on a draft card: owner PIN, Accounting visible on this device, setting on.
      if (ownerOnly()) return;
      if (!may(settings.permissions, "addExpenses", role)) return res.status(200).json({ ok: false, error: "Adding expenses from Sorin is switched off in Sorin settings." });
      if (hidden.includes("accounting")) return res.status(403).json({ ok: false, error: "Accounting isn't available on this device." });
      try {
        const expense = await saveExpenseDraft(body.draft, settings.permissions);
        return res.status(200).json({ ok: true, expense: { id: expense.id, date: expense.date, category: expense.category, vendor: expense.vendor, amount: expense.amount } });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message || "The expense couldn't be saved." });
      }
    }
    if (action === "liveTool") {
      const results = await runLiveTools({ calls: body.calls, heard: body.heard, lastAnswer: body.lastAnswer, ctx, settings });
      return res.status(200).json({ ok: true, results });
    }
    if (action === "liveSave") {
      const id = await saveLiveTurn({ conversationId: body.conversationId, user: body.user, assistant: body.assistant, model: body.model, ctx });
      return res.status(200).json({ ok: true, conversationId: id });
    }
    if (action === "speak") {
      // A sample in another voice is for the owner's settings preview only.
      const voice = role === "owner" && isGeminiVoice(body.voice) ? body.voice : settings.voice.name;
      try {
        const spoken = await synthesizeSpeech({ text: body.text, voice, models: settings.voice.models });
        return res.status(200).json({ ok: true, ...spoken });
      } catch (err) {
        if (!(err instanceof SpeechError)) throw err;
        return res.status(200).json({ ok: false, error: err.message, code: err.code });
      }
    }
    return res.status(400).json({ ok: false, error: "Unknown action" });
  } catch (err) {
    console.error("Sorin error:", err?.message || err);
    if (!res.headersSent) return res.status(500).json({ ok: false, error: "Sorin hit an error. The rest of the app is unaffected." });
  }
}

// Server-sent events: meta → text deltas / tool notices → done (or error).
async function streamAnswer(req, res, body, ctx) {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.status(200);
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  const send = (event) => { try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* client gone */ } };
  const controller = new AbortController();
  req.on?.("close", () => { if (!res.writableEnded) controller.abort(); });
  const page = body.page && typeof body.page === "object"
    ? {
        view: String(body.page.view || "").slice(0, 60), repairId: String(body.page.repairId || "").slice(0, 40) || undefined, voice: body.page.voice === true || undefined,
        customer: String(body.page.customer || "").slice(0, 80) || undefined,
        customerPhone: String(body.page.customerPhone || "").slice(0, 30) || undefined,
        customerChannel: String(body.page.customerChannel || "").slice(0, 40) || undefined,
      }
    : null;
  try {
    await askOrin({
      question: body.question, conversationId: body.conversationId || "", mode: body.mode,
      ctx, page, emit: send, signal: controller.signal,
    });
  } catch (err) {
    send({ type: "error", message: String(err?.message || err), budget: err instanceof BudgetError ? { exhausted: err.budget?.exhausted, message: err.budget?.message } : undefined });
  }
  res.end();
}

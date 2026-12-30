import { allocationPlan } from "../lib/financial/allocation.js";
import { cashOutcomes, savePlanInput } from "../lib/financial/repair-hub.js";
import { timingSafeEqual } from "node:crypto";
import { actOnFinding, intelligenceAllowed, readIntelligence, runIntelligence, saveIntelligenceSettings, unreadIntelligenceCount } from "../lib/orin/intelligence.js";
import { getInvoiceById } from "../lib/invoices.js";
import { getTicketById, listTicketNotes } from "../lib/tickets.js";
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
import { ensureSchema, sql } from "../lib/db.js";
import { isReadOnlyDeployment } from "../lib/deployment.js";
import { ownerPinSource, verifyOwnerPin, saveOwnerPin } from "../lib/owner-pin.js";
import { effectiveHidden } from "../lib/devices.js";
import { getOrinSettings, saveOrinSettings, orinDisabledByEnvironment, modelChain, may, OPENAI_MODEL_CHOICES } from "../lib/orin/config.js";
import { budgetStatus, usageBreakdown, openAiBudgetStatus, openRouterBudgetStatus, BudgetError } from "../lib/orin/budget.js";
import { askOrin, hasApiKey, apiKeyName } from "../lib/orin/agent.js";
import { listConversations, getMessages, ownsConversation, deleteConversation, purgeOldConversations } from "../lib/orin/store.js";
import { synthesizeSpeech, SpeechError, GEMINI_VOICES, isGeminiVoice } from "../lib/orin/speech.js";
import { geminiConfigured } from "../lib/orin/providers/gemini.js";
import { createLiveToken, runLiveTools, saveLiveTurn, LiveError } from "../lib/orin/live.js";
import { saveNoteFromChat } from "../lib/orin/notes.js";
import { searchMentions, cleanMentions } from "../lib/orin/mentions.js";
import { listSenders } from "../lib/email.js";
import { buildBriefing, listReports, saveReport, deleteReport, sendReport, describeReport, REPORT_KINDS, WEEKDAYS } from "../lib/orin/briefing.js";
import { undoChange } from "../lib/orin/undo.js";
import { liveSuggestions } from "../lib/orin/suggestions.js";
import { saveExpenseDraft, saveExpenseUpdate } from "../lib/orin/expense-draft.js";
import { readPartsPdf, savePartsShipment } from "../lib/orin/parts-pdf.js";
import { getCiSettings, ciAllowed } from "../lib/ci/store.js";
import { gmailStatus, authUrl, completeLink, disconnectGmail, saveGoogleCredentials, clearGoogleCredentials } from "../lib/gmail-link.js";
import { scanSupplierMail, supplierOrders, dismissSupplierOrder } from "../lib/orin/supplier-orders.js";
import { salesForecast, reviewForecast, confirmForecast, deleteConfirmedForecast, listConfirmedForecasts, savedForecastComparisons, saveForecastVintage, todayLocal } from "../lib/orin/forecast.js";
import { predictiveOverview, runPredictiveMaintenance } from "../lib/predictive/monitor.js";
import { auditPredictionAction, dailyRiskSnapshot, savePredictiveSettings } from "../lib/predictive/store.js";
import { cashFlowForecast, financialScenario } from "../lib/predictive/finance.js";
import { inventoryDemandForecast } from "../lib/predictive/restock.js";

const publicBase = (req) => (process.env.PUBLIC_APP_URL || `${req.headers["x-forwarded-proto"] || "https"}://${req.headers.host}`).replace(/\/$/, "");
const page = (title, message) => `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;text-align:center;padding:60px 20px;color:#334"><h1 style="font-size:22px">${title}</h1><p style="max-width:420px;margin:12px auto;line-height:1.5;color:#607086">${message}</p><p><a href="/">Back to the app</a></p></body></html>`;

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
    if (isReadOnlyDeployment()) return res.status(200).json({ ok: true, skipped: true });
    try {
      await ensureSchema();
      const checks=await Promise.allSettled([
        runPredictiveMaintenance(),
        ...(orinDisabledByEnvironment() ? [] : [runIntelligence()]),
      ]);
      const ok=checks.every(check=>check.status==="fulfilled" && !check.value?.failures);
      return res.status(ok?200:500).json({ok});
    } catch (err) {
      console.error("Sorin intelligence scheduled run failed:", err?.message || err);
      return res.status(500).json({ ok: false });
    }
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  // Google sends the owner back here after approving the Gmail link (GET with code + state),
  // and the daily background check (Vercel cron, Bearer CRON_SECRET) runs here too.
  if (req.method === "GET") {
    if (isReadOnlyDeployment()) return res.status(403).send(page("Not available", "Gmail can only be linked on the live app."));
    if (req.query?.job === "supplierMail") {
      const secret = process.env.CRON_SECRET;
      if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(403).json({ ok: false });
      try {
        await ensureSchema();
        const [supplier, intelligence] = await Promise.allSettled([
          getOrinSettings().then((settings) => scanSupplierMail(settings, { force: true })),
          runPredictiveMaintenance(),
        ]);
        return res.status(200).json({ ok: supplier.status === "fulfilled",
          ...(supplier.status === "fulfilled" ? supplier.value : { error: String(supplier.reason?.message || supplier.reason) }),
          intelligence: intelligence.status === "fulfilled" ? intelligence.value : { unavailable: true },
        });
      } catch (err) { return res.status(200).json({ ok: false, error: String(err.message || err) }); }
    }
    if (req.query?.code || req.query?.error) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      if (req.query.error) return res.status(200).send(page("Gmail wasn't connected", "You cancelled, or Google declined. You can try again from Sorin settings."));
      try {
        await ensureSchema();
        const { email } = await completeLink({ code: req.query.code, state: req.query.state, base: publicBase(req) });
        return res.status(200).send(page("Gmail connected", `Sorin can now read supplier order emails${email ? ` in ${email.replace(/[<>&"]/g, "")}` : ""} (read-only). You can close this tab and go back to Sorin settings.`));
      } catch (err) {
        return res.status(200).send(page("Gmail wasn't connected", String(err.message || err).replace(/[<>&"]/g, "")));
      }
    }
    return res.status(405).json({ ok: false, error: "POST only" });
  }
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "POST only" });
  // Previews never reach production data through Sorin.
  if (isReadOnlyDeployment()) return res.status(403).json({ ok: false, error: "Sorin is off on preview deployments." });

  const body = readBody(req);
  const denied = checkPin(req, body.pin);
  if (denied) return res.status(denied.status).json({ ok: false, error: denied.error });
  const deviceId = deviceIdForCredential(body.pin);
  if (!deviceId) return res.status(403).json({ ok: false, error: "Sign in on this device to use Sorin." });

  try {
    const startedAt = Date.now();
    await ensureSchema();
    const action = String(body.action || "status");
    // Sent when the person clicks into the Sorin box: it wakes this function and the
    // database connection so the question that follows doesn't pay for a cold start.
    // No AI call, so no cost.
    if (action === "warm") {
      await getOrinSettings();
      return res.status(200).json({ ok: true });
    }
    // These reads don't depend on each other, so they go out together (each one is a
    // round trip to the database) instead of one after another.
    const [settings, managed, ciSettings, ownerDenied] = await Promise.all([
      getOrinSettings(),
      ownerPinSource().then(Boolean),
      getCiSettings(),
      // Owner session: the owner PIN on this request. A master device alone grants nothing.
      body.ownerPin ? checkOwnerPin(req, body.ownerPin, verifyOwnerPin) : null,
    ]);
    if (ownerDenied) return res.status(ownerDenied.status).json({ ok: false, error: ownerDenied.error, ownerPinRejected: true });
    const role = body.ownerPin ? "owner" : "employee";
    const hidden = await effectiveHidden(deviceId, { managed, userAgent: req.headers["user-agent"] });
    const ctx = { role, hidden, deviceId, baseUrl: (process.env.PUBLIC_APP_URL || `${req.headers["x-forwarded-proto"] || "https"}://${req.headers.host}`).replace(/\/$/, ""), canSeeMoney: !hidden.includes("invoiceFigures"), allowNotes: settings.allowNotes, allowExpenses: settings.allowExpenses, perms: settings.permissions, ciAllowed: ciAllowed({ role, deviceId }, ciSettings) };
    const ownerOnly = () => (role === "owner" ? null : res.status(403).json({ ok: false, error: "Owner PIN required." }));

    if (action.startsWith("intelligence")) {
      if (!intelligenceAllowed(ctx) || settings.disabledDevices.includes(deviceId)) {
        return res.status(403).json({ ok: false, error: "Sorin's findings need owner access on an unrestricted business device." });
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
      return res.status(200).json({ ok: true, settings, ownerPinSource: await ownerPinSource(), permissionCatalog: PERMISSION_CATALOG, connected: hasApiKey(settings), keyName: apiKeyName(settings), environmentDisabled: orinDisabledByEnvironment(), voices: GEMINI_VOICES, geminiVoiceReady: geminiConfigured(), models: { fast: modelChain(settings, "fast"), advanced: modelChain(settings, "advanced") },
        openaiChoices: Object.entries(OPENAI_MODEL_CHOICES).map(([id, m]) => ({ id, label: m.label, input: m.input, output: m.output })) });
    }
    // Supplier order emails: owner only, and only where this device may see Accounting.
    if (["gmailStatus", "gmailConnect", "gmailDisconnect", "gmailSaveCredentials", "gmailClearCredentials", "supplierScan", "supplierOrders", "supplierDismiss"].includes(action)) {
      if (ownerOnly()) return;
      if (hidden.includes("accounting")) return res.status(403).json({ ok: false, error: "Accounting is hidden on this device." });
      if (action === "gmailStatus") return res.status(200).json({ ok: true, gmail: await gmailStatus() });
      if (action === "gmailConnect") {
        try { return res.status(200).json({ ok: true, url: await authUrl(publicBase(req), deviceId) }); }
        catch (err) { return res.status(200).json({ ok: false, error: err.message }); }
      }
      if (action === "gmailSaveCredentials") {
        try { await saveGoogleCredentials({ clientId: body.clientId, clientSecret: body.clientSecret }); }
        catch (err) { return res.status(200).json({ ok: false, error: err.message }); }
        return res.status(200).json({ ok: true, gmail: await gmailStatus() });
      }
      if (action === "gmailClearCredentials") { await clearGoogleCredentials(); return res.status(200).json({ ok: true, gmail: await gmailStatus() }); }
      if (action === "gmailDisconnect") { await disconnectGmail(); return res.status(200).json({ ok: true, gmail: await gmailStatus() }); }
      if (action === "supplierScan") {
        try { return res.status(200).json({ ok: true, ...(await scanSupplierMail(settings, { force: !!body.force })) }); }
        catch (err) { return res.status(200).json({ ok: false, error: "Couldn't check supplier emails: " + String(err.message || err) }); }
      }
      if (action === "supplierOrders") return res.status(200).json({ ok: true, ...(await supplierOrders({ includeRecorded: !!body.includeRecorded })) });
      try { await dismissSupplierOrder(body.key); } catch (err) { return res.status(200).json({ ok: false, error: err.message }); }
      return res.status(200).json({ ok: true, ...(await supplierOrders()) });
    }
    // Create the owner PIN (first time) or change it. Changing needs an owner
    // session AND the current PIN typed again, so an unlocked, unattended screen
    // can't replace it. Uses the same lockout as every other PIN attempt.
    if (action === "setOwnerPin") {
      const source = await ownerPinSource();
      if (source === "server") return res.status(200).json({ ok: false, error: "The owner PIN is set on the server (OWNER_PIN), so it can only be changed there." });
      const newPin = String(body.newOwnerPin || "").trim();
      if (source === "app") {
        if (ownerOnly()) return;
        const denied = await checkOwnerPin(req, body.currentOwnerPin, verifyOwnerPin);
        if (denied) return res.status(denied.status).json({ ok: false, error: denied.error === "Wrong owner PIN" ? "The current owner PIN is wrong." : denied.error });
        if (newPin === String(body.currentOwnerPin || "").trim()) return res.status(200).json({ ok: false, error: "The new PIN is the same as the current one." });
      }
      try {
        await saveOwnerPin(newPin, { replacing: source === "app" });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message });
      }
      return res.status(200).json({ ok: true, created: source !== "app", ownerPinSet: true });
    }
    if (action === "saveSettings") {
      if (ownerOnly()) return;
      const allowed = ["enabled", "provider", "openaiModels", "monthlyBudgetUsd", "defaultMode", "employeeAdvanced", "models", "geminiModels", "voice", "allowNotes", "allowExpenses", "permissions", "pricing", "limits", "disabledDevices", "retentionDays", "supplierMail", "quickReplies", "openrouterModels", "openrouterPricing"];
      const patch = Object.fromEntries(Object.entries(body.settings || {}).filter(([k]) => allowed.includes(k)));
      return res.status(200).json({ ok: true, settings: await saveOrinSettings(patch) });
    }
    if (action === "usage") {
      if (ownerOnly()) return;
      return res.status(200).json({ ok: true, budget: await budgetStatus(settings), openAiBudget: await openAiBudgetStatus(), openRouterBudget: await openRouterBudgetStatus(), usage: await usageBreakdown() });
    }

    const switchedOff = orinDisabledByEnvironment() || !settings.enabled || settings.disabledDevices.includes(deviceId);

    if (["cashIntelligence","saveCashPlan","cashAllocation","predictiveOverview", "savePredictiveSettings", "predictiveScenario", "predictiveRestock"].includes(action)) {
      if (ownerOnly()) return;
      const section = ["predictiveRestock","cashAllocation"].includes(action) ? "partsOrders" : "accounting";
      if (hidden.includes(section) || hidden.includes("accounting")) return res.status(403).json({ ok: false, error: "This device cannot access these analytics." });
      try {
        if (action === "cashAllocation") return res.status(200).json({ok:true,allocation:await allocationPlan({days:body.days})});
        if (action === "cashIntelligence") {
          const [flow,accuracy]=await Promise.all([cashFlowForecast({days:body.days}),cashOutcomes()]);
          return res.status(200).json({ok:true,flow,accuracy});
        }
        if (action === "saveCashPlan") {
          await savePlanInput(body.input,deviceId);
          return res.status(200).json({ok:true});
        }
        if (action === "savePredictiveSettings") return res.status(200).json({ ok: true, settings: await savePredictiveSettings(body.settings, deviceId) });
        if (action === "predictiveScenario") return res.status(200).json({ ok: true, scenario: financialScenario(await cashFlowForecast({ days: body.days }), body.scenario) });
        if (action === "predictiveRestock") return res.status(200).json({ ok: true, restock: await inventoryDemandForecast({ days: body.days }) });
        return res.status(200).json({ ok: true, ...(await predictiveOverview({ basis: body.basis, ctx })) });
      } catch (err) {
        return res.status(200).json({ ok: false, error: ["predictiveScenario","saveCashPlan"].includes(action) ? String(err?.issues?.[0]?.message || err?.message || err) : "Predictive intelligence is temporarily unavailable." });
      }
    }

    // Accounting → Forecast. Owner only, and only where this device may see
    // Accounting. The baseline and confirmed forecasts work even with Sorin
    // switched off; only Sorin's check needs Sorin on and connected.
    if (["forecast", "forecastReview", "forecastConfirm", "forecastDelete"].includes(action)) {
      if (ownerOnly()) return;
      if (hidden.includes("accounting")) return res.status(403).json({ ok: false, error: "Accounting is hidden on this device." });
      const horizon = String(body.horizon || "thisMonth");
      const basis = String(body.basis || "invoiced");
      if (action === "forecast") {
        const [forecast, confirmed] = await Promise.all([salesForecast({ horizon, basis }), listConfirmedForecasts()]);
        try { await saveForecastVintage(forecast); } catch (err) { console.warn("Forecast snapshot failed:", err?.message || err); }
        const comparisons = await savedForecastComparisons(forecast);
        return res.status(200).json({ ok: true, forecast, confirmed, comparisons, sorin: { available: !switchedOff && hasApiKey(settings), provider: settings.provider, models: { fast: modelChain(settings, "fast")[0], advanced: modelChain(settings, "advanced")[0] } } });
      }
      if (action === "forecastReview") {
        if (switchedOff) return res.status(200).json({ ok: false, error: "Sorin is switched off. The owner can turn it on in Sorin settings." });
        if (!hasApiKey(settings)) return res.status(200).json({ ok: false, error: `Sorin isn't connected yet: add the ${apiKeyName(settings)} setting on the server.` });
        try {
          const { note: ownerNote, message, history, assumptions, period } = body;
          return res.status(200).json({ ok: true, ...(await reviewForecast({ horizon, basis, ownerNote, message, history, assumptions, period, thinkHarder: body.thinkHarder === true, ctx })) });
        } catch (err) {
          return res.status(200).json({ ok: false, error: String(err?.message || err) });
        }
      }
      if (action === "forecastConfirm") {
        try {
          const confirmed = await confirmForecast({ horizon, basis, period: body.period, figure: body.figure, source: body.source, review: body.review, note: body.note, deviceId });
          await auditPredictionAction(deviceId, "forecast_confirmed", { id: confirmed[0]?.id, source: confirmed[0]?.source }).catch((err) => console.warn("Forecast audit failed:", err?.message || err));
          return res.status(200).json({ ok: true, confirmed });
        } catch (err) {
          return res.status(200).json({ ok: false, error: String(err?.message || err) });
        }
      }
      const confirmed = await deleteConfirmedForecast(body.id);
      await auditPredictionAction(deviceId, "forecast_removed", { id: String(body.id || "").slice(0, 100) }).catch((err) => console.warn("Forecast audit failed:", err?.message || err));
      return res.status(200).json({ ok: true, confirmed });
    }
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
    // Today's briefing: built from the records, no AI call (so it's free and can't invent anything).
    if (action === "briefing") {
      const briefing = await buildBriefing(ctx);
      if (role === "owner" && !hidden.includes("accounting")) {
        const snapshot = await dailyRiskSnapshot().catch(() => null);
        const risks = snapshot?.date === todayLocal() ? snapshot.risks.filter((r) =>
          !(r.action === "restock" && hidden.includes("partsOrders")) && !(r.action === "recovery" && hidden.includes("targets"))) : [];
        if (risks.length) briefing.sections.push({ key: "predictive", title: "Business risks", count: risks.length,
          lines: risks.slice(0, 6).map((r) => `${r.title}. ${r.detail}`), more: Math.max(0, risks.length - 6), ask: "Review the latest business risks", alert: risks.some((r) => r.severity === "high") });
      }
      return res.status(200).json({ ok: true, briefing });
    }
    // Scheduled report emails (owner): list, add/change, remove, send one now.
    if (["listReports", "saveReport", "deleteReport", "sendReportNow"].includes(action)) {
      if (ownerOnly()) return;
      try {
        if (action === "saveReport") await saveReport(body.report || {});
        if (action === "deleteReport") await deleteReport(String(body.id || ""));
        if (action === "sendReportNow") {
          const report = (await listReports()).find((r) => r.id === String(body.id || ""));
          if (!report) throw new Error("There's no such report.");
          const sent = await sendReport(report);
          return res.status(200).json({ ok: true, sent });
        }
        const senders = await listSenders();
        return res.status(200).json({ ok: true, reports: (await listReports()).map((r) => ({ ...r, label: describeReport(r) })), kinds: REPORT_KINDS, weekdays: WEEKDAYS, canSend: senders.length > 0 });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message });
      }
    }
    // "@" and the dedicated repair status picker (no AI call).
    if (action === "mentionSearch") {
      return res.status(200).json({ ok: true, ...(await searchMentions(body.query, { statusesOnly: body.scope === "repairStatus", ctx })) });
    }
    // A repair link in an answer opens a summary card (no AI call).
    if (action === "repairSummary") {
      const repair = await repairSummary(String(body.id || ""), ctx);
      if (!repair) return res.status(200).json({ ok: false, error: "Couldn't find that repair — it may have been deleted." });
      return res.status(200).json({ ok: true, repair });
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
        advancedAvailable: role === "owner" && budget.advancedAllowed,
        allowNotes: settings.allowNotes,
        allowExpenses: settings.allowExpenses,
        // What this session may do (the chat's "Save as note" follows canSaveNote).
        canSaveNote: may(settings.permissions, "repairNotes", role),
        permissions: settings.permissions,
        // Saved shortcuts for Option+@ in the chat box — everyone may use them.
        quickReplies: settings.quickReplies,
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
      return res.status(200).json({ ok: true, messages: (await getMessages(body.id)).map(({ meta: { sent, refs, toolAreas, ...meta } = {}, ...m }) => ({ ...m, meta })) });
    }
    if (action === "deleteConversation") {
      return res.status(200).json({ ok: await deleteConversation(body.id, { deviceId, role }) });
    }
    if (action === "ask") {
      if (body.thinkHarder === true && ownerOnly()) return;
      return streamAnswer(req, res, body, ctx, { settings, startedAt });
    }
    // The Undo button on something Sorin just changed: the signed token says what to put back.
    if (action === "undoChange") {
      try {
        return res.status(200).json({ ok: true, ...(await undoChange(body.undo, ctx)) });
      } catch (err) {
        return res.status(200).json({ ok: false, error: String(err?.message || err) });
      }
    }
    // ---- Live voice: token, tool calls, transcript --------------------------
    if (action === "liveToken") {
      if (settings.provider === "openai") return res.status(200).json({ ok: false, error: "OpenAI uses standard voice mode.", code: "off" });
      if (!settings.voice.realtime) return res.status(200).json({ ok: false, error: "Live voice is switched off in Sorin settings.", code: "off" });
      const page = body.page && typeof body.page === "object"
        ? {
            agendaDay: body.page.view === "agenda" && /^\d{4}-\d{2}-\d{2}$/.test(body.page.agendaDay) ? body.page.agendaDay : undefined,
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
    if (action === "getInvoiceForChat") {
      if (!may(settings.permissions, "createInvoice", role)) return res.status(403).json({ ok: false, error: "Invoice review is not permitted on this device." });
      const invoice = await getInvoiceById(String(body.id || ""));
      return res.status(200).json({ ok: true, invoice, canEmail: may(settings.permissions, "emailInvoice", role) });
    }
    if (action === "saveMoneyChange") {
      // The signed draft handler checks the exact action, device and current role.
      try {
        const record = await confirmMoneyChange(body.draft, { ...ctx, baseUrl: (process.env.PUBLIC_APP_URL || `${req.headers["x-forwarded-proto"] || "https"}://${req.headers.host}`).replace(/\/$/, "") });
        if (record.emailed && body.draft?.signature) {
          await sql`UPDATE orin_messages SET meta = (meta - 'invoiceDeliveryDraft') || jsonb_build_object('invoiceDeliveryReceipt', ${JSON.stringify({ number: record.number, to: record.to })}::jsonb)
            WHERE meta->'invoiceDeliveryDraft'->>'signature' = ${body.draft.signature}`;
        }
        return res.status(200).json({ ok: true, record });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message });
      }
    }
    // A supplier order PDF dropped into the chat (Admin Mode only): read it
    // for the owner's card, then record the shipment from that card.
    if (action === "readPartsPdf" || action === "savePartsShipment") {
      if (ownerOnly()) return;
      // Any device in Admin Mode may send a supplier PDF, whatever its Parts orders setting; only the expenses stay behind Accounting.
      const expensesAllowed = !hidden.includes("accounting") && may(settings.permissions, "addExpenses", role);
      try {
        if (action === "readPartsPdf") {
          const draft = await readPartsPdf({ pdfBase64: body.pdfBase64, fileName: body.fileName, documentUrl: body.documentUrl, hint: body.hint });
          return res.status(200).json({ ok: true, draft: { ...draft, expensesAllowed } });
        }
        const saved = await savePartsShipment(body.shipment || {}, { allowExpenses: expensesAllowed });
        return res.status(200).json({ ok: true, saved });
      } catch (err) {
        return res.status(200).json({ ok: false, error: err.message || "The PDF couldn't be read." });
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
async function streamAnswer(req, res, body, ctx, { settings, startedAt } = {}) {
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
        agendaDay: body.page.view === "agenda" && /^\d{4}-\d{2}-\d{2}$/.test(body.page.agendaDay) ? body.page.agendaDay : undefined,
        view: String(body.page.view || "").slice(0, 60), repairId: String(body.page.repairId || "").slice(0, 40) || undefined, voice: body.page.voice === true || undefined,
        customer: String(body.page.customer || "").slice(0, 80) || undefined,
        customerPhone: String(body.page.customerPhone || "").slice(0, 30) || undefined,
        customerChannel: String(body.page.customerChannel || "").slice(0, 40) || undefined,
        mentions: cleanMentions(body.page.mentions),
        replyQuote: typeof body.page.replyQuote === "string" ? body.page.replyQuote.trim().slice(0, 2000) || undefined : undefined,
        quick: body.page.quick === true || undefined,
      }
    : null;
  try {
    await askOrin({
      question: body.question, conversationId: body.conversationId || "", thinkHarder: body.thinkHarder === true,
      ctx, page, emit: send, signal: controller.signal, settings, startedAt,
      editFrom: /^\d+$/.test(String(body.editFrom || "")) ? String(body.editFrom) : "",
    });
  } catch (err) {
    send({ type: "error", message: String(err?.message || err), ...(err?.code === "needsAdminMode" ? { code: err.code } : {}), budget: err instanceof BudgetError ? { exhausted: err.budget?.exhausted, message: err.budget?.message } : undefined });
  }
  res.end();
}

// What the repair summary card in Sorin's chat shows: the device, what's wrong
// with it, where it's up to, and its notes. Money only where the device may see it.
async function repairSummary(id, ctx) {
  const t = id ? await getTicketById(id.trim()) : null;
  if (!t) return null;
  let notes = [];
  try { notes = await listTicketNotes(t.id); } catch (_) { /* optional */ }
  // Warranty repairs on this one, or (for a warranty repair) its siblings.
  const root = t.warrantyOf || t.id;
  let claims = [];
  try { claims = await sql`SELECT id FROM tickets WHERE warranty_of = ${root} AND deleted_at IS NULL ORDER BY created_at`; } catch (_) { /* optional */ }
  return {
    id: t.id, customerName: t.customerName, phone: t.phone, device: t.device, deviceColor: t.deviceColor,
    issues: t.issues, status: t.status, technician: t.technician, repairDueDate: t.repairDueDate,
    accessories: t.accessories, created: t.created, pickedUpAt: t.pickedUpAt, warrantyOf: t.warrantyOf,
    warrantyClaims: claims.map((r) => r.id).filter((x) => x !== t.id),
    checkinNotes: t.notes,
    notes: notes.slice(0, 8).map((n) => ({ note: n.note, created: n.created })),
    noteCount: notes.length,
    ...(ctx.canSeeMoney ? { repairCost: t.repairCost, amountPaid: t.amountPaid } : {}),
  };
}

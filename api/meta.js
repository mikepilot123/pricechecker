// Customer Intelligence endpoint (lib/ci/):
//   GET  ?hub.mode=subscribe…        Meta webhook verification handshake
//   POST (X-Hub-Signature-256)        Meta webhook deliveries — signature-checked,
//                                     deduplicated, stored, analysed
//   GET  ?job=daily (Bearer CRON_SECRET)  daily background run (vercel.json crons)
//   POST {pin, action, …}             the app: dashboard, conversations, follow-ups,
//                                     owner settings and Meta connections
// Read-only towards customers: nothing here sends a message to anyone.
import { applyCors, checkPin, checkOwnerPin, deviceIdForCredential } from "../lib/security.js";
import { ensureSchema, sql } from "../lib/db.js";
import { isReadOnlyDeployment } from "../lib/deployment.js";
import { ownerPinSource, verifyOwnerPin } from "../lib/owner-pin.js";
import { effectiveHidden, listDevices } from "../lib/devices.js";
import { runScheduledReports } from "../lib/orin/briefing.js";
import {
  getCiSettings, saveCiSettings, ciAllowed, audit, getChannel, upsertChannel, channelError, ingestMessages, getContact,
  siblingContacts, messagesForContacts, ticketsForContact, findContacts, listContacts, linkContact, unlinkTicket,
  listSavedFollowups, addSavedFollowup, editSavedFollowup, removeSavedFollowup,
  deleteContactData, purgeExpired, removeDemoData, dataStatus, CHANNELS,
} from "../lib/ci/store.js";
import {
  metaConfig, verifySignature, eventId, parseWebhook, encryptToken, decryptToken, verifyMessenger, messengerName,
  importMessengerPage, exchangeCode, whatsappNumberInfo, subscribeApp, startSmbSync, MetaError,
} from "../lib/ci/meta.js";
import { refreshContact, refreshAll, listItems, updateItem, dashboard, weeklyReport } from "../lib/ci/engine.js";
import { summarizeContact, summarizeChanged } from "../lib/ci/ai.js";
import { loadDemoData } from "../lib/ci/demo.js";
import { BudgetError } from "../lib/orin/budget.js";
import { orinDisabledByEnvironment } from "../lib/orin/config.js";
import { runIntelligence } from "../lib/orin/intelligence.js";

export const maxDuration = 60;

// ---- Raw body (signatures are over the exact bytes Meta sent) -------------------
async function rawBody(req) {
  if (typeof req.body === "string") return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  if (req.readable !== false && !req.readableEnded && typeof req[Symbol.asyncIterator] === "function") {
    const chunks = [];
    for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
    return Buffer.concat(chunks).toString("utf8");
  }
  return req.body && typeof req.body === "object" ? JSON.stringify(req.body) : "";
}

// ---- Light per-device rate limit (per server instance) -------------------------
const hits = new Map();
function rateLimited(key, perMinute = 120) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < 60000);
  list.push(now);
  hits.set(key, list);
  if (hits.size > 2000) hits.clear();
  return list.length > perMinute;
}

export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  const query = req.query || Object.fromEntries(new URL(req.url, "http://x").searchParams);

  // Meta's subscription handshake.
  if (req.method === "GET" && query["hub.mode"] === "subscribe") {
    const ok = process.env.META_VERIFY_TOKEN && query["hub.verify_token"] === process.env.META_VERIFY_TOKEN;
    if (!ok) return res.status(403).send("Forbidden");
    res.setHeader("Content-Type", "text/plain");
    return res.status(200).send(String(query["hub.challenge"] || ""));
  }
  if (req.method === "GET" && query.job === "daily") return dailyJob(req, res);

  const signature = req.headers["x-hub-signature-256"];
  if (req.method === "POST" && signature) return webhook(req, res, signature);
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Not allowed" });
  return appAction(req, res);
}

// ---- Webhook --------------------------------------------------------------------
async function webhook(req, res, signature) {
  const raw = await rawBody(req);
  if (!process.env.META_APP_SECRET) return res.status(503).json({ ok: false, error: "Webhook not configured" });
  if (!verifySignature(raw, signature)) return res.status(401).json({ ok: false, error: "Bad signature" });
  if (isReadOnlyDeployment()) return res.status(200).json({ ok: true, ignored: "preview" });
  let payload;
  try { payload = JSON.parse(raw); } catch { return res.status(400).json({ ok: false, error: "Bad JSON" }); }
  try {
    await ensureSchema();
    const id = eventId(raw);
    const source = String(payload.object || "");
    const inserted = await sql`
      INSERT INTO comm_events (id, source, payload) VALUES (${id}, ${source}, ${raw}::jsonb)
      ON CONFLICT (id) DO NOTHING RETURNING id
    `;
    if (!inserted.length) {
      const [prev] = await sql`SELECT status FROM comm_events WHERE id = ${id}`;
      if (prev?.status === "processed" || prev?.status === "ignored") return res.status(200).json({ ok: true, duplicate: true });
    }
    await processEvent(id, payload);
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Meta webhook error:", err?.message || err);
    // 500 makes Meta retry; the event is stored, so a retry or the daily job picks it up.
    return res.status(500).json({ ok: false });
  }
}

/** Stores one webhook's messages and re-analyses the conversations it touched. */
export async function processEvent(id, payload) {
  const parsed = parseWebhook(payload);
  try {
    const channel = parsed.channel ? await getChannel(parsed.channel) : null;
    if (!channel?.enabled) {
      await sql`UPDATE comm_events SET status = 'ignored', attempts = attempts + 1, error = 'sync off for this channel' WHERE id = ${id}`;
      return { ignored: true };
    }
    // Messenger webhooks don't carry names: look them up once per new person.
    if (parsed.channel === "messenger") {
      for (const m of parsed.messages) {
        if (m.name) continue;
        const known = await sql`SELECT display_name FROM comm_contacts WHERE channel = 'messenger' AND external_id = ${m.contactExternalId}`;
        if (!known[0]?.display_name) m.name = await messengerName(m.contactExternalId);
      }
    }
    for (const c of parsed.contactNames) {
      await sql`UPDATE comm_contacts SET display_name = ${c.name}, updated_at = now() WHERE channel = ${c.channel} AND right(phone_key, 10) = right(${String(c.phone).replace(/\D/g, "")}, 10) AND ${c.name} <> ''`;
    }
    const result = await ingestMessages(parsed.messages);
    const settings = await getCiSettings();
    for (const contactId of result.contacts) await refreshContact(contactId, { settings });
    const state = { ...(channel.state || {}) };
    for (const note of parsed.notes) {
      if (note.startsWith("history:")) { const [, phase, progress] = note.split(":"); state.history = { phase: Number(phase), progress: Number(progress), at: new Date().toISOString() }; }
      else if (note.startsWith("account_update:")) { state.lastAccountEvent = note.slice(15); if (/PARTNER_REMOVED|DISCONNECT/i.test(note)) state.disconnectedByMeta = new Date().toISOString(); }
      else state.lastNote = note;
    }
    await upsertChannel(parsed.channel, { last_event_at: new Date().toISOString(), state });
    await sql`UPDATE comm_events SET status = 'processed', attempts = attempts + 1, error = '' WHERE id = ${id}`;
    return result;
  } catch (err) {
    await sql`UPDATE comm_events SET status = 'failed', attempts = attempts + 1, error = ${String(err?.message || err).slice(0, 300)} WHERE id = ${id}`;
    if (parsed.channel) await channelError(parsed.channel, "Processing a webhook failed: " + String(err?.message || err).slice(0, 200));
    throw err;
  }
}

// ---- Daily background job (cron) --------------------------------------------------
async function dailyJob(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(403).json({ ok: false });
  if (isReadOnlyDeployment()) return res.status(200).json({ ok: true, skipped: "preview" });
  await ensureSchema();
  // Sorin's scheduled report emails go first, so a problem elsewhere can't hold them up.
  let reports;
  try { reports = await runScheduledReports(); } catch (err) { reports = { error: String(err?.message || err).slice(0, 200) }; }
  // The later Customer Intelligence schedule also retries a missed strategic run.
  const [report] = await Promise.all([
    runDaily(),
    orinDisabledByEnvironment() ? null : runIntelligence().catch((err) => {
      console.error("Sorin intelligence fallback failed:", err?.message || err);
    }),
  ]);
  return res.status(200).json({ ok: true, ...report, reports });
}

export async function runDaily({ now = new Date() } = {}) {
  const settings = await getCiSettings();
  const report = {};
  // Retry webhook deliveries that failed (up to 5 attempts each).
  const failed = await sql`SELECT id, payload FROM comm_events WHERE status = 'failed' AND attempts < 5 ORDER BY received_at LIMIT 50`;
  let retried = 0;
  for (const e of failed) { try { await processEvent(e.id, e.payload); retried++; } catch (_) { /* recorded */ } }
  report.retried = retried;
  report.analysed = await refreshAll({ settings, now });
  report.retention = await purgeExpired(settings);
  try { report.ai = settings.aiSummaries ? await summarizeChanged({ max: 15 }) : { skipped: "off" }; } catch (err) { report.ai = { error: String(err.message || err).slice(0, 200) }; }
  const digest = { generatedAt: new Date().toISOString(), dashboard: await dashboard({}, { canSeeMoney: true, isOwner: true }) };
  const isMonday = new Date(now.getTime() - 4 * 3600000).getUTCDay() === 1;
  if (settings.alerts.weekly && (settings.digestFrequency === "daily" || isMonday)) digest.weekly = await weeklyReport({ now });
  await sql`
    INSERT INTO app_settings (key, value, updated_at) VALUES ('ci_digest', ${JSON.stringify({ generatedAt: digest.generatedAt, counts: digest.dashboard.counts, potential: digest.dashboard.potential, weekly: digest.weekly || null })}::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `;
  report.digest = digest.dashboard.counts;
  return report;
}

// ---- App actions ------------------------------------------------------------------
function readJson(req) {
  if (req.body == null) return {};
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body;
}

function brief(contact) {
  return {
    id: contact.id, channel: contact.channel, name: contact.display_name, username: contact.username || undefined,
    phone: contact.phone_key || "", customerKey: contact.customer_key || "", match: contact.match_status, matchReason: contact.match_reason,
    candidates: contact.match_candidates || [], lastMessageAt: contact.last_message_at, demo: contact.is_demo,
  };
}

async function appAction(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  if (isReadOnlyDeployment()) return res.status(403).json({ ok: false, error: "Customer Intelligence is off on preview deployments." });
  const body = readJson(req);
  const denied = checkPin(req, body.pin);
  if (denied) return res.status(denied.status).json({ ok: false, error: denied.error });
  const deviceId = deviceIdForCredential(body.pin);
  if (!deviceId) return res.status(403).json({ ok: false, error: "Sign in on this device first." });
  if (rateLimited(deviceId)) return res.status(429).json({ ok: false, error: "Too many requests — wait a moment." });
  try {
    await ensureSchema();
    const managed = !!(await ownerPinSource());
    const hidden = await effectiveHidden(deviceId, { managed, userAgent: req.headers["user-agent"] });
    let role = "employee";
    if (body.ownerPin) {
      const ownerDenied = await checkOwnerPin(req, body.ownerPin, verifyOwnerPin);
      if (ownerDenied) return res.status(ownerDenied.status).json({ ok: false, error: ownerDenied.error, ownerPinRejected: true });
      role = "owner";
    }
    const settings = await getCiSettings();
    const ctx = { role, deviceId, hidden, canSeeMoney: !hidden.includes("invoiceFigures") };
    const isOwner = role === "owner";
    const action = String(body.action || "status");
    const allowed = ciAllowed(ctx, settings);
    if (action === "status") {
      return res.status(200).json({ ok: true, allowed, isOwner, ownerPinSet: managed, ...(allowed ? { dataStatus: await dataStatus() } : {}) });
    }
    if (!allowed) return res.status(403).json({ ok: false, error: "Customer Intelligence isn't enabled for this device. The owner can allow it in Customer Intelligence settings." });
    const ownerOnly = () => (isOwner ? null : res.status(403).json({ ok: false, error: "Owner PIN required." }));
    const out = (data) => res.status(200).json({ ok: true, ...data });

    switch (action) {
      case "dashboard": {
        const digest = isOwner && ctx.canSeeMoney
          ? (await sql`SELECT value FROM app_settings WHERE key = 'ci_digest'`)[0]?.value || null : null;
        return out({ dashboard: await dashboard({ from: body.from || "", to: body.to || "", channel: CHANNELS.includes(body.channel) ? body.channel : "" }, { canSeeMoney: ctx.canSeeMoney, isOwner }),
          digest, dataStatus: await dataStatus() });
      }
      case "items": {
        const rows = await listItems({ kind: body.kind || "", status: body.status || "active", priority: body.priority || 0, channel: CHANNELS.includes(body.channel) ? body.channel : "", search: body.search || "", from: body.from || "", to: body.to || "" });
        return out({ items: rows.map((i) => ({ ...i, quoted_amount: ctx.canSeeMoney ? i.quoted_amount : undefined, est_revenue: ctx.canSeeMoney ? i.est_revenue : undefined, est_gross_profit: isOwner ? i.est_gross_profit : undefined })) });
      }
      case "updateItem": {
        const row = await updateItem(Number(body.id), { action: body.do, until: body.until, assignee: body.assignee }, ctx);
        await audit(ctx, "item_" + body.do, String(body.id));
        return out({ item: row });
      }
      case "savedFollowups": return out({ followups: await listSavedFollowups() });
      case "updateSavedFollowup": {
        const { contactId, do: operation } = body;
        if (typeof contactId !== "string" || !contactId || !["add", "edit", "remove"].includes(operation)) {
          return res.status(400).json({ ok: false, error: "A conversation and follow-up action are required." });
        }
        if (operation === "add" && !await addSavedFollowup(contactId)) {
          return res.status(404).json({ ok: false, error: "Conversation not found." });
        }
        if (operation === "edit") {
          if (typeof body.note !== "string" || body.note.length > 1000) {
            return res.status(400).json({ ok: false, error: "Follow-up notes must be 1,000 characters or fewer." });
          }
          if (!await editSavedFollowup(contactId, body.note.trim())) {
            return res.status(404).json({ ok: false, error: "This customer is no longer on the follow-up list." });
          }
        }
        if (operation === "remove") await removeSavedFollowup(contactId);
        await audit(ctx, "saved_followup_" + operation, contactId);
        return out({ followups: await listSavedFollowups() });
      }
      case "conversation": {
        const contact = await getContact(String(body.contactId || ""));
        if (!contact) return res.status(404).json({ ok: false, error: "Conversation not found." });
        const contacts = await siblingContacts(contact);
        const ids = contacts.map((c) => c.id);
        const [messages, tickets, items, ai] = await Promise.all([
          messagesForContacts(ids, { limit: 300 }), ticketsForContact(contact),
          sql`SELECT * FROM ci_items WHERE contact_id = ANY(${ids}) ORDER BY status IN ('open','missed') DESC, priority, said_at DESC LIMIT 60`,
          sql`SELECT * FROM ci_contact_ai WHERE contact_id = ANY(${ids}) ORDER BY updated_at DESC LIMIT 1`,
        ]);
        await audit(ctx, "view_conversation", contact.id);
        return out({
          contact: brief(contact), contacts: contacts.map(brief),
          messages: messages.map((m) => ({ id: m.id, channel: m.channel, direction: m.direction, sentAt: m.sent_at, kind: m.kind, body: m.body, referral: m.referral, demo: m.is_demo })),
          tickets: tickets.map((t) => ({ id: t.id, device: t.device, issues: t.issues, status: t.status, createdAt: t.created_at, ...(ctx.canSeeMoney ? { price: Number(t.repair_cost) || 0, paid: Number(t.amount_paid) || 0 } : {}) })),
          items: items.map((i) => ({ ...i, quoted_amount: ctx.canSeeMoney ? i.quoted_amount : undefined, est_revenue: ctx.canSeeMoney ? i.est_revenue : undefined, est_gross_profit: isOwner ? i.est_gross_profit : undefined })),
          ai: ai[0] || null,
        });
      }
      case "forTicket": {
        const [t] = await sql`SELECT id, phone FROM tickets WHERE id = ${String(body.ticketId || "")} AND deleted_at IS NULL`;
        if (!t) return out({ contacts: [] });
        const contacts = await findContacts(t.id, { limit: 5 });
        const ids = contacts.map((c) => c.id);
        const items = ids.length ? await sql`SELECT * FROM ci_items WHERE contact_id = ANY(${ids}) AND status IN ('open', 'missed') ORDER BY priority LIMIT 10` : [];
        const ai = ids.length ? await sql`SELECT summary, facts, updated_at FROM ci_contact_ai WHERE contact_id = ANY(${ids}) ORDER BY updated_at DESC LIMIT 1` : [];
        const last = ids.length ? await sql`SELECT id, channel, direction, sent_at, left(body, 300) AS body FROM comm_messages WHERE contact_id = ANY(${ids}) ORDER BY sent_at DESC LIMIT 3` : [];
        return out({ contacts: contacts.map(brief), items: items.map((i) => ({ id: i.id, kind: i.kind, type: i.type, title: i.title, detail: i.detail, dueAt: i.due_at, status: i.status, priority: i.priority })), ai: ai[0] || null, latest: last });
      }
      case "contacts": return out({ contacts: (await listContacts({ status: body.status || "", search: body.search || "" })).map(brief) });
      case "search": return out({ contacts: (await findContacts(String(body.query || ""), { limit: 20 })).map(brief) });
      case "link": {
        await linkContact(String(body.contactId || ""), { customerPhone: body.customerPhone || "", ticketId: String(body.ticketId || "").replace(/^#/, "").toUpperCase(), reject: !!body.reject }, ctx);
        await refreshContact(String(body.contactId || ""), { settings });
        return out({ contact: brief(await getContact(String(body.contactId || ""))) });
      }
      case "unlink": {
        await unlinkTicket(String(body.contactId || ""), String(body.ticketId || ""), ctx);
        return out({});
      }
      case "summarize": {
        try {
          const row = await summarizeContact(String(body.contactId || ""), { ctx, force: !!body.force });
          await audit(ctx, "ai_summary", String(body.contactId || ""));
          return out({ ai: row });
        } catch (err) {
          if (err instanceof BudgetError) return res.status(200).json({ ok: false, error: err.message, budget: true });
          return res.status(200).json({ ok: false, error: err.message || "Couldn't summarise." });
        }
      }
      case "weekly": return out({ weekly: await weeklyReport() });
      case "refresh": { const n = await refreshAll({ settings }); return out({ analysed: n }); }

      // ---- Owner only ----
      case "getSettings": {
        if (ownerOnly()) return;
        const devices = (await listDevices()).filter((d) => d.purpose !== "backup").map((d) => ({ id: d.id, name: d.name || "Unnamed device", lastSeen: d.lastSeenAt || d.last_seen_at }));
        return out({ settings, devices });
      }
      case "saveSettings": {
        if (ownerOnly()) return;
        const allowedKeys = ["retentionDays", "allowedDevices", "unansweredAfterMinutes", "quietAfterDays", "aiSummaries", "aiBackgroundMaxShare", "alerts", "digestFrequency"];
        const patch = Object.fromEntries(Object.entries(body.settings || {}).filter(([k]) => allowedKeys.includes(k)));
        const next = await saveCiSettings(patch);
        await audit(ctx, "settings", "", { keys: Object.keys(patch) });
        return out({ settings: next });
      }
      case "connections": {
        if (ownerOnly()) return;
        return out(await connections(req));
      }
      case "setChannel": {
        if (ownerOnly()) return;
        if (!CHANNELS.includes(body.channel)) return res.status(400).json({ ok: false, error: "Unknown channel." });
        const ch = await upsertChannel(body.channel, { enabled: !!body.enabled });
        await audit(ctx, body.enabled ? "sync_on" : "sync_off", body.channel);
        return out({ channel: publicChannel(ch) });
      }
      case "verifyMessenger": {
        if (ownerOnly()) return;
        if (!metaConfig().messenger) return res.status(200).json({ ok: false, error: "Add META_PAGE_ID and META_PAGE_ACCESS_TOKEN on the server first." });
        try {
          const page = await verifyMessenger();
          const ch = await upsertChannel("messenger", { external_id: page.id, display_name: page.name, verified_at: new Date().toISOString(), last_error: "" });
          await audit(ctx, "verify", "messenger");
          return out({ channel: publicChannel(ch) });
        } catch (err) {
          await channelError("messenger", err.message);
          return res.status(200).json({ ok: false, error: metaMessage(err) });
        }
      }
      case "importMessenger": {
        if (ownerOnly()) return;
        const ch = await getChannel("messenger");
        if (!ch?.verified_at) return res.status(200).json({ ok: false, error: "Verify the Messenger connection first." });
        const state = { ...(ch.state || {}) };
        const imp = state.import && !body.restart ? state.import : { cursor: "", conversations: 0, messages: 0, done: false, startedAt: new Date().toISOString() };
        if (imp.done && !body.restart) return out({ import: imp });
        try {
          const page = await importMessengerPage({ cursor: imp.cursor });
          const result = await ingestMessages(page.messages);
          for (const id of result.contacts) await refreshContact(id, { settings });
          Object.assign(imp, { cursor: page.next, conversations: imp.conversations + page.conversations, messages: imp.messages + result.inserted, done: !page.next, lastStepAt: new Date().toISOString() });
          await upsertChannel("messenger", { state: { ...state, import: imp }, last_sync_at: new Date().toISOString(), last_error: "" });
          return out({ import: imp });
        } catch (err) {
          await channelError("messenger", "Import: " + err.message);
          await upsertChannel("messenger", { state: { ...state, import: imp } });
          return res.status(200).json({ ok: false, error: metaMessage(err), import: imp, retryable: err instanceof MetaError && err.kind === "rate" });
        }
      }
      case "whatsappConnect": {
        // Finishes WhatsApp Embedded Signup (coexistence). Needs the owner's
        // explicit confirmation of what changes on the WhatsApp Business app.
        if (ownerOnly()) return;
        if (!body.confirmCoexistence) return res.status(200).json({ ok: false, error: "Confirm you've read what coexistence changes on the WhatsApp Business app." });
        if (!metaConfig().embeddedSignup) return res.status(200).json({ ok: false, error: "WhatsApp onboarding isn't configured on the server (META_APP_ID, META_ES_CONFIG_ID, META_APP_SECRET, META_TOKEN_KEY)." });
        try {
          const token = await exchangeCode(String(body.code || ""));
          const phoneId = String(body.phoneNumberId || "");
          const wabaId = String(body.wabaId || "");
          if (!phoneId || !wabaId) throw new MetaError("Meta didn't return the WhatsApp account details.");
          const info = await whatsappNumberInfo(phoneId, token);
          await subscribeApp(wabaId, token);
          const ch = await upsertChannel("whatsapp", {
            external_id: phoneId, account_id: wabaId, display_name: `${info.verified_name || ""} ${info.display_phone_number || ""}`.trim(),
            token_enc: encryptToken(token), verified_at: new Date().toISOString(), enabled: true, last_error: "",
            state: { onboardedAt: new Date().toISOString(), isOnBizApp: !!info.is_on_biz_app, platformType: info.platform_type || "" },
          });
          await audit(ctx, "whatsapp_connect", phoneId);
          return out({ channel: publicChannel(ch), coexistence: !!info.is_on_biz_app });
        } catch (err) {
          await channelError("whatsapp", "Onboarding: " + err.message);
          return res.status(200).json({ ok: false, error: metaMessage(err) });
        }
      }
      case "whatsappSync": {
        // Contacts and history can each be requested ONCE, within 24 h of onboarding.
        if (ownerOnly()) return;
        const type = body.type === "history" ? "history" : "smb_app_state_sync";
        const ch = await getChannel("whatsapp");
        if (!ch?.token_enc) return res.status(200).json({ ok: false, error: "Connect WhatsApp first." });
        const state = { ...(ch.state || {}) };
        if (state[`requested_${type}`]) return res.status(200).json({ ok: false, error: "Meta only allows this once per onboarding — it was already requested." });
        try {
          const r = await startSmbSync(ch.external_id, decryptToken(ch.token_enc), type);
          state[`requested_${type}`] = { at: new Date().toISOString(), requestId: r.request_id || "" };
          await upsertChannel("whatsapp", { state, last_sync_at: new Date().toISOString(), last_error: "" });
          await audit(ctx, "whatsapp_sync", type);
          return out({ channel: publicChannel(await getChannel("whatsapp")) });
        } catch (err) {
          await channelError("whatsapp", "Sync: " + err.message);
          return res.status(200).json({ ok: false, error: metaMessage(err) });
        }
      }
      case "disconnect": {
        if (ownerOnly()) return;
        if (!CHANNELS.includes(body.channel)) return res.status(400).json({ ok: false, error: "Unknown channel." });
        await upsertChannel(body.channel, { enabled: false, token_enc: "", verified_at: null, state: { disconnectedAt: new Date().toISOString() } });
        await audit(ctx, "disconnect", body.channel);
        return out({ note: body.channel === "whatsapp" ? "Sorin stopped reading WhatsApp. To fully disconnect, open the WhatsApp Business app → Settings → Account → Business Platform → Disconnect." : "Sorin stopped reading this channel. Remove the app from the Page's settings in Meta Business Suite to revoke access completely." });
      }
      case "retryFailed": {
        if (ownerOnly()) return;
        const failed = await sql`SELECT id, payload FROM comm_events WHERE status = 'failed' ORDER BY received_at LIMIT 50`;
        let okCount = 0;
        for (const e of failed) { try { await processEvent(e.id, e.payload); okCount++; } catch (_) { /* recorded */ } }
        return out({ retried: failed.length, succeeded: okCount });
      }
      case "deleteConversation": {
        if (ownerOnly()) return;
        const okDel = await deleteContactData(String(body.contactId || ""), ctx);
        return out({ deleted: okDel });
      }
      case "exportConversation": {
        if (ownerOnly()) return;
        const contact = await getContact(String(body.contactId || ""));
        if (!contact) return res.status(404).json({ ok: false, error: "Conversation not found." });
        const msgs = await messagesForContacts([contact.id], { limit: 5000 });
        await audit(ctx, "export_conversation", contact.id, { messages: msgs.length });
        const text = msgs.map((m) => `${new Date(m.sent_at).toISOString()} [${m.channel}] ${m.direction === "in" ? contact.display_name || "Customer" : "JQ Electronics"}: ${m.body}`).join("\n");
        return out({ filename: `conversation-${contact.id}.txt`, text });
      }
      case "loadDemo": {
        if (ownerOnly()) return;
        const r = await loadDemoData();
        for (const id of r.contacts) await refreshContact(id, { settings });
        await audit(ctx, "load_demo", "", { messages: r.inserted });
        return out({ inserted: r.inserted });
      }
      case "removeDemo": {
        if (ownerOnly()) return;
        return out({ removedContacts: await removeDemoData(ctx) });
      }
      case "auditLog": {
        if (ownerOnly()) return;
        return out({ entries: await sql`SELECT * FROM ci_audit ORDER BY at DESC LIMIT 200` });
      }
      default:
        return res.status(400).json({ ok: false, error: "Unknown action" });
    }
  } catch (err) {
    console.error("Customer Intelligence error:", err?.message || err);
    if (!res.headersSent) return res.status(500).json({ ok: false, error: "Customer Intelligence hit an error. The rest of the app is unaffected." });
  }
}

function metaMessage(err) {
  if (!(err instanceof MetaError)) return "Something went wrong talking to Meta.";
  if (err.kind === "auth") return "Meta rejected the access token — it may have expired or been revoked. Reconnect.";
  if (err.kind === "permission") return `Meta says this app doesn't have permission yet (${err.message}). This usually needs App Review / Advanced Access.`;
  if (err.kind === "rate") return "Meta's rate limit was reached — try again in a few minutes.";
  return "Meta: " + err.message;
}

function publicChannel(ch) {
  if (!ch) return null;
  return {
    id: ch.id, enabled: ch.enabled, externalId: ch.external_id, accountId: ch.account_id || undefined, name: ch.display_name,
    hasToken: !!ch.token_enc, verifiedAt: ch.verified_at, lastEventAt: ch.last_event_at, lastSyncAt: ch.last_sync_at,
    lastError: ch.last_error || "", lastErrorAt: ch.last_error_at, state: ch.state || {},
  };
}

async function connections(req) {
  const cfg = metaConfig();
  const channels = Object.fromEntries(await Promise.all(CHANNELS.map(async (id) => [id, publicChannel(await getChannel(id))])));
  const failed = await sql`SELECT id, received_at, source, attempts, error FROM comm_events WHERE status = 'failed' ORDER BY received_at DESC LIMIT 20`;
  const [usage] = await sql`SELECT COUNT(*)::int AS events, COUNT(*) FILTER (WHERE received_at > now() - interval '30 days')::int AS last30 FROM comm_events`;
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  return {
    config: cfg,
    webhookUrl: host ? `https://${host}/api/meta` : "/api/meta",
    channels,
    failedEvents: failed,
    usage: { webhookEvents: usage.events, webhookEventsLast30Days: usage.last30, metaCostUsd: 0, note: "Read-only use is free: Meta doesn't charge for messages customers send, Messenger is free, and messages your staff send from the WhatsApp Business app stay free. Sorin never sends messages through the API." },
    appId: process.env.META_APP_ID || "", esConfigId: process.env.META_ES_CONFIG_ID || "", graphVersion: cfg.graphVersion,
  };
}

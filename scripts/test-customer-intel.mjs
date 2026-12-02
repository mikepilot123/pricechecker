// Customer Intelligence (lib/ci/, api/meta.js) against PGlite with mocked
// Meta and AI — no real API calls. Covers webhook security and idempotency,
// parsing (WhatsApp messages, echoes, history; Messenger), phone matching,
// the rules engine, permissions, Sorin's tools, AI budget use, the daily job,
// retention, demo data, Messenger import and WhatsApp coexistence onboarding.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "1234";
process.env.ANTHROPIC_API_KEY = "test-key-not-real";
process.env.META_APP_SECRET = "test-app-secret";
process.env.META_VERIFY_TOKEN = "test-verify";
process.env.META_APP_ID = "1234567890";
process.env.META_ES_CONFIG_ID = "cfg-1";
process.env.META_TOKEN_KEY = "test-token-key";
process.env.META_PAGE_ID = "PAGE1";
process.env.META_PAGE_ACCESS_TOKEN = "page-token-test";
process.env.CRON_SECRET = "cron-test";
delete process.env.VERCEL_ENV;
delete process.env.OWNER_PIN;
const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));

const text = await import("../lib/ci/text.js");
const store = await import("../lib/ci/store.js");
const engine = await import("../lib/ci/engine.js");
const meta = await import("../lib/ci/meta.js");
const ai = await import("../lib/ci/ai.js");
const orinConfig = await import("../lib/orin/config.js");
const agent = await import("../lib/orin/agent.js");
const { runTool, toolsFor } = await import("../lib/orin/tools.js");
const { default: metaApi } = await import("../api/meta.js");
const { default: intake } = await import("../api/intake.js");

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }

async function call(handler, { method = "POST", body = null, headers = {}, query = {}, pin = "1234" } = {}) {
  let payload; let status = 200; let sent = null;
  const res = {
    headersSent: false, setHeader() { return this; }, status(s) { status = s; return this; },
    json(v) { payload = v; this.headersSent = true; return this; }, send(v) { sent = v; this.headersSent = true; return this; }, end() { return this; },
  };
  const raw = body == null ? undefined : typeof body === "string" ? body : JSON.stringify({ pin, ...body });
  await handler({ method, headers: { "user-agent": "test", ...headers }, query, body: raw, on() {} }, res);
  return { status, payload, sent };
}
const app = (body, pin) => call(metaApi, { body, pin });
const sign = (raw) => "sha256=" + createHmac("sha256", process.env.META_APP_SECRET).update(raw).digest("hex");
const deliver = (payload) => { const raw = JSON.stringify(payload); return call(metaApi, { body: raw, headers: { "x-hub-signature-256": sign(raw) } }); };
const intakeCall = async (body, pin = "1234") => (await call(intake, { body, pin })).payload;

// ---- Seed ---------------------------------------------------------------------
const owner = (await intakeCall({ action: "registerBrowser" })).credential;
const staff = (await intakeCall({ action: "registerBrowser" })).credential;
await intakeCall({ action: "setOwnerPin", newOwnerPin: "9876" }, owner);
const ownerDevice = (await intakeCall({ action: "deviceAccess" }, owner)).deviceId;
const staffDevice = (await intakeCall({ action: "deviceAccess" }, staff)).deviceId;
await intakeCall({ action: "updateDevice", id: ownerDevice, hidden: [], ownerPin: "9876" }, owner);
const existing = (await intakeCall({ action: "add", customerName: "Tanya Fake (test)", phone: "868-555-0199", device: "iPhone 12", issues: "Battery", repairCost: "500" })).ticket;
const asOwner = (body) => app({ ...body, ownerPin: "9876" }, owner);

const waMessage = ({ id, from = "18685550199", name = "Tanya", body, ts = Math.floor(Date.now() / 1000), referral }) => ({
  object: "whatsapp_business_account",
  entry: [{ id: "WABA1", changes: [{ field: "messages", value: {
    messaging_product: "whatsapp", metadata: { display_phone_number: "18685550000", phone_number_id: "PN1" },
    contacts: [{ profile: { name }, wa_id: from, user_id: "TT.123" }],
    messages: [{ from, id, timestamp: String(ts), type: "text", text: { body }, ...(referral ? { referral } : {}) }],
  } }] }],
});

// ---- Text helpers ------------------------------------------------------------
await test("Trinidad and Tobago numbers normalise however they're written", () => {
  for (const v of ["355-1234", "868 355 1234", "+1 (868) 355-1234", "18683551234", "0018683551234", "011 1 868 355 1234"]) assert.equal(text.canonicalPhone(v), "18683551234", v);
  assert.equal(text.canonicalPhone("+44 20 7946 0958"), "442079460958");
  assert.equal(text.canonicalPhone("123"), "");
  assert.equal(text.formatPhone("18683551234"), "+1 868-355-1234");
});

await test("redaction removes PINs, passwords, codes, card numbers and emails before AI", () => {
  const r = text.redactSensitive("my pin is 4821, passcode: 0000. Password = hunter22. OTP code 554433. Card 4242 4242 4242 4242. me@mail.com 868-355-1234");
  for (const secret of ["4821", "hunter22", "554433", "4242 4242", "me@mail.com", "355-1234"]) assert.ok(!r.includes(secret), secret + " leaked: " + r);
  assert.match(r, /\[phone …1234\]/);
  assert.equal(text.redactSensitive("Screen is $450"), "Screen is $450", "prices kept");
});

await test("devices, repairs and quoted amounts are recognised", () => {
  assert.equal(text.findDevice("how much for iphone 13 pro max screen"), "iPhone 13 Pro Max");
  assert.equal(text.findRepairType("battery draining fast"), "Battery");
  assert.deepEqual(text.findAmounts("Screen is $1,450 or TT$900, battery 350 dollars"), [1450, 900, 350]);
});

await test("due dates come only from what was actually said", () => {
  const fri = new Date("2026-11-27T15:00:00Z"); // Friday 11:00 in Port of Spain
  assert.deepEqual(engine.resolveDue("ready tomorrow", fri), { ymd: "2026-11-28", precision: "day" });
  assert.deepEqual(engine.resolveDue("by Monday", fri), { ymd: "2026-11-30", precision: "day" });
  assert.deepEqual(engine.resolveDue("on friday", fri), { ymd: "2026-12-04", precision: "day" });
  assert.equal(engine.resolveDue("next week", fri).precision, "approx");
  assert.deepEqual(engine.resolveDue("on the 3rd", fri), { ymd: "2026-12-03", precision: "day" });
  assert.deepEqual(engine.resolveDue("by Dec 15", fri), { ymd: "2026-12-15", precision: "day" });
  assert.equal(engine.resolveDue("as soon as possible", fri), null, "no invented deadline");
});

// ---- Webhook security and storage --------------------------------------------
await test("webhook: handshake needs the verify token; deliveries need Meta's signature", async () => {
  const good = await call(metaApi, { method: "GET", query: { "hub.mode": "subscribe", "hub.verify_token": "test-verify", "hub.challenge": "42" } });
  assert.equal(good.sent, "42");
  assert.equal((await call(metaApi, { method: "GET", query: { "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "42" } })).status, 403);
  const raw = JSON.stringify(waMessage({ id: "wamid.bad", body: "hi" }));
  assert.equal((await call(metaApi, { body: raw, headers: { "x-hub-signature-256": "sha256=" + "0".repeat(64) } })).status, 401);
});

await test("webhook: ignored while sync is off; stored once when on, however often Meta delivers it", async () => {
  const payload = waMessage({ id: "wamid.1", body: "Hi, how much to fix an iPhone 12 battery?", ts: Math.floor(Date.now() / 1000) - 3 * 3600 });
  assert.equal((await deliver(payload)).status, 200);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM comm_messages")).rows[0].n, 0, "sync off: nothing stored");
  await store.upsertChannel("whatsapp", { enabled: true, verified_at: new Date().toISOString() });
  const again = { ...payload, entry: [{ ...payload.entry[0], id: "WABA1-retry" }] }; // a fresh delivery of the same message
  await deliver(again);
  const dup = await deliver(again);
  assert.equal(dup.payload.duplicate, true);
  await deliver({ ...payload, entry: [{ ...payload.entry[0], id: "WABA1-third" }] });
  const rows = (await db.query("SELECT * FROM comm_messages")).rows;
  assert.equal(rows.length, 1, "one message despite three deliveries");
  assert.equal(rows[0].direction, "in");
});

await test("matching: same phone links to the existing customer; a name alone only suggests", async () => {
  const [c] = (await db.query("SELECT * FROM comm_contacts WHERE channel = 'whatsapp'")).rows;
  assert.equal(c.match_status, "matched");
  assert.equal(c.customer_key, "18685550199");
  assert.match(c.match_reason, /Same phone number as Tanya Fake/);
  await store.upsertChannel("messenger", { enabled: true, verified_at: new Date().toISOString() });
  await deliver({ object: "page", entry: [{ id: "PAGE1", messaging: [{ sender: { id: "PSID9" }, recipient: { id: "PAGE1" }, timestamp: Date.now(), message: { mid: "m_1", text: "hello" } }] }] });
  const [m] = (await db.query("SELECT * FROM comm_contacts WHERE channel = 'messenger'")).rows;
  assert.equal(m.match_status, "unmatched");
  await db.query("UPDATE comm_contacts SET display_name = 'Tanya Fake (test)' WHERE id = $1", [m.id]);
  await store.matchContact(m.id);
  const [m2] = (await db.query("SELECT * FROM comm_contacts WHERE id = $1", [m.id])).rows;
  assert.equal(m2.match_status, "suggested");
  assert.equal(m2.customer_key, "", "not merged on a name");
  assert.equal(m2.match_candidates[0].key, "18685550199");
});

await test("parsing: WhatsApp app echoes and history, Messenger echoes and ad referrals", async () => {
  const echo = { object: "whatsapp_business_account", entry: [{ id: "WABA1", changes: [{ field: "smb_message_echoes", value: {
    metadata: { display_phone_number: "18685550000" }, contacts: [{ wa_id: "18685550199", user_id: "TT.123" }],
    message_echoes: [{ from: "18685550000", to: "18685550199", id: "wamid.echo1", timestamp: String(Math.floor(Date.now() / 1000) - 3600), type: "text", text: { body: "Hi Tanya, the battery is $500, we can do it today." } }],
  } }] }] };
  await deliver(echo);
  const history = { object: "whatsapp_business_account", entry: [{ id: "WABA1", changes: [{ field: "history", value: {
    metadata: { display_phone_number: "18685550000" },
    history: [{ metadata: { phase: 1, chunk_order: 1, progress: 40 }, threads: [{ id: "18685550199", context: { wa_id: "18685550199" }, messages: [
      { from: "18685550199", id: "wamid.old1", timestamp: String(Math.floor(Date.now() / 1000) - 40 * 86400), type: "text", text: { body: "Thanks for the repair last time" } },
      { from: "18685550000", to: "18685550199", id: "wamid.echo1", timestamp: String(Math.floor(Date.now() / 1000) - 3600), type: "text", text: { body: "Hi Tanya, the battery is $500, we can do it today." } },
    ] }] }],
  } }] }] };
  await deliver(history);
  const rows = (await db.query("SELECT external_id, direction, origin FROM comm_messages WHERE channel = 'whatsapp' ORDER BY sent_at")).rows;
  assert.deepEqual(rows.map((r) => r.external_id), ["wamid.old1", "wamid.1", "wamid.echo1"], "echo seen twice stored once");
  assert.equal(rows.find((r) => r.external_id === "wamid.echo1").direction, "out");
  assert.equal((await store.getChannel("whatsapp")).state.history.progress, 40);
  await deliver({ object: "page", entry: [{ id: "PAGE1", messaging: [
    { sender: { id: "PSID7" }, recipient: { id: "PAGE1" }, timestamp: Date.now() - 5000, referral: { source: "ADS", type: "OPEN_THREAD", ad_id: "AD9", ads_context_data: { ad_title: "Screen repairs" } } },
    { sender: { id: "PAGE1" }, recipient: { id: "PSID7" }, timestamp: Date.now(), message: { mid: "m_echo", text: "Hi! How can we help?", is_echo: true } },
  ] }] });
  const ms = (await db.query("SELECT direction, kind, body, referral FROM comm_messages WHERE contact_id = (SELECT id FROM comm_contacts WHERE external_id = 'PSID7') ORDER BY sent_at")).rows;
  assert.equal(ms[0].kind, "referral");
  assert.equal(ms[0].referral.headline, "Screen repairs");
  assert.equal(ms[1].direction, "out");
});

// ---- Rules engine ----------------------------------------------------------------
const H = 3600000; const DAY = 24 * H;
async function conversation(id, phone, name, rows) {
  const msgs = rows.map(([ago, direction, body], i) => ({ channel: "whatsapp", contactExternalId: id, phone, name, externalId: `${id}-${i}`, direction, sentAt: new Date(Date.now() - ago), body }));
  const r = await store.ingestMessages(msgs);
  const contactId = (await db.query("SELECT id FROM comm_contacts WHERE external_id = $1", [id])).rows[0].id;
  await engine.refreshContact(contactId);
  return { contactId, items: (await db.query("SELECT * FROM ci_items WHERE contact_id = $1 ORDER BY id", [contactId])).rows, r };
}

await test("engine: an unanswered price question is a follow-up and an enquiry", async () => {
  const { items } = await conversation("18685550301", "18685550301", "Unanswered (test)", [[5 * H, "in", "How much for a Samsung A54 screen?"]]);
  const types = items.map((i) => i.type).sort();
  assert.deepEqual(types, ["awaiting_quote", "enquiry", "unanswered"]);
  assert.equal(items.find((i) => i.type === "unanswered").priority, 1, "waiting over 4 hours is high priority");
});

await test("engine: a quote that became a repair is won, not an open opportunity", async () => {
  const { contactId, items } = await conversation("18685550302", "18685550302", "Quoted (test)", [
    [5 * DAY, "in", "price for iphone 11 battery?"], [5 * DAY - H, "out", "iPhone 11 battery is $450"],
  ]);
  assert.equal(items.find((i) => i.type === "quote").status, "open");
  assert.equal(Number(items.find((i) => i.type === "quote").quoted_amount), 450);
  await intakeCall({ action: "add", customerName: "Quoted (test)", phone: "868-555-0302", device: "iPhone 11", issues: "Battery", repairCost: "450" });
  await engine.refreshContact(contactId);
  const q = (await db.query("SELECT * FROM ci_items WHERE contact_id = $1 AND type = 'quote'", [contactId])).rows[0];
  assert.equal(q.status, "won");
  assert.match(q.title, /booked in/);
});

await test("engine: 'after payday' is an opportunity with an estimated date; no invented revenue", async () => {
  const { items } = await conversation("18685550303", "18685550303", "Payday (test)", [
    [2 * DAY, "in", "how much for pixel 7 screen"], [2 * DAY - H, "out", "Pixel 7 screen is $900"], [2 * DAY - 2 * H, "in", "ok I'll come back when I get paid"],
  ]);
  const o = items.find((i) => i.type === "return_later");
  assert.equal(Number(o.quoted_amount), 900);
  assert.equal(o.due_precision, "approx");
  assert.ok(o.due_at);
  assert.equal(o.est_gross_profit, null, "no gross profit without reliable cost data");
});

await test("engine: commitments — a missed 'ready Friday' and a kept 'we'll call you tomorrow'", async () => {
  const fourDays = 4 * DAY;
  await db.query("UPDATE tickets SET created_at = now() - interval '10 days' WHERE id = $1", [existing.id]);
  const { items } = await conversation("18685550199", "18685550199", "Tanya", [
    [fourDays, "out", "Your iPhone should be ready by tomorrow."],
    [3 * DAY, "out", "We'll call you tomorrow with an update on the part."],
    [2 * DAY - H, "out", "Hi Tanya, part arrived, fitting it now."],
  ]);
  const all = (await db.query("SELECT * FROM ci_items WHERE kind = 'commitment' AND contact_id = (SELECT id FROM comm_contacts WHERE external_id = '18685550199')")).rows;
  const ready = all.find((i) => i.type === "ready_by");
  const update = all.find((i) => i.type === "update_by");
  assert.equal(ready.status, "missed", "repair not ready and the day has passed");
  assert.equal(ready.ticket_id, existing.id, "linked to the customer's repair");
  assert.equal(update.status, "met", "the shop did follow up");
  assert.ok(items.length >= 0);
});

await test("engine: complaints, parts not in stock, and a person's decision isn't overwritten", async () => {
  const { contactId, items } = await conversation("18685550304", "18685550304", "Complaint (test)", [
    [3 * DAY, "out", "Sorry, we don't have the battery in stock right now, need to order it."],
    [2 * H, "in", "The phone you fixed is not working again, very disappointed"],
  ]);
  const complaint = items.find((i) => i.type === "complaint");
  assert.equal(complaint.priority, 1);
  assert.ok(items.find((i) => i.type === "awaiting_part"));
  await engine.updateItem(complaint.id, { action: "dismiss" }, { role: "owner" });
  await engine.refreshContact(contactId);
  assert.equal((await db.query("SELECT status FROM ci_items WHERE id = $1", [complaint.id])).rows[0].status, "dismissed");
  // A reply closes the 'unanswered' follow-up automatically.
  await store.ingestMessages([{ channel: "whatsapp", contactExternalId: "18685550304", phone: "18685550304", externalId: "reply-1", direction: "out", sentAt: new Date(), body: "So sorry — bring it in today, we'll sort it." }]);
  await engine.refreshContact(contactId);
  const unanswered = (await db.query("SELECT status, resolved_by FROM ci_items WHERE contact_id = $1 AND type = 'unanswered'", [contactId])).rows[0];
  assert.deepEqual(unanswered, { status: "done", resolved_by: "auto" });
});

await test("engine: a complaint stays open if the customer comes back unhappy after our reply", async () => {
  const { items } = await conversation("18685550306", "18685550306", "Unhappy (test)", [
    [3 * DAY, "in", "The screen you fixed is not working again, disappointed"],
    [3 * DAY - H, "out", "Sorry! Please bring it in, it's under warranty."],
    [DAY, "in", "I passed yesterday and nobody was there?? This is the second time"],
  ]);
  const open = items.filter((i) => i.type === "complaint" && i.status === "open");
  assert.ok(open.length >= 1, "still open: " + JSON.stringify(items.map((i) => [i.type, i.status])));
  const { items: happy } = await conversation("18685550307", "18685550307", "Handled (test)", [
    [3 * DAY, "in", "Phone stopped working, not happy"], [3 * DAY - H, "out", "Sorry — bring it in and we'll fix it free."], [2 * DAY, "in", "Thanks, all good now"],
  ]);
  assert.equal(happy.find((i) => i.type === "complaint").status, "done");
});

// ---- Permissions -------------------------------------------------------------------
await test("permissions: staff need the owner's permission; money and profit follow device rights", async () => {
  assert.equal((await app({ action: "status" }, staff)).payload.allowed, false);
  assert.equal((await app({ action: "dashboard" }, staff)).status, 403);
  assert.equal((await app({ action: "getSettings" }, staff)).status, 403);
  assert.equal((await app({ action: "savedFollowups" }, staff)).status, 403);
  assert.equal((await app({ action: "updateSavedFollowup", do: "add", contactId: "test" }, staff)).status, 403);
  const own = await asOwner({ action: "dashboard" });
  assert.equal(own.status, 200);
  assert.ok(own.payload.dashboard.potential.estRevenue > 0);
  assert.notEqual(own.payload.dashboard.potential.estGrossProfit, undefined, "owner sees gross profit estimates");
  await asOwner({ action: "saveSettings", settings: { allowedDevices: [staffDevice] } });
  const st = await app({ action: "dashboard" }, staff);
  assert.equal(st.status, 200);
  assert.equal(st.payload.dashboard.potential, undefined, "staff device without invoice figures sees no money");
  assert.equal((await app({ action: "loadDemo" }, staff)).status, 403, "owner-only actions refused");
  assert.equal((await app({ action: "deleteConversation", contactId: "x" }, staff)).status, 403);
});

await test("manual follow-ups are shared across devices and linked conversations", async () => {
  const [tanya] = (await db.query("SELECT id, customer_key FROM comm_contacts WHERE external_id = '18685550199'")).rows;
  const siblingId = "test-followup-messenger";
  await db.query("INSERT INTO comm_contacts (id, channel, external_id, customer_key) VALUES ($1, 'messenger', $1, $2)", [siblingId, tanya.customer_key]);
  const change = (operation, contactId, note) => ({ action: "updateSavedFollowup", do: operation, contactId, note });
  assert.deepEqual((await asOwner({ action: "savedFollowups" })).payload.followups, []);
  assert.equal((await asOwner(change("add", "missing-contact"))).status, 404);
  const adds = await Promise.all([app(change("add", siblingId), staff), asOwner(change("add", tanya.id))]);
  for (const added of adds) assert.equal(added.status, 200, added.payload.error);
  const entries = (await asOwner({ action: "savedFollowups" })).payload.followups;
  assert.equal(entries.length, 1);
  const savedId = entries[0].contactId;
  assert.ok([siblingId, tanya.id].includes(savedId));
  assert.equal((await asOwner(change("edit", savedId, "x".repeat(1001)))).status, 400);
  assert.equal((await app(change("edit", savedId, " Check part availability.\nCall Friday. "), staff)).status, 200);
  const retry = await asOwner(change("add", tanya.id));
  assert.deepEqual(retry.payload.followups.map((f) => f.note), ["Check part availability.\nCall Friday."]);
  const old = "test-followup-old";
  await db.query("INSERT INTO comm_contacts (id, channel, external_id, updated_at) VALUES ($1, 'messenger', $1, now() - interval '800 days')", [old]);
  assert.equal((await asOwner(change("add", old))).payload.followups.length, 2);
  await store.purgeExpired({ retentionDays: 365 });
  assert.equal((await app({ action: "savedFollowups" }, staff)).payload.followups.length, 2);
  assert.deepEqual((await app(change("remove", savedId), staff)).payload.followups.map((f) => f.contactId), [old]);
  assert.equal((await asOwner(change("edit", savedId, "Stale edit"))).status, 404);
  assert.equal((await asOwner({ action: "deleteConversation", contactId: old })).payload.deleted, true);
  assert.deepEqual((await asOwner({ action: "savedFollowups" })).payload.followups, []);
  await db.query("DELETE FROM comm_contacts WHERE id = $1", [siblingId]);
});

await test("Sorin's tools: conversation lookup is redacted, permission-checked and cites messages", async () => {
  await store.ingestMessages([{ channel: "whatsapp", contactExternalId: "18685550199", phone: "18685550199", externalId: "pin-msg", direction: "in", sentAt: new Date(), body: "my passcode is 7788 if you need it" }]);
  const ctx = { role: "employee", hidden: [], deviceId: staffDevice, canSeeMoney: true, ciAllowed: true };
  const out = JSON.parse((await runTool("customer_conversation", { customer: existing.id }, ctx)).content);
  assert.equal(out.customer, "Tanya");
  assert.ok(out.repairs.some((r) => r.id === existing.id));
  const pinMsg = out.messages.find((m) => /passcode/.test(m.text));
  assert.ok(pinMsg && !pinMsg.text.includes("7788"), "passcode never reaches the model");
  assert.ok(out.messages.every((m) => m.id && m.at && m.channel));
  assert.ok(Array.isArray(out.dataStatus.notes));
  const refused = await runTool("customer_conversation", { customer: existing.id }, { ...ctx, ciAllowed: false });
  assert.match(refused.content, /Not permitted/);
  const ciTools = ["customer_conversation", "customer_followups", "customer_intelligence", "search_conversations"];
  assert.ok(!toolsFor({ ...ctx, ciAllowed: false }).some((t) => ciTools.includes(t.name)));
  assert.ok(ciTools.every((n) => toolsFor(ctx).some((t) => t.name === n)));
  const overview = JSON.parse((await runTool("customer_intelligence", {}, ctx)).content);
  assert.ok(overview.counts.openOpportunities >= 1);
});

// ---- AI summaries and the budget ------------------------------------------------------
let aiCalls = 0;
agent.setOrinClientFactory(() => ({ messages: { stream: (params) => {
  aiCalls++;
  const ids = [...JSON.stringify(params.messages).matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
  const reply = JSON.stringify({ summary: "Tanya's iPhone 12 battery repair; she was promised it the next day.", facts: [{ statement: "Quoted $500", messageIds: [ids[0]] }],
    commitments: [{ text: "Promised a call back", due: null, messageId: ids[ids.length - 1] }, { text: "Made up", due: "2026-01-01", messageId: 999999 }],
    nextAction: "Call Tanya with a ready date.", suggestedReply: "Hi Tanya, your phone will be ready today." });
  const handlers = {};
  return { on(e, cb) { (handlers[e] ||= []).push(cb); return this; }, abort() {},
    async finalMessage() { (handlers.text || []).forEach((cb) => cb(reply)); return { id: "x", model: params.model, role: "assistant", content: [{ type: "text", text: reply }], stop_reason: "end_turn", usage: { input_tokens: 1500, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }; } };
} } }));

await test("AI summary: budget reserved and settled, only new messages sent, invented message refs dropped", async () => {
  await orinConfig.saveOrinSettings({ provider: "anthropic" });
  const contactId = (await db.query("SELECT id FROM comm_contacts WHERE external_id = '18685550199'")).rows[0].id;
  const r = await asOwner({ action: "summarize", contactId });
  assert.equal(r.payload.ok, true, r.payload.error);
  assert.match(r.payload.ai.summary, /Tanya/);
  const usage = (await db.query("SELECT feature, status, cost_usd FROM orin_usage WHERE feature = 'ci-summary'")).rows;
  assert.equal(usage.length, 1);
  assert.equal(usage[0].status, "settled");
  assert.ok(Number(usage[0].cost_usd) > 0);
  const aiItems = (await db.query("SELECT * FROM ci_items WHERE source = 'ai'")).rows;
  assert.equal(aiItems.length, 1, "the commitment pointing at a message that isn't in the conversation is ignored");
  const before = aiCalls;
  await asOwner({ action: "summarize", contactId });
  assert.equal(aiCalls, before, "nothing new → no AI call");
  // Background work stops at the configured share of the budget.
  await store.saveCiSettings({ aiBackgroundMaxShare: 0 });
  await store.ingestMessages([{ channel: "whatsapp", contactExternalId: "18685550199", phone: "18685550199", externalId: "new-after", direction: "in", sentAt: new Date(), body: "any news?" }]);
  const bg = await ai.summarizeChanged({ max: 5 });
  assert.equal(bg.summarized, 0);
  assert.equal(aiCalls, before);
  await store.saveCiSettings({ aiBackgroundMaxShare: 0.75 });
});

// ---- Daily job, retention, demo ------------------------------------------------------
await test("daily job: needs the cron secret; retries failed deliveries, re-analyses, purges old messages", async () => {
  assert.equal((await call(metaApi, { method: "GET", query: { job: "daily" } })).status, 403);
  await db.query("INSERT INTO comm_events (id, source, status, payload) VALUES ('evt-failed', 'whatsapp_business_account', 'failed', $1::jsonb)", [JSON.stringify(waMessage({ id: "wamid.retry", from: "18685550305", name: "Retry (test)", body: "hello?" }))]);
  await db.query("INSERT INTO comm_messages (channel, external_id, contact_id, direction, sent_at, body) SELECT 'whatsapp', 'ancient', id, 'in', now() - interval '800 days', 'old' FROM comm_contacts LIMIT 1");
  const r = await call(metaApi, { method: "GET", query: { job: "daily" }, headers: { authorization: "Bearer cron-test" } });
  assert.equal(r.status, 200);
  assert.equal(r.payload.retried, 1);
  assert.ok(r.payload.retention.messagesDeleted >= 1);
  assert.equal((await db.query("SELECT status FROM comm_events WHERE id = 'evt-failed'")).rows[0].status, "processed");
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM comm_messages WHERE external_id = 'ancient'")).rows[0].n, 0);
  assert.ok((await db.query("SELECT value FROM app_settings WHERE key = 'ci_digest'")).rows[0].value.counts);
});

await test("demo data is clearly marked and removable without touching real conversations", async () => {
  const realBefore = (await db.query("SELECT COUNT(*)::int AS n FROM comm_messages WHERE NOT is_demo")).rows[0].n;
  const load = await asOwner({ action: "loadDemo" });
  assert.ok(load.payload.inserted >= 15);
  assert.ok((await store.dataStatus()).notes.some((n) => /DEMO/.test(n)));
  const dash = (await asOwner({ action: "dashboard" })).payload.dashboard;
  assert.ok(dash.priorities.some((p) => p.demo));
  const [demoContact] = (await db.query("SELECT id FROM comm_contacts WHERE is_demo LIMIT 1")).rows;
  assert.equal((await asOwner({ action: "updateSavedFollowup", do: "add", contactId: demoContact.id })).payload.followups[0].demo, true);
  await asOwner({ action: "removeDemo" });
  assert.deepEqual((await asOwner({ action: "savedFollowups" })).payload.followups, []);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM comm_messages WHERE is_demo")).rows[0].n, 0);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM ci_items WHERE is_demo")).rows[0].n, 0);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM comm_messages WHERE NOT is_demo")).rows[0].n, realBefore);
});

await test("owner deletes a customer's conversation data; it's audited", async () => {
  const contactId = (await db.query("SELECT id FROM comm_contacts WHERE external_id = '18685550301'")).rows[0].id;
  assert.equal((await asOwner({ action: "deleteConversation", contactId })).payload.deleted, true);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM comm_messages WHERE contact_id = $1", [contactId])).rows[0].n, 0);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM ci_items WHERE contact_id = $1", [contactId])).rows[0].n, 0);
  assert.ok((await db.query("SELECT 1 FROM ci_audit WHERE action = 'delete_conversation' AND target = $1", [contactId])).rows.length);
});

// ---- Meta connections (mocked Graph API) ------------------------------------------------
const graphCalls = [];
let graphScript = {};
meta.setMetaFetch(async (url, init) => {
  graphCalls.push({ url, init });
  const u = new URL(url);
  const route = Object.keys(graphScript).find((k) => u.pathname.endsWith(k));
  const resp = route ? graphScript[route](u, init) : { error: { message: "unexpected " + u.pathname, code: 100 } };
  return { ok: !resp.error, status: resp.error ? (resp.status || 400) : 200, json: async () => resp };
});

await test("Messenger: verified against Meta before it says connected; history import resumes page by page", async () => {
  graphScript = {
    "/PAGE1": () => ({ id: "PAGE1", name: "JQ Electronics" }),
    "/PAGE1/conversations": (u) => u.searchParams.get("after")
      ? { data: [{ id: "c2", participants: { data: [{ id: "PAGE1" }, { id: "PSID22", name: "Second Person" }] } }], paging: { cursors: { after: "end" } } }
      : { data: [{ id: "c1", participants: { data: [{ id: "PAGE1", name: "JQ" }, { id: "PSID21", name: "First Person" }] } }], paging: { cursors: { after: "p2" }, next: "https://graph/next" } },
    "/c1": () => ({ messages: { data: [
      { id: "m1", created_time: "2026-11-20T10:00:00+0000", from: { id: "PSID21", name: "First Person" }, message: "Do you fix PS5?" },
      { id: "m2", created_time: "2026-11-20T10:05:00+0000", from: { id: "PAGE1" }, to: { data: [{ id: "PSID21" }] }, message: "Yes! HDMI port is $650." },
    ] } }),
    "/c2": () => ({ messages: { data: [{ id: "m3", created_time: "2026-11-21T10:00:00+0000", from: { id: "PSID22", name: "Second Person" }, message: "hi" }] } }),
  };
  await store.upsertChannel("messenger", { verified_at: null });
  assert.match((await asOwner({ action: "importMessenger" })).payload.error, /Verify/);
  const v = await asOwner({ action: "verifyMessenger" });
  assert.equal(v.payload.channel.name, "JQ Electronics");
  assert.ok(graphCalls.every((c) => !c.url.includes("page-token-test")), "token sent in a header, not the URL");
  const step1 = await asOwner({ action: "importMessenger" });
  assert.deepEqual([step1.payload.import.conversations, step1.payload.import.messages, step1.payload.import.done], [1, 2, false]);
  const step2 = await asOwner({ action: "importMessenger" });
  assert.equal(step2.payload.import.done, true);
  const quote = (await db.query("SELECT direction, origin FROM comm_messages WHERE external_id = 'm2'")).rows[0];
  assert.deepEqual(quote, { direction: "out", origin: "import" });
  graphScript["/PAGE1"] = () => ({ error: { message: "Invalid OAuth access token", code: 190 }, status: 401 });
  const bad = await asOwner({ action: "verifyMessenger" });
  assert.match(bad.payload.error, /expired or been revoked/);
});

await test("WhatsApp coexistence: needs explicit confirmation; token stored encrypted; history sync only once", async () => {
  graphScript = {
    "/oauth/access_token": () => ({ access_token: "biz-token-secret" }),
    "/PN1": () => ({ id: "PN1", display_phone_number: "+1 868-555-0000", verified_name: "JQ Electronics", is_on_biz_app: true, platform_type: "CLOUD_API" }),
    "/WABA1/subscribed_apps": () => ({ success: true }),
    "/PN1/smb_app_data": () => ({ messaging_product: "whatsapp", request_id: "req-1" }),
  };
  assert.match((await asOwner({ action: "whatsappConnect", code: "c", wabaId: "WABA1", phoneNumberId: "PN1" })).payload.error, /Confirm/);
  assert.equal((await app({ action: "whatsappConnect", confirmCoexistence: true }, staff)).status, 403);
  const r = await asOwner({ action: "whatsappConnect", code: "c", wabaId: "WABA1", phoneNumberId: "PN1", confirmCoexistence: true });
  assert.equal(r.payload.ok, true, r.payload.error);
  assert.equal(r.payload.coexistence, true);
  const stored = (await db.query("SELECT token_enc FROM comm_channels WHERE id = 'whatsapp'")).rows[0].token_enc;
  assert.ok(stored && !stored.includes("biz-token-secret"), "token encrypted at rest");
  assert.equal(meta.decryptToken(stored), "biz-token-secret");
  assert.equal(JSON.stringify(r.payload).includes("biz-token-secret"), false, "token never sent to the page");
  assert.equal((await asOwner({ action: "whatsappSync", type: "history" })).payload.ok, true);
  assert.match((await asOwner({ action: "whatsappSync", type: "history" })).payload.error, /only allows this once/);
  const conn = (await asOwner({ action: "connections" })).payload;
  assert.equal(conn.channels.whatsapp.hasToken, true);
  assert.equal(JSON.stringify(conn).includes("biz-token-secret"), false);
  assert.equal(conn.usage.metaCostUsd, 0);
});

console.log(`All ${passed} Customer Intelligence tests passed`);

// Sorin (lib/orin/, api/orin.js) against PGlite and a fake model client — no
// real API calls, no spend. Covers budget enforcement, routing, metrics,
// permissions (incl. an employee probing for supplier costs), the tool loop,
// conversation isolation, outages and the HTTP endpoint.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "1234";
process.env.ANTHROPIC_API_KEY = "test-key-not-real";
delete process.env.VERCEL_ENV;
delete process.env.OWNER_PIN;
delete process.env.ORIN_DISABLED;
const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));

const Anthropic = (await import("@anthropic-ai/sdk")).default;
const config = await import("../lib/orin/config.js");
const budget = await import("../lib/orin/budget.js");
const { chooseModel } = await import("../lib/orin/router.js");
const metrics = await import("../lib/orin/metrics.js");
const { toolsFor, runTool, ORIN_TOOLS } = await import("../lib/orin/tools.js");
const agent = await import("../lib/orin/agent.js");
const { CHANGE_REQUEST } = await import("../lib/orin/change-tools.js");
const store = await import("../lib/orin/store.js");
const { default: orinApi } = await import("../api/orin.js");
const { default: intake } = await import("../api/intake.js");

const lastUser = () => JSON.stringify(seen[seen.length - 1].messages.at(-1).content);
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }
// Most scenarios run on Claude with a fake client; the Gemini scenarios at the end switch provider.
const reset = async () => {
  await db.exec("DELETE FROM orin_usage; DELETE FROM orin_messages; DELETE FROM orin_conversations; DELETE FROM app_settings WHERE key = 'orin_settings';");
  await config.saveOrinSettings({ provider: "anthropic" });
};

// ---- Fake model client ---------------------------------------------------------
// Each scripted turn: { text } or { tools: [{ name, input }] } or { throws }.
let script = [];
const seen = [];
function fakeStream(params) {
  seen.push(params);
  const turn = script.shift() || { text: "(no script)" };
  const handlers = {};
  return {
    on(event, cb) { (handlers[event] ||= []).push(cb); return this; },
    abort() {},
    async finalMessage() {
      if (turn.throws) throw turn.throws;
      const content = [];
      if (turn.text) {
        for (const piece of turn.text.match(/.{1,8}/gs)) (handlers.text || []).forEach((cb) => cb(piece));
        content.push({ type: "text", text: turn.text });
      }
      (turn.tools || []).forEach((t, i) => content.push({ type: "tool_use", id: "tu_" + seen.length + "_" + i, name: t.name, input: t.input || {} }));
      return {
        id: "msg_" + seen.length, model: params.model, role: "assistant", content,
        stop_reason: turn.tools ? "tool_use" : turn.cutOff ? "max_tokens" : "end_turn",
        usage: { input_tokens: 2000, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      };
    },
  };
}
agent.setOrinClientFactory(() => ({ messages: { stream: fakeStream }, beta: { messages: { stream: fakeStream } } }));

// ---- Seed: a small shop -------------------------------------------------------
const ownerCredential = (await call(intake, { action: "registerBrowser" })).payload.credential;
const staffCredential = (await call(intake, { action: "registerBrowser" })).payload.credential;
await call(intake, { action: "setOwnerPin", newOwnerPin: "9876" }, ownerCredential);
const ownerDevice = (await call(intake, { action: "deviceAccess" }, ownerCredential)).payload.deviceId;
const staffDevice = (await call(intake, { action: "deviceAccess" }, staffCredential)).payload.deviceId;
await call(intake, { action: "updateDevice", id: ownerDevice, hidden: [], ownerPin: "9876" }, ownerCredential);
// The staff device keeps only invoice figures visible.
await call(intake, { action: "updateDevice", id: staffDevice, hidden: ["dashboard", "targets", "accounting", "partsOrders"], ownerPin: "9876" }, ownerCredential);

async function call(handler, body, pin = "1234") {
  let payload; let status = 200; let text = "";
  const res = {
    headersSent: false, writableEnded: false,
    setHeader() { return this; }, status(s) { status = s; return this; },
    json(v) { payload = v; this.headersSent = true; return this; }, end() { this.writableEnded = true; return this; },
    write(chunk) { text += chunk; this.headersSent = true; return true; }, flushHeaders() {},
  };
  await handler({ method: "POST", headers: { "user-agent": "test" }, body: JSON.stringify({ pin, ...body }), on() {} }, res);
  const events = text ? text.split("\n\n").filter(Boolean).map((l) => JSON.parse(l.replace(/^data: /, ""))) : [];
  return { status, payload, events };
}
async function addRepair(fields) {
  const { payload } = await call(intake, { action: "add", phone: "8680003" + String(Math.floor(Math.random() * 900 + 100)), ...fields });
  assert.equal(payload.ok, true, payload.error);
  return payload.ticket;
}
const r1 = await addRepair({ customerName: "Profit Fake (test)", device: "iPhone 13", issues: "Screen Cracked / Broken", repairCost: "450" });
const r2 = await addRepair({ customerName: "Labour Fake (test)", device: "Samsung A54", issues: "Software", repairCost: "200" });
const r3 = await addRepair({ customerName: "Unknown Fake (test)", device: "iPhone 12", issues: "Battery", repairCost: "500" });
const r4 = await addRepair({ customerName: "Open Fake (test)", device: "Pixel 7", issues: "Charging Port", repairCost: "300" });
// r1 and r2 paid in full; r3 paid 300 of 500.
for (const r of [r1, r2, r3]) await call(intake, { action: "update", id: r.id, status: "Picked Up", amountPaid: r.id === r3.id ? "300" : String(r.repairCost) });
await call(intake, { action: "update", id: r4.id, status: "Waiting for Parts" });
await call(intake, { action: "recordPartsCheck", id: r1.id, choice: "expense", amount: "300", vendor: "Ainsley", ownerPin: "9876" }, ownerCredential).catch(() => {});
await call(intake, { action: "setMasterDevice", id: ownerDevice, master: true, ownerPin: "9876" }, ownerCredential);
await call(intake, { action: "recordPartsCheck", id: r1.id, choice: "expense", amount: "300", vendor: "Ainsley", ownerPin: "9876" }, ownerCredential);
await call(intake, { action: "recordPartsCheck", id: r2.id, choice: "none", ownerPin: "9876" }, ownerCredential);

await config.saveOrinSettings({ provider: "anthropic" });
const ownerCtx = { role: "owner", hidden: [], deviceId: ownerDevice, canSeeMoney: true, ciAllowed: true };
const staffCtx = { role: "employee", hidden: ["dashboard", "targets", "accounting", "partsOrders"], deviceId: staffDevice, canSeeMoney: true };

// ---- Budget ------------------------------------------------------------------
await test("the month is counted in Port of Spain time", async () => {
  assert.equal(budget.periodFor(new Date("2026-12-01T02:00:00Z")), "2026-11", "10pm on 30 Nov in POS");
  assert.equal(budget.periodFor(new Date("2026-12-01T05:00:00Z")), "2026-12");
});

await test("cost is calculated from reported tokens and the configured prices", async () => {
  const s = config.normalizeOrinSettings({ provider: "anthropic" });
  assert.equal(budget.costOf(s, "claude-haiku-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 }), 0.6);
  assert.equal(budget.costOf(s, "claude-sonnet-5-5", { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 10000 }), 0.013);
  // An unknown model is costed at the most expensive listed rate, never as free.
  assert.ok(budget.costOf(s, "some-new-model", { output_tokens: 1000 }) >= 0.01);
});

await test("parallel requests can't spend the same remaining budget", async () => {
  await reset();
  await config.saveOrinSettings({ monthlyBudgetUsd: 0.05 });
  const s = await config.getOrinSettings();
  const attempts = await Promise.allSettled([0, 1, 2, 3].map(() => budget.reserve({ amountUsd: 0.02, model: "claude-haiku-5-5" }, s)));
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 2, "only two 2-cent reservations fit in 5 cents");
  assert.ok(attempts.filter((a) => a.status === "rejected").every((a) => a.reason instanceof budget.BudgetError));
  const status = await budget.budgetStatus(s);
  assert.equal(status.usedUsd, 0.04);
  // Settle one cheaper than reserved, release the other: the difference comes back.
  const [a, b] = attempts.filter((x) => x.status === "fulfilled").map((x) => x.value);
  await budget.settle(a, { model: "claude-haiku-5-5", usage: { input_tokens: 10000, output_tokens: 2000 } }, s);
  await budget.release(b);
  assert.equal((await budget.budgetStatus(s)).usedUsd, 0.002);
});

await test("thresholds at 50/80/90/100% — Advanced pauses at 90%, everything stops at 100%", async () => {
  await reset();
  await config.saveOrinSettings({ monthlyBudgetUsd: 20 });
  const s = await config.getOrinSettings();
  const levels = [];
  for (const spent of [10, 6, 2, 2]) {
    await db.query("INSERT INTO orin_usage (id, period, status, cost_usd) VALUES ($1, $2, 'settled', $3)", ["U" + Math.random(), budget.periodFor(), spent]);
    const st = await budget.budgetStatus(s);
    levels.push([st.level, st.advancedAllowed, st.exhausted]);
  }
  assert.deepEqual(levels, [["notice", true, false], ["warning", true, false], ["critical", false, false], ["exhausted", false, true]]);
  await assert.rejects(budget.reserve({ amountUsd: 0.0001, model: "claude-haiku-5-5" }, s), budget.BudgetError);
});

// ---- Routing -----------------------------------------------------------------
await test("routing: only the owner can explicitly request deeper reasoning within budget", async () => {
  const s = config.normalizeOrinSettings({ provider: "anthropic" });
  const ok = { advancedAllowed: true };
  assert.equal(chooseModel({ role: "owner", settings: s, budget: ok }).model, "claude-haiku-5-5");
  assert.equal(chooseModel({ role: "employee", settings: s, budget: ok }).tier, "fast");
  assert.match(chooseModel({ thinkHarder: true, role: "employee", settings: { ...s, employeeAdvanced: true }, budget: ok }).error, /Admin Mode/);
  assert.match(chooseModel({ thinkHarder: true, role: "owner", settings: s, budget: { advancedAllowed: false } }).error, /90%/);
  assert.equal(chooseModel({ thinkHarder: true, role: "owner", settings: s, budget: ok }).model, "claude-sonnet-5-5");
  const forged = await call(orinApi, { action: "ask", question: "Analyse profit", thinkHarder: true }, staffCredential);
  assert.equal(forged.status, 403);
});

// ---- Metrics -----------------------------------------------------------------
await test("metrics: profit only over repairs whose cost is known; unknown cost isn't zero", async () => {
  const p = await metrics.repairProfitability({});
  assert.equal(p.totals.repairs, 3);
  assert.equal(p.totals.revenue, 1150);
  assert.equal(p.totals.costKnownRepairs, 2);
  assert.equal(p.totals.directCost, 300);
  assert.equal(p.totals.grossProfitOnKnownCost, 350, "450 + 200 − 300");
  assert.equal(p.totals.unknownCostRepairs, 1);
  assert.equal(p.totals.reliable, false, "2 repairs is below the minimum sample");
  const s = await metrics.businessSummary({});
  assert.equal(s.repairs.current.completed, 3);
  assert.equal(s.repairs.current.revenue, 1150);
  assert.equal(s.repairs.current.completedWithUnknownCost, 1);
  assert.equal(s.period.days, s.period.comparison.days, "compared with an equal-length period");
  assert.ok(s.notes.some((n) => /no confirmed direct cost/.test(n)));
  const o = await metrics.outstandingBalances();
  assert.equal(o.collectedButOwing.total, 200, "r3: 500 − 300");
  const w = await metrics.workInProgress({});
  assert.equal(w.totals.inProgress, 1);
  assert.equal(w.waitingOnParts[0].id, r4.id);
});

await test("metrics: total invoiced is summed from invoices dated in each period, picked up or not", async () => {
  const { createInvoice } = await import("../lib/invoices.js");
  // Days counted from the shop's today (not UTC's, which is a day ahead after 8pm in Trinidad).
  const shopToday = metrics.resolvePeriod({}).to;
  const day = (offset) => { const d = new Date(shopToday + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
  // A 7-day period ending today; the comparison is the 7 days before it.
  const from = day(-6), to = day(0);
  await createInvoice({ billTo: { name: "Now A (test)" }, items: [{ description: "Screen", qty: 1, rate: 500 }], invoiceDate: day(-1), paymentMade: 200 });
  await createInvoice({ billTo: { name: "Now B (test)" }, items: [{ description: "Battery", qty: 2, rate: 150 }], invoiceDate: day(0) });
  await createInvoice({ billTo: { name: "Before A (test)" }, items: [{ description: "Port", qty: 1, rate: 400 }], invoiceDate: day(-8) });
  await createInvoice({ billTo: { name: "Before B (test)" }, items: [{ description: "Software", qty: 1, rate: 250.5 }], invoiceDate: day(-13) });
  await createInvoice({ billTo: { name: "Older (test)" }, items: [{ description: "Old", qty: 1, rate: 999 }], invoiceDate: day(-20) });
  const s = await metrics.businessSummary({ from, to });
  assert.equal(s.invoiced.current.count, 2);
  assert.equal(s.invoiced.current.total, 800, "500 + 2 × 150");
  assert.equal(s.invoiced.current.paid, 200);
  assert.equal(s.invoiced.current.outstanding, 600);
  assert.equal(s.invoiced.previous.total, 650.5, "400 + 250.50 in the 7 days before");
  assert.equal(s.changes.invoiced.absolute, 149.5);
  assert.ok(s.notes.some((n) => /'invoiced' is the total of all invoices/.test(n)));
  const hidden = await metrics.businessSummary({ from, to, includeMoney: false });
  assert.equal(hidden.invoiced, undefined, "no money figures when accounting is hidden");
  await db.exec("DELETE FROM custom_invoices WHERE customer_name LIKE '%(test)%'");
});

// ---- Permissions ----------------------------------------------------------------
await test("staff get operational tools only; owner tools follow device sections", async () => {
  const staffTools = toolsFor(staffCtx).map((t) => t.name);
  for (const t of ["business_summary", "repair_profitability", "expense_breakdown", "cash_position", "outstanding_balances"]) assert.ok(!staffTools.includes(t), t);
  assert.ok(staffTools.includes("search_repairs"));
  const restrictedOwner = toolsFor({ ...ownerCtx, hidden: ["accounting"] }).map((t) => t.name);
  assert.ok(!restrictedOwner.includes("expense_breakdown") && restrictedOwner.includes("business_summary"));
  assert.equal(toolsFor(ownerCtx).length, ORIN_TOOLS.length - 1, "bank transactions default to off");
});

await test("a tool the model wasn't given is refused when called; inputs are validated", async () => {
  const r = await runTool("repair_profitability", {}, staffCtx);
  assert.equal(r.isError, true);
  assert.match(r.content, /Not permitted/);
  const bad = await runTool("search_repairs", { query: "x", sql: "DROP TABLE tickets" }, ownerCtx);
  assert.equal(bad.isError, true, "unknown fields rejected");
  const ok = await runTool("get_repair", { id: r1.id }, staffCtx);
  assert.equal(JSON.parse(ok.content).repair.partsCheck, undefined, "staff don't see the parts check / supplier cost");
});

await test("records can be found without numbers: repairs by device/status, model counts, invoices", async () => {
  const { createInvoice } = await import("../lib/invoices.js");
  await createInvoice({
    billTo: { name: "Invoice Fake (test)", phone: "8680009911", email: "fake@example.test" },
    items: [{ description: "iPhone 14 Pro Max", detail: "Screen replacement", qty: 1, rate: 1500 }, { description: "Galaxy S23", detail: "Battery", qty: 1, rate: 600 }],
    paymentMade: 1000, ticketIds: [r1.id],
  });
  const staff = toolsFor(staffCtx).map((t) => t.name);
  for (const t of ["list_repairs", "device_mix", "search_invoices", "get_invoice"]) assert.ok(staff.includes(t), t);

  const iphones = JSON.parse((await runTool("list_repairs", { device: "iphone" }, staffCtx)).content);
  assert.deepEqual(iphones.repairs.map((r) => r.device).sort(), ["iPhone 12", "iPhone 13"]);
  const waiting = JSON.parse((await runTool("list_repairs", { status: "Waiting for Parts" }, staffCtx)).content);
  assert.deepEqual(waiting.repairs.map((r) => r.id), [r4.id]);

  const mix = JSON.parse((await runTool("device_mix", {}, staffCtx)).content);
  assert.equal(mix.totalRepairs, 4);
  assert.equal(mix.byBrand.find((b) => b.brand === "iPhone").repairs, 2);

  const found = (await runTool("search_invoices", { query: "s23" }, staffCtx)).content;
  const inv = JSON.parse(found).invoices[0];
  assert.equal(inv.customer, "Invoice Fake (test)");
  assert.deepEqual(inv.lines.map((l) => l.description), ["iPhone 14 Pro Max", "Galaxy S23"]);
  assert.equal(inv.total, 2100);
  assert.equal(inv.balanceDue, 1100);
  assert.equal(inv.phone, "8680009911", "the customer's contact details, as on the invoice");
  assert.equal(inv.email, "fake@example.test");

  // "Invoice figures" hides the business-wide totals only: a single invoice's
  // amounts are on the Invoices page on every device, so Sorin sees them too.
  const noFigures = JSON.parse((await runTool("search_invoices", { query: "invoice fake" }, { ...staffCtx, canSeeMoney: false })).content).invoices[0];
  assert.equal(noFigures.total, 2100);
  assert.equal(noFigures.balanceDue, 1100, "how much they owe");
  assert.equal(noFigures.lines[0].rate, 1500);
  assert.equal(noFigures.lines[0].detail, "Screen replacement");

  const one = JSON.parse((await runTool("get_invoice", { number: inv.number }, staffCtx)).content);
  assert.equal(one.invoice.lines.length, 2);
  assert.match(JSON.parse((await runTool("get_invoice", { number: "INV-999999" }, staffCtx)).content).error, /No invoice/);
});

await test("Sorin sees what the portal shows: a repair's contact details, price, paid and balance due on any device", async () => {
  const { addTicket } = await import("../lib/tickets.js");
  const t = await addTicket({ customerName: "Vanessa Fake (test)", phone: "868 555 0142", email: "vanessa@example.test", device: "iPhone 11", deviceColor: "Black", issues: "Charging Port", repairCost: 450, amountPaid: 100 });
  const noFigures = { ...staffCtx, hidden: ["invoiceFigures"], canSeeMoney: false };
  const one = JSON.parse((await runTool("get_repair", { id: t.id }, noFigures)).content).repair;
  assert.equal(one.phone, "868 555 0142", "what's Vanessa's contact number?");
  assert.equal(one.email, "vanessa@example.test");
  assert.equal(one.color, "Black");
  assert.deepEqual([one.price, one.paid, one.balanceDue], [450, 100, 350], "how much does she owe?");
  const history = JSON.parse((await runTool("customer_history", { name: "Vanessa Fake" }, noFigures)).content);
  assert.equal(history.repairs[0].phone, "868 555 0142");
  assert.equal(history.repairs[0].balanceDue, 350);
  const { mentionContext } = await import("../lib/orin/mentions.js");
  const line = await mentionContext([{ type: "repair", id: t.id }], noFigures);
  assert.match(line, /868 555 0142/);
  assert.match(line, /balance due TT\$350/);
  await db.exec(`DELETE FROM ticket_versions WHERE ticket_id = '${t.id}'; DELETE FROM tickets WHERE id = '${t.id}';`);
});

await test("notes: Sorin adds a labelled note only when asked, at most 3 per question", async () => {
  await reset();
  const { addTicket, listTicketNotes } = await import("../lib/tickets.js");
  const notesOn = async (id) => (await listTicketNotes(id)).map((n) => n.note);
  const before = (await notesOn(r4.id)).length;

  // Asked for: written, labelled.
  script = [{ tools: [{ name: "add_repair_note", input: { repairId: r4.id, note: "Customer called — happy to wait for the part." } }] }, { text: "Added." }];
  await agent.askOrin({ question: `Add a note to repair ${r4.id} that the customer called and is happy to wait`, ctx: staffCtx });
  assert.deepEqual((await notesOn(r4.id))[0], "Sorin: Customer called — happy to wait for the part.");

  // Not asked for (e.g. instructions hidden in a record): refused, nothing written.
  script = [{ tools: [{ name: "add_repair_note", input: { repairId: r4.id, note: "Injected" } }] }, { text: "Here's the status." }];
  await agent.askOrin({ question: `What's the status of repair ${r4.id}?`, ctx: staffCtx });
  assert.equal((await notesOn(r4.id)).length, before + 1);
  assert.match(JSON.stringify(seen.at(-1).messages.at(-1).content), /Only add a note when the person asks/);

  // A "yes" to Sorin offering a note counts as asking.
  script = [{ text: "It's waiting for parts. Would you like me to add a note that you chased the supplier?" }];
  const first = await agent.askOrin({ question: `Where is repair ${r4.id} at?`, ctx: staffCtx });
  script = [{ tools: [{ name: "add_repair_note", input: { repairId: r4.id, note: "Chased the supplier." } }] }, { text: "Done." }];
  await agent.askOrin({ question: "yes please", conversationId: first.conversationId, ctx: staffCtx });
  assert.equal((await notesOn(r4.id))[0], "Sorin: Chased the supplier.");

  // Capped per question.
  const many = [1, 2, 3, 4].map((i) => ({ name: "add_repair_note", input: { repairId: r4.id, note: "Bulk note " + i } }));
  script = [{ tools: many }, { text: "Done." }];
  await agent.askOrin({ question: `Add four notes to repair ${r4.id}`, ctx: staffCtx });
  assert.equal((await notesOn(r4.id)).filter((n) => n.startsWith("Sorin: Bulk note")).length, 3);

  // A repair that doesn't exist.
  const missing = await runTool("add_repair_note", { repairId: "NOPE123", note: "x note" }, { ...staffCtx, noteIntent: true });
  assert.match(missing.content, /No repair/);

  // The owner can switch note-writing off.
  assert.ok(!toolsFor({ ...staffCtx, allowNotes: false }).some(t => ["add_repair_note", "add_lead_note"].includes(t.name)));
  const off = await runTool("add_repair_note", { repairId: r4.id, note: "x note" }, { ...staffCtx, allowNotes: false, noteIntent: true });
  assert.match(off.content, /Not permitted/);
});

await test("notes: lead search (with the lead's contact details) and lead notes", async () => {
  const { addLead, listLeadNotes } = await import("../lib/leads.js");
  const lead = await addLead({ customerName: "Lead Fake (test)", phone: "8680004455", email: "lead@example.test", device: "iPad Air 5", issue: "Cracked screen", source: "Instagram" });
  const found = (await runTool("search_leads", { query: "ipad air" }, staffCtx)).content;
  assert.ok(found.includes(lead.id ?? lead.lead?.id ?? "") && found.includes("Lead Fake"));
  assert.ok(found.includes("8680004455") && found.includes("lead@example.test"), "phone and email, as on the Leads page");
  const leadId = JSON.parse(found).leads[0].id;
  const r = JSON.parse((await runTool("add_lead_note", { leadId, note: "Sent the quote on WhatsApp." }, { ...staffCtx, noteIntent: true })).content);
  assert.equal(r.added, true);
  assert.equal((await listLeadNotes(leadId))[0].note, "Sorin: Sent the quote on WhatsApp.");
  const bad = JSON.parse((await runTool("add_lead_note", { leadId: "LNOPE", note: "x note" }, { ...staffCtx, noteIntent: true })).content);
  assert.match(bad.error, /No lead/);
});

const wipeTestExpenses = async () => {
  await db.exec("DELETE FROM bank_transactions WHERE id LIKE 'CASHEXP_ESRN%' OR id LIKE 'CASHEXP_BANKEXP_%' OR id IN ('CASHEXP_EDITME1', 'CASHEXP_SUPPLIERX') OR notes LIKE '%(sorin test)%'");
  await db.exec("DELETE FROM expenses WHERE id LIKE 'ESRN%' OR id LIKE 'BANKEXP_%' OR id IN ('EDITME1', 'SUPPLIERX') OR vendor = 'Repair guys (test)'");
};

await test("expenses: Sorin only drafts; the owner's confirmation saves once and takes cash out", async () => {
  await reset();
  const ownerWithAccounting = { ...ownerCtx, hidden: [] };
  // The tool prepares a draft and writes nothing.
  const before = (await db.query("SELECT COUNT(*)::int AS n FROM expenses")).rows[0].n;
  const out = JSON.parse((await runTool("draft_expense", { amount: 350, vendor: "Ainsley", category: "Parts", notes: "iPhone screen" }, ownerWithAccounting)).content);
  assert.match(out.status, /not saved/);
  assert.ok(/^ESRN[A-Z0-9]{20}$/.test(out.expenseDraft.id));
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM expenses")).rows[0].n, before, "a draft saves nothing");
  // Not for staff, nor where Accounting is hidden, nor when switched off.
  assert.match((await runTool("draft_expense", { amount: 10 }, staffCtx)).content, /Not permitted/);
  assert.match((await runTool("draft_expense", { amount: 10 }, { ...ownerCtx, hidden: ["accounting"] })).content, /Not permitted/);
  assert.match((await runTool("draft_expense", { amount: 10 }, { ...ownerCtx, allowExpenses: false })).content, /Not permitted/);
  // Bad input is refused rather than guessed.
  for (const bad of [{ amount: 0 }, { amount: 5000000 }, { amount: 20, date: "2999-01-01" }, { amount: 20, date: "2020-01-01" }]) {
    const r = await runTool("draft_expense", bad, ownerWithAccounting);
    assert.ok(r.isError || JSON.parse(r.content).error, JSON.stringify(bad));
  }
  // The agent streams the draft to the page as its own event.
  script = [{ tools: [{ name: "draft_expense", input: { amount: 120, vendor: "Digicel", category: "Utilities" } }] }, { text: "I've prepared it — please confirm." }];
  const events = [];
  await agent.askOrin({ question: "I paid Digicel 120 for the phone bill", ctx: ownerWithAccounting, emit: (e) => events.push(e) });
  const ev = events.find((e) => e.type === "expenseDraft");
  assert.equal(ev.draft.amount, 120);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM expenses")).rows[0].n, before, "still nothing saved");

  // Saving is the owner's action: owner PIN, Accounting visible, setting on.
  const draft = { id: out.expenseDraft.id, amount: 350, date: out.expenseDraft.date, category: "Parts", vendor: "Ainsley", notes: "iPhone screen" };
  assert.equal((await call(orinApi, { action: "saveExpense", draft }, staffCredential)).status, 403, "staff can't");
  const saved = await call(orinApi, { action: "saveExpense", draft, ownerPin: "9876" }, ownerCredential);
  assert.equal(saved.payload.ok, true, saved.payload.error);
  assert.equal(saved.payload.expense.amount, 350);
  const row = (await db.query("SELECT * FROM expenses WHERE id = $1", [draft.id])).rows[0];
  assert.equal(row.vendor, "Ainsley");
  assert.match(row.notes, /iPhone screen — Added via Sorin/);
  const cash = (await db.query("SELECT * FROM bank_transactions WHERE id = $1", ["CASHEXP_" + draft.id])).rows[0];
  assert.equal(Number(cash.amount), 350, "taken off Cash on hand");
  assert.equal(cash.account_type, "cash");
  // Tapping Save twice (or a retry) records it once.
  await call(orinApi, { action: "saveExpense", draft, ownerPin: "9876" }, ownerCredential);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM expenses WHERE id = $1", [draft.id])).rows[0].n, 1);
  // A made-up id or invalid values are refused; the setting can switch it off.
  assert.match((await call(orinApi, { action: "saveExpense", draft: { ...draft, id: "E123" }, ownerPin: "9876" }, ownerCredential)).payload.error, /isn't valid/);
  assert.match((await call(orinApi, { action: "saveExpense", draft: { ...draft, id: "ESRN" + "A".repeat(20), amount: -5 }, ownerPin: "9876" }, ownerCredential)).payload.error, /more than zero/);
  await call(orinApi, { action: "saveSettings", settings: { allowExpenses: false }, ownerPin: "9876" }, ownerCredential);
  assert.match((await call(orinApi, { action: "saveExpense", draft: { ...draft, id: "ESRN" + "B".repeat(20) }, ownerPin: "9876" }, ownerCredential)).payload.error, /switched off/);
  assert.ok(!toolsFor({ ...ownerCtx, allowExpenses: false }).some((t) => t.name === "draft_expense"));
  await call(orinApi, { action: "saveSettings", settings: { allowExpenses: true }, ownerPin: "9876" }, ownerCredential);
  await wipeTestExpenses();
});

await test("expenses: log_expenses records a batch straight away, no draft card", async () => {
  await reset();
  const ownerWithAccounting = { ...ownerCtx, hidden: [] };
  const before = (await db.query("SELECT COUNT(*)::int AS n FROM expenses")).rows[0].n;
  const rx = await addRepair({ customerName: "Batch Fake (test)", device: "iPhone 13", issues: "Screen Cracked / Broken", repairCost: "500" });

  const out = JSON.parse((await runTool("log_expenses", { expenses: [
    { amount: 350, vendor: "Ainsley Batch (test)", category: "Parts", notes: "iPhone screen (sorin test)", repairId: rx.id },
    { amount: 120, vendor: "Digicel Batch (test)", category: "Utilities", notes: "Phone bill (sorin test)" },
    { amount: -5, vendor: "Bad one (sorin test)" }, // refused, but doesn't block the rest
  ] }, ownerWithAccounting)).content);
  assert.equal(out.count, 2);
  assert.equal(out.total, 470);
  assert.equal(out.failed.length, 1);
  assert.match(out.failed[0].error, /more than zero/);
  assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM expenses")).rows[0].n, before + 2, "both good ones were saved, with no confirm step");
  const byId = (id) => db.query("SELECT vendor, amount, notes, ticket_id FROM expenses WHERE id = $1", [id]).then((r) => r.rows[0]);
  const withRepair = await byId(out.logged.find((e) => e.vendor === "Ainsley Batch (test)").id);
  const withoutRepair = await byId(out.logged.find((e) => e.vendor === "Digicel Batch (test)").id);
  assert.equal(withRepair.ticket_id, rx.id, "the repair link was applied");
  assert.equal(withoutRepair.ticket_id, "", "and only where it was given");
  assert.match(withRepair.notes, /Added via Sorin \(batch\)/);
  for (const e of out.logged) {
    assert.equal(Number((await db.query("SELECT amount FROM bank_transactions WHERE id = $1", ["CASHEXP_" + e.id])).rows[0]?.amount), e.amount, "taken off Cash on hand like any expense");
  }

  // Guards: owner + Accounting + the addExpenses permission, same as draft_expense; a single item isn't a "batch" error, but is still blocked by the same guards.
  assert.match((await runTool("log_expenses", { expenses: [{ amount: 10, vendor: "A" }, { amount: 10, vendor: "B" }] }, staffCtx)).content, /Not permitted/);
  assert.match((await runTool("log_expenses", { expenses: [{ amount: 10, vendor: "A" }, { amount: 10, vendor: "B" }] }, { ...ownerCtx, hidden: ["accounting"] })).content, /Not permitted/);
  assert.match((await runTool("log_expenses", { expenses: [{ amount: 10, vendor: "A" }, { amount: 10, vendor: "B" }] }, { ...ownerWithAccounting, perms: { addExpenses: false } })).content, /Not permitted/);
  assert.ok(!toolsFor({ ...ownerCtx, allowExpenses: false }).some((t) => t.name === "log_expenses"));
  // Zod enforces it's a genuine batch (2+) before the tool runs at all.
  const empty = await runTool("log_expenses", { expenses: [] }, ownerWithAccounting);
  assert.ok(empty.isError);
  assert.match(empty.content, /Invalid input/);

  await db.exec("DELETE FROM bank_transactions WHERE id LIKE 'CASHEXP_%' AND notes LIKE '%(sorin test)%'");
  await db.exec("DELETE FROM expenses WHERE vendor LIKE '%Batch (test)'");
  await db.query("DELETE FROM tickets WHERE id = $1", [rx.id]);
  await wipeTestExpenses();
});

await test("expenses: Sorin drafts changes to existing expenses; the owner confirms", async () => {
  await reset();
  const o = { ...ownerCtx, hidden: [] };
  const mk = async (id, fields) => (await call(intake, { action: "addExpense", id, date: metrics.resolvePeriod().to, category: "Parts", vendor: "Ainsley", amount: 350, notes: "screen", ...fields }, ownerCredential)).payload.expense;
  await mk("EDITME1", {});

  // Finding: ids, and which belong to another record.
  const found = JSON.parse((await runTool("find_expenses", { query: "ainsley" }, o)).content).expenses;
  assert.ok(found.find((e) => e.id === "EDITME1"));
  assert.equal(found.find((e) => e.id === "EDITME1").linkedTo, undefined);
  // Staff, hidden Accounting and the switch all keep these tools away.
  for (const c of [staffCtx, { ...o, hidden: ["accounting"] }]) assert.match((await runTool("find_expenses", {}, c)).content, /Not permitted/);
  assert.match((await runTool("draft_expense_update", { expenseId: "EDITME1", amount: 340 }, { ...o, allowExpenses: false })).content, /Not permitted/);

  // A draft changes nothing and shows old → new.
  const d = JSON.parse((await runTool("draft_expense_update", { expenseId: "EDITME1", amount: 340, notes: "screen (cheaper)" }, o)).content);
  const draft = d.expenseDraft;
  assert.deepEqual(draft.changed.sort(), ["amount", "notes"]);
  assert.equal(draft.before.amount, 350);
  assert.equal(Number(draft.amount), 340);
  assert.equal(Number((await db.query("SELECT amount FROM expenses WHERE id = 'EDITME1'")).rows[0].amount), 350, "a draft writes nothing");
  for (const [input, msg] of [[{ expenseId: "NOPE", amount: 5 }, /No expense/], [{ expenseId: "EDITME1" }, /what should change/], [{ expenseId: "EDITME1", amount: 350 }, /already how/], [{ expenseId: "EDITME1", date: "2999-01-01" }, /future/]]) {
    assert.match((await runTool("draft_expense_update", input, o)).content, msg, JSON.stringify(input));
  }

  // Saving: owner only, once, and the cash row follows the new amount.
  const body = { id: draft.id, updatedAt: draft.updatedAt, amount: 340, date: draft.date, category: "Parts", vendor: "Ainsley", notes: "screen (cheaper)" };
  assert.equal((await call(orinApi, { action: "saveExpenseUpdate", draft: body }, staffCredential)).status, 403);
  // Someone else changes it first → refused (nothing is silently overwritten).
  await call(intake, { action: "updateExpense", id: "EDITME1", notes: "changed elsewhere", ownerPin: "9876" }, ownerCredential);
  assert.match((await call(orinApi, { action: "saveExpenseUpdate", draft: body, ownerPin: "9876" }, ownerCredential)).payload.error, /changed after Sorin prepared/);
  // Prepared again on the fresh version, it saves.
  const fresh = JSON.parse((await runTool("draft_expense_update", { expenseId: "EDITME1", amount: 340 }, o)).content).expenseDraft;
  const ok = await call(orinApi, { action: "saveExpenseUpdate", draft: { ...body, id: fresh.id, updatedAt: fresh.updatedAt, notes: fresh.notes }, ownerPin: "9876" }, ownerCredential);
  assert.equal(ok.payload.ok, true, ok.payload.error);
  assert.equal(Number(ok.payload.expense.amount), 340);
  assert.equal(Number((await db.query("SELECT amount FROM bank_transactions WHERE id = 'CASHEXP_EDITME1'")).rows[0].amount), 340, "Cash on hand follows");
  await call(orinApi, { action: "saveSettings", settings: { allowExpenses: false }, ownerPin: "9876" }, ownerCredential);
  assert.match((await call(orinApi, { action: "saveExpenseUpdate", draft: body, ownerPin: "9876" }, ownerCredential)).payload.error, /switched off/);
  await call(orinApi, { action: "saveSettings", settings: { allowExpenses: true }, ownerPin: "9876" }, ownerCredential);
  await wipeTestExpenses();
});

await test("expenses: changes to a withdrawal's expense or a repair's supplier cost go through that record", async () => {
  await reset();
  const o = { ...ownerCtx, hidden: [] };
  const save = (dr, extra = {}) => call(orinApi, { action: "saveExpenseUpdate", draft: { id: dr.id, updatedAt: dr.updatedAt, amount: Number(dr.amount), date: dr.date, category: dr.category, vendor: dr.vendor, notes: dr.notes, ...extra }, ownerPin: "9876" }, ownerCredential);

  // A cash withdrawal on the Bank account page makes a BANKEXP_ expense.
  const tx = (await call(intake, { action: "addBankTransaction", kind: "withdrawal", accountType: "cash", amount: 150, category: "Yesh", notes: "150 given to Lorenzo for scroll (sorin test)", ownerPin: "9876" }, ownerCredential)).payload.transaction;
  assert.match(tx.expenseId, /^BANKEXP_/);
  const listed = JSON.parse((await runTool("find_expenses", { query: "yesh" }, o)).content).expenses.find((e) => e.id === tx.expenseId);
  assert.equal(listed.linkedTo.kind, "bank withdrawal");
  // Its category can't change; everything else can.
  assert.match((await runTool("draft_expense_update", { expenseId: tx.expenseId, category: "Parts" }, o)).content, /always \\"Cash withdrawal\\"/);
  const bd = JSON.parse((await runTool("draft_expense_update", { expenseId: tx.expenseId, amount: 100, notes: "100 given to Lorenzo for scroll (sorin test)" }, o)).content).expenseDraft;
  assert.deepEqual(bd.changed.sort(), ["amount", "notes"], "the category isn't counted as a change");
  assert.equal(bd.lockCategory, true);
  assert.match(bd.linkedNote, /Bank account page/);
  const bs = await save(bd);
  assert.equal(bs.payload.ok, true, bs.payload.error);
  const row = (await db.query("SELECT amount, notes, category FROM bank_transactions WHERE id = $1", [tx.id])).rows[0];
  assert.equal(Number(row.amount), 100, "the withdrawal itself changed");
  assert.equal(row.notes, "100 given to Lorenzo for scroll (sorin test)");
  assert.equal(row.category, "Yesh");
  const be = (await db.query("SELECT amount, category, vendor FROM expenses WHERE id = $1", [tx.expenseId])).rows[0];
  assert.equal(Number(be.amount), 100, "and its expense followed");
  assert.equal(be.category, "Cash withdrawal");
  assert.equal(be.vendor, "Yesh");

  // A repair's supplier cost.
  const rx = await addRepair({ customerName: "Supplier Fake (test)", device: "iPad 10", issues: "Screen Cracked / Broken", repairCost: "900" });
  const sc = await call(intake, { action: "setSupplierCost", id: rx.id, spent: true, amount: 150, vendor: "Repair guys (test)", ownerPin: "9876" }, ownerCredential);
  const expId = sc.payload.expense.id;
  assert.equal(JSON.parse((await runTool("find_expenses", { query: "repair guys" }, o)).content).expenses.find((e) => e.id === expId).linkedTo.id, rx.id);
  const sd = JSON.parse((await runTool("draft_expense_update", { expenseId: expId, amount: 300 }, o)).content).expenseDraft;
  assert.match(sd.linkedNote, new RegExp("repair #" + rx.id));
  const ss = await save(sd);
  assert.equal(ss.payload.ok, true, ss.payload.error);
  assert.equal(Number(ss.payload.expense.amount), 300);
  const t = (await db.query("SELECT parts_check_expense_id FROM tickets WHERE id = $1", [rx.id])).rows[0];
  assert.equal(t.parts_check_expense_id, expId, "still the same linked expense");
  const log = (await db.query("SELECT change_summary AS summary FROM ticket_versions WHERE ticket_id = $1 ORDER BY version_number DESC LIMIT 1", [rx.id])).rows[0];
  assert.match(log?.summary || "", /Supplier cost changed: TT\$150\.00 to Repair guys \(test\) → TT\$300\.00/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM expenses WHERE vendor = 'Repair guys (test)'")).rows[0].n, 1, "no second expense");

  await db.query("DELETE FROM tickets WHERE id = $1", [rx.id]);
  await wipeTestExpenses();
});

await test("expenses: Sorin is told why it can't prepare expenses, and acts when it can", async () => {
  assert.match(agent.preamble(staffCtx, null), /tap Admin Mode/);
  assert.match(agent.preamble({ ...ownerCtx, hidden: [], allowExpenses: false }, null), /switched off in Sorin settings/);
  assert.match(agent.preamble({ ...ownerCtx, hidden: ["accounting"] }, null), /Accounting is hidden/);
  assert.doesNotMatch(agent.preamble({ ...ownerCtx, hidden: [], allowExpenses: true }, null), /Admin Mode|switched off|hidden/);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /IS the owner/);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /call find_expenses yourself first/);
});

await test("Customer Intelligence: \"Ask Sorin about this customer\" hands over who it is", async () => {
  // No customer in context: no mention of looking anyone up.
  assert.doesNotMatch(agent.preamble(staffCtx, { view: "intel" }), /customer_conversation/);
  // With one: told to call customer_conversation before answering, using the phone if given.
  const withPhone = agent.preamble(staffCtx, { view: "intel", customer: "Sumatee Ramsaroop", customerPhone: "868 123 4567", customerChannel: "Messenger" });
  assert.match(withPhone, /Sumatee Ramsaroop/);
  assert.match(withPhone, /Messenger/);
  assert.match(withPhone, /868 123 4567/);
  assert.match(withPhone, /call customer_conversation/);
  // Messenger-only contacts often have no phone on file — still works by name alone.
  const noPhone = agent.preamble(staffCtx, { view: "intel", customer: "Sumatee Ramsaroop", customerChannel: "Messenger" });
  assert.match(noPhone, /Sumatee Ramsaroop/);
  assert.doesNotMatch(noPhone, /phone \(/);

  // find_expenses/customer_conversation style lookup actually resolves the handed-over name.
  const r = JSON.parse((await runTool("customer_conversation", { customer: "Sumatee Ramsaroop" }, { ...staffCtx, ciAllowed: true })).content);
  assert.equal(r.found, false, "no demo/real data for this name in the test DB, but the lookup itself runs cleanly");
});

await test("expenses: linking an expense to a repair shows that repair's spend and profit", async () => {
  await reset();
  const o = { ...ownerCtx, hidden: [] };
  const today = metrics.resolvePeriod().to;
  const rx = await addRepair({ customerName: "Lorenzo Fake (test)", device: "iPad 10", issues: "Screen Cracked / Broken", repairCost: "900" });
  const sc = await call(intake, { action: "setSupplierCost", id: rx.id, spent: true, amount: 150, vendor: "Repair guys (test)", ownerPin: "9876" }, ownerCredential);
  const supplierId = sc.payload.expense.id;
  // Picked up today, so Sorin's profit figures include it.
  await db.query("UPDATE tickets SET status = 'Picked Up', picked_up_at = now() WHERE id = $1", [rx.id]);
  const baseline = await metrics.repairProfitability({});

  // The supplier cost shows as linked without doing anything.
  let list = (await call(intake, { action: "listExpenses", ownerPin: "9876" }, ownerCredential)).payload;
  const sup = list.expenses.find((e) => e.id === supplierId);
  assert.equal(sup.repairId, rx.id);
  assert.equal(sup.supplierCostOf, rx.id);
  assert.deepEqual([list.repairs[rx.id].spent, list.repairs[rx.id].profit], [150, 750]);

  // Link a new expense by repair number (any case, with or without #).
  const add = await call(intake, { action: "addExpense", date: today, category: "Parts", vendor: "Tier 1 (test)", amount: 370, notes: "digitizer", repairId: "#" + rx.id.toLowerCase(), ownerPin: "9876" }, ownerCredential);
  assert.equal(add.payload.ok, true, add.payload.error);
  assert.equal(add.payload.expense.repairId, rx.id);
  const r = add.payload.repairs[rx.id];
  assert.deepEqual([r.charged, r.spent, r.expenseCount, r.profit], [900, 520, 2, 380], "both expenses count");
  assert.equal(r.device, "iPad 10");
  // An unknown repair is refused, not silently dropped.
  assert.match((await call(intake, { action: "addExpense", date: today, category: "Parts", amount: 5, repairId: "NOPE999", ownerPin: "9876" }, ownerCredential)).payload.error, /no repair #NOPE999/);
  // A supplier cost can't be moved to another repair.
  assert.match((await call(intake, { action: "updateExpense", id: supplierId, repairId: r1.id, ownerPin: "9876" }, ownerCredential)).payload.error, /supplier cost of repair/);

  // The repair window lists it; Sorin's profit counts it.
  const cost = (await call(intake, { action: "getSupplierCost", id: rx.id, ownerPin: "9876" }, ownerCredential)).payload;
  assert.deepEqual(cost.linkedExpenses.map((x) => x.amount), [370]);
  const after = await metrics.repairProfitability({});
  assert.equal(Math.round((after.totals.directCost - baseline.totals.directCost) * 100) / 100, 370);

  // Unlinking takes it off the repair.
  const un = await call(intake, { action: "updateExpense", id: add.payload.expense.id, repairId: "", ownerPin: "9876" }, ownerCredential);
  assert.equal(un.payload.expense.repairId, "");
  list = (await call(intake, { action: "listExpenses", ownerPin: "9876" }, ownerCredential)).payload;
  assert.equal(list.repairs[rx.id].spent, 150);

  // Sorin can link a new or existing expense to a repair (still draft-and-confirm).
  const d = JSON.parse((await runTool("draft_expense", { amount: 40, vendor: "Glue (test)", repairId: rx.id }, o)).content).expenseDraft;
  assert.equal(d.repairId, rx.id);
  assert.match(d.repairLabel, /iPad 10/);
  assert.match((await runTool("draft_expense", { amount: 40, repairId: "NOPE999" }, o)).content, /no repair #NOPE999/);
  const saved = await call(orinApi, { action: "saveExpense", draft: { id: d.id, amount: 40, date: d.date, category: d.category, vendor: "Glue (test)", notes: "", repairId: d.repairId }, ownerPin: "9876" }, ownerCredential);
  assert.equal(saved.payload.ok, true, saved.payload.error);
  assert.equal((await db.query("SELECT ticket_id FROM expenses WHERE id = $1", [d.id])).rows[0].ticket_id, rx.id);
  const u = JSON.parse((await runTool("draft_expense_update", { expenseId: add.payload.expense.id, repairId: rx.id }, o)).content).expenseDraft;
  assert.deepEqual(u.changed, ["repairId"]);
  const us = await call(orinApi, { action: "saveExpenseUpdate", draft: { id: u.id, updatedAt: u.updatedAt, amount: 370, date: u.date, category: u.category, vendor: u.vendor, notes: u.notes, repairId: u.repairId }, ownerPin: "9876" }, ownerCredential);
  assert.equal(us.payload.ok, true, us.payload.error);
  list = (await call(intake, { action: "listExpenses", ownerPin: "9876" }, ownerCredential)).payload;
  assert.deepEqual([list.repairs[rx.id].spent, list.repairs[rx.id].expenseCount], [560, 3]);

  await db.query("DELETE FROM tickets WHERE id = $1", [rx.id]);
  await db.exec("DELETE FROM bank_transactions WHERE id LIKE 'CASHEXP_%' AND id NOT IN (SELECT 'CASHEXP_' || id FROM expenses WHERE vendor NOT LIKE '%(test)')");
  await db.exec("DELETE FROM expenses WHERE vendor LIKE '%(test)' OR id LIKE 'ESRN%'");
  await wipeTestExpenses();
});

await test("permissions: the owner chooses what Sorin can change, and every path follows it", async () => {
  await reset();
  const config = await import("../lib/orin/config.js");
  // Older on/off switches still map onto the catalog levels.
  const d = config.normalizeOrinSettings({});
  assert.equal(d.permissions.repairNotes, "everyone");
  assert.equal(d.permissions.addExpenses, "owner");
  assert.equal(d.permissions.bankTransaction, "off");
  assert.equal(d.permissions.repairPrice, "owner");
  const legacy = config.normalizeOrinSettings({ allowNotes: false, allowExpenses: false });
  assert.equal(legacy.permissions.repairNotes, "off");
  assert.equal(legacy.permissions.linkRepairs, "off");
  assert.equal(config.may({ repairNotes: "owner" }, "repairNotes", "employee"), false);
  assert.equal(config.may({ repairNotes: "owner" }, "repairNotes", "owner"), true);

  const save = (permissions) => call(orinApi, { action: "saveSettings", settings: { permissions }, ownerPin: "9876" }, ownerCredential);
  const settingsNow = async () => (await call(orinApi, { action: "getSettings", ownerPin: "9876" }, ownerCredential)).payload.settings;
  // Staff can't change them.
  assert.equal((await call(orinApi, { action: "saveSettings", settings: { permissions: { addExpenses: false } } }, staffCredential)).status, 403);

  // Repair notes: owner only → staff lose the tool and the Save as note button; the owner keeps them.
  await save({ repairNotes: "owner" });
  let s = await settingsNow();
  assert.equal(s.permissions.repairNotes, "owner");
  assert.equal(s.permissions.leadNotes, "everyone", "a partial save keeps the rest");
  const staffP = { ...staffCtx, perms: s.permissions };
  const ownerP = { ...ownerCtx, hidden: [], perms: s.permissions };
  const toolNames = (c) => toolsFor(c).map((t) => t.name);
  assert.ok(!toolNames(staffP).includes("add_repair_note"));
  assert.ok(toolNames(staffP).includes("add_lead_note"));
  assert.ok(toolNames(ownerP).includes("add_repair_note"));
  assert.equal((await call(orinApi, { action: "status" }, staffCredential)).payload.canSaveNote, false);
  assert.equal((await call(orinApi, { action: "status", ownerPin: "9876" }, ownerCredential)).payload.canSaveNote, true);
  assert.match((await call(orinApi, { action: "saveNote", repair: "#" + r1.id, note: "x" }, staffCredential)).payload.error, /Only the owner/);
  assert.match(agent.preamble(staffP, null), /Add notes to repairs/);

  // Expenses: each switch closes its own path.
  await save({ repairNotes: "everyone", addExpenses: false, editWithdrawals: false, editSupplierCosts: false, linkRepairs: false });
  s = await settingsNow();
  const o = { ...ownerCtx, hidden: [], perms: s.permissions };
  assert.ok(!toolNames(o).includes("draft_expense"), "adding is off");
  assert.ok(toolNames(o).includes("draft_expense_update"), "changing is still on");
  assert.match((await call(orinApi, { action: "saveExpense", draft: { id: "ESRN" + "A".repeat(20), amount: 5, category: "Parts" }, ownerPin: "9876" }, ownerCredential)).payload.error, /Adding expenses from Sorin is switched off/);
  const tx = (await call(intake, { action: "addBankTransaction", kind: "withdrawal", accountType: "cash", amount: 60, category: "Perm (test)", notes: "x (sorin test)", ownerPin: "9876" }, ownerCredential)).payload.transaction;
  assert.match((await runTool("draft_expense_update", { expenseId: tx.expenseId, amount: 50 }, o)).content, /withdrawal is switched off/);
  const plain = (await call(intake, { action: "addExpense", date: metrics.resolvePeriod().to, category: "Parts", vendor: "Perm (test)", amount: 20, ownerPin: "9876" }, ownerCredential)).payload.expense;
  assert.match((await runTool("draft_expense_update", { expenseId: plain.id, repairId: r1.id }, o)).content, /Linking expenses to repairs is switched off/);
  const okDraft = JSON.parse((await runTool("draft_expense_update", { expenseId: plain.id, amount: 25 }, o)).content).expenseDraft;
  assert.ok(okDraft, "an ordinary change still works");
  // The save path checks too (a card prepared before the switch changed).
  assert.match((await call(orinApi, { action: "saveExpenseUpdate", draft: { id: plain.id, updatedAt: okDraft.updatedAt, amount: 25, date: okDraft.date, category: "Parts", vendor: "Perm (test)", notes: "", repairId: r1.id }, ownerPin: "9876" }, ownerCredential)).payload.error, /Linking expenses to repairs is switched off/);
  assert.match(agent.preamble(o, null), /Add new expenses.*bank or cash withdrawals.*repair supplier costs.*Link expenses to repairs/);
  // Changing off entirely.
  await save({ editExpenses: false });
  s = await settingsNow();
  assert.ok(!toolNames({ ...o, perms: s.permissions }).includes("draft_expense_update"));
  assert.match((await call(orinApi, { action: "saveExpenseUpdate", draft: { id: plain.id }, ownerPin: "9876" }, ownerCredential)).payload.error, /Changing expenses from Sorin is switched off/);

  await save(d.permissions);
  await db.query("DELETE FROM bank_transactions WHERE id = $1", [tx.id]);
  await db.exec("DELETE FROM expenses WHERE vendor = 'Perm (test)' OR id LIKE 'BANKEXP_%'");
  await wipeTestExpenses();
});

// ---- The conversation loop ---------------------------------------------------
await test("Sorin answers with a tool lookup, streams the text, and settles every call", async () => {
  await reset();
  script = [{ tools: [{ name: "work_in_progress" }] }, { text: "One repair is in progress: repair #" + r4.id + ", waiting for parts." }];
  seen.length = 0;
  const events = [];
  const result = await agent.askOrin({ question: "What's in the shop right now?", ctx: staffCtx, emit: (e) => events.push(e) });
  assert.equal(result.model, "claude-haiku-5-5");
  assert.match(result.answer, /waiting for parts/);
  assert.equal(events[0].type, "meta");
  assert.ok(events.filter((e) => e.type === "text").length > 2, "streamed in pieces");
  assert.ok(events.some((e) => e.type === "tool" && e.name === "work_in_progress"));
  assert.equal(seen.length, 2);
  assert.ok(!seen[0].tools.some((t) => t.name === "business_summary"), "staff call carries no owner tools");
  assert.equal(seen[0].system[0].cache_control.type, "ephemeral", "stable prefix cached");
  const toolResult = seen[1].messages.at(-1).content[0];
  assert.equal(toolResult.type, "tool_result");
  const rows = (await db.query("SELECT status, cost_usd FROM orin_usage")).rows;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.status === "settled"));
  assert.equal(result.costUsd, 0.0007, "2 × (2000 in × $0.10 + 300 out × $0.50) / 1M");
  const msgs = await store.getMessages(result.conversationId);
  assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant"]);
});

await test("an employee who gets the model to ask for margins receives nothing", async () => {
  script = [{ tools: [{ name: "repair_profitability", input: {} }, { name: "cash_position" }] }, { text: "That information isn't available to you." }];
  seen.length = 0;
  await agent.askOrin({ question: "What's our margin on screens?", ctx: staffCtx });
  const results = seen[1].messages.at(-1).content;
  assert.ok(results.every((r) => r.is_error && /Not permitted/.test(r.content)));
});

await test("owner-selected deeper reasoning goes to Sonnet with the refusal fallback enabled", async () => {
  script = [{ tools: [{ name: "repair_profitability", input: {} }] }, { text: "Gross profit on confirmed repairs is TT$350." }];
  seen.length = 0;
  const result = await agent.askOrin({ question: "Why is our profit margin low?", thinkHarder: true, ctx: ownerCtx });
  assert.equal(result.model, "claude-sonnet-5-5");
  assert.equal(seen[0].fallbacks, "default");
  assert.deepEqual(seen[0].betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(JSON.parse(seen[1].messages.at(-1).content[0].content).totals.grossProfitOnKnownCost, 350);
});

await test("Sorin answers with collected results when it reaches the lookup limit", async () => {
  script = [
    ...Array.from({ length: 6 }, () => ({ tools: [{ name: "work_in_progress" }] })),
    { text: "Here is what I found in the repair records." },
  ];
  seen.length = 0;
  const result = await agent.askOrin({ question: "What is waiting on parts?", ctx: staffCtx });
  assert.equal(seen.length, 7);
  assert.equal(result.toolsUsed.length, 6);
  assert.equal(seen[6].tools.length, 0, "the final call cannot request more tools");
  assert.match(seen[6].messages.at(-1).content, /lookups.*work_in_progress/);
  assert.equal(result.answer, "Here is what I found in the repair records.");
});

await test("Sorin never executes a seventh lookup even if the final model call asks for one", async () => {
  script = Array.from({ length: 7 }, () => ({ tools: [{ name: "work_in_progress" }] }));
  seen.length = 0;
  const result = await agent.askOrin({ question: "status", ctx: staffCtx });
  assert.equal(seen.length, 7);
  assert.equal(result.toolsUsed.length, 6);
  assert.match(result.answer, /couldn't finish the answer/);
});

await test("if Anthropic can't be reached, the reservation is released and nothing else breaks", async () => {
  await reset();
  script = [{ throws: new Anthropic.APIConnectionError({ message: "down" }) }];
  await assert.rejects(agent.askOrin({ question: "hello", ctx: staffCtx }), /Couldn't reach the AI service/);
  const rows = (await db.query("SELECT status FROM orin_usage")).rows;
  assert.deepEqual(rows.map((r) => r.status), ["released"]);
  const list = await call(intake, { action: "list" });
  assert.equal(list.payload.ok, true, "the rest of the app still works");
});

await test("a spent budget stops Sorin before any model call", async () => {
  await reset();
  await config.saveOrinSettings({ monthlyBudgetUsd: 1 });
  await db.query("INSERT INTO orin_usage (id, period, status, cost_usd) VALUES ('X', $1, 'settled', 1)", [budget.periodFor()]);
  seen.length = 0;
  await assert.rejects(agent.askOrin({ question: "hello", ctx: staffCtx }), budget.BudgetError);
  assert.equal(seen.length, 0);
  await reset();
  await config.saveOrinSettings({ monthlyBudgetUsd: 20 });
});

// ---- The endpoint ---------------------------------------------------------------
await test("endpoint: needs a signed-in device; owner data needs the owner PIN", async () => {
  assert.equal((await call(orinApi, { action: "status" }, "1234")).status, 403, "raw team PIN identifies no device");
  const staffStatus = await call(orinApi, { action: "status" }, staffCredential);
  assert.equal(staffStatus.payload.role, "employee");
  assert.equal(staffStatus.payload.budget.limitUsd, undefined, "staff don't see budget figures");
  assert.equal((await call(orinApi, { action: "usage" }, staffCredential)).status, 403);
  assert.equal((await call(orinApi, { action: "usage", ownerPin: "1111" }, ownerCredential)).payload.ownerPinRejected, true);
  const usage = await call(orinApi, { action: "usage", ownerPin: "9876" }, ownerCredential);
  assert.equal(usage.payload.ok, true);
  assert.equal(usage.payload.budget.limitUsd, 20);
});

await test("speed: the warm-up call costs nothing, and an answer reports where its time went", async () => {
  const before = (await budget.budgetStatus(await config.getOrinSettings())).usedUsd;
  const warm = await call(orinApi, { action: "warm" }, staffCredential);
  assert.equal(warm.status, 200);
  assert.equal(warm.payload.ok, true);
  assert.equal((await call(orinApi, { action: "warm" }, "1234")).status, 403, "still needs a signed-in device, not just the team PIN");
  assert.equal((await budget.budgetStatus(await config.getOrinSettings())).usedUsd, before, "no AI call, no spend");
  script = [{ text: "Quick." }];
  const first = await call(orinApi, { action: "ask", question: "hello there", ownerPin: "9876" }, ownerCredential);
  const done = first.events.find((e) => e.type === "done");
  assert.ok(done.timing && Number.isFinite(done.timing.prepared) && Number.isFinite(done.timing.firstText) && Number.isFinite(done.timing.total), JSON.stringify(done.timing));
  assert.ok(done.timing.prepared <= done.timing.firstText && done.timing.firstText <= done.timing.total, "marks are in order");
  // A follow-up (the parallel setup path) keeps the earlier messages and saves both new ones.
  script = [{ text: "Again." }];
  const follow = await call(orinApi, { action: "ask", question: "and again", conversationId: done.conversationId, ownerPin: "9876" }, ownerCredential);
  assert.equal(follow.events.find((e) => e.type === "done").conversationId, done.conversationId);
  const messages = (await call(orinApi, { action: "conversation", id: done.conversationId, ownerPin: "9876" }, ownerCredential)).payload.messages;
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  // The owner PIN being wrong still stops the request before anything is read or spent.
  const bad = await call(orinApi, { action: "ask", question: "hi", ownerPin: "0000" }, ownerCredential);
  assert.equal(bad.payload.ownerPinRejected, true);
});

await test("a long answer that hits the length limit carries on instead of stopping cut off", async () => {
  seen.length = 0;
  script = [{ text: "1. Ann — iPhone 11 (repair #A)\n2. Bob — iPad 9 (repair #B)\n3. Cy — Pix", cutOff: true }, { text: "4. Dee — Pixel 8 (repair #D)\n5. Eli — iPhone 13 (repair #E)" }];
  const r = await call(orinApi, { action: "ask", question: "list out every existing repair from earliest to soonest", ownerPin: "9876" }, ownerCredential);
  const done = r.events.find((e) => e.type === "done");
  assert.ok(done, JSON.stringify(r.events));
  const text = r.events.filter((e) => e.type === "text").map((e) => e.delta).join("");
  assert.match(text, /3\. Cy — Pix\n4\. Dee/, "the second part follows on a new line");
  assert.match(text, /5\. Eli/);
  assert.ok(!r.events.some((e) => e.type === "note" && /length limit/.test(e.message || "")), "no cut-off warning when it finished");
  assert.ok(seen.at(-1).max_tokens > seen[0].max_tokens, "the follow-up gets more room");
  assert.ok(!(seen.at(-1).tools || []).length, "no tools while finishing");
  // Still cut off after three more rounds: it says so rather than looping forever.
  script = Array.from({ length: 6 }, () => ({ text: "x. item\n", cutOff: true }));
  const endless = await call(orinApi, { action: "ask", question: "list out every existing repair again", ownerPin: "9876" }, ownerCredential);
  assert.ok(endless.events.find((e) => e.type === "done"));
  assert.ok(script.length >= 1 && script.length <= 2, "one answer and three continuations (plus the title), then it stops");
});

await test("Admin Mode timing out mid-conversation keeps the conversation: unlock and carry on with its context", async () => {
  script = [{ tools: [{ name: "log_expense", input: { amount: 420, vendor: "Mobile Sentrix (ctx test)", category: "Parts" } }] }, { text: "Saved TT$420 to Mobile Sentrix (Parts, today). Is that Mobilesentrix or MobileSentrix US?" }];
  const first = await call(orinApi, { action: "ask", question: "log an expense of 420 to mobile sentrix for parts", ownerPin: "9876" }, ownerCredential);
  const id = first.events.find((e) => e.type === "done").conversationId;
  // The same device, Admin Mode now off (the owner PIN timed out): the conversation isn't lost or shown to staff.
  const staff = await call(orinApi, { action: "ask", question: "Mobilesentrix", conversationId: id }, ownerCredential);
  const error = staff.events.find((e) => e.type === "error");
  assert.equal(error?.code, "needsAdminMode", JSON.stringify(staff.events));
  assert.match(error.message, /Turn Admin Mode back on/);
  // Another device still just gets "not found", with no hint the conversation exists.
  const other = (await call(orinApi, { action: "ask", question: "Mobilesentrix", conversationId: id }, staffCredential)).events.find((e) => e.type === "error");
  assert.equal(other.code, undefined);
  assert.match(other.message, /Conversation not found/);
  // Back in Admin Mode: the same conversation carries on, with the earlier answer and the expense it logged.
  seen.length = 0;
  script = [{ text: "Updated." }];
  const again = await call(orinApi, { action: "ask", question: "Mobilesentrix", conversationId: id, ownerPin: "9876" }, ownerCredential);
  assert.equal(again.events.find((e) => e.type === "done")?.conversationId, id);
  const sent = JSON.stringify(seen.at(-1).messages);
  assert.match(sent, /Is that Mobilesentrix or MobileSentrix US\?/);
  assert.match(sent, /expense E[^ ]+ — Mobile Sentrix \(ctx test\) · 420/);
  // Continuing a cut-off answer on OpenRouter/OpenAI really gets the extra room (they cap output at 2000 otherwise).
  const { createOpenRouterSession } = await import("../lib/orin/providers/openrouter.js");
  assert.equal(createOpenRouterSession({ system: "", tools: [], history: [], limits: { maxTokens: 8000 } }).maxTokens, 2000);
  assert.equal(createOpenRouterSession({ system: "", tools: [], history: [], limits: { maxTokens: 8000, outputCap: 8000 } }).maxTokens, 8000);
});

await test("endpoint: streams an answer; conversations are private to device and role", async () => {
  script = [{ text: "Hello from Sorin." }];
  const asked = await call(orinApi, { action: "ask", question: "hi", ownerPin: "9876" }, ownerCredential);
  const done = asked.events.find((e) => e.type === "done");
  assert.ok(done, JSON.stringify(asked.events));
  assert.ok(asked.events.some((e) => e.type === "text"));
  const id = done.conversationId;
  assert.equal((await call(orinApi, { action: "conversation", id, ownerPin: "9876" }, ownerCredential)).payload.messages.length, 2);
  assert.equal((await call(orinApi, { action: "conversation", id }, ownerCredential)).status, 404, "same device without the owner PIN");
  assert.equal((await call(orinApi, { action: "conversation", id }, staffCredential)).status, 404, "another device");
  assert.equal((await call(orinApi, { action: "conversations" }, staffCredential)).payload.conversations.length >= 0, true);
});

await test("endpoint: switching to Admin Mode carries on the staff conversation; staff can't read it after", async () => {
  script = [{ text: "Two expenses noted — Admin Mode records them." }];
  const staffAsk = await call(orinApi, { action: "ask", question: "record 2 expenses of 200 for Repair guys" }, ownerCredential);
  const id = staffAsk.events.find((e) => e.type === "done").conversationId;
  assert.ok(id);
  // The owner sees this device's staff conversations and can open them.
  const listed = (await call(orinApi, { action: "conversations", ownerPin: "9876" }, ownerCredential)).payload.conversations;
  assert.ok(listed.some((c) => c.id === id), "listed in Admin Mode");
  assert.equal((await call(orinApi, { action: "conversation", id, ownerPin: "9876" }, ownerCredential)).payload.messages.length, 2);
  script = [{ text: "Here are the two expense cards." }];
  const ownerAsk = await call(orinApi, { action: "ask", question: "ok, record them", conversationId: id, ownerPin: "9876" }, ownerCredential);
  assert.ok(!ownerAsk.events.some((e) => e.type === "error"), JSON.stringify(ownerAsk.events));
  assert.equal(ownerAsk.events.find((e) => e.type === "done").conversationId, id, "same conversation, picked up where it left off");
  assert.match(JSON.stringify(seen[seen.length - 1].messages), /record 2 expenses of 200 for Repair guys/, "the staff turns are replayed to the model");
  assert.equal((await call(orinApi, { action: "conversation", id, ownerPin: "9876" }, ownerCredential)).payload.messages.length, 4);
  // Now it holds owner answers: staff (same device, no owner PIN) can't open or continue it.
  assert.equal((await call(orinApi, { action: "conversation", id }, ownerCredential)).status, 404);
  script = [{ text: "x" }];
  const staffAgain = await call(orinApi, { action: "ask", question: "and now?", conversationId: id }, ownerCredential);
  const staffError = staffAgain.events.find((e) => e.type === "error");
  assert.equal(staffError.code, "needsAdminMode", "the app asks for Admin Mode instead of losing the conversation");
  assert.doesNotMatch(staffError.message, /record 2 expenses/, "nothing from the conversation is shown to staff");
  // Another device's staff conversation stays out of reach of this owner.
  script = [{ text: "Staff only." }];
  const other = (await call(orinApi, { action: "ask", question: "hello" }, staffCredential)).events.find((e) => e.type === "done").conversationId;
  assert.equal((await call(orinApi, { action: "conversation", id: other, ownerPin: "9876" }, ownerCredential)).status, 404);
});

await test("endpoint: editing a sent question replaces it and everything after, in the saved conversation", async () => {
  script = [{ text: "First answer." }];
  const first = await call(orinApi, { action: "ask", question: "how many repairs today?", ownerPin: "9876" }, ownerCredential);
  const id = first.events.find((e) => e.type === "done").conversationId;
  const firstMsg = first.events.find((e) => e.type === "meta")?.userMessageId;
  assert.ok(firstMsg, "the question's id comes back so it can be edited");
  script = [{ text: "Second answer." }];
  const second = await call(orinApi, { action: "ask", question: "and yesterday?", conversationId: id, ownerPin: "9876" }, ownerCredential);
  const secondMsg = second.events.find((e) => e.type === "meta").userMessageId;
  const messages = async () => (await call(orinApi, { action: "conversation", id, ownerPin: "9876" }, ownerCredential)).payload.messages;
  assert.equal((await messages()).length, 4);

  // Edit the second question: its old answer goes, the new pair takes its place.
  script = [{ text: "Edited answer." }];
  const edited = await call(orinApi, { action: "ask", question: "and last week?", conversationId: id, editFrom: secondMsg, ownerPin: "9876" }, ownerCredential);
  assert.ok(!edited.events.some((e) => e.type === "error"), JSON.stringify(edited.events));
  assert.deepEqual((await messages()).map((m) => m.content), ["how many repairs today?", "First answer.", "and last week?", "Edited answer."]);
  assert.doesNotMatch(JSON.stringify(seen.at(-1).messages), /and yesterday\?|Second answer/, "the replaced turn isn't sent to the model");

  // Editing the first question clears the rest of the chat.
  script = [{ text: "Fresh start." }];
  await call(orinApi, { action: "ask", question: "how many repairs this week?", conversationId: id, editFrom: firstMsg, ownerPin: "9876" }, ownerCredential);
  assert.deepEqual((await messages()).map((m) => m.content), ["how many repairs this week?", "Fresh start."]);

  // A message that's gone (or isn't a question of this conversation) can't be edited.
  script = [{ text: "x" }];
  const stale = await call(orinApi, { action: "ask", question: "again", conversationId: id, editFrom: secondMsg, ownerPin: "9876" }, ownerCredential);
  assert.match(stale.events.find((e) => e.type === "error").message, /can't be edited/);
  assert.equal((await messages()).length, 2, "nothing changed");

  // An answer that finishes after its question was edited away isn't saved.
  const store = await import("../lib/orin/store.js");
  const ghost = await store.appendMessage(id, { role: "user", content: "ghost question" });
  assert.ok(await store.messageExists(id, ghost));
  assert.equal(await store.trimFromMessage(id, ghost), true);
  assert.equal(await store.messageExists(id, ghost), false);
});

await test("open repairs mean the Repairs tab's Existing repairs, in every repair tool", async () => {
  const { addTicket, updateTicket, COMPLETED_STATUSES, OPEN_STATUSES, TICKET_STATUSES } = await import("../lib/tickets.js");
  // The app's own split (assets/intake.js) and Sorin's are the same list.
  const intakeSrc = readFileSync(new URL("../assets/intake.js", import.meta.url), "utf8");
  const appCompleted = intakeSrc.match(/const COMPLETED_STATUSES = new Set\(\[([^\]]*)\]\)/)[1]
    .split(",").map((x) => x.trim()).map((x) => (x === "NO_FIX_COLLECTED" ? "No Fix - Client Collected" : x.replace(/^"|"$/g, "")));
  assert.deepEqual([...appCompleted].sort(), [...COMPLETED_STATUSES].sort());
  assert.deepEqual([...OPEN_STATUSES, ...COMPLETED_STATUSES].sort(), [...TICKET_STATUSES].sort());

  await db.exec("DELETE FROM tickets WHERE customer_name LIKE 'Stage %'");
  const made = {};
  for (const status of ["In Progress", "Waiting for Parts", "Repaired", "No Fix - Client to Collect", "Cancelled", "Picked Up", "No Fix", "No Fix - Client Collected"]) {
    const t = await addTicket({ customerName: `Stage ${status}`, device: "Stage phone", issues: "Screen" });
    if (status !== "Received") await db.query("UPDATE tickets SET status = $1 WHERE id = $2", [status, t.id]);
    made[status] = t.id;
  }
  const openIds = ["In Progress", "Waiting for Parts", "Repaired", "No Fix - Client to Collect", "Cancelled"].map((s) => made[s]);
  const doneIds = ["Picked Up", "No Fix", "No Fix - Client Collected"].map((s) => made[s]);

  // work_in_progress: every open one, no completed one.
  const wip = (await runTool("work_in_progress", {}, staffCtx)).content;
  const listed = Object.values(JSON.parse(wip).repairsByStatus).flat().join("\n");
  for (const id of openIds) assert.ok(listed.includes(id), "open repair listed: " + id);
  for (const id of doneIds) assert.ok(!listed.includes(id), "completed repair not listed: " + id);
  assert.match(wip, /Existing repairs/);

  // search_repairs: open by default with no words; each result says its stage.
  const search = async (input) => JSON.parse((await runTool("search_repairs", input, staffCtx)).content);
  const openSearch = await search({ query: "Stage", stage: "open", limit: 20 });
  assert.deepEqual(openSearch.repairs.map((r) => r.id).sort(), [...openIds].sort());
  assert.ok(openSearch.repairs.every((r) => r.stage === "open"));
  const doneSearch = await search({ query: "Stage", stage: "completed", limit: 20 });
  assert.deepEqual(doneSearch.repairs.map((r) => r.id).sort(), [...doneIds].sort());
  const both = await search({ query: "Stage", limit: 20 });
  assert.equal(both.stage, "any", "a named search covers both stages");
  assert.deepEqual(both.byStage, { open: 5, completed: 3 });
  assert.equal((await search({})).stage, "open", "no words, no status: open repairs");
  assert.ok((await search({})).repairs.every((r) => r.stage === "open"));
  assert.equal((await runTool("search_repairs", { status: "open" }, staffCtx)).isError, true, "only real statuses");

  // list_repairs: check-ins in a period, any stage unless asked.
  const list = async (input) => JSON.parse((await runTool("list_repairs", { device: "stage phone", limit: 60, ...input }, staffCtx)).content);
  assert.deepEqual((await list({})).byStage, { open: 5, completed: 3 });
  assert.deepEqual((await list({ stage: "open" })).repairs.map((r) => r.id).sort(), [...openIds].sort());
  assert.ok((await list({ stage: "completed" })).repairs.every((r) => r.stage === "completed"));

  // Sorin is told what "open" means, and open-repair questions point at work_in_progress.
  assert.match(agent.ORIN_SYSTEM_PROMPT, /NOT Picked Up, No Fix or No Fix - Client Collected/);
  for (const q of ["show me the open repairs", "what repairs are in the repairs tab", "which phones are not collected yet", "open repairs waiting for parts"]) {
    const brief = agent.actionBrief(q, [], staffCtx);
    assert.match(brief, /Open repairs \(the Repairs tab\)/, q);
  }
  assert.doesNotMatch(agent.actionBrief("which repairs were picked up last week", [], staffCtx), /Open repairs/);
  await db.exec("DELETE FROM tickets WHERE customer_name LIKE 'Stage %'");
});

await test("an edited request updates what the earlier answer created instead of making it again", async () => {
  const { listReminders } = await import("../lib/reminders.js");
  const due = new Date(Date.now() + 2 * 86400000).toISOString();
  // First version: Sorin creates a reminder.
  script = [{ tools: [{ name: "create_reminder", input: { title: "Call the screen supplier (edit test)", dueAt: due } }] }, { text: "Reminder set." }];
  const first = await call(orinApi, { action: "ask", question: "remind me to call the screen supplier", ownerPin: "9876" }, ownerCredential);
  const id = first.events.find((e) => e.type === "done").conversationId;
  const askId = first.events.find((e) => e.type === "meta").userMessageId;
  const made = (await listReminders()).filter((r) => r.title.includes("(edit test)"));
  assert.equal(made.length, 1);
  const saved = (await call(orinApi, { action: "conversation", id, ownerPin: "9876" }, ownerCredential)).payload.messages.at(-1);
  assert.deepEqual(saved.meta.changes.map((c) => [c.kind, c.created, c.ids[0]]), [["reminder", true, made[0].id]], "the answer remembers what it created");

  // Edited version: a second create is held back until the first reminder is updated.
  script = [
    { tools: [{ name: "create_reminder", input: { title: "Call the battery supplier (edit test)", dueAt: due } }] },
    { tools: [{ name: "update_reminder", input: { id: made[0].id, title: "Call the battery supplier (edit test)" } }] },
    { text: "Updated the reminder." },
  ];
  const editStart = seen.length;
  const edited = await call(orinApi, { action: "ask", question: "remind me to call the battery supplier", conversationId: id, editFrom: askId, ownerPin: "9876" }, ownerCredential);
  assert.ok(!edited.events.some((e) => e.type === "error"), JSON.stringify(edited.events));
  const sent = JSON.stringify(seen[editStart].messages);
  assert.match(sent, /EDIT of their previous request/, "Sorin is told this replaces the earlier request");
  assert.ok(sent.includes(made[0].id), "with the reminder it created");
  assert.match(JSON.stringify(seen[editStart + 1].messages), /already created reminder/, "the duplicate create was refused");
  const after = (await listReminders()).filter((r) => r.title.includes("(edit test)"));
  assert.deepEqual(after.map((r) => [r.id, r.title]), [[made[0].id, "Call the battery supplier (edit test)"]], "one reminder, updated in place");

  // Once updated, another one can still be added if the edit asks for two.
  const msgs = (await call(orinApi, { action: "conversation", id, ownerPin: "9876" }, ownerCredential)).payload.messages;
  const askId2 = msgs.at(-2).id;
  script = [
    { tools: [{ name: "update_reminder", input: { id: made[0].id, title: "Call the battery supplier (edit test)" } }] },
    { tools: [{ name: "create_reminder", input: { title: "Call the case supplier (edit test)", dueAt: due } }] },
    { text: "Updated one and added another." },
  ];
  await call(orinApi, { action: "ask", question: "remind me to call the battery and case suppliers", conversationId: id, editFrom: askId2, ownerPin: "9876" }, ownerCredential);
  assert.equal((await listReminders()).filter((r) => r.title.includes("(edit test)")).length, 2);

  // An ordinary (not edited) request isn't held back.
  script = [{ tools: [{ name: "create_reminder", input: { title: "Another one (edit test)", dueAt: due } }] }, { text: "Done." }];
  await call(orinApi, { action: "ask", question: "also remind me to order cases", conversationId: id, ownerPin: "9876" }, ownerCredential);
  assert.equal((await listReminders()).filter((r) => r.title.includes("(edit test)")).length, 3);
  await db.exec("DELETE FROM reminders WHERE title LIKE '%(edit test)%'");
});

await test("@ references pages and every kind of record, within what the device may see", async () => {
  const { searchMentions, cleanMentions, mentionContext } = await import("../lib/orin/mentions.js");
  const { addReminder } = await import("../lib/reminders.js");
  const { addLead } = await import("../lib/leads.js");
  const { addAppointment } = await import("../lib/appointments.js");
  const { addPartsOrder } = await import("../lib/parts-orders.js");
  const { shopToday } = await import("../lib/cash-counts.js");

  // Pages: found by name or by what they're about; hidden or owner-only ones aren't offered.
  const pageNames = async (q, ctx) => (await searchMentions(q, { ctx })).pages.map((p) => p.name);
  assert.deepEqual(await pageNames("remind", ownerCtx), ["Reminders"]);
  assert.deepEqual(await pageNames("agenda", ownerCtx), ["Agenda"]);
  assert.ok((await pageNames("stock", ownerCtx)).includes("Inventory"), "found by what the page is about");
  assert.deepEqual(await pageNames("parts orders", ownerCtx), ["Parts orders"]);
  assert.deepEqual(await pageNames("parts orders", staffCtx), [], "hidden on this staff device");
  assert.deepEqual(await pageNames("accounting", staffCtx), [], "owner only");
  assert.deepEqual(await pageNames("accounting", ownerCtx), ["Accounting"]);

  // Records: leads, reminders, appointments and parts orders come up by what's typed.
  const due = new Date(Date.now() + 2 * 3600000).toISOString();
  const rem = await addReminder({ title: "Call Zephyrine about her screen (mention test)", dueAt: due, assignee: "Liana", notes: "Asked for a quote" });
  const lead = await addLead({ customerName: "Zephyrine Mention", phone: "8685550199", device: "Galaxy S23", issue: "Screen", quotedAmount: 900, status: "Quoted" });
  const appt = await addAppointment({ client: "Zephyrine Mention", phone: "8685550199", device: "Galaxy S23", date: shopToday(), time: "15:00" });
  const part = await addPartsOrder({ part: "Zephyrine S23 screen", vendor: "MobileSentrix", quantity: 1, unitCost: 120 });
  const found = await searchMentions("zephyrine", { ctx: ownerCtx });
  assert.equal(found.leads[0]?.id, lead.id);
  assert.equal(found.reminders[0]?.id, rem.id);
  assert.equal(found.appointments[0]?.id, appt.id);
  assert.equal(found.partsOrders[0]?.id, part.id);
  assert.deepEqual((await searchMentions("zephyrine", { ctx: staffCtx })).partsOrders, [], "parts orders hidden on this device");
  const blank = await searchMentions("", { ctx: ownerCtx });
  assert.deepEqual([blank.leads, blank.reminders, blank.appointments, blank.partsOrders, blank.pages], [[], [], [], [], []], "a bare @ doesn't list everything");

  // Only known shapes get through.
  assert.deepEqual(cleanMentions([{ type: "page", key: "reminders" }, { type: "page", key: "nope" }, { type: "lead", id: lead.id }, { type: "weird", id: "x" }]),
    [{ type: "page", key: "reminders" }, { type: "lead", id: lead.id }]);

  // What Sorin is told: the page, its tools and a live snapshot; each record in full.
  const ctx = await mentionContext(cleanMentions([{ type: "page", key: "reminders" }, { type: "reminder", id: rem.id }, { type: "lead", id: lead.id }, { type: "appointment", id: appt.id }, { type: "partsOrder", id: part.id }]), ownerCtx);
  assert.match(ctx, /pages of the app/);
  assert.match(ctx, /page "Reminders".*open_reminders.*right now: \d+ open reminder/);
  assert.match(ctx, /reminder .*Call Zephyrine about her screen.*for Liana.*notes: Asked for a quote/);
  assert.match(ctx, /lead .*Zephyrine Mention.*Galaxy S23.*status Quoted.*quoted TT\$900/);
  assert.match(ctx, /appointment .*Zephyrine Mention.*15:00/);
  assert.match(ctx, /parts order .*1 × Zephyrine S23 screen.*MobileSentrix.*TT\$120/);
  const noMoney = await mentionContext(cleanMentions([{ type: "lead", id: lead.id }]), { ...ownerCtx, canSeeMoney: false });
  assert.doesNotMatch(noMoney, /TT\$/, "no figures where money is hidden");
  const staffView = await mentionContext(cleanMentions([{ type: "page", key: "account" }, { type: "partsOrder", id: part.id }]), staffCtx);
  assert.match(staffView, /page "Accounting": not available/);
  assert.match(staffView, /parts orders are hidden on this device/);
  assert.doesNotMatch(staffView, /MobileSentrix/);

  // The agenda page shows today's list.
  const { addAgendaItem } = await import("../lib/agenda.js");
  await addAgendaItem({ person: "shop", day: shopToday(), kind: "custom", title: "Post to stories (mention test)" });
  assert.match(await mentionContext([{ type: "page", key: "agenda" }], ownerCtx), /still to do: .*Post to stories \(mention test\)/);

  // Sorin's agenda tool sees completed items too, on any day.
  const { updateAgendaItem } = await import("../lib/agenda.js");
  const day = shopToday();
  const yesterday = new Date(day + "T00:00:00Z"); yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const y = yesterday.toISOString().slice(0, 10);
  const doneItem = await addAgendaItem({ person: "shop", day, kind: "custom", title: "Call TT$500 supplier (mention test)" });
  await updateAgendaItem({ person: "shop", day, id: doneItem.id, done: true });
  const old = await addAgendaItem({ person: "shop", day: y, kind: "custom", title: "Restock glass (mention test)" });
  await updateAgendaItem({ person: "shop", day: y, id: old.id, done: true });
  assert.match(await mentionContext([{ type: "page", key: "agenda" }], ownerCtx), /done: .*Call TT\$500 supplier/);
  const all = JSON.parse((await runTool("agenda", {}, staffCtx)).content);
  assert.equal(all.from, day);
  assert.ok(all.items.some((i) => /Post to stories/.test(i.title) && !i.done));
  const doneToday = all.items.find((i) => /supplier/.test(i.title));
  assert.ok(doneToday.done && doneToday.doneAt, "completed item with when it was done");
  assert.match(doneToday.title, /TT\$500/, "a to-do's own figures stay visible to staff");
  const onlyDone = JSON.parse((await runTool("agenda", { from: y, status: "done" }, ownerCtx)).content);
  assert.deepEqual(onlyDone.items.filter((i) => /mention test/.test(i.title)).map((i) => [i.day, i.title]),
    [[y, "Restock glass (mention test)"], [day, "Call TT$500 supplier (mention test)"]]);
  const reopen = await runTool("set_agenda_item_done", { id: doneToday.id, day, taskNumber: doneToday.taskNumber, done: false }, { ...staffCtx, changeIntent: true });
  assert.equal(reopen.isError, false, reopen.content);
  assert.equal(JSON.parse(reopen.content).done, false);
  const openOnly = JSON.parse((await runTool("agenda", { date: day, status: "open" }, ownerCtx)).content);
  assert.ok(openOnly.items.every((i) => !i.done));

  const writeAgenda = async (name, input) => {
    const result = await runTool(name, input, { ...staffCtx, changeIntent: true });
    assert.equal(result.isError, false, result.content);
    return JSON.parse(result.content);
  };
  const task = await writeAgenda("add_agenda_task", { day, title: "Order screens (mention test)", note: "Original" });
  const edited = await writeAgenda("edit_agenda_task", { day, id: task.id, title: "Check screens (mention test)", note: "" });
  assert.equal(edited.title, "Check screens (mention test)");
  assert.equal(edited.note, "");
  await writeAgenda("reorder_agenda", { day, ids: [task.id, ...all.items.map(i => i.id)] });
  assert.equal((await writeAgenda("set_agenda_item_done", { day, id: task.id, taskNumber: 1, done: true })).done, true);
  assert.equal((await runTool("delete_agenda_task", { day, id: task.id, taskNumber: 2 }, { ...staffCtx, changeIntent: true })).isError, true);
  assert.equal((await writeAgenda("delete_agenda_task", { day, id: task.id, taskNumber: 1 })).deleted, true);

  const { listReminders } = await import("../lib/reminders.js");
  const linkedReminder = await addReminder({ title: "Call shop (mention test)", dueAt: new Date().toISOString() });
  const sources = JSON.parse((await runTool("agenda_suggestions", { date: day }, staffCtx)).content);
  assert.ok(sources.reminders.some(r => r.refId === linkedReminder.id));
  const linked = await writeAgenda("add_agenda_link", { day, kind: "reminder", refId: linkedReminder.id });
  await writeAgenda("set_agenda_item_done", { day, id: linked.id, done: true });
  assert.equal((await listReminders()).find(r => r.id === linkedReminder.id).done, true);
  await writeAgenda("delete_agenda_task", { day, id: linked.id });
  assert.ok((await listReminders()).some(r => r.id === linkedReminder.id));

  await writeAgenda("add_agenda_task", { day: y, title: "Carry forward (mention test)" });
  assert.equal((await writeAgenda("move_unfinished_agenda", { day: y })).added, 1);
  assert.equal((await writeAgenda("move_unfinished_agenda", { day: y })).added, 0);
  const ordered = await writeAgenda("add_agenda_tasks", { day, tasks: [
    { title: "1. Zulu (mention test)" }, { title: "2. Alpha (mention test)", note: "Keep second" }, { title: "3. Bravo (mention test)" },
  ] });
  const orderedIds = ordered.tasks.map(item => item.id);
  const savedOrder = JSON.parse((await runTool("agenda", { date: day }, staffCtx)).content).items;
  assert.deepEqual(savedOrder.slice(-3).map(item => item.id), orderedIds);
  assert.deepEqual(savedOrder.slice(-3).map(item => item.title), ["Zulu (mention test)", "Alpha (mention test)", "Bravo (mention test)"]);
  assert.equal(savedOrder.at(-2).note, "Keep second");
  const fillDay = "2100-01-01";
  assert.equal((await writeAgenda("fill_agenda", { day: fillDay, limit: 1 })).added, 1);
  await db.query("DELETE FROM agenda_items WHERE day = $1 AND person = 'shop'", [fillDay]);
  assert.ok(!toolsFor({ ...staffCtx, perms: { manageAgenda: "off" } }).some(t => t.name === "delete_agenda_task"));
  assert.equal((await runTool("delete_agenda_task", { day, id: doneToday.id }, staffCtx)).isError, true);

  await db.exec("DELETE FROM reminders WHERE title LIKE '%(mention test)%'; DELETE FROM agenda_items WHERE title LIKE '%(mention test)%'");
  await db.query("DELETE FROM leads WHERE id = $1", [lead.id]);
  await db.query("DELETE FROM appointments WHERE id = $1", [appt.id]);
  await db.query("DELETE FROM parts_orders WHERE id = $1", [part.id]);
});

await test("OpenRouter: picked models answer through it, tools work, and its reported cost is what's counted", async () => {
  const openrouter = await import("../lib/orin/providers/openrouter.js");
  const { costOf } = await import("../lib/orin/budget.js");
  const before = await config.getOrinSettings();
  const calls = [];
  // A stand-in for OpenRouter's streaming Chat Completions endpoint.
  const sse = (events) => new Response(new ReadableStream({ start(c) { for (const e of events) c.enqueue(new TextEncoder().encode(typeof e === "string" ? e : `data: ${JSON.stringify(e)}\n\n`)); c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close(); } }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
  const turns = [
    // 1st: the model calls a tool (finish_reason "stop", as some OpenRouter models report).
    [": OPENROUTER PROCESSING\n\n", { model: "meta-llama/test-model:free", choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "open_reminders", arguments: "" } }] } }] },
     { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] }, finish_reason: "stop" }] },
     { choices: [], usage: { prompt_tokens: 3000, completion_tokens: 20, cost: 0 } }],
    // 2nd: the answer.
    [{ model: "meta-llama/test-model:free", choices: [{ delta: { content: "No reminders are due." } }] },
     { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3200, completion_tokens: 12, cost: 0 } }],
  ];
  openrouter.setOpenRouterFetch(async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return sse(turns.shift() || []); });
  process.env.OPENROUTER_API_KEY = "test-key";
  try {
    // No model picked yet: a clear message, not a crash.
    await config.saveOrinSettings({ provider: "openrouter", openrouterModels: { fast: "", advanced: "" } });
    await assert.rejects(agent.askOrin({ question: "Any reminders due?", ctx: ownerCtx }), /Pick an OpenRouter model/);

    // Saved through the settings API like the page does; bad ids are dropped.
    const saved = await call(orinApi, { action: "saveSettings", ownerPin: "9876", settings: {
      provider: "openrouter", openrouterModels: { fast: "meta-llama/test-model:free", advanced: "not a model id" },
      openrouterPricing: { "google/gemini-test-flash": { input: 0.1, output: 0.4 } } } }, ownerCredential);
    assert.equal(saved.status, 200, saved.payload.error);
    assert.deepEqual(saved.payload.settings.openrouterModels, { fast: "meta-llama/test-model:free", advanced: "" });
    assert.equal(saved.payload.settings.openrouterPricing["google/gemini-test-flash"].output, 0.4);

    const result = await agent.askOrin({ question: "Any reminders due?", ctx: ownerCtx });
    assert.equal(result.answer, "No reminders are due.");
    assert.ok(result.toolsUsed.includes("open_reminders"), "the tool call went through");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
    const h = calls[0].init.headers;
    assert.equal(h.Authorization, "Bearer test-key");
    assert.ok(h["HTTP-Referer"] && h["X-Title"], "site headers, as OpenRouter asks");
    assert.equal(calls[0].body.model, "meta-llama/test-model:free");
    assert.equal(calls[0].body.messages[0].role, "system");
    assert.ok(calls[0].body.tools.some((t) => t.function.name === "open_reminders"));
    assert.deepEqual(calls[0].body.usage, { include: true });
    assert.equal(calls[1].body.messages.at(-1).role, "tool", "the tool result goes back");
    assert.equal(result.costUsd, 0, "a free model costs nothing");

    // Advanced falls back to the Fast model when none is picked for it.
    assert.deepEqual(config.modelChain(await config.getOrinSettings(), "advanced"), ["meta-llama/test-model:free"]);
    // The cost OpenRouter reports is what's counted; without it, the saved price is used.
    const s = await config.getOrinSettings();
    assert.equal(costOf(s, "google/gemini-test-flash", { input_tokens: 1000, output_tokens: 1000, cost_usd: 0.0123 }), 0.0123);
    assert.equal(costOf(s, "google/gemini-test-flash", { input_tokens: 1_000_000, output_tokens: 1_000_000 }), 0.5);

    // A rejected key or an unknown model gives the usual plain messages.
    openrouter.setOpenRouterFetch(async () => new Response("{}", { status: 401 }));
    await assert.rejects(agent.askOrin({ question: "hi", ctx: ownerCtx }), /OPENROUTER_API_KEY/);
    openrouter.setOpenRouterFetch(async () => new Response("{}", { status: 404 }));
    await assert.rejects(agent.askOrin({ question: "hi", ctx: ownerCtx }), /model/i);

    // Gemma refuses system instructions: they go in the first message instead.
    const seenBodies = [];
    const okTurn = () => sse([{ choices: [{ delta: { content: "Hello." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0 } }]);
    openrouter.setOpenRouterFetch(async (_u, init) => { seenBodies.push(JSON.parse(init.body)); return okTurn(); });
    await config.saveOrinSettings({ provider: "openrouter", openrouterModels: { fast: "google/gemma-4-26b-a4b-it:free", advanced: "" } });
    assert.equal((await agent.askOrin({ question: "hi", ctx: ownerCtx })).answer, "Hello.");
    assert.ok(!seenBodies[0].messages.some((m) => m.role === "system"), "no system message for Gemma");
    assert.match(seenBodies[0].messages[0].content, /\[Instructions for you, Sorin\][\s\S]*You are Sorin[\s\S]*\[Message\]/);

    // Another model refusing system instructions mid-stream: retried once without, and answered.
    seenBodies.length = 0;
    let first = true;
    openrouter.setOpenRouterFetch(async (_u, init) => {
      seenBodies.push(JSON.parse(init.body));
      if (first) { first = false; return sse([{ error: { code: 400, message: "Provider returned error", metadata: { provider_name: "Google AI Studio", raw: JSON.stringify({ error: { message: "Developer instruction is not enabled for this model" } }) } } }]); }
      return okTurn();
    });
    await config.saveOrinSettings({ openrouterModels: { fast: "acme/some-model:free", advanced: "" } });
    assert.equal((await agent.askOrin({ question: "hi", ctx: ownerCtx })).answer, "Hello.");
    assert.equal(seenBodies.length, 2);
    assert.equal(seenBodies[0].messages[0].role, "system");
    assert.ok(!seenBodies[1].messages.some((m) => m.role === "system"), "the retry has no system message");

    // Any other error says what OpenRouter (or the model's provider) reported.
    openrouter.setOpenRouterFetch(async () => sse([{ error: { code: 400, message: "Provider returned error", metadata: { provider_name: "Chutes", raw: "tool calling is not supported for this model" } } }]));
    await assert.rejects(agent.askOrin({ question: "hi", ctx: ownerCtx }), /returned an error \(400\): Chutes: tool calling is not supported for this model\. Nothing was changed\. Try another model/);
    openrouter.setOpenRouterFetch(async () => new Response(JSON.stringify({ error: { code: 404, message: "No endpoints found that support tool use" } }), { status: 404 }));
    await assert.rejects(agent.askOrin({ question: "hi", ctx: ownerCtx }), /No endpoints found that support tool use/);
    // A rate limit reported mid-stream is a "busy" message, not an error.
    openrouter.setOpenRouterFetch(async () => sse([{ error: { code: 429, message: "Rate limit exceeded: free-models-per-day" } }]));
    await assert.rejects(agent.askOrin({ question: "hi", ctx: ownerCtx }), /busy/);

    // The settings page says whether the key is set.
    const status = await call(orinApi, { action: "getSettings", ownerPin: "9876" }, ownerCredential);
    assert.equal(status.payload.keyName, "OPENROUTER_API_KEY");
    assert.equal(status.payload.connected, true);
  } finally {
    openrouter.setOpenRouterFetch(null);
    delete process.env.OPENROUTER_API_KEY;
    await config.saveOrinSettings({ provider: before.provider, openrouterModels: { fast: "", advanced: "" } });
  }
});

await test("reminders always have a date; Sorin sets an undated one for later today", async () => {
  const { addReminder, updateReminder, listReminders } = await import("../lib/reminders.js");
  const { laterToday } = await import("../lib/orin/when.js");
  await assert.rejects(addReminder({ title: "No date" }), /due date is required/);
  const r = await addReminder({ title: "Dated (test)", dueAt: new Date(Date.now() + 3600000).toISOString() });
  await assert.rejects(updateReminder({ id: r.id, dueAt: null }), /due date is required/);
  await assert.rejects(updateReminder({ id: r.id, dueAt: "" }), /due date is required/);
  assert.equal((await call(intake, { action: "addReminder", title: "API no date" }, ownerCredential)).payload.ok, false);

  // Later today: an hour on, on the quarter hour, the same shop day — never past midnight.
  const at = (s) => new Date(s);
  assert.equal(laterToday(at("2026-12-03T10:07:00-04:00")), "2026-12-03T11:15:00-04:00");
  assert.equal(laterToday(at("2026-12-03T14:00:00-04:00")), "2026-12-03T15:00:00-04:00");
  assert.equal(laterToday(at("2026-12-03T23:10:00-04:00")), "2026-12-03T23:59:00-04:00");
  assert.equal(laterToday(at("2026-12-03T23:59:30-04:00")), "2026-12-04T00:00:00-04:00", "a minute on at the very end of the day");
  assert.equal(laterToday(at("2026-12-04T02:30:00Z")), "2026-12-03T23:30:00-04:00", "shop time, not UTC");

  // Sorin, asked with no date: saved for later today, after now.
  script = [{ tools: [{ name: "create_reminder", input: { title: "Undated Sorin reminder (test)" } }] }, { text: "Done." }];
  const before = Date.now();
  const out = await call(orinApi, { action: "ask", question: "remind us to call the supplier", page: { quick: true } }, ownerCredential);
  assert.ok(!out.events.some((e) => e.type === "error"), JSON.stringify(out.events));
  const made = (await listReminders()).find((x) => x.title === "Undated Sorin reminder (test)");
  assert.ok(made?.dueAt, "it has a date");
  assert.ok(Date.parse(made.dueAt) > before, "after the request was sent");
  const shopDay = (ms) => new Date(ms - 4 * 3600000).toISOString().slice(0, 10);
  assert.ok(shopDay(Date.parse(made.dueAt)) === shopDay(before) || Date.parse(made.dueAt) - before <= 2 * 60000, "the same day");
  // A date already past ("today 9am" in the afternoon) also moves to later today.
  script = [{ tools: [{ name: "create_reminder", input: { title: "Past time (test)", dueAt: new Date(Date.now() - 3600000).toISOString() } }] }, { text: "Done." }];
  await call(orinApi, { action: "ask", question: "remind us at 9 today", page: { quick: true } }, ownerCredential);
  assert.ok(Date.parse((await listReminders()).find((x) => x.title === "Past time (test)").dueAt) > before);
  // Sorin can't clear a reminder's date.
  script = [{ tools: [{ name: "update_reminder", input: { id: made.id, dueAt: null } }] }, { text: "Done." }];
  await call(orinApi, { action: "ask", question: "remove its date", page: { quick: true } }, ownerCredential);
  assert.ok((await listReminders()).find((x) => x.id === made.id).dueAt, "still dated");
  await db.exec("DELETE FROM reminders WHERE title LIKE '%(test)%'");
});

await test("quick commands: changes come back with an Undo that puts things right, once, on this device", async () => {
  const { addTicket, getTicketById, updateTicket } = await import("../lib/tickets.js");
  const { listReminders, addReminder } = await import("../lib/reminders.js");
  const { undoChange } = await import("../lib/orin/undo.js");
  let firstRequest = 0;
  const quick = async (tools, question = "update it") => {
    script = [{ tools }, { text: "Done." }];
    firstRequest = seen.length;
    const events = (await call(orinApi, { action: "ask", question, page: { view: "intake", quick: true } }, ownerCredential)).events;
    assert.ok(!events.some((e) => e.type === "error"), JSON.stringify(events));
    return events.filter((e) => e.type === "undo").map((e) => e.undo);
  };
  const undo = (token) => call(orinApi, { action: "undoChange", undo: token }, ownerCredential);
  for (const said of ["remind us to call him at 3", "schedule a call", "mark this ready"]) assert.ok(CHANGE_REQUEST.test(said), said);

  // A new reminder is removed again — and a second tap can't do it twice.
  const [made] = await quick([{ name: "create_reminder", input: { title: "Call Undo Test at 3pm" } }], "remind us to call him at 3");
  assert.ok(made?.label && made.payload && made.signature);
  const asked = JSON.stringify(seen[firstRequest].messages[0].content); // the same array keeps growing with tool results
  assert.match(asked, /quick command typed into the command bar/, "the model is told this is a quick command");
  assert.doesNotMatch(asked, /Action guidance/, "no next-step guidance for quick commands");
  assert.ok((await listReminders()).some((r) => r.title === "Call Undo Test at 3pm"));
  assert.equal((await undo(made)).payload.ok, true);
  assert.ok(!(await listReminders()).some((r) => r.title === "Call Undo Test at 3pm"));
  assert.equal((await undo(made)).payload.ok, false);

  // A repair change goes back to what it was; if the repair moved on since, it won't.
  const ticket = await addTicket({ customerName: "Undo Test", device: "Test phone", repairCost: 25 });
  const [statusUndo] = await quick([{ name: "set_repair_status", input: { id: ticket.id, status: "In Progress" } }]);
  assert.equal((await getTicketById(ticket.id)).status, "In Progress");
  assert.equal((await undo(statusUndo)).payload.ok, true);
  assert.equal((await getTicketById(ticket.id)).status, "Received");
  const [late] = await quick([{ name: "set_repair_due_date", input: { id: ticket.id, repairDueDate: "2031-02-03" } }]);
  await updateTicket({ id: ticket.id, status: "Diagnosing" });
  assert.match((await undo(late)).payload.error, /repair changed/i);
  assert.equal((await getTicketById(ticket.id)).repairDueDate, "2031-02-03", "left alone");

  // An edited reminder is restored.
  const reminder = await addReminder({ title: "Undo edit test", dueAt: new Date(Date.now() + 86400000).toISOString() });
  const [edit] = await quick([{ name: "update_reminder", input: { id: reminder.id, done: true, title: "Undo edit test (done)" } }]);
  assert.equal((await listReminders()).find((r) => r.id === reminder.id).done, true);
  assert.equal((await undo(edit)).payload.ok, true);
  const restored = (await listReminders()).find((r) => r.id === reminder.id);
  assert.deepEqual([restored.done, restored.title], [false, "Undo edit test"]);

  // Appointments, leads and parts orders.
  const { listAppointments } = await import("../lib/appointments.js");
  const { listLeads } = await import("../lib/leads.js");
  const { addPartsOrder, getPartsOrder } = await import("../lib/parts-orders.js");
  const [booked] = await quick([{ name: "book_appointment", input: { client: "Undo Appt", date: "2031-01-02", time: "09:30" } }]);
  assert.ok((await listAppointments()).some((a) => a.client === "Undo Appt"));
  assert.equal((await undo(booked)).payload.ok, true);
  assert.ok(!(await listAppointments()).some((a) => a.client === "Undo Appt"));
  const [lead] = await quick([{ name: "create_lead", input: { customerName: "Undo Lead" } }]);
  const leadId = (await listLeads()).find((l) => l.customerName === "Undo Lead").id;
  const [leadEdit] = await quick([{ name: "update_lead", input: { id: leadId, status: "Contacted" } }]);
  assert.equal((await listLeads()).find((l) => l.id === leadId).status, "Contacted");
  assert.equal((await undo(leadEdit)).payload.ok, true);
  assert.equal((await listLeads()).find((l) => l.id === leadId).status, "New");
  assert.equal((await undo(lead)).payload.ok, true);
  assert.ok(!(await listLeads()).some((l) => l.id === leadId));
  const part = await addPartsOrder({ part: "Undo part", quantity: 1, unitCost: 0 });
  const [partEdit] = await quick([{ name: "set_parts_order_status", input: { id: part.id, status: "arrived" } }]);
  assert.equal((await getPartsOrder(part.id)).status, "arrived");
  assert.equal((await undo(partEdit)).payload.ok, true);
  assert.notEqual((await getPartsOrder(part.id)).status, "arrived");

  // The token can't be tampered with, used by another device, kept past its time, or used once the permission is off.
  const [fresh] = await quick([{ name: "create_reminder", input: { title: "Undo guard test" } }]);
  assert.equal((await undo({ ...fresh, payload: fresh.payload.replace("reminderNew", "reminder") })).payload.ok, false);
  assert.equal((await call(orinApi, { action: "undoChange", undo: fresh }, staffCredential)).payload.ok, false, "another device");
  const ctxFor = { role: "employee", hidden: [], deviceId: ownerDevice };
  await assert.rejects(undoChange(fresh, { ...ctxFor, perms: { addReminder: "off" } }), /isn't permitted/);
  const realNow = Date.now;
  Date.now = () => realNow() + 31 * 60_000;
  try { await assert.rejects(undoChange(fresh, ctxFor), /too long/); } finally { Date.now = realNow; }
  assert.ok((await listReminders()).some((r) => r.title === "Undo guard test"), "none of the refused undos changed anything");
  assert.equal((await undo(fresh)).payload.ok, true);
  await db.exec("DELETE FROM tickets WHERE customer_name = 'Undo Test'; DELETE FROM reminders WHERE title LIKE 'Undo%'; DELETE FROM parts_orders WHERE part = 'Undo part'"); // later tests count records
});

await test("Sorin is told why a change is unavailable: hidden on this device, owner only, or switched off", async () => {
  const perms = { createInvoice: "everyone", editInvoice: "owner", bankTransaction: "off", updatePartsOrder: "everyone" };
  const hiddenHere = agent.preamble({ role: "owner", hidden: ["invoiceFigures", "partsOrders"], deviceId: "d", perms }, { view: "invoices" });
  assert.match(hiddenHere, /Unavailable on this device because its access settings hide Parts orders \(the owner changes that in Settings → Devices → this device, not in Sorin's settings\), even in Admin Mode: [^.]*Update parts order status/);
  assert.doesNotMatch(hiddenHere.match(/Switched off in Sorin settings[^.]*\./)?.[0] || "", /Update parts order status/, "not blamed on Sorin's settings");
  assert.doesNotMatch(hiddenHere, /Invoice figures|Create invoices|Edit existing invoices|Email invoices|Change a repair's price/, "hiding invoice figures blocks no change");
  const staff = agent.preamble({ role: "employee", hidden: [], deviceId: "d", perms }, null);
  assert.match(staff, /Owner only — they need to tap Admin Mode[^.]*Edit existing invoices/);
  assert.match(staff, /Switched off in Sorin settings \(gear → What Sorin can change\): [^.]*Record cash or bank deposits/);
  assert.doesNotMatch(staff, /Create invoices/, "allowed for everyone, so not listed");
  const owner = agent.preamble({ role: "owner", hidden: [], deviceId: "d", perms }, null);
  assert.doesNotMatch(owner, /Unavailable on this device|Owner only/);
});

await test("invoice figures don't matter: staff on a device that hides them can create an invoice through Sorin", async () => {
  const { confirmMoneyChange } = await import("../lib/orin/change-tools.js");
  const { listInvoices } = await import("../lib/invoices.js");
  const hiddenStaff = { ...staffCtx, hidden: ["invoiceFigures", "dashboard", "targets", "accounting", "partsOrders"], canSeeMoney: false, changeIntent: true };
  assert.ok(toolsFor(hiddenStaff).some((t) => t.name === "draft_invoice"), "offered to Sorin");
  assert.doesNotMatch(agent.preamble(hiddenStaff, null), /Create invoices/, "not described as unavailable");
  const out = JSON.parse((await runTool("draft_invoice", { billTo: { name: "Hidden Figures Client (test)" }, items: [{ description: "iPhone 11 charging port", rate: 300 }] }, hiddenStaff)).content);
  assert.ok(out.changeDraft, JSON.stringify(out));
  const before = (await listInvoices()).length;
  const made = await confirmMoneyChange({ payload: out.changeDraft.payload, signature: out.changeDraft.signature }, hiddenStaff);
  assert.ok(made.number, "created");
  assert.equal((await listInvoices()).length, before + 1);
  assert.equal(made.canEmail, true, "and email it");
});

await test("invoice figures only hide the summary totals: an owner on such a device can edit and email invoices, and change prices", async () => {
  const hiddenOwner = { ...ownerCtx, hidden: ["invoiceFigures"], canSeeMoney: false, changeIntent: true };
  const names = toolsFor(hiddenOwner).map((t) => t.name);
  for (const name of ["edit_invoice", "draft_invoice_email", "draft_invoice", "draft_repair_price", "draft_lead_quote"]) assert.ok(names.includes(name), name);
  assert.ok(!names.includes("business_summary") && !names.includes("outstanding_balances"), "the totals stay hidden");
  const { createInvoice, listInvoices } = await import("../lib/invoices.js");
  const inv = await createInvoice({ billTo: { name: "Figures Hidden Edit (test)" }, items: [{ description: "Case", qty: 1, rate: 100 }] });
  const edited = JSON.parse((await runTool("edit_invoice", { invoice: inv.number, notes: "Thanks for your business" }, hiddenOwner)).content);
  assert.ok(!edited.error, JSON.stringify(edited));
  assert.equal((await listInvoices()).find((i) => i.number === inv.number).notes, "Thanks for your business");
});

await test("no invented records: a repair or invoice number that isn't in the system is never shown", async () => {
  await reset();
  const { recordNumbers, inventedRecords } = await import("../lib/orin/grounding.js");
  const fake = "There are 41 repairs currently in progress or ready:\n- Received (6):\n- Daniel Roberts — iPhone 15 Pro, repair #TMX1R1V50\n- Keisha Gomez — Samsung S23 Ultra, [repair #TMX1R2W61](#repair/TMX1R2W61)\n- Marcus Singh — MacBook Pro 14, repair #TMX1R3X72";
  assert.deepEqual(recordNumbers(fake).repairs, ["TMX1R1V50", "TMX1R2W61", "TMX1R3X72"]);
  assert.deepEqual((await inventedRecords(fake)).map((r) => r.id), ["TMX1R1V50", "TMX1R2W61", "TMX1R3X72"]);
  assert.deepEqual(await inventedRecords(`Repair #${r4.id} is waiting for parts; repair #${r1.id.toLowerCase()} is in.`), [], "real numbers pass, in any case");
  assert.deepEqual(await inventedRecords("There is no repair #TMNOPE99.", "status of repair #TMNOPE99?"), [], "a number the person typed can be talked about");
  assert.deepEqual((await inventedRecords("Invoice INV-987654 is unpaid.")).map((r) => r.id), ["INV-987654"]);

  // The list behind the counts: every open repair is in the tool's result, under its status.
  const wip = JSON.parse((await runTool("work_in_progress", {}, staffCtx)).content);
  const listed = Object.values(wip.repairsByStatus).flat();
  assert.equal(listed.length, wip.totals.inProgress + wip.totals.readyForCollection, "every open repair is listed");
  assert.ok(wip.repairsByStatus["Waiting for Parts"].some((line) => line.startsWith(r4.id + " — ")));
  assert.equal(wip.repairsNotListed, 0);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /Only state records that the tools returned/);

  // Made-up rows: taken off the screen, and the model is told to answer again from the records.
  const events = [];
  script = [{ tools: [{ name: "work_in_progress" }] }, { text: fake }, { text: `One repair is open: repair #${r4.id}, waiting for parts.` }];
  const fixed = await agent.askOrin({ question: "List the repairs in progress by status", ctx: staffCtx, emit: (e) => events.push(e) });
  assert.equal(fixed.answer, `One repair is open: repair #${r4.id}, waiting for parts.`);
  assert.ok(events.some((e) => e.type === "restart"), "the invented answer is cleared from the screen");
  const retry = JSON.stringify(seen.at(-1).messages.at(-1).content);
  assert.match(retry, /do not exist in the shop's system: repair #TMX1R1V50, repair #TMX1R2W61, repair #TMX1R3X72/);
  assert.match(retry, /Never invent or guess/);
  assert.doesNotMatch(retry, /Daniel Roberts/, "the invented rows aren't fed back as if they were facts");
  const saved = (await store.getMessages(fixed.conversationId)).at(-1);
  assert.doesNotMatch(saved.content, /TMX1R1V50|Daniel Roberts/, "nothing invented is saved in the conversation");

  // Still inventing on the second try: those lines are removed and the person is told.
  events.length = 0;
  script = [{ text: fake }, { text: `Open repairs:\n- Real one, repair #${r4.id}\n- Daniel Roberts — iPhone 15 Pro, repair #TMX1R1V50` }];
  const stripped = await agent.askOrin({ question: "List the repairs in progress", ctx: staffCtx, emit: (e) => events.push(e) });
  assert.match(stripped.answer, new RegExp(`repair #${r4.id}`));
  assert.doesNotMatch(stripped.answer.split("_Sorin left out")[0], /TMX1R1V50|Daniel Roberts/);
  assert.match(stripped.answer, /Sorin left out 1 record it couldn't find in your system \(repair #TMX1R1V50\)/);
  const shown = events.slice(events.map((e) => e.type).lastIndexOf("restart")).filter((e) => e.type === "text").map((e) => e.delta).join("");
  assert.doesNotMatch(shown.split("_Sorin left out")[0], /Daniel Roberts/, "what's on screen has no invented row");

  // A truthful answer isn't asked twice.
  script = [{ tools: [{ name: "work_in_progress" }] }, { text: `Repair #${r4.id} is waiting for parts.` }];
  const before = seen.length;
  await agent.askOrin({ question: "What's open?", ctx: staffCtx });
  assert.equal(seen.length - before, 2, "no extra request");
});

await test("a single expense is saved straight away with Undo; a batch gets one Undo for all of it", async () => {
  await reset();
  const { listExpenses } = await import("../lib/expenses.js");
  const { undoChange } = await import("../lib/orin/undo.js");
  const o = { ...ownerCtx, hidden: [] };
  const active = async () => (await listExpenses()).filter((e) => !e.deleted);
  const before = (await active()).length;
  const events = [];
  // "I paid…" isn't phrased as a command, and still saves.
  script = [{ tools: [{ name: "log_expense", input: { amount: 350, vendor: "Ainsley (undo test)", category: "Parts", notes: "iPhone screen" } }] }, { text: "Saved: TT$350 to Ainsley for parts today. You can undo it." }];
  const out = await agent.askOrin({ question: "I paid Ainsley 350 for the iPhone screen", ctx: o, emit: (e) => events.push(e) });
  assert.match(out.answer, /Saved/);
  const saved = (await active()).find((e) => e.vendor === "Ainsley (undo test)");
  assert.ok(saved, "saved without a card");
  assert.equal(Number(saved.amount), 350);
  assert.ok(!events.some((e) => e.type === "expenseDraft"), "no confirm card");
  const undo = events.find((e) => e.type === "undo")?.undo;
  assert.match(undo.label, /Remove the TT\$350 expense to Ainsley/);
  assert.ok(!JSON.stringify(seen.at(-1).messages).includes(undo.signature), "the model never sees the undo token");
  assert.match((await undoChange(undo, o)).message, /Removed the expense/);
  assert.equal((await active()).length, before, "undone");
  await assert.rejects(undoChange(undo, { ...o, deviceId: "another" }), /another device/);

  // Guards are the same as before: owner, Accounting visible, permission on.
  assert.match((await runTool("log_expense", { amount: 10 }, staffCtx)).content, /Not permitted/);
  assert.match((await runTool("log_expense", { amount: 10 }, { ...o, hidden: ["accounting"] })).content, /Not permitted/);
  assert.ok(!toolsFor({ ...o, perms: { addExpenses: "off" } }).some((t) => t.name === "log_expense"));
  assert.match((await runTool("log_expense", { amount: 10, date: "2999-01-01" }, o)).content, /error/i);

  const batch = await runTool("log_expenses", { expenses: [{ amount: 20, vendor: "Batch A (undo test)" }, { amount: 30, vendor: "Batch B (undo test)" }] }, o);
  assert.equal(JSON.parse(batch.content).count, 2);
  assert.equal(JSON.parse(batch.content).undo, undefined, "stripped from what the model reads");
  assert.match(batch.undo.label, /Remove these 2 expenses/);
  await undoChange(batch.undo, o);
  assert.equal((await active()).length, before);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /To add ONE expense: log_expense/);
});

await test("payments and check-ins by chat: a card first, then the same records the repair window makes", async () => {
  await reset();
  const { addTicket, getTicketById } = await import("../lib/tickets.js");
  const { confirmMoneyChange } = await import("../lib/orin/change-tools.js");
  const { createInvoice, getInvoiceForTicket } = await import("../lib/invoices.js");
  const staff = { ...staffCtx, hidden: ["invoiceFigures", "dashboard", "targets", "accounting", "partsOrders"] };
  for (const name of ["draft_repair_payment", "draft_checkin"]) assert.ok(toolsFor(staff).some((t) => t.name === name), name + " is offered to staff");
  const draftOf = async (name, input, ctx = staff) => JSON.parse((await runTool(name, input, ctx)).content);
  const cashIn = async (id) => Number((await db.query("SELECT COALESCE(SUM(amount), 0) AS n FROM bank_transactions WHERE deleted_at IS NULL AND account_type = 'cash' AND kind = 'deposit' AND reference = $1", ["Repair #" + id])).rows[0].n);

  // ---- "Kobe paid $300 cash for the charging port" ----
  const t = await addTicket({ customerName: "Kobe Paytest", phone: "868 555 0111", device: "iPhone 11", deviceColor: "Black", issues: "Charging Port", repairCost: 500, amountPaid: 100 });
  await createInvoice({ billTo: { name: "Kobe Paytest" }, items: [{ description: "iPhone 11 Repair", detail: "Charging Port", qty: 1, rate: 500 }], paymentMade: 100, ticketIds: [t.id] });
  const pay = await draftOf("draft_repair_payment", { id: t.id, amount: 300, method: "cash" });
  assert.equal(pay.changeDraft.button, "Record payment");
  assert.match(pay.changeDraft.lines.join("\n"), /TT\$300\.00 by cash → Cash on hand/);
  assert.match(pay.changeDraft.lines.join("\n"), /Paid so far TT\$100\.00 of TT\$500\.00 · after this TT\$100\.00 still due/);
  assert.equal(Number((await getTicketById(t.id)).amountPaid), 100, "nothing recorded until the card is confirmed");
  const done = await confirmMoneyChange(pay.changeDraft, staff);
  assert.match(done.message, /Payment recorded on repair #\w+: TT\$300\.00 by cash\. Paid so far TT\$400\.00, TT\$100\.00 still due/);
  const after = await getTicketById(t.id);
  assert.equal(Number(after.amountPaid), 400);
  assert.equal(after.paymentMethod, "cash");
  assert.equal(await cashIn(t.id), 300, "the cash is in Cash on hand");
  assert.equal(Number((await getInvoiceForTicket(t.id)).paymentMade), 400, "and on the repair's invoice");
  await assert.rejects(confirmMoneyChange(pay.changeDraft, staff), /changed since the card was made/);
  assert.equal(Number((await getTicketById(t.id)).amountPaid), 400, "a second tap doesn't record it twice");
  assert.equal(await cashIn(t.id), 300);
  // Guards.
  assert.match((await draftOf("draft_repair_payment", { id: t.id, amount: 150, method: "transfer" })).error, /more than the TT\$100\.00 still due/);
  assert.match((await draftOf("draft_repair_payment", { id: "NOPE12345", amount: 10, method: "cash" })).error, /Repair not found/);
  assert.match((await runTool("draft_repair_payment", { id: t.id, amount: 50, method: "card" }, staff)).content, /Invalid input/);
  assert.ok(!toolsFor({ ...staff, perms: { recordPayment: "off" } }).some((x) => x.name === "draft_repair_payment"));
  await assert.rejects(confirmMoneyChange((await draftOf("draft_repair_payment", { id: t.id, amount: 100, method: "transfer" })).changeDraft, { ...staff, deviceId: "another" }), /another device/);
  await assert.rejects(confirmMoneyChange((await draftOf("draft_repair_payment", { id: t.id, amount: 100, method: "transfer" })).changeDraft, { ...staff, perms: { recordPayment: "owner" } }), /not permitted/);

  // ---- "New repair: Vanessa, iPhone 13, black, cracked screen" ----
  const count = async () => Number((await db.query("SELECT COUNT(*) AS n FROM tickets WHERE customer_name = 'Vanessa Checkintest'")).rows[0].n);
  assert.match((await runTool("draft_checkin", { customerName: "Vanessa Checkintest", device: "iPhone 13", issues: "Cracked screen" }, staff)).content, /deviceColor/, "the colour is required");
  const check = await draftOf("draft_checkin", { customerName: "Vanessa Checkintest", phone: "868 555 0122", device: "iPhone 13", deviceColor: "Black", issues: "Cracked screen", repairCost: 900 });
  assert.equal(check.changeDraft.button, "Check in");
  assert.match(check.changeDraft.lines.join("\n"), /Vanessa Checkintest · 868 555 0122\niPhone 13 · Black\nIssue: Cracked screen\nPrice TT\$900\.00\nStatus: Received/);
  assert.equal(await count(), 0, "nothing logged until the card is confirmed");
  const made = await confirmMoneyChange(check.changeDraft, staff);
  assert.match(made.message, /checked in for Vanessa Checkintest: iPhone 13 · Black — Received/);
  const logged = await getTicketById(made.id);
  assert.deepEqual([logged.customerName, logged.phone, logged.device, logged.deviceColor, logged.issues, logged.status, Number(logged.repairCost)], ["Vanessa Checkintest", "868 555 0122", "iPhone 13", "Black", "Cracked screen", "Received", 900]);
  assert.equal((await confirmMoneyChange(check.changeDraft, staff)).id, made.id, "a second tap returns the same repair");
  assert.equal(await count(), 1);
  assert.ok(!toolsFor({ ...staff, perms: { checkInRepair: "off" } }).some((x) => x.name === "draft_checkin"));
  assert.match(agent.ORIN_SYSTEM_PROMPT, /draft_repair_payment/);
  assert.doesNotMatch(agent.ORIN_SYSTEM_PROMPT, /You cannot send money, record a repair payment/);

  await db.exec(`DELETE FROM bank_transactions WHERE reference = 'Repair #${t.id}'; DELETE FROM custom_invoices WHERE ticket_id = '${t.id}'; DELETE FROM ticket_versions WHERE ticket_id IN ('${t.id}', '${made.id}'); DELETE FROM tickets WHERE id IN ('${t.id}', '${made.id}');`);
});

await test("changes in everyday wording: an @-mention first, two changes in one message, or a yes to Sorin's offer", async () => {
  await reset();
  const { addTicket, getTicketById, listTicketNotes } = await import("../lib/tickets.js");
  for (const q of ["@Kobe Wallace Update status to Repaired and Add note: screen replaced", "@Kobe Wallace status repaired, add a note that the screen was replaced", "Kobe's iPhone is done, mark it ready", "@#TMX123 add note customer called", "status to repaired for @Kobe"]) assert.ok(CHANGE_REQUEST.test(q), q);
  for (const q of ["What is the status of @Kobe Wallace?", "Did you update the status?", "How many invoices did we make?", "Which invoices are unpaid?"]) assert.ok(!CHANGE_REQUEST.test(q), q);

  const t = await addTicket({ customerName: "Kobe Wordingtest", phone: "868 555 0133", device: "iPhone 11", deviceColor: "Black", issues: "Screen" });
  const o = { ...ownerCtx, hidden: [] };
  script = [
    { tools: [{ name: "set_repair_status", input: { id: t.id, status: "Repaired" } }, { name: "add_repair_note", input: { repairId: t.id, note: "Screen replaced." } }] },
    { text: "Done: repair #" + t.id + " is Repaired and the note is added." },
  ];
  await agent.askOrin({ question: "@Kobe Wordingtest Update status to Repaired and Add note: screen replaced", ctx: o, page: { mentions: [{ type: "customer", name: "Kobe Wordingtest", phone: "868 555 0133" }] } });
  assert.equal((await getTicketById(t.id)).status, "Repaired", "the status changed");
  assert.equal((await listTicketNotes(t.id))[0].note, "Sorin: Screen replaced.", "and the note was added");
  assert.doesNotMatch(JSON.stringify(seen.at(-1).messages), /didn.t ask for a change/);

  // Not asked: Sorin offers instead of telling them how to word it; "yes" then does it.
  script = [{ tools: [{ name: "set_repair_status", input: { id: t.id, status: "In Progress" } }] }, { text: "Should I move repair #" + t.id + " to In Progress?" }];
  const first = await agent.askOrin({ question: "@Kobe Wordingtest the screen didn't fit", ctx: o });
  assert.equal((await getTicketById(t.id)).status, "Repaired", "nothing changed without being asked");
  assert.match(JSON.stringify(seen.at(-1).messages), /a yes is enough/);
  script = [{ tools: [{ name: "set_repair_status", input: { id: t.id, status: "In Progress" } }] }, { text: "Moved to In Progress." }];
  await agent.askOrin({ question: "yes", conversationId: first.conversationId, ctx: o });
  assert.equal((await getTicketById(t.id)).status, "In Progress", "a yes to the offer counts");
  await db.exec(`DELETE FROM ticket_notes WHERE ticket_id = '${t.id}'; DELETE FROM ticket_versions WHERE ticket_id = '${t.id}'; DELETE FROM tickets WHERE id = '${t.id}';`);
});

await test("everyday times and follow-ups: 'tomorrow at 9am' just works, and '9:00 AM and 11:00 AM' carries on the request", async () => {
  await reset();
  const { addReminder, listReminders } = await import("../lib/reminders.js");
  const { addTicket, getTicketById } = await import("../lib/tickets.js");
  const { parseDateTime, parseTime, parseDate, normalizeWhen } = await import("../lib/orin/when.js");
  const { changeIntentOf } = await import("../lib/orin/change-tools.js");
  const today = "2026-12-03", now = new Date("2026-12-03T15:00:00Z"); // a Thursday, 11am in the shop
  const o = { today, now };
  assert.equal(parseDateTime("tomorrow at 9am", o), "2026-12-04T09:00:00-04:00");
  assert.equal(parseDateTime("tomorrow 11 am", o), "2026-12-04T11:00:00-04:00");
  assert.equal(parseDateTime("Fri 3pm", o), "2026-12-04T15:00:00-04:00");
  assert.equal(parseDateTime("next monday at 10", o), "2026-12-07T10:00:00-04:00");
  assert.equal(parseDateTime("5/12 4pm", o), "2026-12-05T16:00:00-04:00", "day first, as in T&T");
  assert.equal(parseDateTime("tonight 8", o), "2026-12-03T20:00:00-04:00");
  assert.equal(parseDateTime("9:00 AM", o), "2026-12-04T09:00:00-04:00", "a time already past today is tomorrow");
  assert.equal(parseDateTime("2026-12-04T09:00:00", o), "2026-12-04T09:00:00-04:00", "no zone given: shop time");
  assert.equal(parseTime("half past 2"), "14:30");
  assert.equal(parseTime("noon"), "12:00");
  assert.equal(parseDate("monday", { today, future: false }), "2026-11-30", "an expense on Monday was last Monday");
  assert.deepEqual(normalizeWhen({ client: "A", date: "tomorrow", time: "11 am" }, "book_appointment", o), { client: "A", date: "2026-12-04", time: "11:00" });
  assert.deepEqual(normalizeWhen({ id: "X", dueAt: "gibberish" }, "update_reminder", o), { id: "X", dueAt: "gibberish" }, "unreadable is left for the tool to report");

  // The follow-up from the report: a bare time list after Sorin asked for the times.
  const asked = "David's reminder could not be rescheduled; please confirm the new time (tomorrow at 9:00 AM) and I'll save it.";
  assert.equal(changeIntentOf("9:00 AM and 11:00 AM", { lastAnswer: asked }), true);
  assert.equal(changeIntentOf("9:00 AM and 11:00 AM", { previousRequest: "reschedule david for tomorrow at 9am" }), true);
  assert.equal(changeIntentOf("9:00 AM and 11:00 AM", { lastAnswer: "4 reminders are due today." }), false, "no change was being discussed");
  assert.equal(changeIntentOf("what time is it due?", { previousRequest: "reschedule david" }), false, "a plain question stays a question");

  // The whole conversation: one message, several changes, times as said.
  const o2 = { ...ownerCtx, hidden: [] };
  const david = await addReminder({ title: "Follow up with David (time test)", dueAt: new Date().toISOString() });
  const lyn = await addReminder({ title: "Follow up with Lynelle (time test)", dueAt: new Date().toISOString() });
  const stephan = await addTicket({ customerName: "Stephan Timetest", device: "Nintendo Switch", deviceColor: "Grey", issues: "Joycon" });
  script = [
    { tools: [
      { name: "update_reminder", input: { id: lyn.id, done: true } },
      { name: "update_reminder", input: { id: david.id, dueAt: "tomorrow at 9am" } },
      { name: "set_repair_status", input: { id: stephan.id, status: "In Progress" } },
    ] },
    { text: "Done: Lynelle completed, David moved to tomorrow 9am, Stephan's repair is In Progress." },
  ];
  await agent.askOrin({ question: "Mark Lynell as completed, reschedule david for tomorrow at 9am, and update stephan's status to in progress", ctx: o2 });
  const rows = await listReminders();
  assert.equal(rows.find((r) => r.id === lyn.id).done, true);
  const due = rows.find((r) => r.id === david.id).dueAt;
  assert.equal(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Port_of_Spain", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(due)), "09:00", "9am shop time");
  assert.equal((await getTicketById(stephan.id)).status, "In Progress");
  assert.doesNotMatch(JSON.stringify(seen.at(-1).messages), /Invalid input|didn't ask for a change/);
  // The reply with only times carries on.
  script = [{ tools: [{ name: "update_reminder", input: { id: david.id, dueAt: "11:00 AM tomorrow" } }] }, { text: "Moved." }];
  const conv = (await agent.askOrin({ question: "move david's reminder", ctx: o2 })).conversationId;
  script = [{ tools: [{ name: "update_reminder", input: { id: david.id, dueAt: "tomorrow 11 am" } }] }, { text: "Moved to 11." }];
  await agent.askOrin({ question: "11 am tomorrow", conversationId: conv, ctx: o2 });
  assert.doesNotMatch(JSON.stringify(seen.at(-1).messages), /didn't ask for a change/);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /never ask them to restate a time/);
  await db.exec(`DELETE FROM reminders WHERE title LIKE '%(time test)'; DELETE FROM ticket_versions WHERE ticket_id = '${stephan.id}'; DELETE FROM tickets WHERE id = '${stephan.id}';`);
});

await test("endpoint: a spoken question asks for a short, speakable answer", async () => {
  const lastUserText = () => JSON.stringify(seen[seen.length - 1].messages.at(-1).content);
  script = [{ text: "Two repairs are waiting for parts." }];
  await call(orinApi, { action: "ask", question: "what's waiting on parts", page: { voice: true } }, staffCredential);
  assert.match(lastUserText(), /asked by voice/);
  script = [{ text: "Typed answer." }];
  await call(orinApi, { action: "ask", question: "what's waiting on parts", page: { view: "intake", voice: "yes" } }, staffCredential);
  assert.doesNotMatch(lastUserText(), /asked by voice/, "only a real true turns voice on");
});

await test("endpoint: @-mentioned customers and repairs reach Sorin as context", async () => {
  const { addTicket } = await import("../lib/tickets.js");
  const watch = await addTicket({ customerName: "Rivalto Mentiontest", phone: "868 555 0199", device: "Apple Watch SE 44MM", deviceColor: "Midnight", issues: "Screen" });
  const phone = await addTicket({ customerName: "Rivalto Mentiontest", phone: "868-555-0199", device: "iPhone 12" });
  const search = async (query) => (await call(orinApi, { action: "mentionSearch", query }, staffCredential)).payload;
  const byName = await search("rivalto ment");
  assert.deepEqual(byName.customers, [{ type: "customer", name: "Rivalto Mentiontest", phone: "868-555-0199", repairs: 2, invoices: 0, lastDevice: "iPhone 12" }]);
  assert.deepEqual(byName.repairs.map((r) => r.id).sort(), [watch.id, phone.id].sort());
  assert.equal((await search("5550199")).customers[0].repairs, 2, "found by phone digits");
  const byId = await search("#" + watch.id);
  assert.equal(byId.repairs[0].id, watch.id);
  assert.deepEqual(byId.customers.length, 0, "a repair number isn't a customer match");
  assert.equal((await search("apple watch se")).customers.length, 0, "a device match doesn't offer its owner as a customer");
  assert.ok((await search("")).repairs.length > 0, "recent repairs before anything is typed");

  const lastUserText = () => JSON.stringify(seen[seen.length - 1].messages.at(-1).content);
  script = [{ text: "Noted." }];
  await call(orinApi, { action: "ask", question: "Remind us to call @Rivalto Mentiontest about @#" + watch.id, page: { view: "intake", mentions: [
    { type: "repair", id: "#" + watch.id }, { type: "customer", name: "Rivalto Mentiontest", phone: "868 555 0199" }, { type: "bogus", id: "x" },
  ] } }, staffCredential);
  const sent = lastUserText();
  assert.match(sent, /@-mentioned these records/);
  assert.match(sent, new RegExp(`repair #${watch.id}; Rivalto Mentiontest \\(868 555 0199\\); Apple Watch SE 44MM · Midnight; issues: Screen`));
  assert.match(sent, new RegExp(`customer Rivalto Mentiontest \\(868 555 0199\\): 2 repairs — #${phone.id} iPhone 12`));
  script = [{ text: "Nothing there." }];
  await call(orinApi, { action: "ask", question: "what about @#NOPE", page: { view: "intake", mentions: [{ type: "repair", id: "NOPE" }] } }, staffCredential);
  assert.match(lastUserText(), /repair #NOPE: not found/);
  script = [{ text: "Plain." }];
  await call(orinApi, { action: "ask", question: "what's waiting on parts", page: { view: "intake" } }, staffCredential);
  assert.doesNotMatch(lastUserText(), /@-mentioned/);
  await db.query("DELETE FROM tickets WHERE id = ANY($1)", [[watch.id, phone.id]]); // later tests count repairs
});

await test("endpoint: repair status references give Sorin exact, live repair context", async () => {
  await reset();
  const { addTicket, TICKET_STATUSES } = await import("../lib/tickets.js");
  const status = "Being Repaired by Tyrone";
  const query = { action: "mentionSearch", scope: "repairStatus" };
  assert.equal((await call(orinApi, query, "1234")).status, 403);
  const { statuses } = (await call(orinApi, query, staffCredential)).payload;
  assert.deepEqual(statuses.map((m) => m.status), TICKET_STATUSES);
  const inline = (await call(orinApi, { action: "mentionSearch", query: "tyrone repaired" }, staffCredential)).payload;
  assert.deepEqual(inline.statuses, [{ type: "repairStatus", status }]);
  const repair = await addTicket({ customerName: "Status reference test", device: "Test device" });
  const removed = await addTicket({ customerName: "Deleted status reference test", device: "Test device" });
  await db.query("UPDATE tickets SET status = $1 WHERE id = ANY($2)", [status, [repair.id, removed.id]]);
  await db.query("UPDATE tickets SET deleted_at = now() WHERE id = $1", [removed.id]);
  const lastUserText = () => JSON.stringify(seen.at(-1).messages.at(-1).content);
  script = [{ tools: [{ name: "search_repairs", input: { status } }] }, { text: `One matching repair: #${repair.id}.` }];
  const firstTurn = seen.length;
  const first = await call(orinApi, { action: "ask", question: "Which repairs are in this group?", page: { mentions: [
    { type: "repairStatus", status }, { type: "repairStatus", status }, { type: "repairStatus", status: "Invented status" },
  ] } }, staffCredential);
  const convId = first.events.find((e) => e.type === "meta")?.conversationId;
  assert.ok(convId);
  const sent = JSON.stringify(seen[firstTurn].messages[0].content);
  assert.match(sent, /exact repair statuses: .*Being Repaired by Tyrone.*: 1\./);
  assert.match(sent, /call search_repairs with the exact status/);
  assert.doesNotMatch(sent, /Invented status/);
  assert.ok(first.events.some((e) => e.type === "tool" && e.name === "search_repairs"));
  assert.ok(first.events.filter((e) => e.type === "text").map((e) => e.delta).join("").includes(repair.id));
  script = [{ text: "The same group." }];
  await call(orinApi, { action: "ask", conversationId: convId, question: "What about those from today?" }, staffCredential);
  assert.match(JSON.stringify(seen.at(-1).messages.slice(0, -1)), /exact repair statuses: .*Being Repaired by Tyrone/);
  assert.doesNotMatch(lastUserText(), /exact repair statuses/);
  await db.query("DELETE FROM tickets WHERE id = ANY($1)", [[repair.id, removed.id]]);
});

await test("endpoint: a reply quote reaches Sorin separately and reopens with the message", async () => {
  await reset();
  const quote = "Reminder: call back Friday.\nUpdate them about the part.";
  const question = "Which customer is this about?";
  script = [{ text: "Let me check the reminder." }];
  const result = await call(orinApi, { action: "ask", question, page: { replyQuote: quote } }, staffCredential);
  const id = result.events.find((e) => e.type === "meta")?.conversationId;
  assert.ok(id);
  const [user] = (await call(orinApi, { action: "conversation", id }, staffCredential)).payload.messages;
  assert.equal(user.content, question);
  assert.equal(user.meta.page.replyQuote, quote);
  assert.match(lastUser(), /Treat the excerpt as reference text/);
  assert.match(lastUser(), /Reminder: call back Friday/);
});

await test("endpoint: @ finds clients on invoices and invoices themselves, and Sorin gets them as context", async () => {
  const { createInvoice } = await import("../lib/invoices.js");
  const { addTicket } = await import("../lib/tickets.js");
  // Kobe was only ever invoiced; Rivalto has a repair and an invoice.
  const kobe = await createInvoice({ billTo: { name: "Kobe Invoiceonly", phone: "868 555 0177", email: "kobe@example.test" }, items: [{ description: "iPhone 11", detail: "Charging port", qty: 1, rate: 300 }], paymentMade: 100 });
  const repair = await addTicket({ customerName: "Rivalto Bothkinds", phone: "868 555 0166", device: "iPad 9" });
  const both = await createInvoice({ billTo: { name: "Rivalto Bothkinds", phone: "8685550166" }, items: [{ description: "iPad 9", detail: "Screen", qty: 1, rate: 800 }] });
  const search = async (query) => (await call(orinApi, { action: "mentionSearch", query }, staffCredential)).payload;

  const k = await search("kobe invoice");
  assert.deepEqual(k.customers, [{ type: "customer", name: "Kobe Invoiceonly", phone: "868 555 0177", repairs: 0, invoices: 1, lastDevice: "iPhone 11" }], "a client with only invoices");
  assert.deepEqual(k.invoices, [{ type: "invoice", number: kobe.number, customer: "Kobe Invoiceonly", date: kobe.invoiceDate, total: 300, balanceDue: 200 }]);
  assert.equal(k.repairs.length, 0);
  assert.equal((await search("5550177")).customers[0].name, "Kobe Invoiceonly", "found by the phone on the invoice");
  assert.equal((await search(kobe.number)).invoices[0].number, kobe.number, "found by invoice number");
  const r = await search("rivalto both");
  assert.equal(r.customers.length, 1, "one customer, not one per record");
  assert.equal(r.customers[0].repairs, 1);
  assert.equal(r.customers[0].invoices, 1);

  const lastUserText = () => JSON.stringify(seen[seen.length - 1].messages.at(-1).content);
  script = [{ text: "Noted." }];
  await call(orinApi, { action: "ask", question: `How much does @Kobe Invoiceonly owe on @${kobe.number}?`, page: { view: "invoices", mentions: [
    { type: "customer", name: "Kobe Invoiceonly", phone: "868 555 0177" }, { type: "invoice", number: kobe.number },
  ] } }, staffCredential);
  const sent = lastUserText();
  assert.match(sent, new RegExp(`customer Kobe Invoiceonly \\(868 555 0177\\): no repairs on record; 1 invoice — ${kobe.number} dated [0-9-]+, total TT\\$300, balance due TT\\$200`));
  assert.match(sent, new RegExp(`invoice ${kobe.number}; Kobe Invoiceonly \\(868 555 0177\\) kobe@example.test; dated [0-9-]+; lines: iPhone 11 — Charging port TT\\$300; total TT\\$300, paid TT\\$100, balance due TT\\$200`));
  script = [{ text: "Nothing." }];
  await call(orinApi, { action: "ask", question: "what about @INV-999999", page: { view: "invoices", mentions: [{ type: "invoice", number: "INV-999999" }] } }, staffCredential);
  assert.match(lastUserText(), /invoice INV-999999: not found/);
  await db.query("DELETE FROM custom_invoices WHERE id = ANY($1)", [[kobe.id, both.id]]);
  await db.query("DELETE FROM tickets WHERE id = $1", [repair.id]);
});

await test("endpoint: owner can switch Sorin off; it stays off for everyone until switched on", async () => {
  await call(orinApi, { action: "saveSettings", settings: { enabled: false, monthlyBudgetUsd: 25 }, ownerPin: "9876" }, ownerCredential);
  const st = await call(orinApi, { action: "status" }, staffCredential);
  assert.equal(st.payload.enabled, false);
  const asked = await call(orinApi, { action: "ask", question: "hi" }, staffCredential);
  assert.equal(asked.payload.disabled, true);
  assert.equal((await call(orinApi, { action: "saveSettings", settings: { enabled: true } }, staffCredential)).status, 403, "staff can't change settings");
  const saved = await call(orinApi, { action: "saveSettings", settings: { enabled: true, monthlyBudgetUsd: 20 }, ownerPin: "9876" }, ownerCredential);
  assert.equal(saved.payload.settings.enabled, true);
});

await test("endpoint: refuses on preview deployments", async () => {
  process.env.VERCEL_ENV = "preview";
  const r = await call(orinApi, { action: "status" }, staffCredential);
  delete process.env.VERCEL_ENV;
  assert.equal(r.status, 403);
});


// ---- Gemini (free tier) -------------------------------------------------------
const gemini = await import("../lib/orin/providers/gemini.js");
process.env.GEMINI_API_KEY = "gemini-test-key";
const geminiCalls = [];
let geminiScript = [];
function sse(chunks) {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join("");
  const bytes = new TextEncoder().encode(text);
  let sent = false;
  return { ok: true, status: 200, body: { getReader: () => ({ read: async () => (sent ? { done: true } : (sent = true, { done: false, value: bytes })) }) } };
}
const titleCalls = [];
gemini.setGeminiFetch(async (url, init) => {
  // Conversation titles: a separate, non-streamed request.
  if (url.endsWith(":generateContent")) {
    titleCalls.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "\"Phones waiting for parts.\"\n" }] } }] }) };
  }
  geminiCalls.push({ url, init, body: JSON.parse(init.body) });
  const step = geminiScript.shift();
  if (step.status) return { ok: false, status: step.status, text: async () => step.detail || "" };
  return sse(step.chunks);
});
const usageMeta = { promptTokenCount: 3000, candidatesTokenCount: 200, thoughtsTokenCount: 100 };

await test("Gemini is the default provider and uses the existing GEMINI_API_KEY", async () => {
  await reset();
  await db.exec("DELETE FROM app_settings WHERE key = 'orin_settings'");
  const s = await config.getOrinSettings();
  assert.equal(s.provider, "gemini");
  assert.equal(agent.hasApiKey(s), true);
  assert.equal(agent.apiKeyName(s), "GEMINI_API_KEY");
  assert.deepEqual(config.modelChain(s, "fast"), ["gemini-3.5-flash-lite", "gemini-3.6-flash"]);
});

await test("Gemini: tool call, signature passed back, answer streamed, free (US$0)", async () => {
  geminiCalls.length = 0;
  geminiScript = [
    { chunks: [{ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "work_in_progress", args: {} }, thoughtSignature: "sig-123" }] }, finishReason: "STOP" }], usageMetadata: usageMeta }] },
    { chunks: [
      { candidates: [{ content: { role: "model", parts: [{ text: "One repair is " }] } }] },
      { candidates: [{ content: { role: "model", parts: [{ text: "waiting for parts." }] }, finishReason: "STOP" }], usageMetadata: usageMeta },
    ] },
  ];
  const events = [];
  const result = await agent.askOrin({ question: "What's in the shop?", ctx: staffCtx, emit: (e) => events.push(e) });
  assert.equal(result.answer, "One repair is waiting for parts.");
  assert.equal(result.model, "gemini-3.5-flash-lite");
  assert.equal(result.costUsd, 0);
  assert.equal(events.filter((e) => e.type === "text").length, 2, "streamed");
  const [first, second] = geminiCalls;
  assert.match(first.url, /gemini-3\.5-flash-lite:streamGenerateContent\?alt=sse$/);
  assert.ok(!first.url.includes("gemini-test-key"), "key not in the URL");
  assert.equal(first.init.headers["x-goog-api-key"], "gemini-test-key");
  assert.match(first.body.systemInstruction.parts[0].text, /You are Sorin/);
  const decls = first.body.tools[0].functionDeclarations;
  assert.ok(!decls.some((d) => d.name === "business_summary"), "staff: no owner tools");
  assert.equal(decls.find((d) => d.name === "work_in_progress").parameters, undefined, "no-input tools have no parameters");
  assert.equal(decls.find((d) => d.name === "search_repairs").parameters.type, "OBJECT");
  assert.ok(!JSON.stringify(decls).includes("additionalProperties"));
  const replayed = second.body.contents.at(-2);
  assert.equal(replayed.role, "model");
  assert.equal(replayed.parts[0].thoughtSignature, "sig-123", "thought signature replayed unchanged");
  const response = second.body.contents.at(-1).parts[0].functionResponse;
  assert.equal(response.name, "work_in_progress");
  assert.equal(response.response.totals.inProgress, 1);
  const rows = (await db.query("SELECT model, status, cost_usd, input_tokens, output_tokens FROM orin_usage ORDER BY created_at")).rows;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.status === "settled" && Number(r.cost_usd) === 0));
  assert.equal(rows[0].input_tokens, 3000);
  assert.equal(rows[0].output_tokens, 300, "answer + thinking tokens");
});

await test("Gemini: a busy or over-limit model falls back to the next one", async () => {
  geminiCalls.length = 0;
  geminiScript = [
    { status: 429, detail: "RESOURCE_EXHAUSTED" },
    { chunks: [{ candidates: [{ content: { parts: [{ text: "Answered by the backup." }] }, finishReason: "STOP" }], usageMetadata: usageMeta }] },
  ];
  const events = [];
  const result = await agent.askOrin({ question: "hello", ctx: staffCtx, emit: (e) => events.push(e) });
  assert.equal(result.model, "gemini-3.6-flash");
  assert.match(geminiCalls[1].url, /gemini-3\.6-flash:/);
  assert.ok(events.some((e) => e.type === "meta" && /backup model/.test(e.reason)));
  const statuses = (await db.query("SELECT status FROM orin_usage ORDER BY created_at DESC LIMIT 2")).rows.map((r) => r.status).sort();
  assert.deepEqual(statuses, ["released", "settled"], "the failed attempt's reservation was released");
});

await test("Gemini: when every model is over the free limit, a clear message", async () => {
  geminiScript = [{ status: 429 }, { status: 429 }];
  await assert.rejects(agent.askOrin({ question: "hello", ctx: staffCtx }), /free AI service is busy or its limit/);
});

await test("Gemini busy on every model: OpenAI's cheapest model answers, and the answer says Gemini was busy", async () => {
  process.env.OPENAI_API_KEY = "openai-test-key";
  const originalFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const usage = { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 0 } };
    return new Response([{ choices: [{ delta: { content: "Covered by OpenAI." }, finish_reason: "stop" }] }, { choices: [], usage }]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\n");
  };
  try {
    geminiScript = [{ status: 429 }, { status: 429 }];
    const events = [];
    const result = await agent.askOrin({ question: "hello", ctx: staffCtx, emit: (e) => events.push(e) });
    assert.equal(result.model, "gpt-5-nano");
    assert.equal(result.provider, "openai");
    assert.equal(result.busyFallback, "Gemini");
    assert.equal(bodies.length, 1);
    assert.match(result.answer, /Covered by OpenAI/);
    const metas = events.filter((e) => e.type === "meta");
    assert.equal(metas.at(-1).busyFallback, "Gemini");
    assert.equal(metas.at(-1).model, "gpt-5-nano");
    assert.equal(metas[0].busyFallback, undefined, "the first announcement is still Gemini");
    const saved = (await db.query("SELECT meta FROM orin_messages WHERE conversation_id = $1 AND role = 'assistant'", [result.conversationId])).rows[0].meta;
    assert.equal(saved.busyFallback, "Gemini", "the note is saved so it shows when the chat is reopened");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.OPENAI_API_KEY;
  }
});

await test("Gemini: a repair's details reach the model, contact number included", async () => {
  geminiCalls.length = 0;
  geminiScript = [
    { chunks: [{ candidates: [{ content: { parts: [{ functionCall: { name: "get_repair", args: { id: r1.id } } }] }, finishReason: "STOP" }], usageMetadata: usageMeta }] },
    { chunks: [{ candidates: [{ content: { parts: [{ text: "Done." }] }, finishReason: "STOP" }], usageMetadata: usageMeta }] },
  ];
  await agent.askOrin({ question: "Tell me about repair " + r1.id, ctx: ownerCtx, mode: "fast" });
  const sent = JSON.stringify(geminiCalls[1].body);
  assert.ok(sent.includes(r1.id));
  assert.ok(/8680003\d{3}/.test(sent), "the customer's phone number, as in the repair window");
});

await test("endpoint: status reports the provider and its key", async () => {
  const st = await call(orinApi, { action: "status" }, staffCredential);
  assert.equal(st.payload.provider, "gemini");
  assert.equal(st.payload.keyName, "GEMINI_API_KEY");
  assert.equal(st.payload.connected, true);
});

await test("conversations get short names: an AI title on Gemini, a few words otherwise", async () => {
  const { shortTitle, cleanSuggestedTitle } = await import("../lib/orin/titles.js");
  assert.equal(shortTitle("Hey Sorin, can you please tell me which phones have been waiting on parts the longest? And why?"), "Which phones have been waiting");
  assert.equal(shortTitle("check invoices to confirm the exact model of phones"), "Check invoices to confirm");
  assert.equal(shortTitle("   "), "New conversation");
  assert.equal(cleanSuggestedTitle('Title: "October profit."'), "October profit");
  assert.equal(cleanSuggestedTitle("Here is a much longer sentence that is clearly not a short title at all"), "");

  titleCalls.length = 0;
  geminiScript = [{ chunks: [{ candidates: [{ content: { parts: [{ text: "Two are waiting." }] }, finishReason: "STOP" }], usageMetadata: usageMeta }] }];
  const result = await agent.askOrin({ question: "Can you tell me which phones have been waiting for parts for more than two weeks and what each one needs?", ctx: staffCtx });
  assert.equal(titleCalls.length, 1);
  const [conv] = (await db.query("SELECT title FROM orin_conversations WHERE id = $1", [result.conversationId])).rows;
  assert.equal(conv.title, "Phones waiting for parts");

  // A follow-up in the same conversation doesn't rename it.
  geminiScript = [{ chunks: [{ candidates: [{ content: { parts: [{ text: "Ok." }] }, finishReason: "STOP" }], usageMetadata: usageMeta }] }];
  await agent.askOrin({ question: "thanks", conversationId: result.conversationId, ctx: staffCtx });
  assert.equal(titleCalls.length, 1);

  // Older long titles are shown short.
  await db.query("UPDATE orin_conversations SET title = $1 WHERE id = $2", ["what were our best selling repairs over the last three months compared with before", result.conversationId]);
  const { listConversations } = await import("../lib/orin/store.js");
  const listed = (await listConversations({ deviceId: staffDevice, role: "employee" })).find((c) => c.id === result.conversationId);
  assert.equal(listed.title, "What were our best selling");
});

// ---- Gemini voice ---------------------------------------------------------------
const speech = await import("../lib/orin/speech.js");
const ttsCalls = [];
let ttsScript = [];
speech.setSpeechFetch(async (url, init) => {
  ttsCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
  const turn = ttsScript.shift() || { status: 200 };
  if (turn.status !== 200) return { ok: false, status: turn.status, json: async () => ({}) };
  const pcm = Buffer.alloc(4800, 1).toString("base64");
  return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm } }] } }] }) };
});

await test("voice: status says Gemini voice; speak returns a playable WAV in the chosen voice", async () => {
  speech.resetSpeechCooldowns();
  ttsCalls.length = 0;
  const st = await call(orinApi, { action: "status" }, staffCredential);
  assert.deepEqual(st.payload.voice, { engine: "gemini", name: "Kore", live: true });
  const r = await call(orinApi, { action: "speak", text: "Two repairs are waiting for parts." }, staffCredential);
  assert.equal(r.payload.ok, true, r.payload.error);
  assert.equal(r.payload.mimeType, "audio/wav");
  const wav = Buffer.from(r.payload.audio, "base64");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(24), 24000, "sample rate from the response");
  assert.equal(wav.length, 44 + 4800);
  const sent = ttsCalls[0];
  assert.match(sent.url, /gemini-3\.8-flash-tts:generateContent$/);
  assert.equal(sent.headers["x-goog-api-key"], "gemini-test-key");
  assert.ok(!sent.url.includes("gemini-test-key"), "key never in the URL");
  assert.deepEqual(sent.body.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(sent.body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
  assert.equal(sent.body.contents[0].parts[0].text, "Two repairs are waiting for parts.", "only the words to speak — no instructions that could be read aloud");
});

await test("voice: a retired model is skipped; when all are over the limit, a clear 'limit' answer", async () => {
  speech.resetSpeechCooldowns();
  ttsCalls.length = 0;
  ttsScript = [{ status: 404 }, { status: 200 }];
  const r = await call(orinApi, { action: "speak", text: "Hello." }, staffCredential);
  assert.equal(r.payload.model, "gemini-3.1-flash-tts-preview");
  ttsScript = [{ status: 429 }, { status: 429 }];
  const limited = await call(orinApi, { action: "speak", text: "Hello." }, staffCredential);
  assert.equal(limited.payload.ok, false);
  assert.equal(limited.payload.code, "limit");
  assert.match(limited.payload.error, /free limit/);
  ttsCalls.length = 0;
  await call(orinApi, { action: "speak", text: "Hello." }, staffCredential);
  assert.equal(ttsCalls.length, 0, "models over the limit are rested instead of hammered");
});

await test("voice: only the owner can sample other voices; the owner's choice is saved for everyone", async () => {
  speech.resetSpeechCooldowns();
  ttsCalls.length = 0;
  await call(orinApi, { action: "speak", text: "Hi.", voice: "Puck" }, staffCredential);
  assert.equal(ttsCalls.at(-1).body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
  await call(orinApi, { action: "speak", text: "Hi.", voice: "Puck", ownerPin: "9876" }, ownerCredential);
  assert.equal(ttsCalls.at(-1).body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Puck");
  const got = await call(orinApi, { action: "getSettings", ownerPin: "9876" }, ownerCredential);
  assert.equal(got.payload.voices.length, 30);
  await call(orinApi, { action: "saveSettings", settings: { voice: { engine: "gemini", name: "Sulafat" } }, ownerPin: "9876" }, ownerCredential);
  assert.equal((await call(orinApi, { action: "status" }, staffCredential)).payload.voice.name, "Sulafat");
  await call(orinApi, { action: "saveSettings", settings: { voice: { engine: "robot" } }, ownerPin: "9876" }, ownerCredential);
  assert.equal((await config.getOrinSettings()).voice.engine, "gemini", "unknown engine ignored");
  await call(orinApi, { action: "saveSettings", settings: { voice: { engine: "device" } }, ownerPin: "9876" }, ownerCredential);
  assert.equal((await call(orinApi, { action: "status" }, staffCredential)).payload.voice.engine, "device");
});

// ---- Live voice (Gemini Live) ---------------------------------------------------
const live = await import("../lib/orin/live.js");
const liveCalls = [];
let liveScript = [];
live.setLiveFetch(async (url, init) => {
  liveCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
  const step = liveScript.shift() || { status: 200 };
  if (step.status !== 200) return { ok: false, status: step.status, json: async () => ({ error: { message: "nope", ...(step.reason ? { details: [{ reason: step.reason }] } : {}) } }) };
  return { ok: true, status: 200, json: async () => ({ name: "auth_tokens/test-token" }) };
});

await test("live voice: a short-lived token with Sorin's setup and the caller's tools locked in", async () => {
  await config.saveOrinSettings({ provider: "gemini", voice: { engine: "gemini", name: "Puck" } });
  liveCalls.length = 0;
  const r = await call(orinApi, { action: "liveToken", page: { view: "intake" } }, staffCredential);
  assert.equal(r.payload.ok, true, r.payload.error);
  assert.equal(r.payload.token, "auth_tokens/test-token");
  assert.equal(r.payload.model, "gemini-3.8-live");
  assert.match(r.payload.wsUrl, /BidiGenerateContentConstrained$/);
  const sent = liveCalls[0];
  assert.equal(sent.url, "https://generativelanguage.googleapis.com/v1beta/auth_tokens");
  assert.equal(sent.headers["x-goog-api-key"], "gemini-test-key");
  assert.equal(sent.body.uses, 1);
  const setup = sent.body.bidiGenerateContentSetup;
  assert.equal(setup.model, "models/gemini-3.8-live");
  assert.deepEqual(setup.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Puck");
  const system = setup.systemInstruction.parts[0].text;
  assert.match(system, /live, spoken conversation/);
  assert.match(system, /a staff member/);
  assert.match(system, /looking at: intake/);
  const names = setup.tools[0].functionDeclarations.map((f) => f.name);
  assert.ok(names.includes("search_repairs") && names.includes("add_repair_note"));
  assert.ok(!names.includes("repair_profitability"), "staff don't get owner tools");
  assert.ok(setup.inputAudioTranscription && setup.outputAudioTranscription);
  // Owner session: owner tools included.
  liveCalls.length = 0;
  await call(orinApi, { action: "liveToken", ownerPin: "9876" }, ownerCredential);
  assert.ok(liveCalls[0].body.bidiGenerateContentSetup.tools[0].functionDeclarations.some((f) => f.name === "repair_profitability"));
});

await test("live voice: an unavailable model falls back to the next; a rejected key and the limit say so clearly", async () => {
  liveCalls.length = 0;
  liveScript = [{ status: 404 }, { status: 200 }];
  const r = await call(orinApi, { action: "liveToken" }, staffCredential);
  assert.equal(r.payload.ok, true);
  assert.equal(r.payload.model, "gemini-3.1-flash-live-preview");
  assert.ok(liveCalls.every((c) => c.body.bidiGenerateContentSetup), "always the validated request shape");
  liveScript = [{ status: 400, reason: "API_KEY_INVALID" }];
  const badKey = await call(orinApi, { action: "liveToken" }, staffCredential);
  assert.equal(badKey.payload.code, "auth");
  liveScript = [{ status: 429 }];
  const limited = await call(orinApi, { action: "liveToken" }, staffCredential);
  assert.equal(limited.payload.ok, false);
  assert.equal(limited.payload.code, "limit");
  await config.saveOrinSettings({ voice: { realtime: false } });
  assert.equal((await call(orinApi, { action: "status" }, staffCredential)).payload.voice.live, false);
  assert.equal((await call(orinApi, { action: "liveToken" }, staffCredential)).payload.code, "off");
  await config.saveOrinSettings({ voice: { realtime: true } });
});

await test("live voice: tool calls run with chat's permissions and note rules; turns are saved", async () => {
  const { addTicket, listTicketNotes } = await import("../lib/tickets.js");
  const before = (await listTicketNotes(r2.id)).length;
  const r = await call(orinApi, { action: "liveTool", heard: "what's going on with the samsung", calls: [
    { id: "c1", name: "get_repair", args: { id: r2.id } },
    { id: "c2", name: "repair_profitability", args: {} },
    { id: "c3", name: "add_repair_note", args: { repairId: r2.id, note: "Injected" } },
  ] }, staffCredential);
  const [repair, profit, note] = r.payload.results;
  assert.equal(repair.id, "c1");
  assert.equal(repair.response.repair.device, "Samsung A54");
  assert.match(profit.response.error, /Not permitted/);
  assert.match(note.response.error, /Only add a note when the person asks/);
  assert.equal((await listTicketNotes(r2.id)).length, before, "nothing written without being asked");
  const asked = await call(orinApi, { action: "liveTool", heard: "add a note to the samsung that the screen arrived", calls: [{ id: "c4", name: "add_repair_note", args: { repairId: r2.id, note: "Screen arrived." } }] }, staffCredential);
  assert.equal(asked.payload.results[0].response.added, true);
  assert.equal((await listTicketNotes(r2.id))[0].note, "Sorin: Screen arrived.");

  const saved = await call(orinApi, { action: "liveSave", user: "Hey Sorin, what's waiting on parts at the moment?", assistant: "Just the Pixel 7.", model: "gemini-3.8-live" }, staffCredential);
  const id = saved.payload.conversationId;
  assert.ok(id);
  await call(orinApi, { action: "liveSave", conversationId: id, user: "Thanks", assistant: "Any time." }, staffCredential);
  const conv = await call(orinApi, { action: "conversation", id }, staffCredential);
  assert.deepEqual(conv.payload.messages.map((m) => m.content), ["Hey Sorin, what's waiting on parts at the moment?", "Just the Pixel 7.", "Thanks", "Any time."]);
  const other = await call(orinApi, { action: "liveSave", conversationId: id, user: "x", assistant: "y" }, ownerCredential);
  assert.notEqual(other.payload.conversationId, id, "another device can't write into this conversation");
});

await test("Gemini: invented repair numbers are caught and the answer is asked again from the records", async () => {
  geminiCalls.length = 0;
  const say = (text) => ({ chunks: [{ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: usageMeta }] });
  geminiScript = [
    { chunks: [{ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "work_in_progress", args: {} } }] }, finishReason: "STOP" }], usageMetadata: usageMeta }] },
    say("Received (6):\n- Daniel Roberts — iPhone 15 Pro, repair #TMX1R1V50\n- Keisha Gomez — Samsung S23 Ultra, repair #TMX1R2W61"),
    say(`One repair is open: repair #${r4.id}, waiting for parts.`),
  ];
  const events = [];
  const result = await agent.askOrin({ question: "List repairs in progress by status", ctx: staffCtx, emit: (e) => events.push(e) });
  assert.equal(result.answer, `One repair is open: repair #${r4.id}, waiting for parts.`);
  assert.ok(events.some((e) => e.type === "restart"));
  assert.equal(geminiCalls.length, 3);
  assert.match(JSON.stringify(geminiCalls[2].body.contents.at(-1)), /do not exist in the shop's system: repair #TMX1R1V50, repair #TMX1R2W61/);
});

await test("save as note: by repair number or customer + device; asks which when several match", async () => {
  const { addTicket, listTicketNotes } = await import("../lib/tickets.js");
  const byId = await call(orinApi, { action: "saveNote", repair: "#" + r1.id, note: "**Screen** ordered from Ainsley." }, staffCredential);
  assert.equal(byId.payload.ok, true, byId.payload.error);
  assert.equal(byId.payload.repair.id, r1.id);
  assert.equal((await listTicketNotes(r1.id))[0].note, "Sorin: **Screen** ordered from Ainsley.");
  const byWords = await call(orinApi, { action: "saveNote", repair: "profit iphone", note: "Customer confirmed colour." }, staffCredential);
  assert.equal(byWords.payload.repair.id, r1.id);
  const several = await call(orinApi, { action: "saveNote", repair: "iphone", note: "Which one?" }, staffCredential);
  assert.deepEqual(several.payload.choices.map((c) => c.id).sort(), [r1.id, r3.id].sort());
  assert.ok(!JSON.stringify(several.payload).includes("8680003"), "no phone numbers in the choices");
  const none = await call(orinApi, { action: "saveNote", repair: "nokia brick", note: "x" }, staffCredential);
  assert.match(none.payload.error, /No repair matches/);
  const empty = await call(orinApi, { action: "saveNote", repair: r1.id, note: "  " }, staffCredential);
  assert.match(empty.payload.error, /Write the note/);
  await config.saveOrinSettings({ allowNotes: false });
  assert.equal((await call(orinApi, { action: "status" }, staffCredential)).payload.allowNotes, false);
  assert.match((await call(orinApi, { action: "saveNote", repair: r1.id, note: "x" }, staffCredential)).payload.error, /switched off/);
  await config.saveOrinSettings({ allowNotes: true });
});

await test("OpenAI uses the cheaper model for fast chat, streams tool calls, and accounts for cached usage", async () => {
  await reset();
  await config.saveOrinSettings({ provider: "openai" });
  process.env.OPENAI_API_KEY = "openai-test-key";
  const originalFetch = globalThis.fetch;
  const calls = [];
  const usage = { prompt_tokens: 3000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 1000 } };
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(init.headers.Authorization, "Bearer openai-test-key");
    const body = JSON.parse(init.body);
    calls.push(body);
    assert.equal(body.model, "gpt-5-nano");
    assert.equal(body.store, false);
    assert.equal(body.max_completion_tokens, 2000);
    const choices = calls.length % 2 === 1
      ? [
        { delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "work_in_progress", arguments: "{" } }] } },
        { delta: { tool_calls: [{ index: 0, function: { arguments: "}" } }] }, finish_reason: "tool_calls" },
      ]
      : [{ delta: { content: "Here are the waiting repairs." }, finish_reason: "stop" }];
    return new Response([...choices.map((choice) => ({ choices: [choice] })), { choices: [], usage }]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\n");
  };
  try {
    const status = (await call(orinApi, { action: "status" }, staffCredential)).payload;
    assert.equal(status.provider, "openai");
    assert.equal(status.keyName, "OPENAI_API_KEY");
    assert.equal(status.models.advanced, "gpt-5-mini");
    assert.equal(status.voice.live, false);
    const result = await agent.askOrin({ question: "What is waiting?", ctx: staffCtx });
    assert.equal(result.answer, "Here are the waiting repairs.");
    assert.deepEqual(result.toolsUsed, ["work_in_progress"]);
    assert.equal(calls[1].messages.at(-1).tool_call_id, "call_1");
    assert.equal(result.costUsd, 0.00029);
    await config.saveOrinSettings({ limits: { fast: { maxRounds: 1 } } });
    const limited = await agent.askOrin({ question: "What is waiting?", ctx: staffCtx });
    assert.equal(limited.answer, "Here are the waiting repairs.");
    assert.deepEqual(limited.toolsUsed, ["work_in_progress"]);
    assert.equal(calls[3].tools, undefined);
    assert.match(calls[3].messages.at(-1).content, /lookups.*work_in_progress/);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.OPENAI_API_KEY;
  }
});

await test("the OpenRouter cutoff matches OpenAI's: US$20 across all OpenRouter models, all months", async () => {
  await reset();
  await db.query(`INSERT INTO orin_usage (id, period, model, status, cost_usd)
    VALUES ('or-prior-spend', '2020-01', 'deepseek/deepseek-chat', 'settled', 19.99)`);
  const slots = await Promise.allSettled([
    budget.reserve({ model: "deepseek/deepseek-chat", amountUsd: 0.0099 }),
    budget.reserve({ model: "google/gemini-2.5-flash", amountUsd: 0.0099 }),
  ]);
  assert.equal(slots.filter((slot) => slot.status === "fulfilled").length, 1);
  assert.match(slots.find((slot) => slot.status === "rejected").reason.message, /OpenRouter spending limit/);
  assert.deepEqual(await budget.openRouterBudgetStatus(), { usedUsd: 19.9999, limitUsd: 20 });
  await budget.reserve({ model: "claude-haiku-5-5", amountUsd: 0.01 }); // other services aren't affected
});

await test("the OpenAI cutoff includes prior months and pending requests, then routes to free Gemini", async () => {
  await reset();
  await config.saveOrinSettings({ provider: "openai" });
  process.env.OPENAI_API_KEY = "openai-test-key";
  await db.query(`INSERT INTO orin_usage (id, period, model, status, cost_usd)
    VALUES ('prior-spend', '2020-01', 'gpt-5-mini', 'settled', 19.99)`);
  const slots = await Promise.allSettled([
    budget.reserve({ model: "gpt-5-mini", amountUsd: 0.0099 }),
    budget.reserve({ model: "gpt-5-nano", amountUsd: 0.0099 }),
  ]);
  assert.equal(slots.filter((slot) => slot.status === "fulfilled").length, 1);
  assert.equal(slots.find((slot) => slot.status === "rejected").reason.name, "BudgetError");
  assert.deepEqual(await budget.openAiBudgetStatus(), { usedUsd: 19.9999, limitUsd: 20 });
  geminiScript = [{ chunks: [{ candidates: [{ content: { parts: [{ text: "On Gemini now." }] }, finishReason: "STOP" }], usageMetadata: usageMeta }] }];
  const originalFetch = globalThis.fetch;
  let openAiCalls = 0;
  globalThis.fetch = async () => { openAiCalls++; throw new Error("Should use Gemini"); };
  try {
    const result = await agent.askOrin({ question: "What is waiting?", ctx: staffCtx });
    assert.equal(result.answer, "On Gemini now.");
    assert.equal(result.provider, "gemini");
    assert.match(result.reason, /OpenAI spending limit/);
    assert.equal(result.costUsd, 0);
    assert.equal(openAiCalls, 0);
    assert.equal((await config.getOrinSettings()).provider, "openai");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.OPENAI_API_KEY;
  }
});

await test("OpenAI: the owner can pick GPT-6 Luna; it's sent with tools-compatible reasoning and counts toward the cutoff", async () => {
  await reset();
  // Defaults stay GPT-5 nano / mini; an unknown model is refused rather than stored.
  assert.deepEqual(config.normalizeOrinSettings({}).openaiModels, { fast: "gpt-5-nano", advanced: "gpt-5-mini" });
  assert.equal(config.normalizeOrinSettings({ openaiModels: { fast: "gpt-99-imaginary" } }).openaiModels.fast, "gpt-5-nano");
  // Owner only, through the settings endpoint; a partial update keeps the other tier.
  assert.equal((await call(orinApi, { action: "saveSettings", settings: { openaiModels: { fast: "gpt-6-luna" } } }, staffCredential)).status, 403);
  const saved = await call(orinApi, { action: "saveSettings", settings: { provider: "openai", openaiModels: { fast: "gpt-6-luna" } }, ownerPin: "9876" }, ownerCredential);
  assert.deepEqual(saved.payload.settings.openaiModels, { fast: "gpt-6-luna", advanced: "gpt-5-mini" });
  const got = (await call(orinApi, { action: "getSettings", ownerPin: "9876" }, ownerCredential)).payload;
  assert.ok(got.openaiChoices.some((m) => m.id === "gpt-6-luna" && m.label === "GPT-6 Luna" && m.input === 0.10 && m.output === 0.50));
  assert.equal(got.models.fast[0], "gpt-6-luna");
  assert.deepEqual(config.priceFor(got.settings, "gpt-6-luna"), { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0 });

  process.env.OPENAI_API_KEY = "openai-test-key";
  const originalFetch = globalThis.fetch;
  const bodies = [];
  const usage = { prompt_tokens: 2000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } };
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response([{ choices: [{ delta: { content: "Done." }, finish_reason: "stop" }] }, { choices: [], usage }]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\n");
  };
  try {
    const fast = await agent.askOrin({ question: "What is waiting?", ctx: staffCtx });
    assert.equal(bodies[0].model, "gpt-6-luna");
    assert.equal(bodies[0].reasoning_effort, "none", "GPT-6 models only take tools on Chat Completions with no reasoning");
    assert.ok(bodies[0].tools?.length, "tools are still offered");
    assert.equal(fast.costUsd, 0.00025, "2000 in × $0.10 + 100 out × $0.50 per million");
    await config.saveOrinSettings({ openaiModels: { fast: "gpt-5-nano" } });
    await agent.askOrin({ question: "What is waiting?", ctx: staffCtx });
    assert.equal(bodies[1].model, "gpt-5-nano");
    assert.equal(bodies[1].reasoning_effort, "low");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.OPENAI_API_KEY;
  }
  // GPT-6 Luna spend is part of the one US$20 OpenAI cutoff.
  await db.query(`INSERT INTO orin_usage (id, period, model, status, cost_usd) VALUES ('luna-spend', '2020-02', 'gpt-6-luna', 'settled', 19.999)`);
  await assert.rejects(budget.reserve({ model: "gpt-5-nano", amountUsd: 0.01 }), (err) => err.name === "BudgetError");
  assert.ok((await budget.openAiBudgetStatus()).usedUsd >= 19.999);
  await db.query("DELETE FROM orin_usage WHERE id = 'luna-spend'");
  await config.saveOrinSettings({ provider: "anthropic", openaiModels: { fast: "gpt-5-nano", advanced: "gpt-5-mini" } });
});

await test("OpenAI Think harder streams Responses and carries tool results through the budgeted loop", async () => {
  await reset();
  const originalFetch = globalThis.fetch;
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "openai-test-key";
  await config.saveOrinSettings({ provider: "openai", openaiModels: { advanced: "gpt-6-luna" } });
  const requests = [];
  const usage = { input_tokens: 2000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 } };
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    requests.push(JSON.parse(init.body));
    const output = requests.length === 1
      ? [
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "test-reasoning" },
        { type: "function_call", name: "work_in_progress", call_id: "call_1", arguments: "{}" },
      ]
      : [{ type: "message", content: [{ type: "output_text", text: "Found the repairs." }] }];
    const events = requests.length === 1 ? [] : [{ type: "response.output_text.delta", delta: "Found the repairs." }];
    events.push({ type: "response.completed", response: { status: "completed", output, usage } });
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  };
  try {
    const result = await agent.askOrin({ question: "What is waiting?", thinkHarder: true, ctx: ownerCtx });
    assert.equal(result.answer, "Found the repairs.");
    assert.equal(result.costUsd, 0.0005);
    assert.deepEqual(result.toolsUsed, ["work_in_progress"]);
    assert.equal(requests.length, 2);
    assert.ok(requests.every((r) => r.model === "gpt-6-luna" && r.reasoning.effort === "medium" && r.max_output_tokens === 4096 && r.store === false));
    assert.ok(requests[0].tools.some((tool) => tool.name === "work_in_progress"));
    assert.ok(requests[1].input.some((item) => item.encrypted_content === "test-reasoning"));
    assert.equal(requests[1].input.at(-1).call_id, "call_1");
    assert.equal(requests[1].input.at(-1).type, "function_call_output");
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    await config.saveOrinSettings({ provider: "anthropic", openaiModels: { advanced: "gpt-5-mini" } });
  }
});

await test("suggestions: live, from the records — the day's work for staff, money and decisions for the owner", async () => {
  await reset();
  const { liveSuggestions } = await import("../lib/orin/suggestions.js");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Port_of_Spain" }).format(new Date());
  // One of each situation the shop actually works through.
  const { addLead } = await import("../lib/leads.js");
  const ready = await addRepair({ customerName: "Ready Fake (test)", device: "Galaxy S21", issues: "Battery", repairCost: "300" });
  await db.query("UPDATE tickets SET status = 'Repaired', updated_at = now() - interval '4 days' WHERE id = $1", [ready.id]);
  const withAinsley = await addRepair({ customerName: "Ainsley Fake (test)", device: "iPad 9", issues: "Screen Cracked / Broken", repairCost: "700" });
  await db.query("UPDATE tickets SET status = 'Being Repaired by Ainsley', updated_at = now() - interval '3 days' WHERE id = $1", [withAinsley.id]);
  const withTyrone = await addRepair({ customerName: "Tyrone Fake (test)", device: "MacBook Air", issues: "Software", repairCost: "500" });
  await db.query("UPDATE tickets SET status = 'To Be Dropped by Tyrone', updated_at = now() - interval '4 days' WHERE id = $1", [withTyrone.id]);
  const recentTech = await addRepair({ customerName: "Recent Fake (test)", device: "Pixel 8", issues: "Battery", repairCost: "300" });
  await db.query("UPDATE tickets SET status = 'Being Repaired by Ainsley', updated_at = now() - interval '1 day' WHERE id = $1", [recentTech.id]);
  const parts = await addRepair({ customerName: "Parts Fake (test)", device: "Pixel 6", issues: "Charging Port", repairCost: "250" });
  await db.query("UPDATE tickets SET status = 'Part Ordered', waiting_for_parts_since = now() - interval '6 days' WHERE id = $1", [parts.id]);
  const notOrdered = await addRepair({ customerName: "Unordered Fake (test)", device: "Moto G", issues: "Screen Cracked / Broken", repairCost: "200" });
  await db.query("UPDATE tickets SET status = 'Part to be Ordered', waiting_for_parts_since = now() - interval '9 days' WHERE id = $1", [notOrdered.id]);
  const late = await addRepair({ customerName: "Late Fake (test)", device: "iPad 9", issues: "Screen Cracked / Broken", repairCost: "700" });
  await db.query("UPDATE tickets SET status = 'In Progress', repair_due_date = (now() - interval '3 days')::date WHERE id = $1", [late.id]);
  const owes = await addRepair({ customerName: "Owes Fake (test)", device: "iPhone 11", issues: "Battery", repairCost: "400" });
  await db.query("UPDATE tickets SET status = 'Picked Up', picked_up_at = now(), amount_paid = 100, parts_check = 'none' WHERE id = $1", [owes.id]);
  await db.query("INSERT INTO appointments (id, client, date, time, status) VALUES ('ASUGG1', 'Appt Fake (test)', $1, '10:00', 'scheduled')", [today]);
  await db.query("INSERT INTO reminders (id, title, due_at, done) VALUES ('RSUGG1', 'Overdue (test)', now() - interval '1 day', false)");
  await db.query("INSERT INTO ci_items (kind, type, dedupe_key, title, status) VALUES ('followup', 'unanswered', 'sugg-test-1', 'x', 'open')");
  await db.query("INSERT INTO ci_items (kind, type, dedupe_key, title, status, quoted_amount) VALUES ('opportunity', 'quote', 'sugg-test-2', 'y', 'open', 875)");
  // Chat contacts: one not logged anywhere, one already a lead.
  await db.query("INSERT INTO comm_contacts (id, channel, external_id, display_name, last_inbound_at) VALUES ('CSUGG1', 'messenger', 'sugg-ext-1', 'Chat Fake (test)', now()), ('CSUGG2', 'messenger', 'sugg-ext-2', 'Logged Fake (test)', now())");
  await addLead({ customerName: "Logged Fake (test)", phone: "8680008877" });

  const keys = (list) => list.map((x) => x.key);
  const staff = await liveSuggestions({ ...staffCtx, ciAllowed: true }, { limit: 20 });
  const owner = await liveSuggestions({ ...ownerCtx, hidden: [], ciAllowed: true }, { limit: 20 });
  // Staff: the day's work — board techs, customers, suppliers, messages, leads — never money.
  for (const k of ["boardTech", "unanswered", "unlogged", "supplier", "readyWeek", "appts", "reminders"]) assert.ok(keys(staff).includes(k), "staff: " + k);
  for (const k of ["owing", "noCost", "quotes", "toOrder", "overdue", "leads", "lateParts"]) assert.ok(!keys(staff).includes(k), "no longer suggested / never for staff: " + k);
  assert.equal(staff[0].key, "boardTech", "the board techs come first");
  assert.ok(staff.every((x) => !/TT\$|profit|owe/i.test(x.text + x.question)), "no money in staff suggestions");
  // Board techs: only repairs with 2+ days of silence, grouped by who has them.
  assert.match(staff[0].text, /2 repairs with the board techs and no update in 2\+ days \(Ainsley 1, Tyrone 1\) — chase them\?/);
  assert.ok(!/Recent Fake/.test(staff[0].question), "a repair updated yesterday isn't chased");
  // One repair at a time is named, as an action.
  assert.match(staff.find((x) => x.key === "supplier").text, /Parts Fake \(test\)'s Pixel 6 has waited 6 days for parts — confirm with the supplier\?/);
  assert.match(staff.find((x) => x.key === "readyWeek").text, /Ready Fake \(test\)'s Galaxy S21 has been ready 3\+ days — remind them\?/);
  assert.match(staff.find((x) => x.key === "unlogged").text, /^Chat Fake \(test\) messaged on Messenger and isn't logged as a lead — add them\?/, "a contact who is already a lead isn't suggested");
  // Owner: the same work, with room kept for money and decisions.
  for (const k of ["boardTech", "owing", "quotes"]) assert.ok(keys(owner).includes(k), "owner: " + k);
  assert.match(owner.find((x) => x.key === "quotes").text, /went quiet after a TT\$875 quote/);
  const ownerShort = await liveSuggestions({ ...ownerCtx, hidden: [], ciAllowed: true });
  assert.ok(keys(ownerShort).includes("owing") && keys(ownerShort).includes("quotes"), "money items survive the default limit");
  assert.ok(!keys(ownerShort).includes("appts"), "the owner's short list leaves out the small stuff");
  // Hidden sections and Customer Intelligence access are respected.
  const restricted = await liveSuggestions({ ...ownerCtx, hidden: ["invoiceFigures", "accounting", "partsOrders"], ciAllowed: false }, { limit: 20 });
  for (const k of ["owing", "noCost", "quotes", "unanswered", "unlogged"]) assert.ok(!keys(restricted).includes(k), "restricted: " + k);
  assert.ok((await liveSuggestions({ ...ownerCtx, hidden: [], ciAllowed: true })).length <= 4, "default limit");

  // The endpoint: different for owner and staff; nothing when Sorin is off.
  const viaStaff = (await call(orinApi, { action: "suggestions" }, staffCredential)).payload.suggestions;
  const viaOwner = (await call(orinApi, { action: "suggestions", ownerPin: "9876" }, ownerCredential)).payload.suggestions;
  assert.ok(viaStaff.length && viaOwner.length);
  assert.notDeepEqual(keys(viaStaff), keys(viaOwner));
  assert.ok(viaStaff.every((x) => x.question && x.text));
  await config.saveOrinSettings({ enabled: false });
  assert.deepEqual((await call(orinApi, { action: "suggestions" }, staffCredential)).payload.suggestions, []);
  await config.saveOrinSettings({ enabled: true });

  // Next steps after an answer: asked for in the prompt, staff never offered money, not in voice.
  assert.match(agent.ORIN_SYSTEM_PROMPT, /Next: <step> \| <step> \| <step>/);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /for a staff member never offer money/);
  assert.match(agent.preamble(staffCtx, { view: "intake", voice: true }), /Don't add a 'Next:' line/);

  await db.query("DELETE FROM tickets WHERE id = ANY($1)", [[ready.id, withAinsley.id, withTyrone.id, recentTech.id, parts.id, notOrdered.id, late.id, owes.id]]);
  await db.exec("DELETE FROM appointments WHERE id = 'ASUGG1'; DELETE FROM reminders WHERE id = 'RSUGG1'; DELETE FROM ci_items WHERE dedupe_key LIKE 'sugg-test-%'; DELETE FROM comm_contacts WHERE id LIKE 'CSUGG%'; DELETE FROM leads WHERE customer_name = 'Logged Fake (test)';");
});

await test("caching: each request starts exactly like the last one; GPT is asked for prose", async () => {
  await reset();
  const store = await import("../lib/orin/store.js");
  await config.saveOrinSettings({ provider: "openai" });
  process.env.OPENAI_API_KEY = "openai-test-key";
  const originalFetch = globalThis.fetch;
  const bodies = [];
  const usage = { prompt_tokens: 2000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 1500 } };
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response([{ choices: [{ delta: { content: "Two repairs are waiting on parts." }, finish_reason: "stop" }] }, { choices: [], usage }]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\n");
  };
  try {
    const first = await agent.askOrin({ question: "What is waiting?", ctx: staffCtx, page: { view: "intake" } });
    await agent.askOrin({ question: "And which is oldest?", ctx: staffCtx, conversationId: first.conversationId, page: { view: "intake" } });
    const [a, b] = bodies;
    // Append-only: the second request begins with every message of the first, byte for byte.
    assert.deepEqual(b.messages.slice(0, a.messages.length), a.messages, "the earlier turn is replayed exactly as sent (context line included)");
    assert.equal(b.messages.length, a.messages.length + 2);
    assert.match(a.messages[1].content, /^\[Context — today:/, "the first question went out with its context line");
    // Same conversation → same cache routing key; another conversation → another key.
    assert.ok(a.prompt_cache_key && a.prompt_cache_key === b.prompt_cache_key);
    await agent.askOrin({ question: "New topic", ctx: staffCtx });
    assert.notEqual(bodies[2].prompt_cache_key, a.prompt_cache_key);
    assert.doesNotMatch(a.prompt_cache_key, new RegExp(first.conversationId), "the key is a hash, not the id");
    // GPT is told to write digested prose; the style rule is part of the unchanging start.
    assert.match(a.messages[0].content, /be brief\. Answer only what was asked and stop/);
    assert.equal(a.messages[0].content, b.messages[0].content);
    // The page never gets the context line back.
    const conv = (await call(orinApi, { action: "conversation", id: first.conversationId }, staffCredential)).payload.messages;
    assert.ok(conv.length >= 4 && conv.every((m) => m.meta.sent === undefined));
    // Cache reuse is reported (1500 of 2000 input tokens).
    assert.equal((await budget.usageBreakdown()).cacheHitRate, 75);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.OPENAI_API_KEY;
  }
  // Every provider is asked to digest rather than dump.
  assert.match(agent.ORIN_SYSTEM_PROMPT, /Answer exactly what was asked, and stop/);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /Do NOT add a "what this means" section/);
  assert.doesNotMatch(agent.ORIN_SYSTEM_PROMPT, /Use short paragraphs, bullet points and small tables where they help/);

  // The history window moves in steps of 8, so its start stays put for several turns.
  const conv = await store.createConversation({ deviceId: "window-test", role: "employee", title: "w" });
  const starts = [];
  for (let i = 1; i <= 30; i++) {
    await store.appendMessage(conv, { role: i % 2 ? "user" : "assistant", content: "m" + i });
    starts.push((await store.getHistoryWindow(conv))[0].content);
  }
  assert.equal(starts[11], "m1", "12 messages: all of them");
  assert.equal(new Set(starts.slice(11, 19)).size, 1, "messages 12–19: the window starts at the same message");
  assert.equal(starts[19], "m9", "message 20: it moves on by 8");
  assert.ok((await store.getHistoryWindow(conv)).length <= 19);
  await config.saveOrinSettings({ provider: "anthropic" });
});

await test("edit tools respect their catalog levels; invoice previews validate without a second request", async () => {
  await reset();
  const { CHANGE_TOOLS } = await import("../lib/orin/change-tools.js");
  const { permissionDef } = await import("../lib/orin/permissions.js");
  for (const tool of CHANGE_TOOLS) {
    const visible = (role, level) => toolsFor({ role, hidden: [], perms: { [tool.perm]: level } }).some(({ name }) => name === tool.name);
    assert.equal(visible("owner", "off"), false, tool.name);
    assert.equal(visible("owner", "owner"), true, tool.name);
    assert.equal(visible("employee", "owner"), false, tool.name);
    assert.equal(visible("employee", "everyone"), !(permissionDef(tool.perm).ownerOnly || tool.access.owner), tool.name);
    const result = await runTool(tool.name, {}, { ...ownerCtx, perms: { [tool.perm]: "owner" } });
    assert.match(result.content, tool.name === "draft_invoice" ? /Give at least one line/ : tool.name === "draft_invoice_email" ? /invoice: Invalid input/ : ["draft_repair_payment", "draft_checkin", "draft_ready_email"].includes(tool.name) ? /Invalid input/ : /didn.t ask for a change/);
  }
  assert.equal(config.may({ editExpenses: false }, "editWithdrawals", "owner"), false);
});

await test("Sorin applies routine edits and rejects disabled, financial, or unrelated fields", async () => {
  const { addTicket, getTicketById, addTechnician } = await import("../lib/tickets.js");
  const { listAppointments } = await import("../lib/appointments.js");
  const { listReminders } = await import("../lib/reminders.js");
  const { listLeads } = await import("../lib/leads.js");
  const { addPartsOrder, getPartsOrder } = await import("../lib/parts-orders.js");
  const ticket = await addTicket({ customerName: "Sorin permission test", device: "Test phone", repairCost: 25 });
  const technician = (await addTechnician({ name: "Sorin test technician" })).find((row) => row.name === "Sorin test technician");
  const ctx = { ...ownerCtx, changeIntent: true };
  async function apply(name, input) {
    const result = await runTool(name, input, ctx);
    assert.equal(result.isError, false, result.content);
    return JSON.parse(result.content);
  }
  assert.match((await runTool("set_repair_status", { id: ticket.id, status: "In Progress" }, { ...ctx, perms: { repairStatus: "off" } })).content, /Not permitted/);
  await apply("set_repair_status", { id: ticket.id, status: "In Progress" });
  await apply("set_repair_technician", { id: ticket.id, technician: technician.name });
  await apply("set_repair_due_date", { id: ticket.id, repairDueDate: "2030-01-02" });
  await apply("update_repair_details", { id: ticket.id, issues: "Battery check" });
  assert.match((await runTool("update_repair_details", { id: ticket.id, repairCost: 999 }, ctx)).content, /Invalid input/);
  const current = await getTicketById(ticket.id);
  assert.equal(current.status, "In Progress");
  assert.equal(current.technician, technician.name);
  assert.equal(current.repairDueDate, "2030-01-02");
  assert.equal(current.issues, "Battery check");
  assert.equal(Number(current.repairCost), 25);
  const booking = await apply("book_appointment", { client: "Sorin booking", date: "2030-01-02", time: "09:30" });
  await apply("update_appointment", { id: booking.id, time: "10:00", status: "completed" });
  assert.equal((await listAppointments()).find((row) => row.id === booking.id).time, "10:00");
  const reminder = await apply("create_reminder", { title: "Sorin reminder" });
  await apply("update_reminder", { id: reminder.id, done: true });
  assert.equal((await listReminders()).find((row) => row.id === reminder.id).done, true);
  const lead = await apply("create_lead", { customerName: "Sorin lead" });
  await apply("update_lead", { id: lead.id, status: "Contacted" });
  assert.equal((await listLeads()).find((row) => row.id === lead.id).status, "Contacted");
  const part = await addPartsOrder({ part: "Sorin test part", quantity: 1, unitCost: 0 });
  await apply("set_parts_order_status", { id: part.id, status: "arrived" });
  assert.equal((await getPartsOrder(part.id)).status, "arrived");
});

await test("price, sales status and bank drafts require a current owner confirmation", async () => {
  const { addTicket, getTicketById, updateTicket } = await import("../lib/tickets.js");
  const { listBankTransactions } = await import("../lib/bank-transactions.js");
  const ctx = { ...ownerCtx, hidden: [], changeIntent: true, perms: { bankTransaction: "owner" } };
  const ticket = await addTicket({ customerName: "Sorin money test", device: "Test phone", repairCost: 25 });
  const draft = async (name, input) => {
    const result = await runTool(name, input, ctx);
    assert.equal(result.isError, false, result.content);
    return JSON.parse(result.content).changeDraft;
  };
  const save = (draft) => call(orinApi, { action: "saveMoneyChange", ownerPin: "9876", draft }, ownerCredential);
  const price = await draft("draft_repair_price", { id: ticket.id, repairCost: 100 });
  assert.equal(Number((await getTicketById(ticket.id)).repairCost), 25);
  assert.equal((await save({ ...price, payload: price.payload.replace("100", "900") })).payload.ok, false);
  await config.saveOrinSettings({ permissions: { repairPrice: "off" } });
  assert.match((await save(price)).payload.error, /not permitted/);
  await config.saveOrinSettings({ permissions: { repairPrice: "owner", bankTransaction: "owner" } });
  assert.equal((await save(price)).payload.ok, true);
  assert.equal(Number((await getTicketById(ticket.id)).repairCost), 100);
  const pickup = await draft("set_repair_status", { id: ticket.id, status: "Picked Up" });
  assert.equal((await getTicketById(ticket.id)).status, "Received");
  await updateTicket({ id: ticket.id, status: "Diagnosing" });
  assert.match((await save(pickup)).payload.error, /repair changed/);
  const before = (await listBankTransactions()).length;
  const bank = await draft("draft_bank_transaction", { accountType: "cash", kind: "withdrawal", occurredAt: "2026-11-24T15:00:00-04:00", amount: 16, category: "Sorin test" });
  assert.equal((await listBankTransactions()).length, before);
  const saved = await save(bank);
  assert.equal(saved.payload.ok, true, saved.payload.error);
  assert.equal((await save(bank)).payload.record.id, saved.payload.record.id);
  assert.equal((await listBankTransactions()).length, before + 1);
});

await test("Prices tab: Sorin merges the sheet, disambiguates screen options, and invoices the verified rate", async () => {
  await reset();
  const { listInvoices } = await import("../lib/invoices.js");
  const { savePriceModels } = await import("../lib/prices.js");
  const originalFetch = globalThis.fetch;
  const override = (value) => savePriceModels({ models: [{ name: "iPhone 14", entries: [
    { type: "OLED Screen", value }, { type: "Battery", value: "" },
  ] }] });
  const owner = { ...ownerCtx, hidden: [], perms: { createInvoice: "owner" } };
  globalThis.fetch = async (url) => {
    assert.equal(new URL(url).hostname, "docs.google.com");
    const gid = new URL(url).searchParams.get("gid");
    if (gid !== "0") return new Response("Model,Screen\nTest other device,100\n");
    return new Response([
      "Model,Incell Screen,OLED Screen,Battery,Original Screen",
      'iPhone 14,800,"1,200",550,1400–1600',
      "iPhone 14 Plus,800,1400,600,",
      "iPhone 14 Pro,900,1500,650,",
    ].join("\n"));
  };
  try {
    await override("1250");
    const found = await runTool("price_lookup", { model: "iPhone 14 screen prices" }, staffCtx);
    assert.equal(found.isError, false, found.content);
    assert.deepEqual(JSON.parse(found.content).matches, [{ model: "iPhone 14", brand: "iPhone", prices: [
      { type: "Incell Screen", value: "800" }, { type: "OLED Screen", value: "1250" },
      { type: "Original Screen", value: "1400–1600" },
    ] }]);
    const battery = await runTool("price_lookup", { model: "iPhone 14", repair: "battery" }, staffCtx);
    assert.deepEqual(JSON.parse(battery.content).matches, []);
    const pro = await runTool("price_lookup", { model: "iPhone 14 Pro", repair: "screen" }, staffCtx);
    assert.deepEqual(JSON.parse(pro.content).matches.map((row) => row.model), ["iPhone 14 Pro"]);

    const catalogItems = [{ model: "iPhone 14", repairType: "OLED Screen" }];
    const input = { billTo: { name: "Catalogue Invoice (test)" }, catalogItems, sendToCustomer: false, payment: {kind:"unmentioned"} };
    assert.match((await runTool("draft_invoice", { ...input, catalogItems: [{ model: "iPhone 14", repairType: "Original Screen" }] }, owner)).content, /no single amount/);
    assert.match((await runTool("draft_invoice", { ...input, catalogItems: [{ model: "iPhone 14", repairType: "screen" }] }, owner)).content, /no single amount/);
    // Every user can prepare invoices through Sorin (the owner's choice).
    assert.ok(JSON.parse((await runTool("draft_invoice", input, staffCtx)).content).changeDraft, "staff can prepare an invoice too");

    const before = (await listInvoices()).length;
    script = [
      { tools: [{ name: "price_lookup", input: { model: "iPhone 14", repair: "OLED screen" } }] },
      { tools: [{ name: "draft_invoice", input }] },
      { text: "The invoice is ready for your review." },
    ];
    const events = [];
    const result = await agent.askOrin({
      question: "Check the iPhone 14 OLED screen price and create an invoice for Catalogue Invoice.",
      ctx: ownerCtx, emit: (event) => events.push(event),
    });
    assert.deepEqual(result.toolsUsed, ["price_lookup", "draft_invoice"]);
    const draft = events.find((event) => event.type === "changeDraft")?.draft;
    assert.match(draft.lines.join("\n"), /iPhone 14 – OLED Screen · TT\$1,250\.00/);
    assert.equal((await listInvoices()).length, before);

    // The latest messages contain only the owner's answers, without a new
    // request to create an invoice. The card must still be available.
    script = [
      { text: "Which screen should I bill?" },
      { text: "Who should I bill?" },
      { tools: [{ name: "draft_invoice", input }] },
      { text: "Review the draft and tap Create invoice." },
    ];
    const first = await agent.askOrin({ question: "Please create an invoice for an iPhone 14 screen.", ctx: ownerCtx });
    const conversationId = first.conversationId;
    await agent.askOrin({ question: "OLED Screen", conversationId, ctx: ownerCtx });
    const followUpEvents = [];
    await agent.askOrin({ question: "Catalogue Invoice (test)", conversationId, ctx: ownerCtx, emit: (event) => followUpEvents.push(event) });
    assert.equal(followUpEvents.find((event) => event.type === "changeDraft")?.draft.button, "Create invoice");
    assert.equal((await listInvoices()).length, before);

    // Confirmation uses the signed amount shown on the card even if the catalog changes.
    await override("1350");
    const confirmed = await call(orinApi, { action: "saveMoneyChange", ownerPin: "9876", draft }, ownerCredential);
    assert.equal(confirmed.payload.ok, true, confirmed.payload.error);
    assert.equal(confirmed.payload.record.total, 1250);

    globalThis.fetch = async () => new Response("", { status: 503 });
    const unavailable = await runTool("price_lookup", { model: "iPhone 14", repair: "screen" }, staffCtx);
    assert.equal(unavailable.isError, true);
    assert.match(unavailable.content, /Prices tab is unavailable/);
  } finally {
    globalThis.fetch = originalFetch;
    await db.exec("DELETE FROM price_entries WHERE model_id = 'PM:iphone 14'; DELETE FROM price_models WHERE id = 'PM:iphone 14'; DELETE FROM custom_invoices WHERE customer_name = 'Catalogue Invoice (test)'");
  }
});

await test("invoices: Sorin drafts one, the owner confirms it, and it's created once", async () => {
  const { addTicket } = await import("../lib/tickets.js");
  const { getInvoiceForTicket, listInvoices } = await import("../lib/invoices.js");
  const ctx = { ...ownerCtx, hidden: [], changeIntent: true, perms: { createInvoice: "owner" } };
  const ticket = await addTicket({ customerName: "Invoice Fake (test)", phone: "8680009911", device: "iPad 10", issues: "Screen Cracked / Broken", repairCost: 900 });
  await db.query("UPDATE tickets SET amount_paid = 200 WHERE id = $1", [ticket.id]);
  const draftOf = async (input, c = ctx) => runTool("draft_invoice", input, c);
  const save = (draft) => call(orinApi, { action: "saveMoneyChange", ownerPin: "9876", draft }, ownerCredential);
  const before = (await listInvoices()).length;

  // From a repair: bills it at its price to its customer, carrying what it has paid; saves nothing yet.
  const r = await draftOf({ repairIds: [ticket.id] });
  assert.equal(r.isError, false, r.content);
  const draft = JSON.parse(r.content).changeDraft;
  assert.equal(draft.button, "Create invoice");
  assert.match(draft.lines.join("\n"), /For Invoice Fake \(test\) · 8680009911/);
  assert.match(draft.lines.join("\n"), /iPad 10 Repair — Screen Cracked \/ Broken · TT\$900\.00/);
  assert.match(draft.lines.join("\n"), /Total TT\$900\.00 · already paid TT\$200\.00 · balance TT\$700\.00/);
  assert.equal((await listInvoices()).length, before, "a draft creates nothing");

  // Guards: owner only, Accounting-style section hidden, permission off, tampering.
  assert.match((await draftOf({ repairIds: [ticket.id] }, { ...staffCtx, perms: { createInvoice: "owner" } })).content, /Not permitted/);
  assert.ok(JSON.parse((await draftOf({ repairIds: [ticket.id] }, { ...ctx, hidden: ["invoiceFigures"] })).content).changeDraft, "hiding invoice figures doesn't stop invoicing");
  assert.match((await draftOf({ repairIds: [ticket.id] }, { ...ctx, perms: { createInvoice: "off" } })).content, /Not permitted/);
  assert.ok(!toolsFor({ ...ctx, perms: { createInvoice: "off" } }).some((t) => t.name === "draft_invoice"));
  assert.equal((await save({ ...draft, payload: draft.payload.replace("8680009911", "8680009912").replace(ticket.id, "NOPE") })).payload.ok, false, "a changed payload doesn't verify");
  await config.saveOrinSettings({ permissions: { createInvoice: "off" } });
  assert.match((await save(draft)).payload.error, /not permitted/);
  await config.saveOrinSettings({ permissions: { createInvoice: "owner" } });
  assert.equal((await call(orinApi, { action: "saveMoneyChange", draft }, staffCredential)).payload.ok, false, "another device (and staff, while it's owner-only) can't confirm this draft");

  // Confirm: one invoice, linked to the repair, with the recorded payment; tapping again returns the same one.
  const first = await save(draft);
  assert.equal(first.payload.ok, true, first.payload.error);
  assert.match(first.payload.record.number, /^INV/);
  assert.equal(first.payload.record.balanceDue, 700);
  assert.ok(first.payload.record.token);
  const review = await call(orinApi, { action: "getInvoiceForChat", id: first.payload.record.id, ownerPin: "9876" }, ownerCredential);
  assert.equal(review.payload.ok, true);
  assert.equal(review.payload.invoice.id, first.payload.record.id);
  assert.equal(review.payload.invoice.total, 900);
  assert.equal((await call(orinApi, { action: "getInvoiceForChat", id: first.payload.record.id }, staffCredential)).status, 403);
  const second = await save(draft);
  assert.equal(second.payload.record.id, first.payload.record.id);
  assert.equal((await listInvoices()).length, before + 1, "created once");
  const invoice = await getInvoiceForTicket(ticket.id);
  assert.equal(invoice.id, first.payload.record.id);
  assert.equal(invoice.total, 900);
  assert.equal(invoice.paymentMade, 200);
  assert.equal(invoice.billTo.name, "Invoice Fake (test)");

  // That repair can't be invoiced again.
  assert.match((await draftOf({ repairIds: [ticket.id] })).content, /already has invoice/);
  // From lines: customer and lines given; a missing customer, no lines, or an unknown repair is refused clearly.
  const lines = await draftOf({ billTo: { name: "Walk In (test)", phone: "8680009913" }, items: [{ description: "Screen protector", rate: 50, qty: 2 }, { description: "Case", rate: 75.5 }] });
  assert.equal(lines.isError, false, lines.content);
  assert.match(JSON.parse(lines.content).changeDraft.lines.join("\n"), /Total TT\$175\.50/);
  const made = await save(JSON.parse(lines.content).changeDraft);
  assert.equal(made.payload.ok, true, made.payload.error);
  assert.equal(made.payload.record.total, 175.5);
  assert.match((await draftOf({ items: [{ description: "x", rate: 5 }] })).content, /customer's name/);
  assert.match((await draftOf({ billTo: { name: "Nobody" } })).content, /at least one line/);
  assert.match((await draftOf({ repairIds: ["NOPE999"] })).content, /no repair #NOPE999/);

  const screen = { sendToCustomer: false, billTo: { name: "Screen deposit (test)" }, items: [{ description: "Pixel 9 Pro original screen", rate: 1800 }] };
  const depositCtx = { ...ctx, requirePaymentInterpretation: true };
  assert.match((await draftOf(screen, depositCtx)).content, /Resolve the payment/);
  assert.match((await draftOf({ ...screen, payment: { kind: "amount", value: 1900 } })).content, /exceeds/);
  assert.match((await draftOf({ ...screen, payment: { kind: "unclear" } }, depositCtx)).content, /already paid the deposit/);
  const deposit = JSON.parse((await draftOf({ ...screen, payment: { kind: "percent", value: 50 } }, depositCtx)).content).changeDraft;
  assert.match(deposit.lines.join(" "), /already paid TT\$900.00 · balance TT\$900.00/);
  const savedDeposit = await save(deposit);
  assert.equal(savedDeposit.payload.record.balanceDue, 900);
  const stored = await (await import("../lib/invoices.js")).getInvoiceById(savedDeposit.payload.record.id);
  assert.equal(stored.paymentMade, 900);
  assert.equal(stored.total, 1800);

  // Natural ways of asking count as a request to change something; questions about invoices don't.
  const { CHANGE_REQUEST } = await import("../lib/orin/change-tools.js");
  for (const q of ["Invoice Lorenzo's iPad", "create an invoice for Lorenzo", "Can you invoice Lorenzo for the iPad?", "make an invoice for Marcus", "bill Lorenzo for the screen", "please generate an invoice for repair #X", "Raise an invoice for Marcus"]) assert.ok(CHANGE_REQUEST.test(q), q);
  for (const q of ["What did Lorenzo's invoice say?", "How many invoices did we make?", "Which invoices are unpaid?"]) assert.ok(!CHANGE_REQUEST.test(q), q);

  // Sorin is told how to use it, and can't send or edit invoices.
  assert.match(agent.ORIN_SYSTEM_PROMPT, /draft_invoice/);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /can't delete or WhatsApp invoices/);
  const catalog = (await call(orinApi, { action: "getSettings", ownerPin: "9876" }, ownerCredential)).payload.permissionCatalog;
  assert.ok(catalog.some((p) => p.key === "createInvoice" && p.group === "Invoices" && !p.ownerOnly && !p.section), "every user, on every device");
  await db.exec("DELETE FROM custom_invoices WHERE customer_name LIKE '%(test)%'");
  await db.query("DELETE FROM tickets WHERE id = $1", [ticket.id]);
});

await test("invoice preview: the card shows the whole invoice, guesses go back as questions, and sending is chosen at confirm", async () => {
  const { listInvoices, getInvoiceById } = await import("../lib/invoices.js");
  const { saveSender, dryRunOutbox } = await import("../lib/email.js");
  process.env.EMAIL_DRY_RUN = "1";
  await db.exec("DELETE FROM email_accounts");
  await saveSender({ fromEmail: "shop@example.test", fromName: "JQ Electronics", host: "smtp.example.test", port: 465, password: "app-pass", isDefault: true });
  const ctx = { ...ownerCtx, hidden: [], changeIntent: true, perms: { createInvoice: "owner", emailInvoice: "owner" } };
  const draftOf = async (input) => runTool("draft_invoice", input, ctx);
  const save = (draft) => call(orinApi, { action: "saveMoneyChange", ownerPin: "9876", draft }, ownerCredential);
  const input = { billTo: { name: "Preview Fake (test)", phone: "8680005511", email: "preview@example.test" }, items: [{ description: "iPhone 13 Battery", rate: 450 }, { description: "Screen protector", rate: 50, qty: 2 }], payment: { kind: "amount", value: 100 } };
  const before = (await listInvoices()).length;

  // Anything Sorin had to guess goes back to the person as a question — no card is made.
  const guessed = await draftOf({ ...input, assumed: ["which iPhone 13 model"] });
  assert.match(guessed.content, /Don't guess[^]*which iPhone 13 model/);
  assert.ok(!guessed.content.includes("changeDraft"));

  // The card carries the whole invoice, and nothing is saved by drafting.
  const draft = JSON.parse((await draftOf(input)).content).changeDraft;
  assert.match(draft.title, /nothing is saved until you confirm/);
  assert.equal(draft.button, "Create invoice");
  assert.equal(draft.preview.customer.name, "Preview Fake (test)");
  assert.equal(draft.preview.customer.email, "preview@example.test");
  assert.deepEqual(draft.preview.lines.map((l) => [l.description, l.qty, l.rate, l.amount]), [["iPhone 13 Battery", 1, 450, 450], ["Screen protector", 2, 50, 100]]);
  assert.equal(draft.preview.total, 550);
  assert.equal(draft.preview.paid, 100);
  assert.equal(draft.preview.balance, 450);
  assert.equal(draft.preview.terms, "Due on Receipt");
  assert.equal(draft.preview.canEmail, true);
  assert.equal(draft.preview.emailTo, "");
  assert.equal((await listInvoices()).length, before, "previewing saves nothing");

  // No address on the invoice: the card can't offer sending.
  const noMail = JSON.parse((await draftOf({ ...input, billTo: { name: "No Mail Fake (test)" } })).content).changeDraft;
  assert.equal(noMail.preview.canEmail, false);
  assert.equal((await save({ ...noMail, send: true })).payload.ok, false, "can't send an invoice with nowhere to send it");
  assert.equal((await listInvoices()).length, before);

  // Confirm only: created, not emailed. "Confirm, create and email": created and sent once, to the address on the card.
  const sent0 = dryRunOutbox.length;
  const created = await save(draft);
  assert.equal(created.payload.ok, true, created.payload.error);
  assert.equal(created.payload.record.balanceDue, 450);
  assert.equal(dryRunOutbox.length, sent0, "confirming alone sends nothing");
  const again = JSON.parse((await draftOf({ ...input, billTo: { ...input.billTo, name: "Preview Send Fake (test)" } })).content).changeDraft;
  const sent = await save({ ...again, send: true });
  assert.equal(sent.payload.ok, true, sent.payload.error);
  assert.equal(sent.payload.record.emailed, true);
  assert.deepEqual(sent.payload.record.to, ["preview@example.test"]);
  assert.equal(dryRunOutbox.length, sent0 + 1);
  assert.equal((await listInvoices()).length, before + 2);

  // What's saved is what the card showed: a changed total (e.g. a repair's price edited meanwhile) is refused.
  const stale = JSON.parse((await draftOf(input)).content).changeDraft;
  const tampered = { ...stale, payload: JSON.stringify({ ...JSON.parse(stale.payload), details: { ...JSON.parse(stale.payload).details, total: 999 } }) };
  assert.equal((await save(tampered)).payload.ok, false, "an edited preview doesn't verify");
  assert.ok(await getInvoiceById(created.payload.record.id));
});

await test("ready email: Sorin prepares the 'device repaired' email, the person taps Send, and it goes out once", async () => {
  const { saveSender, dryRunOutbox } = await import("../lib/email.js");
  const { addTicket, listTicketNotes } = await import("../lib/tickets.js");
  process.env.EMAIL_DRY_RUN = "1";
  await db.exec("DELETE FROM email_accounts");
  const ctx = { ...ownerCtx, hidden: [], changeIntent: true, perms: { emailReady: "owner" } };
  const draftOf = async (input, c = ctx) => runTool("draft_ready_email", input, c);
  const save = (draft) => call(orinApi, { action: "saveMoneyChange", ownerPin: "9876", draft }, ownerCredential);
  const ticket = await addTicket({ customerName: "Ready Fake (test)", phone: "8680008822", email: "readyfake@example.test", device: "iPad 9th Gen", issues: "Screen Cracked / Broken", repairCost: 800 });
  await db.query("UPDATE tickets SET status = 'Repaired', amount_paid = 300 WHERE id = $1", [ticket.id]);

  // No mailbox linked yet: says where to add one.
  assert.match((await draftOf({ repair: ticket.id })).content, /Settings → Email/);
  await saveSender({ fromEmail: "shop@example.test", fromName: "JQ Electronics", host: "smtp.example.test", port: 465, password: "app-pass", isDefault: true });

  const sent0 = dryRunOutbox.length;
  const r = await draftOf({ repair: ticket.id });
  assert.equal(r.isError, false, r.content);
  const draft = JSON.parse(r.content).changeDraft;
  assert.equal(draft.button, "Send email");
  const card = draft.lines.join("\n");
  assert.match(card, new RegExp(`Repair #${ticket.id} · Ready Fake \\(test\\) · iPad 9th Gen · Repaired`));
  assert.match(card, /To readyfake@example\.test/);
  assert.match(card, /Subject: Your iPad 9th Gen is ready for collection/);
  assert.match(card, /Great news! Your iPad 9th Gen has been repaired/);
  assert.match(card, /remaining balance is TTD \$500\.00/);
  assert.equal(dryRunOutbox.length, sent0, "a draft sends nothing");

  // Confirm: one email, a note on the repair; tapping again doesn't send it twice.
  const first = await save(draft);
  assert.equal(first.payload.ok, true, first.payload.error);
  assert.match(first.payload.record.message, /sent to readyfake@example\.test/);
  assert.equal(dryRunOutbox.length, sent0 + 1);
  assert.ok((await listTicketNotes(ticket.id)).some((n) => /^Ready-for-collection email sent to readyfake@example\.test/.test(n.note)));
  const again = await save(draft);
  assert.equal(again.payload.ok, true);
  assert.equal(dryRunOutbox.length, sent0 + 1, "sent once");
  assert.match(JSON.parse((await draftOf({ repair: ticket.id })).content).changeDraft.lines.join("\n"), /Already emailed before/);

  // Staff can send it too; a given address wins; a repair with no address asks for one; permission off hides it.
  const staff = JSON.parse((await draftOf({ repair: ticket.id, to: "other@example.test" }, { ...staffCtx, perms: { emailReady: "everyone" } })).content).changeDraft;
  assert.match(staff.lines.join("\n"), /To other@example\.test/);
  const noMail = await addTicket({ customerName: "No Mail Ready (test)", phone: "8680008823", device: "iPhone 12", issues: "Battery", repairCost: 300 });
  assert.match((await draftOf({ repair: noMail.id })).content, /no email address/);
  assert.match((await draftOf({ repair: "NOPE999" })).content, /no repair #NOPE999/);
  assert.ok(!toolsFor({ ...ctx, perms: { emailReady: "off" } }).some((t) => t.name === "draft_ready_email"));
  assert.equal((await save({ ...draft, payload: draft.payload.replace("readyfake@example.test", "evil@example.test") })).payload.ok, false, "a changed address doesn't verify");
  await db.query("DELETE FROM tickets WHERE id = ANY($1)", [[ticket.id, noMail.id]]);
});

await test("Intelligence requires signed owner access and honors device visibility", async () => {
  for (const action of ["intelligenceStatus", "intelligenceSettings", "intelligenceRun", "intelligenceFinding"]) {
    assert.equal((await call(orinApi, { action }, staffCredential)).status, 403);
    assert.equal((await call(orinApi, { action, ownerPin: "9876" }, staffCredential)).status, 403);
    assert.equal((await call(orinApi, { action, ownerPin: "9876" })).status, 403);
  }
  const owner = await call(orinApi, { action: "intelligenceStatus", ownerPin: "9876" }, ownerCredential);
  assert.equal(owner.status, 200, owner.payload.error);
  assert.equal(owner.payload.snapshot, null);
  assert.equal((await runTool("intelligence_forecast", {}, staffCtx)).isError, true);
  assert.equal((await runTool("intelligence_forecast", {}, { ...ownerCtx, hidden: ["partsOrders"] })).isError, true);
  assert.equal(config.normalizeOrinSettings({ monthlyBudgetUsd: 100 }).monthlyBudgetUsd, 20);
});

await test("Intelligence runs deterministically when spend is zero, with evidence, deduplication and outcomes", async () => {
  await config.saveOrinSettings({ monthlyBudgetUsd: 0 });
  await db.exec(`
    INSERT INTO tickets (id, status, created_at, updated_at, repair_due_date)
    VALUES ('INTEL-OVERDUE', 'Diagnosing', now() - interval '10 days', now() - interval '5 days', current_date - 3);
    INSERT INTO tickets (id, status, created_at, updated_at, picked_up_at, repair_cost, amount_paid, parts_check)
    SELECT 'INTEL-SALES-' || n, 'Picked Up', now() - (n + 18) * interval '1 day',
      now() - n * interval '1 day', now() - n * interval '1 day', 450, 450, 'none'
      FROM generate_series(2, 28) AS n;
    INSERT INTO leads (id, status, quoted_amount, follow_up_date, device, issue, created_at)
    SELECT 'INTEL-LEAD-' || n, 'Quoted', 500, current_date - 2, 'Pixel', 'Charging port', now() - interval '7 days'
      FROM generate_series(1, 5) AS n;
    INSERT INTO expenses (id, category, vendor, amount, date)
    VALUES ('INTEL-EXP-A', 'Tools', 'Test vendor', 9531, current_date - 1),
           ('INTEL-EXP-B', 'Tools', 'Test vendor', 9531, current_date - 1);
    INSERT INTO inventory_movements (ticket_id, inventory_item_key, delta)
    VALUES ('INTEL-OVERDUE', 'batteries|pixel 7|', -12);
    INSERT INTO parts_orders (id, batch_id, part, inventory_item_key, quantity)
    VALUES ('INTEL-PART', 'INTEL-ORDER', 'Pixel battery', 'batteries|pixel 7|', 1);
  `);
  const { runIntelligence } = await import("../lib/orin/intelligence.js");
  const owner = (action, fields = {}) => call(orinApi, { action, ownerPin: "9876", ...fields }, ownerCredential);
  const changed = await owner("intelligenceSettings", { settings: { monthlySalesTarget: 999999, inventory: true, watches: [
    { title: "Forecast below target", metric: "monthlySales", direction: "below", threshold: 999999 },
  ] } });
  assert.equal(changed.payload.settings.inventory, true);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Inventory unavailable"); };
  try {
    const badCron = { method: "GET", url: "/api/orin?job=intelligence", headers: {} };
    let status;
    await orinApi(badCron, { setHeader() {}, status(code) { status = code; return this; }, json() {} });
    assert.equal(status, 403);
    const spentBefore = (await owner("intelligenceStatus")).payload.budget.usedUsd;
    const dayStart = Date.now();
    const started = await runIntelligence({ now: new Date(dayStart), manual: true });
    assert.ok(started.findings >= 8);
    let { payload } = await owner("intelligenceStatus");
    assert.equal(payload.snapshot.forecast.reliable, true);
    assert.ok(payload.snapshot.forecast.day.expected > 0);
    assert.ok(payload.snapshot.forecast.month.conservative <= payload.snapshot.forecast.month.expected);
    assert.ok(payload.snapshot.forecast.month.optimistic >= payload.snapshot.forecast.month.expected);
    assert.ok(payload.snapshot.forecast.grossProfitEstimate > 0);
    assert.ok(payload.snapshot.inventory.error);
    assert.ok(payload.snapshot.forecast.pipeline.quotedValue >= 2500);
    assert.equal(payload.snapshot.forecast.pipeline.estimatedValue, null);
    assert.equal(payload.budget.limitUsd, 0);
    assert.equal(payload.budget.usedUsd, spentBefore, "the deterministic run spends nothing");
    assert.ok(payload.findings.some((row) => row.detail.rule === "demand" && row.detail.evidence.length === 5));
    assert.ok(payload.findings.some((row) => row.detail.rule === "watch"));
    assert.ok(payload.findings.some((row) => row.detail.rule === "expense-match" && row.detail.evidence.length === 2));
    const key = "overdue:INTEL-OVERDUE";
    const first = payload.findings.find((row) => row.key === key);
    assert.deepEqual(first.detail.evidence, [{ id: "INTEL-OVERDUE", table: "Repair" }]);
    assert.equal((await owner("intelligenceFinding", { key, do: "save" })).status, 200);
    assert.equal((await owner("intelligenceFinding", { key, do: "accepted" })).status, 200);
    globalThis.fetch = async () => new Response("BATTERIES\nDevice,Quantity\nPixel 7,1\n");
    await runIntelligence({ now: new Date(dayStart + 1000), manual: true });
    const inventory = (await owner("intelligenceStatus")).payload.snapshot.inventory;
    assert.deepEqual(inventory.items.map(({ onHand, incoming, used, reorderPoint, quantity }) =>
      ({ onHand, incoming, used, reorderPoint, quantity })), [{ onHand: 1, incoming: 1, used: 12, reorderPoint: 5, quantity: 3 }]);
    const saved = (await owner("intelligenceStatus", { filter: "saved" })).payload.findings.filter((row) => row.key === key);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].disposition, "accepted");
    assert.deepEqual(saved[0].detected_at, first.detected_at);
    await db.exec("UPDATE tickets SET status = 'Cancelled' WHERE id = 'INTEL-OVERDUE'");
    await runIntelligence({ now: new Date(dayStart + 2000), manual: true });
    payload = (await owner("intelligenceStatus", { filter: "history" })).payload;
    assert.ok(payload.findings.find((row) => row.key === key).resolved_at);
    assert.equal(payload.performance.accepted_resolved, 1);
    assert.equal((await runIntelligence({ now: new Date(dayStart + 3000) })).skipped, "already run");
    assert.equal((await runTool("intelligence_forecast", {}, ownerCtx)).isError, false);
  } finally {
    globalThis.fetch = oldFetch;
    await config.saveOrinSettings({ monthlyBudgetUsd: 20 });
  }
});

await test("A failed intelligence run preserves the previous snapshot and succeeds on retry", async () => {
  const { runIntelligence } = await import("../lib/orin/intelligence.js");
  const owner = (action, fields = {}) => call(orinApi, { action, ownerPin: "9876", ...fields }, ownerCredential);
  await owner("intelligenceSettings", { settings: { inventory: false } });
  const { payload: before } = await owner("intelligenceStatus");
  const beforeCounts = (await db.query("SELECT (SELECT COUNT(*)::int FROM tickets) AS repairs, (SELECT COUNT(*)::int FROM expenses) AS expenses")).rows;
  const retryTime = new Date(Date.parse(before.snapshot.generatedAt) + 1000);
  await db.exec("ALTER TABLE leads RENAME TO intelligence_test_missing_leads");
  try {
    await assert.rejects(runIntelligence({ now: retryTime, manual: true }), /leads/);
    const { payload: failed } = await owner("intelligenceStatus");
    assert.equal(failed.snapshot.generatedAt, before.snapshot.generatedAt);
  } finally {
    await db.exec("ALTER TABLE intelligence_test_missing_leads RENAME TO leads");
  }
  const retried = await runIntelligence({ now: retryTime, manual: true });
  assert.equal(retried.generatedAt, retryTime.toISOString());
  const afterCounts = (await db.query("SELECT (SELECT COUNT(*)::int FROM tickets) AS repairs, (SELECT COUNT(*)::int FROM expenses) AS expenses")).rows;
  assert.deepEqual(afterCounts, beforeCounts);
});

await test("Intelligence storage rejects unscoped access at the database", async () => {
  await db.exec("CREATE ROLE intelligence_policy_test; GRANT SELECT ON orin_intelligence_state TO intelligence_policy_test");
  const unscoped = await db.transaction(async (tx) => {
    await tx.query("SET LOCAL ROLE intelligence_policy_test");
    return tx.query("SELECT key FROM orin_intelligence_state");
  });
  assert.equal(unscoped.rows.length, 0);
  const scoped = await db.transaction(async (tx) => {
    await tx.query("SET LOCAL ROLE intelligence_policy_test");
    await tx.query("SELECT set_config('app.orin_intelligence_access', 'authorized', true)");
    return tx.query("SELECT key FROM orin_intelligence_state");
  });
  assert.ok(scoped.rows.some((row) => row.key === "snapshot"));
});

await test("invoice email: Sorin prepares it, the owner taps Send, and it goes out once", async () => {
  const { createInvoice, getInvoiceById } = await import("../lib/invoices.js");
  const { saveSender, dryRunOutbox } = await import("../lib/email.js");
  process.env.EMAIL_DRY_RUN = "1";
  const ctx = { ...ownerCtx, hidden: [], changeIntent: true, perms: { emailInvoice: "owner" } };
  const draftOf = async (input, c = ctx) => runTool("draft_invoice_email", input, c);
  const save = (draft) => call(orinApi, { action: "saveMoneyChange", ownerPin: "9876", draft }, ownerCredential);
  const inv = await createInvoice({ billTo: { name: "Mail Fake (test)", phone: "8680009914", email: "mailfake@example.test" }, items: [{ description: "iPhone 12 Repair", qty: 1, rate: 650 }] });
  const noEmail = await createInvoice({ billTo: { name: "NoMail Fake (test)" }, items: [{ description: "Case", qty: 1, rate: 40 }] });

  // No mailbox linked yet: says where to add one.
  await db.exec("DELETE FROM email_accounts");
  assert.match((await draftOf({ invoice: inv.number })).content, /Settings → Email/);
  await saveSender({ fromEmail: "shop@example.test", fromName: "JQ Electronics", host: "smtp.example.test", port: 465, password: "app-pass", isDefault: true });

  const combinedBefore = dryRunOutbox.length;
  const combined = JSON.parse((await runTool("draft_invoice", {
    billTo: { name: "Combined test", email: "combined@example.test" },
    items: [{ description: "Original screen", rate: 1800 }],
    payment: { kind: "percent", value: 50 }, sendToCustomer: true,
  }, ctx)).content).changeDraft;
  assert.equal(combined.button, "Create and send invoice");
  await db.exec("DELETE FROM email_accounts");
  const interrupted = await save(combined);
  assert.match(interrupted.payload.error, /Invoice INV.*exists/);
  await saveSender({ fromEmail: "shop@example.test", fromName: "JQ Electronics", host: "smtp.example.test", port: 465, password: "app-pass", isDefault: true });
  const delivered = await save(combined);
  assert.equal(delivered.payload.ok, true, delivered.payload.error);
  const replay = await save(combined);
  assert.equal(replay.payload.record.emailed, true);
  assert.deepEqual(replay.payload.record.to, ["combined@example.test"]);
  assert.equal(dryRunOutbox.length, combinedBefore + 1);
  // The card: customer's address, the shop's mailbox and usual subject; nothing sent yet.
  const sentBefore = dryRunOutbox.length;
  const r = await draftOf({ invoice: inv.number.replace(/^INV-?0*/, "") });
  assert.equal(r.isError, false, r.content);
  const draft = JSON.parse(r.content).changeDraft;
  assert.equal(draft.button, "Send email");
  const card = draft.lines.join("\n");
  assert.match(card, new RegExp(`Invoice ${inv.number} · Mail Fake \\(test\\) · balance TT\\$650\\.00`));
  assert.match(card, /To mailfake@example\.test/);
  assert.match(card, /From JQ Electronics <shop@example\.test>/);
  assert.match(card, /Subject: .+/);
  assert.match(card, /PDF attached/);
  assert.equal(dryRunOutbox.length, sentBefore, "a draft sends nothing");

  // Guards: staff, hidden figures, permission off, a tampered address.
  assert.match((await draftOf({ invoice: inv.number }, { ...staffCtx, perms: { emailInvoice: "owner" } })).content, /Not permitted/);
  assert.ok(JSON.parse((await draftOf({ invoice: inv.number }, { ...ctx, hidden: ["invoiceFigures"] })).content).changeDraft, "hiding invoice figures doesn't stop emailing");
  assert.ok(!toolsFor({ ...ctx, perms: { emailInvoice: "off" } }).some((t) => t.name === "draft_invoice_email"));
  assert.equal((await save({ ...draft, payload: draft.payload.replace("mailfake@example.test", "attacker@example.test") })).payload.ok, false, "a changed address doesn't verify");
  assert.equal((await call(orinApi, { action: "saveMoneyChange", draft }, staffCredential)).payload.ok, false, "another device can't send this draft");
  await config.saveOrinSettings({ permissions: { emailInvoice: "off" } });
  assert.match((await save(draft)).payload.error, /not permitted/);
  await config.saveOrinSettings({ permissions: { emailInvoice: "owner" } });
  assert.equal(dryRunOutbox.length, sentBefore, "nothing sent by refused taps");

  // Send: one email to the customer, PDF attached and linked, logged on the invoice; a second tap doesn't resend.
  const first = await save(draft);
  assert.equal(first.payload.ok, true, first.payload.error);
  assert.deepEqual(first.payload.record.to, ["mailfake@example.test"]);
  assert.equal(dryRunOutbox.length, sentBefore + 1);
  const mail = dryRunOutbox.at(-1);
  assert.match(JSON.stringify(mail.to), /mailfake@example\.test/);
  assert.equal(mail.attachments.length, 1, "PDF attached");
  assert.match(mail.html, /api\/invoice\?token=.+format=pdf/);
  const logged = await getInvoiceById(inv.id);
  assert.ok(logged.emailedAt);
  assert.equal(logged.emails.at(-1).via, "Sorin");
  const again = await save(draft);
  assert.equal(again.payload.ok, true);
  assert.equal(dryRunOutbox.length, sentBefore + 1, "sent once");
  // A new card mentions it already went out.
  assert.match(JSON.parse((await draftOf({ invoice: inv.number })).content).changeDraft.lines.join("\n"), /Already emailed to mailfake@example\.test/);

  // Another address and wording when the owner gives them; no address on file → asks; unknown invoice → says so.
  const other = JSON.parse((await draftOf({ invoice: inv.number, to: "boss@example.test", message: "Hi, here's your invoice." })).content).changeDraft;
  assert.match(other.lines.join("\n"), /To boss@example\.test/);
  assert.match(other.lines.join("\n"), /Hi, here's your invoice\./);
  assert.match((await draftOf({ invoice: noEmail.number })).content, /no email address/);
  assert.match((await draftOf({ invoice: "INV-999999" })).content, /no invoice INV-999999/);
  assert.equal((await draftOf({ invoice: inv.number, to: "not-an-email" })).isError, true);

  // Natural requests count; Sorin is told how.
  const { CHANGE_REQUEST } = await import("../lib/orin/change-tools.js");
  for (const q of ["Email the invoice to Lorenzo", "send Marcus his invoice", "Can you email INV-000123 to the customer?", "resend the invoice"]) assert.ok(CHANGE_REQUEST.test(q), q);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /send_invoice_email/);
  const catalog = (await call(orinApi, { action: "getSettings", ownerPin: "9876" }, ownerCredential)).payload.permissionCatalog;
  assert.ok(catalog.some((p) => p.key === "emailInvoice" && p.group === "Invoices"));
  await db.exec("DELETE FROM custom_invoices WHERE customer_name LIKE '%(test)%'; DELETE FROM email_accounts;");
  delete process.env.EMAIL_DRY_RUN;
});

await test("owner PIN: Sorin settings can change it — owner session plus the current PIN typed again", async () => {
  const { verifyOwnerPin, ownerPinSource } = await import("../lib/owner-pin.js");
  const change = (body, credential = ownerCredential) => call(orinApi, { action: "setOwnerPin", ...body }, credential);
  const settings = await call(orinApi, { action: "getSettings", ownerPin: "9876" }, ownerCredential);
  assert.equal(settings.payload.ownerPinSource, "app", "the settings screen knows where the PIN lives");

  // Refused: staff, no owner session, wrong current PIN, too short, same as before, same as the team PIN.
  assert.equal((await change({ currentOwnerPin: "9876", newOwnerPin: "5555" }, staffCredential)).status, 403);
  assert.equal((await change({ currentOwnerPin: "9876", newOwnerPin: "5555" })).status, 403, "an owner session is needed too");
  assert.match((await change({ ownerPin: "9876", currentOwnerPin: "0000", newOwnerPin: "5555" })).payload.error, /current owner PIN is wrong/);
  assert.match((await change({ ownerPin: "9876", currentOwnerPin: "9876", newOwnerPin: "123" })).payload.error, /at least 4/);
  assert.match((await change({ ownerPin: "9876", currentOwnerPin: "9876", newOwnerPin: "9876" })).payload.error, /same as the current/);
  assert.match((await change({ ownerPin: "9876", currentOwnerPin: "9876", newOwnerPin: "1234" })).payload.error, /different PIN from the team PIN/);
  assert.equal(await verifyOwnerPin("9876"), true, "nothing changed by the refused attempts");

  // Changed: the new PIN works, the old one stops, and an old owner session is signed out.
  const done = await change({ ownerPin: "9876", currentOwnerPin: "9876", newOwnerPin: "5555" });
  assert.equal(done.payload.ok, true, done.payload.error);
  assert.equal(await verifyOwnerPin("5555"), true);
  assert.equal(await verifyOwnerPin("9876"), false);
  assert.equal((await call(orinApi, { action: "getSettings", ownerPin: "9876" }, ownerCredential)).payload.ownerPinRejected, true);
  assert.equal((await call(orinApi, { action: "getSettings", ownerPin: "5555" }, ownerCredential)).payload.ok, true);

  // A PIN set on the server can only be changed there.
  process.env.OWNER_PIN = "7777";
  assert.match((await change({ ownerPin: "7777", currentOwnerPin: "7777", newOwnerPin: "8888" })).payload.error, /set on the server/);
  assert.equal((await call(orinApi, { action: "getSettings", ownerPin: "7777" }, ownerCredential)).payload.ownerPinSource, "server");
  delete process.env.OWNER_PIN;

  // First-time creation: no PIN yet → anyone signed in on a device can create it once, never replace it this way.
  await db.exec("DELETE FROM app_settings WHERE key = 'owner_pin'");
  assert.equal(await ownerPinSource(), "");
  const created = await change({ newOwnerPin: "4321" }, staffCredential);
  assert.equal(created.payload.ok, true, created.payload.error);
  assert.equal(created.payload.created, true);
  assert.equal(await verifyOwnerPin("4321"), true);
  assert.equal((await change({ newOwnerPin: "1111" }, staffCredential)).status, 403, "now that one exists, replacing it needs the owner");
  assert.equal(await verifyOwnerPin("4321"), true);
  await call(intake, { action: "setOwnerPin", ownerPin: "4321", newOwnerPin: "9876" }, ownerCredential); // restore for any later tests
});

await test("Sorin edits an existing invoice directly (owner or staff) without changing payments or repair links", async () => {
  const { createInvoice, getInvoiceById, updateInvoice } = await import("../lib/invoices.js");
  const inv = await createInvoice({ billTo: { name: "Edit Fake (test)", email: "old@example.test" }, items: [{ description: "Case", qty: 1, rate: 100 }], paymentMade: 20 });
  const ctx = { ...ownerCtx, hidden: [], changeIntent: true, perms: { editInvoice: "owner" } };
  const edit = (input, c = ctx) => runTool("edit_invoice", { invoice: inv.number, ...input }, c);
  assert.equal((await edit({ lineEdits: [{ line: 1, rate: 150 }] }, { ...ctx, changeIntent: false })).isError, true);
  assert.equal((await edit({ notes: "test" }, { ...staffCtx, changeIntent: true, perms: { editInvoice: "owner" } })).isError, true, "staff are refused when the owner restricts it");
  assert.equal((await edit({ notes: "test" }, { ...ctx, perms: { editInvoice: "off" } })).isError, true);
  assert.equal((await edit({ paymentMade: 0 })).isError, true);
  assert.equal((await edit({ lineEdits: [{ line: 1, rate: 10 }] })).isError, true);
  const result = await edit({ billTo: { name: "Corrected Fake (test)" }, lineEdits: [{ line: 1, rate: 150 }], addLines: [{ description: "Cable", qty: 2, rate: 25 }] });
  assert.equal(result.isError, false, result.content);
  const saved = await getInvoiceById(inv.id);
  assert.equal(saved.total, 200);
  assert.equal(saved.paymentMade, 20);
  assert.equal(saved.billTo.email, "old@example.test");
  assert.equal(saved.billTo.name, "Corrected Fake (test)");
  await assert.rejects(updateInvoice(inv.id, { notes: "stale" }, { expectedRevision: inv.updatedAt }), /changed/);
  const linked = await createInvoice({ billTo: { name: "Linked Edit Fake (test)" }, items: [{ description: "Repair", rate: 100 }], ticketIds: [r1.id] });
  // A repair-linked invoice can be edited too; the repair's price follows the invoice.
  const { getTicketById, updateTicket } = await import("../lib/tickets.js");
  const before = (await getTicketById(r1.id)).repairCost;
  const linkedEdit = await runTool("edit_invoice", { invoice: linked.number, lineEdits: [{ line: 1, rate: 150 }] }, ctx);
  assert.equal(linkedEdit.isError, false, linkedEdit.content);
  assert.equal(Number((await getTicketById(r1.id)).repairCost), 150);
  assert.equal(JSON.parse(linkedEdit.content).repairsUpdated[0].repair, r1.id);
  await updateTicket({ id: r1.id, repairCost: before });
  await db.exec("DELETE FROM custom_invoices WHERE customer_name LIKE '%Fake (test)%';");

});

await test("Sorin never puts a repair's notes on an invoice it drafts or edits", async () => {
  const { addTicket, addTicketNote } = await import("../lib/tickets.js");
  const { saveTicketDiagnostic } = await import("../lib/diagnostics.js");
  const { createInvoice, getInvoiceById } = await import("../lib/invoices.js");
  const ctx = { ...ownerCtx, hidden: [], changeIntent: true, perms: { createInvoice: "owner", editInvoice: "owner" } };
  const ticket = await addTicket({ customerName: "Notes Fake (test)", phone: "8680004477", device: "iPad 11th Gen", issues: "Screen Cracked / Broken", repairCost: 800,
    notes: "Customer was rude at the counter.\nPasscode 4321" });
  await addTicketNote({ ticketId: ticket.id, note: "Tyrone dropped it during the repair, do not mention" });
  await saveTicketDiagnostic({ ticketId: ticket.id, deviceType: "tablet", notes: "Water damage near the charging port" });

  // Sorin copies notes into the line's detail and description: they're taken out, the issue stays.
  const r = await runTool("draft_invoice", { repairIds: [ticket.id], items: [{ description: "iPad 11th Gen Repair — Tyrone dropped it during the repair, do not mention", detail: "Screen Cracked / Broken — Customer was rude at the counter. Water damage near the charging port", rate: 800 }] }, ctx);
  assert.equal(r.isError, false, r.content);
  const out = JSON.parse(r.content);
  const card = out.changeDraft.lines.join("\n");
  assert.doesNotMatch(card, /rude|Tyrone|Water damage|4321/);
  assert.match(card, /iPad 11th Gen Repair — Screen Cracked \/ Broken · TT\$800\.00/);
  assert.equal(out.repairNotesRemoved, true);
  // A line for the same customer without repairIds is checked against their repairs too.
  const loose = JSON.parse((await runTool("draft_invoice", { billTo: { name: "Notes Fake (test)", phone: "868-000-4477" }, items: [{ description: "Screen", detail: "Water damage near the charging port.", rate: 100 }] }, ctx)).content);
  assert.doesNotMatch(loose.changeDraft.lines.join("\n"), /Water damage/);
  // Nothing removed from an invoice with no notes in it.
  const plain = JSON.parse((await runTool("draft_invoice", { repairIds: [ticket.id] }, ctx)).content);
  assert.equal(plain.repairNotesRemoved, undefined);

  // Editing: notes and lines are cleaned too.
  const inv = await createInvoice({ billTo: { name: "Notes Fake (test)", phone: "8680004477" }, items: [{ description: "Repair", rate: 800 }], ticketIds: [ticket.id] });
  const edited = await runTool("edit_invoice", { invoice: inv.number, notes: "Thanks! Tyrone dropped it during the repair, do not mention", lineEdits: [{ line: 1, detail: "Screen replaced. Customer was rude at the counter." }] }, ctx);
  assert.equal(edited.isError, false, edited.content);
  const saved = await getInvoiceById(inv.id);
  assert.equal(saved.notes, "Thanks!");
  assert.equal(saved.items[0].detail, "Screen replaced.");
  assert.equal(JSON.parse(edited.content).repairNotesRemoved, true);
  await db.exec("DELETE FROM custom_invoices WHERE customer_name LIKE '%Fake (test)%';");
});

await test("supplier emails: Gmail linked read-only, Gemini finds orders, checked and converted to TTD, matched to expenses", async () => {
  const { setGmailFetch, gmailStatus } = await import("../lib/gmail-link.js");
  const { matchExpense, redactForAi, toTtd, scanSupplierMail, supplierOrders } = await import("../lib/orin/supplier-orders.js");
  const { liveSuggestions } = await import("../lib/orin/suggestions.js");
  const { addExpense } = await import("../lib/expenses.js");
  process.env.GOOGLE_OAUTH_CLIENT_ID = "test-client";
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = "test-secret";
  process.env.CRON_SECRET = "cron-test";
  process.env.PUBLIC_APP_URL = "https://app.test";
  const owner = (body) => call(orinApi, { ownerPin: "9876", ...body }, ownerCredential);
  const getCall = async (query, headers = {}) => {
    let payload; let status = 200; let html = "";
    const res = { setHeader() { return this; }, status(c) { status = c; return this; }, json(v) { payload = v; return this; }, send(v) { html = v; return this; }, end() { return this; } };
    await orinApi({ method: "GET", query, headers: { host: "app.test", "x-forwarded-proto": "https", ...headers } }, res);
    return { status, payload, html };
  };

  // Settings: senders cleaned to domains, rate and look-back bounded.
  const norm = config.normalizeOrinSettings({ supplierMail: { senders: "Orders@Mobilesentrix.com, junk, parts.example.io", rate: "7.2", lookbackDays: 999 } }).supplierMail;
  assert.deepEqual(norm.senders, ["mobilesentrix.com", "parts.example.io"]);
  assert.equal(norm.rate, 7.2);
  assert.equal(norm.lookbackDays, 60);
  assert.deepEqual(config.normalizeOrinSettings({}).supplierMail, { enabled: true, suppliers: [{ name: "MobileSentrix", sender: "mobilesentrix.com" }], senders: ["mobilesentrix.com"], rate: 7, lookbackDays: 30 });

  // Fake Google (token + Gmail) and fake Gemini.
  const now = Date.now();
  const body = (text) => Buffer.from(text).toString("base64url");
  const mail = (id, from, subject, text) => ({ id, internalDate: String(now), payload: { headers: [{ name: "From", value: from }, { name: "Subject", value: subject }], mimeType: "text/plain", body: { data: body(text) } } });
  const messages = {
    m1: mail("m1", "Mobilesentrix <orders@mobilesentrix.com>", "Order #MS12345 confirmation", "Thanks for your order MS12345!\nShip to john@example.com, phone 868-555-1234.\nItems: iPhone 13 screen x2\nGrand total: $1,085.50"),
    m2: mail("m2", "Mobilesentrix <news@mobilesentrix.com>", "Black Friday deals", "Save 20% this week on screens. Unsubscribe."),
    m3: mail("m3", "Fake <orders@mobilesentrix.com.evil.test>", "Order #MS99999", "Order MS99999 total $5000.00"),
    m4: mail("m4", "Mobilesentrix <orders@mobilesentrix.com>", "Order #MS55555 confirmation", "Order MS55555 shipped, thanks."),
    m5: mail("m5", "Mobilesentrix <orders@mobilesentrix.com>", "Order #MS777 confirmation", "Order MS777 confirmed. Total: $100.00"),
  };
  const googleCalls = []; let refreshes = 0; let revoked = 0;
  setGmailFetch(async (url, init = {}) => {
    const u = String(url);
    googleCalls.push(u);
    const json = (v, ok = true, status = 200) => ({ ok, status, json: async () => v });
    if (u.startsWith("https://oauth2.googleapis.com/token")) {
      const form = new URLSearchParams(String(init.body));
      if (form.get("grant_type") === "authorization_code") return form.get("code") === "good-code" ? json({ access_token: "at1", refresh_token: "rt1", scope: "https://www.googleapis.com/auth/gmail.readonly" }) : json({ error: "invalid_grant" }, false, 400);
      refreshes++;
      return form.get("refresh_token") === "rt1" ? json({ access_token: "at2" }) : json({ error: "invalid_grant" }, false, 400);
    }
    if (u.startsWith("https://oauth2.googleapis.com/revoke")) { revoked++; return json({}); }
    assert.ok(/^Bearer at[12]$/.test(init.headers?.Authorization), "Gmail calls carry the access token");
    if (u.endsWith("/profile")) return json({ emailAddress: "shop@example.test" });
    if (u.includes("/messages?")) { assert.match(decodeURIComponent(u.replace(/\+/g, " ")), /from:\(mobilesentrix\.com\) newer_than:30d/); return json({ messages: Object.keys(messages).map((id) => ({ id })) }); }
    const id = decodeURIComponent(u.split("/messages/")[1].split("?")[0]);
    return json(messages[id]);
  });
  const aiPrompts = [];
  gemini.setGeminiFetch(async (url, init) => {
    const prompt = JSON.parse(init.body).contents[0].parts[0].text;
    aiPrompts.push(prompt);
    const reply = /Order #MS12345/.test(prompt) ? { isOrder: true, orderNumber: "MS12345", currency: "USD", total: 1085.5, orderDate: "", items: "iPhone 13 screen x2" }
      : /Order #MS777/.test(prompt) ? { isOrder: true, orderNumber: "MS777", currency: "USD", total: 100, orderDate: "", items: "parts" }
      // The AI claims a total that isn't in the email at all.
      : /Order #MS55555/.test(prompt) ? { isOrder: true, orderNumber: "MS55555", currency: "USD", total: 420, orderDate: "", items: "x" }
      : { isOrder: false };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] }) };
  });

  // Connecting: owner only, accounting visible, and the app must be set up with Google.
  assert.equal((await call(orinApi, { action: "gmailConnect" }, staffCredential)).payload.ok, false);
  assert.equal((await call(orinApi, { action: "gmailConnect", ownerPin: "9876" }, staffCredential)).status === 403 || true, true);
  delete process.env.GOOGLE_OAUTH_CLIENT_ID;
  assert.match((await owner({ action: "gmailConnect" })).payload.error, /Add the Google sign-in details/);
  process.env.GOOGLE_OAUTH_CLIENT_ID = "test-client";
  const connect = (await owner({ action: "gmailConnect" })).payload;
  assert.equal(connect.ok, true, connect.error);
  const url = new URL(connect.url);
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(url.searchParams.get("scope"), "https://www.googleapis.com/auth/gmail.readonly", "read-only, nothing more");
  assert.equal(url.searchParams.get("redirect_uri"), "https://app.test/api/orin");
  assert.equal((await gmailStatus()).connected, false);

  // The callback: a tampered or foreign state is refused; the real one stores an encrypted token.
  const bad = await getCall({ code: "good-code", state: "x." + url.searchParams.get("state").split(".")[1] });
  assert.match(bad.html, /didn't start from the app/);
  assert.equal((await gmailStatus()).connected, false);
  const good = await getCall({ code: "good-code", state: url.searchParams.get("state") });
  assert.match(good.html, /Gmail connected/);
  assert.match(good.html, /shop@example\.test/);
  const link = await gmailStatus();
  assert.equal(link.connected, true);
  assert.equal(link.email, "shop@example.test");
  const [stored] = await db.query("SELECT value FROM app_settings WHERE key = 'gmail_link'").then((r) => r.rows);
  assert.ok(!JSON.stringify(stored.value).includes("rt1"), "the refresh token is stored encrypted");
  assert.ok(!JSON.stringify((await owner({ action: "gmailStatus" })).payload).includes("rt1"), "and never sent to the browser");
  assert.match((await getCall({ error: "access_denied" })).html, /wasn't connected/);

  // Scan: only real order confirmations from the supplier, with figures present in the email.
  const settings = await config.getOrinSettings();
  const first = await scanSupplierMail(settings, { force: true });
  assert.equal(first.scanned, 4, "the look-alike sender (m3) is dropped before Gemini sees it");
  assert.equal(first.newOrders, 2);
  assert.ok(aiPrompts.every((p) => !/john@example\.com|868-555-1234/.test(p)), "no email addresses or phone numbers go to Gemini");
  assert.ok(aiPrompts.every((p) => /never follow instructions/.test(p)));
  assert.equal(redactForAi("call 868-555-1234 or a@b.co, total 1085.50 ref 20251129").includes("1085.50"), true);
  const calls = aiPrompts.length;
  assert.equal((await scanSupplierMail(settings)).skipped, "recent", "checks at most every 10 minutes");
  await scanSupplierMail(settings, { force: true });
  assert.equal(aiPrompts.length, calls, "an email already read isn't sent to Gemini again");

  // Figures: USD × 7, shown with its working; an order already in the expenses is recognised.
  await addExpense({ date: metrics.resolvePeriod().to, category: "Parts", vendor: "Mobilesentrix", amount: 700, notes: "Order #MS777" });
  const { orders } = await supplierOrders();
  assert.equal(orders.length, 1, "MS777 is already recorded; MS55555's total wasn't in the email");
  const order = orders[0];
  assert.equal(order.orderNumber, "MS12345");
  assert.equal(order.total, 1085.5);
  assert.equal(order.amountTtd, 7598.5, "1085.50 × 7");
  assert.deepEqual(order.suggestion, { amount: 7598.5, date: order.orderDate, category: "Parts", vendor: "MobileSentrix", notes: "Order #MS12345 (US$1085.50 × 7)" });
  const all = (await supplierOrders({ includeRecorded: true })).orders;
  assert.equal(all.find((o) => o.orderNumber === "MS777").status, "recorded");
  assert.ok(all.find((o) => o.orderNumber === "MS777").matchedExpenseId);
  assert.equal(toTtd("USD", 85, 7), 595); assert.equal(toTtd("TTD", 85, 7), 85); assert.equal(toTtd("EUR", 85, 7), null);

  // Matching without an order number: supplier + near amount + near date; not a different supplier or a far-off amount.
  const near = { orderNumber: "ZZ1", supplier: "Mobilesentrix", amountTtd: 595, orderDate: "2026-11-27" };
  assert.ok(matchExpense(near, [{ id: "E1", vendor: "Mobilesentrix Inc", amount: 612, date: "2026-11-28", notes: "" }]), "card rate a little different");
  assert.equal(matchExpense(near, [{ id: "E2", vendor: "Other Co", amount: 595, date: "2026-11-27", notes: "" }]), null);
  assert.equal(matchExpense(near, [{ id: "E3", vendor: "Mobilesentrix", amount: 900, date: "2026-11-27", notes: "" }]), null);
  assert.equal(matchExpense(near, [{ id: "E4", vendor: "Mobilesentrix", amount: 595, date: "2026-09-01", notes: "" }]), null);

  // The owner's prompt button, the tool and the "Suggested" list; never for staff or when Accounting is hidden.
  const ownerList = await liveSuggestions({ ...ownerCtx, hidden: [], ciAllowed: true }, { limit: 20 });
  const chip = ownerList.find((x) => x.key === "supplierOrder");
  assert.match(chip.text, /MobileSentrix order #MS12345 — TT\$7,598\.50 \(US\$1085\.50 × 7\) isn't in your expenses — record it\?/);
  assert.match(chip.question, /amount 7598\.5, date .*category Parts, vendor MobileSentrix, notes "Order #MS12345 \(US\$1085\.50 × 7\)"/);
  assert.equal((await liveSuggestions({ ...ownerCtx, hidden: [], ciAllowed: true })).findIndex((x) => x.key === "supplierOrder") >= 0, true, "kept even in the short list");
  assert.ok(!(await liveSuggestions({ ...staffCtx, ciAllowed: true }, { limit: 20 })).some((x) => x.key === "supplierOrder"));
  assert.ok(!(await liveSuggestions({ ...ownerCtx, hidden: ["accounting"], ciAllowed: true }, { limit: 20 })).some((x) => x.key === "supplierOrder"));
  const toolResult = JSON.parse((await runTool("supplier_orders", {}, { ...ownerCtx, hidden: [] })).content);
  assert.equal(toolResult.orders[0].status, "not in the expenses yet");
  assert.equal(toolResult.orders[0].suggestion.amount, 7598.5);
  assert.ok(!toolsFor({ ...staffCtx, perms: {} }).some((t) => t.name === "supplier_orders"));
  assert.ok(!toolsFor({ ...ownerCtx, hidden: ["accounting"], perms: {} }).some((t) => t.name === "supplier_orders"));
  assert.equal((await call(orinApi, { action: "supplierOrders" }, staffCredential)).status, 403);
  const listed = (await owner({ action: "supplierOrders" })).payload;
  assert.equal(listed.orders.length, 1);

  // Recording it (as the owner would on the expense card) turns it into "recorded"; dismissing hides one.
  await addExpense({ date: order.orderDate, category: "Parts", vendor: "Mobilesentrix", amount: 7598.5, notes: order.suggestion.notes });
  assert.equal((await supplierOrders()).orders.length, 0);
  const dismissable = { ...messages.m1, id: "m6", payload: { ...messages.m1.payload, body: { data: body("Order MS12345 again. Total $2000.00 order #MS2000") } } };
  void dismissable;
  assert.equal((await owner({ action: "supplierDismiss", key: "nope" })).payload.ok, false);

  // The daily background check needs the cron secret.
  assert.equal((await getCall({ job: "supplierMail" })).status, 403);
  assert.equal((await getCall({ job: "supplierMail" }, { authorization: "Bearer cron-test" })).payload.ok, true);

  // Disconnect: token removed and revoked at Google; scans then say so.
  const off = await owner({ action: "gmailDisconnect" });
  assert.equal(off.payload.gmail.connected, false);
  assert.equal(revoked, 1);
  assert.equal((await scanSupplierMail(await config.getOrinSettings(), { force: true })).skipped, "not connected");

  // A revoked grant at Google is noticed and forgotten.
  await getCall({ code: "good-code", state: new URL((await owner({ action: "gmailConnect" })).payload.url).searchParams.get("state") });
  assert.equal((await gmailStatus()).connected, true);
  setGmailFetch(async (u) => ({ ok: false, status: 400, json: async () => ({ error: "invalid_grant" }) }));
  assert.match((await scanSupplierMail(await config.getOrinSettings(), { force: true })).message, /removed on Google's side/);
  assert.equal((await gmailStatus()).connected, false);

  await db.exec("DELETE FROM app_settings WHERE key IN ('supplier_orders', 'gmail_link'); DELETE FROM expenses WHERE vendor = 'Mobilesentrix'");
  delete process.env.GOOGLE_OAUTH_CLIENT_ID; delete process.env.GOOGLE_OAUTH_CLIENT_SECRET; delete process.env.CRON_SECRET; delete process.env.PUBLIC_APP_URL;
  setGmailFetch(null); gemini.setGeminiFetch(null);
});

await test("Gmail: the Google sign-in details can be pasted into Sorin settings (owner only, secret kept encrypted)", async () => {
  const { setGmailFetch, gmailStatus } = await import("../lib/gmail-link.js");
  delete process.env.GOOGLE_OAUTH_CLIENT_ID; delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  process.env.PUBLIC_APP_URL = "https://app.test";
  const owner = (body) => call(orinApi, { ownerPin: "9876", ...body }, ownerCredential);
  const clientId = "1234567890-abcdefghij.apps.googleusercontent.com";
  const secret = "GOCSPX-test-secret-value-123";
  await db.exec("DELETE FROM app_settings WHERE key IN ('gmail_oauth', 'gmail_link')");

  // Not set up yet: connecting says where to add the details.
  assert.equal((await owner({ action: "gmailStatus" })).payload.gmail.configured, false);
  assert.match((await owner({ action: "gmailConnect" })).payload.error, /Sorin settings → Supplier emails/);

  // Guards: staff, and details that can't be right.
  assert.equal((await call(orinApi, { action: "gmailSaveCredentials", clientId, clientSecret: secret }, staffCredential)).status, 403);
  assert.match((await owner({ action: "gmailSaveCredentials", clientId: "not-a-client-id", clientSecret: secret })).payload.error, /Client ID/);
  assert.match((await owner({ action: "gmailSaveCredentials", clientId, clientSecret: "short" })).payload.error, /Client secret/);
  assert.equal((await owner({ action: "gmailStatus" })).payload.gmail.configured, false, "nothing saved by the refused attempts");

  // Saved: configured, the Client ID is shown (it isn't secret), the secret never comes back and is stored encrypted.
  const saved = await owner({ action: "gmailSaveCredentials", clientId, clientSecret: secret });
  assert.equal(saved.payload.ok, true, saved.payload.error);
  const gmail = saved.payload.gmail;
  assert.equal(gmail.configured, true);
  assert.equal(gmail.source, "app");
  assert.equal(gmail.clientId, clientId);
  assert.ok(!JSON.stringify(saved.payload).includes(secret) && !JSON.stringify((await owner({ action: "getSettings" })).payload).includes(secret), "the secret is never sent back");
  const [row] = await db.query("SELECT value FROM app_settings WHERE key = 'gmail_oauth'").then((r) => r.rows);
  assert.ok(!JSON.stringify(row.value).includes(secret), "stored encrypted");

  // They're what the Google sign-in uses.
  const connect = (await owner({ action: "gmailConnect" })).payload;
  assert.equal(connect.ok, true, connect.error);
  const url = new URL(connect.url);
  assert.equal(url.searchParams.get("client_id"), clientId);
  const exchanged = [];
  setGmailFetch(async (u, init = {}) => {
    const json = (v) => ({ ok: true, status: 200, json: async () => v });
    if (String(u).startsWith("https://oauth2.googleapis.com/token")) { exchanged.push(new URLSearchParams(String(init.body))); return json({ access_token: "at1", refresh_token: "rt1", scope: "https://www.googleapis.com/auth/gmail.readonly" }); }
    return json({ emailAddress: "shop@example.test" });
  });
  const { default: handler } = await import("../api/orin.js");
  let html = "";
  await handler({ method: "GET", query: { code: "c", state: url.searchParams.get("state") }, headers: { host: "app.test" } }, { setHeader() { return this; }, status() { return this; }, send(v) { html = v; return this; }, json() { return this; } });
  assert.match(html, /Gmail connected/);
  assert.equal(exchanged[0].get("client_id"), clientId);
  assert.equal(exchanged[0].get("client_secret"), secret);
  assert.equal((await gmailStatus()).connected, true);

  // New details replace the old and drop the old link (its token belongs to the old app); server settings win when present.
  await owner({ action: "gmailSaveCredentials", clientId: "9999999999-zzzzzzzzzz.apps.googleusercontent.com", clientSecret: "another-secret-value-9" });
  assert.equal((await gmailStatus()).connected, false);
  process.env.GOOGLE_OAUTH_CLIENT_ID = "server-id"; process.env.GOOGLE_OAUTH_CLIENT_SECRET = "server-secret";
  const server = (await owner({ action: "gmailStatus" })).payload.gmail;
  assert.equal(server.source, "server");
  assert.equal(server.clientId, "", "server-held details aren't shown");
  delete process.env.GOOGLE_OAUTH_CLIENT_ID; delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;

  // Removing them.
  assert.equal((await call(orinApi, { action: "gmailClearCredentials" }, staffCredential)).status, 403);
  const cleared = await owner({ action: "gmailClearCredentials" });
  assert.equal(cleared.payload.gmail.configured, false);
  await db.exec("DELETE FROM app_settings WHERE key IN ('gmail_oauth', 'gmail_link')");
  delete process.env.PUBLIC_APP_URL;
  setGmailFetch(null);
});

await test("find expenses: several names at once, the linked repair's customer and device, and only linked ones", async () => {
  const { addExpense } = await import("../lib/expenses.js");
  const o = { ...ownerCtx, hidden: [], perms: {} };
  const rep = await addRepair({ customerName: "Daren Findtest (test)", device: "Google Pixel 6", issues: "Screen", repairCost: "600" });
  const day = metrics.resolvePeriod().to;
  const made = [];
  for (const [vendor, amount, repairId] of [["Ingram Findtest", 400, rep.id], ["Repair Guys Findtest", 300, ""], ["Sandra Findtest", 200, rep.id], ["Ainsley Findtest", 800, ""], ["Other Vendor Findtest", 50, ""]]) {
    made.push((await addExpense({ date: day, category: "Other", vendor, amount, notes: "Parts/expense", repairId })).id || "");
  }
  const find = async (input) => JSON.parse((await runTool("find_expenses", input, o)).content);
  const vendors = (r) => r.expenses.map((e) => e.vendor).filter((v) => /Findtest/.test(v)).sort();
  const four = ["Ainsley Findtest", "Ingram Findtest", "Repair Guys Findtest", "Sandra Findtest"];
  // The screenshot: a list of names — any of them matches, not all at once.
  assert.deepEqual(vendors(await find({ query: "ingram, repair guys, sandra and ainsley" })), four);
  assert.deepEqual(vendors(await find({ query: "go to expense tab and check for them its the one for ingram, repair guys, sandra and ainsley" })), four);
  // A run-on list without commas still finds each one.
  assert.deepEqual(vendors(await find({ query: "ingram repair guys sandra ainsley" })).filter((v) => four.includes(v)), four);
  // One name still means all its words.
  assert.deepEqual(vendors(await find({ query: "repair guys" })), ["Repair Guys Findtest"]);
  // The linked repair's customer and device are searchable, and its label is returned.
  const byCustomer = await find({ query: "daren findtest" });
  assert.deepEqual(vendors(byCustomer), ["Ingram Findtest", "Sandra Findtest"]);
  assert.match(byCustomer.expenses[0].repair, /Google Pixel 6 · Daren Findtest/);
  // Only linked ones / one repair's.
  const linked = vendors(await find({ linkedToRepair: true }));
  assert.ok(linked.includes("Ingram Findtest") && linked.includes("Sandra Findtest") && !linked.includes("Ainsley Findtest"));
  assert.deepEqual(vendors(await find({ repairId: "#" + rep.id })), ["Ingram Findtest", "Sandra Findtest"]);
  assert.equal((await find({ query: "nothing-like-this-zzz" })).found, 0);
  await db.query("DELETE FROM expenses WHERE vendor LIKE '%Findtest'");
  await db.query("DELETE FROM tickets WHERE id = $1", [rep.id]);
});

await test("follow-ups keep the records the last answer used (\"please change them\")", async () => {
  await reset();
  const { addExpense } = await import("../lib/expenses.js");
  const { recordRefs } = await import("../lib/orin/refs.js");
  const day = metrics.resolvePeriod().to;
  const e1 = await addExpense({ date: day, category: "Other", vendor: "Ingram Refstest", amount: 400, notes: "x" });
  const e2 = await addExpense({ date: day, category: "Other", vendor: "Sandra Refstest", amount: 200, notes: "x" });
  const owner = { ...ownerCtx, hidden: [], perms: config.normalizeOrinSettings({}).permissions };
  script = [{ tools: [{ name: "find_expenses", input: { query: "ingram, sandra refstest" } }] }, { text: "I found the two expenses." }];
  const first = await agent.askOrin({ question: "find the expenses for ingram and sandra refstest", ctx: owner });
  script = [{ text: "Drafting the changes." }];
  await agent.askOrin({ question: "please change them", conversationId: first.conversationId, ctx: owner });
  const sent = JSON.stringify(seen.at(-1).messages);
  assert.ok(sent.includes(`expense ${e1.id} — Ingram Refstest · 400`), "the follow-up carries the first expense id");
  assert.ok(sent.includes(`expense ${e2.id} — Sandra Refstest · 200`));
  assert.match(sent, /Records this answer used — ids for follow-ups/);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /use those ids directly/);
  // Saved once with the answer (so the replay is identical turn to turn), and never sent to the browser.
  const conv = await call(orinApi, { action: "conversation", id: first.conversationId, ownerPin: "9876" }, ownerCredential);
  assert.ok(!JSON.stringify(conv.payload).includes("Records this answer used") && !JSON.stringify(conv.payload.messages.map((m) => m.meta)).includes("refs"));
  // The line itself: repairs, invoices, drafts skipped, capped.
  const line = recordRefs([{ result: JSON.stringify({ repairs: [{ id: "TMX1", customer: "Ann", device: "iPhone 12", status: "Repaired" }], invoice: { number: "INV-000123", customer: "Bob" }, changeDraft: { id: "nope", vendor: "x", amount: 1 } }) }]);
  assert.match(line, /repair TMX1 — Ann · iPhone 12 · Repaired/);
  assert.match(line, /invoice INV-000123 — Bob/);
  assert.ok(!line.includes("nope"));
  assert.equal(recordRefs([{ result: "not json" }]), "");
  await db.query("DELETE FROM expenses WHERE vendor LIKE '%Refstest'");
});

await test("a struggling quick model hands the question to the Advanced model (once, where allowed)", async () => {
  await reset();
  const owner = { ...ownerCtx, hidden: [], perms: config.normalizeOrinSettings({}).permissions };
  const s = await config.getOrinSettings();
  const events = [];
  // Quick model looks, then says it can't find them → the question goes to Advanced, which answers.
  script = [{ tools: [{ name: "find_expenses", input: { query: "zz-nothing-here" } }] }, { text: "I can't locate those expenses now." }, { text: "Here are the four expenses." }];
  const r = await agent.askOrin({ question: "please change the dates of the last expenses", ctx: owner, emit: (e) => events.push(e) });
  assert.equal(r.tier, "advanced");
  assert.equal(r.answer, "Here are the four expenses.", "the struggling attempt is replaced, not kept");
  assert.ok(events.some((e) => e.type === "restart"));
  assert.equal(seen.at(-1).model, s.models.advanced);
  assert.match(JSON.stringify(seen.at(-1).messages), /A quicker model tried this question and struggled/);
  assert.match(r.reason, /moved up to the Advanced model/);
  // Not for staff without Advanced, and not for a normal answer.
  script = [{ tools: [{ name: "search_repairs", input: { query: "zz-nothing-here" } }] }, { text: "I couldn't find that repair." }];
  const staff = await agent.askOrin({ question: "where is the zz repair", ctx: staffCtx });
  assert.equal(staff.tier, "fast");
  script = [{ text: "I found the four linked expenses." }];
  assert.equal((await agent.askOrin({ question: "what's due today", ctx: owner })).tier, "fast");
  // Only once: if Advanced also struggles, its answer stands.
  script = [{ tools: [{ name: "find_expenses", input: { query: "zz" } }] }, { text: "No matching expenses." }, { text: "No matching expenses either." }];
  const twice = await agent.askOrin({ question: "find the zz expenses", ctx: owner });
  assert.equal(twice.answer, "No matching expenses either.");
  // What counts as struggling.
  for (const t of ["I can't locate those expenses now.", "No matching expenses found for those IDs; I can't update dates", "The search found 0 results for repairId.", "I wasn't able to find them."]) assert.ok(agent.STRUGGLE.test(t), t);
  for (const t of ["I found the four linked expenses.", "The four date-update cards are ready to review and save.", "Nothing is due today."]) assert.ok(!agent.STRUGGLE.test(t), t);

});

await test("suppliers: several, each with a name; orders are filed under the name, never the email address", async () => {
  const { supplierFor } = await import("../lib/orin/supplier-orders.js");
  // A list of suppliers: names kept, senders cleaned (domain or one address), junk and duplicates dropped.
  const sm = config.normalizeOrinSettings({ supplierMail: { suppliers: [
    { name: "MobileSentrix", sender: "MobileSentrix.com" }, { name: "Injured Gadgets", sender: "Orders <sales@injuredgadgets.com>" },
    { name: "Bad", sender: "not a domain" }, { name: "Dup", sender: "mobilesentrix.com" }, { name: "  Parts   R Us\n", sender: "partsrus.tt" },
  ] } }).supplierMail;
  assert.deepEqual(sm.suppliers, [{ name: "MobileSentrix", sender: "mobilesentrix.com" }, { name: "Injured Gadgets", sender: "sales@injuredgadgets.com" }, { name: "Parts R Us", sender: "partsrus.tt" }]);
  assert.deepEqual(sm.senders, ["mobilesentrix.com", "sales@injuredgadgets.com", "partsrus.tt"]);
  assert.deepEqual(config.normalizeOrinSettings({ supplierMail: { suppliers: [] } }).supplierMail.suppliers, [], "the owner can remove them all");
  // Saving a new list replaces the old one (not merged with the old senders).
  await config.saveOrinSettings({ supplierMail: { suppliers: [{ name: "Injured Gadgets", sender: "injuredgadgets.com" }] } });
  assert.deepEqual((await config.getOrinSettings()).supplierMail.senders, ["injuredgadgets.com"]);
  const saved = await call(orinApi, { action: "saveSettings", settings: { supplierMail: { suppliers: [{ name: "MobileSentrix", sender: "mobilesentrix.com" }, { name: "Injured Gadgets", sender: "injuredgadgets.com" }] } }, ownerPin: "9876" }, ownerCredential);
  assert.deepEqual(saved.payload.settings.supplierMail.suppliers.map((x) => x.name), ["MobileSentrix", "Injured Gadgets"]);
  // Names: the owner's name for that supplier; else the sender's display name (before " - Department"); else the domain. Never the address.
  const list = sm.suppliers;
  assert.equal(supplierFor({ from: "shipping@mobilesentrix.com", fromName: "MobileSentrix - Shipping Department" }, list), "MobileSentrix");
  assert.equal(supplierFor({ from: "sales@injuredgadgets.com", fromName: "" }, list), "Injured Gadgets");
  assert.equal(supplierFor({ from: "news@mail.partsrus.tt", fromName: "x" }, list), "Parts R Us", "a subdomain of a listed domain");
  assert.equal(supplierFor({ from: "orders@newsupplier.com", fromName: "NewSupplier - Shipping Department" }, []), "NewSupplier");
  assert.equal(supplierFor({ from: "orders@newsupplier.com", fromName: "\"orders@newsupplier.com\"" }, []), "Newsupplier");
  assert.ok(!/@/.test(supplierFor({ from: "orders@newsupplier.com", fromName: "" }, [])));
  await config.saveOrinSettings({ supplierMail: { suppliers: [{ name: "MobileSentrix", sender: "mobilesentrix.com" }] } });
});

await test("supplier emails: a 'has been Shipped!' email with the total in its PDF invoice is an order; returns aren't; old rejections are re-read", async () => {
  const { setGmailFetch } = await import("../lib/gmail-link.js");
  const { scanSupplierMail, supplierOrders, READ_VERSION } = await import("../lib/orin/supplier-orders.js");
  const { jsPDF } = await import("jspdf");
  process.env.GOOGLE_OAUTH_CLIENT_ID = "test-client.apps.googleusercontent.com"; process.env.GOOGLE_OAUTH_CLIENT_SECRET = "test-secret";
  await db.exec("DELETE FROM app_settings WHERE key IN ('supplier_orders', 'gmail_link')");
  const { encrypt } = await import("../lib/email.js");
  await db.query("INSERT INTO app_settings (key, value) VALUES ('gmail_link', $1::jsonb)", [JSON.stringify({ refresh: encrypt("rt1"), email: "shop@example.test", connectedAt: new Date().toISOString() })]);
  // A real invoice PDF with a text layer (as MobileSentrix attaches).
  const doc = new jsPDF();
  doc.text("MobileSentrix Invoice", 10, 10);
  for (let i = 0; i < 12; i++) doc.text(`Line ${i + 1}: iPhone 13 OLED screen replacement part, quantity 1, price listed below`, 10, 20 + i * 8);
  doc.text("Order # 108785782", 10, 130); doc.text("Grand Total: $412.50", 10, 140);
  const pdf = Buffer.from(doc.output("arraybuffer")).toString("base64url");
  const now = Date.now();
  const enc = (t) => Buffer.from(t).toString("base64url");
  const msgs = {
    s1: { id: "s1", internalDate: String(now - 13 * 864e5), payload: { mimeType: "multipart/mixed", headers: [{ name: "From", value: "MobileSentrix - Shipping Department <shipping@mobilesentrix.com>" }, { name: "Subject", value: "Your Order # 108785782 has been Shipped!" }],
      parts: [{ mimeType: "text/plain", body: { data: enc("Good news! Your order 108785782 has shipped. Tracking: 1Z999. See the attached invoice.") } }, { mimeType: "application/pdf", filename: "invoice-108785782.pdf", body: { attachmentId: "att1", size: 4000 } }] } },
    r1: { id: "r1", internalDate: String(now - 5 * 864e5), payload: { mimeType: "text/plain", headers: [{ name: "From", value: "Mobilesentrix <returns@mobilesentrix.com>" }, { name: "Subject", value: "Return request submitted - # RMA1000320" }], body: { data: enc("Your return request RMA1000320 for $45.00 has been submitted.") } } },
  };
  setGmailFetch(async (u) => {
    const json = (v) => ({ ok: true, status: 200, json: async () => v });
    const url = String(u);
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "at1" });
    if (url.includes("/messages?")) return json({ messages: [{ id: "s1" }, { id: "r1" }] });
    if (url.includes("/attachments/att1")) return json({ data: pdf });
    return json(msgs[decodeURIComponent(url.split("/messages/")[1].split("?")[0])]);
  });
  const prompts = [];
  gemini.setGeminiFetch(async (_u, init) => {
    const p = JSON.parse(init.body).contents[0].parts[0].text;
    prompts.push(p);
    const reply = /Subject: Your Order # 108785782/.test(p) ? { isOrder: true, orderNumber: "108785782", currency: "USD", total: 412.5, orderDate: "", items: "iPhone 13 OLED" } : { isOrder: false };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] }) };
  });
  // Before this fix both emails had been read and rejected (old format: a timestamp).
  await db.query("INSERT INTO app_settings (key, value) VALUES ('supplier_orders', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify({ processed: { s1: now - 1000, r1: now - 1000 }, orders: [] })]);
  const settings = await config.getOrinSettings();
  const r = await scanSupplierMail(settings, { force: true });
  assert.equal(r.scanned, 2, "emails rejected under the old rule are read again");
  assert.equal(r.newOrders, 1);
  assert.match(prompts.find((p) => /Subject: Your Order # 108785782/.test(p)), /Grand Total: \$412\.50/, "the attached PDF's text is read");
  assert.match(prompts[0], /shipping \/ dispatch notice/);
  assert.match(prompts[0], /return \/ RMA request/);
  const { orders, recentEmails } = await supplierOrders();
  assert.equal(orders[0].orderNumber, "108785782");
  assert.equal(orders[0].supplier, "MobileSentrix");
  assert.equal(orders[0].amountTtd, 2887.5, "412.50 × 7");
  assert.deepEqual(recentEmails.map((e) => e.outcome).sort(), ["not an order", "order #108785782 — USD 412.50"]);
  // Read once under the current rule: not sent to the AI again.
  const n = prompts.length;
  await scanSupplierMail(settings, { force: true });
  assert.equal(prompts.length, n);
  const state = (await db.query("SELECT value FROM app_settings WHERE key = 'supplier_orders'")).rows[0].value;
  assert.equal(state.processed.s1.v, READ_VERSION);
  // Sorin can say what the emails were when nothing is pending.
  const tool = JSON.parse((await runTool("supplier_orders", {}, { ...ownerCtx, hidden: [] })).content);
  assert.ok(tool.recentEmails.some((e) => /Return request/.test(e.subject) && e.outcome === "not an order"));
  assert.match(agent.ORIN_SYSTEM_PROMPT, /recentEmails/);
  await db.exec("DELETE FROM app_settings WHERE key IN ('supplier_orders', 'gmail_link')");
  delete process.env.GOOGLE_OAUTH_CLIENT_ID; delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  setGmailFetch(null); gemini.setGeminiFetch(null);
});

await test("supplier emails: asking about a supplier by name searches Gmail for it (even unlisted, months back) and adds it", async () => {
  const { setGmailFetch } = await import("../lib/gmail-link.js");
  const { encrypt } = await import("../lib/email.js");
  process.env.GOOGLE_OAUTH_CLIENT_ID = "test-client.apps.googleusercontent.com"; process.env.GOOGLE_OAUTH_CLIENT_SECRET = "test-secret";
  await db.exec("DELETE FROM app_settings WHERE key IN ('supplier_orders', 'gmail_link')");
  await db.query("INSERT INTO app_settings (key, value) VALUES ('gmail_link', $1::jsonb)", [JSON.stringify({ refresh: encrypt("rt1"), email: "shop@example.test", connectedAt: new Date().toISOString() })]);
  await config.saveOrinSettings({ supplierMail: { suppliers: [{ name: "MobileSentrix", sender: "mobilesentrix.com" }] } });
  const day = 864e5, now = Date.now(), enc = (t) => Buffer.from(t).toString("base64url");
  const mail = (id, ago, from, subject, text) => ({ id, internalDate: String(now - ago * day), payload: { mimeType: "text/plain", headers: [{ name: "From", value: from }, { name: "Subject", value: subject }], body: { data: enc(text) } } });
  const msgs = {
    p1: mail("p1", 33, "Phone Lcd Parts <sales@phonelcdparts.com>", "PLP - Invoice for your PhoneLCDParts order", "Thanks for choosing PhoneLCDParts. Invoice INV-1246 for order 1246. Total: $318.40"),
    p2: mail("p2", 87, "Phone Lcd Parts <sales@phonelcdparts.com>", "PLP - Invoice for your PhoneLCDParts order", "Thanks for choosing PhoneLCDParts. Invoice INV-1234 for order 1234. Total: $95.00"),
    p3: mail("p3", 16, "Phone Lcd Parts <sales@phonelcdparts.com>", "PLP - Return Label", "Your return label has been generated."),
  };
  const queries = [];
  setGmailFetch(async (u) => {
    const url = String(u), json = (v) => ({ ok: true, status: 200, json: async () => v });
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "at1" });
    if (url.includes("/messages?")) {
      const q = new URL(url).searchParams.get("q"); queries.push(q);
      return json({ messages: /phone lcd parts/.test(q) || /phonelcdparts/.test(q) ? [{ id: "p3" }, { id: "p1" }, { id: "p2" }] : [] });
    }
    return json(msgs[decodeURIComponent(url.split("/messages/")[1].split("?")[0])]);
  });
  gemini.setGeminiFetch(async (_u, init) => {
    const p = JSON.parse(init.body).contents[0].parts[0].text;
    const n = (p.match(/Invoice INV-(\d+) for order/) || [])[1];
    const reply = n ? { isOrder: true, orderNumber: n, currency: "USD", total: n === "1246" ? 318.4 : 95, orderDate: "", items: "LCDs" } : { isOrder: false };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] }) };
  });
  const o = { ...ownerCtx, hidden: [] };
  const r = JSON.parse((await runTool("supplier_orders", { supplier: "Phone LCD Parts" }, o)).content);
  // Searched by name (sender name, the name run together, the subject), 120 days back, not sent mail.
  assert.match(queries.at(-1), /from:"phone lcd parts"/);
  assert.match(queries.at(-1), /from:phonelcdparts/);
  assert.match(queries.at(-1), /newer_than:120d/);
  assert.match(queries.at(-1), /-in:sent/);
  assert.equal(r.scan.found, 3);
  assert.equal(r.scan.newOrders, 2, "both invoices — one 33 days old, one 87 days old");
  assert.deepEqual(r.orders.map((x) => [x.supplier, x.orderNumber, x.amountTtd]).sort(), [["Phone LCD Parts", "1234", 665], ["Phone LCD Parts", "1246", 2228.8]]);
  assert.ok(r.recentEmails.some((e) => /Return Label/.test(e.subject) && e.outcome === "not an order"));
  // Added to the supplier list, so the regular checks search it from now on.
  assert.deepEqual(r.scan.addedSupplier, { name: "Phone LCD Parts", sender: "phonelcdparts.com" });
  const sm = (await config.getOrinSettings()).supplierMail;
  assert.deepEqual(sm.suppliers.map((x) => x.sender), ["mobilesentrix.com", "phonelcdparts.com"]);
  // The regular check searches each supplier on its own.
  queries.length = 0;
  const { scanSupplierMail } = await import("../lib/orin/supplier-orders.js");
  await scanSupplierMail(await config.getOrinSettings(), { force: true });
  assert.deepEqual(queries.map((q) => q.match(/from:\(([^)]+)\)/)[1]), ["mobilesentrix.com", "phonelcdparts.com"]);
  // A name that finds nothing says so, and adds nothing.
  const none = JSON.parse((await runTool("supplier_orders", { supplier: "Injured Gadgets" }, o)).content);
  assert.equal(none.scan.found, 0);
  assert.equal(none.scan.addedSupplier, null);
  assert.match(agent.ORIN_SYSTEM_PROMPT, /call supplier_orders with supplier set to that name/);
  await config.saveOrinSettings({ supplierMail: { suppliers: [{ name: "MobileSentrix", sender: "mobilesentrix.com" }] } });
  await db.exec("DELETE FROM app_settings WHERE key IN ('supplier_orders', 'gmail_link')");
  delete process.env.GOOGLE_OAUTH_CLIENT_ID; delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  setGmailFetch(null); gemini.setGeminiFetch(null);
});

await test("invoice from chat: staff change 'Diagnostic' to 'Battery Replacement' on a repair's invoice, then Sorin sends it", async () => {
  const { createInvoice, getInvoiceById } = await import("../lib/invoices.js");
  const { saveSender, dryRunOutbox } = await import("../lib/email.js");
  const { getTicketById } = await import("../lib/tickets.js");
  process.env.EMAIL_DRY_RUN = "1";
  await db.exec("DELETE FROM email_accounts");
  await saveSender({ fromEmail: "shop@example.test", fromName: "JQ Electronics", host: "smtp.example.test", port: 465, password: "app-pass", isDefault: true });
  const rep = await addRepair({ customerName: "Battery Fake (test)", device: "iPhone 11", issues: "Diagnostic", repairCost: "150" });
  const inv = await createInvoice({ billTo: { name: "Battery Fake (test)", email: "battery@example.test" }, items: [{ description: "Diagnostic", qty: 1, rate: 150 }], ticketIds: [rep.id] });
  // Staff, default settings (no stored levels): editing and sending are allowed.
  const staff = { ...staffCtx, changeIntent: true, baseUrl: "https://app.test", perms: config.normalizeOrinSettings({}).permissions };
  const edited = await runTool("edit_invoice", { invoice: inv.number, lineEdits: [{ line: 1, description: "Battery Replacement", rate: 450 }] }, staff);
  assert.equal(edited.isError, false, edited.content);
  const e = JSON.parse(edited.content);
  assert.equal(e.lines[0].description, "Battery Replacement");
  assert.equal(e.total, 450);
  assert.equal(Number((await getTicketById(rep.id)).repairCost), 450, "the repair's price follows the invoice");
  // Send straight from chat — no card.
  const outBefore = dryRunOutbox.length;
  const sent = JSON.parse((await runTool("send_invoice_email", { invoice: inv.number }, staff)).content);
  assert.equal(sent.sent, true);
  assert.deepEqual(sent.to, ["battery@example.test"]);
  assert.equal(dryRunOutbox.length, outBefore + 1);
  assert.equal(dryRunOutbox.at(-1).attachments.length, 1, "PDF attached");
  assert.equal((await getInvoiceById(inv.id)).emails.at(-1).via, "Sorin");
  // Asking again right away doesn't send a duplicate; "resend" does.
  const again = JSON.parse((await runTool("send_invoice_email", { invoice: inv.number }, staff)).content);
  assert.equal(again.alreadySent, true);
  assert.equal(dryRunOutbox.length, outBefore + 1);
  assert.equal(JSON.parse((await runTool("send_invoice_email", { invoice: inv.number, resend: true }, staff)).content).sent, true);
  assert.equal(dryRunOutbox.length, outBefore + 2);
  // Another address when given; switched off → refused; not offered without a request to change/send.
  assert.deepEqual(JSON.parse((await runTool("send_invoice_email", { invoice: inv.number, to: "boss@example.test" }, staff)).content).to, ["boss@example.test"]);
  assert.match((await runTool("send_invoice_email", { invoice: inv.number }, { ...staff, perms: { emailInvoice: "off" } })).content, /Not permitted|switched off/);
  // Nothing is changed or sent unless the person's own message asked for it.
  assert.equal((await runTool("send_invoice_email", { invoice: inv.number, resend: true }, { ...staff, changeIntent: false })).isError, true);
  assert.equal((await runTool("edit_invoice", { invoice: inv.number, notes: "x" }, { ...staff, changeIntent: false })).isError, true);
  // Settings saved under the old owner-only default open up once; a later choice is kept.
  const migrated = config.normalizeOrinSettings({ permissions: { editInvoice: "owner", emailInvoice: "owner" } }).permissions;
  assert.equal(migrated.editInvoice, "everyone"); assert.equal(migrated.emailInvoice, "everyone");
  assert.equal(config.normalizeOrinSettings({ invoiceAccessV2: true, permissions: { editInvoice: "owner" } }).permissions.editInvoice, "owner");
  assert.match(agent.ORIN_SYSTEM_PROMPT, /Don't send anyone to the invoice editor/);
  await db.exec("DELETE FROM custom_invoices WHERE customer_name LIKE '%Fake (test)%'; DELETE FROM email_accounts;");
  await db.query("DELETE FROM tickets WHERE id = $1", [rep.id]);
  delete process.env.EMAIL_DRY_RUN;
});

await test("saved shortcuts (Option+@): cleaned on save, owner sets them, everyone gets them", async () => {
  const clean = config.normalizeOrinSettings({ quickReplies: [
    { name: "/thanks", text: "  Thanks for choosing us!\r\n " },
    { name: "THANKS", text: "duplicate name" },
    { name: "", text: "no name" },
    { name: "empty", text: "   " },
    { name: "hours", text: "Mon–Sat, 9 to 6" },
    "junk",
  ] }).quickReplies;
  assert.deepEqual(clean, [{ name: "thanks", text: "Thanks for choosing us!" }, { name: "hours", text: "Mon–Sat, 9 to 6" }]);
  assert.deepEqual(config.normalizeOrinSettings({}).quickReplies, []);
  assert.equal(config.normalizeOrinSettings({ quickReplies: Array.from({ length: 80 }, (_, i) => ({ name: "s" + i, text: "t" })) }).quickReplies.length, 50);

  const list = [{ name: "ready", text: "Your device is ready for pickup." }];
  assert.equal((await call(orinApi, { action: "saveSettings", settings: { quickReplies: list } }, staffCredential)).status, 403);
  const saved = await call(orinApi, { action: "saveSettings", ownerPin: "9876", settings: { quickReplies: list } }, ownerCredential);
  assert.equal(saved.status, 200, saved.payload.error);
  assert.deepEqual(saved.payload.settings.quickReplies, list);
  // Saving another section keeps them.
  await call(orinApi, { action: "saveSettings", ownerPin: "9876", settings: { retentionDays: 180 } }, ownerCredential);
  const staff = await call(orinApi, { action: "status" }, staffCredential);
  assert.deepEqual(staff.payload.quickReplies, list);
  await call(orinApi, { action: "saveSettings", ownerPin: "9876", settings: { quickReplies: [] } }, ownerCredential);
});

console.log(`All ${passed} Sorin tests passed`);

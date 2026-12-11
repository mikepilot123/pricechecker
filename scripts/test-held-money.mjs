// Accounting → Custom orders and Staff cash (lib/held-money.js) against
// PGlite: money set aside for custom orders and what's free to spend, cash given
// to staff and the change to collect back, and how both show in the Bank
// account summary and the cash count.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "0000";

const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));
const { default: handler } = await import("../api/intake.js");
const { shopToday } = await import("../lib/cash-counts.js");

async function api(body) {
  let result;
  const response = { setHeader() {}, status() { return this; }, json(value) { result = value; return this; } };
  await handler({ method: "POST", headers: {}, body: JSON.stringify({ pin: "0000", ...body }) }, response);
  return result;
}
async function ok(body) {
  const result = await api(body);
  assert.equal(result.ok, true, result.error);
  return result;
}
async function fails(body, pattern) {
  const result = await api(body);
  assert.equal(result.ok, false, `${body.action} should have been refused`);
  assert.match(result.error, pattern);
}
const summary = async () => (await ok({ action: "bankAccountSummary" })).summary;

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }

const today = shopToday();
await ok({ action: "addBankTransaction", kind: "deposit", accountType: "cash", amount: 1000, category: "Float" });
await ok({ action: "addBankTransaction", kind: "deposit", accountType: "bank", amount: 5000, category: "Opening" });

let order;
const orderMoney = async () => (await ok({ action: "listCustomOrders" })).money;

await test("a custom order sets money aside without touching Cash on hand or the bank", async () => {
  // Older clients still send accountType / recordPayment: they're ignored.
  order = (await ok({ action: "addCustomOrder", requestId: "o1", customer: "Anita Singh", item: "MacBook Air A2337 screen", amount: 1800, accountType: "cash", recordPayment: true })).order;
  assert.equal(order.held, 1800);
  assert.equal(order.recordedPayment, false);
  const s = await summary();
  assert.equal(s.cash.balance, 1000, "Cash on hand is unchanged");
  assert.equal(s.balance, 5000, "the bank is unchanged");
  assert.equal(s.held.allocated, 1800);
  assert.equal(s.held.openOrders, 1);
  const m = await orderMoney();
  assert.equal(m.available, 6000);
  assert.equal(m.allocated, 1800);
  assert.equal(m.canSpend, 4200, "cash + bank less what's set aside");
  // Saving the same form twice (a retry) records it once.
  await ok({ action: "addCustomOrder", requestId: "o1", customer: "Anita Singh", item: "MacBook Air A2337 screen", amount: 1800 });
  const list = await ok({ action: "listCustomOrders" });
  assert.equal(list.orders.length, 1);
  assert.equal(list.totals.open, 1);
  assert.equal(list.totals.collected, 1800);
});

await test("a supplier payment is tracked on the order, and not logged anywhere else unless asked", async () => {
  order = (await ok({ action: "payCustomOrderSupplier", id: order.id, requestId: "p1", amount: 1250, vendor: "Laptop Parts Ltd" })).order;
  assert.equal(order.spent, 1250);
  assert.equal(order.held, 550);
  assert.equal(order.payments.length, 1);
  await ok({ action: "payCustomOrderSupplier", id: order.id, requestId: "p1", amount: 1250, vendor: "Laptop Parts Ltd" });
  assert.equal((await ok({ action: "listCustomOrders" })).orders[0].spent, 1250, "a retry counts once");
  assert.equal((await summary()).cash.balance, 1000);
  const { expenses } = await ok({ action: "listExpenses" });
  assert.ok(!expenses.some((e) => e.vendor === "Laptop Parts Ltd"), "not an expense");
  assert.equal((await orderMoney()).canSpend, 5450);
});

await test("a supplier payment can also be logged under Expenses, from cash or the bank", async () => {
  order = (await ok({ action: "payCustomOrderSupplier", id: order.id, requestId: "p2", amount: 100, vendor: "Courier", recordAs: "cash" })).order;
  order = (await ok({ action: "payCustomOrderSupplier", id: order.id, requestId: "p3", amount: 50, vendor: "Online store", recordAs: "bank" })).order;
  assert.equal(order.spent, 1400);
  assert.equal(order.held, 400);
  assert.equal(order.payments.length, 3);
  assert.equal(order.expenses.length, 2);
  const s = await summary();
  assert.equal(s.cash.balance, 900);
  assert.equal(s.balance, 4950);
  const { expenses } = await ok({ action: "listExpenses" });
  const courier = expenses.find((e) => e.vendor === "Courier");
  assert.equal(courier.category, "Parts");
  assert.match(courier.notes, /Custom order for Anita Singh/);
  // What's free is the same either way: the money was already set aside.
  assert.equal((await orderMoney()).canSpend, 900 + 4950 - 400);
});

await test("refunds come off what's set aside, and entries can be removed", async () => {
  await fails({ action: "refundCustomOrder", id: order.id, amount: 401 }, /Only \$400\.00 is still set aside/);
  order = (await ok({ action: "refundCustomOrder", id: order.id, requestId: "r1", amount: 50 })).order;
  await ok({ action: "refundCustomOrder", id: order.id, requestId: "r1", amount: 50 });
  order = (await ok({ action: "listCustomOrders" })).orders[0];
  assert.equal(order.refunded, 50, "a retried refund counts once");
  assert.equal(order.held, 350);
  assert.equal((await summary()).cash.balance, 900, "a refund doesn't touch Cash on hand");
  order = (await ok({ action: "removeCustomOrderEntry", id: order.id, entryId: "p1" })).order;
  assert.equal(order.held, 1600);
  const logged = order.payments.find((p) => p.kind === "expense");
  await fails({ action: "removeCustomOrderEntry", id: order.id, entryId: logged.id }, /under Expenses/);
  order = (await ok({ action: "removeCustomOrderEntry", id: order.id, entryId: "r1" })).order;
  assert.equal(order.held, 1650);
  order = (await ok({ action: "refundCustomOrder", id: order.id, requestId: "r2", amount: 50 })).order;
  assert.equal(order.held, 1600);
});

await test("closing the order frees what's left; reopening sets it aside again", async () => {
  order = (await ok({ action: "closeCustomOrder", id: order.id })).order;
  assert.equal(order.status, "closed");
  assert.equal(order.held, 0);
  assert.equal(order.released, 1600);
  assert.equal((await summary()).held.allocated, 0);
  await fails({ action: "payCustomOrderSupplier", id: order.id, amount: 10, vendor: "X" }, /closed/);
  order = (await ok({ action: "reopenCustomOrder", id: order.id })).order;
  assert.equal(order.held, 1600);
});

await test("editing and deleting an order changes only what's set aside", async () => {
  order = (await ok({ action: "updateCustomOrder", id: order.id, amount: 2000 })).order;
  assert.equal(order.held, 1800);
  await ok({ action: "deleteCustomOrder", id: order.id });
  const s = await summary();
  assert.equal(s.held.allocated, 0);
  assert.equal(s.cash.balance, 900, "expenses already logged stay");
});

await test("an older order that added its payment to Cash on hand keeps it in step", async () => {
  const tx = (await ok({ action: "addBankTransaction", kind: "deposit", accountType: "cash", amount: 300, category: "Old — Custom order payment" })).transaction;
  await db.exec(`INSERT INTO custom_orders (id, customer, item, account_type, amount, deposit_tx_id) VALUES ('CO_old', 'Old', 'Part', 'cash', 300, '${tx.id}')`);
  assert.equal((await summary()).cash.balance, 1200);
  const old = (await ok({ action: "updateCustomOrder", id: "CO_old", amount: 400 })).order;
  assert.equal(old.recordedPayment, true);
  assert.equal((await summary()).cash.balance, 1300);
  await ok({ action: "deleteCustomOrder", id: "CO_old" });
  assert.equal((await summary()).cash.balance, 900);
});

let advance;
await test("cash given to staff is change to collect, and out of the drawer", async () => {
  await ok({ action: "addBankTransaction", kind: "deposit", accountType: "cash", amount: 1100, category: "Top up" }); // cash 2000
  advance = (await ok({ action: "addCashAdvance", requestId: "a1", person: "Marcus", amount: 500, purpose: "Parts run" })).advance;
  assert.equal(advance.outstanding, 500);
  assert.equal(advance.status, "open");
  const s = await summary();
  assert.equal(s.cash.balance, 2000, "handing it over doesn't change Cash on hand: it's still the shop's");
  assert.equal(s.held.withStaff, 500);
  assert.equal(s.held.toCollect, 500);
  const list = await ok({ action: "listCashAdvances" });
  assert.deepEqual(list.people, ["Marcus"]);
  assert.equal(list.totals.toCollect, 500);
});

await test("a receipt from the cash is an expense, and leaves less change to collect", async () => {
  advance = (await ok({ action: "addAdvanceReceipt", id: advance.id, requestId: "rc1", amount: 430, vendor: "Cell Parts TT", category: "Parts" })).advance;
  assert.equal(advance.spent, 430);
  assert.equal(advance.outstanding, 70);
  const s = await summary();
  assert.equal(s.cash.balance, 1570, "the expense comes off Cash on hand");
  assert.equal(s.held.withStaff, 70);
  // Retried: recorded once.
  await ok({ action: "addAdvanceReceipt", id: advance.id, requestId: "rc1", amount: 430, vendor: "Cell Parts TT" });
  assert.equal((await ok({ action: "listCashAdvances" })).advances[0].spent, 430);
});

await test("an expense already entered can be picked instead of entered twice", async () => {
  await ok({ action: "addExpense", date: today, category: "Other", vendor: "Gas station", amount: 20 });
  const { expenses } = await ok({ action: "listUnlinkedCashExpenses" });
  const gas = expenses.find((e) => e.vendor === "Gas station");
  assert.ok(gas);
  assert.ok(!expenses.some((e) => e.vendor === "Cell Parts TT"), "linked ones aren't offered");
  advance = (await ok({ action: "addAdvanceReceipt", id: advance.id, expenseId: gas.id })).advance;
  assert.equal(advance.spent, 450);
  assert.equal(advance.outstanding, 50);
  assert.equal((await summary()).cash.balance, 1550, "picking it doesn't take it off Cash on hand again");
  advance = (await ok({ action: "unlinkAdvanceReceipt", id: advance.id, expenseId: gas.id })).advance;
  assert.equal(advance.outstanding, 70);
  advance = (await ok({ action: "addAdvanceReceipt", id: advance.id, expenseId: gas.id })).advance;
});

await test("change returned settles it, and can't be more than what's left", async () => {
  await fails({ action: "addAdvanceReturn", id: advance.id, amount: 60 }, /Only \$50\.00 is left to collect/);
  advance = (await ok({ action: "addAdvanceReturn", id: advance.id, returnId: "ret1", amount: 30 })).advance;
  assert.equal(advance.outstanding, 20);
  advance = (await ok({ action: "addAdvanceReturn", id: advance.id, returnId: "ret1", amount: 30 })).advance;
  assert.equal(advance.returned, 30, "a retried return counts once");
  advance = (await ok({ action: "undoAdvanceReturn", id: advance.id, returnId: "ret1" })).advance;
  assert.equal(advance.outstanding, 50);
  advance = (await ok({ action: "addAdvanceReturn", id: advance.id, returnId: "ret2", amount: 50 })).advance;
  assert.equal(advance.outstanding, 0);
  assert.equal(advance.status, "settled");
  const s = await summary();
  assert.equal(s.held.withStaff, 0);
  assert.equal(s.cash.balance, 1550, "change back doesn't change Cash on hand: it was never off it");
});

await test("change that won't come back is written off as an expense", async () => {
  const a = (await ok({ action: "addCashAdvance", person: "Liana", amount: 100, purpose: "Lunch order" })).advance;
  await fails({ action: "addAdvanceReturn", id: a.id, amount: 1, direction: "toStaff" }, /only owes Liana \$0\.00/);
  const written = (await ok({ action: "writeOffAdvance", id: a.id })).advance;
  assert.equal(written.outstanding, 0);
  assert.equal(written.expenses[0].amount, 100);
  assert.equal((await summary()).cash.balance, 1450);
  await fails({ action: "writeOffAdvance", id: a.id }, /no change left/);
  await ok({ action: "deleteCashAdvance", id: a.id });
});

await test("spending more than given means the shop owes them, and paying back settles it", async () => {
  let a = (await ok({ action: "addCashAdvance", person: "Marcus", amount: 100 })).advance;
  a = (await ok({ action: "addAdvanceReceipt", id: a.id, amount: 130, vendor: "Hardware store" })).advance;
  assert.equal(a.outstanding, -30);
  const s = await summary();
  assert.equal(s.held.owedToStaff, 30);
  assert.equal(s.held.toCollect, 0);
  await fails({ action: "addAdvanceReturn", id: a.id, amount: 5 }, /no change left/);
  a = (await ok({ action: "addAdvanceReturn", id: a.id, amount: 30, direction: "toStaff" })).advance;
  assert.equal(a.outstanding, 0);
  assert.equal(a.status, "settled");
});

await test("the cash count expects less in the drawer while cash is out with staff", async () => {
  const day = async () => (await ok({ action: "listCashCounts", days: 3 })).days.find((d) => d.date === today);
  // Everything above settled the same day, so nothing is still out.
  assert.equal((await day()).withStaff, 0);
  await ok({ action: "saveCashCount", date: today, kind: "opening", amount: 1000 });
  const before = await day();
  const a = (await ok({ action: "addCashAdvance", person: "Liana", amount: 200 })).advance;
  let d = await day();
  assert.equal(d.withStaff, 200);
  assert.equal(d.expectedClosing, before.expectedClosing - 200);
  // A 150 receipt: Cash out goes up 150 and what's with staff down 150 — the drawer is unchanged.
  await ok({ action: "addAdvanceReceipt", id: a.id, amount: 150, vendor: "Parts" });
  d = await day();
  assert.equal(d.withStaff, 50);
  assert.equal(d.expectedClosing, before.expectedClosing - 200);
  // The 50 change comes back into the drawer.
  await ok({ action: "addAdvanceReturn", id: a.id, amount: 50 });
  d = await day();
  assert.equal(d.withStaff, 0);
  assert.equal(d.expectedClosing, before.expectedClosing - 150);
});

await test("what can be spent goes by the last cash count once the drawer is counted", async () => {
  const spendNow = async () => (await ok({ action: "listCashCounts" })).spend;
  // Today has an opening count (above): the drawer is what should be in it now.
  const todayRow = (await ok({ action: "listCashCounts" })).days.find((d) => d.isToday);
  let sp = await spendNow();
  assert.equal(sp.source, "count");
  assert.equal(sp.drawer.count.kind, "opening");
  assert.equal(sp.inDrawer, todayRow.expectedClosing);
  // A closing count replaces it.
  await ok({ action: "saveCashCount", date: today, kind: "closing", amount: 777 });
  sp = await spendNow();
  assert.equal(sp.drawer.count.kind, "closing");
  assert.equal(sp.inDrawer, 777);
  // Cash taken after the closing count is still in the drawer.
  await new Promise((r) => setTimeout(r, 5));
  await ok({ action: "addBankTransaction", kind: "deposit", accountType: "cash", amount: 23, category: "Late payment" });
  sp = await spendNow();
  assert.equal(sp.inDrawer, 800);
  // Money set aside for orders comes off it, the bank adds to it; every page agrees.
  const o = (await ok({ action: "addCustomOrder", customer: "Count test", item: "Part", amount: 300 })).order;
  sp = await spendNow();
  assert.equal(sp.allocated, 300);
  assert.equal(sp.canSpend, Math.round((800 + sp.bank - 300) * 100) / 100);
  assert.deepEqual((await ok({ action: "listCustomOrders" })).money, sp);
  assert.deepEqual((await summary()).held.spend, sp);
  await ok({ action: "deleteCustomOrder", id: o.id });
});

await test("repairs waiting on parts are suggested, and any open repair can be linked", async () => {
  await db.exec(`INSERT INTO tickets (id, customer_name, phone, device, issues, status, amount_paid, repair_cost) VALUES
    ('TRCV1', 'Kavita Ramdeen', '868 555 0101', 'iPhone 13', '["Screen Replacement"]', 'Received', 0, 900),
    ('TPTO1', 'Joel Baptiste', '868 555 0102', 'MacBook Pro', '["Battery Replacement"]', 'Part to be Ordered', 500, 1500),
    ('TPOR1', 'Amy Chen', '868 555 0103', 'iPad Air', '[]', 'Part Ordered', 0, 0),
    ('TPRG1', 'Dev Persad', '868 555 0104', 'Pixel 7', '[]', 'In Progress', 0, 0),
    ('TDONE', 'Old Done', '', 'iPhone X', '[]', 'Picked Up', 0, 0)`);
  let { repairs } = await ok({ action: "listCustomOrderRepairs" });
  const ids = (list) => list.map((r) => r.id).sort();
  assert.deepEqual(ids(repairs.filter((r) => r.suggested)), ["TPOR1", "TPTO1", "TRCV1"]);
  assert.ok(repairs.some((r) => r.id === "TPRG1" && !r.suggested), "other open repairs can still be linked");
  assert.ok(!repairs.some((r) => r.id === "TDONE"), "finished repairs aren't offered");
  const pto = repairs.find((r) => r.id === "TPTO1");
  assert.equal(pto.customer, "Joel Baptiste");
  assert.equal(pto.paid, 500);
  // Once it has a custom order, it's no longer suggested.
  const linked = (await ok({ action: "addCustomOrder", customer: pto.customer, item: "MacBook Pro battery", amount: 500, ticketId: "TPTO1" })).order;
  assert.equal(linked.ticketId, "TPTO1");
  ({ repairs } = await ok({ action: "listCustomOrderRepairs" }));
  assert.deepEqual(ids(repairs.filter((r) => r.suggested)), ["TPOR1", "TRCV1"]);
  assert.equal(repairs.find((r) => r.id === "TPTO1").hasOrder, true);
  // "Not a custom order" hides one; undo brings it back.
  await ok({ action: "dismissCustomOrderSuggestion", ticketId: "TRCV1" });
  ({ repairs } = await ok({ action: "listCustomOrderRepairs" }));
  assert.deepEqual(ids(repairs.filter((r) => r.suggested)), ["TPOR1"]);
  await ok({ action: "dismissCustomOrderSuggestion", ticketId: "TRCV1", undo: true });
  ({ repairs } = await ok({ action: "listCustomOrderRepairs" }));
  assert.deepEqual(ids(repairs.filter((r) => r.suggested)), ["TPOR1", "TRCV1"]);
  await ok({ action: "deleteCustomOrder", id: linked.id });
});

await test("bad input is refused in plain words", async () => {
  await fails({ action: "addCustomOrder", customer: "", item: "x", amount: 5 }, /Who is the custom order for/);
  await fails({ action: "addCustomOrder", customer: "A", item: "x", amount: 0 }, /more than zero/);
  await fails({ action: "addCustomOrder", customer: "A", item: "x", amount: 5, ticketId: "NOPE1" }, /no repair #NOPE1/);
  await fails({ action: "addCashAdvance", person: "", amount: 5 }, /Who was the cash given to/);
  await fails({ action: "addCashAdvance", person: "A", amount: "1.234" }, /two decimal places/);
  await fails({ action: "updateCustomOrder", id: "CO_missing", amount: 5 }, /isn't there any more/);
});

console.log(`All ${passed} held-money tests passed`);

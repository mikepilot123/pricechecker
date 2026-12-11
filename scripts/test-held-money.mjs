// Accounting → Custom orders and Staff cash (lib/held-money.js) against
// PGlite: money held for a custom order and what's free to spend, cash given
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
await test("a custom order's payment goes into Cash on hand and is held, not free to spend", async () => {
  order = (await ok({ action: "addCustomOrder", requestId: "o1", customer: "Anita Singh", item: "MacBook Air A2337 screen", amount: 1800, accountType: "cash", recordPayment: true })).order;
  assert.equal(order.held, 1800);
  assert.equal(order.recordedPayment, true);
  const s = await summary();
  assert.equal(s.cash.balance, 2800, "the payment is in Cash on hand");
  assert.equal(s.held.heldCash, 1800);
  assert.equal(s.held.heldBank, 0);
  // Saving the same form twice (a retry) records it once.
  await ok({ action: "addCustomOrder", requestId: "o1", customer: "Anita Singh", item: "MacBook Air A2337 screen", amount: 1800, accountType: "cash", recordPayment: true });
  assert.equal((await summary()).cash.balance, 2800);
  assert.equal((await ok({ action: "listCustomOrders" })).orders.length, 1);
});

await test("a payment already taken on the repair isn't added again", async () => {
  const bank = (await ok({ action: "addCustomOrder", customer: "Ravi", item: "Galaxy Fold hinge", amount: 600, accountType: "bank", recordPayment: false })).order;
  const s = await summary();
  assert.equal(s.balance, 5000, "nothing new in the bank");
  assert.equal(s.held.heldBank, 600);
  await ok({ action: "deleteCustomOrder", id: bank.id });
  assert.equal((await summary()).held.heldBank, 0);
});

await test("paying the supplier spends from the held money and comes off Cash on hand", async () => {
  order = (await ok({ action: "payCustomOrderSupplier", id: order.id, requestId: "p1", amount: 1250, vendor: "Laptop Parts Ltd" })).order;
  assert.equal(order.spent, 1250);
  assert.equal(order.held, 550);
  assert.equal(order.expenses.length, 1);
  const s = await summary();
  assert.equal(s.cash.balance, 1550);
  assert.equal(s.held.heldCash, 550);
  const { expenses } = await ok({ action: "listExpenses" });
  const expense = expenses.find((e) => e.vendor === "Laptop Parts Ltd");
  assert.ok(expense, "the supplier payment is an expense");
  assert.equal(expense.category, "Parts");
  assert.match(expense.notes, /Custom order for Anita Singh/);
});

await test("a refund can't be more than what's still held", async () => {
  await fails({ action: "refundCustomOrder", id: order.id, amount: 600 }, /Only \$550\.00 is still held/);
  order = (await ok({ action: "refundCustomOrder", id: order.id, requestId: "r1", amount: 50 })).order;
  assert.equal(order.refunded, 50);
  assert.equal(order.held, 500);
  assert.equal((await summary()).cash.balance, 1500);
  // A retried refund isn't paid twice.
  await ok({ action: "refundCustomOrder", id: order.id, requestId: "r1", amount: 50 });
  assert.equal((await summary()).cash.balance, 1500);
  const { expenses } = await ok({ action: "listExpenses" });
  assert.ok(!expenses.some((e) => /refund/i.test(e.vendor)), "a refund isn't an expense");
});

await test("closing the order frees what's left; reopening holds it again", async () => {
  order = (await ok({ action: "closeCustomOrder", id: order.id })).order;
  assert.equal(order.status, "closed");
  assert.equal(order.held, 0);
  assert.equal(order.released, 500);
  assert.equal((await summary()).held.heldCash, 0);
  await fails({ action: "payCustomOrderSupplier", id: order.id, amount: 10, vendor: "X" }, /closed/);
  order = (await ok({ action: "reopenCustomOrder", id: order.id })).order;
  assert.equal(order.held, 500);
});

await test("editing the amount moves the payment it recorded; deleting removes it", async () => {
  order = (await ok({ action: "updateCustomOrder", id: order.id, amount: 2000 })).order;
  assert.equal(order.held, 700);
  assert.equal((await summary()).cash.balance, 1700);
  await ok({ action: "deleteCustomOrder", id: order.id });
  const s = await summary();
  // 1000 float − 1250 supplier + 0 payment (removed) − 50 refund = −300
  assert.equal(s.cash.balance, -300);
  assert.equal(s.held.heldCash, 0);
});

let advance;
await test("cash given to staff is change to collect, and out of the drawer", async () => {
  await ok({ action: "addBankTransaction", kind: "deposit", accountType: "cash", amount: 2300, category: "Top up" }); // cash 2000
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

await test("bad input is refused in plain words", async () => {
  await fails({ action: "addCustomOrder", customer: "", item: "x", amount: 5 }, /Who is the custom order for/);
  await fails({ action: "addCustomOrder", customer: "A", item: "x", amount: 0 }, /more than zero/);
  await fails({ action: "addCustomOrder", customer: "A", item: "x", amount: 5, ticketId: "NOPE1" }, /no repair #NOPE1/);
  await fails({ action: "addCashAdvance", person: "", amount: 5 }, /Who was the cash given to/);
  await fails({ action: "addCashAdvance", person: "A", amount: "1.234" }, /two decimal places/);
  await fails({ action: "updateCustomOrder", id: "CO_missing", amount: 5 }, /isn't there any more/);
});

console.log(`All ${passed} held-money tests passed`);

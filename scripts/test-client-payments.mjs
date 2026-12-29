// The dated payment log behind a repair's Amount paid and an invoice's
// Payment Made (lib/payment-log.js, lib/payments.js).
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
const { ensureSchema, sql } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));
const { bankAccountSummary, listBankTransactions } = await import("../lib/bank-transactions.js");
const { createInvoice, getInvoiceById, getInvoiceForTicket, invoiceHtml, updateInvoice } = await import("../lib/invoices.js");
const { drawInvoicePdf, paymentLines } = await import("../lib/invoice-pdf.js");
const { ensurePaymentLog } = await import("../lib/payment-log-schema.js");
const { shopToday } = await import("../lib/payment-log.js");
const { default: handler } = await import("../api/intake.js");

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }
async function raw(body) {
  let payload;
  const response = { setHeader() {}, status() { return this; }, json(value) { payload = value; return this; } };
  await handler({ method: "POST", headers: {}, body: JSON.stringify({ pin: "0000", ...body }) }, response);
  return payload;
}
async function api(body) {
  const payload = await raw(body);
  assert.equal(payload.ok, true, payload.error);
  return payload;
}
const checkIn = async (extra) => (await api({ action: "add", customerName: "Anita Singh", phone: "8687123456", device: "iPhone 13", issues: "Battery Issue", repairCost: "800", ...extra })).ticket;
const invoiceFor = (tickets, extra = {}) => createInvoice({
  billTo: { name: "Anita Singh" }, ticketIds: tickets.map((t) => t.id),
  items: tickets.map((t) => ({ description: t.device + " repair", qty: 1, rate: t.repairCost })),
  paymentMade: tickets.reduce((s, t) => s + Number(t.amountPaid || 0), 0), ...extra,
});
const brief = (payments) => payments.map((p) => [p.paidOn, p.amount, p.method]);
const today = shopToday();
const balances = async () => { const s = await bankAccountSummary(); return [s.cash.balance, s.balance]; };

await test("payments on different dates show on the repair and its invoice", async () => {
  const t = await checkIn({ amountPaid: "200", paymentMethod: "cash", depositToAccount: true });
  const inv = await invoiceFor([t]);
  assert.deepEqual(brief(inv.payments), [[today, 200, "cash"]], "the check-in deposit is dated and not logged twice");
  const r = await api({ action: "recordPayment", ticketId: t.id, amount: "150.50", method: "transfer", paidOn: "2026-01-05", note: "ref 991", addToAccounting: true, requestId: "a1" });
  assert.deepEqual(brief(r.payments), [["2026-01-05", 150.5, "transfer"], [today, 200, "cash"]]);
  assert.equal(r.tickets[0].amountPaid, "350.50");
  assert.equal(r.invoice.paymentMade, 350.5);
  assert.equal(r.invoice.balanceDue, 449.5);
  assert.deepEqual(brief(r.invoice.payments), brief(r.payments));
  assert.equal(r.accountDeposit.deposit.occurredAt.slice(0, 10), "2026-01-05", "the Accounting entry has the day it was paid");
  assert.deepEqual(await balances(), [200, 150.5]);
  const html = invoiceHtml(r.invoice);
  assert.match(html, /Payments Received/);
  assert.match(html, /05 Jan 2026<\/td><td>Bank transfer<\/td><td>150\.50/);
  assert.ok(!html.includes("ref 991"), "staff notes stay off the invoice");
  assert.match(r.tickets[0].history, /Payment of TT\$150\.50 received by bank transfer on 2026-01-05/);
  // The same tap again changes nothing.
  const again = await api({ action: "recordPayment", ticketId: t.id, amount: "150.50", method: "transfer", paidOn: "2026-01-05", addToAccounting: true, requestId: "a1" });
  assert.equal(again.tickets[0].amountPaid, "350.50");
  assert.deepEqual(await balances(), [200, 150.5]);
});

await test("correcting and removing a payment updates the repair, invoice and Accounting", async () => {
  const [c0, b0] = await balances();
  const t = await checkIn({ amountPaid: "" });
  const inv = await invoiceFor([t]);
  let r = await api({ action: "recordPayment", ticketId: t.id, amount: "300", method: "cash", paidOn: "2026-02-01", addToAccounting: true });
  const id = r.payments[0].id;
  r = await api({ action: "updatePayment", id, invoiceId: inv.id, amount: "250", method: "transfer", paidOn: "2026-02-03" });
  assert.deepEqual(brief(r.payments), [["2026-02-03", 250, "transfer"]]);
  assert.equal(r.tickets[0].amountPaid, "250.00");
  assert.equal(r.tickets[0].paymentMethod, "transfer");
  assert.equal(r.invoice.paymentMade, 250);
  assert.deepEqual(await balances(), [c0, b0 + 250]);
  r = await api({ action: "deletePayment", id, ticketId: t.id });
  assert.deepEqual(r.payments, []);
  assert.equal(Number(r.tickets[0].amountPaid), 0);
  assert.equal((await getInvoiceById(inv.id)).paymentMade, 0);
  assert.deepEqual(await balances(), [c0, b0]);
});

await test("one payment on an invoice covers its repairs and reads as one payment", async () => {
  const a = await checkIn({ device: "iPhone 11", repairCost: "300", amountPaid: "100" });
  const b = await checkIn({ device: "iPad 9", repairCost: "500", amountPaid: "" });
  const inv = await invoiceFor([a, b]);
  let r = await api({ action: "recordPayment", invoiceId: inv.id, amount: "450", method: "cash", paidOn: "2026-03-01", addToAccounting: true });
  assert.deepEqual(r.tickets.map((t) => t.amountPaid), ["300.00", "250.00"]);
  assert.deepEqual(brief(r.payments), [["2026-03-01", 450, "cash"], [today, 100, ""]]);
  assert.equal(r.invoice.paymentMade, 550);
  const id = r.payments[0].id;
  assert.equal((await listBankTransactions()).filter((x) => x.reference === `Invoice ${inv.number}`).length, 1);
  const one = await api({ action: "listPayments", ticketId: b.id });
  assert.deepEqual([one.payments[0].amount, one.payments[0].total], [250, 450]);
  r = await api({ action: "updatePayment", id, invoiceId: inv.id, amount: "150", method: "cash", paidOn: "2026-03-01" });
  assert.deepEqual([r.payments[0].amount, r.invoice.paymentMade], [150, 250]);
  r = await api({ action: "deletePayment", id, invoiceId: inv.id });
  assert.equal(r.invoice.paymentMade, 100);
});

await test("an invoice with no repairs keeps its own payments", async () => {
  const inv = await createInvoice({ billTo: { name: "Walk In" }, items: [{ description: "Charger", qty: 1, rate: 120 }] });
  await api({ action: "recordPayment", invoiceId: inv.id, amount: "50", method: "cash", paidOn: "2026-04-01" });
  const r = await api({ action: "recordPayment", invoiceId: inv.id, amount: "70", method: "transfer", paidOn: "2026-04-09" });
  assert.deepEqual(brief(r.payments), [["2026-04-01", 50, "cash"], ["2026-04-09", 70, "transfer"]]);
  assert.equal(r.invoice.balanceDue, 0);
  assert.equal(r.accountDeposit, null, "only added to Accounting when asked");
  const gone = await api({ action: "deletePayment", id: r.payments[0].id, invoiceId: inv.id });
  assert.equal(gone.invoice.paymentMade, 70);
});

await test("a deposit on a new invoice keeps its date when its repair is logged", async () => {
  let inv = await createInvoice({ billTo: { name: "Deposit First" }, items: [{ description: "Screen", qty: 1, rate: 400 }] });
  await api({ action: "recordPayment", invoiceId: inv.id, amount: "100", method: "cash", paidOn: "2026-05-01" });
  const t = await checkIn({ repairCost: "400", amountPaid: "0" });
  inv = await updateInvoice(inv.id, { ticketIds: [t.id] });
  await api({ action: "update", id: t.id, amountPaid: "100" });
  assert.deepEqual(brief((await getInvoiceForTicket(t.id)).payments), [["2026-05-01", 100, "cash"]]);
});

await test("edits, refunds and pickups elsewhere stay in step", async () => {
  const t = await checkIn({ amountPaid: "200" });
  const inv = await invoiceFor([t]);
  await api({ action: "update", id: t.id, amountPaid: "20" });
  assert.deepEqual((await api({ action: "listPayments", ticketId: t.id })).payments.map((p) => p.amount), [20], "a typo fix corrects the payment");
  await api({ action: "update", id: t.id, status: "Picked Up", amountPaid: "800", paymentMethod: "cash", depositToAccount: true });
  await api({ action: "refund", id: t.id, amount: "300", method: "cash", reason: "Part failed" });
  const { payments, invoice } = await api({ action: "listPayments", invoiceId: inv.id });
  assert.deepEqual(payments.map((p) => [p.kind, p.amount, p.note, p.inAccounting]), [["payment", 20, "", false], ["payment", 780, "", true], ["refund", -300, "Part failed", true]]);
  assert.equal(invoice.paymentMade, 500);
  const no = await raw({ action: "deletePayment", id: payments[1].id, ticketId: t.id });
  assert.match(no.error, /refunded/);
});

await test("bad input is refused and records nothing", async () => {
  const t = await checkIn({ amountPaid: "" });
  for (const bad of [{ amount: "0" }, { amount: "-5" }, { amount: "1.234" }, { method: "" }, { paidOn: "2999-01-01" }, { paidOn: "2026-02-31" }]) {
    assert.equal((await raw({ action: "recordPayment", ticketId: t.id, amount: "10", method: "cash", ...bad })).ok, false, JSON.stringify(bad));
  }
  assert.deepEqual((await api({ action: "listPayments", ticketId: t.id })).payments, []);
});

await test("payments made before the log are dated from the repair's history, once", async () => {
  const t = await checkIn({ amountPaid: "100", paymentMethod: "cash", depositToAccount: true });
  await api({ action: "update", id: t.id, amountPaid: "400", paymentMethod: "transfer", depositToAccount: true });
  await api({ action: "update", id: t.id, amountPaid: "350" });
  await api({ action: "refund", id: t.id, amount: "50", method: "transfer", reason: "Discount" });
  await db.query("UPDATE ticket_versions SET created_at = '2026-06-01T02:00:00Z' WHERE ticket_id = $1 AND version_number = 1", [t.id]);
  await db.query("UPDATE bank_transactions SET occurred_at = '2026-06-01T02:00:05Z' WHERE reference = $1 AND amount = 100", ["Repair #" + t.id]);
  const sale = await createInvoice({ billTo: { name: "Old Sale" }, items: [{ description: "Case", qty: 1, rate: 60 }], paymentMade: 60 });
  const before = await sql`SELECT count(*)::int AS n FROM tickets WHERE amount_paid > 0`;
  await db.exec("DELETE FROM client_payments; DELETE FROM app_settings WHERE key = 'client_payments_backfilled'");
  await ensurePaymentLog(sql);
  await ensurePaymentLog(sql);
  const { payments } = await api({ action: "listPayments", ticketId: t.id });
  assert.deepEqual(payments.map((p) => [p.kind, p.paidOn, p.amount, p.method, p.inAccounting]), [
    ["payment", "2026-05-31", 100, "cash", true],
    ["payment", today, 250, "transfer", false],
    ["refund", today, -50, "transfer", true],
  ]);
  assert.deepEqual(brief((await getInvoiceById(sale.id)).payments), [["", 60, ""]], "a date that was never kept isn't made up");
  const off = await sql`
    SELECT t.id FROM tickets t LEFT JOIN client_payments p ON p.ticket_id = t.id AND p.deleted_at IS NULL
    GROUP BY t.id, t.amount_paid HAVING COALESCE(t.amount_paid, 0) <> COALESCE(SUM(p.amount), 0)`;
  assert.ok(before[0].n > 3);
  assert.deepEqual(off, [], "every repair's log adds up to its Amount paid");
});

await test("the invoice always adds up, and a long list runs onto a new page", async () => {
  assert.deepEqual(paymentLines({ paymentMade: 100, payments: [{ kind: "payment", amount: 60, method: "cash", paidOn: "2026-01-01" }] }).map((p) => p.amount), [40, 60]);
  assert.deepEqual(paymentLines({ paymentMade: 0 }), []);
  const { jsPDF } = await import("jspdf");
  const payments = Array.from({ length: 40 }, (_, i) => ({ kind: "payment", amount: 10, method: "cash", paidOn: `2026-01-${String((i % 28) + 1).padStart(2, "0")}` }));
  const doc = drawInvoicePdf(jsPDF, { number: "INV-1", items: [{ description: "Repair", qty: 1, rate: 400 }], paymentMade: 400, payments });
  assert.equal(doc.getNumberOfPages(), 2);
});

console.log(`\n${passed} client payment tests passed`);
process.exit(0);

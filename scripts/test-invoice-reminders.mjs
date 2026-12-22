// Payment reminders: the wording follows the due date and what's been paid,
// a sent one is recorded on the invoice, and a settled invoice is never chased.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "0000";
process.env.EMAIL_DRY_RUN = "1";
process.env.PUBLIC_APP_URL = "https://repairs.example";
const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));
const { saveSender, dryRunOutbox, invoiceReminderDraft } = await import("../lib/email.js");
const { default: handler } = await import("../api/invoice.js");

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }
async function api(body, pin = "0000") {
  let payload;
  const response = { setHeader() {}, status() { return this; }, json(value) { payload = value; return this; }, send() { return this; } };
  await handler({ method: "POST", headers: {}, body: JSON.stringify({ pin, ...body }) }, response);
  return payload;
}
await saveSender({ provider: "gmail", fromEmail: "shop@gmail.com", fromName: "JQ Electronics", host: "smtp.gmail.com", port: 465, password: "app-password" });
const { invoice } = await api({ action: "create", billTo: { name: "Anita Singh", phone: "7123456", email: "anita@gmail.com" }, items: [{ description: "Screen", qty: 1, rate: 1550 }], paymentMade: 200, invoiceDate: "2026-01-05", dueDate: "2026-01-10" });
const base = { ...invoice, dueDate: "2026-01-10" };

await test("wording: overdue, due today, not yet due, nothing paid", () => {
  const on = (today, inv = base) => invoiceReminderDraft(inv, { today }).message;
  assert.match(on("2026-01-11"), /balance of TTD1,350\.00 remains on invoice INV-\d+, which was due on 10 Jan 2026\. Thank you for the TTD200\.00 already paid\./);
  assert.match(on("2026-01-10"), /, which is due today\./);
  assert.match(on("2026-01-09"), /, which is due on 10 Jan 2026\./);
  assert.doesNotMatch(on("2026-01-09", { ...base, paymentMade: 0 }), /already paid/);
});
await test("the draft fills in the customer, sender and invoice link", async () => {
  const d = await api({ action: "reminderDraft", id: invoice.id, senderName: "JQ Electronics" });
  assert.equal(d.ok, true, d.error);
  assert.equal(d.subject, `Payment reminder: invoice ${invoice.number} from JQ Electronics Ltd.`);
  assert.match(d.message, /^Dear Anita,/);
  assert.match(d.whatsapp, /https:\/\/repairs\.example\/api\/invoice\?token=/);
  assert.doesNotMatch(d.subject + d.message + d.whatsapp, /[{}]|undefined/);
});
await test("an emailed reminder goes out and is recorded", async () => {
  const d = await api({ action: "reminderDraft", id: invoice.id });
  const r = await api({ action: "email", reminder: true, id: invoice.id, to: "anita@gmail.com", subject: d.subject, message: d.message, includeLink: true });
  assert.equal(r.ok, true, r.error);
  assert.match(dryRunOutbox.at(-1).subject, /^Payment reminder/);
  assert.match(dryRunOutbox.at(-1).html, /friendly reminder/);
  assert.equal(r.invoice.reminders.length, 1);
  assert.equal(r.invoice.reminders[0].via, "email");
  assert.equal(r.invoice.emails.length, 1);
});
await test("a WhatsApp reminder is recorded, but not as an email", async () => {
  const r = await api({ action: "logReminder", id: invoice.id, to: "7123456" });
  assert.deepEqual(r.invoice.reminders.map((x) => x.via), ["email", "whatsapp"]);
  assert.equal(r.invoice.emails.length, 1);
  const listed = (await api({ action: "list" })).invoices.find((i) => i.id === invoice.id);
  assert.equal(listed.reminders.length, 2);
});
await test("sending the invoice normally isn't a reminder, and edits keep the log", async () => {
  await api({ action: "email", id: invoice.id, to: "anita@gmail.com", subject: "x", message: "y" });
  const r = await api({ action: "update", id: invoice.id, invoice: { terms: "Net 7" } });
  assert.equal(r.invoice.reminders.length, 2);
  assert.equal(r.invoice.emails.length, 2);
});
await test("a wrong PIN can't send or record one", async () => {
  assert.equal((await api({ action: "logReminder", id: invoice.id }, "9999")).ok, false);
});
await test("a settled invoice is never chased", async () => {
  await api({ action: "update", id: invoice.id, invoice: { paymentMade: 1550 } });
  const before = dryRunOutbox.length;
  for (const body of [{ action: "reminderDraft" }, { action: "logReminder" }, { action: "email", reminder: true, to: "anita@gmail.com", message: "pay" }]) {
    const r = await api({ ...body, id: invoice.id });
    assert.equal(r.ok, false);
    assert.match(r.error, /no balance due/);
  }
  assert.equal(dryRunOutbox.length, before);
});
console.log(`\n${passed} passed`);

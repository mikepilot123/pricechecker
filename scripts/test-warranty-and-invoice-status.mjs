// Devices Under Warranty, claiming a warranty, the per-device "hide the parts
// notice" display option, and that saving an invoice never changes its
// repairs' status. All on fake repairs, against Postgres
// (PGlite) through the real api/intake.js and api/invoice.js handlers.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "0000";
process.env.PUBLIC_APP_URL = "https://repairs.example";
delete process.env.RESEND_API_KEY;
const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));
const { default: intake } = await import("../api/intake.js");
const { default: invoiceApi } = await import("../api/invoice.js");
const { sql } = await import("../lib/db.js");
const { WARRANTY_DAYS } = await import("../lib/tickets.js");
const { updateDevice, getDevice, setPartsAlertForAll, registerDevice } = await import("../lib/devices.js");

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }
async function call(handler, body) {
  let payload;
  const response = { setHeader() {}, status() { return this; }, json(value) { payload = value; return this; }, send() { return this; } };
  await handler({ method: "POST", headers: {}, body: JSON.stringify({ pin: "0000", ...body }) }, response);
  return payload;
}
async function ok(handler, body) {
  const payload = await call(handler, body);
  assert.equal(payload.ok, true, payload.error);
  return payload;
}
const repairs = (body) => ok(intake, body);
const ticketById = async (id) => (await repairs({ action: "list" })).tickets.find((t) => t.id === id);

// ---- Warranty ---------------------------------------------------------------
const { ticket: fixed } = await repairs({ action: "add", customerName: "Warranty Client (fake)", phone: "8680000010", device: "iPhone 13", issues: "Screen Cracked / Broken", repairCost: "800", amountPaid: "800", paymentMethod: "cash" });

await test("picking a repair up starts its warranty clock", async () => {
  assert.equal(fixed.pickedUpAt, null);
  const { ticket } = await repairs({ action: "update", id: fixed.id, status: "Picked Up" });
  assert.ok(ticket.pickedUpAt, "pickedUpAt set");
  assert.ok(Date.now() - new Date(ticket.pickedUpAt).getTime() < 60_000);
});

await test("a repair that isn't picked up can't be claimed", async () => {
  const { ticket } = await repairs({ action: "add", customerName: "Fake", phone: "8680000011", device: "Pixel 7", issues: "Battery", repairCost: "300" });
  const res = await call(intake, { action: "claimWarranty", id: ticket.id, problem: "x" });
  assert.equal(res.ok, false);
  assert.match(res.error, /picked up/);
});

await test("a claim needs a description of the problem", async () => {
  const res = await call(intake, { action: "claimWarranty", id: fixed.id, problem: "  " });
  assert.equal(res.ok, false);
  assert.match(res.error, /what's wrong/);
});

let claim;
await test("claim warranty opens a free, linked repair and notes it on the original", async () => {
  const res = await repairs({ action: "claimWarranty", id: fixed.id, problem: "Touch not responding on the left side" });
  claim = res.ticket;
  assert.equal(claim.warrantyOf, fixed.id);
  assert.equal(claim.status, "Received");
  assert.equal(claim.customerName, "Warranty Client (fake)");
  assert.equal(claim.device, "iPhone 13");
  assert.equal(Number(claim.repairCost), 0);
  assert.equal(Number(claim.amountPaid), 0);
  assert.match(claim.notes, new RegExp(`Warranty claim on repair #${fixed.id}.*Touch not responding`));
  assert.match(res.original.history, new RegExp(`Warranty claimed — new repair #${claim.id}: Touch not responding`));
  assert.equal(res.original.status, "Picked Up", "the original stays completed");
});

await test("the first repair's notes are copied into the warranty repair's notes", async () => {
  const { ticket: first } = await repairs({ action: "add", customerName: "Notes Client (fake)", phone: "8680000016", device: "iPhone 12", issues: "Battery", repairCost: "400", amountPaid: "400", notes: "Back glass already cracked" });
  await repairs({ action: "addTicketNote", ticketId: first.id, note: "Fitted OEM battery, health 100%" });
  await repairs({ action: "update", id: first.id, status: "Picked Up" });
  const { ticket: wr } = await repairs({ action: "claimWarranty", id: first.id, problem: "Battery drains fast" });
  const { notes } = await repairs({ action: "listTicketNotes", ticketId: wr.id });
  assert.equal(notes.length, 1);
  assert.match(notes[0].note, new RegExp(`Notes from the first repair #${first.id}`));
  assert.match(notes[0].note, /Check-in: Back glass already cracked/);
  assert.match(notes[0].note, /Fitted OEM battery, health 100%/);
  assert.doesNotMatch(wr.notes, /Fitted OEM battery/, "internal notes stay off the invoice-printed check-in note");
});

await test("a warranty claim can't itself be claimed on", async () => {
  await repairs({ action: "update", id: claim.id, status: "Picked Up" });
  const res = await call(intake, { action: "claimWarranty", id: claim.id, problem: "again" });
  assert.equal(res.ok, false);
  assert.match(res.error, new RegExp(`original repair #${fixed.id}`));
});

await test("repairs checked in before the change keep 60 days", async () => {
  const { ticket: old } = await repairs({ action: "add", customerName: "Old Client (fake)", phone: "8680000012", device: "Galaxy S21", issues: "Charging port", repairCost: "350", amountPaid: "350" });
  await repairs({ action: "update", id: old.id, status: "Picked Up" });
  // Checked in before the change, so this one keeps 60 days.
  await sql`UPDATE tickets SET created_at = '2026-10-01', picked_up_at = now() - interval '61 days' WHERE id = ${old.id}`;
  const res = await call(intake, { action: "claimWarranty", id: old.id, problem: "Port loose" });
  assert.equal(res.ok, false);
  assert.match(res.error, /warranty on this repair has ended/);
  await sql`UPDATE tickets SET picked_up_at = now() - interval '59 days' WHERE id = ${old.id}`;
  await repairs({ action: "claimWarranty", id: old.id, problem: "Port loose" });
});

await test(`newer repairs have ${WARRANTY_DAYS} days`, async () => {
  const { ticket } = await repairs({ action: "add", customerName: "New Client (fake)", phone: "8680000013", device: "Galaxy S22", issues: "Charging port", repairCost: "350", amountPaid: "350" });
  await repairs({ action: "update", id: ticket.id, status: "Picked Up" });
  await sql`UPDATE tickets SET created_at = '2027-02-01', picked_up_at = now() - interval '15 days' WHERE id = ${ticket.id}`;
  const res = await call(intake, { action: "claimWarranty", id: ticket.id, problem: "Port loose" });
  assert.equal(res.ok, false);
  assert.match(res.error, /14-day warranty on this repair has ended/);
  await sql`UPDATE tickets SET picked_up_at = now() - interval '13 days' WHERE id = ${ticket.id}`;
  await repairs({ action: "claimWarranty", id: ticket.id, problem: "Port loose" });
});

await test("diagnostic-only jobs have no warranty; a diagnostic plus a real repair does", async () => {
  const { ticket: diag } = await repairs({ action: "add", customerName: "Diag (fake)", phone: "8680000014", device: "iPhone 11", issues: "Diagnostic Needed", repairCost: "100", amountPaid: "100" });
  await repairs({ action: "update", id: diag.id, status: "Picked Up" });
  const res = await call(intake, { action: "claimWarranty", id: diag.id, problem: "Still broken" });
  assert.equal(res.ok, false);
  assert.match(res.error, /diagnostic-only/);
  const { ticket: both } = await repairs({ action: "add", customerName: "Diag+Fix (fake)", phone: "8680000015", device: "iPhone 11", issues: "Diagnostic Needed, Battery", repairCost: "400", amountPaid: "400" });
  await repairs({ action: "update", id: both.id, status: "Picked Up" });
  await repairs({ action: "claimWarranty", id: both.id, problem: "Battery draining fast" });
});

await test("taking a repair back off Picked Up clears its warranty clock", async () => {
  const { ticket } = await repairs({ action: "update", id: fixed.id, status: "Repaired" });
  assert.equal(ticket.pickedUpAt, null);
});

await test("repairs picked up before the column existed are backfilled from the log", async () => {
  const { ticket } = await repairs({ action: "add", customerName: "Backfill (fake)", phone: "8680000013", device: "iPad Air", issues: "Screen", repairCost: "900", amountPaid: "900" });
  await repairs({ action: "update", id: ticket.id, status: "Picked Up" });
  await sql`UPDATE tickets SET picked_up_at = NULL WHERE id = ${ticket.id}`;
  await db.exec(readFileSync(new URL("052_add_warranty_and_device_display.sql", migrations), "utf8"));
  const after = await ticketById(ticket.id);
  assert.ok(after.pickedUpAt, "backfilled");
});

// ---- Device display option ----------------------------------------------------
await test("a device can hide the parts notice; it's off by default", async () => {
  const device = await getDevice("DEVICE_FAKE_1", { userAgent: "Mozilla/5.0 (iPad)" });
  assert.equal(device.hidePartsAlert, false);
  const saved = await updateDevice({ id: device.id, hidePartsAlert: true });
  assert.equal(saved.hidePartsAlert, true);
  // Changing the name or permissions leaves it alone.
  const renamed = await updateDevice({ id: device.id, name: "Front counter", hidden: [] });
  assert.equal(renamed.hidePartsAlert, true);
  assert.equal((await updateDevice({ id: device.id, hidePartsAlert: false })).hidePartsAlert, false);
});

await test("one button turns the parts notice off (and back on) on every device, including new ones", async () => {
  await getDevice("DEVICE_FAKE_2", { userAgent: "Mozilla/5.0 (iPhone)" });
  await getDevice("DEVICE_FAKE_3", { userAgent: "Mozilla/5.0 (Windows)" });
  const changed = await setPartsAlertForAll(true);
  assert.ok(changed >= 3, String(changed));
  const all = await sql`SELECT bool_and(hide_parts_alert) AS all_hidden FROM devices`;
  assert.equal(all[0].all_hidden, true);
  await registerDevice("DEVICE_FAKE_NEW", { userAgent: "Mozilla/5.0 (Android)" });
  assert.equal((await getDevice("DEVICE_FAKE_NEW")).hidePartsAlert, true, "a device signing in later starts hidden");
  await setPartsAlertForAll(false);
  const none = await sql`SELECT bool_or(hide_parts_alert) AS any_hidden FROM devices`;
  assert.equal(none[0].any_hidden, false);
  await registerDevice("DEVICE_FAKE_NEW_2", { userAgent: "Mozilla/5.0 (Android)" });
  assert.equal((await getDevice("DEVICE_FAKE_NEW_2")).hidePartsAlert, false);
});

// ---- Invoice ↔ repair status ----------------------------------------------------
async function repairWithInvoice(name, phone) {
  const { ticket } = await repairs({ action: "add", customerName: name, phone, device: "iPhone 12", issues: "Screen Cracked / Broken", repairCost: "650" });
  const created = await ok(invoiceApi, {
    action: "create",
    billTo: { name, phone, email: "" },
    items: [{ description: "iPhone 12 screen — quote", detail: "", qty: 1, rate: 650 }],
  });
  const { invoice } = await ok(invoiceApi, { action: "update", id: created.invoice.id, invoice: { ticketIds: [ticket.id] } });
  return { ticket, invoice };
}

// A repair checked in a while ago (not the one being logged right now).
const checkedInEarlier = (id) => db.query("UPDATE tickets SET created_at = now() - interval '2 days' WHERE id = $1", [id]);

await test("saving an invoice in the editor never changes its repair's status", async () => {
  // Just checked in, and a day later (the reported case: a payment recorded on the invoice).
  const { ticket: fresh, invoice: freshInv } = await repairWithInvoice("New Check-in Client (fake)", "8680000024");
  const r1 = await ok(invoiceApi, { action: "update", id: freshInv.id, fromEditor: true, invoice: { items: [{ description: "iPhone 12 screen", detail: "", qty: 1, rate: 650 }], notes: "Logged today" } });
  assert.deepEqual(r1.repairsMoved, []);
  assert.equal((await ticketById(fresh.id)).status, "Received");

  const { ticket, invoice } = await repairWithInvoice("Paid Next Day Client (fake)", "8680000020");
  await checkedInEarlier(ticket.id);
  const r2 = await ok(invoiceApi, { action: "update", id: invoice.id, fromEditor: true, invoice: { paymentMade: 150 } });
  assert.deepEqual(r2.repairsMoved, []);
  const r3 = await ok(invoiceApi, { action: "update", id: invoice.id, fromEditor: true, invoice: { items: [{ description: "iPhone 12 screen — confirmed (OLED)", detail: "", qty: 1, rate: 700 }] } });
  assert.deepEqual(r3.repairsMoved, []);
  const after = await ticketById(ticket.id);
  assert.equal(after.status, "Received", "still where staff left it");
  assert.doesNotMatch(after.history, /Part to be Ordered/);
});

await test("repair → invoice syncs never move the status either", async () => {
  const { ticket, invoice } = await repairWithInvoice("Sync Client (fake)", "8680000022");
  const res = await ok(invoiceApi, { action: "update", id: invoice.id, invoice: { paymentMade: 100 } });
  assert.deepEqual(res.repairsMoved, []);
  assert.equal((await ticketById(ticket.id)).status, "Received");
});

console.log(`All ${passed} warranty / device display / invoice status tests passed`);

// Supplier names and costs for repairs and parts orders only reach devices
// that can see Accounting (lib/supplier-privacy.js), through the real
// api/intake.js handler and Sorin's get_repair tool.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "1234";
delete process.env.OWNER_PIN;
const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));

const { default: handler } = await import("../api/intake.js");
const { recordPartsCheckOnTicket } = await import("../lib/tickets.js");
const { isSupplierCostLine, scrubPartsOrder } = await import("../lib/supplier-privacy.js");
const { ORIN_TOOLS: TOOLS } = await import("../lib/orin/tools.js");

let ip = 0;
async function call(body) {
  const req = { method: "POST", headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/129.0", "x-forwarded-for": "10.0.1." + (++ip % 250) }, body: JSON.stringify(body) };
  let status = 200, payload;
  const res = { setHeader() { return res; }, status(c) { status = c; return res; }, json(d) { payload = d; return res; }, end() { return res; } };
  await handler(req, res);
  return { status, ...payload };
}
const register = async () => (await call({ action: "registerBrowser", pin: "1234" })).credential;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// Owner device (everything visible) and a staff device with Accounting hidden.
const owner = await register();
assert.equal((await call({ action: "setOwnerPin", pin: owner, newOwnerPin: "9999" })).ok, true);
const ownerId = (await call({ action: "deviceAccess", pin: owner })).deviceId;
await call({ action: "updateDevice", pin: owner, ownerPin: "9999", id: ownerId, hidden: [] });
const staff = await register();
const staffId = (await call({ action: "deviceAccess", pin: staff })).deviceId;
await call({ action: "updateDevice", pin: owner, ownerPin: "9999", id: staffId, hidden: ["accounting", "invoiceFigures", "dashboard", "targets"] });

const added = await call({ action: "add", pin: owner, customerName: "Ana Lee", phone: "868-555-0101", device: "Google Pixel 7", deviceColor: "Black", issues: "Screen Cracked / Broken", status: "Received", repairCost: 900 });
assert.equal(added.ok, true, added.error);
const ticketId = added.ticket.id;
await recordPartsCheckOnTicket(ticketId, { choice: "expense", expenseId: "EXP1", summary: "Parts check: paid Mobilesentrix TT$517.17 for this repair — recorded on Expenses" });
await call({ action: "update", pin: owner, id: ticketId, status: "Part Ordered" });

test("repair history keeps supplier lines for Accounting, drops them without", async () => {
  const mine = (await call({ action: "list", pin: owner })).tickets.find((t) => t.id === ticketId);
  assert.match(mine.history, /Mobilesentrix TT\$517\.17/);
  assert.equal(mine.partsCheckExpenseId, "EXP1");
  const theirs = (await call({ action: "list", pin: staff })).tickets.find((t) => t.id === ticketId);
  assert.doesNotMatch(JSON.stringify(theirs), /Mobilesentrix|517\.17|EXP1/);
  assert.match(theirs.history, /Part Ordered|status/i, "other activity is still there");
  assert.equal(theirs.partsCheck, "done");
});

test("a save from a device without Accounting comes back without supplier lines", async () => {
  const saved = await call({ action: "update", pin: staff, id: ticketId, deviceColor: "Obsidian" });
  assert.equal(saved.ok, true, saved.error);
  assert.doesNotMatch(JSON.stringify(saved.ticket), /Mobilesentrix|517\.17/);
});

test("supplier cost itself is refused without Accounting", async () => {
  assert.equal((await call({ action: "getSupplierCost", pin: staff, id: ticketId })).status, 403);
  assert.equal((await call({ action: "getSupplierCost", pin: owner, id: ticketId })).ok, true);
});

test("parts orders: no supplier, cost, invoice or payment state without Accounting", async () => {
  const made = await call({ action: "addPartsOrder", pin: owner, batchId: "B1", vendor: "MobileSentrix", shipmentName: "MobileSentrix #77", part: "Pixel 7 screen", quantity: 2, unitCost: 45.5, ticketId, sourceDocumentUrl: "https://files.example.test/parts-orders/x.pdf" });
  assert.equal(made.ok, true, made.error);
  const mine = (await call({ action: "listPartsOrders", pin: owner })).partsOrders[0];
  assert.equal(mine.vendor, "MobileSentrix");
  assert.equal(mine.unitCost, 45.5);
  const theirs = (await call({ action: "listPartsOrders", pin: staff })).partsOrders[0];
  assert.doesNotMatch(JSON.stringify(theirs), /MobileSentrix|45\.5|x\.pdf/i);
  assert.equal(theirs.shipmentName, "Supplier #77");
  assert.equal(theirs.part, "Pixel 7 screen");
  assert.equal(theirs.ticketId, ticketId);
  assert.equal(theirs.costsHidden, true);
  assert.equal(theirs.totalCost, null);
  assert.equal(theirs.unitCost, null);
});

test("parts orders: a device without Accounting can update status but not supplier or cost", async () => {
  const id = (await call({ action: "listPartsOrders", pin: owner })).partsOrders[0].id;
  const r = await call({ action: "updatePartsOrder", pin: staff, id, status: "arrived", vendor: "Someone else", unitCost: 1 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.partsOrder.vendor, "");
  const stored = (await call({ action: "listPartsOrders", pin: owner })).partsOrders[0];
  assert.equal(stored.status, "arrived");
  assert.equal(stored.vendor, "MobileSentrix");
  assert.equal(stored.unitCost, 45.5);
  const added = await call({ action: "addPartsOrder", pin: staff, part: "Battery", quantity: 1, vendor: "X", unitCost: 9 });
  assert.equal(added.ok, true, added.error);
  const row = (await call({ action: "listPartsOrders", pin: owner })).partsOrders.find((o) => o.part === "Battery");
  assert.equal(row.vendor, "");
  assert.equal(row.unitCost, 0);
});

test("parts orders: collecting a shipment's cost or reading a supplier PDF needs Accounting", async () => {
  assert.equal((await call({ action: "setPartsShipmentPaymentStatus", pin: staff, batchId: "B1", paymentStatus: "collected" })).status, 403);
  assert.equal((await call({ action: "extractPartsOrderPdf", pin: staff, pdfBase64: "JVBERi0=" })).status, 403);
});

test("Sorin get_repair leaves supplier lines out when Accounting is hidden", async () => {
  const tool = TOOLS.find((t) => t.name === "get_repair");
  const open = await tool.run({ id: ticketId }, { role: "owner", hidden: [] });
  assert.ok(open.activity.some((a) => /Mobilesentrix/.test(a.change)));
  assert.equal(open.repair.partsCheck, "expense");
  const closed = await tool.run({ id: ticketId }, { role: "owner", hidden: ["accounting"] });
  assert.doesNotMatch(JSON.stringify(closed), /Mobilesentrix|517\.17/);
  assert.equal(closed.repair.partsCheck, undefined);
  const summary = TOOLS.find((t) => t.name === "parts_orders_summary");
  assert.deepEqual(summary.access.sections.sort(), ["accounting", "partsOrders"]);
});

test("supplier line detection", () => {
  assert.equal(isSupplierCostLine("Parts check: paid A TT$1.00 for this repair — recorded on Expenses"), true);
  assert.equal(isSupplierCostLine("Supplier cost changed: A TT$1 → B TT$2"), true);
  assert.equal(isSupplierCostLine("Parts check: nothing spent on this repair"), true);
  assert.equal(isSupplierCostLine("Parts check: used iPhone 13 screen from stock"), false);
  assert.equal(isSupplierCostLine("Status: Received → Part Ordered"), false);
  assert.equal(scrubPartsOrder({ vendor: "Ifix (US)", shipmentName: "ifix (us) order" }).shipmentName, "Supplier order");
});

let failed = 0;
for (const { name, fn } of tests) {
  try { await fn(); console.log("  ok  " + name); }
  catch (err) { failed++; console.log("FAIL  " + name + "\n      " + (err.stack || err).toString().split("\n").slice(0, 4).join("\n      ")); }
}
if (failed) { console.log(`${failed} of ${tests.length} supplier-privacy tests failed`); process.exit(1); }
console.log(`All ${tests.length} supplier-privacy tests passed`);

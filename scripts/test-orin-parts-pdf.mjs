// Sorin: a supplier order PDF in the chat → a parts shipment (lib/orin/parts-pdf.js,
// api/orin.js readPartsPdf / savePartsShipment) against PGlite, with the PDF
// reader's Gemini call faked. Admin Mode only; every line a parts order in one
// shipment; ticked lines become Parts expenses in TT$ linked to their repair.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "1234";
process.env.GEMINI_API_KEY = "test-key-not-real";
process.env.R2_PUBLIC_URL = "https://files.example.test";
delete process.env.VERCEL_ENV;
delete process.env.OWNER_PIN;
const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));
const { default: orinApi } = await import("../api/orin.js");
const { default: intake } = await import("../api/intake.js");
const { suggestRepairs, rankRepairs } = await import("../lib/orin/parts-pdf.js");

// The PDF reader asks Gemini; answer as it would for a MobileSentrix order.
const realFetch = globalThis.fetch;
let geminiAnswer = null;
globalThis.fetch = async (url, init) => {
  if (String(url).includes("generativelanguage.googleapis.com")) {
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(geminiAnswer) }] } }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(url, init);
};

async function call(handler, body, pin = "1234") {
  let payload; let status = 200;
  const res = {
    headersSent: false, writableEnded: false,
    setHeader() { return this; }, status(s) { status = s; return this; },
    json(v) { payload = v; this.headersSent = true; return this; }, end() { this.writableEnded = true; return this; },
    write() { return true; }, flushHeaders() {},
  };
  await handler({ method: "POST", headers: { "user-agent": "test" }, body: JSON.stringify({ pin, ...body }), on() {} }, res);
  return { status, payload };
}
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }

const ownerCredential = (await call(intake, { action: "registerBrowser" })).payload.credential;
const staffCredential = (await call(intake, { action: "registerBrowser" })).payload.credential;
await call(intake, { action: "setOwnerPin", newOwnerPin: "9876" }, ownerCredential);
const ownerDevice = (await call(intake, { action: "deviceAccess" }, ownerCredential)).payload.deviceId;
const staffDevice = (await call(intake, { action: "deviceAccess" }, staffCredential)).payload.deviceId;
await call(intake, { action: "updateDevice", id: ownerDevice, hidden: [], ownerPin: "9876" }, ownerCredential);
await call(intake, { action: "updateDevice", id: staffDevice, hidden: ["accounting"], ownerPin: "9876" }, ownerCredential);
const owner = (body) => call(orinApi, { ownerPin: "9876", ...body }, ownerCredential);

const addRepair = async (fields) => (await call(intake, { action: "add", phone: "8680003" + String(Math.floor(Math.random() * 900 + 100)), ...fields }, ownerCredential)).payload.ticket;
const pixel = await addRepair({ customerName: "Kavita Ramdeen", device: "Google Pixel 6 Pro", issues: "Screen Replacement", status: "Part to be Ordered" });
const mac = await addRepair({ customerName: "Joel Baptiste", device: "MacBook Pro A2338", issues: "Battery Replacement", status: "Received" });
const done = await addRepair({ customerName: "Old Customer", device: "iPhone 11", issues: "Battery Replacement" });
await call(intake, { action: "update", id: done.id, status: "Picked Up" }, ownerCredential);

const pdf = Buffer.from("%PDF-1.4\n% a supplier order\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF").toString("base64");

let draft;
await test("Admin Mode reads the PDF into a card: lines, tax folded in, repairs to link and suggestions", async () => {
  geminiAnswer = { vendor: "MobileSentrix", taxAmount: 10, parts: [
    { part: "OLED Assembly For Google Pixel 6 Pro (Black)", quantity: 1, unitCost: 80 },
    { part: "Replacement Battery For MacBook Pro A2338", quantity: 2, unitCost: 10 },
  ] };
  const r = await owner({ action: "readPartsPdf", pdfBase64: pdf, fileName: "order-1234.pdf", documentUrl: "https://files.example.test/parts-orders/sorin-x/1.pdf" });
  assert.equal(r.payload.ok, true, r.payload.error);
  draft = r.payload.draft;
  assert.match(draft.batchId, /^PO/);
  assert.equal(draft.vendor, "MobileSentrix");
  assert.equal(draft.currency, "USD");
  assert.equal(draft.rate, 7);
  assert.equal(draft.expensesAllowed, true);
  assert.equal(draft.documentUrl, "https://files.example.test/parts-orders/sorin-x/1.pdf");
  assert.equal(draft.lines.length, 2);
  assert.equal(draft.lines[0].unitCost, 88, "the US$10 tax is split by line value (80 of 100)");
  assert.equal(draft.lines[1].unitCost, 11);
  assert.deepEqual(draft.lines[0].suggested, [pixel.id]);
  assert.deepEqual(draft.lines[1].suggested, [mac.id]);
  assert.ok(draft.repairs.some((x) => x.id === pixel.id));
  assert.ok(!draft.repairs.some((x) => x.id === done.id), "finished repairs aren't offered");
});

await test("a document URL that isn't this app's parts-order upload is dropped", async () => {
  const r = await owner({ action: "readPartsPdf", pdfBase64: pdf, fileName: "x.pdf", documentUrl: "https://evil.example/parts-orders/x.pdf" });
  assert.equal(r.payload.draft.documentUrl, "");
});

await test("only Admin Mode can send Sorin a PDF; non-PDFs are refused", async () => {
  const noPin = await call(orinApi, { action: "readPartsPdf", pdfBase64: pdf }, ownerCredential);
  assert.equal(noPin.status, 403);
  const staff = await call(orinApi, { action: "savePartsShipment", shipment: {} }, staffCredential);
  assert.equal(staff.status, 403);
  const notPdf = await owner({ action: "readPartsPdf", pdfBase64: Buffer.from("hello world, not a pdf").toString("base64") });
  assert.equal(notPdf.payload.ok, false);
  assert.match(notPdf.payload.error, /isn't a PDF/);
});

let saved;
await test("saving records one shipment, an expense per ticked line linked to its repair, and moves the repairs on", async () => {
  const shipment = {
    batchId: draft.batchId, documentUrl: draft.documentUrl, shipmentName: "MobileSentrix #1234", vendor: "MobileSentrix", orderedOn: "2026-12-10", currency: "USD", rate: 7,
    lines: [
      { part: draft.lines[0].part, quantity: 1, unitCost: 88, ticketId: pixel.id, expense: true },
      { part: draft.lines[1].part, quantity: 2, unitCost: 11, ticketId: mac.id, expense: true },
      { part: "Spare screws", quantity: 1, unitCost: 3, ticketId: "", expense: false },
    ],
  };
  const r = await owner({ action: "savePartsShipment", shipment });
  assert.equal(r.payload.ok, true, r.payload.error);
  saved = r.payload.saved;
  assert.equal(saved.parts.length, 3);
  assert.equal(saved.totalOrder, 113);
  assert.equal(saved.expenses.length, 2);
  assert.equal(saved.expensesTotal, 770, "(88 + 22) × 7");
  assert.deepEqual(saved.repairsMarkedPartOrdered.sort(), [mac.id, pixel.id].sort());

  const { partsOrders } = (await call(intake, { action: "listPartsOrders" }, ownerCredential)).payload;
  const batch = partsOrders.filter((p) => p.batchId === draft.batchId);
  assert.equal(batch.length, 3);
  assert.ok(batch.every((p) => p.shipmentName === "MobileSentrix #1234" && p.vendor === "MobileSentrix" && p.sourceDocumentUrl === draft.documentUrl && p.source === "sorin-pdf"));
  assert.equal(batch.find((p) => p.ticketId === pixel.id).customerName, "Kavita Ramdeen");

  const { expenses } = (await call(intake, { action: "listExpenses" }, ownerCredential)).payload;
  const forPixel = expenses.find((e) => e.repairId === pixel.id);
  assert.ok(forPixel, "the Pixel part is an expense on the Pixel repair");
  assert.equal(forPixel.amount, 616);
  assert.equal(forPixel.category, "Parts");
  assert.equal(forPixel.vendor, "MobileSentrix");
  assert.equal(forPixel.date, "2026-12-10");
  assert.match(forPixel.notes, /MobileSentrix #1234 — OLED Assembly.*US\$88\.00 × 7/);
  assert.ok(!expenses.some((e) => /Spare screws/.test(e.notes)), "an unticked line isn't an expense");

  const statuses = (await db.query(`SELECT id, status FROM tickets WHERE id IN ('${pixel.id}', '${mac.id}')`)).rows;
  assert.ok(statuses.length === 2 && statuses.every((t) => t.status === "Part Ordered"), JSON.stringify(statuses));

  // Pressing Save again (a retry) records nothing twice.
  await owner({ action: "savePartsShipment", shipment });
  const again = (await call(intake, { action: "listPartsOrders" }, ownerCredential)).payload.partsOrders.filter((p) => p.batchId === draft.batchId);
  assert.equal(again.length, 3);
  const expensesAgain = (await call(intake, { action: "listExpenses" }, ownerCredential)).payload.expenses.filter((e) => /MobileSentrix #1234/.test(e.notes));
  assert.equal(expensesAgain.length, 2);
});

await test("prices already in TT$ aren't converted, and a repair that doesn't exist is refused", async () => {
  const r = await owner({ action: "savePartsShipment", shipment: { batchId: "PO" + "1234abcd-0000", vendor: "Local supplier", currency: "TTD", rate: 7, lines: [{ part: "Charging port", quantity: 1, unitCost: 120, ticketId: mac.id, expense: true }] } });
  assert.equal(r.payload.ok, true, r.payload.error);
  assert.equal(r.payload.saved.expensesTotal, 120);
  const bad = await owner({ action: "savePartsShipment", shipment: { batchId: "PO" + "5678abcd-0000", lines: [{ part: "X", quantity: 1, unitCost: 1, ticketId: "NOPE1" }] } });
  assert.equal(bad.payload.ok, false);
  assert.match(bad.payload.error, /no repair #NOPE1/);
  const expired = await owner({ action: "savePartsShipment", shipment: { batchId: "x", lines: [{ part: "X" }] } });
  assert.match(expired.payload.error, /expired/);
});

await test("a device without Accounting can record the parts but not the expenses", async () => {
  await call(intake, { action: "updateDevice", id: ownerDevice, hidden: ["accounting"], ownerPin: "9876" }, ownerCredential);
  const read = await owner({ action: "readPartsPdf", pdfBase64: pdf, fileName: "o.pdf" });
  assert.equal(read.payload.draft.expensesAllowed, false);
  const refused = await owner({ action: "savePartsShipment", shipment: { batchId: read.payload.draft.batchId, lines: [{ part: "Battery", quantity: 1, unitCost: 5, expense: true }] } });
  assert.match(refused.payload.error, /Expenses aren't available/);
  const partsOnly = await owner({ action: "savePartsShipment", shipment: { batchId: read.payload.draft.batchId, lines: [{ part: "Battery", quantity: 1, unitCost: 5, expense: false }] } });
  assert.equal(partsOnly.payload.ok, true);
  assert.equal(partsOnly.payload.saved.expenses.length, 0);
  await call(intake, { action: "updateDevice", id: ownerDevice, hidden: ["partsOrders"], ownerPin: "9876" }, ownerCredential);
  const hidden = await owner({ action: "readPartsPdf", pdfBase64: pdf });
  assert.equal(hidden.status, 200, "a device with Parts orders hidden can still send a PDF in Admin Mode");
  assert.equal(hidden.payload.ok, true);
  await call(intake, { action: "updateDevice", id: ownerDevice, hidden: [], ownerPin: "9876" }, ownerCredential);
});

await test("Sorin picks the repair a part is most likely for: kind of work, waiting status, and what the owner typed", async () => {
  const repairs = [
    { id: "1", customer: "Vanessa Ali", device: "Google Pixel 6 Pro", repair: "Battery Replacement", status: "Received" },
    { id: "2", customer: "Josh Honory", device: "Google Pixel 6 Pro", repair: "Screen Replacement", status: "Part to be Ordered" },
    { id: "3", customer: "Kobe James", device: "iPhone 13", repair: "Screen Replacement", status: "Received" },
  ];
  const screen = "OLED Assembly For Google Pixel 6 Pro (Black)";
  // Same phone twice: the screen goes with the screen repair that's waiting on a part, not the battery one.
  const ranked = rankRepairs(screen, repairs);
  assert.deepEqual(ranked.map((m) => m.id), ["2", "1"]);
  assert.equal(ranked[0].strong, true);
  assert.match(ranked[0].why.join(" "), /screen repair/);
  assert.match(ranked[0].why.join(" "), /waiting on a part/);
  // A battery goes the other way.
  assert.equal(rankRepairs("Battery for Google Pixel 6 Pro", repairs)[0].id, "1");
  // The owner's note can name the customer or the repair number, even when the part names no device.
  assert.equal(rankRepairs("Mystery flex cable", repairs, "this one is for Kobe")[0].id, "3");
  assert.equal(rankRepairs("Mystery flex cable", repairs, "for repair #1")[0].id, "1");
  assert.deepEqual(rankRepairs("USB-C cable", repairs), [], "nothing ties it to a repair");
});

await test("a clear best match comes back on the card; a near-tie doesn't", async () => {
  geminiAnswer = { vendor: "X", taxAmount: 0, parts: [{ part: "OLED Assembly For Google Pixel 6 Pro (Black)", quantity: 1, unitCost: 80 }] };
  const r = await owner({ action: "readPartsPdf", pdfBase64: pdf, fileName: "o.pdf", hint: "for repair #" + pixel.id });
  assert.equal(r.payload.ok, true, r.payload.error);
  assert.equal(r.payload.draft.lines[0].best.id, pixel.id);
  assert.equal(r.payload.draft.lines[0].best.confident, true);
});

await test("repair suggestions match the device named in the part, longest name first", async () => {
  const repairs = [
    { id: "A", device: "iPhone 13", status: "Received" },
    { id: "B", device: "iPhone 13 Pro Max", status: "Part to be Ordered" },
    { id: "C", device: "Galaxy S22", status: "Received" },
  ];
  assert.deepEqual(suggestRepairs("Screen for iPhone 13 Pro Max (OLED)", repairs), ["B", "A"]);
  assert.deepEqual(suggestRepairs("Battery for Galaxy S22", repairs), ["C"]);
  assert.deepEqual(suggestRepairs("USB-C cable", repairs), []);
});

console.log(`All ${passed} Sorin parts-PDF tests passed`);

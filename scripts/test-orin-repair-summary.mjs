// Sorin: a repair link in the chat opens a summary card (api/orin.js
// repairSummary) — the device, its issues, status and notes; money only on a
// device allowed to see invoice figures.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "1234";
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
await call(intake, { action: "updateDevice", id: ownerDevice, hidden: [], ownerPin: "9876" }, ownerCredential);
const repairs = async (body) => { const r = await call(intake, body, ownerCredential); assert.equal(r.payload.ok, true, r.payload.error); return r.payload; };

const { ticket } = await repairs({ action: "add", customerName: "Summary Client (fake)", phone: "8680000020", device: "iPhone 14", deviceColor: "Blue", issues: "Screen Cracked / Broken, Battery", repairCost: "900", amountPaid: "300", notes: "Face ID works" });
await repairs({ action: "addTicketNote", ticketId: ticket.id, note: "Screen ordered" });

await test("the summary shows the device, issues, status and notes", async () => {
  const { payload } = await call(orinApi, { action: "repairSummary", id: ticket.id, ownerPin: "9876" }, ownerCredential);
  assert.equal(payload.ok, true, payload.error);
  const r = payload.repair;
  assert.equal(r.id, ticket.id);
  assert.equal(r.device, "iPhone 14");
  assert.equal(r.deviceColor, "Blue");
  assert.equal(r.issues, "Screen Cracked / Broken, Battery");
  assert.equal(r.customerName, "Summary Client (fake)");
  assert.ok(r.status);
  assert.equal(r.checkinNotes, "Face ID works");
  assert.equal(r.notes[0].note, "Screen ordered");
  assert.equal(Number(r.repairCost), 900);
});

await test("money stays off a device that can't see invoice figures", async () => {
  const { payload } = await call(orinApi, { action: "repairSummary", id: ticket.id }, staffCredential);
  assert.equal(payload.ok, true, payload.error);
  assert.equal(payload.repair.device, "iPhone 14");
  assert.equal("repairCost" in payload.repair, false);
});

await test("an unknown repair gives a clear error", async () => {
  const { payload } = await call(orinApi, { action: "repairSummary", id: "NOPE123" }, ownerCredential);
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Couldn't find that repair/);
});

await test("a warranty repair links back to the first repair, and the first lists its claims", async () => {
  await repairs({ action: "update", id: ticket.id, status: "Picked Up" });
  const { ticket: wr } = await repairs({ action: "claimWarranty", id: ticket.id, problem: "Touch dead spot" });
  const a = (await call(orinApi, { action: "repairSummary", id: wr.id }, ownerCredential)).payload.repair;
  assert.equal(a.warrantyOf, ticket.id);
  assert.match(a.notes[0].note, /Screen ordered/, "first repair's notes carried over");
  const b = (await call(orinApi, { action: "repairSummary", id: ticket.id }, ownerCredential)).payload.repair;
  assert.deepEqual(b.warrantyClaims, [wr.id]);
});

console.log(`All ${passed} Sorin repair summary tests passed`);

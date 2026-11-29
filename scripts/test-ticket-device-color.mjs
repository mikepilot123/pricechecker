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

async function api(body) {
  let result;
  const response = { setHeader() {}, status() { return this; }, json(value) { result = value; return this; } };
  await handler({ method: "POST", headers: {}, body: JSON.stringify({ pin: "0000", ...body }) }, response);
  assert.equal(result.ok, true, result.error);
  return result;
}

const device = { action: "add", customerName: "Anita Singh", device: "iPhone 13", issues: "Battery Issue" };
const { ticket: blue } = await api({ ...device, deviceColor: "  Midnight   Blue  ", clientRequestId: "phone-1" });
const { ticket: silver } = await api({ ...device, deviceColor: "Silver", clientRequestId: "phone-2", checkinGroup: blue.id });
const { ticket: unrecorded } = await api(device);
const { ticket: retry } = await api({ ...device, deviceColor: "Gold", clientRequestId: "phone-1" });
assert.equal(retry.id, blue.id);
assert.equal(retry.deviceColor, "Midnight Blue");
const { tickets } = await api({ action: "list" });
const colors = new Map(tickets.map((ticket) => [ticket.id, ticket.deviceColor]));
assert.equal(colors.get(blue.id), "Midnight Blue");
assert.equal(colors.get(silver.id), "Silver");
assert.equal(colors.get(unrecorded.id), "");

const { ticket: statusUpdate } = await api({ action: "update", id: blue.id, status: "In Progress" });
assert.equal(statusUpdate.deviceColor, "Midnight Blue");

const { backup } = await api({ action: "clear" });
const { tickets: restored } = await api({ action: "restoreBackup", id: backup.id });
assert.equal(restored.find((ticket) => ticket.id === blue.id).deviceColor, "Midnight Blue");

const { ticket: corrected } = await api({ action: "update", id: blue.id, deviceColor: "Black" });
assert.equal(corrected.device, "iPhone 13");
assert.equal(corrected.deviceColor, "Black");
assert.match(corrected.history, /Device color: Black/);
const { ticket: cleared } = await api({ action: "update", id: blue.id, deviceColor: "" });
assert.equal(cleared.deviceColor, "");

console.log("Device colors persist through check-in, retry, updates, and backup restore");

// Repair notes can be edited from the timeline (pencil), keep their place, and say "edited".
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

async function call(body) {
  let result;
  const response = { setHeader() {}, status() { return this; }, json(value) { result = value; return this; } };
  await handler({ method: "POST", headers: {}, body: JSON.stringify({ pin: "0000", ...body }) }, response);
  return result;
}
async function api(body) {
  const result = await call(body);
  assert.equal(result.ok, true, result.error);
  return result;
}

const { ticket } = await api({ action: "add", customerName: "Note Edit", device: "Apple Watch SE", issues: "Screen" });
const { ticket: other } = await api({ action: "add", customerName: "Other Repair", device: "iPhone 12", issues: "Battery" });
await api({ action: "addTicketNote", ticketId: ticket.id, note: "Packaged in shipping box in the blue bin" });
let { notes } = await api({ action: "addTicketNote", ticketId: ticket.id, note: "Waiting on screen" });
assert.equal(notes.length, 2);
const first = notes.find((n) => n.note.startsWith("Packaged"));
assert.equal(first.edited, null, "a new note isn't marked edited");

// Edit: new text, same note, same position, marked edited.
({ notes } = await api({ action: "updateTicketNote", ticketId: ticket.id, noteId: first.id, note: "  Packaged in shipping box, second blue bin, second row of rack  " }));
const changed = notes.find((n) => n.id === first.id);
assert.equal(changed.note, "Packaged in shipping box, second blue bin, second row of rack");
assert.equal(changed.created, first.created, "keeps its original time");
assert.ok(changed.edited, "marked edited");
assert.deepEqual(notes.map((n) => n.id), notes.map((n) => n.id), "order unchanged");
assert.equal(notes.length, 2);

// Refused: empty text, a note of another repair, a missing note.
assert.match((await call({ action: "updateTicketNote", ticketId: ticket.id, noteId: first.id, note: "   " })).error, /required/);
assert.match((await call({ action: "updateTicketNote", ticketId: other.id, noteId: first.id, note: "x" })).error, /not found/);
assert.match((await call({ action: "updateTicketNote", ticketId: ticket.id, noteId: "999999", note: "x" })).error, /not found/);
assert.equal((await api({ action: "listTicketNotes", ticketId: ticket.id })).notes.find((n) => n.id === first.id).note, changed.note, "refused edits changed nothing");

// Delete still works.
({ notes } = await api({ action: "deleteTicketNote", ticketId: ticket.id, noteId: first.id }));
assert.equal(notes.length, 1);

console.log("ticket note edit tests passed");

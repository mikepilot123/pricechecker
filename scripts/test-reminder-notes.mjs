// Reminders keep a notes log like repairs: add, edit (marked edited), delete, and a count on the list.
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

const due = new Date(Date.now() + 86400000).toISOString();
const { reminder } = await api({ action: "addReminder", title: "Call the supplier", dueAt: due, notes: "Ask about screens" });
const { reminder: other } = await api({ action: "addReminder", title: "Other reminder", dueAt: due });
assert.equal(reminder.notesCount, 0);

let { notes } = await api({ action: "addReminderNote", reminderId: reminder.id, note: "Called, no answer" });
({ notes } = await api({ action: "addReminderNote", reminderId: reminder.id, note: "  Left a voicemail  " }));
assert.deepEqual(notes.map((n) => n.note), ["Left a voicemail", "Called, no answer"], "newest first, trimmed");
let listed = (await api({ action: "listReminders" })).reminders.find((r) => r.id === reminder.id);
assert.equal(listed.notesCount, 2, "the list carries the count");
assert.equal(listed.notes, "Ask about screens", "the reminder's own note is untouched");

// Edit keeps the note's place and time, and marks it edited.
const first = notes.find((n) => n.note === "Called, no answer");
({ notes } = await api({ action: "updateReminderNote", reminderId: reminder.id, noteId: first.id, note: "Called at 10, no answer" }));
const changed = notes.find((n) => n.id === first.id);
assert.equal(changed.note, "Called at 10, no answer");
assert.equal(changed.created, first.created);
assert.ok(changed.edited);

// Refused: empty, another reminder's note, an unknown reminder.
assert.match((await call({ action: "updateReminderNote", reminderId: reminder.id, noteId: first.id, note: " " })).error, /required/);
assert.match((await call({ action: "updateReminderNote", reminderId: other.id, noteId: first.id, note: "x" })).error, /not found/);
assert.match((await call({ action: "addReminderNote", reminderId: "NOPE", note: "x" })).error, /not found/);
assert.match((await call({ action: "addReminderNote", reminderId: reminder.id, note: "  " })).error, /required/);

// Delete: only this reminder's note goes.
await api({ action: "deleteReminderNote", reminderId: other.id, noteId: first.id });
assert.equal((await api({ action: "listReminderNotes", reminderId: reminder.id })).notes.length, 2, "another reminder can't delete it");
({ notes } = await api({ action: "deleteReminderNote", reminderId: reminder.id, noteId: first.id }));
assert.deepEqual(notes.map((n) => n.note), ["Left a voicemail"]);
listed = (await api({ action: "listReminders" })).reminders.find((r) => r.id === reminder.id);
assert.equal(listed.notesCount, 1);

console.log("reminder notes tests passed");

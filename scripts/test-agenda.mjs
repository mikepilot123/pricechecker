import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
  },
});
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "0000";

const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations)
  .filter((file) => file.endsWith(".sql"))
  .sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));
const { default: handler } = await import("../api/intake.js");

async function call(body) {
  let result;
  const response = {
    setHeader() {},
    status() {
      return this;
    },
    json(value) {
      result = value;
      return this;
    },
  };
  await handler({ method: "POST", headers: {}, body: JSON.stringify({ pin: "0000", ...body }) }, response);
  return result;
}
async function api(body) {
  const result = await call(body);
  assert.equal(result.ok, true, result.error);
  return result;
}

const day = "2026-12-03",
  person = "Liana";
const params = { person, day };
const agenda = (action, fields) => api({ action, ...params, ...fields });
await db.exec(
  "INSERT INTO tickets (id,status,technician,repair_cost,amount_paid) VALUES ('ready','Repaired','Liana',700,50)",
);
for (const assignee of [person, "Marcus"])
  await api({
    action: "addReminder",
    id: assignee,
    title: "Follow up TT$25",
    assignee,
    dueAt: "2026-12-07T15:00:00Z",
  });
const { suggestions } = await agenda("listAgendaSuggestions");
assert.deepEqual(
  suggestions.map((i) => i.refId),
  ["ready", person],
);
// The Agenda page's shared shop agenda covers everyone's repairs and reminders.
const shop = await api({ action: "listAgendaSuggestions", person: "shop", day });
assert.deepEqual(shop.suggestions.map((i) => i.refId).sort(), ["Liana", "Marcus", "ready"]);
assert.deepEqual(shop.reminders.map((i) => i.refId).sort(), ["Liana", "Marcus"]);
const { agendaSuggestions, agendaFor } = await import("../lib/agenda.js");
const staff = await agendaSuggestions({ ...params, canSeeMoney: false });
assert.doesNotMatch(JSON.stringify(staff), /TT\$|"amount"|"score"/);
await agenda("addAgendaItem", { kind: "reminder", refId: person });
assert.match(
  (await call({ action: "addAgendaItem", ...params, kind: "reminder", refId: person })).error,
  /already/i,
);
await agenda("addAgendaItem", { kind: "custom", title: "Open shop" });
const { items } = await agenda("listAgenda");
const ids = items.map((i) => i.id).reverse();
await agenda("reorderAgenda", { ids });
assert.deepEqual(
  (await agenda("listAgenda")).items.map((i) => i.id),
  ids,
);
await agenda("updateAgendaItem", { id: items[0].id, done: true });
assert.equal((await api({ action: "listReminders" })).reminders.find((r) => r.id === person).done, true);
await api({ action: "deleteReminder", id: person });
assert.equal((await agenda("listAgenda")).items.find((i) => i.id === items[0].id).stale, true);
assert.doesNotMatch(JSON.stringify(await agendaFor({ ...params, canSeeMoney: false })), /TT\$|"amount"/);
// A to-do typed in (or added through Sorin) keeps its figures even where money is hidden.
await agenda("addAgendaItem", { kind: "custom", title: "Collect TT$300 from Kobe", note: "Balance $50 extra" });
const hiddenMoney = await agendaFor({ ...params, canSeeMoney: false });
const custom = hiddenMoney.find((i) => i.title.includes("Kobe"));
assert.equal(custom.title, "Collect TT$300 from Kobe");
assert.equal(custom.note, "Balance $50 extra");
await agenda("removeAgendaItem", { id: custom.id });
process.env.OWNER_PIN = "1234";
const restricted = await agenda("listAgendaSuggestions", { canSeeMoney: true });
assert.equal(restricted.canSeeMoney, false);
assert.doesNotMatch(JSON.stringify(restricted), /TT\$|"amount"|"score"/);
const owner = await agenda("listAgendaSuggestions", { ownerPin: "1234" });
assert.equal(owner.suggestions[0].amount, 650);
await agenda("fillAgenda");
await agenda("fillAgenda");
assert.equal((await agenda("listAgenda")).items.length, 3);
const past = { person, day: "2020-01-01" };
await api({ action: "addAgendaItem", ...past, kind: "custom", title: "Carry over", note: "Call supplier" });
for (let attempt = 0; attempt < 2; attempt++) await api({ action: "moveUnfinishedAgenda", ...past });
const { shopToday } = await import("../lib/cash-counts.js");
const copied = (await agenda("listAgenda", { day: shopToday() })).items.filter(
  (i) => i.title === "Carry over",
);
assert.equal(copied.length, 1);
assert.equal(copied[0].note, "Call supplier");
await db.exec("UPDATE tickets SET status='Picked Up' WHERE id='ready'");
assert.equal((await agenda("listAgenda")).items.find((i) => i.kind === "repair").stale, true);
// Enter on a to-do adds the next one right below it; a typed "1." is dropped.
const notion = { person: "shop", day: "2026-12-05" };
const first = (await api({ action: "addAgendaItem", ...notion, kind: "custom", title: "1. Post to stories" })).item;
const third = (await api({ action: "addAgendaItem", ...notion, kind: "custom", title: "Check the portal" })).item;
assert.equal(first.title, "Post to stories");
const second = (await api({ action: "addAgendaItem", ...notion, kind: "custom", title: "2) Confirm payment", after: first.id })).item;
assert.deepEqual((await api({ action: "listAgenda", ...notion })).items.map((i) => i.title), ["Post to stories", "Confirm payment", "Check the portal"]);
assert.ok(third.id && second.id);
console.log("agenda tests passed");

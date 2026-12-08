// The Supplier Contact List tab (lib/supplier-contacts.js, api/intake.js) and
// Sorin's add / update / remove tools for it, against PGlite — no network.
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

const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));

const contacts = await import("../lib/supplier-contacts.js");
const { runTool, toolsFor } = await import("../lib/orin/tools.js");
const { undoChange } = await import("../lib/orin/undo.js");
const { CHANGE_REQUEST } = await import("../lib/orin/change-tools.js");
const { changesFromUndos, editNote } = await import("../lib/orin/edits.js");
const { default: intake } = await import("../api/intake.js");

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }
async function call(body) {
  let payload;
  const res = { setHeader() {}, status() { return this; }, json(v) { payload = v; return this; }, end() { return this; } };
  await intake({ method: "POST", headers: {}, body: JSON.stringify({ pin: "1234", ...body }) }, res);
  return payload;
}

const owner = { role: "owner", hidden: [], changeIntent: true, deviceId: "dev-1" };
const staff = { role: "employee", hidden: [], changeIntent: true, deviceId: "dev-2" };
const run = async (name, input, ctx = owner) => {
  const result = await runTool(name, input, ctx);
  return { ...result, data: JSON.parse(result.content) };
};
const ok = async (name, input, ctx) => { const r = await run(name, input, ctx); assert.equal(r.isError, false, r.content); return r; };
const fails = async (name, input, ctx, pattern) => {
  const r = await run(name, input, ctx);
  assert.equal(r.isError, true, r.content);
  assert.match([r.data.error || "", ...(r.data.issues || [])].join(" "), pattern);
};

await test("the tab's actions add, list (A to Z), update and remove contacts", async () => {
  assert.deepEqual((await call({ action: "listSupplierContacts" })).contacts, []);
  const b = await call({ action: "addSupplierContact", company: "Bright Parts Ltd", contactName: "Ravi", phone: "868-555-0101", email: "ravi@brightparts.example", supplies: "iPhone screens" });
  assert.equal(b.ok, true, b.error);
  const a = await call({ action: "addSupplierContact", company: "Acme Batteries", whatsapp: "1 868 555 0102", notes: "Ships Fridays" });
  assert.equal(a.ok, true, a.error);
  const list = (await call({ action: "listSupplierContacts" })).contacts;
  assert.deepEqual(list.map((c) => c.company), ["Acme Batteries", "Bright Parts Ltd"]);
  assert.equal(list[1].supplies, "iPhone screens");
  const updated = await call({ action: "updateSupplierContact", id: b.contact.id, phone: "868-555-0999" });
  assert.equal(updated.contact.phone, "868-555-0999");
  assert.equal(updated.contact.email, "ravi@brightparts.example", "fields not sent are kept");
  const cleared = await call({ action: "updateSupplierContact", id: b.contact.id, contactName: "" });
  assert.equal(cleared.contact.contactName, "", "an empty field is cleared");
  assert.equal((await call({ action: "listSupplierContacts", query: "5550102" })).contacts.length, 1, "search by phone digits");
  assert.equal((await call({ action: "listSupplierContacts", query: "screens bright" })).contacts.length, 1, "search by several words");
  const removed = await call({ action: "deleteSupplierContact", id: a.contact.id });
  assert.equal(removed.deletedId, a.contact.id);
  assert.deepEqual((await call({ action: "listSupplierContacts" })).contacts.map((c) => c.company), ["Bright Parts Ltd"]);
});

await test("a contact needs a company, a real email, and a company isn't listed twice", async () => {
  assert.match((await call({ action: "addSupplierContact", phone: "123" })).error, /company name/);
  assert.match((await call({ action: "addSupplierContact", company: "X Co", email: "not-an-email" })).error, /valid email/);
  assert.match((await call({ action: "addSupplierContact", company: "bright parts ltd" })).error, /already on the list/);
  const other = (await call({ action: "addSupplierContact", company: "Zed Supplies" })).contact;
  assert.match((await call({ action: "updateSupplierContact", id: other.id, company: "Bright Parts Ltd" })).error, /already on the list/);
  assert.match((await call({ action: "updateSupplierContact", id: other.id, company: "" })).error, /company name/);
  assert.match((await call({ action: "updateSupplierContact", id: "nope", phone: "1" })).error, /not found/);
  await call({ action: "deleteSupplierContact", id: other.id });
});

await test("Sorin can add, update and remove — each with an Undo that puts it back", async () => {
  const names = (ctx) => toolsFor(ctx).map((t) => t.name);
  for (const name of ["supplier_contacts", "add_supplier_contact", "update_supplier_contact", "remove_supplier_contact"]) assert.ok(names(staff).includes(name), name + " is open to staff by default");
  for (const said of ["Add Digicel to the supplier list", "update Bright Parts' phone to 555-1234", "remove Acme from the supplier contact list"]) assert.ok(CHANGE_REQUEST.test(said), said);

  const added = await ok("add_supplier_contact", { company: "Digicel Trinidad", contactName: "Anna", phone: "868-555-0100", email: "anna@digicel.example", supplies: "SIM cards" });
  assert.equal(added.data.added, true);
  const id = added.data.contact.id;
  assert.equal((await contacts.getSupplierContact(id)).email, "anna@digicel.example");
  assert.ok(added.undo?.payload, "has an undo");

  const looked = await ok("supplier_contacts", { query: "digicel" });
  assert.equal(looked.data.total, 1);
  assert.equal(looked.data.contacts[0].phone, "868-555-0100");
  assert.ok(!("whatsapp" in looked.data.contacts[0]), "empty details aren't listed");

  const changed = await ok("update_supplier_contact", { id, phone: "868-555-7777", notes: "Call before 4pm" });
  assert.deepEqual(changed.data.changes, { phone: { was: "868-555-0100", now: "868-555-7777" }, notes: { was: "", now: "Call before 4pm" } });
  assert.equal((await ok("update_supplier_contact", { id, phone: "868-555-7777" })).data.unchanged, true, "same value: nothing changes");
  await fails("update_supplier_contact", { id }, owner, /at least one field/);
  assert.match((await undoChange(changed.undo, owner)).message, /back/);
  const reverted = await contacts.getSupplierContact(id);
  assert.equal(reverted.phone, "868-555-0100");
  assert.equal(reverted.notes, "");

  const removed = await ok("remove_supplier_contact", { id });
  assert.equal(removed.data.company, "Digicel Trinidad");
  await assert.rejects(contacts.getSupplierContact(id), /not found/);
  assert.match((await undoChange(removed.undo, owner)).message, /Digicel Trinidad back/);
  assert.equal((await contacts.getSupplierContact(id)).email, "anna@digicel.example", "restored with its details");

  // Undoing an add takes it off the list again.
  assert.match((await undoChange(added.undo, owner)).message, /Removed/);
  await assert.rejects(contacts.getSupplierContact(id), /not found/);
  // …and it can't be restored on top of a company added again since.
  const again = await contacts.addSupplierContact({ company: "Digicel Trinidad" });
  await assert.rejects(contacts.restoreSupplierContact({ id }), /added to the list again/);
  await contacts.deleteSupplierContact({ id: again.id });
});

await test("Sorin's changes follow the permission, need an asked-for change, and edits update rather than duplicate", async () => {
  await fails("add_supplier_contact", { company: "Nope Co" }, { ...staff, perms: { manageSupplierContacts: "off" } }, /Not permitted/);
  await fails("remove_supplier_contact", { id: "x" }, { ...staff, perms: { manageSupplierContacts: "owner" } }, /Not permitted/);
  await fails("add_supplier_contact", { company: "Nope Co" }, { ...owner, changeIntent: false }, /didn.t ask for a change/);
  await fails("add_supplier_contact", { company: "Bad Mail", email: "nope" }, owner, /valid email/);
  assert.equal((await contacts.listSupplierContacts({ query: "Nope Co" })).length, 0);

  // An edited request: what the earlier answer added is updated, not added twice.
  const first = await ok("add_supplier_contact", { company: "Edit Me Ltd", phone: "111" });
  const changes = changesFromUndos([first.undo]);
  assert.deepEqual(changes.map((c) => [c.kind, c.created]), [["supplier contact", true]]);
  assert.match(editNote(changes), /update_supplier_contact/);
  const editing = { pending: [{ kind: "supplier contact", id: first.data.contact.id, updated: false }] };
  await fails("add_supplier_contact", { company: "Edit Me Limited" }, { ...owner, editing }, /Update that supplier contact with update_supplier_contact/);
  await ok("update_supplier_contact", { id: first.data.contact.id, company: "Edit Me Limited" }, { ...owner, editing });
  assert.equal(editing.pending[0].updated, true);
  await contacts.deleteSupplierContact({ id: first.data.contact.id });
});

await test("the page and the app know about the tab", async () => {
  const { PAGES } = await import("../lib/orin/pages.js");
  assert.ok(PAGES.some((p) => p.key === "supplierContacts"));
  const { pageContext } = await import("../lib/orin/pages.js");
  await contacts.addSupplierContact({ company: "Snapshot Co" });
  assert.match(await pageContext("supplierContacts", { role: "employee", hidden: [] }), /Snapshot Co/);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /data-target="supplierContacts"[^>]*>[^]*?Supplier Contact List<\/button>/);
  assert.match(html, /id="view-supplierContacts"/);
  assert.match(readFileSync(new URL("../sw.js", import.meta.url), "utf8"), /assets\/supplier-contacts\.js/);
});

console.log(`${passed} supplier contact tests passed`);
process.exit(0);

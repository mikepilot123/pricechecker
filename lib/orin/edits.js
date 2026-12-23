// Editing a question Sorin already acted on ("edit and resend" on the person's
// own chat message). The edited request replaces the old one, so whatever the
// old answer created or changed should be UPDATED to match — not created a
// second time. Each answer keeps a short list of what it changed (from the
// same signed undo tokens the chat's Undo buttons use); an edit reads that
// list back, tells Sorin about it, and holds back a new record of the same
// kind until the earlier one has been updated.
import { listReminders } from "../reminders.js";
import { listAppointments } from "../appointments.js";
import { listLeads } from "../leads.js";
import { getSupplierContact } from "../supplier-contacts.js";
import { getExpense } from "../expenses.js";

// What each undo type says was changed, and how to change it again.
const KINDS = {
  reminderNew: { kind: "reminder", created: true },
  reminder: { kind: "reminder" },
  appointmentNew: { kind: "appointment", created: true },
  appointment: { kind: "appointment" },
  leadNew: { kind: "lead", created: true },
  supplierContactNew: { kind: "supplier contact", created: true },
  supplierContact: { kind: "supplier contact" },
  lead: { kind: "lead" },
  expenseNew: { kind: "expense", created: true },
  repair: { kind: "repair" },
  parts: { kind: "parts order" },
  price: { kind: "price" },
  priceCategory: { kind: "price list" }, priceModelRenamed: { kind: "price list" }, priceOptionRenamed: { kind: "price list" },
  priceModelRemoved: { kind: "price list" }, priceSearch: { kind: "price list" },
  stock: { kind: "stock" },
};
const UPDATE_WITH = {
  reminder: "update_reminder", appointment: "update_appointment", lead: "update_lead", "supplier contact": "update_supplier_contact",
  expense: "draft_expense_update (expenseId)", repair: "the set_repair_* / update_repair_details tools",
  "parts order": "set_parts_order_status", price: "update_price", "price list": "the merge / move / rename price list tools", stock: "update_inventory",
};
// Tools that make a new record of a kind, and tools that change an existing one (and which field holds its id).
const CREATES = { create_reminder: "reminder", book_appointment: "appointment", create_lead: "lead", add_supplier_contact: "supplier contact", log_expense: "expense" };
const UPDATES = { update_reminder: ["reminder", "id"], update_appointment: ["appointment", "id"], update_lead: ["lead", "id"], update_supplier_contact: ["supplier contact", "id"], draft_expense_update: ["expense", "expenseId"] };
const STILL_THERE = {
  reminder: async (id) => (await listReminders()).some((r) => r.id === id),
  appointment: async (id) => (await listAppointments()).some((a) => a.id === id),
  lead: async (id) => (await listLeads()).some((l) => l.id === id),
  "supplier contact": async (id) => { try { await getSupplierContact(id); return true; } catch (_) { return false; } },
  expense: async (id) => { try { await getExpense(id); return true; } catch (_) { return false; } },
};

/** One answer's changes, from its undo tokens: [{ kind, created, ids, label }]. */
export function changesFromUndos(undos) {
  const out = [];
  for (const token of undos || []) {
    let payload;
    try { payload = JSON.parse(token.payload); } catch (_) { continue; }
    const def = KINDS[payload?.type];
    if (!def) continue;
    const d = payload.data || {};
    const ids = Array.isArray(d.ids) ? d.ids.map(String) : d.id != null ? [String(d.id)] : d.key ? [String(d.key)] : d.model ? [`${d.model}${d.type ? " " + d.type : ""}`] : [];
    out.push({ kind: def.kind, created: !!def.created, ids: ids.slice(0, 20), label: String(token.label || "").slice(0, 120) });
  }
  return out;
}

/**
 * The note added to an edited request, or "" when the earlier answer changed nothing.
 * `changes` are the replaced answers' changes, oldest first.
 */
export function editNote(changes) {
  if (!changes?.length) return "";
  const lines = changes.map((c) => `- ${c.created ? "Created" : "Changed"} ${c.kind} ${c.ids.join(", ")}${c.label ? ` (Undo label: ${c.label})` : ""} — change it with ${UPDATE_WITH[c.kind] || "its update tool"}`);
  return `[This message is the person's EDIT of their previous request, which replaces it. Your answer to the previous version already made these changes in the app:\n${lines.join("\n")}\nMake those same records match the edited request: update them with their update tools instead of creating new ones. Only create a new record if the edited request asks for one in addition. If the edit means a created record isn't wanted any more, say so and that its Undo button (or the person) can remove it — don't silently leave or duplicate it. Say plainly what you updated.]`;
}

/** Tracking for one edited request: what may be updated, and what has been. */
export function editTracker(changes) {
  const pending = [];
  for (const c of changes || []) {
    if (!c.created || !STILL_THERE[c.kind]) continue;
    for (const id of c.ids) pending.push({ kind: c.kind, id, updated: false });
  }
  return { pending };
}

/**
 * Before a tool runs during an edited request: a new reminder/appointment/lead/
 * expense is held back while the one the earlier answer created still exists
 * and hasn't been updated yet. Resolves to an error message, or "".
 */
export async function guardEditedCreate(name, tracker) {
  const kind = CREATES[name];
  if (!kind || !tracker?.pending?.length) return "";
  for (const p of tracker.pending) {
    if (p.kind !== kind || p.updated) continue;
    if (!(await STILL_THERE[kind](p.id).catch(() => false))) { p.updated = true; continue; } // removed since: nothing to update
    const updateTool = UPDATE_WITH[kind];
    return `This is an edit of an earlier request, and your earlier answer already created ${kind} ${p.id}. Update that ${kind} with ${updateTool} to match the edited request instead of creating another. (Once it's updated, you may create an additional ${kind} if the edited request really asks for one more.)`;
  }
  return "";
}

/** After a tool ran during an edited request: an update to a pending record counts as handled. */
export function noteEditedUpdate(name, input, tracker) {
  const spec = UPDATES[name];
  if (!spec || !tracker?.pending?.length) return;
  const [kind, field] = spec;
  const id = String(input?.[field] ?? "");
  for (const p of tracker.pending) if (p.kind === kind && p.id === id) p.updated = true;
}

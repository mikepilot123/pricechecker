// Undo for the changes Sorin makes straight away (the command bar's "Undo"
// button, and the same card in chat). A change tool returns a signed token
// describing how to put things back; undoChange() checks it was issued to this
// device recently, that the permission it needs is still on, and that the
// record hasn't moved on since, then reverts it. Notes aren't undoable (Sorin
// can't delete notes, by design) and neither are money drafts, which the owner
// confirms on a card anyway.
import { randomUUID } from "node:crypto";
import { signPublicLink, validPublicLink } from "../security.js";
import { updateTicket } from "../tickets.js";
import { deleteExpense } from "../expenses.js";
import { deleteReminder, updateReminder } from "../reminders.js";
import { deleteAppointment, updateAppointment } from "../appointments.js";
import { deleteLead, updateLead } from "../leads.js";
import { deleteSupplierContact, restoreSupplierContact, updateSupplierContact } from "../supplier-contacts.js";
import { updatePartsOrder } from "../parts-orders.js";
import { deleteCommonSearch, listShopPrices, priceModelKey, renameCommonSearch, renamePriceModel, renamePriceOptions, restorePriceModel, saveCommonSearch, savePriceModels, setPriceCategory } from "../prices.js";
import { adjustInventoryItem, listInventory } from "../inventory.js";
import { may, permissionDef } from "./permissions.js";

const MAX_AGE_MS = 30 * 60_000;
const SCOPE = "sorin-undo";

/** The fields of `record` named in `keys` (what a change is about to overwrite). */
export function previousValues(record, keys) {
  return Object.fromEntries(keys.filter((k) => record && k in record).map((k) => [k, record[k]]));
}

/** A signed undo token for a change just made. `label` is what the button says it will do. */
export function signUndo({ type, perm, data, label }, ctx) {
  const payload = JSON.stringify({ type, perm, data, deviceId: ctx.deviceId, createdAt: Date.now(), id: randomUUID() });
  return { payload, signature: signPublicLink(SCOPE, payload), label };
}

const REVERTS = {
  // Expenses Sorin saved straight away: taken out again (the same delete the Expenses page does).
  async expenseNew({ ids }) {
    for (const id of ids) await deleteExpense({ id });
    return ids.length === 1 ? "Removed the expense." : `Removed the ${ids.length} expenses.`;
  },
  // A repair's status, technician, due date or details: back to what they were,
  // unless the repair has been changed again since.
  async repair({ id, previous, version }) {
    await updateTicket({ id, ...previous, expectedVersion: version });
    return `Put repair #${id} back as it was.`;
  },
  async reminderNew({ id }) { await deleteReminder({ id }); return "Removed the reminder."; },
  async reminder({ id, previous }) { await updateReminder({ id, ...previous }); return "Restored the reminder."; },
  async appointmentNew({ id }) { await deleteAppointment({ id }); return "Removed the appointment."; },
  async appointment({ id, previous }) { await updateAppointment({ id, ...previous }); return "Restored the appointment."; },
  async leadNew({ id }) { await deleteLead({ id }); return "Removed the lead."; },
  async lead({ id, previous }) { await updateLead({ id, ...previous }); return "Restored the lead."; },
  async supplierContactNew({ id }) { await deleteSupplierContact({ id }); return "Removed the supplier contact."; },
  async supplierContact({ id, previous }) { await updateSupplierContact({ id, ...previous }); return "Put the supplier's details back."; },
  async supplierContactRemoved({ id }) { const back = await restoreSupplierContact({ id }); return `Put ${back.company} back on the Supplier Contact List.`; },
  async parts({ id, previous }) { await updatePartsOrder({ id, ...previous }); return "Restored the parts order status."; },
  // A price: back to the old amount, or (for one that was added) taken off again.
  async price({ model, brand, type, previous, newModel }) {
    const models = newModel
      ? [{ name: model, brand, deleted: true }]
      : [{ name: model, brand, entries: [{ type, value: previous }] }];
    await savePriceModels({ models });
    return newModel ? `Removed ${model} from the Prices tab.` : previous ? `Put the ${model} ${type} price back to ${previous}.` : `Took the ${type} price off ${model}.`;
  },
  // Categories: each model back where it was, unless it has been moved again since.
  async priceCategory({ into, previous }) {
    const now = new Map((await listShopPrices()).map((m) => [priceModelKey(m.name), m.brand]));
    let moved = 0;
    for (const [brand, names] of previous) {
      moved += await setPriceCategory(names.filter((name) => now.get(priceModelKey(name)) === into), brand);
    }
    return `Put ${moved} device${moved === 1 ? "" : "s"} back in ${previous.length === 1 ? previous[0][0] : "their old categories"}.`;
  },
  async priceModelRenamed({ from, to }) {
    const rows = await listShopPrices();
    const row = rows.find((m) => priceModelKey(m.name) === priceModelKey(to));
    if (!row) throw new Error(`${to} isn't on the Prices tab any more.`);
    if (priceModelKey(from) !== priceModelKey(to) && rows.some((m) => priceModelKey(m.name) === priceModelKey(from))) throw new Error(`There's a new ${from} on the Prices tab now.`);
    await renamePriceModel(row, from);
    return `Renamed ${to} back to ${from}.`;
  },
  async priceOptionRenamed({ to, previous }) {
    const rows = new Map((await listShopPrices()).map((m) => [priceModelKey(m.name), m]));
    const changes = [];
    for (const [from, names] of previous) for (const name of names) {
      const row = rows.get(priceModelKey(name));
      const price = row?.prices.find((p) => p.type === to);
      if (price && !row.prices.some((p) => p.type === from)) changes.push({ name: row.name, brand: row.brand, from: to, to: from, value: price.value });
    }
    await renamePriceOptions(changes);
    return `Put the old name back on ${changes.length} device${changes.length === 1 ? "" : "s"}.`;
  },
  async priceModelRemoved({ model }) {
    await restorePriceModel({ name: model });
    return `Put ${model} back on the Prices tab.`;
  },
  async priceSearch({ action, query, label }) {
    if (action === "add") await deleteCommonSearch({ query });
    else if (action === "remove") await saveCommonSearch({ query, label });
    else await renameCommonSearch({ query, label });
    return "Put the saved searches back as they were.";
  },
  // Stock: only while the count is still what the change left it at.
  async stock({ key, delta, after, label }) {
    const item = (await listInventory()).items.find((i) => i.key === key);
    if (!item) throw new Error("That item isn't in Inventory any more.");
    if (item.quantity !== after) throw new Error(`The count changed since (now ${item.quantity}), so Sorin won't undo it automatically — adjust it in Inventory.`);
    const moved = await adjustInventoryItem(key, -delta, { reason: "Sorin undo" });
    return `Put ${label} back to ${moved.quantity}.`;
  },
};

export async function undoChange(raw, ctx) {
  const { payload, signature } = raw || {};
  if (typeof payload !== "string" || payload.length > 60000 || !validPublicLink(SCOPE, payload, signature)) {
    throw new Error("This can't be undone any more.");
  }
  const { type, perm, data, deviceId, createdAt } = JSON.parse(payload);
  if (deviceId !== ctx.deviceId) throw new Error("This belongs to another device.");
  if (Date.now() - createdAt > MAX_AGE_MS) throw new Error("It's been too long to undo this automatically.");
  const section = permissionDef(perm)?.section;
  if (!may(ctx.perms, perm, ctx.role) || (section && (ctx.hidden || []).includes(section))) throw new Error("Undoing this isn't permitted on this device.");
  const revert = REVERTS[type];
  if (!revert) throw new Error("This can't be undone any more.");
  return { message: await revert(data) };
}

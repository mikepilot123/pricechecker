// What Sorin may change — one entry per editing ability, shown as a list in
// Sorin settings ("What Sorin can change"). Each is "everyone", "owner" (owner
// sessions only) or "off". ownerOnly entries can't be given to staff.
// Except notes (added as soon as asked), every change is draft-and-confirm:
// Sorin prepares a card and nothing changes until someone taps Confirm/Save.

export const PERMISSION_LEVELS = ["everyone", "owner", "off"];

export const PERMISSION_CATALOG = [
  // Notes
  { key: "repairNotes", group: "Notes", label: "Add notes to repairs", hint: "Internal notes starting \"Sorin:\" — also the chat's Save as note. Added straight away when asked.", default: "everyone" },
  { key: "leadNotes", group: "Notes", label: "Add notes to leads", hint: "Notes on enquiries in Leads. Added straight away when asked.", default: "everyone" },
  // Repairs
  { key: "repairStatus", group: "Repairs", label: "Change a repair's status", hint: "e.g. Received → In Progress → Repaired.", default: "everyone" },
  { key: "repairTechnician", group: "Repairs", label: "Assign a technician", hint: "Who the repair is assigned to.", default: "everyone" },
  { key: "repairDueDate", group: "Repairs", label: "Set a repair's due date", hint: "When the repair should be ready.", default: "everyone" },
  { key: "repairDetails", group: "Repairs", label: "Update repair details", hint: "Customer name, phone, email, device and issues.", default: "everyone" },
  { key: "repairPrice", group: "Repairs", label: "Change a repair's price", hint: "What the repair costs the client (not payments — record those yourself).", default: "owner" },
  // Appointments
  { key: "addAppointment", group: "Appointments", label: "Book appointments", hint: "Client, device, date and time.", default: "everyone" },
  { key: "updateAppointment", group: "Appointments", label: "Reschedule or update appointments", hint: "Date, time, technician, or mark completed / cancelled.", default: "everyone" },
  // Reminders
  { key: "addReminder", group: "Reminders", label: "Create reminders", hint: "A to-do with an optional due time, person and repair.", default: "everyone" },
  { key: "updateReminder", group: "Reminders", label: "Complete or change reminders", hint: "Tick off, reschedule or reassign. Cash-to-collect reminders stay manual.", default: "everyone" },
  // Leads
  { key: "addLead", group: "Leads", label: "Add leads", hint: "A new enquiry with its device, issue and source.", default: "everyone" },
  { key: "updateLead", group: "Leads", label: "Update leads", hint: "Status, follow-up date, quote and details.", default: "everyone" },
  // Parts orders
  { key: "updatePartsOrder", group: "Parts orders", label: "Update parts order status", hint: "Ordered, arrived, backordered or cancelled.", default: "everyone", section: "partsOrders" },
  // Expenses & money (owner sessions only)
  { key: "addExpenses", group: "Expenses & money", label: "Prepare new expenses", hint: "Sorin fills in an expense card for you to check and save.", default: "owner", ownerOnly: true },
  { key: "editExpenses", group: "Expenses & money", label: "Change existing expenses", hint: "Amount, date, category, who was paid or notes — shown as old → new.", default: "owner", ownerOnly: true },
  { key: "editWithdrawals", group: "Expenses & money", label: "…including expenses from bank or cash withdrawals", hint: "Saving also changes the withdrawal on the Bank account page.", default: "owner", ownerOnly: true, parent: "editExpenses" },
  { key: "editSupplierCosts", group: "Expenses & money", label: "…including repair supplier costs", hint: "Saving also updates that repair's Supplier cost.", default: "owner", ownerOnly: true, parent: "editExpenses" },
  { key: "linkRepairs", group: "Expenses & money", label: "Link expenses to repairs", hint: "So the repair's spend and profit include them.", default: "owner", ownerOnly: true },
  { key: "bankTransaction", group: "Expenses & money", label: "Record cash or bank deposits and withdrawals", hint: "Adds an entry on the Bank account page (a withdrawal also becomes an expense).", default: "off", ownerOnly: true },
];

export const PERMISSION_KEYS = PERMISSION_CATALOG.map((p) => p.key);
const BY_KEY = new Map(PERMISSION_CATALOG.map((p) => [p.key, p]));
export const permissionDef = (key) => BY_KEY.get(key);

/** One stored value → a valid level ("everyone" | "owner" | "off"). Booleans are the older format. */
export function levelFrom(key, value, fallback) {
  const def = BY_KEY.get(key);
  let level = value === true ? (def?.ownerOnly ? "owner" : "everyone") : value === false ? "off" : PERMISSION_LEVELS.includes(value) ? value : fallback;
  if (def?.ownerOnly && level === "everyone") level = "owner";
  return level;
}

/** May a session with this role use this permission? Missing settings mean yes (defaults). */
export function may(perms, key, role) {
  const v = perms?.[key];
  if (v === undefined) {
    const def = BY_KEY.get(key);
    if (!def) return true;
    return def.default === "everyone" || (def.default === "owner" && role === "owner");
  }
  if (v === true) return true;
  if (v === false) return false;
  if (BY_KEY.get(key)?.parent && !may(perms, BY_KEY.get(key).parent, role)) return false;
  return v === "everyone" || (v === "owner" && role === "owner");
}

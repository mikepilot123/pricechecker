// What Sorin may change — one entry per editing ability, shown as a list in
// Sorin settings ("What Sorin can change"). Each is "everyone", "owner" (owner
// sessions only) or "off". ownerOnly entries can't be given to staff.
// Non-financial edits apply when requested. Financial edits require confirmation.

export const PERMISSION_LEVELS = ["everyone", "owner", "off"];

export const PERMISSION_CATALOG = [
  // Notes
  { key: "repairNotes", group: "Notes", label: "Add notes to repairs", hint: "Internal notes starting \"Sorin:\" — also the chat's Save as note. Added straight away when asked.", default: "everyone" },
  { key: "leadNotes", group: "Notes", label: "Add notes to leads", hint: "Notes on enquiries in Leads. Added straight away when asked.", default: "everyone" },
  // Repairs
  { key: "repairStatus", group: "Repairs", label: "Change a repair's status", hint: "e.g. Received → In Progress → Repaired. Changes that affect recorded sales require owner confirmation.", default: "everyone" },
  { key: "repairTechnician", group: "Repairs", label: "Assign a technician", hint: "Who the repair is assigned to.", default: "everyone" },
  { key: "repairDueDate", group: "Repairs", label: "Set a repair's due date", hint: "When the repair should be ready.", default: "everyone" },
  { key: "repairDetails", group: "Repairs", label: "Update repair details", hint: "Customer name, phone, email, device and issues.", default: "everyone" },
  { key: "repairPrice", group: "Repairs", label: "Change a repair's price", hint: "What the repair costs the client (not payments — record those yourself).", default: "owner", ownerOnly: true },
  { key: "checkInRepair", group: "Repairs", label: "Check in new repairs", hint: "\"New repair: Vanessa, iPhone 13, black, cracked screen\" — Sorin fills in the check-in and you confirm it on a card before the repair is logged.", default: "everyone" },
  { key: "recordPayment", group: "Repairs", label: "Record repair payments", hint: "\"Kobe paid $300 cash for the charging port\" — cash or bank transfer, confirmed on a card. It goes to Cash on hand or the Bank account and onto the repair's invoice, the same as Record payment in the repair window.", default: "everyone" },
  // Appointments
  { key: "addAppointment", group: "Appointments", label: "Book appointments", hint: "Client, device, date and time.", default: "everyone" },
  { key: "updateAppointment", group: "Appointments", label: "Reschedule or update appointments", hint: "Date, time, technician, or mark completed / cancelled.", default: "everyone" },
  // Reminders
  { key: "addReminder", group: "Reminders", label: "Create reminders", hint: "A to-do with an optional due time, person and repair.", default: "everyone" },
  { key: "updateReminder", group: "Reminders", label: "Complete or change reminders", hint: "Tick off, reschedule or reassign. Cash-to-collect reminders stay manual.", default: "everyone" },
  { key: "manageAgenda", group: "Agenda", label: "Manage Agenda tasks", hint: "Add, edit, remove, complete, reorder or plan the shop’s Agenda.", default: "everyone" },
  // Leads
  { key: "addLead", group: "Leads", label: "Add leads", hint: "A new enquiry with its device, issue and source.", default: "everyone" },
  { key: "updateLead", group: "Leads", label: "Update leads", hint: "Status, follow-up date and details. An owner confirms quote changes.", default: "everyone" },
  // Supplier Contact List
  { key: "manageSupplierContacts", group: "Supplier contacts", label: "Add, update and remove supplier contacts", hint: "The Supplier Contact List tab: a supplier's company, contact person, phone, WhatsApp, email, website, address and what they supply. Saved straight away, with an Undo button.", default: "everyone" },
  // Parts orders
  { key: "updatePartsOrder", group: "Parts orders", label: "Update parts order status", hint: "Ordered, arrived, backordered or cancelled.", default: "everyone", section: "partsOrders" },
  // Prices tab
  { key: "editPrices", group: "Prices", label: "Change prices", hint: "Update a listed repair price on the Prices tab, e.g. iPhone 13 OLED Screen → 950. Sorin says what it was and what it is now.", default: "owner" },
  { key: "addPrices", group: "Prices", label: "Add prices", hint: "Add a repair price to a model on the Prices tab, or a new model with its first price.", default: "owner" },
  { key: "organizePrices", group: "Prices", label: "Organise the price list", hint: "Merge or rename categories (e.g. Apple, Apple Watch and Apple watch into one), move devices between them, rename devices and repair options, and manage saved searches. Saved straight away, with an Undo button.", default: "owner" },
  { key: "removePrices", group: "Prices", label: "Remove prices and devices", hint: "Take one repair price off a device, or a whole device off the Prices tab. Saved straight away, with an Undo button.", default: "owner" },
  // Inventory
  { key: "updateInventory", group: "Inventory", label: "Update stock quantities", hint: "Add or remove stock, or set the count, for an item already in Inventory.", default: "everyone" },
  { key: "addInventory", group: "Inventory", label: "Add new stock items", hint: "A new item in an existing Inventory section, with its starting quantity.", default: "everyone" },
  // Invoices (owner sessions only; the owner confirms each one)
  { key: "createInvoice", group: "Invoices", label: "Create invoices", hint: "Sorin prepares an invoice — customer, lines and prices, or from a repair — and you confirm it before it's created. Emailing it is a separate permission. Works on every device, including ones that hide invoice figures.", default: "everyone" },
  { key: "editInvoice", group: "Invoices", label: "Edit existing invoices", hint: "Sorin updates an invoice straight from chat when asked — customer details, dates, notes and lines (description, quantity, price). A linked repair's price follows the invoice, as in the invoice editor. Payments stay with the repair's Record payment. Works on every device, including ones that hide invoice figures.", default: "everyone" },
  { key: "emailReady", group: "Repairs", label: "Email \"ready for collection\" notices", hint: "When asked, Sorin prepares the shop's usual \"great news, your device is repaired\" email for a repair — customer's address, device, balance due and where to collect — and you tap Send on the card. Sent from your linked mailbox; a note is added to the repair. Works on every device.", default: "everyone" },
  { key: "emailInvoice", group: "Invoices", label: "Email invoices", hint: "When asked, Sorin emails the invoice straight from chat — to the customer's address (or one you give), from your linked mailbox, PDF attached — and tells you it went. Works on every device, including ones that hide invoice figures.", default: "everyone" },
  // Expenses & money (owner sessions only)
  { key: "addExpenses", group: "Expenses & money", label: "Add new expenses", hint: "Sorin saves the expense you describe straight away and shows an Undo button; a batch is saved the same way.", default: "owner", ownerOnly: true },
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

/** Enforce the catalog default, role restriction and any parent permission. */
export function may(perms, key, role) {
  const def = permissionDef(key);
  if (!def || (def.parent && !may(perms, def.parent, role))) return false;
  const level = levelFrom(key, perms?.[key], def.default);
  return level === "everyone" || (level === "owner" && role === "owner");
}

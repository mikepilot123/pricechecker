import { addAgendaItem, addAgendaTasks, agendaFor, fillAgendaFromSuggestions, moveUnfinished, removeAgendaItem, reorderAgenda, updateAgendaItem, SHOP_AGENDA } from "../agenda.js";
import { invoiceCatalogLines, shopRepairType } from "./catalog-pricing.js";
import { listShopPrices, priceModelKey, savePriceModels } from "../prices.js";
import { addInventoryItem, adjustInventoryItem, listInventory } from "../inventory.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sql } from "../db.js";
import { signPublicLink, validPublicLink } from "../security.js";
import { addTicketNote, addTicketOnce, getTicketById, listTechnicians, listTicketNotes, TICKET_STATUSES, updateTicket } from "../tickets.js";
import { repairLabels } from "../repair-labels.js";
import { addAppointment, listAppointments, updateAppointment, APPOINTMENT_STATUSES } from "../appointments.js";
import { addReminder, listReminders, updateReminder } from "../reminders.js";
import { addLead, LEAD_STATUSES, listLeads, updateLead } from "../leads.js";
import { addSupplierContact, deleteSupplierContact, getSupplierContact, listSupplierContacts, updateSupplierContact } from "../supplier-contacts.js";
import { getPartsOrder, listPartsOrders, updatePartsOrder } from "../parts-orders.js";
import { addBankTransaction, depositRepairPayment } from "../bank-transactions.js";
import { linkAccountEntry } from "../payment-log.js";
import { syncInvoicePaymentForTicket } from "../invoices.js";
import { createInvoice, findInvoiceByRequest, getInvoiceById, getInvoiceForTicket, INVOICE_BUSINESS, listInvoices, recordInvoiceEmail, updateInvoice } from "../invoices.js";
import { fillPlaceholders, getEmailTemplate, listSenders, readyEmailDraft, sendInvoiceMail, sendReadyEmail } from "../email.js";
import { drawInvoicePdf } from "../invoice-pdf.js";
import { may, permissionDef } from "./permissions.js";
import { stripRepairNotes } from "./invoice-notes.js";
import { priceListTools } from "./price-tools.js";
import { brandFor, deviceNamed, modelLabel, repairLabel } from "./price-labels.js";
import { previousValues, signUndo } from "./undo.js";
import { shopToday } from "../cash-counts.js";
import { laterToday } from "./when.js";

// Is the person asking for a change? Only their own message counts (text in a
// record can't trigger a write). Any wording works: the verb can come anywhere
// ("@Kobe Wallace update status to repaired and add a note…", "Kobe's iPhone is
// done, mark it ready"), except in a plain question ("what did we invoice?").
export const CHANGE_WORDS = /\b(?:add|adjust|assign|bill|book|cancel|carry|change|check(?:ed)? (?:it |him |her |them )?in|clear|close|combine|complete|consolidate|create|decrease|deduct|delete|draft|edit|email|forward|generate|increase|invoice|issue|log|lower|make|mark|merge|move|notify|plan|populate|fill|prepare|put|raise|reassign|record|reduce|remind|remove|reopen|reorder|rename|resend|reschedule|restock|save|schedule|send|set|subtract|suggest my day|switch|tick|untick|uncheck|check off|undo|update|upgrade)\b|\bstatus\s+(?:to|as)\b|\bpaid\b/i;
const POLITE_ASK = /\b(?:can|could|would|will) you\b|\bplease\b|\b(?:i want|i need|need) you to\b|\bgo ahead\b|\blet'?s\b/i;
const PLAIN_QUESTION = /^\s*(?:what|which|who|whom|whose|when|where|why|how|did|do|does|is|are|was|were|has|have|had|any)\b[^]*\?\s*$/i;
export function isChangeRequest(text) {
  const t = String(text || "").replace(/^(?:\s*@\S+)+\s*/, "");
  if (!CHANGE_WORDS.test(t)) return false;
  return POLITE_ASK.test(t) || !PLAIN_QUESTION.test(t);
}
export const CHANGE_REQUEST = { test: isChangeRequest };
// Sorin's last answer is waiting on the person: it offered a change or asked
// for a detail it needs ("…confirm the new time and I'll save it").
const AWAITING = /\?|\bconfirm\b|\b(?:should|shall) i\b|\bwant me to\b|\bi'?ll (?:save|apply|update|add|book|set|change|do)\b|\blet me know\b/i;
/**
 * Does this message ask for a change? Its own words, or — for a short reply
 * that isn't a plain question ("9:00 AM and 11:00 AM", "yes", "the black
 * one") — the change it carries on: the person's previous message asked for
 * one, or Sorin's last answer offered one or asked for a detail.
 */
export function changeIntentOf(text, { previousRequest = "", lastAnswer = "" } = {}) {
  if (isChangeRequest(text)) return true;
  const t = String(text || "").trim();
  if (!t || PLAIN_QUESTION.test(t)) return false;
  return isChangeRequest(previousRequest) || (CHANGE_WORDS.test(lastAnswer) && AWAITING.test(lastAnswer));
}

const text = z.string().trim().max(500);
const requiredText = text.min(1);
const id = z.string().trim().min(1).max(100);
// Dates and times: the model may pass them as the person said them ("tomorrow
// 9am", "Fri", "11 am") — runTool converts them (when.js) before these checks,
// and the schema the model sees asks for no particular format.
const date = z.string().trim().refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T12:00:00Z")), "Couldn't read that date — give it like 'tomorrow', 'Friday', '5/12' or 2026-12-05.")
  .describe("A date as the person said it ('tomorrow', 'Friday', '5 Dec') or YYYY-MM-DD.");
const timestamp = z.string().trim().refine((v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v)), "Couldn't read that date and time — give it like 'tomorrow 9am' or 'Fri 3:30pm'.")
  .describe("When, as the person said it ('tomorrow 9am', 'Fri at 3', '11 am') — the app converts it to shop time.");
const money = z.number().nonnegative().max(99999999).multipleOf(0.01);
const ticketId = id.transform((value) => value.replace(/^#/, ""));
const appTime = z.string().trim().refine((v) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v), "Couldn't read that time — give it like '9am' or '2:30pm'.")
  .describe("A time as the person said it ('9am', '2:30 pm', 'noon') or HH:MM.");
const statuses = ["ordered", "arrived", "backordered", "cancelled"];

const appointmentFields = {
  client: requiredText, phone: text, device: text, issue: text, technician: text,
  date, time: appTime, source: text, notes: text, status: z.enum(APPOINTMENT_STATUSES),
};
const reminderFields = { title: requiredText, notes: text, dueAt: timestamp, assignee: text, priority: text, ticketId };
const leadFields = {
  customerName: text, phone: text, email: text, device: text, issue: text,
  source: text, status: z.enum(LEAD_STATUSES), followUpDate: z.union([date, z.literal("")]),
};
// Supplier Contact List fields (lib/supplier-contacts.js).
const supplierFields = {
  company: requiredText, contactName: text, phone: text, whatsapp: text, email: text, website: text,
  address: text, supplies: text, notes: z.string().trim().max(1000),
};
const bankFields = {
  accountType: z.enum(["bank", "cash"]), kind: z.enum(["deposit", "withdrawal"]),
  amount: money.min(0.01), occurredAt: timestamp, category: text.optional(), reference: text.optional(), notes: text.optional(),
};

const invoiceLine = z.strictObject({ description: requiredText, detail: z.string().trim().max(500).optional(), qty: z.number().positive().max(1000).optional(), rate: money });
const invoiceCatalogItem = z.strictObject({ model: requiredText, repairType: requiredText, qty: z.number().positive().max(1000).optional() });
const invoiceInput = z.strictObject({
  billTo: z.strictObject({ name: text, phone: text.optional(), email: text.optional() }).optional(),
  items: z.array(invoiceLine).max(20).optional(),
  catalogItems: z.array(invoiceCatalogItem).min(1).max(20).optional(),
  sendToCustomer: z.boolean().optional().describe("True only when the user requested emailing this invoice after creation, including on an earlier turn."),
  payment: z.strictObject({
    kind: z.enum(["amount", "percent", "unpaid", "unclear", "unmentioned"]),
    value: money.optional(),
  }).optional().describe("Payment already received: cumulative TTD amount or percent of the whole invoice. Use unpaid only when explicitly unpaid or the deposit is still due. Ask about unclear payment status or percentage base."),
  repairIds: z.array(ticketId).max(10).optional(),
  invoiceDate: date.optional(), dueDate: date.optional(), terms: text.optional(),
  assumed: z.array(z.string().trim().min(1).max(200)).max(10).optional().describe("Anything on this invoice you had to guess or weren't clearly told — the customer, a device or repair, which price option, a quantity or rate, the payment, who to email. Leave out (or empty) only when every detail came from the person or a tool result; anything listed here sends you back to ask them first."),
});
const emailAddress = z.string().trim().max(200).regex(/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/, "Not a valid email address.");
const invoiceEditInput = z.strictObject({
  invoice: id,
  billTo: z.strictObject({ name: z.string().trim().min(1).max(200).optional(), phone: z.string().trim().max(60).optional(), email: z.union([emailAddress, z.literal("")]).optional() }).optional(),
  invoiceDate: date.optional(), dueDate: date.optional(), terms: z.string().trim().min(1).max(60).optional(),
  notes: z.string().max(8000).optional(),
  lineEdits: z.array(z.strictObject({ line: z.number().int().min(1).max(100), description: z.string().trim().min(1).max(300).optional(), detail: z.string().max(1000).optional(), qty: z.number().positive().max(1000).optional(), rate: money.optional() })).min(1).max(20).optional(),
  addLines: z.array(invoiceLine).min(1).max(20).optional(),
  removeLines: z.array(z.number().int().min(1).max(100)).min(1).max(20).optional(),
});
const invoiceEmailInput = z.strictObject({
  invoice: id.describe("The invoice number (e.g. INV-000123) or id — find it with search_invoices or get_invoice first."),
  to: emailAddress.optional().describe("Only if the person gave an address; otherwise the customer's email on the invoice is used."),
  cc: emailAddress.optional(),
  message: z.string().trim().max(2000).optional().describe("Only if the person asked for particular wording; otherwise the shop's usual invoice email is used."),
});
const invoiceSendNowInput = invoiceEmailInput.extend({ resend: z.boolean().optional().describe("True only when they asked to resend / send another copy.") }).strict();
// What the owner's tap sends: the resolved invoice, address and wording shown on the card.
const readyEmailInput = z.strictObject({
  repair: ticketId.describe("The repair's number — find it with search_repairs first."),
  to: emailAddress.optional().describe("Only if the person gave an address; otherwise the one on the repair is used."),
  message: z.string().trim().max(2000).optional().describe("Only if the person asked for particular wording; otherwise the shop's usual ready-for-collection message is used."),
});
const readyEmailSend = z.strictObject({ ticketId, to: emailAddress, subject: z.string().trim().min(1).max(200), message: z.string().max(5000), senderId: id });
const invoiceEmailSend = z.strictObject({ invoiceId: id, to: emailAddress, cc: emailAddress.optional(), subject: z.string().trim().min(1).max(200), message: z.string().max(5000), senderId: id });
const priceInput = z.strictObject({ id: ticketId, repairCost: money });
const statusInput = z.strictObject({ id: ticketId, status: z.enum(TICKET_STATUSES) });
const quoteInput = z.strictObject({ id, quotedAmount: money });
// A payment taken at the counter, and a new repair's check-in.
const paymentInput = z.strictObject({ id: ticketId, amount: money.min(0.01), method: z.enum(["cash", "transfer"]) });
const checkinInput = z.strictObject({
  customerName: requiredText.max(120), phone: z.string().trim().max(40).optional(), email: z.union([z.string().trim().max(200).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Not a valid email address."), z.literal("")]).optional(),
  device: requiredText.max(120), deviceColor: requiredText.max(40), issues: requiredText,
  accessories: text.optional(), notes: text.optional(), repairCost: money.optional(), repairDueDate: date.optional(),
});
const METHOD_LABELS = { cash: "cash", transfer: "bank transfer" };
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const bankInput = z.strictObject(bankFields);
// "Has a digit" is checked here rather than as a schema pattern: some AI providers
// enforce a tool's schema while the model writes it and read a pattern as the whole
// value, so a pattern of \d let only one digit through ($900 saved as 9).
const priceValue = z.string().trim().min(1).max(40).refine((v) => /\d/.test(v), "Give the price as an amount, e.g. 950.");
const priceEdit = z.strictObject({
  model: requiredText.max(100).describe("The exact model name from price_lookup, e.g. iPhone 13."),
  repairType: requiredText.max(80).describe("The exact price option from price_lookup, e.g. OLED Screen."),
  price: priceValue.describe("The new selling price in TTD as it should show, e.g. 950 or 1400–1600."),
});
const priceAdd = priceEdit.extend({
  model: requiredText.max(100).describe("The device exactly as the person named it, e.g. iPad 10 — or price_lookup's listed name for that same device. Never a similar but different model (iPad 10.2 is not iPad 10)."),
  repairType: requiredText.max(80).describe("The repair as the person named it, in capitalised words, e.g. Battery Replacement or LCD Replacement — not shortened to another listed option, never ALL CAPS."),
  brand: z.string().trim().max(40).optional().describe("Only for a model not yet on the Prices tab, e.g. iPhone, Samsung, Pixel."),
});
const stockItem = {
  section: z.string().trim().max(60).optional().describe("The Inventory section from inventory_lookup, e.g. SCREENS."),
  item: requiredText.max(120).describe("The exact item name from inventory_lookup."),
  quality: z.string().trim().max(60).optional().describe("The quality/type from inventory_lookup, when the item has one."),
};
const stockChange = z.strictObject({
  ...stockItem,
  change: z.number().int().min(-1000).max(1000).refine((n) => n !== 0, "Change must not be 0.").optional().describe("How many to add (positive) or take away (negative)."),
  quantity: z.number().int().min(0).max(100000).optional().describe("Set the count to exactly this, when they give the new total."),
}).refine((input) => (input.change === undefined) !== (input.quantity === undefined), "Give either change or quantity, not both.");
const stockAdd = z.strictObject({
  section: requiredText.max(60).describe("An existing Inventory section, e.g. SCREENS or BATTERIES."),
  item: requiredText.max(120), quality: z.string().trim().max(60).optional(),
  quantity: z.number().int().min(0).max(100000).describe("How many are in stock now."),
});

const sameKey = (a, b) => priceModelKey(a) === priceModelKey(b);
/** A new repair option's label: the same spelling as that option elsewhere on the Prices tab, else capitalised words. */
async function optionLabel(repairType) {
  const listed = (await listShopPrices()).flatMap((row) => row.prices.map((p) => p.type))
    .find((type) => sameKey(type, repairType) && type === repairLabel(type));
  return listed || repairLabel(repairType);
}

/** The listed model and option a price change refers to, or an error to hand back. */
async function catalogEntry({ model, repairType: asked }, ctx) {
  const repairType = shopRepairType(model, asked); // an Apple Watch "crown" is the housing
  // The price goes on the device the person named, not a similar one from the lookup.
  if (!deviceNamed(model, ctx.requestText)) {
    return { wrongDevice: true, error: `The person didn't name "${model}". Put the price on the device exactly as they said it, or ask them whether they mean ${model} — it may be a different model.` };
  }
  const row = (await listShopPrices()).find(({ name }) => sameKey(name, model));
  if (!row) return { error: `There's no "${model}" on the Prices tab. Use price_lookup for the exact model name${may(ctx.perms, "addPrices", ctx.role) ? ", or create_price to add it as a new model" : ""}.` };
  const entry = row.prices.find(({ type }) => sameKey(type, repairType));
  return { row, entry, options: row.prices.map(({ type }) => type) };
}

/** The one Inventory row the request names, or an error listing what it could be. */
async function stockRow({ section, item, quality }) {
  const { items = [] } = await listInventory();
  const lower = (v) => String(v || "").trim().toLowerCase();
  let found = items.filter((i) => lower(i.item) === lower(item) && (!section || lower(i.section) === lower(section)));
  if (quality !== undefined) found = found.filter((i) => lower(i.quality) === lower(quality));
  if (found.length === 1) return { row: found[0] };
  const describe = (i) => `${i.section}: ${[i.item, i.quality].filter(Boolean).join(" · ")} (${i.quantity} in stock)`;
  if (!found.length) return { error: `There's no "${[item, quality].filter(Boolean).join(" · ")}" in Inventory${section ? ` under ${section}` : ""}. Use inventory_lookup for the exact item name.` };
  return { error: `More than one item matches — say which: ${found.slice(0, 8).map(describe).join("; ")}.` };
}

function tool(name, perm, description, schema, run) {
  const { $schema, ...input_schema } = z.toJSONSchema(schema, { io: "input" });
  const def = permissionDef(perm);
  return { name, perm, description, input_schema, zod: schema,
    access: { sections: def.section ? [def.section] : [] }, changes: true, run };
}

function patch(schema) {
  return schema.partial().extend({ id }).strict();
}

function changedFields(input) {
  const { id: recordId, ...fields } = input;
  if (!Object.keys(fields).length) throw new Error("Specify at least one field to change.");
  return { id: recordId, ...fields };
}

async function ticketFor(input) {
  const ticket = await getTicketById(input.id);
  if (!ticket) throw new Error("Repair not found.");
  return ticket;
}

async function repairChange(input, ticket, ctx, perm) {
  ticket ||= await ticketFor(input);
  const updated = await updateTicket({ ...input, expectedVersion: ticket.currentVersion });
  const { id: _id, ...fields } = input;
  const undo = signUndo({ type: "repair", perm, label: `Put repair #${updated.id} back`, data: {
    id: updated.id, previous: previousValues(ticket, Object.keys(fields)), version: updated.currentVersion,
  } }, ctx);
  return { id: updated.id, status: updated.status, technician: updated.technician, repairDueDate: updated.repairDueDate, undo };
}

function recordSaved(record, undo) {
  return { id: record.id, status: record.status, ...(record.done !== undefined ? { done: record.done } : {}), ...(undo ? { undo } : {}) };
}

// Bind confirmed financial changes to the issuing owner device and to the
// exact payload presented on the card. The API rechecks permission at save.
// "Invoice figures" (Settings → Devices) hides only the summary totals at the
// top of the Invoices page, so it never blocks a change: prices, quotes and
// invoices can be created, edited and emailed from every device.
const agendaTaskRef = z.strictObject({ id: id.regex(/^\d+$/), day: date, taskNumber: z.number().int().positive().optional() });
const agendaDoneInput = agendaTaskRef.extend({ done: z.boolean() });

async function agendaTarget(input, ctx) {
  const scope = { person: SHOP_AGENDA, day: input.day, canSeeMoney: ctx.role === "owner" && ctx.canSeeMoney !== false };
  const items = await agendaFor(scope);
  const index = items.findIndex(row => row.id === input.id);
  if (index < 0 || (input.taskNumber && input.taskNumber !== index + 1))
    throw new Error("The Agenda changed. Read the day again to identify the task.");
  return { scope, item: items[index] };
}

async function saveAgendaDone(scope, item, done) {
  if (item.stale) throw new Error("This Agenda task is no longer open.");
  if (item.done !== done) await updateAgendaItem({ ...scope, id: item.id, done });
  const saved = (await agendaFor(scope)).find(row => row.id === item.id);
  if (!saved || saved.done !== done) throw new Error("The task changed again. Read the Agenda before reporting its status.");
  return { id: saved.id, title: saved.title, done: saved.done };
}

const moneyActions = {
  agendaCashReminder: { perm: "manageAgenda", section: "accounting", input: agendaDoneInput },
  repairPrice: { perm: "repairPrice", section: null, input: priceInput },
  repairStatus: { perm: "repairStatus", section: null, input: statusInput },
  leadQuote: { perm: "updateLead", section: null, input: quoteInput },
  bankTransaction: { perm: "bankTransaction", section: "accounting", input: bankInput },
  createInvoice: { perm: "createInvoice", section: null, input: invoiceInput },
  emailInvoice: { perm: "emailInvoice", section: null, input: invoiceEmailSend },
  readyEmail: { perm: "emailReady", section: null, input: readyEmailSend },
  repairPayment: { perm: "recordPayment", section: null, input: paymentInput },
  checkIn: { perm: "checkInRepair", section: null, input: checkinInput },
};
// Counter work staff do every day: the card's button is the confirmation, no owner needed.
const STAFF_CONFIRMS = ["createInvoice", "emailInvoice", "readyEmail", "repairPayment", "checkIn"];

function canConfirm(type, ctx) {
  const action = moneyActions[type];
  return action && (ctx.role === "owner" || STAFF_CONFIRMS.includes(type)) && (!action.section || !ctx.hidden.includes(action.section)) && may(ctx.perms, action.perm, ctx.role);
}

function moneyDraft(type, input, details, ctx) {
  if (!canConfirm(type, ctx)) return { error: "Owner confirmation is required and this change is not permitted on this device." };
  const payload = JSON.stringify({ type, input, details, deviceId: ctx.deviceId, createdAt: Date.now(), id: randomUUID() });
  return { changeDraft: { payload, signature: signPublicLink("sorin-money", payload), title: details.title, lines: details.lines } };
}

async function leadQuoteState(leadId) {
  const [lead] = await sql`SELECT quoted_amount, updated_at::text AS revision FROM leads WHERE id = ${leadId} AND deleted_at IS NULL`;
  if (!lead) throw new Error("Lead not found.");
  return lead;
}

const tt = (n) => "TT$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * The invoice to create: lines given, or one line per repair (its device and
 * issues at the repair's price); the customer from the first repair when not
 * given. What the repairs have already paid (their own records) is carried
 * onto the invoice — Sorin never records a payment. A repair that already has
 * an invoice is refused, so nothing is billed twice.
 */
async function buildInvoice(input) {
  const repairs = [];
  for (const rid of [...new Set(input.repairIds || [])]) {
    const ticket = await getTicketById(rid);
    if (!ticket) return { error: `There's no repair #${rid}.` };
    const existing = await getInvoiceForTicket(ticket.id);
    if (existing) return { error: `Repair #${ticket.id} already has invoice ${existing.number}. Change that one on the Invoices page instead.` };
    repairs.push(ticket);
  }
  const items = input.items?.length ? input.items.map((i) => ({ description: i.description, detail: i.detail || "", qty: i.qty || 1, rate: i.rate }))
    : repairs.map((t) => ({ description: `${t.device || "Device"} Repair`, detail: t.issues || "", qty: 1, rate: Number(t.repairCost) || 0 }));
  if (!items.length) return { error: "Give at least one line (what and how much) or a repair to bill." };
  const billTo = { name: input.billTo?.name || repairs[0]?.customerName || "", phone: input.billTo?.phone || repairs[0]?.phone || "", email: input.billTo?.email || repairs[0]?.email || "" };
  if (!billTo.name) return { error: "Who is the invoice for? Give the customer's name." };
  let paid = Math.round(repairs.reduce((sum, t) => sum + (Number(t.amountPaid) || 0), 0) * 100) / 100;
  if (input.payment?.kind === "unclear") return { error: "Has the customer already paid the deposit, or should the invoice request it?" };
  if (input.payment && input.payment.kind !== "unmentioned") {
    const { kind, value } = input.payment;
    const totalCents = items.reduce((sum, line) => sum + Math.round(line.qty * line.rate * 100), 0);
    if (kind === "unpaid" ? value != null && value !== 0 : !(value > 0))
      return { error: "How much has the customer already paid, in TTD or as a percentage of this invoice?" };
    if (kind === "percent" && value > 100)
      return { error: "That percentage exceeds 100%. What amount was received for this invoice?" };
    const cents = kind === "unpaid" ? 0 : kind === "amount" ? Math.round(value * 100) : Math.round(totalCents * value / 100);
    if (cents > totalCents) return { error: "The payment exceeds this invoice total. How much applies to this invoice?" };
    if (repairs.length && cents !== Math.round(paid * 100))
      return { error: `The linked repairs show ${tt(paid)} already paid. Is the stated payment an additional payment or a correction? Reconcile the repair payment before invoicing.` };
    paid = cents / 100;
  }
  // Staff's repair notes never go on the customer's invoice, even if Sorin copied them into a line.
  const { invoice, removed } = await stripRepairNotes({
    billTo, items, ticketIds: repairs.map((t) => t.id), paymentMade: paid,
    ...(input.invoiceDate ? { invoiceDate: input.invoiceDate } : {}), ...(input.dueDate ? { dueDate: input.dueDate } : {}), ...(input.terms ? { terms: input.terms } : {}),
    notes: undefined, useDefaultNotes: true,
  });
  return { repairs, invoice, repairNotesRemoved: removed };
}

async function findInvoice(ref) {
  const want = String(ref || "").trim().toLowerCase().replace(/^#/, "");
  const bare = (v) => String(v || "").toLowerCase().replace(/^inv-?0*/, "");
  return (await listInvoices()).find((i) => String(i.number).toLowerCase() === want || String(i.id).toLowerCase() === want || bare(i.number) === bare(want)) || null;
}

/**
 * The email to send: the shop's usual invoice email (Settings → Email → Email
 * design) from the default linked mailbox, to the customer's address on the
 * invoice unless another was given. The PDF is attached and the message links
 * to it, as when staff send it from the Invoices page.
 */
async function buildInvoiceEmail(input, invoice = null) {
  invoice ||= await findInvoice(input.invoice);
  if (!invoice) return { error: `There's no invoice ${input.invoice}. Search for it first.` };
  const to = input.to || invoice.billTo?.email || "";
  if (!to) return { error: `Invoice ${invoice.number} has no email address for ${invoice.billTo?.name || "the customer"}. Ask the owner for it.` };
  const senders = await listSenders();
  const sender = senders.find((x) => x.isDefault) || senders[0];
  if (!sender) return { error: "No email account is linked yet — the owner adds one in Settings → Email, then you can send invoices." };
  const template = await getEmailTemplate();
  return { invoice, sender, email: {
    invoiceId: invoice.id, to, ...(input.cc ? { cc: input.cc } : {}), senderId: sender.id,
    subject: fillPlaceholders(template.subject, invoice, sender.fromName).slice(0, 200),
    message: (input.message || fillPlaceholders(template.message, invoice, sender.fromName)).slice(0, 5000),
  } };
}

// The "great news, your device is repaired" email's repair, as the Repairs page builds it (api/invoice.js).
const READY_NOTE = "Ready-for-collection email sent to";
async function readyTicket(ticket) {
  const invoice = await getInvoiceForTicket(ticket.id).catch(() => null);
  return { ...ticket, repair: repairLabels(ticket.issues).join(", "), invoice: invoice ? { total: invoice.total, balanceDue: invoice.balanceDue } : null };
}

async function invoicePdfBase64(invoice) {
  const { jsPDF } = await import("jspdf");
  return Buffer.from(drawInvoicePdf(jsPDF, invoice).output("arraybuffer")).toString("base64");
}

/**
 * After Sorin changes an invoice's lines: its linked repairs' prices follow the
 * invoice, as the invoice editor does (assets/intake.js RPC_SYNC_REPAIRS_FROM_INVOICE).
 * One repair takes the invoice total. Several are matched to the lines that
 * name their device; any that can't be matched are left alone and reported.
 * Payments are never touched.
 */
async function syncRepairPricesFromInvoice(invoice) {
  const out = { updated: [], unmatched: [] };
  const ids = invoice.ticketIds || [];
  if (!ids.length) return out;
  const round = (n) => Math.round(n * 100) / 100;
  const tickets = (await Promise.all(ids.map((id) => getTicketById(id).catch(() => null)))).filter(Boolean);
  const lineTotal = (i) => round((Number(i.qty) || 1) * (Number(i.rate) || 0));
  const plans = tickets.length === 1
    ? [{ t: tickets[0], cost: round(invoice.items.reduce((s, i) => s + lineTotal(i), 0)) }]
    : tickets.map((t) => {
      const dev = String(t.device || "").toLowerCase().trim();
      const mine = dev ? invoice.items.filter((i) => `${i.description} ${i.detail || ""}`.toLowerCase().includes(dev)) : [];
      return { t, cost: mine.length ? round(mine.reduce((s, i) => s + lineTotal(i), 0)) : null };
    });
  for (const { t, cost } of plans) {
    if (cost == null) { out.unmatched.push(t.id); continue; }
    if (cost === round(Number(t.repairCost) || 0)) continue;
    await updateTicket({ id: t.id, repairCost: cost });
    out.updated.push({ repair: t.id, device: t.device, price: cost });
  }
  return out;
}

export async function confirmMoneyChange(raw, ctx) {
  const { payload, signature } = raw || {};
  if (typeof payload !== "string" || payload.length > 10000 || !validPublicLink("sorin-money", payload, signature)) {
    throw new Error("Open a new Sorin draft before saving.");
  }
  const { type, input, details, deviceId, createdAt, id: requestId } = JSON.parse(payload);
  if (deviceId !== ctx.deviceId) throw new Error("This draft belongs to another device.");
  if (Date.now() - createdAt > 30 * 60_000) {
    // An unconfirmed draft expires. An approved invoice may still need its email.
    if (type !== "createInvoice" || !input.sendToCustomer || !await findInvoiceByRequest(requestId))
      throw new Error("This draft expired. Review a new draft before saving.");
  }
  if (!canConfirm(type, ctx)) throw new Error("This change is not permitted for this owner session or device.");
  const fields = moneyActions[type].input.parse(input);
  // "Confirm and send" on the invoice card: emailing is chosen at confirmation, to the address on the card.
  if (type === "createInvoice" && raw.send === true && !fields.sendToCustomer) {
    if (!details.to) throw new Error("This invoice has no email address to send to. Add one and review a fresh draft.");
    fields.sendToCustomer = true;
  }
  if (type === "agendaCashReminder") {
    const { scope, item } = await agendaTarget(fields, ctx);
    if (item.kind !== "reminder" || item.refId !== details.refId) throw new Error("The linked reminder changed.");
    const reminder = (await listReminders()).find(row => row.id === item.refId);
    if (!reminder || reminder.done !== details.reminderDone || (reminder.kind !== "cash_reclaim")) {
      if (reminder?.done === fields.done && item.done === fields.done) return { message: `Agenda task updated: ${item.title}.` };
      throw new Error("The linked cash reminder changed. Review it and ask again.");
    }
    await saveAgendaDone(scope, item, fields.done);
    return { message: `Agenda task ${fields.done ? "completed" : "reopened"}: ${item.title}.` };
  }
  if (type === "readyEmail") {
    const ticket = await getTicketById(fields.ticketId);
    if (!ticket) throw new Error("This repair couldn't be found — it may have been deleted.");
    if (!ctx.baseUrl) throw new Error("Can't build the collection link — try again from the app.");
    // A second tap (or a retry after a slow connection) never sends it twice.
    const key = "sorin_ready_email:" + requestId;
    const claim = await sql`INSERT INTO app_settings(key,value) VALUES (${key},'true'::jsonb) ON CONFLICT DO NOTHING RETURNING key`;
    if (!claim.length) return { message: `The ready-for-collection email for repair #${ticket.id} was already sent.` };
    let sent;
    try {
      sent = await sendReadyEmail({ ticket: await readyTicket(ticket), business: INVOICE_BUSINESS, senderId: fields.senderId, to: fields.to,
        subject: fields.subject, message: fields.message, collectionBaseUrl: ctx.baseUrl });
    } catch (err) {
      if (["EAUTH", "EENVELOPE", "EDNS", "ECONNECTION"].includes(err.code) || err.responseCode >= 400 || /address|account|sender/i.test(err.message)) {
        await sql`DELETE FROM app_settings WHERE key=${key}`;
        throw new Error(`The email wasn't sent: ${err.message}. Tap Send email to try again.`);
      }
      throw new Error("Delivery couldn't be verified. Check your sent mail before sending it again.");
    }
    // Kept on the repair so staff can see it went out (as when it's sent from the Repairs page).
    await addTicketNote({ ticketId: ticket.id, note: `${READY_NOTE} ${sent.to.join(", ")} from ${sent.from}.` });
    return { message: `Ready-for-collection email sent to ${sent.to.join(", ")}.`, readyEmail: true };
  }
  if (type === "bankTransaction") return recordSaved(await addBankTransaction(fields, { requestId }));
  if (type === "createInvoice") {
    // A second tap returns the invoice already made. Otherwise it's rebuilt from
    // the signed input, so what's saved is what the card showed.
    if (fields.sendToCustomer && !canConfirm("emailInvoice", ctx)) throw new Error("Emailing this invoice is not permitted.");
    let invoice = await findInvoiceByRequest(requestId);
    if (!invoice) {
      const built = await buildInvoice(fields);
      if (built.error) throw new Error(built.error);
      const total = round2(built.invoice.items.reduce((sum, line) => sum + round2(line.qty * line.rate), 0));
      if ((details.total !== undefined && details.total !== total) || (details.paid !== undefined && details.paid !== built.invoice.paymentMade) ||
          (fields.sendToCustomer && details.to !== built.invoice.billTo.email))
        throw new Error("The invoice details changed since the preview. Review a fresh draft before saving.");
      invoice = await createInvoice(built.invoice, { requestId });
    }
    if (fields.sendToCustomer) {
      invoice = await getInvoiceById(invoice.id);
      const prior = (invoice.emails || []).find(entry => entry.requestId === requestId);
      if (prior) return { emailed: true, number: invoice.number, to: prior.to };
      if (invoice.total !== details.total || invoice.paymentMade !== details.paid ||
          invoice.balanceDue !== round2(details.total - details.paid) || invoice.billTo.email !== details.to)
        throw new Error(`Invoice ${invoice.number} exists. Its saved recipient or figures differ from the preview. Review it before sending.`);
      const built = await buildInvoiceEmail({}, invoice);
      if (built.error) throw new Error(`Invoice ${invoice.number} exists. ${built.error} Retry this card after correcting it.`);
      const pdfBase64 = await invoicePdfBase64(invoice);
      const key = "sorin_invoice_delivery:" + requestId;
      const claim = await sql`INSERT INTO app_settings(key,value) VALUES (${key},'true'::jsonb) ON CONFLICT DO NOTHING RETURNING key`;
      if (!claim.length) throw new Error(`Delivery for ${invoice.number} is in progress or awaiting verification. Check sent mail before resending.`);
      let sent;
      try {
        sent = await sendInvoiceMail({ ...built.email, invoice, pdfBase64, includeLink: true,
          invoiceUrl: `${ctx.baseUrl}/api/invoice?token=${encodeURIComponent(invoice.token)}&format=pdf` });
      } catch (err) {
        if (["EAUTH","EENVELOPE","EDNS","ECONNECTION"].includes(err.code) || err.responseCode >= 400) {
          await sql`DELETE FROM app_settings WHERE key=${key}`;
          throw new Error(`Invoice ${invoice.number} exists. Email failed: ${err.message}. Retry this card to send it.`);
        }
        throw new Error(`Invoice ${invoice.number} exists. Delivery could not be verified. Check sent mail before resending.`);
      }
      await recordInvoiceEmail(invoice.id, { ...sent, requestId, via: "Sorin" });
      return { emailed: true, number: invoice.number, to: sent.to };
    }
    return { id: invoice.id, number: invoice.number, token: invoice.token, total: invoice.total, balanceDue: invoice.balanceDue, canEmail: !!canConfirm("emailInvoice", ctx) };
  }
  if (type === "emailInvoice") {
    const invoice = await getInvoiceById(fields.invoiceId);
    // A second tap (or a retry after a slow connection) never sends it twice.
    const already = (invoice.emails || []).find((e) => e.requestId === requestId);
    if (already) return { emailed: true, number: invoice.number, to: already.to, sentAt: already.sentAt };
    if (!ctx.baseUrl) throw new Error("Can't build the invoice link — try again from the app.");
    const invoiceUrl = `${ctx.baseUrl}/api/invoice?token=${encodeURIComponent(invoice.token)}&format=pdf`;
    const sent = await sendInvoiceMail({ invoice, senderId: fields.senderId, to: fields.to, cc: fields.cc || "", subject: fields.subject,
      message: fields.message, pdfBase64: await invoicePdfBase64(invoice), includeLink: true, invoiceUrl });
    await recordInvoiceEmail(invoice.id, { ...sent, requestId, via: "Sorin" });
    return { emailed: true, number: invoice.number, to: sent.to, sentAt: sent.sentAt };
  }
  if (type === "repairPayment") {
    // The same steps as Record payment in the repair window: the repair's paid
    // amount goes up, the money lands in Cash on hand or the Bank account, and
    // the repair's invoice follows. The repair's version makes a second tap
    // fail instead of recording the payment twice.
    const before = await getTicketById(fields.id);
    if (!before) throw new Error("Repair not found.");
    if (before.currentVersion !== details.version) throw new Error("This repair changed since the card was made (the payment may already be recorded). Check the repair, then ask Sorin again if it's still needed.");
    const ticket = await updateTicket({ id: fields.id, amountPaid: round2((Number(before.amountPaid) || 0) + fields.amount), paymentMethod: fields.method, cardType: "", expectedVersion: details.version });
    let depositError = "";
    try {
      const deposit = await depositRepairPayment({ method: fields.method, amount: fields.amount, ticketId: ticket.id, customerName: ticket.customerName, issues: ticket.issues, device: ticket.device });
      if (deposit) await linkAccountEntry(ticket.id, deposit.id, deposit.amount).catch(() => {});
    } catch (err) { depositError = String(err?.message || err); }
    await syncInvoicePaymentForTicket(ticket.id).catch(() => {});
    const paid = Number(ticket.amountPaid) || 0;
    const balance = round2((Number(ticket.repairCost) || 0) - paid);
    return { id: ticket.id, paid, balanceDue: balance,
      message: `Payment recorded on repair #${ticket.id}: TT$${fields.amount.toFixed(2)} by ${METHOD_LABELS[fields.method]}. Paid so far TT$${paid.toFixed(2)}${balance > 0 ? `, TT$${balance.toFixed(2)} still due` : ", nothing left to pay"}.${depositError ? ` It couldn't be added to the ${fields.method === "cash" ? "Cash on hand" : "Bank account"} records (${depositError}) — add it there yourself.` : ""}` };
  }
  if (type === "checkIn") {
    // The draft's id makes a second tap return the repair already logged.
    const { ticket } = await addTicketOnce({ ...fields, repairCost: fields.repairCost == null ? undefined : fields.repairCost.toFixed(2), clientRequestId: "sorin-" + requestId });
    return { id: ticket.id, status: ticket.status, message: `Repair #${ticket.id} checked in for ${ticket.customerName}: ${[ticket.device, ticket.deviceColor].filter(Boolean).join(" · ")} — ${ticket.status}.` };
  }
  if (type === "leadQuote") return recordSaved(await updateLead(fields, { expectedRevision: details.revision }));
  return recordSaved(await updateTicket({ ...fields, expectedVersion: details.version }));
}

const STAFF_DRAFTS = ["draft_invoice", "draft_invoice_email", "draft_ready_email", "draft_repair_payment", "draft_checkin"];

export const CHANGE_TOOLS = [
  tool("set_repair_status", "repairStatus", "Change a repair's status as requested. Find the repair first. A change that affects recorded sales returns a draft for owner confirmation.", statusInput, async (input, ctx) => {
    const ticket = await ticketFor(input);
    if ((ticket.status === "Picked Up") !== (input.status === "Picked Up")) {
      return moneyDraft("repairStatus", input, { title: "Confirm sales-affecting status change", lines: [`Repair #${input.id}: ${ticket.status} → ${input.status}`], version: ticket.currentVersion }, ctx);
    }
    return repairChange(input, ticket, ctx, "repairStatus");
  }),
  tool("set_repair_technician", "repairTechnician", "Assign a repair to a technician. Find the repair first; use an existing technician name or an empty string to clear.", z.strictObject({ id: ticketId, technician: text }), async (input, ctx) => {
    if (input.technician) {
      const match = (await listTechnicians()).find((t) => t.name.toLowerCase() === input.technician.toLowerCase());
      if (!match) throw new Error("Choose an existing technician.");
      input = { ...input, technician: match.name };
    }
    return repairChange(input, null, ctx, "repairTechnician");
  }),
  tool("set_repair_due_date", "repairDueDate", "Set a repair's due date (YYYY-MM-DD or null to clear). Find the repair first.", z.strictObject({ id: ticketId, repairDueDate: date.nullable() }), (input, ctx) => repairChange(input, null, ctx, "repairDueDate")),
  tool("update_repair_details", "repairDetails", "Update only the requested customer name, phone, email, device, or issue details. Find the repair first.",
    patch(z.object({ customerName: requiredText, phone: text, email: text, device: requiredText, issues: text })).extend({ id: ticketId }),
    (input, ctx) => repairChange(changedFields(input), null, ctx, "repairDetails")),
  tool("draft_repair_price", "repairPrice", "Prepare a repair price change in TTD after finding the repair. It takes effect only when the owner saves the card.", priceInput, async (input, ctx) => {
    const ticket = await ticketFor(input);
    return moneyDraft("repairPrice", input, { title: "Confirm repair price", lines: [`Repair #${input.id}: ${ticket.repairCost || "No price"} → TT$${input.repairCost.toFixed(2)}`], version: ticket.currentVersion }, ctx);
  }),
  tool("book_appointment", "addAppointment", "Book a shop appointment in Trinidad and Tobago local time. Ask for client, date and time if missing.", z.strictObject({
    ...z.object(appointmentFields).partial().shape, client: requiredText, date, time: appTime,
  }), async (input, ctx) => {
    const saved = await addAppointment(input);
    return recordSaved(saved, signUndo({ type: "appointmentNew", perm: "addAppointment", label: "Remove this appointment", data: { id: saved.id } }, ctx));
  }),
  tool("update_appointment", "updateAppointment", "Update or reschedule an appointment. Find the appointment first; times are local to Trinidad and Tobago.", patch(z.object(appointmentFields)), async (input, ctx) => {
    const fields = changedFields(input);
    const before = (await listAppointments()).find((row) => row.id === input.id);
    const saved = await updateAppointment(fields);
    const { id: _id, ...changed } = fields;
    return recordSaved(saved, before && signUndo({ type: "appointment", perm: "updateAppointment", label: "Restore the appointment", data: { id: input.id, previous: previousValues(before, Object.keys(changed)) } }, ctx));
  }),
  tool("create_reminder", "addReminder", "Create a staff reminder. Pass dueAt as the person said it ('tomorrow 9am', 'Friday at 3') — the app converts it. Every reminder has a date: when the person gave none, leave dueAt out and it's set for later today — tell them the time it was set for.", z.strictObject({
    ...z.object(reminderFields).partial().shape, title: requiredText, dueAt: timestamp.nullable().optional(),
  }), async (input, ctx) => {
    if (input.ticketId) await ticketFor({ id: input.ticketId });
    // No date given (or one already past, like "today" at 9am in the afternoon): later today.
    const now = new Date();
    const due = input.dueAt ? Date.parse(input.dueAt) : NaN;
    const dueAt = Number.isFinite(due) && due > now.getTime() ? input.dueAt : laterToday(now);
    const saved = await addReminder({ ...input, dueAt });
    return recordSaved(saved, signUndo({ type: "reminderNew", perm: "addReminder", label: "Remove this reminder", data: { id: saved.id } }, ctx));
  }),
  tool("add_agenda_tasks", "manageAgenda", "Create an ordered list of custom tasks on the shop Agenda. For a request containing multiple tasks, call this once with the tasks in exactly the order the user gave. Append after existing tasks unless the user asks for a different placement. Keep each title and optional note separate.", z.strictObject({
    day: date,
    tasks: z.array(z.strictObject({ title: requiredText, note: text.optional() })).min(1).max(50),
  }), async (input) => {
    const tasks = await addAgendaTasks({ ...input, person: SHOP_AGENDA });
    return { day: input.day, tasks };
  }),
  tool("add_agenda_task", "manageAgenda", "Add a custom task to the shop Agenda. Set day (default to displayed day or today), title and optional note. To insert below an existing task, read Agenda and supply its id in after.", z.strictObject({ day: date, title: requiredText, note: text.optional(), after: agendaTaskRef.shape.id.optional() }), async (input) => {
    if (input.after) await agendaTarget({ id: input.after, day: input.day }, {});
    return addAgendaItem({ ...input, person: SHOP_AGENDA, kind: "custom" });
  }),
  tool("add_agenda_link", "manageAgenda", "Add a reminder or suggested repair, appointment or lead to the Agenda. First use agenda_suggestions for that day, then pass its exact kind and refId.", z.strictObject({ day: date, kind: z.enum(["reminder", "repair", "appointment", "lead"]), refId: id }), async (input, ctx) => {
    const saved = await addAgendaItem({ ...input, person: SHOP_AGENDA });
    const { item } = await agendaTarget({ day: input.day, id: saved.id }, ctx);
    return { id: saved.id, title: item.title };
  }),
  tool("edit_agenda_task", "manageAgenda", "Edit an Agenda task title or note. Read agenda first; use exact id, day and taskNumber for numbered references. Omit fields to keep them, or specify an empty note to clear it. Changes the Agenda item itself.", agendaTaskRef.extend({ title: requiredText.optional(), note: text.optional() }), async (input, ctx) => {
    const { scope, item } = await agendaTarget(input, ctx);
    if (item.stale) throw new Error("This Agenda task is no longer open.");
    if (input.title === undefined && input.note === undefined) throw new Error("Specify a title or note to edit.");
    await updateAgendaItem({ ...scope, id: item.id, title: input.title, note: input.note });
    const saved = (await agendaTarget(input, ctx)).item;
    return { id: saved.id, title: saved.title, note: saved.note };
  }),
  tool("delete_agenda_task", "manageAgenda", "Remove an item from the Agenda only when the user asks to delete or remove that item. Read agenda first and use exact day, id and taskNumber for numbered references. The linked reminder, repair, appointment or lead is preserved.", agendaTaskRef, async (input, ctx) => {
    const { scope, item } = await agendaTarget(input, ctx);
    if (!await removeAgendaItem({ ...scope, id: item.id })) throw new Error("The task was already removed.");
    return { deleted: true, id: item.id, title: item.title };
  }),
  tool("reorder_agenda", "manageAgenda", "Reorder or move tasks within one day. Read the entire day's agenda with status all, then send every id exactly once in the desired order, including completed items.", z.strictObject({ day: date, ids: z.array(agendaTaskRef.shape.id).min(1) }), async (input) => {
    await reorderAgenda({ ...input, person: SHOP_AGENDA });
    return { reordered: true, day: input.day };
  }),
  tool("fill_agenda", "manageAgenda", "Run Agenda’s Suggest my day action for a day. Adds ranked suggestions, skipping items already there. Defaults to eight.", z.strictObject({ day: date, limit: z.number().int().min(1).max(50).optional() }), async (input) => {
    const added = await fillAgendaFromSuggestions({ ...input, person: SHOP_AGENDA });
    return { day: input.day, added };
  }),
  tool("move_unfinished_agenda", "manageAgenda", "Run Agenda’s Move unfinished to today action. Copies open tasks from a specified past day to today and skips duplicates.", z.strictObject({ day: date }), async (input) => {
    const added = await moveUnfinished({ ...input, person: SHOP_AGENDA });
    return { from: input.day, to: shopToday(), added };
  }),
  tool("set_agenda_item_done", "manageAgenda", "Complete or reopen an Agenda task. Read agenda first and use its exact day and id. For a numbered task also pass its displayed taskNumber. A linked reminder follows the task. Cash reclaim requires owner approval.", agendaDoneInput, async (input, ctx) => {
    const { scope, item } = await agendaTarget(input, ctx);
    if (item.stale) throw new Error("This Agenda task is no longer open.");
    if (item.kind === "reminder" && item.done !== input.done) {
      const reminder = (await listReminders()).find(row => row.id === item.refId);
      if (reminder?.kind === "cash_reclaim") {
        const draft = moneyDraft("agendaCashReminder", input, {
          title: "Confirm cash reclaim update",
          lines: [item.title, input.done ? "Mark the cash as reclaimed." : "Mark the cash as still outstanding."],
          refId: item.refId, reminderDone: reminder.done,
        }, ctx);
        if (draft.changeDraft) draft.changeDraft.button = "Confirm cash reclaim update";
        return draft;
      }
    }
    return saveAgendaDone(scope, item, input.done);
  }),
  tool("update_reminder", "updateReminder", "Complete, reopen, or update a staff reminder after finding it. Cash and other automatic reminders are managed by their original workflow.", patch(z.object({ ...reminderFields, done: z.boolean() })), async (input, ctx) => {
    const reminder = (await listReminders()).find((row) => row.id === input.id);
    if (!reminder) throw new Error("Reminder not found.");
    if (reminder.kind || reminder.expenseId || reminder.amount != null) throw new Error("Automatic or financial reminders must be handled in their original workflow.");
    if (input.ticketId) await ticketFor({ id: input.ticketId });
    const fields = changedFields(input);
    const saved = await updateReminder(fields);
    const { id: _id, ...changed } = fields;
    return recordSaved(saved, signUndo({ type: "reminder", perm: "updateReminder", label: "Restore the reminder", data: { id: input.id, previous: previousValues(reminder, Object.keys(changed)) } }, ctx));
  }),
  tool("draft_repair_payment", "recordPayment", "Prepare a payment a customer made on a repair (cash or bank transfer) for confirmation — nothing is recorded until Record payment is tapped on the card. Find the repair first; amount is what was paid now, in TTD. Card payments are recorded in the repair window, not here.", paymentInput, async (input, ctx) => {
    if (!canConfirm("repairPayment", ctx)) return { error: "Recording payments through Sorin is switched off (Sorin settings → What Sorin can change)." };
    const ticket = await ticketFor(input);
    const cost = Number(ticket.repairCost) || 0;
    const paid = Number(ticket.amountPaid) || 0;
    const balance = round2(cost - paid);
    if (!cost) return { error: `Repair #${ticket.id} has no price yet, so a payment can't be checked against it. Set the repair's price first.` };
    if (balance <= 0) return { error: `Repair #${ticket.id} is already paid in full (TT$${paid.toFixed(2)} of TT$${cost.toFixed(2)}).` };
    if (input.amount > balance + 0.004) return { error: `TT$${input.amount.toFixed(2)} is more than the TT$${balance.toFixed(2)} still due on repair #${ticket.id}. Ask what was actually paid.` };
    const after = round2(balance - input.amount);
    const draft = moneyDraft("repairPayment", input, { title: "Record this payment? — waiting for your confirmation", version: ticket.currentVersion, lines: [
      `Repair #${ticket.id} · ${ticket.customerName || "No name"} · ${ticket.device || "Device"}`,
      `TT$${input.amount.toFixed(2)} by ${METHOD_LABELS[input.method]} → ${input.method === "cash" ? "Cash on hand" : "Bank account"}`,
      `Paid so far TT$${paid.toFixed(2)} of TT$${cost.toFixed(2)} · after this ${after > 0 ? `TT$${after.toFixed(2)} still due` : "paid in full"}`,
    ] }, ctx);
    return draft.changeDraft ? { changeDraft: { ...draft.changeDraft, button: "Record payment" }, status: "Waiting for them to confirm on screen — nothing recorded yet." } : draft;
  }),
  tool("draft_checkin", "checkInRepair", "Prepare a new repair's check-in for confirmation — nothing is logged until Check in is tapped on the card. Needs the customer's name, the device, its colour and the issue; pass phone, email, accessories left, notes, price (repairCost, TTD) and due date only if they were given. Never guess a missing detail — ask for it.", checkinInput, async (input, ctx) => {
    if (!canConfirm("checkIn", ctx)) return { error: "Checking in repairs through Sorin is switched off (Sorin settings → What Sorin can change)." };
    const draft = moneyDraft("checkIn", input, { title: "Check in this repair? — waiting for your confirmation", lines: [
      `${input.customerName}${input.phone ? ` · ${input.phone}` : ""}${input.email ? ` · ${input.email}` : ""}`,
      `${input.device} · ${input.deviceColor}`,
      `Issue: ${input.issues}`,
      ...(input.accessories ? [`Left with us: ${input.accessories}`] : []),
      ...(input.repairCost != null ? [`Price TT$${input.repairCost.toFixed(2)}`] : []),
      ...(input.repairDueDate ? [`Due ${input.repairDueDate}`] : []),
      ...(input.notes ? [`Notes: ${input.notes}`] : []),
      "Status: Received",
    ] }, ctx);
    return draft.changeDraft ? { changeDraft: { ...draft.changeDraft, button: "Check in" }, status: "Waiting for them to confirm on screen — nothing logged yet." } : draft;
  }),
  tool("create_lead", "addLead", "Add a lead. Supply the customer name or phone and any requested non-financial details.", z.strictObject(z.object(leadFields).partial().shape), async (input, ctx) => {
    const saved = await addLead(input);
    return recordSaved(saved, signUndo({ type: "leadNew", perm: "addLead", label: "Remove this lead", data: { id: saved.id } }, ctx));
  }),
  tool("update_lead", "updateLead", "Update non-financial lead fields after using search_leads. For quote changes use draft_lead_quote.", patch(z.object(leadFields)), async (input, ctx) => {
    const fields = changedFields(input);
    const before = (await listLeads()).find((row) => row.id === input.id);
    const saved = await updateLead(fields);
    const { id: _id, ...changed } = fields;
    return recordSaved(saved, before && signUndo({ type: "lead", perm: "updateLead", label: "Restore the lead", data: { id: input.id, previous: previousValues(before, Object.keys(changed)) } }, ctx));
  }),
  tool("draft_lead_quote", "updateLead", "Prepare a lead quote amount in TTD. Find the lead first. Only an owner can confirm or use this financial action.", quoteInput, async (input, ctx) => {
    if (!canConfirm("leadQuote", ctx)) return { error: "Only an owner can prepare a quote." };
    const lead = await leadQuoteState(input.id);
    return moneyDraft("leadQuote", input, { title: "Confirm lead quote", lines: [`Lead #${input.id}: ${lead.quoted_amount ?? "No quote"} → TT$${input.quotedAmount.toFixed(2)}`], revision: lead.revision }, ctx);
  }),
  tool("add_supplier_contact", "manageSupplierContacts", "Add a supplier to the Supplier Contact List tab. Needs the company name; save whatever else was given — contact person, phone, WhatsApp, email, website, address, what they supply, notes — exactly as the person wrote it, and never invent a detail. If the company is already listed, update that contact instead. Say what was saved.", z.strictObject({ ...z.object(supplierFields).partial().shape, company: requiredText }), async (input, ctx) => {
    const saved = await addSupplierContact(input);
    return { added: true, contact: saved, undo: signUndo({ type: "supplierContactNew", perm: "manageSupplierContacts", label: `Remove ${saved.company} from the list`, data: { id: saved.id } }, ctx) };
  }),
  tool("update_supplier_contact", "manageSupplierContacts", "Change a supplier's details on the Supplier Contact List tab. Use supplier_contacts first for the exact id. Send only the fields the person asked to change; an empty string clears a detail. Say what it was and what it is now.", patch(z.object(supplierFields)), async (input, ctx) => {
    const fields = changedFields(input);
    const before = await getSupplierContact(input.id);
    const saved = await updateSupplierContact(fields);
    const { id: _id, ...changed } = fields;
    const diff = Object.fromEntries(Object.keys(changed).filter((k) => before[k] !== saved[k]).map((k) => [k, { was: before[k], now: saved[k] }]));
    if (!Object.keys(diff).length) return { id: saved.id, company: saved.company, unchanged: true };
    const undo = signUndo({ type: "supplierContact", perm: "manageSupplierContacts", label: `Put ${before.company}'s details back`, data: { id: input.id, previous: previousValues(before, Object.keys(diff)) } }, ctx);
    return { updated: true, id: saved.id, company: saved.company, changes: diff, undo };
  }),
  tool("remove_supplier_contact", "manageSupplierContacts", "Remove a supplier from the Supplier Contact List tab, only when the person asks to remove or delete it. Use supplier_contacts first for the exact id. It can be put back with Undo.", z.strictObject({ id }), async (input, ctx) => {
    const before = await getSupplierContact(input.id);
    await deleteSupplierContact({ id: input.id });
    return { removed: true, id: before.id, company: before.company, undo: signUndo({ type: "supplierContactRemoved", perm: "manageSupplierContacts", label: `Put ${before.company} back on the list`, data: { id: before.id } }, ctx) };
  }),
  tool("update_price", "editPrices", "Change a listed selling price on the Prices tab, only when asked. Use price_lookup first for the exact model and option labels, and ask which option if several could match (e.g. Incell vs OLED screen). Takes effect straight away; say what the price was and what it is now.", priceEdit, async (input, ctx) => {
    const { row, entry, options, error } = await catalogEntry(input, ctx);
    if (error) return { error };
    if (!entry) return { error: `${row.name} has no "${input.repairType}" price. Its options: ${options.join(", ") || "none yet"}.${may(ctx.perms, "addPrices", ctx.role) ? " Use create_price for a new option." : ""}` };
    const result = { model: row.name, repairType: entry.type, previous: entry.value, price: input.price, currency: "TTD" };
    if (entry.value === input.price) return { ...result, unchanged: true };
    await savePriceModels({ models: [{ name: row.name, brand: row.brand, entries: [{ type: entry.type, value: input.price }] }] });
    const undo = signUndo({ type: "price", perm: "editPrices", label: `Put the ${row.name} ${entry.type} price back to ${entry.value}`, data: { model: row.name, brand: row.brand, type: entry.type, previous: entry.value } }, ctx);
    return { ...result, updated: true, undo };
  }),
  tool("create_price", "addPrices", "Add a new selling price to the Prices tab, only when asked: a new repair option on a listed model, or a model that isn't listed yet with its first price. Use price_lookup first so a listed model is named exactly; if it lists only similar devices (iPad 10.2 when they said iPad 10), add the price under the device they named. Save exactly the device, repair and price they gave — the repair as they named it (\"battery replacement\" → Battery Replacement, not just Battery). Then say all three: device, repair and price. If the option already has a price, use update_price instead.", priceAdd, async (input, ctx) => {
    const { row, entry, error, wrongDevice } = await catalogEntry(input, ctx);
    if (wrongDevice) return { error };
    if (entry) return { error: `${row.name} already has a ${entry.type} price (${entry.value}).${may(ctx.perms, "editPrices", ctx.role) ? " Use update_price to change it." : ""}` };
    // Exactly the device, repair and price asked for, written the way the Prices tab
    // writes them: "IPAD 10" / "BATTERY REPLACEMENT" → "iPad 10" / "Battery Replacement".
    const name = row?.name || modelLabel(input.model);
    const type = await optionLabel(shopRepairType(input.model, input.repairType));
    const brand = row?.brand || brandFor(name, input.brand);
    await savePriceModels({ models: [{ name, brand, entries: [{ type, value: input.price }] }] });
    const undo = signUndo({ type: "price", perm: "addPrices", label: `Remove the ${name} ${type} price`, data: { model: name, brand, type, previous: "", newModel: !!error } }, ctx);
    return { added: true, newModel: !!error, model: name, ...(row ? {} : { brand }), repairType: type, price: input.price, currency: "TTD", undo };
  }),
  ...priceListTools({ tool, sameKey }),
  tool("update_inventory", "updateInventory", "Change the stock count of an item already in Inventory, only when asked: add or take away stock (change), or set the exact count (quantity). Use inventory_lookup first for the exact section, item and quality. Say what the count was and what it is now.", stockChange, async (input, ctx) => {
    const { row, error } = await stockRow(input);
    if (error) return { error };
    const delta = input.quantity !== undefined ? input.quantity - row.quantity : input.change;
    const result = { section: row.section, item: row.item, quality: row.quality || undefined, previous: row.quantity };
    if (!delta) return { ...result, quantity: row.quantity, unchanged: true };
    if (row.quantity + delta < 0) return { error: `Only ${row.quantity} ${row.label} in stock — can't take away ${-delta}.` };
    const moved = await adjustInventoryItem(row.key, delta, { reason: "Sorin" });
    const undo = signUndo({ type: "stock", perm: "updateInventory", label: `Put ${row.label} back to ${row.quantity}`, data: { key: row.key, delta, after: moved.quantity, label: row.label } }, ctx);
    return { ...result, quantity: moved.quantity, updated: true, undo };
  }),
  tool("create_inventory_item", "addInventory", "Add a new item to an existing Inventory section with its starting quantity, only when asked. Check with inventory_lookup first that it isn't already listed — if it is, use update_inventory.", stockAdd, async (input) => {
    const { sections = [] } = await listInventory();
    const section = sections.find((name) => name.toLowerCase() === input.section.trim().toLowerCase());
    if (!section) return { error: `There's no "${input.section}" section in Inventory. Sections: ${sections.join(", ")}.` };
    await addInventoryItem({ section, item: input.item, quality: input.quality, quantity: input.quantity });
    return { added: true, section, item: input.item, quality: input.quality || undefined, quantity: input.quantity };
  }),
  tool("set_parts_order_status", "updatePartsOrder", "Change only a parts order's status. Find the parts order first.", z.strictObject({ id, status: z.enum(statuses) }), async (input, ctx) => {
    const before = await getPartsOrder(input.id).catch(() => null);
    const saved = await updatePartsOrder(input);
    return recordSaved(saved, before && signUndo({ type: "parts", perm: "updatePartsOrder", label: "Restore the parts order status", data: { id: input.id, previous: { status: before.status } } }, ctx));
  }),
  // Prepares a signed preview. The owner confirms separately through confirmMoneyChange.
  tool("draft_invoice", "createInvoice", "Show an invoice draft for an authorized user to review. This tool creates no invoice. Once the authorized user has asked for an invoice and supplied the details, account for any money already received with payment before drafting. Ask if a deposit was paid or is only requested when unclear. For a percentage on one of several lines ask for its basis or pass the confirmed TTD amount. Once payment is resolved, call it immediately, including when details follow in a separate message. The Create invoice button on the card is the confirmation. To bill from the Prices tab, first use price_lookup, then send billTo and catalogItems with the exact model and repairType labels. Ask which option if several match. Supply items with explicit TTD rates only if the customer-specific rates were given by the user. Use repairIds to bill existing repairs at their recorded prices. Never copy a repair's notes (check-in, internal or diagnostic notes, or its activity) into a line or the invoice — they're for the shop only, and any that are found are taken out. An already-invoiced repair is refused. When asked to create and send, set sendToCustomer so the single confirmation also emails the verified invoice.", invoiceInput, async (input, ctx) => {
    if (!canConfirm("createInvoice", ctx)) return { error: "Permission is required and invoices can't be created from this device." };
    if (ctx.requirePaymentInterpretation && !input.payment)
      return { error: "Resolve the payment from the invoice conversation: amount or percent received, unpaid if explicitly outstanding, unclear if ambiguous, or unmentioned if nobody mentioned payment. Ask only for missing information." };
    if (ctx.requirePaymentInterpretation && input.sendToCustomer === undefined)
      return { error: "Read the invoice conversation and set sendToCustomer true for an explicit send request, otherwise false. Do not ask again when the delivery instruction is clear." };
    const { catalogItems, assumed, ...draftInput } = input;
    // Nothing is shown for approval on a guess: unclear details go back to the person as a question.
    if (assumed?.length) return { error: `Don't guess on an invoice. Ask the person, in one short message, to confirm: ${assumed.join("; ")}. Draft it once they've answered.` };
    if (catalogItems) {
      if (!input.billTo?.name && !input.repairIds?.length) return { error: "Who is the invoice for? Give the customer's name." };
      if ((input.items?.length || 0) + catalogItems.length > 20) return { error: "An invoice can have at most 20 lines." };
      draftInput.items = [...(input.items || []), ...await invoiceCatalogLines(catalogItems)];
    }
    const built = await buildInvoice(draftInput);
    if (built.error) return { error: built.error };
    const { invoice, repairs, repairNotesRemoved } = built;
    const total = invoice.items.reduce((sum, i) => sum + Math.round(i.qty * i.rate * 100) / 100, 0);
    const lines = [
      `For ${invoice.billTo.name}${invoice.billTo.phone ? ` · ${invoice.billTo.phone}` : ""}`,
      ...invoice.items.map((i) => `${i.description}${i.detail ? ` — ${i.detail}` : ""} · ${i.qty > 1 ? `${i.qty} × ` : ""}${tt(i.rate)}`),
      `Total ${tt(total)} · already paid ${tt(invoice.paymentMade)} · balance ${tt(total - invoice.paymentMade)}`,
      ...(repairs.length ? [`Linked to ${repairs.map((t) => "repair #" + t.id).join(", ")}`] : []),
    ];
    // What the card shows is what gets saved: the figures are signed with the draft and checked again on confirm.
    const details = { title: "Review this invoice — nothing is saved until you confirm", lines, total: round2(total), paid: invoice.paymentMade };
    const hasEmail = emailAddress.safeParse(invoice.billTo.email).success;
    if (hasEmail) details.to = invoice.billTo.email;
    if (input.sendToCustomer) {
      if (!canConfirm("emailInvoice", ctx)) return { error: "Emailing invoices is switched off for this session." };
      if (!hasEmail) return { error: "What email address should receive the invoice?" };
      details.title = "Review this invoice — it is created and emailed when you confirm";
      lines.push(`Email PDF to ${details.to} after creation`);
    }
    // The full invoice as it will be saved, for the card's preview (display only — the server rebuilds it from the signed input).
    const preview = {
      customer: { name: invoice.billTo.name, phone: invoice.billTo.phone || "", email: invoice.billTo.email || "" },
      lines: invoice.items.map((i) => ({ description: i.description, detail: i.detail || "", qty: i.qty, rate: i.rate, amount: round2(i.qty * i.rate) })),
      total: round2(total), paid: invoice.paymentMade, balance: round2(total - invoice.paymentMade),
      invoiceDate: input.invoiceDate || shopToday(), dueDate: input.dueDate || input.invoiceDate || shopToday(), terms: input.terms || "Due on Receipt",
      repairs: repairs.map((t) => String(t.id)),
      emailTo: input.sendToCustomer ? details.to : "",
      canEmail: hasEmail && !!canConfirm("emailInvoice", ctx),
    };
    const draft = moneyDraft("createInvoice", draftInput, details, ctx);
    if (!draft.changeDraft) return draft;
    return { changeDraft: { ...draft.changeDraft, preview, button: input.sendToCustomer ? "Create and send invoice" : "Create invoice" }, status: "Waiting for you to review and confirm on screen — nothing created yet.",
      ...(repairNotesRemoved ? { repairNotesRemoved: true, note: "Text from the repair's internal notes was left off the invoice — repair notes are for the shop only." } : {}) };
  }),
  tool("edit_invoice", "editInvoice", "Update an existing invoice straight away when the person asks (owner or staff) — e.g. 'change the Diagnostic line to Battery Replacement', 'make it 450', 'fix the customer's email'. Find its exact number first with search_invoices/get_invoice (or use the one just discussed). Change only the requested fields. Line numbers are 1-based as get_invoice lists them; use lineEdits for a line's description, detail, qty or rate, addLines to add and removeLines to remove. When the invoice is linked to a repair, the repair's price is updated to match the new total (as the invoice editor does). Never change payments, the invoice number or repair links, and never copy a repair's notes onto the invoice (any found are taken out). Ask if the invoice or line is ambiguous. It doesn't email it — use send_invoice_email when they ask to send it.", invoiceEditInput, async (input, ctx) => {
    if (!may(ctx.perms, "editInvoice", ctx.role)) return { error: "Editing invoices from Sorin is switched off for this session (Sorin settings → What Sorin can change)." };
    const invoice = await findInvoice(input.invoice);
    if (!invoice) return { error: "Invoice not found. Search for the exact invoice first." };
    const { invoice: ref, billTo, lineEdits, addLines, removeLines, ...fields } = input;
    const changes = { ...fields };
    if (billTo && Object.keys(billTo).length) changes.billTo = { ...invoice.billTo, ...billTo };
    if (lineEdits || addLines || removeLines) {
      const items = invoice.items.map(({ description, detail, qty, rate }) => ({ description, detail, qty, rate }));
      const removed = new Set(removeLines || []);
      const seen = new Set();
      for (const { line, ...patch } of lineEdits || []) {
        if (!items[line - 1] || seen.has(line) || removed.has(line) || !Object.keys(patch).length) return { error: "Invalid, duplicate or conflicting invoice line edit." };
        seen.add(line);
        Object.assign(items[line - 1], patch);
      }
      if ([...removed].some((line) => !items[line - 1])) return { error: "Invoice line not found." };
      changes.items = [...items.filter((_, i) => !removed.has(i + 1)), ...(addLines || []).map((line) => ({ ...line, qty: line.qty ?? 1 }))];
      if (!changes.items.length || changes.items.length > 100) return { error: "An invoice must contain between 1 and 100 lines." };
      const total = changes.items.reduce((sum, line) => sum + Math.round(line.qty * line.rate * 100), 0) / 100;
      if (total < invoice.paymentMade) return { error: "The revised total would be below recorded payments. Review this manually." };
    }
    if (!Object.keys(changes).length) return { error: "Specify what to change." };
    // Staff's repair notes never go on the customer's invoice.
    let repairNotesRemoved = false;
    if (changes.items || changes.notes != null) {
      const cleaned = await stripRepairNotes({ billTo: changes.billTo || invoice.billTo, ticketIds: invoice.ticketIds, items: changes.items, notes: changes.notes });
      repairNotesRemoved = cleaned.removed;
      if (changes.items) changes.items = cleaned.invoice.items;
      if (changes.notes != null) changes.notes = cleaned.invoice.notes;
    }
    const updated = await updateInvoice(invoice.id, changes, { expectedRevision: invoice.updatedAt });
    const repairsUpdated = changes.items ? await syncRepairPricesFromInvoice(updated) : { updated: [], unmatched: [] };
    return { updated: true, number: updated.number, customer: updated.billTo.name, total: updated.total, balanceDue: updated.balanceDue, changedFields: Object.keys(changes),
      lines: updated.items.map((i, n) => ({ line: n + 1, description: i.description, detail: i.detail || undefined, qty: i.qty, rate: i.rate })),
      ...(repairsUpdated.updated.length ? { repairsUpdated: repairsUpdated.updated } : {}),
      ...(repairsUpdated.unmatched.length ? { repairsNotUpdated: repairsUpdated.unmatched, note: "These linked repairs' prices couldn't be matched to the invoice lines — check them on the Repairs page." } : {}),
      ...(repairNotesRemoved ? { repairNotesRemoved: true, notesLeftOff: "Text from the repair's internal notes was left off the invoice — repair notes are for the shop only." } : {}),
      previouslyEmailed: !!updated.emailedAt };
  }),
  tool("send_invoice_email", "emailInvoice", "Email an existing invoice to its customer straight away, when the person asks to send / email / resend it (owner or staff). Uses the shop's usual invoice email from the linked mailbox, with the PDF attached and a link to view it. Find the invoice first (search_invoices / get_invoice, or the one just created or edited). Goes to the customer's email on the invoice unless they give another address; ask for one if there's none. Only pass message if they asked for particular wording. If it was emailed to the same address in the last 10 minutes it isn't sent again unless resend is true (they asked to resend). Report exactly who it went to.", invoiceSendNowInput, async (input, ctx) => {
    if (!may(ctx.perms, "emailInvoice", ctx.role)) return { error: "Emailing invoices from Sorin is switched off for this session (Sorin settings → What Sorin can change)." };
    if (!ctx.baseUrl) return { error: "Can't build the invoice link from here — send it from the Invoices page." };
    const { resend, ...emailInput } = input;
    const built = await buildInvoiceEmail(emailInput);
    if (built.error) return { error: built.error };
    const { invoice, sender, email } = built;
    const recent = (invoice.emails || []).find((e) => [].concat(e.to || []).includes(email.to) && Date.now() - Date.parse(e.sentAt || 0) < 10 * 60_000);
    if (recent && !resend) return { alreadySent: true, number: invoice.number, to: email.to, sentAt: recent.sentAt, note: "It was emailed to this address a few minutes ago — not sent again. Say 'resend' to send another copy." };
    const invoiceUrl = `${ctx.baseUrl}/api/invoice?token=${encodeURIComponent(invoice.token)}&format=pdf`;
    const sent = await sendInvoiceMail({ invoice, senderId: email.senderId, to: email.to, cc: email.cc || "", subject: email.subject,
      message: email.message, pdfBase64: await invoicePdfBase64(invoice), includeLink: true, invoiceUrl });
    await recordInvoiceEmail(invoice.id, { ...sent, via: "Sorin", by: ctx.role });
    return { sent: true, number: invoice.number, customer: invoice.billTo?.name || "", to: sent.to, cc: sent.cc?.length ? sent.cc : undefined, from: sender.fromEmail, subject: sent.subject, balanceDue: invoice.balanceDue, pdfAttached: sent.attached };
  }),
  tool("draft_invoice_email", "emailInvoice", "Only when the person wants to check the email before it goes: prepare it as a card they send with the Send button. Otherwise use send_invoice_email. Uses the shop's usual invoice email and linked mailbox, attaches the PDF and links to it. Find the invoice first (search_invoices / get_invoice); if it was just created, use its number. Only pass to/message if the person gave them.", invoiceEmailInput, async (input, ctx) => {
    if (!canConfirm("emailInvoice", ctx)) return { error: "Permission is required and invoices can't be emailed from this device." };
    const built = await buildInvoiceEmail(input);
    if (built.error) return { error: built.error };
    const { invoice, sender, email } = built;
    const last = (invoice.emails || []).at(-1);
    const lines = [
      `Invoice ${invoice.number} · ${invoice.billTo?.name || ""} · balance ${tt(invoice.balanceDue)}`,
      `To ${email.to}${email.cc ? ` · cc ${email.cc}` : ""}`,
      `From ${sender.fromName ? `${sender.fromName} <${sender.fromEmail}>` : sender.fromEmail}`,
      `Subject: ${email.subject}`,
      email.message.length > 400 ? email.message.slice(0, 400).trimEnd() + "…" : email.message,
      "PDF attached, with a link to view it",
      ...(last ? [`Already emailed to ${[].concat(last.to || []).join(", ")} on ${String(last.sentAt || "").slice(0, 10)}`] : []),
    ];
    const draft = moneyDraft("emailInvoice", email, { title: "Send this invoice by email? — waiting for your confirmation", lines }, ctx);
    return draft.changeDraft ? { changeDraft: { ...draft.changeDraft, button: "Send email" }, status: "Waiting for you to tap Send — nothing has been emailed yet." } : draft;
  }),
  tool("draft_ready_email", "emailReady", "Prepare the shop's usual \"Great news! Your device has been repaired and is ready for collection\" email for a repair, as a card the person sends with the Send button. Use it when they ask to email / send / notify a customer that their device is repaired or ready — never say you can't. Find the repair first (search_repairs). It goes to the email on the repair unless they give another (ask if there's none). The email includes the device, the balance due and where to collect it, with the shop's design and the collection-day buttons. Use it for a repair that is Repaired; if it isn't, say what status it has and check before drafting. Only pass message if they asked for particular wording. Nothing is sent until they tap Send.", readyEmailInput, async (input, ctx) => {
    if (!canConfirm("readyEmail", ctx)) return { error: "Permission is required and ready-for-collection emails can't be sent from this device." };
    const ticket = await getTicketById(input.repair);
    if (!ticket) return { error: `There's no repair #${input.repair}.` };
    const draft = await readyEmailDraft(await readyTicket(ticket), INVOICE_BUSINESS);
    const sender = draft.senders.find((x) => x.isDefault) || draft.senders[0];
    if (!sender) return { error: "No email account is linked yet — the owner adds one in Settings → Email, then you can send emails." };
    const to = input.to || ticket.email || "";
    if (!to) return { error: `Repair #${ticket.id} has no email address for ${ticket.customerName || "the customer"}. Ask the person for it.` };
    if (!emailAddress.safeParse(to).success) return { error: `"${to}" isn't a valid email address. Ask for the right one.` };
    const message = (input.message || draft.message).slice(0, 5000);
    const email = { ticketId: String(ticket.id), to, subject: draft.subject.slice(0, 200), message, senderId: sender.id };
    const last = (await listTicketNotes(ticket.id)).find((n) => n.note.startsWith(READY_NOTE));
    const lines = [
      `Repair #${ticket.id} · ${ticket.customerName || ""} · ${ticket.device || ""} · ${ticket.status}`,
      `To ${to}`,
      `From ${sender.fromName ? `${sender.fromName} <${sender.fromEmail}>` : sender.fromEmail}`,
      `Subject: ${email.subject}`,
      message.length > 500 ? message.slice(0, 500).trimEnd() + "…" : message,
      "Also shows the device, balance due and where to collect it, with the collection-day buttons",
      ...(last ? [`Already emailed before — ${last.note.replace(/^Ready-for-collection email sent to /, "to ")}`] : []),
    ];
    const card = moneyDraft("readyEmail", email, { title: "Send the ready-for-collection email? — waiting for your confirmation", lines }, ctx);
    return card.changeDraft ? { changeDraft: { ...card.changeDraft, button: "Send email" }, status: "Waiting for you to tap Send — nothing has been emailed yet.",
      ...(ticket.status !== "Repaired" ? { note: `This repair's status is ${ticket.status}, not Repaired.` } : {}) } : card;
  }),
  tool("draft_bank_transaction", "bankTransaction", "Prepare a cash or bank deposit or withdrawal in TTD so the owner can confirm it. Ask for missing amount, account, type or date. This records an existing transaction; it never sends or moves money.", bankInput, (input, ctx) =>
    moneyDraft("bankTransaction", input, { title: "Confirm cash or bank transaction", lines: [
      `${input.accountType} ${input.kind} · TT$${input.amount.toFixed(2)}`,
      `${input.occurredAt}${input.category ? ` · ${input.category}` : ""}`,
      ...[input.reference, input.notes].filter(Boolean),
    ] }, ctx)),
].map((def) => ["draft_lead_quote", "draft_bank_transaction", "draft_invoice", "draft_invoice_email", "draft_ready_email", "draft_repair_payment", "draft_checkin"].includes(def.name)
  // Invoice, payment and check-in drafts are only previews: the card's button is the confirmation.
  ? { ...def, changes: !STAFF_DRAFTS.includes(def.name), access: { owner: !STAFF_DRAFTS.includes(def.name), sections: def.name === "draft_bank_transaction" ? ["accounting"] : [] } } : def);

export const FIND_PARTS_ORDER = {
  name: "find_parts_orders",
  description: "Find parts-order IDs by part, vendor, repair number or order ID.",
  input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  zod: z.strictObject({ query: requiredText }),
  access: { sections: ["partsOrders"] },
  async run({ query }) {
    const q = query.toLowerCase().replace(/^#/, "");
    return (await listPartsOrders()).filter((row) => [row.id, row.part, row.vendor, row.ticketId].some((value) => String(value || "").toLowerCase().includes(q)))
      .slice(0, 15).map(({ id, part, vendor, ticketId, status }) => ({ id, part, vendor, ticketId, status }));
  },
};

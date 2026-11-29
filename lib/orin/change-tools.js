import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sql } from "../db.js";
import { signPublicLink, validPublicLink } from "../security.js";
import { getTicketById, listTechnicians, TICKET_STATUSES, updateTicket } from "../tickets.js";
import { addAppointment, updateAppointment, APPOINTMENT_STATUSES } from "../appointments.js";
import { addReminder, listReminders, updateReminder } from "../reminders.js";
import { addLead, LEAD_STATUSES, updateLead } from "../leads.js";
import { listPartsOrders, updatePartsOrder } from "../parts-orders.js";
import { addBankTransaction } from "../bank-transactions.js";
import { may, permissionDef } from "./permissions.js";

export const CHANGE_REQUEST = /^\s*(?:(?:yes[, ]+)?please\s+|(?:can|could|would|will) you\s+(?:please\s+)?|(?:i want|i need) you to\s+)?(?:add|assign|book|cancel|change|clear|complete|create|draft|edit|log|mark|move|prepare|put|reassign|record|remove|reopen|reschedule|save|set|tick|update)\b/i;

const text = z.string().trim().max(500);
const requiredText = text.min(1);
const id = z.string().trim().min(1).max(100);
const date = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const money = z.number().nonnegative().max(99999999).multipleOf(0.01);
const ticketId = id.transform((value) => value.replace(/^#/, ""));
const appTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const statuses = ["ordered", "arrived", "backordered", "cancelled"];

const appointmentFields = {
  client: requiredText, phone: text, device: text, issue: text, technician: text,
  date, time: appTime, source: text, notes: text, status: z.enum(APPOINTMENT_STATUSES),
};
const reminderFields = { title: requiredText, notes: text, dueAt: timestamp.nullable(), assignee: text, priority: text, ticketId };
const leadFields = {
  customerName: text, phone: text, email: text, device: text, issue: text,
  source: text, status: z.enum(LEAD_STATUSES), followUpDate: z.union([date, z.literal("")]),
};
const bankFields = {
  accountType: z.enum(["bank", "cash"]), kind: z.enum(["deposit", "withdrawal"]),
  amount: money.min(0.01), occurredAt: timestamp, category: text.optional(), reference: text.optional(), notes: text.optional(),
};

const priceInput = z.strictObject({ id: ticketId, repairCost: money });
const statusInput = z.strictObject({ id: ticketId, status: z.enum(TICKET_STATUSES) });
const quoteInput = z.strictObject({ id, quotedAmount: money });
const bankInput = z.strictObject(bankFields);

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

async function repairChange(input, ticket = null) {
  ticket ||= await ticketFor(input);
  const updated = await updateTicket({ ...input, expectedVersion: ticket.currentVersion });
  return { id: updated.id, status: updated.status, technician: updated.technician, repairDueDate: updated.repairDueDate };
}

function recordSaved(record) {
  return { id: record.id, status: record.status, ...(record.done !== undefined ? { done: record.done } : {}) };
}

// Bind confirmed financial changes to the issuing owner device and to the
// exact payload presented on the card. The API rechecks permission at save.
const moneyActions = {
  repairPrice: { perm: "repairPrice", section: "invoiceFigures", input: priceInput },
  repairStatus: { perm: "repairStatus", section: "invoiceFigures", input: statusInput },
  leadQuote: { perm: "updateLead", section: "invoiceFigures", input: quoteInput },
  bankTransaction: { perm: "bankTransaction", section: "accounting", input: bankInput },
};

function canConfirm(type, ctx) {
  const action = moneyActions[type];
  return action && ctx.role === "owner" && !ctx.hidden.includes(action.section) && may(ctx.perms, action.perm, ctx.role);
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

export async function confirmMoneyChange(raw, ctx) {
  const { payload, signature } = raw || {};
  if (typeof payload !== "string" || payload.length > 10000 || !validPublicLink("sorin-money", payload, signature)) {
    throw new Error("Open a new Sorin draft before saving.");
  }
  const { type, input, details, deviceId, createdAt, id: requestId } = JSON.parse(payload);
  if (deviceId !== ctx.deviceId || Date.now() - createdAt > 30 * 60_000) throw new Error("This draft expired or belongs to another device.");
  if (!canConfirm(type, ctx)) throw new Error("This change is not permitted for this owner session or device.");
  const fields = moneyActions[type].input.parse(input);
  if (type === "bankTransaction") return recordSaved(await addBankTransaction(fields, { requestId }));
  if (type === "leadQuote") return recordSaved(await updateLead(fields, { expectedRevision: details.revision }));
  return recordSaved(await updateTicket({ ...fields, expectedVersion: details.version }));
}

export const CHANGE_TOOLS = [
  tool("set_repair_status", "repairStatus", "Change a repair's status as requested. Find the repair first. A change that affects recorded sales returns a draft for owner confirmation.", statusInput, async (input, ctx) => {
    const ticket = await ticketFor(input);
    if ((ticket.status === "Picked Up") !== (input.status === "Picked Up")) {
      return moneyDraft("repairStatus", input, { title: "Confirm sales-affecting status change", lines: [`Repair #${input.id}: ${ticket.status} → ${input.status}`], version: ticket.currentVersion }, ctx);
    }
    return repairChange(input, ticket);
  }),
  tool("set_repair_technician", "repairTechnician", "Assign a repair to a technician. Find the repair first; use an existing technician name or an empty string to clear.", z.strictObject({ id: ticketId, technician: text }), async (input) => {
    if (input.technician) {
      const match = (await listTechnicians()).find((t) => t.name.toLowerCase() === input.technician.toLowerCase());
      if (!match) throw new Error("Choose an existing technician.");
      input = { ...input, technician: match.name };
    }
    return repairChange(input);
  }),
  tool("set_repair_due_date", "repairDueDate", "Set a repair's due date (YYYY-MM-DD or null to clear). Find the repair first.", z.strictObject({ id: ticketId, repairDueDate: date.nullable() }), (input) => repairChange(input)),
  tool("update_repair_details", "repairDetails", "Update only the requested customer name, phone, email, device, or issue details. Find the repair first.",
    patch(z.object({ customerName: requiredText, phone: text, email: text, device: requiredText, issues: text })).extend({ id: ticketId }),
    (input) => repairChange(changedFields(input))),
  tool("draft_repair_price", "repairPrice", "Prepare a repair price change in TTD after finding the repair. It takes effect only when the owner saves the card.", priceInput, async (input, ctx) => {
    const ticket = await ticketFor(input);
    return moneyDraft("repairPrice", input, { title: "Confirm repair price", lines: [`Repair #${input.id}: ${ticket.repairCost || "No price"} → TT$${input.repairCost.toFixed(2)}`], version: ticket.currentVersion }, ctx);
  }),
  tool("book_appointment", "addAppointment", "Book a shop appointment in Trinidad and Tobago local time. Ask for client, date and time if missing.", z.strictObject({
    ...z.object(appointmentFields).partial().shape, client: requiredText, date, time: appTime,
  }), async (input) => recordSaved(await addAppointment(input))),
  tool("update_appointment", "updateAppointment", "Update or reschedule an appointment. Find the appointment first; times are local to Trinidad and Tobago.", patch(z.object(appointmentFields)), async (input) => recordSaved(await updateAppointment(changedFields(input)))),
  tool("create_reminder", "addReminder", "Create a staff reminder. Use an ISO date and time with the local offset when provided.", z.strictObject({
    ...z.object(reminderFields).partial().shape, title: requiredText,
  }), async (input) => {
    if (input.ticketId) await ticketFor({ id: input.ticketId });
    return recordSaved(await addReminder(input));
  }),
  tool("update_reminder", "updateReminder", "Complete, reopen, or update a staff reminder after finding it. Cash and other automatic reminders are managed by their original workflow.", patch(z.object({ ...reminderFields, done: z.boolean() })), async (input) => {
    const reminder = (await listReminders()).find((row) => row.id === input.id);
    if (!reminder) throw new Error("Reminder not found.");
    if (reminder.kind || reminder.expenseId || reminder.amount != null) throw new Error("Automatic or financial reminders must be handled in their original workflow.");
    if (input.ticketId) await ticketFor({ id: input.ticketId });
    return recordSaved(await updateReminder(changedFields(input)));
  }),
  tool("create_lead", "addLead", "Add a lead. Supply the customer name or phone and any requested non-financial details.", z.strictObject(z.object(leadFields).partial().shape), async (input) => recordSaved(await addLead(input))),
  tool("update_lead", "updateLead", "Update non-financial lead fields after using search_leads. For quote changes use draft_lead_quote.", patch(z.object(leadFields)), async (input) => recordSaved(await updateLead(changedFields(input)))),
  tool("draft_lead_quote", "updateLead", "Prepare a lead quote amount in TTD. Find the lead first. Only an owner can confirm or use this financial action.", quoteInput, async (input, ctx) => {
    if (!canConfirm("leadQuote", ctx)) return { error: "Only an owner on a device with invoice figures can prepare a quote." };
    const lead = await leadQuoteState(input.id);
    return moneyDraft("leadQuote", input, { title: "Confirm lead quote", lines: [`Lead #${input.id}: ${lead.quoted_amount ?? "No quote"} → TT$${input.quotedAmount.toFixed(2)}`], revision: lead.revision }, ctx);
  }),
  tool("set_parts_order_status", "updatePartsOrder", "Change only a parts order's status. Find the parts order first.", z.strictObject({ id, status: z.enum(statuses) }), async (input) => recordSaved(await updatePartsOrder(input))),
  tool("draft_bank_transaction", "bankTransaction", "Prepare a cash or bank deposit or withdrawal in TTD so the owner can confirm it. Ask for missing amount, account, type or date. This records an existing transaction; it never sends or moves money.", bankInput, (input, ctx) =>
    moneyDraft("bankTransaction", input, { title: "Confirm cash or bank transaction", lines: [
      `${input.accountType} ${input.kind} · TT$${input.amount.toFixed(2)}`,
      `${input.occurredAt}${input.category ? ` · ${input.category}` : ""}`,
      ...[input.reference, input.notes].filter(Boolean),
    ] }, ctx)),
].map((def) => def.name === "draft_lead_quote" || def.name === "draft_bank_transaction"
  ? { ...def, access: { owner: true, sections: [def.name === "draft_lead_quote" ? "invoiceFigures" : "accounting"] } } : def);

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

import { sql, isReadOnlyDeployment } from "./db.js";
import { consumeInventoryItem, restockInventoryItem, inventoryLabelFromKey } from "./inventory.js";
import { upsertCustomerFromTicket } from "./customers.js";
import { logTicketPaid } from "./payment-log.js";
import { addCardPayment, updateCardPayment, voidCardPayment } from "./card-payments.js";

// Keep in sync with assets/intake.js STATUSES.
export const TICKET_STATUSES = [
  "Received",
  "Diagnosing",
  "Waiting for Parts",
  "Part to be Ordered",
  "Part Ordered",
  "In Progress",
  // Out to Ainsley's: waiting to be dropped off, then being repaired there.
  // (Repairs that had the older "Drop by Ainsley" were moved to the second.)
  "To Be Dropped by Ainsley",
  "Being Repaired by Ainsley",
  // The same, for devices that go out to Tyrone.
  "To Be Dropped by Tyrone",
  "Being Repaired by Tyrone",
  "Repaired",
  "Checked Out - Waiting on Client",
  // A no fix waits for the client, then is collected. Plain "No Fix" is the
  // older single status, kept for repairs that already have it.
  "No Fix - Client to Collect",
  "No Fix - Client Collected",
  "No Fix",
  "Picked Up",
  "Cancelled",
];
const STATUSES = TICKET_STATUSES;

// How the Repairs tab splits repairs (assets/intake.js COMPLETED_STATUSES):
// these three are on "Completed Repairs"; every other status — Cancelled too —
// stays on "Existing repairs". Sorin's "open" means exactly that tab.
export const COMPLETED_STATUSES = ["Picked Up", "No Fix", "No Fix - Client Collected"];
export const OPEN_STATUSES = TICKET_STATUSES.filter((s) => !COMPLETED_STATUSES.includes(s));
export const repairStage = (status) => (COMPLETED_STATUSES.includes(status) ? "completed" : "open");

// Every status where the repair is blocked on a part. The "order parts"
// reminder clock (waiting_for_parts_since) runs across all of them, so
// moving between them — e.g. Waiting for Parts -> Part to be Ordered —
// refines what staff know without restarting the wait.
const PARTS_STATUSES = new Set(["Waiting for Parts", "Part to be Ordered", "Part Ordered"]);
const REPAIR_CHECK_REMINDER_PREFIX = "AUTO_REPAIR_CHECK:";
// Repair-check reminders only fire for tickets stuck in one of these
// statuses — keep in sync with assets/intake.js REPAIR_CHECK_ALERT_STATUSES.
const REPAIR_CHECK_STATUSES = ["Received", "Waiting for Parts"];
// "Stuck" means still in one of the statuses above more than this many days
// after being logged — keep in sync with assets/intake.js REPAIR_CHECK_ALERT_MIN_DAYS.
const REPAIR_CHECK_MIN_DAYS = 2;

// Accept both the current frontend field names and the older ones the first
// intake dashboard used, same compatibility shim apps-script/Code.gs had.
function hasCustomerName(p) {
  return p.customerName != null || p.client != null;
}
function customerNameFrom(p) {
  return p.customerName != null ? p.customerName : (p.client || "");
}
function hasIssues(p) {
  return p.issues != null || p.issue != null;
}
function issuesFrom(p) {
  return p.issues != null ? p.issues : (p.issue || "");
}

function moneyFrom(value, label) {
  if (value == null || String(value).trim() === "") return null;
  const text = String(value).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error(`${label} must be a valid non-negative amount`);
  return (Math.round(Number(text) * 100) / 100).toFixed(2);
}

function repairCostFrom(p) {
  return moneyFrom(p.repairCost != null ? p.repairCost : p.cost, "Repair cost");
}

function amountPaidFrom(p) {
  return moneyFrom(p.amountPaid != null ? p.amountPaid : p.paid, "Amount paid");
}

function dateFrom(value, label) {
  if (value == null || String(value).trim() === "") return null;
  if (value instanceof Date) {
    if (isNaN(value)) throw new Error(`${label} is invalid`);
    return value.toISOString().slice(0, 10);
  }
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const d = new Date(text);
  if (isNaN(d)) throw new Error(`${label} is invalid`);
  return d.toISOString().slice(0, 10);
}

function inventoryItemKeyFrom(p) {
  return String(p.inventoryItemKey != null ? p.inventoryItemKey : (p.inventory_item_key || "")).trim();
}

// What the client left with the device, as staff see it: "Charger, Case",
// "None" for nothing, "" for not recorded. Whitespace is evened out and it's
// capped so a stray paste can't bloat every ticket version.
export function accessoriesFrom(value) {
  return String(value == null ? "" : value)
    .split(",")
    .map((part) => part.trim().replace(/\s+/g, " "))
    .filter(Boolean)
    .join(", ")
    .slice(0, 500);
}

function deviceColorFrom(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 80).trimEnd() : "";
}

const DEFAULT_TECHNICIANS = ["Liana", "Michael", "Marcus"];

function snapshotFromRow(row) {
  return {
    customerName: row.customer_name || "",
    phone: row.phone || "",
    email: row.email || "",
    device: row.device || "",
    deviceColor: row.device_color || "",
    issues: row.issues || "",
    status: row.status || "",
    notes: row.notes || "",
    repairCost: row.repair_cost == null ? "" : String(row.repair_cost),
    amountPaid: row.amount_paid == null ? "" : String(row.amount_paid),
    paymentMethod: row.payment_method || "",
    cardType: row.payment_card_type || "",
    cardPaymentId: row.card_payment_id || "",
    technician: row.technician || "",
    repairDueDate: dateFrom(row.repair_due_date, "Repair due date"),
    accessories: row.accessories || "",
    inventoryItemKey: row.inventory_item_key || "",
    inventoryItemLabel: row.inventory_item_label || "",
    inventorySection: row.inventory_section || "",
    inventoryQuantityDelta: row.inventory_quantity_delta || 0,
  };
}

async function insertVersion(ticketId, versionNumber, summary, changeType, snapshot) {
  await sql`
    INSERT INTO ticket_versions (ticket_id, version_number, snapshot, change_summary, change_type)
    VALUES (${ticketId}, ${versionNumber}, ${JSON.stringify(snapshot)}::jsonb, ${summary}, ${changeType})
  `;
}

// Rebuilds the same flat shape apps-script/Code.gs's rowToTicket() returned,
// including a synthesized `history` text blob (one "[iso] summary" line per
// version row) so the existing frontend's historyHtml() renderer — which
// parses that exact format — needs zero changes.
async function rowToTicket(row) {
  const versions = await sql`
    SELECT version_number, change_summary, created_at
    FROM ticket_versions
    WHERE ticket_id = ${row.id}
    ORDER BY version_number ASC
  `;
  const history = versions
    .map((v) => `[${new Date(v.created_at).toISOString()}] ${v.change_summary}`)
    .join("\n");

  return {
    id: row.id,
    created: row.created_at ? new Date(row.created_at).toISOString() : null,
    customerName: row.customer_name || "",
    client: row.customer_name || "",
    phone: row.phone || "",
    email: row.email || "",
    device: row.device || "",
    deviceColor: row.device_color || "",
    issues: row.issues || "",
    issue: row.issues || "",
    status: row.status || "",
    notes: row.notes || "",
    repairCost: row.repair_cost == null ? "" : String(row.repair_cost),
    amountPaid: row.amount_paid == null ? "" : String(row.amount_paid),
    technician: row.technician || "",
    repairDueDate: row.repair_due_date ? dateFrom(row.repair_due_date, "Repair due date") : "",
    accessories: row.accessories || "",
    inventoryItemKey: row.inventory_item_key || "",
    inventoryItemLabel: row.inventory_item_label || "",
    inventorySection: row.inventory_section || "",
    inventoryQuantityDelta: row.inventory_quantity_delta || 0,
    history,
    updated: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    currentVersion: row.current_version || 1,
    waitingForPartsSince: row.waiting_for_parts_since ? new Date(row.waiting_for_parts_since).toISOString() : null,
    partsOrdered: !!row.parts_ordered,
    paymentMethod: row.payment_method || "",
    cardType: row.payment_card_type || "",
    cardPaymentId: row.card_payment_id || "",
    checkinGroup: row.checkin_group || "",
    refunded: row.refunded_total == null ? 0 : Number(row.refunded_total),
    pickedUpAt: row.picked_up_at ? new Date(row.picked_up_at).toISOString() : null,
    warrantyOf: row.warranty_of || "",
    partsCheck: row.parts_check || "",
    partsCheckExpenseId: row.parts_check_expense_id || "",
  };
}

// ---- Card takings link ------------------------------------------------------
// The card payments/payouts ledger this used to feed has been retired (no
// more UI to view or settle it), so "card" is no longer an accepted payment
// method — nothing new should route into that now-invisible ledger. A ticket
// that already has "card" on file keeps working exactly as before: the
// syncTicketCardPayment() call below still reaches it, just via the
// current-value fallback in the "amount changed, method untouched" branch in
// updateTicket() rather than through this allow-list.
const PAYMENT_METHODS = ["", "cash", "transfer"];

function paymentMethodFrom(value, fallback = "") {
  const v = String(value == null ? "" : value).trim().toLowerCase();
  return PAYMENT_METHODS.includes(v) ? v : fallback;
}

/**
 * Reconcile a ticket's linked card payment after the ticket has been written.
 * Returns { cardPaymentId, cardType } to store back on the ticket.
 *
 * Deliberately gives up rather than fights when the linked payment has already
 * been collected: that money is part of a payout's arithmetic, and silently
 * rewriting it would make a past transfer stop adding up. The ticket keeps its
 * link, and correcting it becomes a visible decision in the Account tab.
 */
async function syncTicketCardPayment(ticketId, { method, cardType, amountPaid, customerName, existingId }) {
  const amount = amountPaid == null || amountPaid === "" ? 0 : Number(amountPaid);
  const wantsPayment = method === "card" && amount > 0;
  const type = cardType === "credit" ? "credit" : "debit";

  if (existingId) {
    const [row] = await sql`SELECT * FROM card_payments WHERE id = ${existingId} AND deleted_at IS NULL`;
    if (row && (row.payout_id || row.voided_at)) {
      // Already collected or already voided — leave the ledger alone.
      return { cardPaymentId: existingId, cardType: row.card_type || type };
    }
    if (row && wantsPayment) {
      await updateCardPayment({ id: existingId, gross: amount, cardType: type, customer: customerName });
      return { cardPaymentId: existingId, cardType: type };
    }
    if (row) {
      await voidCardPayment({ id: existingId, reason: "Repair is no longer marked as paid by card" });
      return { cardPaymentId: null, cardType: "" };
    }
  }

  if (!wantsPayment) return { cardPaymentId: null, cardType: "" };
  const payment = await addCardPayment({
    gross: amount,
    cardType: type,
    customer: customerName,
    ticketId,
    notes: "From repair " + ticketId,
  });
  return { cardPaymentId: payment.id, cardType: type };
}

// ---- Monthly sales ledger ---------------------------------------------------
// Revenue is recognized only for tickets that reach "Picked Up" — the same
// definition the Completed Repairs tab uses (assets/intake.js filters that
// list to status === "Picked Up"), not at intake. Each ticket's completion
// month is pinned in tickets.sales_month_key the moment it's first marked
// Picked Up, so later repair-cost corrections (or the ticket being
// un-completed) adjust the correct month even if that's no longer "now".
// Deleting a single picked-up repair takes its sale back off (it was logged
// by mistake or was a test, so it was never a real sale) and marks the ticket
// sales_reversed; restoring it from a backup credits it again. "Clear all"
// is an archive rather than a correction, so cleared repairs keep their
// sales in the history. See lib/db.js's ensureSchema() for the table, and
// rebuildMonthlySales() below for recomputing the whole ledger from scratch.
function monthKeyFrom(date) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

async function adjustMonthlySales(monthKey, salesDelta, countDelta) {
  if (!monthKey || (!salesDelta && !countDelta)) return;
  await sql`
    INSERT INTO monthly_sales (month_key, total_sales, ticket_count, updated_at)
    VALUES (${monthKey}, ${salesDelta}, ${countDelta}, now())
    ON CONFLICT (month_key) DO UPDATE SET
      total_sales = monthly_sales.total_sales + ${salesDelta},
      ticket_count = monthly_sales.ticket_count + ${countDelta},
      updated_at = now()
  `;
}

export async function listMonthlySales({ months = 24 } = {}) {
  const rows = await sql`
    SELECT month_key, total_sales, ticket_count
    FROM monthly_sales
    ORDER BY month_key DESC
    LIMIT ${months}
  `;
  return rows.map((row) => ({
    monthKey: row.month_key,
    totalSales: row.total_sales == null ? 0 : Number(row.total_sales),
    ticketCount: row.ticket_count || 0,
  }));
}

// Recomputes the entire ledger from the tickets table, gated strictly on
// status = 'Picked Up' (matching Completed Repairs, including tickets later
// soft-deleted/cleared — a completed sale stays counted). Backfills
// sales_month_key for any already-Picked-Up ticket that doesn't have one yet
// (pre-dates this column), using updated_at as the best available proxy for
// its completion date. Safe to call any time — e.g. after a definition
// change like this one, or to audit/repair the ledger.
export async function rebuildMonthlySales() {
  await sql`
    UPDATE tickets
    SET sales_month_key = to_char(updated_at, 'YYYY-MM')
    WHERE status = 'Picked Up' AND sales_month_key IS NULL
  `;
  await sql`TRUNCATE monthly_sales`;
  await sql`
    INSERT INTO monthly_sales (month_key, total_sales, ticket_count, updated_at)
    SELECT sales_month_key,
           SUM(repair_cost)::numeric(12, 2) AS total_sales,
           COUNT(*)::int AS ticket_count,
           now()
    FROM tickets
    WHERE status = 'Picked Up' AND sales_month_key IS NOT NULL AND repair_cost IS NOT NULL
      AND NOT sales_reversed
    GROUP BY sales_month_key
  `;
  return listMonthlySales();
}

async function recordInventoryMovement(ticketId, movement, reason) {
  if (!movement || !movement.key) return;
  await sql`
    INSERT INTO inventory_movements (ticket_id, inventory_item_key, inventory_item_label, inventory_section, delta, reason)
    VALUES (${ticketId}, ${movement.key}, ${movement.label || ""}, ${movement.section || ""}, ${movement.delta}, ${reason || ""})
  `;
}

/* ---- Internal note log ------------------------------------------------- */
// Separate from tickets.notes, the note written at check-in. Neither goes on
// the customer's invoice (lib/invoices.js checkinInvoice strips them): both are
// internal only.
//
// Unlike lead_notes there's no de-duplication here — "Called customer, no
// answer" is a perfectly reasonable thing to write twice on different days,
// and silently dropping the second one would lose real history.
function rowToTicketNote(row) {
  return {
    id: String(row.id),
    ticketId: row.ticket_id,
    note: row.note || "",
    created: row.created_at ? new Date(row.created_at).toISOString() : null,
    edited: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function listTicketNotes(ticketId) {
  const id = String(ticketId == null ? "" : ticketId).trim();
  if (!id) throw new Error("Ticket ID is required");
  const rows = await sql`
    SELECT * FROM ticket_notes
    WHERE ticket_id = ${id}
    ORDER BY created_at DESC, id DESC
  `;
  return rows.map(rowToTicketNote);
}

// Every note across every ticket in one query. The nightly Google Sheet
// backup needs all of them, and one request per ticket would be hundreds of
// round trips against a serverless function.
export async function listAllTicketNotes() {
  const rows = await sql`
    SELECT n.* FROM ticket_notes n
    JOIN tickets t ON t.id = n.ticket_id
    WHERE t.deleted_at IS NULL
    ORDER BY n.ticket_id, n.created_at DESC, n.id DESC
  `;
  return rows.map(rowToTicketNote);
}

export async function addTicketNote(p) {
  const id = String(p.ticketId == null ? "" : p.ticketId).trim();
  const note = String(p.note == null ? "" : p.note).trim();
  if (!id) throw new Error("Ticket ID is required");
  if (!note) throw new Error("Note text is required");
  const rows = await sql`SELECT id FROM tickets WHERE id = ${id} AND deleted_at IS NULL`;
  if (!rows.length) throw new Error("Ticket not found: " + id);
  await sql`INSERT INTO ticket_notes (ticket_id, note) VALUES (${id}, ${note})`;
  // Touch the ticket so devices polling for changes pick the note up.
  await sql`UPDATE tickets SET updated_at = now() WHERE id = ${id}`;
  return listTicketNotes(id);
}

/** Changes a repair note's text (the timeline's pencil); it keeps its place and records when. */
export async function updateTicketNote(p) {
  const noteId = String(p.noteId == null ? "" : p.noteId).trim();
  const ticketId = String(p.ticketId == null ? "" : p.ticketId).trim();
  const note = String(p.note == null ? "" : p.note).trim();
  if (!noteId) throw new Error("Note ID is required");
  if (!ticketId) throw new Error("Ticket ID is required");
  if (!note) throw new Error("Note text is required");
  const rows = await sql`
    UPDATE ticket_notes SET note = ${note}, updated_at = now()
    WHERE id = ${noteId} AND ticket_id = ${ticketId}
    RETURNING id
  `;
  if (!rows.length) throw new Error("Note not found — it may have been deleted on another device.");
  // Touch the ticket so devices polling for changes pick the edit up.
  await sql`UPDATE tickets SET updated_at = now() WHERE id = ${ticketId}`;
  return listTicketNotes(ticketId);
}

export async function deleteTicketNote(p) {
  const noteId = String(p.noteId == null ? "" : p.noteId).trim();
  const ticketId = String(p.ticketId == null ? "" : p.ticketId).trim();
  if (!noteId) throw new Error("Note ID is required");
  await sql`DELETE FROM ticket_notes WHERE id = ${noteId}`;
  return ticketId ? listTicketNotes(ticketId) : [];
}

async function getTicket(id) {
  const rows = await sql`SELECT * FROM tickets WHERE id = ${id}`;
  if (!rows.length) throw new Error("Ticket not found: " + id);
  return rowToTicket(rows[0]);
}

async function syncRepairCheckReminders() {
  if (isReadOnlyDeployment()) return; // a preview must not write to the live database
  await sql`
    INSERT INTO reminders (id, title, notes, due_at, done, assignee, priority, ticket_id, ticket_label)
    SELECT
      ${REPAIR_CHECK_REMINDER_PREFIX} || t.id,
      'Check overdue repair: ' || COALESCE(NULLIF(t.customer_name, ''), 'Customer') || ' — ' || COALESCE(NULLIF(t.device, ''), 'Device'),
      'This repair has been stuck in ' || t.status || ' for over ' || ${REPAIR_CHECK_MIN_DAYS} || ' days. Check the ticket and update the status or due date.',
      now(),
      FALSE,
      COALESCE(t.technician, ''),
      'repair',
      t.id,
      COALESCE(NULLIF(t.customer_name, ''), 'Customer') || ' — ' || COALESCE(NULLIF(t.device, ''), 'Device')
    FROM tickets t
    WHERE t.deleted_at IS NULL
      AND t.status = ANY(${REPAIR_CHECK_STATUSES})
      AND t.created_at <= now() - (${REPAIR_CHECK_MIN_DAYS} || ' days')::interval
    ON CONFLICT (id) DO NOTHING
  `;
  await sql`
    UPDATE reminders r
    SET deleted_at = COALESCE(r.deleted_at, now()),
        updated_at = now()
    WHERE r.id LIKE ${REPAIR_CHECK_REMINDER_PREFIX + "%"}
      AND r.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM tickets t
        WHERE r.id = ${REPAIR_CHECK_REMINDER_PREFIX} || t.id
          AND t.deleted_at IS NULL
          AND t.status = ANY(${REPAIR_CHECK_STATUSES})
          AND t.created_at <= now() - (${REPAIR_CHECK_MIN_DAYS} || ' days')::interval
      )
  `;
}

/**
 * A short fingerprint of the repairs table that changes whenever a repair is
 * added, edited, deleted or restored (every change bumps current_version or
 * updated_at, and deletes set deleted_at). The app compares it before
 * downloading the whole list. One small read, no writes.
 */
export async function ticketsVersion() {
  const [r] = await sql`
    SELECT count(*) AS n, COALESCE(sum(current_version), 0) AS v, max(updated_at) AS u, max(deleted_at) AS d
    FROM tickets
  `;
  const ms = (t) => (t ? new Date(t).getTime() : 0);
  return `${r.n}.${r.v}.${ms(r.u)}.${ms(r.d)}`;
}

export async function listTickets({ includeDeleted = false } = {}) {
  await syncRepairCheckReminders();
  const rows = includeDeleted
    ? await sql`SELECT * FROM tickets ORDER BY updated_at DESC`
    : await sql`SELECT * FROM tickets WHERE deleted_at IS NULL ORDER BY updated_at DESC`;
  return Promise.all(rows.map(rowToTicket));
}

function likePattern(query) {
  return "%" + String(query || "").trim().replace(/[%_\\]/g, "") + "%";
}

/** Read a single active ticket. Does not run reminder side-effects. */
export async function getTicketById(id) {
  const ticketId = String(id || "").trim();
  if (!ticketId) throw new Error("Ticket ID is required");
  const rows = await sql`SELECT * FROM tickets WHERE id = ${ticketId} AND deleted_at IS NULL`;
  if (!rows.length) return null;
  return rowToTicket(rows[0]);
}

/**
 * Filtered ticket lookup for MCP and other callers that must not dump the
 * whole shop. Skips reminder sync so a read cannot write.
 */
/** stage: "open" (the Repairs tab's Existing repairs), "completed" (Completed Repairs) or "" for both. */
export async function searchTickets({ query = "", status = "", limit = 15, stage = "" } = {}) {
  const q = String(query || "").trim();
  const st = String(status || "").trim();
  const sg = stage === "open" || stage === "completed" ? stage : "";
  const n = Math.min(Math.max(Number(limit) || 15, 1), 40);
  const like = likePattern(q);
  const rows = await sql`
    SELECT * FROM tickets
    WHERE deleted_at IS NULL
      AND (${q} = '' OR customer_name ILIKE ${like} OR device ILIKE ${like} OR issues ILIKE ${like} OR id ILIKE ${like})
      AND (${st} = '' OR status = ${st})
      AND (${sg} = '' OR (status = ANY(${COMPLETED_STATUSES})) = (${sg} = 'completed'))
    ORDER BY updated_at DESC
    LIMIT ${n}
  `;
  return Promise.all(rows.map(rowToTicket));
}

// The app sends a clientRequestId with each repair it logs and keeps it across
// retries. A retry whose first attempt did reach us (only the answer was
// lost) gets the repair already logged back instead of a second copy.
// Returns { ticket, created }.
export async function addTicketOnce(p) {
  const requestId = String(p.clientRequestId || "").trim().slice(0, 80);
  if (requestId) {
    const existing = await sql`SELECT id FROM tickets WHERE client_request_id = ${requestId} AND deleted_at IS NULL`;
    if (existing.length) return { ticket: await getTicket(existing[0].id), created: false };
  }
  try {
    return { ticket: await addTicket(p), created: true };
  } catch (err) {
    // Two copies of the same attempt raced: the other one won.
    if (requestId && /client_request_id|duplicate key/i.test(String(err?.message))) {
      const existing = await sql`SELECT id FROM tickets WHERE client_request_id = ${requestId}`;
      if (existing.length) return { ticket: await getTicket(existing[0].id), created: false };
    }
    throw err;
  }
}

export async function addTicket(p) {
  // Time-based, plus a random tail: two devices saving in the same
  // millisecond used to get the same number, and the second save failed.
  // The id is the table's primary key, so a clash can never overwrite.
  const id = "T" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 4).toUpperCase();
  const clientRequestId = String(p.clientRequestId || "").trim().slice(0, 80) || null;
  const status = STATUSES.includes(p.status) ? p.status : "Received";
  const inventoryItemKey = inventoryItemKeyFrom(p);
  let inventoryMovement = null;
  if (inventoryItemKey) inventoryMovement = await consumeInventoryItem(inventoryItemKey, id);
  const snapshot = {
    customerName: customerNameFrom(p),
    phone: p.phone || "",
    email: p.email || "",
    device: p.device || "",
    deviceColor: deviceColorFrom(p.deviceColor),
    issues: issuesFrom(p),
    status,
    notes: p.notes || "",
    repairCost: repairCostFrom(p),
    amountPaid: amountPaidFrom(p),
    technician: "",
    repairDueDate: dateFrom(p.repairDueDate, "Repair due date"),
    accessories: accessoriesFrom(p.accessories),
    inventoryItemKey,
    inventoryItemLabel: inventoryMovement ? inventoryMovement.label : "",
    inventorySection: inventoryMovement ? inventoryMovement.section : "",
    inventoryQuantityDelta: inventoryMovement ? inventoryMovement.delta : 0,
  };

  const waitingForPartsSince = PARTS_STATUSES.has(status) ? new Date().toISOString() : null;
  const pickedUpAt = status === "Picked Up" ? new Date().toISOString() : null;
  const checkinGroup = String(p.checkinGroup || "").trim().slice(0, 64);

  try {
    await sql`
      INSERT INTO tickets (id, customer_name, phone, email, device, device_color, issues, status, notes, repair_cost, amount_paid, technician, repair_due_date, accessories, inventory_item_key, inventory_item_label, inventory_section, inventory_quantity_delta, waiting_for_parts_since, checkin_group, picked_up_at, client_request_id)
      VALUES (${id}, ${snapshot.customerName}, ${snapshot.phone}, ${snapshot.email}, ${snapshot.device}, ${snapshot.deviceColor}, ${snapshot.issues}, ${snapshot.status}, ${snapshot.notes}, ${snapshot.repairCost}, ${snapshot.amountPaid}, ${snapshot.technician}, ${snapshot.repairDueDate}, ${snapshot.accessories}, ${snapshot.inventoryItemKey}, ${snapshot.inventoryItemLabel}, ${snapshot.inventorySection}, ${snapshot.inventoryQuantityDelta}, ${waitingForPartsSince}, ${checkinGroup}, ${pickedUpAt}, ${clientRequestId})
    `;
    await insertVersion(id, 1, `Logged — ${status}`, "create", snapshot);
    await recordInventoryMovement(id, inventoryMovement, "ticket create");
    // Revenue isn't recognized at intake — see updateTicket()'s ledger block:
    // a ticket only credits monthly_sales once it reaches "Picked Up", same
    // definition the Completed Repairs tab uses.
  } catch (err) {
    if (inventoryMovement) await restockInventoryItem(inventoryMovement.key, id).catch(() => {});
    throw err;
  }
  try {
    await upsertCustomerFromTicket(snapshot);
  } catch (err) {
    console.error("Customer directory upsert failed:", err);
  }
  await applyPaymentMethod(id, {
    method: paymentMethodFrom(p.paymentMethod),
    cardType: p.cardType,
    amountPaid: snapshot.amountPaid,
    customerName: snapshot.customerName,
    existingId: null,
  });
  await logPaid(id, snapshot.amountPaid, { previous: 0, method: paymentMethodFrom(p.paymentMethod) });
  return getTicket(id);
}

/**
 * Write the payment method onto the ticket and reconcile the card takings
 * ledger with it. Split out because addTicket and updateTicket both need it and
 * both do it after their own row is safely written.
 */
async function applyPaymentMethod(ticketId, options) {
  const method = options.method;
  let link = { cardPaymentId: options.existingId || null, cardType: "" };
  try {
    link = await syncTicketCardPayment(ticketId, options);
  } catch (err) {
    // A ledger hiccup must not lose the repair itself — the ticket is the
    // record that matters, and the payment can be logged by hand.
    console.error("Card takings sync failed for ticket " + ticketId + ":", err);
    return;
  }
  await sql`
    UPDATE tickets
    SET payment_method = ${method},
        card_payment_id = ${link.cardPaymentId},
        payment_card_type = ${link.cardType || ""},
        updated_at = now()
    WHERE id = ${ticketId}
  `;
}

export async function updateTicket(p) {
  if (!p.id) throw new Error("Ticket ID is required");
  const rows = await sql`SELECT * FROM tickets WHERE id = ${p.id}`;
  if (!rows.length) throw new Error("Ticket not found: " + p.id);
  const current = rows[0];

  const customerName = hasCustomerName(p) ? customerNameFrom(p) : current.customer_name;
  const phone = p.phone != null ? p.phone : current.phone;
  const email = p.email != null ? p.email : current.email;
  const device = p.device != null ? p.device : current.device;
  const suppliedDeviceColor = p.deviceColor === undefined ? null : deviceColorFrom(p.deviceColor);
  const deviceColor = suppliedDeviceColor ?? current.device_color;
  const issues = hasIssues(p) ? issuesFrom(p) : current.issues;
  const status = STATUSES.includes(p.status) ? p.status : current.status;
  const notes = p.notes != null ? p.notes : current.notes;
  const repairCost = p.repairCost != null || p.cost != null ? repairCostFrom(p) : moneyFrom(current.repair_cost, "Repair cost");
  const amountPaid = p.amountPaid != null || p.paid != null ? amountPaidFrom(p) : moneyFrom(current.amount_paid, "Amount paid");
  const technician = p.technician != null ? String(p.technician).trim() : (current.technician || "");
  const repairDueDate = p.repairDueDate !== undefined ? dateFrom(p.repairDueDate, "Repair due date") : dateFrom(current.repair_due_date, "Repair due date");
  const accessories = p.accessories !== undefined ? accessoriesFrom(p.accessories) : (current.accessories || "");
  const inventoryChanged = p.inventoryItemKey != null || p.inventory_item_key != null;
  const oldInventoryKey = current.inventory_item_key || "";
  const inventoryItemKey = inventoryChanged ? inventoryItemKeyFrom(p) : oldInventoryKey;
  let inventoryItemLabel = current.inventory_item_label || "";
  let inventorySection = current.inventory_section || "";
  let inventoryQuantityDelta = current.inventory_quantity_delta || 0;
  let newInventoryMovement = null;
  let oldInventoryMovement = null;

  if (inventoryChanged && inventoryItemKey !== oldInventoryKey) {
    if (inventoryItemKey) {
      newInventoryMovement = await consumeInventoryItem(inventoryItemKey, p.id);
      inventoryItemLabel = newInventoryMovement.label || inventoryLabelFromKey(inventoryItemKey);
      inventorySection = newInventoryMovement.section || "";
      inventoryQuantityDelta = newInventoryMovement.delta;
    } else {
      inventoryItemLabel = "";
      inventorySection = "";
      inventoryQuantityDelta = 0;
    }
    if (oldInventoryKey) {
      try {
        oldInventoryMovement = await restockInventoryItem(oldInventoryKey, p.id);
      } catch (err) {
        if (newInventoryMovement) await restockInventoryItem(newInventoryMovement.key, p.id).catch(() => {});
        throw err;
      }
    }
  }

  const lines = [];
  // A refund (see refundTicket below) leads the activity entry, so the log
  // says what happened rather than just "Amount paid updated".
  const refund = p._refund || null;
  if (refund) lines.push(refund.summary);
  if (p._paymentLog) lines.push(p._paymentLog); // lib/payments.js
  const refundedTotal = Math.round(((Number(current.refunded_total) || 0) + (refund ? refund.amount : 0)) * 100) / 100;
  if (status !== current.status) lines.push(`Status: ${current.status} → ${status}`);
  if (device !== current.device) lines.push(`Device updated to ${device}`);
  if (deviceColor !== current.device_color) lines.push(`Device color: ${deviceColor.replace(/;/g, ",") || "not recorded"}`);
  if (issues !== current.issues) lines.push(`Issues updated: ${issues || "—"}`);
  if (notes !== current.notes) lines.push("Notes updated");
  if (customerName !== current.customer_name) lines.push(`Customer updated to ${customerName}`);
  if (phone !== current.phone) lines.push(`Phone updated to ${phone}`);
  if (email !== current.email) lines.push(`Email updated to ${email || "—"}`);
  if (repairCost !== moneyFrom(current.repair_cost, "Repair cost")) lines.push(`Repair cost updated to ${repairCost == null ? "—" : "TT$" + repairCost}`);
  if (amountPaid !== moneyFrom(current.amount_paid, "Amount paid")) lines.push(`Amount paid updated to ${amountPaid == null ? "—" : "TT$" + amountPaid}`);
  if (technician !== (current.technician || "")) lines.push(`Technician assigned to ${technician || "Unassigned"}`);
  if (repairDueDate !== dateFrom(current.repair_due_date, "Repair due date")) lines.push(`Due date updated to ${repairDueDate || "No due date"}`);
  if (accessories !== (current.accessories || "")) lines.push(`Left with device: ${accessories || "not recorded"}`);
  if (inventoryChanged && inventoryItemKey !== oldInventoryKey) {
    lines.push(`Inventory item: ${inventoryItemLabel || "No stock item used"}`);
  }

  // "Order parts" reminder: start the clock the moment a ticket enters any
  // parts status, clear it the moment it leaves them all, and reset the
  // parts_ordered flag on each fresh wait cycle. A staff member can also
  // toggle parts_ordered directly (independent of a status change) while
  // still in that status, to quiet the reminder once parts are ordered.
  const wasWaitingForParts = PARTS_STATUSES.has(current.status);
  const isWaitingForParts = PARTS_STATUSES.has(status);
  let waitingForPartsSince = current.waiting_for_parts_since;
  let partsOrdered = !!current.parts_ordered;
  if (!wasWaitingForParts && isWaitingForParts) {
    waitingForPartsSince = new Date().toISOString();
    partsOrdered = false;
  } else if (wasWaitingForParts && !isWaitingForParts) {
    waitingForPartsSince = null;
    partsOrdered = false;
  }
  // "Part Ordered" / "Part to be Ordered" state the flag in the status itself,
  // so keep parts_ordered in step whenever a ticket lands on one of them —
  // otherwise the reminder could nag about a ticket already marked ordered.
  if (isWaitingForParts && status !== current.status) {
    if (status === "Part Ordered") partsOrdered = true;
    else if (status === "Part to be Ordered") partsOrdered = false;
  }
  if (p.partsOrdered != null && isWaitingForParts) {
    const requestedPartsOrdered = !!p.partsOrdered;
    if (requestedPartsOrdered !== partsOrdered) {
      partsOrdered = requestedPartsOrdered;
      lines.push(requestedPartsOrdered ? "Parts ordered" : "Parts ordered — marked not ordered");
    }
  }

  const changed = lines.length > 0;
  const nextVersion = changed ? current.current_version + 1 : current.current_version;

  // Ledger: gated strictly on the Picked Up transition (see the "Monthly
  // sales ledger" comment above for why). Compute the new sales_month_key
  // before writing so it lands in the same UPDATE as everything else.
  const wasPickedUp = current.status === "Picked Up";
  const isPickedUp = status === "Picked Up";
  const oldRepairCost = moneyFrom(current.repair_cost, "Repair cost");
  let salesMonthKey = current.sales_month_key || null;
  // The warranty clock (Devices Under Warranty) starts at pickup.
  let pickedUpAt = current.picked_up_at || null;
  if (!wasPickedUp && isPickedUp) {
    salesMonthKey = monthKeyFrom(new Date());
    pickedUpAt = new Date().toISOString();
  } else if (wasPickedUp && !isPickedUp) {
    salesMonthKey = null;
    pickedUpAt = null;
  }

  try {
    const updated = await sql`
      UPDATE tickets
      SET customer_name = ${customerName}, phone = ${phone}, email = ${email}, device = ${device},
          device_color = COALESCE(${suppliedDeviceColor}, device_color),
          issues = ${issues}, status = ${status}, notes = ${notes},
          repair_cost = ${repairCost}, amount_paid = ${amountPaid}, technician = ${technician},
          repair_due_date = ${repairDueDate}, accessories = ${accessories},
          inventory_item_key = ${inventoryItemKey}, inventory_item_label = ${inventoryItemLabel},
          inventory_section = ${inventorySection}, inventory_quantity_delta = ${inventoryQuantityDelta},
          sales_month_key = ${salesMonthKey},
          waiting_for_parts_since = ${waitingForPartsSince}, parts_ordered = ${partsOrdered},
          refunded_total = ${refundedTotal}, picked_up_at = ${pickedUpAt},
          updated_at = now(), current_version = ${nextVersion}
      WHERE id = ${p.id}
        AND (${p.expectedVersion ?? null}::int IS NULL OR (current_version = ${p.expectedVersion ?? null} AND deleted_at IS NULL))
      RETURNING id, device_color
    `;
    if (!updated.length) throw new Error("The repair changed. Look it up again before saving.");
    if (changed) {
      await insertVersion(p.id, nextVersion, lines.join("; "), "update", {
        customerName, phone, email, device, deviceColor: updated[0].device_color, issues, status, notes, repairCost, amountPaid, technician,
        repairDueDate, accessories, inventoryItemKey, inventoryItemLabel, inventorySection, inventoryQuantityDelta,
      });
    }
    await recordInventoryMovement(p.id, newInventoryMovement, "ticket update consume");
    await recordInventoryMovement(p.id, oldInventoryMovement, "ticket update restock");

    // Keep the card takings ledger in step with the amount on the ticket. Only
    // runs when the caller actually said something about how it was paid, so an
    // ordinary status change doesn't disturb an existing ledger row.
    if (p.paymentMethod !== undefined || p.cardType !== undefined) {
      await applyPaymentMethod(p.id, {
        method: paymentMethodFrom(p.paymentMethod, current.payment_method || ""),
        cardType: p.cardType !== undefined ? p.cardType : current.payment_card_type,
        amountPaid,
        customerName,
        existingId: current.card_payment_id,
      });
    } else if (current.card_payment_id && amountPaid !== moneyFrom(current.amount_paid, "Amount paid")) {
      // The amount changed without the method being resent — the linked
      // payment still has to follow, or the ledger quietly overstates.
      await applyPaymentMethod(p.id, {
        method: current.payment_method || "",
        cardType: current.payment_card_type,
        amountPaid,
        customerName,
        existingId: current.card_payment_id,
      });
    }

    if (!wasPickedUp && isPickedUp) {
      // Newly completed — credit this month with the final repair cost.
      await adjustMonthlySales(salesMonthKey, repairCost == null ? 0 : Number(repairCost), 1);
    } else if (wasPickedUp && !isPickedUp) {
      // Un-completed after all — reverse the credit from whichever month it
      // was originally recognized in (current.sales_month_key), not "now".
      await adjustMonthlySales(current.sales_month_key, oldRepairCost == null ? 0 : -Number(oldRepairCost), -1);
    } else if (wasPickedUp && isPickedUp && repairCost !== oldRepairCost) {
      // Still completed, just a price correction — adjust the same month.
      const delta = (repairCost == null ? 0 : Number(repairCost)) - (oldRepairCost == null ? 0 : Number(oldRepairCost));
      await adjustMonthlySales(salesMonthKey, delta, 0);
    }
  } catch (err) {
    if (newInventoryMovement) await restockInventoryItem(newInventoryMovement.key, p.id).catch(() => {});
    if (oldInventoryMovement && oldInventoryKey) await consumeInventoryItem(oldInventoryKey, p.id).catch(() => {});
    throw err;
  }
  await logPaid(p.id, amountPaid, { previous: current.amount_paid, method: paymentMethodFrom(p.paymentMethod), refund });
  try {
    await upsertCustomerFromTicket({ customerName, phone, email });
  } catch (err) {
    console.error("Customer directory upsert failed:", err);
  }
  await syncRepairCheckReminders();
  return getTicket(p.id);
}

// The dated breakdown of Amount paid (lib/payment-log.js). The repair is
// already saved, so a failure here never loses it: the next change to the
// amount puts the log right.
async function logPaid(ticketId, amountPaid, details) {
  try {
    await logTicketPaid(ticketId, amountPaid, details);
  } catch (err) {
    console.error("Payment log failed:", err);
  }
}

// ---- Refunds -----------------------------------------------------------------
// A client paid up front (say for a screen), the diagnosis found something
// else, and they don't want to go ahead — some or all of what they paid goes
// back. The amount paid goes down by the refund, the refund is logged on the
// repair's activity, and refunded_total keeps the running total.
//
// closeAs "Cancelled" also closes the repair: its charge becomes whatever
// the client keeps paying (often nothing, or a diagnostic fee), so it doesn't
// show a balance due. Refunding on a repair that's already finished and
// handed back lowers the charge by the refund for the same reason (and the
// monthly sales follow). Otherwise the charge is left as it was.
//
// The money leaving the till or the bank is recorded by the caller (see
// refundRepairPayment in lib/bank-transactions.js).
export const REFUND_METHODS = { cash: "cash", transfer: "bank transfer" };
const REFUND_CLOSE_STATUSES = ["Cancelled"];
const HANDED_BACK_STATUSES = new Set(["Picked Up", "No Fix - Client Collected", "No Fix"]);

export async function refundTicket(p) {
  if (!p.id) throw new Error("Ticket ID is required");
  const rows = await sql`SELECT * FROM tickets WHERE id = ${p.id} AND deleted_at IS NULL`;
  if (!rows.length) throw new Error("Ticket not found: " + p.id);
  const current = rows[0];

  const amountText = moneyFrom(p.amount, "Refund amount");
  const amount = amountText == null ? 0 : Number(amountText);
  if (!(amount > 0)) throw new Error("Refund amount must be greater than zero");
  const paid = Number(current.amount_paid) || 0;
  if (amount > paid + 0.004) {
    throw new Error(`Refund can't be more than the TT$${paid.toFixed(2)} the client has paid`);
  }
  const method = String(p.method || "").trim().toLowerCase();
  if (!REFUND_METHODS[method]) throw new Error("Choose how the refund was given: cash or bank transfer");
  // The activity log separates entries with ";" — keep them out of the reason.
  const reason = String(p.reason || "").replace(/;/g, ",").trim().replace(/\s+/g, " ").slice(0, 300);
  if (!reason) throw new Error("Add a reason for the refund");
  const closeAs = String(p.closeAs || "").trim();
  if (closeAs && !REFUND_CLOSE_STATUSES.includes(closeAs)) throw new Error("Unknown status to close the repair as");

  const newPaid = Math.round((paid - amount) * 100) / 100;
  const update = { id: p.id, amountPaid: newPaid.toFixed(2) };
  const cost = current.repair_cost == null ? null : Number(current.repair_cost);
  if (closeAs) {
    update.status = closeAs;
    update.repairCost = newPaid.toFixed(2);
  } else if (HANDED_BACK_STATUSES.has(current.status) && cost != null) {
    update.repairCost = Math.max(0, Math.round((cost - amount) * 100) / 100).toFixed(2);
  }
  update._refund = {
    amount, method, reason,
    summary: `Refunded TT$${amount.toFixed(2)} by ${REFUND_METHODS[method]} — ${reason}`,
  };
  const ticket = await updateTicket(update);
  return { ticket, refund: { amount, method, reason } };
}

// ---- Warranty ------------------------------------------------------------------
// Repairs carry the 14-day warranty printed on the shop's invoices, counted
// from when the device was picked up fixed. Repairs checked in before the
// change keep the 60 days their invoices promised. "Claim warranty" (Repairs →
// Devices Under Warranty) opens a new, free repair for the same client and
// device, linked back with warranty_of, and notes the claim on the original.
export const WARRANTY_DAYS = 14;
const OLD_WARRANTY_DAYS = 60;
// Midnight in Trinidad. Mirrored in assets/intake-collection.js.
const WARRANTY_CHANGED_AT = Date.parse("2027-01-03T00:00:00-04:00");
export function warrantyDays(ticket) {
  return Date.parse(ticket.created) < WARRANTY_CHANGED_AT ? OLD_WARRANTY_DAYS : WARRANTY_DAYS;
}
const DAY_MS = 24 * 60 * 60 * 1000;

// A diagnostic-only job (every issue is a diagnostic) fixed nothing, so it
// has no warranty. A diagnostic alongside a real repair still does.
export function isDiagnosticOnly(issues) {
  const parts = String(issues || "").split(",").map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => /diagnos/i.test(p));
}

/** When the warranty ends, or null if the repair has none. */
export function warrantyEndsAt(ticket) {
  if (ticket.status !== "Picked Up" || ticket.warrantyOf || !ticket.pickedUpAt) return null;
  if (isDiagnosticOnly(ticket.issues)) return null;
  return new Date(new Date(ticket.pickedUpAt).getTime() + warrantyDays(ticket) * DAY_MS);
}

/** Adds a line to a repair's activity log without changing anything else. */
async function logOnTicket(id, summary) {
  const [row] = await sql`
    UPDATE tickets SET current_version = current_version + 1, updated_at = now()
    WHERE id = ${id} RETURNING *
  `;
  await insertVersion(id, row.current_version, summary, "update", snapshotFromRow(row));
}

/** Saves a parts check answer on a repair (lib/parts-check.js), with a log line. */
export async function recordPartsCheckOnTicket(id, { choice, expenseId = "", summary }) {
  const updated = await sql`
    UPDATE tickets SET parts_check = ${choice}, parts_check_at = now(), parts_check_expense_id = ${expenseId}
    WHERE id = ${id} AND parts_check = ''
    RETURNING id
  `;
  if (!updated.length) throw new Error("This repair's parts check is already done");
  await logOnTicket(id, summary);
  return getTicket(id);
}

/**
 * Changes an answered parts check (the repair window's "Supplier cost"):
 * unlike recordPartsCheckOnTicket it may overwrite an earlier answer.
 */
export async function setPartsCheckOnTicket(id, { choice, expenseId = "", summary }) {
  const updated = await sql`
    UPDATE tickets SET parts_check = ${choice}, parts_check_at = now(), parts_check_expense_id = ${expenseId}
    WHERE id = ${id} AND deleted_at IS NULL
    RETURNING id
  `;
  if (!updated.length) throw new Error("Repair not found: " + id);
  await logOnTicket(id, summary);
  return getTicket(id);
}

// One note holding everything written on the first repair: its check-in note,
// then its logged notes oldest first, each with its date. Empty when it had none.
async function firstRepairNotesText(original) {
  const logged = (await listTicketNotes(original.id)).slice().reverse();
  const day = (iso) => (iso ? String(iso).slice(0, 10) : "");
  const lines = [];
  if (String(original.notes || "").trim()) lines.push(`• Check-in: ${String(original.notes).trim()}`);
  for (const n of logged) {
    const text = String(n.note || "").trim();
    if (text) lines.push(`• ${day(n.created) ? day(n.created) + ": " : ""}${text}`);
  }
  if (!lines.length) return "";
  const when = day(original.created);
  return `Notes from the first repair #${original.id}${when ? ` (checked in ${when})` : ""}:\n${lines.join("\n")}`.slice(0, 8000);
}

export async function claimWarranty(p) {
  const id = String(p.id || "").trim();
  if (!id) throw new Error("Ticket ID is required");
  const rows = await sql`SELECT * FROM tickets WHERE id = ${id} AND deleted_at IS NULL`;
  if (!rows.length) throw new Error("Ticket not found: " + id);
  const original = await rowToTicket(rows[0]);
  if (original.warrantyOf) {
    throw new Error(`This repair is itself a warranty claim — claim on the original repair #${original.warrantyOf}`);
  }
  if (original.status !== "Picked Up") throw new Error("Only repairs that were fixed and picked up are under warranty");
  if (isDiagnosticOnly(original.issues)) throw new Error("A diagnostic-only job has no warranty — nothing was repaired");
  const ends = warrantyEndsAt(original);
  if (!ends || ends.getTime() < Date.now()) {
    throw new Error(`The ${warrantyDays(original)}-day warranty on this repair has ended`);
  }
  // The activity log separates entries with ";" — keep them out.
  const problem = String(p.problem || "").replace(/;/g, ",").trim().replace(/\s+/g, " ").slice(0, 300);
  if (!problem) throw new Error("Describe what's wrong with the device now");

  const pickedUp = original.pickedUpAt.slice(0, 10);
  const ticket = await addTicket({
    customerName: original.customerName,
    phone: original.phone,
    email: original.email,
    device: original.device,
    deviceColor: original.deviceColor,
    issues: original.issues,
    status: "Received",
    repairCost: "0",
    amountPaid: "0",
    accessories: p.accessories,
    notes: `Warranty claim on repair #${original.id} (picked up ${pickedUp}). Problem: ${problem}`,
  });
  await sql`UPDATE tickets SET warranty_of = ${original.id}, updated_at = now() WHERE id = ${ticket.id}`;
  // Carry the first repair's notes over, so whoever works the warranty repair
  // sees what was found and done the first time. They go in the internal note
  // log, never the check-in note (that one prints on invoices).
  const carried = await firstRepairNotesText(original);
  if (carried) await sql`INSERT INTO ticket_notes (ticket_id, note) VALUES (${ticket.id}, ${carried})`;
  await logOnTicket(original.id, `Warranty claimed — new repair #${ticket.id}: ${problem}`);
  return { ticket: await getTicket(ticket.id), original: await getTicket(original.id) };
}

export async function deleteTicket(p) {
  if (!p.id) throw new Error("Ticket ID is required");
  const rows = await sql`SELECT * FROM tickets WHERE id = ${p.id}`;
  if (!rows.length) throw new Error("Ticket not found: " + p.id);
  const current = rows[0];
  if (current.deleted_at) throw new Error("Ticket already deleted: " + p.id);

  const nextVersion = current.current_version + 1;
  let inventoryMovement = null;
  if (current.inventory_item_key) inventoryMovement = await restockInventoryItem(current.inventory_item_key, p.id);
  // A deleted repair isn't a real sale, so a picked-up one comes back off
  // the month it was credited to.
  const reverseSale = current.status === "Picked Up" && !!current.sales_month_key && !current.sales_reversed;
  try {
    await sql`UPDATE tickets SET deleted_at = now(), current_version = ${nextVersion}, sales_reversed = ${reverseSale || !!current.sales_reversed} WHERE id = ${p.id}`;
    await insertVersion(p.id, nextVersion, "Deleted", "delete", snapshotFromRow(current));
    await recordInventoryMovement(p.id, inventoryMovement, "ticket delete restock");
    if (reverseSale) {
      const cost = moneyFrom(current.repair_cost, "Repair cost");
      await adjustMonthlySales(current.sales_month_key, cost == null ? 0 : -Number(cost), -1);
    }
  } catch (err) {
    if (inventoryMovement) await consumeInventoryItem(current.inventory_item_key, p.id).catch(() => {});
    throw err;
  }
  await syncRepairCheckReminders();
  return p.id;
}

// ---- Whole-list backups ----------------------------------------------------
// Matches the already-shipped frontend contract exactly (assets/intake.js
// openRestoreBackupModal/confirmRestoreBackup, ported from the old Apps
// Script createBackup/listBackups/restoreBackup): a "backup" is a snapshot of
// every active ticket at one moment, identified by id, restorable as a whole.
// This sits alongside (not instead of) the per-ticket ticket_versions log
// above — that log still powers each ticket's own structured history text.

async function snapshotActiveTickets() {
  const rows = await sql`SELECT * FROM tickets WHERE deleted_at IS NULL ORDER BY updated_at DESC`;
  return Promise.all(rows.map(rowToTicket));
}

async function createBackup() {
  const snapshot = await snapshotActiveTickets();
  const id = "B" + Date.now();
  const createdAt = new Date();
  await sql`
    INSERT INTO intake_backups (id, created_at, snapshot, count)
    VALUES (${id}, ${createdAt.toISOString()}, ${JSON.stringify(snapshot)}::jsonb, ${snapshot.length})
  `;
  return { id, created: createdAt.toISOString(), count: snapshot.length };
}

// Soft-deletes every active ticket (was a hard wipe in apps-script/Code.gs),
// after snapshotting them into a backup — same "back up, then clear" order
// the old Apps Script clearTickets() used, so Settings -> Restore can bring
// everything back in one shot.
export async function clearAll() {
  const backup = await createBackup();
  const actives = await sql`SELECT * FROM tickets WHERE deleted_at IS NULL`;
  for (const row of actives) {
    const nextVersion = row.current_version + 1;
    let inventoryMovement = null;
    if (row.inventory_item_key) inventoryMovement = await restockInventoryItem(row.inventory_item_key, row.id);
    try {
      await sql`UPDATE tickets SET deleted_at = now(), current_version = ${nextVersion} WHERE id = ${row.id}`;
      await insertVersion(row.id, nextVersion, "Cleared (bulk delete)", "delete", snapshotFromRow(row));
      await recordInventoryMovement(row.id, inventoryMovement, "bulk clear restock");
    } catch (err) {
      if (inventoryMovement) await consumeInventoryItem(row.inventory_item_key, row.id).catch(() => {});
      throw err;
    }
  }
  return { deletedCount: actives.length, backup };
}

export async function listBackups() {
  const rows = await sql`SELECT id, created_at, count FROM intake_backups ORDER BY created_at DESC`;
  return rows.map((b) => ({
    id: b.id,
    created: new Date(b.created_at).toISOString(),
    count: b.count,
  }));
}

export async function listTechnicians() {
  const rows = await sql`SELECT id, name, created_at FROM technicians ORDER BY lower(name) ASC`;
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    created: row.created_at ? new Date(row.created_at).toISOString() : null,
  }));
}

export async function addTechnician(p) {
  const name = String(p.name || "").trim().replace(/\s+/g, " ");
  if (!name) throw new Error("Technician name is required");
  if (name.length > 80) throw new Error("Technician name is too long");
  const id = "TECH" + Date.now().toString(36).toUpperCase();
  await sql`
    INSERT INTO technicians (id, name)
    VALUES (${id}, ${name})
    ON CONFLICT (name) DO NOTHING
  `;
  return listTechnicians();
}

export async function deleteTechnician(p) {
  const name = String(p.name || "").trim();
  if (!name) throw new Error("Technician name is required");
  if (DEFAULT_TECHNICIANS.some((defaultName) => defaultName.toLowerCase() === name.toLowerCase())) {
    throw new Error("Default technicians can't be deleted");
  }
  await sql`DELETE FROM technicians WHERE name = ${name}`;
  return listTechnicians();
}

// Replaces the entire active ticket set with a prior backup's snapshot —
// mirrors the old Apps Script restoreBackup()'s full-sheet swap. Takes a
// safety backup of the current state first, so restoring is itself always
// reversible. Every affected ticket still gets its own ticket_versions row,
// so its individual history stays intact through the restore.
export async function restoreBackup(p) {
  if (!p.id) throw new Error("Backup ID is required");
  const rows = await sql`SELECT * FROM intake_backups WHERE id = ${p.id}`;
  if (!rows.length) throw new Error("Backup not found: " + p.id);
  const target = rows[0].snapshot; // array of ticket-shaped objects

  const safetyBackup = await createBackup();

  const actives = await sql`SELECT * FROM tickets WHERE deleted_at IS NULL`;
  const targetIds = new Set(target.map((t) => t.id));
  for (const row of actives) {
    if (targetIds.has(row.id)) continue; // will be overwritten below anyway
    const nextVersion = row.current_version + 1;
    let inventoryMovement = null;
    if (row.inventory_item_key) inventoryMovement = await restockInventoryItem(row.inventory_item_key, row.id);
    try {
      await sql`UPDATE tickets SET deleted_at = now(), current_version = ${nextVersion} WHERE id = ${row.id}`;
      await insertVersion(row.id, nextVersion, "Removed by backup restore", "delete", snapshotFromRow(row));
      await recordInventoryMovement(row.id, inventoryMovement, "backup restore remove restock");
    } catch (err) {
      if (inventoryMovement) await consumeInventoryItem(row.inventory_item_key, row.id).catch(() => {});
      throw err;
    }
  }

  for (const t of target) {
    const existing = await sql`SELECT * FROM tickets WHERE id = ${t.id}`;
    const snap = {
      customerName: t.customerName || "",
      phone: t.phone || "",
      email: t.email || "",
      device: t.device || "",
      deviceColor: deviceColorFrom(t.deviceColor),
      issues: t.issues || "",
      status: t.status || "Received",
      notes: t.notes || "",
      repairCost: moneyFrom(t.repairCost != null ? t.repairCost : t.cost, "Repair cost"),
      amountPaid: moneyFrom(t.amountPaid != null ? t.amountPaid : t.paid, "Amount paid"),
      technician: t.technician || "",
      inventoryItemKey: t.inventoryItemKey || "",
      inventoryItemLabel: t.inventoryItemLabel || "",
      inventorySection: t.inventorySection || "",
      inventoryQuantityDelta: Number(t.inventoryQuantityDelta || 0),
      repairDueDate: dateFrom(t.repairDueDate, "Repair due date"),
    };
    const existingRow = existing[0];
    const oldInventoryKey = existingRow && !existingRow.deleted_at ? existingRow.inventory_item_key || "" : "";
    let consumeMovement = null;
    let restockMovement = null;
    if (snap.inventoryItemKey !== oldInventoryKey) {
      try {
        if (snap.inventoryItemKey) consumeMovement = await consumeInventoryItem(snap.inventoryItemKey, t.id);
        if (oldInventoryKey) restockMovement = await restockInventoryItem(oldInventoryKey, t.id);
      } catch (err) {
        if (consumeMovement) await restockInventoryItem(consumeMovement.key, t.id).catch(() => {});
        throw err;
      }
      if (consumeMovement) {
        snap.inventoryItemLabel = consumeMovement.label || inventoryLabelFromKey(snap.inventoryItemKey);
        snap.inventorySection = consumeMovement.section || snap.inventorySection;
        snap.inventoryQuantityDelta = consumeMovement.delta;
      }
      if (!snap.inventoryItemKey) {
        snap.inventoryItemLabel = "";
        snap.inventorySection = "";
        snap.inventoryQuantityDelta = 0;
      }
    }
    try {
      if (existing.length) {
        const nextVersion = existing[0].current_version + 1;
        await sql`
          UPDATE tickets
          SET customer_name = ${snap.customerName}, phone = ${snap.phone}, email = ${snap.email}, device = ${snap.device},
              device_color = ${snap.deviceColor},
              issues = ${snap.issues}, status = ${snap.status}, notes = ${snap.notes},
              repair_cost = ${snap.repairCost}, amount_paid = ${snap.amountPaid}, technician = ${snap.technician},
              repair_due_date = ${snap.repairDueDate},
              inventory_item_key = ${snap.inventoryItemKey}, inventory_item_label = ${snap.inventoryItemLabel},
              inventory_section = ${snap.inventorySection}, inventory_quantity_delta = ${snap.inventoryQuantityDelta},
              deleted_at = NULL, updated_at = now(), current_version = ${nextVersion}
          WHERE id = ${t.id}
        `;
        await insertVersion(t.id, nextVersion, "Restored from backup " + p.id, "restore", snap);
        // Deleting it took its sale off the ledger; it's real again, so put
        // the sale back in its original month (or drop the month if it no
        // longer comes back as picked up).
        const row = existing[0];
        if (row.sales_reversed) {
          const credit = snap.status === "Picked Up" && row.sales_month_key;
          if (credit) await adjustMonthlySales(row.sales_month_key, snap.repairCost == null ? 0 : Number(snap.repairCost), 1);
          if (credit) await sql`UPDATE tickets SET sales_reversed = FALSE WHERE id = ${t.id}`;
          else await sql`UPDATE tickets SET sales_reversed = FALSE, sales_month_key = NULL WHERE id = ${t.id}`;
        }
      } else {
        await sql`
          INSERT INTO tickets (id, customer_name, phone, email, device, device_color, issues, status, notes, repair_cost, amount_paid, technician, repair_due_date, inventory_item_key, inventory_item_label, inventory_section, inventory_quantity_delta, created_at)
          VALUES (${t.id}, ${snap.customerName}, ${snap.phone}, ${snap.email}, ${snap.device}, ${snap.deviceColor}, ${snap.issues}, ${snap.status}, ${snap.notes}, ${snap.repairCost}, ${snap.amountPaid}, ${snap.technician}, ${snap.repairDueDate}, ${snap.inventoryItemKey}, ${snap.inventoryItemLabel}, ${snap.inventorySection}, ${snap.inventoryQuantityDelta}, ${t.created || new Date().toISOString()})
        `;
        await insertVersion(t.id, 1, "Restored from backup " + p.id, "restore", snap);
      }
      await recordInventoryMovement(t.id, consumeMovement, "backup restore consume");
      await recordInventoryMovement(t.id, restockMovement, "backup restore restock");
    } catch (err) {
      if (consumeMovement) await restockInventoryItem(consumeMovement.key, t.id).catch(() => {});
      if (restockMovement && oldInventoryKey) await consumeInventoryItem(oldInventoryKey, t.id).catch(() => {});
      throw err;
    }
  }

  for (const t of target) {
    const paid = moneyFrom(t.amountPaid != null ? t.amountPaid : t.paid, "Amount paid");
    await logPaid(t.id, paid, { previous: paid });
  }

  return {
    restoredCount: target.length,
    backup: safetyBackup,
    tickets: await listTickets(),
  };
}

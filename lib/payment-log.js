// The client payment log: one dated row per payment (client_payments).
//
// A repair's Amount paid stays the figure everything else reads. This log is
// its breakdown, and always adds up to it: updateTicket() calls
// logTicketPaid() on every change, so a payment is dated no matter where it
// was entered (check-in, pickup, an edit, Sorin). An invoice shows the
// payments of its repairs; one with no repairs has rows of its own.
//
// Recording, correcting and removing payments is in lib/payments.js.
import { randomUUID } from "node:crypto";
import { sql } from "./db.js";

const SHOP_TIME_ZONE = "America/Port_of_Spain";
const cents = (v) => Math.round((Number(v) || 0) * 100);
const newId = () => "PAY_" + randomUUID();

/** Today in the shop, as YYYY-MM-DD. */
export function shopToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: SHOP_TIME_ZONE });
}

export async function insertPayments(rows) {
  if (!rows.length) return;
  const full = rows.map((r) => {
    const id = r.id || newId();
    return { ticket_id: "", invoice_id: "", kind: "payment", method: "", paid_on: null, note: "", bank_tx_id: null, ...r, id, group_id: r.group_id || id };
  });
  await sql`
    INSERT INTO client_payments (id, group_id, ticket_id, invoice_id, kind, amount, method, paid_on, note, bank_tx_id)
    SELECT id, group_id, ticket_id, invoice_id, kind, amount, method, paid_on, note, bank_tx_id
    FROM jsonb_to_recordset(${JSON.stringify(full)}::jsonb)
      AS r(id text, group_id text, ticket_id text, invoice_id text, kind text, amount numeric, method text, paid_on date, note text, bank_tx_id text)
    ON CONFLICT (id) DO NOTHING
  `;
}

/** Sets a row's amount; nothing left removes it. */
export async function setPaymentAmount(id, amountCents) {
  if (amountCents === 0) await sql`UPDATE client_payments SET deleted_at = now(), updated_at = now() WHERE id = ${id}`;
  else await sql`UPDATE client_payments SET amount = ${amountCents / 100}, updated_at = now() WHERE id = ${id}`;
}

/** A repair's rows, oldest payment first. */
export function ticketRows(ticketId) {
  return sql`
    SELECT * FROM client_payments WHERE ticket_id = ${ticketId} AND deleted_at IS NULL
    ORDER BY paid_on NULLS FIRST, created_at, id
  `;
}

/** Rows kept on the invoice itself: it has no repairs, or got them later. */
export function invoiceOwnRows(invoiceId) {
  return sql`
    SELECT * FROM client_payments WHERE ticket_id = '' AND invoice_id = ${invoiceId} AND deleted_at IS NULL
    ORDER BY paid_on NULLS FIRST, created_at, id
  `;
}

export const sumCents = (rows) => rows.reduce((sum, r) => sum + cents(r.amount), 0);

// A lowered total is a correction, so it comes off the latest payments.
async function takeOffLatest(rows, amount) {
  for (const row of rows.filter((r) => r.kind === "payment").reverse()) {
    if (amount <= 0) return;
    const take = Math.min(cents(row.amount), amount);
    await setPaymentAmount(row.id, cents(row.amount) - take);
    amount -= take;
  }
}

/**
 * Brings a repair's log in line with its Amount paid.
 *   previous: Amount paid before this change
 *   method:   how it was paid, when known
 *   refund:   { method, reason } when the drop is money given back
 */
export async function logTicketPaid(ticketId, paid, { previous = paid, method = "", refund = null } = {}) {
  let rows = await ticketRows(ticketId);
  let diff = cents(paid) - sumCents(rows);
  if (!diff) return;
  // Paid earlier but never logged: keep it, without inventing a date.
  const unlogged = Math.min(cents(previous) - sumCents(rows), refund ? Infinity : diff);
  if (unlogged > 0) {
    await insertPayments([{ ticket_id: ticketId, amount: unlogged / 100 }]);
    diff -= unlogged;
  }
  if (diff > 0) {
    if (!method) diff -= await adoptInvoiceRows(ticketId, diff);
    if (diff > 0) await insertPayments([{ ticket_id: ticketId, amount: diff / 100, method, paid_on: shopToday() }]);
  } else if (diff < 0 && refund) {
    await insertPayments([{ ticket_id: ticketId, kind: "refund", amount: diff / 100, method: refund.method, note: refund.reason, paid_on: shopToday() }]);
  } else if (diff < 0) {
    rows = await ticketRows(ticketId);
    await takeOffLatest(rows, -diff);
  }
}

// A deposit taken on an invoice before its repair was logged moves to the
// repair with its date, instead of being logged again as a new payment.
async function adoptInvoiceRows(ticketId, limit) {
  const rows = await sql`
    SELECT p.* FROM client_payments p
    JOIN custom_invoices i ON i.id = p.invoice_id AND i.deleted_at IS NULL
    WHERE p.ticket_id = '' AND p.kind = 'payment' AND p.deleted_at IS NULL
      AND i.payload->'ticketIds' @> ${JSON.stringify([ticketId])}::jsonb
    ORDER BY p.paid_on NULLS FIRST, p.created_at, p.id
  `;
  let moved = 0;
  for (const row of rows) {
    const take = Math.min(cents(row.amount), limit - moved);
    if (take <= 0) break;
    if (take === cents(row.amount)) {
      await sql`UPDATE client_payments SET ticket_id = ${ticketId}, updated_at = now() WHERE id = ${row.id}`;
    } else {
      await setPaymentAmount(row.id, cents(row.amount) - take);
      await sql`
        INSERT INTO client_payments (id, group_id, ticket_id, invoice_id, kind, amount, method, paid_on, note, bank_tx_id, created_at)
        SELECT ${newId()}, group_id, ${ticketId}, invoice_id, kind, ${take / 100}, method, paid_on, note, bank_tx_id, created_at
        FROM client_payments WHERE id = ${row.id}
      `;
    }
    moved += take;
  }
  return moved;
}

/**
 * Logs a change to an invoice's Payment Made that didn't come from its
 * repairs' payments (an invoice with no repairs, or a deposit taken before
 * the repair is logged).
 */
export async function logInvoicePaid(invoice, previous = 0) {
  const change = cents(invoice.paymentMade) - cents(previous);
  if (!change) return;
  const all = await paymentRowsFor([invoice]);
  const diff = cents(invoice.paymentMade) - sumCents(rowsForInvoice(invoice, all));
  if (change > 0 && diff > 0) {
    await insertPayments([{ invoice_id: invoice.id, amount: Math.min(diff, change) / 100, paid_on: shopToday() }]);
  } else if (change < 0 && diff < 0) {
    await takeOffLatest(all.filter((r) => !r.ticket_id), Math.min(-diff, -change));
  }
}

/** Notes which Accounting entry holds the repair's latest payment (or refund, with a negative amount). */
export async function linkAccountEntry(ticketId, transactionId, amount) {
  if (!ticketId || !transactionId) return;
  await sql`
    UPDATE client_payments SET bank_tx_id = ${transactionId}, updated_at = now()
    WHERE id = (
      SELECT id FROM client_payments
      WHERE ticket_id = ${ticketId} AND amount = ${amount} AND bank_tx_id IS NULL AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT 1
    )
  `;
}

/* ---- Reading -------------------------------------------------------------- */

async function paymentRowsFor(invoices) {
  const ticketIds = [...new Set(invoices.flatMap((i) => i.ticketIds || []))];
  const invoiceIds = invoices.map((i) => i.id);
  if (!invoiceIds.length) return [];
  return sql`
    SELECT p.*, to_char(p.paid_on, 'YYYY-MM-DD') AS paid_day, t.deleted_at IS NOT NULL AS ticket_deleted
    FROM client_payments p LEFT JOIN tickets t ON t.id = p.ticket_id
    WHERE p.deleted_at IS NULL
      AND (p.ticket_id = ANY(${ticketIds}) OR (p.ticket_id = '' AND p.invoice_id = ANY(${invoiceIds})))
    ORDER BY p.paid_on NULLS FIRST, p.created_at, p.id
  `;
}

// A deleted repair's payments count only while the invoice still includes them.
function rowsForInvoice(invoice, rows) {
  const ids = new Set(invoice.ticketIds || []);
  const own = rows.filter((r) => (r.ticket_id ? ids.has(r.ticket_id) : r.invoice_id === invoice.id));
  const live = own.filter((r) => !r.ticket_deleted);
  return sumCents(live) >= cents(invoice.paymentMade) ? live : own;
}

// Rows recorded together (one payment over several repairs) read as one.
function groupRows(rows) {
  const groups = new Map();
  for (const r of rows) {
    const g = groups.get(r.group_id);
    if (g) { g.amount = (cents(g.amount) + cents(r.amount)) / 100; continue; }
    groups.set(r.group_id, {
      id: r.group_id, kind: r.kind, amount: Number(r.amount), method: r.method || "",
      paidOn: r.paid_day || "", note: r.note || "", inAccounting: !!r.bank_tx_id,
    });
  }
  return [...groups.values()];
}

/** Adds `payments` (oldest first) to each invoice. */
export async function withPayments(invoices) {
  let rows = [];
  try {
    rows = await paymentRowsFor(invoices.filter(Boolean));
  } catch (err) {
    // A preview reads the live database, which may not have the table yet.
    if (err?.code !== "42P01" && !/client_payments.*does not exist/i.test(String(err?.message))) throw err;
  }
  const byKey = new Map();
  for (const r of rows) {
    const key = r.ticket_id || "invoice:" + r.invoice_id;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(r);
  }
  const order = new Map(rows.map((r, i) => [r.id, i]));
  return invoices.map((invoice) => {
    if (!invoice) return invoice;
    const mine = [...new Set([...(invoice.ticketIds || []), "invoice:" + invoice.id])].flatMap((key) => byKey.get(key) || [])
      .sort((a, b) => order.get(a.id) - order.get(b.id));
    return { ...invoice, payments: groupRows(rowsForInvoice(invoice, mine)) };
  });
}

/** The payment just recorded for this amount on an invoice ({ paidOn, method }), or null. For the Zoho sync. */
export async function justRecorded(invoice, amount) {
  const rows = await paymentRowsFor([invoice]);
  const latest = rows.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  return groupRows(latest).find((p) => p.kind === "payment" && cents(p.amount) === cents(amount) && p.paidOn) || null;
}

/** A repair's payments, oldest first. `total` is the whole payment when it also covered other repairs. */
export async function listTicketPayments(ticketId) {
  const rows = await sql`
    SELECT p.*, to_char(p.paid_on, 'YYYY-MM-DD') AS paid_day,
      (SELECT SUM(g.amount) FROM client_payments g WHERE g.group_id = p.group_id AND g.deleted_at IS NULL) AS group_total
    FROM client_payments p WHERE p.ticket_id = ${ticketId} AND p.deleted_at IS NULL
    ORDER BY p.paid_on NULLS FIRST, p.created_at, p.id
  `;
  const totals = new Map(rows.map((r) => [r.group_id, Number(r.group_total)]));
  return groupRows(rows).map((p) => ({ ...p, total: totals.get(p.id) }));
}

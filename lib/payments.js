// Recording, correcting and removing client payments, from a repair or an
// invoice. Each has its own date, amount and method in the payment log
// (lib/payment-log.js); the repairs' Amount paid, the invoice's Payment Made
// and the Accounting tab entry follow it.
import { randomUUID } from "node:crypto";
import { sql } from "./db.js";
import { getTicketById, updateTicket } from "./tickets.js";
import { getInvoiceById, getInvoiceForTicket, syncInvoicePaymentForTicket, updateInvoice } from "./invoices.js";
import { deleteBankTransaction, depositRepairPayment, updateBankTransaction } from "./bank-transactions.js";
import { insertPayments, invoiceOwnRows, listTicketPayments, logTicketPaid, setPaymentAmount, shopToday, sumCents, ticketRows } from "./payment-log.js";

const METHODS = { cash: "cash", transfer: "bank transfer" };
const text = (v) => String(v ?? "").trim();
const cents = (v) => Math.round((Number(v) || 0) * 100);
const tt = (c) => `TT$${(c / 100).toFixed(2)}`;

function amountFrom(value) {
  const raw = text(value);
  if (!/^\d+(\.\d{1,2})?$/.test(raw) || !(Number(raw) > 0)) throw new Error("Enter the amount paid, e.g. 250 or 250.50");
  return cents(raw);
}

function methodFrom(value) {
  const method = text(value).toLowerCase();
  if (!METHODS[method]) throw new Error("Choose how it was paid: cash or bank transfer");
  return method;
}

function dateFrom(value) {
  const day = text(value) || shopToday();
  const date = new Date(day + "T12:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) throw new Error("Enter the date the client paid");
  if (day > shopToday()) throw new Error("The payment date can't be in the future");
  return day;
}

const noteFrom = (value) => text(value).replace(/\s+/g, " ").slice(0, 300);
// The activity log separates entries with ";".
const forLog = (value) => value.replace(/;/g, ",");
// Midday in the shop, so the entry falls on the right day; today keeps the time.
const occurredAt = (day) => (day === shopToday() ? new Date().toISOString() : `${day}T12:00:00-04:00`);

/** Sets a repair's Amount paid to what its log adds up to. */
async function applyToTicket(ticketId, { log = "" } = {}) {
  const total = sumCents(await ticketRows(ticketId));
  await updateTicket({ id: ticketId, amountPaid: (total / 100).toFixed(2), _paymentLog: log });
  await followLatestMethod(ticketId);
}

/** Brings everything the changed rows touch up to date. */
async function applyAll({ ticketIds, invoiceId, log }) {
  for (const id of ticketIds) await applyToTicket(id, { log });
  for (const id of ticketIds) await syncInvoicePaymentForTicket(id);
  if (!ticketIds.length && invoiceId) {
    // No repairs on it (or only deleted ones, whose payments still count).
    let paid = sumCents(await invoiceOwnRows(invoiceId));
    for (const id of (await getInvoiceById(invoiceId)).ticketIds) paid += sumCents(await ticketRows(id));
    await updateInvoice(invoiceId, { paymentMade: paid / 100 });
  }
}

/** What the app shows after any change (and when it opens the payments). */
async function result({ ticketId, invoiceId, ticketIds = [] }, extra = {}) {
  const tickets = [];
  for (const id of new Set([...ticketIds, ticketId].filter(Boolean))) {
    const ticket = await getTicketById(id);
    if (ticket) tickets.push(ticket);
  }
  const invoice = invoiceId ? await getInvoiceById(invoiceId) : await getInvoiceForTicket(ticketId);
  const payments = invoiceId ? invoice.payments : await listTicketPayments(ticketId);
  return { payments, tickets, invoice, ...extra };
}

export async function listPayments(input = {}) {
  return result(scopeFrom(input));
}

function scopeFrom(input) {
  const ticketId = text(input.ticketId);
  const invoiceId = ticketId ? "" : text(input.invoiceId);
  if (!ticketId && !invoiceId) throw new Error("Choose the repair or invoice the payment is for");
  return { ticketId, invoiceId };
}

/**
 * { ticketId | invoiceId, amount, method, paidOn, note, addToAccounting, requestId }
 * A payment on an invoice goes to its repairs that still owe, in order.
 * requestId makes a retry safe: the same payment is never recorded twice.
 */
export async function recordPayment(input = {}) {
  const scope = scopeFrom(input);
  const amount = amountFrom(input.amount);
  const method = methodFrom(input.method);
  const paidOn = dateFrom(input.paidOn);
  const note = noteFrom(input.note);
  const requestId = text(input.requestId).replace(/[^A-Za-z0-9-]/g, "").slice(0, 80) || randomUUID();
  const groupId = "PAY_" + requestId;

  const invoice = scope.invoiceId ? await getInvoiceById(scope.invoiceId) : null;
  const tickets = [];
  for (const id of invoice ? invoice.ticketIds : [scope.ticketId]) {
    const ticket = await getTicketById(id);
    if (ticket) tickets.push(ticket);
  }
  if (!invoice && !tickets.length) throw new Error("This repair couldn't be found — it may have been deleted.");

  let ticketIds;
  const seen = await sql`SELECT ticket_id, deleted_at FROM client_payments WHERE group_id = ${groupId}`;
  const retry = seen.length > 0;
  if (retry) {
    if (seen.every((r) => r.deleted_at)) throw new Error("This payment was already recorded and then removed. Record it again if it's still needed.");
    ticketIds = seen.filter((r) => r.ticket_id && !r.deleted_at).map((r) => r.ticket_id);
  } else {
    // A deposit still on the invoice itself moves to its repair first.
    if (invoice && tickets.length) await sql`UPDATE client_payments SET ticket_id = ${tickets[0].id}, updated_at = now() WHERE ticket_id = '' AND invoice_id = ${invoice.id} AND deleted_at IS NULL`;
    const owing = [];
    for (const t of tickets) {
      let rows = await ticketRows(t.id);
      if (sumCents(rows) < cents(t.amountPaid)) { await logTicketPaid(t.id, t.amountPaid); rows = await ticketRows(t.id); }
      owing.push({ id: t.id, room: Math.max(0, cents(t.repairCost) - sumCents(rows)), take: 0 });
    }
    let left = amount;
    for (const o of owing) { o.take = Math.min(o.room, left); left -= o.take; }
    if (left && owing.length) owing[owing.length - 1].take += left;
    const parts = owing.length ? owing.filter((o) => o.take) : [{ id: "", take: amount }];
    await insertPayments(parts.map((p, i) => ({
      id: `${groupId}_${i + 1}`, group_id: groupId, ticket_id: p.id, invoice_id: invoice?.id || "",
      amount: p.take / 100, method, paid_on: paidOn, note,
    })));
    ticketIds = parts.map((p) => p.id).filter(Boolean);
  }

  const log = `Payment of ${tt(amount)} received by ${METHODS[method]} on ${paidOn}${note ? ` — ${forLog(note)}` : ""}`;
  try {
    await applyAll({ ticketIds, invoiceId: scope.invoiceId, log: retry ? "" : log });
  } catch (err) {
    // Not recorded: leave nothing half done.
    if (!retry) {
      await sql`DELETE FROM client_payments WHERE group_id = ${groupId}`.catch(() => {});
      for (const id of ticketIds) await applyToTicket(id).catch(() => {});
      if (ticketIds[0]) await syncInvoicePaymentForTicket(ticketIds[0]).catch(() => {});
    }
    throw err;
  }

  let accountDeposit = null;
  if (input.addToAccounting) {
    try {
      const ticket = tickets.find((t) => ticketIds.includes(t.id));
      const deposit = await depositRepairPayment({
        method, amount: amount / 100, occurredAt: occurredAt(paidOn),
        customerName: ticket?.customerName || invoice?.billTo.name, ticketId: ticket?.id, device: ticket?.device, issues: ticket?.issues,
        ...(ticketIds.length === 1 ? {} : { reference: `Invoice ${invoice.number}`, notes: invoice.items.map((i) => i.description).filter(Boolean).join(", ").slice(0, 300) }),
      }, { requestId: "PAYLOG-" + requestId });
      await sql`UPDATE client_payments SET bank_tx_id = ${deposit.id} WHERE group_id = ${groupId} AND deleted_at IS NULL`;
      accountDeposit = { ok: true, deposit };
    } catch (err) {
      accountDeposit = { ok: false, error: String(err?.message || err) };
    }
  }
  return result({ ...scope, ticketIds }, { accountDeposit });
}

async function groupOf(id) {
  const rows = await sql`
    SELECT *, to_char(paid_on, 'YYYY-MM-DD') AS paid_day FROM client_payments
    WHERE group_id = ${text(id)} AND deleted_at IS NULL ORDER BY created_at, id
  `;
  if (!rows.length) throw new Error("This payment couldn't be found — it may have been changed on another device. Reload and try again.");
  return rows;
}

const touched = (rows) => ({
  ticketIds: [...new Set(rows.map((r) => r.ticket_id).filter(Boolean))],
  invoiceId: rows.find((r) => !r.ticket_id)?.invoice_id || "",
});

async function assertNotBelowRefunds(rows, next) {
  for (const id of new Set(rows.map((r) => r.ticket_id).filter(Boolean))) {
    const change = rows.reduce((sum, r, i) => (r.ticket_id === id ? sum + next[i] - cents(r.amount) : sum), 0);
    if (sumCents(await ticketRows(id)) + change < 0) throw new Error("Part of this payment was refunded, so it can't be less than the refund.");
  }
}

/** Corrects a payment: { id, amount, method, paidOn, note }, with ticketId | invoiceId for what's shown. */
export async function updatePayment(input = {}) {
  const scope = scopeFrom(input);
  const rows = await groupOf(input.id);
  if (rows[0].kind === "refund") throw new Error("Refunds can't be edited here.");
  const amount = amountFrom(input.amount);
  // Older payments may not say how they were paid, or when.
  const method = text(input.method) === (rows[0].method || "") ? rows[0].method || "" : methodFrom(input.method);
  const paidOn = text(input.paidOn) ? dateFrom(input.paidOn) : rows[0].paid_day || null;
  const note = input.note === undefined ? rows[0].note : noteFrom(input.note);
  const before = sumCents(rows);

  // A lower amount comes off the last repair first; a higher one goes on it.
  const next = rows.map((r) => cents(r.amount));
  let change = amount - before;
  if (change > 0) next[next.length - 1] += change;
  for (let i = next.length - 1; i >= 0 && change < 0; i--) {
    const take = Math.min(next[i], -change);
    next[i] -= take;
    change += take;
  }
  await assertNotBelowRefunds(rows, next);

  for (let i = 0; i < rows.length; i++) if (next[i] !== cents(rows[i].amount)) await setPaymentAmount(rows[i].id, next[i]);
  await sql`
    UPDATE client_payments SET method = ${method}, paid_on = ${paidOn}, note = ${note}, updated_at = now()
    WHERE group_id = ${rows[0].group_id} AND deleted_at IS NULL
  `;
  const changes = [
    amount !== before && `${tt(before)} → ${tt(amount)}`,
    paidOn !== rows[0].paid_day && `date ${rows[0].paid_day || "not recorded"} → ${paidOn}`,
    method !== (rows[0].method || "") && `now ${METHODS[method]}`,
  ].filter(Boolean);
  const where = touched(rows);
  await applyAll({ ...where, log: changes.length ? `Payment of ${tt(before)} corrected: ${changes.join(", ")}` : "" });

  let accountNotice = "";
  const txId = rows[0].bank_tx_id;
  if (txId && changes.length) {
    try {
      const [tx] = await sql`SELECT category FROM bank_transactions WHERE id = ${txId} AND deleted_at IS NULL`;
      if (!tx) throw new Error("the entry was deleted");
      await updateBankTransaction({
        id: txId,
        ...(amount !== before ? { amount: amount / 100 } : {}),
        ...(paidOn !== rows[0].paid_day ? { occurredAt: occurredAt(paidOn) } : {}),
        ...(METHODS[method] ? {
          accountType: method === "cash" ? "cash" : "bank",
          category: tx.category.replace(/ — (Cash payment|Bank transfer)$/, ` — ${method === "cash" ? "Cash payment" : "Bank transfer"}`),
        } : {}),
      });
    } catch (err) {
      accountNotice = `The Accounting tab wasn't changed (${err.message}) — correct it there.`;
    }
  } else if (!txId && amount !== before) {
    accountNotice = "This payment isn't linked to an Accounting entry, so check the amount there.";
  }
  return result({ ...scope, ticketIds: where.ticketIds }, { accountNotice, accountChanged: !!txId });
}

/** Takes out a payment entered by mistake (not a refund: no money goes back). */
export async function deletePayment(input = {}) {
  const scope = scopeFrom(input);
  const rows = await groupOf(input.id);
  if (rows[0].kind === "refund") throw new Error("Refunds can't be removed here.");
  await assertNotBelowRefunds(rows, rows.map(() => 0));
  await sql`UPDATE client_payments SET deleted_at = now(), updated_at = now() WHERE group_id = ${rows[0].group_id} AND deleted_at IS NULL`;
  const where = touched(rows);
  await applyAll({ ...where, log: `Payment of ${tt(sumCents(rows))}${rows[0].paid_day ? ` from ${rows[0].paid_day}` : ""} removed` });
  let accountNotice = "";
  const txId = rows[0].bank_tx_id;
  if (txId) {
    try { await deleteBankTransaction({ id: txId }); } catch (err) { accountNotice = `Its Accounting entry wasn't removed (${err.message}) — check it there.`; }
  } else {
    accountNotice = "This payment isn't linked to an Accounting entry — if it was added there, remove it by hand.";
  }
  return result({ ...scope, ticketIds: where.ticketIds }, { accountNotice, accountChanged: !!txId });
}

// The repair's "Paid by" is how the latest payment was made.
async function followLatestMethod(ticketId) {
  const latest = (await ticketRows(ticketId)).filter((r) => r.kind === "payment").pop();
  const ticket = await getTicketById(ticketId);
  const method = latest ? latest.method : "";
  if (ticket && (method === "" || METHODS[method]) && ticket.paymentMethod !== method && !(latest && !method)) await updateTicket({ id: ticketId, paymentMethod: method, cardType: "" });
}

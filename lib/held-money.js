// Money the shop has but can't freely spend (Accounting → Custom orders and
// Accounting → Staff cash). Tables: migrations/069_create_held_money.sql.
//
// Custom orders: a customer pays up front for something ordered in for them.
// That payment sits in Cash on hand (or the bank) like any other, but it's
// held for the order: it can't be spent on anything else. It stops being held
// as it's spent on the supplier (expenses linked by expenses.custom_order_id),
// refunded (cash or bank withdrawals listed in refunds), or released when the
// order is done.
//
// Staff cash: cash handed to a member of staff, e.g. to buy parts. It's still
// the shop's money, so handing it over changes nothing in the records, but it
// isn't in the drawer. What they spend is recorded as expenses linked by
// expenses.cash_advance_id (which come out of Cash on hand like any expense);
// what's left is change to collect back, until it's returned or written off.
//
// So the cash in the drawer should be Cash on hand less what's out with staff,
// and the cash free to spend is that less what's held for custom orders.
import { randomUUID } from "node:crypto";
import { sql } from "./db.js";
import { addBankTransaction, updateBankTransaction, deleteBankTransaction, bankAccountSummary } from "./bank-transactions.js";
import { addExpense, getExpense, repairIdFrom } from "./expenses.js";
import { OPEN_STATUSES } from "./tickets.js";
import { repairLabels } from "./repair-labels.js";
import { drawerNow } from "./cash-counts.js";

const SHOP_TIMEZONE = "America/Port_of_Spain";
const ACCOUNT_TYPES = ["cash", "bank"];

const text = (value, max = 500) => String(value == null ? "" : value).trim().replace(/\s+/g, " ").slice(0, max);
const cents = (value) => Math.round(Number(value || 0) * 100);
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const money = (n) => "$" + round2(n).toFixed(2);

function amountFrom(value, what = "Amount") {
  const raw = String(value == null ? "" : value).trim().replace(/[$,]/g, "");
  const n = Number(raw);
  if (!raw || !Number.isFinite(n) || n <= 0) throw new Error(`${what} must be more than zero.`);
  if (n > 10000000) throw new Error(`${what} is too large.`);
  if (Math.abs(cents(n) - n * 100) > 0.001) throw new Error(`${what} can have at most two decimal places.`);
  return round2(n);
}

function timeFrom(value) {
  if (value == null || value === "") return new Date().toISOString();
  const raw = String(value).trim();
  // A plain date is that day at noon in the shop, like expenses on Cash on hand.
  const d = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(shopNoon(raw)) : new Date(raw);
  if (Number.isNaN(d.getTime())) throw new Error("Choose a valid date.");
  if (d.getTime() > Date.now() + 36 * 3600 * 1000) throw new Error("The date can't be in the future.");
  return d.toISOString();
}

// Noon in Port of Spain (UTC−4, no daylight saving) on a YYYY-MM-DD day.
const shopNoon = (date) => `${date}T16:00:00.000Z`;
export function shopDay(at = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: SHOP_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
}

const repairOrBlank = (value) => repairIdFrom(value);

// ---- Custom orders -----------------------------------------------------------
// A custom order records money collected from a customer and set aside for
// their order. It doesn't touch Cash on hand or the bank: it tracks how much
// is allocated to orders, so the shop can see what's actually free to spend.
// (Orders saved before this may still carry the payment they added to Cash on
// hand / the bank — deposit_tx_id — and refunds made as bank transactions;
// those keep following the order.)

const entryList = (value) => (Array.isArray(value) ? value : []);

function rowToOrder(row) {
  const amount = Number(row.amount);
  const payments = entryList(row.payments).map((p) => ({
    id: p.id, kind: "payment", date: p.date, vendor: p.vendor || "", amount: Number(p.amount), notes: p.notes || "",
  }));
  const expenses = (row.expense_list || []).map((e) => ({ id: e.id, kind: "expense", date: e.date, vendor: e.vendor || "", amount: Number(e.amount) }));
  const refunds = entryList(row.refunds).filter((r) => r.amount != null).map((r) => ({
    id: r.id, date: r.at, amount: Number(r.amount), notes: r.notes || "",
  }));
  const spent = round2(Number(row.spent || 0) + payments.reduce((s, p) => s + p.amount, 0));
  const refunded = round2(Number(row.refunded || 0) + refunds.reduce((s, r) => s + r.amount, 0));
  const remaining = round2(Math.max(0, amount - spent - refunded));
  const open = row.status === "held";
  return {
    id: row.id,
    customer: row.customer || "",
    item: row.item || "",
    ticketId: row.ticket_id || "",
    amount,
    receivedAt: new Date(row.received_at).toISOString(),
    // Only older orders: the payment they added to Cash on hand / the bank.
    recordedPayment: !!row.deposit_tx_id,
    accountType: row.account_type,
    depositTxId: row.deposit_tx_id || null,
    spent,
    refunded,
    // What's still set aside for the order (nothing once it's closed).
    held: open ? remaining : 0,
    // Left over when the order was closed: it became free money.
    released: open ? 0 : remaining,
    status: open ? "held" : "closed",
    closedAt: row.closed_at ? new Date(row.closed_at).toISOString() : null,
    notes: row.notes || "",
    // Supplier payments: kept on the order, or (when also logged) under Expenses.
    payments: [...payments, ...expenses].sort((a, b) => String(a.date).localeCompare(String(b.date))),
    refunds,
    expenses,
    created: new Date(row.created_at).toISOString(),
  };
}

async function orderRows(where) {
  return sql`
    SELECT o.*,
      COALESCE((SELECT SUM(e.amount) FROM expenses e WHERE e.custom_order_id = o.id AND e.deleted_at IS NULL), 0) AS spent,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', e.id, 'date', e.date, 'vendor', e.vendor, 'amount', e.amount) ORDER BY e.date, e.created_at)
        FROM expenses e WHERE e.custom_order_id = o.id AND e.deleted_at IS NULL), '[]'::jsonb) AS expense_list,
      COALESCE((SELECT SUM(b.amount) FROM bank_transactions b
        WHERE b.deleted_at IS NULL AND b.id IN (SELECT r->>'txId' FROM jsonb_array_elements(o.refunds) r)), 0) AS refunded
    FROM custom_orders o
    WHERE o.deleted_at IS NULL AND (${where.id || null}::text IS NULL OR o.id = ${where.id || null})
    ORDER BY (o.status = 'held') DESC, o.received_at DESC
  `;
}

async function requireOrder(id) {
  const key = text(id, 120);
  if (!key) throw new Error("Which custom order?");
  const [row] = await orderRows({ id: key });
  if (!row) throw new Error("That custom order isn't there any more. Refresh and try again.");
  return rowToOrder(row);
}
export const getCustomOrder = requireOrder;

/**
 * The shop's money against what's set aside for custom orders: the cash in
 * the drawer plus the bank, less what's allocated to open orders, is what can
 * actually be spent. The drawer goes by the last cash count (and the cash in
 * and out since); before the first count, by the Cash on hand records less
 * change still out with staff.
 */
export async function spendableMoney({ allocated, openOrders } = {}) {
  if (allocated == null) {
    const { totals } = await listCustomOrders({ withMoney: false });
    allocated = totals.allocated;
    openOrders = totals.open;
  }
  const [summary, staff, drawer] = await Promise.all([bankAccountSummary({ through:shopDay() }), staffOutstanding(), drawerNow()]);
  const cashOnHand = round2(Number(summary?.cash?.balance || 0));
  const bank = round2(Number(summary?.balance || 0));
  const inDrawer = drawer ? drawer.amount : round2(cashOnHand - staff);
  const available = round2(inDrawer + bank);
  return {
    hasBalances: !!drawer || summary.transactionCount + summary.cash.transactionCount > 0,
    source: drawer ? "count" : "records",
    drawer,
    cashOnHand,
    bank,
    withStaff: round2(staff),
    inDrawer,
    available,
    allocated: round2(allocated),
    openOrders: openOrders || 0,
    canSpend: round2(available - allocated),
  };
}

export async function listCustomOrders({ withMoney = true } = {}) {
  const orders = (await orderRows({})).map(rowToOrder);
  const open = orders.filter((o) => o.status === "held");
  const allocated = round2(open.reduce((s, o) => s + o.held, 0));
  const totals = {
    open: open.length,
    allocated,
    collected: round2(open.reduce((s, o) => s + o.amount, 0)),
    spent: round2(open.reduce((s, o) => s + o.spent, 0)),
    refunded: round2(open.reduce((s, o) => s + o.refunded, 0)),
  };
  if (!withMoney) return { orders, totals };
  return { orders, totals, money: await spendableMoney({ allocated, openOrders: open.length }) };
}

export async function addCustomOrder(input = {}, { requestId = text(input.requestId, 100) || randomUUID() } = {}) {
  const id = "CO_" + requestId;
  const [existing] = await sql`SELECT id FROM custom_orders WHERE id = ${id}`;
  if (existing) return requireOrder(id);
  const customer = text(input.customer, 120);
  const item = text(input.item, 300);
  if (!customer) throw new Error("Who is the custom order for?");
  if (!item) throw new Error("What's being ordered?");
  const amount = amountFrom(input.amount, "The amount collected");
  const receivedAt = timeFrom(input.receivedAt);
  const ticketId = await repairOrBlank(input.ticketId);
  const notes = text(input.notes, 1000);
  await sql`
    INSERT INTO custom_orders (id, customer, item, ticket_id, amount, received_at, notes)
    VALUES (${id}, ${customer}, ${item}, ${ticketId}, ${amount}, ${receivedAt}, ${notes})
    ON CONFLICT (id) DO NOTHING
  `;
  return requireOrder(id);
}

export async function updateCustomOrder(input = {}) {
  const order = await requireOrder(input.id);
  const customer = input.customer == null ? order.customer : text(input.customer, 120);
  const item = input.item == null ? order.item : text(input.item, 300);
  if (!customer) throw new Error("Who is the custom order for?");
  if (!item) throw new Error("What's being ordered?");
  const amount = input.amount == null ? order.amount : amountFrom(input.amount, "The amount collected");
  const receivedAt = input.receivedAt == null ? order.receivedAt : timeFrom(input.receivedAt);
  const ticketId = input.ticketId == null ? order.ticketId : await repairOrBlank(input.ticketId);
  const notes = input.notes == null ? order.notes : text(input.notes, 1000);
  if (order.depositTxId) {
    // An older order: the payment it added to Cash on hand / the bank follows it.
    await updateBankTransaction({
      id: order.depositTxId, amount, occurredAt: receivedAt,
      category: `${customer} — Custom order payment`,
      reference: ticketId ? `Repair #${ticketId}` : "Custom order",
      notes: item,
    }).catch(() => {}); // already removed from the ledger by hand: nothing to follow
  }
  await sql`
    UPDATE custom_orders SET customer = ${customer}, item = ${item}, ticket_id = ${ticketId},
      amount = ${amount}, received_at = ${receivedAt}, notes = ${notes}, updated_at = now()
    WHERE id = ${order.id} AND deleted_at IS NULL
  `;
  return requireOrder(order.id);
}

/** Removes the order (and, for an older one, the payment it added to Cash on hand / the bank). */
export async function deleteCustomOrder(input = {}) {
  const order = await requireOrder(input.id);
  if (order.depositTxId) await deleteBankTransaction({ id: order.depositTxId }).catch(() => {});
  await sql`UPDATE custom_orders SET deleted_at = now(), updated_at = now() WHERE id = ${order.id}`;
  return order.id;
}

/**
 * A payment to the supplier, out of the money set aside for the order. It's
 * kept on the order only, unless recordAs asks for it to be logged under
 * Expenses too: "cash" (paid from Cash on hand) or "bank" (a bank withdrawal).
 */
export async function payCustomOrderSupplier(input = {}, { requestId = text(input.requestId, 100) || randomUUID() } = {}) {
  const order = await requireOrder(input.id);
  if (order.payments.some((p) => p.id === requestId || p.id === "ECO_" + requestId)) return order;
  if (order.status !== "held") throw new Error("This order is closed. Reopen it to spend from it.");
  const amount = amountFrom(input.amount, "The amount paid to the supplier");
  const vendor = text(input.vendor, 120);
  if (!vendor) throw new Error("Which supplier was paid?");
  const at = timeFrom(input.date);
  const recordAs = text(input.recordAs).toLowerCase();
  if (recordAs && !ACCOUNT_TYPES.includes(recordAs)) throw new Error("Choose how the payment was made.");
  if (!recordAs) {
    const entry = { id: requestId, date: shopDay(at), vendor, amount, notes: text(input.notes, 500) };
    await sql`
      UPDATE custom_orders SET payments = payments || ${JSON.stringify([entry])}::jsonb, updated_at = now()
      WHERE id = ${order.id} AND NOT (payments @> ${JSON.stringify([{ id: requestId }])}::jsonb)
    `;
    return requireOrder(order.id);
  }
  const note = [`Custom order for ${order.customer}: ${order.item}`, text(input.notes, 500)].filter(Boolean).join(" · ");
  let expenseId;
  if (recordAs === "bank") {
    const tx = await addBankTransaction({
      kind: "withdrawal", accountType: "bank", amount, occurredAt: at,
      category: vendor, reference: "Custom order", notes: note,
    }, { requestId: "COPAY_" + requestId });
    expenseId = tx.expenseId;
  } else {
    const expense = await addExpense({
      id: "ECO_" + requestId, date: shopDay(at), category: "Parts", vendor, amount, notes: note,
      repairId: order.ticketId || undefined,
    });
    expenseId = expense.id;
  }
  await sql`
    UPDATE expenses SET custom_order_id = ${order.id},
      ticket_id = CASE WHEN ticket_id = '' THEN ${order.ticketId} ELSE ticket_id END, updated_at = now()
    WHERE id = ${expenseId}
  `;
  return requireOrder(order.id);
}

/** Money given back to the customer out of what's set aside for the order. */
export async function refundCustomOrder(input = {}, { requestId = text(input.requestId, 100) || randomUUID() } = {}) {
  const order = await requireOrder(input.id);
  const [{ refunds }] = await sql`SELECT refunds FROM custom_orders WHERE id = ${order.id}`;
  if (entryList(refunds).some((r) => r.id === requestId)) return order;
  if (order.status !== "held") throw new Error("This order is closed. Reopen it to refund from it.");
  const amount = amountFrom(input.amount, "The refund");
  if (cents(amount) > cents(order.held)) throw new Error(`Only ${money(order.held)} is still set aside for this order.`);
  const entry = { id: requestId, amount, at: timeFrom(input.date), notes: text(input.notes, 500) };
  await sql`
    UPDATE custom_orders SET refunds = refunds || ${JSON.stringify([entry])}::jsonb, updated_at = now()
    WHERE id = ${order.id}
  `;
  return requireOrder(order.id);
}

/**
 * Takes a supplier payment or refund kept on the order off it again. (One
 * logged under Expenses is removed from Expenses instead.)
 */
export async function removeCustomOrderEntry(input = {}) {
  const order = await requireOrder(input.id);
  const entryId = text(input.entryId, 200);
  if (!entryId) throw new Error("Which payment?");
  if (order.expenses.some((e) => e.id === entryId)) throw new Error("That payment is under Expenses — delete it there.");
  const [row] = await sql`SELECT payments, refunds FROM custom_orders WHERE id = ${order.id}`;
  const payments = entryList(row.payments).filter((p) => p.id !== entryId);
  const refunds = entryList(row.refunds).filter((r) => r.id !== entryId);
  const gone = entryList(row.refunds).find((r) => r.id === entryId);
  if (gone?.txId) await deleteBankTransaction({ id: gone.txId }).catch(() => {}); // an older refund made from the bank / Cash on hand
  await sql`
    UPDATE custom_orders SET payments = ${JSON.stringify(payments)}::jsonb, refunds = ${JSON.stringify(refunds)}::jsonb, updated_at = now()
    WHERE id = ${order.id}
  `;
  return requireOrder(order.id);
}

/** The order is done: whatever wasn't spent or refunded is free to spend. */
export async function closeCustomOrder(input = {}) {
  const order = await requireOrder(input.id);
  await sql`UPDATE custom_orders SET status = 'closed', closed_at = COALESCE(closed_at, now()), updated_at = now() WHERE id = ${order.id}`;
  return requireOrder(order.id);
}

export async function reopenCustomOrder(input = {}) {
  const order = await requireOrder(input.id);
  await sql`UPDATE custom_orders SET status = 'held', closed_at = NULL, updated_at = now() WHERE id = ${order.id}`;
  return requireOrder(order.id);
}

// ---- Repairs to link a custom order to --------------------------------------
// The Custom orders tab suggests repairs that are likely waiting on something
// ordered in (these statuses) and have no custom order yet; any open repair
// can be linked from the form, so the client's details are never typed twice.
// "Not a custom order" hides a suggestion for every device (app_settings).
export const CUSTOM_ORDER_SUGGEST_STATUSES = ["Received", "Part to be Ordered", "Part Ordered"];
const DISMISSED_KEY = "custom_order_dismissed";
const MAX_DISMISSED = 2000;

async function dismissedTickets() {
  const [row] = await sql`SELECT value FROM app_settings WHERE key = ${DISMISSED_KEY}`;
  return new Set(Array.isArray(row?.value?.ids) ? row.value.ids.map(String) : []);
}

export async function customOrderRepairs() {
  const statuses = OPEN_STATUSES.filter((s) => s !== "Cancelled");
  const [rows, dismissed] = await Promise.all([
    sql`
      SELECT t.id, t.customer_name, t.phone, t.device, t.device_color, t.issues, t.status, t.amount_paid, t.repair_cost, t.created_at,
        EXISTS (SELECT 1 FROM custom_orders o WHERE o.ticket_id = t.id AND o.deleted_at IS NULL) AS has_order
      FROM tickets t
      WHERE t.deleted_at IS NULL AND t.status = ANY(${statuses})
      ORDER BY t.created_at DESC
      LIMIT 500
    `,
    dismissedTickets(),
  ]);
  return rows.map((t) => {
    const hasOrder = !!t.has_order;
    return {
      id: t.id,
      customer: t.customer_name || "",
      phone: t.phone || "",
      device: [t.device, t.device_color ? `(${t.device_color})` : ""].filter(Boolean).join(" "),
      repair: repairLabels(t.issues).join(", "),
      status: t.status,
      paid: Number(t.amount_paid || 0),
      price: Number(t.repair_cost || 0),
      created: new Date(t.created_at).toISOString(),
      hasOrder,
      suggested: !hasOrder && CUSTOM_ORDER_SUGGEST_STATUSES.includes(t.status) && !dismissed.has(t.id),
    };
  });
}

/** "Not a custom order": stop suggesting this repair (or suggest it again with undo). */
export async function dismissCustomOrderSuggestion(input = {}) {
  const id = text(input.ticketId, 60);
  if (!id) throw new Error("Which repair?");
  const ids = [...await dismissedTickets()].filter((x) => x !== id);
  if (input.undo !== true && input.undo !== "true") ids.push(id);
  const value = { ids: ids.slice(-MAX_DISMISSED) };
  await sql`
    INSERT INTO app_settings (key, value) VALUES (${DISMISSED_KEY}, ${JSON.stringify(value)}::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `;
  return { ticketId: id, dismissed: input.undo !== true && input.undo !== "true" };
}

// ---- Staff cash ------------------------------------------------------------

function rowToAdvance(row) {
  const amount = Number(row.amount);
  const returns = (row.returns || []).map((r) => ({ id: r.id, amount: Number(r.amount), at: r.at, notes: r.notes || "", voidedAt: r.voidedAt || null }));
  const returned = round2(returns.filter((r) => !r.voidedAt).reduce((s, r) => s + r.amount, 0));
  const spent = round2(row.spent);
  const outstanding = round2(amount - spent - returned);
  return {
    id: row.id,
    person: row.person || "",
    purpose: row.purpose || "",
    amount,
    givenAt: new Date(row.given_at).toISOString(),
    spent,
    returned,
    // Positive: change still to collect from them. Negative: they spent more
    // than they were given, and the shop owes them the difference.
    outstanding,
    status: Math.abs(outstanding) < 0.005 ? "settled" : "open",
    returns,
    expenses: (row.expense_list || []).map((e) => ({ id: e.id, date: e.date, vendor: e.vendor || "", category: e.category || "", amount: Number(e.amount) })),
    notes: row.notes || "",
    created: new Date(row.created_at).toISOString(),
  };
}

async function advanceRows(id = null) {
  return sql`
    SELECT a.*,
      COALESCE((SELECT SUM(e.amount) FROM expenses e WHERE e.cash_advance_id = a.id AND e.deleted_at IS NULL), 0) AS spent,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('id', e.id, 'date', e.date, 'vendor', e.vendor, 'category', e.category, 'amount', e.amount) ORDER BY e.date, e.created_at)
        FROM expenses e WHERE e.cash_advance_id = a.id AND e.deleted_at IS NULL), '[]'::jsonb) AS expense_list
    FROM cash_advances a
    WHERE a.deleted_at IS NULL AND (${id}::text IS NULL OR a.id = ${id})
    ORDER BY a.given_at DESC
  `;
}

async function requireAdvance(id) {
  const key = text(id, 120);
  if (!key) throw new Error("Which cash given to staff?");
  const [row] = await advanceRows(key);
  if (!row) throw new Error("That record of cash given isn't there any more. Refresh and try again.");
  return rowToAdvance(row);
}
export const getCashAdvance = requireAdvance;

export async function listCashAdvances() {
  const all = (await advanceRows()).map(rowToAdvance);
  const open = all.filter((a) => a.status === "open");
  // Settled ones: the last 60 days is plenty to look back on.
  const cutoff = Date.now() - 60 * 86400000;
  const advances = all.filter((a) => a.status === "open" || new Date(a.givenAt).getTime() >= cutoff);
  const people = [...new Set(all.map((a) => a.person).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return {
    advances,
    people,
    totals: {
      open: open.length,
      toCollect: round2(open.filter((a) => a.outstanding > 0).reduce((s, a) => s + a.outstanding, 0)),
      owedToStaff: round2(open.filter((a) => a.outstanding < 0).reduce((s, a) => s - a.outstanding, 0)),
    },
  };
}

export async function addCashAdvance(input = {}, { requestId = text(input.requestId, 100) || randomUUID() } = {}) {
  const id = "CA_" + requestId;
  const [existing] = await sql`SELECT id FROM cash_advances WHERE id = ${id}`;
  if (existing) return requireAdvance(id);
  const person = text(input.person, 80);
  if (!person) throw new Error("Who was the cash given to?");
  const amount = amountFrom(input.amount, "The cash given");
  const purpose = text(input.purpose, 300);
  const givenAt = timeFrom(input.givenAt);
  await sql`
    INSERT INTO cash_advances (id, person, purpose, amount, given_at, notes)
    VALUES (${id}, ${person}, ${purpose}, ${amount}, ${givenAt}, ${text(input.notes, 1000)})
    ON CONFLICT (id) DO NOTHING
  `;
  return requireAdvance(id);
}

export async function updateCashAdvance(input = {}) {
  const advance = await requireAdvance(input.id);
  const person = input.person == null ? advance.person : text(input.person, 80);
  if (!person) throw new Error("Who was the cash given to?");
  const amount = input.amount == null ? advance.amount : amountFrom(input.amount, "The cash given");
  const purpose = input.purpose == null ? advance.purpose : text(input.purpose, 300);
  const givenAt = input.givenAt == null ? advance.givenAt : timeFrom(input.givenAt);
  const notes = input.notes == null ? advance.notes : text(input.notes, 1000);
  await sql`
    UPDATE cash_advances SET person = ${person}, purpose = ${purpose}, amount = ${amount}, given_at = ${givenAt},
      notes = ${notes}, updated_at = now()
    WHERE id = ${advance.id} AND deleted_at IS NULL
  `;
  return requireAdvance(advance.id);
}

/** Removes the record. Expenses recorded from it stay, unlinked. */
export async function deleteCashAdvance(input = {}) {
  const advance = await requireAdvance(input.id);
  await sql.transaction([
    sql`UPDATE cash_advances SET deleted_at = now(), updated_at = now() WHERE id = ${advance.id}`,
    sql`UPDATE expenses SET cash_advance_id = '', updated_at = now() WHERE cash_advance_id = ${advance.id}`,
  ]);
  return advance.id;
}

/**
 * What they spent: a new expense (comes out of Cash on hand like any other),
 * or an expense already recorded (expenseId) — so a receipt someone already
 * entered under Expenses isn't counted twice.
 */
export async function addAdvanceReceipt(input = {}, { requestId = text(input.requestId, 100) || randomUUID() } = {}) {
  const advance = await requireAdvance(input.id);
  let expenseId = text(input.expenseId, 160);
  if (expenseId) {
    const expense = await getExpense(expenseId).catch(() => null);
    if (!expense) throw new Error("That expense isn't there any more.");
    if (expenseId.startsWith("BANKEXP_")) throw new Error("That expense was paid from the bank, not from this cash.");
    const [row] = await sql`SELECT cash_advance_id, custom_order_id FROM expenses WHERE id = ${expenseId}`;
    if (row.cash_advance_id && row.cash_advance_id !== advance.id) throw new Error("That expense is already on another record of cash given.");
  } else {
    const amount = amountFrom(input.amount, "The amount spent");
    const vendor = text(input.vendor, 120);
    if (!vendor) throw new Error("Where was it spent? (the shop or supplier)");
    const expense = await addExpense({
      id: "ECA_" + requestId, date: input.date ? shopDay(timeFrom(input.date)) : shopDay(),
      category: text(input.category, 40) || "Parts", vendor, amount,
      notes: [`Paid by ${advance.person} from cash given${advance.purpose ? ` (${advance.purpose})` : ""}`, text(input.notes, 500)].filter(Boolean).join(" · "),
      repairId: text(input.repairId) || undefined,
    });
    expenseId = expense.id;
  }
  await sql`UPDATE expenses SET cash_advance_id = ${advance.id}, updated_at = now() WHERE id = ${expenseId}`;
  return requireAdvance(advance.id);
}

/** Takes an expense off this record (the expense itself stays). */
export async function unlinkAdvanceReceipt(input = {}) {
  const advance = await requireAdvance(input.id);
  await sql`UPDATE expenses SET cash_advance_id = '', updated_at = now() WHERE id = ${text(input.expenseId, 160)} AND cash_advance_id = ${advance.id}`;
  return requireAdvance(advance.id);
}

/**
 * Change handed back to the drawer. A negative amount is the other way round:
 * the shop paying back someone who spent more than they were given.
 */
export async function addAdvanceReturn(input = {}) {
  const returnId = text(input.returnId, 100) || randomUUID();
  for (let attempt = 0; attempt < 4; attempt++) {
    const [row] = await sql`SELECT returns, xmin::text AS revision FROM cash_advances WHERE id = ${text(input.id, 120)} AND deleted_at IS NULL`;
    if (!row) throw new Error("That record of cash given isn't there any more. Refresh and try again.");
    const advance = await requireAdvance(input.id);
    if ((row.returns || []).some((r) => r.id === returnId)) return advance;
    const repay = input.direction === "toStaff";
    const amount = amountFrom(input.amount, repay ? "The amount paid back" : "The change returned");
    if (repay) {
      if (cents(amount) > cents(-advance.outstanding)) throw new Error(`The shop only owes ${advance.person} ${money(Math.max(0, -advance.outstanding))} on this.`);
    } else if (cents(amount) > cents(advance.outstanding)) {
      throw new Error(advance.outstanding > 0 ? `Only ${money(advance.outstanding)} is left to collect.` : "There's no change left to collect on this.");
    }
    const entry = { id: returnId, amount: repay ? -amount : amount, at: timeFrom(input.date), notes: text(input.notes, 300) };
    const updated = await sql`
      UPDATE cash_advances SET returns = returns || ${JSON.stringify([entry])}::jsonb, updated_at = now()
      WHERE id = ${advance.id} AND xmin::text = ${row.revision}
      RETURNING id
    `;
    if (updated.length) return requireAdvance(advance.id);
  }
  throw new Error("This changed on another device. Refresh and try again.");
}

export async function undoAdvanceReturn(input = {}) {
  const advance = await requireAdvance(input.id);
  const returnId = text(input.returnId, 100);
  const entry = advance.returns.find((r) => r.id === returnId);
  if (!entry) throw new Error("That return isn't there any more.");
  if (entry.voidedAt) return advance;
  await sql`
    UPDATE cash_advances SET returns = (
      SELECT COALESCE(jsonb_agg(CASE WHEN r->>'id' = ${returnId} THEN r || jsonb_build_object('voidedAt', ${new Date().toISOString()}::text) ELSE r END), '[]'::jsonb)
      FROM jsonb_array_elements(returns) r
    ), updated_at = now()
    WHERE id = ${advance.id}
  `;
  return requireAdvance(advance.id);
}

/**
 * The change won't be coming back (kept, lost, agreed as pay): record what's
 * left as an expense so Cash on hand matches the drawer again.
 */
export async function writeOffAdvance(input = {}, { requestId = text(input.requestId, 100) || randomUUID() } = {}) {
  const advance = await requireAdvance(input.id);
  if (advance.outstanding <= 0) throw new Error("There's no change left to collect on this.");
  const expense = await addExpense({
    id: "ECAW_" + requestId, date: shopDay(), category: "Other", vendor: advance.person,
    amount: advance.outstanding,
    notes: [`Change not returned from cash given${advance.purpose ? ` (${advance.purpose})` : ""}`, text(input.notes, 300)].filter(Boolean).join(" · "),
  });
  await sql`UPDATE expenses SET cash_advance_id = ${advance.id}, updated_at = now() WHERE id = ${expense.id}`;
  return requireAdvance(advance.id);
}

/** Recent cash expenses not tied to staff cash yet, to pick a receipt from. */
export async function unlinkedCashExpenses({ days = 45 } = {}) {
  const rows = await sql`
    SELECT id, date, category, vendor, amount, notes FROM expenses
    WHERE deleted_at IS NULL AND cash_advance_id = '' AND left(id, 8) <> 'BANKEXP_' AND amount > 0
      AND date >= (now() AT TIME ZONE ${SHOP_TIMEZONE})::date - ${Number(days) || 45}::int
    ORDER BY date DESC, created_at DESC LIMIT 100
  `;
  return rows.map((r) => ({
    id: r.id,
    date: typeof r.date === "string" ? r.date.slice(0, 10) : new Date(r.date).toISOString().slice(0, 10),
    category: r.category || "", vendor: r.vendor || "", amount: Number(r.amount), notes: r.notes || "",
  }));
}

// ---- Totals ------------------------------------------------------------------

/** Everything the Bank account page needs to say what can be spent. */
// Signed: cash still out with staff less what the shop owes them.
async function staffOutstanding() {
  const { advances } = await listCashAdvances();
  return round2(advances.filter((a) => a.status === "open").reduce((s, a) => s + a.outstanding, 0));
}

export async function heldMoneySummary() {
  const [orders, advances] = await Promise.all([listCustomOrders({ withMoney: false }), listCashAdvances()]);
  const open = advances.advances.filter((a) => a.status === "open");
  return {
    // Set aside for open custom orders: not to be spent.
    allocated: orders.totals.allocated,
    openOrders: orders.totals.open,
    withStaff: round2(open.reduce((s, a) => s + a.outstanding, 0)),
    toCollect: advances.totals.toCollect,
    owedToStaff: advances.totals.owedToStaff,
    openAdvances: open.length,
    // What can actually be spent, going by the last cash count.
    spend: await spendableMoney({ allocated: orders.totals.allocated, openOrders: orders.totals.open }),
  };
}

/**
 * Per shop day, how much more cash went out with staff (positive) or came
 * back to the drawer from them (negative), for the cash count: given, less
 * what they spent (already taken off Cash on hand as expenses), less change
 * returned.
 */
export async function staffCashByDay(from, to) {
  const rows = await sql`
    SELECT day, SUM(delta) AS delta FROM (
      SELECT to_char(given_at AT TIME ZONE ${SHOP_TIMEZONE}, 'YYYY-MM-DD') AS day, amount AS delta
      FROM cash_advances WHERE deleted_at IS NULL
      UNION ALL
      SELECT to_char(e.date, 'YYYY-MM-DD'), -e.amount
      FROM expenses e JOIN cash_advances a ON a.id = e.cash_advance_id AND a.deleted_at IS NULL
      WHERE e.deleted_at IS NULL AND left(e.id, 8) <> 'BANKEXP_'
      UNION ALL
      SELECT to_char((r->>'at')::timestamptz AT TIME ZONE ${SHOP_TIMEZONE}, 'YYYY-MM-DD'), -(r->>'amount')::numeric
      FROM cash_advances a, jsonb_array_elements(a.returns) r
      WHERE a.deleted_at IS NULL AND NULLIF(r->>'voidedAt', '') IS NULL
    ) moves
    WHERE day BETWEEN ${from} AND ${to}
    GROUP BY day
  `;
  return new Map(rows.map((r) => [r.day, round2(r.delta)]));
}


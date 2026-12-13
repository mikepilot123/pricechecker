// Sorin's metrics engine: deterministic calculations, no AI. Every result says
// which period it covers (business time zone), what it was compared with, how
// many records it rests on, and what it can't see (notes) — so Sorin never has
// to guess. Definitions:
//   revenue (billed)   repair_cost − refunded_total of repairs PICKED UP in the
//                      period (picked_up_at). Cancelled/no-fix are excluded.
//   invoiced           the total of every (undeleted) invoice dated in the period
//                      (its invoice date), whether or not the repair was picked up.
//   cash from repairs  repair deposits into cash/bank (bank_transactions with a
//                      "Repair #" reference) + card takings (card_payments
//                      gross), dated when the money came in.
//   direct cost        the supplier expense confirmed in Pending expenses
//                      (parts_check = 'expense'); 'none' = no direct cost;
//                      'stock' = a stock part with unknown cost; '' = unknown.
//                      Expenses linked to the repair on the Expenses tab
//                      (expenses.ticket_id) add to it and confirm it.
//   gross profit       revenue − direct cost, ONLY over repairs whose cost is
//                      known (expense / none). Never assumes unknown = zero.
//   turnaround         picked_up_at − created_at, in days.
import { sql } from "../db.js";
import { BUSINESS_TIMEZONE } from "./config.js";
import { spendableMoney } from "../held-money.js";
import { bankAccountSummary } from "../bank-transactions.js";
import { listInvoices } from "../invoices.js";
import { OPEN_STATUSES } from "../tickets.js";

const TZ = BUSINESS_TIMEZONE;
export const ACTIVE_STATUSES = [
  "Received", "Diagnosing", "Waiting for Parts", "Part to be Ordered", "Part Ordered", "In Progress",
  "To Be Dropped by Ainsley", "Being Repaired by Ainsley", "To Be Dropped by Tyrone", "Being Repaired by Tyrone",
];
export const READY_STATUSES = ["Repaired", "Checked Out - Waiting on Client"];
// Finished but still in the shop, waiting for the customer to collect.
const AWAITING_COLLECTION = [...READY_STATUSES, "No Fix - Client to Collect"];
const PARTS_STATUSES = ["Waiting for Parts", "Part to be Ordered", "Part Ordered"];
const MIN_SAMPLE = 5;

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round1 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10) / 10);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

// ---- Periods ----------------------------------------------------------------
function todayLocal() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
const isDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z"));
function addDays(ymd, days) {
  const d = new Date(ymd + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function daysBetween(from, to) {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000) + 1;
}

/**
 * Normalises a period. Defaults to this month to date. `to` is inclusive.
 * The comparison is the same number of days immediately before — never a
 * half month against a whole one.
 */
export function resolvePeriod({ from, to } = {}) {
  const today = todayLocal();
  const end = isDate(to) && to <= today ? to : today;
  const start = isDate(from) && from <= end ? from : end.slice(0, 8) + "01";
  const length = daysBetween(start, end);
  const prevEnd = addDays(start, -1);
  const prevStart = addDays(prevEnd, -(length - 1));
  return {
    from: start, to: end, days: length, timezone: TZ,
    comparison: { from: prevStart, to: prevEnd, days: length },
    label: `${start} to ${end} (${length} day${length === 1 ? "" : "s"})`,
  };
}

async function repairFigures(from, to) {
  const s = from;
  const e = addDays(to, 1);
  const [row] = await sql`
    SELECT
      COUNT(*) FILTER (WHERE created_at >= ((${s}::date)::timestamp AT TIME ZONE ${TZ}) AND created_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})) AS received,
      COUNT(*) FILTER (WHERE status = 'Picked Up' AND picked_up_at >= ((${s}::date)::timestamp AT TIME ZONE ${TZ}) AND picked_up_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})) AS completed,
      COALESCE(SUM(COALESCE(repair_cost, 0) - COALESCE(refunded_total, 0)) FILTER (WHERE status = 'Picked Up' AND picked_up_at >= ((${s}::date)::timestamp AT TIME ZONE ${TZ}) AND picked_up_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})), 0) AS revenue,
      COALESCE(SUM(COALESCE(refunded_total, 0)) FILTER (WHERE status = 'Picked Up' AND picked_up_at >= ((${s}::date)::timestamp AT TIME ZONE ${TZ}) AND picked_up_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})), 0) AS refunds,
      COUNT(*) FILTER (WHERE status = 'Cancelled' AND updated_at >= ((${s}::date)::timestamp AT TIME ZONE ${TZ}) AND updated_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})) AS cancelled,
      COUNT(*) FILTER (WHERE status ILIKE 'No Fix%' AND updated_at >= ((${s}::date)::timestamp AT TIME ZONE ${TZ}) AND updated_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})) AS no_fix,
      COUNT(*) FILTER (WHERE warranty_of <> '' AND created_at >= ((${s}::date)::timestamp AT TIME ZONE ${TZ}) AND created_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})) AS warranty_claims,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (picked_up_at - created_at)) / 86400)
        FILTER (WHERE status = 'Picked Up' AND picked_up_at >= ((${s}::date)::timestamp AT TIME ZONE ${TZ}) AND picked_up_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})) AS median_turnaround_days,
      COUNT(*) FILTER (WHERE status = 'Picked Up' AND picked_up_at >= ((${s}::date)::timestamp AT TIME ZONE ${TZ}) AND picked_up_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})
        AND parts_check = '' AND COALESCE(inventory_item_key, '') = '' AND NOT EXISTS (SELECT 1 FROM expenses l WHERE l.ticket_id = tickets.id AND l.deleted_at IS NULL)) AS unconfirmed_costs
    FROM tickets WHERE deleted_at IS NULL
  `;
  return {
    received: Number(row.received),
    completed: Number(row.completed),
    revenue: money(row.revenue),
    refunds: money(row.refunds),
    cancelled: Number(row.cancelled),
    noFix: Number(row.no_fix),
    warrantyClaims: Number(row.warranty_claims),
    medianTurnaroundDays: round1(row.median_turnaround_days),
    averageRevenuePerRepair: Number(row.completed) ? money(Number(row.revenue) / Number(row.completed)) : null,
    completedWithUnknownCost: Number(row.unconfirmed_costs),
  };
}

/** Sales invoiced in each period: invoices dated inside it, summed by their totals. */
async function invoiceFigures(periods) {
  const all = await listInvoices();
  return periods.map(({ from, to }) => {
    const inPeriod = all.filter((i) => i.invoiceDate >= from && i.invoiceDate <= to);
    return {
      count: inPeriod.length,
      total: money(inPeriod.reduce((sum, i) => sum + (Number(i.total) || 0), 0)),
      paid: money(inPeriod.reduce((sum, i) => sum + (Number(i.paymentMade) || 0), 0)),
      outstanding: money(inPeriod.reduce((sum, i) => sum + (Number(i.balanceDue) || 0), 0)),
    };
  });
}

async function cashFigures(from, to) {
  const e = addDays(to, 1);
  const [deposits] = await sql`
    SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS n FROM bank_transactions
    WHERE deleted_at IS NULL AND kind = 'deposit' AND reference LIKE 'Repair #%'
      AND occurred_at >= ((${from}::date)::timestamp AT TIME ZONE ${TZ}) AND occurred_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})
  `;
  const [cards] = await sql`
    SELECT COALESCE(SUM(gross), 0) AS gross, COALESCE(SUM(fee), 0) AS fees, COUNT(*) AS n FROM card_payments
    WHERE voided_at IS NULL
      AND taken_at >= ((${from}::date)::timestamp AT TIME ZONE ${TZ}) AND taken_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})
  `;
  return {
    cashAndTransfers: money(deposits.total),
    cardTakings: money(cards.gross),
    cardFees: money(cards.fees),
    totalCollected: money(Number(deposits.total) + Number(cards.gross)),
    transactions: Number(deposits.n) + Number(cards.n),
  };
}

async function expenseTotal(from, to) {
  const [row] = await sql`
    SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS n FROM expenses
    WHERE deleted_at IS NULL AND date >= ${from}::date AND date <= ${to}::date
  `;
  return { total: money(row.total), count: Number(row.n) };
}

function change(current, previous) {
  if (current == null || previous == null) return null;
  return { absolute: money(current - previous), percent: previous ? pct(current - previous, Math.abs(previous)) : null };
}

/** Period overview: volumes, revenue, cash, expenses, turnaround — vs the equal prior period. */
export async function businessSummary({ from, to, includeMoney = true } = {}) {
  const period = resolvePeriod({ from, to });
  const [cur, prev] = await Promise.all([
    repairFigures(period.from, period.to),
    repairFigures(period.comparison.from, period.comparison.to),
  ]);
  const result = { period, repairs: { current: cur, previous: prev } };
  const notes = [];
  if (includeMoney) {
    const [[invCur, invPrev], [cashCur, cashPrev, expCur, expPrev]] = await Promise.all([
      invoiceFigures([period, period.comparison]),
      Promise.all([
      cashFigures(period.from, period.to), cashFigures(period.comparison.from, period.comparison.to),
      expenseTotal(period.from, period.to), expenseTotal(period.comparison.from, period.comparison.to),
      ]),
    ]);
    result.invoiced = { current: invCur, previous: invPrev };
    result.cash = { current: cashCur, previous: cashPrev };
    result.expenses = { current: expCur, previous: expPrev };
    result.changes = {
      revenue: change(cur.revenue, prev.revenue),
      invoiced: change(invCur.total, invPrev.total),
      completed: change(cur.completed, prev.completed),
      cashCollected: change(cashCur.totalCollected, cashPrev.totalCollected),
      expenses: change(expCur.total, expPrev.total),
    };
    if (cur.completedWithUnknownCost) {
      notes.push(`${cur.completedWithUnknownCost} of ${cur.completed} repairs picked up in this period have no confirmed direct cost (Pending expenses) — profit can't be calculated for them.`);
    }
    notes.push("'invoiced' is the total of all invoices dated in the period (sales billed, whether or not the repair has been picked up); 'repairs.revenue' only counts repairs picked up in the period at the repair's recorded price. For \"sales\" or \"revenue\" from invoices, use 'invoiced'.");
    notes.push("Refunds are counted against the repair's pickup period (refund dates aren't stored separately).");
  } else {
    for (const k of ["revenue", "refunds", "averageRevenuePerRepair"]) { delete cur[k]; delete prev[k]; }
  }
  if (cur.completed < MIN_SAMPLE) notes.push(`Only ${cur.completed} repairs were completed in this period — too few for reliable trends.`);
  result.notes = notes;
  return result;
}

const LISTED_OPEN_REPAIRS = 100;

/**
 * The open repairs — exactly what the Repairs tab lists under Existing repairs
 * (every status but Picked Up, No Fix and No Fix - Client Collected): by
 * status, oldest, overdue, waiting on parts, waiting for collection.
 */
export async function workInProgress({ includeMoney = false, detailLimit = 15, asOfDay = todayLocal() } = {}) {
  const rows = await sql`
    SELECT id, customer_name, device, status, technician, created_at, updated_at, repair_due_date,
      waiting_for_parts_since, repair_cost, amount_paid
    FROM tickets
    WHERE deleted_at IS NULL AND status = ANY(${OPEN_STATUSES})
    ORDER BY created_at ASC
    LIMIT 1000
  `;
  const now = Date.now();
  const today = asOfDay;
  const days = (t) => Math.floor((now - new Date(t).getTime()) / 86400000);
  const item = (r) => ({
    id: r.id, customer: r.customer_name, device: r.device, status: r.status, technician: r.technician || "Unassigned",
    daysOpen: days(r.created_at), daysSinceLastChange: days(r.updated_at),
    dueDate: r.repair_due_date ? new Date(r.repair_due_date).toISOString().slice(0, 10) : null,
    ...(includeMoney ? { price: money(r.repair_cost), paid: money(r.amount_paid) } : {}),
  });
  const byStatus = {};
  for (const r of rows) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
  const active = rows.filter((r) => ACTIVE_STATUSES.includes(r.status));
  const ready = rows.filter((r) => AWAITING_COLLECTION.includes(r.status));
  const cancelled = rows.filter((r) => r.status === "Cancelled");
  return {
    asOf: new Date().toISOString(),
    timezone: TZ,
    scope: "Open repairs: exactly the Repairs tab's Existing repairs list. Picked Up, No Fix and No Fix - Client Collected repairs are on Completed Repairs and are never included here.",
    totals: { openOnRepairsTab: rows.length, inProgress: active.length, readyForCollection: ready.length, cancelledStillListed: cancelled.length },
    byStatus,
    // Every open repair, grouped by status — the list behind the counts, so a
    // "list them by status" answer never has to be filled in from the numbers.
    repairsByStatus: (() => {
      const groups = {};
      // One short line each ("number — customer — device") keeps a busy shop's list within the result size.
      for (const r of rows.slice(0, LISTED_OPEN_REPAIRS)) (groups[r.status] ||= []).push(`${r.id} — ${String(r.customer_name || "No name").slice(0, 40)} — ${String(r.device || "No device").slice(0, 40)}`);
      return groups;
    })(),
    repairsListed: Math.min(rows.length, LISTED_OPEN_REPAIRS),
    repairsNotListed: Math.max(0, rows.length - LISTED_OPEN_REPAIRS),
    oldestInProgress: active.slice(0, 12).map(item),
    overdue: active.filter((r) => r.repair_due_date && new Date(r.repair_due_date).toISOString().slice(0, 10) < today).slice(0, detailLimit).map(item),
    waitingOnParts: active.filter((r) => PARTS_STATUSES.includes(r.status))
      .map((r) => ({ ...item(r), daysWaitingOnParts: r.waiting_for_parts_since ? days(r.waiting_for_parts_since) : null }))
      .sort((a, b) => (b.daysWaitingOnParts || 0) - (a.daysWaitingOnParts || 0)).slice(0, detailLimit),
    readyNotCollected: ready.map(item).sort((a, b) => b.daysSinceLastChange - a.daysSinceLastChange).slice(0, detailLimit),
    notes: [
      "'daysSinceLastChange' counts from the repair's last update of any kind, not only status changes.",
      "repairsByStatus is the complete list of open repairs, oldest first (unless repairsNotListed is above 0 — then use search_repairs with stage 'open' and a status for the rest). Name only repairs that appear in a tool result.",
      "readyForCollection counts Repaired, Checked Out - Waiting on Client and No Fix - Client to Collect: finished, waiting for the customer.",
      "Cancelled repairs stay on the Repairs tab until removed; mention them apart from the active work.",
    ],
  };
}

/** Money customers still owe on repairs. */
export async function outstandingBalances({ detailLimit = 12, includeTechnician = false } = {}) {
  const rows = await sql`
    SELECT id, technician, customer_name, phone, device, status, repair_cost, amount_paid, refunded_total, created_at, picked_up_at, updated_at
    FROM tickets
    WHERE deleted_at IS NULL AND status <> 'Cancelled'
      AND COALESCE(repair_cost, 0) - COALESCE(amount_paid, 0) > 0.009
    ORDER BY created_at ASC
    LIMIT 2000
  `;
  const now = Date.now();
  const group = { collectedButOwing: [], readyAndOwing: [], inProgressBalance: [] };
  for (const r of rows) {
    const due = money(Number(r.repair_cost) - Number(r.amount_paid));
    const entry = { id: r.id, customer: r.customer_name, device: r.device, status: r.status, owed: due, ...(includeTechnician ? { technician: r.technician } : {}),
      daysSince: Math.floor((now - new Date(r.picked_up_at || r.updated_at).getTime()) / 86400000) };
    if (r.status === "Picked Up" || r.status === "No Fix - Client Collected") group.collectedButOwing.push(entry);
    else if (READY_STATUSES.includes(r.status)) group.readyAndOwing.push(entry);
    else group.inProgressBalance.push(entry);
  }
  const summarise = (list) => ({
    count: list.length,
    total: money(list.reduce((s, x) => s + x.owed, 0)),
    largest: [...list].sort((a, b) => b.owed - a.owed).slice(0, detailLimit),
  });
  return {
    asOf: new Date().toISOString(),
    collectedButOwing: summarise(group.collectedButOwing),
    readyAndOwing: summarise(group.readyAndOwing),
    inProgressBalance: summarise(group.inProgressBalance),
    notes: [
      "Owed = repair price − amount paid as recorded on the repair.",
      "In-progress balances are normally collected at pickup and aren't overdue.",
    ],
  };
}

/** Expenses by category and supplier, vs the equal prior period. */
export async function expenseBreakdown({ from, to } = {}) {
  const period = resolvePeriod({ from, to });
  const load = (a, b) => sql`
    SELECT category, vendor, amount FROM expenses
    WHERE deleted_at IS NULL AND date >= ${a}::date AND date <= ${b}::date
  `;
  const [cur, prev] = await Promise.all([load(period.from, period.to), load(period.comparison.from, period.comparison.to)]);
  const sumBy = (rows, key) => {
    const map = new Map();
    for (const r of rows) {
      const k = (r[key] || "").trim() || "(none)";
      const g = map.get(k) || { name: k, total: 0, count: 0 };
      g.total += Number(r.amount) || 0;
      g.count += 1;
      map.set(k, g);
    }
    return [...map.values()].map((g) => ({ ...g, total: money(g.total) })).sort((a, b) => b.total - a.total);
  };
  const prevByCategory = new Map(sumBy(prev, "category").map((g) => [g.name, g.total]));
  return {
    period,
    total: money(cur.reduce((s, r) => s + Number(r.amount), 0)),
    previousTotal: money(prev.reduce((s, r) => s + Number(r.amount), 0)),
    count: cur.length,
    byCategory: sumBy(cur, "category").map((g) => ({ ...g, previous: prevByCategory.get(g.name) || 0 })),
    topSuppliers: sumBy(cur, "vendor").slice(0, 12),
    notes: ["Includes every recorded expense; withdrawals entered on the Bank account page appear as 'Bank withdrawal' / 'Cash withdrawal'."],
  };
}

/** Cash on hand + bank, and how many months of average spending that covers. */
export async function cashPosition() {
  const [summary, position] = await Promise.all([bankAccountSummary({through:todayLocal()}),spendableMoney()]);
  const today = todayLocal();
  const firstOfMonth = today.slice(0, 8) + "01";
  const threeMonthsAgo = (() => {
    const d = new Date(firstOfMonth + "T00:00:00Z");
    d.setUTCMonth(d.getUTCMonth() - 3);
    return d.toISOString().slice(0, 10);
  })();
  const [row] = await sql`
    SELECT COALESCE(SUM(amount), 0) AS total FROM expenses
    WHERE deleted_at IS NULL AND date >= ${threeMonthsAgo}::date AND date < ${firstOfMonth}::date
  `;
  const monthlyExpenses = money(Number(row.total) / 3);
  const available = position.canSpend;
  return {
    asOf: new Date().toISOString(),
    bankBalance: money(summary.balance),
    cashOnHand: position.inDrawer, protectedDeposits:position.allocated, drawerSource:position.source,
    available,
    bankThisMonth: { deposits: money(summary.depositsThisMonth), withdrawals: money(summary.withdrawalsThisMonth) },
    cashThisMonth: { deposits: money(summary.cash.depositsThisMonth), withdrawals: money(summary.cash.withdrawalsThisMonth) },
    averageMonthlyExpensesLast3Months: monthlyExpenses,
    monthsOfExpensesCovered: monthlyExpenses > 0 ? Math.round((available / monthlyExpenses) * 10) / 10 : null,
    expenseWindow: { from: threeMonthsAgo, to: addDays(firstOfMonth, -1) },
    notes: [
      "Available funds use the drawer plus bank after protected custom-order deposits.",
      "Card takings not yet paid out aren't in either balance.",
    ],
  };
}

const firstIssue = (issues) => String(issues || "").split(/[,;]/)[0].replace(/^Other:\s*/i, "").trim() || "(no issue recorded)";
const brandOf = (device) => (String(device || "").trim().split(/\s+/)[0] || "(unknown)").replace(/^iphone$/i, "iPhone");

/**
 * Gross profit on repairs picked up in the period, using only repairs whose
 * direct cost is known. Grouped by repair type or brand.
 */
export async function repairProfitability({ from, to, groupBy = "repairType" } = {}) {
  const period = resolvePeriod({ from, to });
  const e = addDays(period.to, 1);
  const rows = await sql`
    SELECT t.id, t.device, t.issues, t.repair_cost, t.refunded_total, t.parts_check, t.inventory_item_key,
      x.amount AS expense_amount, x.vendor AS expense_vendor,
      (SELECT COALESCE(SUM(l.amount), 0) FROM expenses l
        WHERE l.ticket_id = t.id AND l.deleted_at IS NULL AND l.id <> t.parts_check_expense_id) AS linked_amount,
      (SELECT COUNT(*) FROM expenses l
        WHERE l.ticket_id = t.id AND l.deleted_at IS NULL AND l.id <> t.parts_check_expense_id) AS linked_count
    FROM tickets t
    LEFT JOIN expenses x ON x.id = NULLIF(t.parts_check_expense_id, '') AND x.deleted_at IS NULL
    WHERE t.deleted_at IS NULL AND t.status = 'Picked Up'
      AND t.picked_up_at >= ((${period.from}::date)::timestamp AT TIME ZONE ${TZ})
      AND t.picked_up_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})
    LIMIT 5000
  `;
  const keyOf = groupBy === "brand" ? (r) => brandOf(r.device) : (r) => firstIssue(r.issues);
  const groups = new Map();
  const totals = { repairs: 0, revenue: 0, costKnownRepairs: 0, costKnownRevenue: 0, directCost: 0, stockPartRepairs: 0, unknownCostRepairs: 0 };
  for (const r of rows) {
    const revenue = (Number(r.repair_cost) || 0) - (Number(r.refunded_total) || 0);
    // Expenses linked to the repair on the Expenses tab count as its direct
    // cost too, and confirm it unless the repair used a part from stock.
    const linked = Number(r.linked_amount) || 0;
    const kind = r.parts_check === "expense" && r.expense_amount != null ? "expense"
      : (r.parts_check === "stock" || r.inventory_item_key) ? "stock"
      : Number(r.linked_count) > 0 ? "expense"
      : r.parts_check === "none" ? "none" : "unknown";
    const key = keyOf(r);
    const g = groups.get(key) || { group: key, repairs: 0, revenue: 0, costKnownRepairs: 0, costKnownRevenue: 0, directCost: 0, stockPartRepairs: 0, unknownCostRepairs: 0 };
    for (const target of [g, totals]) {
      target.repairs += 1;
      target.revenue += revenue;
      if (kind === "expense" || kind === "none") {
        target.costKnownRepairs += 1;
        target.costKnownRevenue += revenue;
        target.directCost += (kind === "expense" ? Number(r.expense_amount || 0) : 0) + linked;
      } else if (kind === "stock") target.stockPartRepairs += 1;
      else target.unknownCostRepairs += 1;
    }
    groups.set(key, g);
  }
  const finish = (g) => {
    const grossProfit = g.costKnownRevenue - g.directCost;
    return {
      ...g,
      revenue: money(g.revenue),
      costKnownRevenue: money(g.costKnownRevenue),
      directCost: money(g.directCost),
      grossProfitOnKnownCost: money(grossProfit),
      grossMarginPercent: g.costKnownRevenue > 0 ? pct(grossProfit, g.costKnownRevenue) : null,
      averageProfitPerKnownRepair: g.costKnownRepairs ? money(grossProfit / g.costKnownRepairs) : null,
      reliable: g.costKnownRepairs >= MIN_SAMPLE,
    };
  };
  const list = [...groups.values()].map(finish).sort((a, b) => b.revenue - a.revenue);
  return {
    period,
    groupedBy: groupBy === "brand" ? "device brand (first word of the device name)" : "repair type (first issue on the repair)",
    totals: finish(totals),
    groups: list.slice(0, 25),
    otherGroups: Math.max(0, list.length - 25),
    notes: [
      "Gross profit is calculated only over repairs whose direct cost is confirmed (supplier expense, expenses linked to the repair, or nothing spent).",
      "Repairs using a stock part have no recorded part cost, and unconfirmed repairs have no cost yet — neither is assumed to be zero.",
      `Groups with fewer than ${MIN_SAMPLE} cost-confirmed repairs are marked unreliable.`,
    ],
  };
}

/** Workload and turnaround per technician. */
export async function technicianWorkload({ from, to } = {}) {
  const period = resolvePeriod({ from, to });
  const e = addDays(period.to, 1);
  const rows = await sql`
    SELECT COALESCE(NULLIF(technician, ''), 'Unassigned') AS technician,
      COUNT(*) FILTER (WHERE status = ANY(${ACTIVE_STATUSES})) AS in_progress,
      COUNT(*) FILTER (WHERE status = 'Picked Up' AND picked_up_at >= ((${period.from}::date)::timestamp AT TIME ZONE ${TZ}) AND picked_up_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})) AS completed,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (picked_up_at - created_at)) / 86400)
        FILTER (WHERE status = 'Picked Up' AND picked_up_at >= ((${period.from}::date)::timestamp AT TIME ZONE ${TZ}) AND picked_up_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})) AS median_days
    FROM tickets WHERE deleted_at IS NULL
    GROUP BY 1 ORDER BY 2 DESC
  `;
  return {
    period,
    technicians: rows.map((r) => ({ technician: r.technician, inProgress: Number(r.in_progress), completed: Number(r.completed), medianTurnaroundDays: round1(r.median_days) }))
      .filter((t) => t.inProgress || t.completed),
    notes: [
      "Turnaround is elapsed time from check-in to pickup — it includes waiting for parts, outsourcing and customer pickup, not only repair time.",
      "Repair complexity differs between technicians' work; don't compare counts alone.",
    ],
  };
}

/** Parts orders by supplier: spend, units and delivery time. */
export async function partsOrdersSummary({ from, to } = {}) {
  const period = resolvePeriod({ from, to });
  const e = addDays(period.to, 1);
  const rows = await sql`
    SELECT COALESCE(NULLIF(vendor, ''), '(no supplier)') AS vendor,
      COUNT(*) AS lines, COALESCE(SUM(quantity), 0) AS units, COALESCE(SUM(quantity * unit_cost), 0) AS spend,
      COUNT(*) FILTER (WHERE arrived_at IS NULL) AS not_arrived,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (arrived_at - ordered_at)) / 86400) FILTER (WHERE arrived_at IS NOT NULL) AS median_days
    FROM parts_orders
    WHERE deleted_at IS NULL
      AND ordered_at >= ((${period.from}::date)::timestamp AT TIME ZONE ${TZ}) AND ordered_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})
    GROUP BY 1 ORDER BY 4 DESC
  `;
  return {
    period,
    suppliers: rows.map((r) => ({ vendor: r.vendor, orderLines: Number(r.lines), units: Number(r.units), spend: money(r.spend), notArrived: Number(r.not_arrived), medianDeliveryDays: round1(r.median_days) })),
    notes: ["Spend = quantity × unit cost as entered; shipping, customs and exchange-rate costs aren't recorded separately."],
  };
}

/** Lead pipeline: by status and source, follow-ups overdue. */
export async function leadsSummary({ includeMoney = false } = {}) {
  const rows = await sql`
    SELECT id, customer_name, device, issue, quoted_amount, source, status, follow_up_date, created_at, updated_at
    FROM leads WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 2000
  `;
  const today = todayLocal();
  const count = (key) => {
    const map = {};
    for (const r of rows) { const k = r[key] || "(none)"; map[k] = (map[k] || 0) + 1; }
    return map;
  };
  const closed = /^(won|lost|converted|closed|booked)/i;
  const overdue = rows.filter((r) => r.follow_up_date && new Date(r.follow_up_date).toISOString().slice(0, 10) < today && !closed.test(r.status || ""));
  return {
    asOf: new Date().toISOString(),
    total: rows.length,
    byStatus: count("status"),
    bySource: count("source"),
    followUpsOverdue: overdue.slice(0, 15).map((r) => ({
      id: r.id, customer: r.customer_name, device: r.device, issue: r.issue, status: r.status,
      followUpDate: new Date(r.follow_up_date).toISOString().slice(0, 10),
      ...(includeMoney && r.quoted_amount != null ? { quoted: money(r.quoted_amount) } : {}),
    })),
    followUpsOverdueCount: overdue.length,
    notes: ["Leads aren't linked to the repair they became, so conversion to repairs can't be measured exactly yet."],
  };
}

/** Records whose gaps limit the analysis. */
export async function dataQuality({ from, to } = {}) {
  const period = resolvePeriod({ from, to });
  const e = addDays(period.to, 1);
  const [t] = await sql`
    SELECT
      COUNT(*) FILTER (WHERE status = 'Picked Up' AND parts_check = '' AND COALESCE(inventory_item_key, '') = '' AND NOT EXISTS (SELECT 1 FROM expenses l WHERE l.ticket_id = tickets.id AND l.deleted_at IS NULL)) AS no_cost_confirmed,
      COUNT(*) FILTER (WHERE status = 'Picked Up' AND COALESCE(repair_cost, 0) = 0) AS picked_up_no_price,
      COUNT(*) FILTER (WHERE status = ANY(${ACTIVE_STATUSES}) AND COALESCE(technician, '') = '') AS active_unassigned,
      COUNT(*) FILTER (WHERE status = 'Picked Up' AND picked_up_at IS NULL) AS no_pickup_date
    FROM tickets
    WHERE deleted_at IS NULL AND created_at >= ((${period.from}::date)::timestamp AT TIME ZONE ${TZ}) AND created_at < ((${e}::date)::timestamp AT TIME ZONE ${TZ})
  `;
  const [l] = await sql`SELECT COUNT(*) FILTER (WHERE COALESCE(source, '') = '') AS no_source, COUNT(*) AS total FROM leads WHERE deleted_at IS NULL`;
  return {
    period,
    repairs: {
      pickedUpWithoutConfirmedCost: Number(t.no_cost_confirmed),
      pickedUpWithoutPrice: Number(t.picked_up_no_price),
      activeWithoutTechnician: Number(t.active_unassigned),
      pickedUpWithoutPickupDate: Number(t.no_pickup_date),
    },
    leads: { withoutSource: Number(l.no_source), total: Number(l.total) },
    notRecordedAtAll: [
      "repair labour time", "reasons quotes are rejected or repairs cancelled", "warranty claim reasons",
      "shipping/customs/exchange-rate part costs", "which lead became which repair",
    ],
  };
}

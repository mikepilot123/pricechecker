// Read-only business summaries for the MCP connector: the numbers an owner
// asks an assistant about (sales, repair mix, turnaround, what's owed, where
// money goes). Focused SELECTs rather than the app's list functions, which load
// each repair's full history one query at a time. Nothing here writes, and the
// connector runs every request inside runReadOnly() regardless.
import { sql } from "../lib/db.js";
import { FINAL_TICKET_STATUSES } from "../lib/invoice-merge.js";
import { listInvoices } from "../lib/invoices.js";
import { bankAccountSummary } from "../lib/bank-transactions.js";
import { currency, maskPhone, money } from "./format.js";

export const SHOP_TIME_ZONE = "America/Port_of_Spain";
const TZ = SHOP_TIME_ZONE;
const NO_FIX = ["No Fix", "No Fix - Client to Collect", "No Fix - Client Collected"];
const NOT_BILLABLE = ["Cancelled", ...NO_FIX];
const WAITING_ON_CLIENT = ["Repaired", "Checked Out - Waiting on Client"];

const num = (v) => (v == null || v === "" ? 0 : Number(v) || 0);
const round2 = (v) => Math.round(num(v) * 100) / 100;
const iso = (v) => (v ? new Date(v).toISOString() : null);
const daysBetween = (a, b) => (new Date(b) - new Date(a)) / 86400000;

export function shopToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: TZ });
}

function addDays(date, days) {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function monthKey(date) {
  return date.slice(0, 7);
}

function previousMonthKey(key) {
  const [y, m] = key.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** { from, to } shop-local dates (inclusive) from from/to or the last `days` days. */
export function period({ from, to, days } = {}, defaultDays = 30) {
  if (from && !DATE_RE.test(from)) throw new Error("from must be YYYY-MM-DD");
  if (to && !DATE_RE.test(to)) throw new Error("to must be YYYY-MM-DD");
  const end = to || shopToday();
  const span = Math.min(Math.max(Math.trunc(Number(days) || defaultDays), 1), 3660);
  const start = from || addDays(end, -(span - 1));
  if (start > end) throw new Error("from must be on or before to");
  return { from: start, to: end };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

// Rough repair categories from the free-text issue, for spotting what sells.
const ISSUE_CATEGORIES = [
  ["Screen / display", /screen|display|lcd|oled|glass(?!.*back)|touch|digiti[sz]er|crack/i],
  ["Battery", /batter/i],
  ["Charging port", /charg|port|usb|lightning/i],
  ["Back glass / housing", /back ?glass|back cover|housing|frame|back panel/i],
  ["Camera", /camera|lens/i],
  ["Water damage", /water|liquid|wet/i],
  ["Speaker / mic / audio", /speaker|mic|audio|earpiece|sound/i],
  ["Buttons", /button|power key|volume/i],
  ["Software / data", /software|update|restore|data|virus|password|lock|icloud|frp|reset/i],
  ["No power / board", /no power|dead|board|won'?t turn|not turning|boot/i],
  ["Diagnostic", /diagnos|check/i],
];

export function issueCategory(issue) {
  const text = String(issue || "");
  for (const [name, re] of ISSUE_CATEGORIES) if (re.test(text)) return name;
  return "Other";
}

function deviceBrand(device) {
  const d = String(device || "").trim().toLowerCase();
  if (!d) return "Unknown";
  if (/iphone|ipad|macbook|imac|apple|airpod|watch/.test(d)) return "Apple";
  if (/samsung|galaxy|^a\d|^s\d|note/.test(d)) return "Samsung";
  if (/pixel|google/.test(d)) return "Google";
  const first = d.split(/\s+/)[0];
  return first.charAt(0).toUpperCase() + first.slice(1);
}

function tally(rows, keyFn, valueFn = () => 0) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row) || "Unknown";
    const entry = map.get(key) || { name: key, count: 0, value: 0 };
    entry.count += 1;
    entry.value += valueFn(row);
    map.set(key, entry);
  }
  return [...map.values()]
    .map((e) => ({ name: e.name, count: e.count, revenue: round2(e.value) }))
    .sort((a, b) => b.count - a.count || b.revenue - a.revenue);
}

function ticketBalance(row) {
  return round2(Math.max(num(row.repair_cost) - num(row.amount_paid), 0));
}

/** A repair as the connector shows it: no email, phone masked. */
export function repairFromRow(row) {
  return {
    id: row.id,
    created: iso(row.created_at),
    updated: iso(row.updated_at),
    status: row.status || "",
    device: row.device || "",
    issues: row.issues || "",
    issueCategory: issueCategory(row.issues),
    customerName: row.customer_name || "",
    phone: maskPhone(row.phone),
    technician: row.technician || "",
    repairCost: row.repair_cost == null ? null : money(row.repair_cost),
    amountPaid: row.amount_paid == null ? null : money(row.amount_paid),
    balanceDue: row.repair_cost == null ? null : ticketBalance(row),
    refunded: money(row.refunded_total) || 0,
    paymentMethod: row.payment_method || "",
    repairDueDate: row.repair_due_date ? String(row.repair_due_date instanceof Date ? row.repair_due_date.toISOString() : row.repair_due_date).slice(0, 10) : "",
    pickedUpAt: iso(row.picked_up_at),
    warrantyOf: row.warranty_of || "",
    notes: String(row.notes || "").slice(0, 400),
    currency: currency(),
  };
}

// ---- Overview ------------------------------------------------------------------

export async function businessOverview() {
  const today = shopToday();
  const thisMonth = monthKey(today);
  const lastMonth = previousMonthKey(thisMonth);
  const weekAhead = addDays(today, 7);

  const [open, logged, sales, expenses, incoming, waiting, appointments, leads, reminders, invoices, bank] = await Promise.all([
    sql`
      SELECT status, count(*)::int AS n,
        COALESCE(sum(repair_cost), 0) AS value,
        min(created_at) AS oldest,
        count(*) FILTER (WHERE created_at < now() - interval '7 days')::int AS older_than_week
      FROM tickets
      WHERE deleted_at IS NULL AND NOT (status = ANY(${FINAL_TICKET_STATUSES}))
      GROUP BY status ORDER BY n DESC`,
    sql`
      SELECT to_char(created_at AT TIME ZONE ${TZ}, 'YYYY-MM') AS m, count(*)::int AS n
      FROM tickets
      WHERE NOT sales_reversed AND created_at >= now() - interval '70 days'
      GROUP BY 1`,
    sql`SELECT month_key, total_sales, ticket_count FROM monthly_sales WHERE month_key = ANY(${[thisMonth, lastMonth]})`,
    sql`
      SELECT to_char(date, 'YYYY-MM') AS m, COALESCE(sum(amount), 0) AS total, count(*)::int AS n
      FROM expenses WHERE deleted_at IS NULL AND to_char(date, 'YYYY-MM') = ANY(${[thisMonth, lastMonth]})
      GROUP BY 1`,
    sql`
      SELECT count(*)::int AS n, COALESCE(sum(quantity * unit_cost), 0) AS value
      FROM parts_orders
      WHERE deleted_at IS NULL AND status <> 'arrived' AND status <> 'cancelled' AND inventory_stock_state <> 'stocked'`,
    sql`
      SELECT count(*)::int AS n,
        COALESCE(sum(GREATEST(COALESCE(repair_cost, 0) - COALESCE(amount_paid, 0), 0)), 0) AS balance
      FROM tickets WHERE deleted_at IS NULL AND status = ANY(${WAITING_ON_CLIENT})`,
    sql`
      SELECT count(*)::int AS n FROM appointments
      WHERE deleted_at IS NULL AND status = 'scheduled' AND date BETWEEN ${today}::date AND ${weekAhead}::date`,
    sql`SELECT status, count(*)::int AS n FROM leads WHERE deleted_at IS NULL GROUP BY status`,
    sql`
      SELECT count(*) FILTER (WHERE NOT done)::int AS open,
        count(*) FILTER (WHERE NOT done AND due_at < now())::int AS overdue
      FROM reminders WHERE deleted_at IS NULL`,
    listInvoices(),
    bankAccountSummary().catch(() => null),
  ]);

  const loggedBy = Object.fromEntries(logged.map((r) => [r.m, r.n]));
  const salesBy = Object.fromEntries(sales.map((r) => [r.month_key, r]));
  const expensesBy = Object.fromEntries(expenses.map((r) => [r.m, r]));
  const monthSummary = (key) => ({
    month: key,
    sales: round2(salesBy[key]?.total_sales),
    completedRepairs: num(salesBy[key]?.ticket_count),
    repairsLogged: num(loggedBy[key]),
    expenses: round2(expensesBy[key]?.total),
  });
  const unpaid = invoices.filter((inv) => num(inv.balanceDue) > 0.005);
  const openLeads = leads.filter((r) => !["Won", "Lost"].includes(r.status));

  return {
    today,
    timeZone: TZ,
    currency: currency(),
    thisMonth: monthSummary(thisMonth),
    lastMonth: monthSummary(lastMonth),
    openRepairs: {
      total: open.reduce((s, r) => s + r.n, 0),
      quotedValue: round2(open.reduce((s, r) => s + num(r.value), 0)),
      olderThan7Days: open.reduce((s, r) => s + r.older_than_week, 0),
      byStatus: open.map((r) => ({ status: r.status, count: r.n, quotedValue: round2(r.value), oldestLogged: iso(r.oldest) })),
    },
    waitingOnClient: { repairs: num(waiting[0]?.n), balanceToCollect: round2(waiting[0]?.balance) },
    unpaidInvoices: { count: unpaid.length, balanceDue: round2(unpaid.reduce((s, inv) => s + num(inv.balanceDue), 0)) },
    incomingParts: { lines: num(incoming[0]?.n), value: round2(incoming[0]?.value) },
    appointmentsNext7Days: num(appointments[0]?.n),
    leads: { open: openLeads.reduce((s, r) => s + r.n, 0), byStatus: leads.map((r) => ({ status: r.status, count: r.n })) },
    reminders: { open: num(reminders[0]?.open), overdue: num(reminders[0]?.overdue) },
    bankAndCash: bank,
  };
}

// ---- Sales by month ------------------------------------------------------------

export async function salesByMonth({ months = 12 } = {}) {
  const n = Math.min(Math.max(Math.trunc(Number(months) || 12), 1), 60);
  const [sales, expenses, parts, logged] = await Promise.all([
    sql`SELECT month_key, total_sales, ticket_count FROM monthly_sales ORDER BY month_key DESC LIMIT ${n}`,
    sql`
      SELECT to_char(date, 'YYYY-MM') AS m, COALESCE(sum(amount), 0) AS total
      FROM expenses WHERE deleted_at IS NULL GROUP BY 1`,
    sql`
      SELECT to_char(ordered_at AT TIME ZONE ${TZ}, 'YYYY-MM') AS m, COALESCE(sum(quantity * unit_cost), 0) AS total
      FROM parts_orders WHERE deleted_at IS NULL AND status <> 'cancelled' GROUP BY 1`,
    sql`
      SELECT to_char(created_at AT TIME ZONE ${TZ}, 'YYYY-MM') AS m, count(*)::int AS n
      FROM tickets WHERE NOT sales_reversed GROUP BY 1`,
  ]);
  const map = (rows, key, val) => Object.fromEntries(rows.map((r) => [r[key], r[val]]));
  const exp = map(expenses, "m", "total");
  const prt = map(parts, "m", "total");
  const lg = map(logged, "m", "n");
  const rows = sales.map((r) => {
    const salesTotal = round2(r.total_sales);
    const expenseTotal = round2(exp[r.month_key]);
    const completed = num(r.ticket_count);
    return {
      month: r.month_key,
      sales: salesTotal,
      completedRepairs: completed,
      averageSale: completed ? round2(salesTotal / completed) : null,
      repairsLogged: num(lg[r.month_key]),
      expenses: expenseTotal,
      partsOrdered: round2(prt[r.month_key]),
      salesMinusExpenses: round2(salesTotal - expenseTotal),
    };
  });
  return {
    currency: currency(),
    note: "sales = repairs marked Picked Up that month (the app's monthly sales ledger). partsOrdered is supplier order value and can overlap with expenses when parts are also logged as expenses.",
    months: rows,
  };
}

// ---- Repairs -----------------------------------------------------------------------

export async function listRepairs({ from, to, days, status, technician, query, limit = 25, offset = 0 } = {}) {
  const range = from || to || days ? period({ from, to, days }) : null;
  const q = String(query || "").trim();
  const like = "%" + q.replace(/[%_\\]/g, "") + "%";
  const st = String(status || "").trim();
  const tech = String(technician || "").trim();
  const n = Math.min(Math.max(Math.trunc(Number(limit) || 25), 1), 100);
  const skip = Math.max(Math.trunc(Number(offset) || 0), 0);
  const rows = await sql`
    SELECT * FROM tickets
    WHERE deleted_at IS NULL
      AND (${range == null} OR (created_at AT TIME ZONE ${TZ})::date BETWEEN ${range?.from || today0()}::date AND ${range?.to || today0()}::date)
      AND (${st} = '' OR status = ${st})
      AND (${tech} = '' OR technician ILIKE ${tech})
      AND (${q} = '' OR id ILIKE ${like} OR device ILIKE ${like} OR issues ILIKE ${like} OR customer_name ILIKE ${like} OR notes ILIKE ${like})
    ORDER BY created_at DESC
    LIMIT ${n} OFFSET ${skip}`;
  return { count: rows.length, offset: skip, period: range, repairs: rows.map(repairFromRow) };
}

function today0() {
  return shopToday();
}

export async function repairStats(args = {}) {
  const range = period(args, 30);
  const rows = await sql`
    SELECT id, created_at, picked_up_at, updated_at, status, device, issues, technician,
      repair_cost, amount_paid, refunded_total, warranty_of, payment_method
    FROM tickets
    WHERE NOT sales_reversed
      AND (deleted_at IS NULL OR status = ANY(${FINAL_TICKET_STATUSES}))
      AND (created_at AT TIME ZONE ${TZ})::date BETWEEN ${range.from}::date AND ${range.to}::date`;
  const priced = rows.filter((r) => r.repair_cost != null && !NOT_BILLABLE.includes(r.status));
  const costs = priced.map((r) => num(r.repair_cost));
  const pickedUp = rows.filter((r) => r.status === "Picked Up" && r.picked_up_at);
  const turnaround = pickedUp.map((r) => daysBetween(r.created_at, r.picked_up_at)).filter((d) => d >= 0);
  const value = (r) => (NOT_BILLABLE.includes(r.status) ? 0 : num(r.repair_cost));
  return {
    period: range,
    currency: currency(),
    repairsLogged: rows.length,
    completed: rows.filter((r) => r.status === "Picked Up").length,
    stillOpen: rows.filter((r) => !FINAL_TICKET_STATUSES.includes(r.status)).length,
    noFix: rows.filter((r) => NO_FIX.includes(r.status)).length,
    cancelled: rows.filter((r) => r.status === "Cancelled").length,
    warrantyClaims: rows.filter((r) => r.warranty_of).length,
    refundsTotal: round2(rows.reduce((s, r) => s + num(r.refunded_total), 0)),
    quotedValue: round2(costs.reduce((s, v) => s + v, 0)),
    averageRepairPrice: costs.length ? round2(costs.reduce((s, v) => s + v, 0) / costs.length) : null,
    medianRepairPrice: costs.length ? round2(median(costs)) : null,
    turnaroundDays: { average: turnaround.length ? round1(turnaround.reduce((s, v) => s + v, 0) / turnaround.length) : null, median: round1(median(turnaround)), basedOn: turnaround.length },
    byStatus: tally(rows, (r) => r.status, value),
    byIssueCategory: tally(rows, (r) => issueCategory(r.issues), value),
    byBrand: tally(rows, (r) => deviceBrand(r.device), value),
    topDevices: tally(rows, (r) => String(r.device || "").trim().replace(/\s+/g, " "), value).slice(0, 15),
    byTechnician: tally(rows, (r) => r.technician || "Unassigned", value),
    byPaymentMethod: tally(rows.filter((r) => r.status === "Picked Up"), (r) => r.payment_method || "not recorded", value),
  };
}

export async function outstandingBalances({ limit = 30 } = {}) {
  const n = Math.min(Math.max(Math.trunc(Number(limit) || 30), 1), 100);
  const [rows, invoices] = await Promise.all([
    sql`
      SELECT * FROM tickets
      WHERE deleted_at IS NULL
        AND NOT (status = ANY(${NOT_BILLABLE}))
        AND repair_cost IS NOT NULL
        AND repair_cost - COALESCE(amount_paid, 0) > 0.005
      ORDER BY (repair_cost - COALESCE(amount_paid, 0)) DESC
      LIMIT 500`,
    listInvoices(),
  ]);
  const group = (statuses) => rows.filter((r) => statuses(r.status));
  const sum = (list) => round2(list.reduce((s, r) => s + ticketBalance(r), 0));
  const pickedUp = group((s) => s === "Picked Up");
  const waiting = group((s) => WAITING_ON_CLIENT.includes(s));
  const inProgress = group((s) => s !== "Picked Up" && !WAITING_ON_CLIENT.includes(s));
  const unpaid = invoices.filter((inv) => num(inv.balanceDue) > 0.005);
  return {
    currency: currency(),
    pickedUpButNotFullyPaid: { count: pickedUp.length, balance: sum(pickedUp), repairs: pickedUp.slice(0, n).map(repairFromRow) },
    readyAndWaitingOnClient: { count: waiting.length, balance: sum(waiting), repairs: waiting.slice(0, n).map(repairFromRow) },
    inProgressStillToBill: { count: inProgress.length, balance: sum(inProgress) },
    unpaidInvoices: { count: unpaid.length, balance: round2(unpaid.reduce((s, inv) => s + num(inv.balanceDue), 0)), invoices: unpaid.slice(0, n).map(summarizeInvoice) },
  };
}

export async function repairProfitability(args = {}) {
  const range = period(args, 90);
  const rows = await sql`
    SELECT t.id, t.device, t.issues, t.technician, t.repair_cost, t.parts_check, t.inventory_item_label,
      COALESCE(t.picked_up_at, t.updated_at) AS done_at,
      COALESCE((SELECT sum(p.quantity * p.unit_cost) FROM parts_orders p
                 WHERE p.deleted_at IS NULL AND p.status <> 'cancelled' AND p.ticket_id = t.id), 0) AS parts_cost,
      COALESCE((SELECT sum(e.amount) FROM expenses e
                 WHERE e.deleted_at IS NULL AND (e.ticket_id = t.id OR e.id = NULLIF(t.parts_check_expense_id, ''))), 0) AS expense_cost
    FROM tickets t
    WHERE t.status = 'Picked Up' AND NOT t.sales_reversed
      AND (COALESCE(t.picked_up_at, t.updated_at) AT TIME ZONE ${TZ})::date BETWEEN ${range.from}::date AND ${range.to}::date`;
  const repairs = rows.map((r) => {
    const revenue = round2(r.repair_cost);
    // A part paid for as an expense is often also a parts order; count it once.
    const cost = num(r.expense_cost) > 0 ? round2(r.expense_cost) : round2(r.parts_cost);
    const costKnown = cost > 0 || r.parts_check === "none";
    return {
      id: r.id,
      device: r.device || "",
      issues: r.issues || "",
      issueCategory: issueCategory(r.issues),
      technician: r.technician || "",
      completedAt: iso(r.done_at),
      revenue,
      partsCost: costKnown ? cost : null,
      profit: costKnown ? round2(revenue - cost) : null,
      marginPercent: costKnown && revenue > 0 ? round1(((revenue - cost) / revenue) * 100) : null,
      costSource: num(r.expense_cost) > 0 ? "expense" : num(r.parts_cost) > 0 ? "parts order" : r.parts_check === "none" ? "no parts used" : r.inventory_item_label || r.parts_check === "stock" ? "from stock (cost not recorded)" : "not recorded",
    };
  });
  const known = repairs.filter((r) => r.profit != null);
  const group = (keyFn) => {
    const map = new Map();
    for (const r of known) {
      const key = keyFn(r);
      const e = map.get(key) || { name: key, repairs: 0, revenue: 0, partsCost: 0 };
      e.repairs += 1;
      e.revenue += r.revenue;
      e.partsCost += r.partsCost;
      map.set(key, e);
    }
    return [...map.values()]
      .map((e) => ({ ...e, revenue: round2(e.revenue), partsCost: round2(e.partsCost), profit: round2(e.revenue - e.partsCost), marginPercent: e.revenue ? round1(((e.revenue - e.partsCost) / e.revenue) * 100) : null }))
      .sort((a, b) => b.profit - a.profit);
  };
  const revenue = known.reduce((s, r) => s + r.revenue, 0);
  const cost = known.reduce((s, r) => s + r.partsCost, 0);
  return {
    period: range,
    currency: currency(),
    note: "Profit is repair price minus the parts cost recorded against the repair (expense or supplier order). Labour and overheads aren't included.",
    completedRepairs: repairs.length,
    withKnownCost: known.length,
    missingCost: repairs.length - known.length,
    totals: { revenue: round2(revenue), partsCost: round2(cost), profit: round2(revenue - cost), marginPercent: revenue ? round1(((revenue - cost) / revenue) * 100) : null },
    byIssueCategory: group((r) => r.issueCategory),
    byDevice: group((r) => r.device.trim().replace(/\s+/g, " ") || "Unknown").slice(0, 15),
    lowestMarginRepairs: [...known].sort((a, b) => (a.marginPercent ?? 0) - (b.marginPercent ?? 0)).slice(0, 10),
  };
}

export async function topCustomers(args = {}) {
  const range = period(args, 365);
  const n = Math.min(Math.max(Math.trunc(Number(args.limit) || 15), 1), 50);
  const rows = await sql`
    SELECT regexp_replace(phone, '[^0-9]', '', 'g') AS phone_key,
      max(customer_name) AS name, max(phone) AS phone,
      count(*)::int AS repairs,
      COALESCE(sum(repair_cost) FILTER (WHERE status = 'Picked Up'), 0) AS spent,
      min(created_at) AS first_visit, max(created_at) AS last_visit
    FROM tickets
    WHERE NOT sales_reversed AND (deleted_at IS NULL OR status = ANY(${FINAL_TICKET_STATUSES}))
      AND regexp_replace(phone, '[^0-9]', '', 'g') <> ''
      AND (created_at AT TIME ZONE ${TZ})::date BETWEEN ${range.from}::date AND ${range.to}::date
    GROUP BY 1
    ORDER BY spent DESC, repairs DESC
    LIMIT ${n}`;
  const [repeat] = await sql`
    SELECT count(*)::int AS customers, count(*) FILTER (WHERE n > 1)::int AS returning
    FROM (
      SELECT regexp_replace(phone, '[^0-9]', '', 'g') AS k, count(*) AS n FROM tickets
      WHERE NOT sales_reversed AND regexp_replace(phone, '[^0-9]', '', 'g') <> ''
        AND (created_at AT TIME ZONE ${TZ})::date BETWEEN ${range.from}::date AND ${range.to}::date
      GROUP BY 1
    ) c`;
  return {
    period: range,
    currency: currency(),
    uniqueCustomers: num(repeat?.customers),
    returningCustomers: num(repeat?.returning),
    customers: rows.map((r) => ({
      name: r.name || "",
      phone: maskPhone(r.phone),
      repairs: r.repairs,
      spent: round2(r.spent),
      firstVisit: iso(r.first_visit),
      lastVisit: iso(r.last_visit),
    })),
  };
}

// ---- Money out ---------------------------------------------------------------------

export function summarizeExpense(row) {
  return {
    id: row.id,
    date: row.date ? String(row.date instanceof Date ? row.date.toISOString() : row.date).slice(0, 10) : "",
    category: row.category || "Other",
    vendor: row.vendor || "",
    amount: round2(row.amount),
    notes: String(row.notes || "").slice(0, 300),
    repairId: row.ticket_id || "",
    currency: currency(),
  };
}

export async function listExpenses({ from, to, days, category, vendor, query, limit = 30 } = {}) {
  const range = period({ from, to, days }, 30);
  const cat = String(category || "").trim();
  const ven = String(vendor || "").trim();
  const q = String(query || "").trim();
  const like = (v) => "%" + v.replace(/[%_\\]/g, "") + "%";
  const n = Math.min(Math.max(Math.trunc(Number(limit) || 30), 1), 100);
  const rows = await sql`
    SELECT * FROM expenses
    WHERE deleted_at IS NULL
      AND date BETWEEN ${range.from}::date AND ${range.to}::date
      AND (${cat} = '' OR category ILIKE ${like(cat)})
      AND (${ven} = '' OR vendor ILIKE ${like(ven)})
      AND (${q} = '' OR notes ILIKE ${like(q)} OR vendor ILIKE ${like(q)} OR category ILIKE ${like(q)})
    ORDER BY date DESC, created_at DESC
    LIMIT ${n}`;
  return { period: range, count: rows.length, expenses: rows.map(summarizeExpense) };
}

export async function expenseSummary(args = {}) {
  const range = period(args, 30);
  const [byCategory, byVendor] = await Promise.all([
    sql`
      SELECT COALESCE(NULLIF(category, ''), 'Other') AS name, count(*)::int AS n, sum(amount) AS total
      FROM expenses WHERE deleted_at IS NULL AND date BETWEEN ${range.from}::date AND ${range.to}::date
      GROUP BY 1 ORDER BY total DESC`,
    sql`
      SELECT COALESCE(NULLIF(trim(vendor), ''), 'No vendor') AS name, count(*)::int AS n, sum(amount) AS total
      FROM expenses WHERE deleted_at IS NULL AND date BETWEEN ${range.from}::date AND ${range.to}::date
      GROUP BY 1 ORDER BY total DESC LIMIT 15`,
  ]);
  const total = byCategory.reduce((s, r) => s + num(r.total), 0);
  const shape = (r) => ({ name: r.name, count: r.n, total: round2(r.total), sharePercent: total ? round1((num(r.total) / total) * 100) : null });
  return {
    period: range,
    currency: currency(),
    total: round2(total),
    count: byCategory.reduce((s, r) => s + r.n, 0),
    byCategory: byCategory.map(shape),
    topVendors: byVendor.map(shape),
  };
}

export async function supplierSpend(args = {}) {
  const range = period(args, 90);
  const [orders, expenses] = await Promise.all([
    sql`
      SELECT COALESCE(NULLIF(trim(vendor), ''), 'Unknown') AS name, count(*)::int AS lines,
        COALESCE(sum(quantity), 0)::int AS units, COALESCE(sum(quantity * unit_cost), 0) AS spend,
        count(*) FILTER (WHERE status = 'backordered')::int AS backordered,
        count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
        avg(EXTRACT(EPOCH FROM (arrived_at - ordered_at)) / 86400) FILTER (WHERE arrived_at IS NOT NULL) AS avg_days_to_arrive
      FROM parts_orders
      WHERE deleted_at IS NULL AND (ordered_at AT TIME ZONE ${TZ})::date BETWEEN ${range.from}::date AND ${range.to}::date
      GROUP BY 1 ORDER BY spend DESC`,
    sql`
      SELECT COALESCE(NULLIF(trim(vendor), ''), 'No vendor') AS name, count(*)::int AS n, sum(amount) AS total
      FROM expenses WHERE deleted_at IS NULL AND date BETWEEN ${range.from}::date AND ${range.to}::date
      GROUP BY 1 ORDER BY total DESC LIMIT 20`,
  ]);
  return {
    period: range,
    currency: currency(),
    partsOrdersByVendor: orders.map((r) => ({
      vendor: r.name,
      orderLines: r.lines,
      units: r.units,
      spend: round2(r.spend),
      backordered: r.backordered,
      cancelled: r.cancelled,
      averageDaysToArrive: r.avg_days_to_arrive == null ? null : round1(Number(r.avg_days_to_arrive)),
    })),
    expensesByVendor: expenses.map((r) => ({ vendor: r.name, count: r.n, total: round2(r.total) })),
  };
}

// ---- Invoices ------------------------------------------------------------------------

export function summarizeInvoice(inv, { withItems = false } = {}) {
  const out = {
    id: inv.id,
    number: inv.number,
    invoiceDate: inv.invoiceDate,
    dueDate: inv.dueDate,
    customerName: inv.billTo?.name || "",
    phone: maskPhone(inv.billTo?.phone),
    total: round2(inv.total),
    paymentMade: round2(inv.paymentMade),
    balanceDue: round2(inv.balanceDue),
    currency: inv.currency || currency(),
    itemCount: (inv.items || []).length,
    summary: (inv.items || []).map((it) => it.description).filter(Boolean).slice(0, 5).join("; "),
    ticketIds: inv.ticketIds || [],
    emailedAt: inv.emailedAt || null,
  };
  if (withItems) {
    out.items = (inv.items || []).map((it) => ({ description: it.description, detail: it.detail, qty: it.qty, rate: it.rate, amount: it.amount }));
    out.notes = String(inv.notes || "").slice(0, 1000);
    out.terms = inv.terms;
  }
  return out;
}

export async function findInvoices({ from, to, days, unpaidOnly = false, query, limit = 25 } = {}) {
  const range = from || to || days ? period({ from, to, days }) : null;
  const q = String(query || "").trim().toLowerCase();
  const n = Math.min(Math.max(Math.trunc(Number(limit) || 25), 1), 100);
  const all = await listInvoices();
  const matches = all.filter((inv) =>
    (!range || (inv.invoiceDate >= range.from && inv.invoiceDate <= range.to)) &&
    (!unpaidOnly || num(inv.balanceDue) > 0.005) &&
    (!q || [inv.id, inv.number, inv.billTo?.name, ...(inv.items || []).map((it) => it.description), ...(inv.ticketIds || [])].join(" ").toLowerCase().includes(q))
  );
  return {
    period: range,
    count: matches.length,
    totals: {
      invoiced: round2(matches.reduce((s, inv) => s + num(inv.total), 0)),
      paid: round2(matches.reduce((s, inv) => s + num(inv.paymentMade), 0)),
      balanceDue: round2(matches.reduce((s, inv) => s + num(inv.balanceDue), 0)),
    },
    currency: currency(),
    invoices: matches.slice(0, n).map((inv) => summarizeInvoice(inv)),
  };
}

export async function findInvoice(idOrNumber) {
  const key = String(idOrNumber || "").trim().toLowerCase();
  const all = await listInvoices();
  const inv = all.find((i) => String(i.id).toLowerCase() === key || String(i.number).toLowerCase() === key);
  return inv ? summarizeInvoice(inv, { withItems: true }) : null;
}

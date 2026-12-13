import { cashFlowForecast } from "../predictive/finance.js";
import { createHash } from "node:crypto";
import { sql } from "../db.js";
import { listInventory } from "../inventory.js";
import { BUSINESS_TIMEZONE as TIMEZONE } from "./config.js";
import { ACTIVE_STATUSES, READY_STATUSES, businessSummary, repairProfitability } from "./metrics.js";

const currency = (value) => Math.round(Number(value) * 100) / 100;
const shift = (date, days) => new Date(Date.parse(date + "T00:00Z") + days * 86400000).toISOString().slice(0, 10);
const localDate = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
const weekday = (date) => new Date(date + "T00:00Z").getUTCDay();
const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const PARTS = ["Waiting for Parts", "Part to be Ordered", "Part Ordered"];
const source = (table, id) => ({ table, id: String(id) });
const ttd = (value) => "TT$" + currency(value).toLocaleString("en-US", { minimumFractionDigits: 2 });

export function businessDate(now = new Date()) {
  return localDate(now);
}

function finding(rule, category, priority, row, title, summary, next, table, date) {
  return { key: rule + ":" + row.id, rule, category, priority, title, summary, next, date, evidence: [source(table, row.id)], verification: "Record verified" };
}

async function operationalFindings(today, thresholds) {
  const [repairs, quotes, orders, customers, demand] = await sql.transaction([
    sql`SELECT id, status, repair_due_date::text AS due, parts_ordered,
      EXTRACT(EPOCH FROM (now() - updated_at)) / 86400 AS idle,
      EXTRACT(EPOCH FROM (now() - COALESCE(waiting_for_parts_since, updated_at))) / 86400 AS waiting,
      COALESCE(repair_cost, 0) - COALESCE(refunded_total, 0) - COALESCE(amount_paid, 0) AS balance
      FROM tickets WHERE deleted_at IS NULL AND (status = ANY(${[...ACTIVE_STATUSES, ...READY_STATUSES]})
        OR (status = 'Picked Up' AND COALESCE(repair_cost, 0) - COALESCE(refunded_total, 0) - COALESCE(amount_paid, 0) > 0.009))`,
    sql`SELECT id, quoted_amount, follow_up_date::text AS due FROM leads
      WHERE deleted_at IS NULL AND status IN ('Quoted', 'Follow-up') AND quoted_amount > 0
      AND (follow_up_date < ${today}::date OR (follow_up_date IS NULL AND updated_at < now() - interval '3 days'))`,
    sql`SELECT id, status FROM parts_orders WHERE deleted_at IS NULL AND status <> 'cancelled'
      AND (status = 'backordered' OR (status <> 'arrived' AND ordered_at < now() - interval '14 days')
        OR (status = 'arrived' AND ticket_id IS NOT NULL AND arrived_at > now() - interval '3 days'))`,
    sql`SELECT i.id, i.contact_id, i.said_at FROM ci_items i JOIN comm_contacts c ON c.id = i.contact_id
      WHERE NOT i.is_demo AND NOT c.is_demo AND i.kind = 'followup' AND i.type = 'unanswered'
      AND i.status IN ('open', 'missed') AND i.source = 'rules'`,
    sql`SELECT lower(trim(device)) AS device, lower(trim(issue)) AS issue,
      COUNT(*) FILTER (WHERE created_at >= ${shift(today, -28)}::date::timestamp AT TIME ZONE ${TIMEZONE})::int AS recent,
      COUNT(*) FILTER (WHERE created_at < ${shift(today, -28)}::date::timestamp AT TIME ZONE ${TIMEZONE})::int AS previous,
      (array_agg(id ORDER BY created_at DESC) FILTER (WHERE created_at >= ${shift(today, -28)}::date::timestamp AT TIME ZONE ${TIMEZONE}))[1:8] AS records
      FROM leads WHERE deleted_at IS NULL AND trim(device) <> '' AND trim(issue) <> ''
      AND created_at >= ${shift(today, -56)}::date::timestamp AT TIME ZONE ${TIMEZONE}
      AND created_at < ${today}::date::timestamp AT TIME ZONE ${TIMEZONE}
      GROUP BY 1, 2`,
  ], { readOnly: true });
  const items = [];
  for (const repair of repairs) {
    const { id, status, due, idle, waiting, balance } = repair;
    const title = "Repair #" + id;
    const add = (rule, priority, label, summary, next, kind = "Operations") =>
      items.push(finding(rule, kind, priority, repair, title + " · " + label, summary, next, "Repair", today));
    if (ACTIVE_STATUSES.includes(status) && due && due < today) {
      add("overdue", 1, "Overdue", "The promised date was " + due + ". The repair is still " + status.toLowerCase() + ".", "Review the blocker and agree a revised date with the customer.");
    } else if (ACTIVE_STATUSES.includes(status) && !PARTS.includes(status) && Number(idle) >= thresholds.staleDays) {
      add("stalled", 2, status === "Diagnosing" ? "Diagnostics waiting" : "Stalled", "No ticket update for " + Math.floor(idle) + " days.", "Check progress and assign the next step.");
    }
    if (READY_STATUSES.includes(status) && Number(idle) >= thresholds.collectionDays) {
      add("collection", 2, "Awaiting collection", "The ticket is ready and last changed " + Math.floor(idle) + " days ago.", "Check whether the customer has arranged collection.");
    }
    if (PARTS.includes(status) && Number(waiting) >= thresholds.staleDays) {
      const ordered = repair.parts_ordered || status === "Part Ordered";
      add("parts", 2, "Waiting on parts", "The repair has been waiting " + Math.floor(waiting) + " days. " + (ordered ? "Parts are marked ordered." : "No order is marked on the ticket."), ordered ? "Confirm the delivery estimate." : "Verify approval and stock before arranging an order.");
    }
    if (status === "Picked Up" && Number(balance) > 0) {
      add("balance", 1, "Recorded balance", ttd(balance) + " remains after recorded refunds and payments.", "Reconcile the payment record before following up.", "Financial");
    }
  }
  for (const row of quotes) {
    items.push(finding("quote", "Growth", 2, row, "Quotation awaiting follow-up", ttd(row.quoted_amount) + " in potential quoted revenue.", "Check the quotation and ask whether the customer plans to proceed.", "Lead", today));
  }
  for (const row of orders) {
    const arrived = row.status === "arrived";
    items.push(finding("order", "Supplier", 2, row, arrived ? "Part arrived for a repair" : "Parts order needs review",
      arrived ? "A repair-linked order was marked arrived in the last three days." : "The order is backordered or has been open for at least 14 days.",
      arrived ? "Check the receiving record and schedule the repair." : "Verify the supplier's current delivery estimate.", "Parts order", today));
  }
  for (const row of customers) {
    const item = finding("customer", "Operations", 2, row, "Customer awaiting a reply",
      "Customer Intelligence recorded an unanswered inbound message.",
      "Open the conversation and confirm whether the customer has since been answered.", "Customer follow-up", today);
    item.evidence[0].recordId = row.contact_id;
    item.verification = "Rule-based signal";
    items.push(item);
  }
  for (const row of demand) {
    if (row.recent < 5 || row.recent - row.previous < 4 || row.recent < row.previous * 1.75) continue;
    const id = createHash("sha256").update(JSON.stringify([row.device, row.issue])).digest("hex").slice(0, 24);
    items.push({ key: "demand:" + id, rule: "demand", category: "Growth", priority: 2,
      title: "Rising enquiry volume · " + row.device + " · " + row.issue,
      summary: row.recent + " leads were recorded in the latest 28 complete days, compared with " + row.previous + " in the previous 28.",
      next: "Check whether you can offer this service consistently. Review quote conversion and part availability first.",
      date: today, verification: "Demand signal", evidence: row.records.map((record) => source("Lead", record)),
      calculation: { recentLeads: row.recent, previousLeads: row.previous, from: shift(today, -56), to: shift(today, -1) } });
  }
  return items;
}

async function salesHistory(today) {
  const from = shift(today, -84);
  const [byDate, first] = await sql.transaction([
    sql`SELECT (picked_up_at AT TIME ZONE ${TIMEZONE})::date::text AS day,
      COUNT(*)::int AS volume, COUNT(repair_cost)::int AS priced,
      COALESCE(SUM(repair_cost - COALESCE(refunded_total, 0)), 0) AS revenue
      FROM tickets WHERE deleted_at IS NULL AND status = 'Picked Up'
      AND picked_up_at >= ${from}::date::timestamp AT TIME ZONE ${TIMEZONE}
      AND picked_up_at < ${today}::date::timestamp AT TIME ZONE ${TIMEZONE} GROUP BY 1 ORDER BY 1`,
    sql`SELECT (MIN(created_at) AT TIME ZONE ${TIMEZONE})::date::text AS day FROM tickets WHERE deleted_at IS NULL`,
  ], { readOnly: true });
  if (!first[0].day) return [];
  const index = new Map(byDate.map((d) => [d.day, d]));
  const history = [];
  for (let day = first[0].day > from ? first[0].day : from; day < today; day = shift(day, 1)) {
    const row = index.get(day);
    history.push({ day, volume: Number(row?.volume || 0), priced: Number(row?.priced || 0), revenue: Number(row?.revenue || 0) });
  }
  return history;
}

export function buildForecast(history, today, target, profit) {
  const recent = history.slice(-56);
  const priced = recent.reduce((sum, d) => sum + d.priced, 0);
  const volume = recent.reduce((sum, d) => sum + d.volume, 0);
  if (recent.length < 28 || priced < 12 || priced < volume * 0.9) {
    return { history, reliable: false, priced, volume, days: recent.length, reason: "Sales forecasts require 28 observed days, at least 12 priced pickups, and prices on 90% of pickups." };
  }
  const days = Array.from({ length: 31 }, (_, i) => {
    const day = shift(today, i);
    const matches = recent.filter((d) => weekday(d.day) === weekday(day));
    const expected = average(matches.map((d) => d.revenue));
    const variance = average(matches.map((d) => (d.revenue - expected) ** 2));
    const spread = Math.max(Math.sqrt(variance), Math.abs(expected) * 0.15);
    return { day, expected: currency(expected), conservative: currency(Math.min(expected, Math.max(0, expected - spread))),
      optimistic: currency(expected + spread), volume: average(matches.map((d) => d.volume)) };
  });
  const month = today.slice(0, 7);
  const prior = history.filter((d) => d.day.startsWith(month));
  const actual = prior.reduce((sum, d) => sum + d.revenue, 0);
  const period = (rows, actualSales = 0) => ({
    ...Object.fromEntries(["conservative", "expected", "optimistic"].map((key) => [key, currency(actualSales + rows.reduce((sum, d) => sum + d[key], 0))])),
    volume: Math.round(rows.reduce((sum, d) => sum + d.volume, 0)),
  });
  const monthly = period(days.filter((d) => d.day.startsWith(month)), actual);
  monthly.volume += prior.reduce((sum, d) => sum + d.volume, 0);
  const known = profit.totals;
  const marginAvailable = known.costKnownRepairs >= 12 && known.costKnownRepairs >= known.repairs * 0.9 && known.grossMarginPercent != null;
  return { reliable: true, history, days, priced, volume, actual: currency(actual), day: period(days.slice(0, 1)),
    week: period(days.slice(0, 7)), month: monthly, target,
    grossProfitEstimate: marginAvailable ? currency(monthly.expected * known.grossMarginPercent / 100) : null,
    marginCoverage: { known: known.costKnownRepairs, total: known.repairs },
    targetGap: target && monthly.expected < target ? currency(target - monthly.expected) : 0,
  };
}

async function quotePipeline(today) {
  const from = shift(today, -90);
  const matured = shift(today, -28);
  const [row] = await sql`
    SELECT COUNT(*) FILTER (WHERE status IN ('Quoted', 'Follow-up'))::int AS open,
      COALESCE(SUM(quoted_amount) FILTER (WHERE status IN ('Quoted', 'Follow-up')), 0) AS quoted_value,
      COUNT(*) FILTER (WHERE status = 'Won' AND created_at < ${matured}::date::timestamp AT TIME ZONE ${TIMEZONE})::int AS won,
      COUNT(*) FILTER (WHERE status IN ('Won', 'Lost') AND created_at < ${matured}::date::timestamp AT TIME ZONE ${TIMEZONE})::int AS decided
    FROM leads WHERE deleted_at IS NULL AND quoted_amount > 0
      AND created_at >= ${from}::date::timestamp AT TIME ZONE ${TIMEZONE}
  `;
  const conversion = row.decided >= 15 ? row.won / row.decided : null;
  return { from, matured, open: row.open, quotedValue: currency(row.quoted_value), decided: row.decided,
    estimatedValue: conversion == null ? null : currency(Number(row.quoted_value) * conversion),
    conversionPercent: conversion == null ? null : Math.round(100 * conversion) };
}

function financialFindings(history, today, forecast, thresholds, checkSales, summary) {
  const count = (rows) => rows.reduce((sum, d) => sum + d.priced, 0);
  const revenue = (rows) => rows.reduce((sum, d) => sum + d.revenue, 0);
  const enoughPrices = (rows) => count(rows) >= 0.9 * rows.reduce((sum, d) => sum + d.volume, 0);
  const items = [];
  const current = history.slice(-7);
  const baseline = history.slice(-35, -7);
  if (checkSales && current.length === 7 && baseline.length === 28 && count(current) >= 5 && count(baseline) >= 20
    && enoughPrices(current) && enoughPrices(baseline)) {
    const weekly = [0, 7, 14, 21].map((i) => revenue(baseline.slice(i, i + 7)));
    const expected = average(weekly);
    const spread = Math.sqrt(average(weekly.map((value) => (value - expected) ** 2)));
    const actual = revenue(current);
    if (expected > 0 && expected - actual >= Math.max(expected * thresholds.salesDropPercent / 100, spread * 2)) {
      items.push({ key: "sales-decline", rule: "sales-decline", priority: 1, category: "Financial", title: "Repair sales declined",
        summary: ttd(actual) + " over seven complete days, against " + ttd(expected) + " per week across the four preceding weeks.",
        next: "Check repair volume, billed prices and refunds for both periods.", date: today,
        verification: "Calculated from records", evidence: [{ table: "Picked-up repairs", id: baseline[0].day + " to " + current.at(-1).day }],
        calculation: { currentPriced: count(current), baselinePriced: count(baseline), priorWeeklyTotals: weekly, baselineStandardDeviation: currency(spread) } });
    }
  }
  const { current: recent, previous: prior } = summary.repairs;
  const baselineTurnaround = prior.medianTurnaroundDays;
  if (checkSales && recent.completed >= 10 && prior.completed >= 10 && baselineTurnaround != null
    && recent.medianTurnaroundDays >= baselineTurnaround + 2 && recent.medianTurnaroundDays > baselineTurnaround * 1.5) {
    items.push({ key: "turnaround-rise", rule: "turnaround-rise", category: "Operations", priority: 2,
      title: "Repair turnaround increased",
      summary: "Median turnaround rose from " + baselineTurnaround + " to " + recent.medianTurnaroundDays + " days across equal seven-day periods.",
      next: "Review the completed jobs and check whether parts, scheduling or the mix of work accounts for the delay.",
      date: today, verification: "Calculated from records", evidence: [source("Picked-up repairs", summary.period.comparison.from + " to " + summary.period.to)],
      calculation: { previousPickups: prior.completed, currentPickups: recent.completed, previousMedianDays: baselineTurnaround, currentMedianDays: recent.medianTurnaroundDays } });
  }
  if (forecast?.reliable && forecast.targetGap > 0 && forecast.targetGap >= forecast.target * thresholds.salesDropPercent / 100) {
    items.push({ key: "target:" + today.slice(0, 7), rule: "target", priority: 1, category: "Forecast", title: "Monthly sales projected below target",
      summary: "The expected scenario is " + ttd(forecast.targetGap) + " below target.", next: "Review outstanding quotations and the number of pickups needed to close the gap.",
      date: today, verification: "Forecast", evidence: [{ table: "Picked-up repairs", id: history[0].day + " to " + history.at(-1).day }],
      calculation: { expected: forecast.month.expected, target: forecast.target, pricedSample: forecast.priced } });
  }
  return items;
}

async function recordedAnomalies(today) {
  const duplicateFrom = shift(today, -30);
  const cohortStart = shift(today, -120);
  const recentStart = shift(today, -90);
  const recentEnd = shift(today, -60);
  const [duplicateExpenses, warranty] = await sql.transaction([
    sql`SELECT date::text, amount, COUNT(*)::int AS matches, array_agg(id ORDER BY id) AS records
      FROM expenses WHERE deleted_at IS NULL AND amount > 0 AND trim(vendor) <> ''
      AND date >= ${duplicateFrom}::date AND date <= ${today}::date
      GROUP BY date, amount, lower(trim(vendor)), category
      HAVING COUNT(*) > 1 ORDER BY date DESC`,
    sql`WITH cohort AS (
      SELECT t.id, t.picked_up_at >= ${recentStart}::date::timestamp AT TIME ZONE ${TIMEZONE} AS recent,
        (SELECT w.id FROM tickets w WHERE w.deleted_at IS NULL AND w.warranty_of = t.id
          AND w.created_at >= t.picked_up_at AND w.created_at < t.picked_up_at + interval '60 days'
          ORDER BY w.created_at LIMIT 1) AS claim
      FROM tickets t WHERE t.deleted_at IS NULL AND t.status = 'Picked Up' AND t.warranty_of = ''
        AND t.picked_up_at >= ${cohortStart}::date::timestamp AT TIME ZONE ${TIMEZONE}
        AND t.picked_up_at < ${recentEnd}::date::timestamp AT TIME ZONE ${TIMEZONE}
    )
    SELECT recent, COUNT(*)::int AS pickups, COUNT(claim)::int AS claims,
      (array_agg(claim ORDER BY id) FILTER (WHERE claim IS NOT NULL))[1:8] AS records
    FROM cohort GROUP BY recent`,
  ], { readOnly: true });
  const findings = duplicateExpenses.map((row) => ({
    key: "expense-match:" + row.records[0], rule: "expense-match", category: "Financial", priority: 2,
    title: "Matching expense records",
    summary: row.matches + " expense records for " + ttd(row.amount) + " share a date, vendor and category.",
    next: "Compare the receipts and payment references. Separate purchases can have the same amount.",
    date: today, verification: "Review required", evidence: row.records.slice(0, 10).map((id) => source("Expense", id)),
    calculation: { expenseDate: row.date, recordedAmount: Number(row.amount), matchingRecords: row.matches },
  }));
  const recent = warranty.find((row) => row.recent);
  const prior = warranty.find((row) => !row.recent);
  if (recent?.pickups >= 15 && prior?.pickups >= 15 && recent.claims >= 3) {
    const recentRate = recent.claims / recent.pickups;
    const priorRate = prior.claims / prior.pickups;
    if (recentRate >= priorRate + 0.05 && recentRate >= priorRate * 1.5) {
      findings.push({ key: "warranty-rise", rule: "warranty-rise", category: "Operations", priority: 2,
        title: "Recorded warranty claim rate increased",
        summary: recent.claims + " of " + recent.pickups + " pickups in the newer group had a linked claim within 60 days, versus " + prior.claims + " of " + prior.pickups + " in the previous group.",
        next: "Review the cited warranty repairs and check which causes are documented.",
        date: today, verification: "Calculated from records", evidence: recent.records.map((id) => source("Repair", id)),
        calculation: { newerFrom: recentStart, newerThrough: shift(recentEnd, -1), priorFrom: cohortStart, priorThrough: shift(recentStart, -1) } });
    }
  }
  return findings;
}

async function inventoryRecommendations(settings) {
  const [stock, activity, orders, [unmatched]] = await Promise.all([
    listInventory({ signal: AbortSignal.timeout(8000) }).catch(() => null),
    sql`SELECT inventory_item_key AS key,
      GREATEST(0, -SUM(delta) FILTER (WHERE created_at >= now() - interval '56 days')) AS used
      FROM inventory_movements WHERE inventory_item_key <> '' GROUP BY 1`,
    sql`SELECT p.inventory_item_key AS key,
      SUM(p.quantity) FILTER (WHERE p.status IN ('ordered', 'backordered')
        AND p.ticket_id IS NULL) AS incoming,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (p.arrived_at - p.ordered_at)) / 86400)
        FILTER (WHERE p.status = 'arrived' AND p.arrived_at >= p.ordered_at) AS lead_days,
      COUNT(*) FILTER (WHERE p.status = 'arrived' AND p.arrived_at >= p.ordered_at) AS received
      FROM parts_orders p
      WHERE p.deleted_at IS NULL AND p.inventory_item_key <> '' GROUP BY 1`,
    sql`SELECT COUNT(*)::int AS lines FROM parts_orders WHERE deleted_at IS NULL
      AND status IN ('ordered', 'backordered') AND ticket_id IS NULL AND COALESCE(inventory_item_key, '') = ''`,
  ]);
  const usage = new Map(activity.map((r) => [r.key, r]));
  const supply = new Map(orders.map((r) => [r.key, r]));
  if (!stock) return { items: [], error: "Inventory data was unavailable during this run." };
  const eligible = stock.items.filter((item) => item.section !== "TOOLS");
  const classifications = { fast: 0, slow: 0, noRecentUsage: 0 };
  const items = eligible.flatMap((item) => {
    const used = Number(usage.get(item.key)?.used || 0);
    const movementClass = used >= 8 ? "fast" : used >= 2 ? "slow" : "noRecentUsage";
    if (item.quantity > 0) classifications[movementClass]++;

    const order = supply.get(item.key);
    const leadKnown = Number(order?.received || 0) >= 3;
    const leadDays = leadKnown ? Number(order.lead_days) : settings.defaultLeadDays;
    const incoming = Number(order?.incoming || 0);
    const reorderPoint = Math.ceil(used / 56 * (leadDays + settings.safetyDays));
    const quantity = reorderPoint - item.quantity - incoming;
    if (used < 2 || quantity <= 0) return [];
    return [{ key: item.key, label: item.label, section: item.section, onHand: item.quantity,
      incoming, used, leadDays, leadKnown, reorderPoint, quantity, movementClass }];
  }).sort((a, b) => b.quantity - a.quantity).slice(0, 30);
  return { items, classifications, unmatchedOrderLines: unmatched.lines };
}

function health(summary, profit, history, settings) {
  const current = summary.repairs.current;
  const margin = profit.totals.grossMarginPercent;
  const recent = history.slice(-28);
  const sample = recent.reduce((n, d) => n + d.volume, 0);
  const score = (value) => Math.round(Math.min(100, Math.max(0, value)));
  const sections = [
    { label: "Repair turnaround", score: current.completed >= 5 && current.medianTurnaroundDays != null
      ? score(100 * settings.turnaroundTargetDays / Math.max(1, current.medianTurnaroundDays)) : null,
      evidence: current.completed + " pickups in seven complete days. Target " + settings.turnaroundTargetDays + " days." },
    { label: "Recorded gross margin", score: profit.totals.costKnownRepairs >= 12
      && profit.totals.costKnownRepairs >= profit.totals.repairs * 0.9 && margin != null ? score(100 * margin / settings.marginTargetPercent) : null,
      evidence: profit.totals.costKnownRepairs + " cost-confirmed pickups. Target margin " + settings.marginTargetPercent + "%." },
    { label: "Pickup volume", score: recent.length === 28 && sample >= 8 ? score(100 * (sample / 4) / settings.weeklyRepairTarget) : null,
      evidence: sample + " pickups over " + recent.length + " days. Target " + settings.weeklyRepairTarget + " per week." },
  ];
  const available = sections.filter((entry) => entry.score != null);
  return { overall: available.length >= 2 ? Math.round(average(available.map((entry) => entry.score))) : null, sections,
    method: "Equal average of available category scores. At least two categories are required. Each category is capped at 100." };
}

async function supplierProfiles(today) {
  const from = shift(today, -90);
  const rows = await sql`
    SELECT trim(vendor) AS vendor, COUNT(*)::int AS lines,
      COUNT(*) FILTER (WHERE status = 'arrived' AND arrived_at >= ordered_at)::int AS received,
      COUNT(*) FILTER (WHERE status IN ('ordered', 'backordered'))::int AS outstanding,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (arrived_at - ordered_at)) / 86400)
        FILTER (WHERE status = 'arrived' AND arrived_at >= ordered_at) AS median_days,
      (array_agg(id ORDER BY ordered_at DESC))[1:5] AS records
    FROM parts_orders WHERE deleted_at IS NULL AND status <> 'cancelled' AND trim(vendor) <> ''
      AND ordered_at >= ${from}::date::timestamp AT TIME ZONE ${TIMEZONE}
    GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 30
  `;
  return { from, to: today, profiles: rows.map((row) => ({ ...row, median_days: row.received >= 3 ? Math.round(row.median_days * 10) / 10 : null })) };
}

export function evaluateForecasts(previous, history, today) {
  const actual = new Map(history.map((row) => [row.day, row]));
  const eligible = previous.filter((row) => row.day < today && actual.has(row.day) && actual.get(row.day).priced === actual.get(row.day).volume);
  return { observations: eligible.length, meanAbsoluteError: eligible.length
    ? currency(average(eligible.map((row) => Math.abs(row.expected - actual.get(row.day).revenue)))) : null };
}

function watchFindings(watches, today, forecast, summary, history) {
  const items = [];
  for (const watch of watches) {
    if (!watch.enabled || (watch.until && watch.until < today)) continue;
    const sales = watch.metric === "monthlySales";
    const value = sales ? (forecast?.reliable ? forecast.month.expected : null) : summary.repairs.current.completed;
    if (!sales && history.length < 7) continue;
    if (value == null || (watch.direction === "above" ? value <= watch.threshold : value >= watch.threshold)) continue;
    const show = sales ? ttd : (num) => String(num);
    items.push({ key: "watch:" + watch.id, rule: "watch", category: "Watchlist", priority: watch.priority, title: watch.title,
      summary: show(value) + " is " + watch.direction + " your threshold of " + show(watch.threshold) + ".",
      next: sales ? "Review the forecast and recent pickup history." : "Review completed repairs from the seven complete business days.",
      date: today, verification: sales ? "Forecast" : "Calculated from records", calculation: { value, threshold: watch.threshold },
      evidence: [{ table: "Picked-up repairs", id: (sales ? forecast.history[0].day : shift(today, -7)) + " to " + shift(today, -1) }] });
  }
  return items;
}

export async function analyzeIntelligence(settings, now, previousForecasts) {
  const today = businessDate(now);
  const yesterday = shift(today, -1);
  const [items, history, summary, profit, suppliers, inventory, pipeline, recorded,cash] = await Promise.all([
    settings.operations ? operationalFindings(today, settings) : [],
    salesHistory(today),
    businessSummary({ from: shift(today, -7), to: yesterday }),
    repairProfitability({ from: shift(today, -56), to: yesterday }),
    settings.suppliers ? supplierProfiles(today) : null,
    settings.inventory ? inventoryRecommendations(settings) : null,
    settings.forecasting ? quotePipeline(today) : null,
    settings.anomalies ? recordedAnomalies(today) : [],
    settings.forecasting ? cashFlowForecast({now}) : null,
  ]);
  const forecast = settings.forecasting
    ? { ...buildForecast(history, today, settings.monthlySalesTarget, profit), pipeline } : null;
  const financial = financialFindings(history, today, forecast, settings, settings.anomalies, summary);
  const cashFindings=(cash?.financialRisks || []).map(r=>({key:"cash:"+r.code, rule:r.code,category:"Financial",priority:1,title:r.title,
    date:r.date,summary:ttd(r.impact)+" at risk. "+r.next,next:r.next,verification:r.confidence,evidence:r.records.map(id=>source("Financial record",id)),
    calculation:{amount:r.impact,expectedDate:r.date,reserve:cash.reserve}}));
  const findings = [...cashFindings,...items, ...financial, ...recorded, ...watchFindings(settings.watches, today, forecast, summary, history)];
  findings.sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key));
  const monthSales = history.filter((row) => row.day.startsWith(today.slice(0, 7)));
  return {
    findings, snapshot: { day: today, generatedAt: now.toISOString(),
      briefing: { repairs: summary.repairs.current, pricedPickups: history.slice(-7).reduce((n, row) => n + row.priced, 0),
        monthSales: currency(monthSales.reduce((total, row) => total + row.revenue, 0)),
        monthlySalesTarget: settings.monthlySalesTarget, period: summary.period, priorities: findings.slice(0, 6) },
      forecast, accuracy: evaluateForecasts(previousForecasts, history, today), inventory, suppliers,
      health: health(summary, profit, history, settings),
      finance: { period: summary.period, cash: summary.cash.current, expenses: summary.expenses.current,
        profit: profit.totals, profitPeriod: profit.period },
    },
  };
}

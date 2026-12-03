import { sql } from "../db.js";
import { listInvoices } from "../invoices.js";
import { addDays, dailyExpenses, resolveHorizon, salesForecast, todayLocal } from "../orin/forecast.js";
import { BUSINESS_TIMEZONE } from "../orin/config.js";
import { outstandingBalances, repairProfitability } from "../orin/metrics.js";
import { operatingDay, predictiveSettings } from "./store.js";
import { mean, projectRange, round, selectForecast } from "./statistics.js";

const total = (values) => values.reduce((sum, n) => sum + Number(n || 0), 0);
const TZ = BUSINESS_TIMEZONE;

function projectedFlow(values, days, active) {
  const model = selectForecast(values, days, { active, window: Math.min(days, 14), sparse: true });
  if (!model.available) return { available: false, estimate: null, range: { low: null, high: null }, observations: values.length };
  const estimate = round(total(model.daily));
  return { available: true, estimate, range: projectRange(model, estimate, active.filter(Boolean).length), model: model.method, observations: values.length };
}

export async function cashFlowForecast({ days = 30, now = new Date() } = {}) {
  const today = todayLocal(now);
  const horizon = Math.max(7, Math.min(60, Math.round(Number(days) || 30)));
  const through = addDays(today, horizon);
  const [ledger, settings, invoices, repairBalances, expenses] = await Promise.all([
    sql`SELECT to_char(occurred_at AT TIME ZONE ${TZ}, 'YYYY-MM-DD') AS day, account_type,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'deposit'), 0) AS deposits,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'withdrawal'), 0) AS withdrawals,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'deposit' AND COALESCE(transfer_id, '') = '' AND lower(category) NOT LIKE '%opening%'), 0) AS inflow,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'withdrawal' AND COALESCE(transfer_id, '') = ''), 0) AS outflow
         FROM bank_transactions WHERE deleted_at IS NULL
           AND occurred_at < ((${through}::date + 1)::timestamp AT TIME ZONE ${TZ})
         GROUP BY 1,2 ORDER BY 1`,
    predictiveSettings(),
    listInvoices(),
    outstandingBalances(),
    dailyExpenses(addDays(today, -90), addDays(today, -1)),
  ]);
  const usable = ledger.filter((row) => ["bank", "cash"].includes(row.account_type));
  const actualRows = usable.filter((row) => row.day <= today);
  const balanceOf = (type) => round(total(actualRows.filter((row) => row.account_type === type).map((row) => Number(row.deposits) - Number(row.withdrawals))));
  const bank = balanceOf("bank");
  const cash = balanceOf("cash");
  const liquid = actualRows.length ? round(bank + cash) : null;
  const recordedFuture = usable.filter((row) => row.day > today);
  const scheduledOutflow = round(total(recordedFuture.map((row) => row.outflow)));
  const scheduledInflow = round(total(recordedFuture.map((row) => row.inflow)));
  const historyStart = addDays(today, -120);
  const first = actualRows.find((row) => row.day >= historyStart && row.day < today)?.day;
  const flows = new Map();
  for (const row of actualRows) {
    if (row.day < historyStart || row.day >= today) continue;
    const previous = flows.get(row.day) || [0, 0];
    flows.set(row.day, [previous[0] + Number(row.inflow), previous[1] + Number(row.outflow)]);
  }
  const inflows = [], outflows = [];
  if (first) for (let day = first; day < today; day = addDays(day, 1)) {
    const [income, spend] = flows.get(day) || [0, 0];
    inflows.push(income); outflows.push(spend);
  }
  const active = Array.from({ length: horizon }, (_, i) => operatingDay(settings, addDays(today, i + 1)));
  const inward = projectedFlow(inflows, horizon, active);
  // Fixed expenses and bank entries can land on a day the shop is closed.
  const outward = projectedFlow(outflows, horizon, []);
  const commitmentsSet = [settings.payrollReserve, settings.otherCommitments, settings.supplierCommitments].every((v) => v != null);
  const commitments = round(total([settings.payrollReserve, settings.otherCommitments, settings.supplierCommitments]));
  // Known future outflows and typical spending can cover the same obligation.
  // Use the greater of them. Manual commitments explicitly reserve extra cash.
  const plannedOutflow = (forecast) => Math.max(scheduledOutflow, forecast);
  const estimate = liquid == null || !inward.available || !outward.available ? null
    : round(liquid + Math.max(inward.estimate, scheduledInflow) - plannedOutflow(outward.estimate) - commitments);
  const low = liquid != null && inward.range.low != null && outward.range.high != null
    ? round(liquid + Math.max(inward.range.low, scheduledInflow) - plannedOutflow(outward.range.high) - commitments) : null;
  const high = liquid != null && inward.range.high != null && outward.range.low != null
    ? round(liquid + Math.max(inward.range.high, scheduledInflow) - plannedOutflow(outward.range.low) - commitments) : null;
  // Spend against recorded liquidity without promising projected collections.
  const safeToSpend = commitmentsSet && liquid != null && outward.range.high != null
    ? round(Math.max(0, liquid - plannedOutflow(outward.range.high) - commitments)) : null;
  const overdueInvoices = invoices.filter((invoice) => invoice.balanceDue > 0 && invoice.dueDate && invoice.dueDate < today);
  const dueInvoices = invoices.filter((invoice) => invoice.balanceDue > 0 && invoice.dueDate >= today && invoice.dueDate <= through);
  const linkedRepairs = new Set(invoices.flatMap((invoice) => invoice.ticketIds || []));
  const recentMargin = await repairProfitability({ from: addDays(today, -90), to: addDays(today, -1) });
  const margin = recentMargin.totals.reliable ? recentMargin.totals.grossMarginPercent : null;
  const expenseLevel = expenseBreakEven(expenses, recentMargin.totals, horizon);
  return {
    generatedAt: now.toISOString(), from: addDays(today, 1), through, days: horizon,
    actual: { bank, cash, liquid, daysRecorded: actualRows.length },
    expectedCashIn: inward.estimate, expectedCashOut: outward.estimate, projectedBalance: estimate,
    conservativeBalance: low, optimisticBalance: high,
    reserved: { ...Object.fromEntries(["payrollReserve", "otherCommitments", "supplierCommitments"].map((key) => [key, settings[key]])), configured: commitmentsSet },
    scheduled: { inflow: scheduledInflow, outflow: scheduledOutflow },
    safeToSpend, inventoryCapacity: safeToSpend == null ? null : Math.min(safeToSpend, settings.inventoryBudget ?? safeToSpend),
    receivables: {
      overdueInvoices: round(total(overdueInvoices.map((invoice) => invoice.balanceDue))),
      invoicesDueDuringPeriod: round(total(dueInvoices.map((invoice) => invoice.balanceDue))),
      repairsCollectedOwing: repairBalances.collectedButOwing.total,
      repairsReadyOwing: repairBalances.readyAndOwing.total,
      unlinkedRepairExamples: [...repairBalances.collectedButOwing.largest, ...repairBalances.readyAndOwing.largest]
        .filter((repair) => !linkedRepairs.has(repair.id)).map(({ id, device, owed }) => ({ id, device, owed })).slice(0, 8),
    },
    ...expenseLevel, recordedRepairGrossMarginPercent: margin,
    notes: ["Cash and bank balances use the ledger. Transfers and opening balances are excluded from historical cash-in demand estimates.",
      "Receivables and predicted repairs may overlap with normal cash receipts and are not added to the projection.",
      "Reserve amounts are extra cash to set aside beyond routine outflows. A pending parts-order payment flag refers to customer collection.",
      "Safe-to-spend requires recorded liquidity, enough withdrawal history for a range and all three reserve amounts. It assumes no future receipts."],
  };
}

function expenseBreakEven(expenses, repairs, horizon) {
  const expense = total([...expenses.values()]);
  const reliable = repairs.reliable && repairs.grossMarginPercent > 0;
  const overhead = reliable ? Math.max(0, expense - repairs.directCost) : null;
  const operatingExpenseEstimate = overhead == null ? null : round(overhead / 90 * horizon);
  return {
    operatingExpenseEstimate,
    repairSalesBreakEven: operatingExpenseEstimate == null ? null : round(operatingExpenseEstimate / (repairs.grossMarginPercent / 100)),
    breakEvenBasis: "Recorded repair margin and recorded overhead proxy. Confirm mixed product costs and delivery fees before relying on this estimate.",
  };
}

export function financialScenario(base, input = {}) {
  const n = (key, min = 0, max = 1e9) => {
    const value = Number(input[key] ?? 0);
    if (!Number.isFinite(value) || value < min || value > max) throw new Error("Enter valid scenario amounts and percentages.");
    return value;
  };
  const inventory = n("inventory"), advertising = n("advertising"), payroll = n("payroll");
  const delayed = Math.min(n("delayPurchases"), base.scheduled.outflow);
  const priceChange = n("priceChangePercent", -100, 100);
  const volumeChange = n("salesVolumeChangePercent", -100, 100);
  if ((priceChange || volumeChange) && (input.cashSalesExposurePercent == null || input.cashSalesExposurePercent === "")) {
    throw new Error("Enter the share of cash receipts affected by the price or volume change.");
  }
  const salesExposure = n("cashSalesExposurePercent", 0, 100) / 100;
  const adjustedSales = base.expectedCashIn == null ? null
    : round(base.expectedCashIn * salesExposure * ((1 + priceChange / 100) * (1 + volumeChange / 100) - 1));
  const cashDelta = priceChange || volumeChange ? adjustedSales == null ? null : round(adjustedSales - inventory - advertising - payroll + delayed)
    : round(-inventory - advertising - payroll + delayed);
  const projectedBalance = cashDelta == null || base.projectedBalance == null ? null : round(base.projectedBalance + cashDelta);
  return {
    days: base.days, assumedCashSalesExposurePercent: salesExposure * 100, inventory, advertising, payroll, delayed,
    priceChangePercent: priceChange, salesVolumeChangePercent: volumeChange,
    estimatedCashDelta: cashDelta, startingCash: base.actual.liquid, baselineProjectedBalance: base.projectedBalance,
    projectedBalance, shortage: projectedBalance == null ? null : Math.max(0, -projectedBalance),
    notes: ["Simulation only. Costs are entered for the selected period. Price and volume changes apply only to the share of projected receipts you mark as sales.",
      "Delay is capped at recorded future outflows. Advertising and hiring have no assumed sales lift. Purchases or payments are never recorded by this calculation."],
  };
}

export async function salesTargetRecoveryPlan({ basis = "repairs", now = new Date(), forecast, pipeline } = {}) {
  const settings = await predictiveSettings();
  const fc = forecast || await salesForecast({ horizon: "thisMonth", basis, now });
  const end = resolveHorizon("thisMonth", fc.today).to;
  const remainingDays = Array.from({ length: Math.max(0, Math.round((Date.parse(end) - Date.parse(fc.today)) / 86400000) + 1) }, (_, i) => addDays(fc.today, i))
    .filter((day) => operatingDay(settings, day)).length;
  const [actualExpenses, profits, leads] = await Promise.all([
    dailyExpenses(fc.period.from, fc.today),
    repairProfitability({ from: addDays(fc.today, -90), to: addDays(fc.today, -1) }),
    sql`SELECT id, device, issue, quoted_amount, follow_up_date
      FROM leads WHERE deleted_at IS NULL AND status IN ('Quoted','Follow-up') AND COALESCE(quoted_amount,0) > 0
      ORDER BY follow_up_date ASC NULLS LAST, quoted_amount DESC LIMIT 8`,
  ]);
  const goal = (target, actual, estimate) => {
    const remaining = target == null ? null : round(Math.max(0, target - actual));
    return { target, actual, estimate, remaining, requiredDaily: remaining == null || !remainingDays ? null : round(remaining / remainingDays),
      predictedShortfall: estimate == null || target == null ? null : round(Math.max(0, target - estimate)) };
  };
  const revenue = goal(settings.revenueTarget, fc.forecast.actualToDate, fc.prediction.available ? fc.forecast.figure : null);
  const netProfit = goal(settings.profitTarget, round(fc.forecast.actualToDate - total([...actualExpenses.values()])), fc.profitability.projectedNetProfit);
  const perRepair = profits.totals.reliable ? profits.totals.averageProfitPerKnownRepair : null;
  const extraRepairsNeeded = perRepair > 0 && netProfit.predictedShortfall != null ? Math.ceil(netProfit.predictedShortfall / perRepair) : null;
  return {
    period: fc.period, basis: fc.basisLabel, remainingDays, revenue, netProfit, extraRepairsNeeded,
    repairOpportunities: (pipeline?.repairs || []).filter((r) => r.weightedProfit > 0).slice(0, 6),
    quoteFollowUps: leads.map((row) => ({ id: row.id, device: row.device, issue: row.issue, quoted: Number(row.quoted_amount), due: row.follow_up_date })),
    notes: ["Profit here is sales less recorded expenses. Extra repairs use the average direct profit of cost-confirmed repairs and are indicative.",
      "The shop-wide targets apply to the selected sales measure. Quotes and open repairs are opportunities, not guaranteed or additive revenue."],
  };
}

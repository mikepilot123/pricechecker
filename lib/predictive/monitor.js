import { saveCashSnapshot } from "../financial/repair-hub.js";
import { sql } from "../db.js";
import { addDays, dailyExpenses, dailySales, salesForecast, saveForecastVintage, todayLocal } from "../orin/forecast.js";
import { BUSINESS_TIMEZONE } from "../orin/config.js";
import { workInProgress } from "../orin/metrics.js";
import { cashFlowForecast, salesTargetRecoveryPlan } from "./finance.js";
import { inventoryDemandForecast } from "./restock.js";
import { repairCompletionPredictions } from "./pipeline.js";
import { names, mean, quantile, round } from "./statistics.js";
import { dailyRiskSnapshot, predictiveSettings, saveDailyRisks } from "./store.js";

export async function assessCompletedForecasts(now = new Date()) {
  const today = todayLocal(now);
  const rows = await sql`
    SELECT basis, to_char(period_from, 'YYYY-MM-DD') AS from, to_char(period_to, 'YYYY-MM-DD') AS to,
           to_char(cutoff, 'YYYY-MM-DD') AS cutoff, model_version, prediction
    FROM predictive_forecasts WHERE assessment IS NULL AND period_to < ${today}::date
    ORDER BY period_to ASC LIMIT 120
  `;
  if (!rows.length) return 0;
  const series = new Map(await Promise.all([...new Set(rows.map((r) => r.basis))].map(async (basis) => {
    const from = rows.filter((row) => row.basis === basis).map((row) => row.from).sort()[0];
    return [basis, await dailySales(basis, from, today)];
  })));
  await sql.transaction(rows.map((r) => {
    let actual = 0;
    for (const [day, value] of series.get(r.basis)) if (day >= r.from && day <= r.to) actual += value;
    const { figure, low, high } = r.prediction;
    const assessment = { actual: round(actual), error: round(figure - actual), covered: low == null || high == null ? null : actual >= low && actual <= high };
    return sql`UPDATE predictive_forecasts SET assessment = ${JSON.stringify(assessment)}::jsonb, assessed_at = now()
       WHERE basis = ${r.basis} AND period_from = ${r.from}::date AND period_to = ${r.to}::date
         AND cutoff = ${r.cutoff}::date AND model_version = ${r.model_version} AND assessment IS NULL`;
  }));
  return rows.length;
}

export async function forecastAccuracy({ basis = "repairs" } = {}) {
  const b = basis === "invoiced" ? "invoiced" : "repairs";
  const rows = await sql`
    SELECT to_char(period_from, 'YYYY-MM-DD') AS from, to_char(period_to, 'YYYY-MM-DD') AS to,
           to_char(cutoff, 'YYYY-MM-DD') AS cutoff, generated_at, model_version, prediction, assessment
    FROM predictive_forecasts WHERE basis = ${b} AND assessment IS NOT NULL
    ORDER BY period_to DESC, cutoff DESC LIMIT 120
  `;
  const grouped = new Map();
  // Keep measures and period sizes separate, and use one vintage per period
  // in the headline scores so overlapping revisions don't overweight it.
  const unique = new Set();
  for (const r of rows) {
    const strategy = r.from === r.to ? "day" : (Date.parse(r.to) - Date.parse(r.from)) / 86400000 === 6 ? "week" : "month or longer";
    const key = r.from + ":" + r.to;
    if (unique.has(key)) continue;
    unique.add(key);
    if (!grouped.has(strategy)) grouped.set(strategy, []);
    grouped.get(strategy).push(r.assessment);
  }
  const metrics = [...grouped].map(([period, scores]) => {
    const mae = mean(scores.map((s) => Math.abs(s.error)));
    const actual = mean(scores.map((s) => Math.abs(s.actual)));
    const bounds = scores.filter((s) => s.covered != null);
    return { period, samples: scores.length, mae: round(mae), rmse: round(Math.sqrt(mean(scores.map((s) => s.error ** 2)))),
      bias: round(mean(scores.map((s) => s.error))), wape: actual > 0 ? round(100 * mae / actual) : null,
      coverage: bounds.length ? round(100 * mean(bounds.map((s) => Number(s.covered)))) : null };
  });
  return {
    basis: b, assessed: rows.length, metrics,
    recent: rows.slice(0, 16).map((r) => ({ from: r.from, to: r.to, cutoff: r.cutoff, generatedAt: r.generated_at,
      model: names[r.prediction.method] || r.prediction.method, version: r.model_version, figure: r.prediction.figure,
      low: r.prediction.low, high: r.prediction.high, ...r.assessment })),
    notes: ["Metrics use the latest assessed forecast per period. Longer lead times and overlapping calendar periods can have different error distributions.",
      "Actuals are recorded when a period closes. Later adjustments to a closed period do not rewrite a scored forecast."],
  };
}

export async function buildBusinessRisks({ cash, target, inventory, includeInventory = true, now = new Date() } = {}) {
  const today = todayLocal(now);
  const yesterday = addDays(today, -1);
  const lookback = addDays(today, -42);
  const [flow, goal, stock, wip, expenses, signals] = await Promise.all([
    cash || cashFlowForecast({ now }),
    target || salesTargetRecoveryPlan({ now }),
    inventory || (includeInventory ? inventoryDemandForecast({ now }).catch(() => null) : null),
    workInProgress(),
    dailyExpenses(lookback, yesterday),
    sql`
      SELECT
        (SELECT COUNT(*) FROM parts_orders WHERE deleted_at IS NULL AND status IN ('ordered','backordered')
            AND ordered_at < ${addDays(today, -14)}::date::timestamp AT TIME ZONE ${BUSINESS_TIMEZONE}) AS late_parts,
        (SELECT COUNT(*) FROM leads WHERE deleted_at IS NULL AND status IN ('Quoted','Follow-up')
            AND COALESCE(follow_up_date, created_at::date) <= ${today}::date) AS quotes,
        (SELECT COUNT(*) FROM tickets WHERE deleted_at IS NULL AND created_at >= (${addDays(today, -7)}::date::timestamp AT TIME ZONE ${BUSINESS_TIMEZONE})
            AND created_at < (${today}::date::timestamp AT TIME ZONE ${BUSINESS_TIMEZONE})) AS recent_intake,
        (SELECT COUNT(*) FROM tickets WHERE deleted_at IS NULL AND created_at >= (${addDays(today, -35)}::date::timestamp AT TIME ZONE ${BUSINESS_TIMEZONE})
            AND created_at < (${addDays(today, -7)}::date::timestamp AT TIME ZONE ${BUSINESS_TIMEZONE})) AS prior_intake
    `,
  ]);
  const risks = [];
  const add = (code, title, detail, action, severity = "watch", impact = null, confidence = "recorded") => risks.push({ code, title, detail, action, severity, impact, confidence });
  if (goal.revenue.predictedShortfall > 0) add("sales_target", "Sales target at risk", "Projected sales are below the configured monthly target.", "recovery", "high", goal.revenue.predictedShortfall, "forecast");
  if (goal.netProfit.predictedShortfall > 0) add("profit_target", "Profit target at risk", "Projected net profit is below the configured monthly target.", "recovery", "high", goal.netProfit.predictedShortfall, "forecast");
  for (const r of flow.financialRisks || []) add(r.code,r.title,r.next,"cash",r.severity,r.impact,r.confidence);
  if (!flow.financialRisks?.length && flow.conservativeBalance < 0) add("cash_shortage", "Possible cash shortfall", "The conservative cash scenario goes below zero.", "cash", "high", Math.abs(flow.conservativeBalance), "forecast");
  if (flow.reserved.payrollReserve > 0 && flow.unrestricted != null && flow.unrestricted < flow.reserved.payrollReserve) {
    add("payroll_reserve", "Payroll reserve underfunded", "Recorded unrestricted cash is below the configured payroll reserve.", "cash", "high", flow.reserved.payrollReserve - flow.unrestricted);
  }
  if (wip.overdue.length) add("overdue_repairs", "Repairs past their due date", `${wip.overdue.length} listed repairs are past due.`, "repairs");
  if (flow.receivables.overdueInvoices > 0) add("receivables", "Overdue invoices", "Recorded invoice balances passed their due dates.", "cash", "watch", flow.receivables.overdueInvoices);
  const [counts] = signals;
  if (Number(counts.quotes)) add("quotes", "Quotes to follow up", `${counts.quotes} quoted leads have a follow-up due or no date.`, "followups");
  if (Number(counts.late_parts)) add("parts_wait", "Check parts deliveries", `${counts.late_parts} open order lines are at least 14 days old.`, "restock");
  const lowStock = stock?.recommendations.filter((r) => r.stockoutInDays != null && r.stockoutInDays < (r.leadDays || 1)) || [];
  if (lowStock.length) add("stockout", "Stock shortage risk", `${lowStock.length} parts may run short before their typical delivery window.`, "restock", "watch", null, "forecast");
  const earlier = [...expenses].filter(([day]) => day < yesterday).map(([, value]) => value);
  const expense = expenses.get(yesterday) || 0;
  if (earlier.length >= 14 && expense > Math.max(2 * quantile(earlier, 0.5), 1.4 * quantile(earlier, 0.9))) {
    add("expense_spike", "Unusual daily expenses", "Yesterday’s recorded expenses exceeded the recent spending range.", "cash", "watch", expense, "historical comparison");
  }
  const previous = Number(counts.prior_intake) / 4;
  if (previous >= 10 && Math.abs(Number(counts.recent_intake) - previous) / previous >= 0.4) {
    add("intake_change", "Repair demand shifted", "Seven-day check-ins changed by at least 40% against the previous four-week average.", "repairs", "watch", null, "historical comparison");
  }
  if (goal.netProfit.actual > 0 && goal.netProfit.estimate != null && goal.netProfit.estimate < goal.netProfit.actual && goal.remainingDays > 0) {
    add("profit_decline", "Projected profit may decline", "Remaining recorded expenses could outweigh remaining sales.", "recovery", "watch", goal.netProfit.actual - goal.netProfit.estimate, "forecast");
  }
  const rank = { high: 0, watch: 1 };
  return { date: today, generatedAt: now.toISOString(), inventoryChecked: !!stock,
    risks: risks.sort((a, b) => rank[a.severity] - rank[b.severity] || (b.impact || 0) - (a.impact || 0)) };
}

export async function predictiveOverview({ basis = "repairs", now = new Date(), ctx } = {}) {
  const [settings, pipeline, cash, accuracy, savedRisks] = await Promise.all([
    predictiveSettings(), repairCompletionPredictions({ now }), cashFlowForecast({ now }), forecastAccuracy({ basis }), dailyRiskSnapshot(),
  ]);
  const target = await salesTargetRecoveryPlan({ basis, now, pipeline, ctx });
  const risks = await buildBusinessRisks({ cash, target, includeInventory: false, now });
  if (!ctx?.hidden?.includes("partsOrders") && savedRisks?.date === risks.date) {
    risks.inventoryChecked = savedRisks.inventoryChecked;
    const shortage = savedRisks.risks?.find((risk) => risk.code === "stockout");
    if (shortage) risks.risks.push(shortage);
  }
  if (ctx?.hidden?.includes("partsOrders")) risks.risks = risks.risks.filter((risk) => risk.action !== "restock");
  if (ctx?.hidden?.includes("targets")) risks.risks = risks.risks.filter((risk) => risk.action !== "recovery");
  return { settings, pipeline, cash, target: ctx?.hidden?.includes("targets") ? null : target, accuracy, risks };
}

export async function runPredictiveMaintenance({ now = new Date() } = {}) {
  const today = todayLocal(now);
  const previous = await dailyRiskSnapshot();
  if (previous?.date === today) return { date: today, reused: true, risks: previous.risks.length };
  // Keep runtime deterministic and bounded. Dashboard reads can record any
  // additional basis/horizon viewed by an owner.
  // Pre-period vintages give the weekly comparison a fallback if Sunday is missed.
  const scheduledForecasts = [["today", "invoiced"], ["thisWeek", "repairs"], ["thisMonth", "repairs"],
    ["nextWeek", "invoiced"], ["nextWeek", "repairs"]];
  const results = await Promise.allSettled([
    ...scheduledForecasts.map(async ([horizon, basis]) => {
      const fc = await salesForecast({ horizon, basis, now });
      await saveForecastVintage(fc);
    }),
    assessCompletedForecasts(now),
    cashFlowForecast({now,days:90}).then(async cash=>{ await saveCashSnapshot(cash); return buildBusinessRisks({now,cash}); }),
  ]);
  const [assessment, snapshot] = results.slice(scheduledForecasts.length);
  if (snapshot.status === "fulfilled" && results.every((r) => r.status === "fulfilled")) await saveDailyRisks(snapshot.value);
  return { date: today, snapshots: results.slice(0, scheduledForecasts.length).filter((r) => r.status === "fulfilled").length,
    assessed: assessment.status === "fulfilled" ? assessment.value : 0, failures: results.filter((r) => r.status === "rejected").length,
    risks: snapshot.status === "fulfilled" ? snapshot.value.risks.length : 0 };
}

import { dailyShare, funding, project } from "../financial/core.js";
import { shopCashInputs, obligationsFor, cashOpportunities } from "../financial/repair-hub.js";
import { sql } from "../db.js";
import { listInvoices } from "../invoices.js";
import { addDays, dailyExpenses, resolveHorizon, salesForecast, todayLocal } from "../orin/forecast.js";
import { BUSINESS_TIMEZONE } from "../orin/config.js";
import { outstandingBalances, repairProfitability } from "../orin/metrics.js";
import { operatingDay, predictiveSettings } from "./store.js";
import { mean, projectRange, round, selectForecast } from "./statistics.js";

const total = (values) => values.reduce((sum, n) => sum + Number(n || 0), 0);
const TZ = BUSINESS_TIMEZONE;

// Spread a flat forecast over the week the way recorded activity falls
// (shrunk toward an even split while evidence is thin). k = 0 is the first
// step after the last observation.
export function weekdayShape(values, daily) {
  const recent = values.slice(-84), overall = mean(recent);
  if (recent.length < 21 || !(overall > 0)) return daily;
  return daily.map((v, k) => {
    const same = recent.filter((_, i) => i % 7 === (recent.length + k) % 7);
    const weight = same.length / (same.length + 4);
    return v * (1 + weight * (mean(same) / overall - 1));
  });
}

export function projectedFlow(values, days, active) {
  // Takings land most days, so the full model set (including the weekday run
  // rate) applies. Lumpier, occasional flows use the intermittent models.
  const sparse = values.filter((v) => v > 0).length < values.length / 2;
  // History ends yesterday, so the model's first step is today. Today's
  // activity is already in the opening balance: forecast one extra step and
  // drop it, so day 1 of the result is tomorrow.
  const model = selectForecast(values, days + 1, { active: active.length ? [true, ...active] : [], window: Math.min(days, 14), sparse });
  if (!model.available) return { available: false, estimate: null, range: { low: null, high: null }, observations: values.length };
  const shaped = sparse || ["incumbent", "seasonal"].includes(model.method) ? model.daily : weekdayShape(values, model.daily);
  const daily = shaped.slice(1);
  const estimate = round(total(daily));
  return { available: true, estimate, daily, range: projectRange(model, estimate, active.length ? active.filter(Boolean).length : days), model: model.method, observations: values.length };
}

export async function cashFlowForecast({ days, now = new Date() } = {}) {
  const today = todayLocal(now);
  const inputs = await shopCashInputs(today);
  const horizon = Math.max(7, Math.min(90, Math.round(Number(days) || inputs.settings.days)));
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
  const {bank, inDrawer:cash, available, canSpend, hasBalances} = inputs.money;
  const liquid = hasBalances ? available : null;
  const unrestricted = hasBalances ? canSpend : null;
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
  const reserve = round(commitments + inputs.settings.reserve);
  const warnings = [];
  if (!inputs.money.drawer) warnings.push("Drawer uses ledger cash. No physical count has been recorded.");
  else if (inputs.money.drawer.count.date < addDays(today,-7)) warnings.push("The latest drawer count is over seven days old.");
  if (!commitmentsSet) warnings.push("Enter extra payroll, supplier and other reserves in Forecast settings, including zero where appropriate.");
  const unknownCosts = inputs.orders.filter(o=>!o.quote).length;
  if (unknownCosts) warnings.push(unknownCosts + " open custom orders need landed-cost estimates.");
  if (!inward.available || !outward.available || outward.range.high == null) warnings.push("Cash history is insufficient for a reliable spending limit. Projections show available evidence only.");
  const planned = obligationsFor(inputs,today,through);
  // Recurring obligations the owner marks as already paid in recent months
  // are inside the historical spending baseline. Take their average daily
  // cost out of it so the dated payment is not counted twice.
  const inHistory = inputs.obligations.filter((o) => o.cadence > 0 && (o.inHistory ?? true));
  const coveredDaily = total(inHistory.map(dailyShare));
  const ratio = (edge, estimate) => edge == null || !(estimate > 0) ? null : edge / estimate;
  const inLow = ratio(inward.range.low, inward.estimate), inHigh = ratio(inward.range.high, inward.estimate);
  const outLow = ratio(outward.range.low, outward.estimate), outHigh = ratio(outward.range.high, outward.estimate);
  const daily = active.map((_,i)=>{
    const day=addDays(today,i+1);
    const evidence=inputs.inflows.filter(x=>x.day===day);
    const weighted=total(evidence.map(x=>x.amount*x.probability));
    const historicalIn=inward.daily?.[i] || 0, baseOut=outward.daily?.[i] || 0;
    const net=(value)=>Math.max(0,value-coveredDaily);
    // Range edges keep the weekday shape of the expected path. Without a
    // validated range, conservative receipts fall back to scheduled ledger entries.
    return {day,evidence,historicalIn,expectedIn:Math.max(historicalIn,weighted),
      lowIn:inLow==null?0:historicalIn*inLow, highIn:Math.max(historicalIn*(inHigh ?? 1),weighted),
      expectedOut:net(baseOut), highOut:net(baseOut*(outHigh ?? 1)), lowOut:net(baseOut*(outLow ?? 1))};
  });
  const projection=project({opening:unrestricted, reserve, historyReady:commitmentsSet && !unknownCosts && inward.available && outward.range.high!=null,
    daily,confirmed:recordedFuture,obligations:planned});
  const closing=projection.rows.at(-1);
  // Past balances come straight from the ledger (bank + cash), shifted by
  // today's difference to unrestricted cash so the line meets the projection.
  const history=[];
  if (unrestricted!=null) {
    const byDay=new Map(); let running=0;
    for (const row of actualRows) { running+=Number(row.deposits)-Number(row.withdrawals); byDay.set(row.day,running); }
    const shiftBy=unrestricted-running;
    let last=null;
    for (const row of actualRows) if (row.day<addDays(today,-30)) last=byDay.get(row.day);
    for (let day=addDays(today,-30); day<=today; day=addDays(day,1)) {
      if (byDay.has(day)) last=byDay.get(day);
      if (last!=null) history.push({day,balance:round(last+shiftBy)});
    }
  }
  const estimate=closing.expected, low=closing.conservative, high=closing.optimistic, safeToSpend=projection.safe;
  const overdueInvoices = invoices.filter((invoice) => invoice.balanceDue > 0 && invoice.dueDate && invoice.dueDate < today);
  const dueInvoices = invoices.filter((invoice) => invoice.balanceDue > 0 && invoice.dueDate >= today && invoice.dueDate <= through);
  const linkedRepairs = new Set(invoices.flatMap((invoice) => invoice.ticketIds || []));
  const recentMargin = await repairProfitability({ from: addDays(today, -90), to: addDays(today, -1) });
  const margin = recentMargin.totals.reliable ? recentMargin.totals.grossMarginPercent : null;
  const expenseLevel = expenseBreakEven(expenses, recentMargin.totals, horizon);
  const protectedTickets=new Set(inputs.orders.map(o=>o.ticketId).filter(Boolean));
  const recoverable=[
    ...invoices.filter(i=>i.balanceDue>0 && (!i.currency || i.currency==="TTD") && !(i.ticketIds || []).some(id=>protectedTickets.has(id))).map(i=>({id:i.id,label:"Follow up invoice "+(i.number || i.id),type:"invoice",amount:i.balanceDue})),
    ...[...repairBalances.collectedButOwing.largest,...repairBalances.readyAndOwing.largest].filter(r=>!linkedRepairs.has(r.id) && !protectedTickets.has(r.id)).map(r=>({id:r.id,label:"Follow up repair "+r.device,type:"repair",amount:r.owed}))
  ];
  const recovery=cashOpportunities(inputs,recoverable,projection,today);
  const financialRisks=[];
  function risk(code,title,impact,date,confidence,records,next) {
    financialRisks.push({code,title,impact,date,confidence,records,next,severity:"high",status:"open"});
  }
  if (projection.gap>0) risk("reserve_gap","Projected cash below reserve",projection.gap,projection.lowestDate || today,"forecast",planned.map(r=>r.id),"Review the recovery plan and upcoming payments.");
  if (unrestricted<0) risk("deposits","Protected deposits exceed available money",-unrestricted,today,"recorded",inputs.orders.map(o=>o.id),"Reconcile the drawer, bank and open deposits.");
  for(const o of inputs.orders.filter(o=>o.quote?.capital>0)) risk("funding-"+o.id,"Custom order needs operating capital",o.quote.capital,o.quote.due,"estimate",[o.id],"Review the supplier quote and deposit before purchase.");
  const late=inputs.cards.filter(c=>c.day<addDays(today,-3));
  if(late.length) risk("late_card","Card payouts awaiting collection",round(total(late.map(c=>c.amount))),today,"recorded",late.map(c=>c.id),"Reconcile the card payout before relying on these funds.");
  return {
    generatedAt: now.toISOString(), from: addDays(today, 1), through, days: horizon,
    actual: { bank, cash, liquid, daysRecorded: new Set(actualRows.map((row) => row.day)).size }, history,
    lowestDate: projection.lowestDate, belowReserve: projection.belowReserve, expectedBelowReserve: projection.expectedBelowReserve,
    baseline: { inflowModel: inward.model || null, outflowModel: outward.model || null, coveredDaily: round(coveredDaily), inHistory: inHistory.map((o) => o.id) },
    forecastSettings: settings,
    upcomingObligations:round(total(projection.rows.map(r=>r.scheduledOut))),
    totalReceivables:round(total(recoverable.map(r=>r.amount))),
    unrestricted, protectedDeposits:inputs.money.allocated, drawerSource:inputs.money.source, lastCount:inputs.money.drawer?.count,
    expectedReceipts:inputs.inflows, pendingCards:round(total(inputs.cards.filter(c=>!c.settled).map(c=>c.amount))), settledOwed:round(total(inputs.cards.filter(c=>c.settled).map(c=>c.amount))),
    funding:{rate:inputs.rate,orders:inputs.orders,additionalCapital:round(total(inputs.orders.map(o=>o.quote?.capital))),unknownCosts},
    reserve, config:inputs.settings, obligations:inputs.obligations, daily:projection.rows, lowest:projection.lowest, gap:projection.gap, financialRisks,recovery,
    expensePatterns:inputs.expenses, warnings, capitalAllocation:{ available:safeToSpend, recommendation:safeToSpend>0?"Protect the reserve first. Evaluate purchases against incremental contribution.":"Retain cash until commitments are covered and reconciled." },
    expectedCashIn:round(total(projection.rows.map(r=>r.inflow))), expectedCashOut:round(total(projection.rows.map(r=>r.outflow))), projectedBalance: estimate,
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
    notes: [...warnings,"Opening funds use the drawer plus bank less open customer deposits. Confirmed obligations should exclude amounts already scheduled on the ledger or reserved separately.",
      "Recurring obligations marked as already paid in recent months are taken out of the historical spending baseline, then added back on their due dates.",
      "Collections and card payouts overlap with historical receipts. Recovery uses illustrative collection probabilities and credits only the portion above expected receipts through the deadline.",
      "Conservative cash uses the low edge of the validated receipts range and the high edge of spending. Without a validated range it counts only scheduled receipts. Historical estimates are combined with verified daily flows using the larger amount. Funding estimates retain the configured effective supplier rate."],
  };
}

function expenseBreakEven(expenses, repairs, horizon) {
  const expense = total([...expenses.values()]);
  const reliable = repairs.reliable && repairs.grossMarginPercent > 0;
  const overhead = reliable ? Math.max(0, expense - repairs.directCost) : null;
  const operatingExpenseEstimate = overhead == null ? null : round(overhead / 90 * horizon);
  return {
    operatingExpenseEstimate, dailyBreakEvenContribution:overhead==null?null:round(overhead/90),
    monthlyBreakEvenContribution:overhead==null?null:round(overhead/90*30),
    requiredMonthlyRepairs:overhead==null || !(repairs.averageProfitPerKnownRepair>0)?null:Math.ceil(overhead/3/repairs.averageProfitPerKnownRepair),
    requiredContributionPerRepair:overhead==null || !repairs.repairs?null:round(overhead/repairs.repairs),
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
  const inventory = n("inventory"), advertising = n("advertising",-1e9), payroll = n("payroll",-1e9);
  const refunds=n("refunds"), early=n("supplierEarly"), depositIncrease=n("extraProtectedDeposits");
  const fx=n("fxIncreasePercent"), cardDelay=Math.min(n("cardDelay"),(base.settledOwed || 0)+(base.pendingCards || 0));
  const revisedOrders=base.funding.orders.filter(o=>o.quote && o.quote.due<=base.through).sort((a,b)=>a.quote.due.localeCompare(b.quote.due));
  let newDeposits=depositIncrease;
  const orderChanges = revisedOrders.map(o=>{
    const needed=funding(o.quote,base.funding.rate*(1+fx/100),o).capital;
    const added=Math.min(newDeposits,needed);
    newDeposits=round(newDeposits-added);
    return {day:o.quote.due<base.from?base.from:o.quote.due,delta:round(needed-o.quote.capital-added)};
  });
  const fxCost=round(total(orderChanges.map(o=>o.delta))+depositIncrease-newDeposits);
  const delayed = n("delayPurchases");
  const priceChange = n("priceChangePercent", -100, 100);
  const volumeChange = n("salesVolumeChangePercent", -100, 100);
  if ((priceChange || volumeChange) && (input.cashSalesExposurePercent == null || input.cashSalesExposurePercent === "")) {
    throw new Error("Enter the share of cash receipts affected by the price or volume change.");
  }
  const salesExposure = n("cashSalesExposurePercent", 0, 100) / 100;
  const adjustedSales = base.expectedCashIn == null ? null
    : round(base.expectedCashIn * salesExposure * ((1 + priceChange / 100) * (1 + volumeChange / 100) - 1));
  const saleDelta=adjustedSales || 0;
  const firstDayCost=round(inventory+advertising+payroll+refunds+early);
  let deferred=0, delayedCards=0, cumulative=-firstDayCost, protectionDelta=-firstDayCost;
  const rows=base.daily.map(r=>{
    const postpone=Math.min(Math.max(0,delayed-deferred),Math.min(r.deferrable,total(r.obligations.filter(o=>o.flexible).map(o=>o.amount))));
    deferred+=postpone;
    const payout=Math.min(Math.max(0,cardDelay-delayedCards),r.attributableCardInflow);
    const costChange=round(total(orderChanges.filter(o=>o.day===r.day).map(o=>o.delta)));
    delayedCards+=payout;
    const salesChange=base.expectedCashIn?saleDelta*r.inflow/base.expectedCashIn:0;
    cumulative=round(cumulative+postpone-payout+salesChange-costChange);
    protectionDelta=round(protectionDelta+postpone-costChange);
    return {day:r.day, baseline:r.expected, revised:r.expected==null?null:round(r.expected+cumulative), conservative:r.conservative==null?null:round(r.conservative+protectionDelta)};
  });
  const cashDelta=cumulative, projectedBalance=rows.at(-1).revised;
  const lowest=base.unrestricted==null?null:Math.min(base.unrestricted,...rows.map(r=>r.conservative));
  return {
    rows,lowest, fundingGap:lowest==null?null:round(Math.max(0,base.reserve-lowest)), incrementalCost:fxCost,extraProtectedDeposits:depositIncrease, additionalDepositsUsed:round(depositIncrease-newDeposits),
    profitImpact:priceChange || volumeChange || refunds || fxCost ? null : round(-advertising-payroll),
    days: base.days, assumedCashSalesExposurePercent: salesExposure * 100, inventory, advertising, payroll, delayed:deferred,
    priceChangePercent: priceChange, salesVolumeChangePercent: volumeChange,
    estimatedCashDelta: cashDelta, startingCash: base.unrestricted, baselineProjectedBalance: base.projectedBalance,
    projectedBalance, shortage: projectedBalance == null ? null : Math.max(0, -projectedBalance),
    notes: ["Simulation only. Costs are entered for the selected period. Price and volume changes apply only to the share of projected receipts you mark as sales.",
      "Early supplier payments and refunds are additional payments in this horizon. Additional deposits stay protected and cover eligible order shortfalls by due date. Deferrals only release evidenced discretionary spending. Delayed payouts affect only receipts attributable to cards above the historical baseline. Advertising and hiring have no assumed sales lift. Purchases or payments are never recorded by this calculation."],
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

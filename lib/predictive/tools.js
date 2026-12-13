import { allocationPlan } from "../financial/allocation.js";
import { cashOutcomes, quoteSchema } from "../financial/repair-hub.js";
import { funding } from "../financial/core.js";
import { getOrinSettings } from "../orin/config.js";
import { z } from "zod";
import { HORIZONS, salesForecast, savedForecastComparisons } from "../orin/forecast.js";
import { cashFlowForecast, financialScenario, salesTargetRecoveryPlan } from "./finance.js";
import { buildBusinessRisks, forecastAccuracy } from "./monitor.js";
import { repairCompletionPredictions } from "./pipeline.js";
import { inventoryDemandForecast } from "./restock.js";

const accounting = { owner: true, sections: ["accounting"] };
const purchasing = { owner: true, sections: ["accounting", "partsOrders"] };
const targetAccess = { owner: true, sections: ["accounting", "targets"] };
const basisField = { type: "string", enum: ["invoiced", "repairs"] };
const basisValidator = z.enum(["invoiced", "repairs"]).optional();
const steps = { type: "integer", minimum: 1, maximum: 60 };
const daysValidator = z.object({ days: z.number().int().min(1).max(60).optional() }).strict();
const forecastSchema = z.object({ basis: basisValidator, horizon: z.enum(Object.keys(HORIZONS)).optional() }).strict();
const basisSchema = z.object({ basis: basisValidator }).strict();
const spec = (properties = {}) => ({ type: "object", properties, additionalProperties: false });
const tool = (name, description, props, validator, access, run) => ({ name, description, input_schema: spec(props), zod: validator, access, run });
const forecastFields = { horizon: { type: "string", enum: Object.keys(HORIZONS) }, basis: basisField };
const cashDays = {type:"integer",minimum:7,maximum:90};
const cashSchema = z.object({days:z.number().int().min(7).max(90).optional()}).strict();
const scenarioFields = Object.fromEntries(["inventory", "advertising", "payroll", "delayPurchases","refunds","supplierEarly","cardDelay","fxIncreasePercent","extraProtectedDeposits", "priceChangePercent", "salesVolumeChangePercent", "cashSalesExposurePercent"].map((key) => [key, { type: "number" }]));

const sales = async (input) => {
  const fc = await salesForecast(input);
  return { period: fc.period, basis: fc.basisLabel, dataCutoff: fc.prediction.cutoff, generatedAt: fc.prediction.generatedAt,
    sales: fc.forecast, savedComparisons: await savedForecastComparisons(fc), model: fc.prediction.label, modelVersion: fc.prediction.version, backtest: fc.prediction.backtest,
    volume: fc.repairVolume, profit: fc.profitability, notes: fc.notes };
};
const pipeline = (input) => repairCompletionPredictions(input);
const target = async (input, ctx) => salesTargetRecoveryPlan({ ...input, ctx, pipeline: await pipeline({ days: 14 }) });

export const PREDICTIVE_TOOLS = [
  tool("get_revenue_forecast", "Deterministic daily, weekly and monthly revenue and repair-volume forecasts. Includes scenarios, sample size, model, backtesting, and a data cutoff. If available is false, report actuals and the data gap.", forecastFields, forecastSchema, accounting, sales),
  tool("get_profit_forecast", "Computed gross/net profitability projections, expenses and cost coverage. Uses deterministic calculations and leaves unsupported figures null.", forecastFields, forecastSchema, accounting, sales),
  tool("get_repair_completion_predictions", "Estimate completion and collection probabilities for current repairs using chronological cohorts, only where mature observations support a rate. Shows priority, dependencies, and Brier validation.", { days: steps }, daysValidator, accounting, pipeline),
  tool("get_weighted_pipeline_profit", "Probability-weighted repair profit where both the collection estimate and direct cost are known. Pipeline amounts are never additive to total forecast sales.", { days: steps }, daysValidator, accounting, async (input) => {
    const data = await pipeline(input);
    return { days: data.days, profit: data.weightedPipelineProfit, cash: data.expectedRemainingRepairCash, candidates: data.candidates, evaluation: data.evaluation, notes: data.notes };
  }),
  tool("get_inventory_demand_forecast", "Intermittent parts demand forecasts from actual stock consumption, with lead-time estimates and stockout caveats.", { days: steps }, daysValidator, purchasing, async (input) => {
    const data = await inventoryDemandForecast(input);
    return { days: data.days, trackedDays: data.trackedDays, items: data.demand.slice(0, 12), notes: data.notes };
  }),
  tool("get_smart_restock_recommendations", "Computed owner-only restock quantities, lead times, stock, supplier costs, purchase budget flags and unused stock. Read only.", { days: steps }, daysValidator, purchasing, async (input) => {
    const data = await inventoryDemandForecast(input);
    return { days: data.days, trackedDays: data.trackedDays, inventoryBudget: data.inventoryBudget, recommendations: data.recommendations.slice(0, 12), slow: data.slow.slice(0, 5), notes: data.notes };
  }),
  tool("get_cash_flow_forecast", "Projected inflows, outflows, and cash balances with conservative/optimistic ranges, actual cash and bank, reserve coverage and receivables. Does not treat estimates as funds.", { days: cashDays }, cashSchema, accounting, async input=>{
    const f=await cashFlowForecast(input);
    return {days:f.days,opening:f.unrestricted,reserve:f.reserve,expectedCashIn:f.expectedCashIn,expectedCashOut:f.expectedCashOut,closing:f.projectedBalance,
      lowest:f.lowest,gap:f.gap, nextDays:f.daily.slice(0,14),warnings:f.warnings,notes:f.notes};
  }),
  tool("get_safe_to_spend_balance", "Conservative safe-to-spend and inventory capacity after recorded liquidity, estimated outflows and configured reserves. Null means there is insufficient data.", { days: cashDays }, cashSchema, accounting, async (input) => {
    const flow = await cashFlowForecast(input);
    return { unrestricted:flow.unrestricted, protectedDeposits:flow.protectedDeposits, minimumProjected:flow.lowest, warnings:flow.warnings, days: flow.days, liquid: flow.actual.liquid, safeToSpend: flow.safeToSpend, inventoryCapacity: flow.inventoryCapacity, reserved: flow.reserved, notes: flow.notes };
  }),
  tool("simulate_financial_decision", "Compute a cash scenario for owner-supplied parts purchases, advertising, payroll, delayed purchases, price or volume changes. All amounts apply to the selected period. Ask for cashSalesExposurePercent before simulating a price or volume change. Read only.", { days: cashDays, ...scenarioFields }, z.object({ days: z.number().int().min(7).max(90).optional(), ...Object.fromEntries(Object.keys(scenarioFields).map((key) => [key, z.number().finite().optional()])) }).strict(), accounting,
    async (input) => financialScenario(await cashFlowForecast(input), input)),
  tool("get_cash_recovery_plan","Review a cash shortage, incremental recoverable cash, receivables and deferrable expenses by deadline. Collection probabilities are estimates.",{days:cashDays},cashSchema,accounting,async input=>(await cashFlowForecast(input)).recovery),
  tool("get_custom_order_funding","Review the funding monitor, effective FX, protected funds and customer-specific capital shortfalls.",{},z.object({}).strict(),accounting,async ()=>(await cashFlowForecast()).funding),
  tool("evaluate_order_deposit","Preview a proposed order before acceptance. Ask for all landed cost components, including explicit zero amounts. USD part and supplier fees; shipping, duty, processing, price and deposit in TTD. Read only.",
    Object.fromEntries(["usd","supplierFeesUsd","shipping","duty","processing","contingency","price","deposit"].map(k=>[k,{type:"number"}])),
    quoteSchema.omit({due:true}).extend({deposit:z.number().min(0).max(1e8)}),accounting,async ({deposit,...quote})=>funding(quote,(await getOrinSettings()).supplierMail.rate,{held:deposit})),
  tool("analyze_expense_patterns","Review recurring candidates, expense increases, unusual amounts and possible duplicate records.",{},z.object({}).strict(),accounting,async ()=>(await cashFlowForecast()).expensePatterns),
  tool("optimize_capital_allocation","Rank evidenced stock investments and high-contribution repairs within unrestricted safe capital, or retain cash. Budget is in TTD.",{budget:{type:"number"},days:cashDays},cashSchema.extend({budget:z.number().min(0).max(1e8).optional()}),purchasing,allocationPlan),
  tool("get_cash_forecast_accuracy","Compare stored cash projection vintages with later observations, including forecast bias.",{},z.object({}).strict(),accounting,cashOutcomes),
  tool("get_break_even_contribution","Break-even contribution, required repairs and historical operating cost coverage.",{days:cashDays},cashSchema,accounting,async i=>{const f=await cashFlowForecast(i);return {daily:f.dailyBreakEvenContribution,monthly:f.monthlyBreakEvenContribution,perRepair:f.requiredContributionPerRepair,repairs:f.requiredMonthlyRepairs,basis:f.breakEvenBasis};}),
  tool("get_sales_target_recovery_plan", "Actual and expected monthly performance, target shortfall, required daily result and concrete recovery opportunities. Only uses owner-configured targets.", { basis: basisField }, basisSchema, targetAccess, target),
  tool("get_business_risks", "Deterministic monitoring of target, cash and payroll risks, delays, receivables, demand and expense anomalies. Findings are estimates or recorded signals as labeled.", {}, z.object({}).strict(), accounting,
    async (_, ctx) => {
      const hidden = ctx.hidden || [];
      const result = await buildBusinessRisks({ includeInventory: !hidden.includes("partsOrders") });
      return { ...result, risks: result.risks.filter((risk) => !(risk.action === "restock" && hidden.includes("partsOrders")) && !(risk.action === "recovery" && hidden.includes("targets"))) };
    }),
  tool("get_revenue_recovery_opportunities", "Specific repair IDs and quotes to follow up on, with known or estimated value. Give the owner actions to review. Opening or calling customers requires their own action.", { basis: basisField }, basisSchema, targetAccess,
    async (input, ctx) => {
      const result = await target(input, ctx);
      return { repairOpportunities: result.repairOpportunities, quoteFollowUps: result.quoteFollowUps, notes: result.notes };
    }),
  tool("get_forecast_accuracy", "Compare stored forecast vintages with completed outcomes. MAE, RMSE, WAPE, bias and coverage are grouped by period length.", { basis: basisField }, basisSchema, accounting, forecastAccuracy),
];

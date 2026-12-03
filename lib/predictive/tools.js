import { z } from "zod";
import { HORIZONS, salesForecast } from "../orin/forecast.js";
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
const scenarioFields = Object.fromEntries(["inventory", "advertising", "payroll", "delayPurchases", "priceChangePercent", "salesVolumeChangePercent", "cashSalesExposurePercent"].map((key) => [key, { type: "number" }]));

const sales = async (input) => {
  const fc = await salesForecast(input);
  return { period: fc.period, basis: fc.basisLabel, dataCutoff: fc.prediction.cutoff, generatedAt: fc.prediction.generatedAt,
    sales: fc.forecast, model: fc.prediction.label, modelVersion: fc.prediction.version, backtest: fc.prediction.backtest,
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
  tool("get_cash_flow_forecast", "Projected inflows, outflows, and cash balances with conservative/optimistic ranges, actual cash and bank, reserve coverage and receivables. Does not treat estimates as funds.", { days: steps }, daysValidator, accounting, cashFlowForecast),
  tool("get_safe_to_spend_balance", "Conservative safe-to-spend and inventory capacity after recorded liquidity, estimated outflows and configured reserves. Null means there is insufficient data.", { days: steps }, daysValidator, accounting, async (input) => {
    const flow = await cashFlowForecast(input);
    return { days: flow.days, liquid: flow.actual.liquid, safeToSpend: flow.safeToSpend, inventoryCapacity: flow.inventoryCapacity, reserved: flow.reserved, notes: flow.notes };
  }),
  tool("simulate_financial_decision", "Compute a cash scenario for owner-supplied parts purchases, advertising, payroll, delayed purchases, price or volume changes. All amounts apply to the selected period. Ask for cashSalesExposurePercent before simulating a price or volume change. Read only.", { days: steps, ...scenarioFields }, z.object({ days: z.number().int().min(1).max(60).optional(), ...Object.fromEntries(Object.keys(scenarioFields).map((key) => [key, z.number().finite().optional()])) }).strict(), accounting,
    async (input) => financialScenario(await cashFlowForecast(input), input)),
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

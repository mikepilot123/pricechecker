import { cashFlowForecast } from "../predictive/finance.js";
import { inventoryDemandForecast } from "../predictive/restock.js";
import { repairCompletionPredictions } from "../predictive/pipeline.js";

export async function allocationPlan({budget,days}={}) {
  const [flow,stock,pipeline]=await Promise.all([cashFlowForecast({days}),inventoryDemandForecast({days}),repairCompletionPredictions({days})]);
  const available=Math.min(budget ?? Infinity,flow.inventoryCapacity ?? 0);
  let remaining=available;
  const candidates=stock.recommendations.filter(r=>r.unitCost>0 && r.expectedReturn?.percent>0 && r.demand>0)
    .map(r=>({...r, daysToRecover:Math.ceil((r.leadDays || 0)+stock.days/r.demand),
      contributionPerUnit:Math.round(r.unitCost*r.expectedReturn.percent)/100}))
    .sort((a,b)=>b.expectedReturn.percent/b.daysToRecover-a.expectedReturn.percent/a.daysToRecover);
  const purchases=[];
  for(const r of candidates){
    const qty=Math.min(r.reorder,Math.floor(remaining/r.unitCost));
    if(!qty) continue;
    const cost=Math.round(qty*r.unitCost*100)/100;
    purchases.push({id:r.key,item:r.name,qty,cost,estimatedContribution:Math.round(qty*r.contributionPerUnit*100)/100,
      daysToRecover:r.daysToRecover, demand:r.demand,observations:r.expectedReturn.samples});
    remaining=Math.round((remaining-cost)*100)/100;
  }
  return {available, retained:remaining, reserve:flow.reserve, recommendation:purchases.length?"Fund the ranked stock purchases within the spending limit.":"Retain available cash.",
    purchases, repairPriorities:pipeline.repairs.filter(r=>!r.partsBlocked && r.weightedProfit>0).sort((a,b)=>
      b.weightedProfit/(1+b.technicianOpenRepairs)-a.weightedProfit/(1+a.technicianOpenRepairs)).slice(0,8),
    inventoryToReview:stock.slow.map(r=>({id:r.key,item:r.name,onHand:r.onHand,unitCost:r.unitCost,turnover:r.turnover})),
    notes:["Stock return is estimated from observed repair revenue less matched part cost. Labor, landed fees and overhead can lower the realized contribution.",
      "Advertising and equipment need attributable incremental contribution before they can outrank retaining cash. Customer deposits and operating reserves are excluded."]};
}

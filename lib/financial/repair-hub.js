import { z } from "zod";
import { sql } from "../db.js";
import { listCustomOrders } from "../held-money.js";
import { getOrinSettings } from "../orin/config.js";
import { expensePatterns, funding, obligationTimeline, recovery, shift, version } from "./core.js";

const amount=z.number().min(0).max(1e8).multipleOf(0.01);
const day=z.iso.date().refine(s=>s>="2000-01-01" && s<="2100-12-31");
export const quoteSchema=z.object({usd:amount, supplierFeesUsd:amount, shipping:amount, duty:amount, processing:amount,
  contingency:z.number().min(0).max(100), price:amount.nullable(), due:day}).strict();
const models={
  settings:z.object({reserve:amount,days:z.union([7,14,30,60,90].map(n=>z.literal(n)))}).strict(),
  obligation:z.object({label:z.string().trim().min(1).max(120),amount:amount.positive(),next:day,cadence:z.union([0,7,14,30].map(n=>z.literal(n))), flexible:z.boolean(), inHistory:z.boolean().optional()}).strict(),
  funding:quoteSchema,
};
const grant=()=>sql`SELECT set_config('app.cash_access','owner',true)`;
export async function savePlanInput(input,device) {
  const {kind,id}=input || {};
  if (!Object.hasOwn(models,kind) || typeof id!=="string" || !id.trim() || id.length>200 || (kind==="settings" && id!=="default")) throw new Error("Invalid planning record.");
  const remove=input.remove===true && kind!=="settings";
  const data=remove?null:models[kind].parse(input.value);
  if (kind==="funding" && !remove && !(await sql`SELECT id FROM custom_orders WHERE id=${id} AND deleted_at IS NULL AND status='held'`).length) throw new Error("Choose an open custom order.");
  await sql.transaction([grant(),remove?sql`DELETE FROM cash_plan_inputs WHERE kind=${kind} AND id=${id}`:
    sql`INSERT INTO cash_plan_inputs(kind,id,payload) VALUES(${kind},${id},${JSON.stringify(data)}::jsonb)
    ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=now()`,
    sql`INSERT INTO predictive_audit(device_id,action,details) VALUES(${device},'cash_plan_edit',${JSON.stringify({kind,id,data})}::jsonb)`]);
}
export async function shopCashInputs(today) {
  const [[,inputs],custom,config,cards,expenses,bookings,[record],refunds]=await Promise.all([
    sql.transaction([grant(),sql`SELECT kind,id,payload FROM cash_plan_inputs ORDER BY kind,id`]),
    listCustomOrders(),getOrinSettings(),
    sql`SELECT id, to_char(settles_at AT TIME ZONE 'America/Port_of_Spain','YYYY-MM-DD') AS day,
      gross-fee AS amount, settles_at<=now() AS settled FROM card_payments WHERE business='jq' AND deleted_at IS NULL AND voided_at IS NULL AND payout_id IS NULL`,
    sql`SELECT id,category,vendor,to_char(date,'YYYY-MM-DD') AS day,amount,ticket_id AS "repairId" FROM expenses WHERE deleted_at IS NULL AND date BETWEEN ${shift(today,-180)}::date AND ${today}::date ORDER BY date,id`,
    sql`SELECT t.id,a.date::text AS day, greatest(0,t.repair_cost-coalesce(t.amount_paid,0)) AS amount
      FROM appointments a JOIN tickets t ON a.id='COLLECT-'||t.id WHERE a.deleted_at IS NULL AND a.status='scheduled'
      AND t.deleted_at IS NULL AND t.picked_up_at IS NULL AND a.date BETWEEN ${shift(today,1)}::date AND ${shift(today,90)}::date`,
    sql`SELECT count(*) AS sample,count(*) FILTER(WHERE (t.picked_up_at AT TIME ZONE 'America/Port_of_Spain')::date=a.date) AS ontime
      FROM appointments a JOIN tickets t ON a.id='COLLECT-'||t.id WHERE a.deleted_at IS NULL AND t.deleted_at IS NULL
      AND a.date BETWEEN ${shift(today,-180)}::date AND ${shift(today,-1)}::date`,
    sql`SELECT id,to_char(reclaim_due_at AT TIME ZONE 'America/Port_of_Spain','YYYY-MM-DD') AS day,
      amount-coalesce(reclaimed_amount,0) AS amount FROM expenses WHERE deleted_at IS NULL AND cash_reclaim
      AND reclaimed_at IS NULL AND amount>coalesce(reclaimed_amount,0)`,
  ]);
  const settings=inputs.find(i=>i.kind==="settings")?.payload || {days:30,reserve:0};
  const rate=config.supplierMail.rate;
  const quotes=new Map(inputs.filter(i=>i.kind==="funding").map(i=>[i.id,i.payload]));
  const orders=custom.orders.filter(o=>o.status==="held").map(o=>({id:o.id,ticketId:o.ticketId,item:o.item,held:o.held,deposit:o.amount,spent:o.spent,
    quote:quotes.has(o.id)?funding(quotes.get(o.id),rate,o):null}));
  const protectedIds=new Set(orders.map(o=>o.ticketId));
  const inflows=[
    ...bookings.filter(b=>!protectedIds.has(b.id) && b.amount>0).map(b=>({...b,amount:Number(b.amount),kind:"Booked collection",probability:record.sample>=10?Number(record.ontime)/Number(record.sample):0.5,sample:Number(record.sample)})),
    ...refunds.map(r=>({...r,day:r.day>today?r.day:shift(today,3),amount:Number(r.amount),kind:"Expense reimbursement",probability:0.5})),
    ...cards.map(c=>({...c,day:c.day>today?shift(c.day,1):shift(today,1),amount:Number(c.amount),kind:"Card payout",probability:c.settled?0.8:0.5})),
  ];
  return {inflows, settings, money:custom.money, rate, orders, obligations:inputs.filter(i=>i.kind==="obligation").map(i=>({id:i.id,...i.payload})),
    cards:cards.map(c=>({...c,amount:Number(c.amount)})), expenses:expensePatterns(expenses,today)};
}
export function obligationsFor(inputs,today,end) {
  const rules=[...inputs.obligations,...inputs.orders.filter(o=>o.quote?.capital>0).map(o=>({id:o.id,label:o.item,amount:o.quote.capital,next:o.quote.due,cadence:0,flexible:false}))];
  return obligationTimeline(rules,today,end);
}
export function cashOpportunities(inputs, receipts, forecast, today) {
  const deadline=forecast.lowestDate || forecast.rows.at(-1).day;
  const entries=[...inputs.cards.filter(c=>c.settled).map(c=>({id:c.id,label:"Collect settled card payout",amount:c.amount,kind:"Recover receivable",day:shift(today,1),probability:0.8})),
    ...receipts.map(r=>({id:r.id,label:r.label,type:r.type,amount:r.amount,kind:"Recover receivable",day:shift(today,3),probability:0.5}))];
  // The historical baseline might replace a deferred outflow. Give credit only
  // for spending above the routine baseline, shared once across that day.
  for (const row of forecast.rows) {
    let available=row.deferrable || 0;
    for(const o of row.obligations.filter(o=>o.flexible)) {
      const amount=Math.min(available,o.amount);
      if(amount>0) entries.push({id:o.id,label:o.label,amount,day:row.day,kind:"Preserve cash",probability:1});
      available-=amount;
    }
  }
  return recovery(entries,forecast.rows,forecast.gap,deadline);
}
export async function saveCashSnapshot(flow) {
  const day=shift(flow.from,-1);
  const payload={actual:flow.actual, unrestricted:flow.unrestricted, reserve:flow.reserve, rows:flow.daily, safe:flow.safeToSpend,
    assumptions:flow.notes, risks:flow.financialRisks, recovery:flow.recovery, rate:flow.funding.rate};
  await sql.transaction([grant(),sql`INSERT INTO cash_plan_snapshots(day,version,payload) VALUES(${day}::date,${version},${JSON.stringify(payload)}::jsonb) ON CONFLICT DO NOTHING`]);
}
export async function cashOutcomes() {
  const [,rows]=await sql.transaction([grant(),sql`SELECT to_char(day,'YYYY-MM-DD') AS day,payload FROM cash_plan_snapshots WHERE version=${version} ORDER BY day DESC LIMIT 120`]);
  const actual=new Map(rows.map(r=>[r.day,r.payload.unrestricted]));
  const outcomes=rows.flatMap(r=>r.payload.rows.filter(d=>actual.get(shift(d.day,1))!=null && d.expected!=null).map(d=>({made:r.day,day:d.day,predicted:d.expected,actual:actual.get(shift(d.day,1)),
    error:Math.round((d.expected-actual.get(shift(d.day,1)))*100)/100, predictedShortage:d.conservative<r.payload.reserve,actualShortage:actual.get(shift(d.day,1))<r.payload.reserve})));
  const nextDay=outcomes.filter(o=>o.day===shift(o.made,1));
  return {model:version, observation:"Next available daily run after the forecast date serves as the closing-balance proxy, including any activity before that run.", history:rows.map(r=>({day:r.day,balance:r.payload.unrestricted})).reverse(),
    samples:nextDay.length, shortageMatches:nextDay.filter(o=>o.predictedShortage===o.actualShortage).length,
    missedShortages:nextDay.filter(o=>!o.predictedShortage && o.actualShortage).length,
    oneDayBias:nextDay.length?Math.round(nextDay.reduce((s,o)=>s+o.error,0)/nextDay.length*100)/100:null,
    oneDayMAE:nextDay.length?Math.round(nextDay.reduce((s,o)=>s+Math.abs(o.error),0)/nextDay.length*100)/100:null,
    recent:nextDay.slice(0,12)};
}

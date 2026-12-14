// All running balances are integer TTD cents. Inputs and published results use dollars.
export const version = "cash-flow-2";
export const cents = value => Math.round(Number(value) * 100);
const money = value => value / 100;
const sum = values => values.reduce((a, b) => a + b, 0);
const median = values => {
  const sorted = [...values].sort((a,b) => a-b);
  const mid = Math.floor(sorted.length/2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid-1]+sorted[mid])/2;
};
export function shift(day, days) {
  return new Date(Date.parse(day + "T12:00:00Z") + days * 86400000).toISOString().slice(0,10);
}
export function funding(quote, rate, order = {}) {
  const { usd, supplierFeesUsd, shipping, duty, processing, contingency, price } = quote;
  const base = Math.round((cents(usd) + cents(supplierFeesUsd)) * rate) + cents(shipping) + cents(duty) + cents(processing);
  const required = base + Math.round(base * contingency / 100);
  const remaining = Math.max(0, required - cents(order.spent || 0));
  const held = cents(order.held || 0);
  return { ...quote, rate, landed:money(base), minimumDeposit:money(required), remainingCost:money(remaining),
    deposit:order.amount ?? held/100, held:money(held), spent:order.spent || 0,
    capital:money(Math.max(0,remaining-held)), surplus:money(Math.max(0,held-remaining)),
    contribution:price == null ? null : money(cents(price)-required),
    state:remaining <= held ? "Funded" : held ? "Partially funded" : "Unfunded" };
}

export function expensePatterns(entries, today) {
  const groups = new Map(), duplicate = new Map(), duplicates = [];
  for (const e of entries) {
    const key = [e.category,e.vendor].map(s=>String(s || "").trim().toLowerCase()).join(" · ");
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(e);
    const signature = JSON.stringify([key,e.day,cents(e.amount)]);
    if (duplicate.has(signature)) duplicates.push([duplicate.get(signature), e.id]);
    else duplicate.set(signature,e.id);
  }
  const candidates = [], trends = [], unusual = [];
  const classification = {};
  for (const entry of entries) {
    const category = String(entry.category || "").toLowerCase();
    const group = /payroll|salary|rent|utilit|internet/.test(category) ? "Essential operating"
      : entry.repairId ? "Direct repair" : /advertis|market/.test(category) ? "Revenue investment"
      : /inventory|stock/.test(category) ? "Inventory investment" : /warranty|refund/.test(category) ? "Exceptional"
      : /subscription/.test(category) ? "Recurring commitment" : "Other or discretionary";
    classification[group] = (classification[group] || 0) + cents(entry.amount);
  }
  for (const [key, rows] of groups) {
    rows.sort((a,b)=>a.day.localeCompare(b.day));
    const dates = [...new Set(rows.map(e=>e.day))];
    const values = rows.map(e=>cents(e.amount)), typical = median(values);
    const recent = sum(rows.filter(e=>e.day>shift(today,-30)).map(e=>cents(e.amount)));
    const prior = sum(rows.filter(e=>e.day<=shift(today,-30) && e.day>shift(today,-60)).map(e=>cents(e.amount)));
    if (prior && recent>prior) trends.push({key, recent:money(recent), prior:money(prior), increase:money(recent-prior)});
    if (rows.length>=4) unusual.push(...rows.filter(e=>e.day>shift(today,-30) && cents(e.amount)>2*typical).map(e=>({id:e.id,key,amount:e.amount,typical:money(typical)})));
    if (dates.length<3 || dates.length !== rows.length) continue;
    const gaps=dates.slice(1).map((d,i)=>(Date.parse(d)-Date.parse(dates[i]))/86400000);
    const interval=median(gaps);
    const cadence=[7,14,30].find(n=>Math.abs(interval-n)<= (n===30?3:1));
    if (!cadence || gaps.some(n=>Math.abs(n-cadence)>(cadence===30?4:2))) continue;
    const variation=money(Math.max(...values)-Math.min(...values));
    const next=nextDue(dates.at(-1),cadence,1);
    if (next < shift(today,-7)) continue;
    candidates.push({key,label:rows.at(-1).vendor || rows.at(-1).category,amount:money(Math.round(typical)), next, cadence, variation,
      confidence: dates.length>=5 && variation<=money(typical)/5 ? "high":"moderate", mandatory:/salary|payroll|rent|utilit|internet/i.test(key), records:rows.map(e=>e.id)});
  }
  return {classification:Object.fromEntries(Object.entries(classification).map(([key,value])=>[key,money(value)])),candidates,trends:trends.sort((a,b)=>b.increase-a.increase),duplicates,unusual};
}
function nextDue(start, cadence, n) {
  if (cadence!==30) return shift(start,cadence*n);
  const d=new Date(start+"T12:00:00Z"), target=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+n+1,0,12));
  target.setUTCDate(Math.min(d.getUTCDate(),target.getUTCDate()));
  return target.toISOString().slice(0,10);
}
export function obligationTimeline(rules, today, end) {
  const rows=[];
  for (const rule of rules) {
    for(let i=0, date=rule.next; date<=end; date=nextDue(rule.next,rule.cadence,++i)) {
      if (date>today || (!i && !rule.cadence)) rows.push({...rule, due:date, day:date<=today?shift(today,1):date});
      if (!rule.cadence) break;
    }
  }
  return rows;
}
// Routine ledger activity already includes some collections and operating costs.
// Future-dated ledger entries replace the overlapping part of the daily
// baseline. Confirmed plan obligations are added on top of it: the caller
// removes recurring obligations that are already part of the spending history
// from that baseline, so nothing is counted twice. Conservative receipts use
// the low edge of the receipts range (lowIn), never less than what the ledger
// already schedules.
export function project({ opening, reserve, historyReady, daily, confirmed, obligations }) {
  const balances = [opening,opening,opening].map(v=>v==null?null:cents(v));
  let lowest=balances[0], lowestDate=null;
  const rows=daily.map(d=>{
    const known=confirmed.filter(x=>x.day===d.day);
    const planned=obligations.filter(x=>x.day===d.day);
    const scheduledIn=sum(known.map(x=>cents(x.inflow)));
    const ledgerOut=sum(known.map(x=>cents(x.outflow)));
    const plannedOut=sum(planned.map(x=>cents(x.amount)));
    const scheduledOut=ledgerOut+plannedOut;
    const incoming=[Math.max(scheduledIn,cents(d.lowIn || 0)), Math.max(scheduledIn,cents(d.expectedIn)),Math.max(scheduledIn,cents(d.highIn))];
    const outgoing=[Math.max(ledgerOut,cents(d.highOut))+plannedOut, Math.max(ledgerOut,cents(d.expectedOut))+plannedOut,Math.max(ledgerOut,cents(d.lowOut))+plannedOut];
    for(let i=0;i<3;i++) if(balances[i]!=null) balances[i]+=incoming[i]-outgoing[i];
    if(lowest!=null && balances[0]<lowest){lowest=balances[0]; lowestDate=d.day;}
    const attributableCardInflow=Math.min(Math.max(0,incoming[1]-Math.max(scheduledIn,cents(d.historicalIn || 0))),
      sum((d.evidence || []).filter(flow=>flow.kind==="Card payout").map(flow=>Math.round(cents(flow.amount)*flow.probability))));
    return {day:d.day,evidence:d.evidence || [],attributableCardInflow:money(attributableCardInflow), inflow:money(incoming[1]), outflow:money(outgoing[1]),
      lowIn:money(incoming[0]), highOut:money(outgoing[0]), conservative:balances[0]==null?null:money(balances[0]),
      expected:balances[1]==null?null:money(balances[1]), optimistic:balances[2]==null?null:money(balances[2]), scheduledIn:money(scheduledIn), scheduledOut:money(scheduledOut),
      deferrable:money(sum(planned.filter(o=>o.flexible).map(o=>cents(o.amount)))), obligations:planned};
  });
  const firstBelow=(i)=>reserve==null?null:rows.find(r=>r[i]!=null && cents(r[i])<cents(reserve))?.day || null;
  return {rows, lowest:lowest==null?null:money(lowest), lowestDate, belowReserve:firstBelow("conservative"), expectedBelowReserve:firstBelow("expected"),
    safe:lowest!=null && reserve!=null && (historyReady || lowest<=cents(reserve)) ? money(Math.max(0,lowest-cents(reserve))):null,
    gap:lowest!=null && reserve!=null ? money(Math.max(0,cents(reserve)-lowest)):null};
}
// Average daily cost of a recurring obligation (monthly = 12 payments a year).
export function dailyShare(rule) {
  if (!(rule.cadence>0)) return 0;
  return Number(rule.amount) * (rule.cadence===30 ? 12/365 : 1/rule.cadence);
}
export function recovery(opportunities, rows, gap, deadline) {
  // Reserve all expected baseline receipts before attributing incremental cash
  // to an accelerated collection. Deferrals must already be in the forecast.
  let overlap=cents(sum(rows.filter(r=>r.day<=deadline).map(r=>r.inflow)));
  let total=0;
  const actions=opportunities.filter(o=>o.day<=deadline).sort((a,b)=>a.day.localeCompare(b.day)||b.amount*b.probability-a.amount*a.probability).map(o=>{
    const expected=Math.round(cents(o.amount)*o.probability);
    const covered=o.kind==="Preserve cash"?0:Math.min(expected,overlap);
    overlap-=covered;
    total+=expected-covered;
    return {...o, incremental:money(expected-covered)};
  });
  return {deadline,actions, improvement:money(total), remainingGap:gap==null?null:money(Math.max(0,cents(gap)-total))};
}

(() => {
  const el=document.getElementById("cashIntelligenceMount");
  if(!el) return;
  const api=body=>window.RPC_ORIN_API.post(body);
  const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const cash=n=>n==null?"Unavailable":"TT$"+Number(n).toLocaleString("en-TT",{maximumFractionDigits:2});
  const section=(name,html,open=false)=>`<details class="fc-card pi-block" ${open?"open":""}><summary>${esc(name)}</summary><div class="pi-body">${html}</div></details>`;
  const table=(headers,rows)=>`<div class="fc-table-wrap"><table class="fc-table"><thead><tr>${headers.map(x=>"<th>"+esc(x)+"</th>").join("")}</tr></thead><tbody>${rows.map(r=>"<tr>"+r.map(x=>"<td>"+x+"</td>").join("")+"</tr>").join("")}</tbody></table></div>`;
  const metric=(name,n)=>`<div><dt>${esc(name)}</dt><dd>${cash(n)}</dd></div>`;
  const input=(name,label,value="",type="number")=>`<label>${esc(label)}<input class="text-input" name="${name}" type="${type}" ${type==="number"?'step="any"':''} value="${esc(value)}"></label>`;
  const options=(values,current)=>values.map(([v,label])=>`<option value="${esc(v)}" ${String(current)===String(v)?"selected":""}>${esc(label)}</option>`).join("");
  const horizons=[7,14,30,60,90].map(n=>[n,n+" days"]);
  const button=(name,label,value="")=>`<button type="button" class="ghost-btn" data-cash="${name}" data-id="${esc(value)}">${esc(label)}</button>`;
  const submit=label=>`<button class="primary-btn" type="submit">${esc(label)}</button>`;
  const fees=[["usd","Part cost (USD)"],["supplierFeesUsd","Supplier taxes and fees (USD)"],["shipping","Shipping (TTD)"],["duty","Import charges (TTD)"],["processing","Processing (TTD)"],["contingency","Contingency (%)"],["price","Repair price (TTD)"]];
  const scenarios=[["inventory","Inventory purchase"],["advertising","Advertising change"],["payroll","Payroll change"],["refunds","Refunds"],["supplierEarly","Additional supplier payment"],["delayPurchases","Defer discretionary payments"],["cardDelay","Delay card payout"],["extraProtectedDeposits","Additional restricted deposits"],["fxIncreasePercent","FX increase (%)"],["priceChangePercent","Price change (%)"],["salesVolumeChangePercent","Volume change (%)"],["cashSalesExposurePercent","Sales share of receipts (%)"]];
  let seq=0,data,days,compared=[];
  const active=()=>!el.closest("[hidden]") && !!window.RPC_CURRENT_OWNER_PIN?.();
  function guard(){
    const unlocked=!!window.RPC_CURRENT_OWNER_PIN?.();
    document.querySelectorAll('[data-account-panel="cashIntelligence"]').forEach(b=>b.hidden=!unlocked);
    if(!unlocked){seq++;data=null;compared=[];el.replaceChildren();}
    return unlocked;
  }
  function formObligation(rule={}){
    return `<form class="pi-form" data-form="obligation" data-id="${esc(rule.id||crypto.randomUUID())}"><div class="pi-fields">${input("label","Obligation",rule.label,"text")}${input("amount","Amount (TTD)",rule.amount)}${input("next","Due date",rule.next,"date")}<label>Frequency<select name="cadence">${options([[0,"Once"],[7,"Weekly"],[14,"Every two weeks"],[30,"Monthly"]],rule.cadence)}</select></label><label><input type="checkbox" name="flexible" ${rule.flexible?"checked":""}> Payment can be deferred</label></div>${submit("Save confirmed obligation")}</form>`;
  }
  function chart(f,accuracy){
    const canvas=el.querySelector("canvas"),ctx=canvas.getContext("2d");
    const hist=accuracy.history.slice(-30).filter(r=>r.balance!=null), rows=f.daily;
    const series=[["#344054",hist.map(r=>r.balance),0],["#c15b23",rows.map(r=>r.conservative),hist.length],["#1761a0",rows.map(r=>r.expected),hist.length],["#278257",rows.map(r=>r.optimistic),hist.length],["#846ba8",rows.map(()=>f.reserve),hist.length]];
    const values=series.flatMap(s=>s[1]).filter(Number.isFinite);
    const lo=Math.min(0,...values), hi=Math.max(lo+1,...values), length=Math.max(1,hist.length+rows.length-1);
    canvas.width=900; canvas.height=165;
    canvas.onclick=event=>{
      const bounds=canvas.getBoundingClientRect();
      const index=Math.round((event.clientX-bounds.left)/bounds.width*length)-hist.length;
      const detail=el.querySelector("[data-cash-day]");
      if(rows[index] && detail){detail.value=rows[index].day;showDay();}
    };
    for(const [color,points,start] of series){ctx.strokeStyle=color;ctx.lineWidth=2;ctx.beginPath();
      points.forEach((v,i)=>{if(v==null)return;const x=5+890*(start+i)/length,y=155-145*(v-lo)/(hi-lo);if(i)ctx.lineTo(x,y);else ctx.moveTo(x,y);});ctx.stroke();}
  }
  function showDay(){
    const picker=el.querySelector("[data-cash-day]");
    const row=data.flow.daily.find(r=>r.day===picker.value);
    el.querySelector("[data-cash-day-detail]").textContent=[
      "Expected in "+cash(row.inflow), "Expected out "+cash(row.outflow),
      ...row.evidence.map(e=>e.kind+" "+e.id+" · "+cash(e.amount)+" at "+Math.round(e.probability*100)+"% estimated"),
      ...row.obligations.map(o=>o.label+" "+cash(o.amount)),
    ].join(" · ");
  }
  function render(){
    const {flow:f,accuracy:a}=data;
    const list=arr=>arr.length?"<ul>"+arr.map(v=>"<li>"+esc(v)+"</li>").join("")+"</ul>":"<p>None recorded.</p>";
    const orders=f.funding.orders, exp=f.expensePatterns;
    const opened=new Set([...el.querySelectorAll("details[open] summary")].map(s=>s.textContent));
    el.innerHTML=`<h2>Cash Flow Intelligence</h2><label>Forecast horizon <select data-horizon>${options(horizons,f.days)}</select></label>
      <dl class="pi-tiles">${[["Unrestricted cash",f.unrestricted],["Safe to spend",f.safeToSpend],["Drawer",f.actual.cash],["Bank",f.actual.bank],["Protected deposits",f.protectedDeposits],["Reserve and extra commitments",f.reserve],["Card settlements pending",f.pendingCards],["Settled card money owed",f.settledOwed],["Upcoming obligations",f.upcomingObligations],["Receivables for follow-up",f.totalReceivables],["Overdue invoices",f.receivables.overdueInvoices],["Known order funding gap",f.funding.additionalCapital]].map(([l,n])=>metric(l,n)).join("")}</dl>
      ${f.warnings.length?list(f.warnings):""}
      ${section("Cash projection",`<p>Historical balances (grey), conservative (orange), expected (blue), optimistic (green), reserve (purple).</p><canvas style="width:100%;height:165px" aria-label="Cash projection. Daily values follow below."></canvas><label>Inspect a date <select data-cash-day>${options(f.daily.map(r=>[r.day,r.day]))}</select></label><p data-cash-day-detail></p>`+
      table(["Date","In","Out","Conservative","Expected","Optimistic","Obligations"],f.daily.map(r=>[esc(r.day),cash(r.inflow),cash(r.outflow),cash(r.conservative),cash(r.expected),cash(r.optimistic),esc(r.obligations.map(o=>o.label).join(", "))])),true)}
      ${section("Financial risks and recovery",list(f.financialRisks.map(r=>r.title+" · "+cash(r.impact)+" · "+r.date+" · "+r.next))+
      "<p>"+esc(f.capitalAllocation.recommendation)+"</p>"+table(["Opportunity","Record","Benefit","Expected incremental cash"],f.recovery.actions.map(r=>[esc(r.label),r.type==="repair"?button("repair","Open repair "+r.id,r.id):esc(r.id),esc(r.kind),cash(r.incremental)]))+
      "<p>Remaining estimated funding gap through "+esc(f.recovery.deadline)+" · "+cash(f.recovery.remainingGap)+"</p>"+button("agenda","Add financial review to shared Agenda"))}
      ${section("Obligations and expense patterns", "<p>Enter only amounts additional to ledger payments and extra reserves. Mark one-time obligations paid by removing them from this plan.</p>"+table(["Confirmed obligation","Amount","Due",""],f.obligations.map(o=>[esc(o.label),cash(o.amount),esc(o.next),button("edit","Edit",o.id)+button("remove","Remove from plan",o.id)]))+
      table(["Possible recurring expense","Typical amount","Variation","Confidence",""],exp.candidates.map((c,i)=>[esc(c.label),cash(c.amount),cash(c.variation),esc(c.confidence),button("candidate","Review",i)]))+
      table(["Expense classification","Recorded spending"],Object.entries(exp.classification).map(([name,v])=>[esc(name),cash(v)]))+
      list(exp.trends.slice(0,6).map(t=>t.key+" increased by "+cash(t.increase)+" vs the preceding 30 days"))+list(exp.unusual.slice(0,6).map(r=>"Unusual expense "+r.id+" · "+cash(r.amount)+" vs "+cash(r.typical)))+list(exp.duplicates.map(pair=>"Compare matching expense records "+pair.join(" and ")))+
      '<div data-rule>'+formObligation()+'</div>')}
      ${section("Custom order funding",`<p>Effective supplier rate TT$${esc(f.funding.rate)} per US$1. Deposits stay protected until allocated to that order.</p>`+
      table(["Order","Deposit held","Minimum deposit","Capital required","Status",""],orders.map(o=>[esc(o.item),cash(o.held),cash(o.quote?.minimumDeposit),cash(o.quote?.capital),esc(o.quote?.state||"Cost needed"),button("quote","Review cost",o.id)]))+'<div data-quote></div>')}
      ${section("Capital allocation",button("allocation","Rank stock investments")+'<div data-allocation></div>')}
      ${section("What-if simulator",'<form class="pi-form" data-form="scenario"><div class="pi-fields">'+scenarios.map(([k,l])=>input(k,l)).join("")+'</div>'+submit("Compare scenario")+'</form><div data-comparison></div>')}
      ${section("Operating reserve and horizon",'<form class="pi-form" data-form="settings">'+input("reserve","Minimum operating reserve (TTD)",f.config.reserve)+'<label>Default forecast horizon <select name="days">'+options(horizons,f.config.days)+'</select></label>'+submit("Save settings")+'</form>')}
      ${section("Forecast performance",list([a.observation,"Scored next-day balances: "+a.samples,"Average absolute error: "+cash(a.oneDayMAE),"Average forecast minus actual: "+cash(a.oneDayBias)])+table(["Forecast made","For","Predicted","Observed"],a.recent.map(o=>[esc(o.made),esc(o.day),cash(o.predicted),cash(o.actual)])))}
      ${section("Sources and assumptions",list(f.notes))}<p role="status" data-status></p>`;
    for(const summary of el.querySelectorAll("details summary")) {
      if(opened.has(summary.textContent)) summary.parentElement.open=true;
    }
    chart(f,a); showDay(); compare();
  }
  function compare(){
    const dest=el.querySelector("[data-comparison]");
    if(dest && compared.length) dest.innerHTML=table(["Scenario","Original closing","Revised closing","Lowest","Reserve gap","Profit change"],compared.map((c,i)=>[String(i+1),cash(c.baselineProjectedBalance),cash(c.projectedBalance),cash(c.lowest),cash(c.fundingGap),cash(c.profitImpact)]));
  }
  async function load(){
    const token=++seq;
    if(!guard() || !active())return;
    try{const result=await api({action:"cashIntelligence",days});if(token===seq && active()){data=result;render();}}
    catch(e){if(token===seq)el.textContent=e.message;}
  }
  el.addEventListener("change",e=>{if(e.target.matches("[data-cash-day]"))showDay();if(e.target.matches("[data-horizon]")){days=Number(e.target.value);compared=[];load();}});
  el.addEventListener("click",async e=>{
    const b=e.target.closest("[data-cash]");if(!b || !active())return;
    const id=b.dataset.id,type=b.dataset.cash,f=data.flow;
    try{
      if(type==="agenda"){b.disabled=true;await window.RPC_AGENDA_API({action:"addAgendaItem",person:"shop",day:new Intl.DateTimeFormat("en-CA",{timeZone:"America/Port_of_Spain"}).format(new Date()),kind:"custom",title:"Review the cash flow plan in Accounting"});b.textContent="Added to Agenda";}
      if(type==="edit" || type==="candidate"){const r=type==="edit"?f.obligations.find(o=>o.id===id):f.expensePatterns.candidates[+id];el.querySelector("[data-rule]").innerHTML=formObligation({...r,id:r.id || r.key,flexible:r.flexible ?? !r.mandatory});}
      if(type==="remove"){await api({action:"saveCashPlan",input:{kind:"obligation",id,remove:true}});await load();}
      if(type==="repair"){
        window.RPC_SHOW_VIEW?.("intake");
        window.RPC_OPEN_TICKET_BY_ID?.(id);
      }
      if(type==="allocation"){
        const token=seq;
        b.disabled=true;
        try {
          const {allocation}=await api({action:"cashAllocation",days:f.days});
          if(token===seq && active()) el.querySelector("[data-allocation]").innerHTML="<p>"+esc(allocation.recommendation)+"</p>"+
            table(["Stock","Quantity","Cost","Estimated contribution","Estimated days to recover"],allocation.purchases.map(p=>[esc(p.item),esc(p.qty),cash(p.cost),cash(p.estimatedContribution),esc(p.daysToRecover)]));
        } finally { b.disabled=false; }
      }
      if(type==="quote"){const q=f.funding.orders.find(o=>o.id===id).quote || {};el.querySelector("[data-quote]").innerHTML=`<form class="pi-form" data-form="funding" data-id="${esc(id)}"><div class="pi-fields">${fees.map(([k,l])=>input(k,l,q[k]??"")).join("")}${input("due","Expected purchase date",q.due,"date")}</div>${submit("Save cost estimate")}</form>`;}
    }catch(err){if(active()){el.querySelector("[data-status]").textContent=err.message;b.disabled=false;}}
  });
  el.addEventListener("submit",async e=>{
    e.preventDefault();if(!active())return;
    const form=e.target,kind=form.dataset.form, fields=new FormData(form), value={}, token=seq;
    for(const [k,v] of fields){value[k]=["label","next","due"].includes(k)?v:k==="flexible"?true:v===""?null:Number(v);}
    const b=form.querySelector("[type=submit]");b.disabled=true;
    try{
      if(kind==="scenario"){const {scenario}=await api({action:"predictiveScenario",days:data.flow.days,scenario:value});if(token===seq && active()){compared.push(scenario);compare();}return;}
      if(kind==="obligation")value.flexible=!!value.flexible;
      if(kind==="funding")for(const [k] of fees){if(k!=="price" && value[k]==null)throw new Error("Enter each cost and contingency, including zero where applicable.");}
      await api({action:"saveCashPlan",input:{kind,id:form.dataset.id || "default",value}});
      if(kind==="settings")days=value.days;
      if(token===seq)await load();
    }catch(err){if(token===seq && active())el.querySelector("[data-status]").textContent=err.message;}
    finally{b.disabled=false;}
  });
  function sync(){if(guard() && active())load();}
  window.addEventListener("rpc-account-panel",e=>{if(e.detail?.panel==="cashIntelligence")sync();});
  window.addEventListener("rpc-owner-mode-change",sync);window.addEventListener("storage",sync);
  window.addEventListener("focus",sync);
  window.addEventListener("rpc-cash-changed",()=>{if(active())load();});
  document.addEventListener("DOMContentLoaded",guard);
  setInterval(guard,10000);
})();

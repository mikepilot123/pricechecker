/* Owner-only analytics on Forecast & profit and Smart Restock. */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n) => n == null ? "Unavailable" : "TT$" + Number(n).toLocaleString("en-TT", { maximumFractionDigits: 2 });
  const pct = (n) => n == null ? "—" : Math.round(n * 100) + "%";
  const toast = (message, tone = "error") => window.RPC_TOAST?.(message, { tone });
  const api = (body) => window.RPC_ORIN_API.post(body);
  const ownerUnlocked = () => {
    try {
      const saved = JSON.parse(localStorage.getItem("rpc_parts_owner_pin") || "null");
      return !!saved?.pin && Date.now() - Number(saved.at) < 12 * 60 * 60 * 1000;
    } catch (_) { return false; }
  };

  let basis = "repairs";
  let loaded = null;
  let seq = 0;
  let focusBreakdown = false;
  const titles = {
    risks: "Review financial risks", repairs: "View priority repairs", recovery: "Generate sales recovery plan",
    restock: "Review Smart Restock", simulation: "Simulate parts purchase", cash: "Review cash flow",
    accuracy: "Compare forecast vs actual", followups: "Prepare customer follow-ups", forecast: "View forecast breakdown",
  };
  const button = (key) => `<button type="button" class="ghost-btn pi-action" data-pi-open="${key}">${titles[key]}</button>`;
  const block = (id, title, body) => `<details id="pi-${id}" class="fc-card pi-block"><summary>${title}</summary><div class="pi-body">${body}</div></details>`;
  const tiles = (pairs) => `<dl class="pi-tiles">${pairs.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>`;
  const note = (value) => `<p class="fc-muted">${esc(value)}</p>`;
  const list = (values) => `<ul class="pi-list">${values.map((value) => `<li>${esc(value)}</li>`).join("")}</ul>`;
  const table = (headers, rows) => `<div class="fc-table-wrap"><table class="fc-table"><thead><tr>${headers.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  const readDate = (value) => value ? String(value).slice(0, 10) : "—";
  const repairLink = (row) => `<button type="button" class="ghost-btn pi-repair" data-pi-repair="${esc(row.id)}">${esc(row.device || row.id)} · #${esc(row.id)}</button>`;

  function riskBlock(data) {
    return block("risks", "Business risks", (data.risks.length ? `<ul class="pi-list pi-risks">${data.risks.map((r) => `<li>
      <strong>${esc(r.title)}</strong> ${r.impact == null ? "" : esc(money(r.impact))}
      <p>${esc(r.detail)} <small>${esc(r.confidence)}</small></p>${button(r.action)}
    </li>`).join("")}</ul>` : note("No risks met the current detection thresholds."))
      + note(`Checked ${new Date(data.generatedAt).toLocaleString("en-TT", { timeZone: "America/Port_of_Spain" })}. ${data.inventoryChecked ? "Includes the latest stock check." : "A recent stock check is unavailable."}`));
  }

  function pipelineBlock(data) {
    return block("repairs", "Priority repairs", tiles([
      ["Expected pipeline profit", money(data.weightedPipelineProfit.value)],
      ["Expected outstanding repair cash", money(data.expectedRemainingRepairCash.value)],
      ["Historical observations", data.trainingExamples],
      ["Collection Brier score", data.evaluation.collection.brier ?? "Too few test cases"],
    ]) + (data.repairs.length ? table(["Repair", "Status", "Completion", "Collection", "Next step"], data.repairs.map((row) => [
      repairLink(row), esc(row.status), esc(pct(row.completionProbability)), esc(pct(row.collectionProbability)),
      esc(row.priority) + (row.estimatedPartArrival ? `<small> · ETA ${esc(row.estimatedPartArrival)}</small>` : ""),
    ])) : note("No open repairs were found."))
      + list(data.notes));
  }

  function targetBlock(data) {
    if (!data) return "";
    const goal = (label, values) => [label, esc(money(values.target)), esc(money(values.actual)), esc(money(values.estimate)), esc(money(values.predictedShortfall)), esc(money(values.requiredDaily))];
    return block("recovery", "Sales target recovery",
      note(`${data.basis} · ${data.remainingDays} operating days remaining`)
      + table(["Measure", "Target", "Actual", "Expected", "Shortfall", "Needed per day"], [goal("Sales", data.revenue), goal("Net profit", data.netProfit)])
      + (data.extraRepairsNeeded != null ? note(`Roughly ${data.extraRepairsNeeded} additional cost-confirmed repairs at the observed profit per repair.`) : "")
      + (data.repairOpportunities.length ? `<h4>Repair opportunities</h4><ul class="pi-list">${data.repairOpportunities.map((row) => `<li>${repairLink(row)} · ${esc(row.priority)}</li>`).join("")}</ul>` : "")
      + `<div id="pi-followups"><h4>Quotes to follow up</h4>${data.quoteFollowUps.length ? table(["Lead", "Quote", "Follow-up"], data.quoteFollowUps.map((row) => [
        esc([row.device, row.issue].filter(Boolean).join(" · ") || row.id), esc(money(row.quoted)), esc(readDate(row.due)),
      ])) : note("No open quotes with a recorded value were found.")}<button type="button" class="ghost-btn" data-pi-open="leads">Open leads</button></div>`
      + list(data.notes));
  }

  function cashBlock(data) {
    return block("cash", "Cash flow and spending capacity", note(`Next ${data.days} days through ${data.through}`)
      + tiles([["Recorded bank", money(data.actual.liquid == null ? null : data.actual.bank)], ["Recorded cash", money(data.actual.liquid == null ? null : data.actual.cash)], ["Safe to spend", money(data.safeToSpend)],
        ["Inventory capacity", money(data.inventoryCapacity)], ["Estimated inflows", money(data.expectedCashIn)], ["Estimated outflows", money(data.expectedCashOut)],
        ["Conservative closing balance", money(data.conservativeBalance)], ["Expected closing balance", money(data.projectedBalance)], ["Optimistic closing balance", money(data.optimisticBalance)],
        ["Repair break-even sales", money(data.repairSalesBreakEven)], ["Overdue invoice balances", money(data.receivables.overdueInvoices)], ["Payroll reserve", money(data.reserved.payrollReserve)]])
      + list(data.notes));
  }

  function accuracyBlock(data) {
    return block("accuracy", "Forecast vs actual",
      (data.metrics.length ? table(["Period", "Scored periods", "MAE", "RMSE", "WAPE", "Bias", "Coverage"], data.metrics.map((r) => [
        esc(r.period), r.samples, esc(money(r.mae)), esc(money(r.rmse)), r.wape == null ? "—" : r.wape + "%", esc(money(r.bias)), r.coverage == null ? "—" : r.coverage + "%",
      ])) : note("Accuracy appears after a stored forecast period closes and the daily check records its actual result."))
      + (data.recent.length ? table(["Period", "Statistical model", "Forecast", "Actual", "Error"], data.recent.map((r) => [
        esc(r.from + (r.to === r.from ? "" : " – " + r.to)), esc(r.model), esc(money(r.figure)), esc(money(r.actual)), esc(money(r.error)),
      ])) : "") + list(data.notes));
  }

  const changeFields = [["inventory", "Parts purchase (TTD)"], ["advertising", "Additional advertising (TTD)"],
    ["payroll", "Additional payroll (TTD)"], ["delayPurchases", "Defer scheduled purchases (TTD)"],
    ["priceChangePercent", "Price change (%)"], ["salesVolumeChangePercent", "Sales volume change (%)"],
    ["cashSalesExposurePercent", "Share of cash receipts affected (%)"]];
  function simulationBlock() {
    return block("simulation", "Financial simulation",
      `<form id="piScenario" class="pi-form"><div class="pi-fields">${changeFields.map(([name, label]) => `<label>${esc(label)}<input class="text-input" name="${name}" type="number" step="any" placeholder="0"></label>`).join("")}</div>
      <button type="submit" class="primary-btn">Run simulation</button><div id="piScenarioResult" role="status"></div></form>`);
  }

  function settingsDialog() {
    if (!loaded || $("piSettingsDialog")) return;
    const config = loaded.settings;
    let deviceTarget = null;
    try { deviceTarget = Number(localStorage.getItem("rpc_monthly_sales_goal")) || null; } catch (_) { /* settings remain editable */ }
    const dialog = document.createElement("dialog");
    dialog.className = "orin-model-dialog pi-dialog";
    dialog.id = "piSettingsDialog";
    dialog.setAttribute("aria-labelledby", "piSettingsTitle");
    const fields = [["revenueTarget", "Monthly sales target"], ["profitTarget", "Monthly net profit target"], ["payrollReserve", "Payroll reserve"],
      ["supplierCommitments", "Extra supplier commitments"], ["otherCommitments", "Other extra commitments"], ["inventoryBudget", "Inventory budget"]];
    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    dialog.innerHTML = `<form>
      <h3 id="piSettingsTitle">Forecast settings</h3>
      <fieldset><legend>Operating days</legend><div class="pi-weekdays">${dayNames.map((day, i) => `<label><input type="checkbox" name="openDays" value="${i}"${config.openDays.includes(i) ? " checked" : ""}> ${day}</label>`).join("")}</div></fieldset>
      <label>Closed dates (YYYY-MM-DD, one per line)<textarea class="text-input" name="closedDates" rows="2">${esc(config.closedDates.join("\n"))}</textarea></label>
      <div class="pi-fields">${fields.map(([key, label]) => `<label>${esc(label)} (TTD)<input class="text-input" name="${key}" type="number" min="0" step="0.01" value="${esc(config[key] ?? (key === "revenueTarget" ? deviceTarget : null) ?? "")}"></label>`).join("")}</div>
      <p class="fc-muted">Enter 0 for reserves with no balance due. Extra commitments are set aside beyond typical spending.</p>
      <p class="orin-error" role="alert" hidden></p>
      <div class="form-actions"><button type="button" class="ghost-btn" data-pi-cancel>Cancel</button><button type="submit" class="primary-btn">Save settings</button></div>
    </form>`;
    document.body.append(dialog);
    const form = dialog.querySelector("form");
    dialog.querySelector("[data-pi-cancel]").onclick = () => dialog.close();
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    form.onsubmit = async (event) => {
      event.preventDefault();
      const save = form.querySelector("[type=submit]");
      const error = form.querySelector("[role=alert]");
      if (save.disabled) return;
      save.disabled = true;
      try {
        const values = new FormData(form);
        const settings = Object.fromEntries(fields.map(([key]) => [key, values.get(key)]));
        settings.openDays = values.getAll("openDays").map(Number);
        settings.closedDates = String(values.get("closedDates") || "").split(/[\s,]+/).filter(Boolean);
        if (!settings.openDays.length) throw new Error("Select at least one operating day.");
        if (settings.closedDates.some((day) => !/^\d{4}-\d{2}-\d{2}$/.test(day))) throw new Error("Enter closed dates as YYYY-MM-DD.");
        await api({ action: "savePredictiveSettings", settings });
        dialog.close();
        window.dispatchEvent(new Event("rpc-predictive-settings-change"));
        await loadOverview();
      } catch (err) { error.textContent = err.message; error.hidden = false; }
      finally { save.disabled = false; }
    };
    dialog.showModal();
  }

  function renderOverview(data) {
    const mount = $("predictiveMount");
    const expanded = [...mount.querySelectorAll("details[open][id]")].map((el) => el.id);
    mount.innerHTML = `<div class="leads-heading-row"><div><p class="dashboard-eyebrow">Planning</p><h3>Predictive intelligence</h3></div>
      <button type="button" class="ghost-btn" data-pi-settings>Forecast settings</button></div>
      ${riskBlock(data.risks)}${pipelineBlock(data.pipeline)}${targetBlock(data.target)}${cashBlock(data.cash)}${simulationBlock()}${accuracyBlock(data.accuracy)}`;
    expanded.forEach((id) => { if ($(id)) $(id).open = true; });
  }

  async function loadOverview() {
    const mount = $("predictiveMount");
    if (!mount || !ownerUnlocked()) return;
    const request = ++seq;
    mount.hidden = false;
    if (!loaded) mount.innerHTML = '<p class="fc-muted" role="status">Loading predictive intelligence…</p>';
    try {
      const data = await api({ action: "predictiveOverview", basis });
      if (request !== seq || !ownerUnlocked()) return;
      loaded = data;
      renderOverview(data);
    } catch (err) {
      if (request !== seq) return;
      if (!ownerUnlocked()) { clear(); return; }
      mount.innerHTML = `<p class="orin-error" role="alert">${esc(err.message)}</p><button type="button" class="ghost-btn" data-pi-load>Try again</button>`;
    }
  }

  function clear() {
    loaded = null;
    seq++;
    for (const id of ["predictiveMount", "predictiveRestockMount"]) {
      const el = $(id);
      if (el) { el.hidden = true; el.innerHTML = ""; }
    }
    if ($("predictiveRestockButton")) $("predictiveRestockButton").hidden = true;
    $("piSettingsDialog")?.close();
  }

  function renderRestock(data) {
    const mount = $("predictiveRestockMount");
    const rows = data.recommendations.map((r) => [esc([r.name, r.quality].filter(Boolean).join(" · ")), r.onHand, r.onOrder,
      esc(String(r.demand ?? "—")), esc(readDate(r.reorderBy)), r.reorder, esc(money(r.cost)),
      esc(r.expectedReturn ? `${r.expectedReturn.percent}% (${r.expectedReturn.samples})` : "—"),
      esc(r.withinBudget == null ? "—" : r.withinBudget ? "Within budget" : "Review budget")]);
    mount.innerHTML = `<h3>Demand forecast</h3>${note(`${data.trackedDays} days of movement history · ${data.days}-day forecast`)}
      ${rows.length ? table(["Part", "Available", "Incoming", "Expected demand", "Order by", "Quantity", "Estimate", "Part return (repairs)", "Budget"], rows) : note("No statistical reorder recommendation has enough lead-time and consumption evidence.")}
      ${data.demand.length ? `<details><summary>Tracked part forecasts</summary>${table(["Part", "Demand", "Range", "Method", "Strategy"], data.demand.map((r) => [
        esc(r.name), esc(String(r.demand)), esc(r.interval?.low == null ? "—" : `${r.interval.low}–${r.interval.high}`), esc(r.method), esc(r.strategy),
      ]))}</details>` : ""}
      ${data.slow.length ? `<details><summary>Slow or unused stock</summary>${table(["Part", "On hand", "Usage", "Turnover"], data.slow.map((r) => [esc(r.name), r.onHand, r.consumed, esc(String(r.turnover ?? "—"))]))}</details>` : ""}
      ${data.unmappedIncoming ? note(`${data.unmappedIncoming} incoming order lines could not be matched to an inventory item.`) : ""}
      ${list(data.notes)}`;
  }

  async function loadRestock() {
    const mount = $("predictiveRestockMount");
    if (!mount || !ownerUnlocked()) return;
    mount.hidden = false;
    mount.innerHTML = '<p class="fc-muted" role="status">Checking recorded parts demand…</p>';
    try {
      const { restock } = await api({ action: "predictiveRestock", days: Number($("restockCover")?.value) || 21 });
      if (ownerUnlocked()) renderRestock(restock);
    } catch (err) { if (ownerUnlocked()) mount.innerHTML = `<p class="orin-error">${esc(err.message)}</p>`; }
  }

  const scrollTo = (el) => {
    if (!el) return;
    el.scrollIntoView({ block: "start" });
    el.querySelector("summary, button, input")?.focus({ preventScroll: true });
  };
  async function openSection(key) {
    if (key === "restock" || key === "leads") {
      window.RPC_SHOW_VIEW?.(key === "restock" ? "partsOrders" : "leads");
      if (key === "restock") { window.RPC_SET_PARTS_PANEL?.("restock"); await loadRestock(); scrollTo($("predictiveRestockMount")); }
      return;
    }
    if (!ownerUnlocked()) { toast("Unlock Forecast & profit with the owner PIN."); return; }
    if ($("forecastMount")?.closest("[hidden]")) {
      window.RPC_SHOW_VIEW?.("account");
      window.RPC_ACCOUNT_PANEL?.("forecast");
    }
    if (key === "forecast") {
      if ($("fcForecastBreakdown")) scrollTo($("fcForecastBreakdown"));
      else focusBreakdown = true;
      return;
    }
    if (!loaded) { await loadOverview(); }
    const el = $("pi-" + (key === "followups" ? "recovery" : key));
    if (el) { el.open = true; scrollTo(key === "followups" ? $("pi-followups") || el : el); }
    else toast("This section is unavailable on this device.");
  }
  window.RPC_OPEN_PREDICTIVE = openSection;

  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-pi-open], [data-pi-load], [data-pi-settings], [data-pi-repair], [data-pi-restock]");
    if (!target) return;
    if (target.dataset.piOpen) openSection(target.dataset.piOpen);
    else if (target.dataset.piRepair) { window.RPC_SHOW_VIEW?.("intake"); window.RPC_OPEN_TICKET_BY_ID?.(target.dataset.piRepair); }
    else if (target.matches("[data-pi-settings]")) settingsDialog();
    else if (target.matches("[data-pi-restock]")) loadRestock();
    else loadOverview();
  });

  document.addEventListener("submit", async (event) => {
    const form = event.target;
    if (form.id !== "piScenario") return;
    event.preventDefault();
    const send = form.querySelector("button");
    if (send.disabled) return;
    send.disabled = true;
    const result = $("piScenarioResult");
    result.textContent = "Calculating…";
    try {
      const scenario = Object.fromEntries(new FormData(form));
      const { scenario: estimate } = await api({ action: "predictiveScenario", scenario });
      result.innerHTML = tiles([["Estimated cash change", money(estimate.estimatedCashDelta)],
        ["Baseline closing balance", money(estimate.baselineProjectedBalance)], ["Scenario closing balance", money(estimate.projectedBalance)],
        ["Possible shortage", money(estimate.shortage)]]) + list(estimate.notes);
    } catch (err) { result.textContent = err.message; }
    finally { send.disabled = false; }
  });

  window.addEventListener("rpc-forecast-ready", (event) => {
    const next = event.detail?.basis;
    if (next !== basis) { basis = next; if (loaded) loadOverview(); }
    if (focusBreakdown) { focusBreakdown = false; scrollTo($("fcForecastBreakdown") || $("forecastMount")); }
  });
  window.addEventListener("rpc-owner-mode-change", () => { if (!ownerUnlocked()) clear(); });
  window.addEventListener("storage", (event) => { if (event.key === "rpc_parts_owner_pin" && !ownerUnlocked()) clear(); });
  window.addEventListener("rpc-forecast-locked", clear);
  window.addEventListener("rpc-enter-restock", () => {
    if ($("predictiveRestockButton")) $("predictiveRestockButton").hidden = !ownerUnlocked();
  });
})();

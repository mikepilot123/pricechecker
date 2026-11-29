(function () {
  "use strict";
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const money = (value) => value == null ? "Unavailable" : new Intl.NumberFormat("en-TT", { style: "currency", currency: "TTD", currencyDisplay: "narrowSymbol" }).format(value).replace(/^\$/, "TT$");
  const usd = (value) => "US$" + Number(value || 0).toFixed(2);
  const date = (value) => value ? new Intl.DateTimeFormat("en-TT", { timeZone: "America/Port_of_Spain", dateStyle: "medium", timeStyle: "short" }).format(new Date(value)) : "Pending";
  const tabs = [
    ["briefing", "Daily Briefing"], ["opportunities", "Opportunity Radar"], ["forecast", "Sales Forecasting"],
    ["inventory", "Smart Inventory"], ["finance", "Financial Intelligence"], ["health", "Business Health"],
    ["suppliers", "Supplier Intelligence"], ["inbox", "Sorin’s Inbox"], ["watch", "Active Watchlist"],
    ["strategy", "Strategic Recommendations"], ["performance", "Sorin Performance"], ["settings", "Settings"],
  ];
  const toggles = [
    ["enabled", "Proactive intelligence"], ["operations", "Operational findings"], ["anomalies", "Sales anomaly detection"],
    ["forecasting", "Sales forecasting"], ["inventory", "Inventory monitoring"], ["suppliers", "Supplier monitoring"],
  ];
  const inputs = [
    ["staleDays", "Days before a repair is flagged", 1, 90], ["collectionDays", "Days before collection is flagged", 1, 90],
    ["salesDropPercent", "Sales alert threshold (%)", 5, 100], ["monthlySalesTarget", "Monthly billed sales target (TT$)", 0, 100000000],
    ["turnaroundTargetDays", "Target turnaround (days)", 1, 90], ["marginTargetPercent", "Target gross margin (%)", 1, 100],
    ["weeklyRepairTarget", "Weekly pickup target", 1, 1000], ["defaultLeadDays", "Default supplier lead time (days)", 1, 180],
    ["safetyDays", "Inventory safety stock (days)", 0, 60],
  ];
  const empty = (message) => '<p class="sorin-intel-empty">' + esc(message) + '</p>';
  const card = (label, value) => `<div class="sorin-intel-card"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`;
  const table = (heading, rows) => `<div class="orin-table-wrap"><table class="orin-table"><thead><tr>${heading.map((label) => `<th scope="col">${esc(label)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((value) => `<td>${esc(value)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  const displayNumber = (key) => '<input class="text-input" name="' + key + '" type="number" step="any" min="0" required>';
  const options = (items) => items.map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join("");
  const views = { Expense: "account", Lead: "leads", "Parts order": "partsOrders", "Customer follow-up": "intel", "Picked-up repairs": "intake" };

  window.RPC_MOUNT_SORIN_INTELLIGENCE = function (launch, post, ownerPin) {
    let dialog, data, previousFocus, pinnedOwner, timer;
    let section = "briefing";
    let filter = "active";
    let sequence = 0;

    function close() {
      if (!dialog?.open) return;
      dialog.close();
    }

    function syncOwner() {
      if (dialog?.open && ownerPin() !== pinnedOwner) close();
    }

    async function load(message = "") {
      if (!dialog.open) return;
      syncOwner();
      if (!dialog.open) return;
      const current = ++sequence;
      const report = dialog.querySelector("[data-intel-report]");
      report.textContent = message || "Loading intelligence…";
      try {
        const result = await post({ action: "intelligenceStatus", filter });
        syncOwner();
        if (dialog.open && sequence === current) { data = result; report.textContent = message; render(); }
      } catch (error) {
        syncOwner();
        if (dialog.open && sequence === current) { data = null; render(); report.textContent = error.message; }
      }
    }

    function evidenceLinks(items) {
      return items.map(({ table, id, recordId }) => {
        const view = table === "Repair" ? "intake" : views[table];
        const label = table + " · " + id;
        return view ? `<button type="button" class="orin-chip" data-source="${view}" data-id="${esc(recordId || id)}" data-table="${esc(table)}">${esc(label)}</button>` : esc(label);
      }).join(" ");
    }

    function findings(rows, controls = false) {
      if (!rows.length) return empty("No findings in this view.");
      return `<div class="sorin-intel-list">${rows.map((row) => {
        const item = row.detail || row;
        const actions = row.disposition ? [["investigate", "Recheck records"], ["reopen", "Reopen"], [row.saved ? "unsave" : "save", row.saved ? "Unsave" : "Save"]] : [
          ["read", "Mark read"], ["investigate", "Recheck records"], [row.saved ? "unsave" : "save", row.saved ? "Unsave" : "Save"],
          ["snooze", "Snooze 1 day"], ["useful", "Useful"], ["irrelevant", "Irrelevant"],
          ["addressed", "Already addressed"], ["accepted", "Accept"], ["dismissed", "Dismiss"],
        ];
        if (row.snoozed_until && new Date(row.snoozed_until).getTime() > Date.now()) actions.push(["reopen", "End snooze"]);
        return `<article class="sorin-intel-card"><p class="sorin-intel-meta">${esc(item.category)} · ${item.priority === 1 ? "High" : "Medium"} priority · ${esc(item.verification)}${row.key && !row.read_at ? " · Unread" : ""}</p>
          <h3>${esc(item.title)}</h3><p>${esc(item.summary)}</p><p><strong>Next step</strong> ${esc(item.next)}</p>
          <details><summary>Supporting records${row.detected_at ? " · " + esc(date(row.detected_at)) : ""}</summary>
          <div class="sorin-intel-actions">${evidenceLinks(item.evidence)}</div>
          ${item.calculation ? `<p>${Object.entries(item.calculation).map(([key, value]) => `${esc(key.replace(/[A-Z]/g, (c) => " " + c.toLowerCase()))} ${esc(Array.isArray(value) ? value.map(money).join(", ") : value)}`).join(" · ")}</p>` : ""}</details>
          ${row.disposition || row.feedback || row.resolved_at ? `<p class="sorin-intel-meta">${esc([row.disposition, row.feedback, row.resolved_at && "Condition cleared in records"].filter(Boolean).join(" · "))}</p>` : ""}
          ${controls ? `<div class="sorin-intel-actions">${actions.filter(([key]) => key !== "read" || !row.read_at).map(([key, label]) => `<button type="button" class="ghost-btn" data-finding="${esc(row.key)}" data-decision="${key}">${esc(label)}</button>`).join("")}</div>` : ""}</article>`;
      }).join("")}</div>`;
    }

    function forecast(f) {
      if (!f) return empty("Sales forecasting is disabled.");
      const pipeline = f.pipeline && `<div class="sorin-intel-cards">${card("Open priced quotes · 90 days", f.pipeline.open)}${card("Quoted value · potential", money(f.pipeline.quotedValue))}${card("Conversion-weighted value · potential", money(f.pipeline.estimatedValue))}</div>
        <p class="sorin-intel-meta">The pipeline is displayed separately from projected sales. The estimate uses ${f.pipeline.decided} decided quotes and requires at least 15.</p>`;
      if (!f.reliable) return empty(f.reason + " Recorded so far: " + f.days + " days and " + f.priced + " priced pickups.") + (pipeline || "");
      const rows = [["Today", f.day], ["Next 7 days", f.week], ["Current month", f.month]];
      const points = [...f.history.slice(-14).map((row) => ({ day: row.day, value: row.revenue, actual: true })),
        ...f.days.slice(0, 14).map((row) => ({ day: row.day, value: row.expected }))];
      const max = Math.max(1, ...points.map((row) => Math.abs(row.value)));
      return `<p>Forecasts use weekday averages from the last ${Math.min(f.history.length, 56)} complete days. Conservative and optimistic scenarios use historical variation and are indicative ranges.</p>
        ${table(["Period", "Conservative", "Expected", "Optimistic", "Expected pickups"], rows.map(([label, row]) => [label, money(row.conservative), money(row.expected), money(row.optimistic), row.volume]))}
        <div class="sorin-intel-cards">${card("Recorded month-to-date sales", money(f.actual))}${card("Monthly target gap", f.target ? money(f.targetGap) : "Set a target in Settings")}${card("Monthly gross profit estimate", money(f.grossProfitEstimate))}</div>
        ${pipeline || ""}<p class="sorin-intel-meta">Historical bars in slate · expected sales in green. Profit coverage ${f.marginCoverage.known}/${f.marginCoverage.total} pickups in the prior 56 days.</p>
        <div class="sorin-intel-chart" role="img" aria-label="Previous 14 days of billed sales and expected sales for the next 14 days">${points.map((row) => `<div title="${esc(row.day + " · " + money(row.value))}" class="${row.actual ? "actual" : "expected"}" style="--height:${Math.abs(row.value) / max * 100}%"></div>`).join("")}</div>
        <details><summary>Daily values and scenario ranges</summary>${table(["Date", "Actual", "Conservative", "Expected", "Optimistic"], [
          ...f.history.slice(-14).map((row) => [row.day, money(row.revenue), "–", "–", "–"]),
          ...f.days.slice(0, 14).map((row) => [row.day, "–", money(row.conservative), money(row.expected), money(row.optimistic)]),
        ])}</details>
        <form data-intel-form="simulation" class="sorin-intel-actions"><label>Change in remaining billed sales (%) <input class="text-input" type="number" name="change" min="-100" max="1000" value="0" required></label><button class="ghost-btn" type="submit">Simulate</button><output aria-live="polite"></output></form>`;
    }

    function preferences(settings) {
      return `<form data-intel-form="settings">
        <div class="sorin-intel-cards">${toggles.map(([key, label]) => `<label><input type="checkbox" name="${key}" ${settings[key] ? "checked" : ""}> ${label}</label>`).join("")}</div>
        <fieldset><legend>Working days for the 5:45 a.m. Trinidad briefing</legend><div class="sorin-intel-actions">
          ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((label, day) => `<label><input type="checkbox" name="briefingDays" value="${day}" ${settings.briefingDays.includes(day) ? "checked" : ""}> ${label}</label>`).join("")}</div></fieldset>
        <div class="sorin-intel-cards">${inputs.map(([key, label, min, max]) => `<label>${label}<input class="text-input" type="number" name="${key}" min="${min}" max="${max}" step="any" value="${esc(settings[key])}" required></label>`).join("")}</div>
        <button type="submit" class="primary-btn">Save preferences</button>
      </form>`;
    }

    function watches(entries) {
      return `<p>Active objectives are checked when the Intelligence Centre runs.</p>
        ${entries.length ? entries.map((watch) => `<div class="sorin-intel-card"><h3>${esc(watch.title)}</h3>
        <p>${watch.metric === "monthlySales" ? "Monthly billed sales forecast" : "Weekly pickups"} ${esc(watch.direction)} ${esc(watch.threshold)}${watch.until ? " · through " + esc(watch.until) : ""} · ${watch.enabled ? "Active" : "Paused"}</p>
        <button class="ghost-btn" type="button" data-watch="${esc(watch.id)}" data-watch-action="toggle">${watch.enabled ? "Pause" : "Resume"}</button>
        <button class="ghost-btn" type="button" data-watch="${esc(watch.id)}" data-watch-action="remove">Remove</button></div>`).join("") : empty("No watchlist objectives yet.")}
        <form data-intel-form="watch" class="sorin-intel-form">
          <label>Name <input class="text-input" type="text" name="title" maxlength="120" required></label>
          <label>Metric <select class="text-input" name="metric">${options([["monthlySales", "Monthly billed sales forecast"], ["weeklyPickups", "Weekly pickups"]])}</select></label>
          <label>Trigger <select class="text-input" name="direction">${options([["below", "Below"], ["above", "Above"]])}</select></label>
          <label>Threshold ${displayNumber("threshold")}</label>
          <label>End date <input class="text-input" type="date" name="until"></label>
          <label>Priority <select class="text-input" name="priority">${options([[2, "Medium"], [1, "High"]])}</select></label>
          <button type="submit" class="primary-btn">Add objective</button>
        </form>`;
    }

    function content() {
      const { settings, snapshot: s, performance, budget } = data;
      if (section === "settings") return preferences(settings);
      if (section === "watch") return watches(settings.watches);
      if (section === "inbox") return `<label>Inbox view <select class="text-input" data-filter>${[["active", "Active"], ["snoozed", "Snoozed"], ["saved", "Saved"], ["history", "History"]].map(([key, label]) => `<option value="${key}" ${filter === key ? "selected" : ""}>${label}</option>`).join("")}</select></label>${findings(data.findings, true)}`;
      if (section === "performance") return `<div class="sorin-intel-cards">${card("Distinct findings", performance.generated)}${card("Marked useful", performance.useful)}${card("Marked irrelevant", performance.irrelevant)}${card("Accepted", performance.accepted)}${card("Accepted with condition cleared", performance.accepted_resolved)}${card("Dismissed", performance.dismissed)}${card("Monthly AI usage / cap", usd(budget.usedUsd) + " / " + usd(budget.limitUsd))}${card("Average daily forecast error", money(s?.accuracy.meanAbsoluteError))}${card("Forecast days evaluated", s?.accuracy.observations || 0)}</div><p>A cleared condition can be observed in the records. Financial impact needs separate verification.</p>`;
      if (!s) return empty("The first briefing is pending. Select Run analysis to generate it from current records.");
      switch (section) {
        case "briefing":
          return `<p>Business performance for ${esc(s.briefing.period.from)} through ${esc(s.briefing.period.to)}.</p>
            <div class="sorin-intel-cards">${card("Billed repair sales", money(s.briefing.repairs.revenue))}${card("Repairs received", s.briefing.repairs.received)}${card("Repairs picked up", s.briefing.repairs.completed)}${card("Median turnaround", s.briefing.repairs.medianTurnaroundDays == null ? "Unavailable" : s.briefing.repairs.medianTurnaroundDays + " days")}</div>
            ${s.briefing.pricedPickups < s.briefing.repairs.completed ? `<p class="sorin-intel-meta">${s.briefing.pricedPickups} of ${s.briefing.repairs.completed} pickups have a recorded price.</p>` : ""}
            ${s.briefing.monthlySalesTarget > 0 ? `<p><strong>Monthly billed sales through yesterday</strong> ${esc(money(s.briefing.monthSales))} of ${esc(money(s.briefing.monthlySalesTarget))}</p>` : ""}
            <h3>Priorities for today</h3>${findings(s.briefing.priorities)}`;
        case "opportunities": return findings(data.findings.filter((row) => row.detail.category === "Growth"));
        case "forecast": return forecast(s.forecast);
        case "inventory":
          if (!s.inventory) return empty("Inventory monitoring is disabled.");
          if (s.inventory.error) return empty(s.inventory.error);
          return `<p>Suggested quantities use 56 days of recorded net consumption, supplier lead time and safety stock. Linked incoming units for existing repairs are reserved for those repairs.</p>
            ${s.inventory.unmatchedOrderLines ? `<p>${s.inventory.unmatchedOrderLines} incoming order lines have no stock link. Check them before ordering.</p>` : ""}
            <div class="sorin-intel-cards">${card("8+ units used · 56 days", s.inventory.classifications.fast)}${card("2–7 units used · 56 days", s.inventory.classifications.slow)}${card("0–1 units used · 56 days", s.inventory.classifications.noRecentUsage)}</div>${s.inventory.items.length
            ? table(["Part", "On hand", "Incoming", "Used", "Lead days", "Reorder point", "Suggested quantity"], s.inventory.items.map((r) =>
              [r.section + " · " + r.label, r.onHand, r.incoming, r.used, r.leadDays + (r.leadKnown ? " recorded" : " assumed"), r.reorderPoint, r.quantity]))
            : empty("No purchase suggestions meet the evidence threshold.")}`;
        case "finance": return `<div class="sorin-intel-cards">${card("Recorded repair cash collected · 7 days", money(s.finance.cash.totalCollected))}${card("Recorded expenses · 7 days", money(s.finance.expenses.total))}${card("Gross profit on known costs · 56 days", s.finance.profit.costKnownRepairs ? money(s.finance.profit.grossProfitOnKnownCost) : "Unavailable")}</div><p>Direct costs confirmed for ${s.finance.profit.costKnownRepairs} of ${s.finance.profit.repairs} pickups in the prior 56 days.</p>${findings(data.findings.filter((row) => row.detail.category === "Financial"))}`;
        case "health": return `<div class="sorin-intel-cards">${card("Overall score", s.health.overall == null ? "Insufficient data" : s.health.overall + " / 100")}${s.health.sections.map((r) => card(r.label, r.score == null ? "Insufficient data" : r.score + " / 100")).join("")}</div><p>${esc(s.health.method)}</p><ul>${s.health.sections.map((r) => `<li>${esc(r.evidence)}</li>`).join("")}</ul>`;
        case "suppliers":
          if (!s.suppliers) return empty("Supplier monitoring is disabled.");
          return `<p>Orders from ${esc(s.suppliers.from)} through ${esc(s.suppliers.to)}. Delivery estimates require at least three recorded arrivals.</p>${s.suppliers.profiles.length ? table(["Supplier", "Order lines", "Arrived", "Outstanding", "Median days", "Recent IDs"],
            s.suppliers.profiles.map((r) => [r.vendor, r.lines, r.received, r.outstanding, r.median_days ?? "Unavailable", r.records.join(", ")])) : empty("No supplier orders recorded in this period.")}`;
        case "strategy": return findings(s.briefing.priorities.filter((item) => ["Growth", "Forecast", "Financial", "Supplier", "Watchlist"].includes(item.category)));
        default: return "";
      }
    }

    function render() {
      dialog.querySelectorAll("[data-intel-tab]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.intelTab === section)));
      dialog.querySelector("[data-intel-time]").textContent = data?.snapshot ? "Last analysed " + date(data.snapshot.generatedAt) : "";
      dialog.querySelector("[data-intel-run]").disabled = data?.settings.enabled === false;
      dialog.querySelector("[data-intel-content]").innerHTML = data ? content() : "";
    }

    async function mutate(payload, message, control) {
      if (dialog.dataset.busy) return;
      dialog.dataset.busy = "1";
      control.disabled = true;
      const current = sequence;
      const report = dialog.querySelector("[data-intel-report]");
      report.textContent = "Working…";
      try {
        const result = await post(payload);
        if (dialog.open && sequence === current) await load(result.skipped === "off" ? "Proactive intelligence is disabled." : message);
      } catch (error) {
        syncOwner();
        if (dialog.open && sequence === current) report.textContent = error.message;
      } finally {
        delete dialog.dataset.busy;
        control.disabled = false;
      }
    }

    function click(event) {
      const button = event.target.closest("button");
      if (!button) return;
      if (button.hasAttribute("data-intel-close")) return close();
      if (button.hasAttribute("data-intel-run")) return mutate({ action: "intelligenceRun" }, "Analysis complete.", button);
      if (button.dataset.intelTab) { section = button.dataset.intelTab; render(); return; }
      if (button.dataset.finding) return mutate({ action: "intelligenceFinding", key: button.dataset.finding, do: button.dataset.decision }, button.dataset.decision === "investigate" ? "Supporting records rechecked." : "Finding updated.", button);
      if (button.dataset.watch) {
        const removing = button.dataset.watchAction === "remove";
        const watches = data.settings.watches.flatMap((watch) => watch.id === button.dataset.watch
          ? removing ? [] : [{ ...watch, enabled: !watch.enabled }] : [watch]);
        return mutate({ action: "intelligenceSettings", settings: { watches } }, "Watchlist updated.", button);
      }
      if (button.dataset.source) {
        close();
        window.RPC_SHOW_VIEW?.(button.dataset.source);
        if (button.dataset.table === "Repair") window.RPC_ENSURE_TICKETS?.().then(() => window.RPC_OPEN_TICKET_BY_ID?.(button.dataset.id));
        if (button.dataset.table === "Lead") window.RPC_OPEN_LEAD_BY_ID?.(button.dataset.id);
        if (button.dataset.table === "Parts order") window.RPC_OPEN_PARTS_ORDER_BY_ID?.(button.dataset.id);
        if (button.dataset.table === "Customer follow-up") window.RPC_OPEN_CONVERSATION?.(button.dataset.id);
      }
    }

    function submit(event) {
      const form = event.target;
      const name = form.dataset.intelForm;
      if (!name) return;
      event.preventDefault();
      const values = new FormData(form);
      if (name === "simulation") {
        const { month, actual } = data.snapshot.forecast;
        const estimate = actual + (month.expected - actual) * (1 + Number(values.get("change")) / 100);
        form.querySelector("output").textContent = "Simulated monthly sales " + money(estimate);
        return;
      }
      let settings;
      if (name === "watch") {
        if (data.settings.watches.length >= 30) {
          dialog.querySelector("[data-intel-report]").textContent = "The watchlist is limited to 30 objectives.";
          return;
        }
        settings = { watches: [...data.settings.watches, { ...Object.fromEntries(values), threshold: Number(values.get("threshold")), priority: Number(values.get("priority")) }] };
      } else {
        settings = Object.fromEntries([
          ...toggles.map(([key]) => [key, values.has(key)]),
          ...inputs.map(([key]) => [key, Number(values.get(key))]),
          ["briefingDays", values.getAll("briefingDays").map(Number)],
        ]);
      }
      mutate({ action: "intelligenceSettings", settings }, "Preferences saved.", event.submitter || form.querySelector("button"));
    }

    function open() {
      if (!ownerPin()) return;
      if (!dialog) {
        dialog = document.createElement("dialog");
        dialog.className = "sorin-intel";
        dialog.setAttribute("aria-labelledby", "sorinIntelligenceTitle");
        document.body.append(dialog);
        dialog.addEventListener("click", click);
        dialog.addEventListener("submit", submit);
        dialog.addEventListener("change", (event) => {
          if (event.target.hasAttribute("data-filter")) { filter = event.target.value; load(); }
        });
        dialog.addEventListener("close", () => {
          sequence++;
          data = null;
          dialog.replaceChildren();
          clearInterval(timer);
          previousFocus?.focus();
        });
        window.addEventListener("storage", syncOwner);
        window.addEventListener("rpc-owner-mode-change", syncOwner);
        document.addEventListener("visibilitychange", syncOwner);
      }
      pinnedOwner = ownerPin();
      previousFocus = document.activeElement;
      section = "briefing";
      filter = "active";
      dialog.innerHTML = `<header class="sorin-intel-header"><div><h2 id="sorinIntelligenceTitle">Sorin Intelligence</h2><p data-intel-time></p></div>
        <div class="sorin-intel-actions"><button class="ghost-btn" type="button" data-intel-run>Run analysis</button>
        <button class="ghost-btn" type="button" data-intel-close autofocus>Close</button></div></header>
        <nav aria-label="Intelligence sections">${tabs.map(([key, label]) => `<button type="button" class="ghost-btn" data-intel-tab="${key}" aria-pressed="${key === section}">${label}</button>`).join("")}</nav>
        <p class="sorin-intel-notice" role="status" data-intel-report></p><section class="sorin-intel-content" data-intel-content></section>`;
      dialog.showModal();
      timer = setInterval(syncOwner, 1000);
      load();
    }

    launch.addEventListener("click", open);
    return { open, close };
  };
})();

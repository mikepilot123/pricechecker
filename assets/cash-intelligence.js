/* ============================================================
   Accounting → Cash Flow Intelligence (owner only).
   Server: lib/predictive/finance.js cashFlowForecast, lib/financial/*.
   Every figure comes from the server; this file only lays it out, draws the
   projection and posts the owner's plan inputs back.
   ============================================================ */
(() => {
  "use strict";
  const el = document.getElementById("cashIntelligenceMount");
  if (!el) return;

  const TZ = "America/Port_of_Spain";
  const api = (body) => window.RPC_ORIN_API.post(body);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // Same format as Bank account: dollars and cents, minus sign in front.
  const money = (n, { sign = false } = {}) => n == null || !Number.isFinite(Number(n)) ? "—"
    : (Number(n) < 0 ? "-$" : sign && Number(n) > 0 ? "+$" : "$") + Math.abs(Number(n)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const compact = (n) => {
    const a = Math.abs(n);
    const s = a >= 1e6 ? (a / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : a >= 1e3 ? (a / 1e3).toFixed(a >= 1e5 ? 0 : 1).replace(/\.0$/, "") + "k" : String(Math.round(a));
    return (n < 0 ? "-$" : "$") + s;
  };
  const day = (iso, long = false) => !iso ? "—" : new Date(String(iso).slice(0, 10) + "T12:00:00Z")
    .toLocaleDateString("en-GB", long ? { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" } : { day: "numeric", month: "short", timeZone: "UTC" });
  const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
  const pct = (p) => Math.round(Number(p) * 100) + "%";
  // A detected payment date that has already passed rolls on to its next
  // occurrence after today (monthly keeps the day of the month where it can).
  const nextAfterToday = (iso, cadence) => {
    const today = todayIso(), first = new Date(iso + "T12:00:00Z");
    let next = iso;
    for (let n = 1; next <= today && n < 400; n++) {
      if (cadence === 30) {
        const d = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + n + 1, 0, 12));
        d.setUTCDate(Math.min(first.getUTCDate(), d.getUTCDate()));
        next = d.toISOString().slice(0, 10);
      } else next = new Date(first.getTime() + cadence * n * 86400000).toISOString().slice(0, 10);
    }
    return next;
  };
  const titleCase = (s) => String(s || "").split(" · ").filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" · ") || "Uncategorised";
  const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  const HORIZONS = [7, 14, 30, 60, 90];
  const CADENCE = { 0: "Once", 7: "Weekly", 14: "Every 2 weeks", 30: "Monthly" };
  const MODELS = { mean: "historical average", incumbent: "weekday run rate", weighted: "weighted moving average", smoothing: "exponential smoothing",
    seasonal: "same weekday last week", ets: "trend smoothing", arima: "ARIMA model", theta: "Theta model", croston: "Croston method", sba: "Croston SBA method", tsb: "TSB method" };
  const TABS = [["overview", "Overview"], ["bills", "Bills & spending"], ["orders", "Custom orders & stock"], ["whatif", "What-if"], ["settings", "Settings & accuracy"]];
  const WEEKDAYS = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [0, "Sun"]];
  const FEES = [["usd", "Part cost (USD)"], ["supplierFeesUsd", "Supplier taxes and fees (USD)"], ["shipping", "Shipping (TTD)"], ["duty", "Import charges (TTD)"],
    ["processing", "Processing (TTD)"], ["contingency", "Contingency (%)"], ["price", "Repair price (TTD, optional)"]];
  const SCENARIO = [
    ["Extra spending in this period (TTD)", [["inventory", "Stock purchase"], ["advertising", "Advertising"], ["payroll", "Payroll change"], ["refunds", "Refunds"], ["supplierEarly", "Pay a supplier early"]]],
    ["Timing (TTD)", [["delayPurchases", "Put off flexible bills by up to"], ["cardDelay", "Card payouts arrive late"]]],
    ["Prices and exchange rate (%)", [["fxIncreasePercent", "USD rate goes up by"], ["priceChangePercent", "Repair prices change by"], ["salesVolumeChangePercent", "Number of jobs changes by"], ["cashSalesExposurePercent", "Share of takings affected"]]],
    ["Customer deposits (TTD)", [["extraProtectedDeposits", "New deposits taken"]]],
  ];

  let seq = 0, data = null, days, tab = "overview", compared = [], selected = null, editing = null, quoteFor = null, allocation = null, resizeObs = null;

  const owner = () => !!window.RPC_CURRENT_OWNER_PIN?.();
  const active = () => !el.closest("[hidden]") && owner();
  function guard() {
    const unlocked = owner();
    document.querySelectorAll('[data-account-panel="cashIntelligence"]').forEach((b) => { b.hidden = !unlocked; });
    if (!unlocked) { seq++; data = null; compared = []; allocation = null; editing = null; quoteFor = null; el.replaceChildren(); }
    return unlocked;
  }

  // ---- Small building blocks ---------------------------------------------------
  const tile = (label, value, sub, cls = "", attrs = "") => `<article class="acct-tile ${cls}" ${attrs}><p class="dashboard-eyebrow">${esc(label)}</p><strong>${value}</strong>${sub ? `<small>${sub}</small>` : ""}</article>`;
  const stat = (label, value, sub = "", cls = "") => `<div class="cf-stat ${cls}"><dt>${esc(label)}</dt><dd>${value}</dd>${sub ? `<small>${sub}</small>` : ""}</div>`;
  const table = (headers, rows, cls = "") => `<div class="fc-table-wrap"><table class="fc-table ${cls}"><thead><tr>${headers.map((h) => {
    const [text, num] = Array.isArray(h) ? h : [h, false];
    return `<th scope="col"${num ? ' class="num"' : ""}>${esc(text)}</th>`;
  }).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
  const row = (cells, cls = "") => `<tr${cls ? ` class="${cls}"` : ""}>${cells.map((c) => Array.isArray(c) ? `<td class="num">${c[0]}</td>` : `<td>${c}</td>`).join("")}</tr>`;
  const card = (title, body, { eyebrow = "", cls = "", actions = "", id = "" } = {}) =>
    `<section class="fc-card cf-card ${cls}"${id ? ` id="${id}"` : ""}><div class="cf-card-head"><div>${eyebrow ? `<p class="dashboard-eyebrow">${esc(eyebrow)}</p>` : ""}<h3>${esc(title)}</h3></div>${actions ? `<div class="cf-card-actions">${actions}</div>` : ""}</div>${body}</section>`;
  const btn = (action, label, { id = "", cls = "ghost-btn", ico = "", extra = "" } = {}) =>
    `<button type="button" class="${cls} cf-btn" data-cash="${action}" data-id="${esc(id)}" ${extra}>${ico ? icon(ico) : ""}${esc(label)}</button>`;
  const empty = (text) => `<p class="cf-empty">${esc(text)}</p>`;
  const field = (name, label, value = "", { type = "number", step = "0.01", min = "0", placeholder = "", required = false } = {}) =>
    `<label class="cf-field"><span>${esc(label)}</span><input class="text-input" name="${name}" type="${type}" ${type === "number" ? `step="${step}" ${min == null ? "" : `min="${min}"`} inputmode="decimal"` : ""} value="${esc(value ?? "")}" placeholder="${esc(placeholder)}" ${required ? "required" : ""}></label>`;
  const select = (name, label, options, current) => `<label class="cf-field"><span>${esc(label)}</span><span class="select-wrap"><select class="text-input select-input" name="${name}">${options.map(([v, l]) => `<option value="${esc(v)}" ${String(current) === String(v) ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></span></label>`;
  const check = (name, label, on, help = "", attrs = "") => `<label class="cf-check" ${attrs}><input type="checkbox" name="${name}" ${on ? "checked" : ""}><span>${esc(label)}${help ? `<small>${esc(help)}</small>` : ""}</span></label>`;

  // ---- Header and tabs -----------------------------------------------------------
  function header(f) {
    return `<div class="leads-heading-row cf-head">
        <div><p class="dashboard-eyebrow">Cash flow · ${esc(day(f.from))} – ${esc(day(f.through))}</p><h2>Cash Flow Intelligence</h2></div>
        <div class="cf-head-actions">
          <span class="select-wrap"><select class="text-input select-input cf-horizon" data-horizon aria-label="Forecast period">${HORIZONS.map((n) => `<option value="${n}" ${n === f.days ? "selected" : ""}>Next ${n} days</option>`).join("")}</select></span>
          ${btn("csv", "CSV", { ico: "download", extra: 'aria-label="Download the daily projection as CSV"' })}
          ${btn("refresh", "Refresh", { ico: "refresh" })}
        </div>
      </div>
      <div class="filter-chips cf-tabs" role="tablist" aria-label="Cash flow sections">${TABS.map(([key, label]) => `<button type="button" class="chip${tab === key ? " active" : ""}" role="tab" aria-selected="${tab === key}" tabindex="${tab === key ? 0 : -1}" data-tab="${key}">${esc(label)}</button>`).join("")}</div>`;
  }

  // ---- Overview ----------------------------------------------------------------
  function verdict(f) {
    const reserveText = f.reserve > 0 ? `your ${money(f.reserve)} reserve` : "zero";
    if (f.unrestricted == null) {
      return `<div class="cf-verdict is-watch"><div><strong>No bank or cash records yet.</strong><span>Add the opening bank and cash balances under Bank account so the forecast has a starting point.</span></div><button type="button" class="ghost-btn cf-btn" data-go-panel="overview">Open Bank account</button></div>`;
    }
    const lowest = `Lowest point ${money(f.lowest)}${f.lowestDate ? ` on ${day(f.lowestDate, true)}` : " today"}.`;
    if (f.expectedBelowReserve) {
      return `<div class="cf-verdict is-bad"><div><strong>Cash is expected to fall below ${reserveText} on ${esc(day(f.expectedBelowReserve, true))}.</strong><span>${esc(lowest)} ${f.recovery.actions.length ? "“Ways to free up cash” below lists what can close the gap." : ""}</span></div></div>`;
    }
    if (f.belowReserve) {
      return `<div class="cf-verdict is-watch"><div><strong>On track, but a slow stretch could take cash below ${reserveText} by ${esc(day(f.belowReserve, true))}.</strong><span>${esc(lowest)} Hold flexible spending until takings come in.</span></div></div>`;
    }
    return `<div class="cf-verdict is-good"><div><strong>Cash stays above ${reserveText} for the next ${f.days} days, even in a slow stretch.</strong><span>${esc(lowest)}</span></div></div>`;
  }

  function heroTiles(f) {
    const drawer = f.drawerSource === "count" ? "Counted drawer" : "Drawer";
    const below = f.lowest != null && f.reserve != null && f.lowest < f.reserve;
    const range = f.conservativeBalance != null && f.optimisticBalance != null ? `Likely ${money(f.conservativeBalance)} – ${money(f.optimisticBalance)}` : "Range needs more history";
    return `<div class="acct-tiles cf-hero">
      ${tile("Money you can spend now", money(f.unrestricted), `${drawer} ${money(f.actual.cash)} + bank ${money(f.actual.bank)} − ${money(f.protectedDeposits)} set aside`, "hm-tile-free acct-tile-clickable", 'data-go-panel="overview" role="button" tabindex="0" aria-label="Open Bank account"')}
      ${tile("Safe to spend", f.safeToSpend == null ? "—" : money(f.safeToSpend), f.safeToSpend == null ? (f.funding.unknownCosts ? "Add costs for open custom orders first" : !f.reserved.configured ? "Set the amounts to hold back first" : "Needs more bank and cash history") : `Keeps ${money(f.reserve)} in reserve through ${day(f.through)}`, "cf-tile-safe")}
      ${tile(`Expected on ${day(f.through)}`, money(f.projectedBalance), range, "acct-tile-owed")}
      ${tile("Lowest point", money(f.lowest), f.lowestDate ? `${day(f.lowestDate, true)} in a slow stretch` : "Today — cash only rises from here", below ? "bank-tile-withdrawal" : f.lowestDate ? "acct-tile-pending" : "")}
    </div>`;
  }

  function flowStats(f) {
    const r = f.receivables;
    const bills = f.daily.reduce((n, d) => n + d.obligations.length, 0);
    return `<dl class="cf-stats">
      ${stat("Expected in", money(f.expectedCashIn), "Takings, payouts, collections", "is-in")}
      ${stat("Expected out", money(f.expectedCashOut), "Spending plus bills", "is-out")}
      ${stat("Bills due", money(f.upcomingObligations), bills ? `${bills} payment${bills === 1 ? "" : "s"} scheduled` : "None scheduled")}
      ${stat("Card payouts on the way", money(f.pendingCards + f.settledOwed), f.settledOwed > 0 ? `${money(f.settledOwed)} settled, not paid out` : "Not settled yet")}
      ${stat("Owed to you", money(f.totalReceivables), r.overdueInvoices > 0 ? `${money(r.overdueInvoices)} overdue` : "Invoices and repairs")}
      ${stat("Custom order shortfall", money(f.funding.additionalCapital), f.funding.unknownCosts ? `${f.funding.unknownCosts} order${f.funding.unknownCosts === 1 ? "" : "s"} need costs` : "Above deposits held")}
    </dl>`;
  }

  function warnings(f) {
    if (!f.warnings.length) return "";
    const action = (w) => /drawer/i.test(w) ? `<button type="button" class="ghost-btn cf-btn" data-go-panel="cashCount">Count the drawer</button>`
      : /reserves/i.test(w) ? `<button type="button" class="ghost-btn cf-btn" data-tab="settings">Set reserves</button>`
      : /custom orders/i.test(w) ? `<button type="button" class="ghost-btn cf-btn" data-tab="orders">Add costs</button>` : "";
    const text = (w) => w.replace("Enter extra payroll, supplier and other reserves in Forecast settings, including zero where appropriate.",
      "Set the extra payroll, supplier and other amounts to hold back (0 is fine) so “Safe to spend” can be worked out.");
    return `<ul class="cf-alerts">${f.warnings.map((w) => `<li>${icon("alert")}<span>${esc(text(w))}</span>${action(w)}</li>`).join("")}</ul>`;
  }

  // The projection: past balance, the likely range, the expected path and the reserve.
  function chartSeries(f, scenario) {
    const past = f.history?.length ? f.history.map((h) => ({ day: h.day, past: h.balance }))
      : f.unrestricted == null ? [] : [{ day: todayIso(), past: f.unrestricted }];
    const anchor = past.at(-1)?.past ?? null;
    const future = f.daily.map((d, i) => ({ day: d.day, row: d, low: d.conservative, mid: d.expected, high: d.optimistic, alt: scenario?.rows?.[i]?.revised ?? null }));
    return { past, future, anchor };
  }
  function drawChart(target, f, { scenario = null, height = 260 } = {}) {
    if (!target) return;
    const width = Math.max(300, Math.round(target.clientWidth || 600));
    height = width < 520 ? Math.round(height * 0.85) : height;
    const { past, future, anchor } = chartSeries(f, scenario);
    const points = [...past, ...future];
    if (!future.length || anchor == null) { target.innerHTML = empty("The projection appears once bank or cash records exist."); return; }
    const values = [...past.map((p) => p.past), ...future.flatMap((p) => [p.low, p.mid, p.high, p.alt])].filter(Number.isFinite);
    if (f.reserve != null) values.push(f.reserve);
    let lo = Math.min(...values), hi = Math.max(...values);
    if (lo > 0 && lo < hi * 0.35) lo = 0;
    if (hi === lo) hi = lo + 1;
    const rough = (hi - lo) / 4, mag = 10 ** Math.floor(Math.log10(rough)), step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= rough);
    lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
    const m = { l: 54, r: 12, t: 14, b: 26 }, w = width - m.l - m.r, h = height - m.t - m.b;
    const n = Math.max(1, points.length - 1), todayIndex = past.length - 1;
    const x = (i) => m.l + (w * i) / n, y = (v) => m.t + h * (1 - (v - lo) / (hi - lo));
    const line = (list) => list.map(([i, v], k) => `${k ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
    const fi = (k) => todayIndex + 1 + k; // future index on the x axis
    const start = [todayIndex, anchor];
    const pastPath = line(past.map((p, i) => [i, p.past]));
    const midPath = line([start, ...future.map((p, k) => [fi(k), p.mid]).filter(([, v]) => v != null)]);
    const altPath = scenario ? line([start, ...future.map((p, k) => [fi(k), p.alt]).filter(([, v]) => v != null)]) : "";
    const band = future.every((p) => p.low != null && p.high != null)
      ? line([start, ...future.map((p, k) => [fi(k), p.high])]) + future.map((p, k) => [fi(k), p.low]).reverse().map(([i, v]) => `L${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("") + "Z" : "";
    const ticks = []; for (let v = lo; v <= hi + step / 2; v += step) ticks.push(v);
    const every = Math.max(1, Math.ceil(points.length / Math.max(3, Math.floor(w / 84))));
    const xLabels = points.map((_, i) => i).filter((i) => i === todayIndex || (i % every === 0 && Math.abs(i - todayIndex) >= every * 0.6) || (i === n && n - todayIndex >= every * 0.6 && (n % every) >= every * 0.6));
    const reserveY = f.reserve != null ? y(f.reserve) : null;
    const sel = scenario ? -1 : future.findIndex((p) => p.day === selected);
    target.innerHTML = `<svg class="cf-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Cash projection from ${esc(day(points[0].day))} to ${esc(day(points.at(-1).day))}. Exact daily figures are in the Daily breakdown table.">
      ${ticks.map((v) => `<g class="cf-grid"><line x1="${m.l}" x2="${width - m.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text x="${m.l - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(compact(v))}</text></g>`).join("")}
      ${xLabels.map((i) => `<text class="cf-xlabel${i === todayIndex ? " is-today" : ""}" x="${x(i).toFixed(1)}" y="${height - 7}" text-anchor="${i === 0 ? "start" : i === n ? "end" : "middle"}">${i === todayIndex ? "Today" : esc(day(points[i].day))}</text>`).join("")}
      ${todayIndex > 0 ? `<line class="cf-today" x1="${x(todayIndex)}" x2="${x(todayIndex)}" y1="${m.t}" y2="${m.t + h}"/>` : ""}
      ${band ? `<path class="cf-band" d="${band}"/>` : ""}
      ${reserveY != null ? `<line class="cf-reserve" x1="${m.l}" x2="${width - m.r}" y1="${reserveY.toFixed(1)}" y2="${reserveY.toFixed(1)}"/><text class="cf-reserve-label" x="${width - m.r - 4}" y="${(reserveY - 6).toFixed(1)}" text-anchor="end">${f.reserve > 0 ? "Reserve " + esc(compact(f.reserve)) : "$0"}</text>` : ""}
      ${past.length > 1 ? `<path class="cf-past" d="${pastPath}"/>` : ""}
      <path class="${scenario ? "cf-mid is-muted" : "cf-mid"}" d="${midPath}"/>
      ${altPath ? `<path class="cf-alt" d="${altPath}"/>` : ""}
      <circle class="cf-dot-today" cx="${x(todayIndex).toFixed(1)}" cy="${y(anchor).toFixed(1)}" r="4"/>
      ${sel >= 0 && future[sel].mid != null ? `<line class="cf-sel" x1="${x(fi(sel)).toFixed(1)}" x2="${x(fi(sel)).toFixed(1)}" y1="${m.t}" y2="${m.t + h}"/><circle class="cf-dot" cx="${x(fi(sel)).toFixed(1)}" cy="${y(future[sel].mid).toFixed(1)}" r="5"/>` : ""}
      <g class="cf-hover" style="display:none"><line y1="${m.t}" y2="${m.t + h}"/><circle r="4"/></g>
      <rect class="cf-hit" x="${m.l}" y="${m.t}" width="${w}" height="${h}"/>
    </svg><div class="cf-tip" hidden></div>`;
    const svg = target.querySelector("svg"), tip = target.querySelector(".cf-tip"), hover = svg.querySelector(".cf-hover");
    const indexAt = (event) => {
      const box = svg.getBoundingClientRect();
      const px = (event.clientX - box.left) * (width / box.width);
      return Math.max(0, Math.min(points.length - 1, Math.round(((px - m.l) / w) * n)));
    };
    const show = (event) => {
      const i = indexAt(event), p = points[i], value = scenario && p.alt != null ? p.alt : p.past ?? p.mid;
      if (value == null) return;
      hover.style.display = "";
      hover.querySelector("line").setAttribute("x1", x(i)); hover.querySelector("line").setAttribute("x2", x(i));
      hover.querySelector("circle").setAttribute("cx", x(i)); hover.querySelector("circle").setAttribute("cy", y(value));
      tip.innerHTML = p.past != null
        ? `<strong>${esc(day(p.day, true))}</strong><span>${i === todayIndex ? "Now" : "Recorded"} ${esc(money(p.past))}</span>`
        : `<strong>${esc(day(p.day, true))}</strong><span>Expected ${esc(money(p.mid))}</span>${p.alt != null ? `<span class="cf-tip-alt">Scenario ${esc(money(p.alt))}</span>` : ""}${p.low != null ? `<small>Range ${esc(money(p.low))} – ${esc(money(p.high))}</small>` : ""}
           <small>In ${esc(money(p.row.inflow))} · Out ${esc(money(p.row.outflow))}</small>${p.row.obligations.length ? `<small>Due: ${esc(p.row.obligations.map((o) => o.label).join(", "))}</small>` : ""}`;
      tip.hidden = false;
      const box = svg.getBoundingClientRect(), left = (x(i) / width) * box.width, half = tip.offsetWidth / 2 + 4;
      tip.style.left = Math.min(Math.max(left, half), box.width - half) + "px";
      tip.style.top = Math.max(0, (y(value) / height) * box.height - 14) + "px";
    };
    const hit = svg.querySelector(".cf-hit");
    hit.addEventListener("pointermove", show);
    hit.addEventListener("pointerdown", show);
    hit.addEventListener("pointerleave", () => { hover.style.display = "none"; tip.hidden = true; });
    if (!scenario) hit.addEventListener("click", (event) => {
      const p = points[indexAt(event)];
      if (p?.row) { selected = p.day; drawChart(target, f, { height }); renderDay(); }
    });
  }
  const legend = (scenario = false) => `<p class="cf-legend"><span class="cf-key is-past"></span>Recorded <span class="cf-key is-mid"></span>${scenario ? "Current plan" : "Expected"} ${scenario ? `<span class="cf-key is-alt"></span>Scenario ` : ""}<span class="cf-key is-band"></span>Likely range <span class="cf-key is-reserve"></span>Reserve</p>`;

  function evidenceLine(e) {
    const label = e.kind === "Booked collection" ? `Collection booked · repair #${esc(e.id)}` : e.kind === "Card payout" ? "Card payout" : e.kind === "Expense reimbursement" ? "Money to collect back" : esc(e.kind);
    return `<li class="cf-sub"><span>${label}</span><span class="cf-amt">${esc(money(e.amount))} <small>${esc(pct(e.probability))} likely</small></span></li>`;
  }
  function renderDay() {
    const dest = el.querySelector("[data-day-detail]");
    if (!dest || !data) return;
    const rows = data.flow.daily, i = Math.max(0, rows.findIndex((r) => r.day === selected));
    const r = rows[i];
    if (!r) { dest.innerHTML = ""; return; }
    const below = data.flow.reserve != null && r.conservative != null && r.conservative < data.flow.reserve;
    dest.innerHTML = `<div class="cf-day-head">
        <button type="button" class="ghost-btn cf-btn cf-step" data-cash="day" data-id="${esc(rows[i - 1]?.day || "")}" ${i ? "" : "disabled"} aria-label="Previous day">${icon("chevron-left")}</button>
        <div><strong>${esc(day(r.day, true))}</strong><small>Expected balance ${esc(money(r.expected))}${r.conservative != null ? ` · slow stretch ${esc(money(r.conservative))}` : ""}</small></div>
        <button type="button" class="ghost-btn cf-btn cf-step" data-cash="day" data-id="${esc(rows[i + 1]?.day || "")}" ${i < rows.length - 1 ? "" : "disabled"} aria-label="Next day">${icon("chevron-right")}</button>
      </div>
      <ul class="cf-day-list">
        <li><span>Money in (expected)</span><span class="cf-amt is-in">${esc(money(r.inflow, { sign: true }))}</span></li>
        ${r.evidence.map(evidenceLine).join("")}
        <li><span>Money out (expected)</span><span class="cf-amt is-out">${esc(money(-r.outflow))}</span></li>
        ${r.obligations.map((o) => `<li class="cf-sub"><span>Bill · ${esc(o.label)}${o.due && o.due !== r.day ? ` <small>(was due ${esc(day(o.due))})</small>` : ""}</span><span class="cf-amt">${esc(money(o.amount))}</span></li>`).join("")}
      </ul>
      ${below ? `<p class="cf-fine is-bad">In a slow stretch this day ends below the reserve.</p>` : `<p class="cf-fine">Tap the chart to look at another day.</p>`}`;
  }

  function risksCard(f) {
    const risks = f.financialRisks.length ? `<ul class="cf-risks">${f.financialRisks.map((r) => `<li>
        <div><strong>${esc(r.title)}</strong><small>${esc(r.next)}${r.date ? ` · ${esc(day(r.date, true))}` : ""}</small></div>
        <span class="cf-amt is-out">${esc(money(r.impact))}</span></li>`).join("")}</ul>` : empty("No cash risks found for this period.");
    return card("Risks", risks, { eyebrow: "Watch list" });
  }
  function recoveryCard(f) {
    const rec = f.recovery;
    const actions = rec.actions.filter((a) => a.incremental > 0 || a.kind === "Preserve cash");
    const body = `<p class="fc-muted">${esc(f.capitalAllocation.recommendation)}</p>
      ${actions.length ? table(["Action", ["Amount", true], ["Likely extra cash", true]], actions.map((a) => row([
        a.type === "repair" ? `<button type="button" class="cf-link" data-cash="repair" data-id="${esc(a.id)}">${esc(a.label)}</button>` : esc(a.label) + (a.kind === "Preserve cash" ? ` <span class="fc-pill cf-tag">Put off</span>` : ""),
        [esc(money(a.amount))], [esc(money(a.incremental))]]))) : empty("Nothing extra to chase — the money owed is already counted in expected takings.")}
      ${f.gap > 0 ? `<p class="cf-fine ${rec.remainingGap > 0 ? "is-bad" : "is-good"}">${rec.remainingGap > 0 ? `Still short ${esc(money(rec.remainingGap))} by ${esc(day(rec.deadline, true))} after these actions.` : `These actions close the ${esc(money(f.gap))} gap by ${esc(day(rec.deadline, true))}.`}</p>` : ""}`;
    return card("Ways to free up cash", body, { eyebrow: "Recovery plan", actions: btn("agenda", "Add to Agenda", { ico: "plus" }) });
  }

  function dailyTable(f) {
    const res = f.reserve;
    return `<details class="fc-card cf-card cf-details"><summary>Daily breakdown <small>${f.daily.length} days · exact figures</small></summary>
      ${table(["Date", ["Money in", true], ["Money out", true], "Bills", ["Slow stretch", true], ["Expected", true], ["Good stretch", true]],
        f.daily.map((r) => row([esc(day(r.day, true)), [esc(money(r.inflow))], [esc(money(r.outflow))], esc(r.obligations.map((o) => o.label).join(", ")),
          [`<span class="${res != null && r.conservative < res ? "fc-down" : ""}">${esc(money(r.conservative))}</span>`], [`<strong>${esc(money(r.expected))}</strong>`], [esc(money(r.optimistic))]],
        res != null && r.expected < res ? "cf-row-bad" : "")), "cf-daily")}
    </details>`;
  }

  function overview(f) {
    return `${verdict(f)}${heroTiles(f)}${flowStats(f)}${warnings(f)}
      ${card("Cash projection", `${legend()}<div class="cf-chart" data-chart="main"></div><div class="cf-day" data-day-detail></div>`, { eyebrow: `Next ${f.days} days`, cls: "cf-chart-card" })}
      <div class="cf-two">${risksCard(f)}${recoveryCard(f)}</div>
      ${dailyTable(f)}`;
  }

  // ---- Bills & spending -------------------------------------------------------------
  function billForm(f) {
    const r = editing || {};
    const recurring = Number(r.cadence ?? 30) > 0;
    const isNew = !r.id || !f.obligations.some((o) => o.id === r.id);
    return `<form class="cf-form" data-form="obligation" data-id="${esc(r.id || "")}">
      <div class="cf-fields">
        ${field("label", "What is it?", r.label, { type: "text", placeholder: "e.g. Rent, salaries, internet", required: true })}
        ${field("amount", "Amount (TTD)", r.amount, { required: true, placeholder: "0.00", min: "0.01" })}
        ${field("next", "Next due date", r.next || todayIso(), { type: "date", required: true })}
        ${select("cadence", "Repeats", Object.entries(CADENCE), r.cadence ?? 30)}
      </div>
      <div class="cf-checks">
        ${check("flexible", "Can be paid later if cash is tight", r.flexible ?? !r.mandatory, "Lets the recovery plan and What-if put it off.")}
        ${check("inHistory", "Already paid in recent months", r.inHistory ?? true, "Takes it out of past spending so it is not counted twice. Untick for a new cost.", `data-in-history ${recurring ? "" : "hidden"}`)}
      </div>
      <div class="form-actions cf-form-actions"><button class="primary-btn" type="submit">${isNew ? "Add bill" : "Save changes"}</button>${btn("cancelBill", "Cancel")}</div>
    </form>`;
  }
  function bills(f) {
    const exp = f.expensePatterns;
    const isEdit = editing?.id && f.obligations.some((o) => o.id === editing.id);
    const obligations = f.obligations.length ? table(["Bill", ["Amount", true], "Repeats", "Next due", "", ""], f.obligations.map((o) => row([
      `<strong>${esc(o.label)}</strong>`, [esc(money(o.amount))], esc(CADENCE[o.cadence] || "—"), esc(day(o.next, true)),
      [o.flexible ? '<span class="fc-pill cf-tag">Can wait</span>' : "", o.cadence > 0 && (o.inHistory ?? true) ? '<span class="fc-pill cf-tag">In past spending</span>' : ""].join(" "),
      `<div class="cf-row-actions">${btn("edit", "Edit", { id: o.id })}${btn("remove", "Remove", { id: o.id, cls: "ghost-btn cf-danger" })}</div>`]))) : empty("No bills added yet. Add rent, salaries and other regular payments so they land on the right day.");
    const candidates = exp.candidates.filter((c) => !f.obligations.some((o) => o.id === c.key));
    const noticed = candidates.length ? table(["Spending", ["Typical", true], "Repeats", "Next expected", "Confidence", ""], candidates.map((c) => row([
      `<strong>${esc(c.label)}</strong>`, [esc(money(c.amount))], esc(CADENCE[c.cadence]), esc(day(nextAfterToday(c.next, c.cadence), true)),
      `<span class="fc-pill fc-conf-${c.confidence === "high" ? "high" : "medium"}">${esc(c.confidence)}</span>${c.variation > 0 ? ` <small class="fc-muted">± ${esc(money(c.variation))}</small>` : ""}`,
      btn("candidate", "Add as bill", { id: c.key })]))) : empty("No repeating expenses detected yet. They show up after three or more payments on a regular schedule.");
    const classes = Object.entries(exp.classification).sort((a, b) => b[1] - a[1]);
    const maxClass = Math.max(1, ...classes.map(([, v]) => v));
    const byType = classes.length ? `<ul class="cf-bars">${classes.map(([name, v]) => `<li><span>${esc(name)}</span><span class="cf-bar"><span style="width:${Math.max(2, (v / maxClass) * 100).toFixed(1)}%"></span></span><span class="cf-amt">${esc(money(v))}</span></li>`).join("")}</ul>` : empty("No expenses recorded in the last 180 days.");
    const changes = [
      ...exp.trends.slice(0, 6).map((t) => `<li><span><strong>${esc(titleCase(t.key))}</strong> up ${esc(money(t.increase))} on the 30 days before</span><span class="cf-amt is-out">${esc(money(t.recent))}</span></li>`),
      ...exp.unusual.slice(0, 6).map((u) => `<li><span><strong>${esc(titleCase(u.key))}</strong> larger than usual (typically ${esc(money(u.typical))})</span><span class="cf-amt is-out">${esc(money(u.amount))}</span></li>`),
      ...exp.duplicates.slice(0, 6).map((pair) => `<li><span>Possible duplicate expenses <small>${pair.map(esc).join(" and ")}</small></span><span class="fc-pill fc-conf-medium">Check</span></li>`),
    ];
    const be = f.monthlyBreakEvenContribution != null ? `<dl class="cf-stats">
        ${stat("Break-even per month", money(f.monthlyBreakEvenContribution), "Repair profit that covers overheads")}
        ${stat("Per day", money(f.dailyBreakEvenContribution), "Average of the last 90 days")}
        ${stat("Repairs a month", f.requiredMonthlyRepairs == null ? "—" : String(f.requiredMonthlyRepairs), "At the average profit per repair")}
        ${stat(`Sales needed in ${f.days} days`, money(f.repairSalesBreakEven), f.recordedRepairGrossMarginPercent == null ? "" : `At a ${Number(f.recordedRepairGrossMarginPercent).toFixed(1)}% repair margin`)}
      </dl><p class="fc-muted">${esc(f.breakEvenBasis)}</p>` : empty("Break-even appears once enough repairs have confirmed part costs.");
    return `${card("Bills and regular payments", obligations, { eyebrow: "Confirmed", actions: editing ? "" : btn("newBill", "Add bill", { cls: "primary-btn", ico: "plus" }) })}
      ${editing ? card(isEdit ? "Edit bill" : "Add a bill", billForm(f), { id: "cfBillForm", cls: "cf-form-card" }) : ""}
      ${card("Repeating spending we noticed", noticed, { eyebrow: "From your expenses" })}
      <div class="cf-two">
        ${card("Spending by type", byType, { eyebrow: "Last 180 days" })}
        ${card("Spending changes", changes.length ? `<ul class="cf-day-list">${changes.join("")}</ul>` : empty("Nothing unusual in the last 30 days."), { eyebrow: "Last 30 days" })}
      </div>
      ${card("Break-even", be, { eyebrow: "Overheads" })}`;
  }

  // ---- Custom orders & stock ------------------------------------------------------------
  function quoteForm(f, id) {
    const order = f.funding.orders.find((o) => o.id === id);
    if (!order) return "";
    const q = order.quote || {};
    return `<form class="cf-form" data-form="funding" data-id="${esc(id)}">
      <p class="fc-muted">Landed cost for <strong>${esc(order.item)}</strong> at TT$${esc(f.funding.rate)} per US$1. Enter 0 where a cost does not apply.</p>
      <div class="cf-fields">${FEES.map(([k, l]) => field(k, l, q[k] ?? "", { required: k !== "price", step: k === "contingency" ? "1" : "0.01" })).join("")}
        ${field("due", "Expected purchase date", q.due || todayIso(), { type: "date", required: true })}</div>
      <div class="form-actions cf-form-actions"><button class="primary-btn" type="submit">Save costs</button>${btn("cancelQuote", "Cancel")}</div>
    </form>`;
  }
  function orders(f) {
    const list = f.funding.orders;
    const state = (q) => !q ? '<span class="fc-pill fc-conf-medium">Costs needed</span>'
      : `<span class="fc-pill ${q.state === "Funded" ? "fc-conf-high" : q.state === "Partially funded" ? "fc-conf-medium" : "fc-conf-low"}">${esc(q.state)}</span>`;
    const body = list.length ? table(["Order", ["Deposit held", true], ["Landed cost", true], ["Still to fund", true], "Buy by", "Status", ""], list.map((o) => row([
      `<strong>${esc(o.item || "Custom order")}</strong>`, [esc(money(o.held))], [esc(money(o.quote?.minimumDeposit))], [`<span class="${o.quote?.capital > 0 ? "fc-down" : ""}">${esc(money(o.quote?.capital))}</span>`],
      esc(o.quote?.due ? day(o.quote.due, true) : "—"), state(o.quote), btn("quote", o.quote ? "Edit costs" : "Enter costs", { id: o.id })]))) : empty("No open custom orders.");
    const alloc = allocation ? `<p class="fc-muted">${esc(allocation.recommendation)} Budget ${esc(money(allocation.available))}, ${esc(money(allocation.retained))} left over.</p>
      ${allocation.purchases.length ? table(["Stock", ["Qty", true], ["Cost", true], ["Est. profit", true], ["Days to earn back", true]], allocation.purchases.map((p) => row([esc(p.item), [esc(p.qty)], [esc(money(p.cost))], [esc(money(p.estimatedContribution))], [esc(p.daysToRecover)]]))) : ""}` : `<p class="fc-muted">Ranks the stock with the best return that fits inside “Safe to spend”, without touching deposits or the reserve.</p>`;
    return `${card("Custom order funding", `<p class="fc-muted">Deposits stay set aside until the part is bought. “Still to fund” is what the shop adds from its own cash on the buy date.</p>${body}${quoteFor ? `<div class="cf-subform">${quoteForm(f, quoteFor)}</div>` : ""}`, { eyebrow: "Customer deposits" })}
      ${card("Stock purchases worth funding", alloc, { eyebrow: "Capital allocation", actions: btn("allocation", allocation ? "Rank again" : "Rank stock purchases", { cls: "primary-btn" }) })}`;
  }

  // ---- What-if ----------------------------------------------------------------------
  function whatif(f) {
    const last = compared.at(-1);
    const results = compared.length ? `<div class="cf-scenarios">${compared.map((c, i) => `<article class="cf-scenario${c === last ? " is-latest" : ""}">
        <header><strong>Scenario ${i + 1}</strong><small>${esc(c.summary)}</small></header>
        <dl class="cf-stats is-tight">
          ${stat(`On ${day(f.through)}`, money(c.projectedBalance), `<span class="${c.estimatedCashDelta < 0 ? "fc-down" : c.estimatedCashDelta > 0 ? "fc-up" : ""}">${esc(money(c.estimatedCashDelta, { sign: true }))} vs plan</span>`)}
          ${stat("Lowest point", money(c.lowest), "In a slow stretch")}
          ${stat("Below reserve by", money(c.fundingGap), c.fundingGap > 0 ? "Needs a fix first" : "Reserve kept", c.fundingGap > 0 ? "is-out" : "is-in")}
          ${stat("Profit change", c.profitImpact == null ? "—" : money(c.profitImpact, { sign: true }), c.profitImpact == null ? "Depends on sales effects" : "Costs only, no sales lift")}
        </dl></article>`).join("")}</div>
      ${card(`Scenario ${compared.length} vs current plan`, `${legend(true)}<div class="cf-chart" data-chart="scenario"></div>`, { cls: "cf-chart-card" })}` : "";
    const minFor = (k) => ["advertising", "payroll"].includes(k) ? null : ["priceChangePercent", "salesVolumeChangePercent"].includes(k) ? "-100" : "0";
    return `${card("Try a decision before you make it", `<form class="cf-form" data-form="scenario">
        ${SCENARIO.map(([group, fields]) => `<fieldset class="cf-group"><legend>${esc(group)}</legend><div class="cf-fields">${fields.map(([k, l]) => field(k, l, "", { min: minFor(k), step: "any" })).join("")}</div></fieldset>`).join("")}
        <div class="form-actions cf-form-actions"><button class="primary-btn" type="submit">Run scenario</button>${compared.length ? btn("clearScenarios", "Clear results") : ""}</div>
        <p class="fc-muted">Nothing is recorded — this only recalculates the next ${f.days} days. A negative advertising or payroll amount is a saving. Price and job changes also need “Share of takings affected”.</p>
      </form>`, { eyebrow: "What-if" })}${results}`;
  }
  function scenarioSummary(v) {
    const parts = [];
    for (const [, fields] of SCENARIO) for (const [k, l] of fields) {
      if (v[k] == null || v[k] === 0) continue;
      parts.push(`${l} ${/Percent$/.test(k) ? v[k] + "%" : money(v[k])}`);
    }
    return parts.join(" · ") || "No changes";
  }

  // ---- Settings & accuracy -------------------------------------------------------------
  function settings(f, a) {
    const s = f.forecastSettings || {};
    const open = new Set(s.openDays || [0, 1, 2, 3, 4, 5, 6]);
    const form = `<form class="cf-form" data-form="settings">
      <div class="cf-fields">
        ${field("reserve", "Minimum cash to keep (TTD)", f.config.reserve, { required: true })}
        ${select("days", "Default period", HORIZONS.map((n) => [n, `Next ${n} days`]), f.config.days)}
      </div>
      <fieldset class="cf-group"><legend>Extra amounts to hold back (TTD)</legend><div class="cf-fields">
        ${field("payrollReserve", "Payroll", s.payrollReserve, { placeholder: "0" })}
        ${field("supplierCommitments", "Suppliers", s.supplierCommitments, { placeholder: "0" })}
        ${field("otherCommitments", "Other", s.otherCommitments, { placeholder: "0" })}
      </div><p class="fc-muted">Added to the minimum above to make the reserve (now ${esc(money(f.reserve))}). Enter 0 where nothing extra is needed.</p></fieldset>
      <fieldset class="cf-group"><legend>Days the shop takes money</legend><div class="cf-weekdays">${WEEKDAYS.map(([n, l]) => `<label class="cf-day-check"><input type="checkbox" name="openDays" value="${n}" ${open.has(n) ? "checked" : ""}><span>${l}</span></label>`).join("")}</div>
        <p class="fc-muted">Closed days get no expected takings. Forecast &amp; profit uses the same days.</p></fieldset>
      <div class="form-actions cf-form-actions"><button class="primary-btn" type="submit">Save settings</button></div>
    </form>`;
    const acc = `<dl class="cf-stats">
        ${stat("Days scored", String(a.samples), "Next-day balance checks")}
        ${stat("Average miss", money(a.oneDayMAE), "Either direction")}
        ${stat("Tends to be", a.oneDayBias == null ? "—" : money(Math.abs(a.oneDayBias)), a.oneDayBias == null ? "" : a.oneDayBias > 0 ? "too high" : a.oneDayBias < 0 ? "too low" : "spot on")}
        ${stat("Shortfalls called right", a.samples ? `${a.shortageMatches} of ${a.samples}` : "—", a.missedShortages ? `${a.missedShortages} missed` : "")}
      </dl>
      ${a.recent.length ? table(["Forecast made", "For", ["Predicted", true], ["Actual", true], ["Miss", true]], a.recent.map((o) => row([esc(day(o.made, true)), esc(day(o.day, true)), [esc(money(o.predicted))], [esc(money(o.actual))], [`<span class="${Math.abs(o.error) > (a.oneDayMAE || 0) ? "fc-down" : ""}">${esc(money(o.error, { sign: true }))}</span>`]]))) : empty("Scores build up from tomorrow: each night’s forecast is checked against the next day’s balance.")}
      <p class="fc-muted">${esc(a.observation)}</p>`;
    const model = f.baseline || {};
    const how = `<ul class="pi-list">
        <li>Takings follow the ${esc(MODELS[model.inflowModel] || "available history")} and spending the ${esc(MODELS[model.outflowModel] || "available history")}, each picked by testing against the last 120 days of bank and cash records.</li>
        ${model.coveredDaily > 0 ? `<li>${esc(money(model.coveredDaily))} a day of past spending is treated as the bills marked “Already paid in recent months”, so each of those bills counts once — on its due date.</li>` : ""}
        ${f.notes.filter((n) => !f.warnings.includes(n)).map((n) => `<li>${esc(n)}</li>`).join("")}
      </ul>`;
    return `${card("Cash settings", form, { eyebrow: "Reserve and period" })}
      ${card("Forecast accuracy", acc, { eyebrow: "How close it has been" })}
      <details class="fc-card cf-card cf-details"><summary>How this forecast works</summary>${how}</details>`;
  }

  // ---- Render --------------------------------------------------------------------------
  function render() {
    if (!data) return;
    const { flow: f, accuracy: a } = data;
    if (!selected || !f.daily.some((d) => d.day === selected)) selected = f.lowestDate || f.daily[0]?.day || null;
    const openDetails = new Set([...el.querySelectorAll("details[open] > summary")].map((s) => s.firstChild?.textContent?.trim()));
    const body = tab === "bills" ? bills(f) : tab === "orders" ? orders(f) : tab === "whatif" ? whatif(f) : tab === "settings" ? settings(f, a) : overview(f);
    el.innerHTML = `<div class="cf-wrap">${header(f)}<div class="cf-body" role="tabpanel">${body}</div><p class="cf-status" role="status" data-status></p></div>`;
    el.querySelectorAll("details > summary").forEach((s) => { if (openDetails.has(s.firstChild?.textContent?.trim())) s.parentElement.open = true; });
    drawCharts();
    renderDay();
  }
  function drawCharts() {
    if (!data) return;
    drawChart(el.querySelector('[data-chart="main"]'), data.flow);
    const last = compared.at(-1);
    if (last) drawChart(el.querySelector('[data-chart="scenario"]'), data.flow, { scenario: last, height: 230 });
    if (!resizeObs && "ResizeObserver" in window) {
      let width = 0;
      resizeObs = new ResizeObserver(([entry]) => {
        const next = Math.round(entry.contentRect.width);
        if (next && Math.abs(next - width) > 8) { width = next; drawCharts(); }
      });
      resizeObs.observe(el);
    }
  }
  const status = (message, tone = "") => {
    const s = el.querySelector("[data-status]");
    if (s) { s.textContent = message; s.className = "cf-status" + (tone ? " is-" + tone : ""); }
    if (message && tone === "bad") window.RPC_TOAST?.(message, { tone: "error" });
  };

  async function load({ quiet = false } = {}) {
    const token = ++seq;
    if (!guard() || !active()) return;
    if (!data && !quiet) el.innerHTML = `<div class="cf-wrap"><div class="cf-loading"><span class="cf-spinner" aria-hidden="true"></span>Working out the cash forecast…</div></div>`;
    try {
      const result = await api({ action: "cashIntelligence", days });
      if (token !== seq || !active()) return;
      if (!result?.flow) throw new Error(result?.error || "Cash Flow Intelligence is temporarily unavailable.");
      data = result; days = result.flow.days; render();
    } catch (e) {
      if (token !== seq) return;
      if (data) status(e.message, "bad");
      else el.innerHTML = `<div class="cf-wrap"><div class="cf-verdict is-bad"><div><strong>Couldn’t load the cash forecast.</strong><span>${esc(e.message)}</span></div>${btn("refresh", "Try again", { ico: "refresh" })}</div></div>`;
    }
  }

  function csv() {
    const f = data.flow;
    const lines = [["Date", "Money in", "Money out", "Bills due", "Bills", "Slow stretch", "Expected", "Good stretch"],
      ...f.daily.map((r) => [r.day, r.inflow, r.outflow, r.obligations.reduce((s, o) => s + o.amount, 0).toFixed(2), r.obligations.map((o) => o.label).join("; "), r.conservative ?? "", r.expected ?? "", r.optimistic ?? ""])];
    const text = lines.map((cells) => cells.map((c) => /[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c)).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
    a.download = `cash-flow-${f.from}-to-${f.through}.csv`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---- Events -------------------------------------------------------------------------
  el.addEventListener("change", (e) => {
    if (e.target.matches("[data-horizon]")) { days = Number(e.target.value); compared = []; allocation = null; selected = null; load({ quiet: true }); }
    if (e.target.name === "cadence") {
      const box = e.target.form?.querySelector("[data-in-history]");
      if (box) box.hidden = Number(e.target.value) === 0;
    }
  });
  el.addEventListener("click", async (e) => {
    const tabBtn = e.target.closest("[data-tab]");
    if (tabBtn && el.contains(tabBtn)) { tab = tabBtn.dataset.tab; render(); el.querySelector(`.cf-tabs [data-tab="${tab}"]`)?.focus({ preventScroll: true }); return; }
    const b = e.target.closest("[data-cash]");
    if (!b || !active() || !data) return;
    const id = b.dataset.id, type = b.dataset.cash, f = data.flow;
    try {
      if (type === "refresh") { b.disabled = true; await load({ quiet: true }); return; }
      if (type === "csv") return csv();
      if (type === "day") { if (id) { selected = id; drawCharts(); renderDay(); } return; }
      if (type === "agenda") {
        b.disabled = true;
        await window.RPC_AGENDA_API({ action: "addAgendaItem", person: "shop", day: todayIso(), kind: "custom", title: "Review the cash flow plan in Accounting" });
        b.textContent = "Added to Agenda";
        return;
      }
      if (type === "newBill") { editing = { cadence: 30 }; render(); el.querySelector('#cfBillForm input[name="label"]')?.focus(); return; }
      if (type === "cancelBill") { editing = null; render(); return; }
      if (type === "edit") { editing = { ...f.obligations.find((o) => o.id === id) }; render(); el.querySelector("#cfBillForm")?.scrollIntoView({ block: "center", behavior: "smooth" }); return; }
      if (type === "candidate") {
        const c = f.expensePatterns.candidates.find((x) => x.key === id);
        if (!c) return;
        editing = { id: c.key, label: c.label, amount: c.amount, next: nextAfterToday(c.next, c.cadence), cadence: c.cadence, flexible: !c.mandatory, inHistory: true };
        render(); el.querySelector("#cfBillForm")?.scrollIntoView({ block: "center", behavior: "smooth" }); return;
      }
      if (type === "remove") {
        const o = f.obligations.find((x) => x.id === id);
        if (!confirm(`Remove “${o?.label || "this bill"}” from the cash plan?`)) return;
        b.disabled = true;
        const res = await api({ action: "saveCashPlan", input: { kind: "obligation", id, remove: true } });
        if (res?.ok === false) throw new Error(res.error);
        if (editing?.id === id) editing = null;
        await load({ quiet: true }); status("Bill removed.", "good"); return;
      }
      if (type === "repair") { window.RPC_SHOW_VIEW?.("intake"); window.RPC_OPEN_TICKET_BY_ID?.(id); return; }
      if (type === "quote") { quoteFor = id; render(); el.querySelector('[data-form="funding"]')?.scrollIntoView({ block: "center", behavior: "smooth" }); return; }
      if (type === "cancelQuote") { quoteFor = null; render(); return; }
      if (type === "clearScenarios") { compared = []; render(); return; }
      if (type === "allocation") {
        const token = seq;
        b.disabled = true; b.textContent = "Ranking…";
        const res = await api({ action: "cashAllocation", days: f.days });
        if (res?.ok === false) throw new Error(res.error);
        if (token === seq && active()) { allocation = res.allocation; render(); }
      }
    } catch (err) {
      if (active()) { status(err.message || String(err), "bad"); b.disabled = false; }
    }
  });
  el.addEventListener("keydown", (e) => {
    if (!e.target.matches?.(".cf-tabs .chip") || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    const keys = TABS.map(([k]) => k), i = keys.indexOf(e.target.dataset.tab);
    tab = keys[(i + (e.key === "ArrowRight" ? 1 : keys.length - 1)) % keys.length];
    render(); el.querySelector(`.cf-tabs [data-tab="${tab}"]`)?.focus();
  });

  const num = (form, name) => { const v = form.elements[name]?.value?.trim(); return v === "" || v == null ? null : Number(v); };
  el.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!active() || !data) return;
    const form = e.target, kind = form.dataset.form, token = seq, f = data.flow;
    const submit = form.querySelector("[type=submit]");
    submit.disabled = true;
    const save = async (input) => {
      const res = await api({ action: "saveCashPlan", input });
      if (res?.ok === false) throw new Error(res.error);
    };
    try {
      if (kind === "scenario") {
        const value = {};
        for (const [, fields] of SCENARIO) for (const [k] of fields) { const v = num(form, k); if (v != null) value[k] = v; }
        const res = await api({ action: "predictiveScenario", days: f.days, scenario: value });
        if (res?.ok === false) throw new Error(res.error);
        if (token === seq && active()) { compared.push({ ...res.scenario, summary: scenarioSummary(value) }); render(); el.querySelector(".cf-scenario.is-latest")?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }
        return;
      }
      if (kind === "obligation") {
        const cadence = Number(form.elements.cadence.value);
        const value = { label: form.elements.label.value.trim(), amount: num(form, "amount"), next: form.elements.next.value, cadence,
          flexible: form.elements.flexible.checked, ...(cadence > 0 ? { inHistory: form.elements.inHistory.checked } : {}) };
        await save({ kind, id: form.dataset.id || crypto.randomUUID(), value });
        editing = null;
        if (token === seq) { await load({ quiet: true }); status("Bill saved.", "good"); }
        return;
      }
      if (kind === "funding") {
        const value = Object.fromEntries(FEES.map(([k]) => [k, num(form, k)]));
        value.due = form.elements.due.value;
        await save({ kind, id: form.dataset.id, value });
        quoteFor = null;
        if (token === seq) { await load({ quiet: true }); status("Costs saved.", "good"); }
        return;
      }
      if (kind === "settings") {
        const value = { reserve: num(form, "reserve") ?? 0, days: Number(form.elements.days.value) };
        const openDays = [...form.querySelectorAll('input[name="openDays"]:checked')].map((i) => Number(i.value));
        if (!openDays.length) throw new Error("Tick at least one day the shop takes money.");
        const extra = { payrollReserve: num(form, "payrollReserve"), supplierCommitments: num(form, "supplierCommitments"), otherCommitments: num(form, "otherCommitments") };
        await save({ kind, id: "default", value });
        const res = await api({ action: "savePredictiveSettings", settings: { ...(f.forecastSettings || {}), ...extra, openDays } });
        if (res?.ok === false) throw new Error(res.error);
        window.dispatchEvent(new CustomEvent("rpc-predictive-settings-change"));
        days = value.days;
        if (token === seq) { await load({ quiet: true }); status("Settings saved.", "good"); }
      }
    } catch (err) {
      if (token === seq && active()) status(err.message || String(err), "bad");
    } finally { submit.disabled = false; }
  });

  function sync() { if (guard() && active()) load({ quiet: !!data }); }
  window.addEventListener("rpc-account-panel", (e) => { if (e.detail?.panel === "cashIntelligence") sync(); });
  window.addEventListener("rpc-owner-mode-change", sync);
  window.addEventListener("storage", sync);
  // Refresh on return to the app, but never under someone typing into a form.
  window.addEventListener("focus", () => { if (active() && data && !el.querySelector("form")) load({ quiet: true }); });
  window.addEventListener("rpc-cash-changed", () => { if (active()) load({ quiet: true }); });
  document.addEventListener("DOMContentLoaded", guard);
  setInterval(guard, 10000);
})();

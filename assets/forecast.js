/* ============================================================
   Accounting → Forecast & profit.

   A baseline sales forecast for the chosen period (worked out on the server,
   no AI), the period's projected profitability, and the last few months'
   actuals. "Check with Sorin" asks Sorin — on whichever model is selected in
   Sorin settings — to confirm the baseline or suggest an adjusted figure, and
   the owner confirms the figure to plan against. Confirmed forecasts are kept
   and shown later against what actually came in.

   Owner only (the same 12-hour owner PIN as Sorin and Pending expenses).
   Server: api/orin.js (actions forecast*), lib/orin/forecast.js.
   ============================================================ */
(function () {
  "use strict";
  const ORIN_URL = "https://pricechecker-cyan.vercel.app/api/orin";
  const LS_PIN = "rpc_intake_pin";
  const LS_OWNER_PIN = "rpc_parts_owner_pin";
  const OWNER_PIN_TTL_MS = 12 * 60 * 60 * 1000;
  const LS_PREFS = "rpc_forecast_prefs";
  const HORIZONS = [["thisWeek", "This week"], ["nextWeek", "Next week"], ["thisMonth", "This month"], ["nextMonth", "Next month"], ["nextQuarter", "Next 3 months"]];
  const BASES = [["invoiced", "Sales invoiced"], ["repairs", "Repairs collected"]];
  const MODEL_NAMES = { "gpt-5-nano": "GPT-5 nano", "gpt-5-mini": "GPT-5 mini", "gpt-6-luna": "GPT-6 Luna", "claude-haiku-5-5": "Claude Haiku 5.5", "claude-sonnet-5-5": "Claude Sonnet 5.5", "claude-sonnet-5": "Claude Sonnet 5" };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* private mode */ } },
    remove(k) { try { localStorage.removeItem(k); } catch (_) { /* private mode */ } },
  };
  const modelName = (id) => MODEL_NAMES[id] || String(id || "").replace(/^models\//, "").split("-")
    .map((w) => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
  function money(v, cents) {
    const n = Number(v || 0);
    return (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
  }
  const pctText = (v) => (v == null ? "—" : `${Number(v).toFixed(1)}%`);
  const shortDate = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  };

  function ownerPin() {
    try {
      const saved = JSON.parse(store.get(LS_OWNER_PIN) || "null");
      if (saved && saved.pin && Date.now() - Number(saved.at) < OWNER_PIN_TTL_MS) return String(saved.pin);
    } catch (_) { /* ignore */ }
    return "";
  }
  const setOwnerPin = (pin) => (pin ? store.set(LS_OWNER_PIN, JSON.stringify({ pin, at: Date.now() })) : store.remove(LS_OWNER_PIN));

  async function post(payload) {
    const res = await fetch(ORIN_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(Object.assign({ pin: store.get(LS_PIN) || "", ownerPin: ownerPin() || undefined }, payload)),
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* not JSON */ }
    if (data.ownerPinRejected) { setOwnerPin(""); throw new Error("The owner PIN was rejected."); }
    if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // ---- State -------------------------------------------------------------------
  const prefs = (() => { try { return JSON.parse(store.get(LS_PREFS) || "{}") || {}; } catch (_) { return {}; } })();
  let horizon = HORIZONS.some(([k]) => k === prefs.horizon) ? prefs.horizon : "thisMonth";
  let basis = BASES.some(([k]) => k === prefs.basis) ? prefs.basis : "invoiced";
  let data = null;        // { forecast, confirmed, sorin }
  let review = null;      // Sorin's latest check for the shown period
  let loading = false;
  let reviewing = false;
  let error = "";
  let reviewError = "";
  let ownerNote = "";
  let thinkHarder = false;
  let choice = "baseline"; // which figure the owner is about to confirm
  let ownFigure = "";
  let confirmNote = "";
  let saving = false;
  let requestSeq = 0;
  const savePrefs = () => store.set(LS_PREFS, JSON.stringify({ horizon, basis }));

  function currentConfirmed() {
    if (!data) return null;
    const p = data.forecast.period;
    return (data.confirmed || []).find((f) => f.basis === data.forecast.basis && f.from === p.from && f.to === p.to) || null;
  }

  async function load() {
    const seq = ++requestSeq;
    if (!ownerPin()) { data = null; render(); return; }
    loading = true; error = ""; render();
    try {
      const result = await post({ action: "forecast", horizon, basis });
      if (seq !== requestSeq) return;
      data = result;
      review = null; reviewError = ""; choice = "baseline"; ownFigure = "";
    } catch (err) {
      if (seq !== requestSeq) return;
      error = err.message || "Couldn't load the forecast.";
    }
    loading = false;
    render();
  }

  async function runReview() {
    if (reviewing || !data) return;
    reviewing = true; reviewError = ""; render();
    try {
      const result = await post({ action: "forecastReview", horizon, basis, note: ownerNote, thinkHarder });
      review = result.review;
      data = Object.assign({}, data, { forecast: result.forecast });
      choice = "sorin";
    } catch (err) {
      reviewError = err.message || "Sorin couldn't check the forecast.";
    }
    reviewing = false;
    render();
  }

  async function confirm() {
    if (saving || !data) return;
    const figure = choice === "sorin" && review ? review.figure : choice === "manual" ? Number(String(ownFigure).replace(/[$,\s]/g, "")) : data.forecast.forecast.figure;
    if (!Number.isFinite(figure) || figure < 0) { toast("Enter the figure you want to confirm."); return; }
    saving = true; render();
    try {
      const result = await post({ action: "forecastConfirm", horizon, basis, figure, source: choice, review: review || null, note: confirmNote });
      data = Object.assign({}, data, { confirmed: result.confirmed });
      confirmNote = "";
      toast(`Forecast confirmed: ${money(figure)} for ${data.forecast.period.label.toLowerCase()}.`, "success");
    } catch (err) {
      toast(err.message || "Couldn't confirm the forecast.");
    }
    saving = false;
    render();
  }

  async function remove(id) {
    if (!window.confirm("Remove this confirmed forecast?")) return;
    try {
      const result = await post({ action: "forecastDelete", id });
      data = Object.assign({}, data, { confirmed: result.confirmed });
      render();
    } catch (err) { toast(err.message || "Couldn't remove it."); }
  }

  function toast(message, tone) {
    if (typeof window.RPC_TOAST === "function") window.RPC_TOAST(message, tone ? { tone } : undefined);
    else console.warn(message);
  }

  // ---- Rendering -----------------------------------------------------------------
  function controls() {
    return `
      <div class="fc-controls">
        <div class="filter-chips" role="tablist" aria-label="Forecast period">
          ${HORIZONS.map(([k, label]) => `<button type="button" class="chip${k === horizon ? " active" : ""}" role="tab" aria-selected="${k === horizon}" data-fc-horizon="${k}">${label}</button>`).join("")}
        </div>
        <span class="select-wrap fc-basis"><select class="text-input select-input" data-fc-basis aria-label="What counts as a sale">
          ${BASES.map(([k, label]) => `<option value="${k}"${k === basis ? " selected" : ""}>${label}</option>`).join("")}
        </select></span>
      </div>`;
  }

  function lockedView() {
    return `
      <div class="leads-heading-row"><div><p class="dashboard-eyebrow">Forecast &amp; profit</p><h2>Sales forecast</h2></div></div>
      <div class="fc-card fc-locked">
        <p>Forecasts and profitability are for the owner. Unlock with the owner PIN to see them (it stays unlocked on this device for 12 hours, shared with Sorin).</p>
        <button type="button" class="primary-btn" data-fc-unlock>Unlock with owner PIN</button>
      </div>`;
  }

  function forecastCard(fc) {
    const f = fc.forecast;
    const p = fc.period;
    const started = p.from <= fc.today;
    const progress = started && f.figure > 0 ? Math.min(100, Math.round((f.actualToDate / f.figure) * 100)) : 0;
    const confirmed = currentConfirmed();
    return `
      <article class="fc-card fc-hero">
        <div class="fc-hero-top">
          <div>
            <p class="dashboard-eyebrow">${esc(p.label)} · ${esc(p.range)}</p>
            <strong class="fc-figure">${money(f.figure)}</strong>
            <p class="fc-range">Likely ${money(f.low)} – ${money(f.high)} <span class="fc-pill fc-conf-${esc(f.confidence)}">${esc(f.confidence)} confidence</span></p>
          </div>
          ${confirmed ? `<div class="fc-confirmed-badge"><small>Confirmed</small><strong>${money(confirmed.confirmed)}</strong><small>${esc(sourceLabel(confirmed))} · ${esc(shortDate(confirmed.confirmedAt))}</small></div>` : ""}
        </div>
        ${started ? `
          <div class="fc-progress" role="img" aria-label="${progress}% of the forecast is already in"><span style="width:${progress}%"></span></div>
          <p class="fc-sub">${money(f.actualToDate)} in so far · ${money(f.projectedRemaining)} expected over the ${f.remainingDays} day${f.remainingDays === 1 ? "" : "s"} left</p>`
        : `<p class="fc-sub">Starts ${esc(shortDate(p.from + "T12:00:00"))} · ${p.days} days · ${esc(fc.basisLabel.toLowerCase())}</p>`}
        <div class="fc-compare">
          ${fc.comparisons.map((c) => {
            if (c.recorded === false) return `<div><small>${esc(c.label)}</small><strong>—</strong><small class="fc-muted">Not recorded</small></div>`;
            const diff = c.total > 0 ? ((f.figure - c.total) / c.total) * 100 : null;
            return `<div><small>${esc(c.label)}</small><strong>${money(c.total)}</strong>${diff == null ? "" : `<small class="${diff >= 0 ? "fc-up" : "fc-down"}">forecast ${diff >= 0 ? "+" : ""}${diff.toFixed(0)}%</small>`}</div>`;
          }).join("")}
        </div>
      </article>`;
  }

  function sourceLabel(c) {
    return c.source === "sorin" ? `Sorin's figure${c.sorin?.model ? " (" + modelName(c.sorin.model) + ")" : ""}` : c.source === "manual" ? "your figure" : "baseline";
  }

  function sorinCard(fc) {
    const s = data.sorin || {};
    const model = thinkHarder ? s.models?.advanced : s.models?.fast;
    const r = review;
    return `
      <article class="fc-card fc-sorin">
        <div class="fc-sorin-head">
          <span class="orin-mark" aria-hidden="true"><svg class="icon"><use href="#i-orin"></use></svg></span>
          <div>
            <h3>Check with Sorin</h3>
            <p class="fc-muted">${s.available ? `Sorin reviews the baseline against your history and work in progress${model ? ` using ${esc(modelName(model))}` : ""}.` : "Sorin is switched off or not connected, so only the baseline is available."}</p>
          </div>
        </div>
        ${s.available ? `
          <label class="field-label" for="fcOwnerNote">Anything Sorin should know? <span class="field-optional">(optional)</span></label>
          <textarea id="fcOwnerNote" class="text-input" rows="2" maxlength="600" placeholder="e.g. Closed 24–26 Dec, running a screen promo next week">${esc(ownerNote)}</textarea>
          <div class="fc-sorin-actions">
            <label class="fc-check"><input type="checkbox" data-fc-think${thinkHarder ? " checked" : ""} /> Think harder${s.models?.advanced ? ` (${esc(modelName(s.models.advanced))})` : ""}</label>
            <button type="button" class="primary-btn fc-sorin-btn" data-fc-review${reviewing ? " disabled" : ""}>${reviewing ? "Sorin is checking…" : r ? "Check again" : "Check with Sorin"}</button>
          </div>` : ""}
        ${reviewError ? `<p class="orin-error">${esc(reviewError)}</p>` : ""}
        ${r ? `
          <div class="fc-review">
            <p class="fc-verdict ${r.verdict === "adjust" ? "is-adjust" : "is-confirm"}">${r.verdict === "adjust" ? `Sorin suggests <strong>${money(r.figure)}</strong>` : `Sorin confirms <strong>${money(r.figure)}</strong>`} <span class="fc-muted">(likely ${money(r.low)} – ${money(r.high)}, ${esc(r.confidence)} confidence)</span></p>
            ${r.summary ? `<p>${esc(r.summary)}</p>` : ""}
            ${r.reasons?.length ? `<ul>${r.reasons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
            ${r.watch?.length ? `<p class="fc-muted"><strong>Watch:</strong> ${r.watch.map(esc).join(" · ")}</p>` : ""}
            <p class="fc-muted fc-model">Checked by ${esc(modelName(r.model))}${r.costUsd ? ` · US$${Number(r.costUsd).toFixed(4)}` : ""}</p>
          </div>` : ""}
      </article>`;
  }

  function confirmCard(fc) {
    const base = fc.forecast.figure;
    const opt = (value, label, detail, disabled) => `
      <label class="fc-option${choice === value ? " is-selected" : ""}${disabled ? " is-disabled" : ""}">
        <input type="radio" name="fcChoice" value="${value}" data-fc-choice${choice === value ? " checked" : ""}${disabled ? " disabled" : ""} />
        <span><strong>${label}</strong><small>${detail}</small></span>
      </label>`;
    return `
      <article class="fc-card">
        <h3>Confirm the forecast</h3>
        <p class="fc-muted">The figure you confirm is the one tracked against actual sales for ${esc(fc.period.label.toLowerCase())}.</p>
        <div class="fc-options">
          ${opt("baseline", money(base), "Baseline", false)}
          ${opt("sorin", review ? money(review.figure) : "—", review ? "Sorin's figure" : "Check with Sorin first", !review)}
          <label class="fc-option${choice === "manual" ? " is-selected" : ""}">
            <input type="radio" name="fcChoice" value="manual" data-fc-choice${choice === "manual" ? " checked" : ""} />
            <span><strong><input id="fcOwnFigure" class="text-input fc-own" type="text" inputmode="decimal" placeholder="Own figure" value="${esc(ownFigure)}" /></strong><small>Your own</small></span>
          </label>
        </div>
        <input id="fcConfirmNote" class="text-input" type="text" maxlength="300" placeholder="Note (optional)" value="${esc(confirmNote)}" />
        <button type="button" class="primary-btn" data-fc-confirm${saving ? " disabled" : ""}>${saving ? "Saving…" : currentConfirmed() ? "Update confirmed forecast" : "Confirm forecast"}</button>
      </article>`;
  }

  function profitCard(fc) {
    const p = fc.profitability;
    const net = p.projectedNetProfit;
    return `
      <section class="fc-section">
        <div class="leads-heading-row"><div><p class="dashboard-eyebrow">Profitability</p><h3>${esc(fc.period.label)} — projected</h3></div></div>
        <div class="acct-tiles fc-tiles">
          <article class="acct-tile"><p class="dashboard-eyebrow">Projected sales</p><strong>${money(p.projectedSales)}</strong><small>${esc(fc.basisLabel)}</small></article>
          <article class="acct-tile"><p class="dashboard-eyebrow">Projected expenses</p><strong>${money(p.projectedExpenses)}</strong><small>${p.expensesToDate ? money(p.expensesToDate) + " spent so far · " : ""}~${money(p.averageDailyExpenses)}/day</small></article>
          <article class="acct-tile ${net >= 0 ? "fc-tile-good" : "fc-tile-bad"}"><p class="dashboard-eyebrow">Projected net profit</p><strong>${money(net)}</strong><small>${pctText(p.projectedNetMarginPercent)} net margin</small></article>
          <article class="acct-tile"><p class="dashboard-eyebrow">Repair gross margin</p><strong>${pctText(p.repairGrossMarginPercent)}</strong><small>${esc(p.repairGrossMarginBasis || "No cost-confirmed repairs yet")}</small></article>
        </div>
      </section>`;
  }

  function monthsTable(fc) {
    const max = Math.max(1, ...fc.months.map((m) => Math.max(m.sales, m.expenses)));
    return `
      <section class="fc-section">
        <div class="leads-heading-row"><div><p class="dashboard-eyebrow">Last 6 months</p><h3>Sales, expenses &amp; net</h3></div></div>
        <div class="fc-table-wrap">
          <table class="fc-table">
            <thead><tr><th>Month</th><th class="num">Sales</th><th class="num">Expenses</th><th class="num">Net</th><th class="num">Margin</th></tr></thead>
            <tbody>
              ${fc.months.slice().reverse().map((m) => `
                <tr${m.partial ? ' class="is-partial"' : ""}>
                  <td>${esc(m.label)}<div class="fc-bars" aria-hidden="true"><span class="fc-bar-sales" style="width:${(m.sales / max) * 100}%"></span><span class="fc-bar-exp" style="width:${(m.expenses / max) * 100}%"></span></div></td>
                  <td class="num">${money(m.sales)}</td>
                  <td class="num">${money(m.expenses)}</td>
                  <td class="num ${m.net >= 0 ? "fc-up" : "fc-down"}">${money(m.net)}</td>
                  <td class="num">${pctText(m.netMarginPercent)}</td>
                </tr>`).join("")}
            </tbody>
          </table>
        </div>
        <p class="fc-legend"><span class="fc-key fc-bar-sales"></span>Sales <span class="fc-key fc-bar-exp"></span>Expenses</p>
      </section>`;
  }

  function confirmedList() {
    const list = data.confirmed || [];
    if (!list.length) return "";
    return `
      <section class="fc-section">
        <div class="leads-heading-row"><div><p class="dashboard-eyebrow">Confirmed forecasts</p><h3>Forecast vs actual</h3></div></div>
        <div class="ops-list">
          ${list.map((f) => `
            <article class="ops-row fc-saved">
              <div>
                <strong>${esc(f.label)} · ${esc(f.range)}</strong>
                <p>${esc(f.basisLabel)} · confirmed ${money(f.confirmed)} (${esc(sourceLabel(f))})${f.note ? " · " + esc(f.note) : ""}</p>
                <small>${f.actual == null ? "Not started yet" : `${money(f.actual)} actual${f.status === "complete" ? "" : " so far"}`}${f.accuracyPercent != null ? ` · ${f.accuracyPercent}% of forecast` : ""} · ${esc(f.status)}</small>
              </div>
              <div class="ops-row-actions"><button type="button" class="danger-text" data-fc-delete="${esc(f.id)}">Remove</button></div>
            </article>`).join("")}
        </div>
      </section>`;
  }

  function methodBlock(fc) {
    const m = fc.method;
    return `
      <details class="fc-method">
        <summary>How this is worked out</summary>
        <p>${esc(m.description)}</p>
        <p>Run rate ${money(m.dailyRunRate, true)}/day (last 28 days ${money(m.last28DailyAverage, true)}, last 91 days ${money(m.last91DailyAverage, true)}) · latest 4-week trend ${m.trendPercent > 0 ? "+" : ""}${m.trendPercent}% · ${m.historyDays} days of history.</p>
        <p>Day-of-week pattern: ${m.weekdayFactors.map((d) => `${d.day} ×${d.factor}`).join(", ")}.</p>
        ${fc.notes.length ? `<ul>${fc.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
      </details>`;
  }

  function render() {
    const mount = $("forecastMount");
    if (!mount) return;
    if (!ownerPin()) { mount.innerHTML = lockedView(); return; }
    let body = "";
    if (error && !data) body = `<p class="orin-error">${esc(error)}</p><button type="button" class="ghost-btn" data-fc-retry>Try again</button>`;
    else if (!data) body = `<p class="fc-muted">Working out the forecast…</p>`;
    else {
      const fc = data.forecast;
      body = `
        ${loading ? `<p class="fc-muted">Updating…</p>` : ""}
        ${error ? `<p class="orin-error">${esc(error)}</p>` : ""}
        <div class="fc-grid">
          <div class="fc-col">${forecastCard(fc)}${confirmCard(fc)}</div>
          <div class="fc-col">${sorinCard(fc)}</div>
        </div>
        ${profitCard(fc)}
        ${monthsTable(fc)}
        ${confirmedList()}
        ${methodBlock(fc)}`;
    }
    // Keep focus/caret in a text field across re-renders.
    const active = document.activeElement;
    const focusId = active && mount.contains(active) ? active.id : "";
    const caret = focusId && typeof active.selectionStart === "number" ? active.selectionStart : null;
    mount.innerHTML = `
      <div class="leads-heading-row">
        <div><p class="dashboard-eyebrow">Forecast &amp; profit</p><h2>Sales forecast</h2></div>
      </div>
      ${controls()}
      ${body}`;
    if (focusId && $(focusId)) {
      const el = $(focusId);
      el.focus();
      if (caret != null) try { el.setSelectionRange(caret, caret); } catch (_) { /* not a text field */ }
    }
  }

  // ---- Events --------------------------------------------------------------------
  let bound = false;
  function bind() {
    const mount = $("forecastMount");
    if (bound || !mount) return;
    bound = true;
    mount.addEventListener("click", (e) => {
      const h = e.target.closest("[data-fc-horizon]");
      if (h) { if (h.dataset.fcHorizon !== horizon) { horizon = h.dataset.fcHorizon; savePrefs(); load(); } return; }
      if (e.target.closest("[data-fc-unlock]")) {
        const pin = (window.prompt("Owner PIN") || "").trim();
        if (pin) { setOwnerPin(pin); load(); }
        return;
      }
      if (e.target.closest("[data-fc-retry]")) { load(); return; }
      if (e.target.closest("[data-fc-review]")) { runReview(); return; }
      if (e.target.closest("[data-fc-confirm]")) { confirm(); return; }
      const del = e.target.closest("[data-fc-delete]");
      if (del) { remove(del.dataset.fcDelete); return; }
    });
    mount.addEventListener("change", (e) => {
      if (e.target.matches("[data-fc-basis]")) { basis = e.target.value; savePrefs(); load(); return; }
      if (e.target.matches("[data-fc-think]")) { thinkHarder = e.target.checked; render(); return; }
      if (e.target.matches("[data-fc-choice]")) {
        choice = e.target.value;
        render();
        if (choice === "manual") $("fcOwnFigure")?.focus();
      }
    });
    mount.addEventListener("input", (e) => {
      if (e.target.id === "fcOwnerNote") ownerNote = e.target.value;
      else if (e.target.id === "fcConfirmNote") confirmNote = e.target.value;
      else if (e.target.id === "fcOwnFigure") {
        ownFigure = e.target.value;
        if (choice !== "manual") { choice = "manual"; render(); }
      }
    });
    mount.addEventListener("focusin", (e) => {
      if (e.target.id === "fcOwnFigure" && choice !== "manual") { choice = "manual"; render(); }
    });
  }

  function enter() {
    bind();
    if (!data || !ownerPin()) load();
    else render();
  }
  // assets/intake.js switches sub-tabs (and assets/account.js reopens the last
  // one on entering Accounting) with this event.
  window.addEventListener("rpc-account-panel", (e) => { if (e.detail?.panel === "forecast") enter(); });
})();

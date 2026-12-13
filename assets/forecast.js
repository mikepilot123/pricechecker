/* ============================================================
   Accounting → Forecast & profit.

   A baseline sales forecast for the chosen period (worked out on the server,
   no AI), the period's projected profitability, and the last few months'
   actuals. The forecast conversation uses the selected Sorin model. The
   owner confirms the figure to plan against. Confirmed forecasts are kept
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
  const HORIZONS = [["today", "Today"], ["thisWeek", "This week"], ["nextWeek", "Next week"], ["thisMonth", "This month"], ["nextMonth", "Next month"], ["nextQuarter", "Next 3 months"]];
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

  async function post(payload, signal) {
    const res = await fetch(ORIN_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      signal,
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
  const threads = new Map();
  const STARTERS = ["Review this forecast", "What could change this forecast?"];
  let loading = false;
  let error = "";
  let thinkHarder = false;
  let choice = "baseline"; // which figure the owner is about to confirm
  let choiceTouched = false;
  let ownFigure = "";
  let confirmNote = "";
  let saving = false;
  let requestSeq = 0;
  const savePrefs = () => store.set(LS_PREFS, JSON.stringify({ horizon, basis }));

  function threadKey(fc = data?.forecast) {
    return fc ? `${fc.basis}:${fc.period.from}:${fc.period.to}` : "";
  }

  function currentThread() {
    const key = threadKey();
    if (!key) return null;
    if (!threads.has(key)) threads.set(key, { turns: [], assumptions: [], draft: "", pending: "", failed: "", error: "", review: null });
    return threads.get(key);
  }

  function currentConfirmed() {
    if (!data) return null;
    const p = data.forecast.period;
    return (data.confirmed || []).find((f) => f.basis === data.forecast.basis && f.from === p.from && f.to === p.to) || null;
  }

  async function load() {
    const seq = ++requestSeq;
    if (!ownerPin()) { data = null; loading = false; threads.clear(); render(); return; }
    const previous = threadKey();
    if (data?.forecast.period.horizon !== horizon || data?.forecast.basis !== basis) data = null;
    loading = true; error = ""; render();
    try {
      const result = await post({ action: "forecast", horizon, basis });
      if (seq !== requestSeq) return;
      data = result;
      if (threadKey() !== previous) {
        choice = currentThread().review ? "sorin" : data.forecast.forecast.available === false ? "manual" : "baseline";
        choiceTouched = false;
        ownFigure = "";
        confirmNote = "";
      }
    } catch (err) {
      if (seq !== requestSeq) return;
      error = err.message || "Couldn't load the forecast.";
    }
    loading = false;
    render();
    if (data && ownerPin()) window.dispatchEvent(new CustomEvent("rpc-forecast-ready", { detail: { basis: data.forecast.basis } }));
  }

  async function sendForecast(message) {
    const thread = currentThread();
    const question = String(message ?? thread?.draft ?? "").trim();
    if (!thread || !data.sorin?.available || loading || thread.pending || !question) return;
    const scope = { horizon, basis, period: { from: data.forecast.period.from, to: data.forecast.period.to } };
    const history = thread.turns.slice(-8).map(({ question, answer, review }) => ({
      question, answer, recommendation: review ? `${review.figure} TTD (${review.low} to ${review.high}, ${review.confidence} confidence). ${review.summary}` : undefined,
    }));
    thread.pending = question;
    thread.failed = "";
    thread.error = "";
    if (message == null || thread.draft.trim() === question) thread.draft = "";
    render({ followChat: true, focusComposer: true });
    try {
      const result = await post({ action: "forecastReview", ...scope, message: question, history, assumptions: thread.assumptions, thinkHarder });
      if (typeof result.answer !== "string" || !result.answer.trim()) throw new Error("Sorin's reply wasn't available. Try again.");
      thread.turns.push({ question, answer: result.answer, review: result.review, meta: result.meta });
      thread.assumptions = result.assumptions || [];
      if (result.review) thread.review = result.review;
      if (currentThread() === thread) {
        data = { ...data, forecast: result.forecast };
        if (result.review && !choiceTouched) choice = "sorin";
      }
    } catch (err) {
      thread.error = err.message || "Sorin couldn't answer. Try again.";
      thread.failed = question;
    }
    thread.pending = "";
    if (!ownerPin()) { load(); return; }
    if (currentThread() === thread) render();
  }

  async function confirm() {
    if (saving || loading || !data) return;
    const { review, pending } = currentThread();
    if (choice === "sorin" && pending) return;
    const manual = String(ownFigure).replace(/[$,\s]/g, "");
    const figure = choice === "sorin" && review ? review.figure : choice === "manual" ? Number(manual || NaN) : data.forecast.forecast.figure;
    if (!Number.isFinite(figure) || figure < 0) { toast("Enter the figure you want to confirm."); return; }
    const confirmedPeriod = data.forecast.period.label;
    const confirmedKey = threadKey();
    saving = true; render();
    try {
      const { from, to } = data.forecast.period;
      const result = await post({ action: "forecastConfirm", horizon, basis, period: { from, to }, figure, source: choice, review: review || null, note: confirmNote });
      if (data) data = { ...data, confirmed: result.confirmed };
      if (threadKey() === confirmedKey) confirmNote = "";
      toast(`Forecast confirmed: ${money(figure)} for ${confirmedPeriod.toLowerCase()}.`, "success");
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
      if (data) data = { ...data, confirmed: result.confirmed };
      render();
    } catch (err) { toast(err.message || "Couldn't remove it."); }
  }

  function toast(message, tone) {
    if (typeof window.RPC_TOAST === "function") window.RPC_TOAST(message, tone ? { tone } : undefined);
    else console.warn(message);
  }

  function planningBrief(fc, confirmed, recommendation, overview, assumptions) {
    const { period, forecast, prediction, profitability: profit, repairVolume } = fc;
    const value = (v) => v == null ? "Unavailable" : v;
    const percent = (v) => v == null ? "Unavailable" : `${v}%`;
    const cell = (v) => String(value(v)).replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
    const table = (headers, rows) => [headers, headers.map(() => "---"), ...rows].map((row) => `| ${row.map(cell).join(" | ")} |`);
    const metrics = (rows) => table(["Measure", "Value"], rows);
    const available = forecast.available !== false;
    const backtest = prediction?.backtest?.find((score) => score.method === prediction.method);
    const lines = [
      "# JQ Electronics forecast planning brief",
      "",
      "## Request for ChatGPT",
      "Use this snapshot to build a practical plan for JQ Electronics, a repair and electronics shop in Trinidad and Tobago.",
      "1. Summarize the outlook, main downside, and confidence. Explain the gap to any configured target and identify the time period for each figure.",
      "2. List the three highest-impact actions for the next operating days. For each give a suggested role, deadline, success metric, and the data behind it.",
      "3. Give a downside trigger and the cash-safe response. Identify the missing inputs that would most improve the plan.",
      "Use TTD. Keep sales, estimated profit, and cash distinct. Treat unavailable values as unknown. Repair pipeline and receivables can overlap with forecasts. Treat owner-supplied context as assumptions, and label any new estimates clearly.",
      "",
      "## Selected forecast",
      `- Period ${period.from} through ${period.to} (${period.label})`,
      `- Sales measure ${fc.basisLabel}`,
      `- Shop date ${fc.today} (America/Port_of_Spain), model data through ${value(prediction?.cutoff)}`,
      `- Forecast generated ${value(prediction?.generatedAt)}`,
      "",
      ...metrics([
        ["Recorded sales to date", forecast.actualToDate],
        ["Remaining operating days", forecast.remainingDays],
        ["Conservative total sales", available ? forecast.low : null],
        ["Expected total sales", available ? forecast.figure : null],
        ["Optimistic total sales", available ? forecast.high : null],
        ["Expected remaining sales", available ? forecast.projectedRemaining : null],
        ...(available && recommendation ? [["Latest Sorin recommendation (whole period)", recommendation.figure]] : []),
        ["Owner-confirmed sales plan", confirmed?.confirmed],
        ["Recorded expenses to date", profit.expensesToDate],
        ["Projected total expenses", profit.projectedExpenses],
        ["Projected gross profit", profit.projectedGrossProfit],
        ["Projected net profit (sales less recorded/projected expenses)", profit.projectedNetProfit],
        ["Projected net margin (%)", profit.projectedNetMarginPercent],
        ["Recent repair direct-cost coverage (%)", profit.directCostCoveragePercent],
        ["Repairs picked up to date (count)", repairVolume?.actualToDate],
        ["Projected total repair pickups (count)", repairVolume?.available ? repairVolume.figure : null],
      ]),
      "",
      "## Reliability and recent performance",
      `- Model ${value(prediction?.label)}, confidence ${available ? forecast.confidence : "unavailable"}, ${value(prediction?.observations)} calendar days of model history`,
      ...(backtest ? [`- Selected model backtest (${backtest.samples} windows of ${prediction.window} days) — MAE ${value(backtest.mae)} TTD, WAPE ${percent(backtest.wape)}, bias ${value(backtest.bias)} TTD, interval coverage ${percent(backtest.coverage)}`] : []),
      ...fc.notes.map((note) => `- ${note}`),
      "- Monthly surplus below is recorded sales less recorded expenses. The current month is partial. Zero recorded activity can reflect incomplete records.",
      "",
      ...table(["Month", "Sales", "Expenses", "Surplus", "Partial"], fc.months.map((row) => [row.month, row.sales, row.expenses, row.net, row.partial ? "Yes" : "No"])),
      "",
      ...table(["Comparable period", "Start", "End", "Sales"], fc.comparisons.map((row) => [row.label, row.from, row.to, row.recorded ? row.total : null])),
    ];
    const future = (fc.timeline?.expected || []).filter((row) => row.open || row.expected !== 0);
    if (available && period.days <= 14 && future.length) {
      lines.push("", "## Expected remaining sales by day", "Today’s figure excludes sales already recorded today.", "",
        ...table(["Date", "Expected sales"], future.map((row) => [row.day, row.expected])));
    }
    if (overview) {
      const { cash, target, pipeline, risks, accuracy } = overview;
      if (target) lines.push("", "## Monthly sales and profit targets", `- ${target.period.from} through ${target.period.to}, ${target.remainingDays} operating days remaining`, "",
        ...table(["Measure", "Target", "Actual to date", "Expected", "Projected gap", "Needed per remaining operating day"],
          [["Sales", target.revenue], ["Net profit", target.netProfit]].map(([label, row]) => [label, row.target, row.actual, row.estimate, row.predictedShortfall, row.requiredDaily])));
      if (cash) lines.push("", "## Cash constraints", `- Cash outlook ${cash.from} through ${cash.through}. Safe-to-spend uses recorded liquidity and reserves.`, "",
        ...metrics([["Recorded liquid cash", cash.actual.liquid], ["Safe to spend", cash.safeToSpend], ["Inventory purchase capacity", cash.inventoryCapacity],
          ["Payroll reserve", cash.reserved.payrollReserve], ["Extra supplier commitments", cash.reserved.supplierCommitments], ["Other extra commitments", cash.reserved.otherCommitments],
          ["Projected cash in", cash.expectedCashIn], ["Projected cash out before extra commitments", cash.expectedCashOut],
          ["Conservative closing cash", cash.conservativeBalance], ["Expected closing cash", cash.projectedBalance], ["Optimistic closing cash", cash.optimisticBalance],
          ["Overdue invoice balances", cash.receivables.overdueInvoices], ["Repair sales break-even proxy", cash.repairSalesBreakEven]]));
      if (pipeline) lines.push("", `## Repair pipeline outlook (${pipeline.days} days)`, "",
        ...metrics([["Open repair candidates (count)", pipeline.candidates], ["Weighted known repair profit", pipeline.weightedPipelineProfit.value],
          ["Repairs covered by that profit estimate (count)", pipeline.weightedPipelineProfit.repairs], ["Expected remaining repair cash", pipeline.expectedRemainingRepairCash.value],
          ["Repairs covered by that cash estimate (count)", pipeline.expectedRemainingRepairCash.repairs]]));
      if (risks) lines.push("", "## Business risks", `- Checked ${risks.generatedAt}. ${risks.inventoryChecked ? "Recent stock check included." : "Recent stock check unavailable."}`,
        ...(risks.risks.length ? risks.risks.map((risk) => `- ${risk.title} (${risk.confidence}) — ${risk.detail}${risk.impact == null ? "" : ` Impact ${risk.impact} TTD.`}`)
          : ["- No available checks met the current risk thresholds."]));
      if (accuracy?.metrics.length) lines.push("", "## Saved forecast accuracy", "",
        ...table(["Period type", "Scored periods", "MAE", "WAPE (%)", "Bias", "Coverage (%)"], accuracy.metrics.map((score) => [score.period, score.samples, score.mae, score.wape, score.bias, score.coverage])));
    } else {
      lines.push("", "## Additional planning data", "Cash, target, repair pipeline, and risk data are unavailable in this export.");
    }
    if (assumptions.length) lines.push("", "## Owner-supplied context from Sorin chat", ...assumptions.map((note) => `- ${JSON.stringify(note)}`));
    return lines.join("\n") + "\n";
  }

  async function openExport(trigger) {
    if (!data || loading || error || !ownerPin() || $("fcExportDialog")) return;
    const fc = data.forecast;
    const confirmed = currentConfirmed();
    const { review, assumptions } = currentThread();
    const dialog = document.createElement("dialog");
    dialog.id = "fcExportDialog";
    dialog.className = "orin-model-dialog fc-export-dialog";
    dialog.setAttribute("aria-labelledby", "fcExportTitle");
    dialog.innerHTML = `<h3 id="fcExportTitle">Export for ChatGPT</h3>
      <p class="fc-muted">${esc(fc.period.range)} · ${esc(fc.basisLabel)}. Paste the brief into ChatGPT or upload the Markdown file.</p>
      ${assumptions.length ? '<label class="fc-check"><input type="checkbox" data-fc-export-context disabled> Include assumptions from my Sorin chat</label>' : ""}
      <label for="fcExportPreview">Brief preview</label>
      <textarea id="fcExportPreview" class="text-input" rows="9" readonly spellcheck="false"></textarea>
      <p class="fc-muted" role="status"></p>
      <div class="form-actions"><button type="button" class="ghost-btn" data-fc-export-close autofocus>Close</button>
        <button type="button" class="ghost-btn" data-fc-export-download disabled>Download Markdown</button>
        <button type="button" class="primary-btn" data-fc-export-copy disabled>Copy brief</button></div>`;
    document.body.append(dialog);
    const preview = $("fcExportPreview");
    const status = dialog.querySelector("[role=status]");
    const copy = dialog.querySelector("[data-fc-export-copy]");
    const download = dialog.querySelector("[data-fc-export-download]");
    const includeContext = dialog.querySelector("[data-fc-export-context]");
    const request = new AbortController();
    let overview = null;
    const update = () => { preview.value = planningBrief(fc, confirmed, review, overview, includeContext?.checked ? assumptions : []); };
    const close = () => dialog.close();
    const canExport = () => {
      if (dialog.open && ownerPin()) return true;
      close();
      return false;
    };
    dialog.querySelector("[data-fc-export-close]").onclick = close;
    includeContext?.addEventListener("change", update);
    copy.onclick = async () => {
      if (!canExport()) return;
      try {
        await navigator.clipboard.writeText(preview.value);
        status.textContent = "Copied. Paste the brief into ChatGPT.";
      } catch (_) {
        preview.focus();
        preview.select();
        status.textContent = "Copy the selected text or download the Markdown file.";
      }
    };
    download.onclick = () => {
      if (!canExport()) return;
      const link = document.createElement("a");
      const url = URL.createObjectURL(new Blob([preview.value], { type: "text/markdown;charset=utf-8" }));
      link.href = url;
      link.download = `jq-forecast-${fc.basis}-${fc.period.from}-to-${fc.period.to}.md`;
      dialog.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    dialog.addEventListener("close", () => {
      request.abort();
      dialog.remove();
      if (ownerPin()) (trigger.isConnected ? trigger : $("fcExportButton"))?.focus({ preventScroll: true });
    }, { once: true });
    status.textContent = "Adding cash, targets, and current business risks…";
    dialog.showModal();
    const timeout = setTimeout(() => request.abort(), 8000);
    try { overview = await post({ action: "predictiveOverview", basis: fc.basis }, request.signal); }
    catch (_) { /* The selected forecast remains available without the overview. */ }
    finally { clearTimeout(timeout); }
    if (!canExport()) return;
    update();
    copy.disabled = download.disabled = false;
    if (includeContext) includeContext.disabled = false;
    status.textContent = overview ? "" : "Additional planning data is unavailable. The forecast brief is ready.";
  }

  // ---- Rendering -----------------------------------------------------------------
  function controls() {
    return `
      <div class="fc-controls">
        <div class="filter-chips" role="tablist" aria-label="Forecast period">
          ${HORIZONS.map(([k, label]) => `<button type="button" class="chip${k === horizon ? " active" : ""}" id="fcHorizon-${k}" role="tab" aria-selected="${k === horizon}" data-fc-horizon="${k}">${label}</button>`).join("")}
        </div>
        <span class="select-wrap fc-basis"><select class="text-input select-input" id="fcBasis" data-fc-basis aria-label="What counts as a sale">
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
    const available = f.available !== false;
    return `
      <article class="fc-card fc-hero">
        <div class="fc-hero-top">
          <div>
            <p class="dashboard-eyebrow">${esc(p.label)} · ${esc(p.range)}</p>
            <strong class="fc-figure">${money(available ? f.figure : f.actualToDate)}</strong>
            <p class="fc-range">${available ? `${f.low == null ? "Prediction range unavailable" : `Likely ${money(f.low)} – ${money(f.high)}`} <span class="fc-pill fc-conf-${esc(f.confidence)}">${esc(f.confidence)} confidence</span>` : "Recorded sales so far · insufficient history for a forecast"}</p>
            ${available && fc.prediction?.label ? `<p class="fc-muted">${esc(fc.prediction.label)} · data through ${esc(fc.prediction.cutoff)}</p>` : ""}
          </div>
          ${confirmed ? `<div class="fc-confirmed-badge"><small>Confirmed</small><strong>${money(confirmed.confirmed)}</strong><small>${esc(sourceLabel(confirmed))} · ${esc(shortDate(confirmed.confirmedAt))}</small></div>` : ""}
        </div>
        ${available && started ? `
          <div class="fc-progress" role="img" aria-label="${progress}% of the forecast is already in"><span style="width:${progress}%"></span></div>
          <p class="fc-sub">${money(f.actualToDate)} in so far · ${money(f.projectedRemaining)} expected over ${f.remainingDays} operating day${f.remainingDays === 1 ? "" : "s"}</p>`
        : !started ? `<p class="fc-sub">Starts ${esc(shortDate(p.from + "T12:00:00"))} · ${p.days} days · ${esc(fc.basisLabel.toLowerCase())}</p>` : ""}
        <div class="fc-compare">
          ${fc.comparisons.map((c) => {
            if (c.recorded === false) return `<div><small>${esc(c.label)}</small><strong>—</strong><small class="fc-muted">Not recorded</small></div>`;
            const diff = available && c.total > 0 ? ((f.figure - c.total) / c.total) * 100 : null;
            return `<div><small>${esc(c.label)}</small><strong>${money(c.total)}</strong>${diff == null ? "" : `<small class="${diff >= 0 ? "fc-up" : "fc-down"}">forecast ${diff >= 0 ? "+" : ""}${diff.toFixed(0)}%</small>`}</div>`;
          }).join("")}
        </div>
      </article>`;
  }

  function sourceLabel(c) {
    return c.source === "sorin" ? `Sorin's figure${c.sorin?.model ? " (" + modelName(c.sorin.model) + ")" : ""}` : c.source === "manual" ? "your figure" : "baseline";
  }

  function reviewCard(review) {
    return `<div class="fc-review">
      <p class="fc-verdict ${review.verdict === "adjust" ? "is-adjust" : "is-confirm"}">${review.verdict === "adjust" ? "Revised forecast" : "Recommended forecast"} <strong>${money(review.figure)}</strong></p>
      <p class="fc-muted">${review.low == null ? "Prediction range unavailable" : `Likely ${money(review.low)} – ${money(review.high)}`} · ${esc(review.confidence)} confidence</p>
      ${review.summary ? `<p>${esc(review.summary)}</p>` : ""}
      ${review.reasons?.length ? `<ul>${review.reasons.map((reason) => `<li>${esc(reason)}</li>`).join("")}</ul>` : ""}
      ${review.watch?.length ? `<p class="fc-muted"><strong>Watch:</strong> ${review.watch.map(esc).join(" · ")}</p>` : ""}
    </div>`;
  }

  function questionBubble(question) {
    return `<div class="fc-chat-question"><span class="fc-chat-author">You</span><p class="fc-chat-text">${esc(question)}</p></div>`;
  }

  function sorinCard(fc) {
    const service = data.sorin || {};
    const model = thinkHarder ? service.models?.advanced : service.models?.fast;
    const thread = currentThread();
    const started = thread.turns.length || thread.pending || thread.failed;
    return `
      <article class="fc-card fc-sorin" aria-labelledby="fcSorinTitle">
        <div class="fc-sorin-head">
          <span class="orin-mark" aria-hidden="true"><svg class="icon"><use href="#i-orin"></use></svg></span>
          <div class="fc-sorin-heading">
            <h3 id="fcSorinTitle">Forecast with Sorin</h3>
            <p class="fc-muted">${esc(fc.period.label)} · ${esc(fc.basisLabel)}</p>
          </div>
          <button type="button" class="ghost-btn fc-model-switch" id="fcModelSwitch" data-fc-model aria-haspopup="dialog" aria-label="Switch model${model ? ", current model " + esc(modelName(model)) : ""}">${model ? esc(modelName(model)) : "Switch model"}<svg class="icon" aria-hidden="true"><use href="#i-chevron-down"></use></svg></button>
        </div>
        ${started || service.available ? `<div class="fc-chat-log" id="fcChatLog" role="log" tabindex="0" aria-label="Forecast conversation" data-fc-thread="${esc(threadKey())}">
          ${thread.turns.map((turn) => `${questionBubble(turn.question)}
            <div class="fc-chat-answer"><span class="fc-chat-author">Sorin</span>
              <p class="fc-chat-text">${esc(turn.answer)}</p>
              ${turn.review ? reviewCard(turn.review) : ""}
              <p class="fc-muted fc-model">${esc(modelName(turn.meta?.model))}${turn.meta?.costUsd > 0 ? ` · US$${Number(turn.meta.costUsd).toFixed(4)}` : ""}</p>
            </div>`).join("")}
          ${thread.pending ? `${questionBubble(thread.pending)}<p class="fc-chat-working" role="status">Sorin is thinking…</p>` : ""}
          ${thread.failed ? `${questionBubble(thread.failed)}<div class="fc-chat-error"><p class="orin-error" role="alert">${esc(thread.error)}</p><button type="button" class="ghost-btn" data-fc-retry-message${loading || !service.available ? " disabled" : ""}>Retry message</button></div>` : ""}
          ${!started ? `<div class="fc-chat-empty">
            <p>Share plans that could affect sales or ask Sorin about this forecast.</p>
            <div class="fc-chat-starters">${STARTERS.map((question, i) => `<button type="button" class="ghost-btn" data-fc-prompt="${i}"${loading ? " disabled" : ""}>${esc(question)}</button>`).join("")}</div>
          </div>` : ""}
        </div>` : ""}
        ${thread.assumptions.length ? `<details class="fc-chat-assumptions" id="fcChatAssumptions" data-fc-thread="${esc(threadKey())}"><summary>Context from this chat</summary><ul>${thread.assumptions.map((item) => `<li>${esc(item)}</li>`).join("")}</ul></details>` : ""}
        ${service.available ? `
          <form class="fc-chat-form" data-fc-chat>
            <label class="visually-hidden" for="fcMessage">Message Sorin about the forecast</label>
            <textarea id="fcMessage" class="text-input" rows="2" maxlength="2000" placeholder="${started ? "Ask a follow-up or add context…" : "e.g. We’re running TikTok ads for laptop, Pixel and iPad repairs"}">${esc(thread.draft)}</textarea>
            <div class="fc-sorin-actions">
              <label class="fc-check"><input type="checkbox" data-fc-think${thinkHarder ? " checked" : ""} /> Think harder</label>
              ${started ? '<button type="button" class="ghost-btn fc-new-chat" data-fc-new' + (thread.pending ? " disabled" : "") + '>New chat</button>' : ""}
              <button type="submit" class="primary-btn fc-sorin-btn" id="fcSend"${loading || thread.pending || !thread.draft.trim() ? " disabled" : ""}>Send <svg class="icon" aria-hidden="true"><use href="#i-arrow-up"></use></svg></button>
            </div>
          </form>` : '<p class="fc-muted">Sorin is switched off or the selected AI service is disconnected.</p>'}
      </article>`;
  }

  function confirmCard(fc) {
    const base = fc.forecast.figure;
    const { review, pending } = currentThread();
    const opt = (value, label, detail, disabled) => `
      <label class="fc-option${choice === value ? " is-selected" : ""}${disabled ? " is-disabled" : ""}">
        <input type="radio" name="fcChoice" value="${value}" data-fc-choice${choice === value ? " checked" : ""}${disabled ? " disabled" : ""} />
        <span><strong>${label}</strong><small>${detail}</small></span>
      </label>`;
    return `
      <article class="fc-card fc-confirm-card">
        <h3>Confirm the forecast</h3>
        <p class="fc-muted">The figure you confirm is the one tracked against actual sales for ${esc(fc.period.label.toLowerCase())}.</p>
        <div class="fc-options">
          ${opt("baseline", fc.forecast.available === false ? "—" : money(base), "Statistical baseline", fc.forecast.available === false)}
          ${opt("sorin", review ? money(review.figure) : "—", review ? "Sorin's figure" : "Ask Sorin for a forecast", !review)}
          <label class="fc-option${choice === "manual" ? " is-selected" : ""}">
            <input type="radio" name="fcChoice" value="manual" data-fc-choice${choice === "manual" ? " checked" : ""} />
            <span><strong><input id="fcOwnFigure" class="text-input fc-own" type="text" inputmode="decimal" placeholder="Own figure" value="${esc(ownFigure)}" /></strong><small>Your own</small></span>
          </label>
        </div>
        <input id="fcConfirmNote" class="text-input" type="text" maxlength="300" placeholder="Note (optional)" value="${esc(confirmNote)}" />
        <button type="button" class="primary-btn" data-fc-confirm${saving || loading || (choice === "sorin" && pending) ? " disabled" : ""}>${saving ? "Saving…" : currentConfirmed() ? "Update confirmed forecast" : "Confirm forecast"}</button>
      </article>`;
  }

  function profitCard(fc) {
    const p = fc.profitability;
    const net = p.projectedNetProfit;
    return `
      <section class="fc-section">
        <div class="leads-heading-row"><div><p class="dashboard-eyebrow">Profitability</p><h3>${esc(fc.period.label)} — projected</h3></div></div>
        <div class="acct-tiles fc-tiles">
          <article class="acct-tile"><p class="dashboard-eyebrow">Projected sales</p><strong>${fc.forecast.available === false ? "Unavailable" : money(p.projectedSales)}</strong><small>${esc(fc.basisLabel)}</small></article>
          <article class="acct-tile"><p class="dashboard-eyebrow">Projected expenses</p><strong>${p.projectedExpenses == null ? "Unavailable" : money(p.projectedExpenses)}</strong><small>${money(p.expensesToDate)} recorded so far${p.averageDailyExpenses == null ? "" : ` · ~${money(p.averageDailyExpenses)}/day observed`}</small></article>
          <article class="acct-tile ${net == null ? "" : net >= 0 ? "fc-tile-good" : "fc-tile-bad"}"><p class="dashboard-eyebrow">Projected net profit</p><strong>${net == null ? "Unavailable" : money(net)}</strong><small>${pctText(p.projectedNetMarginPercent)} net margin</small></article>
          <article class="acct-tile"><p class="dashboard-eyebrow">Projected gross profit</p><strong>${p.projectedGrossProfit == null ? "Unavailable" : money(p.projectedGrossProfit)}</strong><small>${esc(p.repairGrossMarginBasis || "No reliable direct-cost history")}</small></article>
          <article class="acct-tile"><p class="dashboard-eyebrow">Projected repairs collected</p><strong>${fc.repairVolume?.available ? Math.round(fc.repairVolume.figure) : "Unavailable"}</strong><small>${fc.repairVolume?.available ? `${fc.repairVolume.actualToDate} recorded so far` : "Insufficient completion history"}</small></article>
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

  function weeklyForecastResults(fc) {
    const comparisons = data.comparisons;
    if (!comparisons) return "";
    const periods = [
      ["Last week", comparisons.lastWeek],
      ["This week", comparisons.thisWeek],
      ["Next week", comparisons.nextWeek],
    ];
    const detail = ({ forecast, actual, difference, status }) => {
      if (forecast == null) return status === "upcoming" ? "No forecast saved yet" : "No forecast was saved before the week began";
      if (status === "upcoming") return "Sales tracking starts Monday";
      if (status !== "complete" && difference === 0) return "Forecast reached so far";
      if (status !== "complete") return difference > 0
        ? `${money(difference)} above forecast so far`
        : `${money(-difference)} left to reach the forecast`;
      if (difference === 0) return "Hit the forecast exactly";
      return difference > 0 ? `Beat the forecast by ${money(difference)}` : `Fell short by ${money(-difference)}`;
    };
    return `
      <section class="fc-section">
        <div class="leads-heading-row"><div><p class="dashboard-eyebrow">${esc(fc.basisLabel)}</p><h3>Weekly forecast vs actual</h3></div></div>
        <div class="ops-list">
          ${periods.map(([label, row]) => `
            <article class="ops-row">
              <div>
                <strong>${label} · ${esc(row.from)} – ${esc(row.to)}</strong>
                <p>${row.forecast == null ? "" : `Forecast ${money(row.forecast)} · `}${row.actual == null ? "" : `${row.status === "complete" ? "Final sales" : "Sales so far"} ${money(row.actual)}`}</p>
                <small>${esc(detail(row))}${row.savedAt ? ` · ${esc(row.source)} saved ${esc(shortDate(row.savedAt))}` : ""}</small>
              </div>
            </article>`).join("")}
        </div>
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

  function forecastBreakdown(fc) {
    if (!fc.timeline) return "";
    const groups = new Map();
    const daily = fc.period.days <= 14;
    const rows = [...fc.timeline.actual.slice(-14).map((row) => ({ day: row.day, value: row.amount, kind: "Actual" })),
      ...fc.timeline.expected.map((row) => ({ day: row.day, value: row.expected, kind: "Projected remaining" }))];
    for (const row of rows) {
      const d = new Date(row.day + "T12:00:00Z");
      if (!daily) d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
      const day = d.toISOString().slice(0, 10);
      const key = `${row.kind}:${day}`;
      const old = groups.get(key);
      groups.set(key, { day, kind: row.kind, value: (old?.value || 0) + row.value });
    }
    const points = [...groups.values()];
    const max = Math.max(1, ...points.map((p) => Math.abs(p.value)));
    const scores = fc.prediction?.backtest || [];
    return `<section class="fc-card" id="fcForecastBreakdown" aria-labelledby="fcBreakdownTitle">
      <div class="leads-heading-row"><h3 id="fcBreakdownTitle">Forecast breakdown</h3><button type="button" class="ghost-btn" data-pi-open="accuracy">Compare forecast vs actual</button></div>
      ${points.length ? `<figure class="pi-forecast-chart"><figcaption>${daily ? "Daily" : "Weekly"} sales · <span>Actual</span> <span>Projected remaining</span></figcaption>
        <div class="pi-bars" aria-hidden="true">${points.map((point) => `<div title="${esc(point.day)} · ${esc(point.kind)} ${esc(money(point.value))}" class="${point.kind === "Actual" ? "pi-bar-actual" : "pi-bar-expected"}"><i style="height:${Math.max(1, Math.abs(point.value) / max * 100)}%"></i></div>`).join("")}</div>
        <details><summary>Chart data</summary><ul>${points.map((point) => `<li>${esc(point.day)} · ${esc(point.kind)} · ${money(point.value)}</li>`).join("")}</ul></details></figure>` : `<p class="fc-muted">No recorded sales in this window.</p>`}
      ${fc.forecast.available && fc.forecast.low != null ? `<p class="fc-muted">Conservative ${money(fc.forecast.low)} · Expected ${money(fc.forecast.figure)} · Optimistic ${money(fc.forecast.high)}</p>` : ""}
      ${scores.length ? `<details><summary>Model backtest</summary><div class="fc-table-wrap"><table class="fc-table"><thead><tr><th>Method</th><th>MAE</th><th>RMSE</th><th>WAPE</th><th>Bias</th><th>Coverage</th></tr></thead><tbody>${scores.map((s) => `<tr><td>${esc(s.label || s.method)}${s.method === fc.prediction.method ? " (selected)" : ""}</td><td>${money(s.mae)}</td><td>${money(s.rmse)}</td><td>${pctText(s.wape)}</td><td>${money(s.bias)}</td><td>${pctText(s.coverage)}</td></tr>`).join("")}</tbody></table></div></details>` : ""}
    </section>`;
  }

  function render({ followChat = false, focusComposer = false } = {}) {
    const mount = $("forecastMount");
    if (!mount) return;
    if (!ownerPin()) { $("fcExportDialog")?.close(); threads.clear(); data = null; mount.innerHTML = lockedView(); window.dispatchEvent(new Event("rpc-forecast-locked")); return; }
    let body = "";
    if (error && !data) body = `<p class="orin-error">${esc(error)}</p><button type="button" class="ghost-btn" data-fc-retry>Try again</button>`;
    else if (!data) body = `<p class="fc-muted">Working out the forecast…</p>`;
    else {
      const fc = data.forecast;
      body = `
        ${loading ? `<p class="fc-muted" role="status">Updating forecast…</p>` : ""}
        ${error ? `<p class="orin-error">${esc(error)}</p>` : ""}
        <div class="fc-grid">
          ${forecastCard(fc)}${sorinCard(fc)}${confirmCard(fc)}
        </div>
        ${weeklyForecastResults(fc)}
        ${forecastBreakdown(fc)}
        ${profitCard(fc)}
        ${monthsTable(fc)}
        ${confirmedList()}
        ${methodBlock(fc)}`;
    }
    // Keep focus/caret in a text field across re-renders.
    const active = document.activeElement;
    const focusId = focusComposer ? "fcMessage" : active && mount.contains(active) ? active.id : "";
    const selection = focusId === active?.id && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : null;
    const oldLog = $("fcChatLog");
    const keepScroll = oldLog?.dataset.fcThread === threadKey() && !followChat && oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight > 36;
    const oldAssumptions = $("fcChatAssumptions");
    const keepAssumptionsOpen = oldAssumptions?.dataset.fcThread === threadKey() && oldAssumptions.open;
    mount.innerHTML = `
      <div class="leads-heading-row">
        <div><p class="dashboard-eyebrow">Forecast &amp; profit</p><h2>Sales forecast</h2></div>
        ${data ? `<div class="fc-heading-actions"><button type="button" class="ghost-btn" data-pi-open="risks">Predictive intelligence</button>
          <button type="button" class="ghost-btn" id="fcExportButton" data-fc-export aria-haspopup="dialog"${loading || error ? " disabled" : ""}><svg class="icon" aria-hidden="true"><use href="#i-download"></use></svg>Export for ChatGPT</button></div>` : ""}
      </div>
      ${controls()}
      ${body}`;
    const log = $("fcChatLog");
    if (log) log.scrollTop = keepScroll ? oldLog.scrollTop : log.scrollHeight;
    if (keepAssumptionsOpen && $("fcChatAssumptions")) $("fcChatAssumptions").open = true;
    const focus = $(focusId);
    if (focus) {
      focus.focus({ preventScroll: true });
      if (selection) focus.setSelectionRange(...selection);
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
      const exportButton = e.target.closest("[data-fc-export]");
      if (exportButton) { openExport(exportButton); return; }
      const model = e.target.closest("[data-fc-model]");
      if (model) { window.RPC_ORIN_API?.openModelSwitch(model); return; }
      const prompt = e.target.closest("[data-fc-prompt]");
      if (prompt) { sendForecast(STARTERS[Number(prompt.dataset.fcPrompt)]); return; }
      if (e.target.closest("[data-fc-retry-message]")) { sendForecast(currentThread()?.failed); return; }
      if (e.target.closest("[data-fc-new]")) {
        if (currentThread()?.pending || !window.confirm("Start a new chat and clear this forecast conversation?")) return;
        threads.delete(threadKey());
        if (choice === "sorin") choice = "baseline";
        render({ focusComposer: true });
        return;
      }
      if (e.target.closest("[data-fc-confirm]")) { confirm(); return; }
      const del = e.target.closest("[data-fc-delete]");
      if (del) { remove(del.dataset.fcDelete); return; }
    });
    mount.addEventListener("change", (e) => {
      if (e.target.matches("[data-fc-basis]")) { basis = e.target.value; savePrefs(); load(); return; }
      if (e.target.matches("[data-fc-think]")) {
        thinkHarder = e.target.checked;
        render();
        mount.querySelector("[data-fc-think]")?.focus({ preventScroll: true });
        return;
      }
      if (e.target.matches("[data-fc-choice]")) {
        choice = e.target.value;
        choiceTouched = true;
        render();
        if (choice === "manual") $("fcOwnFigure")?.focus();
      }
    });
    mount.addEventListener("input", (e) => {
      if (e.target.id === "fcMessage") {
        const thread = currentThread();
        thread.draft = e.target.value;
        $("fcSend").disabled = loading || !!thread.pending || !thread.draft.trim();
      }
      else if (e.target.id === "fcConfirmNote") confirmNote = e.target.value;
      else if (e.target.id === "fcOwnFigure") {
        ownFigure = e.target.value;
        if (choice !== "manual") { choice = "manual"; choiceTouched = true; render(); }
      }
    });
    mount.addEventListener("focusin", (e) => {
      if (e.target.id === "fcOwnFigure" && choice !== "manual") { choice = "manual"; choiceTouched = true; render(); }
    });
    mount.addEventListener("submit", (e) => {
      if (!e.target.matches("[data-fc-chat]")) return;
      e.preventDefault();
      sendForecast();
    });
    mount.addEventListener("keydown", (e) => {
      if (e.target.id !== "fcMessage" || e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      sendForecast();
    });
  }

  function enter() {
    bind();
    load();
  }
  // assets/intake.js switches sub-tabs (and assets/account.js reopens the last
  // one on entering Accounting) with this event.
  window.addEventListener("rpc-account-panel", (e) => { if (e.detail?.panel === "forecast") enter(); });
  function refreshIfOpen() {
    if (bound && !$("forecastMount")?.closest("[hidden]")) load();
  }
  window.addEventListener("rpc-orin-model-change", refreshIfOpen);
  window.addEventListener("rpc-predictive-settings-change", refreshIfOpen);
  window.addEventListener("rpc-owner-mode-change", () => {
    if (!ownerPin() && bound) { load(); return; }
    refreshIfOpen();
  });
  window.addEventListener("storage", (e) => { if (e.key === LS_OWNER_PIN && !ownerPin() && bound) load(); });
})();

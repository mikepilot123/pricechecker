/* ============================================================
   Accounting → Cash count.

   Count the cash in the drawer when the shop opens and again at the end of
   the day. The closing count is checked against what the drawer should hold:
   the opening count plus the day's cash in, less the day's cash out, from the
   Cash on hand records (cash repair payments, expenses, deposits to the bank).
   The difference is the day's over/short. Cash handed to staff
   (Accounting → Staff cash) is out of the drawer until the change comes back. The opening is also compared with
   the last closing count, so cash that went missing overnight shows up too.

   Counting never changes the records. Server: api/intake.js (listCashCounts,
   saveCashCount, deleteCashCount), lib/cash-counts.js.
   ============================================================ */
(function () {
  "use strict";
  const SCRIPT_URL = "https://pricechecker-cyan.vercel.app/api/intake";
  const LS_PIN = "rpc_intake_pin";
  const LS_COUNTER = "rpc_cash_count_by";
  const LS_MODE = "rpc_cash_count_mode";
  const DENOMS = [
    ["100", "$100"], ["50", "$50"], ["20", "$20"], ["10", "$10"], ["5", "$5"], ["1", "$1"],
    ["0.25", "25¢"], ["0.10", "10¢"], ["0.05", "5¢"], ["0.01", "1¢"],
  ];

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* private mode */ } },
  };
  function money(value) {
    const n = Number(value || 0);
    return (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  const dayLabel = (date, opts = { weekday: "short", day: "numeric", month: "short" }) => new Date(date + "T12:00:00").toLocaleDateString(undefined, opts);
  const timeLabel = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const toast = (msg, opts) => window.RPC_TOAST?.(msg, opts);

  async function api(payload) {
    let res;
    try {
      res = await fetch(SCRIPT_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(Object.assign({ pin: store.get(LS_PIN) || "" }, payload)),
      });
    } catch (err) {
      throw new Error("No connection to the server — not saved. Check the internet and try again.");
    }
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Rejected");
    return data;
  }

  // Over/short in words, with a tone for the badge.
  function differenceBadge(diff) {
    if (diff == null) return "";
    if (Math.abs(diff) < 0.005) return `<span class="cc-badge is-ok">Balanced</span>`;
    return diff < 0
      ? `<span class="cc-badge is-short">Short ${money(-diff)}</span>`
      : `<span class="cc-badge is-over">Over ${money(diff)}</span>`;
  }
  function gapLine(day) {
    if (!day.opening) return "";
    if (!day.previousClosing) return `<p class="cc-fine">No earlier closing count to compare with.</p>`;
    const when = dayLabel(day.previousClosing.date, { weekday: "short", day: "numeric", month: "short" });
    if (Math.abs(day.openingGap) < 0.005) return `<p class="cc-fine">Matches the last close (${esc(when)}).</p>`;
    return `<p class="cc-fine ${day.openingGap < 0 ? "is-short" : "is-over"}">${money(Math.abs(day.openingGap))} ${day.openingGap < 0 ? "less" : "more"} than the last close of ${money(day.previousClosing.amount)} (${esc(when)}).</p>`;
  }
  const byLine = (count) => `<p class="cc-fine">Counted${count.countedBy ? ` by ${esc(count.countedBy)}` : ""} at ${esc(timeLabel(count.countedAt))}${count.notes ? ` · ${esc(count.notes)}` : ""}</p>`;

  let DATA = null;
  let loading = null;

  async function load() {
    if (loading) return loading;
    loading = (async () => {
      try {
        DATA = await api({ action: "listCashCounts", days: 30 });
      } catch (err) {
        if (!/HTTP 403/.test(err.message)) toast("Couldn't load the cash counts: " + err.message);
      }
      render();
    })().finally(() => { loading = null; });
    return loading;
  }

  // The counted drawer feeds "You can actually spend": drawer + bank, less
  // what's set aside for custom orders (lib/held-money.js spendableMoney).
  function spendStrip(sp) {
    if (!sp) return "";
    const c = sp.drawer?.count;
    const since = sp.drawer && (sp.drawer.cashIn || sp.drawer.cashOut || sp.drawer.withStaff)
      ? ` ${[sp.drawer.cashIn ? `+ ${money(sp.drawer.cashIn)} in` : "", sp.drawer.cashOut ? `− ${money(sp.drawer.cashOut)} out` : "", sp.drawer.withStaff ? `${sp.drawer.withStaff > 0 ? "−" : "+"} ${money(Math.abs(sp.drawer.withStaff))} staff` : ""].filter(Boolean).join(" ")} since`
      : "";
    const drawerSub = c
      ? `Counted ${money(c.amount)} ${c.kind === "opening" ? "at opening" : "at close"}${c.date === DATA.today ? " today" : `, ${dayLabel(c.date)}`}${since}`
      : "Not counted yet — from the Cash on hand records";
    const tile = (label, value, sub, cls = "", attrs = "") => `<article class="acct-tile ${cls}" ${attrs}><p class="dashboard-eyebrow">${esc(label)}</p><strong>${value}</strong><small>${esc(sub)}</small></article>`;
    return `<div class="acct-tiles cc-spend">
      ${tile("Drawer now", money(sp.inDrawer), drawerSub)}
      ${tile("Set aside for custom orders", money(sp.allocated), sp.openOrders ? `${sp.openOrders} open order${sp.openOrders === 1 ? "" : "s"} — don't spend` : "No custom orders open", "hm-tile-held acct-tile-clickable", `data-go-panel="customOrders" role="button" tabindex="0"`)}
      ${tile("You can actually spend", money(sp.canSpend), `Drawer + bank ${money(sp.bank)} − ${money(sp.allocated)} set aside`, sp.canSpend < 0 ? "hm-tile-owed" : "hm-tile-free")}
    </div>`;
  }

  function render() {
    const mount = $("cashCountMount");
    if (!mount) return;
    if (!DATA) { mount.innerHTML = `<p class="cc-fine">Loading cash counts…</p>`; return; }
    const today = DATA.days.find((d) => d.isToday) || { date: DATA.today, isToday: true, cashIn: 0, cashOut: 0, opening: null, closing: null, expectedClosing: null, difference: null, ledgerClosing: 0 };
    const history = DATA.days.filter((d) => d.opening || d.closing);
    const s = DATA.summary;
    mount.innerHTML = `
      <div class="leads-heading-row">
        <div>
          <p class="dashboard-eyebrow">Cash count · ${esc(dayLabel(today.date, { weekday: "long", day: "numeric", month: "long" }))}</p>
          <h2>Cash in the drawer</h2>
        </div>
      </div>
      <p class="cc-intro">Count the cash when you open and again before you close. The closing count is checked against the opening count and the day's cash in and out from Cash on hand.</p>

      <div class="cc-today">
        <article class="cc-card">
          <p class="dashboard-eyebrow">Opening count</p>
          ${today.opening
            ? `<strong class="cc-amount">${money(today.opening.amount)}</strong>${byLine(today.opening)}${gapLine(today)}
               <button type="button" class="ghost-btn" data-cc-count="opening" data-cc-date="${esc(today.date)}">Recount</button>`
            : `<p class="cc-empty">Not counted yet.</p>
               ${today.previousClosing ? `<p class="cc-fine">Last close: ${money(today.previousClosing.amount)} (${esc(dayLabel(today.previousClosing.date))}).</p>` : ""}
               <button type="button" class="primary-btn" data-cc-count="opening" data-cc-date="${esc(today.date)}">Count opening cash</button>`}
        </article>
        <article class="cc-card">
          <p class="dashboard-eyebrow">End-of-day count</p>
          <dl class="cc-sum">
            <div><dt>Opening count</dt><dd>${today.opening ? money(today.opening.amount) : "—"}</dd></div>
            <div><dt>+ Cash in today</dt><dd>${money(today.cashIn)}</dd></div>
            <div><dt>− Cash out today</dt><dd>${money(today.cashOut)}</dd></div>
            ${today.withStaff ? `<div><dt>${today.withStaff > 0 ? "− Cash still out with staff" : "+ Cash back from staff"}</dt><dd>${money(Math.abs(today.withStaff))}</dd></div>` : ""}
            <div class="cc-sum-total"><dt>Should be in the drawer</dt><dd>${today.expectedClosing != null ? money(today.expectedClosing) : "—"}</dd></div>
          </dl>
          ${today.closing
            ? `<p class="cc-counted">Counted <strong>${money(today.closing.amount)}</strong> ${differenceBadge(today.difference)}</p>${byLine(today.closing)}
               <button type="button" class="ghost-btn" data-cc-count="closing" data-cc-date="${esc(today.date)}">Recount</button>`
            : `${today.opening ? "" : `<p class="cc-fine">Count the opening cash first to see what should be in the drawer. Cash on hand records say ${money(today.ledgerClosing)}.</p>`}
               <button type="button" class="${today.opening ? "primary-btn" : "ghost-btn"}" data-cc-count="closing" data-cc-date="${esc(today.date)}">Count closing cash</button>`}
        </article>
      </div>

      ${spendStrip(DATA.spend)}

      <div class="acct-tiles cc-tiles">
        <article class="acct-tile"><p class="dashboard-eyebrow">Over/short · last 30 days</p><strong class="${s.totalDifference < 0 ? "cc-neg" : ""}">${money(s.totalDifference)}</strong><small>${s.daysClosed} day${s.daysClosed === 1 ? "" : "s"} counted at close</small></article>
        <article class="acct-tile"><p class="dashboard-eyebrow">Days short</p><strong>${s.daysShort}</strong><small>Less cash than expected</small></article>
        <article class="acct-tile"><p class="dashboard-eyebrow">Days over</p><strong>${s.daysOver}</strong><small>More cash than expected</small></article>
      </div>

      <section class="acct-section">
        <div class="leads-heading-row">
          <div><p class="dashboard-eyebrow">Last 30 days</p><h3>Count history</h3></div>
          <button type="button" class="ghost-btn" data-cc-pastday>Count an earlier day</button>
        </div>
        ${history.length ? `
        <div class="cc-table-wrap"><table class="cc-table">
          <thead><tr><th>Day</th><th>Opening</th><th>Cash in</th><th>Cash out</th><th>Expected</th><th>Closing</th><th>Over/short</th><th></th></tr></thead>
          <tbody>${history.map((d) => `<tr>
            <td data-label="Day">${esc(dayLabel(d.date))}</td>
            <td data-label="Opening"><span>${d.opening ? money(d.opening.amount) : "—"}${d.openingGap ? `<small class="${d.openingGap < 0 ? "is-short" : "is-over"}">${d.openingGap < 0 ? "−" : "+"}${money(Math.abs(d.openingGap))} vs last close</small>` : ""}</span></td>
            <td data-label="Cash in">${money(d.cashIn)}</td>
            <td data-label="Cash out">${money(d.cashOut)}</td>
            <td data-label="Expected"><span>${d.expectedClosing != null ? money(d.expectedClosing) : "—"}${d.withStaff ? `<small>${d.withStaff > 0 ? "after " + money(d.withStaff) + " out with staff" : "with " + money(-d.withStaff) + " back from staff"}</small>` : ""}</span></td>
            <td data-label="Closing">${d.closing ? money(d.closing.amount) : "—"}</td>
            <td data-label="Over/short">${differenceBadge(d.difference) || "—"}</td>
            <td><button type="button" class="ghost-btn cc-row-edit" data-cc-day="${esc(d.date)}">Edit</button></td>
          </tr>`).join("")}</tbody>
        </table></div>` : `<p class="cc-empty">No counts yet. Start with today's opening count.</p>`}
      </section>`;
  }

  // ---- Counting form --------------------------------------------------------
  let form = null; // { date, kind, existing }

  function ensureModal() {
    let el = $("cashCountModal");
    if (el) return el;
    el = document.createElement("div");
    el.id = "cashCountModal";
    el.className = "modal-backdrop";
    el.hidden = true;
    el.innerHTML = `
      <div class="modal-panel cc-modal" role="dialog" aria-modal="true" aria-labelledby="ccTitle">
        <div class="modal-header">
          <div><p class="modal-eyebrow" id="ccEyebrow"></p><h3 id="ccTitle">Count cash</h3></div>
          <button type="button" class="modal-close" data-cc-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
        </div>
        <div class="modal-body">
          <div class="cc-day-pick" id="ccDayPick" hidden>
            <div class="form-field"><label class="field-label" for="ccDate">Day</label><input id="ccDate" class="text-input" type="date" /></div>
            <div class="form-field"><label class="field-label" for="ccKind">Count</label>
              <span class="select-wrap"><select id="ccKind" class="text-input select-input"><option value="opening">Opening</option><option value="closing">End of day</option></select></span></div>
          </div>
          <div class="filter-chips cc-mode" role="tablist" aria-label="How to count">
            <button type="button" class="chip" data-cc-mode="pieces" role="tab">Notes &amp; coins</button>
            <button type="button" class="chip" data-cc-mode="total" role="tab">Just the total</button>
          </div>
          <div class="cc-pieces" id="ccPieces">
            ${DENOMS.map(([value, label]) => `<label class="cc-piece"><span class="cc-piece-label">${label}</span>
              <input class="text-input" type="number" min="0" step="1" inputmode="numeric" data-cc-denom="${value}" placeholder="0" aria-label="Number of ${label} ${Number(value) >= 1 ? "notes or coins" : "coins"}" />
              <span class="cc-piece-total" data-cc-line="${value}">$0.00</span></label>`).join("")}
          </div>
          <div class="form-field" id="ccTotalField" hidden>
            <label class="field-label" for="ccAmount">Total counted (TTD)</label>
            <input id="ccAmount" class="text-input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0.00" />
          </div>
          <p class="cc-running">Total <strong id="ccRunning">$0.00</strong><span id="ccCompare"></span></p>
          <div class="form-grid">
            <div class="form-field"><label class="field-label" for="ccBy">Counted by</label><input id="ccBy" class="text-input" type="text" maxlength="80" autocomplete="off" placeholder="Your name" /></div>
            <div class="form-field"><label class="field-label" for="ccNotes">Notes</label><input id="ccNotes" class="text-input" type="text" maxlength="500" autocomplete="off" placeholder="Optional, e.g. float left in the safe" /></div>
          </div>
          <p class="field-error" id="ccError" hidden></p>
        </div>
        <div class="modal-footer"><div class="form-actions">
          <button type="button" class="ghost-btn cc-remove" data-cc-remove hidden>Remove count</button>
          <button type="button" class="ghost-btn" data-cc-close>Cancel</button>
          <button type="button" class="primary-btn" id="ccSave">Save count</button>
        </div></div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => {
      if (e.target === el || e.target.closest("[data-cc-close]")) { closeModal(); return; }
      const mode = e.target.closest("[data-cc-mode]");
      if (mode) { setMode(mode.dataset.ccMode); return; }
      if (e.target.closest("[data-cc-remove]")) removeCount();
    });
    el.addEventListener("input", updateRunning);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.stopPropagation(); closeModal(); }
      else if (e.key === "Enter" && e.target.matches("input")) { e.preventDefault(); saveCount(); }
    });
    $("ccSave").addEventListener("click", saveCount);
    $("ccDate").addEventListener("change", () => fillFromExisting());
    $("ccKind").addEventListener("change", () => fillFromExisting());
    return el;
  }

  function setMode(mode) {
    store.set(LS_MODE, mode);
    document.querySelectorAll("[data-cc-mode]").forEach((b) => { const on = b.dataset.ccMode === mode; b.classList.toggle("active", on); b.setAttribute("aria-selected", String(on)); });
    $("ccPieces").hidden = mode !== "pieces";
    $("ccTotalField").hidden = mode !== "total";
    updateRunning();
  }
  const mode = () => ($("ccTotalField").hidden ? "pieces" : "total");

  function currentTotal() {
    if (mode() === "total") { const n = Number($("ccAmount").value); return $("ccAmount").value === "" || !Number.isFinite(n) ? null : Math.round(n * 100) / 100; }
    let total = 0;
    let any = false;
    document.querySelectorAll("[data-cc-denom]").forEach((input) => {
      const count = Number(input.value);
      const line = Number.isFinite(count) && count > 0 ? count * Number(input.dataset.ccDenom) : 0;
      if (input.value !== "") any = true;
      total += line;
      const lineEl = document.querySelector(`[data-cc-line="${input.dataset.ccDenom}"]`);
      if (lineEl) lineEl.textContent = money(line);
    });
    return any ? Math.round(total * 100) / 100 : null;
  }

  function dayFor(date) { return DATA?.days.find((d) => d.date === date) || null; }

  function updateRunning() {
    const total = currentTotal();
    $("ccRunning").textContent = money(total || 0);
    const date = $("ccDayPick").hidden ? form.date : $("ccDate").value;
    const kind = $("ccDayPick").hidden ? form.kind : $("ccKind").value;
    const day = dayFor(date);
    let compare = "";
    if (total != null && kind === "closing" && day?.expectedClosing != null) {
      const diff = Math.round((total - day.expectedClosing) * 100) / 100;
      compare = ` · should be ${money(day.expectedClosing)} ${differenceBadge(diff)}`;
    } else if (total != null && kind === "opening" && day?.previousClosing) {
      compare = ` · last close ${money(day.previousClosing.amount)}`;
    }
    $("ccCompare").innerHTML = compare;
  }

  function fillFromExisting() {
    const date = $("ccDayPick").hidden ? form.date : $("ccDate").value;
    const kind = $("ccDayPick").hidden ? form.kind : $("ccKind").value;
    const existing = dayFor(date)?.[kind] || null;
    form.existing = existing;
    document.querySelectorAll("[data-cc-denom]").forEach((input) => { input.value = existing?.denominations?.[input.dataset.ccDenom] ?? ""; });
    $("ccAmount").value = existing ? existing.amount.toFixed(2) : "";
    $("ccNotes").value = existing?.notes || "";
    $("ccBy").value = existing?.countedBy || store.get(LS_COUNTER) || "";
    const usedPieces = existing && Object.keys(existing.denominations || {}).length;
    setMode(existing ? (usedPieces ? "pieces" : "total") : (store.get(LS_MODE) || "pieces"));
    document.querySelector("[data-cc-remove]").hidden = !existing;
    $("ccTitle").textContent = `${kind === "opening" ? "Opening" : "End-of-day"} count${existing ? " — recount" : ""}`;
    $("ccEyebrow").textContent = dayLabel(date, { weekday: "long", day: "numeric", month: "long" });
    $("ccError").hidden = true;
  }

  // pickDay: let them choose the day and which count (an earlier day, or editing a row).
  function openModal({ date, kind = "opening", pickDay = false }) {
    const el = ensureModal();
    form = { date, kind, existing: null };
    $("ccDayPick").hidden = !pickDay;
    if (pickDay) {
      $("ccDate").max = DATA?.today || "";
      $("ccDate").value = date;
      $("ccKind").value = kind;
    }
    fillFromExisting();
    el.hidden = false;
    (mode() === "pieces" ? document.querySelector("[data-cc-denom]") : $("ccAmount")).focus();
  }
  function closeModal() { const el = $("cashCountModal"); if (el) el.hidden = true; form = null; }

  async function saveCount() {
    if (!form) return;
    const err = $("ccError");
    const total = currentTotal();
    if (total == null) { err.textContent = mode() === "pieces" ? "Enter how many of each note and coin you counted (leave the ones you don't have empty)." : "Enter the total you counted."; err.hidden = false; return; }
    const date = $("ccDayPick").hidden ? form.date : $("ccDate").value;
    const kind = $("ccDayPick").hidden ? form.kind : $("ccKind").value;
    const payload = { action: "saveCashCount", date, kind, countedBy: $("ccBy").value.trim(), notes: $("ccNotes").value.trim() };
    if (mode() === "pieces") {
      payload.denominations = {};
      document.querySelectorAll("[data-cc-denom]").forEach((input) => { if (input.value !== "") payload.denominations[input.dataset.ccDenom] = Number(input.value); });
    } else payload.amount = total;
    const btn = $("ccSave");
    btn.disabled = true;
    try {
      const { day } = await api(payload);
      if (payload.countedBy) store.set(LS_COUNTER, payload.countedBy);
      closeModal();
      const note = kind === "closing" && day?.difference != null
        ? (Math.abs(day.difference) < 0.005 ? "Closing count saved — the drawer balances." : `Closing count saved — ${day.difference < 0 ? "short" : "over"} by ${money(Math.abs(day.difference))}.`)
        : `${kind === "opening" ? "Opening" : "Closing"} count saved.`;
      toast(note, { tone: "success" });
      // The count moves "You can actually spend" on the other Accounting pages too.
      if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH(); else await load();
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
    } finally { btn.disabled = false; }
  }

  async function removeCount() {
    if (!form?.existing) return;
    const date = $("ccDayPick").hidden ? form.date : $("ccDate").value;
    const kind = $("ccDayPick").hidden ? form.kind : $("ccKind").value;
    if (!confirm(`Remove the ${kind === "opening" ? "opening" : "end-of-day"} count for ${dayLabel(date)}?`)) return;
    try {
      await api({ action: "deleteCashCount", date, kind });
      closeModal();
      toast("Count removed.", { tone: "success" });
      // The count moves "You can actually spend" on the other Accounting pages too.
      if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH(); else await load();
    } catch (e) { $("ccError").textContent = e.message; $("ccError").hidden = false; }
  }

  // ---- Wiring ----------------------------------------------------------------
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#cashCountMount")) return;
    const count = e.target.closest("[data-cc-count]");
    if (count) { openModal({ date: count.dataset.ccDate, kind: count.dataset.ccCount }); return; }
    const row = e.target.closest("[data-cc-day]");
    if (row) {
      const day = dayFor(row.dataset.ccDay);
      openModal({ date: row.dataset.ccDay, kind: day?.closing && !day?.opening ? "closing" : day?.opening && !day?.closing ? "closing" : "opening", pickDay: true });
      return;
    }
    if (e.target.closest("[data-cc-pastday]")) {
      const yesterday = new Date((DATA?.today || new Date().toISOString().slice(0, 10)) + "T12:00:00");
      yesterday.setDate(yesterday.getDate() - 1);
      openModal({ date: yesterday.toISOString().slice(0, 10), kind: "closing", pickDay: true });
    }
  });

  window.addEventListener("rpc-account-panel", (e) => {
    if (e.detail?.panel !== "cashCount") return;
    if (window.RPC_DEVICE_ACCESS?.isHidden?.("accounting")) return;
    render();
    load();
  });
  // Cash moved elsewhere in the app (a cash payment, an expense): keep the expected figure current.
  window.addEventListener("rpc-cash-changed", () => { if ($("cashCountMount") && !$("cashCountMount").closest("[hidden]")) load(); });
})();

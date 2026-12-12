/* ============================================================
   Accounting → Custom orders and Accounting → Staff cash.

   Custom orders: a customer's payment for a custom order is held for that
   order until it's spent on the supplier, refunded, or the order is done.
   Held money can't be spent on anything else, so the Bank account page
   shows it apart from the money that can.

   Staff cash: cash handed to a member of staff. Their receipts are added as
   expenses (they come off Cash on hand); what's left is change to collect
   back. Cash out with staff isn't in the drawer, so the cash count allows
   for it.

   Server: api/intake.js → lib/held-money.js.
   ============================================================ */
(function () {
  "use strict";
  const SCRIPT_URL = "https://pricechecker-cyan.vercel.app/api/intake";
  const LS_PIN = "rpc_intake_pin";
  const EXPENSE_CATEGORIES = ["Parts", "Tools", "Rent", "Utilities", "Marketing", "Other"];

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const toast = (msg, opts) => window.RPC_TOAST?.(msg, opts);
  const pin = () => { try { return localStorage.getItem(LS_PIN) || ""; } catch (_) { return ""; } };
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  function money(value) {
    const n = Number(value || 0);
    return (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  const dayLabel = (iso) => {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(iso)) ? new Date(iso + "T12:00:00") : new Date(iso);
    return isNaN(d) ? "" : d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  };
  const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  // Today means "now" to the server; another day is that day.
  const whenFor = (date) => (!date || date === localDay() ? undefined : date);

  async function api(payload) {
    let res;
    try {
      res = await fetch(SCRIPT_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(Object.assign({ pin: pin() }, payload)),
      });
    } catch (err) {
      throw new Error("No connection to the server — not saved. Check the internet and try again.");
    }
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Rejected");
    return data;
  }

  // ---- Data --------------------------------------------------------------------
  let ORDERS = null;
  let REPAIRS = null; // open repairs, for suggestions and linking an order to one
  let ADVANCES = null;
  const loading = {};

  function load(which) {
    if (loading[which]) return loading[which];
    if (window.RPC_DEVICE_ACCESS?.isHidden?.("accounting")) return Promise.resolve();
    loading[which] = (async () => {
      try {
        if (which === "orders") {
          const [orders, repairs] = await Promise.all([
            api({ action: "listCustomOrders" }),
            api({ action: "listCustomOrderRepairs" }).catch(() => null),
          ]);
          ORDERS = orders;
          if (repairs) REPAIRS = repairs.repairs || [];
        }
        else ADVANCES = await api({ action: "listCashAdvances" });
      } catch (err) {
        if (!/HTTP 403/.test(err.message)) toast(`Couldn't load ${which === "orders" ? "custom orders" : "staff cash"}: ${err.message}`);
      }
      which === "orders" ? renderOrders() : renderAdvances();
    })().finally(() => { loading[which] = null; });
    return loading[which];
  }

  // Cash moved: the Bank account page, the cash count and these lists all follow.
  function changed() {
    if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
    else { load("orders"); load("advances"); }
  }

  const visible = (id) => { const el = $(id); return el && !el.closest("[hidden]"); };
  window.addEventListener("rpc-cash-changed", () => {
    if (visible("customOrdersMount")) load("orders");
    if (visible("staffCashMount")) load("advances");
  });
  window.addEventListener("rpc-account-panel", (e) => {
    if (window.RPC_DEVICE_ACCESS?.isHidden?.("accounting")) return;
    if (e.detail?.panel === "customOrders") { renderOrders(); load("orders"); }
    if (e.detail?.panel === "staffCash") { renderAdvances(); load("advances"); }
  });

  // ---- Shared bits -------------------------------------------------------------
  const figure = (label, value, cls = "") => `<div class="hm-fig ${cls}"><span>${esc(label)}</span><strong>${value}</strong></div>`;
  const tile = (label, value, sub, cls = "") => `<article class="acct-tile ${cls}"><p class="dashboard-eyebrow">${esc(label)}</p><strong>${value}</strong><small>${esc(sub)}</small></article>`;

  // One form dialog for every action here: fields in, values out.
  let formState = null;
  function ensureModal() {
    let el = $("hmModal");
    if (el) return el;
    el = document.createElement("div");
    el.id = "hmModal";
    el.className = "modal-backdrop";
    el.hidden = true;
    el.innerHTML = `
      <div class="modal-panel hm-modal" role="dialog" aria-modal="true" aria-labelledby="hmTitle">
        <div class="modal-header">
          <div><p class="modal-eyebrow" id="hmEyebrow"></p><h3 id="hmTitle"></h3></div>
          <button type="button" class="modal-close" data-hm-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
        </div>
        <form class="modal-body" id="hmForm" autocomplete="off" novalidate>
          <p class="info-banner" id="hmIntro" hidden></p>
          <div class="form-grid" id="hmFields"></div>
          <p class="field-error" id="hmError" hidden></p>
        </form>
        <div class="modal-footer"><div class="form-actions">
          <button type="button" class="ghost-btn" data-hm-close>Cancel</button>
          <button type="submit" form="hmForm" class="primary-btn" id="hmSave">Save</button>
        </div></div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => { if (e.target === el || e.target.closest("[data-hm-close]")) closeForm(); });
    el.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeForm(); } });
    el.querySelector("#hmForm").addEventListener("submit", (e) => { e.preventDefault(); submitForm(); });
    el.addEventListener("change", (e) => { if (e.target.id === "hmF_ticketId") showLinkedRepair(); formState?.onChange?.(readForm()); });
    el.addEventListener("input", (e) => {
      if (e.target.id === "hmRepairSearch") renderRepairResults();
      if (e.target.id === "hmF_ticketId") showLinkedRepair();
    });
    el.addEventListener("click", (e) => {
      const pick = e.target.closest("[data-hm-pick-repair]");
      if (pick) { e.preventDefault(); return linkRepair(pick.dataset.hmPickRepair); }
      if (e.target.closest("[data-hm-unlink-repair]")) { e.preventDefault(); return linkRepair(""); }
    });
    el.addEventListener("keydown", (e) => {
      // Enter in the repair search picks the first match instead of saving the form.
      if (e.key === "Enter" && e.target.id === "hmRepairSearch") {
        e.preventDefault();
        const first = $("hmRepairResults")?.querySelector("[data-hm-pick-repair]");
        if (first) linkRepair(first.dataset.hmPickRepair);
      }
    });
    return el;
  }
  function fieldHtml(f) {
    const id = "hmF_" + f.name;
    const full = f.full ? " form-field-full" : "";
    const opt = f.optional ? ` <span class="field-optional">(optional)</span>` : "";
    if (f.type === "checkbox") {
      return `<div class="form-field form-field-full"><label class="reclaim-toggle" for="${id}"><input id="${id}" name="${f.name}" type="checkbox" ${f.value ? "checked" : ""} />
        <span><strong data-hm-label="${f.name}">${esc(f.label)}</strong>${f.hint ? `<small data-hm-hint="${f.name}">${esc(f.hint)}</small>` : ""}</span></label></div>`;
    }
    let input;
    if (f.type === "repair") {
      // A search over open repairs; the chosen repair # sits in a plain text
      // input (kept visually hidden) so it saves and restores like any field.
      return `<div class="form-field form-field-full hm-repair-field">
        <label class="field-label" for="hmRepairSearch">${esc(f.label)}${opt}</label>
        <input id="${id}" name="${f.name}" class="hm-hidden-input" type="text" tabindex="-1" aria-hidden="true" value="${esc(f.value ?? "")}" />
        <div class="hm-repair-linked" id="hmRepairLinked" hidden></div>
        <div id="hmRepairPicker">
          <input id="hmRepairSearch" class="text-input" type="search" autocomplete="off" placeholder="Search by name, phone, device or repair #" />
          <div class="hm-repair-results" id="hmRepairResults" role="listbox"></div>
        </div>
        ${f.hint ? `<p class="field-hint" data-hm-hint="${f.name}">${esc(f.hint)}</p>` : ""}
      </div>`;
    }
    if (f.type === "select") {
      input = `<span class="select-wrap"><select id="${id}" name="${f.name}" class="text-input select-input">${f.options.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(f.value ?? "") ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></span>`;
    } else if (f.type === "textarea") {
      input = `<textarea id="${id}" name="${f.name}" class="text-input" rows="2" placeholder="${esc(f.placeholder || "")}">${esc(f.value || "")}</textarea>`;
    } else {
      const money = f.type === "money";
      input = `<input id="${id}" name="${f.name}" class="text-input" type="${money ? "number" : f.type || "text"}" ${money ? `min="0.01" step="0.01" inputmode="decimal"` : ""}
        ${f.list ? `list="${id}_list"` : ""} placeholder="${esc(f.placeholder || (money ? "0.00" : ""))}" value="${esc(f.value ?? "")}" ${f.max ? `max="${esc(f.max)}"` : ""} />
        ${f.list ? `<datalist id="${id}_list">${f.list.map((v) => `<option value="${esc(v)}"></option>`).join("")}</datalist>` : ""}`;
    }
    return `<div class="form-field${full}"><label class="field-label" for="${id}">${esc(f.label)}${opt}</label>${input}${f.hint ? `<p class="field-hint" data-hm-hint="${f.name}">${esc(f.hint)}</p>` : ""}</div>`;
  }
  function openForm(state) {
    const el = ensureModal();
    formState = { ...state, requestId: uuid(), busy: false };
    $("hmEyebrow").textContent = state.eyebrow || "";
    $("hmTitle").textContent = state.title;
    $("hmIntro").hidden = !state.intro;
    $("hmIntro").textContent = state.intro || "";
    $("hmFields").innerHTML = state.fields.map(fieldHtml).join("");
    $("hmSave").textContent = state.submit || "Save";
    $("hmSave").disabled = false;
    $("hmError").hidden = true;
    el.hidden = false;
    if ($("hmF_ticketId")) { showLinkedRepair(); renderRepairResults(); }
    formState.onChange?.(readForm());
    setTimeout(() => {
      if (state.focus && $(state.focus)) return $(state.focus).focus();
      el.querySelector("input:not([type=checkbox]):not(.hm-hidden-input):not([type=search]),select,textarea")?.focus();
    }, 30);
  }
  function closeForm() { const el = $("hmModal"); if (el) el.hidden = true; formState = null; }
  function readForm() {
    const out = {};
    for (const f of formState?.fields || []) {
      const el = $("hmF_" + f.name);
      if (!el) continue;
      if (f.type === "repair") { out[f.name] = el.value.trim(); continue; }
      out[f.name] = f.type === "checkbox" ? el.checked : el.value.trim();
    }
    return out;
  }
  async function submitForm() {
    if (!formState || formState.busy) return;
    const values = readForm();
    formState.busy = true;
    $("hmSave").disabled = true;
    $("hmError").hidden = true;
    const state = formState;
    try {
      await state.onSubmit(values, state.requestId);
      closeForm();
      if (state.done) toast(state.done, { tone: "success" });
      changed();
    } catch (err) {
      if (formState !== state) return;
      $("hmError").textContent = err.message;
      $("hmError").hidden = false;
      state.busy = false;
      $("hmSave").disabled = false;
    }
  }
  const setHint = (name, text) => { const el = document.querySelector(`[data-hm-hint="${name}"]`); if (el) el.textContent = text; };

  async function act(payload, done) {
    try {
      await api(payload);
      if (done) toast(done, { tone: "success" });
      changed();
    } catch (err) { toast(err.message); }
  }

  // "Drawer (counted Fri closing)" or "Cash on hand", for the spendable figure.
  function drawerLabel(m) {
    const c = m.drawer?.count;
    if (!c) return "Cash on hand";
    const when = c.date === localDay() ? "today" : dayLabel(c.date);
    return `Drawer (counted ${when}${c.kind === "opening" ? " at opening" : " at close"})`;
  }
  window.RPC_DRAWER_LABEL = drawerLabel;

  // ---- Repairs: suggestions and linking ---------------------------------------
  const repairById = (id) => (REPAIRS || []).find((r) => r.id === id);
  const repairTitle = (r) => [r.customer, r.device].filter(Boolean).join(" — ") || "Repair";
  const repairItem = (r) => [r.device, r.repair].filter(Boolean).join(" — ");
  const repairLink = (id) => `<button type="button" class="hm-link" data-open-repair="${esc(id)}">Repair #${esc(id)}</button>`;
  const digits = (s) => String(s || "").replace(/\D/g, "");

  function repairMatches(query) {
    const list = REPAIRS || [];
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return list.filter((r) => r.suggested).slice(0, 6);
    return list.filter((r) => {
      const hay = `${r.id} ${r.customer} ${r.device} ${r.repair} ${r.status} ${r.phone} ${digits(r.phone)}`.toLowerCase();
      return words.every((w) => hay.includes(w.replace(/^#/, "")) || (digits(w).length >= 3 && digits(r.phone).includes(digits(w))));
    }).slice(0, 8);
  }

  function repairOption(r) {
    return `<button type="button" class="hm-repair-option" role="option" data-hm-pick-repair="${esc(r.id)}">
      <strong>${esc(repairTitle(r))}</strong>
      <small>#${esc(r.id)}${r.repair ? ` · ${esc(r.repair)}` : ""} · ${esc(r.status)}${r.paid ? ` · ${money(r.paid)} paid` : ""}${r.hasOrder ? " · has a custom order" : ""}</small>
    </button>`;
  }

  function renderRepairResults() {
    const box = $("hmRepairResults");
    if (!box) return;
    const query = ($("hmRepairSearch")?.value || "").trim();
    if (!REPAIRS) { box.innerHTML = `<p class="cc-fine">Loading repairs…</p>`; return; }
    const found = repairMatches(query);
    const id = query.replace(/^#/, "").toUpperCase();
    const typedId = /^[A-Z0-9-]{4,}$/.test(id) && !found.some((r) => r.id === id);
    box.innerHTML = (query ? "" : found.length ? `<p class="hm-repair-results-head">Waiting on parts</p>` : "")
      + found.map(repairOption).join("")
      + (typedId ? `<button type="button" class="hm-repair-option" data-hm-pick-repair="${esc(id)}"><strong>Use repair #${esc(id)}</strong><small>Not in the open repairs list</small></button>` : "")
      + (query && !found.length && !typedId ? `<p class="cc-fine">No open repair matches — fill the customer in below instead.</p>` : "");
  }

  function showLinkedRepair() {
    const id = ($("hmF_ticketId")?.value || "").trim();
    const linked = $("hmRepairLinked");
    if (!linked) return;
    const r = id ? repairById(id) : null;
    linked.hidden = !id;
    $("hmRepairPicker").hidden = !!id;
    linked.innerHTML = id ? `<div><strong>${esc(r ? repairTitle(r) : `Repair #${id}`)}</strong>
        <small>#${esc(id)}${r?.repair ? ` · ${esc(r.repair)}` : ""}${r ? ` · ${esc(r.status)}` : ""}${r?.paid ? ` · ${money(r.paid)} paid on the repair` : ""}</small></div>
      <button type="button" class="ghost-btn" data-hm-unlink-repair>Change</button>` : "";
  }

  // Linking a repair fills in what the form already knows about it. Fields the
  // previous link filled (or left empty) follow; anything typed by hand stays.
  function linkRepair(id) {
    const input = $("hmF_ticketId");
    if (!input || !formState) return;
    input.value = id;
    const r = id ? repairById(id) : null;
    const auto = formState.auto || {};
    const next = r ? { customer: r.customer, item: repairItem(r), amount: r.paid > 0 ? String(r.paid) : "" } : {};
    for (const name of ["customer", "item", "amount"]) {
      const el = $("hmF_" + name);
      if (!el) continue;
      if (!el.value.trim() || el.value.trim() === (auto[name] || "")) el.value = next[name] || "";
    }
    formState.auto = next;
    if (!id && $("hmRepairSearch")) $("hmRepairSearch").value = "";
    showLinkedRepair();
    renderRepairResults();
    input.dispatchEvent(new Event("input", { bubbles: true })); // keeps the saved draft current
    formState.onChange?.(readForm());
    if (!id) setTimeout(() => $("hmRepairSearch")?.focus(), 0);
    else if (!$("hmF_amount")?.value) setTimeout(() => $("hmF_amount")?.focus(), 0);
  }

  const SUGGEST_SHOWN = 5;
  function suggestionRow(r) {
    return `<article class="ops-row hm-suggestion" data-suggest="${esc(r.id)}">
      <div class="hm-card-main">
        <strong>${esc(repairTitle(r))}</strong>
        <p>${repairLink(r.id)}${r.repair ? ` · ${esc(r.repair)}` : ""}${r.paid ? ` · ${money(r.paid)} paid` : ""}</p>
        <div class="ops-row-actions">
          <button type="button" data-suggest-act="hold">Hold money for this</button>
          <button type="button" data-suggest-act="dismiss">Not a custom order</button>
        </div>
      </div>
      <span class="acct-pill">${esc(r.status)}</span>
    </article>`;
  }
  // Custom orders and the repairs suggested for one are two tabs, so the
  // orders themselves aren't pushed below a long list of suggestions.
  let orderTab = "orders";
  const suggestedRepairs = () => (REPAIRS || []).filter((r) => r.suggested);
  function renderSuggestions() {
    const list = suggestedRepairs();
    if (!REPAIRS) return `<p class="cc-fine">Loading repairs…</p>`;
    if (!list.length) return `<p class="ops-empty">No repairs to suggest right now. Repairs that are Received, Part to be Ordered or Part Ordered show here until they have a custom order.</p>`;
    const first = list.slice(0, SUGGEST_SHOWN);
    const rest = list.slice(SUGGEST_SHOWN);
    return `<section class="acct-section hm-suggestions">
      <p class="cc-fine">Repairs that are Received, Part to be Ordered or Part Ordered with no custom order yet.</p>
      <div class="hm-list">${first.map(suggestionRow).join("")}</div>
      ${rest.length ? `<details class="hm-closed"><summary>Show ${rest.length} more</summary><div class="hm-list">${rest.map(suggestionRow).join("")}</div></details>` : ""}
    </section>`;
  }

  async function suggestionAction(id, what) {
    const r = repairById(id);
    if (!r) return;
    if (what === "hold") return newOrder(r);
    if (what === "dismiss") {
      r.suggested = false;
      renderOrders();
      try {
        await api({ action: "dismissCustomOrderSuggestion", ticketId: id });
        toast(`Repair #${id} won't be suggested again.`, { tone: "success" });
      } catch (err) {
        r.suggested = true;
        renderOrders();
        toast(err.message);
      }
    }
  }

  // ---- Custom orders -------------------------------------------------------------
  const orderById = (id) => ORDERS?.orders.find((o) => o.id === id);
  const via = (type) => (type === "bank" ? "bank transfer" : "cash");

  function entryRow(o, e, what) {
    const removable = o.status === "held" && e.kind !== "expense";
    const label = what === "refund" ? `Refunded${e.notes ? ` — ${e.notes}` : ""}` : `${e.vendor || "Supplier"}${e.kind === "expense" ? " (in Expenses)" : ""}`;
    return `<li>${esc(dayLabel(e.date))} · ${esc(label)} <span>${money(e.amount)}</span>
      ${removable ? `<button type="button" class="hm-link" data-order-act="removeEntry" data-entry="${esc(e.id)}">Remove</button>` : ""}</li>`;
  }

  function orderCard(o) {
    const open = o.status === "held";
    const entries = [...o.payments.map((e) => entryRow(o, e, "pay")), ...o.refunds.map((e) => entryRow(o, e, "refund"))];
    return `<article class="ops-row hm-card${open ? "" : " is-complete"}" data-order="${esc(o.id)}">
      <div class="hm-card-main">
        <strong>${esc(o.customer)} — ${esc(o.item)}</strong>
        <p>Collected ${money(o.amount)} · ${esc(dayLabel(o.receivedAt))}${o.ticketId ? ` · ${repairLink(o.ticketId)}` : ""}</p>
        ${o.notes ? `<small>${esc(o.notes)}</small>` : ""}
        <div class="hm-figs">
          ${figure("Collected", money(o.amount))}
          ${figure("Paid to supplier", money(o.spent))}
          ${o.refunded ? figure("Refunded", money(o.refunded)) : ""}
          ${open ? figure("Set aside — don't spend", money(o.held), "is-held") : figure("Freed when closed", money(o.released), "is-free")}
        </div>
        ${entries.length ? `<ul class="hm-sublist">${entries.join("")}</ul>` : ""}
        <div class="ops-row-actions">
          ${open ? `<button type="button" data-order-act="pay">Pay supplier</button>
            <button type="button" data-order-act="refund" ${o.held > 0 ? "" : "disabled"}>Refund</button>
            <button type="button" data-order-act="close">Order done</button>`
          : `<button type="button" data-order-act="reopen">Reopen</button>`}
          <button type="button" data-order-act="edit">Edit</button>
          <button type="button" class="danger-text" data-order-act="delete">Delete</button>
        </div>
      </div>
      <span class="acct-pill ${open ? "hm-pill-held" : "hm-pill-closed"}">${open ? "Set aside" : "Closed"}</span>
    </article>`;
  }

  function renderOrders() {
    const mount = $("customOrdersMount");
    if (!mount) return;
    const t = ORDERS?.totals || { open: 0, allocated: 0, collected: 0, spent: 0, refunded: 0 };
    const m = ORDERS?.money;
    const orders = ORDERS?.orders || [];
    const open = orders.filter((o) => o.status === "held");
    const closed = orders.filter((o) => o.status !== "held");
    const moneyLine = m ? `${drawerLabel(m)} ${money(m.inDrawer)} + bank ${money(m.bank)} − ${money(m.allocated)} set aside` : "";
    mount.innerHTML = `
      <div class="leads-heading-row">
        <div><p class="dashboard-eyebrow">Custom orders</p><h2>Money set aside for custom orders</h2></div>
        <button type="button" class="primary-btn" data-order-new><svg class="icon"><use href="#i-plus"></use></svg>New custom order</button>
      </div>
      <p class="cc-intro">Record what a customer pays toward a custom order. It's set aside for that order until it's paid to the supplier, refunded, or the order is done. This page only tracks it — it doesn't add anything to Cash on hand or the bank.</p>
      <div class="acct-tiles">
        ${tile("Set aside for orders", money(t.allocated), t.open ? `Collected ${money(t.collected)}, ${money(t.spent)} paid to suppliers${t.refunded ? `, ${money(t.refunded)} refunded` : ""}` : "Nothing set aside", "hm-tile-held")}
        ${tile("Open orders", String(t.open), t.open === 1 ? "1 order waiting" : `${t.open} orders waiting`)}
        ${m ? tile("You can actually spend", money(m.canSpend), moneyLine, m.canSpend < 0 ? "hm-tile-owed" : "hm-tile-free") : ""}
      </div>
      ${m && m.source !== "count" ? `<p class="cc-fine hm-count-nudge">This uses the Cash on hand records. <button type="button" class="hm-link" data-go-panel="cashCount">Count the drawer</button> and it will go by the cash actually there.</p>` : ""}
      ${m && m.canSpend < 0 ? `<p class="field-error">The money on record is ${money(-m.canSpend)} short of what's set aside for orders.</p>` : ""}
      <div class="filter-chips hm-tabs" role="tablist" aria-label="Custom orders">
        <button type="button" class="chip${orderTab === "orders" ? " active" : ""}" role="tab" aria-selected="${orderTab === "orders"}" data-order-tab="orders">Custom orders <span class="chip-count">${open.length}</span></button>
        <button type="button" class="chip${orderTab === "suggested" ? " active" : ""}" role="tab" aria-selected="${orderTab === "suggested"}" data-order-tab="suggested">Suggested from repairs <span class="chip-count">${REPAIRS ? suggestedRepairs().length : "…"}</span></button>
      </div>
      ${orderTab === "suggested" ? renderSuggestions() : `<section class="acct-section">
        ${!ORDERS ? `<p class="cc-fine">Loading custom orders…</p>`
          : open.length ? `<div class="hm-list">${open.map(orderCard).join("")}</div>`
          : `<p class="ops-empty">No custom orders open right now.${suggestedRepairs().length ? ` <button type="button" class="hm-link" data-order-tab="suggested">See ${suggestedRepairs().length} suggested from repairs</button>` : ""}</p>`}
        ${closed.length ? `<details class="hm-closed"><summary>Closed orders (${closed.length})</summary><div class="hm-list">${closed.map(orderCard).join("")}</div></details>` : ""}
      </section>`}`;
  }

  function orderFields(o) {
    return [
      { name: "ticketId", label: "Repair it's for", type: "repair", value: o?.ticketId, optional: true,
        hint: o ? "" : "Pick the repair and the customer's details fill in — or leave it and type them below." },
      { name: "customer", label: "Customer", value: o?.customer, full: true },
      { name: "item", label: "What's being ordered", value: o?.item, placeholder: "e.g. MacBook Air A2337 screen", full: true },
      { name: "amount", label: "Amount to set aside (TTD)", type: "money", value: o?.amount, hint: o ? "" : "What the customer paid toward the order." },
      { name: "receivedAt", label: "Collected on", type: "date", value: o ? o.receivedAt.slice(0, 10) : localDay(), max: localDay() },
      { name: "notes", label: "Notes", type: "textarea", optional: true, full: true, value: o?.notes },
    ];
  }

  function newOrder(repair) {
    openForm({
      eyebrow: "Custom orders", title: "New custom order", submit: "Hold this money",
      fields: orderFields(null),
      focus: repair ? (repair.paid > 0 ? "hmF_item" : "hmF_amount") : "hmRepairSearch",
      onSubmit: (v, requestId) => api({ action: "addCustomOrder", requestId, ...v, receivedAt: whenFor(v.receivedAt) }),
      done: "Custom order saved — its money is set aside.",
    });
    if (repair) linkRepair(repair.id);
  }

  function orderAction(id, what, btn) {
    const o = orderById(id);
    if (!o) return;
    const name = `${o.customer} — ${o.item}`;
    if (what === "removeEntry") {
      const entryId = btn?.dataset.entry;
      const entry = [...o.payments, ...o.refunds].find((e) => e.id === entryId);
      if (entry && confirm(`Remove this ${money(entry.amount)} ${o.refunds.includes(entry) ? "refund" : "supplier payment"} from the order?`)) {
        act({ action: "removeCustomOrderEntry", id, entryId }, "Removed.");
      }
      return;
    }
    if (what === "edit") {
      return openForm({
        eyebrow: "Custom orders", title: "Edit custom order",
        intro: o.recordedPayment ? `This older order also added its payment to ${o.accountType === "bank" ? "the bank" : "Cash on hand"}; that record changes with it.` : "",
        fields: orderFields(o),
        onSubmit: (v) => api({ action: "updateCustomOrder", id, ...v, receivedAt: v.receivedAt === o.receivedAt.slice(0, 10) ? undefined : (whenFor(v.receivedAt) || new Date().toISOString()) }),
        done: "Custom order updated.",
      });
    }
    if (what === "pay") {
      return openForm({
        eyebrow: name, title: "Pay the supplier", submit: "Record payment",
        intro: `Comes out of the ${money(o.held)} set aside for this order.`,
        fields: [
          { name: "vendor", label: "Supplier", full: true },
          { name: "amount", label: "Amount paid (TTD)", type: "money", value: o.held || "" },
          { name: "date", label: "Paid on", type: "date", value: localDay(), max: localDay() },
          { name: "recordAs", label: "Also log it under Expenses?", type: "select", value: "", full: true, options: [
            ["", "No — just track it on this order"],
            ["cash", "Yes — paid from Cash on hand"],
            ["bank", "Yes — paid from the bank"],
          ], hint: "Logging it also takes it off Cash on hand or the bank balance." },
          { name: "notes", label: "Notes", type: "textarea", optional: true, full: true, placeholder: "e.g. order or invoice number" },
        ],
        onSubmit: (v, requestId) => api({ action: "payCustomOrderSupplier", id, requestId, ...v, date: whenFor(v.date) }),
        done: "Supplier payment recorded.",
      });
    }
    if (what === "refund") {
      return openForm({
        eyebrow: name, title: "Refund the customer", submit: "Record refund",
        intro: `${money(o.held)} is still set aside for this order. The refund comes off that.`,
        fields: [
          { name: "amount", label: "Refund (TTD)", type: "money", value: o.held },
          { name: "date", label: "Refunded on", type: "date", value: localDay(), max: localDay() },
          { name: "notes", label: "Reason", type: "textarea", optional: true, full: true },
        ],
        onSubmit: (v, requestId) => api({ action: "refundCustomOrder", id, requestId, ...v, date: whenFor(v.date) }),
        done: "Refund recorded.",
      });
    }
    if (what === "close") {
      const msg = o.held > 0
        ? `Mark this order done?\n\n${money(o.held)} hasn't been paid out or refunded. It stops being set aside and becomes money you can spend.`
        : "Mark this order done?";
      if (confirm(msg)) act({ action: "closeCustomOrder", id }, "Order closed.");
      return;
    }
    if (what === "reopen") return act({ action: "reopenCustomOrder", id }, "Order reopened — its money is set aside again.");
    if (what === "delete") {
      const msg = `Delete the custom order for ${o.customer}?` + (o.recordedPayment ? `\n\nThis also takes the ${money(o.amount)} payment it added back off ${o.accountType === "bank" ? "the bank balance" : "Cash on hand"}.` : "")
        + (o.expenses.length ? "\n\nSupplier payments logged under Expenses stay there." : "");
      if (confirm(msg)) act({ action: "deleteCustomOrder", id }, "Custom order deleted.");
    }
  }

  // ---- Staff cash ----------------------------------------------------------------
  const advanceById = (id) => ADVANCES?.advances.find((a) => a.id === id);

  function advanceCard(a) {
    const open = a.status === "open";
    const owed = a.outstanding < 0;
    return `<article class="ops-row hm-card${open ? "" : " is-complete"}" data-advance="${esc(a.id)}">
      <div class="hm-card-main">
        <strong>${esc(a.person)}${a.purpose ? ` — ${esc(a.purpose)}` : ""}</strong>
        <p>Given ${money(a.amount)} · ${esc(dayLabel(a.givenAt))}</p>
        ${a.notes ? `<small>${esc(a.notes)}</small>` : ""}
        <div class="hm-figs">
          ${figure("Given", money(a.amount))}
          ${figure("Spent (receipts)", money(a.spent))}
          ${figure("Change back", money(a.returned))}
          ${owed ? figure("Owed to them", money(-a.outstanding), "is-owed") : figure(open ? "Change to collect" : "Settled", money(a.outstanding), open ? "is-held" : "is-free")}
        </div>
        ${a.expenses.length || a.returns.length ? `<ul class="hm-sublist">
          ${a.expenses.map((e) => `<li>${esc(dayLabel(e.date))} · ${esc(e.vendor || e.category || "Receipt")} <span>${money(e.amount)}</span>
            <button type="button" class="hm-link" data-advance-act="unlink" data-expense="${esc(e.id)}" title="Take this receipt off (the expense stays under Expenses)">Remove</button></li>`).join("")}
          ${a.returns.filter((r) => !r.voidedAt).map((r) => `<li>${esc(dayLabel(r.at))} · ${r.amount < 0 ? "Paid back to them" : "Change returned"}${r.notes ? ` (${esc(r.notes)})` : ""} <span>${money(Math.abs(r.amount))}</span>
            <button type="button" class="hm-link" data-advance-act="undoReturn" data-return="${esc(r.id)}">Undo</button></li>`).join("")}
        </ul>` : ""}
        <div class="ops-row-actions">
          <button type="button" data-advance-act="receipt">Add receipt</button>
          <button type="button" data-advance-act="pick">Pick from Expenses</button>
          ${owed ? `<button type="button" data-advance-act="payBack">Pay them back</button>`
            : open ? `<button type="button" data-advance-act="return">Change returned</button><button type="button" data-advance-act="writeOff">Won't come back</button>` : ""}
          <button type="button" data-advance-act="edit">Edit</button>
          <button type="button" class="danger-text" data-advance-act="delete">Delete</button>
        </div>
      </div>
      <span class="acct-pill ${open ? (owed ? "hm-pill-owed" : "hm-pill-held") : "hm-pill-closed"}">${open ? (owed ? "Owed" : "To collect") : "Settled"}</span>
    </article>`;
  }

  function renderAdvances() {
    const mount = $("staffCashMount");
    if (!mount) return;
    const t = ADVANCES?.totals || { open: 0, toCollect: 0, owedToStaff: 0 };
    const all = ADVANCES?.advances || [];
    const open = all.filter((a) => a.status === "open");
    const settled = all.filter((a) => a.status !== "open");
    mount.innerHTML = `
      <div class="leads-heading-row">
        <div><p class="dashboard-eyebrow">Staff cash</p><h2>Cash given to staff</h2></div>
        <button type="button" class="primary-btn" data-advance-new><svg class="icon"><use href="#i-plus"></use></svg>Give cash</button>
      </div>
      <p class="cc-intro">Record cash you hand to staff, e.g. to buy parts. Add their receipts as they spend it; what's left is change to collect back. Cash out with staff isn't in the drawer, so the cash count allows for it.</p>
      <div class="acct-tiles">
        ${tile("Change to collect", money(t.toCollect), t.open ? `${t.open} open` : "Nothing out with staff", "hm-tile-held")}
        ${t.owedToStaff ? tile("Owed to staff", money(t.owedToStaff), "They spent more than they were given", "hm-tile-owed") : ""}
      </div>
      <section class="acct-section">
        ${!ADVANCES ? `<p class="cc-fine">Loading staff cash…</p>`
          : open.length ? `<div class="hm-list">${open.map(advanceCard).join("")}</div>`
          : `<p class="ops-empty">No cash out with staff right now.</p>`}
        ${settled.length ? `<details class="hm-closed"><summary>Settled — last 60 days (${settled.length})</summary><div class="hm-list">${settled.map(advanceCard).join("")}</div></details>` : ""}
      </section>`;
  }

  function advanceFields(a) {
    return [
      { name: "person", label: "Given to", value: a?.person, list: ADVANCES?.people || [], placeholder: "Who has the cash" },
      { name: "amount", label: "Cash given (TTD)", type: "money", value: a?.amount },
      { name: "purpose", label: "What for", value: a?.purpose, full: true, optional: true, placeholder: "e.g. buy screens at Cell Parts" },
      { name: "givenAt", label: "Given on", type: "date", value: a ? a.givenAt.slice(0, 10) : localDay(), max: localDay() },
      { name: "notes", label: "Notes", type: "textarea", optional: true, full: true, value: a?.notes },
    ];
  }

  function newAdvance() {
    openForm({
      eyebrow: "Staff cash", title: "Give cash to staff", submit: "Save",
      intro: "Nothing comes off Cash on hand yet — it's still the shop's money. Their receipts will, when you add them.",
      fields: advanceFields(null),
      onSubmit: (v, requestId) => api({ action: "addCashAdvance", requestId, ...v, givenAt: whenFor(v.givenAt) }),
      done: "Saved — change to collect.",
    });
  }

  async function advanceAction(id, what, el) {
    const a = advanceById(id);
    if (!a) return;
    const name = `${a.person}${a.purpose ? ` — ${a.purpose}` : ""}`;
    if (what === "edit") {
      return openForm({
        eyebrow: "Staff cash", title: "Edit cash given", fields: advanceFields(a),
        onSubmit: (v) => api({ action: "updateCashAdvance", id, ...v, givenAt: v.givenAt === a.givenAt.slice(0, 10) ? undefined : (whenFor(v.givenAt) || new Date().toISOString()) }),
        done: "Updated.",
      });
    }
    if (what === "receipt") {
      return openForm({
        eyebrow: name, title: "Add a receipt", submit: "Add receipt",
        intro: "Recorded as an expense paid from Cash on hand. Already entered it under Expenses? Use Pick from Expenses instead, so it isn't counted twice.",
        fields: [
          { name: "vendor", label: "Where it was spent", full: true, placeholder: "Shop or supplier" },
          { name: "amount", label: "Amount (TTD)", type: "money", value: a.outstanding > 0 ? a.outstanding : "" },
          { name: "category", label: "Category", type: "select", value: "Parts", options: EXPENSE_CATEGORIES.map((c) => [c, c]) },
          { name: "date", label: "Date", type: "date", value: localDay(), max: localDay() },
          { name: "repairId", label: "Repair #", optional: true },
          { name: "notes", label: "Notes", type: "textarea", optional: true, full: true },
        ],
        onSubmit: (v, requestId) => api({ action: "addAdvanceReceipt", id, requestId, ...v, date: whenFor(v.date) }),
        done: "Receipt added.",
      });
    }
    if (what === "pick") {
      let expenses = [];
      try { expenses = (await api({ action: "listUnlinkedCashExpenses" })).expenses || []; } catch (err) { return toast(err.message); }
      if (!expenses.length) return toast("No expenses from the last 45 days to pick. Use Add receipt instead.");
      return openForm({
        eyebrow: name, title: "Pick a receipt from Expenses", submit: "Add receipt",
        intro: "For a receipt already entered under Expenses: it counts toward this cash without being taken off Cash on hand again.",
        fields: [{ name: "expenseId", label: "Expense", type: "select", full: true, value: "",
          options: [["", "Choose an expense…"], ...expenses.map((e) => [e.id, `${dayLabel(e.date)} · ${e.vendor || e.category} — ${money(e.amount)}`])] }],
        onSubmit: (v) => { if (!v.expenseId) throw new Error("Choose an expense."); return api({ action: "addAdvanceReceipt", id, expenseId: v.expenseId }); },
        done: "Receipt added.",
      });
    }
    if (what === "return" || what === "payBack") {
      const back = what === "payBack";
      return openForm({
        eyebrow: name, title: back ? `Pay ${a.person} back` : "Change returned", submit: "Save",
        intro: back ? `${a.person} spent ${money(-a.outstanding)} more than they were given. Paying it back takes it from the drawer.` : `${money(a.outstanding)} is still to collect.`,
        fields: [
          { name: "amount", label: back ? "Paid back (TTD)" : "Change returned (TTD)", type: "money", value: Math.abs(a.outstanding) },
          { name: "date", label: "Date", type: "date", value: localDay(), max: localDay() },
          { name: "notes", label: "Notes", optional: true, full: true },
        ],
        onSubmit: (v, requestId) => api({ action: "addAdvanceReturn", id, returnId: requestId, direction: back ? "toStaff" : "", ...v, date: whenFor(v.date) }),
        done: back ? "Paid back." : "Change recorded.",
      });
    }
    if (what === "writeOff") {
      if (confirm(`The ${money(a.outstanding)} change from ${a.person} won't come back?\n\nIt's recorded as an expense, so Cash on hand matches the drawer again.`)) {
        act({ action: "writeOffAdvance", id, requestId: uuid() }, "Recorded as an expense.");
      }
      return;
    }
    if (what === "unlink") {
      if (confirm("Take this receipt off? The expense stays under Expenses.")) act({ action: "unlinkAdvanceReceipt", id, expenseId: el.dataset.expense }, "Receipt taken off.");
      return;
    }
    if (what === "undoReturn") return act({ action: "undoAdvanceReturn", id, returnId: el.dataset.return }, "Undone.");
    if (what === "delete") {
      if (confirm(`Delete this record of cash given to ${a.person}?` + (a.expenses.length ? "\n\nIts receipts stay under Expenses." : ""))) act({ action: "deleteCashAdvance", id }, "Deleted.");
    }
  }

  // ---- Wiring --------------------------------------------------------------------
  // The Bank account page's "Held for custom orders" and "Change to collect" tiles.
  const goPanel = (el) => { if (el && typeof window.RPC_ACCOUNT_PANEL === "function") window.RPC_ACCOUNT_PANEL(el.dataset.goPanel); };
  document.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.closest?.("[data-go-panel]")) { e.preventDefault(); goPanel(e.target.closest("[data-go-panel]")); }
  });
  document.addEventListener("click", (e) => {
    const go = e.target.closest("[data-go-panel]");
    if (go) return goPanel(go);
    if (e.target.closest("[data-order-new]")) return newOrder();
    const tabBtn = e.target.closest("[data-order-tab]");
    if (tabBtn) { orderTab = tabBtn.dataset.orderTab; renderOrders(); $("customOrdersMount")?.querySelector(`[data-order-tab="${orderTab}"].chip`)?.focus(); return; }
    const openRepair = e.target.closest("[data-open-repair]");
    if (openRepair) return window.RPC_OPEN_TICKET_BY_ID?.(openRepair.dataset.openRepair);
    const suggestBtn = e.target.closest("[data-suggest-act]");
    if (suggestBtn) return suggestionAction(suggestBtn.closest("[data-suggest]")?.dataset.suggest, suggestBtn.dataset.suggestAct);
    if (e.target.closest("[data-advance-new]")) return newAdvance();
    const orderBtn = e.target.closest("[data-order-act]");
    if (orderBtn) return orderAction(orderBtn.closest("[data-order]")?.dataset.order, orderBtn.dataset.orderAct, orderBtn);
    const advanceBtn = e.target.closest("[data-advance-act]");
    if (advanceBtn) return advanceAction(advanceBtn.closest("[data-advance]")?.dataset.advance, advanceBtn.dataset.advanceAct, advanceBtn);
  });
})();

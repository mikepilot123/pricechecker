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
  let ADVANCES = null;
  const loading = {};

  function load(which) {
    if (loading[which]) return loading[which];
    if (window.RPC_DEVICE_ACCESS?.isHidden?.("accounting")) return Promise.resolve();
    loading[which] = (async () => {
      try {
        if (which === "orders") ORDERS = await api({ action: "listCustomOrders" });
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
    el.addEventListener("change", () => formState?.onChange?.(readForm()));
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
    formState.onChange?.(readForm());
    setTimeout(() => el.querySelector("input:not([type=checkbox]),select,textarea")?.focus(), 30);
  }
  function closeForm() { const el = $("hmModal"); if (el) el.hidden = true; formState = null; }
  function readForm() {
    const out = {};
    for (const f of formState?.fields || []) {
      const el = $("hmF_" + f.name);
      if (!el) continue;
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
  const setLabel = (name, text) => { const el = document.querySelector(`[data-hm-label="${name}"]`); if (el) el.textContent = text; };

  async function act(payload, done) {
    try {
      await api(payload);
      if (done) toast(done, { tone: "success" });
      changed();
    } catch (err) { toast(err.message); }
  }

  // ---- Custom orders -------------------------------------------------------------
  const orderById = (id) => ORDERS?.orders.find((o) => o.id === id);
  const via = (type) => (type === "bank" ? "bank transfer" : "cash");

  function orderCard(o) {
    const open = o.status === "held";
    return `<article class="ops-row hm-card${open ? "" : " is-complete"}" data-order="${esc(o.id)}">
      <div class="hm-card-main">
        <strong>${esc(o.customer)} — ${esc(o.item)}</strong>
        <p>Paid ${money(o.amount)} by ${via(o.accountType)} · ${esc(dayLabel(o.receivedAt))}${o.ticketId ? ` · Repair #${esc(o.ticketId)}` : ""}${o.recordedPayment ? "" : " · payment taken on the repair"}</p>
        ${o.notes ? `<small>${esc(o.notes)}</small>` : ""}
        <div class="hm-figs">
          ${figure("Paid", money(o.amount))}
          ${figure("Spent on supplier", money(o.spent))}
          ${o.refunded ? figure("Refunded", money(o.refunded)) : ""}
          ${open ? figure("Held — can't spend", money(o.held), "is-held") : figure("Freed when closed", money(o.released), "is-free")}
        </div>
        ${o.expenses.length ? `<ul class="hm-sublist">${o.expenses.map((e) => `<li>${esc(dayLabel(e.date))} · ${esc(e.vendor || "Supplier")} <span>${money(e.amount)}</span></li>`).join("")}</ul>` : ""}
        <div class="ops-row-actions">
          ${open ? `<button type="button" data-order-act="pay">Pay supplier</button>
            <button type="button" data-order-act="refund" ${o.held > 0 ? "" : "disabled"}>Refund</button>
            <button type="button" data-order-act="close">Order done</button>`
          : `<button type="button" data-order-act="reopen">Reopen</button>`}
          <button type="button" data-order-act="edit">Edit</button>
          <button type="button" class="danger-text" data-order-act="delete">Delete</button>
        </div>
      </div>
      <span class="acct-pill ${open ? "hm-pill-held" : "hm-pill-closed"}">${open ? "Held" : "Closed"}</span>
    </article>`;
  }

  function renderOrders() {
    const mount = $("customOrdersMount");
    if (!mount) return;
    const t = ORDERS?.totals || { open: 0, heldCash: 0, heldBank: 0 };
    const orders = ORDERS?.orders || [];
    const open = orders.filter((o) => o.status === "held");
    const closed = orders.filter((o) => o.status !== "held");
    mount.innerHTML = `
      <div class="leads-heading-row">
        <div><p class="dashboard-eyebrow">Custom orders</p><h2>Money held for custom orders</h2></div>
        <button type="button" class="primary-btn" data-order-new><svg class="icon"><use href="#i-plus"></use></svg>New custom order</button>
      </div>
      <p class="cc-intro">When a customer pays up front for a custom order, record it here. That money is held for the order and can't be spent on anything else until it's paid to the supplier, refunded, or the order is done.</p>
      <div class="acct-tiles">
        ${tile("Held in cash", money(t.heldCash), "Part of Cash on hand — don't spend", "hm-tile-held")}
        ${tile("Held in the bank", money(t.heldBank), "Part of the bank balance — don't spend", "hm-tile-held")}
        ${tile("Open orders", String(t.open), t.open === 1 ? "1 order waiting" : `${t.open} orders waiting`)}
      </div>
      <section class="acct-section">
        ${!ORDERS ? `<p class="cc-fine">Loading custom orders…</p>`
          : open.length ? `<div class="hm-list">${open.map(orderCard).join("")}</div>`
          : `<p class="ops-empty">No custom orders holding money right now.</p>`}
        ${closed.length ? `<details class="hm-closed"><summary>Closed orders (${closed.length})</summary><div class="hm-list">${closed.map(orderCard).join("")}</div></details>` : ""}
      </section>`;
  }

  function orderFields(o) {
    return [
      { name: "customer", label: "Customer", value: o?.customer, full: true },
      { name: "item", label: "What's being ordered", value: o?.item, placeholder: "e.g. MacBook Air A2337 screen", full: true },
      { name: "amount", label: "Amount the customer paid (TTD)", type: "money", value: o?.amount },
      { name: "accountType", label: "Paid by", type: "select", value: o?.accountType || "cash", options: [["cash", "Cash"], ["bank", "Bank transfer"]] },
      { name: "receivedAt", label: "Paid on", type: "date", value: o ? o.receivedAt.slice(0, 10) : localDay(), max: localDay() },
      { name: "ticketId", label: "Repair #", value: o?.ticketId, optional: true, placeholder: "Link the repair it's for" },
      ...(o ? [] : [{ name: "recordPayment", label: "Add this payment to Cash on hand now", type: "checkbox", value: true,
        hint: "Untick it if you already took this payment on the repair, so it isn't counted twice." }]),
      { name: "notes", label: "Notes", type: "textarea", optional: true, full: true, value: o?.notes },
    ];
  }

  function newOrder() {
    openForm({
      eyebrow: "Custom orders", title: "New custom order", submit: "Hold this money",
      fields: orderFields(null),
      onChange: (v) => setLabel("recordPayment", v.accountType === "bank" ? "Add this payment to the bank balance now" : "Add this payment to Cash on hand now"),
      onSubmit: (v, requestId) => api({ action: "addCustomOrder", requestId, ...v, receivedAt: whenFor(v.receivedAt) }),
      done: "Custom order saved — its money is held.",
    });
  }

  function orderAction(id, what) {
    const o = orderById(id);
    if (!o) return;
    const name = `${o.customer} — ${o.item}`;
    if (what === "edit") {
      return openForm({
        eyebrow: "Custom orders", title: "Edit custom order",
        intro: o.recordedPayment ? `The payment this order added to ${o.accountType === "bank" ? "the bank" : "Cash on hand"} changes with it.` : "",
        fields: orderFields(o),
        onSubmit: (v) => api({ action: "updateCustomOrder", id, ...v, receivedAt: v.receivedAt === o.receivedAt.slice(0, 10) ? undefined : (whenFor(v.receivedAt) || new Date().toISOString()) }),
        done: "Custom order updated.",
      });
    }
    if (what === "pay") {
      return openForm({
        eyebrow: name, title: "Pay the supplier", submit: "Record payment",
        intro: o.accountType === "bank"
          ? "Recorded as a bank withdrawal (and an expense), spent from the money held for this order."
          : "Recorded as an expense paid from Cash on hand, spent from the money held for this order.",
        fields: [
          { name: "vendor", label: "Supplier", full: true },
          { name: "amount", label: "Amount paid (TTD)", type: "money", value: o.held || "" },
          { name: "date", label: "Paid on", type: "date", value: localDay(), max: localDay() },
          { name: "notes", label: "Notes", type: "textarea", optional: true, full: true, placeholder: "e.g. order or invoice number" },
        ],
        onSubmit: (v, requestId) => api({ action: "payCustomOrderSupplier", id, requestId, ...v, date: whenFor(v.date) }),
        done: "Supplier payment recorded.",
      });
    }
    if (what === "refund") {
      return openForm({
        eyebrow: name, title: "Refund the customer", submit: "Record refund",
        intro: `Gives money back out of ${o.accountType === "bank" ? "the bank" : "Cash on hand"}. ${money(o.held)} is still held for this order.`,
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
        ? `Mark this order done?\n\n${money(o.held)} hasn't been spent or refunded. It stops being held and becomes money you can spend.`
        : "Mark this order done?";
      if (confirm(msg)) act({ action: "closeCustomOrder", id }, "Order closed.");
      return;
    }
    if (what === "reopen") return act({ action: "reopenCustomOrder", id }, "Order reopened — its money is held again.");
    if (what === "delete") {
      const msg = `Delete the custom order for ${o.customer}?` + (o.recordedPayment ? `\n\nThis also takes the ${money(o.amount)} payment it added back off ${o.accountType === "bank" ? "the bank balance" : "Cash on hand"}.` : "")
        + (o.expenses.length ? "\n\nSupplier payments already recorded stay under Expenses." : "");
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
    if (e.target.closest("[data-advance-new]")) return newAdvance();
    const orderBtn = e.target.closest("[data-order-act]");
    if (orderBtn) return orderAction(orderBtn.closest("[data-order]")?.dataset.order, orderBtn.dataset.orderAct);
    const advanceBtn = e.target.closest("[data-advance-act]");
    if (advanceBtn) return advanceAction(advanceBtn.closest("[data-advance]")?.dataset.advance, advanceBtn.dataset.advanceAct, advanceBtn);
  });
})();

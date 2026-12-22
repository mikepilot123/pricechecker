// Pending expenses and supplier cost
// Part of assets/intake.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_INTAKE_PARTS ||= {}).expenses = (app) => {
  const {
    $, api, esc, formatMoney, issueSummaryText, loadInventoryForForm, matchingInventoryItems,
    mergeTicket, navigateTo, refreshInventoryAfterStockChange, syncLinkedInvoiceFromRepair, toast,
  } = app;

  // ---- Pending expenses (master device only) ----------------------------------
  // Repairs that are finished (Repaired / Checked Out / Picked Up) or fully
  // paid, with no expense recorded for them yet, wait in the Pending expenses
  // tab until the owner confirms what each used: a part from stock (taken off
  // the inventory sheet), a part bought for it (recorded on Expenses), or no
  // part. The tab only shows on the master device (Settings → Devices) and
  // the list needs the owner PIN, remembered on that device for 12 hours (Lock forgets it) — so a shared
  // laptop login can't confirm expenses. Nothing pops up at checkout.
  // Server: lib/parts-check.js.
  // Once entered on the master device, the owner PIN is remembered there for
  // 12 hours (refreshes and reopening the browser included). Lock forgets it.
  const OWNER_PIN_TTL_MS = 12 * 60 * 60 * 1000;
  const LS_PARTS_OWNER_PIN = "rpc_parts_owner_pin";
  const PENDING_COUNT_EVERY_MS = 60 * 1000;
  let partsOwnerPin = (() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LS_PARTS_OWNER_PIN) || "null");
      if (saved && saved.pin && Date.now() - Number(saved.at) < OWNER_PIN_TTL_MS) return { pin: String(saved.pin), at: Number(saved.at) };
    } catch (_) { /* storage blocked: ask each time */ }
    return { pin: "", at: 0 };
  })();
  function setPartsOwnerPin(pin) {
    partsOwnerPin = { pin: pin || "", at: pin ? Date.now() : 0 };
    try {
      if (pin) localStorage.setItem(LS_PARTS_OWNER_PIN, JSON.stringify(partsOwnerPin));
      else localStorage.removeItem(LS_PARTS_OWNER_PIN);
    } catch (_) { /* storage blocked: kept in memory only */ }
    renderPendingBadge();
  }
  const ownerPinFresh = () => partsOwnerPin.pin && Date.now() - partsOwnerPin.at < OWNER_PIN_TTL_MS;
  const isMasterDevice = () => !!window.RPC_DEVICE_ACCESS?.isMaster?.();
  let pendingCount = 0;
  let pendingCountAt = 0;
  let pendingCountTimer = null;
  let partsQueue = [];        // repairs waiting for an answer ("Needs confirming")
  let partsOverview = { notRecorded: [], recorded: [] }; // the past month's other repairs
  let partsQueueLoaded = false;
  let modalQueue = [];        // what the pop-up walks through
  let partsQueueIndex = 0;
  let partsSavedInModal = false;
  let pendingViewOpen = false;

  function setPendingCount(count) {
    pendingCount = Math.max(0, Number(count) || 0);
    renderPendingBadge();
  }
  // How many repairs still need an expense is for the owner: the count on the
  // Pending expenses tab and the phone "More" badge only shows while the owner
  // PIN is unlocked, so staff using this device don't see it.
  function renderPendingBadge() {
    const shown = ownerPinFresh() ? pendingCount : 0;
    document.querySelectorAll('.nav-btn[data-target="pendingExpenses"]').forEach((btn) => {
      let badge = btn.querySelector(".nav-badge");
      if (!shown) { badge?.remove(); return; }
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "nav-badge nav-badge-warn";
        btn.appendChild(badge);
      }
      badge.textContent = shown > 99 ? "99+" : String(shown);
      badge.setAttribute("aria-label", `${shown} repair${shown === 1 ? "" : "s"} with expenses to confirm`);
    });
    window.RPC_SET_NAV_COUNT?.("expenses", shown);
  }

  async function refreshPendingCount({ force = false } = {}) {
    if (!isMasterDevice()) { setPendingCount(0); return; }
    if (!force && Date.now() - pendingCountAt < PENDING_COUNT_EVERY_MS) return;
    pendingCountAt = Date.now();
    try {
      const res = await api({ action: "partsCheckCount" });
      if (res.ok) setPendingCount(res.count);
    } catch (_) { /* offline: keep the last count */ }
  }
  // Called after every repairs render: a status change or payment can add a
  // repair to the queue. Throttled to once a minute.
  function schedulePendingCount() {
    if (!isMasterDevice()) return;
    clearTimeout(pendingCountTimer);
    pendingCountTimer = setTimeout(() => refreshPendingCount(), 1500);
  }

  function applyMasterNav() {
    const master = isMasterDevice();
    document.querySelectorAll('.nav-btn[data-target="pendingExpenses"]').forEach((btn) => { btn.hidden = !master; });
    if (!master) {
      setPartsOwnerPin("");
      partsQueue = [];
      partsQueueLoaded = false;
      setPendingCount(0);
    } else {
      refreshPendingCount({ force: true });
    }
    if (pendingViewOpen) renderPendingView();
  }
  window.addEventListener("rpc-master-change", applyMasterNav);
  if (isMasterDevice()) applyMasterNav();

  // (The "N repairs have no expense recorded" banner that used to sit on the
  // Repairs list is gone: it lives in the Pending expenses tab, owner only.)
  window.RPC_OPEN_PARTS_CHECK = () => navigateTo("pendingExpenses");

  // Suppliers we've paid before (lib/parts-check.js listSuppliers), offered
  // as suggestions in every Supplier field. A new name typed and saved joins
  // the list straight away, so it's there next time.
  let SUPPLIERS = ["Ainsley", "Tyrone"];
  function supplierDatalist() {
    let list = $("supplierList");
    if (!list) {
      list = document.createElement("datalist");
      list.id = "supplierList";
      document.body.appendChild(list);
    }
    return list;
  }
  function setSuppliers(names) {
    if (Array.isArray(names) && names.length) SUPPLIERS = names.slice();
    supplierDatalist().innerHTML = SUPPLIERS.map((n) => `<option value="${esc(n)}"></option>`).join("");
  }
  function rememberSupplier(name) {
    const clean = String(name || "").trim();
    if (!clean) return;
    SUPPLIERS = [clean, ...SUPPLIERS.filter((n) => n.toLowerCase() !== clean.toLowerCase())];
    setSuppliers();
  }
  // Enter in a supplier / amount field saves, like pressing the button.
  function enterSaves(input, save) {
    input?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      // Let a suggestion picked with Enter fill the field first.
      setTimeout(save, 0);
    });
  }

  // "Part from our stock": a search box over the inventory sheet. Every word
  // typed must appear (any order) in the item's name, quality or section;
  // parts that match the repair come first. The last option is always "Not
  // in the inventory list", for a part we had that the sheet doesn't track.
  const STOCK_PICK_LIMIT = 40;
  function stockItemName(item) {
    return [item.item || item.device || item.label, item.quality].filter(Boolean).join(" · ");
  }
  function stockPicker(ticket, suggested) {
    const search = $("partsCheckItemSearch");
    const list = $("partsCheckItemList");
    const otherForm = $("partsCheckOtherForm");
    const suggestedKeys = new Set(suggested.map((i) => i.key));
    const inStock = app.INVENTORY_ITEMS.filter((i) => i.quantity > 0);
    const ordered = [...suggested, ...inStock.filter((i) => !suggestedKeys.has(i.key))];
    let selected = { key: "", other: false };
    let active = -1; // keyboard highlight

    const haystack = (i) => [i.item, i.device, i.label, i.quality, i.section, i.note].filter(Boolean).join(" ").toLowerCase();
    const matches = () => {
      const words = search.value.toLowerCase().split(/[\s·,/]+/).filter(Boolean);
      if (!words.length) return ordered.slice(0, STOCK_PICK_LIMIT);
      return ordered.filter((i) => { const h = haystack(i); return words.every((w) => h.includes(w)); }).slice(0, STOCK_PICK_LIMIT);
    };
    const render = () => {
      const found = matches();
      const typed = search.value.trim();
      const rows = found.map((i, n) => `
        <button type="button" class="stock-pick${selected.key === i.key ? " is-selected" : ""}${active === n ? " is-active" : ""}" role="option" aria-selected="${selected.key === i.key}" data-stock-key="${esc(i.key)}">
          <span class="stock-pick-name">${esc(stockItemName(i))}</span>
          <span class="stock-pick-meta">${suggestedKeys.has(i.key) ? `<span class="stock-pick-match">Matches this repair</span>` : ""}${i.section ? esc(i.section) + " · " : ""}${i.quantity} in stock</span>
        </button>`);
      if (!found.length) rows.push(`<p class="stock-pick-empty">${app.INVENTORY_ITEMS.length ? `Nothing in stock matches “${esc(typed)}”.` : "The inventory list isn't loaded."}</p>`);
      rows.push(`
        <button type="button" class="stock-pick stock-pick-other${selected.other ? " is-selected" : ""}${active === found.length ? " is-active" : ""}" role="option" aria-selected="${selected.other}" data-stock-other>
          <span class="stock-pick-name">Not in the inventory list${typed && !selected.key ? ` — use “${esc(typed)}”` : ""}</span>
          <span class="stock-pick-meta">A part we had that the sheet doesn't track</span>
        </button>`);
      list.innerHTML = rows.join("");
      list.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
    };
    const choose = (key, other) => {
      selected = { key: key || "", other: !!other };
      otherForm.hidden = !selected.other;
      if (selected.other) {
        const note = $("partsCheckStockNote");
        if (!note.value.trim()) note.value = search.value.trim();
        setTimeout(() => note.focus(), 0);
      } else if (selected.key) {
        const item = app.INVENTORY_ITEMS.find((i) => i.key === selected.key);
        if (item) search.value = stockItemName(item);
      }
      active = -1;
      partsCheckError("");
      render();
    };
    list.addEventListener("click", (e) => {
      const opt = e.target.closest("[data-stock-key], [data-stock-other]");
      if (!opt) return;
      choose(opt.dataset.stockKey, opt.hasAttribute("data-stock-other"));
    });
    search.addEventListener("input", () => {
      // Typing again starts a new search (keeps "not in the list" if chosen).
      if (selected.key) selected = { key: "", other: false };
      active = -1;
      render();
    });
    search.addEventListener("keydown", (e) => {
      const count = matches().length + 1; // + "not in the list"
      if (e.key === "ArrowDown") { e.preventDefault(); active = Math.min(count - 1, active + 1); render(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); active = Math.max(0, active - 1); render(); }
      else if (e.key === "Enter") {
        e.preventDefault();
        const found = matches();
        const n = active >= 0 ? active : (found.length === 1 ? 0 : -1);
        if (n >= 0 && n < found.length) choose(found[n].key, false);
        else if (n === found.length) choose("", true);
        else if (selected.key || selected.other) $("partsCheckSave").click();
      }
    });
    enterSaves($("partsCheckStockNote"), () => $("partsCheckSave").click());
    render();
    return { value: () => selected };
  }

  // Repairs that went out to Ainsley or Tyrone were paid to them (the
  // current status first, then the repair's history).
  function defaultSupplierFor(t) {
    for (const text of [t.status || "", t.history || ""]) {
      if (/tyrone/i.test(text) && !/ainsley/i.test(text)) return "Tyrone";
      if (/ainsley/i.test(text) && !/tyrone/i.test(text)) return "Ainsley";
      const a = text.search(/ainsley/i);
      const ty = text.search(/tyrone/i);
      if (a >= 0 && ty >= 0) return a > ty ? "Ainsley" : "Tyrone"; // the later mention wins
    }
    return "";
  }
  // What the repair brought in: what the client actually paid, or the
  // repair's price while nothing has been paid yet.
  function clientRevenue(t) {
    const paid = Number(t.amountPaid) || 0;
    return paid > 0 ? paid : (Number(t.repairCost) || 0);
  }
  // "Client paid TT$450 · we paid TT$300 · TT$150 profit" under the amount
  // field. `revenue` overrides what the client paid (the field being edited).
  function supplierProfitHtml(t, paidValue, revenue) {
    const fromClient = revenue != null && revenue !== "" ? Number(revenue) || 0 : clientRevenue(t);
    const label = (revenue != null && revenue !== "") || Number(t.amountPaid) > 0 ? "Client paid" : "Charged";
    const paid = Number(paidValue) || 0;
    if (!fromClient || !paid) return fromClient ? `${label} ${esc(formatMoney(fromClient))}.` : "";
    const profit = Math.round((fromClient - paid) * 100) / 100;
    return `${label} ${esc(formatMoney(fromClient))} · we paid ${esc(formatMoney(paid))} · <strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))} ${profit < 0 ? "loss" : "profit"}</strong>`;
  }
  // "Client paid" field: the input's value if it's a valid amount, else null.
  function clientPaidValue(input) {
    const raw = String(input?.value || "").trim();
    return /^\d+(?:\.\d{1,2})?$/.test(raw) ? Number(raw) : null;
  }
  // Saves what the client actually paid on the repair (like editing Amount
  // paid in the repair window), raising the repair's price to match if they
  // paid more than it. Returns the updated repair, or the same one if nothing
  // changed.
  async function saveClientPaid(t, value) {
    if (value == null) return t;
    const current = Number(t.amountPaid) || 0;
    if (Math.abs(current - value) < 0.005) return t;
    const previous = app.TICKETS.find((x) => x.id === t.id) || t;
    const changes = { amountPaid: value };
    if (value > (Number(previous.repairCost) || 0)) changes.repairCost = value;
    const res = await api(Object.assign({ action: "update", id: t.id }, changes));
    if (!res.ok) throw new Error(res.error || "Couldn't save what the client paid");
    mergeTicket(res.ticket);
    const updated = app.TICKETS.find((x) => x.id === t.id) || res.ticket;
    try { await syncLinkedInvoiceFromRepair(updated, { ...previous }); } catch (_) { /* invoice sync is best-effort here */ }
    if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
    return updated;
  }
  function clientPaidFieldHtml(t, id) {
    const start = clientRevenue(t);
    const charged = Number(t.repairCost) || 0;
    return `<div class="client-paid-field">
      <label class="field-label" for="${id}">Client paid (TTD)</label>
      <input id="${id}" class="text-input client-paid-input" type="number" min="0" step="0.01" inputmode="decimal" value="${start ? start.toFixed(2) : ""}" />
      <small class="client-paid-hint">${Number(t.amountPaid) > 0 ? `Recorded on the repair` : "Nothing recorded as paid yet"}${charged ? ` · repair price ${esc(formatMoney(charged))}` : ""}</small>
    </div>`;
  }

  // ---- Repair window: "Supplier cost" ----
  // What we paid out for this repair — set or corrected here at any time
  // (lib/parts-check.js setSupplierCost). Shown to devices that can see
  // Accounting, since it's an expense.
  function supplierSectionHtml(ticket) {
    if (window.RPC_DEVICE_ACCESS?.isHidden?.("accounting")) return "";
    return `<section class="ticket-detail-section" id="ticketSupplierSection" data-ticket="${esc(ticket.id)}">
      <p class="field-label">Supplier cost</p><div id="ticketSupplierBody"><p class="supplier-muted">Loading…</p></div></section>`;
  }
  let supplierState = null;
  async function loadSupplierCost(ticket) {
    if (!$("ticketSupplierBody")) return;
    supplierState = null;
    try {
      const res = await api({ action: "getSupplierCost", id: ticket.id });
      if (!res.ok) throw new Error(res.error || "Couldn't load");
      setSuppliers(res.suppliers);
      if (app.currentModalTicket?.id !== ticket.id) return;
      supplierState = res;
      renderSupplierStatic();
    } catch (err) {
      if ($("ticketSupplierBody")) $("ticketSupplierBody").innerHTML = `<p class="supplier-muted">Couldn't load the supplier cost: ${esc(err.message)}</p>`;
    }
  }
  function renderSupplierStatic() {
    const body = $("ticketSupplierBody");
    const t = app.currentModalTicket;
    if (!body || !t || !supplierState) return;
    const s = supplierState;
    let line;
    let action = `<button type="button" class="ghost-btn small-btn" data-supplier-edit><svg class="icon"><use href="#i-pencil"></use></svg>${s.partsCheck ? "Edit" : "Record"}</button>`;
    if (s.partsCheck === "stock") {
      line = `Part from our stock${s.stockItem ? `: ${esc(s.stockItem)}` : ""}`;
      action = "";
    } else if (s.partsCheck === "expense" && s.expense) {
      const charged = clientRevenue(t);
      const profit = Math.round((charged - Number(s.expense.amount)) * 100) / 100;
      line = `Paid <strong>${esc(s.expense.vendor || "supplier")}</strong> ${esc(formatMoney(s.expense.amount))}${charged && !(s.linkedExpenses || []).length ? `<span class="supplier-profit-inline"> · ${Number(t.amountPaid) > 0 ? "client paid" : "charged"} ${esc(formatMoney(charged))} · <strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))} ${profit < 0 ? "loss" : "profit"}</strong></span>` : ""}`;
    } else if (s.partsCheck === "none" || s.partsCheck === "expense") {
      line = "Nothing spent on this repair";
    } else {
      line = `<span class="supplier-muted">Not recorded yet</span>`;
    }
    // Expenses linked to this repair on the Expenses tab: listed, and in the repair's total profit.
    const linked = s.linkedExpenses || [];
    let linkedHtml = "";
    if (linked.length) {
      const extra = linked.reduce((sum, x) => sum + Number(x.amount || 0), 0);
      const supplier = s.partsCheck === "expense" && s.expense ? Number(s.expense.amount) : 0;
      const charged = clientRevenue(t);
      const spent = Math.round((extra + supplier) * 100) / 100;
      const profit = Math.round((charged - spent) * 100) / 100;
      linkedHtml = `<div class="supplier-linked">
        <p class="supplier-line">Other expenses for this repair: ${linked.map((x) => `${esc(x.vendor || x.category)} ${esc(formatMoney(x.amount))}`).join(" · ")}</p>
        ${charged ? `<p class="supplier-line supplier-profit-inline">Total spent ${esc(formatMoney(spent))} · ${Number(t.amountPaid) > 0 ? "client paid" : "charged"} ${esc(formatMoney(charged))} · <strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))} ${profit < 0 ? "loss" : "profit"}</strong></p>` : ""}
      </div>`;
      if (!s.partsCheck) line = `<span class="supplier-muted">No supplier cost recorded</span>`;
    }
    body.innerHTML = `<div class="supplier-row"><p class="supplier-line">${line}</p>${action}</div>${linkedHtml}`;
  }
  function renderSupplierEdit() {
    const body = $("ticketSupplierBody");
    const t = app.currentModalTicket;
    if (!body || !t || !supplierState) return;
    const e = supplierState.expense;
    body.innerHTML = `
      <div class="supplier-form">
        <div class="form-grid">
          <div class="form-field"><label class="field-label" for="supplierAmount">Amount we paid (TTD)</label>
            <input id="supplierAmount" class="text-input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="e.g. 300.00" value="${e ? Number(e.amount).toFixed(2) : ""}" /></div>
          <div class="form-field"><label class="field-label" for="supplierVendor">Supplier</label>
            <input id="supplierVendor" class="text-input" type="text" maxlength="120" list="supplierList" autocomplete="off" placeholder="Start typing — past suppliers are suggested" value="${esc(e?.vendor || defaultSupplierFor(t))}" /></div>
        </div>
        <p class="supplier-profit" id="supplierProfit"></p>
        <p class="field-error" id="supplierError" hidden></p>
        <div class="supplier-actions">
          <button type="button" class="ghost-btn" data-supplier-none>Nothing spent</button>
          <span class="supplier-actions-gap"></span>
          <button type="button" class="ghost-btn" data-supplier-cancel>Cancel</button>
          <button type="button" class="primary-btn" data-supplier-save>Save</button>
        </div>
      </div>`;
    const amount = $("supplierAmount");
    const profit = () => { $("supplierProfit").innerHTML = supplierProfitHtml(t, amount.value); };
    amount.addEventListener("input", profit);
    profit();
    supplierDatalist();
    enterSaves(amount, () => saveSupplierCost(true));
    enterSaves($("supplierVendor"), () => saveSupplierCost(true));
    amount.focus();
  }
  async function saveSupplierCost(spent) {
    const t = app.currentModalTicket;
    if (!t) return;
    const err = (m) => { const el = $("supplierError"); if (el) { el.textContent = m || ""; el.hidden = !m; } };
    const payload = { action: "setSupplierCost", id: t.id, spent };
    if (spent) {
      payload.amount = $("supplierAmount").value.trim();
      payload.vendor = $("supplierVendor").value.trim();
      if (!(Number(payload.amount) > 0)) return err("Enter the amount we paid the supplier.");
      if (!payload.vendor) return err("Enter the supplier's name.");
    } else if (supplierState?.expense && !confirm(`Mark this repair as nothing spent? The ${formatMoney(supplierState.expense.amount)} expense to ${supplierState.expense.vendor || "the supplier"} will be taken off Expenses.`)) {
      return;
    }
    $("ticketSupplierBody").querySelectorAll("button").forEach((b) => { b.disabled = true; });
    try {
      const res = await api(payload);
      if (!res.ok) throw new Error(res.error || "Couldn't save");
      mergeTicket(res.ticket);
      app.currentModalTicket = app.TICKETS.find((x) => x.id === t.id) || app.currentModalTicket;
      supplierState = {
        partsCheck: res.ticket.partsCheck,
        stockItem: "",
        expense: res.expense ? { id: res.expense.id, amount: Number(res.expense.amount), vendor: res.expense.vendor, date: res.expense.date } : null,
      };
      renderSupplierStatic();
      if (spent) rememberSupplier(payload.vendor);
      toast(spent ? `Supplier cost saved: ${payload.vendor} ${formatMoney(payload.amount)}.` : "Marked as nothing spent.", { tone: "info", duration: 2500 });
      refreshPendingCount({ force: true });
    } catch (e) {
      $("ticketSupplierBody").querySelectorAll("button").forEach((b) => { b.disabled = false; });
      err(e.message);
    }
  }
  $("ticketModalBody")?.addEventListener("click", (e) => {
    if (e.target.closest("[data-supplier-edit]")) { renderSupplierEdit(); return; }
    if (e.target.closest("[data-supplier-cancel]")) { renderSupplierStatic(); return; }
    if (e.target.closest("[data-supplier-save]")) { saveSupplierCost(true); return; }
    if (e.target.closest("[data-supplier-none]")) { saveSupplierCost(false); return; }
  });

  // ---- The Pending expenses tab ----
  window.addEventListener("rpc-enter-pending-expenses", () => {
    pendingViewOpen = true;
    if (isMasterDevice() && ownerPinFresh()) loadPartsQueue();
    else renderPendingView();
  });
  // Leaving the tab (any other view shown) stops re-rendering it.
  document.addEventListener("click", (e) => {
    const nav = e.target.closest(".nav-btn[data-target], .bottom-nav-btn[data-bottom-target]");
    if (nav && (nav.dataset.target || nav.dataset.bottomTarget) !== "pendingExpenses") pendingViewOpen = false;
  }, true);

  function partsOrdersSummary(t) {
    const orders = t.partsOrders || [];
    if (!orders.length) return null;
    const total = orders.reduce((sum, o) => sum + o.quantity * o.unitCost, 0);
    const vendors = [...new Set(orders.map((o) => o.vendor).filter(Boolean))];
    const parts = orders.map((o) => (o.quantity > 1 ? `${o.quantity} × ` : "") + o.part).filter(Boolean);
    return { total: Math.round(total * 100) / 100, vendor: vendors.join(", "), parts: parts.join(", ") };
  }

  function renderPendingView() {
    const body = $("pendingExpBody");
    if (!body) return;
    const countEl = $("pendingExpCount");
    $("pendingExpLock").hidden = !(isMasterDevice() && ownerPinFresh());
    if (!isMasterDevice()) {
      if (countEl) countEl.textContent = "";
      body.innerHTML = `<div class="pending-exp-empty"><p><strong>Only the master device shows this list.</strong></p>
        <p>Set it in Settings → Devices with the owner PIN. Each computer login or browser counts as its own device.</p></div>`;
      return;
    }
    if (!ownerPinFresh()) {
      if (countEl) countEl.textContent = "";
      body.innerHTML = `
        <form class="pending-exp-lock" id="pendingExpPinForm" autocomplete="off">
          <p>Enter the owner PIN to see and confirm repairs that have no expense recorded.</p>
          <label class="field-label" for="pendingExpPin">Owner PIN</label>
          <div class="pending-exp-lock-row">
            <input id="pendingExpPin" class="text-input" type="password" inputmode="numeric" autocomplete="off" placeholder="••••" />
            <button type="submit" class="primary-btn" id="pendingExpUnlock">Unlock</button>
          </div>
          <p class="field-error" id="pendingExpError" hidden></p>
        </form>`;
      $("pendingExpPinForm").onsubmit = (e) => {
        e.preventDefault();
        const pin = $("pendingExpPin").value.trim();
        if (!pin) return pendingViewError("Enter the owner PIN.");
        setPartsOwnerPin(pin);
        loadPartsQueue();
      };
      setTimeout(() => $("pendingExpPin")?.focus(), 30);
      return;
    }
    if (!partsQueueLoaded) {
      body.innerHTML = `<p class="ops-empty">Loading…</p>`;
      return;
    }
    if (countEl) countEl.textContent = partsQueue.length ? String(partsQueue.length) : "";
    // The overview rows carry the repair's details; prefer the app's own copy
    // when it has one (it may be newer).
    const ticketFor = (r) => app.TICKETS.find((x) => x.id === r.id) || r;
    const notRecorded = partsOverview.notRecorded.map((r) => ({ r, t: ticketFor(r) }));
    const recorded = partsOverview.recorded.map((r) => ({ r, t: ticketFor(r) }));
    const rowHtml = (t, { tags = "", line = "", button = "", id = t.id }) => `
      <li class="pending-exp-row" data-row-id="${esc(id)}">
        <div class="pending-exp-main">
          <p class="pending-exp-title"><strong>${esc(t.customerName || "Customer")}</strong> · ${esc(t.device || "Device")} <span class="mono pending-exp-id">#${esc(t.id)}</span></p>
          <p class="pending-exp-meta">${esc(issueSummaryText(t.issues) || "No issues recorded")} · charged ${esc(formatMoney(t.repairCost || 0))}</p>
          ${line ? `<p class="pending-exp-result">${line}</p>` : ""}
          <p class="pending-exp-tags">${tags}</p>
          <div class="pending-exp-editor" hidden></div>
        </div>
        ${button}
      </li>`;
    const statusTag = (t) => `<span class="pending-exp-tag">${esc(t.status)}</span>`;
    const sections = [];
    // Profit over the recorded repairs: what clients were charged minus what
    // we paid suppliers. Stock parts have no price here, so they're left out.
    const costed = recorded.filter(({ r }) => r.expense || r.namedExpense || (r.partsCheck === "none" && !r.stockItem));
    const fromStock = recorded.length - costed.length;
    if (costed.length) {
      const charged = costed.reduce((sum, { t }) => sum + clientRevenue(t), 0);
      const paid = costed.reduce((sum, { r }) => sum + (r.expense?.amount || r.namedExpense?.amount || 0), 0);
      const profit = Math.round((charged - paid) * 100) / 100;
      const margin = charged > 0 ? Math.round((profit / charged) * 100) : 0;
      sections.push(`
        <div class="pending-exp-summary" aria-label="Profit, last 30 days">
          <div class="pending-exp-stat"><span>Clients paid</span><strong>${esc(formatMoney(charged))}</strong></div>
          <div class="pending-exp-stat"><span>Paid suppliers</span><strong>${esc(formatMoney(paid))}</strong></div>
          <div class="pending-exp-stat pending-exp-stat-profit"><span>Profit</span><strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))}</strong>${charged > 0 ? `<small>${margin}% of what clients paid</small>` : ""}</div>
        </div>
        <p class="pending-exp-help">Last 30 days · ${costed.length} recorded repair${costed.length === 1 ? "" : "s"}${fromStock ? ` · ${fromStock} using stock parts not counted` : ""}${partsQueue.length ? ` · ${partsQueue.length} still to confirm` : ""}</p>`);
    }
    if (partsQueue.length) {
      sections.push(`
        <div class="pending-exp-section-head">
          <h3>Needs confirming <span class="pending-exp-count">${partsQueue.length}</span></h3>
          <button type="button" class="primary-btn" data-pending-start="0">Go through all ${partsQueue.length}</button>
        </div>
        <p class="pending-exp-help">Finished or fully paid, with nothing recorded for what we spent.</p>
        <ul class="pending-exp-list">${partsQueue.map((t, i) => {
          const orders = partsOrdersSummary(t);
          const tags = `<span class="pending-exp-tag">${esc(t.partsCheckReason === "paid" ? "Paid in full" : t.status)}</span>` +
            (orders ? `<span class="pending-exp-tag pending-exp-tag-order">Parts order: ${esc(orders.parts || "part")}${orders.total ? ` · ${esc(formatMoney(orders.total))}` : ""}</span>` : "");
          return rowHtml(t, { tags, button: `<button type="button" class="primary-btn pending-exp-btn" data-pending-start="${i}">Confirm</button>` });
        }).join("")}</ul>`);
    } else {
      sections.push(`<div class="pending-exp-empty"><p><strong>All caught up.</strong> Every finished or paid repair has what we spent on it recorded.</p></div>`);
    }
    if (notRecorded.length) {
      sections.push(`
        <div class="pending-exp-section-head"><h3>Not recorded yet <span class="pending-exp-count">${notRecorded.length}</span></h3></div>
        <p class="pending-exp-help">The past month's other repairs (repaired, parts to be ordered, in progress…). Record now, or they'll come up when finished or paid.</p>
        <ul class="pending-exp-list">${notRecorded.map(({ t }) => rowHtml(t, {
          tags: statusTag(t),
          button: `<button type="button" class="ghost-btn pending-exp-btn" data-record-id="${esc(t.id)}">Record</button>`,
        })).join("")}</ul>`);
    }
    if (recorded.length) {
      sections.push(`
        <div class="pending-exp-section-head"><h3>Recorded this month <span class="pending-exp-count">${recorded.length}</span></h3></div>
        <p class="pending-exp-help">Use Update to correct what we paid, the supplier, or to mark it as nothing spent.</p>
        <ul class="pending-exp-list">${recorded.map(({ r, t }) => {
          let line;
          let button = `<button type="button" class="ghost-btn pending-exp-btn" data-update-id="${esc(t.id)}"><svg class="icon"><use href="#i-pencil"></use></svg>Update</button>`;
          if (r.expense) {
            const charged = clientRevenue(t);
            const profit = Math.round((charged - r.expense.amount) * 100) / 100;
            line = `Paid <strong>${esc(r.expense.vendor || "supplier")}</strong> ${esc(formatMoney(r.expense.amount))}${charged ? ` · <strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))} ${profit < 0 ? "loss" : "profit"}</strong>` : ""}`;
          } else if (r.partsCheck === "stock" || (r.stockItem && !r.partsCheck)) {
            line = `Part from our stock${r.stockItem ? `: ${esc(r.stockItem)}` : ""}`;
            button = "";
          } else if (r.namedExpense) {
            line = `On Expenses: ${esc(formatMoney(r.namedExpense.amount))}${r.namedExpense.vendor ? ` to ${esc(r.namedExpense.vendor)}` : ""} <span class="pending-exp-note">(change it under Accounting → Expenses)</span>`;
            button = "";
          } else {
            line = "Nothing spent";
          }
          return rowHtml(t, { tags: statusTag(t), line, button });
        }).join("")}</ul>`);
    }
    body.innerHTML = sections.join("");
  }

  // Update (Recorded this month): correct the amount / supplier, or switch
  // to nothing spent, in the row itself. Same as the repair window's
  // Supplier cost (lib/parts-check.js setSupplierCost).
  function openRowEditor(id) {
    const row = document.querySelector(`#pendingExpBody [data-row-id="${CSS.escape(id)}"]`);
    const r = partsOverview.recorded.find((x) => x.id === id);
    const t = r && (app.TICKETS.find((x) => x.id === id) || r);
    if (!row || !r || !t) return;
    document.querySelectorAll("#pendingExpBody .pending-exp-editor").forEach((el) => { el.hidden = true; el.innerHTML = ""; });
    document.querySelectorAll("#pendingExpBody [data-update-id]").forEach((btn) => { btn.hidden = false; });
    row.querySelector("[data-update-id]").hidden = true;
    const editor = row.querySelector(".pending-exp-editor");
    editor.hidden = false;
    editor.innerHTML = `
      ${clientPaidFieldHtml(t, "peClientPaid-" + id)}
      <div class="form-grid">
        <div class="form-field"><label class="field-label">Amount we paid (TTD)</label>
          <input class="text-input pe-amount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="e.g. 300.00" value="${r.expense ? r.expense.amount.toFixed(2) : ""}" /></div>
        <div class="form-field"><label class="field-label">Supplier</label>
          <input class="text-input pe-vendor" type="text" maxlength="120" list="supplierList" autocomplete="off" placeholder="Start typing — past suppliers are suggested" value="${esc(r.expense?.vendor || defaultSupplierFor(t))}" /></div>
      </div>
      <p class="supplier-profit pe-profit"></p>
      <p class="field-error pe-error" hidden></p>
      <div class="supplier-actions">
        <button type="button" class="ghost-btn" data-pe-none>Nothing spent</button>
        <span class="supplier-actions-gap"></span>
        <button type="button" class="ghost-btn" data-pe-cancel>Cancel</button>
        <button type="button" class="primary-btn" data-pe-save>Save</button>
      </div>`;
    const amount = editor.querySelector(".pe-amount");
    const clientInput = editor.querySelector(".client-paid-input");
    const profit = () => { editor.querySelector(".pe-profit").innerHTML = supplierProfitHtml(t, amount.value, clientPaidValue(clientInput)); };
    amount.addEventListener("input", profit);
    clientInput.addEventListener("input", profit);
    enterSaves(clientInput, () => saveRowEditor(id, true));
    profit();
    supplierDatalist();
    enterSaves(amount, () => saveRowEditor(id, true));
    enterSaves(editor.querySelector(".pe-vendor"), () => saveRowEditor(id, true));
    amount.focus();
  }
  async function saveRowEditor(id, spent) {
    const row = document.querySelector(`#pendingExpBody [data-row-id="${CSS.escape(id)}"]`);
    const r = partsOverview.recorded.find((x) => x.id === id);
    if (!row || !r) return;
    const editor = row.querySelector(".pending-exp-editor");
    const err = (m) => { const el = editor.querySelector(".pe-error"); el.textContent = m || ""; el.hidden = !m; };
    const payload = { action: "setSupplierCost", id, spent };
    const clientInput = editor.querySelector(".client-paid-input");
    const clientPaid = clientPaidValue(clientInput);
    if (clientInput.value.trim() && clientPaid == null) return err("Enter what the client paid as an amount, e.g. 450 or 450.00.");
    if (spent) {
      payload.amount = editor.querySelector(".pe-amount").value.trim();
      payload.vendor = editor.querySelector(".pe-vendor").value.trim();
      if (!(Number(payload.amount) > 0)) return err("Enter the amount we paid the supplier.");
      if (!payload.vendor) return err("Enter the supplier's name.");
    } else if (r.expense && !confirm(`Mark this repair as nothing spent? The ${formatMoney(r.expense.amount)} expense to ${r.expense.vendor || "the supplier"} will be taken off Expenses.`)) {
      return;
    }
    editor.querySelectorAll("button").forEach((btn) => { btn.disabled = true; });
    try {
      const updatedRepair = await saveClientPaid(app.TICKETS.find((x) => x.id === id) || r, clientPaid);
      r.amountPaid = updatedRepair.amountPaid;
      r.repairCost = updatedRepair.repairCost;
      const res = await api(payload);
      if (!res.ok) throw new Error(res.error || "Couldn't save");
      mergeTicket(res.ticket);
      r.partsCheck = res.ticket.partsCheck;
      r.expense = res.expense ? { id: res.expense.id, amount: Number(res.expense.amount), vendor: res.expense.vendor || "" } : null;
      if (spent) rememberSupplier(payload.vendor);
      if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
      toast(spent ? `Updated: paid ${payload.vendor} ${formatMoney(payload.amount)}.` : "Updated: nothing spent.", { tone: "info", duration: 2500 });
      renderPendingView();
    } catch (e) {
      editor.querySelectorAll("button").forEach((btn) => { btn.disabled = false; });
      err(e.message);
    }
  }
  function pendingViewError(message) {
    const el = $("pendingExpError");
    if (!el) return;
    el.textContent = message || "";
    el.hidden = !message;
  }
  $("pendingExpBody")?.addEventListener("click", (e) => {
    const start = e.target.closest("[data-pending-start]");
    const record = e.target.closest("[data-record-id]");
    const update = e.target.closest("[data-update-id]");
    const rowId = e.target.closest("[data-row-id]")?.dataset.rowId;
    if (update) { openRowEditor(update.dataset.updateId); return; }
    if (e.target.closest("[data-pe-cancel]")) { renderPendingView(); return; }
    if (e.target.closest("[data-pe-save]") && rowId) { saveRowEditor(rowId, true); return; }
    if (e.target.closest("[data-pe-none]") && rowId) { saveRowEditor(rowId, false); return; }
    if (start) {
      modalQueue = partsQueue.slice();
      partsQueueIndex = Number(start.dataset.pendingStart) || 0;
    } else if (record) {
      const id = record.dataset.recordId;
      const t = app.TICKETS.find((x) => x.id === id) || partsOverview.notRecorded.find((x) => x.id === id);
      if (!t) return;
      modalQueue = [t];
      partsQueueIndex = 0;
    } else {
      return;
    }
    partsCheckModal().hidden = false;
    showPartsQueueItem();
  });
  $("pendingExpRefresh")?.addEventListener("click", () => {
    if (isMasterDevice() && ownerPinFresh()) loadPartsQueue();
    else refreshPendingCount({ force: true }).then(renderPendingView);
  });
  $("pendingExpLock")?.addEventListener("click", () => {
    setPartsOwnerPin("");
    partsQueue = [];
    partsOverview = { notRecorded: [], recorded: [] };
    partsQueueLoaded = false;
    renderPendingView();
  });

  async function partsCheckApi(body) {
    const res = await api({ ...body, ownerPin: partsOwnerPin.pin });
    if (!res.ok) {
      if (/owner pin/i.test(String(res.error))) setPartsOwnerPin("");
      throw new Error(res.error || "Rejected");
    }
    return res;
  }

  async function loadPartsQueue() {
    partsQueueLoaded = false;
    renderPendingView();
    try {
      const [res] = await Promise.all([partsCheckApi({ action: "partsCheckOverview" }), loadInventoryForForm().catch(() => [])]);
      partsQueue = res.pending || [];
      partsOverview = { notRecorded: res.notRecorded || [], recorded: res.recorded || [] };
      setSuppliers(res.suppliers);
      partsQueueLoaded = true;
      setPendingCount(partsQueue.length);
      pendingCountAt = Date.now();
      renderPendingView();
    } catch (err) {
      renderPendingView();
      pendingViewError(err.message);
      if (ownerPinFresh()) $("pendingExpBody").innerHTML = `<p class="field-error">Couldn't load the list: ${esc(err.message)}</p>`;
    }
  }

  // The pop-up that walks through the list, one repair at a time.
  function partsCheckModal() {
    let modal = $("partsCheckModal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "partsCheckModal";
    modal.className = "modal-backdrop";
    modal.hidden = true;
    modal.innerHTML = `
      <div class="modal-panel parts-check-panel" role="dialog" aria-modal="true" aria-labelledby="partsCheckTitle">
        <div class="modal-header">
          <div><p class="modal-eyebrow" id="partsCheckEyebrow">Pending expenses</p><h3 id="partsCheckTitle">What did this repair use?</h3></div>
          <button type="button" class="modal-close" data-parts-check-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
        </div>
        <div class="modal-body" id="partsCheckBody"></div>
        <div class="modal-footer"><p class="field-error form-toast" id="partsCheckError" hidden></p><div class="form-actions" id="partsCheckActions"></div></div>
      </div>`;
    document.body.appendChild(modal);
    modal.addEventListener("click", (e) => { if (e.target === modal || e.target.closest("[data-parts-check-close]")) closePartsCheck(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !modal.hidden) closePartsCheck(); });
    return modal;
  }
  function closePartsCheck() {
    const modal = $("partsCheckModal");
    if (modal) modal.hidden = true;
    // Something was recorded: reload so it moves to "Recorded this month".
    if (partsSavedInModal && ownerPinFresh()) { partsSavedInModal = false; loadPartsQueue(); return; }
    renderPendingView();
  }
  function partsCheckError(message) {
    const el = $("partsCheckError");
    el.textContent = message || "";
    el.hidden = !message;
  }

  function showPartsQueueItem() {
    const t = modalQueue[partsQueueIndex];
    partsCheckError("");
    if (!t) {
      // Reached the end (some may have been skipped): back to the list.
      closePartsCheck();
      return;
    }
    $("partsCheckEyebrow").textContent = modalQueue.length > 1 ? `Pending expenses · ${partsQueueIndex + 1} of ${modalQueue.length}` : "Pending expenses";
    $("partsCheckTitle").textContent = "What did this repair use?";
    const orders = partsOrdersSummary(t);
    const suggested = matchingInventoryItems(t.device || "", t.issues || "").filter((i) => i.quantity > 0);
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    $("partsCheckBody").innerHTML = `
      <div class="parts-check-repair">
        <p><strong>${esc(t.customerName || "Customer")}</strong> · ${esc(t.device || "Device")} · <span class="mono">#${esc(t.id)}</span></p>
        <p class="parts-check-meta">${esc(issueSummaryText(t.issues) || "No issues recorded")} · ${esc(t.partsCheckReason === "paid" ? "Paid in full" : t.status)} · charged ${esc(formatMoney(t.repairCost || 0))}</p>
        ${clientPaidFieldHtml(t, "partsCheckClientPaid")}
        ${orders ? `<p class="parts-check-meta">Parts order on file: ${esc(orders.parts || "part")}${orders.vendor ? ` from ${esc(orders.vendor)}` : ""}${orders.total ? ` · ${esc(formatMoney(orders.total))}` : ""} — filled in below.</p>` : ""}
      </div>
      <div class="parts-check-choices" role="radiogroup" aria-label="What did this repair use?">
        <button type="button" class="parts-check-choice" role="radio" aria-checked="false" data-choice="stock"><strong>Part from our stock</strong><small>Take one off inventory</small></button>
        <button type="button" class="parts-check-choice" role="radio" aria-checked="false" data-choice="expense"><strong>Paid a supplier</strong><small>Bought a part or sent it out</small></button>
        <button type="button" class="parts-check-choice" role="radio" aria-checked="false" data-choice="none"><strong>Nothing spent</strong><small>No money paid out</small></button>
      </div>
      <div class="parts-check-detail" data-detail="stock" hidden>
        <label class="field-label" for="partsCheckItemSearch">Stock item used</label>
        <input id="partsCheckItemSearch" class="text-input" type="search" autocomplete="off" placeholder="Search stock — e.g. pixel 7 screen" />
        <div id="partsCheckItemList" class="stock-pick-list" role="listbox" aria-label="Stock items"></div>
        <div class="stock-pick-other-form" id="partsCheckOtherForm" hidden>
          <label class="field-label" for="partsCheckStockNote">Part used (not on the inventory sheet)</label>
          <input id="partsCheckStockNote" class="text-input" type="text" maxlength="160" placeholder="e.g. Pixel 7 Pro screen" />
          <p class="field-hint">Noted on the repair as the stock part used. Nothing is taken off the inventory sheet.</p>
        </div>
        ${app.INVENTORY_ITEMS.length ? "" : `<p class="field-hint">The inventory list couldn't load — you can still type the part with “Not in the inventory list”.</p>`}
      </div>
      <div class="parts-check-detail" data-detail="expense" hidden>
        <div class="form-grid">
          <div class="form-field"><label class="field-label" for="partsCheckAmount">Amount we paid (TTD)</label>
            <input id="partsCheckAmount" class="text-input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="e.g. 300.00" value="${orders?.total ? orders.total.toFixed(2) : ""}" /></div>
          <div class="form-field"><label class="field-label" for="partsCheckDate">Date paid</label>
            <input id="partsCheckDate" class="text-input" type="date" value="${ymd}" /></div>
        </div>
        <p class="supplier-profit" id="partsCheckProfit"></p>
        <label class="field-label" for="partsCheckVendor">Supplier</label>
        <input id="partsCheckVendor" class="text-input" type="text" maxlength="120" list="supplierList" autocomplete="off" placeholder="Start typing — past suppliers are suggested" value="${esc(orders?.vendor || defaultSupplierFor(t))}" />
        <label class="field-label" for="partsCheckNotes">Notes <span class="field-optional">(optional)</span></label>
        <input id="partsCheckNotes" class="text-input" type="text" maxlength="300" placeholder="e.g. OLED screen" value="${esc(orders?.parts || "")}" />
      </div>`;
    $("partsCheckActions").innerHTML = `
      <button type="button" class="ghost-btn" id="partsCheckSkip">Skip for now</button>
      <button type="button" class="primary-btn" id="partsCheckSave" disabled>Confirm</button>`;
    let choice = "";
    const body = $("partsCheckBody");
    const pick = (value) => {
      choice = value;
      body.querySelectorAll("[data-choice]").forEach((b) => {
        const on = b.dataset.choice === value;
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", on ? "true" : "false");
      });
      body.querySelectorAll("[data-detail]").forEach((d) => { d.hidden = d.dataset.detail !== choice; });
      $("partsCheckSave").disabled = false;
      partsCheckError("");
    };
    body.querySelectorAll("[data-choice]").forEach((btn) => { btn.onclick = () => pick(btn.dataset.choice); });
    const stock = stockPicker(t, suggested);
    // The search box gets focus when "Part from our stock" is chosen.
    body.querySelector('[data-choice="stock"]').addEventListener("click", () => setTimeout(() => $("partsCheckItemSearch").focus(), 30));
    // A part was ordered for this repair, or it went out to Ainsley or Tyrone: most
    // likely we paid a supplier.
    if (orders || defaultSupplierFor(t)) pick("expense");
    const profit = () => { $("partsCheckProfit").innerHTML = supplierProfitHtml(t, $("partsCheckAmount").value, clientPaidValue($("partsCheckClientPaid"))); };
    $("partsCheckAmount").addEventListener("input", profit);
    $("partsCheckClientPaid").addEventListener("input", profit);
    enterSaves($("partsCheckClientPaid"), () => $("partsCheckSave").click());
    profit();
    supplierDatalist();
    enterSaves($("partsCheckVendor"), () => $("partsCheckSave").click());
    enterSaves($("partsCheckAmount"), () => $("partsCheckSave").click());
    $("partsCheckSkip").onclick = () => { partsQueueIndex++; showPartsQueueItem(); };
    $("partsCheckSave").onclick = async () => {
      const payload = { action: "recordPartsCheck", id: t.id, choice };
      if (choice === "stock") {
        const picked = stock.value();
        if (picked.key) payload.inventoryItemKey = picked.key;
        else if (picked.other) {
          payload.stockNote = $("partsCheckStockNote").value.trim();
          if (!payload.stockNote) return partsCheckError("Type the name of the part that was used.");
        } else {
          return partsCheckError("Search and pick the part, or choose “Not in the inventory list”.");
        }
      }
      if (choice === "expense") {
        payload.amount = $("partsCheckAmount").value.trim();
        payload.date = $("partsCheckDate").value;
        payload.vendor = $("partsCheckVendor").value.trim();
        payload.notes = $("partsCheckNotes").value.trim();
        if (!(Number(payload.amount) > 0)) return partsCheckError("Enter the amount we paid the supplier.");
        if (!payload.vendor) return partsCheckError("Enter the supplier's name.");
      }
      const clientPaidRaw = $("partsCheckClientPaid").value.trim();
      const clientPaid = clientPaidValue($("partsCheckClientPaid"));
      if (clientPaidRaw && clientPaid == null) return partsCheckError("Enter what the client paid as an amount, e.g. 450 or 450.00.");
      const save = $("partsCheckSave");
      save.disabled = true;
      save.textContent = "Saving…";
      try {
        await saveClientPaid(t, clientPaid);
        const res = await partsCheckApi(payload);
        mergeTicket(res.ticket);
        if (choice === "expense") {
          rememberSupplier(payload.vendor);
          if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
        }
        if (choice === "stock") refreshInventoryAfterStockChange();
        toast(choice === "expense" ? `Paid ${payload.vendor} ${formatMoney(payload.amount)} — recorded on Expenses.` : choice === "stock" ? "Stock updated." : "Noted — nothing spent.", { tone: "info", duration: 2500 });
        modalQueue.splice(partsQueueIndex, 1);
        partsQueue = partsQueue.filter((x) => x.id !== t.id);
        partsSavedInModal = true;
        setPendingCount(partsQueue.length);
        pendingCountAt = Date.now();
        showPartsQueueItem();
      } catch (err) {
        save.disabled = false;
        save.textContent = "Confirm";
        if (!ownerPinFresh()) { closePartsCheck(); pendingViewError("Couldn't save: " + err.message); return; }
        partsCheckError("Couldn't save: " + err.message);
      }
    };
  }

  return {
    loadSupplierCost, schedulePendingCount, supplierSectionHtml,
  };
};

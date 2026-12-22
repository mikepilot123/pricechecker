// Suggested expenses and expense periods
// Part of assets/dashboard.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_DASHBOARD_PARTS ||= {}).expenses = (app) => {
  const {
    $, EXPENSE_CATEGORIES, EXPENSE_PERIOD_KEY, INTAKE_URL, LEGACY_EXPENSES_KEY,
    changeExpenseCollection, closeExpenseCollections, collectedAmount, collectionButtons, esc,
    expenseMoney, expensesApi, formatDate, money, notifyExpenseError, openExpenseCollections, pin,
    refreshExpenseDependents, remainingAmount, remindersApi, renderRepairHint, renderRepairOptions,
    repairFromInput, repairLabel, repairLinkHtml, repairTickets, saveExpenseCollection,
    setExpenses, setRepairField, setRepairSpend, settleExpenseFromList,
  } = app;

  // ---- Suggested expenses: supplier orders Sorin found in the owner's email ----------
  // Admin Mode only (the same 12-hour owner PIN as Sorin and Pending expenses).
  // Nothing is saved from here: "Review & add" opens the normal expense form,
  // filled in, and the owner taps Save as usual.
  const SORIN_URL = INTAKE_URL.replace("/api/intake", "/api/orin");
  const LS_OWNER_PIN = "rpc_parts_owner_pin";
  const OWNER_PIN_TTL_MS = 12 * 60 * 60 * 1000;
  let supplierSuggestions = [];
  function ownerPinValue() {
    try {
      const saved = JSON.parse(localStorage.getItem(LS_OWNER_PIN) || "null");
      if (saved && saved.pin && Date.now() - Number(saved.at) < OWNER_PIN_TTL_MS) return String(saved.pin);
    } catch (_) { /* ignore */ }
    return "";
  }
  async function sorinCall(payload) {
    const res = await fetch(SORIN_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ pin: pin(), ownerPin: ownerPinValue(), ...payload }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || "HTTP " + res.status);
    return data;
  }
  function renderSupplierSuggestions() {
    const box = $("expenseSuggested");
    if (!box) return;
    if (!supplierSuggestions.length) { box.hidden = true; box.innerHTML = ""; return; }
    box.innerHTML = `<p class="field-label">Suggested <span class="expense-suggested-tag">from your supplier emails · needs your OK</span></p>` +
      supplierSuggestions.map((o) => `
        <article class="ops-row expense-row expense-suggested-row">
          <div>
            <strong>${esc(o.suggestion.category)} · ${expenseMoney(o.suggestion.amount)}</strong>
            <p>${esc(o.suggestion.vendor)} · ${esc(o.suggestion.notes)}</p>
            <small>${esc(formatDate(o.suggestion.date))} · not in your expenses yet</small>
          </div>
          <div class="ops-row-actions">
            <button type="button" class="primary-btn" data-suggest-add="${esc(o.key)}">Review &amp; add</button>
            <button type="button" class="danger-text" data-suggest-dismiss="${esc(o.key)}">Dismiss</button>
          </div>
        </article>`).join("");
    box.hidden = false;
  }
  async function loadSupplierSuggestions() {
    if (!$("expenseSuggested")) return;
    if (!ownerPinValue() || window.RPC_DEVICE_ACCESS?.isHidden("accounting")) { supplierSuggestions = []; renderSupplierSuggestions(); return; }
    try {
      await sorinCall({ action: "supplierScan" }).catch(() => null); // the server checks at most every 10 minutes
      supplierSuggestions = (await sorinCall({ action: "supplierOrders" })).orders || [];
    } catch (_) { supplierSuggestions = []; }
    renderSupplierSuggestions();
  }
  async function handleSuggestedClick(event) {
    const add = event.target.closest("[data-suggest-add]");
    const dismiss = event.target.closest("[data-suggest-dismiss]");
    if (add) {
      const order = supplierSuggestions.find((o) => o.key === add.dataset.suggestAdd);
      if (!order) return;
      openNewExpenseForm();
      const s = order.suggestion;
      $("expenseDate").value = s.date;
      $("expenseCategory").value = s.category;
      $("expenseVendor").value = s.vendor;
      $("expenseAmount").value = s.amount;
      $("expenseNotes").value = s.notes;
    } else if (dismiss) {
      if (!confirm("Dismiss this suggestion? It won't be suggested again.")) return;
      try { supplierSuggestions = (await sorinCall({ action: "supplierDismiss", key: dismiss.dataset.suggestDismiss })).orders || []; } catch (_) { /* keep the list */ }
      renderSupplierSuggestions();
    }
  }

  let expensesLoadInFlight = null;
  function loadExpenses() {
    if (expensesLoadInFlight) return expensesLoadInFlight;
    expensesLoadInFlight = (async () => {
      try {
        const data = await expensesApi({ action: "listExpenses" });
        setExpenses(data.expenses || []);
        setRepairSpend(data.repairs, true);
        await migrateLegacyExpenses();
        renderExpenses();
        loadSupplierSuggestions();
      } catch (err) {
        console.warn("Couldn't sync expenses:", err);
        notifyExpenseError("Couldn't sync expenses — showing this device's last saved copy.");
      } finally {
        expensesLoadInFlight = null;
      }
    })();
    return expensesLoadInFlight;
  }

  // One-time upload of expenses recorded before they synced through the
  // server. Original ids are kept (ON CONFLICT DO NOTHING server-side), so a
  // retry after partial failure can't duplicate records.
  async function migrateLegacyExpenses() {
    let raw = "";
    try { raw = localStorage.getItem(LEGACY_EXPENSES_KEY) || ""; } catch (_) { return; }
    if (!raw) return;
    let legacy = [];
    try { legacy = JSON.parse(raw) || []; } catch (_) { legacy = []; }
    const known = new Set(app.EXPENSES.map((item) => item.id));
    for (const item of legacy) {
      if (!item || !item.id || known.has(item.id) || !item.date) continue;
      await expensesApi({ action: "addExpense", ...item });
    }
    const data = await expensesApi({ action: "listExpenses" });
    setExpenses(data.expenses || []);
    try {
      localStorage.setItem(LEGACY_EXPENSES_KEY + "_backup", raw);
      localStorage.removeItem(LEGACY_EXPENSES_KEY);
    } catch (_) { /* storage unavailable */ }
  }

  function initExpenses() {
    bindExpenseFormOnce();
    renderExpenses();
    loadExpenses();
  }

  function bindExpenseFormOnce() {
    const form = $("expenseForm");
    if (!form || form.dataset.bound) return;
    form.dataset.bound = "true";

    $("expenseNewBtn")?.addEventListener("click", openNewExpenseForm);
    $("closeExpenseFormModal")?.addEventListener("click", closeExpenseForm);
    $("expenseCancelBtn")?.addEventListener("click", closeExpenseForm);
    $("expenseSubmit")?.addEventListener("click", saveExpenseForm);
    $("expenseCollectionForm")?.addEventListener("submit", saveExpenseCollection);
    $("closeExpenseCollectionModal")?.addEventListener("click", closeExpenseCollections);
    $("expenseCollectionDone")?.addEventListener("click", closeExpenseCollections);
    $("expenseCollectionFill")?.addEventListener("click", () => {
      const expense = app.EXPENSES.find((item) => item.id === app.collectionExpenseId);
      if (expense) $("expenseCollectionAmount").value = remainingAmount(expense).toFixed(2);
    });
    $("expenseCollectionHistory")?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-collection-undo]");
      if (!button || app.collectionBusy) return;
      changeExpenseCollection({ action: "undoExpenseCollection", id: app.collectionExpenseId, collectionId: button.dataset.collectionUndo });
    });
    $("expenseCollectionModal")?.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); closeExpenseCollections(); }
      if (event.key !== "Tab") return;
      const focusable = [...$("expenseCollectionModal").querySelectorAll("button, input, textarea")].filter((el) => !el.disabled && el.getClientRects().length);
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    });
    // Backdrop clicks deliberately do NOT close modals: these are data-entry
    // sheets used on a shop tablet, and one stray tap outside the panel used to
    // throw away a half-filled form. Closing is always an explicit action — the
    // X, Cancel/Done, or Escape.

    $("expenseSearch")?.addEventListener("input", () => {
      app.expenseSearchQuery = ($("expenseSearch").value || "").trim().toLowerCase();
      const clearBtn = $("clearExpenseSearch");
      if (clearBtn) clearBtn.hidden = !app.expenseSearchQuery;
      renderExpenses();
    });
    $("clearExpenseSearch")?.addEventListener("click", () => {
      $("expenseSearch").value = "";
      app.expenseSearchQuery = "";
      $("clearExpenseSearch").hidden = true;
      renderExpenses();
    });

    $("expenseList")?.addEventListener("click", handleExpenseListClick);
    $("expenseSuggested")?.addEventListener("click", handleSuggestedClick);
    window.addEventListener("rpc-owner-mode-change", loadSupplierSuggestions);
    $("expenseReclaimList")?.addEventListener("click", handleExpenseListClick);
    $("expenseCategorySelect")?.addEventListener("change", (event) => {
      app.expenseCategoryFilter = event.target.value;
      renderExpenses();
    });
    $("expensePeriodType")?.addEventListener("change", (event) => setExpensePeriod(event.target.value));
    $("expensePeriodSelect")?.addEventListener("change", (e) => setExpensePeriod(app.expensePeriodType, e.target.value));
    $("expensePeriodPrev")?.addEventListener("click", () => setExpensePeriod(app.expensePeriodType, stepPeriod(app.expensePeriodType, app.expensePeriodKey, -1)));
    $("expensePeriodNext")?.addEventListener("click", () => setExpensePeriod(app.expensePeriodType, stepPeriod(app.expensePeriodType, app.expensePeriodKey, 1)));

    $("expenseCashReclaim")?.addEventListener("change", syncReclaimFieldsVisibility);
    $("expenseRepair")?.addEventListener("input", renderRepairHint);
    $("expenseRepair")?.addEventListener("focus", renderRepairOptions);
    // Repairs load lazily (on the Repairs page); the picker needs them.
    window.addEventListener("rpc-tickets", () => {
      if ($("expenseFormModal")?.hidden) return;
      renderRepairOptions();
      const input = $("expenseRepair");
      // An expense opened before the list arrived: fill in the repair's name.
      if (input && input.dataset.repairId && /^#\S+$/.test(input.value.trim())) {
        const t = repairTickets().find((x) => x.id === input.dataset.repairId);
        if (t) input.value = `#${t.id} — ${repairLabel(t)}`;
      }
      renderRepairHint();
    });
    form.querySelectorAll("[data-reclaim-preset]").forEach((btn) => {
      btn.addEventListener("click", () => applyReclaimPreset(btn.dataset.reclaimPreset));
    });
  }

  function openNewExpenseForm() {
    app.editingExpenseId = null;
    $("expenseFormTitle").textContent = "Add expense";
    $("expenseId").value = "";
    $("expenseDate").valueAsDate = new Date();
    $("expenseCategory").value = "Parts";
    $("expenseVendor").value = "";
    $("expenseAmount").value = "";
    $("expenseNotes").value = "";
    setRepairField(null);
    if ($("expenseCashReclaim")) $("expenseCashReclaim").checked = false;
    if ($("expenseReclaimFrom")) $("expenseReclaimFrom").value = lastReclaimFrom();
    if ($("expenseReclaimDue")) $("expenseReclaimDue").value = "";
    renderReclaimFromOptions();
    syncReclaimFieldsVisibility();
    const msg = $("expenseMessage");
    if (msg) { msg.hidden = true; msg.textContent = ""; }
    $("expenseFormModal").hidden = false;
    $("expenseVendor")?.focus();
  }

  // Pre-fill "collect back from" with whoever was last reclaimed from, since
  // in practice that's the same other business nearly every time.
  function lastReclaimFrom() {
    const recent = readExpenses()
      .filter((item) => item.cashReclaim && String(item.reclaimFrom || "").trim())
      .sort((a, b) => String(b.created || "").localeCompare(String(a.created || "")));
    return recent.length ? recent[0].reclaimFrom : "";
  }
  // Lets other modules (assets/parts-orders.js, auto-creating a cash-reclaim
  // expense for a pending-collection shipment) default "collect back from"
  // the same way the manual Add Expense form does.
  window.RPC_LAST_RECLAIM_FROM = lastReclaimFrom;

  function editExpense(expense) {
    if (!expense) return;
    app.editingExpenseId = expense.id;
    $("expenseFormTitle").textContent = "Edit expense";
    $("expenseId").value = expense.id;
    $("expenseDate").value = expense.date || "";
    $("expenseCategory").value = expense.category || "Other";
    $("expenseVendor").value = expense.vendor || "";
    $("expenseAmount").value = expense.amount || "";
    $("expenseNotes").value = expense.notes || "";
    setRepairField(expense);
    if ($("expenseCashReclaim")) $("expenseCashReclaim").checked = !!expense.cashReclaim;
    if ($("expenseReclaimFrom")) $("expenseReclaimFrom").value = expense.reclaimFrom || "";
    if ($("expenseReclaimDue")) $("expenseReclaimDue").value = expense.reclaimDueAt ? app.toDatetimeLocal(expense.reclaimDueAt) : "";
    renderReclaimFromOptions();
    syncReclaimFieldsVisibility();
    const msg = $("expenseMessage");
    if (msg) { msg.hidden = true; msg.textContent = ""; }
    $("expenseFormModal").hidden = false;
    $("expenseVendor")?.focus();
  }

  function closeExpenseForm() {
    $("expenseFormModal").hidden = true;
    app.editingExpenseId = null;
    // A suggestion that was just saved as an expense drops off the list.
    if (supplierSuggestions.length) setTimeout(loadSupplierSuggestions, 600);
  }

  async function saveExpenseForm() {
    const date = $("expenseDate")?.value || "";
    const amount = Number($("expenseAmount")?.value || 0);
    const msg = $("expenseMessage");
    if (!date || !amount || amount < 0) {
      if (msg) { msg.textContent = "Add a valid date and amount."; msg.hidden = false; }
      return;
    }
    const cashReclaim = !!$("expenseCashReclaim")?.checked;
    const reclaimDueLocal = $("expenseReclaimDue")?.value || "";
    const payload = {
      date,
      category: $("expenseCategory")?.value || "Other",
      vendor: ($("expenseVendor")?.value || "").trim(),
      amount,
      notes: ($("expenseNotes")?.value || "").trim(),
      cashReclaim,
      reclaimFrom: cashReclaim ? ($("expenseReclaimFrom")?.value || "").trim() : "",
      reclaimDueAt: cashReclaim && reclaimDueLocal ? new Date(reclaimDueLocal).toISOString() : null,
    };
    const repairInput = $("expenseRepair");
    if (repairInput && !repairInput.disabled) {
      const typed = repairInput.value.trim();
      const found = typed ? repairFromInput(typed) : null;
      if (typed && !found) {
        if (msg) { msg.textContent = "Pick the repair from the list, or type its repair number."; msg.hidden = false; }
        return;
      }
      payload.repairId = found ? found.id : "";
    }
    const submitBtn = $("expenseSubmit");
    const originalLabel = submitBtn?.textContent;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Saving…"; }
    try {
      const data = app.editingExpenseId
        ? await expensesApi({ action: "updateExpense", id: app.editingExpenseId, ...payload })
        : await expensesApi({ action: "addExpense", ...payload });
      setExpenses(
        app.editingExpenseId
          ? app.EXPENSES.map((item) => (item.id === data.expense.id ? data.expense : item))
          : [data.expense].concat(app.EXPENSES)
      );
      setRepairSpend(data.repairs);
    } catch (err) {
      if (msg) { msg.textContent = "Couldn't save the expense: " + err.message; msg.hidden = false; }
      return;
    } finally {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = originalLabel; }
    }
    closeExpenseForm();
    renderExpenses();
    refreshExpenseDependents();
    // Other repairs' totals may have changed too (an expense moved off one).
    loadExpenses();
  }

  async function handleExpenseListClick(event) {
    const editBtn = event.target.closest("[data-expense-edit]");
    const deleteBtn = event.target.closest("[data-expense-delete]");
    const collectBtn = event.target.closest("[data-expense-collect]");
    const settleBtn = event.target.closest("[data-expense-settle]");
    if (settleBtn) {
      await settleExpenseFromList(settleBtn.dataset.expenseSettle, settleBtn.dataset.undo === "true");
      return;
    }
    const repairBtn = event.target.closest("[data-expense-repair]");
    if (repairBtn) {
      if (typeof window.RPC_OPEN_TICKET_BY_ID === "function") window.RPC_OPEN_TICKET_BY_ID(repairBtn.dataset.expenseRepair);
      return;
    }
    const remindBtn = event.target.closest("[data-expense-remind]");
    if (remindBtn) {
      openReminderForExpense(readExpenses().find((item) => item.id === remindBtn.dataset.expenseRemind));
      return;
    }
    if (collectBtn) {
      openExpenseCollections(readExpenses().find((item) => item.id === collectBtn.dataset.expenseCollect));
      return;
    }
    if (editBtn) {
      editExpense(readExpenses().find((item) => item.id === editBtn.dataset.expenseEdit));
      return;
    }
    if (!deleteBtn) return;
    if (!window.confirm("Delete this expense?")) return;
    const id = deleteBtn.dataset.expenseDelete;
    try {
      await expensesApi({ action: "deleteExpense", id });
      setExpenses(app.EXPENSES.filter((item) => item.id !== id));
      renderExpenses();
      if (typeof window.RPC_REFRESH_REMINDERS === "function") window.RPC_REFRESH_REMINDERS();
    } catch (err) {
      notifyExpenseError("Couldn't delete expense: " + err.message);
    }
  }

  // The "collect this back" block only matters once the box is ticked, and an
  // expense already recorded as collected shouldn't offer a future reminder
  // date it will never fire on — so that row only appears when relevant.
  function syncReclaimFieldsVisibility() {
    const on = !!$("expenseCashReclaim")?.checked;
    const box = $("expenseReclaimFields");
    if (box) box.hidden = !on;
    if (on && !$("expenseReclaimDue")?.value && !app.editingExpenseId) applyReclaimPreset("week");
  }

  function applyReclaimPreset(preset) {
    const input = $("expenseReclaimDue");
    if (!input) return;
    if (preset === "none") { input.value = ""; return; }
    const d = new Date();
    if (preset === "tomorrow") d.setDate(d.getDate() + 1);
    else if (preset === "week") d.setDate(d.getDate() + 7);
    else if (preset === "month") d.setMonth(d.getMonth() + 1);
    d.setHours(9, 0, 0, 0);
    input.value = app.toDatetimeLocal(d);
  }

  // Offer the places cash has been reclaimed from before — the owner's other
  // business is usually the same name every time.
  function renderReclaimFromOptions() {
    const list = $("expenseReclaimFromOptions");
    if (!list) return;
    const names = Array.from(new Set(
      readExpenses().map((item) => String(item.reclaimFrom || "").trim()).filter(Boolean)
    )).sort((a, b) => a.localeCompare(b));
    list.innerHTML = names.map((name) => `<option value="${esc(name)}"></option>`).join("");
  }

  function outstandingReclaims(expenses) {
    return expenses.filter((item) => item.cashReclaim && remainingAmount(item) > 0);
  }

  // "Create reminder" on an expense row: opens the ordinary reminder form
  // pre-filled from that expense, so the popup that fires later already says
  // what the money was for. Money already flagged as owed gets a "collect"
  // title; anything else gets a plain follow-up.
  function openReminderForExpense(expense) {
    if (!expense) return;
    app.openNewReminderForm();
    const owed = expense.cashReclaim && remainingAmount(expense) > 0;
    const who = String(expense.reclaimFrom || "").trim();
    const title = owed
      ? `Collect ${expenseMoney(remainingAmount(expense))} cash back${who ? " from " + who : ""}`
      : `${expense.category || "Expense"} ${money(expense.amount)}${expense.vendor ? " — " + expense.vendor : ""}`;
    const titleInput = $("reminderTitleInput");
    if (titleInput) titleInput.value = title;
    const notesInput = $("reminderNotes");
    if (notesInput) {
      notesInput.value = [`Expense from ${formatDate(expense.date)}.`, expense.notes].filter(Boolean).join(" ");
    }
    if (owed && $("reminderPriority")) $("reminderPriority").value = "urgent";
    // Default to a time rather than leaving it blank — a reminder with no due
    // time never pops up, which is the whole point of pressing this button.
    app.applyReminderPreset("tomorrow");
    app.checkReminderDuplicate();
    $("reminderDueDisplay")?.focus();
  }

  // Other tabs (e.g. Leads → "Remind") open the same reminder form pre-filled.
  // `date` (YYYY-MM-DD) sets the due time to 9 AM that day when it's still ahead;
  // otherwise it defaults to tomorrow 9 AM so the reminder actually pops up.
  window.RPC_AGENDA_API = remindersApi;
  window.RPC_EDIT_REMINDER = async (id) => {
    app.bindReminderFormOnce();
    await app.loadReminders();
    await app.loadReminderTechnicians();
    app.editReminder(app.REMINDERS.find(r => r.id === id));
  };
  window.RPC_NEW_REMINDER = ({ title = "", notes = "", date = "" } = {}) => {
    app.openNewReminderForm();
    $("reminderTitleInput").value = title;
    $("reminderNotes").value = notes;
    const due = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + "T09:00") : null;
    if (due && !isNaN(due) && due > new Date()) {
      $("reminderDue").value = app.toDatetimeLocal(due);
      app.syncReminderDueDisplay();
    } else app.applyReminderPreset("tomorrow");
    app.checkReminderDuplicate();
    $("reminderDueDisplay")?.focus();
  };

  function readExpenses() {
    return app.EXPENSES;
  }

  function filteredExpenses(expenses) {
    return expenses.filter((item) => {
      if (app.expenseCategoryFilter !== "all" && item.category !== app.expenseCategoryFilter) return false;
      if (!app.expenseSearchQuery) return true;
      const repair = item.repairId ? app.REPAIR_SPEND[item.repairId] : null;
      return [item.vendor, item.notes, item.category, item.repairId, repair?.device, repair?.customerName].some((v) =>
        String(v || "").toLowerCase().includes(app.expenseSearchQuery)
      );
    });
  }

  // ---- Expense periods (dates are the expense's own YYYY-MM-DD, so no time-zone shifts) ----
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  function localToday() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  function periodKeyOf(date, type) {
    const ymd = String(date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return "";
    if (type === "day") return ymd;
    if (type === "month") return ymd.slice(0, 7);
    if (type === "quarter") return `${ymd.slice(0, 4)}-Q${Math.ceil(Number(ymd.slice(5, 7)) / 3)}`;
    return "all";
  }
  function stepPeriod(type, key, by) {
    if (type === "day") {
      const d = new Date(key + "T12:00:00");
      d.setDate(d.getDate() + by);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
    if (type === "month") {
      let y = Number(key.slice(0, 4)), m = Number(key.slice(5, 7)) + by;
      while (m < 1) { m += 12; y--; } while (m > 12) { m -= 12; y++; }
      return `${y}-${String(m).padStart(2, "0")}`;
    }
    let y = Number(key.slice(0, 4)), q = Number(key.slice(6)) + by;
    while (q < 1) { q += 4; y--; } while (q > 4) { q -= 4; y++; }
    return `${y}-Q${q}`;
  }
  function periodLabel(type, key) {
    if (type === "all") return "All time";
    const current = periodKeyOf(localToday(), type) === key;
    if (type === "day") return current ? "Today" : formatDate(key);
    if (type === "month") return current ? "This month" : `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
    const q = Number(key.slice(6));
    const span = `${MONTHS[(q - 1) * 3].slice(0, 3)}–${MONTHS[(q - 1) * 3 + 2].slice(0, 3)}`;
    return current ? `This quarter (${span})` : `Q${q} ${key.slice(0, 4)} (${span})`;
  }
  // The choices in the picker: every period that has expenses, plus the current one, newest first.
  function renderExpensePeriodControls(expenses) {
    const periodType = $("expensePeriodType");
    if (periodType) periodType.value = app.expensePeriodType;
    const nav = $("expensePeriodNav");
    const select = $("expensePeriodSelect");
    if (!nav || !select) return;
    nav.hidden = app.expensePeriodType === "all";
    if (app.expensePeriodType === "all") return;
    const totals = {};
    for (const e of expenses) { const k = periodKeyOf(e.date, app.expensePeriodType); if (k) totals[k] = (totals[k] || 0) + Number(e.amount || 0); }
    const keys = new Set([...Object.keys(totals), periodKeyOf(localToday(), app.expensePeriodType), app.expensePeriodKey]);
    const sorted = [...keys].filter(Boolean).sort().reverse().slice(0, app.expensePeriodType === "day" ? 120 : 60);
    if (!sorted.includes(app.expensePeriodKey)) sorted.unshift(app.expensePeriodKey);
    select.innerHTML = sorted.map((k) => `<option value="${esc(k)}" ${k === app.expensePeriodKey ? "selected" : ""}>${esc(periodLabel(app.expensePeriodType, k))}${totals[k] ? " · " + esc(expenseMoney(totals[k])) : ""}</option>`).join("");
    $("expensePeriodNext").disabled = app.expensePeriodKey >= periodKeyOf(localToday(), app.expensePeriodType);
  }
  function setExpensePeriod(type, key) {
    app.expensePeriodType = type;
    try { localStorage.setItem(EXPENSE_PERIOD_KEY, type); } catch (_) { /* private mode */ }
    app.expensePeriodKey = type === "all" ? "" : (key || periodKeyOf(localToday(), type));
    renderExpenses();
  }

  function categoryTotals(expenses) {
    const totals = {};
    expenses.forEach((item) => {
      totals[item.category] = (totals[item.category] || 0) + Number(item.amount || 0);
    });
    return totals;
  }

  function renderExpenseCategories(totals) {
    const select = $("expenseCategorySelect");
    if (!select) return;
    const used = EXPENSE_CATEGORIES.filter((category) => totals[category] || category === app.expenseCategoryFilter);
    select.innerHTML = '<option value="all">All categories</option>' +
      used.map((category) => `<option value="${esc(category)}">${esc(category)}</option>`).join("");
    select.value = app.expenseCategoryFilter;
  }

  function renderExpenseBreakdown(totals) {
    const box = $("expenseBreakdown");
    if (!box) return;
    const entries = Object.entries(totals).sort((a, b) => b[1] - a[1]);
    box.innerHTML = entries.length
      ? entries.map(([cat, total]) =>
          `<div class="expense-breakdown-item"><span>${esc(cat)}</span><strong>${money(total)}</strong></div>`
        ).join("")
      : "";
  }

  function reclaimBadgeHtml(item) {
    if (!item.cashReclaim) return "";
    const who = item.reclaimFrom || "the other business";
    if (item.reclaimedAt) {
      return `<span class="reclaim-badge is-settled"><svg class="icon" aria-hidden="true"><use href="#i-check"></use></svg>Fully collected from ${esc(who)}</span>`;
    }
    const due = item.reclaimDueAt ? " · due " + esc(reclaimDueShort(item.reclaimDueAt)) : "";
    return `<span class="reclaim-badge"><svg class="icon" aria-hidden="true"><use href="#i-cash"></use></svg>${expenseMoney(collectedAmount(item))} collected · ${expenseMoney(remainingAmount(item))} owed by ${esc(who)}${due}</span>`;
  }

  function reclaimDueShort(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const diff = app.calendarDayDiff(d, new Date());
    if (diff < 0) return `${Math.abs(diff)}d overdue`;
    if (diff === 0) return "today";
    if (diff === 1) return "tomorrow";
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  // Running total of cash the shop has fronted and not yet got back. Sits
  // above the expense list because it's the number the owner actually chases.
  function renderReclaimStrip(expenses) {
    const strip = $("expenseReclaimStrip");
    if (!strip) return;
    const owed = outstandingReclaims(expenses);
    strip.hidden = !owed.length;
    if (!owed.length) return;
    const total = owed.reduce((sum, item) => sum + remainingAmount(item), 0);
    const totalEl = $("expenseReclaimTotal");
    if (totalEl) totalEl.textContent = expenseMoney(total);
    const countEl = $("expenseReclaimCount");
    if (countEl) countEl.textContent = `${owed.length} expense${owed.length === 1 ? "" : "s"}`;
    const listEl = $("expenseReclaimList");
    if (!listEl) return;
    // Anything with a collect-by date first, soonest first; undated after.
    const sorted = owed.slice().sort((a, b) => {
      if (!a.reclaimDueAt && !b.reclaimDueAt) return String(b.date).localeCompare(String(a.date));
      if (!a.reclaimDueAt) return 1;
      if (!b.reclaimDueAt) return -1;
      return new Date(a.reclaimDueAt) - new Date(b.reclaimDueAt);
    });
    listEl.innerHTML = sorted.map((item) => {
      const overdue = item.reclaimDueAt && new Date(item.reclaimDueAt).getTime() < Date.now();
      return `
        <div class="reclaim-strip-row${overdue ? " is-overdue" : ""}">
          <div class="reclaim-strip-main">
            <strong>${expenseMoney(remainingAmount(item))} remaining</strong>
            <span>from ${esc(item.reclaimFrom || "the other business")}</span>
            <small>${expenseMoney(collectedAmount(item))} collected of ${expenseMoney(item.amount)} · ${esc(item.category)}${item.vendor ? " · " + esc(item.vendor) : ""} · ${esc(formatDate(item.date))}${item.reclaimDueAt ? " · due " + esc(reclaimDueShort(item.reclaimDueAt)) : ""}</small>
          </div>
          <div class="reclaim-collection-actions">${collectionButtons(item)}</div>
        </div>`;
    }).join("");
  }

  function renderExpenses() {
    const list = $("expenseList");
    const total = $("expenseMonthTotal");
    const count = $("expenseCount");
    if (!list && !total) return;
    const expenses = readExpenses().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    if (app.expensePeriodType !== "all" && !app.expensePeriodKey) app.expensePeriodKey = periodKeyOf(localToday(), app.expensePeriodType);
    // The chosen day / month / quarter (or everything): total, breakdown, chips and list all follow it.
    const monthExpenses = app.expensePeriodType === "all" ? expenses : expenses.filter((item) => periodKeyOf(item.date, app.expensePeriodType) === app.expensePeriodKey);
    const monthTotal = monthExpenses.reduce((sum, item) => sum + Number(item.amount || 0), 0);
    if (total) total.textContent = expenseMoney(monthTotal);
    const title = $("expensesTitle");
    if (title) title.textContent = periodLabel(app.expensePeriodType, app.expensePeriodKey);
    renderExpensePeriodControls(expenses);

    const totals = categoryTotals(monthExpenses);
    renderExpenseCategories(totals);
    renderExpenseBreakdown(totals);
    renderReclaimStrip(expenses);
    renderReclaimFromOptions();

    const visible = filteredExpenses(monthExpenses);
    if (count) {
      const where = app.expensePeriodType === "all" ? "" : ` · ${periodLabel(app.expensePeriodType, app.expensePeriodKey)}`;
      count.textContent = !expenses.length ? "No expenses yet"
        : !monthExpenses.length ? `No expenses${where ? " for " + periodLabel(app.expensePeriodType, app.expensePeriodKey).replace(/^This/, "this").replace(/^Today$/, "today") : ""} — try another period or All time`
        : `${visible.length} of ${monthExpenses.length} expense${monthExpenses.length === 1 ? "" : "s"}${where}`;
    }
    if (list) {
      list.innerHTML = visible.length ? visible.map((item) => `
        <article class="ops-row expense-row${item.cashReclaim && !item.reclaimedAt ? " is-owed" : ""}">
          <div>
            <strong>${esc(item.category)} · ${expenseMoney(item.amount)}</strong>
            <p>${esc(item.vendor || "No vendor")}</p>
            <small>${esc(formatDate(item.date))}${item.notes ? " · " + esc(item.notes) : ""}</small>
            ${repairLinkHtml(item)}
            ${reclaimBadgeHtml(item)}
          </div>
          <div class="ops-row-actions">
            ${item.cashReclaim ? collectionButtons(item) : ""}
            <button type="button" class="expense-remind-btn" data-expense-remind="${esc(item.id)}">Create reminder</button>
            <button type="button" data-expense-edit="${esc(item.id)}">Edit</button>
            <button type="button" class="danger-text" data-expense-delete="${esc(item.id)}">Delete</button>
          </div>
        </article>
      `).join("") : `<p class="ops-empty">${expenses.length ? "No expenses match the current filters." : "No expenses recorded yet."}</p>`;
    }
  }

  return {
    initExpenses, loadExpenses, renderExpenses,
  };
};

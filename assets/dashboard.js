/* ============================================================
   Business dashboard — top-level repair shop KPIs. Reads the
   existing Check In and Inventory APIs without changing their data layer.
   ============================================================ */

(function () {
  const INTAKE_URL = "https://pricechecker-cyan.vercel.app/api/intake";
  const LS_PIN = "rpc_intake_pin";
  const GOAL_KEY = "rpc_monthly_sales_goal";
  const DAILY_GOAL_KEY = "rpc_daily_sales_goal";
  const ACTION_CARDS_KEY = "rpc_target_action_cards";
  // Pre-sync expenses store (device-local) — read once for migration only.
  const LEGACY_EXPENSES_KEY = "rpc_expenses";
  // Offline fallback: the last expense list the server returned.
  const EXPENSES_CACHE_KEY = "rpc_expenses_cache";
  const DEFAULT_MONTHLY_GOAL = 80000;
  const DEFAULT_DAILY_GOAL = 2500;
  const DEFAULT_ACTIONS = [
    { title: "Call every device marked ready for pickup", status: "todo", notes: "Turn completed repairs into collected revenue." },
    { title: "Follow up customers with outstanding balances", status: "doing", notes: "Prioritize balances due before closing." },
    { title: "Review repairs waiting more than 5 days", status: "todo", notes: "Move each ticket to its next clear step." },
    { title: "Check low-stock repair parts before closing", status: "done", notes: "Confirm parts needed for tomorrow." },
  ];
  const ACTIVE_STATUSES = new Set([
    "Received",
    "Diagnosing",
    "Waiting for Parts",
    "Part to be Ordered",
    "Part Ordered",
    "In Progress",
    "To Be Dropped by Ainsley",
    "Being Repaired by Ainsley",
    "To Be Dropped by Tyrone",
    "Being Repaired by Tyrone",
  ]);
  const FINAL_STATUSES = new Set(["Picked Up", "No Fix", "No Fix - Client Collected", "Cancelled"]);
  const $ = (id) => document.getElementById(id);

  let tickets = [];
  let inventoryItems = [];
  let monthlySales = []; // [{monthKey, totalSales, ticketCount}, ...] desc by month
  // Card takings summary from lib/card-payments.js — money already paid by
  // customers that hasn't reached the shop's own account yet.
  let cardTakings = null;
  let lastUpdated = null;
  let loadInFlight = null;
  let goalFormBound = false;

  function pin() {
    try { return localStorage.getItem(LS_PIN) || ""; }
    catch (_) { return ""; }
  }

  function monthlyGoal() {
    try {
      const saved = Number(localStorage.getItem(GOAL_KEY) || 0);
      return saved > 0 ? saved : DEFAULT_MONTHLY_GOAL;
    } catch (_) {
      return DEFAULT_MONTHLY_GOAL;
    }
  }

  function dailyGoal() {
    try {
      const saved = Number(localStorage.getItem(DAILY_GOAL_KEY) || 0);
      return saved > 0 ? saved : DEFAULT_DAILY_GOAL;
    } catch (_) {
      return DEFAULT_DAILY_GOAL;
    }
  }

  async function loadDashboard({ force = false } = {}) {
    if (loadInFlight && !force) return loadInFlight;
    loadInFlight = (async () => {
      setStatus("loading");
      const hasPin = !!pin();
      const ticketPromise = hasPin ? loadTickets() : Promise.resolve({ tickets: [], noPin: true });
      const inventoryPromise = loadInventory();
      const monthlySalesPromise = hasPin ? loadMonthlySales() : Promise.resolve({ months: [] });
      const cardTakingsPromise = hasPin ? loadCardTakings() : Promise.resolve(null);
      const [ticketData, inventoryData, monthlySalesData, cardTakingsData] = await Promise.allSettled([ticketPromise, inventoryPromise, monthlySalesPromise, cardTakingsPromise]);
      if (cardTakingsData.status === "fulfilled") cardTakings = cardTakingsData.value;

      if (ticketData.status === "fulfilled") tickets = ticketData.value.tickets || [];
      if (inventoryData.status === "fulfilled") inventoryItems = inventoryData.value.items || [];
      if (monthlySalesData.status === "fulfilled") monthlySales = monthlySalesData.value.months || [];

      render(ticketData.status === "fulfilled" ? ticketData.value : { error: true });
      lastUpdated = Date.now();
      setStatus(ticketData.status === "rejected" ? "error" : "live");
      loadInFlight = null;
    })();
    return loadInFlight;
  }

  async function loadTickets() {
    const q = new URLSearchParams({ action: "list", pin: pin(), _: Date.now() });
    const res = await fetch(INTAKE_URL + "?" + q.toString(), { method: "GET", cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Couldn't load check-ins");
    return { tickets: (data.tickets || []).map(normalizeTicket) };
  }

  async function loadCardTakings() {
    const q = new URLSearchParams({ action: "accountSummary", pin: pin(), _: Date.now() });
    const res = await fetch(INTAKE_URL + "?" + q.toString(), { method: "GET" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Rejected");
    return data.summary;
  }

  async function loadMonthlySales() {
    const q = new URLSearchParams({ action: "listMonthlySales", pin: pin(), _: Date.now() });
    const res = await fetch(INTAKE_URL + "?" + q.toString(), { method: "GET", cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Couldn't load sales history");
    return { months: data.months || [] };
  }

  async function loadInventory() {
    if (Array.isArray(window.RPC_INVENTORY_ITEMS) && window.RPC_INVENTORY_ITEMS.length) {
      return { items: window.RPC_INVENTORY_ITEMS.map(normalizeInventoryItem) };
    }
    if (typeof window.RPC_LOAD_INVENTORY === "function") {
      const data = await window.RPC_LOAD_INVENTORY({ force: false });
      return { items: (data.items || []).map(normalizeInventoryItem) };
    }
    return { items: [] };
  }

  function normalizeTicket(ticket) {
    return Object.assign({}, ticket, {
      customerName: ticket.customerName || ticket.client || "",
      issues: ticket.issues || ticket.issue || "",
      status: ticket.status || "Received",
      repairCost: Number(ticket.repairCost ?? ticket.cost ?? 0) || 0,
      amountPaid: Number(ticket.amountPaid ?? ticket.paid ?? 0) || 0,
      created: ticket.created || ticket.created_at || ticket.timestamp || ticket.updated || "",
      updated: ticket.updated || ticket.updated_at || "",
    });
  }

  function normalizeInventoryItem(item) {
    return Object.assign({}, item, {
      section: item.section || "OTHER",
      quantity: Number(item.quantity || 0),
      item: item.item || item.device || item.label || "",
    });
  }

  function render(loadState) {
    const metrics = buildMetrics();
    renderGoalEditor(metrics);
    renderKpis(metrics, loadState);
    renderFocus(metrics, loadState);
  }

  function buildMetrics() {
    const now = new Date();
    const currentMonth = monthKey(now);
    const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonth = monthKey(lastMonthDate);
    const goal = monthlyGoal();
    const salesThisMonth = tickets
      .filter((ticket) => monthKey(ticketDate(ticket)) === currentMonth)
      .reduce((sum, ticket) => sum + ticket.repairCost, 0);
    // Sourced from the durable monthly_sales ledger so this comparison
    // survives a "Clear all" — falls back to filtering live tickets only
    // if the ledger hasn't recorded that month yet (e.g. right after
    // upgrading, before the one-time backfill has run).
    const lastMonthLedgerRow = monthlySales.find((m) => m.monthKey === lastMonth);
    const salesLastMonth = lastMonthLedgerRow
      ? lastMonthLedgerRow.totalSales
      : tickets
          .filter((ticket) => monthKey(ticketDate(ticket)) === lastMonth)
          .reduce((sum, ticket) => sum + ticket.repairCost, 0);
    const activeRepairs = tickets.filter((ticket) => ACTIVE_STATUSES.has(ticket.status));
    const readyForPickup = tickets.filter((ticket) => ticket.status === "Repaired");
    const lowStockItems = inventoryItems.filter((item) => item.section !== "TOOLS" && item.quantity > 0 && item.quantity <= 1);
    const outstandingTickets = tickets
      .filter((ticket) => !FINAL_STATUSES.has(ticket.status))
      .map((ticket) => Object.assign({}, ticket, { balance: Math.max(0, ticket.repairCost - ticket.amountPaid) }))
      .filter((ticket) => ticket.balance > 0);
    const waitingOverFiveDays = activeRepairs.filter((ticket) => ageInDays(ticketDate(ticket)) > 5);

    return {
      goal,
      salesThisMonth,
      salesLastMonth,
      goalPercent: goal > 0 ? Math.min(100, Math.round((salesThisMonth / goal) * 100)) : 0,
      activeRepairs,
      readyForPickup,
      lowStockItems,
      outstandingTickets,
      outstandingBalance: outstandingTickets.reduce((sum, ticket) => sum + ticket.balance, 0),
      waitingOverFiveDays,
    };
  }

  function renderGoalEditor(metrics) {
    const input = $("dashboardGoalInput");
    const dailyInput = $("dashboardDailyGoalInput");
    const goal = Math.round((metrics && metrics.goal) || monthlyGoal() || DEFAULT_MONTHLY_GOAL);
    if (input && document.activeElement !== input) input.value = goal;
    if (dailyInput && document.activeElement !== dailyInput) dailyInput.value = Math.round(dailyGoal());
    bindGoalForm();
    renderTargetProgress();
    renderActionPlan();
  }

  // Live progress against the saved targets, shown at the top of the Targets
  // page so the numbers being chased are visible where they're set.
  function renderTargetProgress() {
    const monthSalesEl = $("targetMonthSales");
    if (!monthSalesEl) return;
    const now = new Date();
    const currentMonth = monthKey(now);
    const today = dayKey(now);
    const goal = monthlyGoal();
    const daily = dailyGoal();
    const salesThisMonth = tickets
      .filter((ticket) => monthKey(ticketDate(ticket)) === currentMonth)
      .reduce((sum, ticket) => sum + ticket.repairCost, 0);
    const salesToday = tickets
      .filter((ticket) => dayKey(ticketDate(ticket)) === today)
      .reduce((sum, ticket) => sum + ticket.repairCost, 0);

    monthSalesEl.textContent = money(salesThisMonth);
    $("targetMonthGoalLabel").textContent = "of " + money(goal);
    $("targetMonthBar").style.width = Math.min(100, goal > 0 ? Math.round((salesThisMonth / goal) * 100) : 0) + "%";

    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const daysLeft = Math.max(1, daysInMonth - now.getDate() + 1); // includes today
    const remaining = goal - salesThisMonth;
    $("targetMonthPace").textContent = remaining <= 0
      ? "Monthly target hit — everything from here is extra."
      : `${money(remaining)} to go · ${money(Math.ceil(remaining / daysLeft))}/day over the next ${daysLeft} day${daysLeft === 1 ? "" : "s"} hits it.`;

    $("targetTodaySales").textContent = money(salesToday);
    $("targetTodayGoalLabel").textContent = "of " + money(daily);
    $("targetTodayBar").style.width = Math.min(100, daily > 0 ? Math.round((salesToday / daily) * 100) : 0) + "%";
    const todayRemaining = daily - salesToday;
    $("targetTodayPace").textContent = todayRemaining <= 0
      ? "Daily target hit — great pace."
      : money(todayRemaining) + " more today to stay on pace.";

    renderMonthlySalesHistory(currentMonth);
  }

  // Past months from the durable monthly_sales ledger (assets/dashboard.js's
  // own "This month" card above already covers the current month live), each
  // shown against the month before it so trends are visible at a glance.
  function renderMonthlySalesHistory(currentMonth) {
    const list = $("targetMonthlyHistory");
    if (!list) return;
    const pastMonths = monthlySales.filter((m) => m.monthKey !== currentMonth);
    if (!pastMonths.length) {
      list.innerHTML = `<p class="ops-empty">No past months recorded yet.</p>`;
      return;
    }
    list.innerHTML = pastMonths.map((m, i) => {
      const prior = pastMonths[i + 1];
      const comparison = prior && prior.totalSales > 0
        ? `${signedPercent(m.totalSales, prior.totalSales)} vs ${monthLabel(prior.monthKey)}`
        : "No prior month to compare";
      return `<article class="ops-row target-history-row">
        <div>
          <strong>${esc(monthLabel(m.monthKey))} · ${money(m.totalSales)}</strong>
          <p>${esc(comparison)}</p>
        </div>
        <small>${m.ticketCount} ticket${m.ticketCount === 1 ? "" : "s"}</small>
      </article>`;
    }).join("");
  }

  function monthLabel(monthKeyStr) {
    const [y, m] = String(monthKeyStr).split("-").map(Number);
    if (!y || !m) return monthKeyStr;
    return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  }

  function dayKey(date) {
    if (!date || isNaN(date)) return "";
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function bindGoalForm() {
    if (goalFormBound) return;
    const form = $("dashboardGoalForm");
    if (!form) return;
    goalFormBound = true;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = $("dashboardGoalInput");
      const dailyInput = $("dashboardDailyGoalInput");
      const msg = $("dashboardGoalMessage");
      const value = Number(input?.value || 0);
      const dailyValue = Number(dailyInput?.value || 0);
      if (!value || value < 0) {
        if (msg) msg.textContent = "Enter a monthly target greater than 0.";
        return;
      }
      if (!dailyValue || dailyValue < 0) {
        if (msg) msg.textContent = "Enter a daily target greater than 0.";
        return;
      }
      try {
        localStorage.setItem(GOAL_KEY, String(Math.round(value)));
        localStorage.setItem(DAILY_GOAL_KEY, String(Math.round(dailyValue)));
      } catch (_) {}
      if (msg) msg.textContent = "Targets saved.";
      render({});
    });
  }

  function renderActionPlan() {
    renderActionBoard();
  }

  function renderActionBoard() {
    const board = $("targetActionBoard");
    if (!board) return;
    const cards = readActionCards();
    const columns = [
      { key: "todo", label: "To do" },
      { key: "doing", label: "Doing" },
      { key: "done", label: "Done" },
    ];
    board.innerHTML = columns.map((column) => {
      const items = cards.filter((card) => card.status === column.key);
      const clearBtn = column.key === "done" && items.length
        ? `<button type="button" class="target-clear-done" data-action-clear-done>Clear</button>`
        : "";
      const composer = column.key === "todo" ? targetTodoComposerHtml() : "";
      return `<section class="target-board-column">
        <div class="target-board-heading"><span>${esc(column.label)}</span><b>${items.length}</b>${clearBtn}</div>
        <div class="target-board-cards">
          ${composer}
          ${items.length ? items.map(actionCardHtml).join("") : `<p class="ops-empty">No cards yet.</p>`}
        </div>
      </section>`;
    }).join("");
    board.querySelector("[data-action-add-form]")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const title = (form.querySelector("[data-action-add-title]")?.value || "").trim();
      const notes = (form.querySelector("[data-action-add-notes]")?.value || "").trim();
      const message = form.querySelector("[data-action-add-message]");
      if (!title) {
        if (message) message.textContent = "Add a title first.";
        form.querySelector("[data-action-add-title]")?.focus();
        return;
      }
      addActionCard({ title, notes, status: "todo" });
    });
    board.querySelectorAll("[data-action-move]").forEach((btn) => {
      btn.addEventListener("click", () => updateActionCard(btn.dataset.actionId, { status: btn.dataset.actionMove }));
    });
    board.querySelectorAll("[data-action-delete]").forEach((btn) => {
      btn.addEventListener("click", () => deleteActionCard(btn.dataset.actionDelete));
    });
    board.querySelector("[data-action-clear-done]")?.addEventListener("click", () => {
      writeJson(ACTION_CARDS_KEY, readActionCards().filter((card) => card.status !== "done"));
      renderActionPlan();
    });
  }

  function targetTodoComposerHtml() {
    return `<form class="target-inline-composer" data-action-add-form>
      <input class="target-inline-title" data-action-add-title type="text" autocomplete="off" placeholder="Add a to-do..." aria-label="New to-do title" />
      <textarea class="target-inline-notes" data-action-add-notes rows="2" placeholder="Add a note" aria-label="New to-do note"></textarea>
      <div class="target-inline-actions">
        <p class="dashboard-target-message" data-action-add-message aria-live="polite"></p>
        <button type="submit" class="ghost-btn target-inline-add"><svg class="icon"><use href="#i-plus"></use></svg>Add</button>
      </div>
    </form>`;
  }

  function actionCardHtml(card) {
    const moveButtons = [
      ["todo", "To do"],
      ["doing", "Doing"],
      ["done", "Done"],
    ].filter(([status]) => status !== card.status);
    const age = card.created ? ageInDays(new Date(card.created)) : 0;
    const ageLabel = age >= 1 ? `<small class="target-card-age">${age >= 2 ? Math.floor(age) + " days" : "1 day"} old</small>` : "";
    return `<article class="target-action-card">
      <strong>${esc(card.title)}</strong>
      ${card.notes ? `<p>${esc(card.notes)}</p>` : ""}
      ${ageLabel}
      <div class="target-card-actions">
        ${moveButtons.map(([status, label]) => `<button type="button" data-action-id="${esc(card.id)}" data-action-move="${esc(status)}">${esc(label)}</button>`).join("")}
        <button type="button" class="danger-text" data-action-delete="${esc(card.id)}">Delete</button>
      </div>
    </article>`;
  }

  function readActionCards() {
    const saved = readJson(ACTION_CARDS_KEY, null);
    if (Array.isArray(saved)) return saved;
    const seeded = DEFAULT_ACTIONS.map((card) => Object.assign({ id: uid(), created: new Date().toISOString() }, card));
    writeJson(ACTION_CARDS_KEY, seeded);
    return seeded;
  }

  function addActionCard(card) {
    const title = String(card.title || "").trim();
    if (!title) return;
    const cards = readActionCards();
    cards.unshift({
      id: uid(),
      title,
      notes: String(card.notes || "").trim(),
      status: card.status || "todo",
      created: new Date().toISOString(),
    });
    writeJson(ACTION_CARDS_KEY, cards);
    renderActionPlan();
  }

  function updateActionCard(id, patch) {
    if (!id) return;
    writeJson(ACTION_CARDS_KEY, readActionCards().map((card) => card.id === id ? Object.assign({}, card, patch) : card));
    renderActionPlan();
  }

  function deleteActionCard(id) {
    if (!id) return;
    writeJson(ACTION_CARDS_KEY, readActionCards().filter((card) => card.id !== id));
    renderActionPlan();
  }

  function safeLocalStorageGet(key) {
    try { return localStorage.getItem(key) || ""; }
    catch (_) { return ""; }
  }

  const EXPENSE_CATEGORIES = ["Parts", "Tools", "Rent", "Utilities", "Marketing", "Other"];
  let expenseSearchQuery = "";
  // Which period the Expenses list, total and breakdown show: a day, a month
  // or a quarter (key "YYYY-MM-DD" / "YYYY-MM" / "YYYY-Qn"), or all time.
  // Remembered on this device; it opens on the current period of that kind.
  const EXPENSE_PERIOD_KEY = "rpc_expense_period_type";
  let expensePeriodType = (() => { try { return ["day", "month", "quarter", "all"].includes(localStorage.getItem(EXPENSE_PERIOD_KEY)) ? localStorage.getItem(EXPENSE_PERIOD_KEY) : "month"; } catch (_) { return "month"; } })();
  let expensePeriodKey = "";
  let expenseCategoryFilter = "all";
  let editingExpenseId = null;
  let collectionExpenseId = null;
  let collectionRequestId = null;
  let collectionBusy = false;
  let collectionTrigger = null;
  const savingCollections = new Set();

  function collectionButtons(expense) {
    const id = esc(expense.id);
    if (remainingAmount(expense) <= 0) {
      return `<button type="button" data-expense-settle="${id}" data-undo="true">Undo collected</button>`;
    }
    return `<button type="button" class="reclaim-collect-btn" data-expense-settle="${id}">Fully collected</button>
      <button type="button" class="reclaim-collect-btn" data-expense-collect="${id}">Partial collection</button>`;
  }

  async function settleExpenseFromList(id, undo) {
    if (savingCollections.has(id)) return;
    savingCollections.add(id);
    const buttons = [...document.querySelectorAll("[data-expense-settle], [data-expense-collect]")]
      .filter((button) => (button.dataset.expenseSettle || button.dataset.expenseCollect) === id);
    buttons.forEach((button) => { button.disabled = true; });
    try {
      const data = await expensesApi({ action: "updateExpense", id, reclaimed: !undo });
      setExpenses(EXPENSES.map((item) => item.id === id ? data.expense : item));
      renderExpenses();
      refreshExpenseDependents();
      if (typeof window.RPC_TOAST === "function") {
        window.RPC_TOAST(undo ? "Last collection and bank withdrawal undone" : "Fully collected · bank withdrawal recorded", { tone: "info", duration: 3000 });
      }
    } catch (err) {
      notifyExpenseError("Couldn't update collection: " + err.message);
    } finally {
      savingCollections.delete(id);
      buttons.forEach((button) => { button.disabled = false; });
    }
  }

  function expenseMoney(value) {
    return "$" + Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function collectedAmount(expense) {
    return Number(expense.collectedAmount ?? (expense.reclaimedAt ? expense.amount : 0));
  }

  function remainingAmount(expense) {
    return Math.max(0, Math.round(Number(expense.amount || 0) * 100) - Math.round(collectedAmount(expense) * 100)) / 100;
  }

  function refreshExpenseDependents() {
    if (typeof window.RPC_REFRESH_REMINDERS === "function") window.RPC_REFRESH_REMINDERS();
    if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
  }

  function openExpenseCollections(expense) {
    if (!expense) return;
    collectionTrigger = document.activeElement;
    collectionExpenseId = expense.id;
    collectionRequestId = "EC" + crypto.randomUUID();
    $("expenseCollectionAmount").value = "";
    $("expenseCollectionDate").value = toDatetimeLocal(new Date().toISOString());
    $("expenseCollectionNotes").value = "";
    $("expenseCollectionMessage").hidden = true;
    renderExpenseCollections(expense);
    $("expenseCollectionModal").hidden = false;
    (remainingAmount(expense) > 0 ? $("expenseCollectionAmount") : $("closeExpenseCollectionModal")).focus();
  }

  function closeExpenseCollections() {
    if (collectionBusy) return;
    $("expenseCollectionModal").hidden = true;
    collectionExpenseId = null;
    if (collectionTrigger?.isConnected) collectionTrigger.focus();
    else $("expenseNewBtn")?.focus();
  }

  function renderExpenseCollections(expense) {
    const remaining = remainingAmount(expense);
    $("expenseCollectionContext").textContent = `${expense.category} · ${expense.vendor || "No vendor"} · ${formatDate(expense.date)} · From ${expense.reclaimFrom || "the other business"}`;
    $("expenseCollectionOriginal").textContent = expenseMoney(expense.amount);
    $("expenseCollectionReceived").textContent = expenseMoney(collectedAmount(expense));
    $("expenseCollectionRemaining").textContent = expenseMoney(remaining);
    $("expenseCollectionForm").hidden = !expense.cashReclaim || remaining <= 0;
    $("expenseCollectionSubmit").hidden = !expense.cashReclaim || remaining <= 0;
    $("expenseCollectionAmount").max = remaining.toFixed(2);
    $("expenseCollectionStatus").textContent = remaining <= 0 ? "Fully collected" : "Record the amount received this time. The rest stays outstanding.";
    const history = expense.collections || [];
    $("expenseCollectionHistory").innerHTML = history.length ? history.slice().reverse().map((entry) => `
      <div class="collection-history-row${entry.voidedAt ? " is-voided" : ""}">
        <div><strong>${expenseMoney(entry.amount)}${entry.voidedAt ? " · Undone" : ""}</strong>
          <small>${esc(new Date(entry.collectedAt).toLocaleString())}${entry.notes ? " · " + esc(entry.notes) : ""}</small></div>
        ${entry.voidedAt ? "" : `<button type="button" class="ghost-btn" data-collection-undo="${esc(entry.id)}" aria-label="Undo collection of ${esc(expenseMoney(entry.amount))}">Undo</button>`}
      </div>`).join("") : `<p class="ops-empty">${collectedAmount(expense) > 0 ? "Previously marked collected." : "No collections recorded yet."}</p>`;
  }

  async function saveExpenseCollection(event) {
    event?.preventDefault();
    if (collectionBusy || !collectionExpenseId) return;
    const form = $("expenseCollectionForm");
    if (!form.reportValidity()) return;
    await changeExpenseCollection({
      action: "addExpenseCollection", id: collectionExpenseId, collectionId: collectionRequestId,
      amount: $("expenseCollectionAmount").value,
      collectedAt: new Date($("expenseCollectionDate").value).toISOString(),
      notes: $("expenseCollectionNotes").value.trim(),
    });
  }

  async function changeExpenseCollection(payload) {
    if (collectionBusy) return;
    collectionBusy = true;
    const controls = $("expenseCollectionModal").querySelectorAll("button, input, textarea");
    controls.forEach((control) => { control.disabled = true; });
    const message = $("expenseCollectionMessage");
    message.hidden = true;
    try {
      const data = await expensesApi(payload);
      setExpenses(EXPENSES.map((item) => item.id === data.expense.id ? data.expense : item));
      renderExpenses();
      renderExpenseCollections(data.expense);
      collectionRequestId = "EC" + crypto.randomUUID();
      $("expenseCollectionAmount").value = "";
      $("expenseCollectionNotes").value = "";
      $("expenseCollectionDate").value = toDatetimeLocal(new Date().toISOString());
      refreshExpenseDependents();
      $("expenseCollectionStatus").textContent = `${payload.action === "undoExpenseCollection" ? "Collection and bank withdrawal undone" : "Collection and bank withdrawal recorded"} · ${expenseMoney(remainingAmount(data.expense))} remaining`;
    } catch (err) {
      message.textContent = err.message;
      message.hidden = false;
      // Keep the same request ID after a network error: retrying a saved
      // collection must never add it to the balance twice.
    } finally {
      collectionBusy = false;
      controls.forEach((control) => { control.disabled = false; });
    }
  }


  // In-memory expense list, refreshed from the server (shared across
  // devices, like tickets/leads). readExpenses() stays synchronous for the
  // existing render/filter call sites.
  let EXPENSES = readJson(EXPENSES_CACHE_KEY, []);
  // Per linked repair: charged, total spent (all its expenses) and profit — from the server.
  let REPAIR_SPEND = readJson(EXPENSES_CACHE_KEY + "_repairs", {});
  function setRepairSpend(map, replace = false) {
    REPAIR_SPEND = replace ? { ...(map || {}) } : { ...REPAIR_SPEND, ...(map || {}) };
    writeJson(EXPENSES_CACHE_KEY + "_repairs", REPAIR_SPEND);
  }

  function setExpenses(list) {
    EXPENSES = Array.isArray(list) ? list : [];
    writeJson(EXPENSES_CACHE_KEY, EXPENSES);
  }

  async function expensesApi(payload) {
    let res;
    try {
      res = await fetch(INTAKE_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(Object.assign({ pin: pin() }, payload)),
      });
    } catch (networkErr) {
      // Never reached the server: the device reports it later (assets/intake.js).
      window.RPC_REPORT_UNSENT_SAVE?.(INTAKE_URL, payload, "No answer from the server (" + (networkErr.message || "network error") + ")");
      throw new Error("No connection to the server — not saved. Check the internet and try again.");
    }
    if (!res.ok) {
      window.RPC_REPORT_UNSENT_SAVE?.(INTAKE_URL, payload, "HTTP " + res.status + " from the server");
      throw new Error("HTTP " + res.status);
    }
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Rejected");
    return data;
  }

  function notifyExpenseError(message) {
    if (typeof window.RPC_TOAST === "function") window.RPC_TOAST(message);
    else console.warn(message);
  }

  // ---- Suggested expenses: supplier orders Sorin found in the owner's email ----------
  // Owner mode only (the same 12-hour owner PIN as Sorin and Pending expenses).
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
    const known = new Set(EXPENSES.map((item) => item.id));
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
      const expense = EXPENSES.find((item) => item.id === collectionExpenseId);
      if (expense) $("expenseCollectionAmount").value = remainingAmount(expense).toFixed(2);
    });
    $("expenseCollectionHistory")?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-collection-undo]");
      if (!button || collectionBusy) return;
      changeExpenseCollection({ action: "undoExpenseCollection", id: collectionExpenseId, collectionId: button.dataset.collectionUndo });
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
      expenseSearchQuery = ($("expenseSearch").value || "").trim().toLowerCase();
      const clearBtn = $("clearExpenseSearch");
      if (clearBtn) clearBtn.hidden = !expenseSearchQuery;
      renderExpenses();
    });
    $("clearExpenseSearch")?.addEventListener("click", () => {
      $("expenseSearch").value = "";
      expenseSearchQuery = "";
      $("clearExpenseSearch").hidden = true;
      renderExpenses();
    });

    $("expenseList")?.addEventListener("click", handleExpenseListClick);
    $("expenseSuggested")?.addEventListener("click", handleSuggestedClick);
    window.addEventListener("rpc-owner-mode-change", loadSupplierSuggestions);
    $("expenseReclaimList")?.addEventListener("click", handleExpenseListClick);
    $("expenseCategorySelect")?.addEventListener("change", (event) => {
      expenseCategoryFilter = event.target.value;
      renderExpenses();
    });
    $("expensePeriodType")?.addEventListener("change", (event) => setExpensePeriod(event.target.value));
    $("expensePeriodSelect")?.addEventListener("change", (e) => setExpensePeriod(expensePeriodType, e.target.value));
    $("expensePeriodPrev")?.addEventListener("click", () => setExpensePeriod(expensePeriodType, stepPeriod(expensePeriodType, expensePeriodKey, -1)));
    $("expensePeriodNext")?.addEventListener("click", () => setExpensePeriod(expensePeriodType, stepPeriod(expensePeriodType, expensePeriodKey, 1)));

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
    editingExpenseId = null;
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
    editingExpenseId = expense.id;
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
    if ($("expenseReclaimDue")) $("expenseReclaimDue").value = expense.reclaimDueAt ? toDatetimeLocal(expense.reclaimDueAt) : "";
    renderReclaimFromOptions();
    syncReclaimFieldsVisibility();
    const msg = $("expenseMessage");
    if (msg) { msg.hidden = true; msg.textContent = ""; }
    $("expenseFormModal").hidden = false;
    $("expenseVendor")?.focus();
  }

  function closeExpenseForm() {
    $("expenseFormModal").hidden = true;
    editingExpenseId = null;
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
      const data = editingExpenseId
        ? await expensesApi({ action: "updateExpense", id: editingExpenseId, ...payload })
        : await expensesApi({ action: "addExpense", ...payload });
      setExpenses(
        editingExpenseId
          ? EXPENSES.map((item) => (item.id === data.expense.id ? data.expense : item))
          : [data.expense].concat(EXPENSES)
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
      setExpenses(EXPENSES.filter((item) => item.id !== id));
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
    if (on && !$("expenseReclaimDue")?.value && !editingExpenseId) applyReclaimPreset("week");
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
    input.value = toDatetimeLocal(d);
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
    openNewReminderForm();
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
    applyReminderPreset("tomorrow");
    checkReminderDuplicate();
    $("reminderDueDisplay")?.focus();
  }

  // Other tabs (e.g. Leads → "Remind") open the same reminder form pre-filled.
  // `date` (YYYY-MM-DD) sets the due time to 9 AM that day when it's still ahead;
  // otherwise it defaults to tomorrow 9 AM so the reminder actually pops up.
  window.RPC_AGENDA_API = remindersApi;
  window.RPC_EDIT_REMINDER = async (id) => {
    bindReminderFormOnce();
    await loadReminders();
    await loadReminderTechnicians();
    editReminder(REMINDERS.find(r => r.id === id));
  };
  window.RPC_NEW_REMINDER = ({ title = "", notes = "", date = "" } = {}) => {
    openNewReminderForm();
    $("reminderTitleInput").value = title;
    $("reminderNotes").value = notes;
    const due = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + "T09:00") : null;
    if (due && !isNaN(due) && due > new Date()) {
      $("reminderDue").value = toDatetimeLocal(due);
      syncReminderDueDisplay();
    } else applyReminderPreset("tomorrow");
    checkReminderDuplicate();
    $("reminderDueDisplay")?.focus();
  };

  function readExpenses() {
    return EXPENSES;
  }

  function filteredExpenses(expenses) {
    return expenses.filter((item) => {
      if (expenseCategoryFilter !== "all" && item.category !== expenseCategoryFilter) return false;
      if (!expenseSearchQuery) return true;
      const repair = item.repairId ? REPAIR_SPEND[item.repairId] : null;
      return [item.vendor, item.notes, item.category, item.repairId, repair?.device, repair?.customerName].some((v) =>
        String(v || "").toLowerCase().includes(expenseSearchQuery)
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
    if (periodType) periodType.value = expensePeriodType;
    const nav = $("expensePeriodNav");
    const select = $("expensePeriodSelect");
    if (!nav || !select) return;
    nav.hidden = expensePeriodType === "all";
    if (expensePeriodType === "all") return;
    const totals = {};
    for (const e of expenses) { const k = periodKeyOf(e.date, expensePeriodType); if (k) totals[k] = (totals[k] || 0) + Number(e.amount || 0); }
    const keys = new Set([...Object.keys(totals), periodKeyOf(localToday(), expensePeriodType), expensePeriodKey]);
    const sorted = [...keys].filter(Boolean).sort().reverse().slice(0, expensePeriodType === "day" ? 120 : 60);
    if (!sorted.includes(expensePeriodKey)) sorted.unshift(expensePeriodKey);
    select.innerHTML = sorted.map((k) => `<option value="${esc(k)}" ${k === expensePeriodKey ? "selected" : ""}>${esc(periodLabel(expensePeriodType, k))}${totals[k] ? " · " + esc(expenseMoney(totals[k])) : ""}</option>`).join("");
    $("expensePeriodNext").disabled = expensePeriodKey >= periodKeyOf(localToday(), expensePeriodType);
  }
  function setExpensePeriod(type, key) {
    expensePeriodType = type;
    try { localStorage.setItem(EXPENSE_PERIOD_KEY, type); } catch (_) { /* private mode */ }
    expensePeriodKey = type === "all" ? "" : (key || periodKeyOf(localToday(), type));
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
    const used = EXPENSE_CATEGORIES.filter((category) => totals[category] || category === expenseCategoryFilter);
    select.innerHTML = '<option value="all">All categories</option>' +
      used.map((category) => `<option value="${esc(category)}">${esc(category)}</option>`).join("");
    select.value = expenseCategoryFilter;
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
    const diff = calendarDayDiff(d, new Date());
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
    if (expensePeriodType !== "all" && !expensePeriodKey) expensePeriodKey = periodKeyOf(localToday(), expensePeriodType);
    // The chosen day / month / quarter (or everything): total, breakdown, chips and list all follow it.
    const monthExpenses = expensePeriodType === "all" ? expenses : expenses.filter((item) => periodKeyOf(item.date, expensePeriodType) === expensePeriodKey);
    const monthTotal = monthExpenses.reduce((sum, item) => sum + Number(item.amount || 0), 0);
    if (total) total.textContent = expenseMoney(monthTotal);
    const title = $("expensesTitle");
    if (title) title.textContent = periodLabel(expensePeriodType, expensePeriodKey);
    renderExpensePeriodControls(expenses);

    const totals = categoryTotals(monthExpenses);
    renderExpenseCategories(totals);
    renderExpenseBreakdown(totals);
    renderReclaimStrip(expenses);
    renderReclaimFromOptions();

    const visible = filteredExpenses(monthExpenses);
    if (count) {
      const where = expensePeriodType === "all" ? "" : ` · ${periodLabel(expensePeriodType, expensePeriodKey)}`;
      count.textContent = !expenses.length ? "No expenses yet"
        : !monthExpenses.length ? `No expenses${where ? " for " + periodLabel(expensePeriodType, expensePeriodKey).replace(/^This/, "this").replace(/^Today$/, "today") : ""} — try another period or All time`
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

  // ---- Linked repair ----------------------------------------------------------------
  function repairTickets() {
    return Array.isArray(window.RPC_INTAKE_TICKETS) ? window.RPC_INTAKE_TICKETS : [];
  }
  function repairLabel(t) {
    return [t.device, t.customerName].filter(Boolean).join(" · ");
  }
  function renderRepairOptions() {
    const list = $("expenseRepairOptions");
    if (!list || list.dataset.filled === String(repairTickets().length)) return;
    list.dataset.filled = String(repairTickets().length);
    list.innerHTML = repairTickets().slice(0, 400).map((t) => `<option value="#${esc(t.id)} — ${esc(repairLabel(t))}"></option>`).join("");
  }
  // "#ID — …", "ID", or a customer/device that matches exactly one repair.
  function repairFromInput(value) {
    const tickets = repairTickets();
    const idPart = value.replace(/^#/, "").split(/\s/)[0].toUpperCase();
    const byId = tickets.find((t) => String(t.id).toUpperCase() === idPart);
    if (byId) return byId;
    if (/^[A-Z0-9]{5,}$/.test(idPart) && /^#?[A-Za-z0-9]+$/.test(value.trim())) return { id: idPart };
    const words = value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = tickets.filter((t) => words.every((w) => repairLabel(t).toLowerCase().includes(w)));
    return hits.length === 1 ? hits[0] : null;
  }
  function setRepairField(expense) {
    const input = $("expenseRepair");
    if (!input) return;
    window.RPC_ENSURE_TICKETS?.();
    renderRepairOptions();
    input.dataset.repairId = expense?.repairId || "";
    const supplierOf = expense?.supplierCostOf || "";
    const id = expense?.repairId || "";
    const t = id ? repairTickets().find((x) => x.id === id) || REPAIR_SPEND[id] : null;
    input.value = id ? `#${id}${t ? " — " + repairLabel(t) : ""}` : "";
    input.disabled = !!supplierOf;
    renderRepairHint();
    if (supplierOf) $("expenseRepairHint").textContent = `This is the supplier cost of repair #${supplierOf} — it stays linked to that repair (change it from the repair's Supplier cost).`;
  }
  function renderRepairHint() {
    const hint = $("expenseRepairHint");
    const input = $("expenseRepair");
    if (!hint || !input) return;
    const typed = input.value.trim();
    if (!typed) { hint.textContent = "Link it to the repair the money was spent on to see that repair's total spend and profit."; return; }
    const t = repairFromInput(typed);
    if (!t) { hint.textContent = "No single repair matches — pick one from the list or type its repair number."; return; }
    const s = REPAIR_SPEND[t.id];
    hint.textContent = `Repair #${t.id}${t.device || t.customerName ? " — " + repairLabel(t) : ""}` +
      (s ? ` · charged ${expenseMoney(s.charged)} · spent so far ${expenseMoney(s.spent)}` : "");
  }
  function repairLinkHtml(item) {
    if (!item.repairId) return "";
    const s = REPAIR_SPEND[item.repairId];
    const name = s ? [s.device, s.customerName].filter(Boolean).join(" · ") : "";
    const money = s ? `<span class="expense-repair-money">Charged ${expenseMoney(s.charged)} · spent ${expenseMoney(s.spent)}${s.expenseCount > 1 ? ` (${s.expenseCount} expenses)` : ""} · <strong class="${s.profit < 0 ? "money-due" : "money-positive"}">${s.profit < 0 ? "Loss" : "Profit"} ${expenseMoney(Math.abs(s.profit))}</strong>${s.usesStockPart ? " · plus a part from stock" : ""}</span>` : "";
    return `<div class="expense-repair-link">
      <button type="button" class="link-btn" data-expense-repair="${esc(item.repairId)}">${item.supplierCostOf ? "Supplier cost of" : "For"} repair #${esc(item.repairId)}${name ? " — " + esc(name) : ""}</button>
      ${money}
    </div>`;
  }

  function readJson(key, fallback) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "null");
      return parsed == null ? fallback : parsed;
    } catch (_) {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (_) {}
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function formatDate(date) {
    if (!date) return "No date";
    const parsed = new Date(date + "T00:00:00");
    return isNaN(parsed) ? date : parsed.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  }

  function formatDateTime(date, time) {
    if (!date) return "No date";
    const parsed = new Date(`${date}T${time || "00:00"}`);
    if (isNaN(parsed)) return [date, time].filter(Boolean).join(" ");
    return parsed.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) +
      " · " + parsed.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function renderKpis(metrics, loadState) {
    const box = $("dashboardKpis");
    if (!box) return;
    const salesComparison = metrics.salesLastMonth > 0
      ? `${signedPercent(metrics.salesThisMonth, metrics.salesLastMonth)} vs last month`
      : "No last month comparison yet";
    const ticketUnavailable = loadState && loadState.noPin;

    const cards = [
      {
        title: "Sales This Month",
        value: ticketUnavailable ? "—" : money(metrics.salesThisMonth),
        sub: ticketUnavailable ? "Save Check In PIN to load sales" : salesComparison,
        icon: "i-cash",
        action: ticketUnavailable ? "" : "sales-month",
      },
      {
        title: "Monthly Goal Progress",
        value: ticketUnavailable ? "—" : `${metrics.goalPercent}%`,
        sub: ticketUnavailable ? "Goal data unavailable" : `${money(metrics.salesThisMonth)} / ${money(metrics.goal)}`,
        icon: "i-dashboard",
        progress: ticketUnavailable ? 0 : metrics.goalPercent,
        action: ticketUnavailable ? "" : "sales-month",
      },
      {
        title: "Active Repairs",
        value: ticketUnavailable ? "—" : String(metrics.activeRepairs.length),
        sub: "Open active repair jobs",
        icon: "i-repair-progress",
        action: "active-repairs",
      },
      {
        title: "Ready for Pickup",
        value: ticketUnavailable ? "—" : String(metrics.readyForPickup.length),
        sub: "Money waiting to be collected",
        icon: "i-alert",
        action: "ready-pickup",
        tone: "urgent",
      },
      {
        title: "Low Stock Alerts",
        value: String(metrics.lowStockItems.length),
        sub: "Open low-stock inventory",
        icon: "i-inventory-flow",
        action: "low-stock",
        tone: "warn",
      },
      {
        title: "Outstanding Payments",
        value: ticketUnavailable ? "—" : money(metrics.outstandingBalance),
        sub: ticketUnavailable ? "Save Check In PIN to load balances" : `${metrics.outstandingTickets.length} customer${metrics.outstandingTickets.length === 1 ? "" : "s"} / job${metrics.outstandingTickets.length === 1 ? "" : "s"}`,
        icon: "i-cash",
      },
    ];

    // Card takings sit outside every figure above: the customer has paid, the
    // repair is done, but the money is in the card-machine holder's account.
    // Only shown once there's actually something being held.
    if (cardTakings && cardTakings.owed > 0) {
      cards.push({
        title: "Held by card machine",
        value: money(cardTakings.owed),
        sub: `${cardTakings.owedCount} settled payment${cardTakings.owedCount === 1 ? "" : "s"} to collect`,
        icon: "i-cash",
        action: "card-takings",
        tone: cardTakings.overdue ? "urgent" : "",
      });
    }

    box.innerHTML = cards.map(cardHtml).join("");
    box.querySelectorAll("[data-dashboard-action]").forEach((card) => {
      card.addEventListener("click", () => runAction(card.dataset.dashboardAction));
      card.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          runAction(card.dataset.dashboardAction);
        }
      });
    });
  }

  function cardHtml(card) {
    const actionable = !!card.action;
    return `<article class="dashboard-kpi-card ${card.tone ? "is-" + card.tone : ""} ${actionable ? "is-clickable" : ""}"
        ${actionable ? `data-dashboard-action="${esc(card.action)}" role="button" tabindex="0"` : ""}>
      <div class="dashboard-card-top">
        <span class="dashboard-card-icon"><svg class="icon"><use href="#${esc(card.icon)}"></use></svg></span>
        <span class="dashboard-card-label">${esc(card.title)}</span>
      </div>
      <strong class="dashboard-card-value">${esc(card.value)}</strong>
      ${typeof card.progress === "number" ? `<div class="dashboard-progress" aria-label="${esc(card.title)} progress"><span style="width:${Math.max(0, Math.min(100, card.progress))}%"></span></div>` : ""}
      <span class="dashboard-card-sub">${esc(card.sub)}</span>
    </article>`;
  }

  function renderFocus(metrics, loadState) {
    const box = $("dashboardFocus");
    if (!box) return;
    const date = $("todayFocusDate");
    if (date) date.textContent = new Date().toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
    if (loadState && loadState.noPin) {
      box.innerHTML = `<p class="today-focus-empty">Save the Check In PIN in Settings to load repair, payment, and sales focus items.</p>`;
      return;
    }
    const items = [
      {
        label: "Repairs waiting more than 5 days",
        value: metrics.waitingOverFiveDays.length,
        sub: metrics.waitingOverFiveDays.length ? "Follow up or move status today" : "No aged active repairs",
        action: "active-repairs",
      },
      {
        label: "Devices ready for pickup",
        value: metrics.readyForPickup.length,
        sub: "Call customers and collect remaining balances",
        action: "ready-pickup",
      },
      {
        label: "Low stock items",
        value: metrics.lowStockItems.length,
        sub: "Restock before repairs get delayed",
        action: "low-stock",
      },
      {
        label: "Outstanding balances",
        value: money(metrics.outstandingBalance),
        sub: `${metrics.outstandingTickets.length} open balance${metrics.outstandingTickets.length === 1 ? "" : "s"}`,
      },
      {
        label: "Sales needed per day",
        value: "",
        hideValue: true,
        sub: "Use the monthly target above to pace this month",
      },
    ];
    box.innerHTML = items.map(focusItemHtml).join("");
    box.querySelectorAll("[data-dashboard-action]").forEach((btn) => {
      btn.addEventListener("click", () => runAction(btn.dataset.dashboardAction));
    });
  }

  function focusItemHtml(item) {
    return `<button type="${item.action ? "button" : "button"}" class="today-focus-item ${item.action ? "is-clickable" : ""}"
        ${item.action ? `data-dashboard-action="${esc(item.action)}"` : "disabled"}>
      <span>
        <strong>${esc(item.label)}</strong>
        <small>${esc(item.sub)}</small>
      </span>
      ${item.hideValue ? "" : `<b>${esc(String(item.value))}</b>`}
    </button>`;
  }

  function runAction(action) {
    if (action === "sales-month") {
      openSalesBreakdown();
      return;
    }
    if (action === "card-takings") {
      if (typeof window.RPC_SHOW_VIEW === "function") window.RPC_SHOW_VIEW("account");
      if (typeof window.RPC_ACCOUNT_PANEL === "function") window.RPC_ACCOUNT_PANEL("overview");
      return;
    }
    if (action === "active-repairs") {
      window.dispatchEvent(new CustomEvent("rpc-filter-intake", { detail: { filter: "active" } }));
    } else if (action === "ready-pickup") {
      window.dispatchEvent(new CustomEvent("rpc-filter-intake", { detail: { filter: "ready" } }));
    } else if (action === "low-stock") {
      window.dispatchEvent(new CustomEvent("rpc-filter-inventory", { detail: { stock: "low" } }));
    }
  }

  function setStatus(state) {
    const dot = $("dashboardStatusDot");
    const updated = $("dashboardUpdated");
    if (!dot || !updated) return;
    dot.className = "status-dot";
    if (state === "error") dot.classList.add("error");
    if (state === "loading") dot.classList.add("stale");
    if (state === "error") updated.textContent = "Dashboard sync failed";
    else if (!lastUpdated) updated.textContent = "Loading dashboard…";
    else updated.textContent = "Updated " + relativeTime(lastUpdated);
  }

  /* ---- Sales this month: what makes up the number ---------------------
     Same filter as buildMetrics(): every repair logged this month, counted
     at its repair cost. Each row shows the invoice it was billed on (when
     there is one); the row opens the repair, the invoice number opens the
     invoice. */
  function salesTicketsThisMonth() {
    const currentMonth = monthKey(new Date());
    return tickets
      .filter((ticket) => monthKey(ticketDate(ticket)) === currentMonth)
      .sort((a, b) => ticketDate(b) - ticketDate(a));
  }

  function money2(value) {
    return "$" + Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  let salesInvoices = [];

  // Same status colours as the Repairs tab (style.css .st-*).
  const SALES_STATUS_CLASS = {
    "Received": "st-received",
    "Diagnosing": "st-diagnosing",
    "Waiting for Parts": "st-parts",
    "Part to be Ordered": "st-parts-needed",
    "Part Ordered": "st-parts-ordered",
    "In Progress": "st-progress",
    "To Be Dropped by Ainsley": "st-drop-ainsley",
    "Being Repaired by Ainsley": "st-ainsley-repair",
    "To Be Dropped by Tyrone": "st-drop-tyrone",
    "Being Repaired by Tyrone": "st-tyrone-repair",
    "Repaired": "st-repaired",
    "Checked Out - Waiting on Client": "st-checked-out",
    "No Fix": "st-no-fix",
    "No Fix - Client to Collect": "st-no-fix-collect",
    "No Fix - Client Collected": "st-no-fix",
    "Picked Up": "st-pickedup",
    "Cancelled": "st-cancelled",
  };

  // Amount fields show "1,100.00"; parsing accepts commas, "$" and spaces.
  const amountText = (v) => Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const parseAmount = (raw) => {
    const cleaned = String(raw ?? "").replace(/[$,\s]/g, "");
    return cleaned === "" ? NaN : Math.round(Number(cleaned) * 100) / 100;
  };

  function ensureSalesModal() {
    let modal = $("salesBreakdownModal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "salesBreakdownModal";
    modal.className = "modal-backdrop";
    modal.hidden = true;
    modal.innerHTML = `
      <div class="modal-panel sales-breakdown-panel" role="dialog" aria-modal="true" aria-labelledby="salesBreakdownTitle">
        <div class="modal-header">
          <div>
            <h3 id="salesBreakdownTitle">Sales this month</h3>
            <p class="sales-breakdown-sub" id="salesBreakdownSub"></p>
          </div>
          <button type="button" class="modal-close" data-sales-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
        </div>
        <div class="modal-body">
          <div class="sales-breakdown-stats" id="salesBreakdownStats"></div>
          <p class="sales-breakdown-hint"><svg class="icon" aria-hidden="true"><use href="#i-pencil"></use></svg>Sale and Paid can be edited right here — type an amount and press Enter. Click a row to open the repair.</p>
          <div class="sales-breakdown-tools">
            <div class="leads-searchbar sales-breakdown-search">
              <svg class="icon"><use href="#i-search"></use></svg>
              <input id="salesBreakdownSearch" type="search" autocomplete="off" placeholder="Customer, device or invoice #" aria-label="Search this month's sales" />
            </div>
            <button type="button" class="ghost-btn" id="salesBreakdownExport"><svg class="icon"><use href="#i-download"></use></svg>Export CSV</button>
          </div>
          <div class="sales-breakdown-list" id="salesBreakdownList"></div>
        </div>
      </div>`;
    document.body.appendChild(modal);
    const close = () => { modal.hidden = true; };
    // Closes only via the X or Escape — a stray click outside must not throw
    // away the list (or an amount being typed).
    modal.querySelector("[data-sales-close]").addEventListener("click", close);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !modal.hidden && ($("invoiceEditorModal")?.hidden ?? true)) close();
    });
    $("salesBreakdownSearch").addEventListener("input", renderSalesBreakdown);
    $("salesBreakdownExport").addEventListener("click", exportSalesCsv);
    // Paid / Sale are edited in place: saved when the field is left (or
    // Enter), without opening the repair. "Mark paid" settles the balance.
    // Select the amount on focus so typing replaces it.
    $("salesBreakdownList").addEventListener("focusin", (e) => {
      if (e.target.matches(".sales-amt")) setTimeout(() => e.target.select(), 0);
    });
    $("salesBreakdownList").addEventListener("change", (e) => {
      const input = e.target.closest(".sales-amt");
      if (input) saveSalesAmount(input);
    });
    $("salesBreakdownList").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.matches(".sales-amt")) {
        e.preventDefault();
        e.stopPropagation();
        e.target.blur();
      }
      if (e.key === "Escape" && e.target.matches(".sales-amt")) {
        e.stopPropagation();
        e.target.value = e.target.defaultValue;
        e.target.blur();
      }
    }, true);
    $("salesBreakdownList").addEventListener("click", (e) => {
      if (e.target.closest(".money-field")) { e.stopPropagation(); return; }
      const markPaid = e.target.closest("[data-mark-paid]");
      if (markPaid) {
        e.stopPropagation();
        const t = tickets.find((x) => x.id === markPaid.dataset.markPaid);
        if (t) saveSalesAmount(null, { id: t.id, field: "amountPaid", value: t.repairCost, button: markPaid });
        return;
      }
      const invBtn = e.target.closest("[data-sales-invoice]");
      if (invBtn) {
        e.stopPropagation();
        const inv = salesInvoices.find((x) => x.id === invBtn.dataset.salesInvoice);
        if (inv) openSalesInvoice(inv);
        return;
      }
      const createBtn = e.target.closest("[data-sales-create]");
      if (createBtn) {
        e.stopPropagation();
        createSalesInvoice(createBtn);
        return;
      }
      const row = e.target.closest("[data-sales-ticket]");
      if (row && typeof window.RPC_OPEN_TICKET_BY_ID === "function") {
        close();
        window.RPC_OPEN_TICKET_BY_ID(row.dataset.salesTicket);
      }
    });
    $("salesBreakdownList").addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-sales-ticket]")) {
        e.preventDefault();
        e.target.click();
      }
    });
    return modal;
  }

  // The invoice editor opens on top of the breakdown; saving it also updates
  // the linked repair(s) (assets/invoice.js → RPC_SYNC_REPAIRS_FROM_INVOICE),
  // after which the list and totals here refresh.
  function openSalesInvoice(inv) {
    if (!window.RPC_INVOICE) return;
    window.RPC_INVOICE.openEditor(inv, {
      onSaved: () => loadSalesInvoices(),
      onDeleted: () => loadSalesInvoices(),
    });
  }

  async function createSalesInvoice(btn) {
    if (typeof window.RPC_CREATE_INVOICE_FOR_TICKET !== "function") return;
    btn.disabled = true;
    const original = btn.innerHTML;
    btn.textContent = "Creating…";
    try {
      const invoice = await window.RPC_CREATE_INVOICE_FOR_TICKET(btn.dataset.salesCreate);
      await loadSalesInvoices();
      openSalesInvoice(salesInvoices.find((x) => x.id === invoice.id) || invoice);
    } catch (err) {
      btn.disabled = false;
      btn.innerHTML = original;
      const message = "Couldn't create the invoice: " + (err.message || err);
      if (typeof window.RPC_TOAST === "function") window.RPC_TOAST(message);
    }
  }

  function invoiceForTicket(ticketId) {
    return salesInvoices.find((inv) => (inv.ticketIds || []).includes(ticketId)) || null;
  }

  async function loadSalesInvoices() {
    if (typeof window.RPC_INVOICE_REQUEST !== "function") return;
    try {
      const res = await window.RPC_INVOICE_REQUEST({ action: "list" });
      salesInvoices = res.invoices || [];
    } catch (_) {
      salesInvoices = [];
    }
    renderSalesBreakdown();
  }

  function renderSalesBreakdown() {
    const list = $("salesBreakdownList");
    if (!list) return;
    const rows = salesTicketsThisMonth();
    const total = rows.reduce((sum, t) => sum + t.repairCost, 0);
    const collected = rows.reduce((sum, t) => sum + Math.min(t.amountPaid, t.repairCost), 0);
    const monthName = new Date().toLocaleDateString([], { month: "long", year: "numeric" });
    $("salesBreakdownTitle").textContent = `Sales this month · ${money(total)}`;
    $("salesBreakdownSub").textContent = `${rows.length} repair${rows.length === 1 ? "" : "s"} logged in ${monthName}, counted at their repair cost.`;
    $("salesBreakdownStats").innerHTML = `
      <div><span>Total sales</span><strong>${esc(money2(total))}</strong></div>
      <div><span>Collected</span><strong class="is-good">${esc(money2(collected))}</strong></div>
      <div><span>Still owed</span><strong class="is-warn">${esc(money2(total - collected))}</strong></div>`;

    const shown = filteredSalesRows(rows);
    if (!shown.length) {
      list.innerHTML = `<p class="today-focus-empty">${rows.length ? "No sales match that search." : "No repairs logged this month yet."}</p>`;
      return;
    }
    list.innerHTML = `
      <div class="sales-row sales-row-head" aria-hidden="true">
        <span>Date</span><span>Customer &amp; repair</span><span>Status</span><span>Invoice</span>
        <span class="num">Sale</span><span class="num">Paid</span><span class="num">Balance</span>
      </div>
      ${shown.map((t) => {
        const inv = invoiceForTicket(t.id);
        const date = ticketDate(t).toLocaleDateString([], { day: "numeric", month: "short" });
        const balance = Math.round((t.repairCost - t.amountPaid) * 100) / 100;
        const who = esc(t.customerName || "customer");
        const balanceHtml = balance > 0
          ? `<span class="bal-pill is-due">${esc(money2(balance))} due</span>
             <button type="button" class="bal-mark" data-mark-paid="${esc(t.id)}" aria-label="Mark ${who}'s ${esc(money2(balance))} balance as paid"><svg class="icon" aria-hidden="true"><use href="#i-check"></use></svg>Mark paid</button>`
          : balance < 0
            ? `<span class="bal-pill is-credit">${esc(money2(-balance))} over</span>`
            : `<span class="bal-pill is-paid"><svg class="icon" aria-hidden="true"><use href="#i-check"></use></svg>Paid</span>`;
        return `<div class="sales-row" role="button" tabindex="0" data-sales-ticket="${esc(t.id)}" aria-label="Open repair for ${who}, ${esc(t.device || "device")}">
          <span class="sales-c-date">${esc(date)}</span>
          <span class="sales-c-main">
            <strong>${esc(t.customerName || "Unknown customer")}</strong>
            <span class="sales-c-device">${esc(t.device || "—")}</span>
            ${t.issues ? `<small title="${esc(t.issues)}">${esc(t.issues)}</small>` : ""}
          </span>
          <span class="sales-c-status"><span class="sales-status ${SALES_STATUS_CLASS[t.status] || "st-received"}">${esc(t.status || "—")}</span></span>
          <span class="sales-c-inv">${inv
            ? `<button type="button" class="sales-inv-link" data-sales-invoice="${esc(inv.id)}" aria-label="Edit invoice ${esc(inv.number)}" title="Edit invoice ${esc(inv.number)}"><svg class="icon" aria-hidden="true"><use href="#i-pencil"></use></svg><span>${esc(inv.number)}</span></button>`
            : `<button type="button" class="sales-inv-create" data-sales-create="${esc(t.id)}" aria-label="Create an invoice for ${who}"><svg class="icon" aria-hidden="true"><use href="#i-plus"></use></svg><span>Create invoice</span></button>`}</span>
          <span class="sales-c-sale sales-money">
            <span class="sales-m-label">Sale</span>
            <label class="money-field money-field-strong"><span aria-hidden="true">$</span><input class="sales-amt" type="text" inputmode="decimal" autocomplete="off" data-amt="repairCost" data-id="${esc(t.id)}" value="${esc(amountText(t.repairCost))}" aria-label="Sale amount for ${who}" /></label>
          </span>
          <span class="sales-c-paid sales-money">
            <span class="sales-m-label">Paid</span>
            <label class="money-field"><span aria-hidden="true">$</span><input class="sales-amt" type="text" inputmode="decimal" autocomplete="off" data-amt="amountPaid" data-id="${esc(t.id)}" value="${esc(amountText(t.amountPaid))}" aria-label="Amount paid by ${who}" /></label>
          </span>
          <span class="sales-c-balance sales-money">
            <span class="sales-m-label">Balance</span>
            ${balanceHtml}
          </span>
        </div>`;
      }).join("")}`;
  }

  function filteredSalesRows(rows = salesTicketsThisMonth()) {
    const q = ($("salesBreakdownSearch")?.value || "").trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((t) => {
      const inv = invoiceForTicket(t.id);
      return [t.customerName, t.phone, t.device, t.issues, t.id, inv && inv.number].some((v) => String(v || "").toLowerCase().includes(q));
    });
  }

  // CSV opens straight in Excel, Numbers and Google Sheets. Exports what's
  // listed (so a search narrows the export too), plus a totals row.
  function exportSalesCsv() {
    const rows = filteredSalesRows();
    const cell = (v) => {
      const s = String(v ?? "");
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const amount = (v) => (Math.round(Number(v || 0) * 100) / 100).toFixed(2);
    const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const lines = [["Date", "Repair #", "Customer", "Phone", "Email", "Device", "Issues", "Status", "Invoice #", "Sale (TTD)", "Paid (TTD)", "Owed (TTD)"]];
    let sale = 0, paid = 0, owed = 0;
    for (const t of rows) {
      const inv = invoiceForTicket(t.id);
      const owe = Math.max(0, t.repairCost - t.amountPaid);
      sale += t.repairCost; paid += t.amountPaid; owed += owe;
      lines.push([ymd(ticketDate(t)), t.id, t.customerName, t.phone, t.email, t.device, t.issues, t.status, inv ? inv.number : "", amount(t.repairCost), amount(t.amountPaid), amount(owe)]);
    }
    lines.push([]);
    lines.push(["Total", "", `${rows.length} repair${rows.length === 1 ? "" : "s"}`, "", "", "", "", "", "", amount(sale), amount(paid), amount(owed)]);
    // Leading BOM so Excel reads names with accents correctly.
    const csv = "\ufeff" + lines.map((r) => r.map(cell).join(",")).join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `sales-${monthKey(new Date())}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function saveSalesAmount(input, direct) {
    const id = direct ? direct.id : input.dataset.id;
    const field = direct ? direct.field : input.dataset.amt;
    const value = direct ? Math.round(Number(direct.value) * 100) / 100 : parseAmount(input.value);
    const row = $("salesBreakdownList").querySelector(`[data-sales-ticket="${CSS.escape(id)}"]`);
    if (input && (!Number.isFinite(value) || value < 0)) {
      const field = input.closest(".money-field") || input;
      field.classList.add("is-invalid");
      input.value = input.defaultValue;
      setTimeout(() => field.classList.remove("is-invalid"), 1500);
      return;
    }
    if (input && value === parseAmount(input.defaultValue)) { input.value = input.defaultValue; return; }
    if (typeof window.RPC_UPDATE_TICKET_AMOUNTS !== "function") return;
    row?.classList.add("is-saving");
    if (direct?.button) direct.button.disabled = true;
    try {
      const updated = await window.RPC_UPDATE_TICKET_AMOUNTS(id, { [field]: value });
      const i = tickets.findIndex((t) => t.id === id);
      if (i >= 0) tickets[i] = normalizeTicket(updated);
      renderSalesBreakdown();
      render({});
      const fresh = $("salesBreakdownList").querySelector(`[data-sales-ticket="${CSS.escape(id)}"]`);
      fresh?.classList.add("is-saved");
      setTimeout(() => fresh?.classList.remove("is-saved"), 1200);
    } catch (err) {
      row?.classList.remove("is-saving");
      if (input) input.value = input.defaultValue;
      if (direct?.button) direct.button.disabled = false;
      const message = "Couldn't save: " + (err.message || err);
      if (typeof window.RPC_TOAST === "function") window.RPC_TOAST(message);
      else alert(message);
    }
  }

  function openSalesBreakdown() {
    const modal = ensureSalesModal();
    $("salesBreakdownSearch").value = "";
    renderSalesBreakdown();
    modal.hidden = false;
    loadSalesInvoices();
  }

  function monthKey(date) {
    if (!date || isNaN(date)) return "";
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  }

  function ticketDate(ticket) {
    const date = new Date(ticket.created || ticket.updated || Date.now());
    return isNaN(date) ? new Date() : date;
  }

  function ageInDays(date) {
    return Math.floor((Date.now() - date.getTime()) / 86400000);
  }

  function signedPercent(current, previous) {
    const pct = Math.round(((current - previous) / previous) * 100);
    return `${pct >= 0 ? "+" : ""}${pct}%`;
  }

  function money(value) {
    return "$" + Math.round(Number(value || 0)).toLocaleString();
  }

  function relativeTime(ts) {
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 5) return "just now";
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    return `${hr}h ago`;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Targets subnav — mirrors Appointments' .appt-subnav/.appt-panel pattern
  // for consistency (data-targets-panel / data-targets-panel-section).
  // Unscoped (not "#view-targets ...") on purpose, same as appointments.js's
  // setPanel()/bindOnce(): the sidebar flyout copy of these buttons lives in
  // the left <nav>, outside #view-targets, and must stay in sync too.
  let targetsSubnavBound = false;
  function setTargetsPanel(panel) {
    document.querySelectorAll("#view-targets .appt-panel[data-targets-panel-section]").forEach((section) => {
      section.hidden = section.dataset.targetsPanelSection !== panel;
    });
    document.querySelectorAll(".appt-subnav-btn[data-targets-panel]").forEach((btn) => {
      const active = btn.dataset.targetsPanel === panel;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
  }
  function bindTargetsSubnavOnce() {
    if (targetsSubnavBound) return;
    targetsSubnavBound = true;
    document.querySelectorAll(".appt-subnav-btn[data-targets-panel]").forEach((btn) => {
      btn.addEventListener("click", () => setTargetsPanel(btn.dataset.targetsPanel));
    });
  }

  /* ---- Reminders (shared staff to-do list) --------------------------- */

  // Offline fallback: the last reminder list the server returned.
  const REMINDERS_CACHE_KEY = "rpc_reminders_cache";
  let REMINDERS = readJson(REMINDERS_CACHE_KEY, []);
  let reminderFilter = "open";
  let reminderSearchText = "";
  let reminderAssigneeFilterValue = "";
  let editingReminderId = null;
  let reminderDuplicateConfirmed = false;
  let REM_TECHNICIANS = [];
  let remTechniciansLoaded = false;
  let selectedTicketForReminder = null; // { id, label }
  const expandedReminderNotes = new Set();

  const REMINDER_PRIORITIES = {
    urgent: "Urgent",
    customer_update: "Customer update",
    parts: "Parts",
    repair: "Repair",
    pickup: "Pickup",
  };

  function setReminders(list) {
    REMINDERS = Array.isArray(list) ? list : [];
    writeJson(REMINDERS_CACHE_KEY, REMINDERS);
  }

  async function remindersApi(payload) {
    const res = await fetch(INTAKE_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(Object.assign({ pin: pin() }, payload)),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Rejected");
    return data;
  }

  function notifyReminderError(message) {
    if (typeof window.RPC_TOAST === "function") window.RPC_TOAST(message);
    else console.warn(message);
  }

  let remindersLoadInFlight = null;
  // quiet: used by the background alert poll, which runs every minute — a
  // dropped connection there shouldn't put a toast on screen 60 times an hour.
  function loadReminders({ quiet = false } = {}) {
    if (remindersLoadInFlight) return remindersLoadInFlight;
    remindersLoadInFlight = (async () => {
      try {
        const data = await remindersApi({ action: "listReminders" });
        setReminders(data.reminders || []);
        renderReminders();
        return true;
      } catch (err) {
        console.warn("Couldn't sync reminders:", err);
        if (!quiet) notifyReminderError("Couldn't sync reminders — showing this device's last saved copy.");
        return false;
      } finally {
        remindersLoadInFlight = null;
      }
    })();
    return remindersLoadInFlight;
  }

  function initReminders() {
    bindReminderFormOnce();
    renderReminders();
    loadReminders();
    loadReminderTechnicians();
  }

  async function loadReminderTechnicians() {
    if (remTechniciansLoaded) return;
    try {
      const res = await fetch(INTAKE_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ pin: pin(), action: "listTechnicians" }),
      });
      const data = await res.json();
      if (data.ok) {
        REM_TECHNICIANS = (data.technicians || [])
          .map((t) => String(t.name || "").trim())
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b));
      }
    } catch (_) {
      // Offline / no pin yet — assignee dropdown just stays empty.
    } finally {
      remTechniciansLoaded = true;
      renderReminderAssigneeOptions();
    }
  }

  function renderReminderAssigneeOptions() {
    const formSelect = $("reminderAssignee");
    if (formSelect) {
      const current = formSelect.value;
      formSelect.innerHTML = `<option value="">Unassigned</option>` +
        REM_TECHNICIANS.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
      formSelect.value = REM_TECHNICIANS.includes(current) ? current : "";
    }
    const filterSelect = $("reminderAssigneeFilter");
    if (filterSelect) {
      const current = filterSelect.value;
      filterSelect.innerHTML = `<option value="">Everyone</option>` +
        REM_TECHNICIANS.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
      filterSelect.value = REM_TECHNICIANS.includes(current) ? current : "";
    }
  }

  function bindReminderFormOnce() {
    const form = $("reminderForm");
    if (!form || form.dataset.bound) return;
    form.dataset.bound = "true";

    $("reminderNewBtn")?.addEventListener("click", openNewReminderForm);
    $("closeReminderFormModal")?.addEventListener("click", closeReminderForm);
    $("reminderCancelBtn")?.addEventListener("click", closeReminderForm);
    $("reminderSubmit")?.addEventListener("click", saveReminderForm);
    bindReminderLog();

    form.querySelectorAll("[data-reminder-preset]").forEach((btn) => {
      btn.addEventListener("click", () => applyReminderPreset(btn.dataset.reminderPreset));
    });

    bindDueDatePopup();

    $("reminderList")?.addEventListener("click", handleReminderListClick);
    $("reminderFilterChips")?.addEventListener("click", (event) => {
      const chip = event.target.closest("[data-reminder-filter]");
      if (!chip) return;
      reminderFilter = chip.dataset.reminderFilter;
      document.querySelectorAll("#reminderFilterChips [data-reminder-filter]").forEach((btn) => {
        const active = btn.dataset.reminderFilter === reminderFilter;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", active ? "true" : "false");
      });
      renderReminders();
    });

    const searchInput = $("reminderSearch");
    const clearSearchBtn = $("clearReminderSearch");
    searchInput?.addEventListener("input", () => {
      reminderSearchText = searchInput.value.trim().toLowerCase();
      if (clearSearchBtn) clearSearchBtn.hidden = !reminderSearchText;
      renderReminders();
    });
    clearSearchBtn?.addEventListener("click", () => {
      if (searchInput) searchInput.value = "";
      reminderSearchText = "";
      clearSearchBtn.hidden = true;
      renderReminders();
      searchInput?.focus();
    });

    $("reminderAssigneeFilter")?.addEventListener("change", (event) => {
      reminderAssigneeFilterValue = event.target.value;
      renderReminders();
    });

    $("reminderTitleInput")?.addEventListener("input", checkReminderDuplicate);
    bindReminderTicketCombobox();
  }

  // ---- Link-to-ticket combobox in the reminder form ----------------------
  function bindReminderTicketCombobox() {
    const input = $("reminderTicketSearch");
    const dropdown = $("reminderTicketDropdown");
    const combobox = $("reminderTicketCombobox");
    const clearBtn = $("clearReminderTicket");
    if (!input || !dropdown || !combobox) return;

    function ticketMatchLabel(t) {
      const device = t.device || "Device";
      const who = t.customerName || "Unknown customer";
      return `${who} — ${device}`;
    }

    function closeDropdown() {
      dropdown.hidden = true;
      combobox.classList.remove("open");
      input.setAttribute("aria-expanded", "false");
    }

    function renderDropdown(query) {
      const q = query.trim().toLowerCase();
      const matches = (tickets || [])
        .filter((t) => !q || [t.customerName, t.device, t.phone, t.id].some((v) => String(v || "").toLowerCase().includes(q)))
        .slice(0, 8);
      if (!matches.length) {
        dropdown.innerHTML = `<div class="device-dropdown-empty">No matching repairs</div>`;
      } else {
        dropdown.innerHTML = matches.map((t) => `
          <button type="button" class="device-option" role="option" data-ticket-id="${esc(t.id)}" data-ticket-label="${esc(ticketMatchLabel(t))}">
            ${esc(ticketMatchLabel(t))} <span class="rem-notes">#${esc(t.id)}</span>
          </button>`).join("");
      }
      dropdown.hidden = false;
      combobox.classList.add("open");
      input.setAttribute("aria-expanded", "true");
    }

    function selectTicket(id, label) {
      selectedTicketForReminder = id ? { id, label } : null;
      input.value = label || "";
      if (clearBtn) clearBtn.hidden = !id;
      closeDropdown();
    }
    window.RPC_REMINDER_SELECT_TICKET = selectTicket;

    input.addEventListener("input", () => {
      selectedTicketForReminder = null;
      if (clearBtn) clearBtn.hidden = true;
      renderDropdown(input.value);
    });
    input.addEventListener("focus", () => renderDropdown(input.value));
    dropdown.addEventListener("mousedown", (event) => {
      const item = event.target.closest("[data-ticket-id]");
      if (!item) return;
      event.preventDefault();
      selectTicket(item.dataset.ticketId, item.dataset.ticketLabel);
    });
    clearBtn?.addEventListener("click", () => selectTicket("", ""));
    document.addEventListener("click", (event) => {
      if (!combobox.contains(event.target)) closeDropdown();
    });
  }

  // Warn (don't block) when a very similar open reminder already exists.
  function checkReminderDuplicate() {
    const warn = $("reminderDuplicateWarning");
    if (!warn) return;
    reminderDuplicateConfirmed = false;
    const title = ($("reminderTitleInput")?.value || "").trim().toLowerCase();
    if (title.length < 4) { warn.hidden = true; return; }
    const match = REMINDERS.find((item) => {
      if (item.done || item.id === editingReminderId) return false;
      const existing = (item.title || "").trim().toLowerCase();
      if (!existing) return false;
      return existing === title || existing.includes(title) || title.includes(existing);
    });
    if (match) {
      warn.textContent = `A similar open reminder already exists: “${match.title}”.`;
      warn.hidden = false;
    } else {
      warn.hidden = true;
    }
  }

  // Quick due-date picks for staff who don't want to fuss with the datetime
  // field — "today" defaults to end of day, "tomorrow"/"week" to morning.
  function applyReminderPreset(preset) {
    const input = $("reminderDue");
    if (!input) return;
    if (preset === "none") { input.value = ""; syncReminderDueDisplay(); return; }
    const d = new Date();
    if (preset === "today") d.setHours(17, 0, 0, 0);
    else if (preset === "tomorrow") { d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); }
    else if (preset === "week") { d.setDate(d.getDate() + 7); d.setHours(9, 0, 0, 0); }
    input.value = toDatetimeLocal(d);
    syncReminderDueDisplay();
  }

  function syncReminderDueDisplay() {
    const hidden = $("reminderDue");
    const text = $("reminderDueDisplayText");
    if (!hidden || !text) return;
    const d = hidden.value ? new Date(hidden.value) : null;
    if (!d || isNaN(d)) { text.textContent = "Pick a date"; return; }
    const pad = (n) => String(n).padStart(2, "0");
    let hours = d.getHours();
    const ampm = hours >= 12 ? "PM" : "AM";
    hours = hours % 12 || 12;
    text.textContent = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}, ${hours}:${pad(d.getMinutes())} ${ampm}`;
  }

  // Custom popup that replaces the native datetime-local picker for the
  // reminder due date, so there's an in-popup Save button instead of relying
  // on the browser's own (buttonless) calendar UI.
  let dueCalPendingDate = null; // Date being edited while the popup is open, or null
  let dueCalViewYear = null;
  let dueCalViewMonth = null;
  let dueCalOutsideHandler = null;

  function isDuePopupOpen() {
    const popup = $("reminderDuePopup");
    return !!popup && !popup.hidden;
  }

  function openDuePopup() {
    const popup = $("reminderDuePopup");
    const trigger = $("reminderDueDisplay");
    const hidden = $("reminderDue");
    if (!popup || !trigger || !hidden) return;
    const existing = hidden.value ? new Date(hidden.value) : null;
    dueCalPendingDate = existing && !isNaN(existing) ? existing : null;
    const view = dueCalPendingDate || new Date();
    dueCalViewYear = view.getFullYear();
    dueCalViewMonth = view.getMonth();
    renderDueCalendar();
    renderDueTimeSelects();
    popup.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    trigger.closest(".modal-body")?.classList.add("due-popup-open");

    // Flip above the field instead of overflowing the bottom of the viewport
    // when there isn't room below (e.g. the field sits low in a short window).
    popup.classList.remove("due-popup-flip-up");
    const rect = popup.getBoundingClientRect();
    if (rect.bottom > window.innerHeight) {
      popup.classList.add("due-popup-flip-up");
    }

    dueCalOutsideHandler = (event) => {
      if (!popup.contains(event.target) && event.target !== trigger && !trigger.contains(event.target)) {
        closeDuePopup();
      }
    };
    document.addEventListener("mousedown", dueCalOutsideHandler);
  }

  function closeDuePopup() {
    const popup = $("reminderDuePopup");
    const trigger = $("reminderDueDisplay");
    if (popup) popup.hidden = true;
    if (trigger) {
      trigger.setAttribute("aria-expanded", "false");
      trigger.closest(".modal-body")?.classList.remove("due-popup-open");
    }
    if (dueCalOutsideHandler) {
      document.removeEventListener("mousedown", dueCalOutsideHandler);
      dueCalOutsideHandler = null;
    }
  }

  function renderDueCalendar() {
    const monthLabel = $("dueCalMonthLabel");
    const days = $("dueCalDays");
    if (!monthLabel || !days) return;
    const view = new Date(dueCalViewYear, dueCalViewMonth, 1);
    monthLabel.textContent = view.toLocaleDateString([], { month: "long", year: "numeric" });

    const today = new Date();
    const firstWeekday = view.getDay();
    const daysInMonth = new Date(dueCalViewYear, dueCalViewMonth + 1, 0).getDate();
    const daysInPrevMonth = new Date(dueCalViewYear, dueCalViewMonth, 0).getDate();

    const cells = [];
    for (let i = 0; i < firstWeekday; i++) {
      cells.push({ day: daysInPrevMonth - firstWeekday + 1 + i, outside: true, month: dueCalViewMonth - 1 });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push({ day: d, outside: false, month: dueCalViewMonth });
    }
    let nextMonthDay = 1;
    while (cells.length < 42) {
      cells.push({ day: nextMonthDay++, outside: true, month: dueCalViewMonth + 1 });
    }

    days.innerHTML = "";
    cells.forEach((cell) => {
      const cellDate = new Date(dueCalViewYear, cell.month, cell.day);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "due-popup-day";
      btn.textContent = String(cell.day);
      if (cell.outside) btn.classList.add("is-outside");
      if (cellDate.toDateString() === today.toDateString()) btn.classList.add("is-today");
      if (dueCalPendingDate && cellDate.toDateString() === dueCalPendingDate.toDateString()) {
        btn.classList.add("is-selected");
      }
      btn.addEventListener("click", () => {
        const base = dueCalPendingDate ? new Date(dueCalPendingDate) : new Date();
        base.setFullYear(cellDate.getFullYear(), cellDate.getMonth(), cellDate.getDate());
        if (!dueCalPendingDate) base.setHours(9, 0, 0, 0);
        dueCalPendingDate = base;
        if (cell.outside) {
          dueCalViewYear = cellDate.getFullYear();
          dueCalViewMonth = cellDate.getMonth();
        }
        renderDueCalendar();
      });
      days.appendChild(btn);
    });
  }

  function renderDueTimeSelects() {
    const hourSel = $("dueTimeHour");
    const minSel = $("dueTimeMinute");
    const ampmSel = $("dueTimeAmpm");
    if (!hourSel || !minSel || !ampmSel) return;
    if (!hourSel.dataset.filled) {
      for (let h = 1; h <= 12; h++) {
        const opt = document.createElement("option");
        opt.value = String(h);
        opt.textContent = String(h);
        hourSel.appendChild(opt);
      }
      hourSel.dataset.filled = "true";
    }
    if (!minSel.dataset.filled) {
      for (let m = 0; m < 60; m += 5) {
        const opt = document.createElement("option");
        opt.value = String(m);
        opt.textContent = String(m).padStart(2, "0");
        minSel.appendChild(opt);
      }
      minSel.dataset.filled = "true";
    }
    const source = dueCalPendingDate || (() => { const d = new Date(); d.setHours(9, 0, 0, 0); return d; })();
    let hours = source.getHours();
    const ampm = hours >= 12 ? "PM" : "AM";
    hours = hours % 12 || 12;
    const roundedMinute = Math.round(source.getMinutes() / 5) * 5 % 60;
    hourSel.value = String(hours);
    minSel.value = String(roundedMinute);
    ampmSel.value = ampm;
  }

  function saveDuePopup() {
    const hidden = $("reminderDue");
    const hourSel = $("dueTimeHour");
    const minSel = $("dueTimeMinute");
    const ampmSel = $("dueTimeAmpm");
    if (!hidden) return;
    const base = dueCalPendingDate ? new Date(dueCalPendingDate) : new Date();
    let hours = parseInt(hourSel?.value || "9", 10) % 12;
    if (ampmSel?.value === "PM") hours += 12;
    base.setHours(hours, parseInt(minSel?.value || "0", 10), 0, 0);
    hidden.value = toDatetimeLocal(base);
    syncReminderDueDisplay();
    closeDuePopup();
  }

  function clearDuePopup() {
    const hidden = $("reminderDue");
    if (hidden) hidden.value = "";
    syncReminderDueDisplay();
    closeDuePopup();
  }

  function bindDueDatePopup() {
    $("reminderDueDisplay")?.addEventListener("click", () => {
      isDuePopupOpen() ? closeDuePopup() : openDuePopup();
    });
    $("dueCalPrev")?.addEventListener("click", () => {
      dueCalViewMonth -= 1;
      if (dueCalViewMonth < 0) { dueCalViewMonth = 11; dueCalViewYear -= 1; }
      renderDueCalendar();
    });
    $("dueCalNext")?.addEventListener("click", () => {
      dueCalViewMonth += 1;
      if (dueCalViewMonth > 11) { dueCalViewMonth = 0; dueCalViewYear += 1; }
      renderDueCalendar();
    });
    $("dueCalSave")?.addEventListener("click", saveDuePopup);
    $("dueCalClear")?.addEventListener("click", clearDuePopup);
    $("reminderDuePopup")?.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeDuePopup();
    });
  }

  function resetReminderTicketField(id, label) {
    selectedTicketForReminder = id ? { id, label } : null;
    const input = $("reminderTicketSearch");
    const clearBtn = $("clearReminderTicket");
    if (input) input.value = label || "";
    if (clearBtn) clearBtn.hidden = !id;
    const dropdown = $("reminderTicketDropdown");
    if (dropdown) dropdown.hidden = true;
  }

  function resetReminderSubmitLabel() {
    const submitBtn = $("reminderSubmit");
    if (submitBtn) submitBtn.textContent = "Save reminder";
  }

  function openNewReminderForm() {
    editingReminderId = null;
    reminderDuplicateConfirmed = false;
    $("reminderFormTitle").textContent = "Add reminder";
    $("reminderId").value = "";
    $("reminderTitleInput").value = "";
    $("reminderDue").value = "";
    syncReminderDueDisplay();
    $("reminderNotes").value = "";
    if ($("reminderPriority")) $("reminderPriority").value = "";
    if ($("reminderAssignee")) $("reminderAssignee").value = "";
    resetReminderTicketField("", "");
    resetReminderSubmitLabel();
    const warn = $("reminderDuplicateWarning");
    if (warn) warn.hidden = true;
    const msg = $("reminderMessage");
    if (msg) { msg.hidden = true; msg.textContent = ""; }
    resetReminderLog(null);
    $("reminderFormModal").hidden = false;
    $("reminderTitleInput")?.focus();
  }

  function editReminder(reminder, { focusLog = false } = {}) {
    if (!reminder) return;
    editingReminderId = reminder.id;
    reminderDuplicateConfirmed = false;
    $("reminderFormTitle").textContent = "Edit reminder";
    $("reminderId").value = reminder.id;
    $("reminderTitleInput").value = reminder.title || "";
    $("reminderDue").value = reminder.dueAt ? toDatetimeLocal(reminder.dueAt) : "";
    syncReminderDueDisplay();
    $("reminderNotes").value = reminder.notes || "";
    if ($("reminderPriority")) $("reminderPriority").value = reminder.priority || "";
    if ($("reminderAssignee")) $("reminderAssignee").value = reminder.assignee || "";
    resetReminderTicketField(reminder.ticketId || "", reminder.ticketLabel || "");
    resetReminderSubmitLabel();
    const warn = $("reminderDuplicateWarning");
    if (warn) warn.hidden = true;
    const msg = $("reminderMessage");
    if (msg) { msg.hidden = true; msg.textContent = ""; }
    resetReminderLog(reminder.id);
    $("reminderFormModal").hidden = false;
    if (focusLog) $("reminderLogInput")?.focus(); else $("reminderTitleInput")?.focus();
  }

  // ---- Notes log on a reminder (like a repair's): add, edit (pencil), delete (bin) ----
  let reminderLogId = null;
  let reminderLogNotes = [];
  function reminderLogWhen(iso) {
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  }
  function reminderLogError(message) {
    const el = $("reminderLogError");
    if (!el) return;
    el.textContent = message || "";
    el.hidden = !message;
  }
  function renderReminderLog() {
    const list = $("reminderLogList");
    if (!list) return;
    list.innerHTML = reminderLogNotes.length ? reminderLogNotes.map((n) => `
      <div class="ticket-note-item" data-note-id="${esc(n.id)}">
        <div class="ticket-note-body">
          <p class="ticket-note-text">${esc(n.note)}</p>
          <span class="ticket-note-when mono">${esc(reminderLogWhen(n.created))}${n.edited ? ` · edited ${esc(reminderLogWhen(n.edited))}` : ""}</span>
        </div>
        <div class="ticket-note-actions">
          <button type="button" class="ticket-note-action ticket-note-edit" data-log-edit="${esc(n.id)}" aria-label="Edit note" title="Edit note">
            <svg class="icon" aria-hidden="true"><use href="#i-pencil"></use></svg>
          </button>
          <span class="ticket-note-divider" aria-hidden="true"></span>
          <button type="button" class="ticket-note-action ticket-note-delete" data-log-delete="${esc(n.id)}" aria-label="Delete note" title="Delete note">
            <svg class="icon" aria-hidden="true"><use href="#i-trash"></use></svg>
          </button>
        </div>
      </div>`).join("") : "";
  }
  // The list's count (on the reminder card) follows the log.
  function syncReminderNoteCount() {
    const item = REMINDERS.find((r) => r.id === reminderLogId);
    if (item && item.notesCount !== reminderLogNotes.length) { item.notesCount = reminderLogNotes.length; renderReminders(); }
  }
  async function resetReminderLog(reminderId) {
    reminderLogId = reminderId;
    reminderLogNotes = [];
    reminderLogError("");
    const input = $("reminderLogInput");
    if (input) { input.hidden = !reminderId; input.value = ""; input.disabled = false; }
    if ($("reminderLogHint")) $("reminderLogHint").hidden = !!reminderId;
    renderReminderLog();
    if (!reminderId) return;
    try {
      const data = await remindersApi({ action: "listReminderNotes", reminderId });
      if (reminderLogId !== reminderId) return; // another reminder was opened meanwhile
      reminderLogNotes = data.notes || [];
      renderReminderLog();
      syncReminderNoteCount();
    } catch (err) {
      if (reminderLogId === reminderId) reminderLogError("Couldn't load the notes: " + err.message);
    }
  }
  async function addReminderLogNote() {
    const input = $("reminderLogInput");
    const note = (input?.value || "").trim();
    if (!note || !reminderLogId) return;
    reminderLogError("");
    input.disabled = true;
    try {
      const data = await remindersApi({ action: "addReminderNote", reminderId: reminderLogId, note });
      reminderLogNotes = data.notes || [];
      input.value = "";
      renderReminderLog();
      syncReminderNoteCount();
    } catch (err) {
      reminderLogError("Couldn't add the note: " + err.message);
    } finally {
      input.disabled = false;
      input.focus();
    }
  }
  function startReminderLogEdit(item) {
    if (!item) return;
    const noteId = item.dataset.noteId;
    if ($("reminderLogList").querySelector(".is-editing")) {
      renderReminderLog();
      item = [...$("reminderLogList").querySelectorAll("[data-note-id]")].find((el) => el.dataset.noteId === noteId);
      if (!item) return;
    }
    const current = reminderLogNotes.find((n) => n.id === noteId);
    if (!current) return;
    item.classList.add("is-editing");
    item.querySelector(".ticket-note-body").innerHTML = `<textarea class="text-input ticket-note-edit-input" rows="2" aria-label="Edit note"></textarea>
      <div class="ticket-note-edit-actions">
        <button type="button" class="ghost-btn" data-log-cancel>Cancel</button>
        <button type="button" class="primary-btn" data-log-save>Save</button>
      </div>`;
    const area = item.querySelector("textarea");
    area.value = current.note;
    const fit = () => { area.style.height = "auto"; area.style.height = Math.min(area.scrollHeight, 220) + "px"; };
    area.addEventListener("input", fit);
    area.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); renderReminderLog(); return; }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.stopPropagation(); saveReminderLogEdit(item, area); }
    });
    fit();
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
  }
  async function saveReminderLogEdit(item, area) {
    const note = area.value.trim();
    const noteId = item.dataset.noteId;
    const before = reminderLogNotes.find((n) => n.id === noteId);
    if (!note) { area.focus(); reminderLogError("A note can't be empty — use the bin to delete it instead."); return; }
    if (before && note === before.note.trim()) { renderReminderLog(); return; }
    reminderLogError("");
    item.querySelectorAll("button, textarea").forEach((el) => { el.disabled = true; });
    try {
      const data = await remindersApi({ action: "updateReminderNote", reminderId: reminderLogId, noteId, note });
      reminderLogNotes = data.notes || [];
      renderReminderLog();
    } catch (err) {
      item.querySelectorAll("button, textarea").forEach((el) => { el.disabled = false; });
      area.focus();
      reminderLogError("Couldn't save the note: " + err.message);
    }
  }
  function bindReminderLog() {
    const input = $("reminderLogInput");
    const list = $("reminderLogList");
    if (!input || !list) return;
    // Enter adds the note (and never saves or submits the reminder form).
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      addReminderLogNote();
    });
    list.addEventListener("click", async (e) => {
      const editing = e.target.closest(".ticket-note-item.is-editing");
      if (editing) {
        if (e.target.closest("[data-log-cancel]")) renderReminderLog();
        else if (e.target.closest("[data-log-save]")) saveReminderLogEdit(editing, editing.querySelector("textarea"));
        return;
      }
      const editBtn = e.target.closest("[data-log-edit]");
      if (editBtn) { startReminderLogEdit(editBtn.closest(".ticket-note-item")); return; }
      const delBtn = e.target.closest("[data-log-delete]");
      if (!delBtn) return;
      if (!window.confirm("Delete this note?")) return;
      delBtn.disabled = true;
      try {
        const data = await remindersApi({ action: "deleteReminderNote", reminderId: reminderLogId, noteId: delBtn.dataset.logDelete });
        reminderLogNotes = data.notes || [];
        renderReminderLog();
        syncReminderNoteCount();
      } catch (err) {
        delBtn.disabled = false;
        reminderLogError("Couldn't delete the note: " + err.message);
      }
    });
  }

  function closeReminderForm() {
    $("reminderFormModal").hidden = true;
    if (!$("view-agenda")?.hidden) window.dispatchEvent(new Event("rpc-enter-agenda"));
    editingReminderId = null;
  }

  async function saveReminderForm() {
    const title = ($("reminderTitleInput")?.value || "").trim();
    const msg = $("reminderMessage");
    if (!title) {
      if (msg) { msg.textContent = "Add a reminder title."; msg.hidden = false; }
      return;
    }
    // Every reminder needs a date, or it never comes up.
    const dueChosen = $("reminderDue")?.value || "";
    if (!dueChosen || isNaN(new Date(dueChosen))) {
      if (msg) { msg.textContent = "Pick when it's due — every reminder needs a date."; msg.hidden = false; }
      $("reminderDueDisplay")?.focus();
      return;
    }
    const warn = $("reminderDuplicateWarning");
    if (warn && !warn.hidden && !reminderDuplicateConfirmed) {
      reminderDuplicateConfirmed = true;
      const submitBtn = $("reminderSubmit");
      if (submitBtn) submitBtn.textContent = "Save anyway";
      return;
    }
    const dueLocal = $("reminderDue")?.value || "";
    const payload = {
      title,
      notes: ($("reminderNotes")?.value || "").trim(),
      dueAt: dueLocal ? new Date(dueLocal).toISOString() : null,
      priority: $("reminderPriority")?.value || "",
      assignee: $("reminderAssignee")?.value || "",
      ticketId: selectedTicketForReminder?.id || "",
      ticketLabel: selectedTicketForReminder?.label || "",
    };
    const submitBtn = $("reminderSubmit");
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Saving…"; }
    try {
      const data = editingReminderId
        ? await remindersApi({ action: "updateReminder", id: editingReminderId, ...payload })
        : await remindersApi({ action: "addReminder", ...payload });
      setReminders(
        editingReminderId
          ? REMINDERS.map((item) => (item.id === data.reminder.id ? data.reminder : item))
          : [data.reminder].concat(REMINDERS)
      );
    } catch (err) {
      if (msg) { msg.textContent = "Couldn't save the reminder: " + err.message; msg.hidden = false; }
      return;
    } finally {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "Save reminder"; }
    }
    closeReminderForm();
    renderReminders();
    if (typeof window.RPC_TOAST === "function") window.RPC_TOAST("Saved");
  }

  async function handleReminderListClick(event) {
    const doneBox = event.target.closest("[data-reminder-toggle]");
    const editBtn = event.target.closest("[data-reminder-edit]");
    const deleteBtn = event.target.closest("[data-reminder-delete]");
    const ticketBtn = event.target.closest("[data-reminder-open-ticket]");
    const noteBtn = event.target.closest("[data-reminder-note-toggle]");
    const payoutBtn = event.target.closest("[data-reminder-payout]");
    if (payoutBtn) {
      if (typeof window.RPC_RECORD_PAYOUT === "function") window.RPC_RECORD_PAYOUT();
      return;
    }
    if (noteBtn) {
      const id = noteBtn.dataset.reminderNoteToggle;
      if (expandedReminderNotes.has(id)) expandedReminderNotes.delete(id);
      else expandedReminderNotes.add(id);
      renderReminders();
      return;
    }
    const logBtn = event.target.closest("[data-reminder-log]");
    if (logBtn) {
      editReminder(REMINDERS.find((item) => item.id === logBtn.dataset.reminderLog), { focusLog: true });
      return;
    }
    if (ticketBtn) {
      const id = ticketBtn.dataset.reminderOpenTicket;
      if (typeof window.RPC_OPEN_TICKET_BY_ID === "function") window.RPC_OPEN_TICKET_BY_ID(id);
      return;
    }
    if (editBtn && !doneBox) {
      editReminder(REMINDERS.find((item) => item.id === editBtn.dataset.reminderEdit));
      return;
    }
    if (doneBox) {
      const id = doneBox.dataset.reminderToggle;
      const current = REMINDERS.find((item) => item.id === id);
      if (!current) return;
      // Ticking a card-takings reminder would be undone by the next ledger
      // change, so send it to the thing that actually settles the balance.
      if (current.kind === "card_takings") {
        if (typeof window.RPC_RECORD_PAYOUT === "function") window.RPC_RECORD_PAYOUT();
        return;
      }
      try {
        const data = await remindersApi({ action: "updateReminder", id, done: !current.done });
        setReminders(REMINDERS.map((item) => (item.id === id ? data.reminder : item)));
        renderReminders();
      } catch (err) {
        notifyReminderError("Couldn't update reminder: " + err.message);
      }
      return;
    }
    if (!deleteBtn) return;
    if (!window.confirm("Delete this reminder?")) return;
    const id = deleteBtn.dataset.reminderDelete;
    try {
      await remindersApi({ action: "deleteReminder", id });
      setReminders(REMINDERS.filter((item) => item.id !== id));
      renderReminders();
    } catch (err) {
      notifyReminderError("Couldn't delete reminder: " + err.message);
    }
  }

  function toDatetimeLocal(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function startOfDay(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function calendarDayDiff(date, now) {
    return Math.round((startOfDay(date) - startOfDay(now)) / 86400000);
  }

  // Human-friendly due label: "Today, 5:00 PM" / "Tomorrow, 9:00 AM" /
  // "Mon, 9:00 AM" within the week / a full date beyond that, with an
  // "Overdue by N days" lead-in once the due time has passed.
  function reminderDueLabel(iso, now) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const diff = calendarDayDiff(d, now);
    const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true });
    if (diff < 0) {
      const days = Math.abs(diff);
      return `Overdue by ${days} day${days === 1 ? "" : "s"} · ${time}`;
    }
    if (diff === 0) return `Today, ${time}`;
    if (diff === 1) return `Tomorrow, ${time}`;
    if (diff < 7) return `${d.toLocaleDateString([], { weekday: "short" })}, ${time}`;
    const sameYear = d.getFullYear() === now.getFullYear();
    return `${d.toLocaleDateString([], { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" })}, ${time}`;
  }

  // "Completed 20 min ago" / "Completed yesterday" / a full date once it's old.
  function reminderCompletedLabel(iso, now) {
    if (!iso) return "Completed";
    const d = new Date(iso);
    if (isNaN(d)) return "Completed";
    const minutes = Math.round((now - d) / 60000);
    if (minutes < 1) return "Completed just now";
    if (minutes < 60) return `Completed ${minutes} min${minutes === 1 ? "" : "s"} ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `Completed ${hours} hour${hours === 1 ? "" : "s"} ago`;
    const days = Math.abs(calendarDayDiff(d, now));
    if (days === 1) return "Completed yesterday";
    if (days < 7) return `Completed ${days} days ago`;
    const sameYear = d.getFullYear() === now.getFullYear();
    return `Completed ${d.toLocaleDateString([], { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" })}`;
  }

  function reminderBucket(item, now) {
    if (!item.dueAt) return "noDue";
    const diff = calendarDayDiff(new Date(item.dueAt), now);
    if (diff < 0) return "overdue";
    if (diff === 0) return "today";
    return "upcoming";
  }

  const REMINDER_SECTION_LABELS = { overdue: "Overdue", today: "Due today", upcoming: "Upcoming", noDue: "No due date", done: "Done" };

  function filteredReminders(reminders) {
    let list = reminders;
    if (reminderFilter === "done") list = list.filter((item) => item.done);
    else if (reminderFilter !== "all") list = list.filter((item) => !item.done);
    if (reminderAssigneeFilterValue) {
      list = list.filter((item) => item.assignee === reminderAssigneeFilterValue);
    }
    if (reminderSearchText) {
      list = list.filter((item) => [item.title, item.notes, item.assignee, item.ticketLabel, REMINDER_PRIORITIES[item.priority], item.kind === "cash_reclaim" ? "cash to collect" : "", item.kind === "card_takings" ? "card takings to collect" : "", item.kind === "appointment" ? "appointment" : ""]
        .some((v) => String(v || "").toLowerCase().includes(reminderSearchText)));
    }
    return list;
  }

  function updateReminderFilterChips(counts) {
    document.querySelectorAll("#reminderFilterChips [data-reminder-filter]").forEach((btn) => {
      const key = btn.dataset.reminderFilter;
      const label = key === "open" ? "Open" : key === "done" ? "Done" : "All";
      btn.textContent = `${label} (${counts[key] || 0})`;
    });
  }

  function reminderEmptyStateHtml() {
    if (reminderFilter === "done") {
      return emptyStateHtml("i-clock", "Nothing completed yet", "Reminders you tick off show up here.");
    }
    if (!REMINDERS.length) {
      return emptyStateHtml("i-clock", "No reminders yet", "Add one to keep the team on track.");
    }
    return emptyStateHtml("i-check", "All caught up", "No open reminders right now.");
  }

  function emptyStateHtml(icon, title, sub) {
    return `<div class="empty-state rem-empty">
      <div class="empty-icon rem-empty-icon"><svg class="icon"><use href="#${icon}"></use></svg></div>
      <p class="empty-title">${esc(title)}</p>
      <p class="empty-sub">${esc(sub)}</p>
    </div>`;
  }

  function reminderRowHtml(item, now) {
    const overdue = !item.done && item.dueAt && new Date(item.dueAt).getTime() < now.getTime();
    const dueLabel = item.done
      ? reminderCompletedLabel(item.doneAt, now)
      : (item.dueAt ? reminderDueLabel(item.dueAt, now) : "");
    const noteExpanded = expandedReminderNotes.has(item.id);
    const tags = [];
    if (item.kind === "cash_reclaim") {
      tags.push(`<span class="rem-tag rem-tag-cash"><svg class="icon" aria-hidden="true" style="width:11px;height:11px"><use href="#i-cash"></use></svg>Cash to collect</span>`);
    }
    if (item.kind === "appointment") {
      tags.push(`<span class="rem-tag rem-tag-appointment"><svg class="icon" aria-hidden="true" style="width:11px;height:11px"><use href="#i-calendar"></use></svg>Appointment</span>`);
    }
    // Card takings can't be ticked off: the balance is derived from the ledger,
    // so the only thing that clears it is recording the transfer that arrived.
    // The card gets that action instead of relying on the checkbox.
    if (item.kind === "card_takings") {
      tags.push(`<button type="button" class="rem-tag rem-tag-cash" data-reminder-payout="1">
        <svg class="icon" aria-hidden="true" style="width:11px;height:11px"><use href="#i-cash"></use></svg>Record payout
      </button>`);
    }
    if (item.priority && REMINDER_PRIORITIES[item.priority]) {
      tags.push(`<span class="rem-tag rem-tag-priority pr-${esc(item.priority)}">${esc(REMINDER_PRIORITIES[item.priority])}</span>`);
    }
    if (item.assignee) {
      tags.push(`<span class="rem-tag rem-tag-assignee"><svg class="icon" aria-hidden="true" style="width:11px;height:11px"><use href="#i-user"></use></svg>${esc(item.assignee)}</span>`);
    }
    if (item.ticketId) {
      const ticketLabel = item.ticketLabel || "Linked repair";
      tags.push(`<button type="button" class="rem-tag rem-tag-ticket" data-reminder-open-ticket="${esc(item.ticketId)}" title="${esc(ticketLabel)}">
        <svg class="icon" aria-hidden="true" style="width:11px;height:11px"><use href="#i-clipboard"></use></svg><span class="rem-tag-text">${esc(ticketLabel)}</span>
      </button>`);
    }
    return `
        <article class="rem-item${item.done ? " is-done" : ""}${overdue ? " is-overdue" : ""}">
          <button type="button" class="rem-check" data-reminder-toggle="${esc(item.id)}"
            role="checkbox" aria-checked="${item.done ? "true" : "false"}"
            aria-label="${item.done ? "Mark not done" : "Mark done"}: ${esc(item.title)}">
            <svg class="icon rem-check-mark" aria-hidden="true"><use href="#i-check"></use></svg>
          </button>
          <div class="rem-body-wrap">
            <button type="button" class="rem-body" data-reminder-edit="${esc(item.id)}" aria-label="Edit ${esc(item.title)}">
              <span class="rem-title">${esc(item.title)}</span>
              ${dueLabel ? `<span class="rem-due">${esc(dueLabel)}</span>` : ""}
            </button>
            ${item.notes || item.notesCount ? `
              <div class="rem-note-row${noteExpanded ? " is-open" : ""}">
                ${item.notes ? `<span class="rem-note-preview">${noteExpanded ? esc(item.notes) : "Note added"}</span>
                <button type="button" class="rem-note-toggle" data-reminder-note-toggle="${esc(item.id)}" aria-expanded="${noteExpanded ? "true" : "false"}">
                  ${noteExpanded ? "Hide note" : "View note"}
                </button>` : ""}
                ${item.notesCount ? `<button type="button" class="rem-note-toggle" data-reminder-log="${esc(item.id)}">${item.notesCount} logged note${item.notesCount === 1 ? "" : "s"}</button>` : ""}
              </div>` : ""}
            ${tags.length ? `<div class="rem-tags">${tags.join("")}</div>` : ""}
          </div>
          <button type="button" class="rem-delete" data-reminder-delete="${esc(item.id)}" aria-label="Delete ${esc(item.title)}">
            <svg class="icon" aria-hidden="true"><use href="#i-trash"></use></svg>
          </button>
        </article>`;
  }

  function renderReminders() {
    const list = $("reminderList");
    const count = $("reminderCount");
    if (!list && !count) return;
    const now = new Date();
    const reminders = REMINDERS.slice().sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (a.done && b.done) return new Date(b.doneAt || 0) - new Date(a.doneAt || 0);
      if (!a.dueAt && !b.dueAt) return 0;
      if (!a.dueAt) return 1;
      if (!b.dueAt) return -1;
      return new Date(a.dueAt) - new Date(b.dueAt);
    });
    const openCount = reminders.filter((item) => !item.done).length;
    updateReminderFilterChips({ open: openCount, done: reminders.length - openCount, all: reminders.length });

    const visible = filteredReminders(reminders);
    // Apple-style: a single count beside the list title, not a sentence.
    if (count) count.textContent = visible.length ? String(visible.length) : "";
    if (!list) return;

    if (!visible.length) {
      list.innerHTML = reminderEmptyStateHtml();
      return;
    }

    if (reminderFilter === "done") {
      list.innerHTML = `<div class="rem-group-items">${visible.map((item) => reminderRowHtml(item, now)).join("")}</div>`;
      return;
    }

    const buckets = { overdue: [], today: [], upcoming: [], noDue: [], done: [] };
    visible.forEach((item) => {
      buckets[item.done ? "done" : reminderBucket(item, now)].push(item);
    });
    const order = reminderFilter === "all"
      ? ["overdue", "today", "upcoming", "noDue", "done"]
      : ["overdue", "today", "upcoming", "noDue"];

    list.innerHTML = order
      .filter((key) => buckets[key].length)
      .map((key) => `
        <section class="rem-group${key === "overdue" ? " is-overdue-group" : ""}">
          <h3 class="rem-group-title">${esc(REMINDER_SECTION_LABELS[key])}<span class="rem-group-count">${buckets[key].length}</span></h3>
          <div class="rem-group-items">${buckets[key].map((item) => reminderRowHtml(item, now)).join("")}</div>
        </section>`)
      .join("");
  }

  /* ---- On-screen reminder alerts ------------------------------------- */
  // Reminders are only useful if they interrupt you. Once a reminder's due
  // time passes, it pops up as a card over whatever tab is open — the
  // Reminders tab itself is only where you go to manage the list. Snoozes are
  // per-device (localStorage) on purpose: a snooze is "not now, on this
  // screen", not a change to the shared reminder everyone else sees.
  const ALERT_SNOOZE_KEY = "rpc_reminder_alert_snooze";
  const ALERT_MINIMIZE_KEY = "rpc_reminder_alert_minimized";
  const ALERT_POLL_MS = 60000;
  // Reminders load lazily so the first paint stays fast (see the note at the
  // bottom of this file); the alert poller waits for the page to settle
  // before making its first request for the same reason.
  const ALERT_FIRST_RUN_MS = 4000;
  const shownAlertIds = new Set();
  // Cards from the Settings "Test reminder" button. Local to this tab and
  // never written to the server — they exist only to prove the alert works.
  const demoAlerts = [];
  let alertPollTimer = null;
  // Which alert card (if any) currently has its custom snooze date/time
  // picker expanded. Only one at a time — closing one card's picker when
  // another opens keeps the stack from getting tall on a phone.
  let customSnoozeOpenId = null;
  // Minimize collapses the card stack down to a small pill without
  // snoozing/silencing anything — unlike snooze, it doesn't stop a reminder
  // from being "due", it just gets it off the screen until reopened. Persisted
  // (per-device) across reloads as the set of reminder ids that were on
  // screen at the time, so refreshing the app doesn't pop it back open —
  // only clicking the pill, or a reminder due now that wasn't in that set
  // (a genuinely new one), expands it again.
  let minimizedForIds = readMinimizedIds();

  function readMinimizedIds() {
    const raw = readJson(ALERT_MINIMIZE_KEY, null);
    return raw && Array.isArray(raw.ids) ? new Set(raw.ids) : null;
  }

  function writeMinimizedIds(ids) {
    writeJson(ALERT_MINIMIZE_KEY, ids ? { ids: Array.from(ids) } : null);
  }

  function readSnoozes() {
    const raw = readJson(ALERT_SNOOZE_KEY, {});
    return raw && typeof raw === "object" ? raw : {};
  }

  function snoozeAlert(id, untilMs, dueAt) {
    const snoozes = readSnoozes();
    snoozes[id] = { until: untilMs, due: dueAt || "" };
    writeJson(ALERT_SNOOZE_KEY, snoozes);
  }

  // Drop snoozes for reminders that are gone or finished, so the store can't
  // grow forever on a tablet that never clears its storage.
  function pruneSnoozes() {
    const snoozes = readSnoozes();
    const live = new Set(REMINDERS.filter((item) => !item.done).map((item) => item.id));
    let changed = false;
    Object.keys(snoozes).forEach((id) => {
      if (!live.has(id)) { delete snoozes[id]; changed = true; }
    });
    if (changed) writeJson(ALERT_SNOOZE_KEY, snoozes);
  }

  function alertIsSilenced(item, now) {
    const entry = readSnoozes()[item.id];
    if (!entry) return false;
    // Re-scheduling a reminder is an explicit "chase me at this new time",
    // which cancels any snooze taken against the old due time.
    if ((entry.due || "") !== (item.dueAt || "")) return false;
    return Number(entry.until || 0) > now;
  }

  function dueReminders(now) {
    return demoAlerts.concat(REMINDERS).filter((item) => {
      if (item.done || !item.dueAt) return false;
      const due = new Date(item.dueAt).getTime();
      if (isNaN(due) || due > now) return false;
      return !alertIsSilenced(item, now);
    });
  }

  function alertStack() {
    let box = document.getElementById("reminderAlerts");
    if (!box) {
      box = document.createElement("div");
      box.id = "reminderAlerts";
      box.className = "reminder-alerts";
      box.setAttribute("role", "alertdialog");
      box.setAttribute("aria-label", "Reminders due now");
      document.body.appendChild(box);
      box.addEventListener("click", handleAlertClick);
    }
    return box;
  }

  /* ---- Alert chime + speech ------------------------------------------- */
  // Per-device, because "read it out loud" is a decision about the room the
  // screen is in, not about the shared reminder list.
  const ALERT_SOUND_KEY = "rpc_reminder_alert_sound";
  const ALERT_SPEECH_KEY = "rpc_reminder_alert_speech";
  const ALERT_VOICE_KEY = "rpc_reminder_alert_voice";
  let audioCtx = null;

  function alertSoundOn() { return readJson(ALERT_SOUND_KEY, true) !== false; }
  function alertSpeechOn() { return readJson(ALERT_SPEECH_KEY, false) === true; }

  /* ---- Picking a Siri-ish voice ---------------------------------------- */
  // Apple doesn't expose the actual Siri voices to web speech — the closest
  // thing on a Mac or iPhone is Samantha, the American voice Siri was
  // originally built from. Left alone, browsers pick their own default
  // (Daniel, a British male, on macOS), which sounds nothing like Siri, so
  // the voice is chosen deliberately here. Ranked by how close each one is;
  // the "Siri" entries are first in case Apple ever does publish them.
  const SIRI_VOICE_RANK = [
    "siri",
    "samantha",
    "ava",
    "allison",
    "susan",
    "zoe",
    "nicky",
    "karen",
    "serena",
    "moira",
    "tessa",
  ];

  function englishVoices() {
    if (!("speechSynthesis" in window)) return [];
    return window.speechSynthesis.getVoices().filter((v) => /^en\b|^en-/i.test(v.lang));
  }

  // Novelty voices ship on every Mac ("Bubbles", "Zarvox", "Bad News", …) and
  // would be absurd reading out a reminder about money owed. Only offer the
  // ones that read as a person.
  const NOVELTY_VOICES = /^(albert|bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|junior|ralph|fred|kathy|grandma|grandpa)\b/i;

  function selectableVoices() {
    return englishVoices().filter((v) => !NOVELTY_VOICES.test(v.name));
  }

  function rankVoice(voice) {
    const name = voice.name.toLowerCase();
    const index = SIRI_VOICE_RANK.findIndex((candidate) => name.includes(candidate));
    if (index >= 0) return index;
    // Unknown name: still prefer a local US English voice over a remote or
    // non-US one, which is the next best guess at the Siri register.
    return SIRI_VOICE_RANK.length + (/^en-US/i.test(voice.lang) ? 0 : 1) + (voice.localService ? 0 : 2);
  }

  function alertVoice() {
    const voices = selectableVoices();
    if (!voices.length) return null;
    const saved = readJson(ALERT_VOICE_KEY, "");
    if (saved) {
      const match = voices.find((v) => v.name === saved);
      if (match) return match;
    }
    return voices.slice().sort((a, b) => rankVoice(a) - rankVoice(b))[0];
  }
  // Sorin reads its answers in the same voice as the reminders.
  window.RPC_PREFERRED_VOICE = alertVoice;

  // A two-note rising tone in the shape of Siri's, rather than a sample file:
  // nothing to download, nothing to 404 on a cached deploy, and it cuts
  // through shop noise without startling. Each note gets a soft attack and a
  // long tail so it rings rather than beeps.
  const CHIME_LEAD_MS = 520;
  function playAlertChime() {
    if (!alertSoundOn()) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      // Browsers start the context suspended until the page has been
      // interacted with; resume() is a no-op once that has happened.
      if (audioCtx.state === "suspended") audioCtx.resume();
      const start = audioCtx.currentTime;
      // G5 then C6 — the rising fourth Siri opens on.
      [[783.99, 0], [1046.5, 0.18]].forEach(([freq, offset]) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        // A touch of triangle over a pure sine gives it a glassy edge that
        // carries across a room without getting shrill.
        osc.type = "triangle";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, start + offset);
        gain.gain.exponentialRampToValueAtTime(0.13, start + offset + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.55);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(start + offset);
        osc.stop(start + offset + 0.6);
      });
    } catch (_) {
      // Audio blocked or unavailable — the card on screen is still the alert.
    }
  }

  // Siri leads with "Here's your reminder:" and reads the rest as one calm
  // sentence, so the phrasing follows that rather than barking the title.
  function alertSpeechText(item) {
    // Trim punctuation the title already ends with, so the spoken sentence
    // doesn't come out with a doubled full stop.
    const title = String(item.title || "").replace(/[.!?\s]+$/, "");
    // Money reads better spoken than written: "$210" would otherwise come out
    // as "dollar two hundred and ten" in some voices.
    const spoken = title.replace(/\$([\d,]+(?:\.\d{2})?)/g, (_, amount) => {
      const value = Number(String(amount).replace(/,/g, ""));
      if (!isFinite(value)) return amount;
      const whole = Math.floor(value);
      const cents = Math.round((value - whole) * 100);
      return `${whole} dollar${whole === 1 ? "" : "s"}${cents ? ` and ${cents} cent${cents === 1 ? "" : "s"}` : ""}`;
    });
    const lead = item.kind === "card_takings" ? "Here's your reminder to collect the card takings"
      : item.kind === "cash_reclaim" ? "Here's your reminder to collect cash"
      : item.kind === "appointment" ? "Here's your reminder about an upcoming appointment"
      : "Here's your reminder";
    return `${lead}. ${spoken}.`;
  }

  function speakAlert(item, { immediate = false } = {}) {
    if (!alertSpeechOn() || !("speechSynthesis" in window)) return;
    const start = () => {
      try {
        const utterance = new SpeechSynthesisUtterance(alertSpeechText(item));
        const voice = alertVoice();
        if (voice) {
          utterance.voice = voice;
          utterance.lang = voice.lang;
        }
        // Siri's register: an even, unhurried pace at natural pitch. Slowing
        // it down any further is what makes web speech sound robotic.
        utterance.rate = 1.02;
        utterance.pitch = 1;
        utterance.volume = 1;
        // Cancel anything still being read so two reminders falling due
        // together don't talk over each other.
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utterance);
      } catch (_) {}
    };
    // Let the chime ring out first, the way Siri's tone precedes her voice.
    if (immediate || !alertSoundOn()) start();
    else setTimeout(start, CHIME_LEAD_MS);
  }

  function announceAlert(item) {
    playAlertChime();
    speakAlert(item);
  }

  function bindAlertPrefsOnce() {
    const soundBox = $("alertSoundToggle");
    const speechBox = $("alertSpeechToggle");
    const testBtn = $("testReminderAlertBtn");
    if (soundBox && !soundBox.dataset.bound) {
      soundBox.dataset.bound = "true";
      soundBox.checked = alertSoundOn();
      soundBox.addEventListener("change", () => {
        writeJson(ALERT_SOUND_KEY, soundBox.checked);
        if (soundBox.checked) playAlertChime();
      });
    }
    if (speechBox && !speechBox.dataset.bound) {
      speechBox.dataset.bound = "true";
      speechBox.checked = alertSpeechOn();
      speechBox.addEventListener("change", () => {
        writeJson(ALERT_SPEECH_KEY, speechBox.checked);
        renderVoiceOptions();
        // Sample it straight away, and skip the chime lead-in — this is a
        // preview of the voice, not a reminder going off.
        if (speechBox.checked) speakAlert({ title: "Call the supplier about the screen order", kind: "" }, { immediate: true });
      });
    }
    bindVoicePickerOnce();
    if (testBtn && !testBtn.dataset.bound) {
      testBtn.dataset.bound = "true";
      testBtn.addEventListener("click", fireTestAlert);
    }
    const note = $("alertPrefsNote");
    if (note && !("speechSynthesis" in window)) {
      note.textContent = "This browser can't read reminders out loud — the chime and the on-screen card still work.";
      note.hidden = false;
    }
  }

  // Which voices exist differs by device and even by browser on the same
  // device, so the auto-picked one is offered as a default rather than
  // imposed — someone who prefers a different voice can say so.
  function renderVoiceOptions() {
    const field = $("alertVoiceField");
    const select = $("alertVoiceSelect");
    const help = $("alertVoiceHelp");
    if (!field || !select) return;
    const voices = selectableVoices();
    field.hidden = !alertSpeechOn() || !voices.length;
    if (field.hidden) return;
    const best = voices.slice().sort((a, b) => rankVoice(a) - rankVoice(b))[0];
    const saved = readJson(ALERT_VOICE_KEY, "");
    select.innerHTML = `<option value="">Closest to Siri (${esc(best ? best.name : "automatic")})</option>` +
      voices.slice().sort((a, b) => rankVoice(a) - rankVoice(b))
        .map((v) => `<option value="${esc(v.name)}">${esc(v.name)} — ${esc(v.lang)}</option>`).join("");
    select.value = saved && voices.some((v) => v.name === saved) ? saved : "";
    if (help) {
      help.textContent = "Apple keeps the real Siri voices off the web, so this picks the closest system voice available on this device.";
    }
  }

  function bindVoicePickerOnce() {
    const select = $("alertVoiceSelect");
    if (!select || select.dataset.bound) return;
    select.dataset.bound = "true";
    select.addEventListener("change", () => {
      writeJson(ALERT_VOICE_KEY, select.value);
      speakAlert({ title: "Call the supplier about the screen order", kind: "" }, { immediate: true });
    });
    // getVoices() is empty until the browser has loaded its voice list, which
    // on Chrome happens after first paint — rebuild the menu when it lands.
    if ("speechSynthesis" in window) {
      window.speechSynthesis.addEventListener("voiceschanged", renderVoiceOptions);
    }
    renderVoiceOptions();
  }

  // A real card, driven through the same render path as a genuine reminder,
  // so the test proves the actual alert works rather than a mock of it.
  function fireTestAlert() {
    const demo = {
      id: "DEMO:" + Date.now(),
      title: "Test reminder — this is how an alert looks",
      notes: "Dismiss it with the ✕, or tick it off. Nothing was saved to the shared list.",
      dueAt: new Date(Date.now() - 1000).toISOString(),
      done: false,
      assignee: "",
      priority: "",
      ticketId: "",
      kind: "",
      amount: null,
      expenseId: "",
    };
    demoAlerts.push(demo);
    renderAlerts();
  }

  function alertCardHtml(item, now) {
    const cash = item.kind === "cash_reclaim" || item.kind === "card_takings";
    const appt = item.kind === "appointment";
    const overdueMs = now - new Date(item.dueAt).getTime();
    const late = overdueMs > 60000 ? reminderDueLabel(item.dueAt, new Date(now)) : "Due now";
    const meta = [];
    if (item.assignee) meta.push(esc(item.assignee));
    if (item.priority && REMINDER_PRIORITIES[item.priority]) meta.push(esc(REMINDER_PRIORITIES[item.priority]));
    const icon = cash ? "i-cash" : appt ? "i-calendar" : "i-clock";
    const eyebrow = item.kind === "card_takings" ? "Card takings to collect"
      : cash ? "Cash to collect" : appt ? "Appointment coming up" : "Reminder";
    const openLabel = item.kind === "card_takings" ? "Account"
      : cash ? "Expenses" : appt ? "Appointments" : "Open reminders";
    return `
      <article class="reminder-alert${cash ? " is-cash" : ""}${appt ? " is-appointment" : ""}" data-alert-id="${esc(item.id)}">
        <div class="reminder-alert-head">
          <span class="reminder-alert-icon"><svg class="icon" aria-hidden="true"><use href="#${icon}"></use></svg></span>
          <div class="reminder-alert-heading">
            <p class="reminder-alert-eyebrow">${eyebrow}${meta.length ? " · " + meta.join(" · ") : ""}</p>
            <h4 class="reminder-alert-title">${esc(item.title)}</h4>
            <p class="reminder-alert-due">${esc(late)}</p>
          </div>
          <button type="button" class="reminder-alert-minimize" data-alert-minimize="1" aria-label="Minimize">
            <svg class="icon" aria-hidden="true"><use href="#i-chevron-down"></use></svg>
          </button>
          <button type="button" class="reminder-alert-close" data-alert-snooze="60" aria-label="Dismiss for an hour">
            <svg class="icon" aria-hidden="true"><use href="#i-xmark"></use></svg>
          </button>
        </div>
        ${item.notes ? `<p class="reminder-alert-notes">${esc(item.notes)}</p>` : ""}
        <div class="reminder-alert-actions">
          <button type="button" class="primary-btn reminder-alert-done" data-alert-done="1">${cash ? "Collected" : "Mark done"}</button>
          ${item.ticketId ? `<button type="button" class="ghost-btn" data-alert-ticket="${esc(item.ticketId)}">Open repair</button>` : ""}
          <button type="button" class="ghost-btn" data-alert-open="1">${openLabel}</button>
        </div>
        <div class="reminder-alert-snooze">
          <span>Snooze</span>
          <button type="button" class="chip" data-alert-snooze="15">15 min</button>
          <button type="button" class="chip" data-alert-snooze="60">1 hour</button>
          <button type="button" class="chip" data-alert-snooze="tomorrow">Tomorrow</button>
          <button type="button" class="chip${customSnoozeOpenId === item.id ? " active" : ""}" data-alert-snooze="custom">Custom…</button>
        </div>
        ${customSnoozeOpenId === item.id ? `
        <div class="reminder-alert-custom-snooze">
          <input type="datetime-local" class="text-input" data-alert-custom-input value="${esc(defaultCustomSnoozeValue(now))}" min="${esc(toDatetimeLocal(new Date(now)))}" />
          <button type="button" class="ghost-btn" data-alert-snooze-custom-set="1">Set</button>
          <button type="button" class="ghost-btn" data-alert-snooze-custom-cancel="1">Cancel</button>
        </div>` : ""}
      </article>`;
  }

  // Default the custom snooze picker an hour out — close enough to "later
  // today" for most uses, and every field stays editable from there.
  function defaultCustomSnoozeValue(now) {
    return toDatetimeLocal(new Date(now + 60 * 60000));
  }

  function minimizedPillHtml(count) {
    const label = `${count} reminder${count === 1 ? "" : "s"} due`;
    // Count and words are split so the phone header chip can show just the
    // count; the aria-label keeps the full phrase for screen readers.
    return `<button type="button" class="reminder-alert-pill" data-alert-restore="1" aria-label="${label}. Show reminders">
      <svg class="icon" aria-hidden="true"><use href="#i-clock"></use></svg>
      <span class="reminder-alert-pill-count">${count}</span><span class="reminder-alert-pill-label"> reminder${count === 1 ? "" : "s"} due</span>
      <svg class="icon reminder-alert-pill-chevron" aria-hidden="true"><use href="#i-chevron-down"></use></svg>
    </button>`;
  }

  function renderAlerts() {
    const now = Date.now();
    const due = dueReminders(now).sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
    const box = document.getElementById("reminderAlerts");
    if (!due.length) {
      shownAlertIds.clear();
      if (minimizedForIds) { minimizedForIds = null; writeMinimizedIds(null); }
      if (box) { box.innerHTML = ""; box.dataset.signature = ""; box.hidden = true; box.classList.remove("is-minimized"); }
      updateReminderNavBadge(0);
      return;
    }
    // A reminder due now that wasn't part of the set minimized last time is
    // "a new reminder being shown" — that always breaks out of minimize,
    // whether that happened seconds ago on this screen or the minimize was
    // restored from a previous session.
    if (minimizedForIds && !due.every((item) => minimizedForIds.has(item.id))) {
      minimizedForIds = null;
      writeMinimizedIds(null);
    }
    const isMinimized = !!minimizedForIds;
    const stack = alertStack();
    stack.hidden = false;
    stack.classList.toggle("is-minimized", isMinimized);
    // Only a few at a time — a wall of cards is as easy to ignore as none,
    // and on a phone two full-width cards already fill most of the screen.
    const visible = due.slice(0, window.innerWidth < 640 ? 2 : 3);
    // Include the open custom-picker id and minimized state so toggling
    // either forces a re-render even though it doesn't change which
    // reminders are due.
    const signature = (isMinimized ? "min:" + due.length : visible.map((item) => item.id + ":" + item.dueAt).join("|") + "|custom:" + customSnoozeOpenId);
    if (stack.dataset.signature !== signature) {
      stack.dataset.signature = signature;
      stack.innerHTML = isMinimized ? minimizedPillHtml(due.length) : visible.map((item) => alertCardHtml(item, now)).join("") +
        (due.length > visible.length ? `<button type="button" class="reminder-alert-more" data-alert-open="1">+${due.length - visible.length} more due</button>` : "");
      // Only actually-new cards make a sound — a re-render because one card
      // was snoozed must not re-announce the ones that were already showing.
      const fresh = visible.filter((item) => !shownAlertIds.has(item.id));
      visible.forEach((item) => shownAlertIds.add(item.id));
      if (fresh.length) announceAlert(fresh[0]);
    }
    updateReminderNavBadge(due.length);
  }

  // The phone bottom bar's "More" badge adds up what's waiting behind it:
  // reminders due (here) and new client collection bookings
  // (assets/appointments.js).
  const moreCounts = { reminders: 0, bookings: 0, expenses: 0 };
  window.RPC_SET_NAV_COUNT = (kind, count) => {
    moreCounts[kind] = Math.max(0, Number(count) || 0);
    const total = moreCounts.reminders + moreCounts.bookings + moreCounts.expenses;
    const moreBadge = document.getElementById("bottomNavMoreBadge");
    if (!moreBadge) return;
    moreBadge.hidden = !total;
    moreBadge.textContent = total > 99 ? "99+" : String(total || "");
    const parts = [];
    if (moreCounts.reminders) parts.push(`${moreCounts.reminders} reminder${moreCounts.reminders === 1 ? "" : "s"} due`);
    if (moreCounts.bookings) parts.push(`${moreCounts.bookings} new collection booking${moreCounts.bookings === 1 ? "" : "s"}`);
    if (moreCounts.expenses) parts.push(`${moreCounts.expenses} repair${moreCounts.expenses === 1 ? "" : "s"} with expenses to confirm`);
    document.getElementById("bottomNavMore")?.setAttribute("aria-label", parts.length ? `More, ${parts.join(", ")}` : "More");
  };

  function updateReminderNavBadge(count) {
    document.querySelectorAll('.nav-btn[data-target="reminders"]').forEach((btn) => {
      let badge = btn.querySelector(".nav-badge");
      if (!count) { badge?.remove(); return; }
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "nav-badge";
        btn.appendChild(badge);
      }
      badge.textContent = count > 99 ? "99+" : String(count);
      badge.setAttribute("aria-label", `${count} reminder${count === 1 ? "" : "s"} due`);
    });
    // Reminders sits behind "More" on the phone bottom bar, so surface the
    // count there too.
    window.RPC_SET_NAV_COUNT("reminders", count);
  }

  function isDemoAlert(id) {
    return String(id || "").startsWith("DEMO:");
  }

  function dropDemoAlert(id) {
    const index = demoAlerts.findIndex((item) => item.id === id);
    if (index >= 0) demoAlerts.splice(index, 1);
    shownAlertIds.delete(id);
  }

  async function handleAlertClick(event) {
    const card = event.target.closest("[data-alert-id]");
    const openBtn = event.target.closest("[data-alert-open]");
    const ticketBtn = event.target.closest("[data-alert-ticket]");
    const snoozeBtn = event.target.closest("[data-alert-snooze]");
    const customSetBtn = event.target.closest("[data-alert-snooze-custom-set]");
    const customCancelBtn = event.target.closest("[data-alert-snooze-custom-cancel]");
    const doneBtn = event.target.closest("[data-alert-done]");
    const minimizeBtn = event.target.closest("[data-alert-minimize]");
    const restoreBtn = event.target.closest("[data-alert-restore]");
    const id = card?.dataset.alertId;
    const item = id ? demoAlerts.concat(REMINDERS).find((r) => r.id === id) : null;

    if (minimizeBtn) {
      minimizedForIds = new Set(dueReminders(Date.now()).map((item) => item.id));
      writeMinimizedIds(minimizedForIds);
      renderAlerts();
      return;
    }
    if (restoreBtn) {
      minimizedForIds = null;
      writeMinimizedIds(null);
      renderAlerts();
      return;
    }
    if (ticketBtn) {
      if (typeof window.RPC_OPEN_TICKET_BY_ID === "function") window.RPC_OPEN_TICKET_BY_ID(ticketBtn.dataset.alertTicket);
      return;
    }
    if (openBtn) {
      const target = item && item.kind === "card_takings" ? "account"
        : item && item.kind === "cash_reclaim" ? "expenses"
        : item && item.kind === "appointment" ? "appointments" : "reminders";
      if (typeof window.RPC_SHOW_VIEW === "function") window.RPC_SHOW_VIEW(target);
      return;
    }
    if (customCancelBtn) {
      customSnoozeOpenId = null;
      renderAlerts();
      return;
    }
    if (customSetBtn) {
      if (!item) return;
      const input = card?.querySelector("[data-alert-custom-input]");
      const until = input?.value ? new Date(input.value).getTime() : NaN;
      if (!input || isNaN(until)) { input?.reportValidity(); return; }
      snoozeAlert(item.id, until, item.dueAt);
      shownAlertIds.delete(item.id);
      customSnoozeOpenId = null;
      renderAlerts();
      return;
    }
    if (snoozeBtn) {
      if (!item) return;
      if (isDemoAlert(item.id)) { dropDemoAlert(item.id); renderAlerts(); return; }
      const value = snoozeBtn.dataset.alertSnooze;
      if (value === "custom") {
        customSnoozeOpenId = item.id;
        renderAlerts();
        return;
      }
      let until;
      if (value === "tomorrow") {
        const d = new Date();
        d.setDate(d.getDate() + 1);
        d.setHours(9, 0, 0, 0);
        until = d.getTime();
      } else {
        until = Date.now() + Number(value) * 60000;
      }
      snoozeAlert(item.id, until, item.dueAt);
      shownAlertIds.delete(item.id);
      renderAlerts();
      return;
    }
    if (!doneBtn || !item) return;
    if (customSnoozeOpenId === item.id) customSnoozeOpenId = null;
    if (isDemoAlert(item.id)) { dropDemoAlert(item.id); renderAlerts(); return; }
    doneBtn.disabled = true;
    try {
      const data = await remindersApi({ action: "updateReminder", id: item.id, done: true });
      setReminders(REMINDERS.map((r) => (r.id === item.id ? data.reminder : r)));
      renderReminders();
      renderAlerts();
      // A cash reclaim just settled its expense server-side. A device without
      // Accounting can't load expenses, and has no list to refresh anyway.
      if (item.kind === "cash_reclaim" && !window.RPC_DEVICE_ACCESS?.isHidden("accounting")) loadExpenses();
      if (typeof window.RPC_TOAST === "function") {
        window.RPC_TOAST(item.kind === "cash_reclaim" ? "Cash marked as collected" : "Reminder done", { tone: "info", duration: 3000 });
      }
    } catch (err) {
      doneBtn.disabled = false;
      notifyReminderError("Couldn't update reminder: " + err.message);
    }
  }

  // Poll rather than push: this app talks to a serverless API with no socket,
  // and a minute of lag on a shop to-do is fine. Polling pauses while the tab
  // is hidden and catches up the moment it comes back.
  async function pollReminderAlerts() {
    // Only the network side backs off while the tab is in the background —
    // the render always runs, so a due card is already on screen the moment
    // someone comes back, and an embedded/webview context that never reports
    // itself visible still gets its alerts. No PIN means the API would reject
    // us anyway; the cached list is rendered either way.
    // Nobody using the app (assets/activity.js): skip the fetch so the
    // database can sleep — due cards still show from the loaded list.
    const fresh = !document.hidden && pin() && !window.RPC_ACTIVITY?.isIdle() ? await loadReminders({ quiet: true }) : false;
    // Only prune against a list this tab just fetched. A background tab skips
    // the fetch and still holds the list from when it was opened, so it
    // doesn't know about reminders created since — pruning there wiped the
    // snoozes other tabs had just taken on them, and they popped right back.
    if (fresh) pruneSnoozes();
    renderAlerts();
  }

  function startReminderAlerts() {
    if (alertPollTimer) return;
    window.addEventListener("rpc-active", () => pollReminderAlerts());
    bindAlertPrefsOnce();
    setTimeout(() => { pollReminderAlerts(); }, ALERT_FIRST_RUN_MS);
    alertPollTimer = setInterval(pollReminderAlerts, ALERT_POLL_MS);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) pollReminderAlerts();
    });
    // A due time can pass without any new data arriving, so re-render on a
    // shorter beat than the network poll.
    setInterval(renderAlerts, 15000);
  }

  // Lets the expense screens (and anything else that writes a reminder
  // server-side) pull the list and re-evaluate what should be on screen.
  window.RPC_REFRESH_REMINDERS = async () => {
    await loadReminders();
    renderAlerts();
  };

  startReminderAlerts();

  window.addEventListener("rpc-enter-reminders", initReminders);

  window.addEventListener("rpc-enter-dashboard", () => loadDashboard({ force: true }));
  window.addEventListener("rpc-enter-targets", () => {
    bindTargetsSubnavOnce();
    renderGoalEditor({ goal: monthlyGoal() });
    // Refresh ticket data so the progress strip reflects today's sales,
    // then re-render the strip once the fresh numbers land.
    loadDashboard().then(() => renderTargetProgress());
  });
  window.addEventListener("rpc-enter-expenses", initExpenses);
  // Sorin logged or changed expenses (assets/orin.js): show them straight away.
  window.RPC_EXPENSES_RELOAD = () => loadExpenses();
  window.addEventListener("rpc-tickets", (event) => {
    tickets = (event.detail?.tickets || []).map(normalizeTicket);
    render({});
    // Refresh an open Sales breakdown too (e.g. after an invoice edit updated
    // a repair) — unless an amount is mid-edit there.
    const modal = $("salesBreakdownModal");
    const typing = document.activeElement?.matches?.(".sales-amt") && modal?.contains(document.activeElement);
    if (modal && !modal.hidden && !typing) renderSalesBreakdown();
  });
  window.addEventListener("rpc-inventory", (event) => {
    inventoryItems = (event.detail?.items || []).map(normalizeInventoryItem);
    render({});
  });

  // Dashboard and Expenses both start hidden (Prices is the default view), so
  // their data is fetched lazily by the "rpc-enter-*" listeners above rather
  // than at boot — eagerly loading tickets, monthly sales and inventory here
  // put three requests on the critical path for a tab the user usually isn't
  // looking at, which is what made the first paint slow on mobile. The
  // last-view restore in intake.js goes through navigateTo(), so it still
  // fires rpc-enter-dashboard when Dashboard *is* the tab being reopened.
  renderGoalEditor({ goal: monthlyGoal() });
})();

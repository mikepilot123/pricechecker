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

  // ---- Suggested expenses and expense periods (assets/dashboard-expenses.js) ----
  const {
    initExpenses, loadExpenses, renderExpenses,
  } = window.RPC_DASHBOARD_PARTS.expenses({
    $, EXPENSE_CATEGORIES, EXPENSE_PERIOD_KEY, INTAKE_URL, LEGACY_EXPENSES_KEY,
    changeExpenseCollection, closeExpenseCollections, collectedAmount, collectionButtons, esc,
    expenseMoney, expensesApi, formatDate, money, notifyExpenseError, openExpenseCollections, pin,
    refreshExpenseDependents, remainingAmount, remindersApi, renderRepairHint, renderRepairOptions,
    repairFromInput, repairLabel, repairLinkHtml, repairTickets, saveExpenseCollection,
    setExpenses, setRepairField, setRepairSpend, settleExpenseFromList,
    get EXPENSES() { return EXPENSES; }, set EXPENSES(v) { EXPENSES = v; },
    get REMINDERS() { return REMINDERS; }, set REMINDERS(v) { REMINDERS = v; },
    get REPAIR_SPEND() { return REPAIR_SPEND; }, set REPAIR_SPEND(v) { REPAIR_SPEND = v; },
    get collectionBusy() { return collectionBusy; }, set collectionBusy(v) { collectionBusy = v; },
    get collectionExpenseId() { return collectionExpenseId; }, set collectionExpenseId(v) { collectionExpenseId = v; },
    get editingExpenseId() { return editingExpenseId; }, set editingExpenseId(v) { editingExpenseId = v; },
    get expenseCategoryFilter() { return expenseCategoryFilter; }, set expenseCategoryFilter(v) { expenseCategoryFilter = v; },
    get expensePeriodKey() { return expensePeriodKey; }, set expensePeriodKey(v) { expensePeriodKey = v; },
    get expensePeriodType() { return expensePeriodType; }, set expensePeriodType(v) { expensePeriodType = v; },
    get expenseSearchQuery() { return expenseSearchQuery; }, set expenseSearchQuery(v) { expenseSearchQuery = v; },
    get applyReminderPreset() { return applyReminderPreset; },
    get bindReminderFormOnce() { return bindReminderFormOnce; },
    get calendarDayDiff() { return calendarDayDiff; },
    get checkReminderDuplicate() { return checkReminderDuplicate; },
    get editReminder() { return editReminder; },
    get loadReminderTechnicians() { return loadReminderTechnicians; },
    get loadReminders() { return loadReminders; },
    get openNewReminderForm() { return openNewReminderForm; },
    get syncReminderDueDisplay() { return syncReminderDueDisplay; },
    get toDatetimeLocal() { return toDatetimeLocal; },
  });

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

  // ---- Reminders tab, notes log and on-screen alerts (assets/dashboard-reminders.js) ----
  const {
    applyReminderPreset, bindReminderFormOnce, calendarDayDiff, checkReminderDuplicate,
    editReminder, loadReminderTechnicians, loadReminders, openNewReminderForm,
    syncReminderDueDisplay, toDatetimeLocal,
  } = window.RPC_DASHBOARD_PARTS.reminders({
    $, INTAKE_URL, REMINDER_PRIORITIES, esc, loadExpenses, notifyReminderError, pin, readJson,
    remindersApi, setReminders, writeJson,
    get REMINDERS() { return REMINDERS; }, set REMINDERS(v) { REMINDERS = v; },
    get REM_TECHNICIANS() { return REM_TECHNICIANS; }, set REM_TECHNICIANS(v) { REM_TECHNICIANS = v; },
    get editingReminderId() { return editingReminderId; }, set editingReminderId(v) { editingReminderId = v; },
    get remTechniciansLoaded() { return remTechniciansLoaded; }, set remTechniciansLoaded(v) { remTechniciansLoaded = v; },
    get reminderAssigneeFilterValue() { return reminderAssigneeFilterValue; }, set reminderAssigneeFilterValue(v) { reminderAssigneeFilterValue = v; },
    get reminderDuplicateConfirmed() { return reminderDuplicateConfirmed; }, set reminderDuplicateConfirmed(v) { reminderDuplicateConfirmed = v; },
    get reminderFilter() { return reminderFilter; }, set reminderFilter(v) { reminderFilter = v; },
    get reminderSearchText() { return reminderSearchText; }, set reminderSearchText(v) { reminderSearchText = v; },
    get selectedTicketForReminder() { return selectedTicketForReminder; }, set selectedTicketForReminder(v) { selectedTicketForReminder = v; },
    get tickets() { return tickets; }, set tickets(v) { tickets = v; },
  });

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

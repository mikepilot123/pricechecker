// Reminders tab, notes log and on-screen alerts
// Part of assets/dashboard.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_DASHBOARD_PARTS ||= {}).reminders = (app) => {
  const {
    $, INTAKE_URL, REMINDER_PRIORITIES, esc, loadExpenses, notifyReminderError, pin, readJson,
    remindersApi, setReminders, writeJson,
  } = app;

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
    if (app.remTechniciansLoaded) return;
    try {
      const res = await fetch(INTAKE_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ pin: pin(), action: "listTechnicians" }),
      });
      const data = await res.json();
      if (data.ok) {
        app.REM_TECHNICIANS = (data.technicians || [])
          .map((t) => String(t.name || "").trim())
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b));
      }
    } catch (_) {
      // Offline / no pin yet — assignee dropdown just stays empty.
    } finally {
      app.remTechniciansLoaded = true;
      renderReminderAssigneeOptions();
    }
  }

  function renderReminderAssigneeOptions() {
    const formSelect = $("reminderAssignee");
    if (formSelect) {
      const current = formSelect.value;
      formSelect.innerHTML = `<option value="">Unassigned</option>` +
        app.REM_TECHNICIANS.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
      formSelect.value = app.REM_TECHNICIANS.includes(current) ? current : "";
    }
    const filterSelect = $("reminderAssigneeFilter");
    if (filterSelect) {
      const current = filterSelect.value;
      filterSelect.innerHTML = `<option value="">Everyone</option>` +
        app.REM_TECHNICIANS.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
      filterSelect.value = app.REM_TECHNICIANS.includes(current) ? current : "";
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
      app.reminderFilter = chip.dataset.reminderFilter;
      document.querySelectorAll("#reminderFilterChips [data-reminder-filter]").forEach((btn) => {
        const active = btn.dataset.reminderFilter === app.reminderFilter;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", active ? "true" : "false");
      });
      renderReminders();
    });

    const searchInput = $("reminderSearch");
    const clearSearchBtn = $("clearReminderSearch");
    searchInput?.addEventListener("input", () => {
      app.reminderSearchText = searchInput.value.trim().toLowerCase();
      if (clearSearchBtn) clearSearchBtn.hidden = !app.reminderSearchText;
      renderReminders();
    });
    clearSearchBtn?.addEventListener("click", () => {
      if (searchInput) searchInput.value = "";
      app.reminderSearchText = "";
      clearSearchBtn.hidden = true;
      renderReminders();
      searchInput?.focus();
    });

    $("reminderAssigneeFilter")?.addEventListener("change", (event) => {
      app.reminderAssigneeFilterValue = event.target.value;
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
      const matches = (app.tickets || [])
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
      app.selectedTicketForReminder = id ? { id, label } : null;
      input.value = label || "";
      if (clearBtn) clearBtn.hidden = !id;
      closeDropdown();
    }
    window.RPC_REMINDER_SELECT_TICKET = selectTicket;

    input.addEventListener("input", () => {
      app.selectedTicketForReminder = null;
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
    app.reminderDuplicateConfirmed = false;
    const title = ($("reminderTitleInput")?.value || "").trim().toLowerCase();
    if (title.length < 4) { warn.hidden = true; return; }
    const match = app.REMINDERS.find((item) => {
      if (item.done || item.id === app.editingReminderId) return false;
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
    app.selectedTicketForReminder = id ? { id, label } : null;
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
    app.editingReminderId = null;
    app.reminderDuplicateConfirmed = false;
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
    app.editingReminderId = reminder.id;
    app.reminderDuplicateConfirmed = false;
    $("reminderFormTitle").textContent = "Edit reminder";
    $("reminderId").value = reminder.id;
    $("reminderTitleInput").value = reminder.title || "";
    $("reminderDue").value = reminder.dueAt ? toDatetimeLocal(reminder.dueAt) : "";
    syncReminderDueDisplay();
    $("reminderNotes").value = "";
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
    if (focusLog) $("reminderNotes")?.focus(); else $("reminderTitleInput")?.focus();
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
  // The original note is also used by alerts and generated reminders. Show it
  // alongside the dated entries while keeping those existing callers in sync.
  function reminderHistory() {
    const reminder = app.REMINDERS.find(r => r.id === reminderLogId);
    if (!reminder?.notes) return reminderLogNotes;
    return [...reminderLogNotes, { id: "original", note: reminder.notes, created: reminder.created }];
  }

  async function changeHistoryNote(noteId, note) {
    const reminderId = reminderLogId;
    if (noteId === "original") {
      const data = await remindersApi({ action: "updateReminder", id: reminderId, notes: note || "" });
      setReminders(app.REMINDERS.map(r => r.id === reminderId ? data.reminder : r));
    } else {
      const data = await remindersApi({ action: note == null ? "deleteReminderNote" : "updateReminderNote", reminderId, noteId, note });
      if (reminderId !== reminderLogId) return;
      reminderLogNotes = data.notes;
      syncReminderNoteCount();
    }
    renderReminderLog();
    renderReminders();
  }
  function renderReminderLog() {
    const list = $("reminderLogList");
    if (!list) return;
    list.innerHTML = reminderHistory().map((n) => `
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
      </div>`).join("");
  }
  // The list's count (on the reminder card) follows the log.
  function syncReminderNoteCount() {
    const item = app.REMINDERS.find((r) => r.id === reminderLogId);
    if (item && item.notesCount !== reminderLogNotes.length) { item.notesCount = reminderLogNotes.length; renderReminders(); }
  }
  async function resetReminderLog(reminderId) {
    reminderLogId = reminderId;
    reminderLogNotes = [];
    reminderLogError("");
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
  function startReminderLogEdit(item) {
    if (!item) return;
    const noteId = item.dataset.noteId;
    if ($("reminderLogList").querySelector(".is-editing")) {
      renderReminderLog();
      item = [...$("reminderLogList").querySelectorAll("[data-note-id]")].find((el) => el.dataset.noteId === noteId);
      if (!item) return;
    }
    const current = reminderHistory().find((n) => n.id === noteId);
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
    const before = reminderHistory().find((n) => n.id === noteId);
    if (!note) { area.focus(); reminderLogError("A note can't be empty — use the bin to delete it instead."); return; }
    if (before && note === before.note.trim()) { renderReminderLog(); return; }
    reminderLogError("");
    item.querySelectorAll("button, textarea").forEach((el) => { el.disabled = true; });
    try {
      await changeHistoryNote(noteId, note);
    } catch (err) {
      item.querySelectorAll("button, textarea").forEach((el) => { el.disabled = false; });
      area.focus();
      reminderLogError("Couldn't save the note: " + err.message);
    }
  }
  function bindReminderLog() {
    const list = $("reminderLogList");
    if (!list) return;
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
        await changeHistoryNote(delBtn.dataset.logDelete, null);
      } catch (err) {
        delBtn.disabled = false;
        reminderLogError("Couldn't delete the note: " + err.message);
      }
    });
  }

  function closeReminderForm() {
    $("reminderFormModal").hidden = true;
    if (!$("view-agenda")?.hidden) window.dispatchEvent(new Event("rpc-enter-agenda"));
    app.editingReminderId = null;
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
    if (warn && !warn.hidden && !app.reminderDuplicateConfirmed) {
      app.reminderDuplicateConfirmed = true;
      const submitBtn = $("reminderSubmit");
      if (submitBtn) submitBtn.textContent = "Save anyway";
      return;
    }
    const dueLocal = $("reminderDue")?.value || "";
    const payload = {
      title,
      [app.editingReminderId ? "appendNote" : "notes"]: $("reminderNotes").value.trim(),
      dueAt: dueLocal ? new Date(dueLocal).toISOString() : null,
      priority: $("reminderPriority")?.value || "",
      assignee: $("reminderAssignee")?.value || "",
      ticketId: app.selectedTicketForReminder?.id || "",
      ticketLabel: app.selectedTicketForReminder?.label || "",
    };
    const submitBtn = $("reminderSubmit");
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Saving…"; }
    try {
      const data = app.editingReminderId
        ? await remindersApi({ action: "updateReminder", id: app.editingReminderId, ...payload })
        : await remindersApi({ action: "addReminder", ...payload });
      setReminders(
        app.editingReminderId
          ? app.REMINDERS.map((item) => (item.id === data.reminder.id ? data.reminder : item))
          : [data.reminder].concat(app.REMINDERS)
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
    const payoutBtn = event.target.closest("[data-reminder-payout]");
    if (payoutBtn) {
      if (typeof window.RPC_RECORD_PAYOUT === "function") window.RPC_RECORD_PAYOUT();
      return;
    }
    const logBtn = event.target.closest("[data-reminder-log]");
    if (logBtn) {
      editReminder(app.REMINDERS.find((item) => item.id === logBtn.dataset.reminderLog), { focusLog: true });
      return;
    }
    if (ticketBtn) {
      const id = ticketBtn.dataset.reminderOpenTicket;
      if (typeof window.RPC_OPEN_TICKET_BY_ID === "function") window.RPC_OPEN_TICKET_BY_ID(id);
      return;
    }
    if (editBtn && !doneBox) {
      editReminder(app.REMINDERS.find((item) => item.id === editBtn.dataset.reminderEdit));
      return;
    }
    if (doneBox) {
      const id = doneBox.dataset.reminderToggle;
      const current = app.REMINDERS.find((item) => item.id === id);
      if (!current) return;
      // Ticking a card-takings reminder would be undone by the next ledger
      // change, so send it to the thing that actually settles the balance.
      if (current.kind === "card_takings") {
        if (typeof window.RPC_RECORD_PAYOUT === "function") window.RPC_RECORD_PAYOUT();
        return;
      }
      try {
        const data = await remindersApi({ action: "updateReminder", id, done: !current.done });
        setReminders(app.REMINDERS.map((item) => (item.id === id ? data.reminder : item)));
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
      setReminders(app.REMINDERS.filter((item) => item.id !== id));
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
    if (app.reminderFilter === "done") list = list.filter((item) => item.done);
    else if (app.reminderFilter !== "all") list = list.filter((item) => !item.done);
    if (app.reminderAssigneeFilterValue) {
      list = list.filter((item) => item.assignee === app.reminderAssigneeFilterValue);
    }
    if (app.reminderSearchText) {
      list = list.filter((item) => [item.title, item.notes, item.assignee, item.ticketLabel, REMINDER_PRIORITIES[item.priority], item.kind === "cash_reclaim" ? "cash to collect" : "", item.kind === "card_takings" ? "card takings to collect" : "", item.kind === "appointment" ? "appointment" : ""]
        .some((v) => String(v || "").toLowerCase().includes(app.reminderSearchText)));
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
    if (app.reminderFilter === "done") {
      return emptyStateHtml("i-clock", "Nothing completed yet", "Reminders you tick off show up here.");
    }
    if (!app.REMINDERS.length) {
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
    const noteCount = Number(item.notesCount || 0) + Number(!!item.notes);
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
            ${noteCount ? `<div class="rem-note-row"><button type="button" class="rem-note-toggle" data-reminder-log="${esc(item.id)}">View ${noteCount} note${noteCount === 1 ? "" : "s"}</button></div>` : ""}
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
    const reminders = app.REMINDERS.slice().sort((a, b) => {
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

    if (app.reminderFilter === "done") {
      list.innerHTML = `<div class="rem-group-items">${visible.map((item) => reminderRowHtml(item, now)).join("")}</div>`;
      return;
    }

    const buckets = { overdue: [], today: [], upcoming: [], noDue: [], done: [] };
    visible.forEach((item) => {
      buckets[item.done ? "done" : reminderBucket(item, now)].push(item);
    });
    const order = app.reminderFilter === "all"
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
    const live = new Set(app.REMINDERS.filter((item) => !item.done).map((item) => item.id));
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
    return demoAlerts.concat(app.REMINDERS).filter((item) => {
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
    const item = id ? demoAlerts.concat(app.REMINDERS).find((r) => r.id === id) : null;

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
      setReminders(app.REMINDERS.map((r) => (r.id === item.id ? data.reminder : r)));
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

  return {
    applyReminderPreset, bindReminderFormOnce, calendarDayDiff, checkReminderDuplicate,
    editReminder, loadReminderTechnicians, loadReminders, openNewReminderForm,
    syncReminderDueDisplay, toDatetimeLocal,
  };
};

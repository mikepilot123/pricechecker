// Agenda — a Notion-style page per person and day (server: lib/agenda.js via api/intake.js).
// Rows feel like Notion to-dos: a round check, the title edited in place, a drag
// handle that shows on hover, and a "New to-do" line that stays ready after each
// Enter. Changes show at once (optimistic) and are saved in the background; if a
// save fails the page reloads from the server and says why.
(() => {
  const $ = (id) => document.getElementById("agenda-" + id);
  const view = document.getElementById("view-agenda");
  if (!view) return;
  const TZ = "America/Port_of_Spain";
  const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const phone = matchMedia("(max-width: 899px)");
  const sizePanel = () => { $("panel").open = !phone.matches; };
  sizePanel();
  phone.addEventListener("change", sizePanel);

  let generation = 0;
  let items = [];
  let sources = {};
  let money = false;
  let tab = "reminders";
  let dragId = null;

  const context = () => ({ person: $("person").value, day: $("day").value });
  const api = (action, data) => window.RPC_AGENDA_API({
    action,
    ownerPin: action.startsWith("listAgenda") ? window.RPC_CURRENT_OWNER_PIN?.() || undefined : undefined,
    ...context(),
    ...data,
  });
  const status = (message) => { $("status").textContent = message || ""; };
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const tt = (n) => "TT$" + Number(n || 0).toLocaleString("en-TT", { maximumFractionDigits: 2 });
  const KIND = { reminder: "Reminder", repair: "Repair", appointment: "Appointment", lead: "Lead", custom: "To-do" };

  function dayLabel(day) {
    const d = new Date(day + "T12:00:00");
    if (isNaN(d)) return day;
    const diff = Math.round((d - new Date(today() + "T12:00:00")) / 86400000);
    const words = diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : diff === -1 ? "Yesterday" : "";
    const date = d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
    return words ? `${words} · ${date}` : date;
  }

  // ---- Loading -----------------------------------------------------------------------
  async function refresh({ quiet = false } = {}) {
    const token = ++generation;
    $("day-label").textContent = dayLabel($("day").value);
    if (!$("person").value) {
      items = []; sources = {};
      render();
      status("Add a technician in Settings to start an agenda.");
      return;
    }
    if (!quiet) status("Loading…");
    try {
      const [agenda, lists] = await Promise.all([
        api("listAgenda"),
        api("listAgendaSuggestions", { everyone: $("all").checked }),
      ]);
      if (generation !== token) return;
      items = agenda.items || [];
      money = !!agenda.canSeeMoney;
      sources = lists || {};
      status("");
      render();
    } catch (e) {
      if (generation === token) status(e.message);
    }
  }

  // Save in the background; on failure, reload from the server and say why.
  async function save(action, data, { reload = false, after } = {}) {
    try {
      await api(action, data);
      if (after) await after();
      if (reload) await refresh({ quiet: true });
    } catch (e) {
      await refresh({ quiet: true });
      status(e.message);
    }
  }

  // ---- Rendering ---------------------------------------------------------------------
  function metaLine(i) {
    if (i.stale) return `<span class="ag-meta-stale">No longer open</span>`;
    return [money && i.amount != null ? `<span class="ag-money">${esc(tt(i.amount))}</span>` : "", i.reason ? esc(i.reason) : ""].filter(Boolean).join(" · ");
  }
  function tagHtml(i) {
    const label = i.kind === "repair" && i.refId ? `Repair #${i.refId}` : KIND[i.kind] || i.kind;
    return `<span class="ag-tag ag-tag-${esc(i.kind)}">${esc(label)}</span>`;
  }
  function rowHtml(i) {
    return `<li class="ag-row${i.done ? " is-done" : ""}${i.stale ? " is-stale" : ""}" data-id="${esc(i.id)}">
        <span class="ag-handle" draggable="true" title="Drag to reorder" aria-hidden="true">⋮⋮</span>
        <button type="button" class="ag-check" role="checkbox" aria-checked="${i.done}" aria-label="${i.done ? "Mark not done" : "Mark done"}: ${esc(i.title)}" ${i.stale ? "disabled" : ""}>
          <svg class="icon" aria-hidden="true"><use href="#i-check"></use></svg>
        </button>
        <div class="ag-body">
          <div class="ag-line">
            <span class="ag-text" contenteditable="${i.stale ? "false" : "plaintext-only"}" spellcheck="true" data-edit="title" role="textbox" aria-label="To-do title">${esc(i.title)}</span>
            ${tagHtml(i)}
          </div>
          ${metaLine(i) ? `<div class="ag-meta">${metaLine(i)}</div>` : ""}
          <div class="ag-note${i.note ? "" : " is-empty"}" contenteditable="${i.stale ? "false" : "plaintext-only"}" data-edit="note" role="textbox" aria-label="Note" data-placeholder="Add a note">${esc(i.note || "")}</div>
        </div>
        <div class="ag-row-tools">
          <button type="button" class="ag-quiet ag-move" data-move="-1" aria-label="Move up" title="Move up">↑</button>
          <button type="button" class="ag-quiet ag-move" data-move="1" aria-label="Move down" title="Move down">↓</button>
          <button type="button" class="ag-quiet ag-remove" data-remove aria-label="Remove ${esc(i.title)} from the agenda" title="Remove from agenda"><svg class="icon"><use href="#i-xmark"></use></svg></button>
        </div>
      </li>`;
  }

  function render() {
    const todo = items.filter((i) => !i.done);
    const done = items.filter((i) => i.done);
    $("list").innerHTML = todo.map(rowHtml).join("") || (items.length ? "" : `<li class="ag-empty">Nothing planned yet. Add a to-do below, or let “Suggest my day” fill it with what earns the most.</li>`);
    $("done").innerHTML = done.map(rowHtml).join("");
    $("done-wrap").hidden = !done.length;
    $("done-label").textContent = `Done · ${done.length}`;

    // Callout: progress and the money in play.
    const live = items.filter((i) => !i.stale);
    $("callout").hidden = !items.length;
    const pct = live.length ? Math.round((done.length / items.length) * 100) : 0;
    $("progress").style.width = pct + "%";
    const inPlay = live.filter((i) => !i.done).reduce((n, i) => n + Number(i.amount || 0), 0);
    $("summary").innerHTML = `<strong>${done.length} of ${items.length} done</strong>${money && inPlay ? ` · <span class="ag-money">${esc(tt(inPlay))}</span> still in play today` : ""}`;

    $("fill").hidden = items.length > 0;
    $("move").hidden = !($("day").value < today() && todo.length);

    // Side panel.
    $("all-label").hidden = tab !== "reminders";
    $("rem").setAttribute("aria-selected", String(tab === "reminders"));
    $("sug").setAttribute("aria-selected", String(tab === "suggestions"));
    const list = sources[tab] || [];
    $("options").innerHTML = list.length ? list.map((i) => {
      const added = items.some((a) => a.kind === i.kind && String(a.refId) === String(i.refId));
      return `<li class="ag-option${added ? " is-added" : ""}">
          <div class="ag-option-body">
            ${i.kind === "reminder" ? `<button type="button" class="ag-option-title" data-open-reminder="${esc(i.refId)}">${esc(i.title)}</button>` : `<span class="ag-option-title">${esc(i.title)}</span>`}
            <div class="ag-meta">${tagHtml(i)}${metaLine(i) ? " " + metaLine(i) : ""}</div>
          </div>
          <button type="button" class="ag-add" data-add-kind="${esc(i.kind)}" data-add-ref="${esc(i.refId)}" ${added ? "disabled" : ""}>${added ? "Added" : "+ Add"}</button>
        </li>`;
    }).join("") : `<li class="ag-empty">${tab === "reminders" ? "No open reminders." : "No suggestions for this day."}</li>`;
  }

  // ---- Row actions ---------------------------------------------------------------------
  const itemOf = (el) => items.find((i) => String(i.id) === el.closest("[data-id]")?.dataset.id);

  function toggleDone(item) {
    item.done = !item.done;
    render();
    save("updateAgendaItem", { id: item.id, done: item.done }, { after: item.kind === "reminder" ? window.RPC_REFRESH_REMINDERS : null });
  }
  function move(item, by) {
    const todo = items.filter((i) => !i.done);
    const from = todo.indexOf(item);
    const to = from + by;
    if (from < 0 || to < 0 || to >= todo.length) return;
    todo.splice(to, 0, todo.splice(from, 1)[0]);
    applyOrder(todo);
  }
  function applyOrder(todo) {
    items = [...todo, ...items.filter((i) => i.done)];
    render();
    save("reorderAgenda", { ids: items.map((i) => i.id) });
  }
  function remove(item) {
    items = items.filter((i) => i !== item);
    render();
    save("removeAgendaItem", { id: item.id }, { reload: true });
  }

  function onListClick(e) {
    const item = itemOf(e.target);
    if (!item) return;
    if (e.target.closest(".ag-check")) toggleDone(item);
    else if (e.target.closest("[data-remove]")) remove(item);
    else if (e.target.closest("[data-move]")) move(item, Number(e.target.closest("[data-move]").dataset.move));
  }
  $("list").addEventListener("click", onListClick);
  $("done").addEventListener("click", onListClick);

  // Click a title or note to edit it in place (like a Notion block). Enter or leaving saves; Esc undoes.
  function onEditKey(e) {
    const field = e.target.closest("[data-edit]");
    if (!field) return;
    if (e.key === "Enter" && !(e.shiftKey && field.dataset.edit === "note")) { e.preventDefault(); field.blur(); }
    else if (e.key === "Escape") {
      e.preventDefault();
      const item = itemOf(field);
      field.textContent = item ? (field.dataset.edit === "title" ? item.title : item.note || "") : field.textContent;
      field.blur();
    }
  }
  function onEditBlur(e) {
    const field = e.target.closest?.("[data-edit]");
    if (!field) return;
    const item = itemOf(field);
    if (!item) return;
    const key = field.dataset.edit;
    const value = field.textContent.replace(/\s+\n/g, "\n").trim();
    if (key === "title" && !value) { field.textContent = item.title; status("A to-do needs a title — use × to remove it."); return; }
    if (value === (item[key] || "")) return;
    item[key] = value;
    field.classList.toggle("is-empty", key === "note" && !value);
    save("updateAgendaItem", { id: item.id, [key]: value });
  }
  for (const list of [$("list"), $("done")]) {
    list.addEventListener("keydown", onEditKey);
    list.addEventListener("focusout", onEditBlur);
  }

  // Drag to reorder: hover a row and drag its handle; the row lands where it's dropped.
  $("list").addEventListener("dragstart", (e) => {
    const handle = e.target.closest(".ag-handle");
    if (!handle) return;
    dragId = handle.closest("[data-id]").dataset.id;
    handle.closest(".ag-row").classList.add("is-dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragId);
  });
  $("list").addEventListener("dragover", (e) => {
    if (dragId == null) return;
    e.preventDefault();
    const row = e.target.closest(".ag-row");
    $("list").querySelectorAll(".drop-before, .drop-after").forEach((r) => r.classList.remove("drop-before", "drop-after"));
    if (!row || row.dataset.id === dragId) return;
    const r = row.getBoundingClientRect();
    row.classList.add(e.clientY < r.top + r.height / 2 ? "drop-before" : "drop-after");
  });
  $("list").addEventListener("drop", (e) => {
    if (dragId == null) return;
    e.preventDefault();
    const row = e.target.closest(".ag-row");
    const todo = items.filter((i) => !i.done);
    const moving = todo.find((i) => String(i.id) === dragId);
    if (row && moving && row.dataset.id !== dragId) {
      const rest = todo.filter((i) => i !== moving);
      const target = rest.findIndex((i) => String(i.id) === row.dataset.id);
      const r = row.getBoundingClientRect();
      rest.splice(target + (e.clientY < r.top + r.height / 2 ? 0 : 1), 0, moving);
      applyOrder(rest);
    }
  });
  $("list").addEventListener("dragend", () => {
    dragId = null;
    $("list").querySelectorAll(".is-dragging, .drop-before, .drop-after").forEach((r) => r.classList.remove("is-dragging", "drop-before", "drop-after"));
  });

  // "New to-do": Enter adds it and keeps the line ready for the next one.
  $("new").addEventListener("keydown", async (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    const title = $("new").value.trim();
    if (!title || !$("person").value) return;
    $("new").value = "";
    items = [...items.filter((i) => !i.done), { id: "pending-" + Date.now(), kind: "custom", title, note: "", done: false }, ...items.filter((i) => i.done)];
    render();
    await save("addAgendaItem", { kind: "custom", title }, { reload: true });
    $("new").focus();
  });

  // ---- Side panel ----------------------------------------------------------------------
  $("options").addEventListener("click", (e) => {
    const open = e.target.closest("[data-open-reminder]");
    if (open) { window.RPC_EDIT_REMINDER?.(open.dataset.openReminder)?.catch?.((err) => status(err.message)); return; }
    const add = e.target.closest("[data-add-kind]");
    if (!add || add.disabled) return;
    add.disabled = true;
    add.textContent = "Added";
    add.closest(".ag-option")?.classList.add("is-added");
    save("addAgendaItem", { kind: add.dataset.addKind, refId: add.dataset.addRef }, { reload: true });
  });
  $("rem").onclick = () => { tab = "reminders"; render(); };
  $("sug").onclick = () => { tab = "suggestions"; render(); };
  $("all").onchange = () => refresh({ quiet: true });

  // ---- Person and day ------------------------------------------------------------------
  $("day").value = today();
  $("day").onchange = () => refresh();
  $("person").onchange = () => {
    try { localStorage.setItem("agenda-person", $("person").value); } catch (_) {}
    refresh();
  };
  $("today").onclick = () => { $("day").value = today(); refresh(); };
  for (const b of view.querySelectorAll("[data-shift]")) {
    b.onclick = () => {
      const d = new Date($("day").value + "T12:00:00");
      d.setDate(d.getDate() + Number(b.dataset.shift));
      $("day").value = d.toISOString().slice(0, 10);
      refresh();
    };
  }
  $("fill").onclick = () => { status("Planning your day…"); save("fillAgenda", {}, { reload: true }); };
  $("move").onclick = () => save("moveUnfinishedAgenda", {}, { after: () => { $("day").value = today(); }, reload: true });

  window.addEventListener("rpc-enter-agenda", async () => {
    try {
      const { technicians } = await api("listTechnicians");
      const names = (technicians || []).map((t) => t.name).filter(Boolean).sort();
      const current = $("person").value;
      $("person").replaceChildren(...names.map((n) => new Option(n, n)));
      let last = current;
      try { last = current || localStorage.getItem("agenda-person"); } catch (_) {}
      if (names.includes(last)) $("person").value = last;
      await refresh();
    } catch (e) {
      status(e.message);
    }
  });
})();

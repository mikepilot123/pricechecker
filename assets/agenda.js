// Agenda — a Notion-style page, one shared agenda for the shop per day (server: lib/agenda.js via api/intake.js).
// Rows behave like a Notion to-do list: numbered by their place in the day (ticking one
// off keeps every number as it was), the title edited in
// place, Enter starts the next to-do right below (splitting the text at the cursor),
// Backspace on an empty to-do removes it, ↑/↓ move between them, and a drag handle
// shows on hover. Changes show at once and save in the background without redrawing
// the list under the cursor; if a save fails the page reloads and says why.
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
  let draftSeq = 0;
  let rendering = false; // a redraw is replacing the rows: ignore the focus it moves
  // A typed "1." / "2)" in front of a to-do is dropped: the list numbers itself.
  const cleanTitle = (t) => String(t || "").replace(/^\s*\d{1,3}[.)]\s+/, "").trim();
  const keyOf = (i) => i.key || (i.key = i.id != null ? "id-" + i.id : "new-" + (++draftSeq));

  // One shared agenda for the shop (lib/agenda.js SHOP_AGENDA): it covers everyone's work.
  const PERSON = "shop";
  const context = () => ({ person: PERSON, day: $("day").value });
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
    if (!quiet) status("Loading…");
    try {
      const [agenda, lists] = await Promise.all([
        api("listAgenda"),
        api("listAgendaSuggestions", { everyone: true }),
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
    if (i.kind === "custom") return ""; // plain to-dos need no label
    const label = i.kind === "repair" && i.refId ? `Repair #${i.refId}` : KIND[i.kind] || i.kind;
    return `<span class="ag-tag ag-tag-${esc(i.kind)}">${esc(label)}</span>`;
  }
  // A to-do's number is its place in the whole day, done ones included, so ticking one
  // off leaves the others' numbers as they were.
  const numberOf = (i) => items.indexOf(i) + 1;
  function rowHtml(i) {
    return `<li class="ag-row${i.done ? " is-done" : ""}${i.stale ? " is-stale" : ""}${i.draft ? " is-draft" : ""}" data-key="${esc(keyOf(i))}"${i.id != null ? ` data-id="${esc(i.id)}"` : ""}>
        <span class="ag-handle" draggable="true" title="Drag to reorder" aria-hidden="true">⋮⋮</span>
        <button type="button" class="ag-check" role="checkbox" aria-checked="${i.done}" aria-label="${i.done ? "Mark not done" : "Mark done"}: ${esc(i.title)}" ${i.stale ? "disabled" : ""}>
          <svg class="icon" aria-hidden="true"><use href="#i-check"></use></svg>
        </button>
        <div class="ag-body">
          <div class="ag-line">
            <span class="ag-num" aria-hidden="true">${numberOf(i)}.</span><span class="ag-text" contenteditable="${i.stale ? "false" : "plaintext-only"}" spellcheck="true" data-edit="title" role="textbox" aria-label="To-do title" data-placeholder="To-do">${esc(i.draft ? i.title : cleanTitle(i.title) || i.title)}</span>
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

  // Caret position inside an editable to-do, as a character offset.
  function caretOf(el) {
    const sel = window.getSelection();
    if (!sel.rangeCount || !el.contains(sel.anchorNode)) return null;
    const r = sel.getRangeAt(0).cloneRange();
    r.selectNodeContents(el);
    r.setEnd(sel.anchorNode, sel.anchorOffset);
    return r.toString().length;
  }
  function placeCaret(el, offset = Infinity) {
    el.focus();
    const sel = window.getSelection();
    const r = document.createRange();
    const node = el.firstChild;
    if (node && node.nodeType === 3) r.setStart(node, Math.min(offset, node.length));
    else r.setStart(el, offset === 0 || !el.childNodes.length ? 0 : el.childNodes.length);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  }
  const fieldOf = (key, edit = "title") => view.querySelector(`[data-key="${CSS.escape(key)}"] [data-edit="${edit}"]`);

  function render() {
    const todo = items.filter((i) => !i.done);
    const done = items.filter((i) => i.done);
    // Keep the cursor where it was across the redraw.
    const active = document.activeElement?.closest?.("[data-edit]");
    const keep = active && view.contains(active)
      ? { key: active.closest("[data-key]")?.dataset.key, edit: active.dataset.edit, at: caretOf(active) } : null;
    rendering = true;
    $("list").innerHTML = todo.map(rowHtml).join("") || (items.length ? "" : `<li class="ag-empty">Nothing planned yet. Add a to-do below, or let “Suggest my day” fill it with what earns the most.</li>`);
    $("done").innerHTML = done.map(rowHtml).join("");
    if (keep?.key) { const el = fieldOf(keep.key, keep.edit); if (el) placeCaret(el, keep.at ?? Infinity); }
    rendering = false;
    $("done-wrap").hidden = !done.length;
    $("done-label").textContent = `Done · ${done.length}`;

    renderSummary();
    $("move").hidden = !($("day").value < today() && todo.length);
    renderPanel();
  }

  // Callout: progress and the money in play (an empty new to-do doesn't count yet).
  function renderSummary() {
    const done = items.filter((i) => i.done);
    const real = items.filter((i) => !i.draft);
    const live = real.filter((i) => !i.stale);
    $("callout").hidden = !real.length;
    const pct = real.length ? Math.round((done.length / real.length) * 100) : 0;
    $("progress").style.width = pct + "%";
    const inPlay = live.filter((i) => !i.done).reduce((n, i) => n + Number(i.amount || 0), 0);
    $("summary").innerHTML = `<strong>${done.length} of ${real.length} done</strong>${money && inPlay ? ` · <span class="ag-money">${esc(tt(inPlay))}</span> still in play today` : ""}`;

    $("fill").hidden = real.length > 0;
  }

  // Side panel: reminders and suggestions to add.
  function renderPanel() {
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
  const itemOf = (el) => { const key = el.closest("[data-key]")?.dataset.key; return items.find((i) => keyOf(i) === key); };

  function toggleDone(item) {
    if (item.draft) return; // nothing to tick yet
    item.done = !item.done;
    render();
    (item.saving || Promise.resolve()).then(() => item.id != null &&
      save("updateAgendaItem", { id: item.id, done: item.done }, { after: item.kind === "reminder" ? window.RPC_REFRESH_REMINDERS : null }));
  }
  function move(item, by) {
    const todo = items.filter((i) => !i.done);
    const from = todo.indexOf(item);
    const to = from + by;
    if (from < 0 || to < 0 || to >= todo.length) return;
    todo.splice(to, 0, todo.splice(from, 1)[0]);
    applyOrder(todo);
  }
  // Puts the open to-dos in the given order, each into the next open slot: done ones keep
  // their places (and numbers); any extra open ones go on the end.
  function withOpen(todo) {
    const queue = [...todo];
    return [...items.map((i) => (i.done ? i : queue.shift())).filter(Boolean), ...queue];
  }
  function applyOrder(todo) {
    items = withOpen(todo);
    render();
    // Wait for any to-do still saving, so every one has an id; empty new ones aren't stored.
    Promise.all(items.map((i) => i.saving).filter(Boolean)).then(() => {
      const ids = items.filter((i) => !i.draft && i.id != null).map((i) => i.id);
      save("reorderAgenda", { ids });
    });
  }
  function remove(item) {
    items = items.filter((i) => i !== item);
    render();
    if (item.draft) return; // never saved
    (item.saving || Promise.resolve()).then(() => item.id != null && save("removeAgendaItem", { id: item.id }));
  }

  // ---- Saving new to-dos -----------------------------------------------------------------
  // A new to-do is saved right after the one above it (once that one has an id), so the
  // order on screen is the order stored. Edits made while it's saving follow once it has.
  function previousSaved(item) {
    for (let n = items.indexOf(item) - 1; n >= 0; n--) if (!items[n].draft) return items[n];
    return null;
  }
  function commitDraft(item) {
    const title = cleanTitle(item.title);
    if (!item.draft || !title) return;
    item.draft = false;
    item.title = title;
    renderSummary();
    const prev = previousSaved(item);
    item.saving = (async () => {
      try {
        if (prev?.saving) await prev.saving;
        const out = await api("addAgendaItem", { kind: "custom", title, ...(prev?.id != null ? { after: prev.id } : {}) });
        item.id = out.item?.id;
        const row = view.querySelector(`[data-key="${CSS.escape(keyOf(item))}"]`);
        if (row && item.id != null) row.dataset.id = item.id;
        // Typed more while it was saving? Save that too.
        const now = cleanTitle(item.title);
        if (item.id != null && now && now !== title) await api("updateAgendaItem", { id: item.id, title: now });
        if (item.note && item.id != null) await api("updateAgendaItem", { id: item.id, note: item.note });
      } catch (e) {
        await refresh({ quiet: true });
        status(e.message);
      } finally {
        item.saving = null;
      }
    })();
  }
  // A new, empty to-do right after `item` (or at the end), with the cursor in it.
  function openDraftAfter(item, text = "") {
    const draft = { draft: true, kind: "custom", title: text, note: "", done: false };
    const at = item ? items.indexOf(item) + 1 : items.length;
    items.splice(at, 0, draft);
    render();
    const el = fieldOf(keyOf(draft));
    if (el) placeCaret(el, 0);
    return draft;
  }
  function focusRow(item, at = Infinity) {
    const el = item && fieldOf(keyOf(item));
    if (el) placeCaret(el, at);
    else $("new").focus();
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

  // Save a title or note that was edited in place.
  function saveField(item, key, raw) {
    const value = key === "title" ? cleanTitle(raw) : String(raw || "").replace(/\s+\n/g, "\n").trim();
    if (item.draft) { item[key] = value; if (key === "title") commitDraft(item); return; }
    if (key === "title" && !value) return false;
    if (value === (key === "title" ? cleanTitle(item.title) : item[key] || "")) return true;
    item[key] = value;
    (item.saving || Promise.resolve()).then(() => item.id != null && save("updateAgendaItem", { id: item.id, [key]: value }));
    return true;
  }

  // Keys inside a to-do, like Notion: Enter starts the next one (splitting at the cursor),
  // Backspace on an empty one removes it, ↑/↓ move between to-dos, Esc undoes the edit.
  function onEditKey(e) {
    const field = e.target.closest("[data-edit]");
    if (!field || e.isComposing) return;
    const item = itemOf(field);
    if (!item) return;
    const todo = items.filter((i) => !i.done);
    const index = todo.indexOf(item);
    if (field.dataset.edit === "note") {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); field.blur(); }
      else if (e.key === "Escape") { e.preventDefault(); field.textContent = item.note || ""; field.blur(); }
      return;
    }
    const text = field.textContent;
    const at = caretOf(field) ?? text.length;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const before = text.slice(0, at).trim();
      const after = text.slice(at).trim();
      // Enter on an empty new to-do ends the list (like Notion): back to the "New to-do" line.
      if (item.draft && !text.trim()) { remove(item); $("new").focus(); return; }
      if (item.done) { field.blur(); return; }
      if (before) { field.textContent = before; saveField(item, "title", before); }
      openDraftAfter(item, before ? after : "");
      if (!before && after) { /* cursor was at the start: leave this one as it is */ }
      return;
    }
    if (e.key === "Backspace" && at === 0 && window.getSelection().isCollapsed && !text.trim() && !item.done) {
      e.preventDefault();
      const prev = todo[index - 1];
      remove(item);
      focusRow(prev);
      return;
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !item.done) {
      const up = e.key === "ArrowUp";
      // Only when the cursor is on the first (or last) line of a wrapped to-do.
      const caretRect = (() => { const s = window.getSelection(); return s.rangeCount ? s.getRangeAt(0).getClientRects()[0] : null; })();
      const box = field.getBoundingClientRect();
      const lineH = parseFloat(getComputedStyle(field).lineHeight) || 20;
      const onEdge = !caretRect || (up ? caretRect.top - box.top < lineH * 0.8 : box.bottom - caretRect.bottom < lineH * 0.8);
      if (!onEdge) return;
      e.preventDefault();
      if (up) { if (index > 0) focusRow(todo[index - 1], at); }
      else if (index < todo.length - 1) focusRow(todo[index + 1], at);
      else $("new").focus();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      // A new to-do keeps what was typed (leaving saves it); an existing one goes back to how it was.
      if (!item.draft) field.textContent = cleanTitle(item.title) || item.title;
      field.blur();
    }
  }
  function onEditBlur(e) {
    if (rendering) return; // the redraw moved focus, not the person
    const field = e.target.closest?.("[data-edit]");
    if (!field) return;
    const item = itemOf(field);
    if (!item) return;
    const key = field.dataset.edit;
    if (item.draft && key === "title") {
      // Leaving a new to-do: keep it if it has words, drop it if it's empty.
      if (!field.textContent.trim()) { if (items.includes(item)) { items = items.filter((i) => i !== item); setTimeout(render, 0); } return; }
      saveField(item, "title", field.textContent);
      return;
    }
    if (saveField(item, key, field.textContent) === false) {
      field.textContent = cleanTitle(item.title) || item.title;
      status("A to-do needs words — Backspace on an empty one, or ×, removes it.");
      return;
    }
    field.classList.toggle("is-empty", key === "note" && !field.textContent.trim());
  }
  for (const list of [$("list"), $("done")]) {
    list.addEventListener("keydown", onEditKey);
    list.addEventListener("focusout", onEditBlur);
  }

  // Drag to reorder: hover a row and drag its handle; the row lands where it's dropped.
  $("list").addEventListener("dragstart", (e) => {
    const handle = e.target.closest(".ag-handle");
    if (!handle) return;
    dragId = handle.closest("[data-key]").dataset.key;
    handle.closest(".ag-row").classList.add("is-dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragId);
  });
  $("list").addEventListener("dragover", (e) => {
    if (dragId == null) return;
    e.preventDefault();
    const row = e.target.closest(".ag-row");
    $("list").querySelectorAll(".drop-before, .drop-after").forEach((r) => r.classList.remove("drop-before", "drop-after"));
    if (!row || row.dataset.key === dragId) return;
    const r = row.getBoundingClientRect();
    row.classList.add(e.clientY < r.top + r.height / 2 ? "drop-before" : "drop-after");
  });
  $("list").addEventListener("drop", (e) => {
    if (dragId == null) return;
    e.preventDefault();
    const row = e.target.closest(".ag-row");
    const todo = items.filter((i) => !i.done);
    const moving = todo.find((i) => keyOf(i) === dragId);
    if (row && moving && row.dataset.key !== dragId) {
      const rest = todo.filter((i) => i !== moving);
      const target = rest.findIndex((i) => keyOf(i) === row.dataset.key);
      const r = row.getBoundingClientRect();
      rest.splice(target + (e.clientY < r.top + r.height / 2 ? 0 : 1), 0, moving);
      applyOrder(rest);
    }
  });
  $("list").addEventListener("dragend", () => {
    dragId = null;
    $("list").querySelectorAll(".is-dragging, .drop-before, .drop-after").forEach((r) => r.classList.remove("is-dragging", "drop-before", "drop-after"));
  });

  // "New to-do" line at the bottom: Enter adds it to the end and stays ready for the next;
  // ↑ (or Backspace when empty) goes back up into the list.
  $("new").addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const todo = items.filter((i) => !i.done);
    if ((e.key === "ArrowUp" || (e.key === "Backspace" && !$("new").value)) && todo.length) {
      e.preventDefault();
      focusRow(todo[todo.length - 1]);
      return;
    }
    if (e.key !== "Enter") return;
    e.preventDefault();
    const title = cleanTitle($("new").value);
    if (!title) return;
    $("new").value = "";
    const item = { draft: true, kind: "custom", title, note: "", done: false };
    items = [...items, item]; // the server adds it at the end of the day too
    commitDraft(item);
    render();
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

  // ---- Person and day ------------------------------------------------------------------
  $("day").value = today();
  $("day").onchange = () => refresh();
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

  window.addEventListener("rpc-enter-agenda", () => refresh());
})();

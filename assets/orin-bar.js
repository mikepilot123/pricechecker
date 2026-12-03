// Sorin everywhere: the Ctrl/Cmd+K command bar, "rewrite in place" for text
// being typed, and the keyboard shortcuts around them. It sits on top of the
// chat in assets/orin.js (window.RPC_ORIN_API) and the server's quick-command,
// rewrite and undo actions in api/orin.js.
//
//   Ctrl/Cmd+K            command bar — search records and pages, or tell Sorin what to do
//   Ctrl/Cmd+K (selected  rewrite the selected text in place
//     text in a box)
//   Ctrl/Cmd+L            open / focus the Sorin chat
//   Ctrl/Cmd+Shift+N      new chat (browsers keep this one for a private window, so
//   Ctrl/Cmd+Alt+N        …this works everywhere too)
//   /                     attach a repair status (outside text fields or in Sorin's composer)
//   Ctrl+@ (Ctrl+Shift+2) saved shortcuts (Sorin settings → Shortcuts), like WhatsApp quick replies
//   Esc                   closes the bar
(() => {
  "use strict";
  const API = () => window.RPC_ORIN_API;
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const toast = (message, opts) => window.RPC_TOAST?.(message, opts);
  const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  const MOD = isMac ? "⌘" : "Ctrl";
  const available = () => !!API()?.available();

  // ---- What the person is looking at ---------------------------------------------
  const currentRepairId = () => { try { return String(window.RPC_CURRENT_REPAIR_ID?.() || ""); } catch (_) { return ""; } };
  const currentView = () => (window.RPC_CURRENT_VIEW && window.RPC_CURRENT_VIEW !== "orin" ? window.RPC_CURRENT_VIEW : "");

  // ===================================================================================
  // Command bar
  // ===================================================================================
  const REQUEST_START = /^(add|assign|book|cancel|change|clear|complete|create|mark|move|put|remind|record|remove|reopen|reschedule|schedule|set|tick|update|log|note|text|call|tell|send|email|draft|show|find|what|which|who|how|when|why|is|are|do|does|can|could|please|i )\b/i;
  const looksLikeRequest = (q) => /\s/.test(q) && (REQUEST_START.test(q) || /\?\s*$/.test(q) || q.trim().split(/\s+/).length >= 4);

  const bar = { open: false, query: "", items: [], active: 0, records: { customers: [], repairs: [] }, seq: 0, timer: null, useRepair: true, running: null, returnFocus: null, thread: null };
  // The conversation in the bar: what was asked and answered, so the next thing
  // typed continues it (same Sorin conversation) instead of starting over. Kept
  // while the bar is closed and reopened, until "New" or 15 minutes of quiet.
  const THREAD_IDLE_MS = 15 * 60 * 1000;
  const threadLive = () => !!(bar.thread && bar.thread.conversationId && Date.now() - bar.thread.at < THREAD_IDLE_MS);

  function ensureBar() {
    let el = $("orinBar");
    if (el) return el;
    el = document.createElement("div");
    el.id = "orinBar";
    el.className = "orin-bar-backdrop";
    el.hidden = true;
    el.innerHTML = `
      <div class="orin-bar-panel" role="dialog" aria-modal="true" aria-label="Search or ask Sorin">
        <div class="orin-bar-ctx" id="orinBarCtx" hidden></div>
        <div class="orin-bar-inputrow">
          <svg class="icon" aria-hidden="true"><use href="#i-orin"></use></svg>
          <input id="orinBarInput" type="text" role="combobox" aria-expanded="true" aria-controls="orinBarList" aria-autocomplete="list" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" placeholder="Search, or tell Sorin what to do…" />
          <button type="button" class="orin-bar-mic" data-bar-mic aria-label="Dictate" title="Speak instead of typing (or hold ${MOD})" aria-pressed="false" hidden><svg class="icon" aria-hidden="true"><use href="#i-mic"></use></svg></button>
          <button type="button" class="orin-bar-x" data-bar-close aria-label="Close"><span class="orin-kbd">Esc</span></button>
        </div>
        <div class="orin-bar-answer" id="orinBarAnswer" role="status" aria-live="polite" hidden></div>
        <div class="orin-bar-list" id="orinBarList" role="listbox"></div>
      </div>`;
    document.body.appendChild(el);
    el.addEventListener("mousedown", (e) => { if (e.target === el) closeBar(); });
    el.addEventListener("click", onBarClick);
    el.addEventListener("keydown", onBarKeydown);
    $("orinBarInput").addEventListener("input", onBarInput);
    return el;
  }

  function openBar() {
    if (!available()) return;
    ensureBar();
    if (document.body.classList.contains("nav-open")) $("navDrawerClose")?.click();
    bar.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    bar.open = true;
    bar.useRepair = true;
    bar.query = "";
    $("orinBar").hidden = false;
    document.body.classList.add("orin-bar-open");
    const input = $("orinBarInput");
    input.value = "";
    input.disabled = false;
    $("orinBar").querySelector("[data-bar-mic]").hidden = !Recognition;
    if (threadLive()) renderThread();
    else { bar.thread = null; hideAnswer(); }
    renderContext();
    refreshRecords("");
    render();
    input.focus();
  }

  function closeBar() {
    if (!bar.open) return;
    bar.running?.abort();
    bar.open = false;
    clearTimeout(bar.timer);
    bar.seq++;
    $("orinBar").hidden = true;
    document.body.classList.remove("orin-bar-open");
    const back = bar.returnFocus;
    bar.returnFocus = null;
    if (back && document.contains(back)) back.focus({ preventScroll: true });
  }

  const toggleBar = () => (bar.open ? closeBar() : openBar());

  function renderContext() {
    const el = $("orinBarCtx");
    const repairId = bar.useRepair ? currentRepairId() : "";
    const view = currentView();
    const label = repairId ? `About repair #${repairId}` : (API().viewName(view) ? `From ${API().viewName(view)}` : "");
    el.hidden = !label;
    el.innerHTML = label ? `<span class="orin-bar-ctx-chip">${esc(label)}${repairId ? `<button type="button" data-bar-drop-ctx aria-label="Don't use this repair">×</button>` : ""}</span>` : "";
  }

  // The examples shown before anything is typed.
  function examples() {
    const repair = bar.useRepair && currentRepairId();
    return repair
      ? [["Add a note: ", "Note on this repair"], ["Remind us to call about this at 3pm", "Reminder"], ["Mark this ready for pickup", "Change its status"], ["Assign this to ", "Assign a technician"]]
      : [["Remind us to ", "Reminder"], ["What's ready for pickup?", "Ask a question"], ["Book an appointment for ", "Appointment"], ["Add a note: ", "Note (name the repair)"]];
  }

  function buildItems() {
    const q = bar.query.trim();
    const items = [];
    if (!q) {
      // Mid-conversation the box is for replying, so the starter examples step aside.
      if (!threadLive()) {
        items.push({ kind: "briefing", icon: "i-clipboard", title: "Today's briefing", sub: "What needs attention today" });
        for (const [text, hint] of examples()) items.push({ kind: "fill", icon: "i-orin", title: text.trim() || text, sub: hint, text });
      }
      for (const r of bar.records.repairs.slice(0, 4)) items.push(repairItem(r, "Recent repair"));
      return items;
    }
    const lower = q.toLowerCase();
    const pages = [...document.querySelectorAll(".nav-btn[data-target]:not([hidden])")]
      .map((b) => ({ target: b.dataset.target, label: (b.textContent || "").replace(/\s+/g, " ").trim() }))
      .filter((p) => p.label && p.target !== "orin" && p.label.toLowerCase().includes(lower))
      .slice(0, 3)
      .map((p) => ({ kind: "page", icon: "i-arrow-up", title: `Go to ${p.label}`, sub: "Page", target: p.target }));
    const customers = bar.records.customers.map((c) => ({ kind: "customer", icon: "i-user", title: c.name || c.phone, sub: [c.phone, c.repairs ? `${c.repairs} repair${c.repairs === 1 ? "" : "s"}` : "", c.invoices ? `${c.invoices} invoice${c.invoices === 1 ? "" : "s"}` : "", c.lastDevice].filter(Boolean).join(" · "), customer: c }));
    const repairs = bar.records.repairs.map((r) => repairItem(r, "Repair"));
    const chat = { kind: "chat", icon: "i-chat", title: "Ask Sorin about this in the chat", sub: "Opens a new chat with what you're looking at" };
    if (/^(today'?s )?brief/i.test(q)) items.push({ kind: "briefing", icon: "i-clipboard", title: "Today's briefing", sub: "What needs attention today" });
    if (/^(auto|templ|task log|sugg)/i.test(q) && window.RPC_PREDICT) items.push({ kind: "predict", icon: "i-wand", title: "Autocomplete & task log", sub: "Templates, pins, business tags, pause logging" });
    if (threadLive()) {
      const reply = { kind: "run", icon: "i-orin", title: `Reply: “${q}”`, sub: "Continues this conversation with Sorin" };
      return [reply, ...items, ...pages, ...customers, ...repairs];
    }
    const run = { kind: "run", icon: "i-orin", title: `Do it: “${q}”`, sub: "Sorin does it now — you can undo it" };
    return looksLikeRequest(q) ? [run, chat, ...items, ...pages, ...customers, ...repairs] : [...items, ...pages, ...customers, ...repairs, run, chat];
  }
  const repairItem = (r, sub) => ({ kind: "repair", icon: "i-device", title: `#${r.id} · ${r.customer || "No name"}`, sub: [sub, r.device, r.status].filter(Boolean).join(" · "), repair: r });

  function render() {
    bar.items = buildItems();
    bar.active = Math.min(bar.active, Math.max(0, bar.items.length - 1));
    const list = $("orinBarList");
    let lastGroup = "";
    list.innerHTML = bar.items.map((it, i) => {
      const group = it.kind === "run" || it.kind === "chat" ? (threadLive() ? "Reply" : "Sorin") : it.kind === "page" ? "Pages" : it.kind === "customer" ? "Customers" : it.kind === "repair" ? "Repairs" : "Try";
      const head = group !== lastGroup ? `<p class="orin-bar-head">${group}</p>` : "";
      lastGroup = group;
      return `${head}<button type="button" class="orin-bar-opt" role="option" id="orinBarOpt${i}" data-bar-item="${i}" aria-selected="${i === bar.active}"><svg class="icon" aria-hidden="true"><use href="#${it.icon}"></use></svg><span><strong>${esc(it.title)}</strong><small>${esc(it.sub)}</small></span>${i === bar.active ? `<span class="orin-kbd" aria-hidden="true">↵</span>` : ""}</button>`;
    }).join("");
    $("orinBarInput").setAttribute("aria-activedescendant", bar.items.length ? "orinBarOpt" + bar.active : "");
  }

  function setActive(index) {
    if (!bar.items.length) return;
    bar.active = (index + bar.items.length) % bar.items.length;
    render();
    $("orinBarOpt" + bar.active)?.scrollIntoView({ block: "nearest" });
  }

  function onBarInput(e) {
    bar.query = e.target.value;
    bar.active = 0;
    render();
    refreshRecords(bar.query.trim());
  }

  function refreshRecords(q) {
    clearTimeout(bar.timer);
    const seq = ++bar.seq;
    bar.timer = setTimeout(async () => {
      try {
        const data = await API().post({ action: "mentionSearch", query: q });
        if (seq !== bar.seq || !bar.open) return;
        bar.records = { customers: data.customers || [], repairs: data.repairs || [] };
        render();
      } catch (_) { /* the "Do it" and chat rows still work */ }
    }, q ? 140 : 0);
  }

  function onBarKeydown(e) {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeBar(); return; }
    if (e.isComposing) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setActive(bar.active + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(bar.active - 1); }
    else if (e.key === "Enter") {
      e.preventDefault();
      // Shift+Enter always sends what's typed to Sorin; Enter takes the highlighted row.
      if (e.shiftKey && bar.query.trim()) choose({ kind: "run" });
      else if (bar.items[bar.active]) choose(bar.items[bar.active]);
    } else if (e.key === "Tab") {
      e.preventDefault();
      const it = bar.items[bar.active];
      if (it?.kind === "fill") fillInput(it.text);
      else setActive(bar.active + (e.shiftKey ? -1 : 1));
    }
  }

  function onBarClick(e) {
    if (e.target.closest("[data-bar-close]")) { closeBar(); return; }
    if (e.target.closest("[data-bar-mic]")) { toggleBarDictation(); return; }
    if (e.target.closest("[data-bar-new]")) { newThread(); return; }
    if (e.target.closest("[data-bar-drop-ctx]")) { bar.useRepair = false; renderContext(); render(); $("orinBarInput").focus(); return; }
    const item = e.target.closest("[data-bar-item]");
    if (item) { choose(bar.items[Number(item.dataset.barItem)]); return; }
    const undo = e.target.closest("[data-bar-undo]");
    if (undo) { onBarUndo(undo); return; }
    const chat = e.target.closest("[data-bar-chat]");
    if (chat) { const id = chat.dataset.barChat; closeBar(); API().openChat({ conversationId: id }); }
  }

  function fillInput(text) {
    const input = $("orinBarInput");
    input.value = text;
    input.focus();
    input.setSelectionRange(text.length, text.length);
    onBarInput({ target: input });
  }

  function mentionsForRepair() {
    const repairId = bar.useRepair ? currentRepairId() : "";
    return repairId ? [{ type: "repair", id: repairId }] : undefined;
  }

  function choose(item) {
    if (!item) return;
    const q = bar.query.trim();
    if (item.kind === "fill") { fillInput(item.text); return; }
    if (item.kind === "briefing") { closeBar(); API().showBriefing?.(); return; }
    if (item.kind === "predict") { closeBar(); window.RPC_PREDICT?.openManager(); return; }
    if (item.kind === "run") { if (q) runQuick(q); return; }
    const repairId = bar.useRepair ? currentRepairId() : "";
    const view = currentView();
    if (item.kind === "chat") {
      closeBar();
      API().askInChat({ question: q || "What should I know about this?", view, repairId, mentions: mentionsForRepair() });
    } else if (item.kind === "page") {
      closeBar();
      window.RPC_SHOW_VIEW?.(item.target);
    } else if (item.kind === "repair") {
      closeBar();
      window.RPC_OPEN_TICKET_BY_ID?.(item.repair.id);
    } else if (item.kind === "customer") {
      closeBar();
      window.RPC_SHOW_VIEW?.("intake");
      const search = $("intakeSearch");
      if (search) { search.value = item.customer.name || item.customer.phone || ""; search.dispatchEvent(new Event("input", { bubbles: true })); }
    }
  }

  // ---- Do it now: a one-off command, answered in one line --------------------------
  function hideAnswer() { const a = $("orinBarAnswer"); if (a) { a.hidden = true; a.innerHTML = ""; } }
  const showAnswer = (html, tone = "") => { const a = $("orinBarAnswer"); a.hidden = false; a.className = "orin-bar-answer" + (tone ? " is-" + tone : ""); a.innerHTML = html; };
  const NEXT_LINE = /\n[ \t]*\**[ \t]*Next:[\s\S]*$/i;
  const plain = (text) => String(text || "").replace(NEXT_LINE, "").replace(/\[Records this answer used[^\]]*\]/g, "").replace(/\*\*|__|`/g, "").trim();
  const answerText = (text) => {
    const t = plain(text).replace(/\n{3,}/g, "\n\n");
    return t.length > 1500 ? t.slice(0, 1497).trimEnd() + "…" : t;
  };

  // The conversation so far: each question (muted) and Sorin's answer, newest
  // last, then the latest answer's undo/card buttons and the chat link.
  function renderThread(working = false) {
    const t = bar.thread;
    if (!t) { hideAnswer(); return; }
    const last = t.turns[t.turns.length - 1];
    const turns = t.turns.map((turn, i) => `
      <div class="orin-bar-turn">
        <p class="orin-bar-q">${esc(turn.q)}</p>
        ${turn.pending ? `<p class="orin-bar-working"><span class="orin-dots"><i></i><i></i><i></i></span><span>Sorin is working…</span></p>`
          : `<p class="orin-bar-a${turn.error ? " is-error" : ""}">${esc(turn.a)}</p>`}
        ${!turn.pending && i === t.turns.length - 1 ? `<div class="orin-bar-actions">
          ${(turn.undos || []).map((u, j) => `<button type="button" class="orin-chip orin-undo" data-bar-undo="${j}"><svg class="icon" aria-hidden="true"><use href="#i-undo"></use></svg>Undo: ${esc(u.label || "this change")}</button>`).join("")}
          ${turn.drafts ? `<button type="button" class="orin-chip" data-bar-chat="${esc(t.conversationId)}">Review the card in chat</button>` : ""}
          ${t.conversationId ? `<button type="button" class="orin-bar-link" data-bar-chat="${esc(t.conversationId)}">Open in chat</button>` : ""}
          ${t.conversationId ? `<button type="button" class="orin-bar-link" data-bar-new>New</button>` : ""}
        </div>` : ""}
      </div>`).join("");
    showAnswer(`<div class="orin-bar-thread">${turns}</div>`, last?.drafts && !working ? "draft" : "");
    bar.undos = last?.undos || [];
    const box = $("orinBarAnswer");
    box.scrollTop = box.scrollHeight;
    $("orinBarInput").placeholder = t.conversationId && !working ? "Reply to Sorin…" : "Search, or tell Sorin what to do…";
  }

  function newThread() {
    bar.thread = null;
    hideAnswer();
    $("orinBarInput").placeholder = "Search, or tell Sorin what to do…";
    render();
    $("orinBarInput").focus();
  }

  async function runQuick(question) {
    if (bar.running) return;
    const input = $("orinBarInput");
    const controller = new AbortController();
    bar.running = controller;
    input.disabled = true;
    input.value = "";
    $("orinBarList").innerHTML = "";
    if (!threadLive()) bar.thread = { conversationId: "", turns: [], at: Date.now() };
    window.RPC_PREDICT?.log(question, { source: "bar" });
    const turn = { q: question, a: "", pending: true, undos: [], drafts: 0 };
    bar.thread.turns.push(turn);
    renderThread(true);
    const repairId = bar.useRepair ? currentRepairId() : "";
    const out = { text: "", undos: [], drafts: 0, conversationId: bar.thread.conversationId, tools: [], error: "" };
    try {
      const res = await API().fetchStream({ action: "ask", question, conversationId: bar.thread.conversationId || "", page: { view: currentView(), repairId: repairId || undefined, quick: true, mentions: mentionsForRepair() } }, controller.signal);
      if (!(res.headers.get("content-type") || "").includes("text/event-stream")) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const line = buffer.slice(0, cut).replace(/^data: /, "");
          buffer = buffer.slice(cut + 2);
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (event.type === "text") out.text += event.delta;
          else if (event.type === "restart") { out.text = ""; out.undos = []; out.drafts = 0; }
          else if (event.type === "undo") out.undos.push(event.undo);
          else if (event.type === "expenseDraft" || event.type === "changeDraft") out.drafts++;
          else if (event.type === "tool") out.tools.push(event.name);
          else if (event.type === "meta") out.conversationId = event.conversationId;
          else if (event.type === "done") out.conversationId = event.conversationId || out.conversationId;
          else if (event.type === "error") throw new Error(event.message);
        }
      }
    } catch (err) {
      out.error = err.name === "AbortError" ? "" : (err.message || "Sorin couldn't do that.");
    }
    bar.running = null;
    if (!bar.open) return;
    input.disabled = false;
    input.value = "";
    bar.query = "";
    // A request that failed part-way may still have changed something.
    API().changed(out.tools);
    turn.pending = false;
    if (out.error) { turn.a = out.error; turn.error = true; }
    else { turn.a = answerText(out.text) || "Done."; turn.undos = out.undos; turn.drafts = out.drafts; }
    if (out.conversationId) bar.thread.conversationId = out.conversationId;
    bar.thread.at = Date.now();
    renderThread();
    refreshRecords("");
    render();
    input.focus();
  }

  async function onBarUndo(btn) {
    const token = (bar.undos || [])[Number(btn.dataset.barUndo)];
    if (!token || btn.disabled) return;
    btn.disabled = true;
    const out = await API().undo(token);
    btn.textContent = out.message;
    btn.classList.toggle("is-error", !out.ok);
    if (!out.ok) btn.disabled = false;
  }

  // ===================================================================================
  // Rewrite in place
  // ===================================================================================
  const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "tel", "url", ""]);
  // A box worth rewriting: any multi-line box, or a single-line one marked data-rewrite — never Sorin's own box.
  function rewritable(el) {
    if (!(el instanceof HTMLElement) || el.closest("#orinBar, #orinRewrite, .orin-page, #orinDock")) return false;
    if (el.isContentEditable) return true;
    if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
    if (el instanceof HTMLInputElement) return el.hasAttribute("data-rewrite") && TEXT_INPUT_TYPES.has((el.getAttribute("type") || "").toLowerCase()) && !el.readOnly && !el.disabled;
    return false;
  }

  // The text to rewrite: the selection, or — from the button — the whole box.
  function targetFor(el, whole) {
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      let start = el.selectionStart ?? 0;
      let end = el.selectionEnd ?? 0;
      if (whole || start === end) { start = 0; end = el.value.length; }
      const text = el.value.slice(start, end);
      return text.trim() ? { el, start, end, text, whole: start === 0 && end === el.value.length } : null;
    }
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    let range = sel.getRangeAt(0);
    if (whole || range.collapsed || !el.contains(range.commonAncestorContainer)) { range = document.createRange(); range.selectNodeContents(el); }
    const text = range.toString();
    return text.trim() ? { el, range: range.cloneRange(), text, whole: false } : null;
  }

  // Writes text over the target the way typing would, so the browser's own Ctrl+Z still works.
  function replaceTarget(t, text) {
    const el = t.el;
    el.focus({ preventScroll: true });
    if (t.range) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(t.range);
      document.execCommand("insertText", false, text);
      return;
    }
    el.setSelectionRange(t.start, t.end);
    let done = false;
    try { done = document.execCommand("insertText", false, text); } catch (_) { done = false; }
    if (!done || el.value.slice(t.start, t.start + text.length) !== text) {
      el.setRangeText(text, t.start, t.end, "end");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.setSelectionRange(t.start, t.start + text.length);
  }

  const rw = { target: null, busy: false, timer: null };

  function ensureRewrite() {
    let el = $("orinRewrite");
    if (el) return el;
    el = document.createElement("div");
    el.id = "orinRewrite";
    el.className = "orin-rewrite";
    el.hidden = true;
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Rewrite with Sorin");
    el.innerHTML = `
      <div class="orin-rewrite-head"><svg class="icon" aria-hidden="true"><use href="#i-wand"></use></svg><strong>Rewrite with Sorin</strong><span id="orinRewriteCtx" class="orin-rewrite-ctx"></span><button type="button" class="orin-rewrite-x" data-rw-close aria-label="Close">×</button></div>
      <div class="orin-rewrite-chips" id="orinRewriteChips"></div>
      <div class="orin-rewrite-row"><input id="orinRewriteInput" type="text" maxlength="300" autocomplete="off" placeholder="Or say how to change it…" enterkeyhint="go" /><button type="button" class="primary-btn" data-rw-go>Rewrite</button></div>
      <p class="orin-rewrite-msg" id="orinRewriteMsg" role="status" hidden></p>`;
    document.body.appendChild(el);
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-rw-close]")) { closeRewrite(); return; }
      const chip = e.target.closest("[data-rw-chip]");
      if (chip) { runRewrite(chip.dataset.rwChip); return; }
      if (e.target.closest("[data-rw-go]")) runRewrite($("orinRewriteInput").value);
    });
    el.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeRewrite(true); }
      else if (e.key === "Enter" && e.target.id === "orinRewriteInput" && !e.isComposing) { e.preventDefault(); runRewrite(e.target.value); }
    });
    return el;
  }

  function openRewrite(target) {
    if (!available() || !target) return;
    clearTimeout(rw.timer);
    rw.target = target;
    rw.busy = false;
    const el = ensureRewrite();
    const repairId = currentRepairId();
    const chips = ["Friendlier", "More professional", "Shorter", "Fix spelling & grammar", ...(repairId ? ["Add the price and pickup time"] : [])];
    $("orinRewriteChips").innerHTML = chips.map((c) => `<button type="button" class="orin-chip" data-rw-chip="${esc(c)}">${esc(c)}</button>`).join("");
    $("orinRewriteCtx").textContent = repairId ? `using repair #${repairId}` : "";
    $("orinRewriteInput").value = "";
    const msg = $("orinRewriteMsg");
    msg.hidden = true;
    el.hidden = false;
    el.classList.remove("is-busy");
    placeRewrite(el, target.el);
    $("orinRewriteInput").focus({ preventScroll: true });
  }

  function placeRewrite(el, field) {
    const r = field.getBoundingClientRect();
    const narrow = window.innerWidth < 600;
    el.classList.toggle("is-sheet", narrow);
    if (narrow) { el.style.left = el.style.top = el.style.width = ""; return; }
    const width = Math.min(420, window.innerWidth - 24);
    const height = el.offsetHeight || 200;
    const below = window.innerHeight - r.bottom;
    const top = below >= height + 12 ? r.bottom + 8 : Math.max(12, r.top - height - 8);
    el.style.width = width + "px";
    el.style.left = Math.max(12, Math.min(r.left, window.innerWidth - width - 12)) + "px";
    el.style.top = Math.min(top, window.innerHeight - height - 12) + "px";
  }

  function closeRewrite(refocus) {
    const el = $("orinRewrite");
    if (el) el.hidden = true;
    if (refocus && rw.target?.el) rw.target.el.focus({ preventScroll: true });
    rw.target = null;
  }

  async function runRewrite(instruction) {
    const t = rw.target;
    const text = String(instruction || "").trim();
    if (!t || rw.busy) return;
    const msg = $("orinRewriteMsg");
    if (!text) { msg.hidden = false; msg.className = "orin-rewrite-msg is-error"; msg.textContent = "Say how it should change — or tap one of the options."; return; }
    rw.busy = true;
    $("orinRewrite").classList.add("is-busy");
    msg.hidden = false;
    msg.className = "orin-rewrite-msg";
    msg.textContent = "Rewriting…";
    const repairId = currentRepairId();
    try {
      const out = await API().post({ action: "rewrite", text: t.text, instruction: text, mentions: repairId ? [{ type: "repair", id: repairId }] : undefined });
      let result = String(out.text || "");
      // Keep to the box's own length limit.
      const el = t.el;
      if (!t.range && el.maxLength > 0) {
        const room = el.maxLength - (el.value.length - (t.end - t.start));
        if (result.length > room) result = result.slice(0, Math.max(0, room)).trimEnd();
      }
      if (!result) throw new Error("Sorin couldn't fit a rewrite in this box.");
      replaceTarget(t, result);
      closeRewrite();
      offerUndo(t, result);
    } catch (err) {
      rw.busy = false;
      $("orinRewrite").classList.remove("is-busy");
      msg.className = "orin-rewrite-msg is-error";
      msg.textContent = err.message || "Couldn't rewrite that.";
    }
  }

  // A small bar after a rewrite: put the original back.
  function offerUndo(t, newText) {
    let note = $("orinRewriteUndo");
    if (!note) {
      note = document.createElement("div");
      note.id = "orinRewriteUndo";
      note.className = "orin-rewrite-undo";
      note.setAttribute("role", "status");
      document.body.appendChild(note);
    }
    note.innerHTML = `<span>Rewritten.</span><button type="button" data-rw-undo>Undo</button><button type="button" data-rw-keep aria-label="Dismiss">×</button>`;
    note.hidden = false;
    const hide = () => { note.hidden = true; clearTimeout(rw.timer); };
    note.onclick = (e) => {
      if (e.target.closest("[data-rw-keep]")) { hide(); return; }
      if (!e.target.closest("[data-rw-undo]")) return;
      hide();
      const el = t.el;
      if (t.range) {
        // Still the text we wrote? Select it back and write the original over it.
        const sel = window.getSelection();
        el.focus({ preventScroll: true });
        if (sel.rangeCount) { sel.removeAllRanges(); sel.addRange(t.range); }
        document.execCommand("undo");
        return;
      }
      if (el.value.slice(t.start, t.start + newText.length) !== newText) { toast("The text changed since — use Ctrl/Cmd+Z instead."); return; }
      replaceTarget({ ...t, end: t.start + newText.length }, t.text);
    };
    clearTimeout(rw.timer);
    rw.timer = setTimeout(hide, 12000);
  }

  // ---- A "Rewrite" button on boxes with text in them (the way in on a phone) ----------
  let fieldBtn = null;
  let btnField = null;
  function ensureFieldBtn() {
    if (fieldBtn) return fieldBtn;
    fieldBtn = document.createElement("button");
    fieldBtn.type = "button";
    fieldBtn.className = "orin-rewrite-btn";
    fieldBtn.hidden = true;
    fieldBtn.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-wand"></use></svg>Rewrite`;
    fieldBtn.title = `Rewrite with Sorin (select text, then ${MOD}+K)`;
    fieldBtn.addEventListener("mousedown", (e) => e.preventDefault()); // keep the box focused and its selection
    fieldBtn.addEventListener("click", () => { if (btnField) { const t = targetFor(btnField, false); if (t) openRewrite(t); } });
    document.body.appendChild(fieldBtn);
    return fieldBtn;
  }
  function hasText(el) { return el.isContentEditable ? (el.textContent || "").trim().length > 1 : String(el.value || "").trim().length > 1; }
  function syncFieldBtn() {
    const el = document.activeElement;
    if (!available() || !rewritable(el) || !hasText(el) || el.getClientRects().length === 0) { if (fieldBtn) fieldBtn.hidden = true; btnField = null; return; }
    btnField = el;
    const btn = ensureFieldBtn();
    const r = el.getBoundingClientRect();
    btn.hidden = false;
    const w = btn.offsetWidth || 80;
    btn.style.left = Math.max(8, Math.min(r.right - w - 8, window.innerWidth - w - 8)) + "px";
    btn.style.top = Math.max(8, Math.min(r.bottom - 34, window.innerHeight - 40)) + "px";
  }
  document.addEventListener("focusin", syncFieldBtn);
  document.addEventListener("input", syncFieldBtn, true);
  document.addEventListener("focusout", () => setTimeout(syncFieldBtn, 120));
  window.addEventListener("resize", () => { syncFieldBtn(); const r = $("orinRewrite"); if (r && !r.hidden && rw.target) placeRewrite(r, rw.target.el); });
  window.addEventListener("scroll", syncFieldBtn, true);

  // ===================================================================================
  // Keyboard shortcuts
  // ===================================================================================
  function onShortcut(e) {
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.defaultPrevented || e.isComposing || e.repeat || e.target.isContentEditable || e.target.closest?.("input, textarea, select") || !available()
        || API().voiceBusy() || document.querySelector(".modal-backdrop:not([hidden]), dialog[open]")) return;
      e.preventDefault();
      closeBar();
      API().openChat({ pickStatus: true });
      return;
    }
    if ((!e.ctrlKey && !e.metaKey) || e.isComposing || !available()) return;
    // Ctrl+@ (Ctrl+Shift+2): saved shortcuts. In the Sorin chat box assets/orin.js handles it;
    // anywhere else it opens the chat with the shortcut list. Not AltGr, which types "@" on some layouts.
    if (e.ctrlKey && !e.metaKey && !e.getModifierState?.("AltGraph") && (e.key === "@" || (e.shiftKey && !e.altKey && e.code === "Digit2"))) {
      if (e.repeat || e.target.closest?.("#orinInput, #orinStatusQuery") || API().voiceBusy() || document.querySelector(".modal-backdrop:not([hidden]), dialog[open]")) return;
      e.preventDefault();
      closeBar();
      API().openChat({ pickQuick: true });
      return;
    }
    if (e.code === "KeyK" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (bar.open) { closeBar(); return; }
      const rewriteOpen = $("orinRewrite") && !$("orinRewrite").hidden;
      if (rewriteOpen) { closeRewrite(true); return; }
      const el = document.activeElement;
      const t = rewritable(el) ? targetFor(el, false) : null;
      // Selected text in a box: rewrite it. Otherwise: the command bar.
      const selected = t && (el.isContentEditable ? !window.getSelection().isCollapsed : el.selectionStart !== el.selectionEnd);
      if (selected) { openRewrite(t); return; }
      openBar();
      // Keep holding ⌘ after ⌘K and the bar starts listening (letting go first cancels this).
      if (holdEnabled() && Recognition && !hold.session) {
        hold.down = true;
        clearTimeout(hold.timer);
        hold.timer = setTimeout(startHold, HOLD_MS + 300);
        hold.skipNext = true;
      }
    } else if (e.code === "KeyL" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      closeBar();
      API().openChat({ focus: true });
    } else if (e.code === "KeyN" && (e.shiftKey !== e.altKey)) {
      e.preventDefault();
      closeBar();
      API().newChat();
    }
  }
  document.addEventListener("keydown", onShortcut, true);

  // Clicks on any "search or ask" button.
  document.addEventListener("click", (e) => { if (e.target.closest("[data-orin-bar-open]")) { e.preventDefault(); toggleBar(); } });

  // Buttons show only where Sorin is available (signed in, and on).
  function syncButtons() {
    const on = available();
    document.querySelectorAll("[data-orin-bar-open]").forEach((b) => { b.hidden = !on; });
    document.querySelector(".header-row")?.classList.toggle("has-orin-bar", on);
    const kbd = document.querySelector(".orin-bar-nav .orin-kbd");
    if (kbd) kbd.textContent = `${MOD} K`;
  }
  const navBtn = () => document.querySelector('.nav-btn[data-target="orin"]');
  function start() {
    syncButtons();
    const n = navBtn();
    if (n && typeof MutationObserver === "function") new MutationObserver(syncButtons).observe(n, { attributes: true, attributeFilter: ["hidden"] });
    window.addEventListener("rpc-view-change", syncButtons);
    setTimeout(syncButtons, 1500);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();

  // ===================================================================================
  // Hold to dictate (like Wispr Flow): hold ⌘ (Ctrl elsewhere) on its own, speak, let go.
  // The words go into the box you're in; with none focused, into the command bar.
  // The browser's own speech recognition does the listening, as in the chat's mic.
  // ===================================================================================
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const HOLD_KEY = isMac ? "Meta" : "Control";
  const HOLD_MS = 350;
  const holdEnabled = () => { try { return localStorage.getItem("rpc_hold_dictate") !== "0"; } catch (_) { return true; } };
  const hold = { timer: null, down: false, session: null };
  const speechLang = () => ((navigator.language || "").toLowerCase().startsWith("en") ? navigator.language : "en-US");

  // A box words can be typed into.
  function typable(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.isContentEditable) return true;
    if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
    if (el instanceof HTMLInputElement) return TEXT_INPUT_TYPES.has((el.getAttribute("type") || "").toLowerCase()) && !el.readOnly && !el.disabled;
    return false;
  }

  function ensurePill() {
    let el = $("orinHoldPill");
    if (el) return el;
    el = document.createElement("div");
    el.id = "orinHoldPill";
    el.className = "orin-hold-pill";
    el.hidden = true;
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    document.body.appendChild(el);
    return el;
  }
  function pill(html, tone) {
    const el = ensurePill();
    el.className = "orin-hold-pill" + (tone ? " is-" + tone : "");
    el.innerHTML = html;
    el.hidden = false;
  }
  const hidePill = () => { const el = $("orinHoldPill"); if (el) el.hidden = true; };

  function insertAt(target, text) {
    const el = target.el;
    el.focus({ preventScroll: true });
    if (target.range) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(target.range);
    } else if (el.setSelectionRange) {
      try { el.setSelectionRange(target.start, target.end); } catch (_) { /* some input types */ }
    }
    // A space between what was there and what was said.
    const value = el.isContentEditable ? "" : el.value || "";
    const before = target.range ? "" : value.slice(0, target.start);
    const lead = before && !/\s$/.test(before) ? " " : "";
    const full = lead + text;
    let done = false;
    try { done = document.execCommand("insertText", false, full); } catch (_) { done = false; }
    if (!done && !target.range) {
      el.setRangeText(full, target.start, target.end, "end");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function startHold() {
    hold.timer = null;
    if (!hold.down || !holdEnabled()) return;
    beginDictation(false);
  }

  // Dictation from the bar's microphone button: tap to start, tap again to finish.
  function toggleBarDictation() {
    if (hold.session) { endHold(false); return; }
    $("orinBarInput").focus();
    beginDictation(true);
  }

  // tap: started from a button (finish by tapping again) rather than by holding the key.
  function beginDictation(tap) {
    if (hold.session || !available() || !Recognition || API().voiceBusy()) return;
    let target = null;
    let active = document.activeElement;
    if (!typable(active) || active.closest("#orinHoldPill")) {
      // Nothing to type into: use the command bar.
      openBar();
      active = $("orinBarInput");
    }
    if (active.isContentEditable) {
      const sel = window.getSelection();
      const range = sel && sel.rangeCount && active.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : (() => { const r = document.createRange(); r.selectNodeContents(active); r.collapse(false); return r; })();
      target = { el: active, range };
    } else {
      target = { el: active, start: active.selectionStart ?? active.value.length, end: active.selectionEnd ?? active.value.length };
    }
    const rec = new Recognition();
    const session = { rec, target, heard: "", failed: "", released: false, tap };
    hold.session = session;
    rec.lang = speechLang();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      session.heard = Array.from(e.results).map((r) => r[0].transcript.trim()).filter(Boolean).join(" ");
      if (!session.released) pill(`<span class="orin-hold-dot"></span><span>${esc(session.heard || "Listening…")}</span>`);
      setMicState(true);
    };
    rec.onerror = (e) => { session.failed = e.error || "error"; };
    rec.onend = () => {
      if (hold.session !== session) return;
      hold.session = null;
      setMicState(false);
      if (session.cancelled) { hidePill(); return; }
      if (session.heard) {
        insertAt(target, session.heard);
        hidePill();
      } else if (session.failed && !["no-speech", "aborted"].includes(session.failed)) {
        pill(esc(API().voiceError(session.failed)), "error");
        setTimeout(hidePill, 4000);
      } else {
        pill(session.tap ? "Didn't catch that — tap the microphone and try again." : "Didn't catch that — hold " + (isMac ? "⌘" : "Ctrl") + " and try again.");
        setTimeout(hidePill, 1800);
      }
    };
    try {
      rec.start();
      pill(`<span class="orin-hold-dot"></span><span>${tap ? "Listening… tap the microphone to finish" : `Listening… let go of ${isMac ? "⌘" : "Ctrl"} to finish`}</span>`);
      setMicState(true);
    } catch (_) {
      hold.session = null;
      hidePill();
      setMicState(false);
    }
  }

  function setMicState(on) {
    const btn = $("orinBar")?.querySelector("[data-bar-mic]");
    if (btn) { btn.classList.toggle("is-on", on); btn.setAttribute("aria-pressed", String(on)); }
  }

  function endHold(discard) {
    clearTimeout(hold.timer);
    hold.timer = null;
    hold.down = false;
    const session = hold.session;
    if (!session) return;
    session.released = true;
    if (discard) session.cancelled = true;
    pill(discard ? "Cancelled" : "Finishing…");
    try { discard ? session.rec.abort() : session.rec.stop(); } catch (_) { hold.session = null; hidePill(); }
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === HOLD_KEY) {
      if (e.repeat || hold.down) return;
      // Only when the key is pressed on its own: anything else with it is a shortcut.
      if (e.shiftKey || e.altKey || (isMac ? e.ctrlKey : e.metaKey)) return;
      hold.down = true;
      clearTimeout(hold.timer);
      hold.timer = setTimeout(startHold, HOLD_MS);
    } else if (hold.skipNext) {
      hold.skipNext = false; // the K of the ⌘K that just opened the bar
    } else if (hold.down) {
      // ⌘+C, ⌘+K and so on: not a dictation hold.
      if (hold.session) endHold(true);
      else { clearTimeout(hold.timer); hold.timer = null; hold.down = false; }
    }
  }, true);
  document.addEventListener("keyup", (e) => { if (e.key === HOLD_KEY && hold.down) endHold(false); }, true);
  // Clicking with the key held (a ⌘-click) or switching away isn't dictation either.
  document.addEventListener("pointerdown", () => { if (hold.down) { if (hold.session) endHold(true); else { clearTimeout(hold.timer); hold.timer = null; hold.down = false; } } }, true);
  window.addEventListener("blur", () => { if (hold.down) { if (hold.session) endHold(true); else { clearTimeout(hold.timer); hold.timer = null; hold.down = false; } } });

  window.RPC_ORIN_BAR = { open: openBar, close: closeBar };
})();

/* Sorin predictive autocomplete — on this device only.

   Every request sent to Sorin is logged in the browser's own database
   (IndexedDB), with card numbers, passwords and codes removed first. Once a
   day (from 11 PM, or the next time the app opens) a learning pass turns
   repeated requests into templates. While typing, the best template shows as
   faded text: Tab accepts it and jumps between its [placeholders], ↑/↓ picks
   another of the top 3, and an empty box suggests what's usual for this time.

   No network request and no AI call is made by any of this — the logic is in
   orin-predict-core.js (text matching, counting and a prefix tree). Tokens are
   only spent when the finished request is sent to Sorin, as before. */
(function () {
  "use strict";
  const C = window.RPC_PREDICT_CORE;
  if (!C || !window.indexedDB) return;

  const DB_NAME = "sorin-autocomplete";
  const LEARN_HOUR = 23;
  const KEEP_LOG_DAYS = 180;
  const DAY = 86400000;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // ---- The database -------------------------------------------------------------------
  // log:       { id, ts, text, dow, hour, tag, templateId, source }   (indexes: ts, tag)
  // templates: { id, text, learnedText, pinned, edited, uses, score, lastUsed, hours[24], dows[7], keywords[], createdAt, updatedAt }
  // meta:      { key, value } — settings, lastLearn, templatesMd
  let dbPromise = null;
  function db() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        const log = d.createObjectStore("log", { keyPath: "id", autoIncrement: true });
        log.createIndex("ts", "ts");
        log.createIndex("tag", "tag");
        d.createObjectStore("templates", { keyPath: "id" });
        d.createObjectStore("meta", { keyPath: "key" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }
  const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
  async function store(name, mode = "readonly") { return (await db()).transaction(name, mode).objectStore(name); }
  async function getAll(name) { return done((await store(name)).getAll()); }
  async function getMeta(key, fallback) { const row = await done((await store("meta")).get(key)); return row ? row.value : fallback; }
  async function setMeta(key, value) { return done((await store("meta", "readwrite")).put({ key, value })); }
  async function replaceTemplates(list) {
    const d = await db();
    await new Promise((resolve, reject) => {
      const tx = d.transaction("templates", "readwrite");
      const s = tx.objectStore("templates");
      s.clear();
      for (const t of list) s.put(t);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  }

  // ---- Settings (per device) -------------------------------------------------------------
  const DEFAULT_SETTINGS = { logging: true, suggest: true, threshold: C.DEFAULTS.threshold, tags: [] };
  let settings = { ...DEFAULT_SETTINGS };
  let templates = [];
  const predictor = new C.Predictor([]);
  const ready = (async () => {
    try {
      settings = { ...DEFAULT_SETTINGS, ...(await getMeta("settings", {})) };
      templates = await getAll("templates");
      predictor.load(templates);
    } catch (_) { /* private mode or blocked storage: autocomplete just stays off */ }
  })();
  async function saveSettings(patch) { settings = { ...settings, ...patch }; await setMeta("settings", settings); }

  // ---- 1. Task log -------------------------------------------------------------------------
  /** Logs a request just sent (after removing sensitive details). */
  async function log(text, { templateId = "", source = "chat" } = {}) {
    await ready;
    if (!settings.logging) return;
    const clean = C.redact(String(text || "").trim()).slice(0, 2000);
    if (!clean) return;
    const now = new Date();
    try {
      await done((await store("log", "readwrite")).add({ ts: now.getTime(), text: clean, dow: now.getDay(), hour: now.getHours(), tag: C.tagFor(clean, settings.tags), templateId, source }));
    } catch (_) { /* storage full or blocked: never get in the way of sending */ }
  }

  // ---- 2. The daily learning pass -------------------------------------------------------------
  // Due once the clock has passed 11 PM since the last run (or on the first open after).
  function lastBoundary(now) {
    const b = new Date(now);
    b.setHours(LEARN_HOUR, 0, 0, 0);
    if (b > now) b.setDate(b.getDate() - 1);
    return b.getTime();
  }
  let learning = null;
  async function learnNow() {
    if (learning) return learning;
    learning = (async () => {
      await ready;
      const now = new Date();
      const entries = await getAll("log");
      // Old log entries are dropped from the device after KEEP_LOG_DAYS.
      const old = entries.filter((e) => e.ts < now.getTime() - KEEP_LOG_DAYS * DAY);
      if (old.length) { const s = await store("log", "readwrite"); for (const e of old) s.delete(e.id); }
      const next = C.learn({ entries: entries.filter((e) => e.ts >= now.getTime() - KEEP_LOG_DAYS * DAY), templates, now, options: { threshold: settings.threshold } });
      await replaceTemplates(next);
      templates = next;
      predictor.load(templates);
      await setMeta("lastLearn", now.getTime());
      await setMeta("templatesMd", C.templatesToMarkdown(templates));
      return { templates: templates.length, entries: entries.length - old.length };
    })().finally(() => { learning = null; });
    return learning;
  }
  async function learnIfDue() {
    await ready;
    const last = await getMeta("lastLearn", 0).catch(() => 0);
    if (last < lastBoundary(new Date())) await learnNow().catch(() => {});
  }
  setTimeout(learnIfDue, 4000);
  setInterval(learnIfDue, 10 * 60000);

  // ---- 3. Suggestions in the input box -------------------------------------------------------
  /**
   * Adds ghost text, Tab / ↑↓ and empty-box suggestions to a textarea.
   * opts.blocked(): true while another menu (e.g. @ mentions) owns the keys.
   * Returns { keydown(e) → handled, takeTemplateId() }.
   */
  function attach(input, { blocked = () => false } = {}) {
    const row = input.parentElement;
    row.classList.add("orin-predict-host");
    const ghost = document.createElement("div");
    ghost.className = "orin-ghost";
    ghost.setAttribute("aria-hidden", "true");
    row.appendChild(ghost);
    const hint = document.createElement("p");
    hint.className = "orin-predict-hint";
    hint.hidden = true;
    row.after(hint);
    const chips = document.createElement("div");
    chips.className = "orin-predict-chips";
    chips.hidden = true;
    row.before(chips);

    let list = [];
    let pick = 0;
    let acceptedId = "";
    let placeholderMode = false;
    let suppress = false;

    const caretAtEnd = () => input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
    function paintGhost(text) {
      if (!text) { ghost.hidden = true; ghost.innerHTML = ""; return; }
      const cs = getComputedStyle(input);
      for (const p of ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "boxSizing", "textIndent"]) ghost.style[p] = cs[p];
      ghost.style.left = input.offsetLeft + "px";
      ghost.style.top = input.offsetTop + "px";
      ghost.style.width = input.offsetWidth + "px";
      ghost.style.height = input.offsetHeight + "px";
      ghost.innerHTML = `<span class="orin-ghost-typed">${esc(input.value)}</span><span class="orin-ghost-text">${esc(text)}</span>`;
      ghost.hidden = false;
      ghost.scrollTop = input.scrollTop;
    }
    function render() {
      const s = list[pick];
      paintGhost(s && s.mode === "complete" && caretAtEnd() ? s.ghost : "");
      if (!s) { hint.hidden = true; return; }
      const count = list.length > 1 ? ` <span class="orin-predict-count">↑↓ ${pick + 1}/${list.length}</span>` : "";
      hint.innerHTML = s.mode === "complete"
        ? `<kbd>Tab</kbd> to complete${count}`
        : `<kbd>Tab</kbd> <span class="orin-predict-full">${esc(s.full)}</span>${count}`;
      hint.hidden = false;
    }
    function renderChips() {
      const show = settings.suggest && !input.value.trim() && document.activeElement === input && !blocked();
      const items = show ? predictor.forNow({ limit: 3 }) : [];
      chips.hidden = !items.length;
      chips.innerHTML = items.map((t) => `<button type="button" class="orin-chip" data-predict-id="${esc(t.id)}">${esc(t.text)}</button>`).join("")
        + (items.length ? `<button type="button" class="orin-predict-manage" data-predict-manage>Manage</button>` : "");
    }
    function update() {
      if (suppress) { suppress = false; return; }
      placeholderMode = placeholderMode && /\[[^\]]+\]/.test(input.value);
      if (!input.value) acceptedId = "";
      list = settings.suggest && !blocked() && input.value.trim() && caretAtEnd() ? predictor.suggest(input.value) : [];
      pick = 0;
      render();
      renderChips();
    }
    function selectPlaceholder(from) {
      const re = /\[[^\][\n]{1,30}\]/g;
      re.lastIndex = from;
      let m = re.exec(input.value);
      if (!m && from > 0) { re.lastIndex = 0; m = re.exec(input.value); }
      if (!m) { placeholderMode = false; return false; }
      input.setSelectionRange(m.index, m.index + m[0].length);
      placeholderMode = true;
      return true;
    }
    function setValue(text) {
      input.value = text;
      suppress = true;
      input.dispatchEvent(new Event("input", { bubbles: true })); // the page resizes the box
      list = []; render(); renderChips();
    }
    function accept(s) {
      acceptedId = s.template.id;
      const start = s.mode === "complete" ? input.value.length : 0;
      setValue(s.full);
      input.focus();
      if (!selectPlaceholder(start)) input.setSelectionRange(input.value.length, input.value.length);
    }

    input.addEventListener("input", update);
    input.addEventListener("focus", () => { update(); });
    input.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== input) { chips.hidden = true; list = []; render(); } }, 150));
    input.addEventListener("scroll", () => { ghost.scrollTop = input.scrollTop; });
    input.addEventListener("click", () => { list = []; render(); });
    chips.addEventListener("mousedown", (e) => e.preventDefault()); // keep the focus in the box
    chips.addEventListener("click", (e) => {
      if (e.target.closest("[data-predict-manage]")) { openManager(); return; }
      const b = e.target.closest("[data-predict-id]");
      const t = b && templates.find((x) => x.id === b.dataset.predictId);
      if (t) accept({ template: t, mode: "replace", full: t.text });
    });

    function keydown(e) {
      if (e.isComposing || blocked()) return false;
      const s = list[pick];
      if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        if (s) { e.preventDefault(); accept(s); return true; }
        if (placeholderMode && selectPlaceholder(input.selectionEnd)) { e.preventDefault(); return true; }
        return false;
      }
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && list.length > 1 && !e.shiftKey) {
        e.preventDefault();
        pick = (pick + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length;
        render();
        return true;
      }
      if (e.key === "Escape" && s) { e.preventDefault(); list = []; render(); return true; }
      return false;
    }
    return { keydown, takeTemplateId() { const id = acceptedId; acceptedId = ""; placeholderMode = false; return id; }, refresh: update };
  }

  // ---- 4. Control: view, edit, pin, delete; pause logging; Markdown copies ---------------------
  function download(name, text) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  /** templates.md, edited by hand, back into the database: edits, pins, deletions and additions. */
  async function importTemplatesMarkdown(md) {
    const rows = C.parseTemplatesMarkdown(md);
    const byId = new Map(templates.map((t) => [t.id, t]));
    const now = Date.now();
    const next = rows.map((r) => {
      const old = r.id && byId.get(r.id);
      if (old) return { ...old, text: r.text, pinned: r.pinned, edited: old.edited || r.text !== old.text, updatedAt: now };
      return { id: C.newId(), text: r.text, learnedText: r.text, pinned: r.pinned, edited: true, uses: 0, score: 0, lastUsed: now, hours: new Array(24).fill(0), dows: new Array(7).fill(0), keywords: [], createdAt: now, updatedAt: now };
    });
    await setTemplates(next);
    return next.length;
  }
  async function setTemplates(next) {
    templates = next;
    predictor.load(templates);
    await replaceTemplates(templates);
    await setMeta("templatesMd", C.templatesToMarkdown(templates));
  }
  const fmtTags = (tags) => tags.map((t) => `${t.name}: ${(t.keywords || []).join(", ")}`).join("\n");
  const parseTags = (text) => String(text || "").split(/\n/).map((line) => {
    const [name, words = ""] = line.split(":");
    return { name: name.trim(), keywords: words.split(",").map((w) => w.trim()).filter(Boolean) };
  }).filter((t) => t.name);

  async function openManager() {
    await ready;
    let modal = document.getElementById("orinPredictModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "orinPredictModal";
      modal.className = "modal-backdrop";
      document.body.appendChild(modal);
      modal.addEventListener("mousedown", (e) => { if (e.target === modal) modal.hidden = true; });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !modal.hidden) modal.hidden = true; });
    }
    const entries = await getAll("log").catch(() => []);
    const last = await getMeta("lastLearn", 0).catch(() => 0);
    const row = (t) => `<div class="orin-tpl-row" data-tpl="${esc(t.id)}">
        <button type="button" class="orin-tpl-pin${t.pinned ? " is-on" : ""}" data-tpl-pin aria-pressed="${t.pinned}" title="${t.pinned ? "Pinned — never removed" : "Pin"}">📌</button>
        <input class="text-input" data-tpl-text value="${esc(t.text)}" aria-label="Template" maxlength="400" />
        <small>${t.uses || 0}×</small>
        <button type="button" class="ghost-btn" data-tpl-del aria-label="Delete template">✕</button>
      </div>`;
    modal.innerHTML = `
      <div class="modal-panel orin-predict-panel" role="dialog" aria-modal="true" aria-labelledby="orinPredictTitle">
        <div class="modal-header"><div><p class="modal-eyebrow">Sorin · this device</p><h3 id="orinPredictTitle">Autocomplete &amp; task log</h3></div>
          <button type="button" class="modal-close" data-predict-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button></div>
        <div class="modal-body">
          <p class="orin-fine">Built on this device from what you send to Sorin — no AI and no internet involved, so it costs nothing. Learns every night after 11 PM (or the next time the app opens).</p>
          <label class="reclaim-toggle"><input type="checkbox" id="predLogging" ${settings.logging ? "checked" : ""} /><span><strong>Log my requests</strong><small>${entries.length} logged on this device. Card numbers, passwords and codes are removed first.</small></span></label>
          <label class="reclaim-toggle"><input type="checkbox" id="predSuggest" ${settings.suggest ? "checked" : ""} /><span><strong>Suggest as I type</strong><small>Tab completes, Tab again jumps to the next [placeholder], ↑/↓ picks another.</small></span></label>
          <label class="field-label" for="predTags">Business tags — one per line: <em>Name: keyword, keyword</em></label>
          <textarea id="predTags" class="text-input" rows="3" placeholder="Hidden Jewels: jewels, necklace&#10;JQ: repair, phone&#10;Lace and Go: lace, wig">${esc(fmtTags(settings.tags))}</textarea>
          <label class="field-label" for="predThreshold">How alike requests must be to group: <strong id="predThresholdOut">${Math.round(settings.threshold * 100)}%</strong></label>
          <input type="range" id="predThreshold" min="30" max="90" step="5" value="${Math.round(settings.threshold * 100)}" />
          <h4>Templates (${templates.length})</h4>
          <div class="orin-tpl-list" id="predList">${templates.length ? templates.map(row).join("") : `<p class="orin-fine">None yet — they appear after a request has been sent a few times and the nightly pass has run. Use <em>Learn now</em> to run it straight away.</p>`}</div>
          <div class="orin-tpl-row"><span></span><input class="text-input" id="predNew" placeholder="Add your own, e.g. Write an IG caption for [product]" maxlength="400" /><span></span><button type="button" class="ghost-btn" id="predAdd">Add</button></div>
          <div class="orin-supplier-actions">
            <button type="button" class="primary-btn" id="predSave">Save</button>
            <button type="button" class="ghost-btn" id="predLearn">Learn now</button>
            <button type="button" class="ghost-btn" id="predDlLog">Download task-log.md</button>
            <button type="button" class="ghost-btn" id="predDlTpl">Download templates.md</button>
            <label class="ghost-btn orin-file-btn">Import templates.md<input type="file" id="predImport" accept=".md,.txt,text/markdown,text/plain" hidden /></label>
            <button type="button" class="ghost-btn" id="predClear">Clear the log</button>
          </div>
          <p class="orin-fine" id="predStatus">${last ? `Last learned ${esc(new Date(last).toLocaleString())}.` : "Not learned yet."}</p>
        </div>
      </div>`;
    modal.hidden = false;
    const $ = (id) => modal.querySelector("#" + id);
    const status = (msg) => { $("predStatus").textContent = msg; };
    $("predThreshold").oninput = (e) => { $("predThresholdOut").textContent = e.target.value + "%"; };
    modal.querySelector("[data-predict-close]").onclick = () => { modal.hidden = true; };
    $("predList").onclick = (e) => {
      const r = e.target.closest("[data-tpl]");
      if (!r) return;
      if (e.target.closest("[data-tpl-pin]")) { const b = e.target.closest("[data-tpl-pin]"); b.classList.toggle("is-on"); b.setAttribute("aria-pressed", String(b.classList.contains("is-on"))); }
      if (e.target.closest("[data-tpl-del]")) r.remove();
    };
    $("predAdd").onclick = () => {
      const v = $("predNew").value.trim();
      if (!v) return;
      const id = C.newId();
      const holder = document.createElement("div");
      holder.innerHTML = row({ id, text: v, pinned: true, uses: 0 });
      $("predList").querySelector("p")?.remove();
      $("predList").appendChild(holder.firstElementChild);
      $("predNew").value = "";
    };
    $("predSave").onclick = async () => {
      const now = Date.now();
      const byId = new Map(templates.map((t) => [t.id, t]));
      const next = [...$("predList").querySelectorAll("[data-tpl]")].map((r) => {
        const id = r.dataset.tpl, text = r.querySelector("[data-tpl-text]").value.trim(), pinned = r.querySelector("[data-tpl-pin]").classList.contains("is-on");
        const old = byId.get(id);
        return old ? { ...old, text, pinned, edited: old.edited || text !== old.text, updatedAt: now }
          : { id, text, learnedText: text, pinned, edited: true, uses: 0, score: 0, lastUsed: now, hours: new Array(24).fill(0), dows: new Array(7).fill(0), keywords: [], createdAt: now, updatedAt: now };
      }).filter((t) => t.text);
      await saveSettings({ logging: $("predLogging").checked, suggest: $("predSuggest").checked, threshold: Number($("predThreshold").value) / 100, tags: parseTags($("predTags").value) });
      await setTemplates(next);
      status(`Saved — ${next.length} template${next.length === 1 ? "" : "s"}.`);
    };
    $("predLearn").onclick = async () => {
      status("Learning…");
      await saveSettings({ threshold: Number($("predThreshold").value) / 100 });
      const r = await learnNow();
      await openManager();
      document.getElementById("orinPredictModal").querySelector("#predStatus").textContent = `Learned from ${r.entries} request${r.entries === 1 ? "" : "s"}: ${r.templates} template${r.templates === 1 ? "" : "s"}.`;
    };
    $("predDlLog").onclick = async () => download("task-log.md", C.logToMarkdown(await getAll("log")));
    $("predDlTpl").onclick = () => download("templates.md", C.templatesToMarkdown(templates));
    $("predImport").onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const n = await importTemplatesMarkdown(await file.text());
      await openManager();
      document.getElementById("orinPredictModal").querySelector("#predStatus").textContent = `Imported templates.md — ${n} template${n === 1 ? "" : "s"}.`;
    };
    $("predClear").onclick = async () => {
      if (!confirm("Delete every logged request on this device? Templates stay.")) return;
      await done((await store("log", "readwrite")).clear());
      status("The log is empty.");
    };
  }

  window.RPC_PREDICT = { attach, log, learnNow, openManager, importTemplatesMarkdown, get settings() { return { ...settings }; }, get templates() { return templates.slice(); }, ready };
})();

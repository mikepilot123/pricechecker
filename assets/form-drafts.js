/* ============================================================
   Unsaved entries survive a refresh.

   Anything typed into a pop-up form (every .modal-backdrop: Log device,
   expenses, bank transactions, reminders, leads, supplier contacts, parts
   orders, Custom orders, and so on) is kept on this device as it's typed.
   Close the form (Save, Cancel, X) and the draft goes. Refresh, lose power
   or close the tab, and it's still here:

     * a "Continue" bar offers to reopen the form from the button that
       opened it;
     * the form fills itself back in when it's opened again, with a
       "Start over" button in case the draft isn't wanted.

   A draft is only put back into a form that opens in the same state it was
   in when the draft was started (a new entry, or the same record being
   edited), so it can never land on a different record. Drafts expire after
   a day. Passwords/PINs and files are never kept.

   Forms with parts that aren't plain inputs (buttons, chips, lists) can add
   them by setting window.RPC_DRAFT_HOOKS[<modal id>] = {
     capture(): plain data to keep,   apply(data): put it back,
     reset(): start the form over,    suppress(): true while nothing should be kept
   } — assets/intake.js does this for Log device.

   The Sorin chat box keeps what's typed the same way (RPC_DRAFTS.restoreInput).
   ============================================================ */
(function () {
  "use strict";
  const KEY = "rpc_form_drafts_v1";
  const INPUT_KEY = "rpc_input_drafts_v1";
  const TTL = 24 * 3600 * 1000;
  const SETTLE_MS = 220; // let the code that opens a form finish filling it in
  const SKIP_TYPES = new Set(["file", "password", "hidden", "button", "submit", "reset", "image", "search"]); // search boxes aren't worth keeping
  const TEXT_TYPES = new Set(["", "text", "search", "email", "tel", "url", "number"]);
  const SECRET = /pin(?![a-z])|password|passcode|cvv|otp/i;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---- Storage ---------------------------------------------------------------
  function load(key) {
    try {
      const all = JSON.parse(localStorage.getItem(key) || "{}") || {};
      const now = Date.now();
      for (const k of Object.keys(all)) if (!all[k] || now - (all[k].savedAt || 0) > TTL) delete all[k];
      return all;
    } catch (_) { return {}; }
  }
  function store(key, all) {
    try {
      if (Object.keys(all).length) localStorage.setItem(key, JSON.stringify(all));
      else localStorage.removeItem(key);
    } catch (_) { /* private mode or full: drafts are a convenience, never an error */ }
  }
  let drafts = load(KEY);
  const persist = () => store(KEY, drafts);
  // Another tab may have changed them; read fresh before writing.
  const fresh = () => { drafts = load(KEY); };

  // ---- Reading a form --------------------------------------------------------
  const hook = (key) => (window.RPC_DRAFT_HOOKS || {})[key] || null;

  function keyFor(container) {
    if (container.id) return container.id;
    const heading = container.querySelector("h2, h3")?.textContent.trim().slice(0, 80);
    return heading ? "title:" + heading : "";
  }

  function fieldsOf(container) {
    return [...container.querySelectorAll("input, select, textarea")].filter((el) =>
      !SKIP_TYPES.has(el.type) && !el.closest("[data-no-draft]") && !el.multiple
      && !SECRET.test(`${el.id} ${el.name} ${el.autocomplete}`));
  }
  const fieldKey = (el, i) => (el.type === "radio" ? `${el.name || el.id || "r" + i}=${el.value}` : el.id || el.name || "#" + i);
  const isToggle = (el) => el.type === "checkbox" || el.type === "radio";
  const isText = (el) => el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && TEXT_TYPES.has(el.type));

  function read(container) {
    const out = {};
    fieldsOf(container).forEach((el, i) => { out[fieldKey(el, i)] = isToggle(el) ? el.checked : el.value; });
    return out;
  }

  // What the form looks like when it opens: used to tell a draft that belongs
  // to this form from one that belongs to another record or another action.
  function fingerprint(container) {
    const parts = [container.querySelector(".modal-header")?.textContent.replace(/\s+/g, " ").trim() || ""];
    fieldsOf(container).forEach((el, i) => { if (isText(el)) parts.push(fieldKey(el, i) + "=" + el.value); });
    const text = parts.join("\u0001");
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    return String(h);
  }

  // ---- Per-form state --------------------------------------------------------
  const states = new WeakMap();
  const stateOf = (el) => { let s = states.get(el); if (!s) { s = { visible: false, opened: false, restoring: false, timer: 0, saveTimer: 0, baseline: {}, baseExtra: "", hash: "", key: "", opener: "" }; states.set(el, s); } return s; };

  // The button a person pressed to open a form. A button that presses another
  // one in code (the phone's "Log device" tab presses the page's) counts as
  // the first press.
  let lastClick = { el: null, at: 0 };
  document.addEventListener("click", (e) => {
    const now = Date.now();
    lastClick = { el: now - lastClick.at < 80 && lastClick.el ? lastClick.el : e.target, at: now };
  }, true);
  function openerSelector() {
    if (Date.now() - lastClick.at > 1500 || !lastClick.el?.closest) return "";
    const btn = lastClick.el.closest("button, [role=button], a");
    return btn && btn.id && !btn.closest(".modal-backdrop") ? "#" + CSS.escape(btn.id) : "";
  }

  function extraNow(key) {
    try { return hook(key)?.capture?.(); } catch (_) { return undefined; }
  }

  function setField(el, value) {
    if (isToggle(el)) el.checked = !!value;
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function showNote(container, text) {
    removeNote(container);
    const host = container.querySelector(".modal-body") || container.querySelector(".modal-panel");
    if (!host) return;
    const note = document.createElement("div");
    note.className = "rpc-draft-note";
    note.setAttribute("role", "status");
    note.innerHTML = `<span>${esc(text)}</span><button type="button" data-draft-restart>Start over</button>`;
    host.prepend(note);
  }
  const removeNote = (container) => container.querySelectorAll(".rpc-draft-note").forEach((n) => n.remove());

  // ---- Opening, restoring, saving, closing -----------------------------------
  function opened(container) {
    const s = stateOf(container);
    s.key = keyFor(container);
    if (!s.key || !s.visible) return;
    s.baseline = read(container);
    s.baseExtra = JSON.stringify(extraNow(s.key) ?? null);
    s.hash = fingerprint(container);
    s.opener = openerSelector();
    s.opened = true;
    fresh();
    const draft = drafts[s.key];
    if (!draft || draft.hash !== s.hash) return;
    s.restoring = true;
    try {
      const keyed = new Map(fieldsOf(container).map((el, i) => [fieldKey(el, i), el]));
      for (const [k, v] of Object.entries(draft.values || {})) { const el = keyed.get(k); if (el) setField(el, v); }
      if (draft.extra != null) hook(s.key)?.apply?.(draft.extra);
    } catch (_) { /* a half-restored draft is still better than none */ } finally { s.restoring = false; }
    if (!s.opener && draft.opener) s.opener = draft.opener;
    showNote(container, "Restored what you were typing before the page reloaded.");
  }

  function save(container) {
    const s = stateOf(container);
    if (!s.opened || s.restoring || !s.visible) return;
    const hk = hook(s.key);
    let suppressed = false;
    try { suppressed = !!hk?.suppress?.(); } catch (_) { /* keep going */ }
    const now = read(container);
    const values = {};
    for (const [k, v] of Object.entries(now)) if (s.baseline[k] !== v) values[k] = v;
    const extra = suppressed ? undefined : extraNow(s.key);
    const extraJson = JSON.stringify(extra ?? null);
    const changed = !suppressed && (Object.keys(values).length > 0 || extraJson !== s.baseExtra);
    fresh();
    if (!changed) {
      if (drafts[s.key]?.hash === s.hash) { delete drafts[s.key]; persist(); }
      return;
    }
    drafts[s.key] = {
      hash: s.hash, values, extra: extra ?? null,
      label: container.querySelector(".modal-header h3, .modal-header h2")?.textContent.trim() || "Unfinished entry",
      opener: s.opener || "", savedAt: Date.now(),
    };
    persist();
  }
  function saveSoon(container) {
    const s = stateOf(container);
    clearTimeout(s.saveTimer);
    s.saveTimer = setTimeout(() => save(container), 200);
  }

  // Closed on purpose (Save, Cancel, X, Escape): whatever was typed is done with.
  function closed(container) {
    const s = stateOf(container);
    clearTimeout(s.timer);
    clearTimeout(s.saveTimer);
    // Only this form's own draft: a different record's unfinished edit stays.
    if (s.opened && s.key) { fresh(); if (drafts[s.key]?.hash === s.hash) { delete drafts[s.key]; persist(); } }
    s.opened = false;
    s.visible = false;
    removeNote(container);
  }

  function sync(container) {
    const s = stateOf(container);
    const visible = !container.hidden && container.isConnected;
    if (visible && !s.visible) {
      s.visible = true;
      clearTimeout(s.timer);
      s.timer = setTimeout(() => opened(container), SETTLE_MS);
    } else if (!visible && s.visible) {
      closed(container);
    }
  }

  // Typing (and clicking chips/buttons that change the form) keeps the draft current.
  function onActivity(e) {
    const container = e.target.closest?.(".modal-backdrop");
    if (container) saveSoon(container);
    // A form with extra parts (hooks) can change through another pop-up on top
    // of it, e.g. the issue picker on Log device.
    document.querySelectorAll(".modal-backdrop").forEach((c) => {
      const s = states.get(c);
      if (c !== container && s?.opened && hook(s.key)) saveSoon(c);
    });
  }
  ["input", "change", "click"].forEach((type) => document.addEventListener(type, onActivity, true));
  // Reload, tab close or switching away: write what's pending right now.
  function flush() {
    document.querySelectorAll(".modal-backdrop").forEach((c) => { const s = states.get(c); if (s?.opened) { clearTimeout(s.saveTimer); save(c); } });
  }
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });

  // "Start over" in the restored-draft note.
  document.addEventListener("click", (e) => {
    if (!e.target.closest("[data-draft-restart]")) return;
    const container = e.target.closest(".modal-backdrop");
    if (!container) return;
    const s = stateOf(container);
    fresh();
    delete drafts[s.key];
    persist();
    removeNote(container);
    s.restoring = true;
    try {
      const reset = hook(s.key)?.reset;
      if (reset) reset();
      fieldsOf(container).forEach((el, i) => { const k = fieldKey(el, i); if (k in s.baseline && (isToggle(el) ? el.checked : el.value) !== s.baseline[k]) setField(el, s.baseline[k]); });
    } finally { s.restoring = false; }
  });

  // ---- Watching for forms opening and closing --------------------------------
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "attributes") {
        if (r.target.classList?.contains("modal-backdrop")) sync(r.target);
        continue;
      }
      r.addedNodes.forEach((n) => { if (n.nodeType === 1 && n.classList.contains("modal-backdrop")) sync(n); });
      r.removedNodes.forEach((n) => { if (n.nodeType === 1 && n.classList.contains("modal-backdrop") && states.get(n)?.visible) closed(n); });
    }
  });
  function start() {
    observer.observe(document.body, { childList: true });
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
    document.querySelectorAll(".modal-backdrop").forEach(sync);
    setTimeout(offerResume, 1400);
  }

  // ---- "You have an unfinished entry" ---------------------------------------
  function offerResume() {
    fresh();
    const entries = Object.entries(drafts).filter(([key]) => !isOpenNow(key));
    if (!entries.length) return;
    const bar = document.createElement("div");
    bar.className = "rpc-draft-resume";
    bar.setAttribute("role", "status");
    bar.innerHTML = `<strong>You have unfinished work</strong>` + entries.map(([key, d]) => {
      return `<div class="rpc-draft-row" data-draft-key="${esc(key)}">
        <span>${esc(d.label || "Unfinished entry")}${d.opener ? "" : " — open it again to continue"}</span>
        ${d.opener ? `<button type="button" class="primary-btn" data-draft-continue="${esc(d.opener)}">Continue</button>` : ""}
        <button type="button" class="ghost-btn" data-draft-discard>Discard</button>
      </div>`;
    }).join("");
    document.body.appendChild(bar);
    bar.addEventListener("click", (e) => {
      const row = e.target.closest("[data-draft-key]");
      if (!row) return;
      const key = row.dataset.draftKey;
      const go = e.target.closest("[data-draft-continue]");
      if (go) {
        // The button that opened it lives on its own page: only press it from there.
        const opener = document.querySelector(go.dataset.draftContinue);
        if (opener && opener.offsetParent !== null) { opener.click(); row.remove(); }
        else row.querySelector("span").textContent = (row.querySelector("span").textContent.split(" — ")[0]) + " — go to the page where you started it and press Continue again";
      }
      else if (e.target.closest("[data-draft-discard]")) { fresh(); delete drafts[key]; persist(); row.remove(); }
      if (!bar.querySelector("[data-draft-key]")) bar.remove();
    });
  }
  function isOpenNow(key) {
    return [...document.querySelectorAll(".modal-backdrop")].some((c) => !c.hidden && stateOf(c).key === key && stateOf(c).opened);
  }

  // ---- Single boxes outside forms (the Sorin chat box) -------------------------
  document.addEventListener("input", (e) => {
    const el = e.target;
    if (!el || el.id !== "orinInput") return;
    const all = load(INPUT_KEY);
    if (el.value.trim()) all[el.id] = { value: el.value, savedAt: Date.now() };
    else delete all[el.id];
    store(INPUT_KEY, all);
  }, true);

  window.RPC_DRAFTS = {
    /** Forget a form's draft now (e.g. after a save that leaves the form open). */
    clear(key) { fresh(); if (drafts[key]) { delete drafts[key]; persist(); } },
    /** Put back what was typed in a single box, if it's empty. */
    restoreInput(id, after) {
      const el = $(id);
      const saved = load(INPUT_KEY)[id];
      if (!el || !saved || el.value) return;
      el.value = saved.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      if (typeof after === "function") after();
    },
    clearInput(id) { const all = load(INPUT_KEY); if (all[id]) { delete all[id]; store(INPUT_KEY, all); } },
  };

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start);
})();

// Sorin — "Your intelligent business assistant." (server: api/orin.js, lib/orin/)
// Chat with streamed answers, owner-selected reasoning, conversations, owner
// mode (owner PIN, shared with Pending expenses), and owner settings + usage.
// Nothing else in the app depends on this file.
(function () {
  "use strict";
  const ORIN_URL = "https://pricechecker-cyan.vercel.app/api/orin";
  const LS_PIN = "rpc_intake_pin";
  // The same remembered owner PIN as Pending expenses (assets/intake.js): one unlock serves both.
  const LS_OWNER_PIN = "rpc_parts_owner_pin";
  const OWNER_PIN_TTL_MS = 12 * 60 * 60 * 1000;
  const LS_SPEAK = "rpc_orin_speak";
  const $ = (id) => document.getElementById(id);
  // Saved shortcuts open with "/": typed in Sorin's chat box (like "@" for references),
  // or pressed anywhere you aren't typing.
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(key) { try { return localStorage.getItem(key); } catch (_) { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch (_) { /* private mode */ } },
    remove(key) { try { localStorage.removeItem(key); } catch (_) { /* private mode */ } },
  };
  const credential = () => store.get(LS_PIN) || "";
  function ownerPin() {
    try {
      const saved = JSON.parse(store.get(LS_OWNER_PIN) || "null");
      if (saved && saved.pin && Date.now() - Number(saved.at) < OWNER_PIN_TTL_MS) return String(saved.pin);
    } catch (_) { /* ignore */ }
    return "";
  }
  window.RPC_CURRENT_OWNER_PIN = ownerPin;
  const setOwnerPin = (pin) => (pin ? store.set(LS_OWNER_PIN, JSON.stringify({ pin, at: Date.now() })) : store.remove(LS_OWNER_PIN));
  // Admin Mode lasts 12 hours from the last time it was used, not from when it was
  // unlocked — so it doesn't switch off in the middle of a conversation.
  const keepOwnerPin = () => { const pin = ownerPin(); if (pin) setOwnerPin(pin); };

  const TOOL_LABELS = {
    search_repairs: "Searching repairs", get_repair: "Reading the repair", work_in_progress: "Checking work in progress",
    customer_history: "Looking up the customer", price_lookup: "Checking prices", inventory_lookup: "Checking stock",
    upcoming_appointments: "Checking appointments", supplier_contacts: "Checking the supplier list", add_supplier_contact: "Adding the supplier", update_supplier_contact: "Updating the supplier", remove_supplier_contact: "Removing the supplier", open_reminders: "Checking reminders", agenda: "Checking the agenda", leads_overview: "Reviewing leads",
    business_summary: "Calculating the period's figures", outstanding_balances: "Totalling balances owed",
    expense_breakdown: "Breaking down expenses", cash_position: "Checking cash and bank", repair_profitability: "Working out repair profitability",
    technician_workload: "Reviewing technician workload", parts_orders_summary: "Reviewing parts orders", price_search_demand: "Reviewing price-search demand",
    data_quality: "Checking data quality", sales_forecast: "Forecasting sales", intelligence_forecast: "Reading the business forecast",
    list_repairs: "Listing repairs", find_expenses: "Finding the expense", draft_expense: "Preparing the expense", log_expense: "Saving the expense", draft_repair_payment: "Preparing the payment", draft_checkin: "Preparing the check-in", draft_invoice: "Preparing the invoice", draft_ready_email: "Preparing the email", edit_invoice: "Updating the invoice", draft_expense_update: "Preparing the change", log_expenses: "Logging the expenses", customer_conversation: "Reading the customer's messages", customer_followups: "Checking follow-ups", customer_intelligence: "Analysing customer conversations", search_conversations: "Searching conversations", search_leads: "Searching leads", add_repair_note: "Adding a note to the repair", add_lead_note: "Adding a note to the lead", device_mix: "Counting device models", search_invoices: "Searching invoices", get_invoice: "Reading the invoice",
  };
  const MODEL_NAMES = { "gpt-5-nano": "GPT-5 nano", "gpt-5-mini": "GPT-5 mini", "gpt-6-luna": "GPT-6 Luna", "claude-haiku-5-5": "Claude Haiku 5.5", "claude-sonnet-5-5": "Claude Sonnet 5.5", "claude-sonnet-5": "Claude Sonnet 5" };
  // "gemini-3.6-flash" → "Gemini 3.6 Flash"; "gemini-3.5-flash-lite" → "Gemini 3.5 Flash Lite".
  // OpenRouter ids carry a maker and a variant ("qwen/qwen3.5-35b-a3b:tee"); show only the model:
  // "Qwen3.5 35B A3B". Sizes (35b, a3b) are capitalised.
  const modelName = (id) => MODEL_NAMES[id] || String(id || "").replace(/^models\//, "").replace(/^[^/]*\//, "").replace(/:.*$/, "").split("-")
    .map((w) => (/^[a-z]?\d+(\.\d+)?[bkm]$/i.test(w) ? w.toUpperCase() : /^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
  // Suggested questions on an empty chat: first ones about the page Sorin was
  // opened from, then the day's usual questions for this role (morning:
  // what's on today; later: what got done and what's left). At most 5.
  const SUGGESTIONS = {
    employee: {
      morning: ["What do we need to do today?", "What's booked in today?", "Which repairs are ready but not collected?", "What's waiting on parts right now?", "Which customers are waiting on a reply?"],
      later: ["What's still open from today?", "Which repairs have been open the longest?", "Which repairs are ready but not collected?", "Which leads need a follow-up?", "What's booked for tomorrow?"],
    },
    owner: {
      morning: ["What should I focus on today?", "How is this month going compared with last month?", "Who owes us money, and how much?", "Which quotes went quiet and are worth chasing?", "What's waiting on parts right now?"],
      later: ["How did today go?", "Which repair types make us the most profit?", "What did we spend this month, by category?", "Who owes us money, and how much?", "Where am I leaving money on the table?"],
    },
  };
  const PAGE_SUGGESTIONS = {
    intake: { all: ["Which repairs are overdue?", "What's ready for pickup?"] },
    appointments: { all: ["What's booked for tomorrow?", "Who hasn't shown up for an appointment this week?"] },
    leads: { all: ["Which leads need a follow-up today?", "Which leads did we lose this month, and why?"] },
    partsOrders: { all: ["Which parts orders are running late?", "What arrived this week?"] },
    inventory: { all: ["What stock is running low?", "Which parts do we use the most?"] },
    intel: { all: ["Which customers are waiting on a reply?", "Which quotes went quiet and are worth chasing?"] },
    reminders: { all: ["What's overdue on the reminders list?", "What's due today?"] },
    account: { owner: ["What are sales forecast to be this month?", "What did we spend this week, by category?", "How much cash is on hand?"] },
    pendingExpenses: { owner: ["Which repairs still need a supplier cost?", "What did we spend on parts this month?"] },
    dashboard: { owner: ["Why is this month up or down?", "What should I focus on this week?"] },
    targets: { owner: ["Are we on track for this month's target?", "What would get us to target fastest?"] },
    invoices: { all: ["Which invoices are still unpaid?", "Who owes us money, and how much?"] },
  };
  function suggestionsFor(role) {
    const ctx = pageContext || {};
    const page = ctx.repairId
      ? ["Summarise this repair", "What's the next step on this repair?", "Draft a message to the customer about this repair"]
      : [...(PAGE_SUGGESTIONS[ctx.view]?.all || []), ...(role === "owner" ? PAGE_SUGGESTIONS[ctx.view]?.owner || [] : [])];
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Port_of_Spain", hour: "numeric", hourCycle: "h23" }).format(new Date()));
    const day = SUGGESTIONS[role][hour < 12 ? "morning" : "later"];
    return [...new Set([...page, ...day])].slice(0, 5);
  }

  let status = null;
  let statusRequestId = 0;
  let statusLoading = false;
  let intelligence;
  let conversationId = "";
  let busy = null; // AbortController while answering
  let pageContext = null;
  let replyQuote = "";

  async function post(payload) {
    const res = await fetch(ORIN_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(Object.assign({ pin: credential(), ownerPin: ownerPin() || undefined }, payload)),
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* not JSON */ }
    if (data.ownerPinRejected) { setOwnerPin(""); throw new Error("The owner PIN was rejected — Admin Mode is off."); }
    if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`);
    if (payload.ownerPin === undefined) keepOwnerPin();
    return data;
  }

  // Wakes the server and its database when the person clicks into a Sorin box, so the
  // question they're about to send doesn't wait for a cold start. Costs nothing (no AI
  // call); at most once a minute.
  let lastWarm = 0;
  function warm() {
    const now = Date.now();
    if (now - lastWarm < 60000 || busy || !credential()) return;
    lastWarm = now;
    post({ action: "warm" }).catch(() => { lastWarm = 0; });
  }

  // ---- Rendering answers (escaped first, then a small safe markdown subset) ----
  function inline(text) {
    return text
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>")
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>")
      .replace(/\b([Rr]epair) #([A-Z0-9]{6,20})\b/g, '<a href="#" class="orin-repair-link" data-repair="$2">$1 #$2</a>');
  }
  // Sorin ends an answer with "Next: a | b | c" — next steps the person can ask
  // for. That line becomes buttons under the answer instead of text. A line
  // still streaming in ("Nex…") is hidden too, so it never flashes.
  const NEXT_LINE = /\n[ \t]*\**[ \t]*Next:\**[ \t]*([^\n]*)\s*$/i;
  function splitNext(src) {
    const text = String(src || "");
    const m = text.match(NEXT_LINE);
    if (m) {
      const next = m[1].split("|").map((x) => x.replace(/^[\s*•-]+|[\s*]+$/g, "").trim()).filter((x) => x.length > 2 && x.length < 90).slice(0, 3);
      return { body: text.slice(0, m.index).trimEnd(), next };
    }
    const partial = text.match(/\n[ \t]*\**[ \t]*N(?:e(?:x(?:t)?)?)?$/i);
    return { body: partial ? text.slice(0, partial.index) : text, next: [] };
  }
  const PI_ACTIONS = {
    forecast: "View forecast breakdown", repairs: "View priority repairs", recovery: "Generate sales recovery plan",
    restock: "Review Smart Restock", simulation: "Simulate parts purchase", cash: "Review cash flow",
    accuracy: "Compare forecast vs actual", risks: "Review financial risks", followups: "Prepare customer follow-ups",
  };
  const PI_TOOLS = {
    sales_forecast: ["forecast", "accuracy"], get_revenue_forecast: ["forecast", "accuracy"], get_profit_forecast: ["forecast", "recovery"],
    get_repair_completion_predictions: ["repairs"], get_weighted_pipeline_profit: ["repairs", "recovery"],
    get_inventory_demand_forecast: ["restock", "simulation"], get_smart_restock_recommendations: ["restock", "simulation"],
    get_cash_flow_forecast: ["cash", "simulation"], get_safe_to_spend_balance: ["cash", "simulation"], simulate_financial_decision: ["simulation", "cash"],
    get_sales_target_recovery_plan: ["recovery", "repairs", "followups"], get_business_risks: ["risks", "cash"],
    get_revenue_recovery_opportunities: ["repairs", "followups"], get_forecast_accuracy: ["accuracy", "forecast"],
  };
  function nextChipsHtml(next, tools = []) {
    const access = window.RPC_DEVICE_ACCESS;
    const financeActions = status?.role === "owner" && ownerPin() && !access?.isHidden("accounting")
      ? [...new Set([...tools].flatMap((tool) => PI_TOOLS[tool] || []))].filter((key) =>
        !(key === "restock" && access?.isHidden("partsOrders")) && !(["recovery", "followups"].includes(key) && access?.isHidden("targets"))).slice(0, 3)
      : [];
    if (!next.length && !financeActions.length) return "";
    return `<div class="orin-next" aria-label="Suggested next steps">${financeActions.map((key) => `<button type="button" class="orin-chip orin-chip-next" data-pi-open="${key}">${PI_ACTIONS[key]}</button>`).join("")}${next.map((q) => `<button type="button" class="orin-chip orin-chip-next" data-suggest="${esc(q)}">${esc(q)}</button>`).join("")}</div>`;
  }

  function renderMarkdown(src) {
    const lines = esc(src).split("\n");
    const out = [];
    let list = null;
    let table = null;
    const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
    const closeTable = () => {
      if (!table) return;
      const [head, ...body] = table.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r));
      const cells = (r) => r.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((c) => inline(c.trim()));
      out.push(`<div class="orin-table-wrap"><table class="orin-table"><thead><tr>${cells(head).map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${body.map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      table = null;
    };
    for (const line of lines) {
      if (/^\s*\|.*\|\s*$/.test(line)) { closeList(); (table ||= []).push(line); continue; }
      closeTable();
      const bullet = line.match(/^\s*[-•*]\s+(.*)$/);
      const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      const heading = line.match(/^\s*#{1,4}\s+(.*)$/);
      if (bullet || numbered) {
        const kind = bullet ? "ul" : "ol";
        if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
        out.push(`<li>${inline((bullet || numbered)[1])}</li>`);
      } else if (heading) {
        closeList(); out.push(`<p class="orin-heading">${inline(heading[1])}</p>`);
      } else if (!line.trim()) {
        closeList();
      } else {
        closeList(); out.push(`<p>${inline(line)}</p>`);
      }
    }
    closeList(); closeTable();
    return out.join("");
  }

  // ---- Page --------------------------------------------------------------------
  function shell() {
    const view = $("view-orin");
    if (!view || view.dataset.built) return;
    view.dataset.built = "1";
    view.innerHTML = `
      <section class="orin-page" aria-labelledby="orinTitle">
        <aside class="orin-sidebar" id="orinSidebar">
          <button type="button" class="primary-btn orin-new" id="orinNew"><svg class="icon"><use href="#i-plus"></use></svg>New conversation</button>
          <input type="search" class="text-input orin-search" id="orinSearch" placeholder="Search conversations" aria-label="Search conversations" />
          <div class="orin-conversations" id="orinConversations"></div>
        </aside>
        <div class="orin-main">
          <header class="orin-head">
            <div class="orin-brand">
              <span class="orin-mark" aria-hidden="true"><svg class="icon"><use href="#i-orin"></use></svg></span>
              <div><h2 id="orinTitle">Sorin</h2><p>Your intelligent business assistant</p></div>
            </div>
            <div class="orin-controls">
              <button type="button" class="ghost-btn orin-bar-open orin-bar-page" data-orin-bar-open title="Search, or ask a second Sorin while this chat keeps going (Ctrl/Cmd+K)" aria-label="Search or ask"><svg class="icon"><use href="#i-search"></use></svg><span class="orin-bar-page-label">Search or ask</span><kbd class="orin-kbd" aria-hidden="true">${/Mac|iPhone|iPad/i.test(navigator.platform || "") ? "⌘" : "Ctrl"} K</kbd></button>
              <button type="button" class="ghost-btn orin-icon-btn orin-speak-btn" id="orinSpeakBtn" aria-pressed="false" hidden><svg class="icon"><use href="#i-speaker"></use></svg></button>
              <button type="button" class="ghost-btn orin-owner" id="orinOwner"></button>
              <button type="button" class="ghost-btn" id="orinIntelligenceBtn" title="Sorin's findings, forecasts and watchlist" hidden>Findings</button>
              <button type="button" class="ghost-btn orin-icon-btn" id="orinSettingsBtn" title="Sorin settings" aria-label="Sorin settings" hidden><svg class="icon"><use href="#i-gear"></use></svg></button>
              <button type="button" class="ghost-btn orin-notes-toggle" id="orinNotesToggle" aria-controls="orinNotes" aria-expanded="false" hidden>Notes</button>
              <button type="button" class="ghost-btn orin-icon-btn orin-history-toggle" id="orinHistoryToggle" title="Conversations" aria-label="Conversations"><svg class="icon"><use href="#i-clock"></use></svg></button>
              <button type="button" class="ghost-btn orin-icon-btn orin-page-close" id="orinPageClose" title="Close Sorin" aria-label="Close Sorin"><svg class="icon"><use href="#i-xmark"></use></svg></button>
            </div>
          </header>
          <div class="orin-banner" id="orinBanner" hidden></div>
          <div class="orin-thread" id="orinThread" aria-live="polite"></div>
          <form class="orin-composer" id="orinForm" autocomplete="off">
            <div class="orin-context" id="orinContext" hidden></div>
            <div class="orin-reply-preview" id="orinReplyPreview" hidden></div>
            <div class="orin-mentions" id="orinMentions" hidden></div>
            <div class="orin-mention-menu" id="orinMentionMenu" hidden>
              <div class="orin-status-filter" id="orinStatusFilter" hidden>
                <input type="search" class="text-input" id="orinStatusQuery" placeholder="Search repair statuses…" aria-label="Search repair statuses" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="orinMentionList" />
              </div>
              <div id="orinMentionList" role="listbox" aria-label="Sorin references"></div>
            </div>
            <div class="orin-attachments" id="orinAttachments" hidden></div>
            <div class="orin-input-row">
              <textarea id="orinInput" class="text-input" rows="1" maxlength="4000" placeholder="Ask Sorin — @ to mention, / for shortcuts" aria-autocomplete="list" aria-controls="orinMentionList"></textarea>
              <button type="button" class="ghost-btn orin-mic" id="orinMic" aria-label="Start dictation" title="Start dictation" aria-pressed="false" hidden><svg class="icon"><use href="#i-mic"></use></svg></button>
              <button type="button" class="ghost-btn orin-attach" id="orinAttach" aria-label="Attach a supplier order PDF" title="Attach a supplier order PDF (Admin Mode)" hidden><svg class="icon"><use href="#i-paperclip"></use></svg></button>
              <input type="file" id="orinAttachInput" accept="application/pdf,.pdf" hidden />
              <button type="submit" class="primary-btn orin-send" id="orinSend" aria-label="Send"><svg class="icon"><use href="#i-arrow-up"></use></svg></button>
              <button type="button" class="ghost-btn orin-stop" id="orinStop" hidden>Stop</button>
            </div>
            <p class="orin-drop-hint" aria-hidden="true">Drop a supplier PDF to attach it</p>
            <p class="orin-voice-status" id="orinVoiceStatus" role="status" hidden></p>
            <div class="orin-composer-tools">
              <button type="button" class="ghost-btn orin-shortcuts-chip" id="orinShortcutsBtn" title="Saved shortcuts (or type /)"><svg class="icon" aria-hidden="true"><use href="#i-chat"></use></svg>Shortcuts</button>
              <button type="button" class="ghost-btn orin-model-switch" id="orinModelSwitch" aria-haspopup="dialog" hidden>Switch model</button>
              <label class="orin-think" id="orinThinkControl" hidden>
                <input type="checkbox" role="switch" id="orinThinkHarder" />
                Think harder
              </label>
            </div>
          </form>
        </div>
        <aside class="orin-notes" id="orinNotes" aria-label="Your notes" hidden>
          <div class="orin-notes-head"><strong>Notes</strong><span class="orin-notes-actions"><button type="button" class="ghost-btn orin-notes-remove" id="orinNotesRemove" title="Remove Notes from this device (your text is kept)">Remove</button><button type="button" class="ghost-btn orin-notes-close" id="orinNotesClose" title="Hide notes" aria-label="Hide notes">&times;</button></span></div>
          <textarea id="orinNotesText" class="text-input orin-notes-text" placeholder="Jot things down while you work through prompts…" aria-label="Notes"></textarea>
          <p class="orin-fine">Private to you. Saved on this device only and never sent to Sorin. Shown in Admin Mode.</p>
        </aside>
      </section>`;
    bindNotes();
    $("orinForm").addEventListener("submit", (e) => { e.preventDefault(); send(); });
    bindPartsPdf();
    // Autocomplete was removed: clear the typing history it kept on this device.
    try { window.indexedDB?.deleteDatabase("sorin-autocomplete"); } catch (_) { /* nothing to clear */ }
    $("orinInput").addEventListener("keydown", (e) => {
      if (mentionKeydown(e)) return;
      if (recallKeydown(e)) return;
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        // Nothing typed and an expense card is waiting: Enter saves it (or Save all).
        if (!$("orinInput").value.trim() && saveWaitingCards()) return;
        send();
      }
    });
    $("orinInput").addEventListener("input", () => { autosize(); if (!statusPicker) updateMentionMenu(); });
    $("orinInput").addEventListener("click", () => { if (!statusPicker) updateMentionMenu(); });
    const closeOnBlur = () => setTimeout(() => {
      const active = document.activeElement;
      if (active !== mentionInput() && !$("orinMentionMenu")?.contains(active)) closeMentionMenu();
    }, 150);
    $("orinInput").addEventListener("blur", closeOnBlur);
    $("orinInput").addEventListener("focus", warm);
    // What was being typed when the page reloaded.
    window.RPC_DRAFTS?.restoreInput("orinInput", autosize);
    $("orinStatusQuery").addEventListener("blur", closeOnBlur);
    $("orinStatusQuery").addEventListener("input", filterPicker);
    $("orinStatusQuery").addEventListener("keydown", (e) => {
      if (mentionKeydown(e)) return;
      if (e.key === "Enter") {
        e.preventDefault();
        // No shortcut matches: Enter opens "Create shortcut" with the search as its name.
        if (pickerKind === "quick" && !mentionResults.length && canCreateQuickReply()) openQuickReplyCreate();
      }
    });
    // The "Shortcuts" chip under the chat box opens the saved-shortcut list (as "/" does).
    $("orinShortcutsBtn").addEventListener("mousedown", (e) => e.preventDefault()); // keep the caret where it is in the chat box
    $("orinShortcutsBtn").addEventListener("click", () => { if (pickerKind === "quick") closeMentionMenu(); else openQuickPicker(); });
    $("orinModelSwitch").addEventListener("click", (e) => openModelSwitch(e.currentTarget));
    $("orinReplyPreview").addEventListener("click", (e) => {
      if (e.target.closest("[data-orin-clear-reply]")) { setReplyQuote(""); $("orinInput").focus(); return; }
      if (e.target.closest(".orin-reply-quote")) showQuoteSource(null, replyQuote);
    });
    // Buttons in the menu keep focus where it is (a click on Safari would otherwise drop it and close the menu).
    $("orinMentionMenu").addEventListener("mousedown", (e) => { if (e.target.closest("[data-mention], [data-qr-create-open], [data-qr-new-cancel], [data-qr-new-save]")) e.preventDefault(); });
    $("orinMentionMenu").addEventListener("click", (e) => {
      if (e.target.closest("[data-qr-create-open]")) { openQuickReplyCreate(); return; }
      if (e.target.closest("[data-qr-new-cancel]")) { $("orinStatusQuery").focus(); filterQuickReplies(); return; }
      if (e.target.closest("[data-qr-new-save]")) { saveNewQuickReply(); return; }
      const opt = e.target.closest("[data-mention]");
      if (opt) pickMention(Number(opt.dataset.mention));
    });
    $("orinMentions").addEventListener("click", (e) => { const b = e.target.closest("[data-unmention]"); if (b) { mentions.splice(Number(b.dataset.unmention), 1); renderMentions(); $("orinInput").focus(); } });
    $("orinStop").addEventListener("click", () => { busy?.abort(); stopSpeaking(); });
    $("orinMic").addEventListener("click", toggleDictation);
    $("orinSpeakBtn").addEventListener("click", () => { unlockSpeech(); setSpeakAll(!speakAll); });
    $("orinMic").hidden = !Recognition;
    $("orinSpeakBtn").hidden = !synth;
    setSpeakAll(speakAll);
    $("orinNew").addEventListener("click", () => { stopDictation(true); stopSpeaking(); conversationId = ""; askedHistory = []; recallIndex = 0; renderEmpty(); $("orinInput").focus(); closeHistoryOnPhone(); });
    $("orinOwner").addEventListener("click", toggleOwner);
    intelligence = window.RPC_MOUNT_SORIN_INTELLIGENCE?.($("orinIntelligenceBtn"), post, ownerPin);
    $("orinSettingsBtn").addEventListener("click", openSettings);
    $("orinHistoryToggle").addEventListener("click", () => $("orinSidebar").classList.toggle("is-open"));
    $("orinPageClose").addEventListener("click", () => {
      const target = returnView && returnView !== "orin" ? returnView : "prices";
      if (typeof window.RPC_SHOW_VIEW === "function") window.RPC_SHOW_VIEW(target);
    });
    let searchTimer;
    $("orinSearch").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadConversations, 250); });
    $("orinConversations").addEventListener("click", onConversationClick);
    $("orinThread").addEventListener("click", onThreadClick);
    $("orinThread").addEventListener("contextmenu", openReplyMenu);
    $("orinThread").addEventListener("keydown", (e) => {
      const q = e.target.closest?.(".orin-msg-user .orin-reply-quote");
      if (q && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); showQuoteSource(q.closest(".orin-msg-user")); }
    });
    $("orinThread").addEventListener("scroll", closeReplyMenu, { passive: true });
  }

  function autosize() {
    const el = $("orinInput");
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 160) + "px";
  }
  function closeHistoryOnPhone() {
    $("orinSidebar")?.classList.remove("is-open");
    document.querySelector("[data-dock-history]")?.setAttribute("aria-expanded", "false");
  }

  function renderThinkControl() {
    const control = $("orinThinkControl");
    const toggle = $("orinThinkHarder");
    control.hidden = status?.role !== "owner" || !ownerPin();
    $("orinModelSwitch").hidden = control.hidden;
    if (control.hidden) $("orinModelDialog")?.close();
    toggle.disabled = control.hidden || !status?.advancedAvailable;
    if (toggle.disabled) toggle.checked = false;
    control.title = !control.hidden && toggle.disabled ? "Think harder is paused at the current AI budget." : "Use deeper reasoning for the next chat message.";
  }

  // ---- Private notes (Admin Mode) ----------------------------------------------------
  // A scratchpad beside the chat for the owner: kept in this browser only, never added to
  // the chat box or sent to Sorin. It's shown only while Admin Mode is on.
  // It can be hidden (the Notes button in the header brings it back) or removed, button and
  // all (Sorin settings → Display brings it back). Both are per device and keep the text.
  const NOTES_KEY = "rpc_orin_notes";
  const NOTES_PANEL_KEY = "rpc_orin_notes_panel"; // "shown" (default) | "hidden" | "removed"
  let notesPanel = store.get(NOTES_PANEL_KEY) || "shown";
  function setNotesPanel(next) {
    notesPanel = next;
    store.set(NOTES_PANEL_KEY, next);
    renderNotes(status?.role === "owner");
  }
  function bindNotes() {
    const text = $("orinNotesText");
    if (!text) return;
    try { text.value = localStorage.getItem(NOTES_KEY) || ""; } catch (_) { /* private mode */ }
    let timer = 0;
    const save = () => { try { localStorage.setItem(NOTES_KEY, text.value); } catch (_) { /* private mode */ } };
    text.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(save, 300); });
    text.addEventListener("blur", () => { clearTimeout(timer); save(); });
    // On phones the panel is a full-screen sheet that starts closed each time; on wide
    // screens it's a column whose shown/hidden state is remembered.
    const wide = window.matchMedia("(min-width: 900px)");
    const setOpen = (open) => {
      if (wide.matches) return setNotesPanel(open ? "shown" : "hidden");
      $("orinNotes").classList.toggle("is-open", open);
      renderNotes(status?.role === "owner");
    };
    $("orinNotesToggle").addEventListener("click", () => setOpen($("orinNotesToggle").getAttribute("aria-expanded") !== "true"));
    $("orinNotesClose").addEventListener("click", () => { setOpen(false); $("orinNotesToggle").focus(); });
    $("orinNotesRemove").addEventListener("click", () => {
      clearTimeout(timer); save();
      setNotesPanel("removed");
      window.RPC_TOAST?.("Notes removed from this device. Your text is kept — bring it back in Sorin settings → Display.");
    });
    wide.addEventListener?.("change", () => renderNotes(status?.role === "owner"));
  }
  function renderNotes(isOwner) {
    const panel = $("orinNotes");
    if (!panel) return;
    const available = !!isOwner && notesPanel !== "removed";
    const shown = available && notesPanel !== "hidden";
    if (!available) panel.classList.remove("is-open");
    panel.hidden = !available;
    panel.classList.toggle("is-collapsed", !shown);
    panel.closest(".orin-page")?.classList.toggle("has-notes", shown);
    const toggle = $("orinNotesToggle");
    toggle.hidden = !available;
    toggle.setAttribute("aria-expanded", String(window.matchMedia("(min-width: 900px)").matches ? shown : panel.classList.contains("is-open")));
  }

  function renderOwnerButton() {
    const isOwner = status?.role === "owner";
    renderNotes(isOwner);
    $("orinOwner").innerHTML = isOwner
      ? `<svg class="icon"><use href="#i-check"></use></svg><span class="orin-owner-label">Admin Mode</span>`
      : `<svg class="icon"><use href="#i-lock"></use></svg><span class="orin-owner-label">Admin Mode</span>`;
    $("orinOwner").classList.toggle("is-on", isOwner);
    $("orinOwner").setAttribute("aria-label", isOwner ? "Admin Mode on" : "Admin Mode off — unlock");
    $("orinOwner").title = isOwner ? "Admin Mode is on — click to turn off on this device" : "Unlock financial analysis with the owner PIN";
    $("orinSettingsBtn").hidden = !isOwner;
    const intelBtn = $("orinIntelligenceBtn");
    if (intelBtn) intelBtn.hidden = !status?.intelligenceAllowed;
    if (!status?.intelligenceAllowed) intelligence?.close();
    renderThinkControl();
    renderPartsPdfControls();
  }

  function renderBanner() {
    const banner = $("orinBanner");
    const msgs = [];
    if (status && !status.enabled) msgs.push("Sorin is switched off. " + (status.role === "owner" ? "Turn it on in Sorin settings." : "The owner can turn it on."));
    else if (status && !status.connected) msgs.push(`Sorin isn't connected yet — the owner needs to add the ${status.keyName || "API key"} setting on the server (Vercel → Settings → Environment Variables).`);
    if (status?.budget?.message) {
      const b = status.budget;
      msgs.push(b.message + (b.limitUsd != null ? ` (US$${b.usedUsd.toFixed(2)} of US$${b.limitUsd.toFixed(2)})` : "") + (b.exhausted ? ` Resets ${b.resetsOn}.` : ""));
    }
    banner.hidden = !msgs.length;
    banner.className = "orin-banner" + (status?.budget?.exhausted || (status && !status.enabled) ? " is-blocking" : "");
    banner.innerHTML = msgs.map((m) => `<p>${esc(m)}</p>`).join("");
  }

  function renderEmpty() {
    setReplyQuote("");
    closeReplyMenu();
    const role = status?.role === "owner" ? "owner" : "employee";
    // Opened "Ask Sorin about this customer": skip the generic chips for ones
    // about this specific conversation — no need to re-type who it's about.
    if (pageContext?.customer) {
      const who = esc(pageContext.customer);
      const chips = [`Suggest a reply to ${pageContext.customer}'s last message`, `What have we told ${pageContext.customer} so far?`, `What did we quote ${pageContext.customer}?`, `Summarise ${pageContext.customer}'s conversation`];
      $("orinThread").innerHTML = `
        <div class="orin-empty">
          <span class="orin-mark orin-mark-lg" aria-hidden="true"><svg class="icon"><use href="#i-orin"></use></svg></span>
          <h3>Hi, I'm Sorin.</h3>
          <p>Ask me about ${who}'s conversation${pageContext.customerChannel ? ` on ${esc(pageContext.customerChannel)}` : ""} — I'll read it first.</p>
          <div class="orin-suggestions">${chips.map((q) => `<button type="button" class="orin-chip" data-suggest="${esc(q)}">${esc(q)}</button>`).join("")}</div>
        </div>`;
      return;
    }
    $("orinThread").innerHTML = `
      <div class="orin-empty">
        <span class="orin-mark orin-mark-lg" aria-hidden="true"><svg class="icon"><use href="#i-orin"></use></svg></span>
        <h3>Hi, I'm Sorin.</h3>
        <p>${role === "owner"
          ? "Ask about performance, profit, cash, customers, stock or what to do next. I'll show my working and the period I looked at."
          : "Ask about repairs, customers, stock, prices or appointments. For financial analysis, the owner can switch on Admin Mode."}</p>
        <div class="orin-suggestions"><button type="button" class="orin-chip" data-briefing-open>Today's briefing</button>${partsPdfAvailable() ? `<button type="button" class="orin-chip" data-parts-pdf>Record a parts shipment from a PDF</button>` : ""}</div>
        <div class="orin-live" id="orinLive" hidden></div>
        <div class="orin-suggestions" id="orinStaticChips">${suggestionsFor(role).map((q) => `<button type="button" class="orin-chip" data-suggest="${esc(q)}">${esc(q)}</button>`).join("")}</div>
      </div>`;
    // About one repair: keep to that repair. Otherwise, add what needs doing now.
    if (!pageContext?.repairId) loadLiveSuggestions(role);
  }

  // "Needs attention": suggestions from live records (no AI call — the server
  // counts them). Owner and staff get different ones. The page / time-of-day
  // questions stay underneath, trimmed so there are never more than six chips.
  let liveRequest = 0;
  // Owner: check the linked Gmail for supplier orders now and then (the server
  // skips it if it checked in the last 10 minutes, or Gmail isn't linked). New
  // orders show up in "Needs your attention".
  let lastSupplierScan = 0;
  function scanSupplierMail(role) {
    if (role !== "owner" || Date.now() - lastSupplierScan < 10 * 60 * 1000) return;
    lastSupplierScan = Date.now();
    post({ action: "supplierScan" }).then((r) => { if (r.newOrders > 0) loadLiveSuggestions(role); }).catch(() => {});
  }

  async function loadLiveSuggestions(role) {
    const mine = ++liveRequest;
    let list = [];
    try { list = (await post({ action: "suggestions" })).suggestions || []; } catch (_) { return; }
    scanSupplierMail(role);
    const box = $("orinLive");
    if (mine !== liveRequest || !box || !list.length || (status?.role === "owner" ? "owner" : "employee") !== role) return;
    box.innerHTML = `<p class="orin-live-title">${role === "owner" ? "Needs your attention" : "Needs doing"}</p>
      <div class="orin-suggestions">${list.map((s) => `<button type="button" class="orin-chip orin-chip-live" data-suggest="${esc(s.question)}" title="${esc(s.question)}"><span class="orin-live-dot" aria-hidden="true"></span>${esc(s.text)}</button>`).join("")}</div>`;
    box.hidden = false;
    const chips = [...($("orinStaticChips")?.children || [])];
    chips.slice(Math.max(2, 6 - list.length)).forEach((c) => c.remove());
  }

  // Scrolls the chat so `el` is visible: all of it when it fits (its bottom
  // just above the composer), otherwise from its top. Only the chat scrolls.
  function revealInThread(el, until = el) {
    const thread = $("orinThread");
    if (!thread || !el) return;
    requestAnimationFrame(() => {
      const t = thread.getBoundingClientRect();
      const a = el.getBoundingClientRect();
      const b = (until || el).getBoundingClientRect();
      const r = { top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom), height: Math.max(a.bottom, b.bottom) - Math.min(a.top, b.top) };
      const showTop = thread.scrollTop + (r.top - t.top) - 12;
      const showBottom = thread.scrollTop + (r.bottom - t.bottom) + 16;
      const target = r.height + 28 <= t.height ? Math.max(thread.scrollTop, showBottom) : showTop;
      thread.scrollTo({ top: Math.max(0, Math.min(target, showTop)), behavior: "smooth" });
      el.classList.add("orin-attention");
      setTimeout(() => el.classList.remove("orin-attention"), 1600);
    });
  }

  function addMessage(role, html, extraClass = "") {
    const thread = $("orinThread");
    thread.querySelector(".orin-empty")?.remove();
    const el = document.createElement("div");
    el.className = `orin-msg orin-msg-${role} ${extraClass}`.trim();
    el.innerHTML = html;
    thread.appendChild(el);
    thread.scrollTop = thread.scrollHeight;
    return el;
  }

  // The person's own message: text, any quoted excerpt, and an Edit button
  // (stops Sorin if it's still answering, then edit and send again).
  function addUserMessage(text, { quote = "", mentions = null, id = "" } = {}) {
    const el = addMessage("user", `${quote ? replyQuoteHtml(quote) : ""}<p class="orin-user-text">${esc(text).replace(/\n/g, "<br>")}</p>
      <div class="orin-user-foot"><button type="button" class="orin-user-edit" data-edit-msg title="Edit and send again" aria-label="Edit this message"><svg class="icon" aria-hidden="true"><use href="#i-pencil"></use></svg></button></div>`);
    el.dataset.raw = text;
    if (quote) el.dataset.quote = quote;
    if (mentions?.length) el.dataset.mentions = JSON.stringify(mentions);
    if (id) el.dataset.msgId = id;
    return el;
  }

  // A quoted excerpt. Clicking it scrolls back to the Sorin answer it came from.
  function replyQuoteHtml(text) {
    return `<blockquote class="orin-reply-quote" role="button" tabindex="0" title="Show where this came from">${esc(text)}</blockquote>`;
  }

  // Finds `quote` in a Sorin answer: the nearest one above `fromEl` (the message that
  // quoted it), else the latest in the chat. Whitespace is ignored when matching, since
  // a selection's line breaks don't always match the page's. Returns { msg, range }.
  function findQuoteSource(fromEl, quote) {
    const want = String(quote || "").replace(/…$/, "").replace(/\s+/g, "");
    if (!want) return null;
    const answers = [...$("orinThread").querySelectorAll(".orin-msg-assistant")];
    const above = fromEl ? answers.filter((a) => a.compareDocumentPosition(fromEl) & Node.DOCUMENT_POSITION_FOLLOWING) : answers;
    const order = [...above.reverse(), ...answers.filter((a) => !above.includes(a)).reverse()];
    for (const msg of order) {
      const body = msg.querySelector(".orin-body") || msg;
      const chars = [];
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        for (let i = 0; i < node.data.length; i++) if (!/\s/.test(node.data[i])) chars.push([node, i]);
      const at = chars.map((c) => c[0].data[c[1]]).join("").indexOf(want);
      if (at < 0) continue;
      const range = document.createRange();
      const [startNode, startOffset] = chars[at];
      const [endNode, endOffset] = chars[at + want.length - 1];
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset + 1);
      return { msg, range };
    }
    return null;
  }

  let quoteFlashTimer;
  function showQuoteSource(fromEl, quote = fromEl?.dataset.quote) {
    const found = findQuoteSource(fromEl, quote);
    if (!found) { window.RPC_TOAST?.("That part of Sorin's answer isn't in this chat any more."); return; }
    const thread = $("orinThread");
    const t = thread.getBoundingClientRect();
    const r = found.range.getBoundingClientRect();
    thread.scrollTo({ top: Math.max(0, thread.scrollTop + (r.top - t.top) - (t.height - Math.min(r.height, t.height)) / 3), behavior: "smooth" });
    clearTimeout(quoteFlashTimer);
    if (window.CSS?.highlights && window.Highlight) CSS.highlights.set("orin-quote-source", new Highlight(found.range));
    found.msg.classList.remove("orin-attention");
    void found.msg.offsetWidth; // restart the pulse if it's already showing
    found.msg.classList.add("orin-attention");
    quoteFlashTimer = setTimeout(() => {
      CSS.highlights?.delete("orin-quote-source");
      found.msg.classList.remove("orin-attention");
    }, 2600);
  }

  function setReplyQuote(text) {
    replyQuote = text;
    const preview = $("orinReplyPreview");
    preview.hidden = !text;
    preview.innerHTML = text ? `<div><strong>Replying to Sorin</strong>${replyQuoteHtml(text)}</div><button type="button" class="modal-close" data-orin-clear-reply aria-label="Remove reply selection">×</button>` : "";
  }

  function closeReplyMenu() { $("orinReplyMenu")?.remove(); menuText = ""; }

  // The selected Sorin text, if the selection sits inside one answer.
  function selectedAnswerText() {
    const selection = window.getSelection();
    const text = selection?.toString().trim();
    if (!text || !selection.rangeCount) return null;
    const node = selection.anchorNode;
    const answer = (node?.nodeType === 1 ? node : node?.parentElement)?.closest?.(".orin-msg-assistant .orin-body");
    if (!answer || !$("orinThread")?.contains(answer) || !answer.contains(selection.focusNode)) return null;
    return { selection, text };
  }

  // Copy / Reply show up on their own once some of Sorin's answer is selected (after the
  // mouse is let go or the selection handles stop moving), just under the selection.
  let pointerHeld = false;
  let selectionTimer;
  let menuText = "";
  function checkSelection() {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      if (pointerHeld) return;
      const picked = selectedAnswerText();
      if (!picked) { if ($("orinReplyMenu")) closeReplyMenu(); return; }
      if ($("orinReplyMenu") && menuText === picked.text) return;
      openReplyMenu(null, picked);
    }, 220);
  }
  document.addEventListener("pointerdown", () => { pointerHeld = true; }, true);
  document.addEventListener("pointerup", () => { pointerHeld = false; checkSelection(); }, true);
  document.addEventListener("pointercancel", () => { pointerHeld = false; checkSelection(); }, true);
  document.addEventListener("selectionchange", checkSelection);

  function openReplyMenu(e, picked = selectedAnswerText()) {
    closeReplyMenu();
    if (!picked) return;
    if (e && !e.target.closest(".orin-msg-assistant .orin-body")) return;
    const { selection, text } = picked;
    if (e) e.preventDefault();
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    menuText = text;
    const menu = document.createElement("div");
    menu.id = "orinReplyMenu";
    menu.className = "orin-reply-menu";
    menu.setAttribute("role", "group");
    menu.setAttribute("aria-label", "Selected Sorin text");
    menu.innerHTML = `<button type="button">Copy</button><button type="button">Reply</button>`;
    document.body.appendChild(menu);
    // Keep the selection when a menu button is pressed.
    menu.addEventListener("mousedown", (event) => event.preventDefault());
    if (e && e.clientX) {
      menu.style.left = Math.max(8, Math.min(e.clientX, innerWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top = Math.max(8, Math.min(e.clientY, innerHeight - menu.offsetHeight - 8)) + "px";
    } else {
      // Centred under the selection (a phone's own Copy bubble sits above it), or above
      // it when there's no room below.
      const below = rect.bottom + 8;
      const top = below + menu.offsetHeight + 8 <= innerHeight ? below : rect.top - menu.offsetHeight - 8;
      menu.style.left = Math.max(8, Math.min(rect.left + rect.width / 2 - menu.offsetWidth / 2, innerWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top = Math.max(8, Math.min(top, innerHeight - menu.offsetHeight - 8)) + "px";
    }
    const [copy, reply] = menu.querySelectorAll("button");
    copy.onclick = async () => {
      closeReplyMenu();
      try { await navigator.clipboard.writeText(text); window.RPC_TOAST?.("Copied."); }
      catch (_) { window.RPC_TOAST?.("Couldn't copy the selection."); }
    };
    reply.onclick = () => {
      closeReplyMenu();
      setReplyQuote(text.length > 2000 ? text.slice(0, 1999) + "…" : text);
      selection.removeAllRanges();
      $("orinInput").focus();
    };
    menu.onkeydown = (event) => {
      if (event.key === "Escape") { event.preventDefault(); closeReplyMenu(); $("orinInput").focus(); }
      else if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)) { event.preventDefault(); (document.activeElement === copy ? reply : copy).focus(); }
    };
    menu.onfocusout = (event) => { if (!menu.contains(event.relatedTarget)) closeReplyMenu(); };
    // Right-click or the menu key moves focus into it; when it opens on its own the
    // selection keeps focus, and Esc still closes it.
    if (e) copy.focus({ preventScroll: true });
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("orinReplyMenu") && !$("orinReplyMenu").contains(e.target)) closeReplyMenu(); });
  document.addEventListener("pointerdown", (e) => { if (!e.target.closest?.("#orinReplyMenu")) closeReplyMenu(); });

  // Under an answer: just the model's name (hover for why it was chosen). Cost and
  // timing aren't shown; the server still logs timing.
  function footerHtml({ model, tier, reason, busyFallback }) {
    const name = modelName(model);
    return `<div class="orin-msg-foot">
      <span class="orin-model orin-model-${esc(tier || "")}" title="${esc(reason || "")}">${esc(name)}${busyFallback ? ` · <span class="orin-model-busy">${esc(busyFallback)} busy</span>` : ""}</span>
      <button type="button" class="orin-copy" data-copy>Copy</button>
      ${synth ? `<button type="button" class="orin-copy" data-speak>Listen</button>` : ""}
      ${(status?.canSaveNote ?? status?.allowNotes) !== false ? `<button type="button" class="orin-copy" data-save-note>Save as note</button>` : ""}
    </div>`;
  }

  function friendlyContext() {
    if (!pageContext) return "";
    if (pageContext.repairId) return `About repair #${pageContext.repairId}`;
    if (pageContext.customer) return `About ${pageContext.customer}${pageContext.customerChannel ? "'s " + pageContext.customerChannel + " conversation" : ""}`;
    const names = { intake: "Repairs", agenda: "Agenda", reminders: "Reminders", intel: "Customer Intelligence", account: "Accounting", inventory: "Inventory", leads: "Leads", supplierContacts: "Supplier Contact List", partsOrders: "Parts orders", targets: "Targets", dashboard: "Dashboard", pendingExpenses: "Pending expenses", invoices: "Invoices", appointments: "Appointments" };
    return names[pageContext.view] ? `From ${names[pageContext.view]}` : "";
  }
  function renderContext() {
    const label = friendlyContext();
    const el = $("orinContext");
    el.hidden = !label;
    el.innerHTML = label ? `<span>${esc(label)}</span><button type="button" aria-label="Clear context" id="orinClearContext">×</button>` : "";
    if (label) $("orinClearContext").onclick = () => { pageContext = null; renderContext(); };
  }

  // ---- @-mentions: point Sorin at a record or a repair status ----------------------
  // Typing "@" (at the start or after a space) searches customers (from repairs
  // and invoices), repairs and invoices; picking one puts "@Name" / "@#ID" /
  // "@INV-000123" in the text and a chip above the box.
  // The chips go with the next question (page.mentions) and the server hands
  // Sorin those records, so it knows exactly who or what is meant.
  let mentions = [];
  let mentionResults = [];
  let mentionActive = 0;
  let mentionSeq = 0;
  let mentionTimer = null;
  // statusPicker: a picker with its own search box is open — the "/" repair-status
  // picker (pickerKind "status") or the saved-shortcut picker ("quick"). Typing "/" lists
  // shortcuts inline, like "@" (pickerKind "hash").
  let statusPicker = false;
  let pickerKind = "";
  let quickCaret = null; // where in the chat box the chosen shortcut goes
  let repairStatuses = null;
  // Outside a text box: "/" (repair statuses are found by typing them after "@").
  const isQuickReplyKey = (e) => e.key === "/" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing;
  // Questions asked in this chat, newest last — ↑ in an empty box brings the last one back to edit.
  let askedHistory = [];
  let recallIndex = 0;
  // A repair is shown by its customer's name (what people say), with the repair
// number only as a fallback; the pick itself still carries the exact repair id.
  // What a picked reference shows as ("@Reminders", "@Anita Singh", "@INV-000256" …).
  const mentionLabel = (m) => (m.type === "repair" ? m.label || "#" + m.id
    : m.type === "invoice" ? m.number
    : m.type === "repairStatus" ? m.status
    : m.type === "page" || m.type === "lead" ? m.name
    : m.type === "reminder" || m.type === "partsOrder" ? m.label || m.title || m.part
    : m.type === "appointment" ? m.label || m.client
    : m.name || m.phone);
  const MENTION_ICONS = { page: "i-dashboard", customer: "i-user", repair: "i-device", invoice: "i-invoice", lead: "i-user-plus", reminder: "i-clock", appointment: "i-calendar", partsOrder: "i-receipt", repairStatus: "i-filter", quickReply: "i-chat" };
  const MENTION_HEADS = { page: "Pages", customer: "Customers", repair: "Repairs", invoice: "Invoices", lead: "Leads", reminder: "Reminders", appointment: "Appointments", partsOrder: "Parts orders", repairStatus: "Repair statuses", quickReply: "Saved shortcuts" };
  const shortDate = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString([], { day: "numeric", month: "short", ...(String(iso).length > 10 ? { hour: "numeric", minute: "2-digit" } : {}) }); };
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const tt = (n) => "TT$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const mentionInput = () => $(statusPicker ? "orinStatusQuery" : "orinInput");
  function mentionQuery() {
    const el = $("orinInput");
    if (el.selectionStart !== el.selectionEnd) return null;
    const before = el.value.slice(0, el.selectionStart);
    const match = before.match(/(?:^|\s)@([^@\n]{0,40})$/);
    if (!match || match[1].split(/\s+/).length > 6) return null;
    return { query: match[1], start: el.selectionStart - match[1].length - 1 };
  }
  function closeMentionMenu() {
    clearTimeout(mentionTimer);
    mentionSeq++;
    mentionResults = [];
    const menu = $("orinMentionMenu");
    if (!menu) return;
    mentionInput().removeAttribute("aria-activedescendant");
    statusPicker = false;
    pickerKind = "";
    menu.hidden = true;
    $("orinMentionList").innerHTML = "";
    $("orinStatusFilter").hidden = true;
    $("orinStatusQuery").setAttribute("aria-expanded", "false");
  }
  async function openStatusPicker() {
    closeMentionMenu();
    statusPicker = true;
    pickerKind = "status";
    setPickerSearch("Search repair statuses…");
    $("orinStatusFilter").hidden = false;
    $("orinStatusQuery").setAttribute("aria-expanded", "true");
    $("orinStatusQuery").value = "";
    if (repairStatuses) filterRepairStatuses();
    else renderMentionMenu("", "Loading repair statuses…");
    $("orinStatusQuery").focus();
    if (repairStatuses) return;
    const seq = ++mentionSeq;
    try {
      const { statuses } = await post({ action: "mentionSearch", scope: "repairStatus" });
      if (!Array.isArray(statuses)) throw new Error("Missing statuses");
      if (seq !== mentionSeq) return;
      repairStatuses = statuses;
      filterRepairStatuses();
    } catch (_) {
      if (seq === mentionSeq) renderMentionMenu("", "Couldn't load repair statuses. Reopen to try again.");
    }
  }
  function setPickerSearch(label) {
    const q = $("orinStatusQuery");
    q.placeholder = label;
    q.setAttribute("aria-label", label.replace(/…$/, ""));
  }
  function filterPicker() { if (pickerKind === "quick") filterQuickReplies(); else filterRepairStatuses(); }
  // ---- Saved shortcuts ("/") — like WhatsApp quick replies ------------------------
  // The owner keeps them in Sorin settings → Shortcuts; the list comes with status.
  const quickReplies = () => (Array.isArray(status?.quickReplies) ? status.quickReplies : []);
  function openQuickPicker() {
    const el = $("orinInput");
    if (!el) return;
    quickCaret = { start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length };
    closeMentionMenu();
    statusPicker = true;
    pickerKind = "quick";
    setPickerSearch("Search saved shortcuts…");
    $("orinStatusFilter").hidden = false;
    $("orinStatusQuery").setAttribute("aria-expanded", "true");
    $("orinStatusQuery").value = "";
    if (!status && !statusLoading) refreshStatus();
    filterQuickReplies();
    $("orinStatusQuery").focus();
  }
  function filterQuickReplies() {
    const query = $("orinStatusQuery").value.trim();
    mentionActive = 0;
    if (!status) {
      mentionResults = [];
      renderMentionMenu(query, statusLoading ? "Loading saved shortcuts…" : "Couldn't load saved shortcuts. Reopen to try again.");
      return;
    }
    const all = quickReplies();
    mentionResults = matchQuickReplies(query);
    const none = canCreateQuickReply() ? "No saved shortcuts yet." : "No saved shortcuts yet — the owner can add them in Sorin settings → Shortcuts.";
    renderMentionMenu(query, all.length ? "" : none);
    // Nothing found: offer to create it, like the Prices tab's "Add device" when a search finds no model.
    if (!mentionResults.length) {
      $("orinMentionList").insertAdjacentHTML("beforeend", canCreateQuickReply()
        ? `<div class="orin-qr-create-row"><button type="button" class="primary-btn orin-qr-create-btn" data-qr-create-open><svg class="icon" aria-hidden="true"><use href="#i-plus"></use></svg>Create shortcut${query ? ` “${esc(query.slice(0, 40))}”` : ""}</button></div>`
        : (all.length ? `<p class="orin-mention-empty">Only the owner can create shortcuts.</p>` : ""));
    }
  }
  // ---- Create a shortcut from the picker (owner only; saved with Sorin's settings) ----
  const canCreateQuickReply = () => status?.role === "owner";
  function openQuickReplyCreate() {
    if (!canCreateQuickReply()) return;
    const name = $("orinStatusQuery").value.trim().replace(/^[/@]+/, "").slice(0, 40);
    $("orinMentionList").innerHTML = `<div class="orin-qr-create" data-qr-create>
        <p class="orin-mention-head">New shortcut</p>
        <label class="field-label" for="orinQrNewName">Name</label>
        <input id="orinQrNewName" class="text-input" maxlength="40" autocomplete="off" placeholder="e.g. expense" />
        <label class="field-label" for="orinQrNewText">Text it puts in the chat box</label>
        <textarea id="orinQrNewText" class="text-input" rows="3" maxlength="2000" placeholder="e.g. Record an expense of TT$ for "></textarea>
        <p class="field-error" id="orinQrNewError" hidden></p>
        <div class="orin-qr-create-actions">
          <button type="button" class="ghost-btn" data-qr-new-cancel>Cancel</button>
          <button type="button" class="primary-btn" data-qr-new-save>Save and use</button>
        </div>
      </div>`;
    $("orinMentionMenu").hidden = false;
    $("orinQrNewName").value = name;
    const keys = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); $("orinStatusQuery").focus(); filterQuickReplies(); }
      else if (e.key === "Enter" && !e.shiftKey && !e.isComposing && (e.target.id === "orinQrNewText" || e.target.id === "orinQrNewName")) {
        e.preventDefault();
        if (e.target.id === "orinQrNewName") $("orinQrNewText").focus(); else saveNewQuickReply();
      }
    };
    $("orinQrNewName").addEventListener("keydown", keys);
    $("orinQrNewText").addEventListener("keydown", keys);
    $(name ? "orinQrNewText" : "orinQrNewName").focus();
  }
  async function saveNewQuickReply() {
    const nameEl = $("orinQrNewName");
    const textEl = $("orinQrNewText");
    const errEl = $("orinQrNewError");
    if (!nameEl || !textEl) return;
    const name = nameEl.value.trim().replace(/^[/@]+/, "");
    const text = textEl.value.trim();
    const fail = (message, el) => { errEl.textContent = message; errEl.hidden = false; el?.focus(); };
    if (!name) return fail("Give the shortcut a name.", nameEl);
    if (!text) return fail("Add the text it should put in the chat box.", textEl);
    const existing = quickReplies();
    if (existing.some((r) => r.name.toLowerCase() === name.toLowerCase())) return fail(`There's already a shortcut called “${name}”.`, nameEl);
    if (existing.length >= 50) return fail("You already have 50 shortcuts — remove one in Sorin settings → Shortcuts first.");
    const saveBtn = $("orinMentionList").querySelector("[data-qr-new-save]");
    saveBtn.disabled = true;
    errEl.hidden = true;
    try {
      const out = await post({ action: "saveSettings", settings: { quickReplies: [...existing, { name, text }] } });
      if (status) status.quickReplies = out.settings?.quickReplies || [...existing, { name, text }];
      window.RPC_TOAST?.(`Shortcut “${name}” saved.`, { tone: "success" });
      pickQuickReply({ type: "quickReply", name, text });
    } catch (err) {
      saveBtn.disabled = false;
      fail("Couldn't save the shortcut: " + err.message);
    }
  }
  // Saved shortcuts matching what was typed: name matches first, then ones that only match in the text.
  function matchQuickReplies(query) {
    const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    const all = quickReplies();
    const hit = (r, field) => words.every((w) => r[field].toLowerCase().includes(w));
    const builtIn = partsPdfAvailable() && words.every((w) => `${PARTS_PDF_SHORTCUT.name} ${PARTS_PDF_SHORTCUT.text}`.toLowerCase().includes(w)) ? [PARTS_PDF_SHORTCUT] : [];
    return [...builtIn, ...[...all.filter((r) => hit(r, "name")), ...all.filter((r) => !hit(r, "name") && hit(r, "text"))]
      .map((r) => ({ type: "quickReply", name: r.name, text: r.text }))];
  }
  // "/" at the start of a word in the chat box lists saved shortcuts, like "@" lists references.
  // "#…" is replaced by the shortcut picked. Nothing matching (a repair number like "#123")
  // keeps the list closed, so "/" still types normally (URLs and "and/or" are mid-word anyway).
  function hashQuery() {
    const el = $("orinInput");
    if (!el || el.selectionStart !== el.selectionEnd) return null;
    const before = el.value.slice(0, el.selectionStart);
    const m = before.match(/(?:^|\s)\/((?:[^\/\s][^\/\n]{0,39})?)$/);
    if (!m || m[1].split(/\s+/).length > 4) return null;
    return { query: m[1], start: el.selectionStart - m[1].length - 1, end: el.selectionStart };
  }
  function showHashShortcuts(h) {
    const results = status ? matchQuickReplies(h.query.trim()) : [];
    if (!results.length) { closeMentionMenu(); return; }
    clearTimeout(mentionTimer);
    mentionSeq++;
    statusPicker = false;
    pickerKind = "hash";
    $("orinStatusFilter").hidden = true;
    quickCaret = { start: h.start, end: h.end };
    mentionResults = results;
    mentionActive = 0;
    renderMentionMenu(h.query);
  }
  function pickQuickReply(m) {
    const el = $("orinInput");
    const at = quickCaret || { start: el.value.length, end: el.value.length };
    const start = Math.min(at.start, el.value.length);
    const end = Math.min(Math.max(at.end, start), el.value.length);
    if (m.builtIn === "partsPdf") {
      // Takes the typed "/…" out and asks for the PDF; it's read as soon as it's picked.
      el.setRangeText("", start, end, "end");
      quickCaret = null;
      closeMentionMenu();
      autosize();
      openPartsPdfPicker({ auto: true });
      return;
    }
    // A space between it and the word before, so it never runs into what's already typed.
    const gap = start > 0 && !/\s/.test(el.value[start - 1]) ? " " : "";
    el.setRangeText(gap + m.text, start, end, "end");
    quickCaret = null;
    closeMentionMenu();
    autosize();
    el.focus();
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function filterRepairStatuses() {
    if (!repairStatuses) return;
    const query = $("orinStatusQuery").value.trim();
    const words = query.toLowerCase().split(/\s+/);
    mentionResults = repairStatuses.filter((m) => words.every((word) => m.status.toLowerCase().includes(word)));
    mentionActive = 0;
    renderMentionMenu(query);
  }
  function updateMentionMenu() {
    const q = mentionQuery()?.query.trim();
    if (q == null) {
      const h = hashQuery();
      if (h) { showHashShortcuts(h); return; }
      closeMentionMenu();
      return;
    }
    clearTimeout(mentionTimer);
    const seq = ++mentionSeq;
    mentionTimer = setTimeout(async () => {
      let data;
      try { data = await post({ action: "mentionSearch", query: q }); } catch (_) { return; }
      if (seq !== mentionSeq) return; // something newer was typed
      mentionResults = [...(data.pages || []), ...(data.customers || []), ...(data.repairs || []), ...(data.invoices || []),
        ...(data.leads || []), ...(data.reminders || []), ...(data.appointments || []), ...(data.partsOrders || []), ...(data.statuses || [])];
      mentionActive = 0;
      renderMentionMenu(q);
    }, q ? 150 : 0);
  }
  function renderMentionMenu(query, message) {
    const menu = $("orinMentionMenu");
    const list = $("orinMentionList");
    if (!mentionResults.length) {
      const emptyMessage = query ? `No ${pickerKind === "quick" ? "saved shortcut" : statusPicker ? "repair status" : "reference"} matches “${query}”.` : "No references found.";
      list.innerHTML = `<p class="orin-mention-empty" role="status">${esc(message || emptyMessage)}</p>`;
      menu.hidden = false;
      mentionInput().removeAttribute("aria-activedescendant");
      return;
    }
    let lastType = "";
    list.innerHTML = mentionResults.map((m, i) => {
      const head = m.type !== lastType ? `<p class="orin-mention-head" role="presentation">${MENTION_HEADS[m.type] || ""}</p>` : "";
      lastType = m.type;
      const title = m.type === "customer" ? esc(m.name || m.phone)
        : m.type === "invoice" ? `${esc(m.number)} · ${esc(m.customer || "No name")}`
        : m.type === "repairStatus" ? esc(m.status)
        : m.type === "quickReply" ? esc(m.name)
        : m.type === "page" ? esc(m.name)
        : m.type === "lead" ? esc(m.name || "No name")
        : m.type === "reminder" ? esc(m.title)
        : m.type === "appointment" ? esc(m.client || "No name")
        : m.type === "partsOrder" ? `${esc(m.quantity)} × ${esc(m.part)}`
        : `#${esc(m.id)} · ${esc(m.customer || "No name")}`;
      const sub = m.type === "customer"
        ? [m.phone, m.repairs ? plural(m.repairs, "repair") : "", m.invoices ? plural(m.invoices, "invoice") : "", m.lastDevice].filter(Boolean).map(esc).join(" · ")
        : m.type === "invoice"
          ? [m.date, tt(m.total), m.balanceDue > 0.004 ? `${tt(m.balanceDue)} due` : "Paid"].filter(Boolean).map(esc).join(" · ")
          : m.type === "repair" ? [m.device, m.status].filter(Boolean).map(esc).join(" · ")
          : m.type === "quickReply" ? esc(m.text.length > 90 ? m.text.slice(0, 90).trimEnd() + "…" : m.text)
          : m.type === "page" ? esc(m.about ? "Page · " + m.about : "Page")
          : m.type === "lead" ? [m.device, m.status, m.followUp ? "follow up " + shortDate(m.followUp) : ""].filter(Boolean).map(esc).join(" · ")
          : m.type === "reminder" ? [m.done ? "Done" : m.due ? "Due " + shortDate(m.due) : "", m.assignee].filter(Boolean).map(esc).join(" · ")
          : m.type === "appointment" ? [shortDate(m.date), m.time, m.device, m.status].filter(Boolean).map(esc).join(" · ")
          : m.type === "partsOrder" ? [m.vendor, m.status, m.customer ? "for " + m.customer : ""].filter(Boolean).map(esc).join(" · ") : "";
      return `${head}<button type="button" class="orin-mention-opt" role="option" tabindex="-1" id="orinMentionOpt${i}" data-mention="${i}" aria-selected="${i === mentionActive}">
        <svg class="icon" aria-hidden="true"><use href="#${MENTION_ICONS[m.type] || "i-user"}"></use></svg>
        <span><strong>${title}</strong>${sub ? `<small>${sub}</small>` : ""}</span></button>`;
    }).join("");
    menu.hidden = false;
    menu.scrollTop = 0;
    mentionInput().setAttribute("aria-activedescendant", "orinMentionOpt" + mentionActive);
  }
  function mentionKeydown(e) {
    const menu = $("orinMentionMenu");
    if (!menu || menu.hidden) return false;
    if (e.isComposing) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      const restore = statusPicker;
      closeMentionMenu();
      if (restore) $("orinInput").focus();
      return true;
    }
    if (!mentionResults.length) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      mentionActive = (mentionActive + (e.key === "ArrowDown" ? 1 : -1) + mentionResults.length) % mentionResults.length;
      menu.querySelectorAll("[data-mention]").forEach((b) => b.setAttribute("aria-selected", String(Number(b.dataset.mention) === mentionActive)));
      $("orinMentionOpt" + mentionActive)?.scrollIntoView({ block: "nearest" });
      mentionInput().setAttribute("aria-activedescendant", "orinMentionOpt" + mentionActive);
      return true;
    }
    if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) { e.preventDefault(); pickMention(mentionActive); return true; }
    return false;
  }
  function recallKeydown(e) {
    if ((e.key !== "ArrowUp" && e.key !== "ArrowDown") || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || !askedHistory.length) return false;
    const input = $("orinInput");
    const recalled = recallIndex < askedHistory.length && input.value === askedHistory[recallIndex];
    if (e.key === "ArrowUp") {
      if (input.value && !recalled) return false;
      recallIndex = recalled ? Math.max(0, recallIndex - 1) : askedHistory.length - 1;
    } else {
      if (!recalled) return false;
      recallIndex = Math.min(askedHistory.length, recallIndex + 1);
    }
    e.preventDefault();
    input.value = askedHistory[recallIndex] ?? "";
    input.setSelectionRange(input.value.length, input.value.length);
    autosize();
    return true;
  }
  function pickMention(index) {
    const m = mentionResults[index];
    if (m?.type === "quickReply") { pickQuickReply(m); return; }
    const q = mentionQuery();
    if (!m || (!statusPicker && !q)) { closeMentionMenu(); return; }
    const pick = m.type === "repair" ? { type: "repair", id: m.id, label: String(m.customer || "").trim(), hint: [m.device, "#" + m.id].filter(Boolean).join(" · ") }
      : m.type === "invoice" ? { type: "invoice", number: m.number, hint: [m.customer, m.date].filter(Boolean).join(" · ") }
      : m.type === "repairStatus" ? { type: "repairStatus", status: m.status, hint: "Repair status" }
      : m.type === "page" ? { type: "page", key: m.key, name: m.name, hint: "Page" }
      : m.type === "lead" ? { type: "lead", id: m.id, name: m.name, hint: ["Lead", m.device].filter(Boolean).join(" · ") }
      : m.type === "reminder" ? { type: "reminder", id: m.id, label: m.title, hint: "Reminder" }
      : m.type === "appointment" ? { type: "appointment", id: m.id, label: m.client, hint: ["Appointment", m.date, m.time].filter(Boolean).join(" · ") }
      : m.type === "partsOrder" ? { type: "partsOrder", id: m.id, label: m.part, hint: ["Parts order", m.vendor].filter(Boolean).join(" · ") }
      : { type: "customer", name: m.name, phone: m.phone, hint: m.phone || "" };
    const el = $("orinInput");
    const same = (x) => x.type === pick.type && (pick.id != null ? x.id === pick.id : pick.key != null ? x.key === pick.key : mentionLabel(x) === mentionLabel(pick));
    const alreadyPicked = mentions.some(same);
    if (alreadyPicked || mentions.length < 6) {
      if (!statusPicker) el.setRangeText("@" + mentionLabel(pick) + " ", q.start, el.selectionStart, "end");
      if (!alreadyPicked) mentions.push(pick);
    } else window.RPC_TOAST?.("You can add up to six references per message.");
    closeMentionMenu();
    renderMentions();
    autosize();
    el.focus();
  }
  function renderMentions() {
    const box = $("orinMentions");
    if (!box) return;
    box.hidden = !mentions.length;
    box.innerHTML = mentions.map((m, i) => `<span class="orin-mention-chip" title="${esc(m.hint || "")}">
      <svg class="icon" aria-hidden="true"><use href="#${MENTION_ICONS[m.type] || "i-user"}"></use></svg>@${esc(mentionLabel(m))}
      <button type="button" data-unmention="${i}" aria-label="Remove ${esc(mentionLabel(m))}">×</button></span>`).join("");
  }
  // The picks for this question; cleared once it's sent.
  function takeMentions() {
    const picked = mentions.map(({ hint, label, ...m }) => m);
    mentions = [];
    renderMentions();
    closeMentionMenu();
    return picked.length ? picked : undefined;
  }

  // ---- Asking -------------------------------------------------------------------
  // opts.voiceMode: asked in voice mode — the answer is kept short and voice
  // mode reads it itself. Resolves to { raw, error }.
  async function send(textArg, opts = {}) {
    const input = $("orinInput");
    if (dictation) { stopDictation(true); }
    if (attachedPdf && !opts.voiceMode && !opts.edit && textArg == null) return sendPartsPdf(attachedPdf, input.value.trim());
    const question = String(textArg ?? input.value).trim();
    const spoken = !!opts.voiceMode;
    unlockSpeech();
    if (!question || busy) return { raw: "", error: busy ? "Sorin is still answering." : "" };
    const think = $("orinThinkHarder");
    renderThinkControl();
    const thinkHarder = !spoken && !think.disabled && think.checked;
    if (!spoken) {
      think.checked = false;
      stopSpeaking();
    }
    // An edit keeps the original message's quote and references; the composer's stay put.
    const editing = opts.edit === true;
    const mentioned = editing ? (opts.mentions?.length ? opts.mentions : undefined) : takeMentions();
    const quote = editing ? opts.quote || "" : replyQuote;
    if (!editing) setReplyQuote("");
    askedHistory.push(question);
    recallIndex = askedHistory.length;
    if (textArg == null) { input.value = ""; autosize(); window.RPC_DRAFTS?.clearInput("orinInput"); }
    const userEl = addUserMessage(question, { quote, mentions: mentioned });
    const answerEl = addMessage("assistant", `<div class="orin-body"></div><p class="orin-working"><span class="orin-dots"><i></i><i></i><i></i></span><span class="orin-working-text">Thinking…</span></p>`, "is-streaming");
    const body = answerEl.querySelector(".orin-body");
    const working = answerEl.querySelector(".orin-working-text");
    let raw = "";
    let meta = {};
    const drafts = [];
    const undos = [];
    const toolsRun = new Set();
    busy = new AbortController();
    let finishAnswer;
    answering = new Promise((resolve) => { finishAnswer = resolve; });
    $("orinSend").hidden = true;
    $("orinStop").hidden = false;
    let renderQueued = false;
    const paint = () => {
      renderQueued = false;
      body.innerHTML = renderMarkdown(splitNext(raw).body);
      const thread = $("orinThread");
      if (thread.scrollHeight - thread.scrollTop - thread.clientHeight < 140) thread.scrollTop = thread.scrollHeight;
    };
    try {
      const res = await fetch(ORIN_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ pin: credential(), ownerPin: ownerPin() || undefined, action: "ask", question, conversationId, thinkHarder, editFrom: editing ? opts.editFrom || undefined : undefined, page: spoken || mentioned || quote ? { ...(pageContext || {}), ...(spoken ? { voice: true } : {}), ...(mentioned ? { mentions: mentioned } : {}), ...(quote ? { replyQuote: quote } : {}) } : pageContext }),
        signal: busy.signal,
      });
      const type = res.headers.get("content-type") || "";
      if (!type.includes("text/event-stream")) {
        const data = await res.json().catch(() => ({}));
        if (data.ownerPinRejected) setOwnerPin("");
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
          if (event.type === "meta") {
            if (event.userMessageId) userEl.dataset.msgId = event.userMessageId; meta = event; conversationId = event.conversationId; keepOwnerPin(); working.textContent = event.tier === "advanced" ? "Analysing…" : "Thinking…"; opts.onStatus?.(working.textContent); }
          else if (event.type === "text") { raw += event.delta; opts.onText?.(event.delta); if (!renderQueued) { renderQueued = true; requestAnimationFrame(paint); } }
          else if (event.type === "restart") { raw = ""; drafts.length = 0; paint(); working.textContent = "Taking a closer look…"; opts.onStatus?.(working.textContent); }
          else if (event.type === "tool") { toolsRun.add(event.name); working.textContent = (TOOL_LABELS[event.name] || "Looking things up") + "…"; opts.onStatus?.(working.textContent); }
          else if (event.type === "expenseDraft" || event.type === "changeDraft") drafts.push(event);
          else if (event.type === "undo") undos.push(event.undo);
          else if (event.type === "done") meta = { ...meta, ...event };
          else if (event.type === "error") throw Object.assign(new Error(event.message), { code: event.code });
        }
      }
      paint();
      answerEl.querySelector(".orin-working")?.remove();
      const { body: answerText, next } = splitNext(raw);
      answerEl.insertAdjacentHTML("beforeend", footerHtml(meta));
      // Only the newest answer offers next steps.
      $("orinThread").querySelectorAll(".orin-next").forEach((el) => el.remove());
      answerEl.insertAdjacentHTML("beforeend", nextChipsHtml(next, toolsRun));
      answerEl.dataset.raw = answerText;
      for (const { type, draft } of drafts) answerEl.appendChild(type === "changeDraft" ? moneyChangeCard(draft) : expenseCard(draft));
      if (undos.length) answerEl.insertAdjacentHTML("beforeend", undoRowHtml(undos));
      addSaveAll(answerEl);
      // Something needs the person (a card to save, Save all): bring it into view.
      const needsYou = answerEl.querySelector(".orin-save-all, .orin-expense-card");
      if (needsYou) revealInThread(needsYou, answerEl.querySelector(".orin-expense-card"));
      if (!spoken && speakAll && answerText.trim()) speak(answerText, answerEl.querySelector("[data-speak]"));
      if (meta.budget && status) {
        status.budget = status.role === "owner" ? meta.budget : { ...status.budget, level: meta.budget.level, message: meta.budget.message, exhausted: meta.budget.exhausted };
        if (status.role === "owner") status.advancedAvailable = meta.budget.advancedAllowed;
        renderThinkControl();
        renderBanner();
      }
      loadConversations();
      return { raw: answerText, error: "" };
    } catch (err) {
      answerEl.querySelector(".orin-working")?.remove();
      if (err.name === "AbortError") {
        paint();
        answerEl.insertAdjacentHTML("beforeend", `<p class="orin-note">Stopped.</p>`);
      } else {
        if (raw) paint();
        // Admin Mode timed out between two messages: the conversation is kept. Unlock and
        // the same message is sent again in it, so nothing is lost.
        if (err.code === "needsAdminMode" && conversationId) {
          answerEl.insertAdjacentHTML("beforeend", `<p class="orin-error">Admin Mode switched off on this device, and this conversation needs it. Turn it back on to carry on — your message will be sent again.</p><div class="orin-suggestions"><button type="button" class="orin-chip" data-admin-resume>Turn on Admin Mode and continue</button></div>`);
          answerEl.querySelector("[data-admin-resume]").onclick = async () => {
            if (!(await unlockOwner())) return;
            userEl.remove();
            answerEl.remove();
            send(question);
          };
          return { raw: "", error: err.message };
        }
        // The conversation went away (deleted, or from another mode): the next question starts a new one.
        const lost = /^Conversation not found/.test(err.message || "") && conversationId;
        if (lost) { conversationId = ""; loadConversations(); }
        answerEl.insertAdjacentHTML("beforeend", `<p class="orin-error">${lost ? "That conversation isn't available any more — ask again and Sorin will start a new one." : esc(err.message || "Sorin couldn't answer.")}</p>`);
      }
      if (/owner PIN/i.test(err.message || "")) refreshStatus();
      return { raw: "", error: err.name === "AbortError" ? "Stopped." : (err.message || "Sorin couldn't answer.") };
    } finally {
      // Even a stopped or failed answer may already have changed something.
      sorinChanged([...toolsRun]);
      answerEl.classList.remove("is-streaming");
      busy = null;
      answering = null;
      finishAnswer();
      $("orinSend").hidden = false;
      $("orinStop").hidden = true;
    }
  }

  // ---- Editing a message already sent ---------------------------------------------
  // Edit on one of the person's messages: stops Sorin if it's still answering,
  // turns the bubble into a box, and Send replaces that message — and every
  // message after it, here and in the saved conversation — with the new wording.
  let answering = null; // settles when the answer in progress has finished or stopped
  async function startEdit(msgEl) {
    if (!msgEl || msgEl.classList.contains("is-editing")) return;
    if (busy) {
      busy.abort();
      stopSpeaking();
      await answering?.catch(() => {});
    }
    $("orinThread").querySelectorAll(".orin-msg-user.is-editing").forEach(cancelEdit);
    msgEl.classList.add("is-editing");
    const box = document.createElement("div");
    box.className = "orin-edit-box";
    box.innerHTML = `<textarea class="text-input" rows="2" maxlength="4000" aria-label="Edit your message"></textarea>
      <div class="orin-edit-actions"><button type="button" class="ghost-btn" data-edit-cancel>Cancel</button><button type="button" class="primary-btn" data-edit-send>Send</button></div>`;
    msgEl.appendChild(box);
    const area = box.querySelector("textarea");
    area.value = msgEl.dataset.raw || "";
    const fit = () => { area.style.height = "auto"; area.style.height = Math.min(area.scrollHeight, 240) + "px"; };
    area.addEventListener("input", fit);
    area.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); cancelEdit(msgEl); $("orinInput")?.focus(); }
      else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); resendEdit(msgEl); }
    });
    fit();
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
    msgEl.scrollIntoView({ block: "nearest" });
  }
  function cancelEdit(msgEl) {
    msgEl.classList.remove("is-editing");
    msgEl.querySelector(".orin-edit-box")?.remove();
  }
  async function resendEdit(msgEl) {
    const text = msgEl.querySelector(".orin-edit-box textarea")?.value.trim() || "";
    if (!text) { msgEl.querySelector(".orin-edit-box textarea")?.focus(); return; }
    if (busy) { busy.abort(); await answering?.catch(() => {}); }
    const editFrom = msgEl.dataset.msgId || "";
    const quote = msgEl.dataset.quote || "";
    let mentions;
    try { mentions = msgEl.dataset.mentions ? JSON.parse(msgEl.dataset.mentions) : undefined; } catch (_) { mentions = undefined; }
    // The edited message and everything after it go; the new one takes their place.
    let el = msgEl;
    while (el) { const next = el.nextElementSibling; el.remove(); el = next; }
    send(text, { edit: true, editFrom, quote, mentions });
  }

  // ---- Keep the page in step with what Sorin changed ----------------------------
  // Each change tool maps to the parts of the app that show that data; after
  // Sorin (chat, voice, command bar, a saved card or an Undo) changes
  // something, those parts reload at once instead of waiting for their next
  // refresh. Lookups change nothing and reload nothing.
  const TOOL_AREAS = {
    set_repair_status: ["tickets"], set_repair_technician: ["tickets"], set_repair_due_date: ["tickets"],
    update_repair_details: ["tickets"], add_repair_note: ["tickets"],
    add_agenda_tasks: ["agenda"], add_agenda_task: ["agenda"], add_agenda_link: ["agenda"], edit_agenda_task: ["agenda"],
    delete_agenda_task: ["agenda"], reorder_agenda: ["agenda"], fill_agenda: ["agenda"], move_unfinished_agenda: ["agenda"],
    set_agenda_item_done: ["agenda", "reminders"], create_reminder: ["reminders"], update_reminder: ["reminders"],
    book_appointment: ["appointments"], update_appointment: ["appointments"],
    create_lead: ["leads"], update_lead: ["leads"], add_lead_note: ["leads"],
    add_supplier_contact: ["supplierContacts"], update_supplier_contact: ["supplierContacts"], remove_supplier_contact: ["supplierContacts"],
    set_parts_order_status: ["partsOrders"],
    update_price: ["prices"], create_price: ["prices"],
    update_inventory: ["inventory"], create_inventory_item: ["inventory"],
    edit_invoice: ["invoices"],
    log_expenses: ["expenses"], log_expense: ["expenses"],
  };
  // What a confirmed card or an Undo changed (the type in its signed payload).
  const RECORD_AREAS = {
    agendaCashReminder: ["agenda", "reminders", "expenses"],
    repairPrice: ["tickets"], repairStatus: ["tickets"], leadQuote: ["leads"], bankTransaction: ["accounting"],
    createInvoice: ["invoices", "tickets"], emailInvoice: ["invoices"], readyEmail: ["tickets"],
    repairPayment: ["tickets", "invoices", "accounting"], checkIn: ["tickets"], expenseNew: ["expenses"],
    repair: ["tickets"], reminderNew: ["reminders"], reminder: ["reminders"], appointmentNew: ["appointments"], appointment: ["appointments"],
    leadNew: ["leads"], lead: ["leads"], supplierContactNew: ["supplierContacts"], supplierContact: ["supplierContacts"], supplierContactRemoved: ["supplierContacts"], parts: ["partsOrders"], price: ["prices"], stock: ["inventory"],
  };
  const AREA_RELOADS = {
    agenda: () => window.dispatchEvent(new Event("rpc-enter-agenda")),
    tickets: () => window.RPC_REFRESH_TICKETS?.({ force: true }),
    reminders: () => window.RPC_REFRESH_REMINDERS?.(),
    appointments: () => window.RPC_APPOINTMENTS_RELOAD?.(),
    leads: () => window.RPC_LEADS_RELOAD?.(),
    supplierContacts: () => window.RPC_SUPPLIER_CONTACTS_RELOAD?.(),
    partsOrders: () => window.RPC_PARTS_ORDERS_RELOAD?.(),
    prices: () => window.RPC_RELOAD_PRICES?.(),
    inventory: () => window.RPC_LOAD_INVENTORY?.({ force: true }),
    invoices: () => window.RPC_INVOICES_RELOAD?.(),
    // An expense comes off Cash on hand too.
    expenses: () => { window.RPC_EXPENSES_RELOAD?.(); window.RPC_ACCOUNT_REFRESH?.(); },
    accounting: () => window.RPC_ACCOUNT_REFRESH?.(),
  };
  // Accepts area names, tool names, or record types (mixed is fine).
  function sorinChanged(names) {
    const areas = new Set();
    for (const name of [].concat(names || [])) {
      if (AREA_RELOADS[name]) areas.add(name);
      for (const area of TOOL_AREAS[name] || RECORD_AREAS[name] || []) areas.add(area);
    }
    for (const area of areas) {
      try { Promise.resolve(AREA_RELOADS[area]()).catch(() => {}); } catch (_) { /* that page isn't loaded on this device */ }
    }
    if (areas.size) window.dispatchEvent(new CustomEvent("rpc-sorin-changed", { detail: { areas: [...areas] } }));
  }
  const payloadType = (token) => { try { return JSON.parse(token.payload).type || ""; } catch (_) { return ""; } };

  // Undo for a change Sorin just made (the signed token is held here, not in the page).
  const undoTokens = new Map();
  let undoSeq = 0;
  function undoRowHtml(tokens) {
    return `<div class="orin-undos">${tokens.map((token) => {
      const id = "u" + (++undoSeq);
      undoTokens.set(id, token);
      return `<button type="button" class="orin-chip orin-undo" data-undo="${id}"><svg class="icon" aria-hidden="true"><use href="#i-undo"></use></svg>Undo: ${esc(token.label || "this change")}</button>`;
    }).join("")}</div>`;
  }
  // Puts back what Sorin changed; resolves to { ok, message }.
  async function undoChange(token) {
    try {
      const out = await post({ action: "undoChange", undo: token });
      sorinChanged(payloadType(token));
      return { ok: true, message: out.message || "Undone." };
    } catch (err) { return { ok: false, message: err.message || "Couldn't undo that." }; }
  }
  async function onUndoClick(btn) {
    const token = undoTokens.get(btn.dataset.undo);
    if (!token || btn.disabled) return;
    btn.disabled = true;
    const out = await undoChange(token);
    btn.textContent = out.message;
    btn.classList.toggle("is-error", !out.ok);
    if (out.ok) undoTokens.delete(btn.dataset.undo); else btn.disabled = false;
  }

  function onThreadClick(e) {
    if (e.target.closest("[data-pi-open]")) { if (isDocked()) closeDock(); return; }
    const editBtn = e.target.closest("[data-edit-msg]");
    if (editBtn) { startEdit(editBtn.closest(".orin-msg-user")); return; }
    const editMsg = e.target.closest(".orin-msg-user.is-editing");
    if (editMsg) {
      if (e.target.closest("[data-edit-cancel]")) cancelEdit(editMsg);
      else if (e.target.closest("[data-edit-send]")) resendEdit(editMsg);
      return;
    }
    const quoted = e.target.closest(".orin-msg-user .orin-reply-quote");
    if (quoted && !window.getSelection()?.toString()) { showQuoteSource(quoted.closest(".orin-msg-user")); return; }
    const undo = e.target.closest("[data-undo]");
    if (undo) { onUndoClick(undo); return; }
    if (e.target.closest("[data-briefing-open]")) { $("orinThread")?.querySelector(".orin-empty")?.remove(); renderBriefing(); return; }
    if (e.target.closest("[data-parts-pdf]")) { openPartsPdfPicker({ auto: true }); return; }
    const goTo = e.target.closest("[data-open-parts-orders], [data-open-expenses]");
    if (goTo) {
      if (isDocked()) closeDock();
      window.RPC_SHOW_VIEW?.(goTo.hasAttribute("data-open-expenses") ? "expenses" : "partsOrders");
      return;
    }
    const chip = e.target.closest("[data-suggest]");
    if (chip) { send(chip.dataset.suggest); return; }
    const copy = e.target.closest("[data-copy]");
    if (copy) {
      const raw = copy.closest(".orin-msg")?.dataset.raw || "";
      navigator.clipboard?.writeText(raw).then(() => { copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1500); }).catch(() => {});
      return;
    }
    const saveNote = e.target.closest("[data-save-note]");
    if (saveNote) { openNoteEditor(saveNote.closest(".orin-msg")); return; }
    const pick = e.target.closest("[data-note-pick]");
    if (pick) { const editor = pick.closest(".orin-note-editor"); editor.querySelector("[data-note-repair]").value = pick.dataset.notePick; submitNote(editor); return; }
    const noteSubmit = e.target.closest("[data-note-save]");
    if (noteSubmit) { submitNote(noteSubmit.closest(".orin-note-editor")); return; }
    const noteCancel = e.target.closest("[data-note-cancel]");
    if (noteCancel) { noteCancel.closest(".orin-note-editor")?.remove(); return; }
    const listen = e.target.closest("[data-speak]");
    if (listen) {
      const wasThis = speakingButton === listen;
      unlockSpeech();
      stopSpeaking();
      if (!wasThis) speak(listen.closest(".orin-msg")?.dataset.raw || "", listen);
      return;
    }
    const link = e.target.closest(".orin-repair-link");
    if (link) {
      e.preventDefault();
      openRepairSummary(link.dataset.repair);
    }
  }

  // ---- Repair summary card --------------------------------------------------------
  // A repair link in an answer opens a card over the chat with the device, its
  // issues, where it's up to and its notes — the conversation stays put.
  // "Open full repair" goes on to the repair itself on the Repairs page.
  function openFullRepair(id) {
    if (typeof window.RPC_SHOW_VIEW === "function") window.RPC_SHOW_VIEW("intake");
    setTimeout(() => window.RPC_OPEN_TICKET_BY_ID?.(id), 50);
  }
  let repairSummarySeq = 0;
  function repairSummaryModal() {
    let modal = document.getElementById("orinRepairSummary");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "orinRepairSummary";
    modal.className = "modal-backdrop orin-rs-backdrop";
    modal.hidden = true;
    modal.innerHTML = `
      <div class="modal-panel orin-rs-panel" role="dialog" aria-modal="true" aria-labelledby="orinRsTitle">
        <div class="modal-header">
          <div><p class="modal-eyebrow">Repair summary</p><h3 id="orinRsTitle">Repair</h3></div>
          <button type="button" class="modal-close" data-rs-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
        </div>
        <div class="modal-body" id="orinRsBody"></div>
        <div class="modal-footer"><div class="form-actions">
          <button type="button" class="ghost-btn" data-rs-close>Close</button>
          <button type="button" class="primary-btn" data-rs-open><svg class="icon"><use href="#i-clipboard"></use></svg><span>Open full repair</span></button>
        </div></div>
      </div>`;
    document.body.appendChild(modal);
    const close = () => { modal.hidden = true; repairSummarySeq++; };
    modal.addEventListener("click", (e) => {
      if (e.target === modal || e.target.closest("[data-rs-close]")) { close(); return; }
      if (e.target.closest("[data-rs-open]")) { const id = modal.dataset.repair; close(); openFullRepair(id); return; }
      const other = e.target.closest("[data-rs-repair]");
      if (other) openRepairSummary(other.dataset.rsRepair);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !modal.hidden) { e.stopPropagation(); close(); }
    }, true);
    return modal;
  }
  function rsDate(iso) {
    if (!iso) return "";
    const d = new Date(String(iso).length === 10 ? iso + "T12:00:00" : iso);
    return isNaN(d) ? String(iso) : d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
  }
  function repairSummaryHtml(r) {
    const issues = String(r.issues || "").split(",").map((x) => x.trim()).filter(Boolean);
    const row = (label, value) => (value ? `<div class="orin-rs-row"><dt>${esc(label)}</dt><dd>${value}</dd></div>` : "");
    const money = (v) => (v === "" || v == null ? "" : "TT$" + Number(v || 0).toFixed(2));
    const claimLinks = (r.warrantyClaims || []).map((id) => `<button type="button" class="orin-rs-link" data-rs-repair="${esc(id)}">#${esc(id)}</button>`).join(", ");
    const notes = (r.notes || []).map((n) => `<li><p>${esc(n.note)}</p><span>${esc(rsDate(n.created))}</span></li>`).join("");
    return `
      <div class="orin-rs-device">
        <svg class="icon" aria-hidden="true"><use href="#i-device"></use></svg>
        <div>
          <p class="orin-rs-device-name">${esc(r.device || "Device")}${r.deviceColor ? ` <span>· ${esc(r.deviceColor)}</span>` : ""}</p>
          <p class="orin-rs-who">${esc(r.customerName || "No name")}${r.phone ? ` · <a href="tel:${esc(r.phone)}">${esc(r.phone)}</a>` : ""}</p>
        </div>
        ${r.status ? `<span class="orin-rs-status">${esc(r.status)}</span>` : ""}
      </div>
      ${r.warrantyOf ? `<p class="orin-rs-warranty">Warranty repair — free, under the warranty on <button type="button" class="orin-rs-link" data-rs-repair="${esc(r.warrantyOf)}">repair #${esc(r.warrantyOf)}</button></p>` : ""}
      <p class="field-label">Issues</p>
      ${issues.length ? `<ul class="orin-rs-issues">${issues.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : `<p class="orin-rs-none">No issues recorded.</p>`}
      <dl class="orin-rs-grid">
        ${row("Checked in", esc(rsDate(r.created)))}
        ${row("Technician", esc(r.technician))}
        ${row("Due", esc(rsDate(r.repairDueDate)))}
        ${row("Picked up", esc(rsDate(r.pickedUpAt)))}
        ${row("Accessories", esc(r.accessories))}
        ${row("Repair cost", esc(money(r.repairCost)))}
        ${row("Paid", r.repairCost !== undefined ? esc(money(r.amountPaid || 0)) : "")}
        ${row("Warranty claims", claimLinks)}
      </dl>
      ${r.checkinNotes ? `<p class="field-label">Check-in note</p><p class="orin-rs-checkin">${esc(r.checkinNotes)}</p>` : ""}
      ${notes ? `<p class="field-label">Notes${r.noteCount > (r.notes || []).length ? ` (latest ${r.notes.length} of ${r.noteCount})` : ""}</p><ul class="orin-rs-notes">${notes}</ul>` : ""}`;
  }
  async function openRepairSummary(id) {
    id = String(id || "").trim();
    if (!id) return;
    const modal = repairSummaryModal();
    const body = modal.querySelector("#orinRsBody");
    modal.dataset.repair = id;
    modal.querySelector("#orinRsTitle").textContent = `Repair #${id}`;
    body.innerHTML = `<p class="orin-rs-none">Loading repair #${esc(id)}…</p>`;
    modal.hidden = false;
    modal.querySelector(".modal-close").focus();
    const seq = ++repairSummarySeq;
    try {
      const { repair } = await post({ action: "repairSummary", id });
      if (seq !== repairSummarySeq) return;
      body.innerHTML = repairSummaryHtml(repair);
    } catch (err) {
      if (seq !== repairSummarySeq) return;
      body.innerHTML = `<p class="orin-rs-none">Couldn't load this repair: ${esc(err.message)}</p>`;
    }
  }

  // ---- Voice ----------------------------------------------------------------------
  // Speech-to-text and text-to-speech come from the browser itself (free). The
  // browser's speech service (Google in Chrome, Apple in Safari) hears the audio.
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition || null;
  const synth = window.speechSynthesis || null;
  const english = (navigator.language || "").toLowerCase().startsWith("en") ? navigator.language : "en-US";
  let recognitionLang = english;
  let speakAll = store.get(LS_SPEAK) === "1";
  let speakingButton = null;
  let speechUnlocked = false;

  function voiceStatus(text, tone) {
    const el = $("orinVoiceStatus");
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || "";
    el.className = "orin-voice-status" + (tone ? " is-" + tone : "");
  }

  // Dictation is deliberately separate from voice conversation: no automatic
  // sending, AI turn or playback. The draft remains editable in the composer.
  let dictation = null;
  function dictationButton(active) {
    const btn = $("orinMic");
    if (!btn) return;
    btn.setAttribute("aria-pressed", String(active));
    btn.classList.toggle("is-on", active);
    btn.style.color = active ? "#dc2626" : "";
    btn.title = active ? "Stop dictation" : "Start dictation";
    btn.setAttribute("aria-label", btn.title);
  }
  function stopDictation(immediate = false) {
    const state = dictation;
    if (!state) return;
    if (immediate) {
      dictation = null;
      dictationButton(false);
      voiceStatus("");
      try { state.rec.abort(); } catch (_) {}
    } else {
      voiceStatus("Finishing dictation…");
      try { state.rec.stop(); } catch (_) { stopDictation(true); }
    }
  }
  function toggleDictation() {
    if (dictation) { stopDictation(); return; }
    if (!Recognition) return;
    const input = $("orinInput");
    const rec = new Recognition();
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const prefix = input.value.slice(0, start);
    const suffix = input.value.slice(end);
    const state = { rec, failed: "", heard: "", expected: input.value };
    dictation = state;
    rec.lang = recognitionLang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      if (dictation !== state) return;
      // Do not overwrite manual edits made while recording.
      if (input.value !== state.expected) { stopDictation(true); return; }
      const heard = Array.from(e.results).map(r => r[0].transcript.trim()).filter(Boolean).join(" ");
      if (!heard) return;
      state.heard = heard;
      const before = prefix && !/\s$/.test(prefix) ? prefix + " " : prefix;
      const after = suffix && !/^\s|^[.,!?;:]/.test(suffix) ? " " + suffix : suffix;
      input.value = (before + heard + after).slice(0, input.maxLength > 0 ? input.maxLength : 4000);
      state.expected = input.value;
      const caret = Math.min(before.length + heard.length, input.value.length);
      input.setSelectionRange(caret, caret);
      autosize();
    };
    rec.onerror = (e) => {
      if (dictation !== state) return;
      state.failed = e.error || "error";
    };
    rec.onend = () => {
      if (dictation !== state) return;
      dictation = null;
      dictationButton(false);
      if (state.failed && !["no-speech", "aborted"].includes(state.failed)) voiceStatus(voiceError(state.failed), "error");
      else voiceStatus(state.heard ? "Dictation ready — edit or send when you’re ready." : "No speech detected. Tap the microphone to try again.");
    };
    try {
      rec.start();
      dictationButton(true);
      voiceStatus("Listening… tap the microphone to finish.");
    } catch (err) {
      stopDictation(true);
      voiceStatus(voiceError(err?.name || "error"), "error");
    }
  }

  function setSpeakAll(on) {
    speakAll = !!on;
    store.set(LS_SPEAK, speakAll ? "1" : "0");
    const btn = $("orinSpeakBtn");
    if (!btn) return;
    btn.classList.toggle("is-on", speakAll);
    btn.setAttribute("aria-pressed", String(speakAll));
    const label = speakAll ? "Reading answers aloud — tap to turn off" : "Read every answer aloud";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    if (!speakAll) stopSpeaking();
  }

  // iOS only lets a page play sound after a tap has started it once, so the
  // first tap primes both the device voice and the audio player Gemini uses.
  const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
  let audioEl = null;
  function unlockSpeech() {
    if (!audioEl && typeof Audio === "function") {
      try { audioEl = new Audio(); audioEl.src = SILENT_WAV; audioEl.play().catch(() => {}); } catch (_) { audioEl = null; }
    }
    if (!synth || speechUnlocked) return;
    speechUnlocked = true;
    try { const u = new SpeechSynthesisUtterance(" "); u.volume = 0; synth.speak(u); } catch (_) { /* ignore */ }
  }

  // ---- Live voice: Gemini Live, speech in and out over one connection ----------
  // The server hands over a short-lived token with Sorin's instructions and
  // tools locked in; the page streams the mic to Google and plays Gemini's
  // voice as it arrives. Tool calls come back here and run on the server with
  // the usual permission checks. Gemini decides when you've finished talking,
  // and you can talk over it to interrupt.
  const LIVE_IN_RATE = 16000;
  const LIVE_OUT_RATE = 24000;
  const voiceCapable = () => !!Recognition || liveSupported();
  function liveSupported() {
    return typeof WebSocket === "function" && !!navigator.mediaDevices?.getUserMedia && !!(window.AudioContext || window.webkitAudioContext);
  }

  function liveSend(vm, message) {
    const ws = vm?.live?.ws;
    if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(message)); } catch (_) { /* closed */ } }
  }

  function b64FromInt16(int16) {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // Mic audio (the device's rate) → 16 kHz 16-bit PCM.
  function toPcm16k(input, rate) {
    const ratio = rate / LIVE_IN_RATE;
    const length = Math.floor(input.length / ratio);
    const out = new Int16Array(length);
    for (let i = 0; i < length; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      const v = end > start ? sum / (end - start) : input[start] || 0;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    }
    return out;
  }

  async function startLive(vm) {
    setVoiceState("connecting");
    $("orinVmYou").textContent = "";
    $("orinVmSorin").innerHTML = "";
    let token;
    try {
      token = await post({ action: "liveToken", page: pageContext });
    } catch (err) {
      return { ok: false, reason: /limit/i.test(err.message) ? "Live voice has reached its free limit for now." : "Live voice isn't available right now." };
    }
    if (!vm.active) return { ok: true };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (err) {
      return { ok: false, fatal: voiceError(err && err.name === "NotFoundError" ? "audio-capture" : "not-allowed") };
    }
    if (!vm.active) { stream.getTracks().forEach((t) => t.stop()); return { ok: true }; }
    const ctx = vm.audioCtx;
    const live = vm.live = {
      ws: null, stream, model: token.model, sources: new Set(), playHead: 0, muteOutput: false,
      heard: "", said: "", lastHeard: "", lastSaid: "", chain: Promise.resolve(), nodes: [],
    };
    const ws = new WebSocket(`${token.wsUrl}?access_token=${encodeURIComponent(token.token)}`);
    live.ws = ws;
    const parse = async (data) => { try { return JSON.parse(typeof data === "string" ? data : await data.text()); } catch (_) { return null; } };
    const ready = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 10000);
      ws.onopen = () => { try { ws.send(JSON.stringify({ setup: { model: "models/" + token.model } })); } catch (_) { /* closed */ } };
      ws.onmessage = (ev) => {
        live.chain = live.chain.then(async () => {
          const msg = await parse(ev.data);
          if (!msg) return;
          if (msg.setupComplete) { clearTimeout(timer); resolve(true); return; }
          handleLiveMessage(vm, msg);
        });
      };
      ws.onerror = () => { clearTimeout(timer); resolve(false); };
      ws.onclose = () => { clearTimeout(timer); resolve(false); };
    });
    if (!vm.active) { stopLive(vm); return { ok: true }; }
    if (!ready) { stopLive(vm); return { ok: false, reason: "Live voice couldn't connect." }; }
    ws.onerror = () => {};
    ws.onclose = () => liveClosed(vm, live);

    // Microphone → Gemini, in ~40 ms pieces.
    try { await ctx.resume?.(); } catch (_) { /* ignore */ }
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    const silent = ctx.createGain();
    silent.gain.value = 0;
    processor.onaudioprocess = (e) => {
      if (!vm.active || vm.muted || ws.readyState !== 1) return;
      const input = e.inputBuffer.getChannelData(0);
      let peak = 0;
      for (let i = 0; i < input.length; i += 16) peak = Math.max(peak, Math.abs(input[i]));
      $("orinVoiceMode")?.style.setProperty("--level", Math.min(1, peak * 3).toFixed(2));
      liveSend(vm, { realtimeInput: { audio: { data: b64FromInt16(toPcm16k(input, ctx.sampleRate)), mimeType: `audio/pcm;rate=${LIVE_IN_RATE}` } } });
    };
    source.connect(processor);
    processor.connect(silent);
    silent.connect(ctx.destination);
    live.nodes = [source, processor, silent];
    setVoiceState(vm.muted ? "muted" : "listening");
    return { ok: true };
  }

  function stopLive(vm) {
    const live = vm?.live;
    if (!live) return;
    vm.live = null;
    stopLivePlayback(live);
    for (const node of live.nodes) { try { node.disconnect(); } catch (_) { /* ignore */ } }
    if (live.nodes[1]) live.nodes[1].onaudioprocess = null;
    try { live.stream.getTracks().forEach((t) => t.stop()); } catch (_) { /* ignore */ }
    try { live.ws.onclose = null; live.ws.close(); } catch (_) { /* ignore */ }
  }

  function liveClosed(vm, live) {
    if (vm.live !== live) return;
    saveLiveTurn(vm, live);
    stopLive(vm);
    if (!vm.active) return;
    vm.idle = true;
    setVoiceState("idle", "The voice session ended. Tap the circle to start again.");
  }

  function liveOrbTap(vm) {
    if (!vm.live) { vm.idle = false; vm.muted = false; syncMuteButton(); startVoice(vm); return; }
    if (vm.live.sources.size) {
      // Interrupt: stop Sorin's voice now and skip the rest of this answer.
      stopLivePlayback(vm.live);
      vm.live.muteOutput = true;
      setVoiceState("listening");
      return;
    }
    if (vm.muted) { toggleVoiceMute(); return; }
    // Done talking: tell Gemini to answer now rather than wait for silence.
    liveSend(vm, { realtimeInput: { audioStreamEnd: true } });
  }

  function playLiveAudio(vm, b64) {
    const live = vm.live;
    const ctx = vm.audioCtx;
    if (!live || !ctx || live.muteOutput) return;
    let samples;
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      samples = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
    } catch (_) { return; }
    if (!samples.length) return;
    const buffer = ctx.createBuffer(1, samples.length, LIVE_OUT_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime + 0.02, live.playHead);
    src.start(startAt);
    live.playHead = startAt + buffer.duration;
    live.sources.add(src);
    src.onended = () => {
      live.sources.delete(src);
      if (!live.sources.size && vm.live === live && vm.active && vm.state === "speaking") setVoiceState(vm.muted ? "muted" : "listening");
    };
    if (vm.state !== "speaking") setVoiceState("speaking");
  }

  function stopLivePlayback(live) {
    for (const src of live.sources) { try { src.onended = null; src.stop(); } catch (_) { /* ignore */ } }
    live.sources.clear();
    live.playHead = 0;
  }

  function handleLiveMessage(vm, msg) {
    const live = vm.live;
    if (!live || !vm.active) return;
    if (msg.toolCall?.functionCalls?.length) { runLiveTools(vm, live, msg.toolCall.functionCalls); return; }
    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.interrupted) {
      // You started talking over Sorin: stop its voice straight away.
      stopLivePlayback(live);
      setVoiceState(vm.muted ? "muted" : "listening");
    }
    const heardBit = sc.inputTranscription?.text;
    if (heardBit) {
      live.heard += heardBit;
      const you = $("orinVmYou");
      if (you) you.textContent = live.heard.trim();
      if (vm.state === "speaking" && !live.sources.size) setVoiceState("listening");
    }
    for (const part of sc.modelTurn?.parts || []) {
      if (part.inlineData?.data && /audio/i.test(part.inlineData.mimeType || "audio")) playLiveAudio(vm, part.inlineData.data);
    }
    const saidBit = sc.outputTranscription?.text;
    if (saidBit && !live.muteOutput) {
      live.said += saidBit;
      const caption = $("orinVmSorin");
      if (caption) caption.innerHTML = renderMarkdown(live.said.trim());
    }
    if (sc.turnComplete) {
      saveLiveTurn(vm, live);
      live.muteOutput = false;
      if (!live.sources.size && vm.state !== "muted") setVoiceState(vm.muted ? "muted" : "listening");
    }
  }

  async function runLiveTools(vm, live, calls) {
    setVoiceState("thinking", (TOOL_LABELS[calls[0]?.name] || "Looking things up") + "…");
    let results;
    try {
      ({ results } = await post({
        action: "liveTool",
        calls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args || {} })),
        heard: (live.heard || live.lastHeard).trim(),
        lastAnswer: live.lastSaid,
      }));
    } catch (err) {
      results = calls.map((c) => ({ id: c.id, name: c.name, response: { error: err.message || "The lookup failed." } }));
    }
    sorinChanged(calls.map((c) => c.name));
    if (vm.live !== live) return;
    for (const r of results) {
      if (r.response?.expenseDraft) showLiveExpenseDraft(r.response.expenseDraft);
      if (r.response?.changeDraft) {
        const el = addMessage("assistant", "");
        el.appendChild(moneyChangeCard(r.response.changeDraft));
        window.RPC_TOAST?.("A change is waiting for your confirmation in the Sorin chat.");
      }
    }
    liveSend(vm, { toolResponse: { functionResponses: results } });
    if (vm.state === "thinking") setVoiceState("thinking");
  }

  // Each finished exchange goes into the chat thread and conversation history.
  function saveLiveTurn(vm, live) {
    const user = live.heard.trim();
    const assistant = live.said.trim();
    live.heard = "";
    live.said = "";
    if (!user && !assistant) return;
    if (user) live.lastHeard = user;
    if (assistant) live.lastSaid = assistant;
    if ($("orinThread")?.querySelector(".orin-empty")) $("orinThread").innerHTML = "";
    if (user) addMessage("user", `<p>${esc(user)}</p>`);
    if (assistant) {
      const el = addMessage("assistant", `<div class="orin-body">${renderMarkdown(assistant)}</div>`);
      el.insertAdjacentHTML("beforeend", footerHtml({ model: live.model, tier: "", reason: "Live voice", costUsd: 0 }));
      el.dataset.raw = assistant;
    }
    post({ action: "liveSave", conversationId, user, assistant, model: live.model })
      .then((r) => { if (r.conversationId) conversationId = r.conversationId; loadConversations(); })
      .catch(() => {});
  }

  // ---- Voice mode: a spoken back-and-forth -------------------------------------
  // Tap the mic: Sorin listens, answers out loud, then listens again — until
  // you end it. Tap the circle to interrupt Sorin or to finish speaking early.
  let voiceMode = null;
  const END_OF_TURN_MS = 900;

  function openVoiceMode() {
    if (!voiceCapable() || voiceMode) return;
    unlockSpeech();
    stopSpeaking();
    voiceMode = { active: true, muted: false, idle: false, misses: 0, turns: 0, state: "", listener: null, resume: null, wakeLock: null };
    const overlay = document.createElement("div");
    overlay.id = "orinVoiceMode";
    overlay.className = "orin-vm";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Voice mode");
    overlay.innerHTML = `
      <div class="orin-vm-top"><span class="orin-vm-name"><svg class="icon"><use href="#i-orin"></use></svg>Sorin</span><span class="orin-vm-voice">${esc(status?.voice?.engine === "gemini" ? status.voice.name + " voice" : "Device voice")}</span></div>
      <div class="orin-vm-stage">
        <button type="button" class="orin-vm-orb" id="orinVmOrb" aria-label="Talk"><span class="orin-vm-ring"></span><span class="orin-vm-core"></span></button>
        <p class="orin-vm-state" id="orinVmState" aria-live="polite"></p>
        <p class="orin-vm-hint" id="orinVmHint"></p>
        <div class="orin-vm-captions">
          <p class="orin-vm-you" id="orinVmYou"></p>
          <div class="orin-vm-sorin orin-body" id="orinVmSorin"></div>
        </div>
      </div>
      <div class="orin-vm-controls">
        <button type="button" class="orin-vm-btn" id="orinVmMute" aria-pressed="false"><svg class="icon"><use href="#i-mic"></use></svg><span>Mute</span></button>
        <button type="button" class="orin-vm-btn orin-vm-end" id="orinVmEnd"><svg class="icon"><use href="#i-xmark"></use></svg><span>End</span></button>
      </div>`;
    document.body.appendChild(overlay);
    document.body.classList.add("orin-vm-open");
    syncShortcut();
    $("orinVmOrb").addEventListener("click", onOrbTap);
    $("orinVmMute").addEventListener("click", toggleVoiceMute);
    $("orinVmEnd").addEventListener("click", closeVoiceMode);
    overlay.addEventListener("keydown", (e) => { if (e.key === "Escape") closeVoiceMode(); });
    $("orinVmEnd").focus();
    try { navigator.wakeLock?.request("screen").then((lock) => { if (voiceMode) voiceMode.wakeLock = lock; else lock.release(); }).catch(() => {}); } catch (_) { /* no wake lock */ }
    // Audio has to be started inside the tap on phones, so prime it now.
    if (liveSupported()) {
      try {
        voiceMode.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        voiceMode.audioCtx.resume?.();
      } catch (_) { voiceMode.audioCtx = null; }
    }
    startVoice(voiceMode);
  }

  // Live voice (Gemini Live) when it's on and the browser can do it;
  // otherwise — or if it can't connect — the standard turn-by-turn voice.
  async function startVoice(vm) {
    if (!status) await refreshStatus();
    if (!vm.active) return;
    if (status?.voice?.live && vm.audioCtx) {
      vm.liveMode = true;
      const started = await startLive(vm);
      if (!vm.active || started.ok) return;
      vm.liveMode = false;
      if (started.fatal) { vm.idle = true; setVoiceState("error", started.fatal); return; }
      if (!Recognition) { vm.idle = true; setVoiceState("error", started.reason || "Live voice couldn't connect. Tap End and try again."); return; }
      $("orinVmHint").textContent = (started.reason ? started.reason + " " : "") + "Using standard voice.";
    }
    if (!Recognition) { setVoiceState("error", "Voice input isn't supported in this browser. Try Chrome, Edge or Safari."); return; }
    voiceLoop(vm);
  }

  function closeVoiceMode() {
    const vm = voiceMode;
    if (!vm) return;
    vm.active = false;
    voiceMode = null;
    try { vm.listener?.abort(); } catch (_) { /* ignore */ }
    stopSpeaking();
    stopLive(vm);
    try { vm.audioCtx?.close(); } catch (_) { /* ignore */ }
    vm.resume?.();
    try { vm.wakeLock?.release(); } catch (_) { /* ignore */ }
    $("orinVoiceMode")?.remove();
    document.body.classList.remove("orin-vm-open");
    syncShortcut();
    $("orinMic")?.focus();
  }
  // Leaving Sorin or the app ends voice mode, like hanging up.
  function stopListening() { stopDictation(true); closeVoiceMode(); }

  function setVoiceState(state, hint = "") {
    if (!voiceMode) return;
    voiceMode.state = state;
    const overlay = $("orinVoiceMode");
    if (!overlay) return;
    overlay.dataset.state = state;
    const labels = { connecting: "Connecting…", listening: "Listening…", thinking: "Thinking…", speaking: "Speaking", idle: "Tap the circle to talk", muted: "Microphone muted", error: "Voice paused" };
    $("orinVmState").textContent = labels[state] || "";
    $("orinVmHint").textContent = hint || {
      listening: "Ask anything about the shop. Sorin answers when you pause.",
      speaking: voiceMode.liveMode ? "Just start talking to interrupt." : "Tap the circle to interrupt.",
    }[state] || "";
    $("orinVmOrb").setAttribute("aria-label", { listening: "Finish speaking", speaking: "Interrupt Sorin", thinking: "Sorin is thinking" }[state] || "Talk");
  }

  function onOrbTap() {
    const vm = voiceMode;
    if (!vm) return;
    unlockSpeech();
    if (vm.liveMode) { liveOrbTap(vm); return; }
    if (vm.state === "listening") { try { vm.listener?.stop(); } catch (_) { /* ignore */ } return; }
    if (vm.state === "speaking") { stopSpeaking(); return; }
    if (vm.state === "thinking") return;
    vm.idle = false;
    vm.muted = false;
    vm.misses = 0;
    syncMuteButton();
    vm.resume?.();
  }

  function toggleVoiceMute() {
    const vm = voiceMode;
    if (!vm) return;
    vm.muted = !vm.muted;
    syncMuteButton();
    if (vm.liveMode) {
      if (vm.muted) { liveSend(vm, { realtimeInput: { audioStreamEnd: true } }); setVoiceState("muted"); }
      else if (vm.live) setVoiceState(vm.live.sources.size ? "speaking" : "listening");
      else startVoice(vm);
      return;
    }
    if (vm.muted) {
      try { vm.listener?.abort(); } catch (_) { /* ignore */ }
    } else {
      vm.idle = false;
      vm.misses = 0;
      vm.resume?.();
    }
  }
  function syncMuteButton() {
    const btn = $("orinVmMute");
    if (!btn || !voiceMode) return;
    btn.setAttribute("aria-pressed", String(voiceMode.muted));
    btn.classList.toggle("is-on", voiceMode.muted);
    btn.querySelector("span").textContent = voiceMode.muted ? "Unmute" : "Mute";
  }

  // One turn of listening. Resolves { text, error } when you pause.
  function listenOnce(vm) {
    return new Promise((resolve) => {
      let heard = "";
      let failed = "";
      const rec = new Recognition();
      rec.lang = recognitionLang;
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      // End the turn shortly after you stop talking, instead of waiting for the
      // browser's own (slower) end-of-speech detection.
      let silence = null;
      rec.onresult = (e) => {
        heard = Array.from(e.results).map((r) => r[0].transcript).join("").trim();
        const you = $("orinVmYou");
        if (you) { you.textContent = heard; you.classList.add("is-live"); }
        clearTimeout(silence);
        if (heard) silence = setTimeout(() => { try { rec.stop(); } catch (_) { /* already ended */ } }, END_OF_TURN_MS);
      };
      rec.onerror = (e) => { failed = e.error || "error"; };
      rec.onend = () => {
        clearTimeout(silence);
        if (vm.listener === rec) vm.listener = null;
        $("orinVmYou")?.classList.remove("is-live");
        resolve({ text: heard, error: failed });
      };
      vm.listener = rec;
      try { rec.start(); } catch (err) { vm.listener = null; resolve({ text: "", error: (err && err.name) || "error" }); }
    });
  }

  function waitForTap(vm) { return new Promise((resolve) => { vm.resume = () => { vm.resume = null; resolve(); }; }); }

  async function voiceLoop(vm) {
    while (vm.active) {
      if (vm.muted || vm.idle) {
        if (vm.muted) setVoiceState("muted");
        else if (vm.state !== "error") setVoiceState("idle");
        await waitForTap(vm);
        continue;
      }
      setVoiceState("listening");
      const { text, error } = await listenOnce(vm);
      if (!vm.active) break;
      if (vm.muted) continue;
      if (error === "language-not-supported" && recognitionLang !== "en-US") { recognitionLang = "en-US"; continue; }
      if (error && !["no-speech", "aborted"].includes(error)) {
        // Some browsers only let the mic start again after a tap.
        if ((error === "not-allowed" || error === "NotAllowedError") && vm.turns > 0) { vm.idle = true; continue; }
        vm.idle = true;
        setVoiceState("error", voiceError(error));
        continue;
      }
      if (!text) {
        vm.misses += 1;
        if (vm.misses >= 2) vm.idle = true; // don't leave the mic open forever
        continue;
      }
      vm.misses = 0;
      vm.turns += 1;
      const caption = $("orinVmSorin");
      caption.innerHTML = "";
      setVoiceState("thinking");
      let shown = "";
      const queue = speechQueue({ onStart: () => { if (vm.active) setVoiceState("speaking"); } });
      const { raw, error: answerError } = await send(text, {
        voiceMode: true,
        onStatus: (label) => { if (vm.active && vm.state === "thinking") $("orinVmHint").textContent = label; },
        onText: (delta) => { shown += delta; queue.feed(delta); if (vm.active) caption.innerHTML = renderMarkdown(shown); },
      });
      if (!vm.active) { stopSpeaking(); break; }
      if (!raw) { stopSpeaking(); vm.idle = true; setVoiceState("error", answerError || "Sorin couldn't answer that. Tap the circle to try again."); continue; }
      caption.innerHTML = renderMarkdown(raw);
      queue.finish();
      await queue.done;
    }
  }

  function voiceError(code) {
    if (code === "not-allowed" || code === "service-not-allowed" || code === "NotAllowedError") return "The microphone is blocked for this app. Allow it in the browser's site settings, then try again.";
    if (code === "audio-capture") return "No microphone was found on this device.";
    if (code === "network") return "Voice needs an internet connection — check the connection and try again.";
    return "Voice input didn't work this time. Try again, or type the question.";
  }

  // Markdown → something pleasant to hear.
  function speakable(md) {
    return String(md || "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/^\s*\|?\s*:?-{3,}.*$/gm, "")
      .replace(/\|/g, ", ")
      .replace(/^#+\s*/gm, "")
      .replace(/^\s*(?:[-*•]|\d+\.)\s+/gm, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|__|[*_`]/g, "")
      .replace(/#\s?(\w)/g, "number $1")
      .replace(/\bTTD\b/g, "TT dollars")
      .replace(/(,\s*){2,}/g, ", ")
      .replace(/\s*\n+\s*/g, ". ")
      .replace(/\.\s*\./g, ".")
      .trim();
  }

  // Sentences packed into pieces of at most `max` characters.
  function chunkText(text, max) {
    return text.match(/[^.!?]+[.!?]*\s*/g)?.reduce((out, sentence) => {
      if (out.length && (out[out.length - 1] + sentence).length < max) out[out.length - 1] += sentence;
      else out.push(sentence.slice(0, max));
      return out;
    }, []) || [text.slice(0, max)];
  }

  // Gemini's voice when it's switched on and answering; otherwise (or the
  // moment it fails) the device's own voice, so an answer is always read.
  //
  // Speech is a queue fed as the answer streams in: the first sentence is
  // voiced as soon as it's written, the rest when the answer is complete —
  // two voice requests per answer, so Sorin starts talking quickly without
  // using up Gemini's free voice limit.
  let geminiVoiceOffUntil = 0;
  let speakToken = 0;
  let wakeSpeechQueue = null;

  function speechQueue({ button = null, onStart } = {}) {
    stopSpeaking();
    const token = speakToken;
    speakingButton = button;
    const geminiOn = () => status?.voice?.engine === "gemini" && Date.now() >= geminiVoiceOffUntil;
    const items = [];
    let buffer = "";
    let firstCut = true;
    let closed = false;
    let wake = null;
    let started = false;
    wakeSpeechQueue = () => wake?.();
    if (button) button.textContent = geminiOn() ? "Preparing voice…" : "Stop reading";

    const add = (raw) => {
      for (const piece of chunkText(speakable(raw), 850)) {
        const text = piece.trim();
        if (!text) continue;
        items.push({ text, audio: geminiOn() ? post({ action: "speak", text }).catch((err) => ({ error: err })) : null });
      }
      wake?.();
    };
    const feed = (delta) => {
      buffer += delta;
      if (!firstCut) return;
      const re = /[.!?](?=\s)|\n/g;
      let m;
      while ((m = re.exec(buffer))) {
        if (m.index < 20) continue;
        add(buffer.slice(0, m.index + 1));
        buffer = buffer.slice(m.index + 1);
        firstCut = false;
        break;
      }
    };
    const finish = () => {
      if (buffer.trim()) add(buffer);
      buffer = "";
      closed = true;
      wake?.();
    };
    const begin = () => {
      if (started) return;
      started = true;
      if (button) button.textContent = "Stop reading";
      onStart?.();
    };
    const done = (async () => {
      let i = 0;
      for (;;) {
        if (token !== speakToken) return;
        if (i >= items.length) {
          if (closed) break;
          await new Promise((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const item = items[i++];
        let played = false;
        if (item.audio && Date.now() >= geminiVoiceOffUntil) {
          const clip = await item.audio;
          if (token !== speakToken) return;
          if (clip && !clip.error) {
            begin();
            played = await playClip(clip);
          } else {
            const limited = /limit/i.test(clip?.error?.message || "");
            geminiVoiceOffUntil = Date.now() + (limited ? 10 : 2) * 60_000;
            if (limited) {
              voiceStatus("Gemini's voice has reached its free limit for now — using this device's voice.");
              if (voiceMode) $("orinVmHint").textContent = "Gemini's voice has reached its free limit — using this device's voice for now.";
            }
          }
          if (token !== speakToken) return;
        }
        if (!played) { begin(); await deviceSpeak(item.text, button); }
      }
      if (token === speakToken) resetSpeakingButton(button);
    })();
    return { feed, finish, done };
  }

  async function speak(markdown, button) {
    const queue = speechQueue({ button: button || null });
    queue.feed(String(markdown || ""));
    queue.finish();
    await queue.done;
  }

  function playClip({ audio, mimeType }) {
    return new Promise((resolve) => {
      let url = "";
      try {
        const bytes = Uint8Array.from(atob(audio), (c) => c.charCodeAt(0));
        url = URL.createObjectURL(new Blob([bytes], { type: mimeType || "audio/wav" }));
      } catch (_) { resolve(false); return; }
      const el = audioEl || (audioEl = new Audio());
      const done = (ok) => { el.onended = el.onerror = null; URL.revokeObjectURL(url); resolve(ok); };
      el.onended = () => done(true);
      el.onerror = () => done(false);
      el.src = url;
      const playing = el.play();
      if (playing && playing.catch) playing.catch(() => done(false));
    });
  }

  // Resolves when the last piece has been read (or reading is stopped).
  function deviceSpeak(text, button) {
    if (!synth) { resetSpeakingButton(button); return Promise.resolve(); }
    return new Promise((resolve) => {
      // Short pieces: some browsers cut off a single long utterance.
      const pieces = chunkText(text, 220);
      const token = speakToken;
      const voice = pickVoice();
      let watch = null;
      const finish = () => { clearInterval(watch); resolve(); };
      speakingButton = button || null;
      if (speakingButton) speakingButton.textContent = "Stop reading";
      pieces.forEach((piece, i) => {
        const u = new SpeechSynthesisUtterance(piece.trim());
        u.lang = voice?.lang || english;
        if (voice) u.voice = voice;
        u.rate = 1.02;
        if (i === pieces.length - 1) u.onend = u.onerror = () => { if (token === speakToken) resetSpeakingButton(button); finish(); };
        synth.speak(u);
      });
      // Stopped part-way: a cancelled utterance doesn't always call back.
      watch = setInterval(() => { if (token !== speakToken) finish(); }, 250);
    });
  }

  function pickVoice() {
    try { const chosen = window.RPC_PREFERRED_VOICE?.(); if (chosen) return chosen; } catch (_) { /* fall through */ }
    const voices = synth?.getVoices?.() || [];
    const lang = english.toLowerCase();
    return voices.find((v) => v.lang.toLowerCase() === lang && v.localService)
      || voices.find((v) => v.lang.toLowerCase() === lang)
      || voices.find((v) => v.lang.toLowerCase().startsWith("en") && v.default)
      || voices.find((v) => v.lang.toLowerCase().startsWith("en"))
      || null;
  }

  function resetSpeakingButton(button) {
    if (button) button.textContent = "Listen";
    if (speakingButton === button) speakingButton = null;
  }

  function stopSpeaking() {
    speakToken += 1;
    const button = speakingButton;
    speakingButton = null;
    if (button) button.textContent = "Listen";
    if (audioEl && audioEl.onended) { audioEl.pause(); audioEl.onended(); }
    if (synth) synth.cancel();
    wakeSpeechQueue?.();
  }

  // Leaving the page or the app stops the mic and the voice.
  document.addEventListener("visibilitychange", () => { if (document.hidden) { stopListening(); stopSpeaking(); } });
  window.addEventListener("rpc-view-change", (e) => { if (e.detail !== "orin") { stopListening(); stopSpeaking(); } });

  // A full invoice as it will be saved — customer, every line, totals, dates — so mistakes show before anything exists.
  const ttd = (n) => "TT$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function invoicePreviewHtml(p) {
    const c = p.customer || {};
    const missing = (v, label) => (v ? esc(v) : `<span class="oip-missing">no ${label}</span>`);
    return `<div class="orin-inv-preview">
      <div class="oip-to"><span class="oip-k">Bill to</span><strong>${esc(c.name || "—")}</strong><span>${missing(c.phone, "phone")} · ${missing(c.email, "email")}</span></div>
      <table class="oip-lines"><thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>${(p.lines || []).map((l) => `<tr><td>${esc(l.description)}${l.detail ? `<small>${esc(l.detail)}</small>` : ""}</td><td>${esc(l.qty)}</td><td>${ttd(l.rate)}</td><td>${ttd(l.amount)}</td></tr>`).join("")}</tbody></table>
      <dl class="oip-totals"><div><dt>Total</dt><dd>${ttd(p.total)}</dd></div><div><dt>Already paid</dt><dd>${ttd(p.paid)}</dd></div><div class="oip-balance"><dt>Balance due</dt><dd>${ttd(p.balance)}</dd></div></dl>
      <p class="oip-meta">Invoice date ${esc(p.invoiceDate)} · Due ${esc(p.dueDate)} · ${esc(p.terms)}${p.repairs?.length ? ` · Linked to ${p.repairs.map((r) => "repair #" + esc(r)).join(", ")}` : ""}</p>
      ${p.emailTo ? `<p class="oip-meta">Will be emailed to <strong>${esc(p.emailTo)}</strong> (PDF attached) when you confirm.</p>` : ""}
    </div>`;
  }

  function moneyChangeCard(draft) {
    const preview = draft.preview;
    const isInvoice = draft.button === "Create invoice" || draft.button === "Create and send invoice";
    const sendsOnConfirm = !!preview?.emailTo;
    const canSendToo = isInvoice && !sendsOnConfirm && preview?.canEmail === true && status?.permissions?.emailInvoice !== "off";
    const card = document.createElement("div");
    card.className = "orin-expense-card";
    const confirmLabel = !isInvoice ? draft.button || "Save change" : sendsOnConfirm ? "Confirm and send invoice" : "Confirm and create invoice";
    card.innerHTML = `
      <p class="field-label">${esc(draft.title)}</p>
      ${preview ? invoicePreviewHtml(preview) : `<ul class="ci-list-plain">${draft.lines.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>`}
      <div class="orin-invoice-draft-actions"><button type="button" class="primary-btn orin-invoice-send">${esc(confirmLabel)}</button>${canSendToo ? '<button type="button" class="ghost-btn" data-invoice-email>Confirm, create and email</button>' : ""}${preview ? '<button type="button" class="ghost-btn" data-invoice-change>Change something</button>' : ""}</div>
      <p class="field-error" role="status" hidden></p>`;
    const button = card.querySelector("button");
    const feedback = card.querySelector("[role=status]");
    const emailButton = card.querySelector("[data-invoice-email]");
    const changeButton = card.querySelector("[data-invoice-change]");
    const initialActions = button.parentElement;
    // Wrong detail? Nothing is saved yet: tell Sorin what to fix and it prepares a fresh preview.
    if (changeButton) changeButton.onclick = () => {
      const input = $("orinInput");
      if (!input) return;
      input.value = "Change the invoice draft: ";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    };
    const confirm = async (email = false) => {
      feedback.hidden = true;
      button.disabled = true;
      if (emailButton) emailButton.disabled = true;
      if (changeButton) changeButton.disabled = true;
      try {
        const { record } = await post({ action: "saveMoneyChange", draft: { payload: draft.payload, signature: draft.signature, ...(email ? { send: true } : {}) } });
        sorinChanged(payloadType(draft));
        if (record?.emailed) {
          card.querySelector(".field-label").textContent = "Invoice emailed";
          const to = [].concat(record.to || []).join(", ");
          initialActions.replaceWith(Object.assign(document.createElement("p"), { className: "orin-note-saved", innerHTML: `✓ Invoice <strong>${esc(record.number)}</strong> emailed to ${esc(to)}.` }));
        } else if (record?.number) {
          // The site is hosted on GitHub Pages, but invoices live on the API host.
          const url = new URL("/api/invoice", ORIN_URL);
          url.searchParams.set("token", record.token);
          const actions = document.createElement("div");
          const message = document.createElement("p");
          message.className = "orin-note-saved";
          message.innerHTML = `✓ Invoice <strong>${esc(record.number)}</strong> created — <a href="${esc(url.href)}" target="_blank" rel="noopener">Open invoice</a>.`;
          actions.appendChild(message);
          const preview = document.createElement("a");
          preview.className = "ghost-btn";
          preview.textContent = "Preview PDF";
          const pdfUrl = new URL(url);
          pdfUrl.searchParams.set("format", "pdf");
          preview.href = pdfUrl.href;
          preview.target = "_blank";
          preview.rel = "noopener";
          actions.appendChild(preview);
          const edit = document.createElement("button");
          edit.type = "button";
          edit.className = "ghost-btn";
          edit.textContent = "Preview & edit invoice";
          actions.appendChild(edit);
          const send = document.createElement("button");
          send.type = "button";
          send.className = "primary-btn orin-invoice-send";
          send.textContent = "Send and email invoice";
          send.hidden = record.canEmail !== true;
          actions.appendChild(send);
          const open = async (email) => {
            feedback.hidden = true;
            edit.disabled = send.disabled = true;
            try {
              // Load the latest invoice rather than editing a stale chat snapshot.
              const result = await post({ action: "getInvoiceForChat", id: record.id });
              if (!window.RPC_INVOICE?.openEditor) throw new Error("Invoice editor isn't available. Refresh the app.");
              if (email && !result.canEmail) throw new Error("Invoice emailing is not permitted in this session.");
              window.RPC_INVOICE.openEditor(result.invoice, { preferEmail: email, allowEmail: result.canEmail, allowDelete: false });
            } catch (err) {
              feedback.textContent = err.message;
              feedback.hidden = false;
            } finally { edit.disabled = send.disabled = false; }
          };
          edit.onclick = () => open(false);
          send.onclick = () => open(true);
          initialActions.replaceWith(actions);
          card.querySelector(".field-label").textContent = "Invoice created";
        } else if (record?.message) {
          initialActions.replaceWith(Object.assign(document.createElement("p"), { className: "orin-note-saved", textContent: "✓ " + record.message }));
          card.querySelector(".field-label").textContent = draft.button === "Check in" ? "Repair checked in" : payloadType(draft) === "agendaCashReminder" ? "Agenda updated" : payloadType(draft) === "readyEmail" ? "Email sent" : "Payment recorded";
        } else {
          button.textContent = "Saved";
        }
      } catch (err) {
        feedback.textContent = err.message;
        feedback.hidden = false;
        button.disabled = false;
        if (emailButton) emailButton.disabled = false;
        if (changeButton) changeButton.disabled = false;
      }
    };
    button.onclick = () => confirm(false);
    if (emailButton) emailButton.onclick = () => confirm(true);
    return card;
  }

  // ---- Expenses Sorin prepared: nothing is saved until the owner taps Save ----------
  // ---- Supplier order PDFs → a parts shipment (Admin Mode only) -----------------
  // A PDF attached in the chat (the paperclip, the "Parts PDF" chip, or the
  // built-in "/" shortcut) is read on the server (lib/orin/parts-pdf.js) into a
  // card: every line becomes a parts order in one shipment with the PDF kept
  // as its document, and each ticked line a Parts expense linked to its repair.
  // Nothing is saved until Save is pressed on the card.
  const PARTS_PDF_MAX_BYTES = 2.5 * 1024 * 1024;
  const PARTS_UPLOAD_URL = ORIN_URL.replace(/\/orin$/, "/parts-order-upload");
  const PARTS_PDF_SHORTCUT = { type: "quickReply", builtIn: "partsPdf", name: "Record parts shipment from PDF", text: "Attach a supplier order PDF — Sorin adds it to Parts orders as a shipment and turns each part into an expense you can link to a repair." };
  let attachedPdf = null;
  let partsPdfAuto = false;
  // Any device in Admin Mode can send a supplier PDF.
  const partsPdfAvailable = () => status?.role === "owner" && !!ownerPin();
  // True when a PDF may be sent now (any device in Admin Mode); otherwise says why.
  function partsPdfGate() {
    if (partsPdfAvailable()) return true;
    window.RPC_TOAST?.("Turn on Admin Mode to send Sorin a PDF.");
    return false;
  }
  const fileSize = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");

  window.addEventListener("rpc-access-change", () => renderPartsPdfControls());
  function renderPartsPdfControls() {
    const on = partsPdfAvailable();
    if ($("orinAttach")) $("orinAttach").hidden = !on;
    if (!on && attachedPdf) { attachedPdf = null; renderAttachments(); }
  }
  function renderAttachments() {
    const box = $("orinAttachments");
    if (!box) return;
    box.hidden = !attachedPdf;
    box.innerHTML = attachedPdf ? `<span class="orin-attach-chip"><svg class="icon" aria-hidden="true"><use href="#i-receipt"></use></svg>
      <span><strong>${esc(attachedPdf.name)}</strong><small>${esc(fileSize(attachedPdf.size))} · press Send to read it as a parts shipment</small></span>
      <button type="button" data-unattach aria-label="Remove ${esc(attachedPdf.name)}">×</button></span>` : "";
  }
  function openPartsPdfPicker({ auto = false } = {}) {
    if (!partsPdfGate()) return;
    if (busy) { window.RPC_TOAST?.("Sorin is still answering."); return; }
    partsPdfAuto = auto;
    $("orinAttachInput").value = "";
    $("orinAttachInput").click();
  }
  function bindPartsPdf() {
    $("orinAttach").addEventListener("click", () => openPartsPdfPicker({ auto: false }));
    $("orinAttachments").addEventListener("click", (e) => {
      if (e.target.closest("[data-unattach]")) { attachedPdf = null; renderAttachments(); $("orinInput").focus(); }
    });
    $("orinAttachInput").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      acceptPartsPdf(file, { auto: partsPdfAuto });
      partsPdfAuto = false;
    });
    bindPdfDrop();
  }
  // A PDF chosen with the paperclip or dropped on the chat: checked, then attached (or sent at once for "Parts PDF").
  function acceptPartsPdf(file, { auto = false } = {}) {
    if (!partsPdfGate()) return;
    if (busy) { window.RPC_TOAST?.("Sorin is still answering."); return; }
    if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) { window.RPC_TOAST?.("Sorin only takes PDF files."); return; }
    if (file.size > PARTS_PDF_MAX_BYTES) { window.RPC_TOAST?.("That PDF is over 2.5MB — compress or split it, then try again."); return; }
    if (auto) { sendPartsPdf(file, $("orinInput").value.trim()); return; }
    attachedPdf = file;
    renderAttachments();
    $("orinInput").focus();
  }
  // Drag a PDF anywhere onto the chat (the whole panel, so a near miss never makes the browser open the file).
  function bindPdfDrop() {
    const zone = document.querySelector("#view-orin .orin-main, .orin-dock .orin-main") || $("orinForm")?.closest(".orin-main");
    if (!zone || zone.dataset.pdfDrop) return;
    zone.dataset.pdfDrop = "1";
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
    let depth = 0;
    const setOver = (on) => $("orinForm")?.classList.toggle("is-dragover", on);
    zone.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; setOver(true); });
    zone.addEventListener("dragover", (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
    zone.addEventListener("dragleave", (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) setOver(false); });
    zone.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setOver(false);
      const files = [...(e.dataTransfer.files || [])];
      const pdf = files.find((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
      if (!pdf) { window.RPC_TOAST?.("Sorin only takes PDF files."); return; }
      acceptPartsPdf(pdf, { auto: false });
    });
  }
  function readPdfBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Couldn't read that PDF."));
      reader.onload = () => resolve(String(reader.result || "").replace(/^data:[^,]*,/, ""));
      reader.readAsDataURL(file);
    });
  }
  // Keeps the PDF with the shipment (Parts orders shows it). Best effort: if
  // file storage isn't available the parts are still recorded.
  async function uploadPartsPdf(file) {
    const res = await fetch(PARTS_UPLOAD_URL, {
      method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ pin: credential(), batchId: "sorin-" + Date.now().toString(36), filename: file.name, contentType: "application/pdf", size: file.size }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.uploadUrl) throw new Error(data.error || "Upload unavailable");
    const put = await fetch(data.uploadUrl, { method: "PUT", headers: { "Content-Type": "application/pdf" }, body: file });
    if (!put.ok) throw new Error("Upload failed");
    return data.url || "";
  }

  async function sendPartsPdf(file, note = "") {
    if (!partsPdfGate()) return { raw: "", error: "PDF upload isn't available right now." };
    if (busy) return { raw: "", error: "Sorin is still answering." };
    attachedPdf = null;
    renderAttachments();
    const input = $("orinInput");
    input.value = "";
    autosize();
    window.RPC_DRAFTS?.clearInput("orinInput");
    const mentioned = takeMentions() || [];
    const userText = note || "Record this parts shipment";
    const userEl = addUserMessage(userText, { mentions: mentioned });
    userEl.querySelector(".orin-user-foot")?.remove(); // a re-send needs the file again
    userEl.querySelector(".orin-user-text").insertAdjacentHTML("afterend", `<p class="orin-attach-line"><svg class="icon" aria-hidden="true"><use href="#i-receipt"></use></svg>${esc(file.name)} · ${esc(fileSize(file.size))}</p>`);
    const answerEl = addMessage("assistant", `<div class="orin-body"></div><p class="orin-working"><span class="orin-dots"><i></i><i></i><i></i></span><span class="orin-working-text">Reading ${esc(file.name)}…</span></p>`, "is-streaming");
    busy = new AbortController();
    $("orinSend").disabled = true;
    try {
      const [pdfBase64, documentUrl] = await Promise.all([readPdfBase64(file), uploadPartsPdf(file).catch(() => "")]);
      const { draft } = await post({ action: "readPartsPdf", pdfBase64, fileName: file.name, documentUrl, hint: note });
      answerEl.classList.remove("is-streaming");
      const n = draft.lines.length;
      const total = draft.lines.reduce((sum, l) => sum + l.quantity * l.unitCost, 0);
      const intro = n
        ? `I read **${draft.fileName || file.name}**${draft.vendor ? ` from **${draft.vendor}**` : ""}: ${n} part${n === 1 ? "" : "s"}, US$${total.toFixed(2)} in all${draft.taxAmount ? ` (US$${Number(draft.taxAmount).toFixed(2)} tax split across the parts)` : ""}. Check them below, link each part to its repair, and save — nothing is recorded until you do.`
        : `I couldn't find any parts in **${draft.fileName || file.name}**. Add them below and save, or try another PDF.`;
      answerEl.innerHTML = `<div class="orin-body">${renderMarkdown(intro)}</div>`;
      answerEl.appendChild(partsShipmentCard(draft, { mentioned, userText: `${userText} [PDF: ${file.name}]` }));
      return { raw: intro };
    } catch (err) {
      answerEl.classList.remove("is-streaming");
      answerEl.innerHTML = `<p class="orin-error">${esc(err.message || "The PDF couldn't be read.")}</p><div class="orin-suggestions"><button type="button" class="orin-chip" data-parts-pdf>Try another PDF</button></div>`;
      return { raw: "", error: err.message };
    } finally {
      busy = null;
      $("orinSend").disabled = false;
    }
  }

  function partsShipmentCard(draft, { mentioned = [], userText = "" } = {}) {
    const repairs = draft.repairs || [];
    const byId = new Map(repairs.map((r) => [r.id, r]));
    const mentionedIds = mentioned.filter((m) => m.type === "repair" && m.id).map((m) => String(m.id));
    // A repair the owner @-mentioned is their pick; a suggestion is only a hint.
    const preset = mentionedIds.length === 1 ? mentionedIds[0] : "";
    const label = (r) => `#${r.id} · ${r.customer || "No name"} — ${r.device || "Device"}${r.repair ? ` (${r.repair})` : ""} · ${r.status}`;
    // The owner's own pick wins, then a repair they @-mentioned, then Sorin's best match when it's a clear one.
    const pickedFor = (line) => line.ticketId ?? (preset || (line.best?.confident && byId.has(line.best.id) ? line.best.id : ""));
    // "Repair this part is for": a dropdown with a search bar at the top. Search by client, device, repair type or #number.
    const repairCombo = (line) => {
      const picked = pickedFor(line);
      const current = picked ? (byId.has(picked) ? label(byId.get(picked)) : "#" + picked) : "No repair";
      return `<div class="orin-parts-combo" data-pp-combo>
        <input type="hidden" data-pp="ticketId" value="${esc(picked)}" />
        <button type="button" class="text-input select-input orin-parts-combo-btn" data-pp-combo-btn aria-haspopup="listbox" aria-expanded="false" aria-label="Repair this part is for"><span>${esc(current)}</span></button>
        <div class="orin-parts-combo-panel" data-pp-combo-panel hidden>
          <input type="search" class="text-input" data-pp-search placeholder="Search client, device or repair #…" autocomplete="off" aria-label="Search open repairs by client, device or repair number" />
          <div class="orin-parts-combo-list" role="listbox" data-pp-results></div>
        </div>
      </div>`;
    };
    const comboOptions = (line, query = "") => {
      const picked = pickedFor(line);
      const option = (id) => `<button type="button" role="option" class="orin-parts-opt${id === picked ? " is-picked" : ""}" data-pp-option="${esc(id)}" aria-selected="${id === picked}">${esc(id ? label(byId.get(id)) : "No repair")}</button>`;
      const words = String(query).toLowerCase().replace(/#/g, " ").split(/\s+/).filter(Boolean);
      if (words.length) {
        const hits = repairs.filter((r) => { const hay = `${r.id} ${r.customer} ${r.device} ${r.repair} ${r.status}`.toLowerCase(); return words.every((w) => hay.includes(w)); });
        return option("") + (hits.length ? hits.map((r) => option(r.id)).join("") : `<p class="orin-parts-none">No open repair matches “${esc(String(query).trim())}”.</p>`);
      }
      const top = [...new Set([...mentionedIds, ...(line.suggested || [])])].filter((id) => byId.has(id));
      const rest = repairs.filter((r) => !top.includes(r.id)).map((r) => r.id);
      return option("")
        + (top.length ? `<p class="orin-parts-group">${mentionedIds.length ? "Mentioned / suggested" : "Suggested — looks like it's for"}</p>${top.map(option).join("")}` : "")
        + `<p class="orin-parts-group">Open repairs</p>${rest.map(option).join("")}`;
    };
    const card = document.createElement("div");
    card.className = "orin-expense-card orin-parts-card";
    let lines = draft.lines.length ? draft.lines.map((l) => ({ ...l })) : [{ part: "", quantity: 1, unitCost: 0, suggested: [] }];
    const allowExpenses = draft.expensesAllowed !== false;
    // One roomy block per part: the full part name (it wraps, so nothing is cut off), the numbers
    // under it, then the repair — with the suggested repairs shown as tappable chips, not hidden in a list.
    const rowHtml = (l, i) => {
      const picked = pickedFor(l);
      const bestId = l.best?.id && byId.has(l.best.id) ? l.best.id : "";
      const hints = [...new Set([...mentionedIds, bestId, ...(l.suggested || [])])].filter((id) => id && byId.has(id)).slice(0, 3);
      const chips = hints.length ? `<div class="orin-parts-suggest" role="group" aria-label="Suggested repairs for this part"><span class="orin-parts-hint">${mentionedIds.length ? "You mentioned" : "Most likely for"}:</span>${hints.map((id) => `<button type="button" class="orin-chip orin-parts-pick${id === picked ? " is-picked" : ""}" data-pp-pick="${esc(id)}" aria-pressed="${id === picked}">${id === bestId ? `<b class="orin-parts-best">Best match</b> ` : ""}${esc(label(byId.get(id)))}</button>`).join("")}</div>${bestId && l.best.why ? `<p class="orin-parts-why">Why: ${esc(l.best.why)}${l.best.confident ? "" : " — not certain, please check"}</p>` : ""}` : "";
      return `<div class="orin-parts-row" data-pp-row="${i}">
        <div class="orin-parts-top">
          <span class="orin-parts-n" aria-hidden="true">${i + 1}</span>
          <label class="orin-parts-part"><span>Part</span><textarea class="text-input orin-parts-name" rows="2" data-pp="part" maxlength="300" placeholder="Part description">${esc(l.part)}</textarea></label>
          <button type="button" class="ghost-btn orin-parts-remove" data-pp-remove aria-label="Remove this part">×</button>
        </div>
        <div class="orin-parts-nums">
          <label><span>Qty</span><input class="text-input" type="number" min="1" step="1" data-pp="quantity" value="${esc(l.quantity)}" /></label>
          <label><span>Unit cost</span><input class="text-input" type="number" min="0" step="0.01" data-pp="unitCost" value="${esc(l.unitCost)}" /></label>
          <div class="orin-parts-line"><span>Line total</span><strong data-pp-linetotal></strong></div>
          <label class="orin-parts-exp"><input type="checkbox" data-pp="expense" ${allowExpenses && l.expense !== false ? "checked" : ""} ${allowExpenses ? "" : "disabled"} /><span>Expense <small data-pp-ttd></small></span></label>
        </div>
        <div class="orin-parts-repair"><span>Repair this part is for</span>${chips}${repairCombo(l)}</div>
      </div>`;
    };
    card.innerHTML = `
      <p class="field-label">Parts shipment — waiting for your confirmation</p>
      <div class="orin-expense-grid">
        <label class="orin-expense-wide"><span>Shipment name</span><input class="text-input" data-ps="shipmentName" maxlength="160" value="${esc(draft.shipmentName)}" /></label>
        <label><span>Supplier</span><input class="text-input" data-ps="vendor" maxlength="120" value="${esc(draft.vendor)}" placeholder="Supplier" /></label>
        <label><span>Ordered on</span><input class="text-input" type="date" data-ps="orderedOn" value="${esc(draft.orderedOn)}" /></label>
        <label><span>Prices are in</span><span class="select-wrap"><select class="text-input select-input" data-ps="currency"><option value="USD" selected>US$</option><option value="TTD">TT$</option></select></span></label>
        <label data-ps-rate-wrap><span>US$1 = TT$</span><input class="text-input" type="number" min="0.01" step="0.01" data-ps="rate" value="${esc(draft.rate)}" /></label>
      </div>
      <div class="orin-parts-rows" data-pp-rows></div>
      <button type="button" class="ghost-btn orin-parts-add" data-pp-add>+ Add a part</button>
      <p class="orin-parts-total" data-pp-total></p>
      <p class="orin-fine">Saving adds these to Parts orders as one shipment${draft.documentUrl ? " with the PDF attached" : ""}. Each ticked part becomes a Parts expense in TT$ (it comes off Cash on hand, like any expense) linked to its repair; linked repairs that hadn't got this far move to Part Ordered.${allowExpenses ? "" : " Expenses aren't available on this device, so only the parts are recorded."}</p>
      <p class="orin-error" data-pp-error hidden></p>
      <div class="orin-note-actions"><button type="button" class="ghost-btn" data-pp-cancel>Discard</button><button type="button" class="primary-btn" data-pp-save>Save shipment</button></div>`;
    const rowsEl = card.querySelector("[data-pp-rows]");
    const read = () => {
      card.querySelectorAll("[data-pp-row]").forEach((row) => {
        const l = lines[Number(row.dataset.ppRow)];
        if (!l) return;
        const v = (k) => row.querySelector(`[data-pp="${k}"]`);
        l.part = v("part").value;
        l.quantity = Math.max(1, Math.round(Number(v("quantity").value) || 1));
        l.unitCost = Math.max(0, Number(v("unitCost").value) || 0);
        l.ticketId = v("ticketId").value;
        l.expense = v("expense").checked;
      });
    };
    const head = () => {
      const q = (k) => card.querySelector(`[data-ps="${k}"]`);
      return { shipmentName: q("shipmentName").value.trim(), vendor: q("vendor").value.trim(), orderedOn: q("orderedOn").value, currency: q("currency").value, rate: Number(q("rate").value) || 0 };
    };
    const totals = () => {
      read();
      const h = head();
      const rate = h.currency === "TTD" ? 1 : h.rate || 0;
      const cur = h.currency === "TTD" ? "TT$" : "US$";
      card.querySelector("[data-ps-rate-wrap]").hidden = h.currency === "TTD";
      let order = 0;
      let exp = 0;
      let expN = 0;
      card.querySelectorAll("[data-pp-row]").forEach((row) => {
        const l = lines[Number(row.dataset.ppRow)];
        const lineTotal = l.quantity * l.unitCost;
        order += lineTotal;
        const ttd = Math.round(lineTotal * rate * 100) / 100;
        row.querySelector("[data-pp-linetotal]").textContent = `${cur}${lineTotal.toFixed(2)}`;
        row.querySelector("[data-pp-ttd]").textContent = l.expense && ttd > 0 ? `TT$${ttd.toFixed(2)}` : "";
        if (l.expense && ttd > 0) { exp += ttd; expN += 1; }
      });
      card.querySelector("[data-pp-total]").textContent = `${lines.length} part${lines.length === 1 ? "" : "s"} · order ${cur}${order.toFixed(2)}${expN ? ` · ${expN} expense${expN === 1 ? "" : "s"} TT$${exp.toFixed(2)}` : ""}`;
    };
    const grow = (ta) => { ta.style.height = "auto"; ta.style.height = Math.min(220, ta.scrollHeight + 2) + "px"; };
    const renderRows = () => { rowsEl.innerHTML = lines.map(rowHtml).join(""); const fit = () => rowsEl.querySelectorAll("textarea").forEach(grow); fit(); requestAnimationFrame(fit); setTimeout(fit, 150); totals(); };
    renderRows();
    const lineOf = (el) => lines[Number(el.closest("[data-pp-row]").dataset.ppRow)];
    const closeCombos = (except) => card.querySelectorAll("[data-pp-combo]").forEach((c) => {
      if (c === except) return;
      c.querySelector("[data-pp-combo-panel]").hidden = true;
      c.querySelector("[data-pp-combo-btn]").setAttribute("aria-expanded", "false");
    });
    document.addEventListener("click", (e) => { if (card.isConnected && !e.target.closest?.("[data-pp-combo]")) closeCombos(); });
    card.addEventListener("input", (e) => {
      if (e.target.matches?.("[data-pp-search]")) { e.target.closest("[data-pp-combo]").querySelector("[data-pp-results]").innerHTML = comboOptions(lineOf(e.target), e.target.value); return; }
      if (e.target.matches?.("textarea[data-pp=part]")) grow(e.target);
      totals();
    });
    card.addEventListener("keydown", (e) => {
      if (!e.target.matches?.("[data-pp-search]")) return;
      const combo = e.target.closest("[data-pp-combo]");
      if (e.key === "Escape") { e.preventDefault(); closeCombos(); combo.querySelector("[data-pp-combo-btn]").focus(); }
      else if (e.key === "Enter") { e.preventDefault(); combo.querySelector("[data-pp-option]:not([data-pp-option=''])")?.click(); }
    });
    card.addEventListener("change", totals);
    card.querySelector("[data-pp-add]").onclick = () => { read(); lines.push({ part: "", quantity: 1, unitCost: 0, suggested: [], ticketId: preset }); renderRows(); rowsEl.querySelector("[data-pp-row]:last-child [data-pp=part]")?.focus(); };
    rowsEl.addEventListener("click", (e) => {
      const toggle = e.target.closest("[data-pp-combo-btn]");
      if (toggle) {
        const combo = toggle.closest("[data-pp-combo]");
        const panel = combo.querySelector("[data-pp-combo-panel]");
        const open = panel.hidden;
        closeCombos(combo);
        panel.hidden = !open;
        toggle.setAttribute("aria-expanded", String(open));
        if (open) {
          read();
          const search = panel.querySelector("[data-pp-search]");
          search.value = "";
          panel.querySelector("[data-pp-results]").innerHTML = comboOptions(lineOf(combo), "");
          panel.querySelector(".is-picked")?.scrollIntoView?.({ block: "nearest" });
          search.focus();
        }
        return;
      }
      const option = e.target.closest("[data-pp-option]");
      if (option) {
        read();
        lineOf(option).ticketId = option.dataset.ppOption;
        renderRows();
        return;
      }
      const pick = e.target.closest("[data-pp-pick]");
      if (pick) {
        read();
        const l = lines[Number(pick.closest("[data-pp-row]").dataset.ppRow)];
        l.ticketId = l.ticketId === pick.dataset.ppPick ? "" : pick.dataset.ppPick; // tap again to clear
        renderRows();
        return;
      }
      const rm = e.target.closest("[data-pp-remove]");
      if (!rm) return;
      read();
      lines.splice(Number(rm.closest("[data-pp-row]").dataset.ppRow), 1);
      if (!lines.length) lines.push({ part: "", quantity: 1, unitCost: 0, suggested: [] });
      renderRows();
    });
    card.querySelector("[data-pp-cancel]").onclick = () => { card.outerHTML = `<p class="orin-note">Shipment discarded — nothing was saved.</p>`; };
    card.querySelector("[data-pp-save]").onclick = async () => {
      read();
      const err = card.querySelector("[data-pp-error]");
      const btn = card.querySelector("[data-pp-save]");
      const h = head();
      const keep = lines.filter((l) => l.part.trim());
      err.hidden = true;
      if (!keep.length) { err.textContent = "Add at least one part with a description."; err.hidden = false; return; }
      btn.disabled = true;
      btn.textContent = "Saving…";
      try {
        const { saved } = await post({ action: "savePartsShipment", shipment: { batchId: draft.batchId, documentUrl: draft.documentUrl, ...h, lines: keep.map(({ part, quantity, unitCost, ticketId, expense }) => ({ part: part.trim(), quantity, unitCost, ticketId: ticketId || "", expense: allowExpenses && expense })) } });
        const cur = saved.currency === "TTD" ? "TT$" : "US$";
        const linked = [...new Set(saved.parts.map((p) => p.ticketId).filter(Boolean))];
        const receipt = `✓ Shipment “${saved.shipmentName}” saved to Parts orders: ${saved.parts.length} part${saved.parts.length === 1 ? "" : "s"}, ${cur}${Number(saved.totalOrder).toFixed(2)}${saved.documentUrl ? ", PDF attached" : ""}.`
          + (saved.expenses.length ? ` ${saved.expenses.length} expense${saved.expenses.length === 1 ? "" : "s"} recorded (TT$${Number(saved.expensesTotal).toFixed(2)}).` : " No expenses recorded.")
          + (linked.length ? ` Linked to repair${linked.length === 1 ? "" : "s"} ${linked.map((id) => "#" + id).join(", ")}.` : "")
          + (saved.repairsMarkedPartOrdered.length ? ` ${saved.repairsMarkedPartOrdered.map((id) => "#" + id).join(", ")} moved to Part Ordered.` : "");
        card.outerHTML = `<p class="orin-note-saved">${esc(receipt)}</p><div class="orin-suggestions"><button type="button" class="orin-chip" data-open-parts-orders>Open Parts orders</button>${saved.expenses.length ? `<button type="button" class="orin-chip" data-open-expenses>Open Expenses</button>` : ""}</div>`;
        window.RPC_TOAST?.("Parts shipment saved.", { tone: "success" });
        sorinChanged(["partsOrders", "expenses", "tickets"]);
        // Kept in the conversation like any other turn.
        post({ action: "liveSave", conversationId, user: userText, assistant: receipt, model: "parts-pdf" })
          .then((r) => { if (r.conversationId) conversationId = r.conversationId; loadConversations(); }).catch(() => {});
      } catch (e) {
        err.textContent = e.message || "The shipment couldn't be saved.";
        err.hidden = false;
        btn.disabled = false;
        btn.textContent = "Save shipment";
      }
    };
    return card;
  }

  function expenseCard(d) {
    const card = document.createElement("div");
    card.className = "orin-expense-card";
    card.dataset.draftId = d.id;
    const baseCats = d.categories || ["Parts", "Tools", "Rent", "Utilities", "Marketing", "Other"];
    const cats = d.category && !baseCats.includes(d.category) ? [d.category, ...baseCats] : baseCats;
    const isUpdate = d.kind === "update";
    const label = { amount: "Amount", date: "Date", category: "Category", vendor: "Paid to", notes: "Notes", repairId: "Linked repair" };
    const repairText = (id, name) => (id ? `#${id}${name ? " — " + name : ""}` : "none");
    const fmt = (k, v, src) => (k === "amount" ? "TT$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: 2 }) : k === "repairId" ? repairText(v, src?.repairLabel) : v || "—");
    const changes = isUpdate ? (d.changed || []).map((k) => `<li><strong>${esc(label[k])}:</strong> <s>${esc(fmt(k, d.before[k], d.before))}</s> → <strong>${esc(fmt(k, d[k], d))}</strong></li>`).join("") : "";
    const repairLine = d.repairId ? `<p class="orin-fine">For repair <strong>${esc(repairText(d.repairId, d.repairLabel))}</strong> — it counts toward that repair's spend and profit.</p>` : "";
    card.innerHTML = `
      <p class="field-label">${isUpdate ? "Change to an existing expense" : "Expense"} — waiting for your confirmation</p>
      ${isUpdate ? `<p class="orin-fine">${esc(d.before.vendor || d.before.category)} · ${esc(d.before.date)} · currently ${esc(fmt("amount", d.before.amount))}</p><ul class="ci-list-plain">${changes}</ul>${d.linkedNote ? `<p class="orin-fine"><strong>${esc(d.linkedNote)}</strong></p>` : ""}` : ""}
      ${repairLine}
      <div class="orin-expense-grid">
        <label><span>Amount (TT$)</span><input class="text-input" type="number" min="0.01" step="0.01" data-x="amount" value="${esc(d.amount)}" /></label>
        <label><span>Date</span><input class="text-input" type="date" data-x="date" value="${esc(d.date)}" /></label>
        <label><span>Category</span><span class="select-wrap"><select class="text-input select-input" data-x="category" ${d.lockCategory ? "disabled" : ""}>${cats.map((c) => `<option ${c === d.category ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></span></label>
        <label><span>Paid to</span><input class="text-input" data-x="vendor" maxlength="80" value="${esc(d.vendor)}" placeholder="Supplier or shop" /></label>
        <label class="orin-expense-wide"><span>Notes</span><input class="text-input" data-x="notes" maxlength="300" value="${esc(d.notes)}" /></label>
      </div>
      <p class="orin-fine">${isUpdate ? "Saving updates this expense in Accounting and Cash on hand." : "Saving takes this out of Cash on hand, like any expense added in Accounting."} <span class="orin-kbd-hint">Press <kbd>Enter</kbd> to save.</span></p>
      <p class="orin-error" data-x-error hidden></p>
      <div class="orin-note-actions"><button type="button" class="ghost-btn" data-x-cancel>Discard</button><button type="button" class="primary-btn" data-x-save>${isUpdate ? "Save change" : "Save expense"}</button></div>`;
    card.querySelector("[data-x-cancel]").onclick = () => { card.outerHTML = `<p class="orin-note">${isUpdate ? "Change discarded — the expense is unchanged." : "Expense discarded — nothing was saved."}</p>`; };
    // Returns true once saved (Save all waits on each card in turn).
    const save = card.saveDraft = async () => {
      if (!card.isConnected) return true;
      const err = card.querySelector("[data-x-error]");
      const btn = card.querySelector("[data-x-save]");
      const val = (k) => card.querySelector(`[data-x="${k}"]`).value;
      err.hidden = true;
      btn.disabled = true;
      btn.textContent = "Saving…";
      try {
        const r = await post({ action: isUpdate ? "saveExpenseUpdate" : "saveExpense", draft: { id: d.id, ...(isUpdate ? { updatedAt: d.updatedAt } : {}), repairId: d.repairId || "", amount: Number(val("amount")), date: val("date"), category: val("category"), vendor: val("vendor"), notes: val("notes") } });
        card.outerHTML = `<p class="orin-note-saved">✓ ${isUpdate ? "Expense updated" : "Expense saved"}: TT$${esc(Number(r.expense.amount).toLocaleString("en-US", { minimumFractionDigits: 2 }))} · ${esc(r.expense.category)}${r.expense.vendor ? " · " + esc(r.expense.vendor) : ""} · ${esc(r.expense.date)}. ${isUpdate ? "Accounting and Cash on hand are updated." : "It's in Accounting and has come off Cash on hand."}</p>`;
        if (!card.dataset.bulk) window.RPC_TOAST?.(isUpdate ? "Expense updated." : "Expense saved.", { tone: "success" });
        sorinChanged(["expenses", ...(d.repairId ? ["tickets"] : [])]);
        return true;
      } catch (e) {
        err.textContent = e.message || "The expense couldn't be saved.";
        err.hidden = false;
        btn.disabled = false;
        btn.textContent = isUpdate ? "Save change" : "Save expense";
        return false;
      }
    };
    card.querySelector("[data-x-save]").onclick = save;
    // Enter in any field of the card saves it (Shift+Enter is left alone).
    card.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.target.closest("button")) return;
      e.preventDefault();
      if (!card.querySelector("[data-x-save]").disabled) save();
    });
    card.classList.add("orin-expense-draft");
    return card;
  }

  // Several expense cards in one answer: one tap saves them all, each exactly as
  // its card shows (edits made on a card are kept). Each is still saved through
  // its own card, one after another, so a card that fails keeps its error and
  // can be fixed and saved on its own.
  // The newest answer's waiting expense cards: Save all if there are several, else the one card.
  function saveWaitingCards() {
    const last = [...document.querySelectorAll("#orinThread .orin-msg-assistant")].pop();
    if (!last) return false;
    const all = last.querySelector(".orin-save-all button:not(:disabled)");
    if (all) { all.click(); return true; }
    const one = last.querySelector(".orin-expense-draft [data-x-save]:not(:disabled)");
    if (one) { one.click(); return true; }
    return false;
  }

  function addSaveAll(answerEl) {
    const cards = () => [...answerEl.querySelectorAll(".orin-expense-draft")].filter((c) => c.isConnected && c.saveDraft);
    if (cards().length < 2) return;
    const bar = document.createElement("div");
    bar.className = "orin-save-all";
    const n = cards().length;
    const isUpdate = cards().every((c) => c.querySelector("[data-x-save]")?.textContent.includes("change"));
    bar.innerHTML = `<button type="button" class="primary-btn">${isUpdate ? `Save all ${n} changes` : `Save all ${n} expenses`}</button><span class="orin-fine" role="status">Saves every card below exactly as shown. <span class="orin-kbd-hint">Or press <kbd>Enter</kbd>.</span></span>`;
    const first = cards()[0];
    first.parentNode.insertBefore(bar, first);
    const btn = bar.querySelector("button");
    const msg = bar.querySelector("[role=status]");
    btn.onclick = async () => {
      btn.disabled = true;
      let saved = 0, failed = 0;
      for (const card of cards()) {
        card.dataset.bulk = "1";
        msg.textContent = `Saving ${saved + failed + 1} of ${n}…`;
        if (await card.saveDraft()) saved++; else { failed++; delete card.dataset.bulk; }
      }
      if (!failed) {
        bar.outerHTML = `<p class="orin-note-saved">✓ All ${n} saved.</p>`;
        window.RPC_TOAST?.(`${saved} expense${saved === 1 ? "" : "s"} saved.`, { tone: "success" });
      } else {
        msg.textContent = `${saved} saved, ${failed} couldn't be — see the card${failed === 1 ? "" : "s"} below.`;
        btn.disabled = false;
        btn.textContent = "Try the rest again";
      }
    };
  }

  // In voice mode the card goes into the chat thread behind the voice screen; Sorin says it's waiting.
  function showLiveExpenseDraft(d) {
    const el = addMessage("assistant", `<div class="orin-body"><p>I've prepared ${d.kind === "update" ? "a change to an expense" : "an expense"} for TT$${esc(Number(d.amount).toLocaleString("en-US"))} — check it in the chat and tap <strong>${d.kind === "update" ? "Save change" : "Save expense"}</strong> when you're ready.</p></div>`);
    el.appendChild(expenseCard(d));
    window.RPC_TOAST?.("An expense is waiting for your confirmation in the Sorin chat.");
  }

  // ---- Save an answer as a repair note -------------------------------------------
  // Markdown → plain text that reads well in the repair's notes.
  function plainNote(md) {
    return String(md || "")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/^\s*\|?\s*:?-{3,}.*$/gm, "")
      .replace(/^\s*\|(.*)\|\s*$/gm, (_, row) => row.split("|").map((c) => c.trim()).filter(Boolean).join(" — "))
      .replace(/^#+\s*/gm, "")
      .replace(/^\s*[-*]\s+/gm, "• ")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|__|`/g, "")
      .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, "$1$2")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function openNoteEditor(msgEl) {
    if (!msgEl) return;
    if (msgEl.querySelector(".orin-note-editor")) { msgEl.querySelector(".orin-note-editor textarea")?.focus(); return; }
    // Repairs this answer mentions, plus the repair Sorin was opened from.
    const ids = [...new Set([pageContext?.repairId, ...[...msgEl.querySelectorAll(".orin-repair-link")].map((a) => a.dataset.repair)].filter(Boolean))];
    const editor = document.createElement("div");
    editor.className = "orin-note-editor";
    editor.innerHTML = `
      <label class="field-label">Save to repair</label>
      ${ids.length > 1
        ? `<div class="select-wrap"><select class="text-input select-input" data-note-repair>${ids.map((id) => `<option value="${esc(id)}">Repair #${esc(id)}</option>`).join("")}</select></div>`
        : `<input class="text-input" data-note-repair value="${esc(ids[0] || "")}" placeholder="Repair number, or customer and device (e.g. Tina iPhone)" />`}
      <label class="field-label">Note</label>
      <textarea class="text-input" rows="4" maxlength="2000" data-note-text>${esc(plainNote(msgEl.dataset.raw || ""))}</textarea>
      <p class="orin-fine">Saved as an internal note on the repair (never on the invoice), starting “Sorin:”.</p>
      <div class="orin-note-choices" data-note-choices hidden></div>
      <p class="orin-error" data-note-error hidden></p>
      <div class="orin-note-actions">
        <button type="button" class="ghost-btn" data-note-cancel>Cancel</button>
        <button type="button" class="primary-btn" data-note-save>Save note</button>
      </div>`;
    msgEl.appendChild(editor);
    const field = editor.querySelector("[data-note-repair]");
    (field.value ? editor.querySelector("textarea") : field).focus();
  }

  async function submitNote(editor) {
    if (!editor || editor.dataset.busy) return;
    const repair = editor.querySelector("[data-note-repair]").value.trim();
    const note = editor.querySelector("[data-note-text]").value.trim();
    const errEl = editor.querySelector("[data-note-error]");
    const choices = editor.querySelector("[data-note-choices]");
    const showError = (text) => { errEl.textContent = text; errEl.hidden = !text; };
    if (!repair) { showError("Which repair should this go on?"); return; }
    if (!note) { showError("Write the note first."); return; }
    showError("");
    editor.dataset.busy = "1";
    const btn = editor.querySelector("[data-note-save]");
    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      const result = await post({ action: "saveNote", repair, note });
      if (result.choices) {
        choices.hidden = false;
        choices.innerHTML = `<p class="orin-fine">Several repairs match — which one?</p>` + result.choices.map((c) =>
          `<button type="button" class="ghost-btn orin-note-choice" data-note-pick="${esc(c.id)}">${esc(c.customer || "Repair")} · ${esc(c.device || "")} <small>${esc(c.status || "")}</small></button>`).join("");
        return;
      }
      const msgEl = editor.closest(".orin-msg");
      editor.outerHTML = `<p class="orin-note-saved">✓ Note saved to <a href="#" class="orin-repair-link" data-repair="${esc(result.repair.id)}">${esc(result.repair.customer || "repair")}'s ${esc(result.repair.device || "repair")}</a>.</p>`;
      const saveBtn = msgEl?.querySelector("[data-save-note]");
      if (saveBtn) saveBtn.textContent = "Save another note";
      window.RPC_TOAST?.("Note saved to the repair.", { tone: "success" });
      sorinChanged(["tickets"]);
    } catch (err) {
      showError(err.message || "The note couldn't be saved.");
    } finally {
      delete editor.dataset.busy;
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Save note"; }
    }
  }

  // ---- Conversations --------------------------------------------------------------
  async function loadConversations() {
    const list = $("orinConversations");
    if (!list) return;
    try {
      const { conversations } = await post({ action: "conversations", query: $("orinSearch").value.trim() });
      list.innerHTML = conversations.length
        ? conversations.map((c) => `<div class="orin-conv${c.id === conversationId ? " is-active" : ""}" data-conv="${esc(c.id)}">
            <button type="button" class="orin-conv-open" data-open="${esc(c.id)}">${esc(c.title || "Conversation")}</button>
            <button type="button" class="orin-conv-del" data-del="${esc(c.id)}" aria-label="Delete conversation">×</button></div>`).join("")
        : `<p class="orin-conv-empty">No conversations yet.</p>`;
    } catch (_) { list.innerHTML = ""; }
  }
  async function onConversationClick(e) {
    const del = e.target.closest("[data-del]");
    if (del) {
      if (!confirm("Delete this conversation?")) return;
      await post({ action: "deleteConversation", id: del.dataset.del }).catch(() => {});
      if (del.dataset.del === conversationId) { conversationId = ""; renderEmpty(); }
      loadConversations();
      return;
    }
    const open = e.target.closest("[data-open]");
    if (!open || busy) return;
    openConversationById(open.dataset.open);
  }
  // Shows an earlier conversation in the chat (the list's tap, and the command bar's "open in chat").
  async function openConversationById(id) {
    if (!id || busy) return;
    try {
      const { messages } = await post({ action: "conversation", id });
      setReplyQuote("");
      closeReplyMenu();
      conversationId = id;
      askedHistory = messages.filter((m) => m.role === "user").map((m) => m.content);
      recallIndex = askedHistory.length;
      $("orinThread").innerHTML = "";
      for (const m of messages) {
        if (m.role === "user") addUserMessage(m.content, { quote: m.meta?.page?.replyQuote || "", mentions: m.meta?.page?.mentions, id: m.meta?.live ? "" : m.id });
        else {
          const { body: past, next } = splitNext(m.content);
          const el = addMessage("assistant", `<div class="orin-body">${renderMarkdown(past)}</div>${footerHtml({ model: m.model, tier: m.meta?.tier, reason: m.meta?.reason, busyFallback: m.meta?.busyFallback, costUsd: m.costUsd })}`);
          if (m.meta?.invoiceDeliveryReceipt) {
            const receipt = m.meta.invoiceDeliveryReceipt;
            const line = document.createElement("p");
            line.className = "orin-note-saved";
            line.textContent = `Invoice ${receipt.number} emailed to ${[].concat(receipt.to).join(", ")}.`;
            el.appendChild(line);
          } else if (m.meta?.invoiceDeliveryDraft) {
            el.appendChild(moneyChangeCard(m.meta.invoiceDeliveryDraft));
          }
          el.dataset.raw = past;
          el.dataset.next = JSON.stringify(next);
          el.dataset.tools = JSON.stringify(m.meta?.tools || []);
        }
      }
      // A reopened conversation offers the last answer's next steps again.
      const last = [...$("orinThread").querySelectorAll(".orin-msg-assistant")].pop();
      if (last?.dataset.next) last.insertAdjacentHTML("beforeend", nextChipsHtml(JSON.parse(last.dataset.next), JSON.parse(last.dataset.tools || "[]")));
      loadConversations();
      closeHistoryOnPhone();
    } catch (err) { window.RPC_TOAST?.("Couldn't open it: " + err.message); }
  }

  // ---- Admin Mode & settings -------------------------------------------------------
  async function openModelSwitch(trigger) {
    if (!trigger || trigger.hidden || trigger.disabled || !ownerPin() || $("orinModelDialog")) return;
    trigger.disabled = true;
    try {
      const { settings, openaiChoices } = await post({ action: "getSettings" });
      if (!ownerPin() || $("orinModelDialog")) return;
      const dialog = document.createElement("dialog");
      dialog.id = "orinModelDialog";
      dialog.className = "orin-model-dialog";
      dialog.setAttribute("aria-labelledby", "orinModelDialogTitle");
      const models = (tier) => openaiChoices.map((m) => `<option value="${esc(m.id)}" ${settings.openaiModels[tier] === m.id ? "selected" : ""}>${esc(m.label)} · US$${m.input.toFixed(2)} in / US$${m.output.toFixed(2)} out per million tokens</option>`).join("");
      dialog.innerHTML = `<form>
        <h3 id="orinModelDialogTitle">Switch model</h3>
        <p class="orin-fine">Changes apply to Sorin for the whole shop.</p>
        <label>AI service<select name="provider" class="text-input" autofocus>
          ${[["gemini", "Google Gemini (free tier)"], ["anthropic", "Anthropic Claude (paid)"], ["openai", "OpenAI GPT (paid)"], ["openrouter", "OpenRouter (DeepSeek, Gemini, Qwen, GPT)"]].map(([id, label]) => `<option value="${id}" ${settings.provider === id ? "selected" : ""}>${label}</option>`).join("")}
        </select></label>
        <div class="orin-model-tiers" data-model-tiers>
          <label>Fast model<select name="fast" class="text-input">${models("fast")}</select></label>
          <label>Advanced model<select name="advanced" class="text-input">${models("advanced")}</select></label>
        </div>
        <div class="orin-model-tiers" data-or-tiers hidden>
          <label>Fast model id<input name="orFast" class="text-input" autocomplete="off" spellcheck="false" placeholder="e.g. deepseek/deepseek-chat" value="${esc((settings.openrouterModels || {}).fast || "")}" /></label>
          <label>Advanced model id<input name="orAdvanced" class="text-input" autocomplete="off" spellcheck="false" placeholder="e.g. google/gemini-2.5-flash" value="${esc((settings.openrouterModels || {}).advanced || "")}" /></label>
          <p class="orin-fine">Model ids from OpenRouter. The full list with prices is in Sorin settings → AI &amp; budget.</p>
        </div>
        <p class="orin-error" role="alert" hidden></p>
        <div class="form-actions"><button type="button" class="ghost-btn" data-model-cancel>Cancel</button><button type="submit" class="primary-btn">Save</button></div>
      </form>`;
      const form = dialog.querySelector("form");
      const { provider, fast, advanced, orFast, orAdvanced } = form.elements;
      const showTiers = () => {
        form.querySelector("[data-model-tiers]").hidden = provider.value !== "openai";
        form.querySelector("[data-or-tiers]").hidden = provider.value !== "openrouter";
      };
      provider.onchange = showTiers;
      showTiers();
      const cancel = dialog.querySelector("[data-model-cancel]");
      cancel.onclick = () => dialog.close();
      dialog.addEventListener("cancel", (event) => { if (cancel.disabled) event.preventDefault(); });
      dialog.addEventListener("close", () => { dialog.remove(); const opener = $(trigger.id); if (opener && !opener.hidden) opener.focus(); });
      form.onsubmit = async (event) => {
        event.preventDefault();
        const button = form.querySelector('[type="submit"]');
        if (button.disabled) return;
        cancel.disabled = button.disabled = true;
        const error = form.querySelector('[role="alert"]');
        error.hidden = true;
        try {
          await post({ action: "saveSettings", settings: { provider: provider.value, ...(provider.value === "openai" ? { openaiModels: { fast: fast.value, advanced: advanced.value } } : {}), ...(provider.value === "openrouter" ? { openrouterModels: { fast: orFast.value.trim(), advanced: orAdvanced.value.trim() } } : {}) } });
          dialog.close();
          window.dispatchEvent(new Event("rpc-orin-model-change"));
          if ($("orinBanner")) await refreshStatus();
          window.RPC_TOAST?.("Sorin model settings updated.", { tone: "success" });
        } catch (err) { error.textContent = err.message; error.hidden = false; }
        finally { cancel.disabled = button.disabled = false; }
      };
      document.body.appendChild(dialog);
      dialog.showModal();
    } catch (err) { window.RPC_TOAST?.(err.message); }
    finally { trigger.disabled = false; }
  }

  // Asks for the owner PIN; true once Admin Mode is on.
  async function unlockOwner() {
    if (status && !status.ownerPinSet) { await createOwnerPin(); return status?.role === "owner"; }
    const pin = prompt("Owner PIN — unlocks Admin Mode on this device for 12 hours:");
    if (!pin) return false;
    setOwnerPin(pin.trim());
    await refreshStatus();
    window.dispatchEvent(new Event("rpc-owner-mode-change"));
    if (status?.role !== "owner") { window.RPC_TOAST?.("Wrong owner PIN."); return false; }
    renderThinkControl();
    loadConversations();
    return true;
  }

  async function toggleOwner() {
    if (status?.role === "owner") {
      setOwnerPin("");
      setReplyQuote("");
      closeReplyMenu();
      renderThinkControl();
      window.dispatchEvent(new Event("rpc-owner-mode-change"));
      await refreshStatus();
      // What the owner was told stays with Admin Mode: staff start afresh.
      conversationId = "";
      renderEmpty();
      loadConversations();
      return;
    }
    if (status && !status.ownerPinSet) { await createOwnerPin(); return; }
    const pin = prompt("Owner PIN — unlocks financial analysis on this device for 12 hours:");
    if (!pin) return;
    setOwnerPin(pin.trim());
    await refreshStatus();
    window.dispatchEvent(new Event("rpc-owner-mode-change"));
    if (status?.role !== "owner") window.RPC_TOAST?.("Wrong owner PIN.");
    else {
      // The conversation on screen carries on in Admin Mode (the server lets
      // the owner continue this device's staff conversations).
      if (!$("orinThread").querySelector(".orin-msg")) renderEmpty();
      loadConversations();
    }
  }

  // First time: nobody has an owner PIN yet, so Sorin's Admin Mode (and device
  // permissions) are off. Creating one turns both on.
  async function createOwnerPin() {
    if (!confirm("Create an owner PIN?\n\nIt unlocks Admin Mode in Sorin and Settings → Devices. Creating it also turns device permissions on, so other devices only see what you allow.")) return;
    const pin = (prompt("Choose an owner PIN (at least 4 characters — different from the team PIN):") || "").trim();
    if (!pin) return;
    if ((prompt("Type the new owner PIN again to confirm:") || "").trim() !== pin) { window.RPC_TOAST?.("The two PINs didn't match."); return; }
    try {
      await post({ action: "setOwnerPin", newOwnerPin: pin });
      setOwnerPin(pin);
      await refreshStatus();
      window.dispatchEvent(new Event("rpc-owner-mode-change"));
      window.RPC_TOAST?.("Owner PIN created — Admin Mode is on.", { tone: "success" });
      renderEmpty();
    } catch (err) { window.RPC_TOAST?.(err.message || "Couldn't create the owner PIN."); }
  }

  // Sorin settings are split into tabs; the last one opened is reopened.
  const SETTINGS_TABS = [["usage", "Usage"], ["ai", "AI & budget"], ["voice", "Voice"], ["display", "Display"], ["shortcuts", "Shortcuts"], ["suppliers", "Suppliers"], ["permissions", "What Sorin can change"], ["reports", "Scheduled reports"], ["security", "Owner PIN"]];
  let settingsTab = "usage";
  const supplierRow = (x) => `<div class="orin-sup-row">
      <input class="text-input" data-sup-name maxlength="60" placeholder="Name, e.g. MobileSentrix" aria-label="Supplier name" value="${esc(x.name || "")}" />
      <input class="text-input" data-sup-sender maxlength="120" placeholder="mobilesentrix.com or orders@supplier.com" aria-label="Supplier email or domain" value="${esc(x.sender || "")}" autocapitalize="off" spellcheck="false" />
      <button type="button" class="ghost-btn orin-sup-remove" data-sup-remove aria-label="Remove supplier">×</button>
    </div>`;
  const quickReplyRow = (x) => `<div class="orin-qr-row">
      <input class="text-input" data-qr-name maxlength="40" placeholder="Shortcut name, e.g. thanks" aria-label="Shortcut name" value="${esc(x.name || "")}" />
      <textarea class="text-input" data-qr-text rows="2" maxlength="2000" placeholder="The text it puts in the chat box" aria-label="Shortcut text">${esc(x.text || "")}</textarea>
      <button type="button" class="ghost-btn orin-sup-remove" data-qr-remove aria-label="Remove shortcut">×</button>
    </div>`;
  const readQuickReplies = () => [...document.querySelectorAll("#orinQrList .orin-qr-row")]
    .map((r) => ({ name: r.querySelector("[data-qr-name]").value.trim(), text: r.querySelector("[data-qr-text]").value.trim() }))
    .filter((x) => x.name || x.text);
  const readSuppliers = () => [...document.querySelectorAll("#orinSupList .orin-sup-row")]
    .map((r) => ({ name: r.querySelector("[data-sup-name]").value.trim(), sender: r.querySelector("[data-sup-sender]").value.trim() }))
    .filter((x) => x.sender);

  // ---- OpenRouter models (Sorin settings → AI & budget) ----------------------------------
  // OpenRouter's public model list, loaded live in the browser so the choices are always
  // current: Gemini, DeepSeek, Qwen and GPT models that can use tools (Sorin needs tools)
  // models with their prices. Any other model can be typed as an id.
  let openRouterCatalog = null;
  const OR_PER_MILLION = (v) => Math.round(Number(v || 0) * 1e6 * 1000) / 1000;
  async function loadOpenRouterModels(s) {
    const selects = ["fast", "advanced"].map((t) => $("orinSetOr_" + t)).filter(Boolean);
    if (!selects.length) return;
    try {
      if (!openRouterCatalog) {
        const res = await fetch("https://openrouter.ai/api/v1/models");
        if (!res.ok) throw new Error("HTTP " + res.status);
        const list = (await res.json()).data || [];
        const tools = (m) => Array.isArray(m.supported_parameters) && m.supported_parameters.includes("tools");
        // Four makers to choose from, cheapest first. "batch" versions are for slow bulk jobs, so they're left out.
        const family = (re, max, keepBatch) => list.filter((m) => re.test(m.id) && !String(m.id).endsWith(":free") && !new RegExp(keepBatch ? "image|audio|search|deep-research|codex" : "batch|image|audio|search|deep-research|codex", "i").test(`${m.id} ${m.name}`)
            && tools(m) && Number(m.pricing?.prompt) > 0)
          .sort((a, b) => Number(a.pricing.prompt) - Number(b.pricing.prompt)).slice(0, max);
        const gemini = family(/^google\/gemini/, 10);
        const deepseek = family(/^deepseek\//, 12, true);
        const qwen = family(/^qwen\//, 10);
        const gpt = family(/^openai\/gpt-/, 10);
        openRouterCatalog = { gemini, deepseek, qwen, gpt, byId: new Map(list.map((m) => [m.id, m])) };
      }
      const { gemini, deepseek, qwen, gpt } = openRouterCatalog;
      const saved = s.openrouterModels || {};
      for (const sel of selects) {
        const tier = sel.dataset.orTier;
        // Suggested picks: a cheap model for everyday questions, the cheapest Gemini for Think harder.
        const pick = saved[tier] || (tier === "fast" ? deepseek[0]?.id || gemini[0]?.id : gemini[0]?.id) || "";
        const opt = (m, label) => `<option value="${esc(m.id)}" ${m.id === pick ? "selected" : ""}>${esc(label)}</option>`;
        const paid = (m) => opt(m, `${m.name || m.id} — US$${OR_PER_MILLION(m.pricing.prompt)} in / US$${OR_PER_MILLION(m.pricing.completion)} out per million tokens`);
        sel.innerHTML = `<option value="">Choose a model…</option>`
          + (gemini.length ? `<optgroup label="Google Gemini">${gemini.map(paid).join("")}</optgroup>` : "")
          + (deepseek.length ? `<optgroup label="DeepSeek">${deepseek.map(paid).join("")}</optgroup>` : "")
          + (qwen.length ? `<optgroup label="Qwen">${qwen.map(paid).join("")}</optgroup>` : "")
          + (gpt.length ? `<optgroup label="OpenAI GPT">${gpt.map(paid).join("")}</optgroup>` : "")
          + (pick && ![...gemini, ...deepseek, ...qwen, ...gpt].some((m) => m.id === pick) ?`<optgroup label="Typed model"><option value="${esc(pick)}" selected>${esc(pick)}</option></optgroup>` : "");
        const box = $("orinSetOrId_" + tier);
        if (box && !box.value) box.value = pick;
        sel.onchange = () => { if (box) box.value = sel.value; };
      }
    } catch (err) {
      for (const sel of selects) sel.innerHTML = `<option value="">Couldn't load OpenRouter's list — type a model id below</option>`;
    }
  }
  // What Save sends for OpenRouter: the model per tier, and its price from the list
  // (used only to hold budget before a call; the real cost is counted after).
  function openRouterChoice() {
    if (!$("orinOrModels")) return {};
    const models = {};
    const pricing = {};
    for (const tier of ["fast", "advanced"]) {
      const id = ($("orinSetOrId_" + tier)?.value || "").trim();
      models[tier] = id;
      const m = openRouterCatalog?.byId.get(id);
      if (m?.pricing) pricing[id] = { input: OR_PER_MILLION(m.pricing.prompt), output: OR_PER_MILLION(m.pricing.completion) };
    }
    return { openrouterModels: models, ...(Object.keys(pricing).length ? { openrouterPricing: pricing } : {}) };
  }

  // The line under "AI service" for the chosen service.
  function providerNote(provider) {
    if (provider === "gemini") return "Free: no charge, but a limited number of questions per minute and per day. On Gemini's free tier Google may use what's sent to improve its products, so Sorin never sends phone numbers or emails.";
    if (provider === "openrouter") return "One OpenRouter key reaches many models. Free ones cost nothing but are rate-limited; paid ones are counted against the monthly budget below at the cost OpenRouter reports. Sorin never sends phone numbers or emails.";
    return "Paid per use, counted against the monthly budget below.";
  }

  async function openSettings() {
    let data;
    try {
      const [s, u, g] = await Promise.all([post({ action: "getSettings" }), post({ action: "usage" }), post({ action: "gmailStatus" }).catch(() => ({ gmail: null }))]);
      data = { ...s, ...u, gmail: g.gmail };
    } catch (err) { window.RPC_TOAST?.("Couldn't load Sorin settings: " + err.message); return; }
    const s = data.settings;
    const b = data.budget;
    const models = data.models || (s.provider === "gemini" ? s.geminiModels : { fast: [s.models.fast], advanced: [s.models.advanced] });
    const pctUsed = Math.min(100, Math.round(b.fraction * 100));
    const rows = (list) => list.length ? list.map((g) => `<tr><td>${esc(modelName(g.key))}</td><td>${g.requests}</td><td>US$${g.costUsd.toFixed(3)}</td></tr>`).join("") : `<tr><td colspan="3">No requests yet this month.</td></tr>`;
    let modal = $("orinSettingsModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "orinSettingsModal";
      modal.className = "modal-backdrop";
      document.body.appendChild(modal);
      modal.addEventListener("click", (e) => { if (e.target === modal || e.target.closest("[data-orin-close]")) modal.hidden = true; });
    }
    const catalog = data.permissionCatalog || [];
    const levels = [["everyone", "Everyone"], ["owner", "Owner only"], ["off", "Off"]];
    const groups = new Map();
    for (const permission of catalog) {
      if (!groups.has(permission.group)) groups.set(permission.group, []);
      groups.get(permission.group).push(permission);
    }
    const permissionRow = (permission) => {
      const { key, label, hint, parent, ownerOnly } = permission;
      const level = s.permissions?.[key] ?? permission.default;
      const id = "orinPerm_" + esc(key);
      const control = ownerOnly
        ? `<label class="reclaim-toggle"><input type="checkbox" id="${id}" ${level === "owner" ? "checked" : ""} /><span><strong>${esc(label)}</strong><small>${esc(hint)} Owner only.</small></span></label>`
        : `<div class="orin-perm-row"><label for="${id}"><strong>${esc(label)}</strong><small>${esc(hint)}</small></label>
          <span class="select-wrap"><select class="text-input select-input" id="${id}">${levels.map(([value, title]) => `<option value="${value}" ${value === level ? "selected" : ""}>${title}</option>`).join("")}</select></span></div>`;
      const row = parent ? `<div class="orin-perms-sub" id="${id}_row">${control}</div>` : control;
      const words = [permission.group, label, hint, ownerOnly ? "owner only" : ""].join(" ").toLowerCase();
      return `<div class="orin-perm-item" data-perm-text="${esc(words)}">${row}</div>`;
    };
    modal.innerHTML = `
      <div class="modal-panel orin-settings-panel" role="dialog" aria-modal="true" aria-labelledby="orinSettingsTitle">
        <div class="modal-header"><div><p class="modal-eyebrow">Sorin</p><h3 id="orinSettingsTitle">Settings &amp; usage</h3></div>
          <button type="button" class="modal-close" data-orin-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button></div>
        <div class="orin-tabs" role="tablist" aria-label="Sorin settings sections">
          ${SETTINGS_TABS.map(([key, label]) => `<button type="button" class="orin-tab" role="tab" data-orin-tab-btn="${key}" aria-selected="${key === settingsTab}">${label}</button>`).join("")}
        </div>
        <div class="modal-body orin-settings-body">
          <section data-orin-tab="usage">
            <p class="field-label">This month (${esc(b.period)})</p>
            <div class="orin-budget-bar" role="progressbar" aria-valuenow="${pctUsed}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pctUsed}%" class="${b.level !== "ok" ? "is-" + esc(b.level) : ""}"></span></div>
            <p class="orin-budget-line"><strong>US$${b.usedUsd.toFixed(2)}</strong> of US$${b.limitUsd.toFixed(2)} used · US$${b.remainingUsd.toFixed(2)} left · resets ${esc(b.resetsOn)}</p>
            <p class="orin-budget-line">Average US$${b.averageDailyUsd.toFixed(3)}/day → about <strong>US$${b.projectedMonthUsd.toFixed(2)}</strong> this month${b.projectedToExceed ? ` — on course to run out${b.projectedExhaustionDate ? " around " + esc(b.projectedExhaustionDate) : ""}` : ""}.</p>
            <table class="orin-table orin-usage-table"><thead><tr><th>Model</th><th>Requests</th><th>Cost</th></tr></thead><tbody>${rows(data.usage.byModel)}</tbody></table>
            ${data.usage.cacheHitRate != null ? `<p class="orin-budget-line">Reused from the AI's prompt cache this month: <strong>${data.usage.cacheHitRate}%</strong> of the text sent — billed at a fraction of the normal rate.</p>` : ""}
            ${s.provider === "openai" && data.openAiBudget ? `<p class="orin-budget-line">OpenAI across all months: <strong>US$${data.openAiBudget.usedUsd.toFixed(2)}</strong> of US$${data.openAiBudget.limitUsd.toFixed(2)} used or reserved.</p>` : ""}
            <p class="orin-fine">${s.provider === "gemini"
              ? "On Gemini's free tier every request is US$0 — the budget only matters if you switch to a paid key or to a paid provider."
              : "Sorin estimates costs from the provider’s reported token usage. Check the provider dashboard for the billed amount."}</p>
          </section>
          <section class="orin-settings-form" data-orin-tab="ai">
            <label class="reclaim-toggle"><input type="checkbox" id="orinSetEnabled" ${s.enabled ? "checked" : ""} /><span><strong>Sorin is on</strong><small>Switch off to stop all AI requests at once. Nothing else in the app changes.</small></span></label>
            <label class="field-label" for="orinSetProvider">AI service</label>
            <div class="select-wrap"><select id="orinSetProvider" class="text-input select-input">
              <option value="gemini" ${s.provider === "gemini" ? "selected" : ""}>Google Gemini — free tier (uses GEMINI_API_KEY)</option>
              <option value="anthropic" ${s.provider === "anthropic" ? "selected" : ""}>Anthropic Claude — paid (uses ANTHROPIC_API_KEY)</option>
              <option value="openai" ${s.provider === "openai" ? "selected" : ""}>OpenAI — GPT models, paid (uses OPENAI_API_KEY)</option>
              <option value="openrouter" ${s.provider === "openrouter" ? "selected" : ""}>OpenRouter — free or paid models from many makers (uses OPENROUTER_API_KEY)</option>
            </select></div>
            <p class="orin-fine" id="orinProviderNote">${providerNote(s.provider)}</p>
            <div class="orin-openai-models" id="orinOpenAiModels" ${s.provider === "openai" ? "" : "hidden"}>
              ${["fast", "advanced"].map((tier) => `<label class="field-label" for="orinSetOpenAi_${tier}">OpenAI model for ${tier === "fast" ? "Fast" : "Advanced"}</label>
              <div class="select-wrap"><select id="orinSetOpenAi_${tier}" class="text-input select-input">
                ${(data.openaiChoices || []).map((m) => `<option value="${esc(m.id)}" ${(s.openaiModels || {})[tier] === m.id ? "selected" : ""}>${esc(m.label)} — US$${m.input.toFixed(2)} in / US$${m.output.toFixed(2)} out per million tokens</option>`).join("")}
              </select></div>`).join("")}
              <p class="orin-fine">GPT-6 Luna is OpenAI's most affordable GPT-6 model. Sorin switches to Gemini when the next OpenAI call would exceed its cumulative US$20 limit (all OpenAI models together). This limit does not reset monthly.</p>
            </div>
            <!-- OpenRouter: pick a model per tier from OpenRouter's live list, or type any model id. -->
            <div class="orin-openai-models orin-or-models" id="orinOrModels" ${s.provider === "openrouter" ? "" : "hidden"}>
              ${["fast", "advanced"].map((tier) => `<label class="field-label" for="orinSetOr_${tier}">OpenRouter model for ${tier === "fast" ? "Fast (everyday questions)" : "Advanced (Think harder)"}</label>
              <div class="select-wrap"><select id="orinSetOr_${tier}" class="text-input select-input" data-or-tier="${tier}"><option value="">Loading OpenRouter's models…</option></select></div>
              <input id="orinSetOrId_${tier}" class="text-input orin-or-id" data-or-tier="${tier}" autocomplete="off" spellcheck="false" placeholder="or type a model id, e.g. google/gemini-2.5-flash" value="${esc((s.openrouterModels || {})[tier] || "")}" aria-label="OpenRouter model id for ${tier}" />`).join("")}
              <p class="orin-fine" id="orinOrNote">Free models (marked Free) cost nothing but are rate-limited and slower at busy times. Paid models are charged by OpenRouter and counted against the monthly budget below, at the cost OpenRouter reports for each answer.</p>
            </div>
            <label class="field-label" for="orinSetBudget">Monthly AI budget (US$)</label>
            <input id="orinSetBudget" class="text-input" type="number" min="0" max="20" step="0.01" value="${s.monthlyBudgetUsd}" />
            <p class="orin-fine">Models: ${esc(models.fast.map(modelName).join(" → "))} (Fast) · ${esc(models.advanced.map(modelName).join(" → "))} (Advanced). ${data.connected ? "Connected." : `Not connected — ${esc(data.keyName)} isn't set on the server.`}${data.environmentDisabled ? " Switched off on the server (ORIN_DISABLED)." : ""}</p>
          </section>
          <section class="orin-settings-form" data-orin-tab="voice">
            <label class="field-label" for="orinSetVoiceEngine">Spoken voice</label>
            <div class="select-wrap"><select id="orinSetVoiceEngine" class="text-input select-input">
              <option value="gemini" ${s.voice.engine === "gemini" ? "selected" : ""}>Gemini voice — natural, free tier</option>
              <option value="device" ${s.voice.engine === "device" ? "selected" : ""}>This device's own voice</option>
            </select></div>
            <div class="orin-voice-pick" id="orinVoicePick" ${s.voice.engine === "gemini" ? "" : "hidden"}>
              <div class="select-wrap"><select id="orinSetVoice" class="text-input select-input" aria-label="Gemini voice">
                ${(data.voices || []).map((v) => `<option value="${esc(v.name)}" ${s.voice.name === v.name ? "selected" : ""}>${esc(v.name)} — ${esc(v.style)}</option>`).join("")}
              </select></div>
              <button type="button" class="ghost-btn" id="orinVoiceSample"><svg class="icon"><use href="#i-speaker"></use></svg>Play sample</button>
            </div>
            <label class="reclaim-toggle"><input type="checkbox" id="orinSetHold" ${localStorage.getItem("rpc_hold_dictate") === "0" ? "" : "checked"} /><span><strong>Hold ${/Mac|iPhone|iPad/i.test(navigator.platform || "") ? "⌘" : "Ctrl"} to dictate (this device)</strong><small>Click the Sorin chat box, hold the key while speaking, then release it to insert your words. Saved on this device straight away.</small></span></label>
            <label class="reclaim-toggle"><input type="checkbox" id="orinSetLive" ${s.voice.realtime ? "checked" : ""} /><span><strong>Real-time voice (Gemini Live)</strong><small>Voice mode talks with Gemini's live voice model: answers start almost instantly and you can interrupt by talking. Off uses standard turn-by-turn voice. OpenAI always uses standard voice, so spoken questions follow the selected AI service.</small></span></label>
            <p class="orin-fine" id="orinVoiceNote">${data.geminiVoiceReady
              ? "Gemini voices are free on the free tier but limited per minute and per day. When the limit is reached, Sorin reads with the device's voice until it resets."
              : "The Gemini voice needs GEMINI_API_KEY on the server — until then Sorin uses the device's voice."}</p>
          </section>
          <section class="orin-settings-form" data-orin-tab="display">
            <label class="reclaim-toggle"><input type="checkbox" id="orinSetNotes" ${notesPanel === "removed" ? "" : "checked"} /><span><strong>Notes (this device)</strong><small>Your private notes beside the chat. Turn off to remove the panel and its button; what you've written is kept on this device.</small></span></label>
          </section>
          <section class="orin-settings-form orin-qr-settings" data-orin-tab="shortcuts" aria-labelledby="orinQrTitle">
            <h4 id="orinQrTitle">Saved shortcuts</h4>
            <p class="orin-fine">Like WhatsApp quick replies: type <kbd>/</kbd> in the Sorin chat box and start typing a shortcut's name (or press <kbd>/</kbd> anywhere you aren't typing, or tap <strong>Shortcuts</strong> under the chat box), pick one, and its text goes in where you're typing. If nothing matches, the list closes and "/" stays as typed. Everyone using Sorin can use them; only the owner can change them here.</p>
            <div class="orin-qr-list" id="orinQrList">
              ${(s.quickReplies || []).map(quickReplyRow).join("")}
            </div>
            <p class="orin-fine" id="orinQrEmpty" ${(s.quickReplies || []).length ? "hidden" : ""}>No shortcuts yet.</p>
            <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinQrAdd">+ Add shortcut</button></div>
            <p class="orin-fine">Saved with the Save button below. Up to 50.</p>
          </section>
            <section class="orin-settings-form orin-supplier" data-orin-tab="suppliers" aria-labelledby="orinSupplierTitle">
              <h4 id="orinSupplierTitle">Supplier emails</h4>
              <p class="orin-fine">Link your Gmail (read-only) and Sorin spots order emails from your suppliers, converts the total to TTD and checks whether the expense is recorded. It suggests the expense — nothing is saved until you confirm. Admin Mode only.</p>
              ${!data.gmail ? `<p class="orin-fine">Gmail status isn't available on this device.</p>`
                : !data.gmail.configured ? `<p class="orin-fine"><strong>One-time setup:</strong> paste the Client ID and Client secret from the Google sign-in app you created (Google Cloud → Credentials → OAuth client). Its redirect address must be <code>${esc(ORIN_URL)}</code>. The secret is stored encrypted and never shown again.</p>
                    <label class="field-label" for="orinGoogleId">Google Client ID</label>
                    <input id="orinGoogleId" class="text-input" type="text" autocomplete="off" spellcheck="false" placeholder="1234567890-abc….apps.googleusercontent.com" />
                    <label class="field-label" for="orinGoogleSecret">Google Client secret</label>
                    <input id="orinGoogleSecret" class="text-input" type="password" autocomplete="off" spellcheck="false" />
                    <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinGoogleSave">Save Google details</button></div>`
                : data.gmail.connected ? `<p class="orin-fine">✓ Connected to <strong>${esc(data.gmail.email || "Gmail")}</strong> (read-only).</p>
                    <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinSupplierScan">Check now</button> <button type="button" class="ghost-btn" id="orinGmailOff">Disconnect Gmail</button></div>`
                : `<div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinGmailConnect">Connect Gmail</button></div>`}
              ${data.gmail?.source === "app" ? `<p class="orin-fine">Google sign-in details saved (Client ID ${esc(data.gmail.clientId.slice(0, 12))}…). <button type="button" class="ghost-btn" id="orinGoogleClear">Remove them</button></p>` : ""}
              <p class="orin-fine" id="orinSupplierMsg" role="status" hidden></p>
              <label class="reclaim-toggle"><input type="checkbox" id="orinSupEnabled" ${s.supplierMail?.enabled ? "checked" : ""} /><span><strong>Look for supplier orders</strong><small>Checks when you open Admin Mode (at most every 10 minutes) and once a day.</small></span></label>
              <p class="field-label" id="orinSupListLabel">Suppliers</p>
              <p class="orin-fine">The name is how the supplier shows on expenses and suggestions (e.g. MobileSentrix). Their mail can be a whole domain (mobilesentrix.com) or one address (orders@supplier.com).</p>
              <div class="orin-sup-list" id="orinSupList" aria-labelledby="orinSupListLabel">
                ${(s.supplierMail?.suppliers || []).map(supplierRow).join("")}
              </div>
              <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinSupAdd">+ Add supplier</button></div>
              <label class="field-label" for="orinSupDays">Look back (days)</label>
              <input id="orinSupDays" class="text-input" type="number" min="1" max="60" step="1" value="${esc(s.supplierMail?.lookbackDays ?? 30)}" />
              <label class="field-label" for="orinSupRate">US$ → TT$ rate</label>
              <input id="orinSupRate" class="text-input" type="number" min="0.01" max="1000" step="0.01" value="${esc(s.supplierMail?.rate ?? 7)}" />
              <p class="orin-fine">Saved with the Save button below. Gemini (free tier) reads each supplier email with phone numbers and email addresses removed.</p>
            </section>
            <section class="orin-settings-form orin-perms" data-orin-tab="permissions" aria-labelledby="orinPermsTitle">
              <h4 id="orinPermsTitle">What Sorin can change</h4>
              <p class="orin-fine">Sorin applies allowed routine edits when asked. Financial changes require an owner to save the draft.</p>
              <div class="orin-perm-search"><svg class="icon" aria-hidden="true"><use href="#i-search"></use></svg>
                <input type="search" id="orinPermSearch" class="text-input" placeholder="Search, e.g. prices, stock, invoice" aria-label="Search what Sorin can change" autocomplete="off" /></div>
              ${[...groups].map(([group, permissions]) => `<div class="orin-perm-groupbox" data-perm-group="${esc(group.toLowerCase())}"><p class="orin-perms-group">${esc(group)}</p>${permissions.map(permissionRow).join("")}</div>`).join("")}
              <p class="orin-fine" id="orinPermNone" hidden>Nothing matches. Try another word, like price, stock, repair or invoice.</p>
            </section>
          <section class="orin-settings-form orin-reports" data-orin-tab="reports" aria-labelledby="orinReportsTitle">
            <h4 id="orinReportsTitle">Scheduled reports</h4>
            <p class="orin-fine">Emails Sorin sends you on a schedule, around 6am, from the shop's email account (Settings → Email). Built straight from your records — no AI, so they're free and can't invent anything.</p>
            <div id="orinReportsList"><p class="orin-fine">Loading…</p></div>
            <div class="orin-report-form">
              <label class="field-label" for="orinReportKind">Report</label>
              <div class="select-wrap"><select id="orinReportKind" class="text-input select-input">
                <option value="briefing">Morning briefing — what needs attention today</option>
                <option value="weekly">Weekly summary — revenue, invoiced, expenses, what's unpaid</option>
              </select></div>
              <label class="field-label" for="orinReportFreq">How often</label>
              <div class="orin-report-when">
                <div class="select-wrap"><select id="orinReportFreq" class="text-input select-input"><option value="daily">Every day</option><option value="weekly">Once a week</option></select></div>
                <div class="select-wrap" id="orinReportDayWrap" hidden><select id="orinReportDay" class="text-input select-input" aria-label="Day of the week">
                  ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((d, i) => `<option value="${i}" ${i === 5 ? "selected" : ""}>${d}</option>`).join("")}
                </select></div>
              </div>
              <label class="field-label" for="orinReportTo">Send to</label>
              <input id="orinReportTo" class="text-input" type="email" multiple autocomplete="email" placeholder="you@example.com" />
              <p class="field-error" id="orinReportError" role="status" hidden></p>
              <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinReportAdd">Add report</button></div>
            </div>
          </section>
          <section class="orin-settings-form orin-pin-section" data-orin-tab="security" aria-labelledby="orinPinTitle">
            <h4 id="orinPinTitle">Owner PIN</h4>
            ${data.ownerPinSource === "server"
              ? `<p class="orin-fine">The owner PIN is set on the server (the OWNER_PIN setting), so it can only be changed there.</p>`
              : `<p class="orin-fine">The PIN that unlocks Admin Mode here and Settings → Devices. Changing it signs Admin Mode out on your other devices until they enter the new one.</p>
                 <label class="field-label" for="orinPinCurrent">Current PIN</label>
                 <input id="orinPinCurrent" class="text-input" type="password" inputmode="numeric" autocomplete="current-password" />
                 <label class="field-label" for="orinPinNew">New PIN <small>(at least 4 characters)</small></label>
                 <input id="orinPinNew" class="text-input" type="password" inputmode="numeric" autocomplete="new-password" />
                 <label class="field-label" for="orinPinConfirm">Confirm new PIN</label>
                 <input id="orinPinConfirm" class="text-input" type="password" inputmode="numeric" autocomplete="new-password" />
                 <p class="field-error" id="orinPinError" hidden></p>
                 <div><button type="button" class="ghost-btn" id="orinPinChange">Change owner PIN</button></div>`}
          </section>
          <p class="field-error" id="orinSettingsError" hidden></p>
        </div>
        <div class="modal-footer"><div class="form-actions">
          <button type="button" class="ghost-btn" data-orin-close>Close</button>
          <button type="button" class="primary-btn" id="orinSettingsSave">Save</button>
        </div></div>
      </div>`;
    modal.hidden = false;
    const supMsg = (text) => { const el = $("orinSupplierMsg"); el.textContent = text; el.hidden = !text; };
    if ($("orinGoogleSave")) $("orinGoogleSave").onclick = async () => {
      try {
        await post({ action: "gmailSaveCredentials", clientId: $("orinGoogleId").value, clientSecret: $("orinGoogleSecret").value });
        modal.hidden = true;
        window.RPC_TOAST?.("Saved. Reopen Sorin settings and tap Connect Gmail.", { tone: "success" });
      } catch (err) { supMsg(err.message); }
    };
    if ($("orinGoogleClear")) $("orinGoogleClear").onclick = async () => {
      if (!confirm("Remove the saved Google sign-in details? Gmail will be disconnected.")) return;
      try { await post({ action: "gmailClearCredentials" }); modal.hidden = true; window.RPC_TOAST?.("Google details removed.", { tone: "info" }); } catch (err) { supMsg(err.message); }
    };
    if ($("orinGmailConnect")) $("orinGmailConnect").onclick = async () => {
      try {
        const { url } = await post({ action: "gmailConnect" });
        window.open(url, "_blank", "noopener");
        supMsg("Approve on the Google page that opened, then reopen Sorin settings to see it connected.");
      } catch (err) { supMsg(err.message); }
    };
    if ($("orinGmailOff")) $("orinGmailOff").onclick = async () => {
      if (!confirm("Disconnect Gmail? Sorin will stop reading supplier emails.")) return;
      try { await post({ action: "gmailDisconnect" }); modal.hidden = true; window.RPC_TOAST?.("Gmail disconnected.", { tone: "info" }); } catch (err) { supMsg(err.message); }
    };
    if ($("orinSupplierScan")) $("orinSupplierScan").onclick = async () => {
      supMsg("Checking…");
      try {
        const r = await post({ action: "supplierScan", force: true });
        supMsg(r.skipped ? (r.message || "Nothing to check: " + r.skipped + ".") : `${r.found} supplier email${r.found === 1 ? "" : "s"} in the last ${s.supplierMail?.lookbackDays || 30} days; read ${r.scanned} new — ${r.newOrders} new order${r.newOrders === 1 ? "" : "s"} found.${(r.emails || []).length ? " " + r.emails.slice(0, 5).map((e) => `“${e.subject}” (${e.date}): ${e.outcome}`).join(" · ") : ""}`);
        if (r.newOrders > 0) lastSupplierScan = 0;
      } catch (err) { supMsg(err.message); }
    };
    if ($("orinPinChange")) $("orinPinChange").onclick = async () => {
      const err = $("orinPinError");
      const fail = (message) => { err.textContent = message; err.hidden = false; };
      err.hidden = true;
      const current = $("orinPinCurrent").value.trim();
      const next = $("orinPinNew").value.trim();
      if (!current) return fail("Enter the current owner PIN.");
      if (next.length < 4) return fail("The new owner PIN needs at least 4 characters.");
      if (next !== $("orinPinConfirm").value.trim()) return fail("The two new PINs don't match.");
      const btn = $("orinPinChange");
      btn.disabled = true;
      try {
        await post({ action: "setOwnerPin", currentOwnerPin: current, newOwnerPin: next });
        setOwnerPin(next);
        for (const id of ["orinPinCurrent", "orinPinNew", "orinPinConfirm"]) $(id).value = "";
        window.RPC_TOAST?.("Owner PIN changed.", { tone: "success" });
      } catch (e) { fail(e.message); } finally { btn.disabled = false; }
    };
    const showTab = (key) => {
      settingsTab = key;
      // Inline display too, so a section is hidden even before (or without) the stylesheet's rule.
      modal.querySelectorAll("[data-orin-tab]").forEach((el) => { const off = el.dataset.orinTab !== key; el.hidden = off; el.style.display = off ? "none" : ""; });
      modal.querySelectorAll("[data-orin-tab-btn]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.orinTabBtn === key)));
      modal.querySelector(".orin-settings-body").scrollTop = 0;
    };
    modal.querySelector(".orin-tabs").onclick = (e) => { const b = e.target.closest("[data-orin-tab-btn]"); if (b) showTab(b.dataset.orinTabBtn); };
    showTab(settingsTab);
    $("orinSupAdd").onclick = () => {
      $("orinSupList").insertAdjacentHTML("beforeend", supplierRow({ name: "", sender: "" }));
      $("orinSupList").lastElementChild.querySelector("[data-sup-name]").focus();
    };
    const syncQrEmpty = () => { $("orinQrEmpty").hidden = !!$("orinQrList").children.length; $("orinQrAdd").disabled = $("orinQrList").children.length >= 50; };
    $("orinQrAdd").onclick = () => {
      $("orinQrList").insertAdjacentHTML("beforeend", quickReplyRow({ name: "", text: "" }));
      $("orinQrList").lastElementChild.querySelector("[data-qr-name]").focus();
      syncQrEmpty();
    };
    $("orinQrList").onclick = (e) => { if (e.target.closest("[data-qr-remove]")) { e.target.closest(".orin-qr-row").remove(); syncQrEmpty(); } };
    syncQrEmpty();
    $("orinSupList").onclick = (e) => { if (e.target.closest("[data-sup-remove]")) e.target.closest(".orin-sup-row").remove(); };
    $("orinSetProvider").addEventListener("change", () => {
      $("orinOpenAiModels").hidden = $("orinSetProvider").value !== "openai";
      $("orinOrModels").hidden = $("orinSetProvider").value !== "openrouter";
      $("orinProviderNote").textContent = providerNote($("orinSetProvider").value);
      if ($("orinSetProvider").value === "openrouter") loadOpenRouterModels(s);
    });
    if (s.provider === "openrouter") loadOpenRouterModels(s);
    // ---- Scheduled reports ----
    const reportError = (msg) => { const el = $("orinReportError"); el.textContent = msg || ""; el.hidden = !msg; };
    const drawReports = (out) => {
      const list = $("orinReportsList");
      if (!list) return;
      if (!out.ok) { list.innerHTML = `<p class="field-error">${esc(out.error || "Couldn't load the reports.")}</p>`; return; }
      list.innerHTML = (out.canSend ? "" : `<p class="field-error">No email account is set up to send from yet — add one in Settings → Email first.</p>`)
        + (out.reports.length ? out.reports.map((r) => `<div class="orin-report-row">
            <div><strong>${esc(r.label)}</strong><small>To ${esc(r.to.join(", "))}${r.lastSent ? ` · last sent ${esc(r.lastSent)}` : " · not sent yet"}${r.lastError ? ` · <span class="field-error">last attempt failed: ${esc(r.lastError)}</span>` : ""}</small></div>
            <div class="orin-report-actions"><button type="button" class="ghost-btn" data-report-send="${esc(r.id)}">Send now</button><button type="button" class="ghost-btn" data-report-del="${esc(r.id)}">Remove</button></div>
          </div>`).join("") : `<p class="orin-fine">No scheduled reports yet.</p>`);
    };
    const loadReports = async () => { try { drawReports(await post({ action: "listReports" })); } catch (err) { drawReports({ ok: false, error: err.message }); } };
    if (ownerPin()) loadReports(); else $("orinReportsList").innerHTML = `<p class="orin-fine">Tap Admin Mode to set up scheduled reports.</p>`;
    $("orinReportFreq").onchange = (e) => { $("orinReportDayWrap").hidden = e.target.value !== "weekly"; };
    $("orinReportKind").onchange = (e) => { if (e.target.value === "weekly") { $("orinReportFreq").value = "weekly"; $("orinReportDayWrap").hidden = false; } };
    $("orinReportAdd").onclick = async (e) => {
      reportError("");
      e.target.disabled = true;
      try {
        const out = await post({ action: "saveReport", report: { kind: $("orinReportKind").value, frequency: $("orinReportFreq").value, weekday: Number($("orinReportDay").value), to: $("orinReportTo").value } });
        if (!out.ok) throw new Error(out.error);
        $("orinReportTo").value = "";
        drawReports(out);
        window.RPC_TOAST?.("Report scheduled.", { tone: "success" });
      } catch (err) { reportError(err.message); } finally { e.target.disabled = false; }
    };
    $("orinReportsList").onclick = async (e) => {
      const send = e.target.closest("[data-report-send]");
      const del = e.target.closest("[data-report-del]");
      if (!send && !del) return;
      const btn = send || del;
      btn.disabled = true;
      try {
        if (send) {
          const out = await post({ action: "sendReportNow", id: send.dataset.reportSend });
          if (!out.ok) throw new Error(out.error);
          window.RPC_TOAST?.(`Sent to ${out.sent.to.join(", ")}.`, { tone: "success" });
          btn.disabled = false;
        } else {
          const out = await post({ action: "deleteReport", id: del.dataset.reportDel });
          if (!out.ok) throw new Error(out.error);
          drawReports(out);
        }
      } catch (err) { window.RPC_TOAST?.(err.message); btn.disabled = false; }
    };
    $("orinSetHold").onchange = (e) => { try { localStorage.setItem("rpc_hold_dictate", e.target.checked ? "1" : "0"); } catch (_) { /* private mode */ } };
    $("orinSetNotes").onchange = (e) => setNotesPanel(e.target.checked ? "shown" : "removed");
    $("orinSetVoiceEngine").onchange = () => { $("orinVoicePick").hidden = $("orinSetVoiceEngine").value !== "gemini"; };
    $("orinVoiceSample").onclick = async () => {
      const btn = $("orinVoiceSample");
      unlockSpeech();
      stopSpeaking();
      btn.disabled = true;
      const label = btn.innerHTML;
      btn.textContent = "Preparing…";
      try {
        const clip = await post({ action: "speak", voice: $("orinSetVoice").value, text: "Hi, I'm Sorin. Three repairs are waiting for parts, and two are ready for collection." });
        btn.textContent = "Playing…";
        await playClip(clip);
      } catch (err) {
        window.RPC_TOAST?.(err.message || "Couldn't play the sample.");
      } finally {
        btn.disabled = false;
        btn.innerHTML = label;
      }
    };
    const readPermission = (key) => {
      const input = $("orinPerm_" + key);
      return input.type === "checkbox" ? (input.checked ? "owner" : "off") : input.value;
    };
    const syncPermSub = () => {
      for (const { key, parent } of catalog) {
        if (!parent) continue;
        const parentInput = $("orinPerm_" + parent);
        const disabled = parentInput.disabled || readPermission(parent) === "off";
        $("orinPerm_" + key).disabled = disabled;
        $("orinPerm_" + key + "_row").classList.toggle("is-disabled", disabled);
      }
    };
    for (const { key } of catalog) $("orinPerm_" + key).onchange = syncPermSub;
    syncPermSub();
    // Narrow "What Sorin can change" to the edits matching every typed word
    // (a group's name shows its whole group). Only hides rows — every
    // permission is still read and saved.
    $("orinPermSearch").oninput = (e) => {
      const words = e.target.value.toLowerCase().split(/\s+/).filter(Boolean);
      let any = false;
      modal.querySelectorAll("[data-perm-group]").forEach((box) => {
        let shown = 0;
        box.querySelectorAll("[data-perm-text]").forEach((item) => {
          const text = box.dataset.permGroup + " " + item.dataset.permText;
          item.hidden = !words.every((word) => text.includes(word));
          if (!item.hidden) shown++;
        });
        box.hidden = !shown;
        any ||= shown > 0;
      });
      $("orinPermNone").hidden = any;
    };
    const readPermissions = () => Object.fromEntries(catalog.map(({ key }) => [key, readPermission(key)]));
    $("orinSettingsSave").onclick = async () => {
      const budget = Number($("orinSetBudget").value);
      const errEl = $("orinSettingsError");
      const badSupplier = [...$("orinSupList").querySelectorAll(".orin-sup-row")].find((r) => {
        const v = r.querySelector("[data-sup-sender]").value.trim();
        return v && !/^([^\s@<>(),;:"]+@)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(v);
      });
      const qrRows = [...$("orinQrList").querySelectorAll(".orin-qr-row")];
      const qrSeen = new Set();
      const badQr = qrRows.find((r) => {
        const name = r.querySelector("[data-qr-name]").value.trim().replace(/^[/@]+/, "").toLowerCase();
        const text = r.querySelector("[data-qr-text]").value.trim();
        if (!name && !text) return false;
        const bad = !name || !text || qrSeen.has(name);
        qrSeen.add(name);
        return bad;
      });
      if (badQr) {
        showTab("shortcuts");
        const nameEl = badQr.querySelector("[data-qr-name]");
        const missingText = nameEl.value.trim() && !badQr.querySelector("[data-qr-text]").value.trim();
        (missingText ? badQr.querySelector("[data-qr-text]") : nameEl).focus();
        errEl.textContent = missingText ? "Each shortcut needs some text." : nameEl.value.trim() ? "Two shortcuts have the same name — give each its own." : "Each shortcut needs a name.";
        errEl.hidden = false;
        return;
      }
      if (badSupplier) { showTab("suppliers"); badSupplier.querySelector("[data-sup-sender]").focus(); errEl.textContent = "Each supplier needs a domain (mobilesentrix.com) or an email address."; errEl.hidden = false; return; }
      if (!Number.isFinite(budget) || budget < 0 || budget > 20) { errEl.textContent = "Enter a budget between US$0 and US$20."; errEl.hidden = false; return; }
      if (budget > s.monthlyBudgetUsd && !confirm(`Raise the monthly AI budget from US$${s.monthlyBudgetUsd} to US$${budget}?`)) return;
      try {
        await post({ action: "saveSettings", settings: { enabled: $("orinSetEnabled").checked, provider: $("orinSetProvider").value, openaiModels: { fast: $("orinSetOpenAi_fast").value, advanced: $("orinSetOpenAi_advanced").value }, ...openRouterChoice(), monthlyBudgetUsd: budget, quickReplies: readQuickReplies(), supplierMail: { enabled: $("orinSupEnabled").checked, suppliers: readSuppliers(), rate: Number($("orinSupRate").value) || 7, lookbackDays: Number($("orinSupDays").value) || 30 }, permissions: readPermissions(), voice: { engine: $("orinSetVoiceEngine").value, name: $("orinSetVoice").value || s.voice.name, realtime: $("orinSetLive").checked } } });
        modal.hidden = true;
        window.RPC_TOAST?.("Sorin settings saved.", { tone: "success" });
        refreshStatus();
      } catch (err) { errEl.textContent = err.message; errEl.hidden = false; }
    };
  }

  async function refreshStatus() {
    const requestId = ++statusRequestId;
    statusLoading = true;
    try {
      const nextStatus = await post({ action: "status" });
      if (requestId !== statusRequestId) return;
      status = nextStatus;
    } catch (err) {
      if (requestId !== statusRequestId) return;
      status = null;
      renderOwnerButton();
      $("orinBanner").hidden = false;
      $("orinBanner").className = "orin-banner is-blocking";
      $("orinBanner").innerHTML = `<p>${esc(err.message)}</p>`;
      return;
    } finally {
      if (requestId === statusRequestId) {
        statusLoading = false;
        if (pickerKind === "quick") filterQuickReplies();
      }
    }
    renderOwnerButton();
    renderBanner();
    const vmVoice = document.querySelector(".orin-vm-voice");
    if (vmVoice) vmVoice.textContent = status?.voice?.engine === "gemini" ? status.voice.name + " voice" : "Device voice";
  }

  async function refreshDashboardIntelligence() {
    const button = $("dashboardIntelligence");
    if (!button || $("view-dashboard").hidden) return;
    button.hidden = true;
    const pin = ownerPin();
    if (!pin) return;
    try {
      const access = await post({ action: "status" });
      button.hidden = ownerPin() !== pin || !access.intelligenceAllowed;
      if (!button.hidden) button.textContent = "Sorin" + (access.intelligenceUnread ? " (" + access.intelligenceUnread + " unread)" : "");
    } catch (_) { button.hidden = true; }
  }
  window.addEventListener("rpc-enter-dashboard", refreshDashboardIntelligence);
  window.addEventListener("rpc-owner-mode-change", refreshDashboardIntelligence);
  window.addEventListener("storage", refreshDashboardIntelligence);
  $("dashboardIntelligence")?.addEventListener("click", () => {
    shell();
    intelligence?.open();
  });
  window.addEventListener("storage", (event) => {
    if (event.key === LS_OWNER_PIN && $("orinThinkControl")) renderThinkControl();
  });

  // ---- Entry --------------------------------------------------------------------
  // On phones the Sorin page is full screen (CSS: body.orin-page-open), so it
  // needs its own way back to the page it was opened from.
  let returnView = "";
  window.addEventListener("rpc-view-change", (e) => {
    closeReplyMenu();
    document.body.classList.toggle("orin-page-open", e.detail === "orin");
  });
  window.addEventListener("rpc-enter-orin", (e) => {
    const from = e.detail?.view;
    if (from && from !== "orin") returnView = from;
    document.body.classList.add("orin-page-open");
    // Opening the full Sorin page brings the chat back from the floating panel.
    closeDock();
    enterOrin(e.detail || window.RPC_ORIN_CONTEXT || null);
  });
  async function enterOrin(raw) {
    shell();
    window.RPC_ORIN_CONTEXT = null;
    const ctx = raw ? { view: raw.view, agendaDay: raw.view === "agenda" ? $("agenda-day")?.value : undefined, repairId: raw.repairId, customer: raw.customer || undefined, customerPhone: raw.customerPhone || undefined, customerChannel: raw.customerChannel || undefined } : null;
    pageContext = ctx && (ctx.repairId || ctx.customer || (ctx.view && ctx.view !== "orin")) ? ctx : null;
    // Opened about a specific record ("Ask Sorin" on a repair or a customer's
    // conversation): a fresh conversation, not whatever was being discussed before.
    if ((pageContext?.repairId || pageContext?.customer) && !busy) { conversationId = ""; $("orinThread").innerHTML = ""; }
    renderContext();
    await refreshStatus();
    if (!$("orinThread").querySelector(".orin-msg")) renderEmpty();
    loadConversations();
    if (!voiceMode && !statusPicker && (isDocked() || window.matchMedia("(min-width: 900px)").matches)) $("orinInput").focus();
  }

  // ---- Floating chat panel ---------------------------------------------------------
  // The same Sorin chat (same conversation, tools and expense/note cards), moved
  // into a panel over whatever page is open, so tasks can be done without leaving it.
  function isDocked() { return !!$("orinDock") && !$("orinDock").hidden; }
  function ensureDock() {
    let dock = $("orinDock");
    if (dock) return dock;
    dock = document.createElement("div");
    dock.id = "orinDock";
    dock.className = "orin-dock";
    dock.setAttribute("role", "dialog");
    dock.setAttribute("aria-label", "Sorin chat");
    dock.hidden = true;
    dock.innerHTML = `
      <div class="orin-dock-bar">
        <button type="button" class="ghost-btn orin-dock-btn" data-dock-new title="Start a new chat"><svg class="icon" aria-hidden="true"><use href="#i-plus"></use></svg>New chat</button>
        <button type="button" class="ghost-btn orin-dock-btn orin-dock-past" data-dock-history title="Go back to an earlier chat" aria-expanded="false"><svg class="icon" aria-hidden="true"><use href="#i-clock"></use></svg>Past chats</button>
        <button type="button" class="ghost-btn orin-dock-full" data-dock-full title="Open Sorin full page">Full page</button>
        <button type="button" class="ghost-btn orin-icon-btn" data-dock-close title="Close" aria-label="Close Sorin chat"><svg class="icon"><use href="#i-xmark"></use></svg></button>
      </div>
      <div class="orin-dock-body"></div>`;
    dock.querySelector("[data-dock-close]").addEventListener("click", closeDock);
    // New chat / Past chats: the same as the full page's New conversation and
    // its list of conversations (shown over the chat here).
    dock.querySelector("[data-dock-new]").addEventListener("click", () => $("orinNew")?.click());
    dock.querySelector("[data-dock-history]").addEventListener("click", (e) => {
      const sidebar = $("orinSidebar");
      if (!sidebar) return;
      const open = sidebar.classList.toggle("is-open");
      e.currentTarget.setAttribute("aria-expanded", String(open));
      if (open) { loadConversations(); sidebar.querySelector("input")?.focus(); }
    });
    dock.querySelector("[data-dock-full]").addEventListener("click", () => {
      closeDock();
      if (typeof window.RPC_SHOW_VIEW === "function") window.RPC_SHOW_VIEW("orin");
    });
    dock.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.defaultPrevented && !voiceMode && !document.querySelector(".modal-backdrop:not([hidden])")) closeDock(); });
    document.body.appendChild(dock);
    return dock;
  }
  function openDock() {
    shell();
    const dock = ensureDock();
    const page = document.querySelector(".orin-page");
    if (!page) return;
    dock.querySelector(".orin-dock-body").appendChild(page);
    dock.hidden = false;
    document.body.classList.add("orin-docked");
    syncShortcut();
    enterOrin({ view: window.RPC_CURRENT_VIEW || "" });
  }
  function closeDock() {
    stopDictation(true);
    const dock = $("orinDock");
    if (!dock || dock.hidden) return;
    closeReplyMenu();
    closeMentionMenu();
    const page = dock.querySelector(".orin-page");
    if (page) $("view-orin")?.appendChild(page);
    dock.hidden = true;
    document.body.classList.remove("orin-docked");
    syncShortcut();
  }


  // ---- Sorin's mascot (the shortcut) -----------------------------------------------
  // Circular Sorin mark, with a friendly face and a softly animated sparkle.
  function mascotSvg() {
    return `<span class="sorin-bot-shadow" aria-hidden="true"></span>
      <svg class="sorin-bot" viewBox="0 0 64 64" aria-hidden="true">
        <defs><linearGradient id="sorinAvatarGradient" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#5943db"/><stop offset="1" stop-color="#927ef5"/></linearGradient></defs>
        <g class="sorin-bot-all">
          <circle cx="32" cy="32" r="31" fill="url(#sorinAvatarGradient)"/>
          <g fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="32" cy="33" r="13"/>
            <g class="sorin-bot-eye"><circle cx="26.5" cy="32" r="4.5"/><circle cx="37.5" cy="32" r="4.5"/><path d="M31 32h2"/><circle cx="26.5" cy="32" r="1" fill="white" stroke="none"/><circle cx="37.5" cy="32" r="1" fill="white" stroke="none"/></g>
            <path d="M28 39q4 4 8 0"/>
          </g>
          <path class="sorin-bot-cursor" fill="white" d="M45 10l1.4 3.6L50 15l-3.6 1.4L45 20l-1.4-3.6L40 15l3.6-1.4z"/>
        </g>
      </svg>`;
  }

  // ---- Dragging the shortcut ---------------------------------------------------------
  // Drag Sorin anywhere; a tap (no movement) still opens the chat. The spot is
  // remembered on this device, as a fraction of the screen so it survives rotation.
  const LS_FAB_POS = "rpc_sorin_fab_pos";
  function fabBounds(fab) {
    const nav = document.getElementById("bottomNav");
    const navTop = nav && nav.getClientRects().length && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : window.innerHeight;
    return { minX: 6, minY: 6, maxX: window.innerWidth - fab.offsetWidth - 6, maxY: navTop - fab.offsetHeight - 6 };
  }
  function placeFab(fab, left, top) {
    const b = fabBounds(fab);
    const x = Math.max(b.minX, Math.min(b.maxX, left));
    const y = Math.max(b.minY, Math.min(b.maxY, top));
    fab.style.left = x + "px";
    fab.style.top = y + "px";
    fab.style.right = "auto";
    fab.style.bottom = "auto";
    return { x, y };
  }
  function restoreFabPosition(fab) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_FAB_POS) || "null"); } catch (_) { saved = null; }
    if (!saved || !Number.isFinite(saved.fx) || !Number.isFinite(saved.fy)) {
      ["left", "top", "right", "bottom"].forEach((k) => { fab.style[k] = ""; });
      return;
    }
    placeFab(fab, saved.fx * window.innerWidth, saved.fy * window.innerHeight);
  }
  function makeDraggable(fab, onTap) {
    let drag = null;
    let suppressClick = false;
    fab.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const r = fab.getBoundingClientRect();
      drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, left: r.left, top: r.top, moved: false };
      // Hold on to the pointer from the start, so a quick flick can't leave him behind.
      try { fab.setPointerCapture(e.pointerId); } catch (_) {}
    });
    fab.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved) {
        if (Math.hypot(dx, dy) < 6) return;
        drag.moved = true;
        fab.classList.add("is-dragging");
      }
      const p = placeFab(fab, drag.left + dx, drag.top + dy);
      // Lean the way he's being pulled.
      fab.style.setProperty("--sorin-tilt", Math.max(-12, Math.min(12, (e.movementX || 0) * 1.5)) + "deg");
      drag.last = p;
    });
    const end = (e) => {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      if (drag.moved) {
        suppressClick = true;
        fab.classList.remove("is-dragging");
        fab.classList.add("is-landing");
        setTimeout(() => fab.classList.remove("is-landing"), 400);
        fab.style.setProperty("--sorin-tilt", "0deg");
        if (drag.last) {
          try { localStorage.setItem(LS_FAB_POS, JSON.stringify({ fx: drag.last.x / window.innerWidth, fy: drag.last.y / window.innerHeight })); } catch (_) {}
        }
      }
      drag = null;
    };
    fab.addEventListener("pointerup", end);
    fab.addEventListener("pointercancel", end);
    fab.addEventListener("click", (e) => {
      if (suppressClick) { suppressClick = false; e.preventDefault(); return; }
      onTap();
    });
    // Double-click / double-tap-hold isn't needed: keyboard users press Enter (a normal button).
    window.addEventListener("resize", () => { if (!fab.hidden) restoreFabPosition(fab); });
  }

  // ---- Shortcut: a floating Sorin button, bottom right, on every page ---------
  // Tap: opens the Sorin chat in a panel over the current page (voice is the
  // mic button in the chat).
  function installShortcut() {
    if ($("orinFab") || !document.body) return;
    const fab = document.createElement("button");
    fab.type = "button";
    fab.id = "orinFab";
    fab.className = "orin-fab";
    fab.hidden = true;
    const label = "Chat with Sorin";
    fab.title = label;
    fab.setAttribute("aria-label", label);
    fab.title = label + " — drag to move";
    fab.innerHTML = mascotSvg();
    makeDraggable(fab, () => {
      unlockSpeech();
      fab.classList.add("is-hello");
      setTimeout(() => fab.classList.remove("is-hello"), 600);
      openDock();
    });
    document.body.appendChild(fab);
    const navBtn = document.querySelector('.nav-btn[data-target="orin"]');
    if (navBtn && typeof MutationObserver === "function") new MutationObserver(syncShortcut).observe(navBtn, { attributes: true, attributeFilter: ["hidden"] });
    syncShortcut();
    watchReminderClearance();
  }
  function syncShortcut() {
    const fab = $("orinFab");
    if (!fab) return;
    const navBtn = document.querySelector('.nav-btn[data-target="orin"]');
    const allowed = !!credential() && !!navBtn && !navBtn.hidden;
    if (!allowed) closeDock();
    const wasHidden = fab.hidden;
    fab.hidden = !allowed || window.RPC_CURRENT_VIEW === "orin" || !!voiceMode || isDocked();
    // Its size is only known once shown; place it where it was left.
    if (wasHidden && !fab.hidden) requestAnimationFrame(() => restoreFabPosition(fab));
  }
  window.addEventListener("rpc-view-change", syncShortcut);

  // The reminders-due pill and cards (assets/dashboard.js) sit in the same
  // bottom-right corner as Sorin. Wherever Sorin is, if the reminder stack
  // would cover him, lift him to sit just above it. The lift is a CSS
  // translate, so his saved/dragged position is left alone and he drops back
  // down once the reminders are gone.
  function syncReminderClearance() {
    const fab = $("orinFab");
    if (!fab) return;
    const current = parseFloat(fab.style.getPropertyValue("--sorin-reminder-lift")) || 0;
    let lift = 0;
    const stack = document.getElementById("reminderAlerts");
    if (!fab.hidden && !fab.classList.contains("is-dragging") && stack && !stack.hidden && stack.getClientRects().length) {
      const s = stack.getBoundingClientRect();
      const f = fab.getBoundingClientRect();
      const top = f.top + current, bottom = f.bottom + current;
      if (f.left < s.right && f.right > s.left && top < s.bottom && bottom > s.top) lift = Math.ceil(bottom - s.top + 8);
    }
    if (lift !== current) fab.style.setProperty("--sorin-reminder-lift", lift + "px");
    syncDockClearance(stack);
  }
  // Same corner, open chat panel: the reminders must not cover Sorin's
  // message box, nor the panel the reminders. Where there's room, the
  // reminders move to the left of the panel; otherwise the panel gives way —
  // its bottom rises above reminder cards along the bottom, or its top drops
  // below the phone's pill in the header.
  function syncDockClearance(stack) {
    const dock = $("orinDock");
    if (!dock) return;
    // Measure both where they'd naturally sit, then set what's needed.
    const next = { right: "", lift: 0, drop: 0 };
    if (stack) stack.style.right = "";
    dock.style.removeProperty("--sorin-dock-lift");
    dock.style.removeProperty("--sorin-dock-drop");
    if (!dock.hidden && stack && !stack.hidden && stack.getClientRects().length) {
      const s = stack.getBoundingClientRect();
      const d = dock.getBoundingClientRect();
      const gap = 12;
      if (d.left < s.right && d.right > s.left && d.top < s.bottom && d.bottom > s.top) {
        if (d.left - gap - 16 >= s.width) next.right = Math.ceil(window.innerWidth - d.left + gap) + "px";
        else if (s.top + s.height / 2 > d.top + d.height / 2) next.lift = Math.ceil(d.bottom - s.top + gap);
        else next.drop = Math.ceil(s.bottom - d.top + gap);
      }
    }
    if (stack) stack.style.right = next.right;
    if (next.lift) dock.style.setProperty("--sorin-dock-lift", next.lift + "px");
    if (next.drop) dock.style.setProperty("--sorin-dock-drop", next.drop + "px");
  }
  function watchReminderClearance() {
    const fab = $("orinFab");
    if (!fab || typeof MutationObserver !== "function") return;
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(syncReminderClearance) : null;
    if (resize) resize.observe(fab);
    let watched = null;
    let watchedDock = null;
    const watchStack = () => {
      const stack = document.getElementById("reminderAlerts");
      const dock = $("orinDock");
      if (dock && dock !== watchedDock) {
        watchedDock = dock;
        new MutationObserver(syncReminderClearance).observe(dock, { attributes: true, attributeFilter: ["hidden"] });
      }
      if (stack && stack !== watched) {
        watched = stack;
        new MutationObserver(syncReminderClearance).observe(stack, { attributes: true, attributeFilter: ["hidden", "class"], childList: true });
        if (resize) resize.observe(stack);
      }
      syncReminderClearance();
    };
    new MutationObserver(watchStack).observe(document.body, { childList: true });
    new MutationObserver(syncReminderClearance).observe(fab, { attributes: true, attributeFilter: ["hidden", "class", "style"] });
    window.addEventListener("resize", syncReminderClearance);
    watchStack();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", installShortcut);
  else installShortcut();

  // What the command bar (assets/orin-bar.js) and the keyboard shortcuts use.
  const VIEW_NAMES = { intake: "Repairs", agenda: "Agenda", reminders: "Reminders", intel: "Customer Intelligence", account: "Accounting", inventory: "Inventory", leads: "Leads", supplierContacts: "Supplier Contact List", partsOrders: "Parts orders", targets: "Targets", dashboard: "Dashboard", pendingExpenses: "Pending expenses", invoices: "Invoices", appointments: "Appointments", prices: "Prices", diagnostics: "Diagnostics" };
  function openChat({ fresh = false, conversationId: openId = "", focus = true, pickStatus = false, pickQuick = false } = {}) {
    if (window.RPC_CURRENT_VIEW === "orin") {
      if (!$("orinInput")) window.RPC_SHOW_VIEW?.("orin");
    } else if (!isDocked()) openDock();
    const ready = () => {
      if (fresh && $("orinNew")) $("orinNew").click();
      if (openId) openConversationById(openId);
      if (pickStatus) openStatusPicker();
      else if (pickQuick) { $("orinInput")?.focus(); openQuickPicker(); }
      else if (focus) $("orinInput")?.focus();
    };
    // The chat is built on first open.
    if ($("orinInput")) ready(); else setTimeout(ready, 60);
  }
  // ---- Today's briefing: only when asked for (command bar, or the chip in a new chat) ------
  // Shown as a message inside the Sorin chat — never as a pop-up on its own. Built from the
  // records on the server (no AI), so it's instant and free.
  async function showBriefing() {
    if (!credential()) return;
    openChat({ fresh: true, focus: false });
    await new Promise((r) => setTimeout(r, 80));
    await renderBriefing();
  }
  async function renderBriefing() {
    if (!credential() || !$("orinThread")) return;
    let data;
    try { data = await post({ action: "briefing" }); } catch (err) { window.RPC_TOAST?.("Couldn't load today's briefing: " + err.message); return; }
    const b = data.briefing;
    const hour = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "America/Port_of_Spain" }).format(new Date()));
    const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
    const sections = b.sections.length ? b.sections.map((s) => `<details class="orin-briefing-sec${s.alert ? " is-alert" : ""}" ${b.sections.length <= 3 ? "open" : ""}>
        <summary><strong>${esc(s.title)}</strong><span class="orin-briefing-count">${s.count}</span></summary>
        <ul>${s.lines.map((l) => `<li>${esc(l)}</li>`).join("")}${s.more ? `<li class="orin-fine">…and ${s.more} more</li>` : ""}</ul>
        <button type="button" class="orin-chip" data-suggest="${esc(s.ask)}">Ask Sorin about this</button>
      </details>`).join("") : `<p class="orin-fine">${b.totals.openRepairs} repair${b.totals.openRepairs === 1 ? "" : "s"} in progress and ${b.totals.readyForCollection} ready for collection — nothing overdue.</p>`;
    addMessage("assistant", `<div class="orin-body orin-briefing-msg">
      <p><strong>${greeting} — today's briefing</strong> <span class="orin-fine">${esc(b.date)}</span></p>
      <p class="orin-briefing-headline">${esc(b.headline)}</p>
      <div class="orin-briefing-body">${sections}</div>
    </div>`);
  }

  window.RPC_ORIN_API = {
    isQuickReplyKey,
    openModelSwitch,
    showBriefing,
    available: () => {
      const navBtn = document.querySelector('.nav-btn[data-target="orin"]');
      return !!credential() && !!navBtn && !navBtn.hidden;
    },
    post,
    warm,
    fetchStream: (body, signal) => fetch(ORIN_URL, {
      method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ pin: credential(), ownerPin: ownerPin() || undefined, ...body }), signal,
    }),
    viewName: (view) => VIEW_NAMES[view] || "",
    // Hold-to-dictate stays out of the way of Sorin's own voice features.
    voiceBusy: () => !!voiceMode || !!dictation || !!speakingButton,
    voiceError,
    // "Ask Sorin about this" from the command bar: a fresh chat about this page or repair, with the question sent.
    async askInChat({ question, view = "", repairId = "", mentions: picks = [] }) {
      if (busy) { window.RPC_TOAST?.("Sorin is still answering — try again in a moment."); return; }
      openChat({ fresh: true, focus: false });
      await new Promise((r) => setTimeout(r, 80));
      await enterOrin({ view, repairId });
      conversationId = "";
      mentions = picks.slice(0, 6).map((m) => ({ ...m, hint: "" }));
      renderMentions();
      send(question);
    },
    openChat,
    newChat: () => openChat({ fresh: true }),
    undo: undoChange,
    changed: sorinChanged,
  };

  // "Ask Sorin" from elsewhere (e.g. the repair window): open Sorin about that record.
  window.RPC_ASK_ORIN = (context) => {
    window.RPC_ORIN_CONTEXT = context || null;
    if (typeof window.RPC_SHOW_VIEW === "function") window.RPC_SHOW_VIEW("orin");
  };
})();

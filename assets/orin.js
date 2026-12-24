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
    customer_history: "Looking up the customer", price_lookup: "Checking prices", price_categories: "Checking the price list", merge_price_categories: "Merging the categories", move_price_models: "Moving the devices", rename_price_model: "Renaming the device", rename_price_option: "Renaming the repair", remove_price: "Removing the price", edit_saved_search: "Updating saved searches", inventory_lookup: "Checking stock",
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
  // ---- Chats: several can be working at once ---------------------------------------
  // `chat` is the one on screen. Leaving it while Sorin is still working (or with a card
  // still to save) parks it in `parked`: its messages move off the page, where its answer
  // keeps filling in, and come back when it's opened again.
  const newChat = () => ({
    conversationId: "", title: "",
    busy: null, // AbortController while answering
    reading: false, // busy with a PDF, which can't be stopped
    answering: null, // settles when the answer in progress has finished or stopped
    unseen: false, // finished while another chat was on screen
    owner: false, // asked in Admin Mode: only shown again in Admin Mode
    asked: [], recall: 0, // earlier questions, for the up arrow
    page: null, nodes: null, // what it was about and its messages, while parked
  });
  let chat = newChat();
  const parked = new Set();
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
    if (now - lastWarm < 60000 || chat.busy || !credential()) return;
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
          <div class="orin-parked" id="orinParked" role="group" aria-label="Other chats" hidden></div>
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
    $("orinStop").addEventListener("click", () => { chat.busy?.abort(); stopSpeaking(); });
    $("orinMic").addEventListener("click", toggleDictation);
    $("orinSpeakBtn").addEventListener("click", () => { unlockSpeech(); setSpeakAll(!speakAll); });
    $("orinMic").hidden = !Recognition;
    $("orinSpeakBtn").hidden = !synth;
    setSpeakAll(speakAll);
    $("orinNew").addEventListener("click", () => { stopDictation(true); stopSpeaking(); startChat(); renderEmpty(); $("orinInput").focus(); closeHistoryOnPhone(); });
    $("orinParked").addEventListener("click", onParkedClick);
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
    if ((e.key !== "ArrowUp" && e.key !== "ArrowDown") || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || !chat.asked.length) return false;
    const input = $("orinInput");
    const recalled = chat.recall < chat.asked.length && input.value === chat.asked[chat.recall];
    if (e.key === "ArrowUp") {
      if (input.value && !recalled) return false;
      chat.recall = recalled ? Math.max(0, chat.recall - 1) : chat.asked.length - 1;
    } else {
      if (!recalled) return false;
      chat.recall = Math.min(chat.asked.length, chat.recall + 1);
    }
    e.preventDefault();
    input.value = chat.asked[chat.recall] ?? "";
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
    const mine = chat; // stays this chat, even if another one is opened meanwhile
    if (!question || mine.busy) return { raw: "", error: mine.busy ? "Sorin is still answering." : "" };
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
    mine.asked.push(question);
    mine.recall = mine.asked.length;
    mine.title ||= question;
    if (ownerPin()) mine.owner = true;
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
    const controller = mine.busy = new AbortController();
    let finishAnswer;
    mine.answering = new Promise((resolve) => { finishAnswer = resolve; });
    chatsChanged();
    let renderQueued = false;
    const paint = () => {
      renderQueued = false;
      body.innerHTML = renderMarkdown(splitNext(raw).body);
      const thread = $("orinThread");
      if (mine === chat && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 140) thread.scrollTop = thread.scrollHeight;
    };
    try {
      const res = await fetch(ORIN_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ pin: credential(), ownerPin: ownerPin() || undefined, action: "ask", question, conversationId: mine.conversationId, thinkHarder, editFrom: editing ? opts.editFrom || undefined : undefined, page: spoken || mentioned || quote ? { ...(pageContext || {}), ...(spoken ? { voice: true } : {}), ...(mentioned ? { mentions: mentioned } : {}), ...(quote ? { replyQuote: quote } : {}) } : pageContext }),
        signal: controller.signal,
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
            if (event.userMessageId) userEl.dataset.msgId = event.userMessageId; meta = event; if (mine.conversationId !== event.conversationId) { mine.conversationId = event.conversationId; loadConversations(); } keepOwnerPin(); working.textContent = event.tier === "advanced" ? "Analysing…" : "Thinking…"; opts.onStatus?.(working.textContent); }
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
      (answerEl.parentNode || answerEl).querySelectorAll(".orin-next").forEach((el) => el.remove());
      answerEl.insertAdjacentHTML("beforeend", nextChipsHtml(next, toolsRun));
      answerEl.dataset.raw = answerText;
      for (const { type, draft } of drafts) answerEl.appendChild(type === "changeDraft" ? moneyChangeCard(draft) : expenseCard(draft));
      if (undos.length) answerEl.insertAdjacentHTML("beforeend", undoRowHtml(undos));
      addSaveAll(answerEl);
      // Something needs the person (a card to save, Save all): bring it into view.
      const needsYou = answerEl.querySelector(".orin-save-all, .orin-expense-card");
      if (needsYou && mine === chat) revealInThread(needsYou, answerEl.querySelector(".orin-expense-card"));
      if (!spoken && mine === chat && speakAll && answerText.trim()) speak(answerText, answerEl.querySelector("[data-speak]"));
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
        if (err.code === "needsAdminMode" && mine.conversationId) {
          answerEl.insertAdjacentHTML("beforeend", `<p class="orin-error">Admin Mode switched off on this device, and this conversation needs it. Turn it back on to carry on — your message will be sent again.</p><div class="orin-suggestions"><button type="button" class="orin-chip" data-admin-resume>Turn on Admin Mode and continue</button></div>`);
          answerEl.querySelector("[data-admin-resume]").onclick = async () => {
            if (!(await unlockOwner())) return;
            if (mine !== chat) return;
            userEl.remove();
            answerEl.remove();
            send(question);
          };
          return { raw: "", error: err.message };
        }
        // The conversation went away (deleted, or from another mode): the next question starts a new one.
        const lost = /^Conversation not found/.test(err.message || "") && mine.conversationId;
        if (lost) { mine.conversationId = ""; loadConversations(); }
        answerEl.insertAdjacentHTML("beforeend", `<p class="orin-error">${lost ? "That conversation isn't available any more — ask again and Sorin will start a new one." : esc(err.message || "Sorin couldn't answer.")}</p>`);
      }
      if (/owner PIN/i.test(err.message || "")) refreshStatus();
      return { raw: "", error: err.name === "AbortError" ? "Stopped." : (err.message || "Sorin couldn't answer.") };
    } finally {
      // Even a stopped or failed answer may already have changed something.
      sorinChanged([...toolsRun]);
      answerEl.classList.remove("is-streaming");
      chatFinished(mine);
      finishAnswer();
    }
  }

  // ---- Editing a message already sent ---------------------------------------------
  // Edit on one of the person's messages: stops Sorin if it's still answering,
  // turns the bubble into a box, and Send replaces that message — and every
  // message after it, here and in the saved conversation — with the new wording.
  async function startEdit(msgEl) {
    if (!msgEl || msgEl.classList.contains("is-editing")) return;
    const mine = chat;
    if (mine.busy) {
      mine.busy.abort();
      stopSpeaking();
      await mine.answering?.catch(() => {});
      if (mine !== chat) return;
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
    const mine = chat;
    if (mine.busy) { mine.busy.abort(); await mine.answering?.catch(() => {}); if (mine !== chat) return; }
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
    update_price: ["prices"], create_price: ["prices"], merge_price_categories: ["prices"], move_price_models: ["prices"],
    rename_price_model: ["prices"], rename_price_option: ["prices"], remove_price: ["prices"], edit_saved_search: ["prices"],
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
    priceCategory: ["prices"], priceModelRenamed: ["prices"], priceOptionRenamed: ["prices"], priceModelRemoved: ["prices"], priceSearch: ["prices"],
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

  // ---- Sorin's voice: reading answers aloud, dictation, live voice mode (assets/orin-voice.js) ----
  let speakAll = store.get(LS_SPEAK) === "1";
  let speakingButton = null;
  let dictation = null;
  let voiceMode = null;
  const {
    Recognition, moneyChangeCard, playClip, setSpeakAll, speak, stopDictation, stopSpeaking, synth,
    toggleDictation, unlockSpeech, voiceError,
  } = window.RPC_ORIN_PARTS.voice({
    $, LS_SPEAK, ORIN_URL, TOOL_LABELS, addMessage, autosize, esc, footerHtml, loadConversations,
    payloadType, post, refreshStatus, renderMarkdown, send, sorinChanged, store, syncShortcut,
    get chat() { return chat; },
    get dictation() { return dictation; }, set dictation(v) { dictation = v; },
    get pageContext() { return pageContext; }, set pageContext(v) { pageContext = v; },
    get speakAll() { return speakAll; }, set speakAll(v) { speakAll = v; },
    get speakingButton() { return speakingButton; }, set speakingButton(v) { speakingButton = v; },
    get status() { return status; }, set status(v) { status = v; },
    get voiceMode() { return voiceMode; }, set voiceMode(v) { voiceMode = v; },
    get showLiveExpenseDraft() { return showLiveExpenseDraft; },
  });

  // ---- Supplier order PDFs, expense and change cards in the chat (assets/orin-parts.js) ----
  let attachedPdf = null;
  const {
    PARTS_PDF_SHORTCUT, addSaveAll, bindPartsPdf, expenseCard, openPartsPdfPicker,
    partsPdfAvailable, renderPartsPdfControls, saveWaitingCards, sendPartsPdf,
    showLiveExpenseDraft,
  } = window.RPC_ORIN_PARTS.parts({
    $, ORIN_URL, addMessage, addUserMessage, autosize, credential, esc, loadConversations,
    ownerPin, post, renderMarkdown, sorinChanged, takeMentions,
    get attachedPdf() { return attachedPdf; }, set attachedPdf(v) { attachedPdf = v; },
    chatFinished, chatsChanged,
    get chat() { return chat; },
    get status() { return status; }, set status(v) { status = v; },
  });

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

  // ---- Moving between chats --------------------------------------------------------
  const chatFor = (id) => (!id ? null : chat.conversationId === id ? chat : [...parked].find((c) => c.conversationId === id) || null);
  // What was asked in Admin Mode is only shown again in Admin Mode.
  const mayShow = (c) => !c.owner || !!ownerPin();
  function chatsChanged() {
    $("orinSend").hidden = !!chat.busy && !chat.reading;
    $("orinSend").disabled = !!chat.busy && chat.reading;
    $("orinStop").hidden = !chat.busy || chat.reading;
    const box = $("orinParked");
    const others = [...parked].filter(mayShow);
    box.hidden = !others.length;
    box.innerHTML = others.map((c) => {
      const state = c.busy ? "Working" : c.unseen ? "Ready" : "To save";
      return `<span class="orin-parked-chat${c.unseen ? " is-ready" : ""}">
        <button type="button" class="orin-parked-open" data-parked="${[...parked].indexOf(c)}" title="${esc(c.title)}">${c.busy ? `<span class="orin-dots" aria-hidden="true"><i></i><i></i><i></i></span>` : ""}<b>${state}</b><span>${esc(c.title || "Chat")}</span></button>
        ${c.busy ? "" : `<button type="button" class="orin-parked-close" data-parked-close="${[...parked].indexOf(c)}" aria-label="Close ${esc(c.title || "chat")}">×</button>`}</span>`;
    }).join("");
    renderConversations();
  }
  // Takes the chat off the screen, keeping it if there's something to come back to.
  function leaveChat() {
    setReplyQuote("");
    closeReplyMenu();
    const thread = $("orinThread");
    if (chat.busy || thread.querySelector(".orin-expense-card")) {
      chat.page = pageContext;
      chat.nodes = document.createElement("div");
      chat.nodes.append(...thread.childNodes);
      parked.add(chat);
    }
    thread.innerHTML = "";
  }
  function startChat() {
    leaveChat();
    chat = newChat();
    chatsChanged();
  }
  function showParked(c) {
    if (!parked.has(c) || !mayShow(c)) return;
    stopDictation(true);
    stopSpeaking();
    leaveChat();
    parked.delete(c);
    chat = c;
    c.unseen = false;
    const thread = $("orinThread");
    thread.append(...c.nodes.childNodes);
    c.nodes = null;
    pageContext = c.page;
    renderContext();
    thread.scrollTop = thread.scrollHeight;
    chatsChanged();
    closeHistoryOnPhone();
  }
  // An answer (or PDF) ended. In another chat, say so and leave it waiting there.
  function chatFinished(c) {
    c.busy = null;
    c.reading = false;
    if (parked.has(c)) {
      c.unseen = true;
      if (mayShow(c)) window.RPC_TOAST?.(`Sorin finished: “${c.title.length > 60 ? c.title.slice(0, 59).trimEnd() + "…" : c.title}”. Open it at the top of the chat.`, { tone: "success" });
    }
    chatsChanged();
  }
  // Admin Mode switched off: nothing asked in it stays on this page.
  function forgetChats() {
    parked.clear();
    chat = newChat();
    chatsChanged();
  }
  function onParkedClick(e) {
    const open = e.target.closest("[data-parked]");
    const close = e.target.closest("[data-parked-close]");
    const c = [...parked][Number((open || close)?.dataset[open ? "parked" : "parkedClose"])];
    if (!c) return;
    if (open) { showParked(c); return; }
    if (c.nodes.querySelector(".orin-expense-card") && !confirm("Close this chat? It has a card that hasn't been saved.")) return;
    parked.delete(c);
    chatsChanged();
  }

  // ---- Conversations --------------------------------------------------------------
  let conversationRows = null; // null: not loaded
  let conversationsSeq = 0;
  async function loadConversations() {
    if (!$("orinConversations")) return;
    const seq = ++conversationsSeq;
    let rows = null;
    try { rows = (await post({ action: "conversations", query: $("orinSearch").value.trim() })).conversations; } catch (_) { /* the list stays empty */ }
    if (seq !== conversationsSeq) return;
    conversationRows = rows;
    renderConversations();
  }
  function renderConversations() {
    const list = $("orinConversations");
    if (!list) return;
    if (!conversationRows) { list.innerHTML = ""; return; }
    list.innerHTML = conversationRows.length
      ? conversationRows.map((c) => {
        const here = chatFor(c.id);
        const state = here?.busy ? `<span class="orin-dots" role="img" aria-label="Sorin is working"><i></i><i></i><i></i></span>` : here?.unseen ? `<span class="orin-conv-ready">Ready</span>` : "";
        return `<div class="orin-conv${c.id === chat.conversationId ? " is-active" : ""}" data-conv="${esc(c.id)}">
            <button type="button" class="orin-conv-open" data-open="${esc(c.id)}">${esc(c.title || "Conversation")}</button>${state}
            <button type="button" class="orin-conv-del" data-del="${esc(c.id)}" aria-label="Delete conversation">×</button></div>`;
      }).join("")
      : `<p class="orin-conv-empty">No conversations yet.</p>`;
  }
  async function onConversationClick(e) {
    const del = e.target.closest("[data-del]");
    if (del) {
      const id = del.dataset.del;
      if (!confirm(chatFor(id)?.busy ? "Sorin is still working in this conversation. Stop and delete it?" : "Delete this conversation?")) return;
      const gone = chatFor(id);
      if (gone) {
        parked.delete(gone);
        gone.busy?.abort();
        await gone.answering?.catch(() => {});
      }
      await post({ action: "deleteConversation", id }).catch(() => {});
      if (gone && gone === chat) { $("orinThread").innerHTML = ""; startChat(); renderEmpty(); }
      else chatsChanged();
      loadConversations();
      return;
    }
    const open = e.target.closest("[data-open]");
    if (open) openConversationById(open.dataset.open);
  }
  // Shows an earlier conversation in the chat (the list's tap, and the command bar's "open in chat").
  let openSeq = 0;
  async function openConversationById(id) {
    if (!id) return;
    const seq = ++openSeq;
    // Already on this page and still working, or waiting to be read or saved: show that, not the saved copy.
    const showLive = () => {
      const live = chatFor(id);
      if (live && live === chat && (live.busy || $("orinThread").querySelector(".orin-expense-card"))) { closeHistoryOnPhone(); return true; }
      if (live && parked.has(live) && mayShow(live)) { showParked(live); return true; }
      return false;
    };
    if (showLive()) return;
    const from = chat;
    try {
      const { messages } = await post({ action: "conversation", id });
      // Another chat was opened while this one loaded.
      if (seq !== openSeq || from !== chat || showLive()) return;
      stopSpeaking();
      startChat();
      chat.conversationId = id;
      chat.title = messages.find((m) => m.role === "user")?.content || "";
      chat.asked = messages.filter((m) => m.role === "user").map((m) => m.content);
      chat.recall = chat.asked.length;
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

  // ---- Admin Mode, model switch and Sorin settings (assets/orin-settings.js) ----
  const {
    openModelSwitch, openSettings, toggleOwner, unlockOwner,
  } = window.RPC_ORIN_PARTS.settings({
    $, ORIN_URL, closeReplyMenu, esc, loadConversations, modelName, ownerPin, playClip, post,
    refreshStatus, renderEmpty, renderThinkControl, setNotesPanel, setOwnerPin, setReplyQuote,
    stopSpeaking, unlockSpeech,
    forgetChats,
    get lastSupplierScan() { return lastSupplierScan; }, set lastSupplierScan(v) { lastSupplierScan = v; },
    get notesPanel() { return notesPanel; }, set notesPanel(v) { notesPanel = v; },
    get status() { return status; }, set status(v) { status = v; },
  });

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
    // Opened about a specific record ("Ask Sorin" on a repair or a customer's
    // conversation): a fresh conversation, not whatever was being discussed before.
    // (One still working carries on; it's at the top of the chat.)
    if (ctx?.repairId || ctx?.customer) startChat();
    pageContext = ctx && (ctx.repairId || ctx.customer || (ctx.view && ctx.view !== "orin")) ? ctx : null;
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
      openChat({ fresh: true, focus: false });
      await new Promise((r) => setTimeout(r, 80));
      await enterOrin({ view, repairId });
      if (chat.busy || chat.conversationId) startChat();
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

/* Customer Intelligence (powered by Sorin) — dashboard, conversations,
   follow-ups, commitments, opportunities, and the owner's Meta connection
   settings. Server: api/meta.js. Read-only towards customers: nothing here
   sends a message; suggested replies are drafts to copy and send yourself. */
(() => {
  const API = "https://pricechecker-cyan.vercel.app/api/meta";
  const LS_PIN = "rpc_intake_pin";
  const LS_OWNER_PIN = "rpc_parts_owner_pin";
  const OWNER_PIN_TTL_MS = 12 * 60 * 60 * 1000;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* private mode */ } },
    remove(k) { try { localStorage.removeItem(k); } catch (_) { /* private mode */ } },
  };
  function ownerPin() {
    try {
      const saved = JSON.parse(store.get(LS_OWNER_PIN) || "null");
      if (saved && saved.pin && Date.now() - Number(saved.at) < OWNER_PIN_TTL_MS) return String(saved.pin);
    } catch (_) { /* ignore */ }
    return "";
  }
  const setOwnerPin = (pin) => (pin ? store.set(LS_OWNER_PIN, JSON.stringify({ pin, at: Date.now() })) : store.remove(LS_OWNER_PIN));

  async function post(payload, { owner = false } = {}) {
    let pin = ownerPin();
    if (owner && !pin) {
      pin = (window.prompt("Owner PIN") || "").trim();
      if (!pin) throw new Error("Owner PIN required.");
    }
    const res = await fetch(API, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ pin: store.get(LS_PIN) || "", ownerPin: pin || undefined, ...payload }),
    });
    let data = {};
    try { data = await res.json(); } catch (_) { /* not JSON */ }
    if (data.ownerPinRejected) {
      if (pin === ownerPin()) setOwnerPin("");
      throw new Error("The owner PIN was rejected.");
    }
    if (!res.ok || data.ok === false) { const e = new Error(data.error || `HTTP ${res.status}`); e.data = data; throw e; }
    if (owner && pin && (payload.action !== "status" || data.isOwner === true)) setOwnerPin(pin);
    return data;
  }

  const money = (n) => (n == null || n === "" ? "" : "TT$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 0 }));
  const when = (d) => {
    if (!d) return "";
    const t = new Date(d);
    const diff = Date.now() - t.getTime();
    if (Math.abs(diff) < 60000) return "just now";
    const fmt = (n, u) => `${n} ${u}${n === 1 ? "" : "s"}`;
    const ago = diff > 0;
    const a = Math.abs(diff);
    const s = a < 3600000 ? fmt(Math.round(a / 60000), "min") : a < 86400000 ? fmt(Math.round(a / 3600000), "hour") : a < 14 * 86400000 ? fmt(Math.round(a / 86400000), "day") : t.toLocaleDateString("en-TT", { day: "numeric", month: "short" });
    return /\d{1,2} \w{3}/.test(s) ? s : ago ? s + " ago" : "in " + s;
  };
  const dateTime = (d) => new Date(d).toLocaleString("en-TT", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const CHANNEL = { whatsapp: "WhatsApp", messenger: "Messenger", instagram: "Instagram" };
  const PRIORITY = { 1: "High", 2: "Medium", 3: "Low" };
  const TYPE_LABEL = {
    unanswered: "No reply yet", awaiting_quote: "Waiting for a quote", complaint: "Complaint", refund_warranty: "Refund / warranty", gone_quiet: "Went quiet",
    ready_by: "Ready-by promise", update_by: "Promised update", part_arrival: "Part arrival", honour_quote: "Honour price", will_check: "Check & update", warranty_discount: "Warranty / discount", ai_commitment: "Promise (Sorin)",
    quote: "Quoted", enquiry: "Enquiry", return_later: "Coming back later", awaiting_part: "Waiting on part",
  };

  let status = null;
  let accessError = "";
  let accessCheck = 0;
  let filters = { from: "", to: "", channel: "", priority: "", search: "", tab: "followup" };
  let lastStatusCheck = 0;
  let savedFollowups = null;
  let followupsError = "";
  let followupsRequest = 0;
  let followupsSaving = false;
  let conversationRequest = 0;
  let conversationContacts = [];
  let drawerOpener = null;

  // ---- Access: the nav button shows only where allowed -----------------------
  async function refreshAccess(force = false, { owner = false } = {}) {
    if (!force && Date.now() - lastStatusCheck < 60000) return;
    const check = ++accessCheck;
    lastStatusCheck = Date.now();
    let nextStatus = null;
    let error = "";
    if (store.get(LS_PIN)) {
      try {
        nextStatus = await post({ action: "status" }, { owner });
        if (typeof nextStatus.allowed !== "boolean") throw new Error("Invalid access response");
      } catch (err) {
        nextStatus = null;
        error = ["The owner PIN was rejected.", "Owner PIN required."].includes(err.message) ? err.message : "Couldn't check Customer Intelligence access. Try again.";
      }
    } else {
      error = "Sign in on this device to use Customer Intelligence.";
    }
    if (check !== accessCheck) return;
    status = nextStatus;
    accessError = error;
    syncAccessNav();
  }

  function syncAccessNav() {
    const btn = document.querySelector('.nav-btn[data-target="intel"]');
    if (btn) btn.hidden = !status?.allowed && $("view-intel").hidden;
  }

  // ---- Dashboard ---------------------------------------------------------------
  function shell() {
    const view = $("view-intel");
    if (!view || view.dataset.built) return;
    view.dataset.built = "1";
    view.innerHTML = `
      <div class="orin-banner is-blocking" id="ciAccess" hidden>
        <p id="ciAccessMessage" role="status"></p>
        <button type="button" class="ghost-btn" id="ciUnlock">Unlock with Owner PIN</button>
        <button type="button" class="ghost-btn" id="ciRetryAccess">Try again</button>
      </div>
      <section class="ci-page" id="ciDashboard" aria-labelledby="ciTitle" hidden>
        <header class="ci-head">
          <div class="ci-brand">
            <span class="orin-mark" aria-hidden="true"><svg class="icon"><use href="#i-orin"></use></svg></span>
            <div><h2 id="ciTitle">Customer Intelligence</h2><p>Customer conversations, follow-ups and opportunities — powered by Sorin</p></div>
          </div>
          <div class="ci-actions">
            <button type="button" class="ghost-btn" id="ciAsk"><svg class="icon"><use href="#i-orin"></use></svg>Ask Sorin</button>
            <button type="button" class="ghost-btn" id="ciRefresh"><svg class="icon"><use href="#i-refresh"></use></svg>Re-check</button>
            <button type="button" class="ghost-btn orin-icon-btn" id="ciSettingsBtn" title="Connections & settings" aria-label="Connections & settings"><svg class="icon"><use href="#i-gear"></use></svg></button>
          </div>
        </header>
        <div class="ci-workspace">
        <div class="ci-main">
        <div id="ciNotes"></div>
        <form class="ci-filters" id="ciFilters" autocomplete="off">
          <label><span class="field-label">From</span><input type="date" class="text-input" name="from" /></label>
          <label><span class="field-label">To</span><input type="date" class="text-input" name="to" /></label>
          <label><span class="field-label">Channel</span><span class="select-wrap"><select class="text-input select-input" name="channel"><option value="">All</option><option value="whatsapp">WhatsApp</option><option value="messenger">Messenger</option><option value="instagram">Instagram</option></select></span></label>
          <label><span class="field-label">Priority</span><span class="select-wrap"><select class="text-input select-input" name="priority"><option value="">Any</option><option value="1">High</option><option value="2">Medium</option><option value="3">Low</option></select></span></label>
          <label class="ci-filter-search"><span class="field-label">Customer, device or repair</span><input type="search" class="text-input" name="search" placeholder="Search…" /></label>
        </form>
        <div class="ci-kpis" id="ciKpis"></div>
        <div class="ci-grid">
          <section class="ci-card ci-span-2"><h3>Sorin's priorities</h3><div id="ciPriorities"></div></section>
          <section class="ci-card ci-span-2">
            <div class="ci-tabs" role="tablist">
              <button type="button" role="tab" data-ci-tab="followup">Follow-ups</button>
              <button type="button" role="tab" data-ci-tab="commitment">Commitments</button>
              <button type="button" role="tab" data-ci-tab="opportunity">Opportunities</button>
            </div>
            <div id="ciItems"></div>
          </section>
          <section class="ci-card"><h3>Most requested devices</h3><div id="ciDevices"></div></section>
          <section class="ci-card"><h3>Most requested repairs</h3><div id="ciRepairs"></div></section>
          <section class="ci-card"><h3>Wanted but not in stock</h3><div id="ciParts"></div></section>
          <section class="ci-card"><h3>Channels</h3><div id="ciChannels"></div></section>
          <section class="ci-card ci-span-2"><div class="ci-card-head"><h3>Recent conversations</h3><button type="button" class="ghost-btn" id="ciWeeklyBtn">Weekly report</button></div><div id="ciWeekly"></div><div id="ciRecent"></div></section>
        </div>
        </div>
        ${followupsPanel("ciFollowupsTitle")}
        </div>
      </section>`;
    $("ciUnlock").addEventListener("click", () => openIntel({ owner: true }));
    $("ciRetryAccess").addEventListener("click", () => openIntel());
    $("ciFilters").addEventListener("change", onFilter);
    let t;
    $("ciFilters").addEventListener("input", (e) => { if (e.target.name === "search") { clearTimeout(t); t = setTimeout(() => onFilter(), 300); } });
    $("ciFilters").addEventListener("submit", (e) => e.preventDefault());
    view.querySelectorAll("[data-ci-tab]").forEach((b) => b.addEventListener("click", () => { filters.tab = b.dataset.ciTab; loadItems(); }));
    $("ciRefresh").addEventListener("click", async () => { $("ciRefresh").disabled = true; try { await post({ action: "refresh" }); await load(); } catch (err) { toast(err.message); } finally { $("ciRefresh").disabled = false; } });
    $("ciSettingsBtn").addEventListener("click", openSettings);
    $("ciAsk").addEventListener("click", () => window.RPC_ASK_ORIN?.({ view: "intel" }));
    $("ciWeeklyBtn").addEventListener("click", loadWeekly);
    bindFollowups(view.querySelector(".ci-saved-followups"));
    view.addEventListener("click", onClick);
  }

  function onFilter() {
    const f = new FormData($("ciFilters"));
    Object.assign(filters, { from: f.get("from") || "", to: f.get("to") || "", channel: f.get("channel") || "", priority: f.get("priority") || "", search: (f.get("search") || "").trim() });
    load();
  }

  async function load() {
    try {
      const { dashboard: d, dataStatus } = await post({ action: "dashboard", from: filters.from, to: filters.to, channel: filters.channel });
      renderNotes(dataStatus);
      renderDashboard(d);
      loadItems();
    } catch (err) {
      $("ciNotes").innerHTML = `<div class="orin-banner is-blocking"><p>${esc(err.message)}</p></div>`;
    }
  }

  function renderNotes(ds) {
    const notes = ds?.notes || [];
    const owner = status?.isOwner || !!ownerPin();
    $("ciNotes").innerHTML = notes.length ? `<div class="ci-note">${notes.map((n) => `<p>${esc(n)}</p>`).join("")}
      ${owner ? `<p class="ci-note-actions"><button type="button" class="ghost-btn" data-ci-open-settings>Connect channels</button>${ds.demoMessages ? `<button type="button" class="ghost-btn" data-ci-demo="remove">Remove demo data</button>` : `<button type="button" class="ghost-btn" data-ci-demo="load">Load demo conversations</button>`}</p>` : ""}</div>` : "";
  }

  function kpi(label, value, sub, target) {
    return `<button type="button" class="ci-kpi" data-ci-jump="${esc(target)}"><span class="ci-kpi-value">${esc(value)}</span><span class="ci-kpi-label">${esc(label)}</span>${sub ? `<span class="ci-kpi-sub">${esc(sub)}</span>` : ""}</button>`;
  }

  function renderDashboard(d) {
    const c = d.counts;
    const p = d.potential;
    $("ciKpis").innerHTML = [
      kpi("Waiting for a reply", c.unanswered, "", "followup"),
      kpi("Follow-ups due today", c.followupsToday, "", "followup"),
      kpi("Overdue commitments", c.overdueCommitments, c.upcomingCommitments ? `${c.upcomingCommitments} upcoming` : "", "commitment"),
      kpi("Open opportunities", c.openOpportunities, p ? `${money(p.estRevenue)} potential${p.estGrossProfit != null ? " · " + money(p.estGrossProfit) + " est. profit" : ""}` : "", "opportunity"),
      kpi("Complaints", c.complaints, "", "followup"),
    ].join("");
    $("ciPriorities").innerHTML = d.priorities.length ? d.priorities.map(itemRow).join("") : empty("Nothing needs attention right now.");
    const bars = (list, key = "mentions") => {
      if (!list.length) return empty("No data for this period.");
      const max = Math.max(...list.map((x) => x[key])) || 1;
      return `<ul class="ci-bars">${list.map((x) => `<li><span class="ci-bar-label">${esc(x.label)}</span><span class="ci-bar"><span style="width:${Math.round((x[key] / max) * 100)}%"></span></span><span class="ci-bar-n">${x[key]}</span></li>`).join("")}</ul>`;
    };
    $("ciDevices").innerHTML = bars(d.mostRequestedDevices);
    $("ciRepairs").innerHTML = bars(d.mostRequestedRepairs);
    $("ciParts").innerHTML = d.unavailableParts.length ? `<ul class="ci-list-plain">${d.unavailableParts.map((u) => `<li><strong>${esc(u.label)}</strong> — ${u.customers} customer${u.customers === 1 ? "" : "s"}${u.estRevenue ? ` · ${money(u.estRevenue)} quoted` : ""}</li>`).join("")}</ul>` : empty("No missed sales from parts out of stock.");
    $("ciChannels").innerHTML = d.channels.length ? `<table class="orin-table ci-table"><thead><tr><th>Channel</th><th>Customers</th><th>Booked</th><th>Conv.</th><th>Reply</th></tr></thead><tbody>${d.channels.map((ch) => `<tr><td>${esc(CHANNEL[ch.channel] || ch.channel)}${ch.fromAds ? ` <small>${ch.fromAds} from ads</small>` : ""}</td><td>${ch.customers}</td><td>${ch.bookedRepairs}</td><td>${ch.conversionPercent == null ? "—" : ch.conversionPercent + "%"}</td><td>${ch.medianReplyMinutes == null ? "—" : fmtMinutes(ch.medianReplyMinutes)}</td></tr>`).join("")}</tbody></table><p class="orin-fine">Booked = a repair logged for that customer after they wrote in. Reply = median time to first reply.</p>` : empty("No conversations in this period.");
    $("ciRecent").innerHTML = d.recent.length ? `<ul class="ci-recent">${d.recent.map((m) => `<li><button type="button" data-ci-contact="${esc(m.contactId)}"><span class="ci-chip ci-ch-${esc(m.channel)}">${esc(CHANNEL[m.channel] || m.channel)}</span><strong>${esc(m.customer || "Customer")}</strong><span class="ci-dir">${m.direction === "in" ? "wrote" : "you replied"}</span><span class="ci-recent-body">${esc(m.body)}</span><time>${esc(when(m.sentAt))}</time></button></li>`).join("")}</ul>` : empty("No conversations yet.");
  }

  const fmtMinutes = (m) => (m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`);
  const empty = (t) => `<p class="ops-empty">${esc(t)}</p>`;

  function itemRow(i) {
    const quoted = i.quoted ?? i.quoted_amount;
    const est = i.estRevenue ?? i.est_revenue;
    const gp = i.estGrossProfit ?? i.est_gross_profit;
    const due = i.dueAt || i.due_at;
    const overdue = due && new Date(due) < new Date() && ["open", "missed"].includes(i.status);
    const contact = i.contactId || i.contact_id;
    const customer = i.customer || i.display_name || "";
    const channel = i.channel || "";
    const ticket = i.ticketId || i.ticket_id;
    return `<article class="ci-item ci-p${i.priority}${i.demo || i.is_demo ? " ci-demo" : ""}" data-item="${esc(i.id)}">
      <div class="ci-item-main">
        <p class="ci-item-meta"><span class="ci-chip ci-type">${esc(TYPE_LABEL[i.type] || i.type)}</span>${channel ? `<span class="ci-chip ci-ch-${esc(channel)}">${esc(CHANNEL[channel] || channel)}</span>` : ""}<span class="ci-chip ci-prio">${PRIORITY[i.priority] || ""}</span>${i.status === "missed" ? `<span class="ci-chip ci-bad">Missed</span>` : ""}${i.demo || i.is_demo ? `<span class="ci-chip">Demo</span>` : ""}${i.source === "ai" ? `<span class="ci-chip">Found by Sorin</span>` : ""}</p>
        <h4>${esc(i.title)}</h4>
        ${i.detail ? `<p class="ci-item-detail">${esc(i.detail)}</p>` : ""}
        <p class="ci-item-facts">
          ${customer ? `<span>${esc(customer)}</span>` : ""}
          ${due ? `<span class="${overdue ? "ci-overdue" : ""}">${overdue ? "Overdue · " : "Due "}${esc(dateTime(due))}${(i.duePrecision || i.due_precision) === "approx" ? " (approx.)" : ""}</span>` : ""}
          ${quoted != null && quoted !== "" ? `<span>Quoted ${esc(money(quoted))}</span>` : ""}
          ${est != null && est !== "" && Number(est) !== Number(quoted) ? `<span>Est. ${esc(money(est))}</span>` : ""}
          ${gp != null && gp !== "" ? `<span>Est. profit ${esc(money(gp))}</span>` : ""}
          ${i.confidence ? `<span>${esc(i.confidence)} confidence</span>` : ""}
          ${i.assignedTo || i.assigned_to ? `<span>Assigned: ${esc(i.assignedTo || i.assigned_to)}</span>` : ""}
          ${ticket ? `<a href="#" class="orin-repair-link" data-repair="${esc(ticket)}">Repair #${esc(ticket)}</a>` : ""}
        </p>
      </div>
      <div class="ci-item-actions">
        ${contact ? `<button type="button" class="ghost-btn" data-ci-contact="${esc(contact)}">Open conversation</button>` : ""}
        ${["open", "missed", "snoozed"].includes(i.status) ? `
          <button type="button" class="ghost-btn" data-ci-do="done">Done</button>
          <button type="button" class="ghost-btn" data-ci-do="snooze">Snooze</button>
          <button type="button" class="ghost-btn" data-ci-do="assign">Assign</button>
          <button type="button" class="ghost-btn" data-ci-do="dismiss">Dismiss</button>` : `<button type="button" class="ghost-btn" data-ci-do="reopen">Reopen</button>`}
      </div>
    </article>`;
  }

  async function loadItems() {
    document.querySelectorAll("[data-ci-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.ciTab === filters.tab)));
    try {
      const { items } = await post({ action: "items", kind: filters.tab, priority: Number(filters.priority) || 0, channel: filters.channel, search: filters.search, from: filters.from, to: filters.to });
      $("ciItems").innerHTML = items.length ? items.map((i) => itemRow({ ...i, customer: i.display_name, contactId: i.contact_id, demo: i.is_demo })).join("") : empty("Nothing here — all clear.");
    } catch (err) { $("ciItems").innerHTML = empty(err.message); }
  }

  async function loadWeekly() {
    try {
      const { weekly: w } = await post({ action: "weekly" });
      const ch = (x) => `${x.now} <small>(${x.change >= 0 ? "+" : ""}${x.change} vs last week)</small>`;
      $("ciWeekly").innerHTML = `<div class="ci-weekly">
        <p><strong>${esc(w.period.thisWeek.from)} → ${esc(w.period.thisWeek.to)}</strong></p>
        <ul class="ci-list-plain">
          <li>Customers who wrote in: ${ch(w.customersWhoWroteIn)}</li>
          <li>Repairs booked from conversations: ${ch(w.repairsBookedFromConversations)}</li>
          <li>Messages: ${ch(w.messages)}</li>
          ${w.risingDemand.length ? `<li>Rising demand: ${w.risingDemand.map((d) => `${esc(d.label)} (${d.mentions}, was ${d.lastWeek})`).join(", ")}</li>` : ""}
          <li>Open now: ${w.openNow.unanswered} waiting for a reply · ${w.openNow.overdueCommitments} overdue commitments · ${w.openNow.openOpportunities} opportunities</li>
        </ul><p class="orin-fine">${esc(w.notes.join(" "))}</p></div>`;
    } catch (err) { toast(err.message); }
  }

  async function onClick(e) {
    const contactBtn = e.target.closest("[data-ci-contact]");
    if (contactBtn) { openConversation(contactBtn.dataset.ciContact); return; }
    const jump = e.target.closest("[data-ci-jump]");
    if (jump) { filters.tab = jump.dataset.ciJump; loadItems(); $("ciItems").scrollIntoView({ behavior: "smooth", block: "start" }); return; }
    const repair = e.target.closest(".orin-repair-link");
    if (repair) { e.preventDefault(); closeDrawer(); window.RPC_SHOW_VIEW?.("intake"); setTimeout(() => window.RPC_OPEN_TICKET_BY_ID?.(repair.dataset.repair), 50); return; }
    const act = e.target.closest("[data-ci-do]");
    if (act) { await itemAction(act.closest("[data-item]").dataset.item, act.dataset.ciDo); return; }
    if (e.target.closest("[data-ci-open-settings]")) { openSettings(); return; }
    const demo = e.target.closest("[data-ci-demo]");
    if (demo) {
      try {
        if (demo.dataset.ciDemo === "load") { await post({ action: "loadDemo" }, { owner: true }); toast("Demo conversations loaded — marked “Demo” everywhere."); }
        else { await post({ action: "removeDemo" }, { owner: true }); loadFollowups(); toast("Demo data removed."); }
        load();
      } catch (err) { toast(err.message); }
    }
  }

  async function itemAction(id, action) {
    const payload = { action: "updateItem", id, do: action };
    if (action === "snooze") {
      const days = window.prompt("Snooze for how many days?", "1");
      if (!days) return;
      payload.until = new Date(Date.now() + Math.max(0.04, Number(days) || 1) * 86400000).toISOString();
    }
    if (action === "assign") {
      const who = window.prompt("Assign to (name):");
      if (!who) return;
      payload.assignee = who;
    }
    try { await post(payload); load(); if ($("ciDrawer") && !$("ciDrawer").hidden) openConversation($("ciDrawer").dataset.contact); }
    catch (err) { toast(err.message); }
  }

  // ---- Shared, manually saved follow-ups -----------------------------------------
  function followupsPanel(titleId, inDrawer = false) {
    return `<aside class="ci-saved-followups" aria-labelledby="${titleId}">
      <header class="ci-saved-head">
        <h3 id="${titleId}" tabindex="-1">Follow-up list <span data-ci-saved-count hidden></span></h3>
        ${inDrawer ? '<button type="button" class="ghost-btn" data-ci-add-followup disabled>Add to follow-up list</button>' : ''}
        <p class="ci-saved-message" role="status"></p>
      </header>
      <div class="ci-saved-contents"></div>
    </aside>`;
  }

  function renderFollowups() {
    document.querySelectorAll(".ci-saved-followups").forEach((panel) => {
      const count = panel.querySelector("[data-ci-saved-count]");
      count.hidden = !savedFollowups?.length;
      count.textContent = savedFollowups?.length || "";
      const contents = panel.querySelector(".ci-saved-contents");
      const markup = followupsError ? `<p class="orin-error">${esc(followupsError)}</p><button type="button" class="ghost-btn" data-ci-retry-followups>Try again</button>`
        : !savedFollowups ? empty("Loading follow-ups…")
        : !savedFollowups.length ? empty(panel.closest(".ci-drawer") ? "No customers yet." : "Open a conversation to add a customer.")
        : `<ul class="ci-saved-list">${savedFollowups.map((f) => {
          const name = esc(f.name || "Customer");
          return `<li data-ci-saved-id="${esc(f.contactId)}">
            <div class="ci-saved-customer"><button type="button" class="ci-saved-open" data-ci-open-saved>${name}</button>
              <span class="ci-sub">${esc(CHANNEL[f.channel] || f.channel)}${f.demo ? " · Demo" : ""}</span></div>
            ${f.note ? `<p class="ci-saved-note">${esc(f.note)}</p>` : ""}
            <div class="ci-saved-actions">
              <button type="button" class="ghost-btn" data-ci-edit-note>${f.note ? "Edit note" : "Add note"}</button>
              <button type="button" class="ghost-btn" data-ci-complete-followup aria-label="Mark follow-up for ${name} done">Done</button>
            </div>
            <form class="ci-saved-form" hidden>
              <label><span class="field-label">Follow-up note</span><textarea class="text-input" name="note" rows="2" maxlength="1000"></textarea></label>
              <div class="ci-saved-actions"><button type="submit" class="ghost-btn">Save note</button><button type="button" class="ghost-btn" data-ci-cancel-note>Cancel</button></div>
            </form>
          </li>`;
        }).join("")}</ul>`;
      if (contents.savedMarkup !== markup) {
        contents.innerHTML = markup;
        contents.savedMarkup = markup;
      }
    });
    updateFollowupButton();
  }

  function updateFollowupButton() {
    const button = $("ciDrawer")?.querySelector("[data-ci-add-followup]");
    if (!button) return;
    const added = savedFollowups?.some((f) => conversationContacts.includes(f.contactId));
    button.textContent = added ? "On follow-up list" : "Add to follow-up list";
    button.disabled = followupsSaving || !savedFollowups || !conversationContacts.length || added;
  }

  async function loadFollowups() {
    if (followupsSaving) return;
    const request = ++followupsRequest;
    try {
      const data = await post({ action: "savedFollowups" });
      if (request !== followupsRequest) return;
      savedFollowups = data.followups;
      followupsError = "";
    } catch (err) {
      if (request !== followupsRequest) return;
      savedFollowups = null;
      followupsError = err.message;
    }
    renderFollowups();
  }

  async function changeFollowup(panel, button, operation, contactId, note) {
    if (followupsSaving) return;
    ++followupsRequest;
    followupsSaving = true;
    button.disabled = true;
    updateFollowupButton();
    const message = panel.querySelector(".ci-saved-message");
    message.textContent = "";
    try {
      const data = await post({ action: "updateSavedFollowup", do: operation, contactId, note });
      savedFollowups = data.followups;
      followupsError = "";
      message.textContent = { add: "Customer added.", edit: "Note saved.", remove: "Follow-up marked done." }[operation];
      if (operation === "edit") button.closest("form").hidden = true;
      renderFollowups();
      if (panel.getClientRects().length && document.activeElement === document.body) {
        const row = Array.from(panel.querySelectorAll("[data-ci-saved-id]")).find((item) => item.dataset.ciSavedId === contactId);
        (row?.querySelector("[data-ci-edit-note]") || panel.querySelector("h3")).focus({ preventScroll: true });
      }
    } catch (err) {
      message.textContent = err.message;
    } finally {
      followupsSaving = false;
      button.disabled = false;
      updateFollowupButton();
    }
  }

  function bindFollowups(panel) {
    panel.addEventListener("click", (e) => {
      const button = e.target.closest("button");
      if (!button) return;
      const row = button.closest("[data-ci-saved-id]");
      const contactId = row?.dataset.ciSavedId;
      if (button.matches("[data-ci-add-followup]")) changeFollowup(panel, button, "add", $("ciDrawer").dataset.contact);
      if (button.matches("[data-ci-retry-followups]")) loadFollowups();
      if (button.matches("[data-ci-open-saved]")) openConversation(contactId);
      if (button.matches("[data-ci-complete-followup]")) changeFollowup(panel, button, "remove", contactId);
      if (button.matches("[data-ci-edit-note], [data-ci-cancel-note]")) {
        const form = row.querySelector("form");
        form.hidden = button.matches("[data-ci-cancel-note]");
        if (form.hidden) {
          row.querySelector("[data-ci-edit-note]").focus();
        } else {
          form.elements.note.value = row.querySelector(".ci-saved-note")?.textContent || "";
          form.elements.note.focus();
        }
      }
    });
    panel.addEventListener("submit", (e) => {
      e.preventDefault();
      const form = e.target;
      changeFollowup(panel, e.submitter || form.querySelector('[type="submit"]'), "edit", form.closest("[data-ci-saved-id]").dataset.ciSavedId, form.elements.note.value);
    });
  }

  // ---- Conversation drawer -------------------------------------------------------
  function drawerEl() {
    let el = $("ciDrawer");
    if (!el) {
      el = document.createElement("div");
      el.id = "ciDrawer";
      el.className = "modal-backdrop ci-drawer";
      el.hidden = true;
      el.innerHTML = `<div class="modal-panel ci-drawer-panel" role="dialog" aria-modal="true" aria-labelledby="ciDrawerTitle">
        <div class="ci-drawer-conversation"></div>
        ${followupsPanel("ciDrawerFollowupsTitle", true)}
      </div>`;
      document.body.appendChild(el);
      bindFollowups(el.querySelector(".ci-saved-followups"));
      renderFollowups();
      el.addEventListener("click", (e) => { if (e.target === el || e.target.closest("[data-ci-close]")) closeDrawer(); else onDrawerClick(e); });
      document.addEventListener("keydown", (e) => {
        if (el.hidden) return;
        if (e.key === "Escape") closeDrawer();
        if (e.key !== "Tab" || e.defaultPrevented) return;
        const controls = Array.from(el.querySelectorAll("button:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], summary"))
          .filter((control) => control.getClientRects().length);
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (!el.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first)?.focus();
        }
      });
    }
    return el;
  }
  function closeDrawer() {
    const el = $("ciDrawer");
    if (!el || el.hidden) return;
    el.hidden = true;
    ++conversationRequest;
    conversationContacts = [];
    drawerOpener?.focus({ preventScroll: true });
    drawerOpener = null;
  }

  function refreshConversation(contactId) {
    const el = $("ciDrawer");
    if (el && !el.hidden && el.dataset.contact === contactId) openConversation(contactId);
  }

  async function openConversation(contactId) {
    const el = drawerEl();
    const request = ++conversationRequest;
    const conversation = el.querySelector(".ci-drawer-conversation");
    const switching = el.dataset.contact !== contactId;
    const wasHidden = el.hidden;
    if (wasHidden) drawerOpener = document.activeElement;
    el.classList.toggle("ci-stay", !wasHidden);
    el.dataset.contact = contactId;
    el.hidden = false;
    conversationContacts = [];
    updateFollowupButton();
    if (wasHidden || switching) {
      el.querySelector(".ci-saved-message").textContent = "";
      loadFollowups();
    }
    const close = `<button type="button" class="modal-close" data-ci-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>`;
    conversation.innerHTML = `<div class="modal-header"><h3 id="ciDrawerTitle">Conversation</h3>${close}</div><div class="modal-body"><p class="ops-empty">Loading…</p></div>`;
    conversation.querySelector("[data-ci-close]").focus({ preventScroll: true });
    let data;
    try { data = await post({ action: "conversation", contactId }); }
    catch (err) {
      if (request === conversationRequest) conversation.querySelector(".modal-body").innerHTML = `<p class="orin-error" role="alert">${esc(err.message)}</p>`;
      return;
    }
    if (request !== conversationRequest) return;
    const c = data.contact;
    conversationContacts = data.contacts.filter((contact) => contact.demo === c.demo).map((contact) => contact.id);
    updateFollowupButton();
    // Stashed for "Ask Sorin about this customer" — so it can hand Sorin who this is
    // without the person having to say the name again.
    el.dataset.customerName = c.name || "";
    el.dataset.customerPhone = c.phone || "";
    el.dataset.customerChannel = data.contacts.map((x) => CHANNEL[x.channel] || x.channel).join(" / ");
    const owner = status?.isOwner || !!ownerPin();
    const aiFacts = data.ai?.facts || {};
    let lastDay = "";
    const timeline = data.messages.map((m) => {
      const d = new Date(m.sentAt).toLocaleDateString("en-TT", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
      const sep = d !== lastDay ? `<p class="ci-day">${esc(d)}</p>` : "";
      lastDay = d;
      return `${sep}<div class="ci-msg ci-msg-${m.direction}" id="ci-m-${m.id}"><p>${esc(m.body)}</p><span>${esc(CHANNEL[m.channel] || m.channel)} · ${esc(new Date(m.sentAt).toLocaleTimeString("en-TT", { hour: "numeric", minute: "2-digit" }))}${m.referral ? " · from an ad" + (m.referral.headline ? ": " + esc(m.referral.headline) : "") : ""}${m.demo ? " · demo" : ""} · #${m.id}</span></div>`;
    }).join("");
    const matchBox = c.match === "suggested"
      ? `<div class="ci-note"><p>Possible match by name only — confirm before linking:</p>${c.candidates.map((k) => `<button type="button" class="ghost-btn" data-ci-link-phone="${esc(k.key)}">${esc(k.name)} (${esc(k.source)}, …${esc(String(k.key).slice(-4))})</button>`).join(" ")}<button type="button" class="ghost-btn" data-ci-reject>Not the same person</button></div>`
      : "";
    const focusClose = conversation.contains(document.activeElement);
    conversation.innerHTML = `
        <div class="modal-header"><div><p class="modal-eyebrow">${data.contacts.map((x) => esc(CHANNEL[x.channel] || x.channel)).join(" · ")}${c.demo ? " · DEMO" : ""}</p><h3 id="ciDrawerTitle">${esc(c.name || "Customer")}</h3>
          <p class="ci-sub">${c.phone ? esc(formatPhone(c.phone)) + " · " : ""}${esc(c.matchReason || "")}</p></div>
          ${close}</div>
        <div class="modal-body ci-drawer-body">
          ${matchBox}
          <section class="ci-summary">
            <div class="ci-card-head"><h4>Sorin's summary</h4><button type="button" class="ghost-btn" data-ci-summarize>${data.ai ? "Refresh" : "Summarise"}</button></div>
            ${data.ai ? `<p>${esc(data.ai.summary)}</p>
              ${aiFacts.nextAction ? `<p><strong>Suggested next step:</strong> ${esc(aiFacts.nextAction)}</p>` : ""}
              ${aiFacts.suggestedReply ? `<div class="ci-draft"><p class="field-label">Suggested reply — a draft; send it yourself if you agree</p><p>${esc(aiFacts.suggestedReply)}</p><button type="button" class="ghost-btn" data-ci-copy>Copy</button></div>` : ""}
              ${(aiFacts.facts || []).length ? `<details><summary>Facts and sources</summary><ul class="ci-list-plain">${aiFacts.facts.map((f) => `<li>${esc(f.statement)} ${f.messageIds.map((id) => `<a href="#ci-m-${id}">#${id}</a>`).join(" ")}</li>`).join("")}</ul></details>` : ""}
              <p class="orin-fine">AI interpretation, updated ${esc(when(data.ai.updated_at))} — check it against the messages below.</p>` : `<p class="orin-fine">Not summarised yet. Summaries use the AI budget; the follow-ups and timeline below don't.</p>`}
          </section>
          ${data.items.length ? `<section><h4>Follow-ups, commitments & opportunities</h4>${data.items.map((i) => itemRow({ ...i, customer: "", contactId: "", demo: i.is_demo })).join("")}</section>` : ""}
          <section><h4>Repairs</h4>
            ${data.tickets.length ? `<ul class="ci-list-plain">${data.tickets.map((t) => `<li><a href="#" class="orin-repair-link" data-repair="${esc(t.id)}">Repair #${esc(t.id)}</a> — ${esc(t.device)} · ${esc(t.issues)} · <strong>${esc(t.status)}</strong>${t.price != null ? ` · ${esc(money(t.price))} (paid ${esc(money(t.paid))})` : ""} · ${esc(when(t.createdAt))}</li>`).join("")}</ul>` : empty("No repairs linked yet.")}
            <form class="ci-link-form" data-ci-link-form><input class="text-input" name="ticket" placeholder="Link to repair # (e.g. TMX0ABC123)" /><button type="submit" class="ghost-btn">Link</button></form>
          </section>
          <section><h4>Conversation</h4><div class="ci-timeline">${timeline || empty("No messages.")}</div></section>
        </div>
        <div class="modal-footer"><div class="form-actions">
          ${owner ? `<button type="button" class="ghost-btn" data-ci-export>Export</button><button type="button" class="ghost-btn danger-btn" data-ci-delete>Delete data</button>` : ""}
          <button type="button" class="ghost-btn" data-ci-ask>Ask Sorin about this customer</button>
          <button type="button" class="primary-btn" data-ci-close>Close</button>
        </div></div>`;
    if (focusClose) conversation.querySelector("[data-ci-close]").focus({ preventScroll: true });
    const timelineEl = conversation.querySelector(".ci-timeline");
    timelineEl.scrollTop = timelineEl.scrollHeight;
    const body = conversation.querySelector(".ci-drawer-body");
    body.scrollTop = body.scrollHeight;
    conversation.querySelector("[data-ci-link-form]").addEventListener("submit", async (e) => {
      e.preventDefault();
      const ticket = e.target.ticket.value.trim();
      if (!ticket) return;
      try { await post({ action: "link", contactId: c.id, ticketId: ticket }); refreshConversation(c.id); load(); } catch (err) { toast(err.message); }
    });
  }

  async function onDrawerClick(e) {
    const el = $("ciDrawer");
    const contactId = el.dataset.contact;
    const repair = e.target.closest(".orin-repair-link");
    if (repair) { e.preventDefault(); closeDrawer(); window.RPC_SHOW_VIEW?.("intake"); setTimeout(() => window.RPC_OPEN_TICKET_BY_ID?.(repair.dataset.repair), 50); return; }
    const act = e.target.closest("[data-ci-do]");
    if (act) { await itemAction(act.closest("[data-item]").dataset.item, act.dataset.ciDo); return; }
    if (e.target.closest("[data-ci-summarize]")) {
      const btn = e.target.closest("[data-ci-summarize]");
      btn.disabled = true; btn.textContent = "Summarising…";
      try { await post({ action: "summarize", contactId }); refreshConversation(contactId); } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = "Try again"; }
      return;
    }
    if (e.target.closest("[data-ci-copy]")) {
      const txt = e.target.closest(".ci-draft").querySelector("p:nth-of-type(2)").textContent;
      navigator.clipboard?.writeText(txt).then(() => toast("Copied — paste it into WhatsApp or Messenger to send.")).catch(() => {});
      return;
    }
    const linkPhone = e.target.closest("[data-ci-link-phone]");
    if (linkPhone) { try { await post({ action: "link", contactId, customerPhone: linkPhone.dataset.ciLinkPhone }); refreshConversation(contactId); load(); } catch (err) { toast(err.message); } return; }
    if (e.target.closest("[data-ci-reject]")) { try { await post({ action: "link", contactId, reject: true }); refreshConversation(contactId); } catch (err) { toast(err.message); } return; }
    if (e.target.closest("[data-ci-ask]")) {
      const { customerName, customerPhone, customerChannel } = el.dataset;
      closeDrawer();
      window.RPC_ASK_ORIN?.({ view: "intel", customer: customerName, customerPhone, customerChannel });
      return;
    }
    if (e.target.closest("[data-ci-export]")) {
      try {
        const r = await post({ action: "exportConversation", contactId }, { owner: true });
        const blob = new Blob([r.text], { type: "text/plain" });
        const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: r.filename });
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      } catch (err) { toast(err.message); }
      return;
    }
    if (e.target.closest("[data-ci-delete]")) {
      if (!window.confirm("Permanently delete this conversation's messages, findings, summary and saved follow-up from JQ Price Checker?")) return;
      try {
        await post({ action: "deleteConversation", contactId }, { owner: true });
        if (el.dataset.contact === contactId) closeDrawer();
        load();
        loadFollowups();
        toast("Conversation data deleted.");
      } catch (err) { toast(err.message); }
    }
  }

  const formatPhone = (d) => (/^1868\d{7}$/.test(d) ? `+1 868-${d.slice(4, 7)}-${d.slice(7)}` : "+" + d);
  const toast = (m) => (window.RPC_TOAST ? window.RPC_TOAST(m) : window.alert(m));

  // ---- Owner settings & Meta connections ---------------------------------------------
  async function openSettings() {
    let s, conn;
    try {
      [s, conn] = await Promise.all([post({ action: "getSettings" }, { owner: true }), post({ action: "connections" }, { owner: true })]);
    } catch (err) { toast(err.message); return; }
    let modal = $("ciSettingsModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "ciSettingsModal";
      modal.className = "modal-backdrop";
      document.body.appendChild(modal);
      modal.addEventListener("click", (e) => { if (e.target === modal || e.target.closest("[data-ci-close]")) modal.hidden = true; else onSettingsClick(e); });
    }
    const cfg = conn.config;
    const st = s.settings;
    const check = (ok, label) => `<li class="${ok ? "ci-ok" : "ci-missing"}">${ok ? "✓" : "✗"} ${esc(label)}</li>`;
    const chCard = (id, title, body) => {
      const ch = conn.channels[id];
      const verified = !!ch?.verifiedAt;
      const state = !verified ? (ch?.lastError ? "Error" : "Not connected") : ch.enabled ? "Connected and syncing" : "Connected — sync off";
      return `<section class="ci-conn">
        <div class="ci-card-head"><h4>${esc(title)}</h4><span class="ci-chip ${verified && ch.enabled ? "ci-good" : verified ? "" : "ci-bad"}">${esc(state)}</span></div>
        ${verified ? `<p class="orin-fine">${esc(ch.name || ch.externalId)} · verified ${esc(when(ch.verifiedAt))}${ch.lastEventAt ? ` · last message received ${esc(when(ch.lastEventAt))}` : " · no messages received yet"}${ch.lastSyncAt ? ` · last import ${esc(when(ch.lastSyncAt))}` : ""}</p>` : ""}
        ${ch?.lastError ? `<p class="orin-error">${esc(ch.lastError)} <small>${esc(when(ch.lastErrorAt))}</small></p>` : ""}
        ${body}
        ${verified ? `<label class="reclaim-toggle"><input type="checkbox" data-ci-sync="${id}" ${ch.enabled ? "checked" : ""} /><span><strong>Sync messages</strong><small>Off: Sorin ignores new messages from this channel.</small></span></label>
          <button type="button" class="ghost-btn danger-btn" data-ci-disconnect="${id}">Disconnect</button>` : ""}
      </section>`;
    };
    const imp = conn.channels.messenger?.state?.import;
    const wa = conn.channels.whatsapp;
    modal.innerHTML = `
      <div class="modal-panel ci-settings-panel" role="dialog" aria-modal="true" aria-labelledby="ciSetTitle">
        <div class="modal-header"><div><p class="modal-eyebrow">Customer Intelligence</p><h3 id="ciSetTitle">Connections & settings</h3></div>
          <button type="button" class="modal-close" data-ci-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button></div>
        <div class="modal-body ci-settings-body">
          <section>
            <h4>Server setup</h4>
            <ul class="ci-checklist">
              ${check(cfg.appSecret, "META_APP_SECRET (verifies webhooks)")}
              ${check(cfg.verifyToken, "META_VERIFY_TOKEN (webhook subscription)")}
              ${check(cfg.tokenKey, "META_TOKEN_KEY (encrypts stored tokens)")}
              ${check(cfg.messenger, "META_PAGE_ID + META_PAGE_ACCESS_TOKEN (Messenger)")}
              ${check(cfg.embeddedSignup, "META_APP_ID + META_ES_CONFIG_ID (WhatsApp onboarding)")}
            </ul>
            <p class="orin-fine">Webhook callback URL for the Meta app: <code>${esc(conn.webhookUrl)}</code> · Graph API ${esc(conn.graphVersion)}. Values are set in Vercel → Settings → Environment Variables and are never shown here.</p>
          </section>
          ${chCard("messenger", "Facebook Messenger", `
            <p class="orin-fine">Needs a Page access token with pages_messaging, pages_manage_metadata and pages_read_engagement. Reading conversations with customers needs Advanced Access (Meta App Review) and a verified business. Meta only returns the last 20 messages of each past conversation.</p>
            <div class="ci-conn-actions">
              <button type="button" class="ghost-btn" data-ci-verify="messenger" ${cfg.messenger ? "" : "disabled"}>Verify connection</button>
              ${conn.channels.messenger?.verifiedAt ? `<button type="button" class="ghost-btn" data-ci-import>${imp?.done ? "Import again" : imp ? "Continue import" : "Import past conversations"}</button>` : ""}
            </div>
            ${imp ? `<p class="orin-fine">Import: ${imp.conversations} conversations, ${imp.messages} new messages${imp.done ? " — finished" : " — more to go"}.</p>` : ""}`)}
          ${chCard("whatsapp", "WhatsApp Business (coexistence)", `
            <div class="ci-note"><p><strong>Before connecting</strong> — coexistence keeps your WhatsApp Business app and number, but Meta changes some things on the app:</p>
              <ul class="ci-list-plain">
                <li>Linked devices are unlinked once (re-link them after). WhatsApp for Windows isn't supported as a companion.</li>
                <li>Broadcast lists become read-only; disappearing, view-once and live-location messages are turned off.</li>
                <li>Group chats aren't synced. Up to 6 months of 1:1 chat history can be shared, once, within 24 hours of connecting.</li>
                <li>Requires JQ Electronics to be a Meta Tech Provider (business verification + App Review). Sorin never sends messages through the API, so there's no WhatsApp charge.</li>
              </ul></div>
            ${wa?.verifiedAt ? `
              <div class="ci-conn-actions">
                <button type="button" class="ghost-btn" data-ci-wasync="smb_app_state_sync" ${wa.state?.requested_smb_app_state_sync ? "disabled" : ""}>${wa.state?.requested_smb_app_state_sync ? "Contacts requested" : "Import contacts (once)"}</button>
                <button type="button" class="ghost-btn" data-ci-wasync="history" ${wa.state?.requested_history ? "disabled" : ""}>${wa.state?.requested_history ? "History requested" : "Import chat history (once)"}</button>
              </div>
              ${wa.state?.history ? `<p class="orin-fine">History sync: phase ${wa.state.history.phase}, ${wa.state.history.progress}%.</p>` : ""}`
            : `<label class="reclaim-toggle"><input type="checkbox" id="ciCoexistOk" /><span><strong>I understand what changes on the WhatsApp Business app</strong><small>Nothing is changed until you complete Meta's sign-up window.</small></span></label>
               <button type="button" class="primary-btn" data-ci-wa-connect ${cfg.embeddedSignup && conn.appId && conn.esConfigId ? "" : "disabled"}>Connect WhatsApp Business app</button>
               ${cfg.embeddedSignup ? "" : `<p class="orin-fine">Unavailable until the server has META_APP_ID, META_ES_CONFIG_ID, META_APP_SECRET and META_TOKEN_KEY, and Meta approves the app as a Tech Provider.</p>`}`}`)}
          ${chCard("instagram", "Instagram DMs", `<p class="orin-fine">Future-ready: webhooks from an Instagram professional account linked to the Page are accepted and stored once instagram_manage_messages is approved. Enable sync after Meta grants access.</p>
            <button type="button" class="ghost-btn" data-ci-sync-ig>${conn.channels.instagram?.enabled ? "Stop accepting Instagram messages" : "Accept Instagram messages"}</button>`)}
          ${conn.failedEvents.length ? `<section><div class="ci-card-head"><h4>Sync errors</h4><button type="button" class="ghost-btn" data-ci-retry>Retry all</button></div><ul class="ci-list-plain">${conn.failedEvents.map((f) => `<li>${esc(dateTime(f.received_at))} · ${esc(f.source)} · ${f.attempts} attempt(s) — ${esc(f.error)}</li>`).join("")}</ul></section>` : ""}
          <section><h4>Costs</h4><p class="orin-fine">Meta: ${esc(money(conn.usage.metaCostUsd).replace("TT$", "US$"))} — ${esc(conn.usage.note)} Webhook events (30 days): ${conn.usage.webhookEventsLast30Days}. AI summaries count toward Sorin's monthly budget (see Sorin settings).</p></section>
          <section class="orin-settings-form"><h4>Settings</h4>
            <label class="field-label" for="ciSetRetention">Keep messages for (days)</label><input id="ciSetRetention" class="text-input" type="number" min="30" max="3650" value="${st.retentionDays}" />
            <label class="field-label" for="ciSetUnanswered">Flag a customer as waiting after (minutes)</label><input id="ciSetUnanswered" class="text-input" type="number" min="5" max="10080" value="${st.unansweredAfterMinutes}" />
            <label class="field-label" for="ciSetQuiet">"Went quiet" after (days)</label><input id="ciSetQuiet" class="text-input" type="number" min="1" max="60" value="${st.quietAfterDays}" />
            <label class="reclaim-toggle"><input type="checkbox" id="ciSetAi" ${st.aiSummaries ? "checked" : ""} /><span><strong>AI summaries</strong><small>Sorin summarises conversations (incrementally, redacted). Daily background summaries stop at ${Math.round(st.aiBackgroundMaxShare * 100)}% of the monthly AI budget.</small></span></label>
            <label class="field-label" for="ciSetDigest">Digest</label><span class="select-wrap"><select id="ciSetDigest" class="text-input select-input">${["daily", "weekly", "off"].map((v) => `<option value="${v}" ${st.digestFrequency === v ? "selected" : ""}>${v === "off" ? "Off" : v[0].toUpperCase() + v.slice(1)}</option>`).join("")}</select></span>
            <p class="field-label">Alerts</p>
            <div class="ci-alerts">${Object.entries(st.alerts).map(([k, v]) => `<label class="ci-check"><input type="checkbox" data-ci-alert="${k}" ${v ? "checked" : ""} /> ${esc({ unanswered: "Unanswered customers", followups: "Follow-ups", commitments: "Commitments", opportunities: "Opportunities", complaints: "Complaints", demand: "Demand changes", weekly: "Weekly report" }[k] || k)}</label>`).join("")}</div>
            <p class="field-label">Employee access — devices that may open Customer Intelligence (owner sessions always can)</p>
            <div class="ci-alerts">${s.devices.map((d) => `<label class="ci-check"><input type="checkbox" data-ci-device="${esc(d.id)}" ${st.allowedDevices.includes(d.id) ? "checked" : ""} /> ${esc(d.name)}</label>`).join("") || empty("No other devices.")}</div>
            <p class="orin-fine">Money (quotes, potential revenue) shows only on devices allowed to see invoice figures; estimated profit only in owner sessions.</p>
          </section>
          <section><h4>Demo data</h4><p class="orin-fine">Fake conversations to try the dashboard before Meta is connected. Always marked “Demo”.</p>
            <button type="button" class="ghost-btn" data-ci-demo="load">Load demo conversations</button> <button type="button" class="ghost-btn" data-ci-demo="remove">Remove demo data</button></section>
          <section><h4>Audit log</h4><button type="button" class="ghost-btn" data-ci-audit>Show recent activity</button><div id="ciAudit"></div></section>
          <p class="field-error" id="ciSetError" hidden></p>
        </div>
        <div class="modal-footer"><div class="form-actions"><button type="button" class="ghost-btn" data-ci-close>Close</button><button type="button" class="primary-btn" data-ci-save>Save settings</button></div></div>
      </div>`;
    modal.hidden = false;
    modal._conn = conn;
  }

  async function onSettingsClick(e) {
    const modal = $("ciSettingsModal");
    const conn = modal._conn;
    const guard = async (fn) => { try { await fn(); } catch (err) { toast(err.message); } };
    if (e.target.closest("[data-ci-save]")) {
      const num = (id) => Number($(id).value);
      const alerts = Object.fromEntries([...modal.querySelectorAll("[data-ci-alert]")].map((i) => [i.dataset.ciAlert, i.checked]));
      const allowedDevices = [...modal.querySelectorAll("[data-ci-device]")].filter((i) => i.checked).map((i) => i.dataset.ciDevice);
      return guard(async () => {
        await post({ action: "saveSettings", settings: { retentionDays: num("ciSetRetention"), unansweredAfterMinutes: num("ciSetUnanswered"), quietAfterDays: num("ciSetQuiet"), aiSummaries: $("ciSetAi").checked, digestFrequency: $("ciSetDigest").value, alerts, allowedDevices } }, { owner: true });
        modal.hidden = true;
        toast("Customer Intelligence settings saved.");
        load();
      });
    }
    const sync = e.target.closest("[data-ci-sync]");
    if (sync) return guard(async () => { await post({ action: "setChannel", channel: sync.dataset.ciSync, enabled: sync.checked }, { owner: true }); });
    if (e.target.closest("[data-ci-sync-ig]")) return guard(async () => { await post({ action: "setChannel", channel: "instagram", enabled: !conn.channels.instagram?.enabled }, { owner: true }); openSettings(); });
    const disc = e.target.closest("[data-ci-disconnect]");
    if (disc) {
      if (!window.confirm("Stop reading this channel and delete its stored access? Messages already saved are kept (delete them per conversation).")) return;
      return guard(async () => { const r = await post({ action: "disconnect", channel: disc.dataset.ciDisconnect }, { owner: true }); toast(r.note); openSettings(); });
    }
    if (e.target.closest("[data-ci-verify]")) return guard(async () => { await post({ action: "verifyMessenger" }, { owner: true }); toast("Messenger connection verified with Meta."); openSettings(); });
    if (e.target.closest("[data-ci-import]")) {
      const btn = e.target.closest("[data-ci-import]");
      btn.disabled = true;
      return guard(async () => {
        let restart = !!conn.channels.messenger?.state?.import?.done;
        for (let i = 0; i < 40; i++) {
          let r;
          try { r = await post({ action: "importMessenger", restart }, { owner: true }); }
          catch (err) { if (err.data?.retryable) { btn.textContent = "Meta is rate-limiting — waiting…"; await new Promise((res) => setTimeout(res, 30000)); continue; } throw err; }
          restart = false;
          btn.textContent = `Importing… ${r.import.conversations} conversations`;
          if (r.import.done) break;
        }
        openSettings();
      });
    }
    const wasync = e.target.closest("[data-ci-wasync]");
    if (wasync) {
      if (!window.confirm("Meta allows this only ONCE per connection, within 24 hours of connecting. Start now?")) return;
      return guard(async () => { await post({ action: "whatsappSync", type: wasync.dataset.ciWasync }, { owner: true }); toast("Requested — messages arrive over the next few minutes."); openSettings(); });
    }
    if (e.target.closest("[data-ci-wa-connect]")) {
      if (!$("ciCoexistOk")?.checked) { toast("Tick the box to confirm you've read what changes."); return; }
      return guard(() => launchEmbeddedSignup(conn));
    }
    if (e.target.closest("[data-ci-retry]")) return guard(async () => { const r = await post({ action: "retryFailed" }, { owner: true }); toast(`Retried ${r.retried}: ${r.succeeded} succeeded.`); openSettings(); });
    const demo = e.target.closest("[data-ci-demo]");
    if (demo) return guard(async () => { await post({ action: demo.dataset.ciDemo === "load" ? "loadDemo" : "removeDemo" }, { owner: true }); toast(demo.dataset.ciDemo === "load" ? "Demo conversations loaded." : "Demo data removed."); load(); loadFollowups(); });
    if (e.target.closest("[data-ci-audit]")) return guard(async () => {
      const { entries } = await post({ action: "auditLog" }, { owner: true });
      $("ciAudit").innerHTML = entries.length ? `<ul class="ci-list-plain">${entries.map((a) => `<li>${esc(dateTime(a.at))} · ${esc(a.role)} · ${esc(a.action)} ${esc(a.target || "")}</li>`).join("")}</ul>` : empty("No activity yet.");
    });
  }

  // WhatsApp Embedded Signup (coexistence) via Meta's JavaScript SDK.
  function launchEmbeddedSignup(conn) {
    return new Promise((resolve, reject) => {
      const session = {};
      const onMessage = (event) => {
        if (!/facebook\.com$/.test(new URL(event.origin).hostname)) return;
        try {
          const data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
          if (data?.type === "WA_EMBEDDED_SIGNUP" && data.data) Object.assign(session, data.data);
        } catch (_) { /* not ours */ }
      };
      window.addEventListener("message", onMessage);
      const start = () => {
        window.FB.init({ appId: conn.appId, autoLogAppEvents: true, xfbml: false, version: conn.graphVersion });
        window.FB.login((response) => {
          window.removeEventListener("message", onMessage);
          const code = response?.authResponse?.code;
          if (!code) { reject(new Error("WhatsApp sign-up was cancelled.")); return; }
          post({ action: "whatsappConnect", code, wabaId: session.waba_id, phoneNumberId: session.phone_number_id, confirmCoexistence: true }, { owner: true })
            .then((r) => { toast(r.coexistence ? "WhatsApp connected (coexistence). Next: import contacts and chat history within 24 hours." : "WhatsApp connected."); openSettings(); resolve(); })
            .catch(reject);
        }, {
          config_id: conn.esConfigId, response_type: "code", override_default_response_type: true,
          extras: { setup: {}, featureType: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" },
        });
      };
      if (window.FB) { start(); return; }
      const s = document.createElement("script");
      s.src = "https://connect.facebook.net/en_US/sdk.js";
      s.async = true;
      s.crossOrigin = "anonymous";
      s.onload = start;
      s.onerror = () => reject(new Error("Couldn't load Meta's sign-up window."));
      document.head.appendChild(s);
    });
  }

  // ---- Repair window panel ---------------------------------------------------------
  window.RPC_RENDER_TICKET_INTEL = async (section, ticket) => {
    if (!section || !ticket?.id) return;
    await refreshAccess();
    if (!status?.allowed) { section.hidden = true; return; }
    try {
      const r = await post({ action: "forTicket", ticketId: ticket.id });
      if (!r.contacts.length) { section.hidden = true; return; }
      section.hidden = false;
      const c = r.contacts[0];
      section.innerHTML = `<p class="field-label">Customer messages · Sorin</p>
        ${r.ai ? `<p class="ci-ticket-summary">${esc(r.ai.summary)}</p>${r.ai.facts?.nextAction ? `<p class="ci-ticket-summary"><strong>Next:</strong> ${esc(r.ai.facts.nextAction)}</p>` : ""}` : ""}
        ${r.items.length ? `<ul class="ci-list-plain">${r.items.map((i) => `<li><span class="ci-chip ci-type">${esc(TYPE_LABEL[i.type] || i.type)}</span> ${esc(i.title)}${i.dueAt ? ` — due ${esc(dateTime(i.dueAt))}` : ""}</li>`).join("")}</ul>` : ""}
        ${r.latest.length ? `<ul class="ci-list-plain ci-latest">${r.latest.map((m) => `<li><strong>${m.direction === "in" ? "Customer" : "Shop"}</strong> (${esc(CHANNEL[m.channel] || m.channel)}, ${esc(when(m.sent_at))}): ${esc(m.body)}</li>`).join("")}</ul>` : ""}
        <button type="button" class="ghost-btn" data-ci-open-conv="${esc(c.id)}"><svg class="icon"><use href="#i-chat"></use></svg>Open conversation</button>`;
      section.querySelector("[data-ci-open-conv]").onclick = () => { document.getElementById("closeTicketModal")?.click(); openConversation(c.id); };
    } catch (_) { section.hidden = true; }
  };

  // ---- Entry ----------------------------------------------------------------------
  async function openIntel({ owner = false } = {}) {
    shell();
    $("ciUnlock").disabled = true;
    $("ciRetryAccess").disabled = true;
    await refreshAccess(true, { owner });
    const allowed = !!status?.allowed;
    $("ciAccess").hidden = allowed;
    $("ciDashboard").hidden = !allowed;
    $("ciUnlock").disabled = false;
    $("ciRetryAccess").disabled = false;
    if (!allowed) {
      $("ciAccessMessage").textContent = accessError || (status?.ownerPinSet === false
        ? "Set up an Owner PIN in Settings → Devices to unlock Customer Intelligence."
        : "This device needs permission. Enter your Owner PIN or ask the owner to allow this device.");
      $("ciUnlock").hidden = !store.get(LS_PIN) || status?.ownerPinSet === false;
      return;
    }
    $("ciSettingsBtn").hidden = !(status.isOwner || status.ownerPinSet);
    await Promise.all([load(), loadFollowups()]);
  }
  window.addEventListener("rpc-enter-intel", () => openIntel());
  window.addEventListener("rpc-view-change", (event) => {
    syncAccessNav();
    if (event.detail !== "intel") refreshAccess();
  });
  window.addEventListener("rpc-owner-mode-change", () => {
    if ($("view-intel").hidden) refreshAccess(true);
    else openIntel();
  });
  window.RPC_OPEN_CONVERSATION = openConversation;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => refreshAccess(true));
  else refreshAccess(true);
})();

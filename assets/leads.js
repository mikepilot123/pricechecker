/* ============================================================
   Leads — shared sales/repair prospect pipeline.
   Uses the same team PIN saved by Check In and the same Vercel API shape:
   { action, pin, ...fields } -> { ok, ... }.
   ============================================================ */

(function () {
  const LEADS_URL = "https://pricechecker-cyan.vercel.app/api/leads";
  const LS_PIN = "rpc_intake_pin";
  const STATUSES = ["New", "Contacted", "Quoted", "Follow-up", "Won", "Lost"];
  const ISSUES = [
    "Screen Cracked / Broken",
    "Battery Issue",
    "Charging Port",
    "Won't Power On",
    "Water Damage",
    "Camera Issue",
    "Speaker / Mic Issue",
    "Back Glass Cracked",
    "Software Issue",
    "Diagnostic Needed",
    "Other",
  ];

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  let leads = [];
  let bound = false;
  let loadedOnce = false;
  let currentStep = 1;
  let selectedLeadIssues = new Set();
  let closeLeadDeviceDropdown = null;

  function getPin() {
    try { return localStorage.getItem(LS_PIN) || ""; }
    catch (_) { return ""; }
  }

  async function api(payload) {
    const res = await fetch(LEADS_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(Object.assign({ pin: getPin() }, payload)),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Request failed");
    return data;
  }

  function setStatus(state, text) {
    const dot = $("leadsStatusDot");
    const updated = $("leadsUpdated");
    if (dot) {
      dot.classList.remove("live", "stale", "error");
      dot.classList.add(state);
    }
    if (updated) updated.textContent = text;
  }

  function money(value) {
    const n = Number(value || 0);
    if (!n) return "";
    return new Intl.NumberFormat(undefined, { style: "currency", currency: "TTD", currencyDisplay: "narrowSymbol" }).format(n);
  }

  function formatDate(date) {
    if (!date) return "";
    const parsed = new Date(date + "T00:00:00");
    return isNaN(parsed) ? date : parsed.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  }

  function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function isDue(date) {
    return !!date && date <= todayISO();
  }

  function statusClass(status) {
    return "lead-status-" + String(status || "New").toLowerCase().replace(/[^a-z0-9]+/g, "-");
  }

  function statusOptions(selected, includeAll) {
    const options = includeAll ? ['<option value="all">All statuses</option>'] : [];
    return options.concat(STATUSES.map((status) =>
      `<option value="${esc(status)}" ${status === selected ? "selected" : ""}>${esc(status)}</option>`
    )).join("");
  }

  // ---------- device combobox ----------

  function setupDeviceCombobox() {
    const combobox = $("leadDeviceCombobox");
    const input = $("leadDevice");
    const dropdown = $("leadDeviceDropdown");
    const toggle = $("openLeadDeviceDropdown");
    if (!combobox || !input || !dropdown) return;

    function deviceOptions(showAll) {
      const names = window.RPC_MODEL_NAMES || [];
      const query = showAll ? "" : input.value.trim();
      if (!query) return names;
      // Matches by intent, not the exact text — see assets/device-search.js.
      if (window.RPC_DEVICE_SEARCH) return window.RPC_DEVICE_SEARCH.search(names, query);
      return names.filter((name) => name.toLowerCase().includes(query.toLowerCase()));
    }

    function renderDropdown(showAll) {
      const options = deviceOptions(showAll);
      dropdown.innerHTML = options.length
        ? options.map((name) => `<button type="button" class="device-option ${name === input.value ? "active" : ""}" role="option" data-device="${esc(name)}">${esc(name)}</button>`).join("")
        : `<p class="device-dropdown-empty">No matching devices.</p>`;
      dropdown.querySelectorAll("[data-device]").forEach((btn) => {
        btn.addEventListener("mousedown", (e) => e.preventDefault());
        btn.addEventListener("click", () => choose(btn.dataset.device));
      });
    }

    function open(showAll) {
      renderDropdown(showAll);
      dropdown.hidden = false;
      input.setAttribute("aria-expanded", "true");
      combobox.classList.add("open");
    }

    function close() {
      dropdown.hidden = true;
      input.setAttribute("aria-expanded", "false");
      combobox.classList.remove("open");
    }
    closeLeadDeviceDropdown = close;

    function choose(name) {
      input.value = name;
      close();
    }

    input.addEventListener("focus", () => open(true));
    input.addEventListener("click", () => open(true));
    input.addEventListener("input", () => open(false));
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        open(true);
        dropdown.querySelector(".device-option")?.focus();
      } else if (e.key === "Escape") {
        close();
      } else if (e.key === "Enter") {
        e.preventDefault();
        close();
      }
    });
    dropdown.addEventListener("keydown", (e) => {
      const options = [...dropdown.querySelectorAll(".device-option")];
      const i = options.indexOf(document.activeElement);
      if (e.key === "ArrowDown") { e.preventDefault(); (options[i + 1] || options[0])?.focus(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); (options[i - 1] || options[options.length - 1])?.focus(); }
      else if (e.key === "Escape") { close(); input.focus(); }
    });
    toggle?.addEventListener("click", () => {
      if (dropdown.hidden) open(true); else close();
      input.focus();
    });
    document.addEventListener("click", (e) => {
      if (combobox && !combobox.contains(e.target)) close();
    });
  }

  // ---------- issue picker ----------

  function populateLeadIssueTags() {
    const box = $("leadIssueTags");
    if (!box || box.childElementCount) return;
    box.innerHTML = ISSUES.map(
      (s) => `<button type="button" class="issue-toggle" data-issue="${esc(s)}">${esc(s)}</button>`
    ).join("");
    box.querySelectorAll(".issue-toggle").forEach((btn) => {
      btn.addEventListener("click", () => toggleLeadIssue(btn.dataset.issue, btn));
    });
  }

  function toggleLeadIssue(issue, btn) {
    if (selectedLeadIssues.has(issue)) {
      selectedLeadIssues.delete(issue);
      btn.classList.remove("active");
    } else {
      selectedLeadIssues.add(issue);
      btn.classList.add("active");
    }
    const otherOn = selectedLeadIssues.has("Other");
    const otherInput = $("leadIssueOther");
    if (otherInput) {
      otherInput.hidden = !otherOn;
      if (otherOn) otherInput.focus();
    }
    updateLeadIssueSummary();
  }

  function buildLeadIssuesString() {
    const parts = [];
    selectedLeadIssues.forEach((s) => { if (s !== "Other") parts.push(s); });
    if (selectedLeadIssues.has("Other")) {
      const text = ($("leadIssueOther")?.value || "").trim();
      if (text) parts.push("Other: " + text);
    }
    return parts.join(", ");
  }

  function issueTagsHtml(issuesStr) {
    const parts = (issuesStr || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return `<span class="issue-chip muted">No issues recorded</span>`;
    return parts.map((p) => `<span class="issue-chip">${esc(p)}</span>`).join("");
  }

  function updateLeadIssueSummary() {
    const str = buildLeadIssuesString();
    const count = selectedLeadIssues.size;
    const label = $("leadIssueSelectLabel");
    const btn = $("openLeadIssueModal");
    if (label) label.textContent = count ? `${count} invoice note${count === 1 ? "" : "s"} selected` : "Select invoice notes…";
    btn?.classList.toggle("has-selection", count > 0);
    const summary = $("leadIssueSummary");
    if (summary) summary.innerHTML = count ? issueTagsHtml(str) : "";
  }

  function setLeadIssueTags(issuesStr) {
    selectedLeadIssues = new Set();
    $("leadIssueTags")?.querySelectorAll(".issue-toggle").forEach((b) => b.classList.remove("active"));
    const otherInput = $("leadIssueOther");
    if (otherInput) { otherInput.hidden = true; otherInput.value = ""; }
    const parts = (issuesStr || "").split(",").map((s) => s.trim()).filter(Boolean);
    parts.forEach((part) => {
      const match = ISSUES.find((preset) => preset !== "Other" && preset === part);
      if (match) {
        selectedLeadIssues.add(match);
        $("leadIssueTags")?.querySelector(`[data-issue="${CSS.escape(match)}"]`)?.classList.add("active");
      } else if (part.startsWith("Other:")) {
        selectedLeadIssues.add("Other");
        $("leadIssueTags")?.querySelector('[data-issue="Other"]')?.classList.add("active");
        if (otherInput) { otherInput.hidden = false; otherInput.value = part.slice(6).trim(); }
      }
    });
    updateLeadIssueSummary();
  }

  function openLeadIssueModal() {
    closeLeadDeviceDropdown?.();
    $("leadIssueModal").hidden = false;
  }

  function closeLeadIssueModal() {
    $("leadIssueModal").hidden = true;
    updateLeadIssueSummary();
  }

  // ---------- modal / step management ----------

  function openModal() {
    const modal = $("leadFormModal");
    if (modal) modal.hidden = false;
    document.body.classList.add("modal-open");
  }

  function closeModal() {
    const modal = $("leadFormModal");
    if (modal) modal.hidden = true;
    document.body.classList.remove("modal-open");
  }

  function setLeadStep(n) {
    currentStep = n;
    document.querySelectorAll("[data-lead-step]").forEach((section) => {
      section.hidden = String(section.dataset.leadStep) !== String(n);
    });
    document.querySelectorAll("[data-lead-progress-step]").forEach((el) => {
      const stepNum = parseInt(el.dataset.leadProgressStep, 10);
      el.classList.toggle("active", stepNum === n);
      el.classList.toggle("done", stepNum < n);
    });
    const isSuccess = n === 4;
    const prev = $("leadPrevStep");
    const next = $("leadNextStep");
    const save = $("leadSubmit");
    const done = $("leadDoneBtn");
    const cancel = $("leadCancelBtn");
    if (prev) prev.hidden = n <= 1 || isSuccess;
    if (next) next.hidden = n >= 3 || isSuccess;
    if (save) save.hidden = n !== 3;
    if (done) done.hidden = !isSuccess;
    if (cancel) cancel.hidden = isSuccess;
  }

  function validateStep1() {
    const name = ($("leadName")?.value || "").trim();
    const phone = ($("leadPhone")?.value || "").trim();
    const err = $("leadStep1Error");
    if (!name && !phone) {
      if (err) { err.textContent = "Add a name or phone number to continue."; err.hidden = false; }
      return false;
    }
    if (err) err.hidden = true;
    return true;
  }

  function closeAndReset() {
    closeModal();
    $("leadForm")?.reset();
    if ($("leadStatus")) $("leadStatus").value = "New";
    if ($("leadId")) $("leadId").value = "";
    const msg = $("leadMessage");
    if (msg) { msg.textContent = ""; msg.hidden = true; }
    const err = $("leadStep1Error");
    if (err) err.hidden = true;
    if ($("leadFormTitle")) $("leadFormTitle").textContent = "New lead";
    setLeadIssueTags("");
    closeLeadDeviceDropdown?.();
    setLeadStep(1);
  }

  function openNewLeadForm() {
    closeAndReset();
    openModal();
    $("leadName")?.focus();
  }

  function editLead(lead) {
    if (!lead) return;
    closeAndReset();
    if ($("leadFormTitle")) $("leadFormTitle").textContent = "Edit lead";
    $("leadId").value = lead.id || "";
    $("leadName").value = lead.customerName || "";
    $("leadPhone").value = lead.phone || "";
    $("leadEmail").value = lead.email || "";
    $("leadSource").value = lead.source || "";
    $("leadDevice").value = lead.device || "";
    setLeadIssueTags(lead.issue || "");
    $("leadQuotedAmount").value = lead.quotedAmount || "";
    $("leadStatus").value = STATUSES.includes(lead.status) ? lead.status : "New";
    $("leadFollowUpDate").value = lead.followUpDate || "";
    openModal();
    $("leadName")?.focus();
  }

  function bindOnce() {
    if (bound) return;
    bound = true;

    $("leadSubmit")?.addEventListener("click", saveLead);
    $("leadNewBtn")?.addEventListener("click", openNewLeadForm);
    $("closeLeadFormModal")?.addEventListener("click", closeAndReset);
    $("leadCancelBtn")?.addEventListener("click", closeAndReset);
    $("leadDoneBtn")?.addEventListener("click", closeAndReset);

    $("leadPrevStep")?.addEventListener("click", () => {
      closeLeadDeviceDropdown?.();
      setLeadStep(currentStep - 1);
    });
    $("leadNextStep")?.addEventListener("click", () => {
      if (currentStep === 1 && !validateStep1()) return;
      closeLeadDeviceDropdown?.();
      setLeadStep(currentStep + 1);
    });

    // Backdrop clicks deliberately do NOT close modals: these are data-entry
    // sheets used on a shop tablet, and one stray tap outside the panel used to
    // throw away a half-filled form. Closing is always an explicit action — the
    // X, Cancel/Done, or Escape.

    $("openLeadIssueModal")?.addEventListener("click", openLeadIssueModal);
    $("closeLeadIssueModal")?.addEventListener("click", closeLeadIssueModal);
    $("leadIssueModalDone")?.addEventListener("click", closeLeadIssueModal);
    $("leadIssueOther")?.addEventListener("input", updateLeadIssueSummary);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("leadIssueModal")?.hidden) closeLeadIssueModal();
    });

    $("leadRefresh")?.addEventListener("click", () => loadLeads({ force: true }));
    $("leadStatusFilter")?.addEventListener("change", render);
    $("leadFollowUpFilter")?.addEventListener("change", render);
    $("leadSearch")?.addEventListener("input", () => {
      const clear = $("clearLeadSearch");
      if (clear) clear.hidden = !$("leadSearch").value;
      render();
    });
    $("clearLeadSearch")?.addEventListener("click", () => {
      $("leadSearch").value = "";
      $("clearLeadSearch").hidden = true;
      render();
    });
    $("leadList")?.addEventListener("click", handleListClick);
    $("leadList")?.addEventListener("change", handleListChange);
    $("leadList")?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const card = e.target.closest(".lead-card");
      if (!card || e.target.closest("button, select, a")) return;
      e.preventDefault();
      openLeadDetailModal(leads.find((lead) => lead.id === card.dataset.leadId));
    });

    setupDeviceCombobox();
    populateLeadIssueTags();
  }

  function populateControls() {
    const status = $("leadStatus");
    const filter = $("leadStatusFilter");
    if (status && !status.innerHTML) status.innerHTML = statusOptions("New", false);
    if (filter && !filter.innerHTML) filter.innerHTML = statusOptions("", true);
  }

  async function loadLeads({ force = false } = {}) {
    bindOnce();
    populateControls();
    if (!getPin()) {
      leads = [];
      setStatus("stale", "Save the Check In PIN in Settings before loading leads.");
      render();
      return;
    }
    if (loadedOnce && !force) {
      render();
      return;
    }
    setStatus("stale", "Loading leads…");
    try {
      const data = await api({ action: "list" });
      leads = Array.isArray(data.leads) ? data.leads : [];
      loadedOnce = true;
      setStatus("live", `Leads synced ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
      render();
    } catch (err) {
      setStatus("error", "Couldn't load leads: " + err.message);
      render();
    }
  }

  window.RPC_OPEN_LEAD_BY_ID = async (id) => {
    await loadLeads();
    const lead = leads.find((record) => record.id === id);
    if (lead) openLeadDetailModal(lead);
  };

  function formPayload() {
    return {
      id: $("leadId")?.value || "",
      customerName: ($("leadName")?.value || "").trim(),
      phone: ($("leadPhone")?.value || "").trim(),
      email: ($("leadEmail")?.value || "").trim(),
      device: ($("leadDevice")?.value || "").trim(),
      issue: buildLeadIssuesString(),
      quotedAmount: ($("leadQuotedAmount")?.value || "").trim(),
      source: ($("leadSource")?.value || "").trim(),
      status: $("leadStatus")?.value || "New",
      followUpDate: $("leadFollowUpDate")?.value || "",
    };
  }

  async function saveLead(event) {
    event.preventDefault();
    const msg = $("leadMessage");
    const submit = $("leadSubmit");
    const payload = formPayload();
    if (!payload.customerName && !payload.phone) {
      if (msg) { msg.textContent = "Add a name or phone number."; msg.hidden = false; }
      return;
    }
    if (!getPin()) {
      if (msg) { msg.textContent = "Save the Check In PIN in Settings before adding leads."; msg.hidden = false; }
      return;
    }
    if (submit) submit.disabled = true;
    if (msg) msg.hidden = true;
    try {
      const action = payload.id ? "update" : "add";
      const isNew = !payload.id;
      const data = await api(Object.assign({ action }, payload));
      mergeLead(data.lead);
      setStatus("live", `Leads synced ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
      render();
      const title = $("leadSuccessTitle");
      const successMsg = $("leadSuccessMessage");
      if (title) title.textContent = isNew ? "Lead added to pipeline" : "Lead updated";
      if (successMsg) successMsg.textContent = `${data.lead?.customerName || "Lead"} has been ${isNew ? "added" : "updated"} successfully.`;
      setLeadStep(4);
    } catch (err) {
      if (msg) { msg.textContent = err.message; msg.hidden = false; }
      setStatus("error", "Lead sync failed");
    } finally {
      if (submit) submit.disabled = false;
    }
  }

  function mergeLead(lead) {
    if (!lead || !lead.id) return;
    const index = leads.findIndex((item) => item.id === lead.id);
    if (index === -1) leads.unshift(lead);
    else leads[index] = lead;
  }

  function filteredLeads() {
    const status = $("leadStatusFilter")?.value || "all";
    const follow = $("leadFollowUpFilter")?.value || "all";
    const query = ($("leadSearch")?.value || "").trim().toLowerCase();
    return leads.filter((lead) => {
      if (status !== "all" && lead.status !== status) return false;
      if (follow === "due" && !isDue(lead.followUpDate)) return false;
      if (follow === "today" && lead.followUpDate !== todayISO()) return false;
      if (follow === "upcoming" && (!lead.followUpDate || lead.followUpDate <= todayISO())) return false;
      if (follow === "none" && lead.followUpDate) return false;
      if (!query) return true;
      return [lead.customerName, lead.phone, lead.email, lead.device, lead.issue, lead.source]
        .some((value) => String(value || "").toLowerCase().includes(query));
    });
  }

  function render() {
    populateControls();
    const list = $("leadList");
    const count = $("leadCount");
    if (!list) return;
    const visible = filteredLeads();
    if (count) {
      const total = leads.length;
      count.textContent = total ? `${visible.length} of ${total} lead${total === 1 ? "" : "s"}` : "No leads yet";
    }
    list.innerHTML = visible.length
      ? visible.map(leadCardHtml).join("")
      : `<p class="ops-empty">No leads match the current filters.</p>`;
  }

  function leadCardHtml(lead) {
    const phone = lead.phone
      ? `<a class="ticket-phone" href="tel:${esc(lead.phone)}"><svg class="icon ticket-phone-icon"><use href="#i-phone"></use></svg>${esc(lead.phone)}</a>`
      : `<span class="ticket-phone no-phone">No phone</span>`;
    const quote = money(lead.quotedAmount);
    const notesCount = Number(lead.notesCount || 0);
    const dueClass = isDue(lead.followUpDate) && !["Won", "Lost"].includes(lead.status) ? " is-due" : "";
    const repairText = [lead.device, lead.issue].filter(Boolean).join(" · ") || "No device or issue yet";
    return `<article class="lead-card ${statusClass(lead.status)}" data-lead-id="${esc(lead.id)}" role="button" tabindex="0">
      <div class="lead-avatar" aria-hidden="true">
        <svg class="icon"><use href="#i-user"></use></svg>
      </div>
      <div class="lead-card-main">
        <div class="lead-card-top">
          <div class="lead-card-title">${esc(lead.customerName || "Unnamed lead")}</div>
          <span class="lead-status-pill">${esc(lead.status || "New")}</span>
        </div>
        <div class="lead-card-sub">${esc(repairText)}</div>
        <div class="lead-phone-wrap">${phone}</div>
        <div class="lead-detail-grid">
          ${lead.created ? `<div class="lead-detail"><svg class="icon"><use href="#i-clock"></use></svg><span>Logged ${esc(formatLoggedDate(lead.created))}</span></div>` : ""}
          <label class="lead-detail lead-followup-label${dueClass}">
            <svg class="icon"><use href="#i-calendar"></use></svg>
            <span>${lead.followUpDate ? `Follow up ${esc(formatDate(lead.followUpDate))}` : "No follow-up date"}</span>
            <input type="date" class="lead-followup-input" data-lead-followup="${esc(lead.id)}" value="${esc(lead.followUpDate || "")}" aria-label="Follow-up date" />
          </label>
          ${quote ? `<div class="lead-detail"><svg class="icon"><use href="#i-cash"></use></svg><span>Quote ${esc(quote)}</span></div>` : ""}
          ${lead.email ? `<div class="lead-detail"><svg class="icon"><use href="#i-mail"></use></svg><span>${esc(lead.email)}</span></div>` : ""}
          ${lead.source ? `<div class="lead-detail"><svg class="icon"><use href="#i-tag"></use></svg><span>${esc(lead.source)}</span></div>` : ""}
        </div>
      </div>
      <div class="lead-card-side">
        <div class="lead-card-actions">
          <button type="button" data-lead-edit="${esc(lead.id)}">Edit</button>
          <button type="button" class="danger-text" data-lead-delete="${esc(lead.id)}">Delete</button>
        </div>
        <select class="text-input select-input lead-card-status" data-lead-status="${esc(lead.id)}" aria-label="Lead status">${statusOptions(lead.status, false)}</select>
        <div class="lead-side-row">
          <button type="button" class="lead-notes-btn${notesCount ? " has-notes" : ""}" data-lead-notes="${esc(lead.id)}" aria-label="View notes">
            <svg class="icon"><use href="#i-note"></use></svg>
            <span>Notes</span>
            <span class="lead-notes-count">${notesCount}</span>
          </button>
          <button type="button" class="lead-notes-btn" data-lead-remind="${esc(lead.id)}" aria-label="Create a reminder for this lead">
            <svg class="icon"><use href="#i-clock"></use></svg>
            <span>Remind</span>
          </button>
        </div>
      </div>
    </article>`;
  }

  // ---------- lead detail modal ----------

  function leadDetailRow(iconName, label, value) {
    if (!value) return "";
    return `<div class="ticket-detail-row"><svg class="icon"><use href="#${iconName}"></use></svg><span class="ticket-detail-label">${esc(label)}</span><span class="ticket-detail-value">${esc(value)}</span></div>`;
  }

  function openLeadDetailModal(lead) {
    if (!lead) return;
    const repairText = [lead.device, lead.issue].filter(Boolean).join(" · ");
    $("leadDetailModalBody").innerHTML = `
      <section class="ticket-detail-section"><p class="field-label">Lead</p><div class="ticket-detail-grid">
        ${leadDetailRow("i-clock", "Logged", formatLoggedDate(lead.created))}
        ${leadDetailRow("i-user", "Customer", lead.customerName)}
        ${leadDetailRow("i-phone", "Phone", lead.phone)}
        ${leadDetailRow("i-mail", "Email", lead.email)}
        ${leadDetailRow("i-device", "Device", repairText)}
        ${leadDetailRow("i-cash", "Quote", money(lead.quotedAmount))}
        ${leadDetailRow("i-calendar", "Follow-up", lead.followUpDate ? formatDate(lead.followUpDate) : "")}
        ${leadDetailRow("i-tag", "Source", lead.source)}
        <div class="ticket-detail-row"><svg class="icon"><use href="#i-tag"></use></svg><span class="ticket-detail-label">Status</span><span class="lead-status-pill">${esc(lead.status || "New")}</span></div>
      </div></section>
      ${lead.issue ? `<section class="ticket-detail-section"><p class="field-label">Issues</p><div class="issue-tags issue-tags-readonly">${issueTagsHtml(lead.issue)}</div></section>` : ""}
      <section class="ticket-detail-section"><p class="field-label">Notes</p>
        <button type="button" class="lead-notes-btn" id="leadDetailNotesBtn" aria-label="View notes">
          <svg class="icon"><use href="#i-note"></use></svg>
          <span>Notes</span>
          <span class="lead-notes-count">${lead.notesCount || 0}</span>
        </button>
      </section>
    `;
    $("leadDetailModalFooter").innerHTML = `
      ${lead.phone ? `<a class="primary-btn" href="tel:${esc(lead.phone)}"><svg class="icon"><use href="#i-phone"></use></svg>Call client</a>` : ""}
      <button type="button" class="ghost-btn" id="leadDetailRemind"><svg class="icon"><use href="#i-clock"></use></svg>Create reminder</button>
      <button type="button" class="ghost-btn" id="leadDetailEdit"><svg class="icon"><use href="#i-pencil"></use></svg>Edit</button>
      <button type="button" class="ghost-btn danger-btn" id="leadDetailDelete"><svg class="icon"><use href="#i-trash"></use></svg><span class="visually-hidden">Delete</span></button>`;
    $("leadDetailEdit").onclick = () => { closeLeadDetailModal(); editLead(lead); };
    $("leadDetailDelete").onclick = () => { deleteLeadById(lead.id); closeLeadDetailModal(); };
    $("leadDetailNotesBtn").onclick = () => { closeLeadDetailModal(); openLeadNotesModal(lead); };
    $("leadDetailRemind").onclick = () => { closeLeadDetailModal(); createReminderForLead(lead); };
    $("leadDetailModal").hidden = false;
    $("closeLeadDetailModal").focus();
  }

  function closeLeadDetailModal() {
    $("leadDetailModal").hidden = true;
  }
  $("closeLeadDetailModal")?.addEventListener("click", closeLeadDetailModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("leadDetailModal")?.hidden) closeLeadDetailModal();
  });

  let notesModalLead = null;

  function leadNoteRowHtml(note) {
    return `<article class="lead-note-row">
      <p>${esc(note.note)}</p>
      <small>${esc(formatDateTime(note.created))}</small>
    </article>`;
  }

  function formatDateTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function formatLoggedDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  }

  async function openLeadNotesModal(lead) {
    if (!lead) return;
    notesModalLead = lead;
    $("leadNotesModalSub").textContent = lead.customerName || lead.phone || "";
    $("leadNotesInput").value = "";
    $("leadNotesError").hidden = true;
    $("leadNotesList").innerHTML = `<p class="ops-empty">Loading notes…</p>`;
    $("leadNotesModal").hidden = false;
    $("leadNotesInput")?.focus();
    try {
      const data = await api({ action: "listLeadNotes", leadId: lead.id });
      renderLeadNotesList(data.notes || []);
    } catch (err) {
      $("leadNotesList").innerHTML = `<p class="ops-empty">Couldn't load notes: ${esc(err.message)}</p>`;
    }
  }

  function renderLeadNotesList(notes) {
    $("leadNotesModalTitle").textContent = `Notes (${notes.length})`;
    $("leadNotesList").innerHTML = notes.length
      ? notes.map(leadNoteRowHtml).join("")
      : `<p class="ops-empty">No notes yet — add the first one below.</p>`;
    // Keep the card grid and any open detail sheet in sync with the new count
    // without a full reload.
    if (notesModalLead) {
      notesModalLead.notesCount = notes.length;
      const lead = leads.find((item) => item.id === notesModalLead.id);
      if (lead) lead.notesCount = notes.length;
      render();
    }
  }

  function closeLeadNotesModal() {
    $("leadNotesModal").hidden = true;
    notesModalLead = null;
  }
  $("closeLeadNotesModal")?.addEventListener("click", closeLeadNotesModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("leadNotesModal")?.hidden) closeLeadNotesModal();
  });
  $("leadNotesForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!notesModalLead) return;
    const note = ($("leadNotesInput")?.value || "").trim();
    const err = $("leadNotesError");
    if (!note) {
      err.textContent = "Write a note before adding it.";
      err.hidden = false;
      return;
    }
    err.hidden = true;
    const submitBtn = event.target.querySelector("button[type=submit]");
    const original = submitBtn?.textContent;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Adding…"; }
    try {
      const data = await api({ action: "addLeadNote", leadId: notesModalLead.id, note });
      $("leadNotesInput").value = "";
      renderLeadNotesList(data.notes || []);
    } catch (e) {
      err.textContent = "Couldn't add note: " + e.message;
      err.hidden = false;
    } finally {
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = original; }
    }
  });

  async function deleteLeadById(id) {
    const lead = leads.find((item) => item.id === id);
    if (!lead || !window.confirm(`Delete lead for ${lead.customerName || lead.phone || "this customer"}?`)) return;
    try {
      await api({ action: "delete", id });
      leads = leads.filter((item) => item.id !== id);
      render();
      setStatus("live", `Leads synced ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
    } catch (err) {
      setStatus("error", "Couldn't delete lead: " + err.message);
    }
  }

  async function handleListClick(event) {
    const editBtn = event.target.closest("[data-lead-edit]");
    const deleteBtn = event.target.closest("[data-lead-delete]");
    const notesBtn = event.target.closest("[data-lead-notes]");
    const remindBtn = event.target.closest("[data-lead-remind]");
    if (editBtn) {
      editLead(leads.find((lead) => lead.id === editBtn.dataset.leadEdit));
      return;
    }
    if (deleteBtn) {
      deleteLeadById(deleteBtn.dataset.leadDelete);
      return;
    }
    if (notesBtn) {
      openLeadNotesModal(leads.find((lead) => lead.id === notesBtn.dataset.leadNotes));
      return;
    }
    if (remindBtn) {
      createReminderForLead(leads.find((lead) => lead.id === remindBtn.dataset.leadRemind));
      return;
    }
    const followupInput = event.target.closest("[data-lead-followup]");
    if (followupInput) {
      if (typeof followupInput.showPicker === "function") {
        try { followupInput.showPicker(); } catch { /* unsupported in this browser/context */ }
      }
      return;
    }
    if (event.target.closest("select[data-lead-status]") || event.target.closest("a.ticket-phone")) return;
    const card = event.target.closest(".lead-card");
    if (card) openLeadDetailModal(leads.find((lead) => lead.id === card.dataset.leadId));
  }

  // "Remind" opens the ordinary reminder form (assets/dashboard.js) pre-filled
  // from the lead: who to follow up with, what about, and the lead's follow-up
  // date as the due day when it has one (else tomorrow, so it actually pops up).
  function createReminderForLead(lead) {
    if (!lead) return;
    if (typeof window.RPC_NEW_REMINDER !== "function") { setStatus("error", "Reminders aren't available right now — reload the page and try again."); return; }
    const who = lead.customerName || lead.phone || "lead";
    const title = `Follow up with ${who}${lead.device ? " — " + lead.device : ""}`;
    const notes = [
      lead.issue ? `Issue: ${lead.issue}.` : "",
      lead.phone && lead.customerName ? `Phone: ${lead.phone}.` : "",
      lead.quotedAmount ? `Quoted ${money(lead.quotedAmount)}.` : "",
      `Lead status: ${lead.status || "New"}.`,
    ].filter(Boolean).join(" ");
    window.RPC_NEW_REMINDER({ title, notes, date: lead.followUpDate || "" });
  }

  async function handleListChange(event) {
    const select = event.target.closest("[data-lead-status]");
    const followupInput = event.target.closest("[data-lead-followup]");
    if (select) {
      const id = select.dataset.leadStatus;
      try {
        const data = await api({ action: "update", id, status: select.value });
        mergeLead(data.lead);
        render();
        setStatus("live", `Leads synced ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
      } catch (err) {
        setStatus("error", "Couldn't update lead: " + err.message);
        render();
      }
      return;
    }
    if (followupInput) {
      const id = followupInput.dataset.leadFollowup;
      try {
        const data = await api({ action: "update", id, followUpDate: followupInput.value });
        mergeLead(data.lead);
        render();
        setStatus("live", `Leads synced ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
      } catch (err) {
        setStatus("error", "Couldn't update follow-up date: " + err.message);
        render();
      }
    }
  }

  window.addEventListener("rpc-enter-leads", () => loadLeads());
  // Sorin added or changed a lead (assets/orin.js): show it straight away.
  window.RPC_LEADS_RELOAD = () => loadLeads({ force: true });
})();

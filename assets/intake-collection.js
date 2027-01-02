// Devices Under Warranty and the Ready for collection notice
// Part of assets/intake.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_INTAKE_PARTS ||= {}).collection = (app) => {
  const {
    $, HANDOVER_STATUSES, NO_FIX_COLLECTED, NO_FIX_TO_COLLECT, STATUSES, STATUS_CLASS,
    accountDepositPlace, api, collapsedRepairStatuses, confirmAccessoriesReturned,
    confirmPickupPayment, esc, fmtDate, formatMoney, hasAccessoriesToReturn,
    invoicePaymentFromTickets, issueSummaryText, loadTickets, mergeTicket, navigateTo,
    normalizeTicket, openTicketModal, publishTickets, refreshAccountTab,
    refreshInventoryAfterStockChange, render, renderStatusChips, repairsDateBounds,
    repairsDateView, reportAccountDeposits, roundMoney, saveRepairsDateView, setRepairsPanel,
    setStatus, syncRepairsDateControls, ticketBalance, toast,
  } = app;

  // ---- Devices Under Warranty ---------------------------------------------------
  // Repairs → Devices Under Warranty. A repair fixed and picked up carries the
  // shop's 14-day warranty (as printed on its invoices; 60 days for repairs
  // checked in before the change — see lib/tickets.js), counted from pickup
  // (pickedUpAt, set by the server). "Claim warranty" opens a new, free repair
  // for the same client and device, linked back to this one (warrantyOf).
  const WARRANTY_DAYS = 14;
  const OLD_WARRANTY_DAYS = 60;
  const WARRANTY_CHANGED_AT = Date.parse("2027-01-03T00:00:00-04:00");
  const DAY_MS = 24 * 60 * 60 * 1000;

  function warrantyEnds(t) {
    if (t.status !== "Picked Up" || t.warrantyOf || !t.pickedUpAt) return null;
    const ends = new Date(new Date(t.pickedUpAt).getTime()
      + (Date.parse(t.created) < WARRANTY_CHANGED_AT ? OLD_WARRANTY_DAYS : WARRANTY_DAYS) * DAY_MS);
    return isNaN(ends) ? null : ends;
  }
  function warrantyDaysLeft(t) {
    const ends = warrantyEnds(t);
    return ends ? Math.ceil((ends.getTime() - Date.now()) / DAY_MS) : -1;
  }
  // A diagnostic-only job (every issue is a diagnostic) fixed nothing, so it
  // carries no warranty. A diagnostic alongside a real repair still does.
  function isDiagnosticOnlyRepair(t) {
    const parts = String(t.issues || "").split(",").map((p) => p.trim()).filter(Boolean);
    return parts.length > 0 && parts.every((p) => /diagnos/i.test(p));
  }
  function underWarranty(t) {
    return warrantyDaysLeft(t) > 0 && !isDiagnosticOnlyRepair(t);
  }
  const shortDate = (v) => {
    const d = new Date(v);
    return isNaN(d) ? "—" : d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
  };

  function warrantyClaimTagHtml(t) {
    if (!t.warrantyOf) return "";
    return `<span class="warranty-claim-tag" title="Free repair under the warranty on repair #${esc(t.warrantyOf)}"><svg class="icon" aria-hidden="true"><use href="#i-check"></use></svg>Warranty claim</span>`;
  }

  window.addEventListener("rpc-enter-warranty", async () => {
    if (!app.loadedOnce) await loadTickets();
    renderWarrantyList();
  });
  $("warrantySearch")?.addEventListener("input", () => renderWarrantyList());

  function renderWarrantyList() {
    const list = $("warrantyList");
    if (!list) return;
    const q = ($("warrantySearch")?.value || "").trim().toLowerCase();
    const covered = app.TICKETS.filter(underWarranty).filter((t) => {
      if (!q) return true;
      return [t.device, t.issues, t.id, t.customerName, t.phone, t.email]
        .map((x) => (x || "").toLowerCase())
        .some((x) => x.includes(q));
    });
    // Soonest to expire first — those are the ones to act on.
    covered.sort((a, b) => warrantyDaysLeft(a) - warrantyDaysLeft(b));
    $("warrantyCount").textContent = covered.length
      ? `${covered.length} device${covered.length === 1 ? "" : "s"} under warranty`
      : "";
    const empty = $("warrantyEmpty");
    empty.textContent = q ? "No devices under warranty match your search." : "No devices under warranty right now.";
    empty.hidden = covered.length > 0;
    list.innerHTML = covered.map((t) => {
      const left = warrantyDaysLeft(t);
      const claims = app.TICKETS.filter((c) => c.warrantyOf === t.id);
      const claimsHtml = claims.length
        ? `<ul class="warranty-claims">${claims.map((c) => `
            <li><button type="button" class="warranty-claim-link" data-warranty-open="${esc(c.id)}">Warranty repair #${esc(c.id)}</button>
              <span class="status-badge ${STATUS_CLASS[c.status] || "st-received"}">${esc(c.status)}</span></li>`).join("")}</ul>`
        : "";
      return `
        <article class="warranty-card" data-warranty-ticket="${esc(t.id)}">
          <div class="warranty-card-main">
            <p class="warranty-card-who"><span class="ticket-num mono">#${esc(t.id)}</span> <strong>${esc(t.customerName || "Unknown customer")}</strong>${t.phone ? ` · <a class="ticket-tel" href="tel:${esc(t.phone)}">${esc(t.phone)}</a>` : ""}</p>
            <p class="warranty-card-device">${esc(t.device || "Device")}${t.issues ? ` — ${esc(issueSummaryText(t.issues))}` : ""}</p>
            <p class="warranty-card-dates">Picked up ${esc(shortDate(t.pickedUpAt))} · covered until ${esc(shortDate(warrantyEnds(t)))}
              <span class="warranty-days${left <= 7 ? " is-ending" : ""}">${left} day${left === 1 ? "" : "s"} left</span></p>
            ${claimsHtml}
          </div>
          <div class="warranty-card-actions">
            <button type="button" class="ghost-btn" data-warranty-open="${esc(t.id)}"><svg class="icon"><use href="#i-clipboard"></use></svg>View repair</button>
            <button type="button" class="primary-btn" data-warranty-claim="${esc(t.id)}"><svg class="icon"><use href="#i-tools"></use></svg>Claim warranty</button>
          </div>
        </article>`;
    }).join("");
  }

  $("warrantyList")?.addEventListener("click", (e) => {
    const open = e.target.closest("[data-warranty-open]");
    if (open) {
      const t = app.TICKETS.find((x) => x.id === open.dataset.warrantyOpen);
      if (t) openTicketModal(t);
      return;
    }
    const claim = e.target.closest("[data-warranty-claim]");
    if (claim) {
      const t = app.TICKETS.find((x) => x.id === claim.dataset.warrantyClaim);
      if (t) claimWarrantyFor(t, claim);
    }
  });

  // Repairs → Existing repairs, scrolled to one repair's card, highlighted, with
  // its details open. Clears a search, status filter or date range that would
  // hide it, and expands its status group.
  function showRepairInList(id) {
    const t = app.TICKETS.find((x) => x.id === id);
    if (!t) return;
    navigateTo("intake");
    setRepairsPanel("existing");
    if ($("intakeSearch").value) $("intakeSearch").value = "";
    if (app.statusFilter !== "all" && app.statusFilter !== t.status) {
      app.statusFilter = "all";
      if ($("statusFilterSelect")) $("statusFilterSelect").value = "all";
    }
    const bounds = repairsDateBounds();
    const logged = new Date(t.created).getTime();
    if (bounds && !(logged >= bounds[0] && logged < bounds[1])) {
      repairsDateView.range = "all";
      saveRepairsDateView();
      syncRepairsDateControls();
    }
    collapsedRepairStatuses.delete(t.status);
    render();
    const head = [...document.querySelectorAll("#intakeList [data-ticket-id]")].find((el) => el.dataset.ticketId === id);
    const card = head && (head.closest(".ticket-group-item") || head.closest(".ticket"));
    if (card) {
      card.scrollIntoView({ block: "center", behavior: "smooth" });
      card.classList.remove("is-just-created");
      void card.offsetWidth; // restart the highlight if it's already there
      card.classList.add("is-just-created");
      setTimeout(() => card.classList.remove("is-just-created"), 6000);
    }
    // Then its details, once the scroll has landed.
    setTimeout(() => openTicketModal(app.TICKETS.find((x) => x.id === id) || t), 700);
  }

  // Resolves to { problem } once staff confirm, or null if they back out.
  function askWarrantyClaim(t) {
    let modal = $("warrantyClaimModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "warrantyClaimModal";
      modal.className = "modal-backdrop";
      modal.hidden = true;
      modal.innerHTML = `
        <div class="modal-panel pickup-pay-panel" role="dialog" aria-modal="true" aria-labelledby="warrantyClaimTitle">
          <div class="modal-header">
            <div><p class="modal-eyebrow">Warranty</p><h3 id="warrantyClaimTitle">Claim warranty</h3></div>
            <button type="button" class="modal-close" data-warranty-cancel aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
          </div>
          <div class="modal-body">
            <p class="empty-sub" id="warrantyClaimSub"></p>
            <div class="warranty-claim-terms">
              <strong>Covered:</strong> defects related to the repair done.
              <strong>Not covered:</strong> water or liquid damage, drops or other physical damage, or the device opened or repaired by someone else since.
            </div>
            <label class="field-label" for="warrantyClaimProblem">What's wrong with it now?</label>
            <textarea id="warrantyClaimProblem" class="text-input" rows="3" maxlength="300" placeholder="e.g. Touch not responding on the left side of the new screen"></textarea>
            <p class="field-hint">Opens a new repair for this client and device at no charge, marked as a warranty claim on this one. It starts at Received on the Repairs list, and the notes from this repair are copied into its notes.</p>
          </div>
          <div class="modal-footer"><div class="form-actions">
            <button type="button" class="ghost-btn" data-warranty-cancel>Cancel</button>
            <button type="button" class="primary-btn" id="warrantyClaimConfirm" disabled><svg class="icon"><use href="#i-check"></use></svg><span>Open warranty repair</span></button>
          </div></div>
        </div>`;
      document.body.appendChild(modal);
    }
    const left = warrantyDaysLeft(t);
    $("warrantyClaimSub").textContent = `${t.customerName || "Customer"} · ${t.device || "Device"} · #${t.id} · picked up ${shortDate(t.pickedUpAt)} · ${left} day${left === 1 ? "" : "s"} of warranty left`;
    const problem = $("warrantyClaimProblem");
    const confirmBtn = $("warrantyClaimConfirm");
    problem.value = "";
    confirmBtn.disabled = true;
    problem.oninput = () => { confirmBtn.disabled = !problem.value.trim(); };
    modal.hidden = false;
    problem.focus();
    return new Promise((resolve) => {
      const finish = (value) => {
        modal.hidden = true;
        document.removeEventListener("keydown", onKey, true);
        resolve(value);
      };
      const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); finish(null); } };
      document.addEventListener("keydown", onKey, true);
      modal.querySelectorAll("[data-warranty-cancel]").forEach((b) => { b.onclick = () => finish(null); });
      confirmBtn.onclick = () => { if (problem.value.trim()) finish({ problem: problem.value.trim() }); };
    });
  }

  async function claimWarrantyFor(t, btn) {
    const answer = await askWarrantyClaim(t);
    if (!answer) return;
    if (btn) btn.disabled = true;
    try {
      const res = await api({ action: "claimWarranty", id: t.id, problem: answer.problem });
      if (!res.ok) throw new Error(res.error || "Save failed");
      mergeTicket(res.original);
      mergeTicket(res.ticket);
      renderStatusChips();
      render();
      // Take staff straight to the new repair as confirmation it exists.
      showRepairInList(res.ticket.id);
      toast(`Warranty repair #${res.ticket.id} created for ${t.customerName || "the client"}'s ${t.device || "device"} — no charge, at Received.`, { tone: "info", duration: 5000 });
    } catch (err) {
      if (btn) btn.disabled = false;
      toast(`Couldn't claim the warranty: ${err.message}`);
    }
  }

  // ---- "Ready for collection" notice ------------------------------------------
  // Opens when a repair is marked Repaired (or from Ready email on the repair):
  // a prefilled email from the shop's linked mailbox, editable before it goes.
  // Email only — the shop doesn't send this notice on WhatsApp. Nothing is
  // sent without staff pressing Send.
  async function offerReadyNotice(ticket) {
    let modal = $("readyNoticeModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "readyNoticeModal";
      modal.className = "modal-backdrop";
      modal.hidden = true;
      modal.innerHTML = `
        <div class="modal-panel ready-notice-panel" role="dialog" aria-modal="true" aria-labelledby="readyNoticeTitle">
          <div class="modal-header">
            <div><p class="modal-eyebrow">Repaired</p><h3 id="readyNoticeTitle">Let the client know</h3></div>
            <button type="button" class="modal-close" data-ready-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
          </div>
          <div class="modal-body" id="readyNoticeBody"></div>
          <div class="modal-footer"><div class="form-actions" id="readyNoticeActions"></div></div>
        </div>`;
      document.body.appendChild(modal);
      modal.addEventListener("click", (e) => { if (e.target === modal || e.target.closest("[data-ready-close]")) modal.hidden = true; });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !modal.hidden) { e.stopPropagation(); modal.hidden = true; } }, true);
    }
    const body = $("readyNoticeBody");
    const actions = $("readyNoticeActions");
    const name = ticket.customerName || "the client";
    body.innerHTML = `<p class="empty-sub">${esc(ticket.customerName || "Customer")} · ${esc(ticket.device || "Device")} · #${esc(ticket.id || "")}</p><p class="settings-help">Loading the email…</p>`;
    actions.innerHTML = `<button type="button" class="ghost-btn" data-ready-close>Not now</button>`;
    modal.hidden = false;

    let draft;
    try {
      draft = await window.RPC_INVOICE_REQUEST({ action: "readyEmailDraft", ticketId: ticket.id });
    } catch (err) {
      body.innerHTML += `<p class="field-error">Couldn't prepare the email: ${esc(err.message || err)}</p>`;
      return;
    }
    if (modal.hidden) return;
    const senders = draft.senders || [];
    if (!senders.length) {
      body.innerHTML = `
        <p class="empty-sub">${esc(ticket.customerName || "Customer")} · ${esc(ticket.device || "Device")} · #${esc(ticket.id || "")}</p>
        <p class="info-banner">No email account is linked yet, so the app can't email ${esc(name)}. Link the shop's mailbox once and every ready email goes out from it.</p>`;
      actions.innerHTML = `<button type="button" class="ghost-btn" data-ready-close>Not now</button><button type="button" class="primary-btn" id="readyLinkEmail">Link email account</button>`;
      $("readyLinkEmail").onclick = () => { modal.hidden = true; window.RPC_OPEN_SETTINGS_PANEL?.("email"); };
      return;
    }
    const sentBefore = draft.lastSent
      ? `<p class="info-banner ready-notice-sent">Already emailed ${esc(fmtDate(draft.lastSent.at))} — ${esc(draft.lastSent.note.replace(/^Ready-for-collection email sent to /, "to "))}</p>` : "";
    body.innerHTML = `
      <p class="empty-sub">${esc(ticket.customerName || "Customer")} · ${esc(ticket.device || "Device")} · #${esc(ticket.id || "")}</p>
      ${sentBefore}
      <div class="form-grid">
        <div class="form-field form-field-full">
          <label class="field-label" for="readyTo">To</label>
          <input id="readyTo" class="text-input" type="email" autocomplete="off" value="${esc(draft.to || "")}" placeholder="client@example.com" />
          ${draft.to ? "" : `<p class="field-hint">No email on file for ${esc(name)} — type it here and it'll be saved to the repair.</p>`}
        </div>
        ${senders.length > 1 ? `
        <div class="form-field form-field-full">
          <label class="field-label" for="readyFrom">From</label>
          <select id="readyFrom" class="text-input select-input">${senders.map((s) => `<option value="${esc(s.id)}"${s.isDefault ? " selected" : ""}>${esc(s.fromName ? `${s.fromName} <${s.fromEmail}>` : s.fromEmail)}</option>`).join("")}</select>
        </div>` : ""}
        <div class="form-field form-field-full">
          <label class="field-label" for="readySubject">Subject</label>
          <input id="readySubject" class="text-input" value="${esc(draft.subject)}" />
        </div>
        <div class="form-field form-field-full">
          <label class="field-label" for="readyMessage">Message</label>
          <textarea id="readyMessage" class="text-input" rows="8">${esc(draft.message)}</textarea>
          <p class="field-hint">Sent from ${esc((senders.find((s) => s.isDefault) || senders[0]).fromEmail)} with the device, repair, balance and where to collect it underneath, plus day buttons for ${esc(name)} to choose when they'll collect — their choice shows up in Appointments.</p>
        </div>
      </div>
      <p id="readyError" class="field-error" hidden></p>`;
    actions.innerHTML = `<button type="button" class="ghost-btn" data-ready-close>Not now</button><button type="button" class="primary-btn" id="readySend"><svg class="icon"><use href="#i-mail"></use></svg><span>${draft.lastSent ? "Send again" : "Send email"}</span></button>`;
    if (!draft.to) $("readyTo").focus();
    $("readySend").onclick = async () => {
      const btn = $("readySend");
      const err = $("readyError");
      const to = $("readyTo").value.trim();
      err.hidden = true;
      if (!to) { err.textContent = `Enter ${name}'s email address.`; err.hidden = false; $("readyTo").focus(); return; }
      btn.disabled = true;
      btn.querySelector("span").textContent = "Sending…";
      try {
        const res = await window.RPC_INVOICE_REQUEST({
          action: "sendReadyEmail",
          ticketId: ticket.id,
          to,
          senderId: $("readyFrom")?.value || "",
          subject: $("readySubject").value,
          message: $("readyMessage").value,
          saveEmail: !draft.to,
        });
        modal.hidden = true;
        if (!draft.to) {
          const local = app.TICKETS.find((t) => t.id === ticket.id);
          if (local) { local.email = res.sent.to[0]; publishTickets(); }
        }
        toast(`Ready email sent to ${res.sent.to.join(", ")}.`, { tone: "info", duration: 3500 });
      } catch (ex) {
        err.textContent = `Not sent: ${ex.message || ex}`;
        err.hidden = false;
        btn.disabled = false;
        btn.querySelector("span").textContent = draft.lastSent ? "Send again" : "Send email";
      }
    };
  }

  // Makes sure the repair's invoice shows the settled payment too. Every
  // caller has just saved the repair's Amount paid, which the server already
  // copies onto the invoice — so this only sets the linked repairs' total,
  // never adds the settled amount on top (that counted a pick-up twice).
  // Best effort: the repair itself is already updated.
  async function settleInvoiceForTicket(ticketId) {
    if (typeof window.RPC_INVOICE_REQUEST !== "function") return;
    try {
      const { invoice } = await window.RPC_INVOICE_REQUEST({ action: "forTicket", ticketId });
      if (!invoice) return;
      const paymentMade = invoicePaymentFromTickets(invoice);
      if (paymentMade == null || paymentMade === roundMoney(Number(invoice.paymentMade) || 0)) return;
      await window.RPC_INVOICE_REQUEST({ action: "update", id: invoice.id, invoice: { paymentMade } });
    } catch (err) {
      toast(`Picked up and paid — but invoice couldn't be updated: ${err.message}. Record the payment on the Invoices tab.`);
    }
  }

  // Quick money edits from elsewhere (the dashboard's Sales breakdown):
  // changes a repair's sale amount and/or amount paid in place. A higher
  // amount paid is also added to the repair's invoice. Throws on failure.
  window.RPC_UPDATE_TICKET_AMOUNTS = async (id, { repairCost, amountPaid } = {}) => {
    // The Repairs list only loads when that tab is first opened, so when the
    // app starts on the Dashboard it's still empty here — load it first.
    if (!app.loadedOnce) await loadTickets();
    const ticket = app.TICKETS.find((t) => t.id === id);
    if (!ticket) throw new Error("This repair couldn't be found — it may have been deleted. Reload and try again.");
    const before = Number(ticket.amountPaid) || 0;
    const res = await api({
      action: "update",
      id: ticket.id,
      status: ticket.status,
      customerName: ticket.customerName,
      client: ticket.customerName,
      phone: ticket.phone,
      email: ticket.email,
      device: ticket.device,
      issues: ticket.issues,
      issue: ticket.issues,
      notes: ticket.notes,
      repairCost: repairCost ?? ticket.repairCost,
      amountPaid: amountPaid ?? ticket.amountPaid,
    });
    if (!res.ok) throw new Error(res.error || "Rejected");
    mergeTicket(res.ticket);
    renderStatusChips();
    render();
    const added = Math.round(((Number(res.ticket.amountPaid) || 0) - before) * 100) / 100;
    if (added !== 0) await settleInvoiceForTicket(ticket.id);
    return normalizeTicket(res.ticket);
  };

  async function pickUpWithBalancePaid(ticket, method, status = "Picked Up") {
    const balance = ticketBalance(ticket);
    let accountDeposit = null;
    const updated = await setStatus(ticket, status, {
      amountPaid: ticket.repairCost,
      paymentMethod: method,
      depositToAccount: true,
    }, { onSaved: (res) => { accountDeposit = res.accountDeposit; } });
    if (!updated) return null;
    await settleInvoiceForTicket(ticket.id);
    if (accountDeposit && !accountDeposit.ok) reportAccountDeposits([accountDeposit]);
    else {
      if (accountDeposit) refreshAccountTab();
      toast(`${ticket.customerName || "Repair"} ${status === NO_FIX_COLLECTED ? "collected (no fix)" : "picked up"} — ${formatMoney(balance)} balance recorded as paid${accountDeposit ? ` and deposited to ${accountDepositPlace(accountDeposit.deposit)}` : ""}.`, { tone: "info", duration: 3500 });
    }
    return updated;
  }

  // Lets staff jump a ticket straight to a new status (e.g. Collected ->
  // Repaired) from the card or detail sheet, without opening the full
  // edit form.
  function openStatusModalForTicket(ticket) {
    app.statusModalTicket = ticket;
    $("statusModalSub").textContent = `${ticket.customerName || "Customer"} · ${ticket.device || "Device"} · #${ticket.id || ""}`;
    renderStatusModalOptions();
    $("statusModalError").hidden = true;
    $("statusModal").hidden = false;
  }

  function closeStatusModal() {
    $("statusModal").hidden = true;
    app.statusModalTicket = null;
  }

  // Change status: a search box with suggestions instead of a wall of
  // buttons. "Suggested next" lists where a repair usually goes from its
  // current status; typing filters every status (all words must match, in
  // any order). Arrow keys move, Enter picks, Escape closes.
  const NEXT_STATUS_SUGGESTIONS = {
    "Received": ["Diagnosing", "Part to be Ordered", "In Progress"],
    "Diagnosing": ["Part to be Ordered", "In Progress", NO_FIX_TO_COLLECT],
    "Waiting for Parts": ["Part Ordered", "In Progress"],
    "Part to be Ordered": ["Part Ordered"],
    "Part Ordered": ["In Progress", "Repaired"],
    "In Progress": ["Repaired", "To Be Dropped by Ainsley", "To Be Dropped by Tyrone", NO_FIX_TO_COLLECT],
    "To Be Dropped by Ainsley": ["Being Repaired by Ainsley"],
    "Being Repaired by Ainsley": ["Repaired", NO_FIX_TO_COLLECT],
    "To Be Dropped by Tyrone": ["Being Repaired by Tyrone"],
    "Being Repaired by Tyrone": ["Repaired", NO_FIX_TO_COLLECT],
    "Repaired": ["Picked Up", "Checked Out - Waiting on Client"],
    "Checked Out - Waiting on Client": ["Picked Up"],
    [NO_FIX_TO_COLLECT]: [NO_FIX_COLLECTED],
    "No Fix": [NO_FIX_COLLECTED],
  };

  function statusOptionHtml(s, ticket) {
    const current = s === ticket.status;
    return `<button type="button" role="option" class="status-option ${STATUS_CLASS[s] || ""}${current ? " current" : ""}" data-status="${esc(s)}" aria-selected="false">
      <span class="status-option-dot" aria-hidden="true"></span>
      <span class="status-option-label">${esc(s)}</span>
      ${current ? `<span class="status-option-current">Current</span>` : ""}
    </button>`;
  }

  function renderStatusModalOptions() {
    const ticket = app.statusModalTicket;
    if (!ticket) return;
    const box = $("statusModalOptions");
    box.className = "status-picker";
    box.innerHTML = `
      <div class="status-picker-search">
        <svg class="icon" aria-hidden="true"><use href="#i-search"></use></svg>
        <input id="statusPickerInput" class="text-input" type="search" autocomplete="off" placeholder="Search statuses…"
               role="combobox" aria-expanded="true" aria-controls="statusPickerList" aria-label="Search statuses" />
      </div>
      <div id="statusPickerList" class="status-picker-list" role="listbox" aria-label="Statuses"></div>`;
    const input = $("statusPickerInput");
    const list = $("statusPickerList");
    let active = 0;

    const draw = () => {
      const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const all = STATUSES.includes(ticket.status) || !ticket.status ? STATUSES : [ticket.status, ...STATUSES];
      let html = "";
      if (!words.length) {
        const next = (NEXT_STATUS_SUGGESTIONS[ticket.status] || []).filter((s) => STATUSES.includes(s));
        if (next.length) {
          html += `<p class="status-picker-heading">Suggested next</p>` + next.map((s) => statusOptionHtml(s, ticket)).join("");
        }
        html += `<p class="status-picker-heading">All statuses</p>` + all.map((s) => statusOptionHtml(s, ticket)).join("");
      } else {
        const matches = all.filter((s) => words.every((w) => s.toLowerCase().includes(w)));
        html = matches.length
          ? matches.map((s) => statusOptionHtml(s, ticket)).join("")
          : `<p class="status-picker-empty">No status matches “${esc(input.value.trim())}”.</p>`;
      }
      list.innerHTML = html;
      active = 0;
      highlight();
    };
    const options = () => [...list.querySelectorAll("[data-status]")];
    const highlight = () => {
      options().forEach((btn, i) => {
        btn.classList.toggle("is-active", i === active);
        btn.setAttribute("aria-selected", i === active ? "true" : "false");
      });
      const btn = options()[active];
      if (btn) {
        input.setAttribute("aria-activedescendant", "");
        btn.scrollIntoView({ block: "nearest" });
      }
    };

    input.addEventListener("input", draw);
    input.addEventListener("keydown", (e) => {
      const count = options().length;
      if (e.key === "ArrowDown" && count) { e.preventDefault(); active = (active + 1) % count; highlight(); }
      else if (e.key === "ArrowUp" && count) { e.preventDefault(); active = (active - 1 + count) % count; highlight(); }
      else if (e.key === "Enter") {
        e.preventDefault();
        const btn = options()[active];
        if (btn && !btn.disabled) chooseStatusOption(btn.dataset.status);
      }
    });
    list.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-status]");
      if (btn && !btn.disabled) chooseStatusOption(btn.dataset.status);
    });
    draw();
    // Straight into the search box with a keyboard; on touch screens wait
    // for a tap, so the keyboard doesn't cover the list.
    if (window.matchMedia("(hover: hover) and (pointer: fine)").matches) setTimeout(() => input.focus(), 30);
  }

  async function chooseStatusOption(status) {
    const ticket = app.statusModalTicket;
    if (!ticket || status === ticket.status) {
      closeStatusModal();
      return;
    }
    if (HANDOVER_STATUSES.has(status) && hasAccessoriesToReturn(ticket)) {
      closeStatusModal();
      if (!(await confirmAccessoriesReturned(ticket))) {
        toast("Left as " + (ticket.status || "it was") + " — hand back what the client left first.", { tone: "info", duration: 3500 });
        return;
      }
    }
    if (HANDOVER_STATUSES.has(status) && ticketBalance(ticket) > 0) {
      // Picked up / collected = paid in full (for a no fix, the diagnostic
      // fee): confirm the balance was collected first.
      closeStatusModal();
      const method = await confirmPickupPayment(ticket, status);
      if (method) await pickUpWithBalancePaid(ticket, method, status);
      return;
    }
    const box = $("statusModalOptions");
    box.querySelectorAll("[data-status]").forEach((btn) => { btn.disabled = true; });
    const updated = await setStatus(ticket, status);
    if (!updated) {
      box.querySelectorAll("[data-status]").forEach((btn) => { btn.disabled = false; });
      return;
    }
    closeStatusModal();
    // Marking a device Repaired is the moment the client needs to hear from
    // the shop — offer the ready email right here instead of making staff
    // remember to call.
    if (status === "Repaired") offerReadyNotice(updated);
  }

  $("closeStatusModal")?.addEventListener("click", closeStatusModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("statusModal")?.hidden) closeStatusModal();
  });

  async function deleteTicket(ticket) {
    const label = ticket.customerName || ticket.device || "this record";
    if (!window.confirm(`Delete ${label}? This cannot be undone.`)) return;
    try {
      const res = await api({ action: "delete", id: ticket.id });
      if (!res.ok) throw new Error(res.error || "Rejected");
      app.TICKETS = app.TICKETS.filter((t) => t.id !== ticket.id);
      refreshInventoryAfterStockChange();
      renderStatusChips();
      render();
      publishTickets();
      return true;
    } catch (e) {
      toast("Couldn't delete record: " + e.message);
      return false;
    }
  }

  return {
    deleteTicket, offerReadyNotice, openStatusModalForTicket, renderWarrantyList,
    settleInvoiceForTicket, warrantyClaimTagHtml,
  };
};

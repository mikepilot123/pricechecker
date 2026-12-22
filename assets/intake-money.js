// Pickup balance, recording payments, refunds, reminders from a repair
// Part of assets/intake.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_INTAKE_PARTS ||= {}).money = (app) => {
  const {
    $, FINAL_TICKET_STATUSES, NO_FIX_COLLECTED, PARTS_STATUSES, api, esc, fmtDate, formatMoney,
    mergeTicket, normalizeTicket, openTicketModal, parseHistoryEntries, refreshBalanceDueRow,
    render, renderDetailRowStatic, renderStatusChips, roundMoney, syncLinkedInvoiceFromRepair,
    toast,
  } = app;

  // ---- Pickup requires the balance to be settled ----------------------------
  // Moving a repair to Picked Up means the client has paid in full. If money
  // is still owed, staff must confirm it was collected (and how) before the
  // status changes; the balance is then recorded as paid — on the repair and
  // on its invoice.
  function ticketBalance(t) {
    const cost = Number(t.repairCost) || 0;
    const paid = Number(t.amountPaid) || 0;
    return Math.max(0, Math.round((cost - paid) * 100) / 100);
  }

  function refreshAccountTab() {
    if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
  }

  function accountDepositPlace(deposit) {
    return deposit.accountType === "cash" ? "cash on hand" : "the bank account";
  }

  // The server deposits repair payments to the Account tab as part of the
  // save; say where the money went, or that it didn't make it there.
  function reportAccountDeposits(results) {
    const list = results.filter(Boolean);
    if (!list.length) return;
    refreshAccountTab();
    const failed = list.find((r) => !r.ok);
    if (failed) {
      toast(`Payment saved on the repair, but it couldn't be added to the Account tab: ${failed.error}. Add the deposit there by hand.`);
      return;
    }
    const total = roundMoney(list.reduce((sum, r) => sum + (Number(r.deposit.amount) || 0), 0));
    toast(`${formatMoney(total)} deposited to ${accountDepositPlace(list[0].deposit)}.`, { tone: "info", duration: 3500 });
  }

  // Resolves to "cash" / "transfer" once staff confirm the balance was paid,
  // or null if they back out (the status is then left as it was). `status`
  // is where the repair is going: Picked Up, or No Fix - Client Collected
  // (where what's owed is the diagnostic fee).
  function confirmPickupPayment(ticket, status = "Picked Up") {
    let modal = $("pickupPayModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "pickupPayModal";
      modal.className = "modal-backdrop";
      modal.hidden = true;
      modal.innerHTML = `
        <div class="modal-panel pickup-pay-panel" role="dialog" aria-modal="true" aria-labelledby="pickupPayTitle">
          <div class="modal-header">
            <div><p class="modal-eyebrow" id="pickupPayEyebrow">Before pickup</p><h3 id="pickupPayTitle">Confirm the balance is paid</h3></div>
            <button type="button" class="modal-close" data-pickup-cancel aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
          </div>
          <div class="modal-body">
            <p class="empty-sub" id="pickupPaySub"></p>
            <div class="pickup-pay-sums" id="pickupPaySums"></div>
            <p class="pickup-pay-question" id="pickupPayQuestion"></p>
            <p class="field-label">How did they pay the balance?</p>
            <div class="pickup-pay-methods" role="radiogroup" aria-label="Payment method">
              <button type="button" class="pickup-pay-method" role="radio" aria-checked="false" data-pickup-method="cash"><svg class="icon"><use href="#i-cash"></use></svg>Cash</button>
              <button type="button" class="pickup-pay-method" role="radio" aria-checked="false" data-pickup-method="transfer"><svg class="icon"><use href="#i-receipt"></use></svg>Bank transfer</button>
            </div>
            <p class="field-hint" id="pickupPayHint"></p>
          </div>
          <div class="modal-footer"><div class="form-actions">
            <button type="button" class="ghost-btn" data-pickup-cancel>Not paid yet</button>
            <button type="button" class="primary-btn" id="pickupPayConfirm" disabled><svg class="icon"><use href="#i-check"></use></svg><span></span></button>
          </div></div>
        </div>`;
      document.body.appendChild(modal);
    }
    const balance = ticketBalance(ticket);
    const name = ticket.customerName || "the client";
    $("pickupPaySub").textContent = `${ticket.customerName || "Customer"} · ${ticket.device || "Device"} · #${ticket.id || ""}`;
    $("pickupPaySums").innerHTML = `
      <div><span>Repair cost</span><strong>${esc(formatMoney(ticket.repairCost || 0))}</strong></div>
      <div><span>Paid so far</span><strong>${esc(formatMoney(ticket.amountPaid || 0))}</strong></div>
      <div class="is-due"><span>Balance due</span><strong>${esc(formatMoney(balance))}</strong></div>`;
    const noFix = status === NO_FIX_COLLECTED;
    $("pickupPayEyebrow").textContent = noFix ? "No fix — before the client collects" : "Before pickup";
    $("pickupPayTitle").textContent = noFix ? "Confirm the diagnostic fee is paid" : "Confirm the balance is paid";
    $("pickupPaySums").querySelector("span").textContent = noFix ? "Charge (diagnostic)" : "Repair cost";
    $("pickupPayQuestion").textContent = noFix
      ? `Has ${name} paid the diagnostic balance of ${formatMoney(balance)}?`
      : `Has ${name} paid the remaining ${formatMoney(balance)}?`;
    $("pickupPayHint").textContent = `${noFix ? "Collected" : "Picked up"} means paid in full — the balance will be recorded as paid on the repair and its invoice, and deposited on the Account tab (cash to cash on hand, a bank transfer to the bank account).`;
    const confirmBtn = $("pickupPayConfirm");
    confirmBtn.querySelector("span").textContent = noFix ? "Paid — mark collected" : "Balance paid — mark picked up";
    confirmBtn.disabled = true;
    let method = "";
    const methods = modal.querySelectorAll("[data-pickup-method]");
    methods.forEach((btn) => {
      btn.classList.remove("active");
      btn.setAttribute("aria-checked", "false");
      btn.onclick = () => {
        method = btn.dataset.pickupMethod;
        methods.forEach((b) => {
          b.classList.toggle("active", b === btn);
          b.setAttribute("aria-checked", b === btn ? "true" : "false");
        });
        confirmBtn.disabled = false;
      };
    });
    modal.hidden = false;
    methods[0].focus();
    return new Promise((resolve) => {
      const finish = (value) => {
        modal.hidden = true;
        document.removeEventListener("keydown", onKey, true);
        resolve(value);
      };
      const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); finish(null); } };
      document.addEventListener("keydown", onKey, true);
      modal.querySelectorAll("[data-pickup-cancel]").forEach((b) => { b.onclick = () => finish(null); });
      confirmBtn.onclick = () => { if (method) finish(method); };
    });
  }

  // ---- Record a payment from Device details -----------------------------------
  // The client pays some or all of what's owed: Amount paid goes up on the
  // repair (and its invoice, which the server keeps in step), and the money
  // is deposited on the Account tab — cash to cash on hand, a bank transfer to
  // the bank account. Only the amount just received is deposited; earlier
  // payments were deposited when they were taken.
  function recordPaymentButtonHtml(ticket) {
    const balance = ticketBalance(ticket);
    if (!(balance > 0)) return "";
    return `<button type="button" class="primary-btn ticket-record-payment-btn" data-record-payment>
      <svg class="icon"><use href="#i-cash"></use></svg><span>Record payment</span><small>${esc(formatMoney(balance))} due</small>
    </button>`;
  }

  // Record payment under Payment, with any past refunds listed below it.
  // (Refund itself is a footer button — see refundButtonHtml.)
  function paymentActionsHtml(ticket) {
    return `${recordPaymentButtonHtml(ticket)}${refundListHtml(ticket)}`;
  }

  // Resolves to { amount, method } once staff confirm, or null if they back out.
  function askPaymentReceived(ticket) {
    let modal = $("recordPayModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "recordPayModal";
      modal.className = "modal-backdrop";
      modal.hidden = true;
      modal.innerHTML = `
        <div class="modal-panel pickup-pay-panel" role="dialog" aria-modal="true" aria-labelledby="recordPayTitle">
          <div class="modal-header">
            <div><p class="modal-eyebrow">Payment</p><h3 id="recordPayTitle">Record a payment</h3></div>
            <button type="button" class="modal-close" data-record-pay-cancel aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
          </div>
          <div class="modal-body">
            <p class="empty-sub" id="recordPaySub"></p>
            <div class="pickup-pay-sums" id="recordPaySums"></div>
            <label class="field-label" for="recordPayAmount">Amount received</label>
            <input id="recordPayAmount" class="text-input record-pay-amount" type="number" inputmode="decimal" min="0" step="0.01" />
            <p class="field-hint" id="recordPayAmountHint"></p>
            <p class="field-label">How did they pay?</p>
            <div class="pickup-pay-methods" role="radiogroup" aria-label="Payment method">
              <button type="button" class="pickup-pay-method" role="radio" aria-checked="false" data-record-method="cash"><svg class="icon"><use href="#i-cash"></use></svg>Cash</button>
              <button type="button" class="pickup-pay-method" role="radio" aria-checked="false" data-record-method="transfer"><svg class="icon"><use href="#i-receipt"></use></svg>Bank transfer</button>
            </div>
            <p class="field-hint">Recorded as paid on the repair and its invoice, and deposited on the Accounting tab — cash to cash on hand, a bank transfer to the bank account.</p>
            <p class="field-error" id="recordPayError" hidden></p>
          </div>
          <div class="modal-footer"><div class="form-actions">
            <button type="button" class="ghost-btn" data-record-pay-cancel>Cancel</button>
            <button type="button" class="primary-btn" id="recordPayConfirm" disabled><svg class="icon"><use href="#i-check"></use></svg><span></span></button>
          </div></div>
        </div>`;
      document.body.appendChild(modal);
    }
    const balance = ticketBalance(ticket);
    $("recordPaySub").textContent = `${ticket.customerName || "Customer"} · ${ticket.device || "Device"} · #${ticket.id || ""}`;
    $("recordPaySums").innerHTML = `
      <div><span>Repair cost</span><strong>${esc(formatMoney(ticket.repairCost || 0))}</strong></div>
      <div><span>Paid so far</span><strong>${esc(formatMoney(ticket.amountPaid || 0))}</strong></div>
      <div class="is-due"><span>Balance due</span><strong>${esc(formatMoney(balance))}</strong></div>`;
    const amountInput = $("recordPayAmount");
    const confirmBtn = $("recordPayConfirm");
    const error = $("recordPayError");
    amountInput.value = balance.toFixed(2);
    error.hidden = true;
    let method = "";

    // The amount as entered, or null when it isn't a payment that can be taken.
    const enteredAmount = () => {
      const raw = String(amountInput.value || "").trim();
      if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) return null;
      const amount = roundMoney(Number(raw));
      return amount > 0 && amount <= balance ? amount : null;
    };
    const refresh = () => {
      const amount = enteredAmount();
      const left = amount == null ? balance : roundMoney(balance - amount);
      $("recordPayAmountHint").textContent = amount == null
        ? `Enter an amount up to the ${formatMoney(balance)} balance.`
        : left > 0 ? `${formatMoney(left)} will still be owed after this.` : "This pays the balance in full.";
      confirmBtn.querySelector("span").textContent = amount == null ? "Record payment" : `Record ${formatMoney(amount)} payment`;
      confirmBtn.disabled = !method || amount == null;
    };
    amountInput.oninput = refresh;

    const methods = modal.querySelectorAll("[data-record-method]");
    methods.forEach((btn) => {
      btn.classList.remove("active");
      btn.setAttribute("aria-checked", "false");
      btn.onclick = () => {
        method = btn.dataset.recordMethod;
        methods.forEach((b) => {
          b.classList.toggle("active", b === btn);
          b.setAttribute("aria-checked", b === btn ? "true" : "false");
        });
        refresh();
      };
    });
    refresh();
    modal.hidden = false;
    amountInput.focus();
    amountInput.select();
    return new Promise((resolve) => {
      const finish = (value) => {
        modal.hidden = true;
        document.removeEventListener("keydown", onKey, true);
        resolve(value);
      };
      const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); finish(null); } };
      document.addEventListener("keydown", onKey, true);
      modal.querySelectorAll("[data-record-pay-cancel]").forEach((b) => { b.onclick = () => finish(null); });
      confirmBtn.onclick = () => {
        const amount = enteredAmount();
        if (method && amount != null) finish({ amount, method });
      };
    });
  }

  async function recordTicketPayment() {
    const ticket = app.currentModalTicket;
    if (!ticket) return;
    const payment = await askPaymentReceived(ticket);
    if (!payment) return;
    const btn = document.querySelector("#ticketRecordPayment [data-record-payment]");
    if (btn) btn.disabled = true;
    try {
      const res = await api({
        action: "update",
        id: ticket.id,
        amountPaid: roundMoney((Number(ticket.amountPaid) || 0) + payment.amount),
        paymentMethod: payment.method,
        cardType: "",
        depositToAccount: true,
      });
      if (!res.ok) throw new Error(res.error || "Save failed");
      mergeTicket(res.ticket);
      const updated = app.TICKETS.find((t) => t.id === ticket.id) || normalizeTicket(res.ticket);
      if (app.currentModalTicket && app.currentModalTicket.id === ticket.id) {
        app.currentModalTicket = updated;
        refreshPaymentRows();
      }
      render();
      await app.settleInvoiceForTicket(ticket.id);
      const left = ticketBalance(updated);
      const deposit = res.accountDeposit;
      if (deposit && !deposit.ok) {
        reportAccountDeposits([deposit]);
      } else {
        if (deposit) refreshAccountTab();
        toast(
          `${formatMoney(payment.amount)} payment recorded${deposit ? ` and deposited to ${accountDepositPlace(deposit.deposit)}` : ""}. ` +
            (left > 0 ? `${formatMoney(left)} still owed.` : "Paid in full."),
          { tone: "info", duration: 4000 }
        );
      }
    } catch (err) {
      if (btn) btn.disabled = false;
      toast(`Couldn't record the payment: ${err.message}. Nothing was deposited — check your connection and try again.`);
    }
  }

  // Redraws Amount paid, Paid by, Balance due and the Record payment button
  // in the open Device details after a payment.
  function refreshPaymentRows() {
    document.querySelectorAll("#ticketModalBody .ticket-detail-row").forEach((row) => {
      const label = row.querySelector(".ticket-detail-label")?.textContent.trim();
      if (label === "Amount paid") renderDetailRowStatic(row, "amountPaid");
      if (label === "Paid by") renderDetailRowStatic(row, "paymentMethod");
    });
    refreshBalanceDueRow();
    const slot = $("ticketRecordPayment");
    if (slot && app.currentModalTicket) slot.innerHTML = paymentActionsHtml(app.currentModalTicket);
  }

  // ---- Refunds ------------------------------------------------------------------
  // The Refund button in Device details' footer asks Full or Partial first,
  // then the details. A client may pay up front for one issue,
  // then the diagnosis finds another and they don't want to go ahead — some
  // or all of what they paid goes back. The server (action "refund") lowers
  // the amount paid, logs the refund on the repair's activity, keeps the
  // invoice's payment in step, and takes the money back out on the Account
  // tab (cash from cash on hand, a transfer from the bank) — as a withdrawal
  // that isn't counted as an expense.
  const REFUND_METHOD_LABELS = { cash: "Cash", transfer: "Bank transfer" };
  const REFUND_LOG_RE = /^Refunded TT\$([\d.]+) by (cash|bank transfer) — (.*?)(?:;|$)/;

  /** Past refunds, newest first, read back from the activity log. */
  function ticketRefunds(ticket) {
    return parseHistoryEntries(ticket.history)
      .map((entry) => {
        const m = REFUND_LOG_RE.exec(entry.msg);
        return m ? { when: entry.when, amount: Number(m[1]), method: m[2], reason: m[3] } : null;
      })
      .filter(Boolean);
  }

  // In the footer, always shown so staff know where refunds live; it can only
  // be used once the client has paid something.
  function refundButtonHtml(ticket) {
    const paid = Number(ticket.amountPaid) || 0;
    return `<button type="button" class="ghost-btn ticket-refund-btn" id="ticketModalRefund" data-log-refund${paid > 0 ? "" : ` disabled title="Nothing has been paid on this repair, so there's nothing to refund"`}>
      <svg class="icon"><use href="#i-restore"></use></svg><span>Refund</span>
    </button>`;
  }

  // The mini chooser: everything they paid, or an exact part of it. Resolves
  // to "full" / "partial", or null if staff back out.
  function askRefundKind(ticket) {
    let modal = $("refundKindModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "refundKindModal";
      modal.className = "modal-backdrop";
      modal.hidden = true;
      modal.innerHTML = `
        <div class="modal-panel refund-kind-panel" role="dialog" aria-modal="true" aria-labelledby="refundKindTitle">
          <div class="modal-header">
            <div><p class="modal-eyebrow">Refund</p><h3 id="refundKindTitle">How much is going back?</h3></div>
            <button type="button" class="modal-close" data-refund-kind-cancel aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
          </div>
          <div class="modal-body">
            <p class="empty-sub" id="refundKindSub"></p>
            <div class="refund-kind-options">
              <button type="button" class="refund-kind-option" data-refund-kind="full">
                <strong>Full refund</strong><span id="refundKindFullAmount"></span><small>Everything the client paid</small>
              </button>
              <button type="button" class="refund-kind-option" data-refund-kind="partial">
                <strong>Partial refund</strong><span>Enter amount</span><small>Part of it, e.g. keep a diagnostic fee</small>
              </button>
            </div>
          </div>
        </div>`;
      document.body.appendChild(modal);
    }
    const paid = roundMoney(Number(ticket.amountPaid) || 0);
    $("refundKindSub").textContent = `${ticket.customerName || "Customer"} · ${ticket.device || "Device"} · ${formatMoney(paid)} paid`;
    $("refundKindFullAmount").textContent = formatMoney(paid);
    // Can't refund part of a single cent.
    const partialBtn = modal.querySelector('[data-refund-kind="partial"]');
    partialBtn.disabled = !(paid > 0.01);
    modal.hidden = false;
    modal.querySelector('[data-refund-kind="full"]').focus();
    return new Promise((resolve) => {
      const finish = (value) => {
        modal.hidden = true;
        document.removeEventListener("keydown", onKey, true);
        resolve(value);
      };
      const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); finish(null); } };
      document.addEventListener("keydown", onKey, true);
      modal.onclick = (e) => {
        if (e.target === modal || e.target.closest("[data-refund-kind-cancel]")) { finish(null); return; }
        const option = e.target.closest("[data-refund-kind]");
        if (option && !option.disabled) finish(option.dataset.refundKind);
      };
    });
  }

  function refundListHtml(ticket) {
    const refunds = ticketRefunds(ticket);
    if (!refunds.length) return "";
    return `<ul class="ticket-refund-list" aria-label="Refunds">${refunds.map((r) => `
      <li><strong>${esc(formatMoney(r.amount))} refunded</strong> <span>by ${esc(r.method)} · ${esc(fmtDate(r.when))}</span><p>${esc(r.reason)}</p></li>`).join("")}</ul>`;
  }

  // Resolves to { amount, method, reason, closeAs } once staff confirm, or
  // null if they back out. `kind` "full" fixes the amount at everything paid;
  // "partial" asks for the exact amount (less than what was paid).
  function askRefund(ticket, kind = "partial") {
    let modal = $("refundModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "refundModal";
      modal.className = "modal-backdrop";
      modal.hidden = true;
      modal.innerHTML = `
        <div class="modal-panel pickup-pay-panel" role="dialog" aria-modal="true" aria-labelledby="refundTitle">
          <div class="modal-header">
            <div><p class="modal-eyebrow">Refund</p><h3 id="refundTitle">Log a refund</h3></div>
            <button type="button" class="modal-close" data-refund-cancel aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
          </div>
          <div class="modal-body">
            <p class="empty-sub" id="refundSub"></p>
            <div class="pickup-pay-sums" id="refundSums"></div>
            <label class="field-label" for="refundAmount">Amount refunded</label>
            <input id="refundAmount" class="text-input record-pay-amount" type="number" inputmode="decimal" min="0" step="0.01" />
            <p class="field-hint" id="refundAmountHint"></p>
            <p class="field-label">How was it given back?</p>
            <div class="pickup-pay-methods" role="radiogroup" aria-label="Refund method">
              <button type="button" class="pickup-pay-method" role="radio" aria-checked="false" data-refund-method="cash"><svg class="icon"><use href="#i-cash"></use></svg>Cash</button>
              <button type="button" class="pickup-pay-method" role="radio" aria-checked="false" data-refund-method="transfer"><svg class="icon"><use href="#i-receipt"></use></svg>Bank transfer</button>
            </div>
            <label class="field-label" for="refundReason">Reason</label>
            <textarea id="refundReason" class="text-input" rows="2" maxlength="300" placeholder="e.g. Logged for a screen — diagnosis found a board fault, client chose not to go ahead"></textarea>
            <label class="refund-close-option"><input type="checkbox" id="refundClose" /> <span id="refundCloseLabel"></span></label>
            <p class="field-hint" id="refundHint">Taken off the amount paid on the repair and its invoice, and withdrawn on the Account tab — cash from cash on hand, a bank transfer from the bank account. It isn't counted as an expense.</p>
            <p class="field-error" id="refundError" hidden></p>
          </div>
          <div class="modal-footer"><div class="form-actions">
            <button type="button" class="ghost-btn" data-refund-cancel>Cancel</button>
            <button type="button" class="primary-btn danger-btn" id="refundConfirm" disabled><svg class="icon"><use href="#i-check"></use></svg><span></span></button>
          </div></div>
        </div>`;
      document.body.appendChild(modal);
    }
    const paid = roundMoney(Number(ticket.amountPaid) || 0);
    $("refundSub").textContent = `${ticket.customerName || "Customer"} · ${ticket.device || "Device"} · #${ticket.id || ""}`;
    $("refundSums").innerHTML = `
      <div><span>Repair cost</span><strong>${esc(formatMoney(ticket.repairCost || 0))}</strong></div>
      <div class="is-due"><span>Paid so far</span><strong>${esc(formatMoney(paid))}</strong></div>
      <div><span>Refunded before</span><strong>${esc(formatMoney(ticket.refunded || 0))}</strong></div>`;
    const amountInput = $("refundAmount");
    const reasonInput = $("refundReason");
    const closeBox = $("refundClose");
    const confirmBtn = $("refundConfirm");
    const error = $("refundError");
    const full = kind === "full";
    $("refundTitle").textContent = full ? "Full refund" : "Partial refund";
    amountInput.value = full ? paid.toFixed(2) : "";
    amountInput.readOnly = full;
    reasonInput.value = "";
    error.hidden = true;
    // Closing is offered unless the repair is already closed out.
    const alreadyClosed = ticket.status === "Cancelled";
    closeBox.checked = !alreadyClosed && !FINAL_TICKET_STATUSES.has(ticket.status);
    closeBox.closest("label").hidden = alreadyClosed;
    let method = "";

    const enteredAmount = () => {
      const raw = String(amountInput.value || "").trim();
      if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) return null;
      const amount = roundMoney(Number(raw));
      if (full) return amount === paid ? amount : null;
      return amount > 0 && amount < paid ? amount : null;
    };
    const refresh = () => {
      const amount = enteredAmount();
      const kept = amount == null ? paid : roundMoney(paid - amount);
      $("refundAmountHint").textContent = amount == null
        ? `Enter the exact amount given back — less than the ${formatMoney(paid)} the client has paid (for all of it, choose Full refund).`
        : kept > 0 ? `The client keeps paying ${formatMoney(kept)} (e.g. a diagnostic fee).` : "Everything the client paid goes back.";
      $("refundCloseLabel").textContent = `Cancel the repair — the client isn't going ahead (its charge becomes ${formatMoney(kept)})`;
      confirmBtn.querySelector("span").textContent = amount == null ? "Log refund" : `Refund ${formatMoney(amount)}`;
      confirmBtn.disabled = !method || amount == null || !reasonInput.value.trim();
    };
    amountInput.oninput = refresh;
    reasonInput.oninput = refresh;

    const methods = modal.querySelectorAll("[data-refund-method]");
    // Default to how they paid, when that's recorded.
    const paidBy = REFUND_METHOD_LABELS[ticket.paymentMethod] ? ticket.paymentMethod : "";
    methods.forEach((btn) => {
      const select = () => {
        method = btn.dataset.refundMethod;
        methods.forEach((b) => {
          b.classList.toggle("active", b === btn);
          b.setAttribute("aria-checked", b === btn ? "true" : "false");
        });
        refresh();
      };
      btn.classList.remove("active");
      btn.setAttribute("aria-checked", "false");
      btn.onclick = select;
      if (btn.dataset.refundMethod === paidBy) select();
    });
    refresh();
    modal.hidden = false;
    if (full) reasonInput.focus();
    else amountInput.focus();
    return new Promise((resolve) => {
      const finish = (value) => {
        modal.hidden = true;
        document.removeEventListener("keydown", onKey, true);
        resolve(value);
      };
      const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); finish(null); } };
      document.addEventListener("keydown", onKey, true);
      modal.querySelectorAll("[data-refund-cancel]").forEach((b) => { b.onclick = () => finish(null); });
      confirmBtn.onclick = () => {
        const amount = enteredAmount();
        const reason = reasonInput.value.trim();
        if (method && amount != null && reason) {
          finish({ amount, method, reason, closeAs: !closeBox.closest("label").hidden && closeBox.checked ? "Cancelled" : "" });
        }
      };
    });
  }

  async function logTicketRefund() {
    const ticket = app.currentModalTicket;
    if (!ticket || !(Number(ticket.amountPaid) > 0)) return;
    const kind = await askRefundKind(ticket);
    if (!kind) return;
    const refund = await askRefund(ticket, kind);
    if (!refund) return;
    const btn = $("ticketModalRefund");
    if (btn) btn.disabled = true;
    try {
      const res = await api({ action: "refund", id: ticket.id, ...refund });
      if (!res.ok) throw new Error(res.error || "Save failed");
      mergeTicket(res.ticket);
      const updated = app.TICKETS.find((t) => t.id === ticket.id) || normalizeTicket(res.ticket);
      renderStatusChips();
      render();
      // A cancelled (or already handed-back) repair's charge changed too —
      // bring the invoice's lines in step, like an edit does.
      if (String(updated.repairCost) !== String(ticket.repairCost)) await syncLinkedInvoiceFromRepair(updated, ticket);
      if (app.currentModalTicket && app.currentModalTicket.id === ticket.id) openTicketModal(updated);
      const out = res.accountWithdrawal;
      if (out && !out.ok) {
        refreshAccountTab();
        toast(`Refund logged on the repair, but it couldn't be taken off the Account tab: ${out.error}. Add the withdrawal there by hand.`);
      } else {
        if (out) refreshAccountTab();
        toast(
          `${formatMoney(refund.amount)} refund logged${out ? ` and withdrawn from ${out.withdrawal.accountType === "cash" ? "cash on hand" : "the bank account"}` : ""}` +
            (refund.closeAs ? " — repair cancelled." : "."),
          { tone: "info", duration: 4000 }
        );
      }
    } catch (err) {
      if (btn) btn.disabled = false;
      toast(`Couldn't log the refund: ${err.message}. Nothing was changed — check your connection and try again.`);
    }
  }

  // ---- Reminder from a repair card ----------------------------------------------
  // The "Reminder" button under Assign technician on every card: a short form
  // with the title filled in, one-tap "when" choices, and the repair linked,
  // so it shows on the Reminders tab with a link back to this repair.
  const REMINDER_LABELS = [
    ["", "No label"], ["urgent", "Urgent"], ["customer_update", "Customer update"],
    ["parts", "Parts"], ["repair", "Repair"], ["pickup", "Pickup"],
  ];
  // Quick "when" choices, as local Date objects.
  function reminderWhenOptions() {
    const at = (days, hour) => {
      const d = new Date();
      d.setDate(d.getDate() + days);
      d.setHours(hour, 0, 0, 0);
      return d;
    };
    const inHours = (h) => { const d = new Date(Date.now() + h * 3600 * 1000); d.setSeconds(0, 0); return d; };
    return [
      { key: "2h", label: "In 2 hours", date: inHours(2) },
      { key: "tomorrow", label: "Tomorrow 9 AM", date: at(1, 9) },
      { key: "3d", label: "In 3 days", date: at(3, 9) },
      { key: "week", label: "Next week", date: at(7, 9) },
    ];
  }
  const localInputValue = (d) => {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const reminderWhenText = (d) => d.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

  function openRepairReminder(t) {
    let modal = $("repairReminderModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "repairReminderModal";
      modal.className = "modal-backdrop";
      modal.hidden = true;
      modal.innerHTML = `
        <div class="modal-panel pickup-pay-panel" role="dialog" aria-modal="true" aria-labelledby="repairReminderTitle">
          <div class="modal-header">
            <div><p class="modal-eyebrow">Reminder</p><h3 id="repairReminderTitle">Add a reminder</h3></div>
            <button type="button" class="modal-close" data-repair-reminder-cancel aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
          </div>
          <div class="modal-body">
            <p class="empty-sub" id="repairReminderSub"></p>
            <label class="field-label" for="repairReminderText">Remind me to</label>
            <input id="repairReminderText" class="text-input" type="text" maxlength="160" />
            <p class="field-label">When</p>
            <div class="repair-reminder-when" id="repairReminderWhen" role="radiogroup" aria-label="When"></div>
            <input id="repairReminderDue" class="text-input" type="datetime-local" aria-label="Date and time" />
            <div class="form-grid repair-reminder-grid">
              <div class="form-field">
                <label class="field-label" for="repairReminderLabel">Label</label>
                <select id="repairReminderLabel" class="text-input select-input">${REMINDER_LABELS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>
              </div>
              <div class="form-field">
                <label class="field-label" for="repairReminderAssignee">Assign to</label>
                <select id="repairReminderAssignee" class="text-input select-input"></select>
              </div>
            </div>
            <label class="field-label" for="repairReminderNotes">Notes <span class="field-optional">(optional)</span></label>
            <textarea id="repairReminderNotes" class="text-input" rows="2" maxlength="500"></textarea>
            <p class="field-error" id="repairReminderError" hidden></p>
          </div>
          <div class="modal-footer"><div class="form-actions">
            <button type="button" class="ghost-btn" data-repair-reminder-cancel>Cancel</button>
            <button type="button" class="primary-btn" id="repairReminderSave"><svg class="icon"><use href="#i-check"></use></svg><span>Save reminder</span></button>
          </div></div>
        </div>`;
      document.body.appendChild(modal);
    }
    const firstName = (t.customerName || "").trim().split(/\s+/)[0] || "the client";
    $("repairReminderSub").textContent = `${t.customerName || "Customer"} · ${t.device || "Device"} · #${t.id}`;
    const text = $("repairReminderText");
    text.value = `Follow up with ${firstName} — ${t.device || "repair"}`;
    const due = $("repairReminderDue");
    const options = reminderWhenOptions();
    const when = $("repairReminderWhen");
    when.innerHTML = options.map((o) => `<button type="button" class="repair-reminder-chip" role="radio" aria-checked="false" data-when="${o.key}">${esc(o.label)}</button>`).join("");
    const pick = (key) => {
      when.querySelectorAll("[data-when]").forEach((b) => {
        const on = b.dataset.when === key;
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", on ? "true" : "false");
      });
      const option = options.find((o) => o.key === key);
      if (option) due.value = localInputValue(option.date);
    };
    when.onclick = (e) => { const b = e.target.closest("[data-when]"); if (b) pick(b.dataset.when); };
    // Typing a date yourself un-selects the quick choices.
    due.oninput = () => when.querySelectorAll("[data-when]").forEach((b) => { b.classList.remove("active"); b.setAttribute("aria-checked", "false"); });
    pick("tomorrow");
    $("repairReminderLabel").value = PARTS_STATUSES.has(t.status) ? "parts" : t.status === "Repaired" ? "pickup" : "customer_update";
    const assignee = $("repairReminderAssignee");
    const names = app.TECHNICIANS.map((x) => x.name);
    if (t.technician && !names.includes(t.technician)) names.push(t.technician);
    assignee.innerHTML = `<option value="">Unassigned</option>` + names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
    assignee.value = t.technician || "";
    $("repairReminderNotes").value = "";
    const error = $("repairReminderError");
    error.hidden = true;
    modal.hidden = false;
    text.focus();
    text.select();

    const close = () => {
      modal.hidden = true;
      document.removeEventListener("keydown", onKey, true);
    };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.addEventListener("keydown", onKey, true);
    modal.querySelectorAll("[data-repair-reminder-cancel]").forEach((b) => { b.onclick = close; });
    const saveBtn = $("repairReminderSave");
    saveBtn.disabled = false;
    saveBtn.onclick = async () => {
      const title = text.value.trim();
      const dueDate = due.value ? new Date(due.value) : null;
      const fail = (msg) => { error.textContent = msg; error.hidden = false; };
      if (!title) return fail("Say what the reminder is for.");
      if (dueDate && isNaN(dueDate)) return fail("That date and time isn't valid.");
      saveBtn.disabled = true;
      try {
        const res = await api({
          action: "addReminder",
          title,
          notes: $("repairReminderNotes").value.trim(),
          dueAt: dueDate ? dueDate.toISOString() : null,
          priority: $("repairReminderLabel").value,
          assignee: assignee.value,
          ticketId: t.id,
          ticketLabel: `${t.customerName || "Unknown customer"} — ${t.device || "Device"}`,
        });
        if (!res.ok) throw new Error(res.error || "Save failed");
        close();
        if (typeof window.RPC_REFRESH_REMINDERS === "function") window.RPC_REFRESH_REMINDERS();
        toast(`Reminder set${dueDate ? ` for ${reminderWhenText(dueDate)}` : ""} — it's on the Reminders tab.`, { tone: "info", duration: 4000 });
      } catch (err) {
        saveBtn.disabled = false;
        fail("Couldn't save the reminder: " + err.message);
      }
    };
  }

  return {
    accountDepositPlace, confirmPickupPayment, logTicketRefund, openRepairReminder,
    paymentActionsHtml, recordTicketPayment, refreshAccountTab, refundButtonHtml,
    reportAccountDeposits, ticketBalance,
  };
};

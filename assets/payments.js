/* ============================================================
   Payments: every payment on a repair or invoice, with its date
   ------------------------------------------------------------
   One window, opened from a repair's Payment section and from the Invoices
   tab: the payments so far, and a form to record one or correct one. The
   server (lib/payments.js) keeps the repair's Amount paid, the invoice's
   Payment Made and the Accounting tab in step.

   window.RPC_PAYMENTS_HOST (assets/intake-money.js) sends the requests and
   takes in what changed. Exposes window.RPC_PAYMENTS.
   ============================================================ */
(() => {
  const $ = (id) => document.getElementById(id);
  const host = () => window.RPC_PAYMENTS_HOST;
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
  const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const money = (n) => `${n < 0 ? "-" : ""}TT$${Math.abs(round(n)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Port_of_Spain" });
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = (ymd) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
    return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "Date not recorded";
  };
  const METHODS = { cash: "Cash", transfer: "Bank transfer", card: "Card" };

  let open = null; // { scope, title, sub, total, payments, paid, editing, requestId, onChange }

  /** The dated list, also shown in the repair's details and the invoice editor. */
  function listHtml(payments, { actions = false } = {}) {
    if (!payments.length) return `<p class="ops-empty">No payments recorded yet.</p>`;
    return `<ul class="pay-log" aria-label="Payments received">${payments.map((p) => {
      const refund = p.kind === "refund";
      const how = METHODS[p.method] || (refund ? "" : "Method not recorded");
      const shared = p.total != null && Math.abs(p.total - p.amount) > 0.004 ? `Part of a ${money(p.total)} payment` : "";
      const sub = [refund ? ["Refund", how].filter(Boolean).join(" · ") : how, shared, p.note].filter(Boolean).join(" · ");
      return `<li class="pay-log-row${refund ? " is-refund" : ""}">
        <span class="pay-log-main"><strong>${esc(day(p.paidOn))}</strong><small>${esc(sub)}</small></span>
        <strong class="pay-log-amount">${esc(money(p.amount))}</strong>
        ${actions && !refund ? `<span class="pay-log-actions">
          <button type="button" class="ghost-btn icon-btn" data-pay-edit="${esc(p.id)}" aria-label="Edit the ${esc(money(p.amount))} payment, ${esc(day(p.paidOn))}"><svg class="icon"><use href="#i-pencil"></use></svg></button>
          <button type="button" class="ghost-btn icon-btn pay-log-delete" data-pay-delete="${esc(p.id)}" aria-label="Remove the ${esc(money(p.amount))} payment, ${esc(day(p.paidOn))}"><svg class="icon"><use href="#i-trash"></use></svg></button>
        </span>` : ""}
      </li>`;
    }).join("")}</ul>`;
  }

  function ensureModal() {
    let modal = $("paymentsModal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "paymentsModal";
    modal.className = "modal-backdrop";
    modal.hidden = true;
    modal.innerHTML = `
      <div class="modal-panel pickup-pay-panel" role="dialog" aria-modal="true" aria-labelledby="paymentsTitle">
        <div class="modal-header">
          <div><p class="modal-eyebrow" id="paymentsSub"></p><h3 id="paymentsTitle">Payments</h3></div>
          <button type="button" class="modal-close" data-pay-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
        </div>
        <div class="modal-body">
          <div class="pickup-pay-sums" id="paymentsSums"></div>
          <div id="paymentsList"></div>
          <form id="paymentsForm" class="pay-form" autocomplete="off" novalidate>
            <h4 id="paymentsFormTitle"></h4>
            <div class="pay-form-grid">
              <div><label class="field-label" for="payAmount">Amount (TTD)</label>
                <input id="payAmount" class="text-input record-pay-amount" type="number" inputmode="decimal" min="0" step="0.01" /></div>
              <div><label class="field-label" for="payDate">Date paid</label>
                <input id="payDate" class="text-input" type="date" /></div>
            </div>
            <p class="field-hint" id="payAmountHint"></p>
            <p class="field-label" id="payMethodLabel">How did they pay?</p>
            <div class="pickup-pay-methods" role="radiogroup" aria-labelledby="payMethodLabel">
              <button type="button" class="pickup-pay-method" role="radio" data-log-method="cash"><svg class="icon"><use href="#i-cash"></use></svg>Cash</button>
              <button type="button" class="pickup-pay-method" role="radio" data-log-method="transfer"><svg class="icon"><use href="#i-receipt"></use></svg>Bank transfer</button>
            </div>
            <label class="field-label" for="payNote">Note <span class="field-optional">(optional, not printed on the invoice)</span></label>
            <input id="payNote" class="text-input" maxlength="300" placeholder="e.g. transfer reference" />
            <label class="refund-close-option" id="payAccountingRow"><input type="checkbox" id="payAccounting" />
              <span>Add to the Accounting tab<small>Cash goes to cash on hand, a transfer to the bank. Untick it if this money is already there.</small></span></label>
            <p class="field-error" id="payError" role="alert" hidden></p>
          </form>
        </div>
        <div class="modal-footer"><div class="form-actions">
          <button type="button" class="ghost-btn" id="payCancelEdit">Cancel</button>
          <button type="submit" form="paymentsForm" class="primary-btn" id="paySubmit"><svg class="icon"><use href="#i-check"></use></svg><span></span></button>
        </div></div>
      </div>`;
    document.body.appendChild(modal);
    modal.addEventListener("click", (e) => {
      if (!open || open.busy) return;
      if (e.target === modal || e.target.closest("[data-pay-close]")) return close();
      const method = e.target.closest("[data-log-method]");
      if (method) { setMethod(method.dataset.logMethod); refresh(); return; }
      const edit = e.target.closest("[data-pay-edit]");
      if (edit) return startForm(open.payments.find((p) => p.id === edit.dataset.payEdit));
      const del = e.target.closest("[data-pay-delete]");
      if (del) return remove(open.payments.find((p) => p.id === del.dataset.payDelete));
    });
    $("payCancelEdit").addEventListener("click", () => (open?.editing ? startForm() : close()));
    $("payAmount").addEventListener("input", refresh);
    $("payDate").addEventListener("input", refresh);
    $("paymentsForm").addEventListener("submit", (e) => { e.preventDefault(); save(); });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || modal.hidden) return;
      e.stopImmediatePropagation(); // only this window, not the one under it
      if (!open?.busy) close();
    }, true);
    return modal;
  }

  const balance = () => round((open.total || 0) - open.paid);

  function setMethod(method) {
    open.method = method;
    document.querySelectorAll("#paymentsModal [data-log-method]").forEach((b) => {
      b.classList.toggle("active", b.dataset.logMethod === method);
      b.setAttribute("aria-checked", String(b.dataset.logMethod === method));
    });
  }

  function amountEntered() {
    const raw = $("payAmount").value.trim();
    return /^\d+(\.\d{1,2})?$/.test(raw) && Number(raw) > 0 ? round(raw) : null;
  }

  function render() {
    $("paymentsSub").textContent = open.sub;
    $("paymentsSums").innerHTML = `
      <div><span>${esc(open.totalLabel)}</span><strong>${esc(money(open.total))}</strong></div>
      <div><span>Paid so far</span><strong>${esc(money(open.paid))}</strong></div>
      <div class="is-due"><span>Balance due</span><strong>${esc(money(balance()))}</strong></div>`;
    $("paymentsList").innerHTML = open.loading ? `<p class="ops-empty">Loading payments…</p>` : listHtml(open.payments, { actions: true });
  }

  // The form records a new payment, or corrects `payment`.
  function startForm(payment = null) {
    open.editing = payment;
    // Kept across retries of the same payment, so it can't be recorded twice.
    open.requestId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const due = Math.max(0, balance());
    $("paymentsFormTitle").textContent = payment ? "Edit payment" : "Record a payment";
    $("payAmount").value = payment ? (payment.total ?? payment.amount).toFixed(2) : due ? due.toFixed(2) : "";
    $("payDate").max = today();
    $("payDate").value = payment ? payment.paidOn : today();
    $("payNote").value = payment?.note || "";
    $("payAccounting").checked = true;
    $("payAccountingRow").hidden = !!payment;
    $("payCancelEdit").textContent = payment ? "Cancel edit" : "Close";
    $("payError").hidden = true;
    setMethod(payment ? payment.method : "");
    refresh();
    if (payment) { $("paymentsForm").scrollIntoView({ block: "nearest" }); $("payAmount").focus(); }
  }

  function refresh() {
    const amount = amountEntered();
    const wasPaid = open.editing ? (open.editing.total ?? open.editing.amount) : 0;
    const left = round(balance() + wasPaid - (amount || 0));
    $("payAmountHint").textContent = amount == null ? "Enter the amount this client paid on this date."
      : open.editing?.total != null && open.editing.total !== open.editing.amount ? "This payment also covers other repairs on the invoice."
      : left > 0 ? `${money(left)} will still be owed after this.`
      : left < 0 ? `This is ${money(-left)} more than what's owed.` : "This pays the balance in full.";
    $("paySubmit").querySelector("span").textContent = open.editing ? "Save changes" : amount == null ? "Record payment" : `Record ${money(amount)}`;
    $("paySubmit").disabled = open.busy || open.loading || amount == null || (!open.editing && (!open.method || !$("payDate").value));
  }

  function fail(message) {
    $("payError").textContent = message;
    $("payError").hidden = false;
    $("payError").scrollIntoView({ block: "nearest" });
  }

  // Takes in the server's answer, for the window and whatever opened it.
  function apply(res) {
    open.payments = res.payments;
    if (open.scope.invoiceId) {
      open.total = Number(res.invoice.total) || 0;
      open.paid = Number(res.invoice.paymentMade) || 0;
    } else {
      const ticket = res.tickets.find((t) => t.id === open.scope.ticketId);
      open.total = Number(ticket?.repairCost) || 0;
      open.paid = Number(ticket?.amountPaid) || 0;
    }
  }

  async function send(action, body) {
    const current = open;
    current.busy = true;
    $("payError").hidden = true;
    refresh();
    try {
      const res = await host().request({ action, ...current.scope, ...body });
      host().applied(res);
      current.onChange?.(res);
      if (open === current) { apply(res); current.busy = false; render(); startForm(); }
      return res;
    } catch (err) {
      if (open === current) { current.busy = false; refresh(); }
      throw err;
    }
  }

  async function save() {
    const amount = amountEntered();
    if (!open || open.busy || amount == null) return;
    if ($("payDate").value > today()) return fail("The payment date can't be in the future.");
    const { editing, method } = open;
    const body = { amount: amount.toFixed(2), method, paidOn: $("payDate").value, note: $("payNote").value.trim() };
    try {
      if (editing) {
        const res = await send("updatePayment", { ...body, id: editing.id });
        host().toast(`Payment updated.${res.accountNotice ? " " + res.accountNotice : ""}`, { tone: "info", duration: res.accountNotice ? 8000 : 3500 });
        return;
      }
      const res = await send("recordPayment", { ...body, addToAccounting: $("payAccounting").checked, requestId: open.requestId });
      const deposit = res.accountDeposit;
      if (deposit && !deposit.ok) {
        host().toast(`Payment recorded, but it couldn't be added to the Accounting tab: ${deposit.error}. Add the deposit there by hand.`, { duration: 9000 });
      } else {
        host().toast(`${money(amount)} recorded for ${day(body.paidOn)}${deposit ? ` and added to ${deposit.deposit.accountType === "cash" ? "cash on hand" : "the bank account"}` : ""}.`, { tone: "info", duration: 4000 });
      }
    } catch (err) {
      if (open) fail(`Couldn't save the payment: ${err.message}. Check the connection and try again — it won't be recorded twice.`);
    }
  }

  async function remove(payment) {
    if (!payment) return;
    const amount = money(payment.total ?? payment.amount);
    if (!window.confirm(`Remove the ${amount} payment (${day(payment.paidOn)})?\n\nUse this for a payment entered by mistake. ${payment.inAccounting ? "Its entry on the Accounting tab is removed too. " : ""}If the client got money back, use Refund on the repair instead.`)) return;
    try {
      const res = await send("deletePayment", { id: payment.id });
      host().toast(`${amount} payment removed.${res.accountNotice ? " " + res.accountNotice : ""}`, { tone: "info", duration: res.accountNotice ? 8000 : 3500 });
    } catch (err) {
      if (open) fail(`Couldn't remove the payment: ${err.message}`);
    }
  }

  function close() {
    $("paymentsModal").hidden = true;
    const back = open?.returnTo;
    open = null;
    if (back?.isConnected) back.focus();
  }

  /**
   * scope: { ticketId } or { invoiceId }. total and paid are what's on screen
   * already, shown while the payments load. onChange(res) runs after a change.
   */
  async function openPayments(scope, { sub = "", total = 0, paid = 0, onChange } = {}) {
    const modal = ensureModal();
    document.body.appendChild(modal); // on top of whatever opened it
    const current = open = {
      scope, sub, total: round(total), paid: round(paid), totalLabel: scope.invoiceId ? "Invoice total" : "Repair cost",
      payments: [], method: "", editing: null, loading: true, busy: false, onChange, returnTo: document.activeElement,
    };
    render();
    startForm();
    modal.hidden = false;
    modal.querySelector(".modal-body").scrollTop = 0;
    $("payAmount").focus();
    $("payAmount").select();
    try {
      const res = await host().request({ action: "listPayments", ...scope });
      if (open !== current) return;
      const typed = $("payAmount").value !== (balance() > 0 ? balance().toFixed(2) : "");
      current.loading = false;
      apply(res);
      render();
      // Someone else may have recorded a payment since the screen loaded.
      if (!typed) $("payAmount").value = balance() > 0 ? balance().toFixed(2) : "";
      refresh();
    } catch (err) {
      if (open !== current) return;
      $("paymentsList").innerHTML = "";
      fail(`Couldn't load the payments: ${err.message}. Close this and try again.`);
    }
  }

  window.RPC_PAYMENTS = {
    open: openPayments, listHtml, day,
    isOpen: () => !!$("paymentsModal") && !$("paymentsModal").hidden,
  };
})();

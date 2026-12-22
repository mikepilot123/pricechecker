// Invoices tab, and repairs made from or suggested for an invoice
// Part of assets/intake.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_INTAKE_PARTS ||= {}).invoices = (app) => {
  const {
    $, INVOICE_URL, NO_FIX_COLLECTED, api, closeTicketModal, esc, findPriceModel, getCfg,
    isConfigured, loadCustomers, loadTickets, mergeTicket, normalizeModelName, priceNumber,
    priceSuggestionFor, render, renderStatusChips, toast,
  } = app;

  // ---- Invoices ----------------------------------------------------------------
  // assets/invoice.js builds the PDF and the editor; it talks to the API
  // through this so the URL and PIN stay in one place.
  window.RPC_INVOICE_REQUEST = async (body) => {
    const res = await fetch(INVOICE_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(Object.assign({ pin: getCfg().pin }, body)),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Invoice request failed");
    return data;
  };

  // How each check-in issue reads as an invoice line ("Pixel 7 Pro Screen
  // Replacement", "Nintendo Switch Diagnostic"), as on the shop's Zoho invoices.
  // Keep in sync with lib/repair-labels.js (Account tab deposits use it too).
  const ISSUE_INVOICE_LABEL = {
    "Screen Cracked / Broken": "Screen Replacement",
    "Battery Issue": "Battery Replacement",
    "Charging Port": "Charging Port Replacement",
    "Won't Power On": "Power Issue Repair",
    "Water Damage": "Water Damage Repair",
    "Camera Issue": "Camera Repair",
    "Speaker / Mic Issue": "Speaker / Mic Repair",
    "Back Glass Cracked": "Back Glass Replacement",
    "Software Issue": "Software Repair",
    "Diagnostic Needed": "Diagnostic",
  };

  // Price-sheet types that already name the work ("Screen replacement",
  // "OLED Screen", "Ear speaker cleaning") are used as-is, title-cased; bare
  // part names ("Battery", "Charging Port") get the issue's wording instead.
  function invoiceLineName(line) {
    const type = String(line.type || "").trim();
    if (!/replace|repair|clean|screen|glass/i.test(type)) return ISSUE_INVOICE_LABEL[line.issue] || type;
    return type.split(/\s+/).map((word) => (
      /^(OLED|LCD|OEM)$/i.test(word) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
    )).join(" ");
  }

  function splitIssues(issuesStr) {
    return String(issuesStr || "").split(",").map((s) => s.trim()).filter(Boolean);
  }

  // Invoice lines for one logged device. When the repair cost is exactly the
  // price-list total, each priced repair gets its own line with its own rate;
  // otherwise the device is one line at the cost staff entered.
  function invoiceItemsForDevice(dev) {
    const cost = Number(String(dev.repairCost || "").replace(/[^0-9.]/g, "")) || 0;
    const issues = splitIssues(dev.issues);
    const suggestion = priceSuggestionFor(dev.device, issues, dev.priceChoices || {});
    // The repair's notes are for the shop only: they never go on the customer's invoice.
    if (suggestion && Math.abs(suggestion.total - cost) < 0.005) {
      return suggestion.lines.map((line) => ({
        description: `${dev.device} ${invoiceLineName(line)}`,
        detail: "",
        qty: 1,
        rate: line.value,
      }));
    }
    const labels = issues.map((issue) => issue.startsWith("Other:") ? issue.slice(6).trim() : (ISSUE_INVOICE_LABEL[issue] || issue));
    const description = labels.length && labels.length <= 2
      ? `${dev.device} ${labels.join(" & ")}`
      : `${dev.device} Repair`;
    const extra = labels.length > 2 ? labels.join(", ") : "";
    return [{ description, detail: extra, qty: 1, rate: cost }];
  }

  function repairInvoiceLineSyncNeeded(before, after) {
    if (!before || !after) return false;
    const beforeCost = priceNumber(before.repairCost);
    const afterCost = priceNumber(after.repairCost);
    return String(before.device || "").trim() !== String(after.device || "").trim()
      || String(before.issues || "").trim() !== String(after.issues || "").trim()
      || beforeCost !== afterCost;
  }

  function repairInvoicePaymentSyncNeeded(before, after) {
    if (!before || !after) return false;
    return priceNumber(before.amountPaid) !== priceNumber(after.amountPaid);
  }

  function repairInvoiceSyncNeeded(before, after) {
    return repairInvoiceLineSyncNeeded(before, after) || repairInvoicePaymentSyncNeeded(before, after);
  }

  function preferredInvoiceResendChannel(ticket, invoice) {
    const notes = String(ticket?.notes || "");
    if (/invoice requested by whatsapp/i.test(notes) && (invoice?.billTo?.phone || ticket?.phone)) return "whatsapp";
    if (/invoice requested by email/i.test(notes) && invoice?.billTo?.email) return "email";
    if (Array.isArray(invoice?.emails) && invoice.emails.length && invoice?.billTo?.email) return "email";
    if (invoice?.billTo?.email) return "email";
    if (invoice?.billTo?.phone || ticket?.phone) return "whatsapp";
    return "";
  }

  async function offerUpdatedInvoiceResend(invoice, ticket) {
    if (!invoice) return;
    const channel = preferredInvoiceResendChannel(ticket, invoice);
    if (!channel) {
      toast(`Invoice ${invoice.number} was updated, but there is no email address or WhatsApp number to resend it to.`, { tone: "info", duration: 5000 });
      return;
    }

    if (channel === "email") {
      const email = invoice.billTo?.email || "";
      const yes = window.confirm(
        `Invoice ${invoice.number} was updated to match this repair.\n\nResend the updated invoice to ${email} now?`
      );
      if (!yes) return;
      try {
        if (!window.RPC_EMAIL?.sendDefault) throw new Error("Email sending is not ready");
        const sent = await window.RPC_EMAIL.sendDefault(invoice);
        toast(`Updated invoice ${invoice.number} emailed to ${email}.`, { tone: "info", duration: 4000 });
        return sent;
      } catch (err) {
        toast(`The invoice was updated, but couldn't be resent automatically: ${err.message || err}`, { duration: 8000 });
        if (window.RPC_EMAIL?.openCompose) window.RPC_EMAIL.openCompose(invoice);
        return;
      }
    }

    const phone = invoice.billTo?.phone || ticket?.phone || "";
    const yes = window.confirm(
      `Invoice ${invoice.number} was updated to match this repair.\n\nOpen WhatsApp to resend the updated invoice to ${phone}?`
    );
    if (!yes) return;
    try {
      const data = await window.RPC_INVOICE_REQUEST({ action: "send", id: invoice.id, delivery: "whatsapp" });
      if (!data.ok) throw new Error(data.error || "Couldn't prepare WhatsApp");
      if (!data.whatsappUrl) throw new Error("No WhatsApp number is available");
      window.open(data.whatsappUrl, "_blank", "noopener");
    } catch (err) {
      toast(`The invoice was updated, but WhatsApp couldn't be opened: ${err.message || err}`, { duration: 8000 });
    }
  }

  const roundMoney = (n) => Math.round(n * 100) / 100;

  // What an invoice's Payment Made should be: the total its linked repairs
  // have been paid — the same figure the server rebuilds on every Amount
  // paid edit (syncInvoicePaymentForTicket in lib/invoices.js). null when a
  // linked repair isn't loaded here, so a partial list never overwrites it.
  function invoicePaymentFromTickets(invoice) {
    const helper = window.RPC_REPAIR_INVOICE_SYNC;
    const ids = invoice?.ticketIds || [];
    if (!helper || !ids.length) return null;
    const tickets = ids.map((id) => app.TICKETS.find((t) => t.id === id));
    if (tickets.some((t) => !t)) return null;
    return helper.linkedTicketPaymentTotal(tickets);
  }

  // priceChoices: the price-list option staff picked per issue (OLED vs
  // Incell screen, …), so the invoice lines name the part actually used.
  async function syncLinkedInvoiceFromRepair(updatedTicket, previousTicket, priceChoices = {}) {
    if (!repairInvoiceSyncNeeded(previousTicket, updatedTicket)) return { updated: false };
    const helper = window.RPC_REPAIR_INVOICE_SYNC;
    if (!helper || typeof window.RPC_INVOICE_REQUEST !== "function") return { updated: false };

    try {
      const linked = await window.RPC_INVOICE_REQUEST({ action: "forTicket", ticketId: updatedTicket.id });
      if (!linked.ok || !linked.invoice) return { updated: false };

      const lineChanged = repairInvoiceLineSyncNeeded(previousTicket, updatedTicket);
      const paymentChanged = repairInvoicePaymentSyncNeeded(previousTicket, updatedTicket);
      let nextItems = linked.invoice.items;

      if (lineChanged) {
        const knownDevices = [
          ...(Array.isArray(window.RPC_PRICE_MODELS) ? window.RPC_PRICE_MODELS.map((m) => m.name) : []),
          ...app.TICKETS.map((ticket) => ticket.device),
          previousTicket?.device,
          updatedTicket.device,
        ].filter(Boolean);
        const replacementItems = invoiceItemsForDevice({
          device: updatedTicket.device,
          issues: updatedTicket.issues,
          notes: "",
          repairCost: updatedTicket.repairCost,
          amountPaid: updatedTicket.amountPaid,
          priceChoices,
        });
        const result = helper.replaceRepairItems({
          items: linked.invoice.items,
          targetDevices: [previousTicket?.device, updatedTicket.device],
          knownDevices,
          replacementItems,
        });
        if (!result.changed && !paymentChanged) {
          toast(`Repair saved, but invoice ${linked.invoice.number} has a custom line that wasn't changed automatically.`, { tone: "info", duration: 5000 });
          return { updated: false, invoice: linked.invoice };
        }
        if (result.changed) nextItems = result.items;
      }

      const invoiceChanges = { items: nextItems };
      if (paymentChanged) {
        const linkedIds = (Array.isArray(linked.invoice.ticketIds) && linked.invoice.ticketIds.length)
          ? linked.invoice.ticketIds
          : [updatedTicket.id];
        const linkedTickets = linkedIds.map((id) => {
          if (id === updatedTicket.id) return updatedTicket;
          return app.TICKETS.find((ticket) => ticket.id === id) || null;
        }).filter(Boolean);
        // Only calculate locally when every linked repair is loaded. The intake
        // API already reconciles payment server-side, so a partial browser list
        // must never overwrite that authoritative total.
        if (linkedTickets.length === linkedIds.length) {
          invoiceChanges.paymentMade = helper.linkedTicketPaymentTotal(linkedTickets);
        }
      }

      const saved = await window.RPC_INVOICE_REQUEST({
        action: "update",
        id: linked.invoice.id,
        invoice: invoiceChanges,
      });
      if (!saved.ok || !saved.invoice) throw new Error(saved.error || "Invoice update failed");

      toast(`Invoice ${saved.invoice.number} updated to match the repair.`, { tone: "info", duration: 3500 });
      window.dispatchEvent(new Event("rpc-enter-invoices"));
      await offerUpdatedInvoiceResend(saved.invoice, updatedTicket);
      return { updated: true, invoice: saved.invoice };
    } catch (err) {
      toast(`Repair saved, but its linked invoice couldn't be updated: ${err.message || err}`, { duration: 8000 });
      return { updated: false, error: err };
    }
  }

  // One invoice per client: the devices logged together go on one invoice,
  // and the server adds them to the client's existing one instead of starting
  // another — an invoice made before they were logged, or the one covering
  // their other active repairs (lib/invoices.js checkinInvoice). invoiceId:
  // "" = that automatic choice, "new" = always a new invoice, or an id.
  async function createCheckinInvoice({ tickets, devices, customerName, phone, email, send, invoiceId = "" }) {
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const data = await window.RPC_INVOICE_REQUEST({
      action: "checkin",
      invoiceId,
      ticketIds: tickets.map((t) => t.id),
      devices: devices.map((d, i) => ({
        ticketId: tickets[i]?.id || "",
        device: d.device,
        items: invoiceItemsForDevice(d),
        amountPaid: d.amountPaid,
      })),
      billTo: { name: customerName, phone, email },
      invoiceDate: ymd,
      useDefaultNotes: true,
      send: send || "",
    });
    // Joining an invoice that already had a payment (a deposit taken when it
    // was made) passes that payment on to the repairs, so the next Amount
    // paid edit — which rebuilds the invoice from its repairs — keeps it.
    if (data.merged && data.invoice) {
      try {
        await window.RPC_SYNC_REPAIRS_FROM_INVOICE(data.invoice);
      } catch (err) {
        toast(`Repairs added to invoice ${data.invoice.number}, but their amounts couldn't be matched to it: ${err.message || err}`, { duration: 8000 });
      }
    }
    return data;
  }

  // "Added to invoice INV-000123 (already open for the Pixel 6)."
  function mergedInvoiceMessage(data) {
    const merged = data?.merged;
    if (!merged || !data.invoice) return "";
    const why = merged.reason === "active"
      ? "the client's invoice for their other active repair"
      : "the invoice made for the client before this check-in";
    const billed = merged.alreadyBilled?.length
      ? ` ${merged.alreadyBilled.join(", ")} was already on it, so its lines were kept.`
      : "";
    return `Added to ${why}, ${data.invoice.number} — no second invoice was created.${billed}`;
  }

  // Payment step of a new check-in: which invoice the devices will go on.
  // Shows the client's existing invoice (pre-selected) when there is one,
  // with "Create a new invoice" as the alternative.
  let checkinInvoiceLookup = 0;
  async function refreshCheckinInvoiceField() {
    const field = $("checkinInvoiceField");
    const select = $("fCheckinInvoice");
    if (!field || !select) return;
    const lookup = ++checkinInvoiceLookup;
    const billTo = { name: $("fName").value.trim(), phone: $("fPhone").value.trim() };
    if (app.editingId || typeof window.RPC_INVOICE_REQUEST !== "function" || (!billTo.name && !billTo.phone)) {
      field.hidden = true;
      select.innerHTML = "";
      return;
    }
    const devices = [...app.formDevices.map((d) => d.device), $("fDevice").value.trim()].filter(Boolean).map((device) => ({ device }));
    let found = null;
    try {
      found = await window.RPC_INVOICE_REQUEST({ action: "checkinCandidate", billTo, devices });
    } catch (_) {
      found = null;
    }
    if (lookup !== checkinInvoiceLookup) return;
    const invoice = found?.invoice;
    if (!invoice) {
      field.hidden = true;
      select.innerHTML = "";
      return;
    }
    const balance = formatMoney(Number(invoice.balanceDue) || 0);
    const why = found.reason === "active" ? "covers their other active repair" : "made before this check-in, not linked to a repair yet";
    select.innerHTML = `<option value="${esc(invoice.id)}">Add to ${esc(invoice.number)} (balance ${esc(balance)})</option>`
      + `<option value="new">Create a new invoice</option>`;
    $("checkinInvoiceHint").textContent = `${invoice.number} ${why}. Adding this check-in to it keeps the client on one invoice.`;
    field.hidden = false;
  }

  // ---- Repairs from a new invoice -------------------------------------------
  // An invoice made on the Invoices tab can log its devices as repairs. Each
  // line is read as "<model> <repair>": the model is the longest price-list
  // name the line starts with, the repair maps back to a check-in issue.
  // Lines for the same device become one repair with all their issues.
  const INVOICE_ISSUE_PATTERNS = [
    [/back glass/i, "Back Glass Cracked"],
    [/screen|display|lcd|front glass/i, "Screen Cracked / Broken"],
    [/battery/i, "Battery Issue"],
    [/charging|charge port/i, "Charging Port"],
    [/water/i, "Water Damage"],
    [/speaker|mic\b|microphone/i, "Speaker / Mic Issue"],
    [/camera/i, "Camera Issue"],
    [/software|restore|unlock|update/i, "Software Issue"],
    [/diagnos/i, "Diagnostic Needed"],
    [/power/i, "Won't Power On"],
  ];

  // Words that start the repair part of a line when the device isn't a known
  // model: parts ("keyboard", "hinge"…) and generic repair words.
  const REPAIR_SPLIT_PATTERN = /\b(keyboard|hinge|motherboard|logic board|trackpad|touchpad|fan|ssd|hard drive|hdd|ram|memory|button|housing|frame|lens|joy-?cons?|thumb ?stick|port|replacement|replace|repair|fix|cleaning|service|upgrade|install)/i;

  // knownDevices: this client's own repair devices, matched like price-list
  // models (so "HP Stream Keyboard Replacement" finds their "HP Stream").
  function repairFromInvoiceLine(description, knownDevices = []) {
    const text = String(description || "").trim();
    if (!text) return null;
    const key = normalizeModelName(text);
    const models = [
      ...(Array.isArray(window.RPC_PRICE_MODELS) ? window.RPC_PRICE_MODELS : []),
      ...knownDevices.filter(Boolean).map((name) => ({ name })),
    ];
    let model = null;
    for (const m of models) {
      const name = normalizeModelName(m.name);
      if (name && key.startsWith(name) && (!model || name.length > normalizeModelName(model.name).length)) model = m;
    }
    let device;
    let rest;
    if (model) {
      // Walk the original text until its letters/digits cover the model name.
      const target = normalizeModelName(model.name).length;
      let seen = 0;
      let cut = 0;
      while (cut < text.length && seen < target) {
        if (/[a-z0-9]/i.test(text[cut])) seen++;
        cut++;
      }
      device = model.name;
      rest = text.slice(cut).trim();
    } else {
      // Unknown model: split at the first repair or part word, if any.
      const hit = [...INVOICE_ISSUE_PATTERNS.map(([re]) => re), REPAIR_SPLIT_PATTERN]
        .map((re) => re.exec(text))
        .filter(Boolean)
        .sort((a, b) => a.index - b.index)[0];
      device = hit && hit.index > 0 ? text.slice(0, hit.index).trim() : text;
      rest = hit && hit.index > 0 ? text.slice(hit.index).trim() : "";
    }
    const match = INVOICE_ISSUE_PATTERNS.find(([re]) => re.test(rest));
    const issue = match ? match[1] : (rest ? `Other: ${rest}` : "Other: " + text);
    return { device: device || text, issue };
  }

  // Lines that are charges rather than repairs: fees, delivery/courier,
  // labour, deposits, and accessories sold alongside (protector, charger…).
  // They don't become repairs — their amount is added to the repair on the
  // line above (or the invoice's first repair).
  const CHARGE_LINE_PATTERN = /\b(fee|fees|charge|charges|courier|delivery|pick\s*-?\s*up|drop\s*-?\s*off|shipping|transport|call[\s-]?out|travel|labou?r|deposit|tax|vat|discount|protector|tempered glass|charger|adapter|cable|power bank|earphones?|headphones?)\b/i;

  function isChargeLine(description) {
    return CHARGE_LINE_PATTERN.test(String(description || ""));
  }

  function repairsFromInvoiceItems(items, knownDevices = []) {
    const byDevice = new Map();
    const pendingCharges = [];
    let lastKey = null;
    const addCharge = (entry, item, amount) => {
      entry.cost += amount;
      entry.charges.push(item.description);
    };
    for (const item of items || []) {
      const amount = (Number(item.qty) || 1) * (Number(item.rate) || 0);
      if (isChargeLine(item.description)) {
        if (lastKey && byDevice.has(lastKey)) addCharge(byDevice.get(lastKey), item, amount);
        else pendingCharges.push({ item, amount });
        continue;
      }
      const parsed = repairFromInvoiceLine(item.description, knownDevices);
      if (!parsed) continue;
      const key = normalizeModelName(parsed.device);
      const entry = byDevice.get(key) || { device: parsed.device, issues: [], cost: 0, details: [], charges: [] };
      if (!entry.issues.includes(parsed.issue)) entry.issues.push(parsed.issue);
      entry.cost += amount;
      if (item.detail) entry.details.push(item.detail);
      byDevice.set(key, entry);
      lastKey = key;
    }
    const repairs = [...byDevice.values()];
    // Charges listed before any repair line go on the first repair.
    if (repairs.length) pendingCharges.forEach(({ item, amount }) => addCharge(repairs[0], item, amount));
    return repairs.map((r) => ({ ...r, cost: Math.round(r.cost * 100) / 100 }));
  }

  const FINAL_TICKET_STATUSES = new Set(["Picked Up", "No Fix", NO_FIX_COLLECTED, "Cancelled"]);
  const phoneKey = (phone) => String(phone || "").replace(/\D/g, "").slice(-7);

  function isSameClient(t, billTo) {
    const phone = phoneKey(billTo?.phone);
    const name = String(billTo?.name || "").trim().toLowerCase();
    if (phone.length === 7 && phoneKey(t.phone).length === 7) return phoneKey(t.phone) === phone;
    return !!name && String(t.customerName || "").trim().toLowerCase() === name;
  }

  // Devices this client has brought in (open repairs first).
  function clientDevices(billTo) {
    return app.TICKETS.filter((t) => isSameClient(t, billTo))
      .sort((a, b) => Number(FINAL_TICKET_STATUSES.has(a.status)) - Number(FINAL_TICKET_STATUSES.has(b.status)))
      .map((t) => t.device);
  }

  // The client's open repair for this device, if they already have one —
  // matched by phone number (or name when there's no phone) and model.
  function openRepairFor(billTo, device) {
    const deviceKey = normalizeModelName(device);
    return [...app.TICKETS]
      .sort((a, b) => (new Date(b.created).getTime() || 0) - (new Date(a.created).getTime() || 0))
      .find((t) => !FINAL_TICKET_STATUSES.has(t.status)
        && normalizeModelName(t.device) === deviceKey
        && isSameClient(t, billTo)) || null;
  }

  // Preview for the editor: "Updates HP Stream repair (Received) — …" or
  // "New repair: Pixel 7 pro — Screen Cracked / Broken", plus added charges.
  window.RPC_INVOICE_REPAIR_PREVIEW = (items, billTo) =>
    repairsFromInvoiceItems(items, clientDevices(billTo)).map((r) => {
      const existing = openRepairFor(billTo, r.device);
      const issues = r.issues.map((i) => i.replace(/^Other:\s*/, "")).join(", ");
      const charges = r.charges.length ? ` (+ ${r.charges.join(", ")})` : "";
      return existing
        ? `updates their open ${r.device} repair (${existing.status})${charges}`
        : `new repair: ${r.device} — ${issues}${charges}`;
    });

  // Links a just-created invoice to repairs: reuses the client's open repair
  // for a device when there is one (adding any new issues), otherwise logs a
  // new one. Returns every linked ticket. Sale amounts and payment are then
  // set from the invoice by RPC_SYNC_REPAIRS_FROM_INVOICE, so payments are
  // counted once.
  window.RPC_LOG_REPAIRS_FOR_INVOICE = async (invoice) => {
    if (!isConfigured()) throw new Error("Set up the Check In PIN from the Repairs tab first");
    if (!app.loadedOnce) await loadTickets();
    const repairs = repairsFromInvoiceItems(invoice.items, clientDevices(invoice.billTo));
    const tickets = [];
    let created = 0;
    let reused = 0;
    for (const r of repairs) {
      const existing = openRepairFor(invoice.billTo, r.device);
      if (existing) {
        const issues = [...new Set([...splitIssues(existing.issues), ...r.issues])].join(", ");
        const note = `Billed on invoice ${invoice.number}.`;
        const res = await api({
          action: "update",
          id: existing.id,
          status: existing.status,
          customerName: existing.customerName,
          client: existing.customerName,
          phone: existing.phone || invoice.billTo?.phone || "",
          email: existing.email || invoice.billTo?.email || "",
          device: existing.device,
          issues,
          issue: issues,
          notes: [existing.notes, note].filter(Boolean).join("\n"),
          repairCost: existing.repairCost,
          amountPaid: existing.amountPaid,
        });
        if (!res.ok) throw new Error(res.error || "Couldn't update " + existing.device);
        mergeTicket(res.ticket);
        tickets.push(res.ticket);
        reused++;
        continue;
      }
      const issues = r.issues.join(", ");
      const res = await api({
        action: "add",
        customerName: invoice.billTo?.name || "",
        client: invoice.billTo?.name || "",
        phone: invoice.billTo?.phone || "",
        email: invoice.billTo?.email || "",
        device: r.device,
        issues,
        issue: issues,
        status: "Received",
        notes: [`Logged from invoice ${invoice.number}.`, ...r.details].join("\n"),
        repairCost: String(r.cost),
        amountPaid: "0",
        checkinGroup: tickets[0]?.id || "",
      });
      if (!res.ok) throw new Error(res.error || "Couldn't log " + r.device);
      mergeTicket(res.ticket);
      tickets.push(res.ticket);
      created++;
    }
    renderStatusChips();
    render();
    return { tickets, created, reused };
  };

  // Open repairs of this client that are already on an invoice — so a new
  // invoice for them can point to it instead of starting a second one.
  window.RPC_OPEN_INVOICED_REPAIRS = (billTo, invoices) => {
    const phone = phoneKey(billTo?.phone);
    const name = String(billTo?.name || "").trim().toLowerCase();
    const mine = app.TICKETS.filter((t) => !FINAL_TICKET_STATUSES.has(t.status) && (
      phone.length === 7 ? phoneKey(t.phone) === phone : String(t.customerName || "").trim().toLowerCase() === name));
    const out = [];
    for (const inv of invoices || []) {
      const t = mine.find((x) => (inv.ticketIds || []).includes(x.id));
      if (t) out.push({ invoice: inv, ticket: t });
    }
    return out;
  };

  // The invoice card on the final "Device logged" step: PDF, share, edit.
  function renderSuccessInvoice(data, error, { retry } = {}) {
    const box = $("invoiceSuccessCard");
    if (!box) return;
    if (data && data.invoice && window.RPC_INVOICE) {
      window.RPC_INVOICE.renderCard(box, data.invoice, { url: data.invoiceUrl });
      return;
    }
    box.hidden = false;
    box.innerHTML = `
      <div class="invoice-card invoice-card-failed">
        <p>The device was logged, but the invoice couldn't be created${error ? `: ${esc(error)}` : "."}</p>
        <button type="button" class="ghost-btn" data-invoice-retry>Try again</button>
      </div>`;
    box.querySelector("[data-invoice-retry]").onclick = async (e) => {
      e.target.disabled = true;
      e.target.textContent = "Creating invoice…";
      try {
        renderSuccessInvoice(await retry(), "", { retry });
      } catch (ex) {
        renderSuccessInvoice(null, ex.message || String(ex), { retry });
      }
    };
  }

  // Repair details → Invoice: open the invoice this repair was billed on, or
  // make one for it (checked in before invoices were automatic).
  // ---- Customer + repair suggestions for the invoice editor ---------------
  // Everyone the shop already knows — the saved customer directory plus every
  // repair on file — merged by phone number (or name), each with the devices
  // they've brought in, most recent first.
  // Resolves once customers and repairs are loaded (both load lazily).
  let suggestReady = null;
  window.RPC_PREPARE_CUSTOMER_SUGGEST = () => {
    if (!isConfigured()) return Promise.resolve();
    if (!suggestReady || !app.loadedOnce) {
      suggestReady = Promise.all([
        app.customersLoadStarted ? Promise.resolve() : loadCustomers(),
        app.loadedOnce ? Promise.resolve() : loadTickets(),
      ]).catch(() => {});
    }
    return suggestReady;
  };

  // The repair list for pickers elsewhere (e.g. linking an expense to a repair).
  window.RPC_ENSURE_TICKETS = () => (app.loadedOnce || !isConfigured() ? Promise.resolve() : loadTickets().catch(() => {}));

  window.RPC_CUSTOMER_SUGGEST = (query, limit = 8) => {
    const q = String(query || "").trim().toLowerCase();
    const qDigits = q.replace(/\D/g, "");
    if (q.length < 2) return [];
    const people = new Map();
    const keyOf = (name, phone) => {
      const digits = String(phone || "").replace(/\D/g, "");
      return digits.length >= 7 ? "p:" + digits.slice(-7) : "n:" + String(name || "").trim().toLowerCase();
    };
    const upsert = (name, phone, email) => {
      if (!String(name || "").trim()) return null;
      const key = keyOf(name, phone);
      const p = people.get(key) || { name: name.trim(), phone: phone || "", email: email || "", devices: [], lastSeen: 0 };
      if (!p.phone && phone) p.phone = phone;
      if (!p.email && email) p.email = email;
      people.set(key, p);
      return p;
    };
    app.CUSTOMERS.forEach((c) => upsert(c.name, c.phone, c.email));
    const byNewest = [...app.TICKETS].sort((a, b) => (new Date(b.created).getTime() || 0) - (new Date(a.created).getTime() || 0));
    for (const t of byNewest) {
      const p = upsert(t.customerName, t.phone, t.email);
      if (!p) continue;
      p.lastSeen = Math.max(p.lastSeen, new Date(t.created).getTime() || 0);
      if (t.device && !p.devices.some((d) => normalizeModelName(d.device) === normalizeModelName(t.device))) {
        p.devices.push({ device: t.device, issues: t.issues || "" });
      }
    }
    return [...people.values()]
      .filter((p) => p.name.toLowerCase().includes(q)
        || (qDigits.length >= 3 && String(p.phone).replace(/\D/g, "").includes(qDigits))
        || String(p.email).toLowerCase().includes(q))
      .sort((a, b) => {
        const aStarts = a.name.toLowerCase().startsWith(q) ? 1 : 0;
        const bStarts = b.name.toLowerCase().startsWith(q) ? 1 : 0;
        return bStarts - aStarts || b.lastSeen - a.lastSeen;
      })
      .slice(0, limit);
  };

  // Repairs worth suggesting for a device: its price-list repairs (exact
  // names, with prices) when it's on the list, otherwise common repairs for
  // that kind of device. Ones matching the issues it came in with go first.
  const COMMON_REPAIRS = ["Screen Replacement", "Battery Replacement", "Charging Port Replacement", "Diagnostic", "Water Damage Repair", "Software Repair", "Camera Repair", "Speaker Repair", "Back Glass Replacement"];
  const LAPTOP_REPAIRS = ["Screen Replacement", "Keyboard Replacement", "Battery Replacement", "Hinge Repair", "Charging Port Replacement", "Diagnostic", "Water Damage Repair", "Software Repair", "Motherboard Repair"];
  const GENERIC_REPAIR_WORDS = new Set(["replacement", "repair", "repairs", "issue", "needed", "fix", "cleaning", "service"]);
  const titleCase = (s) => String(s || "").trim().split(/\s+/).map((w) =>
    /^(OLED|LCD|OEM)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");

  window.RPC_REPAIR_SUGGESTIONS = (device, issuesStr = "") => {
    const model = findPriceModel(device);
    let list;
    if (model) {
      list = (model.prices || [])
        .map((p) => ({ label: titleCase(p.type), rate: priceNumber(p.value) }))
        .filter((p) => p.label);
    } else {
      const laptop = /laptop|book|probook|elitebook|thinkpad|ideapad|pavilion|inspiron|latitude|dell|lenovo|asus|acer|surface|\bhp\b/i.test(device || "");
      list = (laptop ? LAPTOP_REPAIRS : COMMON_REPAIRS).map((label) => ({ label, rate: null }));
    }
    const issues = splitIssues(issuesStr);
    const matchesIssue = (label) => issues.some((issue) => {
      const hit = INVOICE_ISSUE_PATTERNS.find(([, name]) => name === issue);
      if (hit) return hit[0].test(label);
      // Free-text "Other:" issues match on the part named ("keyboard"),
      // not on generic words like "replacement" that every repair shares.
      return issue.startsWith("Other:") && label.toLowerCase().split(" ")
        .some((w) => w.length > 3 && !GENERIC_REPAIR_WORDS.has(w) && issue.toLowerCase().includes(w));
    });
    list.forEach((s) => { s.fromRepair = matchesIssue(s.label); });
    return [...list.filter((s) => s.fromRepair), ...list.filter((s) => !s.fromRepair)];
  };

  // An invoice for one repair that doesn't have one yet (repair details,
  // dashboard Sales breakdown). Lines come from the price list like check-in.
  function createInvoiceFromTicket(ticket) {
    return createCheckinInvoice({
      tickets: [ticket],
      devices: [{ device: ticket.device, issues: ticket.issues, notes: "", repairCost: ticket.repairCost, amountPaid: ticket.amountPaid }],
      customerName: ticket.customerName,
      phone: ticket.phone,
      email: ticket.email,
      send: "",
    });
  }

  window.RPC_CREATE_INVOICE_FOR_TICKET = async (ticketId) => {
    if (!app.loadedOnce) await loadTickets();
    const ticket = app.TICKETS.find((t) => t.id === ticketId);
    if (!ticket) throw new Error("This repair couldn't be found — reload and try again.");
    const existing = await window.RPC_INVOICE_REQUEST({ action: "forTicket", ticketId });
    if (existing.invoice) return existing.invoice;
    return (await createInvoiceFromTicket(ticket)).invoice;
  };

  // Invoice → repairs: after an invoice is edited (or a payment recorded on
  // it), bring its linked repairs' sale amount and amount paid in line.
  //  • One repair: sale = invoice total, paid = invoice payment made.
  //  • Several: each repair's sale = the total of the lines for its device;
  //    if any repair can't be matched to lines, sales are left alone.
  //  • Paid: only the change in the invoice's payment is applied (added to
  //    repairs still owing, or taken back from the last ones), so money
  //    already recorded against a particular repair isn't moved around.
  window.RPC_SYNC_REPAIRS_FROM_INVOICE = async (invoice) => {
    if (!invoice || !(invoice.ticketIds || []).length) return { updated: 0 };
    if (!app.loadedOnce) await loadTickets();
    const linked = invoice.ticketIds.map((id) => app.TICKETS.find((t) => t.id === id)).filter(Boolean);
    if (!linked.length) return { updated: 0 };
    const round = (n) => Math.round(n * 100) / 100;
    const items = invoice.items || [];
    const invoiceTotal = round(items.reduce((s, it) => s + (Number(it.qty) || 1) * (Number(it.rate) || 0), 0));
    const plans = linked.map((t) => ({ ticket: t, cost: Number(t.repairCost) || 0, paid: Number(t.amountPaid) || 0 }));
    if (plans.length === 1) {
      plans[0].cost = invoiceTotal;
    } else {
      const groups = repairsFromInvoiceItems(items, linked.map((t) => t.device));
      const costFor = (t) => groups.find((g) => normalizeModelName(g.device) === normalizeModelName(t.device));
      if (plans.every((p) => costFor(p.ticket))) plans.forEach((p) => { p.cost = costFor(p.ticket).cost; });
    }
    let delta = round((Number(invoice.paymentMade) || 0) - plans.reduce((s, p) => s + p.paid, 0));
    if (plans.length === 1) {
      plans[0].paid = round(plans[0].paid + delta);
      delta = 0;
    }
    for (const p of plans) {
      if (delta <= 0) break;
      const room = Math.max(0, round(p.cost - p.paid));
      const add = Math.min(room, delta);
      p.paid = round(p.paid + add);
      delta = round(delta - add);
    }
    if (delta > 0) plans[plans.length - 1].paid = round(plans[plans.length - 1].paid + delta);
    for (const p of [...plans].reverse()) {
      if (delta >= 0) break;
      const take = Math.min(p.paid, -delta);
      p.paid = round(p.paid - take);
      delta = round(delta + take);
    }
    let updated = 0;
    for (const p of plans) {
      const t = p.ticket;
      if (p.cost === (Number(t.repairCost) || 0) && p.paid === (Number(t.amountPaid) || 0)) continue;
      // No status: the server keeps the repair's current one (saving the
      // invoice may just have moved it on — see api/invoice.js).
      const res = await api({
        action: "update",
        id: t.id,
        customerName: t.customerName,
        client: t.customerName,
        phone: t.phone,
        email: t.email,
        device: t.device,
        issues: t.issues,
        issue: t.issues,
        notes: t.notes,
        repairCost: String(p.cost),
        amountPaid: String(Math.max(0, p.paid)),
      });
      if (!res.ok) throw new Error(res.error || "Couldn't update " + (t.device || "the repair"));
      mergeTicket(res.ticket);
      updated++;
    }
    if (updated) { renderStatusChips(); render(); }
    return { updated };
  };

  // The server only rebuilds an invoice's Payment Made when a repair's
  // Amount paid is saved, so an invoice that went out of step before then
  // (e.g. INV-000101: TT$100 vs the repair's TT$400) stays wrong until the
  // next payment edit. Opening it from the repair corrects it on the spot,
  // repair payments being the source of truth.
  async function reconcileInvoicePayment(invoice) {
    const expected = invoicePaymentFromTickets(invoice);
    const current = roundMoney(Number(invoice.paymentMade) || 0);
    if (expected == null || expected === current) return invoice;
    const saved = await window.RPC_INVOICE_REQUEST({ action: "update", id: invoice.id, invoice: { paymentMade: expected } });
    if (!saved.ok || !saved.invoice) throw new Error(saved.error || "Couldn't update the invoice's payment");
    toast(`Invoice ${saved.invoice.number} Payment Made corrected from ${formatMoney(current)} to ${formatMoney(expected)} to match the repair.`, { tone: "info", duration: 4500 });
    return saved.invoice;
  }

  async function openInvoiceForTicket(ticket, btn) {
    const original = btn ? btn.innerHTML : "";
    if (btn) { btn.disabled = true; btn.textContent = "Loading…"; }
    try {
      let data = await window.RPC_INVOICE_REQUEST({ action: "forTicket", ticketId: ticket.id });
      if (!data.invoice) data = await createInvoiceFromTicket(ticket);
      else data = { ...data, invoice: await reconcileInvoicePayment(data.invoice) };
      closeTicketModal();
      window.RPC_INVOICE.openEditor(data.invoice, {
        onSaved: () => toast("Invoice saved.", { tone: "info", duration: 2500 }),
      });
    } catch (ex) {
      toast("Couldn't open the invoice: " + (ex.message || ex));
    } finally {
      if (btn) { btn.disabled = false; btn.innerHTML = original; }
    }
  }

  function invoiceDeliveryMessage(data, delivery) {
    if (!delivery) return "";
    if (delivery === "whatsapp") {
      if (data.whatsappUrl) window.open(data.whatsappUrl, "_blank", "noopener");
      return data.whatsappUrl ? "WhatsApp is ready to send the invoice." : "No WhatsApp number on file — share the PDF instead.";
    }
    return data.emailSent
      ? `The invoice was emailed to ${data.emailTo || "the client"}.`
      : `The invoice wasn't emailed (${data.emailError || "email isn't set up"}) — use Email below, or share the PDF.`;
  }

  function formatMoney(value) {
    if (value == null || value === "") return "—";
    const amount = Number(value);
    if (!Number.isFinite(amount)) return "—";
    return "TT$" + amount.toLocaleString("en-TT", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function balanceDue(repairCost, amountPaid) {
    if (repairCost == null || repairCost === "") return null;
    const cost = Number(repairCost);
    const paid = amountPaid == null || amountPaid === "" ? 0 : Number(amountPaid);
    return Number.isFinite(cost) && Number.isFinite(paid) ? cost - paid : null;
  }

  // ---- WhatsApp client notifications ----------------------------------------
  // Turns a locally-written phone number into the full international format
  // wa.me requires. Numbers here are Trinidad & Tobago (+1 868): staff type
  // them as 7 digits ("345-3937"), 10 digits ("8686820138"), or full 11.
  function whatsAppNumber(phone) {
    const digits = String(phone || "").replace(/\D+/g, "");
    if (digits.length === 7) return "1868" + digits;
    if (digits.length === 10 && digits.startsWith("868")) return "1" + digits;
    if (digits.length === 11 && digits.startsWith("1868")) return digits;
    // Anything longer probably already includes a country code.
    if (digits.length >= 11) return digits;
    return "";
  }

  window.RPC_WHATSAPP_NUMBER = whatsAppNumber; // invoice reminders (assets/email.js)

  // Prefilled status message — the everyday "your device is ready" text that
  // staff otherwise had to phone in (it's literally the dashboard's default
  // action card). Special-cases Repaired with the balance due.
  function whatsAppNotifyUrl(ticket) {
    const number = whatsAppNumber(ticket.phone);
    if (!number) return "";
    const firstName = (ticket.customerName || "").trim().split(/\s+/)[0] || "there";
    let text;
    if (ticket.status === "Repaired") {
      text = `Hi ${firstName}, great news! your device has been repaired and is ready for pick up.`;
    } else {
      const device = ticket.device || "your device";
      text = `Hi ${firstName}, an update from JQ Electronics on your ${device}: it is now marked "${ticket.status || "in progress"}". We'll keep you posted.`;
    }
    return `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
  }

  function balanceTone(repairCost, amountPaid) {
    const balance = balanceDue(repairCost, amountPaid);
    if (balance == null) return "";
    return balance > 0 ? "money-due" : "money-positive";
  }

  return {
    FINAL_TICKET_STATUSES, balanceDue, balanceTone, createCheckinInvoice, formatMoney,
    invoiceDeliveryMessage, invoicePaymentFromTickets, mergedInvoiceMessage, openInvoiceForTicket,
    refreshCheckinInvoiceField, renderSuccessInvoice, roundMoney, syncLinkedInvoiceFromRepair,
    whatsAppNotifyUrl,
  };
};

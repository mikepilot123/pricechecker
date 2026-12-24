// Supplier order PDFs, expense and change cards in the chat
// Part of assets/orin.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_ORIN_PARTS ||= {}).parts = (app) => {
  "use strict";
  const {
    $, ORIN_URL, addMessage, addUserMessage, autosize, credential, esc, loadConversations,
    ownerPin, post, renderMarkdown, sorinChanged, takeMentions,
  } = app;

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
  let partsPdfAuto = false;
  // Any device in Admin Mode can send a supplier PDF.
  const partsPdfAvailable = () => app.status?.role === "owner" && !!ownerPin();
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
    if (!on && app.attachedPdf) { app.attachedPdf = null; renderAttachments(); }
  }
  function renderAttachments() {
    const box = $("orinAttachments");
    if (!box) return;
    box.hidden = !app.attachedPdf;
    box.innerHTML = app.attachedPdf ? `<span class="orin-attach-chip"><svg class="icon" aria-hidden="true"><use href="#i-receipt"></use></svg>
      <span><strong>${esc(app.attachedPdf.name)}</strong><small>${esc(fileSize(app.attachedPdf.size))} · press Send to read it as a parts shipment</small></span>
      <button type="button" data-unattach aria-label="Remove ${esc(app.attachedPdf.name)}">×</button></span>` : "";
  }
  function openPartsPdfPicker({ auto = false } = {}) {
    if (!partsPdfGate()) return;
    if (app.chat.busy) { window.RPC_TOAST?.("Sorin is still answering."); return; }
    partsPdfAuto = auto;
    $("orinAttachInput").value = "";
    $("orinAttachInput").click();
  }
  function bindPartsPdf() {
    $("orinAttach").addEventListener("click", () => openPartsPdfPicker({ auto: false }));
    $("orinAttachments").addEventListener("click", (e) => {
      if (e.target.closest("[data-unattach]")) { app.attachedPdf = null; renderAttachments(); $("orinInput").focus(); }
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
    if (app.chat.busy) { window.RPC_TOAST?.("Sorin is still answering."); return; }
    if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) { window.RPC_TOAST?.("Sorin only takes PDF files."); return; }
    if (file.size > PARTS_PDF_MAX_BYTES) { window.RPC_TOAST?.("That PDF is over 2.5MB — compress or split it, then try again."); return; }
    if (auto) { sendPartsPdf(file, $("orinInput").value.trim()); return; }
    app.attachedPdf = file;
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
    if (app.chat.busy) return { raw: "", error: "Sorin is still answering." };
    app.attachedPdf = null;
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
    const chat = app.chat; // stays this chat, even if another one is opened meanwhile
    chat.busy = new AbortController();
    chat.reading = true;
    chat.owner = true;
    chat.title ||= `${userText} (${file.name})`;
    app.chatsChanged();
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
      answerEl.appendChild(partsShipmentCard(draft, { chat, mentioned, userText: `${userText} [PDF: ${file.name}]` }));
      return { raw: intro };
    } catch (err) {
      answerEl.classList.remove("is-streaming");
      answerEl.innerHTML = `<p class="orin-error">${esc(err.message || "The PDF couldn't be read.")}</p><div class="orin-suggestions"><button type="button" class="orin-chip" data-parts-pdf>Try another PDF</button></div>`;
      return { raw: "", error: err.message };
    } finally {
      app.chatFinished(chat);
    }
  }

  function partsShipmentCard(draft, { chat = app.chat, mentioned = [], userText = "" } = {}) {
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
        post({ action: "liveSave", conversationId: chat.conversationId, user: userText, assistant: receipt, model: "parts-pdf" })
          .then((r) => { if (r.conversationId) chat.conversationId = r.conversationId; loadConversations(); }).catch(() => {});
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

  return {
    PARTS_PDF_SHORTCUT, addSaveAll, bindPartsPdf, expenseCard, openPartsPdfPicker,
    partsPdfAvailable, renderPartsPdfControls, saveWaitingCards, sendPartsPdf,
    showLiveExpenseDraft,
  };
};

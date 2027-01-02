// Log Device: accessories, several devices, payment step
// Part of assets/intake.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_INTAKE_PARTS ||= {}).checkin = (app) => {
  const {
    $, ACCESSORIES, INVENTORY_PICKER_ENABLED, ISSUES, NO_ACCESSORIES, api, currentPriceSuggestion,
    ensureCustomersLoaded, esc, focusUnlessTouch, formatMoney, isConfigured, issueSummaryText,
    loadInventoryForForm, newRequestId, populateStatusSelect, refreshCheckinInvoiceField,
    refreshPriceSuggestion, renderPendingFormMedia, resetPendingFormMedia, roundMoney, toast,
    updateInventoryOptions, updateIssueSummary,
  } = app;

  // ---- Accessories left with the device -----------------------------------
  // Saved as staff read it: "Charger (White Apple USB-C), Case, Other: blue
  // pouch", "None" for nothing left, "" when not recorded. The description in
  // brackets is optional.

  /** A description as it can sit inside "Item (…)" in the saved list —
   *  commas are fine there, brackets aren't. */
  function cleanAccessoryDetail(text) {
    return String(text || "").replace(/[()]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
  }

  /** Splits the saved list on the commas between items, not the ones inside
   *  an item's "(description, like this)". */
  function splitAccessoryList(value) {
    const parts = [];
    let depth = 0;
    let current = "";
    for (const ch of String(value || "")) {
      if (ch === "(") depth += 1;
      if (ch === ")") depth = Math.max(0, depth - 1);
      if (ch === "," && depth === 0) { parts.push(current); current = ""; continue; }
      current += ch;
    }
    parts.push(current);
    return parts.map((part) => part.trim()).filter(Boolean);
  }

  /** "Charger (White Apple USB-C), Case, Other: blue pouch" → chips,
   *  descriptions and free text; "None" → none. */
  function parseAccessories(value) {
    const selected = new Set();
    const details = new Map();
    const other = [];
    let none = false;
    splitAccessoryList(value).forEach((part) => {
      if (part.toLowerCase() === NO_ACCESSORIES.toLowerCase()) { none = true; return; }
      const [, name, detail] = part.match(/^(.*?)\s*\((.*)\)$/) || [, part, ""];
      const preset = ACCESSORIES.find((a) => a !== "Other" && a.toLowerCase() === name.toLowerCase());
      if (preset) {
        selected.add(preset);
        if (detail.trim()) details.set(preset, detail.trim());
      } else {
        other.push(/^other:/i.test(part) ? part.slice(6).trim() : part);
      }
    });
    const otherText = other.filter(Boolean).join("; ");
    if (otherText) selected.add("Other");
    return { selected, details, otherText, none: none && !selected.size };
  }

  /** The inverse of parseAccessories: the string saved on the ticket. */
  function joinAccessories({ selected, details, otherText, none }) {
    if (none) return NO_ACCESSORIES;
    const parts = ACCESSORIES.filter((a) => a !== "Other" && selected.has(a)).map((a) => {
      const detail = cleanAccessoryDetail(details && details.get(a));
      return detail ? `${a} (${detail})` : a;
    });
    // Commas separate items in the saved string, so keep them out of "Other".
    const text = String(otherText || "").trim().replace(/\s*,\s*/g, "; ");
    if (selected.has("Other") && text) parts.push("Other: " + text);
    return parts.join(", ");
  }

  /** Each item left, for showing: name, description, icon. */
  function accessoryItems(value) {
    if (!value || value === NO_ACCESSORIES) return [];
    const { selected, details, otherText } = parseAccessories(value);
    return ACCESSORIES.filter((a) => selected.has(a)).map((a) => (a === "Other"
      ? { name: otherText || "Other", detail: "", icon: ACCESSORY_ICONS.Other }
      : { name: a, detail: details.get(a) || "", icon: ACCESSORY_ICONS[a] }));
  }

  /** "Charger — White Apple USB-C" */
  function accessoryItemLabel(item, separator = " — ") {
    return item.detail ? item.name + separator + item.detail : item.name;
  }

  /** How a ticket's accessories read to staff. */
  function accessoriesText(value) {
    if (!value) return "";
    if (value === NO_ACCESSORIES) return "Nothing — the client kept everything";
    // Items apart with "·" — descriptions can have commas of their own.
    return accessoryItems(value).map((item) => accessoryItemLabel(item, ": ")).join(" · ");
  }

  // The chip picker, shared by the Check In form and the repair modal: one
  // chip per accessory, "Nothing" (exclusive), a text field for Other, and —
  // once items are ticked — a description for each, with suggestions.
  function accessoryPickerHtml(value) {
    const { selected, details, otherText, none } = parseAccessories(value);
    const chip = (label, attrs, on) =>
      `<button type="button" class="issue-toggle accessory-toggle${on ? " active" : ""}" ${attrs} aria-pressed="${on}">${esc(label)}</button>`;
    return `<div class="issue-tags accessory-tags">
        ${ACCESSORIES.map((a) => chip(a, `data-accessory="${esc(a)}"`, selected.has(a))).join("")}
        ${chip("Nothing", "data-accessory-none", none)}
      </div>
      <div class="accessory-details" data-accessory-details>${accessoryDetailsHtml(selected, details)}</div>
      <input type="text" class="text-input issue-other-input accessory-other-input" data-accessory-other maxlength="120"
        placeholder="What else? e.g. stylus pen, blue pouch" value="${esc(otherText)}"${selected.has("Other") ? "" : " hidden"} />`;
  }

  // One line per ticked item: its icon and name, and a box to describe what
  // the client left — its colour, any scratches, where it's kept, and so on.
  function accessoryDetailsHtml(selected, details) {
    const items = ACCESSORIES.filter((a) => a !== "Other" && selected.has(a));
    if (!items.length) return "";
    return `<p class="accessory-details-title">Describe what they left <span class="field-optional">(optional)</span></p>
      ${items.map((a) => {
        const id = "accDetail-" + Math.random().toString(36).slice(2, 9);
        return `<div class="accessory-detail-row">
        <label class="accessory-detail-name" for="${id}"><svg class="icon" aria-hidden="true"><use href="#${ACCESSORY_ICONS[a]}"></use></svg>${esc(a)}</label>
        <textarea id="${id}" class="text-input accessory-detail-input" data-accessory-detail="${esc(a)}" maxlength="120" rows="1" autocomplete="off"
          placeholder="Describe the ${esc(a === "SIM card" ? a : a.toLowerCase())} — colour, scratches, location…">${esc((details && details.get(a)) || "")}</textarea>
      </div>`;
      }).join("")}`;
  }

  // The description boxes wrap and grow with what's typed (one line to start,
  // two on a phone so the whole hint shows); Enter doesn't add line breaks.
  function sizeAccessoryDetails(root) {
    root?.querySelectorAll("[data-accessory-detail]").forEach((box) => {
      box.style.height = "auto";
      box.style.height = box.scrollHeight + 2 + "px";
    });
  }
  document.addEventListener("input", (e) => {
    const box = e.target.closest?.("[data-accessory-detail]");
    if (box) sizeAccessoryDetails(box.parentElement);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.closest?.("[data-accessory-detail]")) e.preventDefault();
  });

  /** The descriptions typed so far, by item. */
  function readAccessoryDetails(container) {
    const details = new Map();
    container?.querySelectorAll("[data-accessory-detail]").forEach((input) => {
      if (input.value.trim()) details.set(input.dataset.accessoryDetail, input.value.trim());
    });
    return details;
  }

  function renderAccessoryPicker(container, value) {
    if (!container) return;
    container.innerHTML = accessoryPickerHtml(value);
    sizeAccessoryDetails(container);
  }

  /** Handles a tap inside a picker; returns true when it was one of ours. */
  function handleAccessoryClick(container, target) {
    const btn = target.closest("[data-accessory], [data-accessory-none]");
    if (!btn || !container || !container.contains(btn)) return false;
    const typed = readAccessoryDetails(container);
    const on = !btn.classList.contains("active");
    const setChip = (el, value) => { el.classList.toggle("active", value); el.setAttribute("aria-pressed", String(value)); };
    setChip(btn, on);
    if (on) {
      // "Nothing" and the items rule each other out.
      if (btn.hasAttribute("data-accessory-none")) {
        container.querySelectorAll("[data-accessory]").forEach((el) => setChip(el, false));
      } else {
        container.querySelectorAll("[data-accessory-none]").forEach((el) => setChip(el, false));
      }
    }
    const other = container.querySelector("[data-accessory-other]");
    const otherOn = !!container.querySelector('[data-accessory="Other"].active');
    if (other) {
      other.hidden = !otherOn;
      if (otherOn && btn.dataset.accessory === "Other") other.focus();
    }
    // Redraw the description lines for what's ticked now, keeping what was typed.
    const box = container.querySelector("[data-accessory-details]");
    if (box) {
      const selected = new Set([...container.querySelectorAll("[data-accessory].active")].map((el) => el.dataset.accessory));
      box.innerHTML = accessoryDetailsHtml(selected, typed);
      sizeAccessoryDetails(box);
    }
    return true;
  }

  /** The picker's answer: "Charger (White Apple USB-C), Case", "None", or ""
   *  when unanswered. */
  function readAccessoryPicker(container) {
    if (!container) return "";
    const selected = new Set([...container.querySelectorAll("[data-accessory].active")].map((el) => el.dataset.accessory));
    const none = !!container.querySelector("[data-accessory-none].active");
    const otherText = container.querySelector("[data-accessory-other]")?.value || "";
    // "Other" with nothing typed doesn't count as an answer on its own.
    if (selected.has("Other") && !otherText.trim()) selected.delete("Other");
    return joinAccessories({ selected, details: readAccessoryDetails(container), otherText, none });
  }

  /** True when Other is ticked but nothing describes it. */
  function accessoryOtherMissing(container) {
    if (!container || !container.querySelector('[data-accessory="Other"].active')) return false;
    return !(container.querySelector("[data-accessory-other]")?.value || "").trim();
  }

  // One icon per kind of accessory (repair cards, the repair window, pickup).
  const ACCESSORY_ICONS = {
    Charger: "i-acc-charger",
    Cable: "i-acc-cable",
    Case: "i-acc-case",
    Bag: "i-acc-bag",
    "SIM card": "i-acc-sim",
    "Memory card": "i-acc-memory",
    Stylus: "i-acc-stylus",
    Box: "i-acc-box",
    Other: "i-acc-other",
  };

  /** The green "Left: Charger +2" tag under the device name on a repair card:
   *  the first item's icon and name, then a "+N" button for the rest, which
   *  shows them on hover or click (bindAccessoryTag). Nothing when nothing
   *  was left or it wasn't recorded. */
  function accessoryTagHtml(ticket) {
    const items = accessoryItems(ticket.accessories || "");
    if (!items.length) return "";
    const [first, ...rest] = items;
    const itemHtml = (item, label) =>
      `<span class="ticket-accessory-item"><svg class="icon" aria-hidden="true"><use href="#${item.icon}"></use></svg>${esc(label)}</span>`;
    const tip = "Left with device: " + items.map((item) => accessoryItemLabel(item, ": ")).join(" · ");
    // No title when there is a list to open — the browser tooltip would cover it.
    const more = rest.length
      ? `<button type="button" class="ticket-accessory-more" aria-expanded="false" aria-label="${esc(`${rest.length} more left with device: ${rest.map((item) => accessoryItemLabel(item, ": ")).join(", ")}`)}">+${rest.length}</button>
      <span class="ticket-accessory-pop">${rest.map((item) => itemHtml(item, accessoryItemLabel(item, ": "))).join("")}</span>`
      : "";
    return `<div class="ticket-accessory-tag"${rest.length ? "" : ` title="${esc(tip)}"`}>
      <span class="ticket-accessory-tag-label">Left:</span>
      ${itemHtml(first, first.name)}${more}
    </div>`;
  }

  /** Makes the "+N" in a card's tag open and close. Hover is CSS; a click or
   *  tap keeps the list open until the next click elsewhere or Escape. None of
   *  it should also open the repair behind the tag. */
  function bindAccessoryTag(root) {
    const button = root.querySelector(".ticket-accessory-more");
    if (!button) return;
    const tag = button.closest(".ticket-accessory-tag");
    const setOpen = (open) => {
      tag.classList.toggle("is-open", open);
      button.setAttribute("aria-expanded", String(open));
      const method = open ? "addEventListener" : "removeEventListener";
      document[method]("click", onOutside, true);
      document[method]("keydown", onKey, true);
    };
    const onOutside = (e) => { if (!tag.isConnected || !tag.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    button.onclick = () => setOpen(!tag.classList.contains("is-open"));
    button.onkeydown = (e) => e.stopPropagation();
    // Taps on the open list stay on the list.
    tag.querySelector(".ticket-accessory-pop").onclick = (e) => e.stopPropagation();
    button.addEventListener("click", (e) => e.stopPropagation());
  }

  /** True when the repair has things to hand back at pickup. */
  function hasAccessoriesToReturn(ticket) {
    const value = ticket && ticket.accessories;
    return !!value && value !== NO_ACCESSORIES;
  }

  // Before a repair is marked Picked Up: "Was the client given back their
  // charger, case…?" Resolves true to go ahead, false to leave the status as
  // it was. Repairs with nothing recorded (or "Nothing") skip the question.
  function confirmAccessoriesReturned(ticket) {
    if (!hasAccessoriesToReturn(ticket)) return Promise.resolve(true);
    let modal = $("pickupAccessoriesModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "pickupAccessoriesModal";
      modal.className = "modal-backdrop";
      modal.hidden = true;
      modal.innerHTML = `
        <div class="modal-panel pickup-pay-panel" role="dialog" aria-modal="true" aria-labelledby="pickupAccessoriesTitle">
          <div class="modal-header">
            <div><p class="modal-eyebrow">Before pickup</p><h3 id="pickupAccessoriesTitle">Hand back what they left</h3></div>
            <button type="button" class="modal-close" data-accessories-cancel aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
          </div>
          <div class="modal-body">
            <p class="empty-sub" id="pickupAccessoriesSub"></p>
            <p class="field-label">Left with the device</p>
            <div class="issue-tags issue-tags-readonly" id="pickupAccessoriesList"></div>
            <p class="pickup-pay-question" id="pickupAccessoriesQuestion"></p>
          </div>
          <div class="modal-footer"><div class="form-actions">
            <button type="button" class="ghost-btn" data-accessories-cancel>Not yet</button>
            <button type="button" class="primary-btn" id="pickupAccessoriesConfirm"><svg class="icon"><use href="#i-check"></use></svg><span>Yes, given back</span></button>
          </div></div>
        </div>`;
      document.body.appendChild(modal);
    }
    const items = accessoryItems(ticket.accessories);
    $("pickupAccessoriesSub").textContent = `${ticket.customerName || "Customer"} · ${ticket.device || "Device"} · #${ticket.id || ""}`;
    $("pickupAccessoriesList").innerHTML = items.map((item) =>
      `<span class="issue-chip accessory-chip"><svg class="icon" aria-hidden="true"><use href="#${item.icon}"></use></svg> ${esc(accessoryItemLabel(item))}</span>`).join("");
    $("pickupAccessoriesQuestion").textContent = `Was ${ticket.customerName || "the client"} given back ${items.length === 1 ? "their " + items[0].name.toLowerCase() : "everything above"}?`;
    modal.hidden = false;
    $("pickupAccessoriesConfirm").focus();
    return new Promise((resolve) => {
      const finish = (value) => {
        modal.hidden = true;
        document.removeEventListener("keydown", onKey);
        resolve(value);
      };
      const onKey = (e) => { if (e.key === "Escape") finish(false); };
      document.addEventListener("keydown", onKey);
      $("pickupAccessoriesConfirm").onclick = () => finish(true);
      modal.querySelectorAll("[data-accessories-cancel]").forEach((btn) => { btn.onclick = () => finish(false); });
    });
  }

  // Once picked up, the repair's notes say what was handed back.
  function noteAccessoriesReturned(ticket) {
    if (!hasAccessoriesToReturn(ticket)) return;
    api({ action: "addTicketNote", ticketId: ticket.id, note: `Handed back at pickup: ${accessoriesText(ticket.accessories)}.` })
      .catch((err) => console.warn("Couldn't note the accessories handed back:", err));
  }

  /** Splits a saved issues string into preset tags plus any "Other" free text. */
  function parseIssuesString(issuesStr) {
    const selected = new Set();
    let otherText = "";
    (issuesStr || "").split(",").map((s) => s.trim()).filter(Boolean).forEach((part) => {
      const match = ISSUES.find((preset) => preset !== "Other" && preset === part);
      if (match) {
        selected.add(match);
      } else if (part.startsWith("Other:")) {
        otherText = part.slice(6).trim();
      } else {
        otherText = otherText ? otherText + "; " + part : part;
      }
    });
    if (otherText) selected.add("Other");
    return { selected, otherText };
  }

  /** The inverse of parseIssuesString: the string saved on the ticket. */
  function joinIssues(selected, otherText) {
    const parts = [];
    selected.forEach((s) => {
      if (s !== "Other") parts.push(s);
    });
    if (selected.has("Other")) {
      const text = (otherText || "").trim();
      if (text) parts.push("Other: " + text);
    }
    return parts.join(", ");
  }

  function setIssueTags(issuesStr) {
    $("issueTags").querySelectorAll(".issue-toggle").forEach((b) => b.classList.remove("active"));
    const { selected, otherText } = parseIssuesString(issuesStr);
    app.selectedIssues = selected;
    app.selectedIssues.forEach((issue) => {
      const btn = $("issueTags").querySelector(`[data-issue="${CSS.escape(issue)}"]`);
      if (btn) btn.classList.add("active");
    });
    $("fIssueOther").hidden = !otherText;
    $("fIssueOther").value = otherText;
    updateIssueSummary();
  }

  function buildIssuesString() {
    return joinIssues(app.selectedIssues, $("fIssueOther").value);
  }

  function setQuickLogMode(on) {
    app.quickLogMode = on;
    $("intakeFormModal").classList.toggle("quick-log", on);
    $("repairCostField").hidden = on;
    $("quotedPriceSummary").hidden = !on;
    const colorField = $("fDeviceColorField");
    if (on) $("repairCostField").before(colorField);
    else $("fDeviceCombobox").parentElement.after(colorField);
    refreshPriceSuggestion();
  }

  // ---- Multiple devices for one client --------------------------------------
  // "Add another device" snapshots the device/issue/status/inventory/notes/media
  // currently on Step 2 into formDevices, then clears those fields so staff can
  // enter the next device. Each entry becomes its own ticket on save, sharing
  // the customer details entered once on Step 1.
  function clearFormDevices() {
    app.formDevices.forEach((d) => (d.media || []).forEach((m) => URL.revokeObjectURL(m.url)));
    app.formDevices = [];
    renderAddedDevices();
  }

  function renderAddedDevices() {
    const wrap = $("addedDevicesWrap");
    const list = $("addedDevicesList");
    if (!wrap || !list) return;
    wrap.hidden = !app.formDevices.length;
    updateExtraDeviceControls();
    list.innerHTML = app.formDevices.map((d, i) => `
      <div class="added-device-item">
        <div class="added-device-main">
          <div class="added-device-name">${esc(deviceLabel(d.device, d.deviceColor))}</div>
          <div class="added-device-issues">${esc(issueSummaryText(d.issues) || "No issues selected")}</div>
        </div>
        <button type="button" class="icon-btn ghost-btn added-device-remove" data-remove-device="${i}" aria-label="Remove ${esc(d.device || "device")}">
          <svg class="icon"><use href="#i-xmark"></use></svg>
        </button>
      </div>
    `).join("");
  }

  $("fAccessories")?.addEventListener("click", (e) => {
    if (handleAccessoryClick($("fAccessories"), e.target)) $("formError").hidden = true;
  });

  $("addedDevicesList")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove-device]");
    if (!btn) return;
    const idx = Number(btn.dataset.removeDevice);
    const removed = app.formDevices.splice(idx, 1)[0];
    if (removed) (removed.media || []).forEach((m) => URL.revokeObjectURL(m.url));
    renderAddedDevices();
  });

  $("addAnotherDevice")?.addEventListener("click", () => {
    const err = $("formError");
    err.hidden = true;
    if (!$("fDevice").value.trim()) {
      err.textContent = "Enter the device model.";
      err.hidden = false;
      return;
    }
    if (deviceColorError()) {
      err.textContent = deviceColorError();
      err.hidden = false;
      return;
    }
    const issuesStr = buildIssuesString();
    if (!issuesStr) {
      err.textContent = "Select at least one issue.";
      err.hidden = false;
      return;
    }
    const accessoriesError = formAccessoriesError();
    if (accessoriesError) {
      err.textContent = accessoriesError;
      err.hidden = false;
      return;
    }
    const inventoryOption = $("fInventoryItem").selectedOptions[0];
    app.formDevices.push({
      requestId: app.currentDeviceRequestId || newRequestId(),
      device: $("fDevice").value.trim(),
      deviceColor: $("fDeviceColor").value.trim(),
      issues: issuesStr,
      status: $("fStatus").value,
      inventoryItemKey: formInventoryItemKey(),
      inventoryItemLabel: formInventoryItemKey() && inventoryOption ? inventoryOption.textContent : "",
      repairDueDate: $("fRepairDueDate").value,
      accessories: readAccessoryPicker($("fAccessories")),
      notes: $("fNotes").value.trim(),
      media: app.pendingFormMedia.slice(),
      repairCost: currentPriceSuggestion() ? String(currentPriceSuggestion().total) : "",
      amountPaid: "",
      priceChoices: { ...app.priceChoices },
    });
    app.currentDeviceRequestId = ""; // the next device is a new attempt
    renderAddedDevices();
    // The next device starts with a fresh price suggestion.
    if ($("fRepairCost").value.trim() === app.autoRepairCost) $("fRepairCost").value = "";
    app.autoRepairCost = "";
    app.priceChoices = {};
    // Clear the current entry (but don't revoke its media — ownership just
    // moved to the device entry above) so staff can fill in the next device.
    $("fDevice").value = "";
    $("fDeviceColor").value = "";
    $("fStatus").value = "Received";
    $("fRepairDueDate").value = "";
    $("fNotes").value = "";
    setIssueTags("");
    renderAccessoryPicker($("fAccessories"), "");
    app.pendingFormMedia = [];
    renderPendingFormMedia();
    app.autoInventoryKey = "";
    app.inventoryChosenByStaff = false;
    updateInventoryOptions("");
    toast("Device added — enter the next one.", { tone: "info", duration: 2500 });
    focusUnlessTouch($("fDevice"));
  });

  // True when the on-screen device entry has no model, color, or issue —
  // i.e. nothing that could be saved as a device. Adding a second device is
  // optional: once one is confirmed, leaving this blank and pressing
  // Continue just proceeds with what's already been added instead of
  // demanding a second device be filled in.
  function pendingDeviceIsBlank() {
    return !$("fDevice").value.trim() && !$("fDeviceColor").value.trim() && !buildIssuesString();
  }

  // Anything typed into the on-screen (in-progress) device entry. Used to
  // decide whether cancelling that entry needs a confirmation first.
  function currentDeviceEntryTouched() {
    return Boolean(
      $("fDevice").value.trim() ||
      $("fDeviceColor").value.trim() ||
      buildIssuesString() ||
      readAccessoryPicker($("fAccessories")) ||
      $("fNotes").value.trim() ||
      $("fInventoryItem").value ||
      $("fRepairCost").value.trim() ||
      $("fAmountPaid").value.trim() ||
      app.pendingFormMedia.length ||
      $("fStatus").value !== "Received"
      || $("fRepairDueDate").value
    );
  }

  // The escape hatch out of "Add another device": while an extra device is
  // being entered, staff can drop it and fall back to the device they last
  // confirmed — the client details and the other devices are untouched.
  function updateExtraDeviceControls() {
    const btn = $("cancelExtraDevice");
    const hint = $("cancelExtraDeviceHint");
    if (!btn || !hint) return;
    const previous = app.formDevices[app.formDevices.length - 1];
    btn.hidden = !previous;
    hint.hidden = !previous;
    if (previous) {
      hint.textContent = `Changed your mind? This clears what's on screen and brings back ${previous.device || "the last device"} — the client details and any other devices stay.`;
    }
  }

  $("cancelExtraDevice")?.addEventListener("click", () => {
    if (!app.formDevices.length) return;
    if (
      currentDeviceEntryTouched() &&
      !window.confirm("Cancel this extra device? What's on screen is dropped — the client details and the devices already added are kept.")
    ) return;
    const previous = app.formDevices.pop();
    // The in-progress entry is going away, so its queued media goes with it.
    resetPendingFormMedia();
    $("fDevice").value = previous.device || "";
    $("fDeviceColor").value = previous.deviceColor || "";
    $("fStatus").value = previous.status || "Received";
    $("fRepairDueDate").value = previous.repairDueDate || "";
    $("fNotes").value = previous.notes || "";
    $("fRepairCost").value = previous.repairCost || "";
    $("fAmountPaid").value = previous.amountPaid || "";
    app.autoRepairCost = previous.repairCost || "";
    app.priceChoices = {};
    setIssueTags(previous.issues || "");
    renderAccessoryPicker($("fAccessories"), previous.accessories || "");
    // Ownership of the restored entry's media moves back to the live form.
    app.pendingFormMedia = previous.media || [];
    renderPendingFormMedia();
    updateInventoryOptions(previous.inventoryItemKey || "");
    $("formError").hidden = true;
    renderAddedDevices();
    toast(`Back to ${previous.device || "the previous device"}.`, { tone: "info", duration: 2500 });
    focusUnlessTouch($("fDevice"));
  });

  function deviceLabel(device, color) {
    const model = device || "Device";
    return color ? `${model} · ${color}` : model;
  }

  function paymentDeviceLabelHtml(device, color, issuesStr) {
    const issueSummary = issueSummaryText(issuesStr);
    return `${esc(deviceLabel(device, color))}${issueSummary ? `<span>${esc(issueSummary)}</span>` : ""}`;
  }

  // Rebuilds the Payment step's per-device cards from formDevices. The last
  // (current) device keeps the original fRepairCost/fAmountPaid fields —
  // unless it was left blank (no second device wanted), in which case that
  // card is hidden entirely and only the already-added device(s) show.
  function renderPaymentCards() {
    const container = $("paymentDeviceCards");
    const currentCard = $("currentPaymentCard");
    const currentLabel = $("currentPaymentLabel");
    if (!container || !currentCard || !currentLabel) return;
    const pendingBlank = app.formDevices.length > 0 && pendingDeviceIsBlank();
    container.innerHTML = app.formDevices.map((d, i) => `
      <div class="payment-device-card">
        <p class="payment-device-label">${paymentDeviceLabelHtml(d.device, d.deviceColor, d.issues)}</p>
        <div class="form-grid">
          <div class="form-field">
            <label class="field-label" for="devRepairCost_${i}">Repair cost (TTD)</label>
            <input id="devRepairCost_${i}" class="text-input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="e.g. 450.00" value="${esc(d.repairCost || "")}" />
          </div>
          <div class="form-field">
            <label class="field-label" for="devAmountPaid_${i}">Amount paid (TTD)</label>
            <input id="devAmountPaid_${i}" class="text-input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="e.g. 150.00" value="${esc(d.amountPaid || "")}" />
          </div>
        </div>
      </div>
    `).join("");
    currentCard.hidden = pendingBlank;
    const multi = app.formDevices.length > 0 && !pendingBlank;
    currentLabel.hidden = !multi;
    if (multi) currentLabel.innerHTML = paymentDeviceLabelHtml($("fDevice").value.trim(), $("fDeviceColor").value.trim(), buildIssuesString());
  }

  // ---- How the client paid, on the Payment step ----------------------------
  // Money taken here goes straight to the Account tab (cash to cash on hand,
  // a bank transfer to the bank balance), so staff confirm how it was paid
  // whenever anything is being collected.

  // What's being collected on this save: every device's Amount paid for a
  // new check-in, or only the increase when editing (earlier payments were
  // deposited when they were taken).
  function formAmountCollected() {
    const paid = (v) => Number(String(v ?? "").trim()) || 0;
    if (app.editingId) {
      const original = app.TICKETS.find((t) => t.id === app.editingId);
      return roundMoney(paid($("fAmountPaid").value) - paid(original?.amountPaid));
    }
    const added = app.formDevices.reduce((sum, d, i) => sum + paid($("devAmountPaid_" + i)?.value ?? d.amountPaid), 0);
    const current = app.formDevices.length && pendingDeviceIsBlank() ? 0 : paid($("fAmountPaid").value);
    return roundMoney(added + current);
  }

  // Always on screen for a new check-in so staff see it before typing an
  // amount; when editing, only once Amount paid goes up (nothing new to
  // deposit otherwise).
  function refreshPaymentMethodField() {
    const field = $("paymentMethodField");
    if (!field) return;
    const collected = formAmountCollected();
    field.hidden = Boolean(app.editingId) && collected <= 0;
    $("paymentMethodQuestion").textContent = collected > 0
      ? `How did the client pay the ${formatMoney(collected)}?`
      : "How did the client pay?";
    $("paymentMethodHint").textContent = collected > 0
      ? "Recorded on the Account tab automatically — cash to cash on hand, a bank transfer to the bank balance."
      : "Enter the amount paid above — it's then recorded on the Account tab automatically (cash to cash on hand, a bank transfer to the bank balance).";
  }

  function setFormPaymentMethod(method) {
    app.formPaymentMethod = method;
    document.querySelectorAll("[data-pay-method]").forEach((btn) => {
      const on = btn.dataset.payMethod === method;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-checked", on ? "true" : "false");
    });
  }

  $("paymentMethodField")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-pay-method]");
    if (btn) setFormPaymentMethod(btn.dataset.payMethod);
  });
  document.querySelector('[data-form-step="3"]')?.addEventListener("input", refreshPaymentMethodField);

  // Persists whatever staff typed into the dynamic per-device payment cards
  // back onto formDevices before they're rebuilt or the step is left.
  function syncPaymentCardsToFormDevices() {
    app.formDevices.forEach((d, i) => {
      const rc = $("devRepairCost_" + i);
      const ap = $("devAmountPaid_" + i);
      if (rc) d.repairCost = rc.value;
      if (ap) d.amountPaid = ap.value;
    });
  }

  function openForm(ticket) {
    app.editingId = ticket ? ticket.id : null;
    app.editingDeviceColor = ticket ? ticket.deviceColor || "" : "";
    app.currentDeviceRequestId = "";
    app.addToCheckinGroup = "";
    app.priceChoices = {};
    app.autoRepairCost = "";
    app.autoInventoryKey = "";
    app.inventoryChosenByStaff = false;
    const invoiceCard = $("invoiceSuccessCard");
    if (invoiceCard) { invoiceCard.hidden = true; invoiceCard.innerHTML = ""; }
    setQuickLogMode(false);
    app.maxStepReached = 1;
    clearFormDevices();
    // Editing an existing ticket is always a single device — multi-device
    // logging only applies when checking in a fresh client.
    $("addAnotherDeviceWrap").hidden = Boolean(ticket);
    $("intakeFormTitle").textContent = ticket ? "Edit device" : "Log device";
    $("fName").value = ticket ? ticket.customerName || "" : "";
    $("fPhone").value = ticket ? ticket.phone || "" : "";
    $("fEmail").value = ticket ? ticket.email || "" : "";
    $("fDevice").value = ticket ? ticket.device || "" : "";
    $("fDeviceColor").value = ticket ? ticket.deviceColor || "" : "";
    populateStatusSelect(ticket ? ticket.status : "");
    $("fStatus").value = ticket ? ticket.status || "Received" : "Received";
    $("fRepairDueDate").value = ticket ? ticket.repairDueDate || "" : "";
    $("fNotes").value = ticket ? ticket.notes || "" : "";
    $("fRepairCost").value = ticket ? ticket.repairCost ?? "" : "";
    $("fAmountPaid").value = ticket ? ticket.amountPaid ?? "" : "";
    setFormPaymentMethod("");
    refreshPaymentMethodField();
    $("fSendInvoice").checked = false;
    $("checkinInvoiceField").hidden = true;
    $("fInvoiceDelivery").value = "email";
    $("fInvoiceDelivery").closest(".invoice-delivery-field").hidden = true;
    setIssueTags(ticket ? ticket.issues || "" : "");
    renderAccessoryPicker($("fAccessories"), ticket ? ticket.accessories || "" : "");
    $("fInventoryItem").innerHTML = `<option value="">Loading inventory…</option>`;
    loadInventoryForForm()
      .then(() => updateInventoryOptions(ticket ? ticket.inventoryItemKey || "" : ""))
      .catch((err) => {
        $("fInventoryItem").innerHTML = `<option value="">No stock item used</option>`;
        $("inventoryHint").textContent = "Inventory couldn't load: " + err.message;
      });

    $("saveForm").textContent = ticket ? "Update device" : "Save device";
    $("formError").hidden = true;
    $("formSuccessMessage").textContent = "";
    resetPendingFormMedia();
    setFormStep(1);
    $("intakeFormModal").hidden = false;
    ensureCustomersLoaded();
    focusUnlessTouch($("fName"));
  }
  // Starts a fresh check-in for a client who already has a repair logged:
  // their details are carried over and the wizard opens on the device step.
  function openFormForClient(ticket, checkinGroup) {
    openForm(null);
    app.addToCheckinGroup = checkinGroup || "";
    const name = ticket.customerName || "";
    $("intakeFormTitle").textContent = name ? `Add device for ${name}` : "Add device";
    $("fName").value = name;
    $("fPhone").value = ticket.phone || "";
    $("fEmail").value = ticket.email || "";
    setFormStep(2);
    focusUnlessTouch($("fDevice"));
  }

  function closeForm() {
    $("intakeFormModal").hidden = true;
    app.editingId = null;
    app.editingDeviceColor = "";
    setQuickLogMode(false);
    clearFormDevices();
    resetPendingFormMedia();
  }
  $("fDevice").addEventListener("input", () => {
    updateInventoryOptions($("fInventoryItem").value);
    app.priceChoices = {};
    refreshPriceSuggestion({ apply: true });
  });

  $("newIntakeBtn").addEventListener("click", () => openForm(null));

  // A refresh (or lost power) mid-way through Log device keeps what was typed:
  // assets/form-drafts.js saves the plain fields; this adds the parts that
  // aren't (issue chips, accessories, payment method, devices already added,
  // which step). Photos and videos can't be kept — they're added again.
  (window.RPC_DRAFT_HOOKS = window.RPC_DRAFT_HOOKS || {}).intakeFormModal = {
    capture() {
      if (app.formStep === 3) syncPaymentCardsToFormDevices();
      return {
        step: app.formStep,
        issues: buildIssuesString(),
        accessories: readAccessoryPicker($("fAccessories")),
        payMethod: app.formPaymentMethod,
        devices: app.formDevices.map(({ media, ...device }) => device),
      };
    },
    apply(data) {
      if (!data) return;
      if (data.issues) setIssueTags(data.issues);
      if (data.accessories) renderAccessoryPicker($("fAccessories"), data.accessories);
      if (data.payMethod) setFormPaymentMethod(data.payMethod);
      if (Array.isArray(data.devices) && data.devices.length && !app.editingId) {
        app.formDevices = data.devices.map((device) => ({ ...device, media: [] }));
        renderAddedDevices();
      }
      refreshPaymentMethodField();
      if (data.step > 1 && data.step < 4) setFormStep(data.step);
      // Filling the device box in opens its suggestion list; nobody asked for that.
      const suggestions = $("fDeviceDropdown");
      if (suggestions) suggestions.hidden = true;
    },
    // Once saved the form shows its success screen: nothing left to keep.
    suppress: () => app.formStep === 4,
    reset() { openForm(app.editingId ? app.TICKETS.find((t) => t.id === app.editingId) || null : null); },
  };
  function setFormStep(step) {
    // Leaving the payment step: capture any edits made in the per-device
    // payment cards before they're rebuilt or hidden.
    if (app.formStep === 3 && step !== 3) syncPaymentCardsToFormDevices();
    app.formStep = step;
    app.maxStepReached = Math.max(app.maxStepReached, step);
    document.querySelectorAll("[data-form-step]").forEach((panel) => {
      panel.hidden = Number(panel.dataset.formStep) !== step;
    });
    // Clickable now: every already-visited step, plus the one step ahead
    // (clicking it validates the current step first, same as Continue).
    const nextReachable = app.quickLogMode && step === 1 ? 3 : Math.min(step + 1, 3);
    document.querySelectorAll("[data-progress-step]").forEach((indicator) => {
      const indicatorStep = Number(indicator.dataset.progressStep);
      indicator.classList.toggle("active", indicatorStep === step);
      indicator.classList.toggle("complete", indicatorStep < step);
      indicator.disabled = step === 4 || !(indicatorStep <= app.maxStepReached || indicatorStep === nextReachable);
    });
    document.querySelectorAll(".form-progress-line").forEach((line, index) => {
      line.classList.toggle("complete", index < step - 1);
    });
    const isComplete = step === 4;
    $("previousFormStep").hidden = step === 1 || isComplete;
    $("nextFormStep").hidden = step >= 3;
    $("saveForm").hidden = step !== 3;
    $("cancelForm").hidden = isComplete;
    $("doneForm").hidden = !isComplete;
    $("formError").hidden = true;
    if (step === 3) {
      renderPaymentCards();
      refreshPaymentMethodField();
      refreshCheckinInvoiceField();
      // Safety net: if the cost is still blank (or auto-filled) on arrival,
      // fill it from the price list now rather than relying on the earlier
      // device/issue events having fired with the list already loaded.
      refreshPriceSuggestion({ apply: !app.editingId });
    }
  }

  // Clicking a step number jumps straight there: backward or to any
  // already-visited step always works; moving to the next not-yet-seen
  // step still validates the current one first (same as Continue).
  function goToStep(target) {
    if (app.formStep === 4 || target === app.formStep) return;
    if (app.quickLogMode && target === 2) return;
    if (target < app.formStep || target <= app.maxStepReached) {
      setFormStep(target);
    } else if (target === app.formStep + 1 || (app.quickLogMode && app.formStep === 1 && target === 3)) {
      if (!validateFormStep(app.formStep)) return;
      setFormStep(target);
    } else {
      return;
    }
    const firstField = document.querySelector(`[data-form-step="${app.formStep}"] input, [data-form-step="${app.formStep}"] select, [data-form-step="${app.formStep}"] button`);
    if (firstField) firstField.focus();
  }
  document.querySelectorAll("[data-progress-step]").forEach((btn) => {
    btn.addEventListener("click", () => goToStep(Number(btn.dataset.progressStep)));
  });

  function customerFieldsError() {
    const name = $("fName").value.trim();
    const phone = $("fPhone").value.trim();
    const email = $("fEmail").value.trim();
    if (!name || !phone || !email) return "Enter the client's name, phone, and email.";
    if (!$("fEmail").checkValidity()) return "Enter a valid email address for the invoice.";
    return null;
  }

  /** The stock part chosen on the form — none while the picker is hidden. */
  function formInventoryItemKey() {
    return INVENTORY_PICKER_ENABLED ? $("fInventoryItem").value : "";
  }

  // A new check-in has to say what the client left with the device (even if
  // it's "Nothing"); an edit only has to be complete if Other is ticked.
  function deviceColorError() {
    if ($("fDeviceColor").value.trim()) return "";
    if (app.editingId && !app.editingDeviceColor) return "";
    return "Enter the device color.";
  }

  function formAccessoriesError() {
    const picker = $("fAccessories");
    if (accessoryOtherMissing(picker)) return "Describe what else the client left, or untick Other.";
    if (!app.editingId && !app.quickLogMode && !readAccessoryPicker(picker)) {
      return "Ask what the client left with the device — tap Nothing if they kept everything.";
    }
    return "";
  }

  function validateFormStep(step) {
    const err = $("formError");
    if (step === 1) {
      const message = customerFieldsError();
      if (message) err.textContent = message;
      else return true;
    } else if (step === 2 && app.formDevices.length && pendingDeviceIsBlank()) {
      // A second device is optional — nothing typed for it and at least one
      // device is already added, so there's nothing left to validate here.
      return true;
    } else if (step === 2 && !$("fDevice").value.trim()) {
      err.textContent = "Enter the device model.";
    } else if (step === 2 && deviceColorError()) {
      err.textContent = deviceColorError();
    } else if (step === 2 && !buildIssuesString()) {
      err.textContent = "Select at least one issue.";
    } else if (step === 2 && formAccessoriesError()) {
      err.textContent = formAccessoriesError();
    } else if (step === 3 && (!$("fRepairCost").checkValidity() || !$("fAmountPaid").checkValidity())) {
      err.textContent = "Enter valid non-negative payment amounts.";
    } else {
      return true;
    }
    err.hidden = false;
    return false;
  }

  $("nextFormStep").addEventListener("click", () => {
    if (!validateFormStep(app.formStep)) return;
    setFormStep(app.quickLogMode && app.formStep === 1 ? 3 : app.formStep + 1);
    const firstField = document.querySelector(`[data-form-step="${app.formStep}"] input, [data-form-step="${app.formStep}"] select, [data-form-step="${app.formStep}"] button`);
    if (firstField) firstField.focus();
  });
  $("previousFormStep").addEventListener("click", () => setFormStep(app.quickLogMode && app.formStep === 3 ? 1 : app.formStep - 1));
  $("cancelForm").addEventListener("click", closeForm);
  $("doneForm").addEventListener("click", closeForm);
  $("fSendInvoice").addEventListener("change", () => {
    const field = $("fInvoiceDelivery").closest(".invoice-delivery-field");
    if (field) field.hidden = !$("fSendInvoice").checked;
  });
  $("closeIntakeFormModal").addEventListener("click", closeForm);

  // A quick-log form is opened over the Prices view. On phone-sized screens,
  // a deliberate left swipe is another way to dismiss it and return to the
  // price list without changing tabs.
  let formSwipeStart = null;
  $("intakeFormModal").addEventListener("touchstart", (e) => {
    if (!window.matchMedia("(max-width: 559px)").matches) return;
    const touch = e.changedTouches[0];
    formSwipeStart = { x: touch.clientX, y: touch.clientY };
  }, { passive: true });
  $("intakeFormModal").addEventListener("touchend", (e) => {
    if (!formSwipeStart || !window.matchMedia("(max-width: 559px)").matches) return;
    const touch = e.changedTouches[0];
    const horizontalDistance = touch.clientX - formSwipeStart.x;
    const verticalDistance = touch.clientY - formSwipeStart.y;
    formSwipeStart = null;
    if (horizontalDistance <= -72 && Math.abs(horizontalDistance) > Math.abs(verticalDistance) * 1.25) {
      closeForm();
    }
  }, { passive: true });
  $("intakeFormModal").addEventListener("touchcancel", () => { formSwipeStart = null; }, { passive: true });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("intakeFormModal").hidden) closeForm();
  });

  // ---- Log device straight from a price row ---------------------------------
  // assets/app.js dispatches this when staff click/tap a repair price on the
  // Prices tab, so they don't have to re-type the model or hunt for the
  // matching issue tag — just confirm the customer and save.
  const REPAIR_TYPE_TO_ISSUE = [
    [/screen|lcd|display/i, "Screen Cracked / Broken"],
    [/battery/i, "Battery Issue"],
    [/charg/i, "Charging Port"],
    [/power/i, "Won't Power On"],
    [/water/i, "Water Damage"],
    [/camera/i, "Camera Issue"],
    [/speaker|mic/i, "Speaker / Mic Issue"],
    [/back glass|housing/i, "Back Glass Cracked"],
    [/software|restore|unlock/i, "Software Issue"],
    [/diagnos/i, "Diagnostic Needed"],
  ];
  function guessIssueFromRepairType(type) {
    const hit = REPAIR_TYPE_TO_ISSUE.find(([re]) => re.test(type || ""));
    return hit ? hit[1] : null;
  }

  // Prefills and opens the Log device wizard for a repair picked on the
  // Prices tab: device, matched issue, and the quoted repair cost are all
  // filled in. Staff enter the client details, device color, and amount paid.
  function applyLogDevicePrefill(detail) {
    const { device, repairType, price, priceValue } = detail || {};
    openForm(null);
    $("fDevice").value = device || "";
    const issue = guessIssueFromRepairType(repairType);
    // The exact price row tapped (Soft OLED, not Incell), so the part linked
    // to it is the one Check In picks.
    if (issue && repairType) app.priceChoices[issue] = repairType;
    setIssueTags(issue || (repairType ? "Other: " + repairType : ""));
    if (priceValue != null) $("fRepairCost").value = priceValue;
    loadInventoryForForm().then(() => updateInventoryOptions("")).catch(() => {});
    setQuickLogMode(true);
    $("quotedPriceSummary").textContent = `Quoted ${price || (priceValue != null ? "$" + priceValue : "—")} — ${repairType || device || ""}`;
    focusUnlessTouch($("fName"));
  }

  window.addEventListener("rpc-log-device", (e) => {
    const detail = e.detail || {};
    if (!isConfigured()) {
      app.pendingLogDevice = detail;
      toast("Set up the Check In PIN from the Repairs tab before logging a device.");
      return;
    }
    applyLogDevicePrefill(detail);
  });

  return {
    accessoryItemLabel, accessoryItems, accessoryOtherMissing, accessoryPickerHtml,
    accessoryTagHtml, applyLogDevicePrefill, bindAccessoryTag, buildIssuesString, closeForm,
    confirmAccessoriesReturned, customerFieldsError, deviceColorError, formAccessoriesError,
    formAmountCollected, formInventoryItemKey, handleAccessoryClick, hasAccessoriesToReturn,
    joinIssues, noteAccessoriesReturned, openForm, openFormForClient, parseIssuesString,
    pendingDeviceIsBlank, readAccessoryPicker, renderAddedDevices, renderPaymentCards, setFormStep,
    sizeAccessoryDetails,
  };
};

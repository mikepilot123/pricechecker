/* ============================================================
   Supplier Contact List — who the shop buys from and how to reach them.
   Server: lib/supplier-contacts.js through api/intake.js. Sorin can add,
   update and remove the same contacts (lib/orin/change-tools.js) and calls
   window.RPC_SUPPLIER_CONTACTS_RELOAD so this page shows the change at once.
   ============================================================ */
(function () {
  "use strict";
  const INTAKE_URL = "https://pricechecker-cyan.vercel.app/api/intake";
  const LS_PIN = "rpc_intake_pin";
  const FIELDS = ["company", "contactName", "phone", "whatsapp", "email", "website", "address", "supplies", "notes"];
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pin = () => { try { return localStorage.getItem(LS_PIN) || ""; } catch (_) { return ""; } };

  let contacts = [];
  let loaded = false;
  let bound = false;
  let editingId = "";
  let loadSeq = 0;

  async function api(payload) {
    const res = await fetch(INTAKE_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(Object.assign({ pin: pin() }, payload)),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "Request failed");
    return data;
  }

  function setStatus(state, text) {
    const dot = $("scStatusDot");
    if (dot) { dot.classList.remove("live", "stale", "error"); dot.classList.add(state); }
    if ($("scUpdated")) $("scUpdated").textContent = text;
  }

  // Links that open the phone, the mailbox, WhatsApp or the website.
  const digits = (v) => String(v || "").replace(/\D/g, "");
  const webHref = (v) => (/^https?:\/\//i.test(v) ? v : "https://" + v);
  function line(label, html) { return html ? `<div class="sc-line"><span class="sc-label">${label}</span><span class="sc-value">${html}</span></div>` : ""; }
  function cardHtml(c) {
    const phone = c.phone ? `<a href="tel:${esc(c.phone.replace(/[^\d+]/g, ""))}">${esc(c.phone)}</a>` : "";
    const whatsapp = c.whatsapp ? `<a href="https://wa.me/${esc(digits(c.whatsapp))}" target="_blank" rel="noopener">${esc(c.whatsapp)}</a>` : "";
    const email = c.email ? `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a>` : "";
    const site = c.website ? `<a href="${esc(webHref(c.website))}" target="_blank" rel="noopener">${esc(c.website.replace(/^https?:\/\//i, ""))}</a>` : "";
    return `<article class="sc-card" data-id="${esc(c.id)}">
      <div class="sc-card-head">
        <div>
          <h3 class="sc-company">${esc(c.company)}</h3>
          ${c.contactName ? `<p class="sc-person">${esc(c.contactName)}</p>` : ""}
        </div>
        <div class="sc-actions">
          <button type="button" class="ghost-btn" data-sc-edit="${esc(c.id)}">Edit</button>
          <button type="button" class="ghost-btn sc-remove" data-sc-remove="${esc(c.id)}">Remove</button>
        </div>
      </div>
      ${line("Phone", phone)}${line("WhatsApp", whatsapp)}${line("Email", email)}${line("Website", site)}
      ${line("Address", esc(c.address))}${line("Supplies", esc(c.supplies))}
      ${c.notes ? `<p class="sc-notes">${esc(c.notes)}</p>` : ""}
    </article>`;
  }

  function render() {
    const query = ($("scSearch")?.value || "").trim().toLowerCase();
    const words = query.split(/\s+/).filter(Boolean);
    const shown = words.length
      ? contacts.filter((c) => { const hay = (FIELDS.map((f) => c[f]).join(" ") + " " + digits(c.phone) + " " + digits(c.whatsapp)).toLowerCase(); return words.every((w) => hay.includes(w)); })
      : contacts;
    $("scClear").hidden = !query;
    $("scCount").textContent = contacts.length ? `${shown.length} of ${contacts.length} supplier${contacts.length === 1 ? "" : "s"}` : "";
    $("scList").innerHTML = shown.length
      ? shown.map(cardHtml).join("")
      : `<p class="sc-empty">${contacts.length ? "No supplier matches that search." : "No suppliers yet. Add one with the button above, or ask Sorin: “add Digicel as a supplier, phone 868-555-0100”."}</p>`;
  }

  async function load({ quiet = false } = {}) {
    const seq = ++loadSeq;
    if (!quiet && !loaded) setStatus("stale", "Loading suppliers…");
    try {
      const data = await api({ action: "listSupplierContacts" });
      if (seq !== loadSeq) return;
      contacts = data.contacts || [];
      loaded = true;
      setStatus("live", contacts.length ? "Up to date" : "No suppliers yet");
      render();
    } catch (err) {
      if (seq !== loadSeq) return;
      setStatus("error", "Couldn't load suppliers — " + (err.message || err));
    }
  }

  // ---- add / edit ---------------------------------------------------------------
  const ids = { company: "scCompany", contactName: "scContactName", phone: "scPhone", whatsapp: "scWhatsapp", email: "scEmail", website: "scWebsite", address: "scAddress", supplies: "scSupplies", notes: "scNotes" };
  function showError(message) { const el = $("scFormError"); el.textContent = message || ""; el.hidden = !message; }
  function openForm(contact) {
    editingId = contact ? contact.id : "";
    $("scFormTitle").textContent = contact ? "Edit supplier" : "Add supplier";
    $("scSave").textContent = contact ? "Save changes" : "Save supplier";
    for (const f of FIELDS) $(ids[f]).value = contact ? contact[f] || "" : "";
    showError("");
    $("scFormModal").hidden = false;
    setTimeout(() => $(ids.company).focus(), 30);
  }
  function closeForm() { $("scFormModal").hidden = true; editingId = ""; }

  async function save() {
    const payload = Object.fromEntries(FIELDS.map((f) => [f, $(ids[f]).value.trim()]));
    if (!payload.company) { showError("Enter the company name."); $(ids.company).focus(); return; }
    const button = $("scSave");
    button.disabled = true;
    showError("");
    try {
      await api(editingId ? { action: "updateSupplierContact", id: editingId, ...payload } : { action: "addSupplierContact", ...payload });
      closeForm();
      window.RPC_TOAST?.(editingId ? "Supplier updated." : "Supplier added.");
      await load({ quiet: true });
    } catch (err) {
      showError(err.message || String(err));
    } finally {
      button.disabled = false;
    }
  }

  async function remove(id) {
    const contact = contacts.find((c) => c.id === id);
    if (!contact || !window.confirm(`Remove ${contact.company} from the Supplier Contact List?`)) return;
    try {
      await api({ action: "deleteSupplierContact", id });
      window.RPC_TOAST?.(`${contact.company} removed.`);
      await load({ quiet: true });
    } catch (err) {
      window.RPC_TOAST?.("Couldn't remove it — " + (err.message || err));
    }
  }

  function bind() {
    if (bound) return;
    bound = true;
    $("scNew").addEventListener("click", () => openForm(null));
    $("scRefresh").addEventListener("click", () => load());
    $("scSearch").addEventListener("input", render);
    $("scClear").addEventListener("click", () => { $("scSearch").value = ""; render(); $("scSearch").focus(); });
    $("scList").addEventListener("click", (e) => {
      const edit = e.target.closest("[data-sc-edit]");
      if (edit) { openForm(contacts.find((c) => c.id === edit.dataset.scEdit)); return; }
      const del = e.target.closest("[data-sc-remove]");
      if (del) remove(del.dataset.scRemove);
    });
    $("scSave").addEventListener("click", save);
    $("scCancel").addEventListener("click", closeForm);
    $("scCloseForm").addEventListener("click", closeForm);
    $("scForm").addEventListener("submit", (e) => e.preventDefault());
    // Enter saves from any single-line box; Esc closes.
    $("scFormModal").addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeForm();
      else if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); save(); }
    });
    $("scFormModal").addEventListener("mousedown", (e) => { if (e.target === $("scFormModal")) closeForm(); });
  }

  window.addEventListener("rpc-enter-supplier-contacts", () => { bind(); load({ quiet: loaded }); });
  // Sorin changed the list (assets/orin.js).
  window.RPC_SUPPLIER_CONTACTS_RELOAD = () => { bind(); return load({ quiet: true }); };
})();

/* ============================================================
   Device check-in — log devices, select one or more issues, track
   status, and keep a timestamped activity log of every change.
   Talks to a Vercel serverless API (api/intake.js) backed by Postgres,
   which mirrors the old Google Apps Script backend's request/response
   shape exactly.

   The API URL is fixed below (it's not secret on its own — every
   request still requires the team PIN, checked server-side). Only the
   PIN is entered once per browser and exchanged for a signed browser
   credential. The actual PIN is not retained on the device.
   ============================================================ */

(function () {
  // Stable production alias for the Vercel project (auto-updates on every
  // push to main) — update if the project or domain ever changes.
    const SCRIPT_URL = "https://pricechecker-cyan.vercel.app/api/intake";
    const INVENTORY_URL = "https://pricechecker-cyan.vercel.app/api/inventory";
  const MEDIA_UPLOAD_URL = "https://pricechecker-cyan.vercel.app/api/media-upload";
  const INVOICE_URL = "https://pricechecker-cyan.vercel.app/api/invoice";
  // Ticket media now uploads straight to Cloudflare R2 via a presigned PUT
  // URL (api/media-upload.js issues it) instead of Vercel Blob's client
  // helper — no CDN-loaded library needed, it's a plain fetch() PUT.
  const MEDIA_MAX_BYTES = 50 * 1024 * 1024; // mirror api/media-upload.js's authoritative cap
  const MEDIA_ALLOWED_TYPES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
    "video/mp4",
    "video/quicktime",
    "video/webm",
    "application/pdf",
  ]);
  const MEDIA_PDF_MAX_BYTES = 25 * 1024 * 1024; // mirror api/media-upload.js
  const MEDIA_DIRECT_MAX_BYTES = 3 * 1024 * 1024; // api/media-upload.js MAX_DIRECT_BYTES
  // A file's kind on a repair: PDFs (receipts, quotes, reports) sit beside photos and videos.
  const mediaKind = (file) => (file.type === "application/pdf" || /\.pdf$/i.test(file.name || "") ? "pdf" : file.type.startsWith("video/") ? "video" : "photo");
  const mediaKindLabel = (type) => (type === "pdf" ? "PDF" : type === "video" ? "video" : "photo");
  // Photos and videos open in the viewer; PDFs open in their own tab.
  const viewableMedia = (items) => (items || []).filter((m) => m && m.type !== "pdf");
  function pdfTileHtml(name) {
    return `<span class="ticket-media-pdf"><svg class="icon" aria-hidden="true"><use href="#i-invoice"></use></svg><span class="ticket-media-pdf-tag">PDF</span><span class="ticket-media-pdf-name">${esc(name || "Document.pdf")}</span></span>`;
  }

  // Status pipeline — keep in sync with apps-script/Code.gs STATUSES.
  // No fix: the device either still waits for the client, or they've
  // collected it (which moves it to Completed Repairs → No Fix, like the
  // older plain "No Fix" status that existing repairs may still have).
  const NO_FIX_TO_COLLECT = "No Fix - Client to Collect";
  const NO_FIX_COLLECTED = "No Fix - Client Collected";
  // Done and gone from the Repairs list (Completed Repairs tab instead).
  const COMPLETED_STATUSES = new Set(["Picked Up", "No Fix", NO_FIX_COLLECTED]);
  const NO_FIX_DONE_STATUSES = new Set(["No Fix", NO_FIX_COLLECTED]);
  // The device leaves the shop: hand back what the client left, and settle
  // what's owed (repair, or the diagnostic fee for a no fix).
  const HANDOVER_STATUSES = new Set(["Picked Up", NO_FIX_COLLECTED]);

  const STATUSES = [
    "Received",
    "Diagnosing",
    "Waiting for Parts",
    "Part to be Ordered",
    "Part Ordered",
    "In Progress",
    // Out to Ainsley's: waiting to be dropped off, then being repaired there.
    "To Be Dropped by Ainsley",
    "Being Repaired by Ainsley",
    // Out to Tyrone's: the same two steps.
    "To Be Dropped by Tyrone",
    "Being Repaired by Tyrone",
    "Repaired",
    "Checked Out - Waiting on Client",
    NO_FIX_TO_COLLECT,
    NO_FIX_COLLECTED,
    "Picked Up",
    "Cancelled",
  ];
  const STATUS_CLASS = {
    "Received": "st-received",
    "Diagnosing": "st-diagnosing",
    "Waiting for Parts": "st-parts",
    "Part to be Ordered": "st-parts-needed",
    "Part Ordered": "st-parts-ordered",
    "In Progress": "st-progress",
    "To Be Dropped by Ainsley": "st-drop-ainsley",
    "Being Repaired by Ainsley": "st-ainsley-repair",
    "To Be Dropped by Tyrone": "st-drop-tyrone",
    "Being Repaired by Tyrone": "st-tyrone-repair",
    "Repaired": "st-repaired",
    "Checked Out - Waiting on Client": "st-checked-out",
    "No Fix": "st-no-fix",
    [NO_FIX_TO_COLLECT]: "st-no-fix-collect",
    [NO_FIX_COLLECTED]: "st-no-fix",
    "Picked Up": "st-pickedup",
    "Cancelled": "st-cancelled",
  };
  // Shared with assets/diagnostics.js so its repair picker shows the same
  // status colours as the Repairs list.
  window.RPC_STATUS_CLASS = STATUS_CLASS;
  const ACTIVE_REPAIR_STATUSES = new Set([
    "Received",
    "Diagnosing",
    "Waiting for Parts",
    "Part to be Ordered",
    "Part Ordered",
    "In Progress",
    "To Be Dropped by Ainsley",
    "Being Repaired by Ainsley",
    "To Be Dropped by Tyrone",
    "Being Repaired by Tyrone",
  ]);
  // Every status where the repair is blocked on a part — keep in sync with
  // lib/tickets.js PARTS_STATUSES.
  const PARTS_STATUSES = new Set(["Waiting for Parts", "Part to be Ordered", "Part Ordered"]);
  // Repair-check "open for N days" alert only applies to tickets stuck in
  // one of these statuses — keep in sync with lib/tickets.js REPAIR_CHECK_STATUSES.
  const REPAIR_CHECK_ALERT_STATUSES = new Set(["Received", "Waiting for Parts"]);
  // "Stuck" means more than this many days since being logged — keep in
  // sync with lib/tickets.js REPAIR_CHECK_MIN_DAYS.
  const REPAIR_CHECK_ALERT_MIN_DAYS = 2;

  // Common issue presets — "Other" reveals a free-text field.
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

  // What a client may leave with the device. Asked on Check In's device step
  // and editable in the repair modal, so it goes back to them at pickup.
  // "Other" reveals a free-text field; NO_ACCESSORIES records that the
  // client kept everything (as opposed to "" — never asked).
  const ACCESSORIES = ["Charger", "Cable", "Case", "Bag", "SIM card", "Memory card", "Stylus", "Box", "Other"];
  const NO_ACCESSORIES = "None";

  // The "Inventory item used" picker on Check In's device step is hidden for
  // now. While it's off, a check-in never picks or deducts a stock part, and
  // editing a repair leaves the part it already has alone. Set to true (and
  // un-hide #fInventoryItemField in index.html) to bring it back.
  const INVENTORY_PICKER_ENABLED = false;

  const LS_PIN = "rpc_intake_pin";
  const BROWSER_CREDENTIAL_PREFIX = "rpcb1.";
  const DEFAULT_TECHNICIANS = ["Liana", "Michael", "Marcus"];

  const $ = (id) => document.getElementById(id);
  // Skip autofocus on touch devices so opening a form doesn't immediately
  // pop the on-screen keyboard and shove the layout around.
  const isTouchDevice = () => window.matchMedia("(pointer: coarse)").matches;
  const focusUnlessTouch = (el) => {
    if (el && !isTouchDevice()) el.focus();
  };

  // State
  let TICKETS = [];
  let TECHNICIANS = [];
  let CUSTOMERS = [];
  let customersLoadStarted = false;
  let statusFilter = "all";
  // Order and intake-date filter for the Repairs list. Kept per device, so
  // each counter screen or phone stays the way its user set it.
  const LS_REPAIRS_DATE = "rpc_repairs_date_view";
  const repairsDateView = (() => {
    const fallback = { sort: "newest", range: "all", from: "", to: "" };
    try { return Object.assign(fallback, JSON.parse(localStorage.getItem(LS_REPAIRS_DATE) || "{}")); } catch (_) { return fallback; }
  })();
  let editingId = null;
  // Color the repair being edited already had. Repairs logged before device
  // color was recorded can still be edited without one; everything else
  // needs it.
  let editingDeviceColor = "";
  let formStep = 1;
  // Ticket a new device is being added alongside (the "+" on a client's
  // repair card). Saved as checkinGroup so both stay on the same card.
  let addToCheckinGroup = "";
  // Highest step the user has validated their way to in this form session —
  // lets the progress-step numbers jump straight to any already-visited step.
  let maxStepReached = 1;
  // Devices already confirmed via "Add another device" for the client
  // currently being checked in — each becomes its own ticket on save.
  let formDevices = [];
  // One id per device being logged, kept across retries, so a save whose
  // answer was lost can be retried without logging the repair twice (the
  // server returns the one already saved — see addTicketOnce in lib/tickets.js).
  let currentDeviceRequestId = "";
  const newRequestId = () => "R" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  // True when the form was opened from a Prices-tab repair click — device and
  // issue are already known, so the wizard skips straight to Payment.
  let quickLogMode = false;
  let loadedOnce = false;
  // Which status sections are collapsed on the Repairs list, keyed by
  // status name — expanded by default, same as Parts Orders' shipment
  // groups (collapsedShipments there).
  const collapsedRepairStatuses = new Set();
  const REPAIR_STATUS_ORDER_KEY = "repair-status-order";
  // "Parts to order at top" switch on the Repairs list (on unless this
  // device turned it off): repairs waiting on a part jump to the top.
  const PIN_PARTS_KEY = "rpc_repairs_pin_parts";
  let pinPartsToTop = true;
  try { pinPartsToTop = localStorage.getItem(PIN_PARTS_KEY) !== "off"; } catch (_) {}
  let repairStatusOrder = (() => {
    try { return JSON.parse(localStorage.getItem(REPAIR_STATUS_ORDER_KEY) || "[]"); } catch { return []; }
  })();
  // If Check In is not configured yet, retain a price-row selection until the
  // user has manually connected the Check In tab.
  let pendingLogDevice = null;
  let technicianModalTicket = null;
  let statusModalTicket = null;
  let suppressTechnicianFocusOpen = false;
  let INVENTORY_ITEMS = [];
  let inventoryLoadPromise = null;

  // ---- Toasts ---------------------------------------------------------------
  // In-app notification strip replacing raw browser alert() popups. Exposed
  // as window.RPC_TOAST so the other per-view modules (appointments,
  // dashboard, …) can reuse it — this file loads before them.
  function toast(message, { tone = "error", duration = 6000 } = {}) {
    let box = document.getElementById("appToasts");
    if (!box) {
      box = document.createElement("div");
      box.id = "appToasts";
      box.className = "app-toasts";
      box.setAttribute("role", "status");
      box.setAttribute("aria-live", "polite");
      document.body.appendChild(box);
    }
    const el = document.createElement("div");
    el.className = `app-toast${tone === "error" ? " is-error" : ""}`;
    el.textContent = message;
    box.appendChild(el);
    setTimeout(() => {
      el.classList.add("is-leaving");
      setTimeout(() => el.remove(), 350);
    }, duration);
  }
  window.RPC_TOAST = toast;

  // ---- View navigation -----------------------------------------------------
  const navBtns = document.querySelectorAll(".nav-btn[data-target]");
  const settingsNavBtn = $("intakeSettings");
  const views = {
    dashboard: $("view-dashboard"),
    targets: $("view-targets"),
    leads: $("view-leads"),
    supplierContacts: $("view-supplierContacts"),
    appointments: $("view-appointments"),
    prices: $("view-prices"),
    partsOrders: $("view-partsOrders"),
    "parts-checker": $("view-parts-checker"),
    invoices: $("view-invoices"),
    intake: $("view-intake"),
    inventory: $("view-inventory"),
    account: $("view-account"),
    agenda: $("view-agenda"),
    reminders: $("view-reminders"),
    diagnostics: $("view-diagnostics"),
    pendingExpenses: $("view-pendingExpenses"),
    orin: $("view-orin"),
    intel: $("view-intel"),
  };
  function setActiveNav(target) {
    navBtns.forEach((b) => {
      const active = b.dataset.target === target;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    });
    if (settingsNavBtn) settingsNavBtn.classList.toggle("active", target === "settings");
    // Phone bottom bar mirrors the same state; anything it doesn't list
    // lives behind "More", so that tab lights up instead.
    let bottomMatched = false;
    document.querySelectorAll(".bottom-nav-btn[data-bottom-target]").forEach((b) => {
      const active = b.dataset.bottomTarget === target;
      bottomMatched = bottomMatched || active;
      b.classList.toggle("active", active);
      if (active) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    $("bottomNavMore")?.classList.toggle("active", !bottomMatched);
  }
  function showView(target) {
    Object.entries(views).forEach(([k, v]) => (v.hidden = k !== target));
  }
  const LS_LAST_VIEW = "rpc_last_view";
  function navigateTo(target) {
    // Sorin answers in the context of where you came from (assets/orin.js).
    const previousView = window.RPC_CURRENT_VIEW || "";
    // A section the owner has hidden on this device (assets/device-access.js)
    // can't be opened from anywhere — a nav button, a link, the saved last view.
    if (window.RPC_DEVICE_ACCESS?.blocksView(target)) target = "prices";
    // Expenses used to be a top-level tab and is now a panel under Account.
    // Keep the old name working: it's stored in localStorage as the last view
    // on every device that has used the app so far.
    if (target === "expenses") {
      navigateTo("account");
      setAccountPanel("expenses");
      return;
    }
    setActiveNav(target);
    showView(target);
    try { localStorage.setItem(LS_LAST_VIEW, target); } catch (_) {}
    if (target === "dashboard") window.dispatchEvent(new Event("rpc-enter-dashboard"));
    if (target === "targets") window.dispatchEvent(new Event("rpc-enter-targets"));
    if (target === "leads") window.dispatchEvent(new Event("rpc-enter-leads"));
    if (target === "supplierContacts") window.dispatchEvent(new Event("rpc-enter-supplier-contacts"));
    if (target === "appointments") window.dispatchEvent(new Event("rpc-enter-appointments"));
    if (target === "partsOrders") window.dispatchEvent(new Event("rpc-enter-parts-orders"));
    if (target === "parts-checker") window.dispatchEvent(new Event("rpc-enter-parts-checker"));
    if (target === "invoices") window.dispatchEvent(new Event("rpc-enter-invoices"));
    if (target === "intake") enterIntake();
    if (target === "inventory") window.dispatchEvent(new Event("rpc-enter-inventory"));
    if (target === "account") window.dispatchEvent(new Event("rpc-enter-account"));
    if (target === "agenda") window.dispatchEvent(new Event("rpc-enter-agenda"));
    if (target === "reminders") window.dispatchEvent(new Event("rpc-enter-reminders"));
    if (target === "diagnostics") window.dispatchEvent(new Event("rpc-enter-diagnostics"));
    if (target === "pendingExpenses") window.dispatchEvent(new Event("rpc-enter-pending-expenses"));
    if (target === "intel") window.dispatchEvent(new Event("rpc-enter-intel"));
    if (target === "orin") window.dispatchEvent(new CustomEvent("rpc-enter-orin", { detail: window.RPC_ORIN_CONTEXT || { view: previousView } }));
    window.RPC_CURRENT_VIEW = target;
    window.dispatchEvent(new CustomEvent("rpc-view-change", { detail: target }));
  }
  window.RPC_SHOW_VIEW = navigateTo;
  navBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateTo(btn.dataset.target);
      const mobileRepairParent = btn.dataset.target === "intake"
        && window.matchMedia("(max-width: 899.98px)").matches
        && document.body.classList.contains("nav-open");
      if (mobileRepairParent) return;
      closeNavDrawer();
    });
  });
  // Restore whichever tab was open last time, once every module further down
  // the script list (dashboard.js, appointments.js, ...) has registered its
  // "rpc-enter-*" listener — DOMContentLoaded fires after all of them run.
  document.addEventListener("DOMContentLoaded", () => {
    let saved = null;
    try { saved = localStorage.getItem(LS_LAST_VIEW); } catch (_) {}
    if (saved && views[saved]) navigateTo(saved);
  });

  // ---- Mobile nav drawer ----------------------------------------------------
  const navMenuToggle = $("navMenuToggle");
  const navBackdrop = $("navBackdrop");
  const navDrawerClose = $("navDrawerClose");
  function openNavDrawer() {
    document.body.classList.add("nav-open");
    if (navBackdrop) navBackdrop.hidden = false;
    navMenuToggle?.setAttribute("aria-expanded", "true");
    $("bottomNavMore")?.setAttribute("aria-expanded", "true");
  }
  function closeNavDrawer() {
    document.body.classList.remove("nav-open");
    navMenuToggle?.setAttribute("aria-expanded", "false");
    $("bottomNavMore")?.setAttribute("aria-expanded", "false");
    if (navBackdrop) setTimeout(() => navBackdrop.hidden = true, 250);
  }
  navMenuToggle?.addEventListener("click", () => {
    document.body.classList.contains("nav-open") ? closeNavDrawer() : openNavDrawer();
  });
  navBackdrop?.addEventListener("click", closeNavDrawer);

  // ---- Phone bottom bar -----------------------------------------------------
  document.querySelectorAll(".bottom-nav-btn[data-bottom-target]").forEach((btn) => {
    btn.addEventListener("click", () => {
      closeNavDrawer();
      navigateTo(btn.dataset.bottomTarget);
    });
  });
  $("bottomNavMore")?.addEventListener("click", () => {
    document.body.classList.contains("nav-open") ? closeNavDrawer() : openNavDrawer();
  });
  // "Log device" is the Repairs tab's primary action, not a separate view:
  // go to Repairs and press its button, so setup/PIN gating stays in one place.
  $("bottomNavLog")?.addEventListener("click", () => {
    closeNavDrawer();
    navigateTo("intake");
    if (!isConfigured()) return;
    $("newIntakeBtn")?.click();
  });
  navDrawerClose?.addEventListener("click", closeNavDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeNavDrawer();
  });

  // ---- Config --------------------------------------------------------------
  const getCfg = () => ({
    url: SCRIPT_URL,
    pin: localStorage.getItem(LS_PIN) || "",
  });
  const isConfigured = () => !!getCfg().pin;
  const isBrowserCredential = (value) => String(value || "").startsWith(BROWSER_CREDENTIAL_PREFIX);

  // Migrate browsers that still have the old raw-PIN setting. The existing
  // PIN continues to work while this one-time exchange is in flight, so no
  // other view is held up and the user is not asked to sign in again.
  async function upgradeStoredPinToBrowserCredential() {
    const saved = getCfg().pin;
    if (!saved || isBrowserCredential(saved)) return;
    try {
      const registration = await api({ action: "registerBrowser" }, { url: SCRIPT_URL, pin: saved });
      if (registration.ok && registration.credential) {
        localStorage.setItem(LS_PIN, registration.credential);
        window.RPC_DEVICE_ACCESS?.signedIn();
      }
    } catch (_) {
      // Keep the old PIN in place; a temporary network failure should never
      // sign a working device out.
    }
  }

  // ---- Settings sub-tabs -----------------------------------------------------
  // General / Technicians / Customers / Prices, so a page that used to be one
  // long scroll of unrelated sections reads as separate destinations. Same
  // subnav pattern as Appointments/Targets (.appt-subnav / .appt-panel).
  function setSettingsPanel(panel) {
    document.querySelectorAll("[data-settings-panel-section]").forEach((section) => {
      section.hidden = section.dataset.settingsPanelSection !== panel;
    });
    if (panel === "email") window.dispatchEvent(new Event("rpc-enter-email-settings"));
    if (panel === "failures") loadSaveFailures();
    if (panel === "zoho") window.dispatchEvent(new Event("rpc-enter-zoho-settings"));
    document.querySelectorAll(".appt-subnav-btn[data-settings-panel]").forEach((btn) => {
      const active = btn.dataset.settingsPanel === panel;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
  }
  document.querySelectorAll(".appt-subnav-btn[data-settings-panel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      // From the sidebar/drawer this may be clicked while another tab is
      // showing — open Settings first so the section is actually visible.
      if (!settingsMode || $("intakeSetup").hidden || $("view-intake").hidden) settingsNavBtn?.click();
      setSettingsPanel(btn.dataset.settingsPanel);
    });
  });
  // Settings → Failed saves: saves that failed on the server, or that never
  // reached it (reported by the device later). Each keeps what was being
  // saved (PIN removed), so it can be re-entered.
  async function loadSaveFailures() {
    const list = $("saveFailuresList");
    if (!list) return;
    list.innerHTML = `<p class="ops-empty">Loading…</p>`;
    try {
      const res = await api({ action: "listSaveFailures", limit: 100 });
      if (!res.ok) throw new Error(res.error || "Rejected");
      const failures = res.failures || [];
      if (!failures.length) {
        list.innerHTML = `<p class="ops-empty">No failed saves recorded. 🎉</p>`;
        return;
      }
      list.innerHTML = failures.map((f) => {
        const b = f.body || {};
        const what = [b.customerName || b.client || b.billTo?.name, b.device, b.id ? "#" + b.id : ""].filter(Boolean).join(" · ");
        return `<details class="save-failure">
          <summary>
            <span class="save-failure-when">${esc(fmtDate(f.at))}</span>
            <span class="save-failure-what"><strong>${esc(f.action || "save")}</strong>${what ? " — " + esc(what) : ""}</span>
            <span class="save-failure-source ${f.source === "client" ? "is-client" : ""}">${f.source === "client" ? "Never reached the server" : "Failed on the server"}</span>
          </summary>
          <p class="save-failure-error">${esc(f.error)}</p>
          <p class="field-hint">${esc(f.route)} · ${esc(f.method)}${f.deviceId ? " · device " + esc(String(f.deviceId).slice(0, 10)) : ""}</p>
          <pre class="save-failure-body">${esc(JSON.stringify(f.body, null, 2))}</pre>
        </details>`;
      }).join("");
    } catch (e) {
      list.innerHTML = `<p class="field-error">Couldn't load failed saves: ${esc(e.message)}</p>`;
    }
  }
  $("saveFailuresRefresh")?.addEventListener("click", loadSaveFailures);

  // Jump straight to a Settings section (e.g. "Link an email account").
  window.RPC_OPEN_SETTINGS_PANEL = (panel) => {
    settingsNavBtn?.click();
    setSettingsPanel(panel);
  };

  // ---- Account sub-tabs ------------------------------------------------------
  // Expenses / Bank account (balance). Sidebar's "Account sections" group on
  // desktop, in-page pill row on mobile — same split as Appointments/Targets.
  function setAccountPanel(panel) {
    if (window.RPC_DEVICE_ACCESS?.blocksView("account")) return;
    document.querySelectorAll("[data-account-panel-section]").forEach((section) => {
      section.hidden = section.dataset.accountPanelSection !== panel;
    });
    document.querySelectorAll(".appt-subnav-btn[data-account-panel]").forEach((btn) => {
      const active = btn.dataset.accountPanel === panel;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    // Expenses loads on the event it has always loaded on; Bank account gets
    // its own so assets/account.js can refresh what's on screen.
    if (panel === "expenses") window.dispatchEvent(new Event("rpc-enter-expenses"));
    else window.dispatchEvent(new CustomEvent("rpc-account-panel", { detail: { panel } }));
  }
  window.RPC_ACCOUNT_PANEL = setAccountPanel;
  document.querySelectorAll(".appt-subnav-btn[data-account-panel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateTo("account");
      setAccountPanel(btn.dataset.accountPanel);
      closeNavDrawer();
    });
  });

  // ---- Repairs sub-tabs -------------------------------------------------------
  // "Existing repairs" (in progress) / "Completed Repairs" (was its own top-level
  // nav item — merged in here as a second sub-tab, same as Appointments'
  // Create/View split). Switching to "completed" re-fires the load that used to
  // run on navigating to the standalone view, so both halves (check-in tickets
  // here, appointments in assets/appointments.js) stay fresh.
  //
  function setRepairsPanel(panel) {
    document.querySelectorAll("[data-repairs-panel-section]").forEach((section) => {
      section.hidden = section.dataset.repairsPanelSection !== panel;
    });
    // Devices Under Warranty sits under Completed Repairs; while it's open,
    // Completed Repairs shows as its (open) parent.
    const parent = document.querySelector(`.appt-subnav-btn[data-repairs-panel="${panel}"]`)?.dataset.subnavParent || "";
    document.querySelectorAll(".appt-subnav-btn[data-repairs-panel]").forEach((btn) => {
      const active = btn.dataset.repairsPanel === panel;
      btn.classList.toggle("active", active);
      btn.classList.toggle("is-parent-of-active", btn.dataset.repairsPanel === parent);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    if (panel === "completed") window.dispatchEvent(new Event("rpc-enter-completed-repairs"));
    if (panel === "warranty") window.dispatchEvent(new Event("rpc-enter-warranty"));
  }
  document.querySelectorAll(".appt-subnav-btn[data-repairs-panel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateTo("intake");
      setRepairsPanel(btn.dataset.repairsPanel);
      closeNavDrawer();
    });
  });

  // ---- Parts orders sub-tabs ----------------------------------------------------
  // "Orders" (the shipments table) / "Smart restock" (reorder suggestions,
  // assets/restock.js — loads when its sub-tab opens).
  function setPartsPanel(panel) {
    document.querySelectorAll("[data-parts-panel-section]").forEach((section) => {
      section.hidden = section.dataset.partsPanelSection !== panel;
    });
    document.querySelectorAll(".appt-subnav-btn[data-parts-panel]").forEach((btn) => {
      const active = btn.dataset.partsPanel === panel;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    if (panel === "restock") window.dispatchEvent(new Event("rpc-enter-restock"));
  }
  document.querySelectorAll(".appt-subnav-btn[data-parts-panel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateTo("partsOrders");
      setPartsPanel(btn.dataset.partsPanel);
      closeNavDrawer();
    });
  });
  window.RPC_SET_PARTS_PANEL = setPartsPanel;

  // prefill = opened as Settings (not the first-run "connect" screen).
  let settingsMode = false;
  function showSetup(prefill) {
    settingsMode = !!prefill;
    $("intakeSetup").hidden = false;
    $("intakeMain").hidden = true;
    $("settingsMaintenance").hidden = !prefill;
    // Already registered: show a compact "connected" line instead of the PIN
    // form, which otherwise reads as "you must register to use Settings".
    const connected = !!prefill && isConfigured();
    $("cfgConnected").hidden = !connected;
    $("cfgPinForm").hidden = connected;
    $("cfgError").hidden = true;
    if (prefill) $("cfgPin").value = "";
    if (prefill && isConfigured()) {
      loadTechnicians();
      loadCustomers();
    }
  }
  function showMain() {
    $("intakeSetup").hidden = true;
    $("intakeMain").hidden = false;
  }

  $("cfgSave").addEventListener("click", async () => {
    const pin = $("cfgPin").value.trim();
    const err = $("cfgError");
    err.hidden = true;
    if (!pin) {
      err.textContent = "Enter the team PIN.";
      err.hidden = false;
      return;
    }
    // Validate once, register this browser, and retain only the signed
    // credential. It is accepted across IP/Wi-Fi changes until the team PIN
    // itself is changed.
    $("cfgSave").disabled = true;
    $("cfgSave").textContent = "Connecting…";
    try {
      const registration = await api({ action: "registerBrowser" }, { url: SCRIPT_URL, pin });
      if (!registration.ok || !registration.credential) throw new Error(registration.error || "Rejected");
      localStorage.setItem(LS_PIN, registration.credential);
      window.RPC_DEVICE_ACCESS?.signedIn();
      const res = await api({ action: "list" });
      if (!res.ok) throw new Error(res.error || "Rejected");
      TICKETS = (res.tickets || []).map(normalizeTicket);
      loadedOnce = true;
      renderStatusChips();
      render();
      publishTickets();
      // Registering from Settings keeps you in Settings (it used to jump to
      // Repairs and hide everything you were about to change).
      if (settingsMode) {
        showSetup(true);
        toast("Browser connected.", { tone: "info", duration: 2500 });
        return;
      }
      showMain();
      if (pendingLogDevice) {
        const detail = pendingLogDevice;
        pendingLogDevice = null;
        applyLogDevicePrefill(detail);
      }
    } catch (e) {
      err.textContent = "Couldn't connect: " + e.message + ". Check the PIN.";
      err.hidden = false;
    } finally {
      $("cfgSave").disabled = false;
      $("cfgSave").textContent = "Register browser & connect";
    }
  });

  $("cfgReconnect").addEventListener("click", () => {
    $("cfgConnected").hidden = true;
    $("cfgPinForm").hidden = false;
    $("cfgPin").focus();
  });

  $("cfgPin").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    $("cfgSave").click();
  });

  // ---- API -----------------------------------------------------------------
  // GET for reads, POST (text/plain to avoid CORS preflight) for writes.
  async function api(payload, override) {
    const cfg = override || getCfg();
    const body = Object.assign({ pin: cfg.pin }, payload);
    let res;
    try {
      if (payload.action === "list" || payload.action === "ticketsVersion") {
        const q = new URLSearchParams({ action: payload.action, pin: cfg.pin, _: Date.now() });
        res = await fetch(cfg.url + "?" + q.toString(), { method: "GET" });
      } else {
        res = await fetch(cfg.url, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(body),
        });
      }
    } catch (networkErr) {
      // Offline, or the server never answered: the server can't have
      // recorded this, so the device reports it once it can.
      reportUnsentSave(cfg.url, payload, "No answer from the server (" + (networkErr.message || "network error") + ")");
      throw new Error("no connection to the server");
    }
    if (!res.ok) {
      if (res.status !== 503 || !(await res.clone().json().catch(() => ({}))).previewReadOnly) {
        reportUnsentSave(cfg.url, payload, "HTTP " + res.status + " from the server");
      }
      throw new Error("HTTP " + res.status);
    }
    if (unsentReportsWaiting()) setTimeout(flushUnsentSaveReports, 0);
    return res.json();
  }

  // ---- Saves that never reached the server ---------------------------------
  // The server records the saves that fail on its side (Settings → Failed
  // saves). When it can't even be reached — offline, a timeout, a crash — the
  // device keeps a note (PIN removed) and sends it once the server answers
  // again, so those leave a trace too.
  const LS_UNSENT_REPORTS = "rpc_unsent_save_reports";
  const READ_ACTION_RE = /^(list|get|search|preview|check|view|load|find|ticketsVersion|deviceAccess|accountSummary|bankAccountSummary|emailTemplate|emailDraft|readyEmailDraft|senders|zohoStatus|forTicket|checkinCandidate|registerBrowser|reportClientSaveFailure)/;
  let flushingReports = false;
  const readUnsent = () => { try { return JSON.parse(localStorage.getItem(LS_UNSENT_REPORTS) || "[]"); } catch (_) { return []; } };
  const writeUnsent = (list) => { try { localStorage.setItem(LS_UNSENT_REPORTS, JSON.stringify(list.slice(-20))); } catch (_) {} };
  const unsentReportsWaiting = () => { try { return !!localStorage.getItem(LS_UNSENT_REPORTS); } catch (_) { return false; } };
  function trimForReport(value, depth = 0) {
    if (typeof value === "string") return value.length > 2000 ? value.slice(0, 200) + "… [cut]" : value;
    if (!value || typeof value !== "object" || depth > 5) return value;
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => trimForReport(v, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = /pin|secret|token|password|credential/i.test(k) ? "[removed]" : trimForReport(v, depth + 1);
    return out;
  }
  function reportUnsentSave(url, payload, error) {
    if (!payload || READ_ACTION_RE.test(String(payload.action || "list"))) return;
    const route = /\/api\/[a-z-]+/.exec(String(url || ""))?.[0] || "/api/intake";
    const list = readUnsent();
    list.push({ route, action: payload.action || "", error, at: new Date().toISOString(), body: trimForReport(payload) });
    writeUnsent(list);
  }
  async function flushUnsentSaveReports() {
    if (flushingReports || !isConfigured()) return;
    const list = readUnsent();
    if (!list.length) { try { localStorage.removeItem(LS_UNSENT_REPORTS); } catch (_) {} return; }
    flushingReports = true;
    try {
      while (list.length) {
        const res = await fetch(SCRIPT_URL, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({ pin: getCfg().pin, action: "reportClientSaveFailure", report: list[0] }),
        });
        if (!res.ok) break;
        list.shift();
        writeUnsent(list);
      }
      if (!list.length) localStorage.removeItem(LS_UNSENT_REPORTS);
    } catch (_) {
      // Still can't reach the server — the reports wait for the next try.
    } finally {
      flushingReports = false;
    }
  }
  window.addEventListener("online", () => flushUnsentSaveReports());
  window.RPC_REPORT_UNSENT_SAVE = reportUnsentSave;

  upgradeStoredPinToBrowserCredential();

  // ---- Enter intake view ---------------------------------------------------
  function enterIntake() {
    if (!isConfigured()) {
      showSetup(false);
      return;
    }
    showMain();
    if (!loadedOnce) loadTickets();
    else refreshTicketsQuietly({ force: true });
  }

  async function loadTickets() {
    $("intakeLoading").style.display = "block";
    $("intakeError").hidden = true;
    try {
      const res = await api({ action: "list" });
      if (!res.ok) throw new Error(res.error || "Rejected");
      TICKETS = (res.tickets || []).map(normalizeTicket);
      knownTicketsVersion = res.version || "";
      await loadTechnicians();
      loadedOnce = true;
      renderStatusChips();
      render();
      publishTickets();
    } catch (e) {
      if (/invalid pin/i.test(String(e && e.message))) {
        localStorage.removeItem(LS_PIN);
        showSetup(false);
        $("cfgError").textContent = "This browser registration is no longer valid. Enter the current team PIN to reconnect.";
        $("cfgError").hidden = false;
        return;
      }
      $("intakeList").innerHTML = "";
      $("intakeEmpty").hidden = true;
      $("intakeError").hidden = false;
      $("intakeErrorSub").textContent =
        "Couldn't load devices (" + e.message + "). Tap Reload to retry.";
    } finally {
      $("intakeLoading").style.display = "none";
    }
  }

  // ---- Keeping every device up to date -------------------------------------
  // Repairs used to load once per page load, so a phone or tablet left open
  // never saw repairs logged on another device until the app was fully
  // reloaded — it looked as if the other device hadn't saved. Now the list
  // refreshes quietly: when the app comes back to the front, when Repairs is
  // opened, when the connection returns, and every 60 seconds while someone
  // is using the app (assets/activity.js — nothing at all while it's hidden
  // or idle, so the database can sleep). Each round first asks the server
  // for a tiny fingerprint of the repairs (ticketsVersion) and only
  // downloads the list when it changed.
  const AUTO_REFRESH_MS = 60 * 1000;
  const MIN_REFRESH_GAP_MS = 5 * 1000;
  let knownTicketsVersion = "";
  let localTicketChanges = 0;
  let refreshInFlight = null;
  let lastQuietRefresh = 0;
  const ticketsSignature = (list) => list.map((t) => `${t.id}|${t.updated}|${t.currentVersion}`).sort().join(",");

  function refreshTicketsQuietly({ force = false } = {}) {
    if (!loadedOnce || !isConfigured() || refreshInFlight) return refreshInFlight;
    if (!force && Date.now() - lastQuietRefresh < MIN_REFRESH_GAP_MS) return null;
    lastQuietRefresh = Date.now();
    const changesBefore = localTicketChanges;
    refreshInFlight = (async () => {
      try {
        if (knownTicketsVersion) {
          const check = await api({ action: "ticketsVersion" });
          if (check.ok && check.version === knownTicketsVersion) return false; // nothing new
        }
        const res = await api({ action: "list" });
        if (!res.ok) return false;
        knownTicketsVersion = res.version || "";
        // Something was saved on this device while the list was on its way:
        // it may not include that, so skip this round rather than lose it.
        if (localTicketChanges !== changesBefore) return false;
        const next = (res.tickets || []).map(normalizeTicket);
        if (ticketsSignature(next) === ticketsSignature(TICKETS)) return false;
        const before = currentModalTicket;
        TICKETS = next;
        if (currentModalTicket) currentModalTicket = TICKETS.find((t) => t.id === currentModalTicket.id) || currentModalTicket;
        renderStatusChips();
        render();
        publishTickets();
        redrawOpenRepair(before);
        return true;
      } catch (_) {
        return false; // offline or a blip — the next round tries again
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  }
  window.RPC_REFRESH_TICKETS = refreshTicketsQuietly;

  // The repair window open on screen shows the repair as it now is (e.g. after
  // Sorin changed its status) — unless someone is typing in it, so nothing
  // they're in the middle of is lost. The scroll position is kept.
  function redrawOpenRepair(before) {
    const modal = $("ticketModal");
    const ticket = currentModalTicket;
    if (!ticket || !before || modal.hidden || JSON.stringify(ticket) === JSON.stringify(before)) return;
    const body = $("ticketModalBody");
    const active = document.activeElement;
    if (body.querySelector(".ticket-inline-input, .ticket-inline-edit") || (active && body.contains(active) && active.matches("input, textarea, select, [contenteditable]"))) {
      // Catch up once they've finished typing and left the box.
      if (!body.dataset.redrawPending) {
        body.dataset.redrawPending = "1";
        const later = () => setTimeout(() => {
          if (body.contains(document.activeElement) || body.querySelector(".ticket-inline-input")) return;
          body.removeEventListener("focusout", later);
          delete body.dataset.redrawPending;
          if (!$("ticketModal").hidden && currentModalTicket) { const y = body.scrollTop; openTicketModal(currentModalTicket); body.scrollTop = y; }
        }, 150);
        body.addEventListener("focusout", later);
      }
      return;
    }
    const scroll = body.scrollTop;
    openTicketModal(ticket);
    body.scrollTop = scroll;
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshTicketsQuietly({ force: true });
  });
  window.addEventListener("focus", () => refreshTicketsQuietly());
  window.addEventListener("online", () => refreshTicketsQuietly({ force: true }));
  window.addEventListener("rpc-active", () => refreshTicketsQuietly({ force: true }));
  setInterval(() => {
    if (document.visibilityState === "visible" && !window.RPC_ACTIVITY?.isIdle()) refreshTicketsQuietly();
  }, AUTO_REFRESH_MS);

  function publishTickets() {
    window.RPC_INTAKE_TICKETS = TICKETS.slice();
    window.dispatchEvent(new CustomEvent("rpc-tickets", { detail: { tickets: TICKETS.slice() } }));
  }

  $("reloadIntake").addEventListener("click", loadTickets);
  settingsNavBtn?.addEventListener("click", () => {
    setActiveNav("settings");
    showView("intake");
    showSetup(true);
    closeNavDrawer();
  });
  $("closeIntakeSettings").addEventListener("click", () => {
    setActiveNav("intake");
    enterIntake();
  });

  // ---- Inventory used by repair tickets -----------------------------------
  async function loadInventoryForForm() {
    if (Array.isArray(window.RPC_INVENTORY_ITEMS) && window.RPC_INVENTORY_ITEMS.length) {
      INVENTORY_ITEMS = window.RPC_INVENTORY_ITEMS.slice();
      return INVENTORY_ITEMS;
    }
    if (window.RPC_LOAD_INVENTORY) {
      const result = await window.RPC_LOAD_INVENTORY({ force: false });
      INVENTORY_ITEMS = (result && result.items) || window.RPC_INVENTORY_ITEMS || [];
      return INVENTORY_ITEMS;
    }
    if (inventoryLoadPromise) return inventoryLoadPromise;
    inventoryLoadPromise = fetch(INVENTORY_URL + "?_=" + Date.now(), { cache: "no-store" })
      .then((res) => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then((data) => {
        if (!data.ok) throw new Error(data.error || "Rejected");
        INVENTORY_ITEMS = data.items || [];
        window.RPC_INVENTORY_ITEMS = INVENTORY_ITEMS.slice();
        return INVENTORY_ITEMS;
      })
      .finally(() => { inventoryLoadPromise = null; });
    return inventoryLoadPromise;
  }

  window.addEventListener("rpc-inventory", (e) => {
    INVENTORY_ITEMS = (e.detail && e.detail.items) || window.RPC_INVENTORY_ITEMS || [];
    updateInventoryOptions($("fInventoryItem")?.value || "");
  });

  function repairNeedsInventory(issuesStr) {
    const text = String(issuesStr || "").toLowerCase();
    if (/battery/.test(text)) return "BATTERIES";
    if (/screen|lcd|display|front glass/.test(text)) return "SCREENS";
    return "";
  }

  function matchingInventoryItems(device, issuesStr) {
    const wantedSection = repairNeedsInventory(issuesStr);
    if (!wantedSection) return [];
    const model = normalizeDeviceText(device);
    return INVENTORY_ITEMS.filter((item) => {
      if (item.section !== wantedSection) return false;
      if (!model) return true;
      return inventoryDeviceMatches(model, normalizeDeviceText(item.device || item.item || ""));
    });
  }

  function normalizeDeviceText(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/\bapple\b/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function inventoryDeviceMatches(device, inventoryDevice) {
    if (!device || !inventoryDevice) return false;
    return device === inventoryDevice || device.includes(inventoryDevice) || inventoryDevice.includes(device);
  }

  const linkKey = (text) => String(text || "").trim().toLowerCase().replace(/\s+/g, " ");

  // Stock items for this device + any repair the selected issues cover on
  // the price list: parts linked to it on the Inventory tab, and unlinked
  // parts whose name matches it (the same match that ticks Prices). `chosen`
  // marks the ones for the exact price row picked for an issue (e.g. Soft
  // OLED, not Incell).
  function linkedInventoryItems() {
    const links = Array.isArray(window.RPC_INVENTORY_LINKS) ? window.RPC_INVENTORY_LINKS : [];
    const model = findPriceModel($("fDevice").value);
    if (!model) return [];
    const suggestion = currentPriceSuggestion();
    const chosenTypes = new Set(suggestion ? suggestion.lines.map((line) => linkKey(line.type)) : []);
    const issueTypes = new Set();
    selectedIssues.forEach((issue) => {
      const pattern = ISSUE_PRICE_TYPES[issue];
      if (!pattern) return;
      (model.prices || []).forEach((price) => { if (pattern.test(price.type || "")) issueTypes.add(linkKey(price.type)); });
    });
    const modelKey = linkKey(model.name);
    const byItem = new Map();
    const linkedKeys = new Set();
    links.forEach((link) => {
      linkedKeys.add(link.itemKey);
      const repair = linkKey(link.repairType);
      if (link.modelKey !== modelKey || !issueTypes.has(repair)) return;
      byItem.set(link.itemKey, byItem.get(link.itemKey) || chosenTypes.has(repair));
    });
    // A link is the final word, so a linked part is never also matched by name.
    if (typeof window.RPC_PRICE_MATCHES_FOR_ITEM === "function") {
      INVENTORY_ITEMS.forEach((item) => {
        if (linkedKeys.has(item.key)) return;
        window.RPC_PRICE_MATCHES_FOR_ITEM(item).matches.forEach((match) => {
          const repair = linkKey(match.repairType);
          if (linkKey(match.model) !== modelKey || !issueTypes.has(repair)) return;
          byItem.set(item.key, byItem.get(item.key) || chosenTypes.has(repair));
        });
      });
    }
    return INVENTORY_ITEMS
      .filter((item) => byItem.has(item.key))
      .map((item) => ({ item, chosen: byItem.get(item.key) }))
      .sort((a, b) => Number(b.chosen) - Number(a.chosen));
  }

  function updateInventoryOptions(selectedKey = "") {
    const select = $("fInventoryItem");
    if (!select) return;
    const device = $("fDevice").value.trim();
    const issues = buildIssuesString();
    // A part pre-selected earlier is re-picked from scratch, so changing the
    // device or repair never leaves the wrong part selected.
    if (selectedKey && selectedKey === autoInventoryKey) selectedKey = "";
    const linked = linkedInventoryItems();
    const linkedKeys = new Set(linked.map(({ item }) => item.key));
    const autoPick = INVENTORY_PICKER_ENABLED && !selectedKey && !editingId && !inventoryChosenByStaff
      ? linked.find(({ item, chosen }) => chosen && item.quantity > 0)
      : null;
    autoInventoryKey = autoPick ? autoPick.item.key : "";
    if (autoPick) selectedKey = autoPick.item.key;
    const linkedShown = linked.filter(({ item }) => item.quantity > 0 || item.key === selectedKey).map(({ item }) => item);
    const suggested = matchingInventoryItems(device, issues).filter((item) => !linkedKeys.has(item.key));
    const suggestedKeys = new Set(suggested.map((item) => item.key));
    const available = INVENTORY_ITEMS.filter((item) => item.quantity > 0 || item.key === selectedKey);
    const other = available.filter((item) => !suggestedKeys.has(item.key) && !linkedKeys.has(item.key));
    const parts = [`<option value="">No stock item used</option>`];
    if (linkedShown.length) {
      parts.push(`<optgroup label="For this device">`);
      linkedShown.forEach((item) => parts.push(inventoryOptionHtml(item, selectedKey)));
      parts.push(`</optgroup>`);
    }
    if (suggested.length) {
      parts.push(`<optgroup label="Suggested">`);
      suggested.forEach((item) => parts.push(inventoryOptionHtml(item, selectedKey)));
      parts.push(`</optgroup>`);
    }
    if (other.length) {
      parts.push(`<optgroup label="All inventory">`);
      other.forEach((item) => parts.push(inventoryOptionHtml(item, selectedKey)));
      parts.push(`</optgroup>`);
    }
    select.innerHTML = parts.join("");
    const hasSelectedKey = selectedKey && Array.from(select.options).some((option) => option.value === selectedKey);
    select.value = hasSelectedKey ? selectedKey : "";
    const hint = $("inventoryHint");
    const need = repairNeedsInventory(issues);
    if (autoPick) {
      const item = autoPick.item;
      hint.textContent = `Linked part selected: ${item.label || item.item} (${item.quantity} in stock). Choose “No stock item used” if this repair won't use it.`;
    } else if (linkedShown.length) {
      hint.textContent = `${linkedShown.length} part${linkedShown.length === 1 ? "" : "s"} linked to this device's ${need ? need.toLowerCase().replace(/s$/, "") : "repair"} repairs.`;
    } else if (!need) {
      hint.textContent = "Choose a stock item only if this repair uses one.";
    } else if (suggested.length) {
      hint.textContent = `${suggested.length} matching ${need.toLowerCase()} item${suggested.length === 1 ? "" : "s"} found.`;
    } else {
      hint.textContent = `No matching ${need.toLowerCase()} stock found for this device.`;
    }
  }

  function inventoryOptionHtml(item, selectedKey) {
    const isSelected = item.key === selectedKey;
    const disabled = item.quantity <= 0 && !isSelected;
    const bits = [item.item || item.device || item.label, item.quality, item.section].filter(Boolean);
    const label = `${bits.join(" · ")} — ${item.quantity} in stock${item.note ? " · " + item.note : ""}`;
    return `<option value="${esc(item.key)}"${disabled ? " disabled" : ""}>${esc(label)}</option>`;
  }

  function refreshInventoryAfterStockChange() {
    if (window.RPC_LOAD_INVENTORY) {
      window.RPC_LOAD_INVENTORY({ force: true }).catch(() => {});
    } else {
      INVENTORY_ITEMS = [];
    }
  }

  // ---- Technician roster ----------------------------------------------------
  function normalizeTechnicians(list) {
    return (list || [])
      .map((t) => ({ id: t.id || t.name, name: String(t.name || "").trim() }))
      .filter((t) => t.name)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function loadTechnicians() {
    try {
      const res = await api({ action: "listTechnicians" });
      if (!res.ok) throw new Error(res.error || "Rejected");
      TECHNICIANS = normalizeTechnicians(res.technicians);
      renderTechnicianSettings();
      return TECHNICIANS;
    } catch (e) {
      renderTechnicianSettings("Couldn't load technicians: " + e.message);
      return TECHNICIANS;
    }
  }

  function technicianNamesWithLegacy(ticket) {
    const names = new Set(DEFAULT_TECHNICIANS.concat(TECHNICIANS.map((t) => t.name)));
    if (ticket && ticket.technician) names.add(ticket.technician);
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  function findCanonicalTechnicianName(name, ticket = technicianModalTicket) {
    const wanted = String(name || "").trim().toLowerCase();
    if (!wanted) return "";
    return technicianNamesWithLegacy(ticket).find((candidate) => candidate.toLowerCase() === wanted) || "";
  }

  function isDefaultTechnician(name) {
    return DEFAULT_TECHNICIANS.some((defaultName) => defaultName.toLowerCase() === String(name || "").toLowerCase());
  }

  function renderTechnicianSettings(message = "") {
    const box = $("technicianSettingsList");
    if (!box) return;
    const err = $("technicianSettingsError");
    err.hidden = !message;
    if (message) err.textContent = message;
    if (!TECHNICIANS.length) {
      box.innerHTML = `<p class="empty-sub">No technicians created yet.</p>`;
      return;
    }
    box.innerHTML = TECHNICIANS.map((tech) => `
      <div class="technician-row">
        <span><svg class="icon"><use href="#i-user"></use></svg>${esc(tech.name)}</span>
        ${isDefaultTechnician(tech.name)
          ? `<small class="technician-default">Default</small>`
          : `<button type="button" class="ghost-btn technician-delete" data-tech="${esc(tech.name)}" aria-label="Delete ${esc(tech.name)}"><svg class="icon"><use href="#i-trash"></use></svg></button>`}
      </div>
    `).join("");
    box.querySelectorAll(".technician-delete").forEach((btn) => {
      btn.addEventListener("click", () => deleteTechnician(btn.dataset.tech || ""));
    });
  }

  async function createTechnician(name) {
    const cleanName = String(name || "").trim().replace(/\s+/g, " ");
    if (!cleanName) throw new Error("Technician name is required");
    const res = await api({ action: "addTechnician", name: cleanName });
    if (!res.ok) throw new Error(res.error || "Rejected");
    TECHNICIANS = normalizeTechnicians(res.technicians);
    renderTechnicianSettings();
    return findCanonicalTechnicianName(cleanName) || cleanName;
  }

  async function addTechnicianFromSettings() {
    const input = $("newTechnicianName");
    const name = input.value.trim();
    const err = $("technicianSettingsError");
    err.hidden = true;
    if (!name) {
      err.textContent = "Enter a technician name.";
      err.hidden = false;
      return;
    }
    const btn = $("addTechnician");
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = "Adding…";
    try {
      await createTechnician(name);
      input.value = "";
    } catch (e) {
      err.textContent = "Couldn't add technician: " + e.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  }

  async function deleteTechnician(name) {
    if (!name) return;
    if (!window.confirm(`Delete technician "${name}" from the roster? Existing tickets keep their assignment.`)) return;
    const err = $("technicianSettingsError");
    err.hidden = true;
    try {
      const res = await api({ action: "deleteTechnician", name });
      if (!res.ok) throw new Error(res.error || "Rejected");
      TECHNICIANS = normalizeTechnicians(res.technicians);
      renderTechnicianSettings();
    } catch (e) {
      err.textContent = "Couldn't delete technician: " + e.message;
      err.hidden = false;
    }
  }

  $("addTechnician").addEventListener("click", addTechnicianFromSettings);
  $("newTechnicianName").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addTechnicianFromSettings();
    }
  });

  // ---- Customer directory -----------------------------------------------------
  // Read-only here: every check-in's name/phone/email is saved server-side
  // into a shared customers table (lib/customers.js), matched by phone
  // number, whenever a device is logged or edited. This just lists what's
  // already been saved — there's no separate "add customer" flow.
  async function loadCustomers() {
    customersLoadStarted = true;
    try {
      const res = await api({ action: "listCustomers" });
      if (!res.ok) throw new Error(res.error || "Rejected");
      CUSTOMERS = res.customers || [];
      renderCustomerSettings();
    } catch (e) {
      customersLoadStarted = false;
      renderCustomerSettings("Couldn't load customers: " + e.message);
    }
  }

  // Fed to the Log Device form's name combobox — loaded lazily the first
  // time that form opens (rather than only from the Settings › Customers
  // panel) so a returning customer's phone/email can auto-fill.
  function ensureCustomersLoaded() {
    if (!customersLoadStarted) loadCustomers();
  }

  function renderCustomerSettings(message = "") {
    const box = $("customerSettingsList");
    if (!box) return;
    const err = $("customerSettingsError");
    if (err) {
      err.hidden = !message;
      if (message) err.textContent = message;
    }
    const q = ($("customerSearch")?.value || "").trim().toLowerCase();
    const list = !q ? CUSTOMERS : CUSTOMERS.filter((c) =>
      [c.name, c.phone, c.email].map((x) => (x || "").toLowerCase()).some((x) => x.includes(q)));
    const countEl = $("customerCount");
    if (countEl) {
      countEl.textContent = CUSTOMERS.length
        ? `Showing ${list.length} of ${CUSTOMERS.length} customer${CUSTOMERS.length === 1 ? "" : "s"}`
        : "";
    }
    if (!CUSTOMERS.length) {
      box.innerHTML = `<p class="empty-sub">No customers saved yet — they're added automatically when a device is logged.</p>`;
      return;
    }
    if (!list.length) {
      box.innerHTML = `<p class="empty-sub">No customers match your search.</p>`;
      return;
    }
    box.innerHTML = list.map((c) => `
      <div class="customer-row">
        <div class="customer-row-main">
          <div class="customer-name">${esc(c.name || "Unknown customer")}</div>
          <div class="customer-meta">
            ${c.phone
              ? `<a class="customer-phone" href="tel:${esc(c.phone)}"><svg class="icon"><use href="#i-phone"></use></svg>${esc(c.phone)}</a>`
              : `<span class="customer-phone no-phone">No number</span>`}
            ${c.email ? `<span class="customer-email">${esc(c.email)}</span>` : ""}
          </div>
        </div>
        <div class="customer-stats">
          <span class="customer-count">${c.ticketCount} device${c.ticketCount === 1 ? "" : "s"}</span>
          <span class="customer-last">${c.lastTicketAt ? "Last visit " + fmtDate(c.lastTicketAt) : "No repairs yet"}</span>
        </div>
      </div>
    `).join("");
  }

  $("customerSearch")?.addEventListener("input", () => renderCustomerSettings());

  // ---- Clear all -------------------------------------------------------------
  function openClearAllModal() {
    if (!TICKETS.length) return;
    $("clearAllPin").value = "";
    $("clearAllError").hidden = true;
    $("clearAllModal").hidden = false;
    $("clearAllPin").focus();
  }
  function closeClearAllModal() {
    $("clearAllModal").hidden = true;
  }
  $("clearAllIntake").addEventListener("click", openClearAllModal);
  $("closeClearAllModal").addEventListener("click", closeClearAllModal);
  // Backdrop clicks deliberately do NOT close modals: these are data-entry
  // sheets used on a shop tablet, and one stray tap outside the panel used to
  // throw away a half-filled form. Closing is always an explicit action — the
  // X, Cancel/Done, or Escape.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("clearAllModal").hidden) closeClearAllModal();
  });

  $("confirmClearAll").addEventListener("click", async () => {
    const err = $("clearAllError");
    err.hidden = true;
    const pin = $("clearAllPin").value.trim();
    if (!pin || pin !== getCfg().pin) {
      err.textContent = "PIN doesn't match — clear all canceled.";
      err.hidden = false;
      return;
    }
    const btn = $("confirmClearAll");
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = "Deleting…";
    try {
      const res = await api({ action: "clear" });
      if (!res.ok) throw new Error(res.error || "Rejected");
      TICKETS = [];
      statusFilter = "all";
      refreshInventoryAfterStockChange();
      closeForm();
      closeClearAllModal();
      renderStatusChips();
      render();
      publishTickets();
      if (res.backup) toast(`Deleted ${res.deletedCount} record${res.deletedCount === 1 ? "" : "s"}. Backup ${res.backup.id} is ready to restore if needed.`, { tone: "info" });
    } catch (e) {
      err.textContent = "Couldn't clear devices: " + e.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // ---- Backup restore ------------------------------------------------------
  async function openRestoreBackupModal() {
    const err = $("restoreBackupError");
    err.hidden = true;
    $("backupSelect").innerHTML = "";
    $("restoreBackupEmpty").hidden = true;
    $("confirmRestoreBackup").disabled = true;
    $("restoreBackupModal").hidden = false;
    try {
      const res = await api({ action: "listBackups" });
      if (!res.ok) throw new Error(res.error || "Rejected");
      const backups = res.backups || [];
      $("restoreBackupEmpty").hidden = backups.length > 0;
      $("backupSelect").hidden = backups.length === 0;
      $("confirmRestoreBackup").disabled = backups.length === 0;
      $("backupSelect").innerHTML = backups.map((backup) =>
        `<option value="${esc(backup.id)}">${esc(fmtDate(backup.created))} · ${Number(backup.count) || 0} record${Number(backup.count) === 1 ? "" : "s"}</option>`
      ).join("");
      if (backups.length) $("backupSelect").focus();
    } catch (e) {
      err.textContent = "Couldn't load backups: " + e.message;
      err.hidden = false;
    }
  }

  function closeRestoreBackupModal() { $("restoreBackupModal").hidden = true; }
  $("restoreIntake").addEventListener("click", openRestoreBackupModal);
  $("closeRestoreBackupModal").addEventListener("click", closeRestoreBackupModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("restoreBackupModal").hidden) closeRestoreBackupModal();
  });

  $("confirmRestoreBackup").addEventListener("click", async () => {
    const id = $("backupSelect").value;
    const err = $("restoreBackupError");
    err.hidden = true;
    if (!id) return;
    if (!window.confirm("Restore this check-in backup? Your current records will first be saved as a new backup.")) return;
    const btn = $("confirmRestoreBackup");
    btn.disabled = true;
    const original = btn.innerHTML;
    btn.textContent = "Restoring…";
    try {
      const res = await api({ action: "restoreBackup", id: id });
      if (!res.ok) throw new Error(res.error || "Rejected");
      TICKETS = (res.tickets || []).map(normalizeTicket);
      statusFilter = "all";
      refreshInventoryAfterStockChange();
      renderStatusChips();
      render();
      publishTickets();
      closeRestoreBackupModal();
      toast(`Restored ${res.restoredCount} record${res.restoredCount === 1 ? "" : "s"}. Your previous check-in list is backed up as ${res.backup.id}.`, { tone: "info" });
    } catch (e) {
      err.textContent = "Couldn't restore backup: " + e.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  });

  // ---- Form ------------------------------------------------------------------
  populateStatusSelect();
  populateIssueTags();

  let selectedIssues = new Set();
  // Price-list suggestion for the device being entered: which price row was
  // picked for each issue (when a model has several, e.g. OLED vs Incell
  // screen), and the last Repair cost value filled in automatically — so a
  // cost staff typed themselves is never overwritten.
  let priceChoices = {};
  let autoRepairCost = "";
  // The stock item pre-selected because it's linked to this device + repair
  // (Inventory tab), and whether staff have chosen one themselves — after
  // which nothing is pre-selected for them again.
  let autoInventoryKey = "";
  let inventoryChosenByStaff = false;

  // `keep` adds a status that's no longer offered (an older repair's plain
  // "No Fix"), so editing that repair doesn't quietly change its status.
  function populateStatusSelect(keep = "") {
    const list = keep && !STATUSES.includes(keep) ? [...STATUSES, keep] : STATUSES;
    $("fStatus").innerHTML = list.map(
      (s) => `<option value="${esc(s)}">${esc(s)}</option>`
    ).join("");
  }

  function populateIssueTags() {
    const box = $("issueTags");
    box.innerHTML = ISSUES.map(
      (s) => `<button type="button" class="issue-toggle" data-issue="${esc(s)}">${esc(s)}</button>`
    ).join("");
    box.querySelectorAll(".issue-toggle").forEach((btn) => {
      btn.addEventListener("click", () => toggleIssue(btn.dataset.issue, btn));
    });
  }

  function toggleIssue(issue, btn) {
    if (selectedIssues.has(issue)) {
      selectedIssues.delete(issue);
      btn.classList.remove("active");
    } else {
      selectedIssues.add(issue);
      btn.classList.add("active");
    }
    const otherOn = selectedIssues.has("Other");
    $("fIssueOther").hidden = !otherOn;
    if (otherOn) $("fIssueOther").focus();
    updateIssueSummary();
    refreshPriceSuggestion({ apply: true });
  }

  function updateIssueSummary() {
    const str = buildIssuesString();
    const btn = $("openIssueModal");
    const count = selectedIssues.size;
    $("issueSelectLabel").textContent = count
      ? `${count} invoice note${count === 1 ? "" : "s"} selected`
      : "Select invoice notes…";
    btn.classList.toggle("has-selection", count > 0);
    $("issueSummary").innerHTML = count ? issueTagsHtml(str) : "";
    updateInventoryOptions($("fInventoryItem")?.value || "");
    refreshPriceSuggestion();
  }

  // ---- Repair cost from the price list --------------------------------------
  // Each check-in issue maps to the price-sheet repair types that cover it.
  // A model's matching rows are offered in sheet order, so the first one (the
  // shop's own ordering) is the default and staff can switch to another.
  const ISSUE_PRICE_TYPES = {
    "Screen Cracked / Broken": /screen|front glass/i,
    "Battery Issue": /battery/i,
    "Charging Port": /charging port/i,
    "Water Damage": /water damage/i,
    "Speaker / Mic Issue": /speaker/i,
    "Back Glass Cracked": /back glass/i,
  };
  const normalizeModelName = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const priceNumber = (value) => {
    const n = parseFloat(String(value == null ? "" : value).replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) ? n : null;
  };

  function findPriceModel(device) {
    const key = normalizeModelName(device);
    if (!key) return null;
    const models = Array.isArray(window.RPC_PRICE_MODELS) ? window.RPC_PRICE_MODELS : [];
    return models.find((m) => normalizeModelName(m.name) === key) || null;
  }

  // Returns { model, lines, total } for the issues that have a price on this
  // device, or null when nothing selected is on the price list.
  function priceSuggestionFor(device, issues, choices = {}) {
    const model = findPriceModel(device);
    if (!model) return null;
    const lines = [];
    issues.forEach((issue) => {
      const pattern = ISSUE_PRICE_TYPES[issue];
      if (!pattern) return;
      const options = (model.prices || [])
        .map((p) => ({ type: String(p.type || "").trim(), value: priceNumber(p.value) }))
        .filter((p) => p.type && p.value != null && pattern.test(p.type));
      if (!options.length) return;
      const chosen = options.find((o) => o.type === choices[issue]) || options[0];
      lines.push({ issue, type: chosen.type, value: chosen.value, options });
    });
    if (!lines.length) return null;
    const total = Math.round(lines.reduce((sum, l) => sum + l.value, 0) * 100) / 100;
    return { model, lines, total };
  }

  function currentPriceSuggestion() {
    return priceSuggestionFor($("fDevice").value, [...selectedIssues], priceChoices);
  }

  // Redraws the price hints and, when `apply` is set (staff just changed the
  // device, an issue or a price option), fills Repair cost — unless it holds
  // a figure staff entered themselves.
  function refreshPriceSuggestion({ apply = false } = {}) {
    const inline = $("priceSuggestionInline");
    const panel = $("priceSuggestion");
    if (!inline || !panel) return;
    const suggestion = quickLogMode ? null : currentPriceSuggestion();
    const costInput = $("fRepairCost");
    const current = costInput.value.trim();
    const isAuto = !current || current === autoRepairCost;
    if (apply && !quickLogMode && isAuto) {
      const next = suggestion ? String(suggestion.total) : "";
      costInput.value = next;
      autoRepairCost = next;
    }
    if (!suggestion) {
      inline.hidden = true;
      panel.hidden = true;
      panel.innerHTML = "";
      return;
    }
    const summary = suggestion.lines.map((l) => `${l.type} ${formatMoney(l.value)}`).join(" + ");
    inline.hidden = false;
    inline.textContent = `Price list: ${formatMoney(suggestion.total)} (${summary})`;
    const costNow = costInput.value.trim();
    const differs = priceNumber(costNow) !== suggestion.total;
    panel.hidden = false;
    panel.innerHTML = `
      <p class="price-suggest-title">From the price list · ${esc(suggestion.model.name)}</p>
      <ul class="price-suggest-lines">
        ${suggestion.lines.map((l) => `
          <li>
            ${l.options.length > 1
              ? `<select class="price-suggest-select" data-price-issue="${esc(l.issue)}" aria-label="Price option for ${esc(l.issue)}">
                  ${l.options.map((o) => `<option value="${esc(o.type)}"${o.type === l.type ? " selected" : ""}>${esc(o.type)} — ${esc(formatMoney(o.value))}</option>`).join("")}
                </select>`
              : `<span class="price-suggest-type">${esc(l.type)}</span><strong>${esc(formatMoney(l.value))}</strong>`}
          </li>`).join("")}
      </ul>
      <div class="price-suggest-total">
        <span>Suggested total <strong>${esc(formatMoney(suggestion.total))}</strong></span>
        ${differs ? `<button type="button" class="ghost-btn price-suggest-apply" data-apply-price>Use ${esc(formatMoney(suggestion.total))}</button>` : ""}
      </div>`;
  }

  $("priceSuggestion")?.addEventListener("change", (e) => {
    const select = e.target.closest("[data-price-issue]");
    if (!select) return;
    priceChoices[select.dataset.priceIssue] = select.value;
    refreshPriceSuggestion({ apply: true });
    updateInventoryOptions($("fInventoryItem")?.value || "");
  });
  $("priceSuggestion")?.addEventListener("click", (e) => {
    if (!e.target.closest("[data-apply-price]")) return;
    const suggestion = currentPriceSuggestion();
    if (!suggestion) return;
    $("fRepairCost").value = String(suggestion.total);
    autoRepairCost = String(suggestion.total);
    refreshPriceSuggestion();
  });
  function applyInferredIssue(issue) {
    if (!issue) return false;
    selectedIssues = new Set([issue]);
    $("issueTags").querySelectorAll(".issue-toggle").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.issue === issue);
    });
    $("fIssueOther").hidden = true;
    $("fIssueOther").value = "";
    updateIssueSummary();
    return true;
  }

  function maybeInferIssueFromRepairCost({ promptOnAmbiguous = true } = {}) {
    const helper = window.RPC_REPAIR_TYPE_INFERENCE;
    if (!helper) return { handled: false };
    const currentIssues = buildIssuesString();
    if (!helper.isDiagnosticOnly(currentIssues)) return { handled: false };
    const result = helper.inferRepairType({
      device: $("fDevice").value.trim(),
      price: $("fRepairCost").value.trim(),
      models: window.RPC_PRICE_MODELS,
    });
    if (result.status === "unique") {
      const changed = applyInferredIssue(result.candidate.issue);
      if (changed) {
        toast(`Repair type updated to ${result.candidate.issue} from the price list.`, { tone: "info", duration: 3200 });
        return { handled: true, changed: true, result };
      }
    } else if (result.status === "ambiguous" && promptOnAmbiguous) {
      const choices = [...new Set(result.candidates.map((candidate) => candidate.issue))];
      const choiceText = choices.map((choice, index) => `${index + 1}. ${choice}`).join("\n");
      const entered = window.prompt(
        `This ${result.model.name} price matches more than one repair:\n\n${choiceText}\n\nEnter the number for the repair type, or Cancel to keep Diagnostic Needed.`
      );
      const index = Number(entered) - 1;
      if (Number.isInteger(index) && choices[index]) {
        const changed = applyInferredIssue(choices[index]);
        if (changed) {
          toast(`Repair type updated to ${choices[index]}.`, { tone: "info", duration: 3200 });
          return { handled: true, changed: true, result };
        }
      }
      return { handled: true, changed: false, result };
    }
    return { handled: false, result };
  }

  $("fRepairCost")?.addEventListener("input", () => {
    refreshPriceSuggestion();
    if (editingId) maybeInferIssueFromRepairCost({ promptOnAmbiguous: false });
  });
  $("fRepairCost")?.addEventListener("change", () => {
    if (editingId) maybeInferIssueFromRepairCost({ promptOnAmbiguous: true });
  });
  // The price list loads in the background. If it lands while a new check-in
  // is already open, fill the cost then (an empty or auto-filled one only).
  window.addEventListener("rpc-price-models", () => {
    refreshPriceSuggestion({ apply: !$("intakeFormModal").hidden && !editingId });
    if (!$("intakeFormModal").hidden) updateInventoryOptions($("fInventoryItem")?.value || "");
  });
  $("fInventoryItem")?.addEventListener("change", () => {
    inventoryChosenByStaff = true;
    autoInventoryKey = "";
  });

  // ---- Issue picker modal ---------------------------------------------------
  function openIssueModal() {
    $("issueModal").hidden = false;
  }
  function closeIssueModal() {
    $("issueModal").hidden = true;
    updateIssueSummary();
  }
  $("openIssueModal").addEventListener("click", openIssueModal);
  $("closeIssueModal").addEventListener("click", closeIssueModal);
  $("issueModalDone").addEventListener("click", closeIssueModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("issueModal").hidden) closeIssueModal();
  });

  // ---- Ticket detail modal -------------------------------------------------
  function parseHistoryEntries(historyStr) {
    if (!historyStr) return [];
    return historyStr
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const m = /^\[([^\]]+)\]\s*(.*)$/.exec(line);
        return { when: m ? m[1] : "", msg: m ? m[2] : line };
      })
      // What we paid a supplier is accounting information: devices with
      // Accounting hidden don't see those lines in the repair's updates.
      .filter(({ msg }) => !(window.RPC_DEVICE_ACCESS?.isHidden?.("accounting") && isSupplierCostLine(msg)))
      .reverse();
  }
  const isSupplierCostLine = (msg) => /^Parts check:\s*(paid|nothing spent)/i.test(msg) || /\b(supplier cost|recorded on Expenses)\b/i.test(msg);

  // Internal note log, keyed by ticket id. Cached here so the badge count can
  // include notes already fetched without refetching on every render.
  const TICKET_NOTES = Object.create(null);

  function activityLogCount(ticket) {
    return (
      parseHistoryEntries(ticket.history).length +
      (ticket.notes ? 1 : 0) +
      (TICKET_NOTES[ticket.id]?.length || 0) +
      splitIssueParts(ticket.issues).long.length
    );
  }

  function activityLogBtnHtml(ticket, id) {
    const count = activityLogCount(ticket);
    const label = count
      ? `View ${count} update${count === 1 ? "" : "s"} and notes`
      : "View updates and notes";
    const shortLabel = count
      ? `${count} update${count === 1 ? "" : "s"} / note${count === 1 ? "" : "s"}`
      : "Updates & notes";
    return `<button type="button" class="activity-log-btn" id="${id}" aria-label="${esc(label)}" title="${esc(shortLabel)}">
      <svg class="icon" aria-hidden="true"><use href="#i-note"></use></svg>
      ${count ? `<span class="activity-log-badge" aria-hidden="true">${count}</span>` : ""}
    </button>`;
  }

  function bindActivityLogBtn(btn, ticket) {
    if (!btn) return;
    btn.onclick = (e) => {
      e.stopPropagation();
      openActivityLogModal(ticket);
    };
    btn.onkeydown = (e) => e.stopPropagation();
  }

  function noteWhenLabel(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  }

  function ticketNoteListHtml(ticket) {
    const logged = TICKET_NOTES[ticket.id] || [];
    const items = logged.map((n) => `
      <div class="ticket-note-item" data-note-id="${esc(n.id)}">
        <div class="ticket-note-body">
          <p class="ticket-note-text">${esc(n.note)}</p>
          <span class="ticket-note-when mono">${esc(noteWhenLabel(n.created))}${n.edited ? ` · edited ${esc(noteWhenLabel(n.edited))}` : ""}</span>
        </div>
        <!-- Edit and Delete sit apart (a gap and a divider), so one isn't tapped for the other. -->
        <div class="ticket-note-actions">
          <button type="button" class="ticket-note-action ticket-note-edit" data-edit-note="${esc(n.id)}" aria-label="Edit note" title="Edit note">
            <svg class="icon" aria-hidden="true"><use href="#i-pencil"></use></svg>
          </button>
          <span class="ticket-note-divider" aria-hidden="true"></span>
          <button type="button" class="ticket-note-action ticket-note-delete" data-delete-note="${esc(n.id)}" aria-label="Delete note" title="Delete note">
            <svg class="icon" aria-hidden="true"><use href="#i-trash"></use></svg>
          </button>
        </div>
      </div>`);
    // The check-in note isn't part of the log and can't be deleted from here —
    // it belongs to the ticket form. Like every repair note, it stays off invoices.
    if (ticket.notes) {
      items.push(`
        <div class="ticket-note-item is-checkin">
          <div class="ticket-note-body">
            <p class="ticket-note-text">${esc(ticket.notes)}</p>
            <span class="ticket-note-when">From check-in</span>
          </div>
        </div>`);
    }
    if (!items.length) return `<p class="ticket-note-empty">No notes yet.</p>`;
    return items.join("");
  }

  function activityLogBodyHtml(ticket) {
    const sections = [];
    const longIssueParts = splitIssueParts(ticket.issues).long;
    if (longIssueParts.length) {
      sections.push(`<section class="activity-log-section">
        <p class="field-label">Invoice note details</p>
        ${longIssueParts.map((p) => `<p class="ticket-detail-notes activity-log-note">${esc(p)}</p>`).join("")}
      </section>`);
    }
    // Notes are editable in place: type and press Enter to append one. The
    // list below is the internal log; ticket.notes (written at check-in) is
    // shown as the oldest entry so nothing that used to be visible here
    // disappears. None of these notes go on the customer's invoice.
    sections.push(`<section class="activity-log-section">
      <p class="field-label">Back Office Notes</p>
      <form id="ticketNoteForm" class="ticket-note-form" autocomplete="off">
        <input id="ticketNoteInput" class="text-input ticket-note-input"
          placeholder="Add a note, then press Enter" aria-label="Add a note" />
      </form>
      <p id="ticketNoteError" class="field-error" hidden></p>
      <div id="ticketNoteList" class="ticket-note-list">${ticketNoteListHtml(ticket)}</div>
    </section>`);
    const entries = parseHistoryEntries(ticket.history);
    if (entries.length) {
      sections.push(`<section class="activity-log-section">
        <p class="field-label">Updates</p>
        <div class="history-list">${entries
          .map(({ when, msg }) =>
            `<div class="history-item"><span class="history-dot"></span><div><div class="history-msg">${esc(msg)}</div><div class="history-when mono">${esc(when ? fmtDate(when) : "")}</div></div></div>`
          )
          .join("")}</div>
      </section>`);
    }
    if (!sections.length) return `<p class="empty-sub">No updates or notes recorded yet.</p>`;
    return sections.join("");
  }

  let activityLogTicket = null;

  function openActivityLogModal(ticket) {
    activityLogTicket = ticket;
    $("activityLogTitle").textContent = ticket.device || "Updates & notes";
    $("activityLogBody").innerHTML = activityLogBodyHtml(ticket);
    $("activityLogModal").hidden = false;
    bindTicketNoteForm(ticket);
    // Focus the note box rather than the close button — adding a note is what
    // this modal is usually opened to do.
    ($("ticketNoteInput") || $("closeActivityLogModal")).focus();
    loadTicketNotes(ticket);
  }

  // Notes are fetched per ticket rather than shipped with the ticket list —
  // the list is polled often and most tickets' notes are never looked at.
  async function loadTicketNotes(ticket) {
    try {
      const data = await api({ action: "listTicketNotes", ticketId: ticket.id });
      TICKET_NOTES[ticket.id] = data.notes || [];
      if (activityLogTicket && activityLogTicket.id === ticket.id) refreshTicketNoteList(ticket);
    } catch (_) {
      // Offline or rejected — the check-in note still renders, and adding a
      // note will surface its own error if that fails too.
    }
  }

  function refreshTicketNoteList(ticket) {
    const list = $("ticketNoteList");
    if (list) list.innerHTML = ticketNoteListHtml(ticket);
  }

  function bindTicketNoteForm(ticket) {
    const form = $("ticketNoteForm");
    const input = $("ticketNoteInput");
    const err = $("ticketNoteError");
    const list = $("ticketNoteList");
    if (!form || !input) return;

    async function submitNote() {
      const note = input.value.trim();
      if (!note) return;
      if (err) err.hidden = true;
      input.disabled = true;
      try {
        const data = await api({ action: "addTicketNote", ticketId: ticket.id, note });
        TICKET_NOTES[ticket.id] = data.notes || [];
        input.value = "";
        refreshTicketNoteList(ticket);
      } catch (e) {
        if (err) { err.textContent = "Couldn't add the note: " + e.message; err.hidden = false; }
      } finally {
        input.disabled = false;
        input.focus();
      }
    }

    // Enter is handled explicitly rather than relying on the form's implicit
    // submission: this form has no submit button (by design — the whole point
    // is type-and-press-Enter), and without one the browser doesn't reliably
    // fire submit. Verified: it does not fire here.
    input.onkeydown = (event) => {
      if (event.key !== "Enter" || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      submitNote();
    };
    // Kept so the form still behaves if a submit control is ever added.
    form.onsubmit = (event) => {
      event.preventDefault();
      submitNote();
    };

    // Pencil: the note turns into a box in place. Enter (or Save) saves, Esc (or Cancel) leaves it as it was.
    function startNoteEdit(item) {
      if (!item || item.classList.contains("is-editing")) return;
      const noteId = item.dataset.noteId;
      // Only one note open at a time: close the other one, then find this note again in the redrawn list.
      if (list.querySelector(".ticket-note-item.is-editing")) {
        refreshTicketNoteList(ticket);
        item = [...list.querySelectorAll(".ticket-note-item[data-note-id]")].find((el) => el.dataset.noteId === noteId);
        if (!item) return;
      }
      const current = (TICKET_NOTES[ticket.id] || []).find((n) => String(n.id) === String(noteId));
      if (!current) return;
      item.classList.add("is-editing");
      const body = item.querySelector(".ticket-note-body");
      body.innerHTML = `<textarea class="text-input ticket-note-edit-input" rows="2" aria-label="Edit note"></textarea>
        <div class="ticket-note-edit-actions">
          <button type="button" class="ghost-btn" data-note-cancel>Cancel</button>
          <button type="button" class="primary-btn" data-note-save>Save</button>
        </div>`;
      const area = body.querySelector("textarea");
      area.value = current.note;
      const fit = () => { area.style.height = "auto"; area.style.height = Math.min(area.scrollHeight, 220) + "px"; };
      area.addEventListener("input", fit);
      area.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); refreshTicketNoteList(ticket); return; }
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.stopPropagation(); saveNoteEdit(item, area); }
      });
      fit();
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    }
    async function saveNoteEdit(item, area) {
      const note = area.value.trim();
      const noteId = item.dataset.noteId;
      const before = (TICKET_NOTES[ticket.id] || []).find((n) => String(n.id) === String(noteId));
      if (!note) { area.focus(); if (err) { err.textContent = "A note can't be empty — use the bin to delete it instead."; err.hidden = false; } return; }
      if (before && note === before.note.trim()) { refreshTicketNoteList(ticket); return; }
      if (err) err.hidden = true;
      item.querySelectorAll("button, textarea").forEach((el) => { el.disabled = true; });
      try {
        const data = await api({ action: "updateTicketNote", ticketId: ticket.id, noteId, note });
        TICKET_NOTES[ticket.id] = data.notes || [];
        refreshTicketNoteList(ticket);
      } catch (e) {
        item.querySelectorAll("button, textarea").forEach((el) => { el.disabled = false; });
        area.focus();
        if (err) { err.textContent = "Couldn't save the note: " + e.message; err.hidden = false; }
      }
    }

    if (list) {
      list.onclick = async (event) => {
        const editing = event.target.closest(".ticket-note-item.is-editing");
        if (editing) {
          if (event.target.closest("[data-note-cancel]")) refreshTicketNoteList(ticket);
          else if (event.target.closest("[data-note-save]")) saveNoteEdit(editing, editing.querySelector("textarea"));
          return;
        }
        const editBtn = event.target.closest("[data-edit-note]");
        if (editBtn) { startNoteEdit(editBtn.closest(".ticket-note-item")); return; }
        const btn = event.target.closest("[data-delete-note]");
        if (!btn) return;
        if (!window.confirm("Delete this note?")) return;
        btn.disabled = true;
        try {
          const data = await api({ action: "deleteTicketNote", ticketId: ticket.id, noteId: btn.dataset.deleteNote });
          TICKET_NOTES[ticket.id] = data.notes || [];
          refreshTicketNoteList(ticket);
        } catch (e) {
          btn.disabled = false;
          if (err) { err.textContent = "Couldn't delete the note: " + e.message; err.hidden = false; }
        }
      };
    }
  }

  function closeActivityLogModal() {
    $("activityLogModal").hidden = true;
    activityLogTicket = null;
  }

  $("closeActivityLogModal").addEventListener("click", closeActivityLogModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("activityLogModal").hidden) closeActivityLogModal();
  });

  let currentModalTicket = null;

  const INLINE_EDIT_FIELDS = {
    customerName: { type: "text", required: true },
    phone: { type: "tel", required: false },
    email: { type: "email", required: false },
    device: { type: "text", required: true },
    deviceColor: { type: "text", required: true, maxLength: 80 },
    repairDueDate: { type: "date", required: false },
    repairCost: { type: "number", required: false },
    amountPaid: { type: "number", required: false },
    // Card payments/payouts (the card-machine reconciliation ledger) were
    // retired — "Card" is no longer offered here so nothing new can feed
    // that ledger. The card:debit/card:credit values are still recognized
    // below purely to label tickets that already have one on file.
    paymentMethod: {
      type: "select",
      required: false,
      options: [
        { value: "", label: "Not recorded" },
        { value: "cash", label: "Cash" },
        { value: "transfer", label: "Bank transfer" },
      ],
    },
  };

  const PAYMENT_METHOD_LABELS = {
    "": "Not recorded",
    cash: "Cash",
    "card:debit": "Card — Debit",
    "card:credit": "Card — Credit",
    transfer: "Bank transfer",
  };
  /** The single value the picker works in, from the ticket's two fields. */
  function paymentMethodValue(ticket) {
    if (ticket.paymentMethod !== "card") return ticket.paymentMethod || "";
    return "card:" + (ticket.cardType === "credit" ? "credit" : "debit");
  }

  function fieldDisplayHtml(field, ticket) {
    switch (field) {
      case "customerName": return esc(ticket.customerName || "Unknown customer");
      case "phone": {
        if (!ticket.phone) return "—";
        // WhatsApp moved here from the footer (Refund took its place).
        const notifyUrl = whatsAppNotifyUrl(ticket);
        return `<a class="ticket-tel" href="tel:${esc(ticket.phone)}">${esc(ticket.phone)}</a>` +
          (notifyUrl ? ` <a class="ticket-whatsapp-link" href="${esc(notifyUrl)}" target="_blank" rel="noopener" title="Message on WhatsApp"><svg class="icon"><use href="#i-chat"></use></svg>WhatsApp</a>` : "");
      }
      case "email": return ticket.email ? `<a class="ticket-tel" href="mailto:${esc(ticket.email)}">${esc(ticket.email)}</a>` : "—";
      case "device": return esc(ticket.device || "—");
      case "deviceColor": return esc(ticket.deviceColor || "Not recorded");
      case "repairDueDate": return esc(repairDueDateLabel(ticket.repairDueDate));
      case "repairCost": return formatMoney(ticket.repairCost);
      case "amountPaid": return formatMoney(ticket.amountPaid);
      case "paymentMethod":
        return esc(PAYMENT_METHOD_LABELS[paymentMethodValue(ticket)] || "Not recorded");
      default: return "—";
    }
  }

  function openTicketModal(ticket) {
    currentModalTicket = ticket;
    const hasPhone = !!ticket.phone;
    const technician = ticket.technician || "Unassigned";
    const issueSummary = issueSummaryText(ticket.issues);
    $("ticketModalBody").innerHTML = `
      <div class="ticket-detail-hero">
        <span class="ticket-device-icon"><svg class="icon"><use href="#${deviceTypeIcon(ticket.device)}"></use></svg></span>
        <div class="ticket-detail-hero-main">
          <h4 class="ticket-detail-title">${esc(ticket.device || "Device")}</h4>
          ${issueSummary ? `<p class="ticket-detail-issue">${esc(issueSummary)}</p>` : ""}
          <p class="ticket-detail-id mono">#${esc(ticket.id || "")}</p>
        </div>
        <div class="ticket-detail-hero-actions">
          ${activityLogBtnHtml(ticket, "ticketModalActivity")}
          <button type="button" class="status-badge status-badge-btn ${STATUS_CLASS[ticket.status] || "st-received"}" id="ticketModalStatus" aria-label="Change status (currently ${esc(ticket.status || "—")})">${esc(ticket.status || "—")}</button>
        </div>
      </div>
      <section class="ticket-detail-section"><p class="field-label">Customer & device</p><div class="ticket-detail-grid">
        ${detailRow("i-user", "Customer", fieldDisplayHtml("customerName", ticket), "", "customerName")}
        ${detailRow("i-phone", "Phone", fieldDisplayHtml("phone", ticket), "", "phone")}
        ${detailRow("i-mail", "Email", fieldDisplayHtml("email", ticket), "", "email")}
        ${detailRow("i-device", "Device", fieldDisplayHtml("device", ticket), "", "device")}
        ${detailRow("i-device", "Device color", fieldDisplayHtml("deviceColor", ticket), "", "deviceColor")}
        ${detailRow("i-user", "Technician", esc(technician))}
        ${detailRow("i-calendar", "Due date", fieldDisplayHtml("repairDueDate", ticket), repairCheckAlertReason(ticket) ? "repair-due-alert-text" : "", "repairDueDate")}
        ${detailRow("i-tools", "Stock used", esc(ticket.inventoryItemLabel || "No stock item used"))}
      </div></section>
      <section class="ticket-detail-section" id="ticketAccessoriesSection">${accessoriesSectionStaticHtml(ticket)}</section>
      <section class="ticket-detail-section"><p class="field-label">Payment</p><div class="ticket-detail-grid">
        ${detailRow("i-cash", "Repair cost", fieldDisplayHtml("repairCost", ticket), "money-positive", "repairCost")}
        ${detailRow("i-cash", "Amount paid", fieldDisplayHtml("amountPaid", ticket), "money-positive", "amountPaid")}
        ${detailRow("i-cash", "Balance due", formatMoney(balanceDue(ticket.repairCost, ticket.amountPaid)), balanceTone(ticket.repairCost, ticket.amountPaid))}
        ${detailRow("i-cash", "Paid by", fieldDisplayHtml("paymentMethod", ticket), "", "paymentMethod")}
        ${Number(ticket.refunded) > 0 ? detailRow("i-restore", "Refunded", esc(formatMoney(ticket.refunded)), "money-due") : ""}
      </div><div id="ticketRecordPayment">${paymentActionsHtml(ticket)}</div></section>
      ${supplierSectionHtml(ticket)}
      <section class="ticket-detail-section" id="ticketIssuesSection">${issuesSectionStaticHtml(ticket)}</section>
      <section class="ticket-detail-section"><p class="field-label">Diagnostics</p>
        <div id="ticketDiagnostics" data-ticket-id="${esc(ticket.id || "")}"><p class="ops-empty">Loading…</p></div>
      </section>
      <section class="ticket-detail-section" id="ticketIntelSection" hidden></section>
      <section class="ticket-detail-section"><p class="field-label">Photos, videos &amp; PDFs</p>
        <div class="ticket-media-gallery" id="ticketMediaGallery"><p class="ops-empty ticket-media-loading">Loading…</p></div>
        <div class="ticket-media-add-row">
          <label class="ghost-btn ticket-media-add-btn" id="ticketMediaAddBtn">
            <svg class="icon"><use href="#i-camera"></use></svg><span>Add photo/video</span>
            <input type="file" accept="image/*,video/*" capture="environment" hidden id="ticketMediaInput" />
          </label>
          <!-- No capture attribute here: on a phone that would open the camera instead of the files. -->
          <label class="ghost-btn ticket-media-add-btn" id="ticketPdfAddBtn">
            <svg class="icon"><use href="#i-invoice"></use></svg><span>Add PDF</span>
            <input type="file" accept="application/pdf,.pdf" hidden id="ticketPdfInput" />
          </label>
        </div>
        <p class="field-error" id="ticketMediaError" hidden></p>
      </section>`;

    loadSupplierCost(ticket);
    $("ticketModalFooter").innerHTML = `
      ${hasPhone ? `<a class="primary-btn" href="tel:${esc(ticket.phone)}"><svg class="icon"><use href="#i-phone"></use></svg>Call client</a>` : ""}
      ${refundButtonHtml(ticket)}
      ${ticket.status === "Repaired" ? `<button type="button" class="ghost-btn" id="ticketModalReadyEmail"><svg class="icon"><use href="#i-mail"></use></svg>Ready email</button>` : ""}
      <button type="button" class="ghost-btn" id="ticketModalAssign"><svg class="icon"><use href="#i-user"></use></svg>${ticket.technician ? "Reassign" : "Assign"}</button>
      <button type="button" class="ghost-btn" id="ticketModalInvoice"><svg class="icon"><use href="#i-receipt"></use></svg>Invoice</button>
      ${typeof window.RPC_ASK_ORIN === "function" ? `<button type="button" class="ghost-btn orin-ask-btn" id="ticketModalOrin"><svg class="icon"><use href="#i-orin"></use></svg>Ask Sorin</button>` : ""}
      <button type="button" class="ghost-btn" id="ticketModalEdit"><svg class="icon"><use href="#i-pencil"></use></svg>Edit</button>
      <button type="button" class="ghost-btn danger-btn" id="ticketModalDelete"><svg class="icon"><use href="#i-trash"></use></svg><span class="visually-hidden">Delete</span></button>`;
    bindActivityLogBtn($("ticketModalActivity"), ticket);
    $("ticketModalStatus").onclick = () => { closeTicketModal(); openStatusModalForTicket(ticket); };
    $("ticketModalAssign").onclick = () => { closeTicketModal(); openTechnicianModalForTicket(ticket); };
    if ($("ticketModalOrin")) $("ticketModalOrin").onclick = () => { closeTicketModal(); window.RPC_ASK_ORIN({ view: "repair", repairId: ticket.id }); };
    $("ticketModalRefund").onclick = () => logTicketRefund();
    $("ticketModalEdit").onclick = () => { closeTicketModal(); openForm(ticket); };
    $("ticketModalInvoice").onclick = (e) => openInvoiceForTicket(ticket, e.currentTarget);
    $("ticketModalDelete").onclick = async () => { if (await deleteTicket(ticket)) closeTicketModal(); };
    if ($("ticketModalReadyEmail")) $("ticketModalReadyEmail").onclick = () => { closeTicketModal(); offerReadyNotice(ticket); };
    bindTicketMediaControls(ticket);
    loadTicketMedia(ticket);
    // Rendered by assets/diagnostics.js, which owns the test layouts.
    if (typeof window.RPC_RENDER_TICKET_DIAGNOSTICS === "function") {
      window.RPC_RENDER_TICKET_DIAGNOSTICS($("ticketDiagnostics"), ticket, { onOpen: closeTicketModal });
    }
    // Customer messages for this repair, when this device may see them (assets/intel.js).
    if (typeof window.RPC_RENDER_TICKET_INTEL === "function") window.RPC_RENDER_TICKET_INTEL($("ticketIntelSection"), ticket);
    $("ticketModal").hidden = false;
    $("closeTicketModal").focus();
  }

  // Lets other tabs (Reminders) jump straight to a specific repair ticket.
  async function openTicketById(id) {
    navigateTo("intake");
    closeNavDrawer();
    if (!loadedOnce) await loadTickets();
    const ticket = TICKETS.find((t) => t.id === id);
    if (ticket) openTicketModal(ticket);
    else if (typeof window.RPC_TOAST === "function") window.RPC_TOAST("Couldn't find that repair ticket — it may have been deleted.");
  }
  window.RPC_OPEN_TICKET_BY_ID = openTicketById;
  // Lets other modules (e.g. assets/parts-orders.js, after it flips a
  // linked repair's status to "Part Ordered") make sure this list isn't
  // showing stale data next time it's viewed.
  window.RPC_RELOAD_TICKETS = () => loadTickets();

  // The repair open in the window right now (the command bar attaches it).
  window.RPC_CURRENT_REPAIR_ID = () => (currentModalTicket && !$("ticketModal").hidden ? currentModalTicket.id : "");
  function closeTicketModal() {
    closeMediaViewer();
    $("ticketModal").hidden = true;
    currentModalTicket = null;
    activeTicketMedia = [];
  }
  $("closeTicketModal").addEventListener("click", closeTicketModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isMediaViewerOpen()) return;
    if (e.key === "Escape" && !$("ticketModal").hidden) closeTicketModal();
  });

  $("ticketModalBody").addEventListener("click", (e) => {
    const pencilBtn = e.target.closest("[data-edit-field]");
    if (pencilBtn) { startInlineEdit(pencilBtn.closest(".ticket-detail-row"), pencilBtn.dataset.editField); return; }
    const saveBtn = e.target.closest("[data-save-field]");
    if (saveBtn) { saveInlineEdit(saveBtn.closest(".ticket-detail-row"), saveBtn.dataset.saveField); return; }
    const cancelBtn = e.target.closest("[data-cancel-field]");
    if (cancelBtn) { renderDetailRowStatic(cancelBtn.closest(".ticket-detail-row"), cancelBtn.dataset.cancelField); return; }
    if (e.target.closest("[data-record-payment]")) { recordTicketPayment(); return; }
    if (e.target.closest("[data-edit-issues]")) { startIssuesEdit(); return; }
    const issueChoice = e.target.closest("[data-issue-choice]");
    if (issueChoice) { toggleIssueChoice(issueChoice); return; }
    if (e.target.closest("[data-save-issues]")) { saveIssuesEdit(); return; }
    if (e.target.closest("[data-cancel-issues]")) { renderIssuesSectionStatic(); return; }
    if (e.target.closest("[data-edit-accessories]")) { startAccessoriesEdit(); return; }
    if (e.target.closest("[data-save-accessories]")) { saveAccessoriesEdit(); return; }
    if (e.target.closest("[data-cancel-accessories]")) { renderAccessoriesSectionStatic(); return; }
    if (handleAccessoryClick($("ticketAccessoriesPicker"), e.target)) return;
  });
  $("ticketModalBody").addEventListener("change", (e) => {
    const select = e.target.closest("[data-issues-price-issue]");
    if (!select) return;
    issuesEditPriceChoices[select.dataset.issuesPriceIssue] = select.value;
    refreshIssuesEditPrice();
  });

  // ---- Accessories left with the device --------------------------------------
  // Its own section with a pencil, like Issues, so what the client left can
  // be filled in or corrected after check-in — and is in plain view at pickup.
  function accessoriesSectionStaticHtml(ticket) {
    const value = ticket.accessories || "";
    let body;
    if (!value) {
      body = `<p class="ops-empty accessory-empty">Not recorded — tap the pencil to note what the client left.</p>`;
    } else if (value === NO_ACCESSORIES) {
      body = `<p class="accessory-none">Nothing — the client kept everything.</p>`;
    } else {
      body = `<div class="issue-tags issue-tags-readonly">${accessoryItems(value).map((item) =>
        `<span class="issue-chip accessory-chip"><svg class="icon" aria-hidden="true"><use href="#${item.icon}"></use></svg> ${esc(accessoryItemLabel(item))}</span>`).join("")}</div>`;
    }
    return `<div class="ticket-issues-head"><p class="field-label">Left with device</p>
      <button type="button" class="icon-btn ghost-btn ticket-detail-edit-btn" data-edit-accessories aria-label="Edit what was left with the device"><svg class="icon"><use href="#i-pencil"></use></svg></button></div>
      ${body}`;
  }

  function renderAccessoriesSectionStatic() {
    const section = $("ticketAccessoriesSection");
    if (section && currentModalTicket) section.innerHTML = accessoriesSectionStaticHtml(currentModalTicket);
  }

  function startAccessoriesEdit() {
    const section = $("ticketAccessoriesSection");
    if (!section || !currentModalTicket) return;
    section.innerHTML = `<p class="field-label">Left with device</p>
      <div id="ticketAccessoriesPicker" class="accessory-picker">${accessoryPickerHtml(currentModalTicket.accessories || "")}</div>
      <div class="ticket-issues-actions">
        <button type="button" class="ghost-btn" data-cancel-accessories>Cancel</button>
        <button type="button" class="primary-btn" data-save-accessories><svg class="icon"><use href="#i-check"></use></svg>Save</button>
      </div>`;
    sizeAccessoryDetails(section);
    section.querySelector(".accessory-toggle")?.focus();
  }

  async function saveAccessoriesEdit() {
    const section = $("ticketAccessoriesSection");
    const picker = $("ticketAccessoriesPicker");
    if (!section || !picker || !currentModalTicket) return;
    const otherInput = picker.querySelector("[data-accessory-other]");
    otherInput?.classList.remove("field-error-input");
    if (accessoryOtherMissing(picker)) {
      otherInput?.classList.add("field-error-input");
      otherInput?.focus();
      toast("Describe what else the client left, or untick Other.");
      return;
    }
    const accessories = readAccessoryPicker(picker);
    if (accessories === (currentModalTicket.accessories || "")) {
      renderAccessoriesSectionStatic();
      return;
    }
    const saveBtn = section.querySelector("[data-save-accessories]");
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await api({ action: "update", id: currentModalTicket.id, accessories });
      if (!res.ok) throw new Error(res.error || "Save failed");
      mergeTicket(res.ticket);
      currentModalTicket = TICKETS.find((t) => t.id === currentModalTicket.id) || currentModalTicket;
      renderAccessoriesSectionStatic();
      render();
      toast("Saved what was left with the device.", { tone: "info", duration: 2500 });
    } catch (err) {
      if (saveBtn) saveBtn.disabled = false;
      toast(`Couldn't save: ${err.message}. Check your connection and try again.`);
    }
  }

  // ---- Inline issues editor -------------------------------------------------
  // The Issues section gets its own pencil, like the rows above it, so a
  // repair's issues can be corrected after check-in (e.g. once a diagnostic
  // finds the real fault) without reopening the whole edit form.
  function issuesSectionStaticHtml(ticket) {
    return `<div class="ticket-issues-head"><p class="field-label">Invoice Notes</p>
      <button type="button" class="icon-btn ghost-btn ticket-detail-edit-btn" data-edit-issues aria-label="Edit invoice notes"><svg class="icon"><use href="#i-pencil"></use></svg></button></div>
      <div class="issue-tags issue-tags-readonly">${issueTagsHtml(ticket.issues)}</div>`;
  }

  function renderIssuesSectionStatic() {
    const section = $("ticketIssuesSection");
    if (section && currentModalTicket) section.innerHTML = issuesSectionStaticHtml(currentModalTicket);
  }

  // Price-list option picked per issue while editing (e.g. OLED vs Incell
  // screen), same as priceChoices on the check-in form.
  let issuesEditPriceChoices = {};

  function issuesEditSelection() {
    const section = $("ticketIssuesSection");
    return new Set([...(section?.querySelectorAll(".issue-toggle.active") || [])].map((b) => b.dataset.issueChoice));
  }

  // The repair cost the chosen issues come to on the price list, or null
  // when none of them has a price for this device (cost is then left alone).
  function issuesEditPriceSuggestion() {
    if (!currentModalTicket) return null;
    return priceSuggestionFor(currentModalTicket.device, [...issuesEditSelection()], issuesEditPriceChoices);
  }

  // Tells staff, before they save, what changing the issues does to the
  // repair cost — so a new price is never a surprise, and an unpriced issue
  // is flagged rather than silently left at the old cost.
  function refreshIssuesEditPrice() {
    const box = $("ticketIssuesPrice");
    if (!box || !currentModalTicket) return;
    const selected = issuesEditSelection();
    const suggestion = issuesEditPriceSuggestion();
    const currentCost = priceNumber(currentModalTicket.repairCost);
    const priced = new Set(suggestion ? suggestion.lines.map((l) => l.issue) : []);
    const unpriced = [...selected].filter((issue) => !priced.has(issue));
    if (!suggestion) {
      box.innerHTML = selected.size
        ? `<p class="ticket-issues-price-note">No price-list price for these issues on ${esc(currentModalTicket.device || "this device")} — repair cost stays ${esc(formatMoney(currentModalTicket.repairCost))}. Use the Repair cost pencil to change it.</p>`
        : "";
      return;
    }
    const changes = currentCost !== suggestion.total;
    box.innerHTML = `
      <ul class="price-suggest-lines">
        ${suggestion.lines.map((l) => `
          <li>
            ${l.options.length > 1
              ? `<select class="price-suggest-select" data-issues-price-issue="${esc(l.issue)}" aria-label="Price option for ${esc(l.issue)}">
                  ${l.options.map((o) => `<option value="${esc(o.type)}"${o.type === l.type ? " selected" : ""}>${esc(o.type)} — ${esc(formatMoney(o.value))}</option>`).join("")}
                </select>`
              : `<span class="price-suggest-type">${esc(l.type)}</span><strong>${esc(formatMoney(l.value))}</strong>`}
          </li>`).join("")}
      </ul>
      <p class="ticket-issues-price-note">${changes
        ? `Repair cost will change from ${esc(formatMoney(currentModalTicket.repairCost))} to <strong>${esc(formatMoney(suggestion.total))}</strong>.`
        : `Repair cost stays <strong>${esc(formatMoney(suggestion.total))}</strong>.`}
        ${unpriced.length ? ` ${esc(unpriced.join(", "))} ${unpriced.length === 1 ? "isn't" : "aren't"} on the price list — add ${unpriced.length === 1 ? "its" : "their"} charge with the Repair cost pencil after saving.` : ""}</p>`;
  }

  function startIssuesEdit() {
    const section = $("ticketIssuesSection");
    if (!section || !currentModalTicket) return;
    const { selected, otherText } = parseIssuesString(currentModalTicket.issues);
    issuesEditPriceChoices = {};
    section.innerHTML = `<p class="field-label">Invoice Notes</p>
      <div class="issue-tags">${ISSUES.map((issue) =>
        `<button type="button" class="issue-toggle${selected.has(issue) ? " active" : ""}" data-issue-choice="${esc(issue)}" aria-pressed="${selected.has(issue)}">${esc(issue)}</button>`).join("")}</div>
      <input type="text" class="text-input issue-other-input" id="ticketIssuesOther" placeholder="Describe the repair — this prints on the customer's invoice" value="${esc(otherText)}"${selected.has("Other") ? "" : " hidden"} />
      <div class="ticket-issues-price" id="ticketIssuesPrice"></div>
      <div class="ticket-issues-actions">
        <button type="button" class="ghost-btn" data-cancel-issues>Cancel</button>
        <button type="button" class="primary-btn" data-save-issues><svg class="icon"><use href="#i-check"></use></svg>Save invoice notes</button>
      </div>`;
    refreshIssuesEditPrice();
    section.querySelector(".issue-toggle")?.focus();
  }

  function toggleIssueChoice(btn) {
    const on = !btn.classList.contains("active");
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
    if (btn.dataset.issueChoice === "Other") {
      const other = $("ticketIssuesOther");
      other.hidden = !on;
      if (on) other.focus();
    }
    refreshIssuesEditPrice();
  }

  function findDetailRow(label) {
    for (const el of document.querySelectorAll("#ticketModalBody .ticket-detail-label")) {
      if (el.textContent.trim() === label) return el.closest(".ticket-detail-row");
    }
    return null;
  }

  async function saveIssuesEdit() {
    const section = $("ticketIssuesSection");
    if (!section || !currentModalTicket) return;
    const selected = issuesEditSelection();
    const otherInput = $("ticketIssuesOther");
    otherInput.classList.remove("field-error-input");
    if (selected.has("Other") && !otherInput.value.trim()) {
      otherInput.classList.add("field-error-input");
      otherInput.focus();
      toast("Describe the repair for the invoice, or untick Other.");
      return;
    }
    const issues = joinIssues(selected, otherInput.value);
    if (!issues) {
      toast("Select at least one issue.");
      return;
    }
    // A new set of issues is a different repair, so it takes the price-list
    // cost for them (the preview above showed staff this before saving).
    // With no price-list match the cost is left as it was.
    const suggestion = issuesEditPriceSuggestion();
    const newCost = suggestion && suggestion.total !== priceNumber(currentModalTicket.repairCost) ? suggestion.total : null;
    if (issues === (currentModalTicket.issues || "").trim() && newCost == null) {
      renderIssuesSectionStatic();
      return;
    }
    const saveBtn = section.querySelector("[data-save-issues]");
    if (saveBtn) saveBtn.disabled = true;
    try {
      const previousTicket = { ...currentModalTicket };
      const payload = { action: "update", id: currentModalTicket.id, issues, issue: issues };
      if (newCost != null) payload.repairCost = newCost;
      const res = await api(payload);
      if (!res.ok) throw new Error(res.error || "Save failed");
      mergeTicket(res.ticket);
      currentModalTicket = TICKETS.find((t) => t.id === currentModalTicket.id) || currentModalTicket;
      renderIssuesSectionStatic();
      const heroIssue = document.querySelector("#ticketModalBody .ticket-detail-issue");
      if (heroIssue) heroIssue.textContent = issueSummaryText(currentModalTicket.issues);
      if (newCost != null) {
        const costRow = findDetailRow("Repair cost");
        if (costRow) renderDetailRowStatic(costRow, "repairCost");
      }
      await syncLinkedInvoiceFromRepair(currentModalTicket, previousTicket, issuesEditPriceChoices);
      render();
      toast(
        newCost != null ? `Invoice notes saved and repair cost updated to ${formatMoney(newCost)}.` : "Invoice notes saved.",
        { tone: "info", duration: 3000 }
      );
    } catch (err) {
      if (saveBtn) saveBtn.disabled = false;
      toast(`Couldn't save invoice notes: ${err.message}. Check your connection and try again.`);
    }
  }

  function startInlineEdit(rowEl, field) {
    if (!rowEl || !currentModalTicket) return;
    const cfg = INLINE_EDIT_FIELDS[field];
    if (!cfg) return;
    const currentValue = currentModalTicket[field] == null ? "" : currentModalTicket[field];
    const control = cfg.type === "select"
      ? `<select class="text-input select-input ticket-inline-input">${cfg.options.map((opt) =>
          `<option value="${esc(opt.value)}"${opt.value === paymentMethodValue(currentModalTicket) ? " selected" : ""}>${esc(opt.label)}</option>`).join("")}</select>`
      : `<input type="${cfg.type}" class="text-input ticket-inline-input" value="${esc(currentValue)}" ${cfg.type === "number" ? 'min="0" step="0.01"' : ""} />`;
    rowEl.querySelector(".ticket-detail-value").outerHTML = `
      <span class="ticket-detail-value ticket-detail-editing">
        ${control}
        <button type="button" class="icon-btn ghost-btn" data-save-field="${field}" aria-label="Save"><svg class="icon"><use href="#i-check"></use></svg></button>
        <button type="button" class="icon-btn ghost-btn" data-cancel-field="${field}" aria-label="Cancel"><svg class="icon"><use href="#i-xmark"></use></svg></button>
      </span>`;
    const input = rowEl.querySelector(".ticket-inline-input");
    if (cfg.maxLength) input.maxLength = cfg.maxLength;
    input.focus();
    rowEl.querySelector("[data-edit-field]")?.remove();
  }

  function renderDetailRowStatic(rowEl, field) {
    if (!rowEl || !currentModalTicket) return;
    rowEl.querySelector(".ticket-detail-value")?.remove();
    // Also redrawn from outside its own editor (an issues edit re-prices the
    // repair), when the row still has its pencil — drop it so it isn't doubled.
    rowEl.querySelector("[data-edit-field]")?.remove();
    const valueClass = field === "repairCost" || field === "amountPaid"
      ? "money-positive"
      : field === "repairDueDate" && repairCheckAlertReason(currentModalTicket)
        ? "repair-due-alert-text"
        : "";
    rowEl.insertAdjacentHTML("beforeend", detailValueHtml(fieldDisplayHtml(field, currentModalTicket), valueClass, field));
    // Balance due has no pencil of its own — it's derived from these two
    // fields, so it must be recomputed whenever either one saves, or it's
    // left showing stale math that looks like the edit didn't take.
    if (field === "repairCost" || field === "amountPaid") {
      refreshBalanceDueRow();
      const slot = $("ticketRecordPayment");
      if (slot) slot.innerHTML = paymentActionsHtml(currentModalTicket);
    }
  }

  function refreshBalanceDueRow() {
    if (!currentModalTicket) return;
    const labels = document.querySelectorAll("#ticketModalBody .ticket-detail-label");
    for (const label of labels) {
      if (label.textContent.trim() !== "Balance due") continue;
      const row = label.closest(".ticket-detail-row");
      const valueEl = row?.querySelector(".ticket-detail-value");
      if (!valueEl) break;
      valueEl.textContent = formatMoney(balanceDue(currentModalTicket.repairCost, currentModalTicket.amountPaid));
      valueEl.className = "ticket-detail-value " + balanceTone(currentModalTicket.repairCost, currentModalTicket.amountPaid);
      break;
    }
  }

  const FIELD_LABELS = {
    customerName: "Customer",
    phone: "Phone",
    email: "Email",
    device: "Device",
    deviceColor: "Device color",
    repairDueDate: "Due date",
    repairCost: "Repair cost",
    amountPaid: "Amount paid",
    paymentMethod: "Payment method",
  };

  async function saveInlineEdit(rowEl, field) {
    if (!rowEl || !currentModalTicket) return;
    const cfg = INLINE_EDIT_FIELDS[field];
    const input = rowEl.querySelector(".ticket-inline-input");
    if (!cfg || !input) return;
    const raw = input.value.trim();
    input.classList.remove("field-error-input");
    if (cfg.required && !raw) {
      input.classList.add("field-error-input");
      toast(`${FIELD_LABELS[field] || "This field"} can't be empty.`);
      return;
    }
    // Numbers must be a valid non-negative amount — the server rejects
    // anything else, so catch it here with a clear message rather than
    // letting the request bounce back as a generic failure.
    if (cfg.type === "number" && raw !== "" && !/^\d+(?:\.\d{1,2})?$/.test(raw)) {
      input.classList.add("field-error-input");
      toast(`${FIELD_LABELS[field] || "Amount"} must be a valid amount (e.g. 950 or 950.00).`);
      return;
    }
    const value = cfg.type === "number" ? (raw === "" ? null : Number(raw)) : raw;
    let inferredIssues = "";
    if (field === "repairCost") {
      const helper = window.RPC_REPAIR_TYPE_INFERENCE;
      if (helper && helper.isDiagnosticOnly(currentModalTicket.issues)) {
        const inferred = helper.inferRepairType({
          device: currentModalTicket.device,
          price: value,
          models: window.RPC_PRICE_MODELS,
        });
        if (inferred.status === "unique") {
          inferredIssues = inferred.candidate.issue;
        } else if (inferred.status === "ambiguous") {
          const choices = [...new Set(inferred.candidates.map((candidate) => candidate.issue))];
          const choiceText = choices.map((choice, index) => `${index + 1}. ${choice}`).join("\n");
          const entered = window.prompt(
            `This ${inferred.model.name} price matches more than one repair:\n\n${choiceText}\n\nEnter the number for the repair type, or Cancel to keep Diagnostic Needed.`
          );
          const index = Number(entered) - 1;
          if (Number.isInteger(index) && choices[index]) inferredIssues = choices[index];
        }
      }
    }
    const saveBtn = rowEl.querySelector("[data-save-field]");
    if (saveBtn) saveBtn.disabled = true;
    // "card:credit" is one choice on screen but paymentMethod + cardType to
    // the API, which is what drives the card takings ledger.
    const payload = field === "paymentMethod"
      ? { paymentMethod: raw.startsWith("card") ? "card" : raw, cardType: raw.startsWith("card") ? raw.split(":")[1] : "" }
      : { [field]: value, ...(inferredIssues ? { issues: inferredIssues, issue: inferredIssues } : {}) };
    try {
      const previousTicket = { ...currentModalTicket };
      const res = await api(Object.assign({ action: "update", id: currentModalTicket.id }, payload));
      if (!res.ok) throw new Error(res.error || "Save failed");
      mergeTicket(res.ticket);
      currentModalTicket = TICKETS.find((t) => t.id === currentModalTicket.id) || currentModalTicket;
      renderDetailRowStatic(rowEl, field);
      if (field === "repairCost" || field === "amountPaid" || field === "device") {
        await syncLinkedInvoiceFromRepair(currentModalTicket, previousTicket);
      }
      render();
      // A card payment (or a change to one) has just moved money in the
      // takings ledger, so don't leave the Account tab showing a stale balance.
      if (field === "paymentMethod" || field === "amountPaid") {
        if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
      }
      toast(
        inferredIssues
          ? `Repair cost saved and repair type updated to ${inferredIssues}.`
          : `${FIELD_LABELS[field] || "Change"} saved.`,
        { tone: "info", duration: 2500 }
      );
    } catch (err) {
      if (saveBtn) saveBtn.disabled = false;
      input.classList.add("field-error-input");
      // Never fail silently — a slow cold start, a dropped connection, or a
      // rejected value should tell staff what happened instead of looking
      // like the button did nothing.
      toast(`Couldn't save ${FIELD_LABELS[field] || "change"}: ${err.message}. Check your connection and try again.`);
    }
  }

  function detailValueHtml(value, valueClass, field) {
    const pencil = field ? `<button type="button" class="icon-btn ghost-btn ticket-detail-edit-btn" data-edit-field="${field}" aria-label="Edit"><svg class="icon"><use href="#i-pencil"></use></svg></button>` : "";
    return `<span class="ticket-detail-value ${valueClass}">${value}</span>${pencil}`;
  }

  function detailRow(iconName, label, value, valueClass = "", field = "") {
    return `<div class="ticket-detail-row"><svg class="icon"><use href="#${iconName}"></use></svg><span class="ticket-detail-label">${esc(label)}</span>${detailValueHtml(value, valueClass, field)}</div>`;
  }

  // ---- In-app media viewer -------------------------------------------------
  let activeTicketMedia = [];
  let mediaViewerItems = [];
  let mediaViewerIndex = 0;

  function isMediaViewerOpen() {
    const modal = $("mediaViewerModal");
    return !!modal && !modal.hidden;
  }

  function mediaViewerCurrentItem() {
    return mediaViewerItems[mediaViewerIndex] || null;
  }

  function mediaViewerLabel(item, index, total) {
    const kind = item?.type === "video" ? "Video" : "Photo";
    return `${kind} ${index + 1} of ${total}`;
  }

  function renderMediaViewer() {
    const item = mediaViewerCurrentItem();
    const stage = $("mediaViewerStage");
    if (!item || !stage) return;
    const total = mediaViewerItems.length;
    const label = mediaViewerLabel(item, mediaViewerIndex, total);
    $("mediaViewerTitle").textContent = item.type === "video" ? "Device video" : "Device photo";
    $("mediaViewerMeta").textContent = currentModalTicket?.device || "Device media";
    $("mediaViewerCounter").textContent = label;
    $("mediaViewerOpenOriginal").href = item.url;
    $("mediaViewerOpenOriginal").hidden = String(item.url || "").startsWith("blob:");
    $("mediaViewerPrev").disabled = total < 2;
    $("mediaViewerNext").disabled = total < 2;
    stage.innerHTML = item.type === "video"
      ? `<video class="media-viewer-media" src="${esc(item.url)}" controls autoplay playsinline preload="metadata"></video>`
      : `<img class="media-viewer-media" src="${esc(item.url)}" alt="${esc(label)}" />`;
  }

  function openMediaViewer(items, index = 0) {
    const cleanItems = (items || []).filter((item) => item && item.url);
    if (!cleanItems.length) return;
    mediaViewerItems = cleanItems;
    mediaViewerIndex = Math.min(Math.max(Number(index) || 0, 0), mediaViewerItems.length - 1);
    renderMediaViewer();
    $("mediaViewerModal").hidden = false;
    $("closeMediaViewer")?.focus();
  }

  function closeMediaViewer() {
    const modal = $("mediaViewerModal");
    if (!modal || modal.hidden) return;
    const media = $("mediaViewerStage")?.querySelector("video");
    if (media) media.pause();
    modal.hidden = true;
    $("mediaViewerStage").innerHTML = "";
    mediaViewerItems = [];
    mediaViewerIndex = 0;
  }

  function stepMediaViewer(delta) {
    if (!mediaViewerItems.length) return;
    mediaViewerIndex = (mediaViewerIndex + delta + mediaViewerItems.length) % mediaViewerItems.length;
    renderMediaViewer();
  }

  $("closeMediaViewer")?.addEventListener("click", closeMediaViewer);
  $("mediaViewerPrev")?.addEventListener("click", () => stepMediaViewer(-1));
  $("mediaViewerNext")?.addEventListener("click", () => stepMediaViewer(1));
  document.addEventListener("keydown", (e) => {
    if (!isMediaViewerOpen()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeMediaViewer();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopImmediatePropagation();
      stepMediaViewer(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopImmediatePropagation();
      stepMediaViewer(1);
    }
  });

  // ---- Ticket media (photos & videos of the physical device) ----------------
  // Files upload from the browser straight to Cloudflare R2: api/media-upload.js
  // (phase 1) validates the file and returns a short-lived presigned PUT URL,
  // the browser PUTs the file bytes straight to R2 (phase 2), then the
  // resulting URL is recorded in the ticket_media table via the normal
  // intake API. This keeps big videos off the JSON API, which has a
  // ~4.5MB request-size ceiling.

  function ticketMediaItemHtml(item, index) {
    if (item.type === "pdf") {
      return `<div class="ticket-media-item is-pdf" data-media-id="${esc(item.id)}">
        <a class="ticket-media-link" href="${esc(item.url)}" target="_blank" rel="noopener" title="${esc(item.name || "PDF")}" aria-label="Open PDF ${esc(item.name || "")}">${pdfTileHtml(item.name)}</a>
        <button type="button" class="ticket-media-delete" data-delete-media="${esc(item.id)}" aria-label="Delete PDF"><svg class="icon"><use href="#i-xmark"></use></svg></button>
      </div>`;
    }
    const inner = item.type === "video"
      ? `<video src="${esc(item.url)}" muted playsinline preload="metadata"></video><span class="ticket-media-play"><svg class="icon"><use href="#i-play"></use></svg></span>`
      : `<img src="${esc(item.url)}" alt="Device photo" loading="lazy" />`;
    return `<div class="ticket-media-item" data-media-id="${esc(item.id)}">
      <button type="button" class="ticket-media-link" data-open-media="${index}" aria-label="View ${item.type}">${inner}</button>
      <button type="button" class="ticket-media-delete" data-delete-media="${esc(item.id)}" aria-label="Delete"><svg class="icon"><use href="#i-xmark"></use></svg></button>
    </div>`;
  }

  function renderTicketMedia(items) {
    const gallery = $("ticketMediaGallery");
    if (!gallery) return;
    activeTicketMedia = Array.isArray(items) ? items : [];
    gallery.innerHTML = items.length
      ? items.map(ticketMediaItemHtml).join("")
      : `<p class="ops-empty">No photos, videos or PDFs yet.</p>`;
  }

  async function loadTicketMedia(ticket) {
    const gallery = $("ticketMediaGallery");
    if (!gallery) return;
    try {
      const res = await api({ action: "listMedia", ticketId: ticket.id });
      if (!res.ok) throw new Error(res.error || "Couldn't load media");
      // The modal may have moved on to another ticket while this was in flight.
      if (!currentModalTicket || currentModalTicket.id !== ticket.id) return;
      renderTicketMedia(res.media || []);
    } catch (err) {
      gallery.innerHTML = `<p class="ops-empty">Couldn't load photos — ${esc(err.message)}</p>`;
    }
  }

  function setTicketMediaError(message) {
    const el = $("ticketMediaError");
    if (!el) return;
    el.textContent = message || "";
    el.hidden = !message;
  }

  async function uploadTicketMedia(ticket, file) {
    const type = mediaKind(file);
    // Some phones hand over a PDF without a type; the .pdf name is enough to know it.
    const contentType = type === "pdf" ? "application/pdf" : file.type;
    if (!MEDIA_ALLOWED_TYPES.has(contentType)) {
      throw new Error("That file type isn't supported — use a photo (JPEG/PNG/WEBP/HEIC), a video (MP4/MOV/WEBM) or a PDF.");
    }
    if (type === "pdf" && file.size > MEDIA_PDF_MAX_BYTES) {
      throw new Error("That PDF is over 25MB — pick a smaller one.");
    }
    if (file.size > MEDIA_MAX_BYTES) {
      throw new Error("That file is over 50MB — trim the video or pick a smaller one.");
    }

    // Phase 1: ask the API for a presigned R2 upload URL (also re-validates
    // type/size and the PIN server-side — the client checks above are just
    // for a fast, friendly error before spending the round trip).
    const ask = async (extra) => {
      let r;
      try {
        r = await fetch(MEDIA_UPLOAD_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pin: getCfg().pin, ticketId: ticket.id, filename: file.name, contentType, size: file.size, ...extra }),
        });
      } catch (_) {
        throw new Error("Couldn't reach the app to upload — check the internet connection and try again.");
      }
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) throw new Error(out.error || "Couldn't prepare upload");
      return out;
    };
    let presign = await ask({});

    // Phase 2: PUT the file bytes straight to R2 using that URL. If the browser
    // can't reach storage at all ("Failed to fetch": a network or cross-site
    // rule on the bucket), a file up to 3MB goes through the app's own server instead.
    let stored = false;
    try {
      const putRes = await fetch(presign.uploadUrl, { method: "PUT", headers: { "Content-Type": contentType }, body: file });
      if (!putRes.ok) throw new Error("Upload to storage failed — try again");
      stored = true;
    } catch (err) {
      if (!(err instanceof TypeError)) throw err; // storage answered with an error: say so
      if (file.size > MEDIA_DIRECT_MAX_BYTES) {
        throw new Error(`Couldn't reach file storage from this browser, and this file is too big (over ${Math.round(MEDIA_DIRECT_MAX_BYTES / 1048576)}MB) to send through the app instead. Try a smaller file or another network.`);
      }
      presign = await ask({ direct: true, data: await fileToBase64(file) });
      stored = true;
    }
    if (!stored) throw new Error("Upload to storage failed — try again");

    const res = await api({ action: "addMedia", ticketId: ticket.id, url: presign.url, type, key: presign.key, name: type === "pdf" ? file.name : "" });
    if (!res.ok) throw new Error(res.error || "Upload saved to storage but not recorded — try again");
    return res.media;
  }

  // A file's bytes as base64, for the app-server upload route.
  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
      reader.onerror = () => reject(new Error("Couldn't read that file — try picking it again."));
      reader.readAsDataURL(file);
    });
  }

  function bindTicketMediaControls(ticket) {
    const gallery = $("ticketMediaGallery");
    if (!gallery) return;

    // Photo/video (camera on phones) and PDF (files) buttons upload the same way.
    for (const [inputId, btnId] of [["ticketMediaInput", "ticketMediaAddBtn"], ["ticketPdfInput", "ticketPdfAddBtn"]]) {
      const input = $(inputId);
      const addBtn = $(btnId);
      if (!input || !addBtn) continue;
      input.addEventListener("change", async () => {
        const file = input.files && input.files[0];
        input.value = "";
        if (!file) return;
        setTicketMediaError("");
        addBtn.classList.add("is-uploading");
        const label = addBtn.querySelector("span");
        const originalText = label.textContent;
        label.textContent = "Uploading…";
        try {
          await uploadTicketMedia(ticket, file);
          await loadTicketMedia(ticket);
        } catch (err) {
          setTicketMediaError(err.message);
        } finally {
          addBtn.classList.remove("is-uploading");
          label.textContent = originalText;
        }
      });
    }

    gallery.addEventListener("click", async (e) => {
      const openBtn = e.target.closest("[data-open-media]");
      if (openBtn) {
        // The viewer steps through photos and videos only; PDFs open in their own tab.
        const item = activeTicketMedia[Number(openBtn.dataset.openMedia)];
        const viewable = viewableMedia(activeTicketMedia);
        openMediaViewer(viewable, Math.max(0, viewable.indexOf(item)));
        return;
      }
      const btn = e.target.closest("[data-delete-media]");
      if (!btn) return;
      e.preventDefault();
      const kind = activeTicketMedia.find((m) => String(m.id) === btn.dataset.deleteMedia)?.type;
      if (!window.confirm(`Delete this ${mediaKindLabel(kind)}?`)) return;
      btn.disabled = true;
      try {
        const res = await api({ action: "deleteMedia", id: btn.dataset.deleteMedia });
        if (!res.ok) throw new Error(res.error || "Delete failed");
        await loadTicketMedia(ticket);
      } catch (err) {
        btn.disabled = false;
        setTicketMediaError(err.message);
      }
    });
  }

  // ---- Pending media in the Log Device wizard --------------------------------
  // Photos/videos picked during the form are queued locally (the ticket
  // doesn't exist yet) and uploaded right after the save succeeds.
  let pendingFormMedia = []; // [{ file, url, type }]

  function resetPendingFormMedia() {
    pendingFormMedia.forEach((item) => URL.revokeObjectURL(item.url));
    pendingFormMedia = [];
    renderPendingFormMedia();
    const err = $("fMediaError");
    if (err) { err.hidden = true; err.textContent = ""; }
  }

  function renderPendingFormMedia() {
    const strip = $("fMediaPending");
    if (!strip) return;
    strip.hidden = !pendingFormMedia.length;
    strip.innerHTML = pendingFormMedia.map((item, i) => `
      <div class="ticket-media-item${item.type === "pdf" ? " is-pdf" : ""}">
        <button type="button" class="ticket-media-link" data-pending-open="${i}" aria-label="Preview ${mediaKindLabel(item.type)}">
        ${item.type === "pdf" ? pdfTileHtml(item.file?.name)
          : item.type === "video"
          ? `<video src="${item.url}" muted playsinline preload="metadata"></video><span class="ticket-media-play"><svg class="icon"><use href="#i-play"></use></svg></span>`
          : `<img src="${item.url}" alt="Pending photo" />`}
        </button>
        <button type="button" class="ticket-media-delete" data-pending-remove="${i}" aria-label="Remove"><svg class="icon"><use href="#i-xmark"></use></svg></button>
      </div>`).join("");
  }

  // Photos/videos (camera on phones) and PDFs (files) queue the same way.
  function queueFormMedia(input) {
    const err = $("fMediaError");
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    if (err) { err.hidden = true; err.textContent = ""; }
    const type = mediaKind(file);
    const tooBig = type === "pdf" ? file.size > MEDIA_PDF_MAX_BYTES : file.size > MEDIA_MAX_BYTES;
    if (tooBig) {
      if (err) { err.textContent = type === "pdf" ? "That PDF is over 25MB — pick a smaller one." : "That file is over 50MB — trim the video or pick a smaller one."; err.hidden = false; }
      return;
    }
    pendingFormMedia.push({ file, url: URL.createObjectURL(file), type });
    renderPendingFormMedia();
  }
  $("fMediaInput")?.addEventListener("change", (e) => queueFormMedia(e.currentTarget));
  $("fPdfInput")?.addEventListener("change", (e) => queueFormMedia(e.currentTarget));

  $("fMediaPending")?.addEventListener("click", (e) => {
    const openBtn = e.target.closest("[data-pending-open]");
    if (openBtn) {
      const item = pendingFormMedia[Number(openBtn.dataset.pendingOpen)];
      if (item?.type === "pdf") { window.open(item.url, "_blank", "noopener"); return; }
      const viewable = viewableMedia(pendingFormMedia);
      openMediaViewer(viewable, Math.max(0, viewable.indexOf(item)));
      return;
    }
    const btn = e.target.closest("[data-pending-remove]");
    if (!btn) return;
    const removed = pendingFormMedia.splice(Number(btn.dataset.pendingRemove), 1)[0];
    if (removed) URL.revokeObjectURL(removed.url);
    renderPendingFormMedia();
  });

  // Uploads a queued batch of files once its ticket exists. Failures never
  // undo the saved check-in. When narrate is on (the common single-device
  // save), progress is written into the success screen; otherwise — several
  // devices uploading in the background at once — failures surface as a toast
  // instead, so concurrent uploads don't stomp on the same message.
  async function uploadMediaQueueForTicket(ticket, queue, { narrate = false } = {}) {
    if (!queue || !queue.length || !ticket?.id) return;
    const msg = $("formSuccessMessage");
    const baseText = narrate ? msg.textContent : "";
    let failed = 0;
    for (let i = 0; i < queue.length; i++) {
      if (narrate) msg.textContent = `${baseText} Uploading ${mediaKindLabel(queue[i].type)} ${i + 1} of ${queue.length}…`;
      try {
        await uploadTicketMedia(ticket, queue[i].file);
      } catch (_) {
        failed++;
      }
      URL.revokeObjectURL(queue[i].url);
    }
    if (narrate) {
      msg.textContent = failed
        ? `${baseText} ${queue.length - failed} of ${queue.length} files uploaded — ${failed} failed. You can retry from the ticket's Photos, videos & PDFs section.`
        : `${baseText} ${queue.length} ${queue.length === 1 ? "file" : "files"} uploaded.`;
    } else if (failed) {
      toast(`${failed} of ${queue.length} file(s) for ${ticket.device || "a device"} failed to upload — retry from the ticket's Photos, videos & PDFs section.`);
    }
  }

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
    const tickets = ids.map((id) => TICKETS.find((t) => t.id === id));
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
          ...TICKETS.map((ticket) => ticket.device),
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
          return TICKETS.find((ticket) => ticket.id === id) || null;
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
    if (editingId || typeof window.RPC_INVOICE_REQUEST !== "function" || (!billTo.name && !billTo.phone)) {
      field.hidden = true;
      select.innerHTML = "";
      return;
    }
    const devices = [...formDevices.map((d) => d.device), $("fDevice").value.trim()].filter(Boolean).map((device) => ({ device }));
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
    return TICKETS.filter((t) => isSameClient(t, billTo))
      .sort((a, b) => Number(FINAL_TICKET_STATUSES.has(a.status)) - Number(FINAL_TICKET_STATUSES.has(b.status)))
      .map((t) => t.device);
  }

  // The client's open repair for this device, if they already have one —
  // matched by phone number (or name when there's no phone) and model.
  function openRepairFor(billTo, device) {
    const deviceKey = normalizeModelName(device);
    return [...TICKETS]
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
    if (!loadedOnce) await loadTickets();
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
    const mine = TICKETS.filter((t) => !FINAL_TICKET_STATUSES.has(t.status) && (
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
    if (!suggestReady || !loadedOnce) {
      suggestReady = Promise.all([
        customersLoadStarted ? Promise.resolve() : loadCustomers(),
        loadedOnce ? Promise.resolve() : loadTickets(),
      ]).catch(() => {});
    }
    return suggestReady;
  };

  // The repair list for pickers elsewhere (e.g. linking an expense to a repair).
  window.RPC_ENSURE_TICKETS = () => (loadedOnce || !isConfigured() ? Promise.resolve() : loadTickets().catch(() => {}));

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
    CUSTOMERS.forEach((c) => upsert(c.name, c.phone, c.email));
    const byNewest = [...TICKETS].sort((a, b) => (new Date(b.created).getTime() || 0) - (new Date(a.created).getTime() || 0));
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
    if (!loadedOnce) await loadTickets();
    const ticket = TICKETS.find((t) => t.id === ticketId);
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
    if (!loadedOnce) await loadTickets();
    const linked = invoice.ticketIds.map((id) => TICKETS.find((t) => t.id === id)).filter(Boolean);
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

  /** The green "Left: Charger · Case" tag under the device name on a repair
   *  card: each item's icon and name, so what to hand back is clear at a
   *  glance. Hovering shows the descriptions. Nothing when nothing was left
   *  or it wasn't recorded. */
  function accessoryTagHtml(ticket) {
    const items = accessoryItems(ticket.accessories || "");
    if (!items.length) return "";
    const tip = "Left with device: " + items.map((item) => accessoryItemLabel(item, ": ")).join(" · ");
    return `<div class="ticket-accessory-tag" title="${esc(tip)}" aria-label="${esc(tip)}">
      <span class="ticket-accessory-tag-label">Left:</span>
      ${items.map((item) => `<span class="ticket-accessory-item"><svg class="icon" aria-hidden="true"><use href="#${item.icon}"></use></svg>${esc(item.name)}</span>`).join("")}
    </div>`;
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
    selectedIssues = selected;
    selectedIssues.forEach((issue) => {
      const btn = $("issueTags").querySelector(`[data-issue="${CSS.escape(issue)}"]`);
      if (btn) btn.classList.add("active");
    });
    $("fIssueOther").hidden = !otherText;
    $("fIssueOther").value = otherText;
    updateIssueSummary();
  }

  function buildIssuesString() {
    return joinIssues(selectedIssues, $("fIssueOther").value);
  }

  function setQuickLogMode(on) {
    quickLogMode = on;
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
    formDevices.forEach((d) => (d.media || []).forEach((m) => URL.revokeObjectURL(m.url)));
    formDevices = [];
    renderAddedDevices();
  }

  function renderAddedDevices() {
    const wrap = $("addedDevicesWrap");
    const list = $("addedDevicesList");
    if (!wrap || !list) return;
    wrap.hidden = !formDevices.length;
    updateExtraDeviceControls();
    list.innerHTML = formDevices.map((d, i) => `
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
    const removed = formDevices.splice(idx, 1)[0];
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
    formDevices.push({
      requestId: currentDeviceRequestId || newRequestId(),
      device: $("fDevice").value.trim(),
      deviceColor: $("fDeviceColor").value.trim(),
      issues: issuesStr,
      status: $("fStatus").value,
      inventoryItemKey: formInventoryItemKey(),
      inventoryItemLabel: formInventoryItemKey() && inventoryOption ? inventoryOption.textContent : "",
      repairDueDate: $("fRepairDueDate").value,
      accessories: readAccessoryPicker($("fAccessories")),
      notes: $("fNotes").value.trim(),
      media: pendingFormMedia.slice(),
      repairCost: currentPriceSuggestion() ? String(currentPriceSuggestion().total) : "",
      amountPaid: "",
      priceChoices: { ...priceChoices },
    });
    currentDeviceRequestId = ""; // the next device is a new attempt
    renderAddedDevices();
    // The next device starts with a fresh price suggestion.
    if ($("fRepairCost").value.trim() === autoRepairCost) $("fRepairCost").value = "";
    autoRepairCost = "";
    priceChoices = {};
    // Clear the current entry (but don't revoke its media — ownership just
    // moved to the device entry above) so staff can fill in the next device.
    $("fDevice").value = "";
    $("fDeviceColor").value = "";
    $("fStatus").value = "Received";
    $("fRepairDueDate").value = "";
    $("fNotes").value = "";
    setIssueTags("");
    renderAccessoryPicker($("fAccessories"), "");
    pendingFormMedia = [];
    renderPendingFormMedia();
    autoInventoryKey = "";
    inventoryChosenByStaff = false;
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
      pendingFormMedia.length ||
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
    const previous = formDevices[formDevices.length - 1];
    btn.hidden = !previous;
    hint.hidden = !previous;
    if (previous) {
      hint.textContent = `Changed your mind? This clears what's on screen and brings back ${previous.device || "the last device"} — the client details and any other devices stay.`;
    }
  }

  $("cancelExtraDevice")?.addEventListener("click", () => {
    if (!formDevices.length) return;
    if (
      currentDeviceEntryTouched() &&
      !window.confirm("Cancel this extra device? What's on screen is dropped — the client details and the devices already added are kept.")
    ) return;
    const previous = formDevices.pop();
    // The in-progress entry is going away, so its queued media goes with it.
    resetPendingFormMedia();
    $("fDevice").value = previous.device || "";
    $("fDeviceColor").value = previous.deviceColor || "";
    $("fStatus").value = previous.status || "Received";
    $("fRepairDueDate").value = previous.repairDueDate || "";
    $("fNotes").value = previous.notes || "";
    $("fRepairCost").value = previous.repairCost || "";
    $("fAmountPaid").value = previous.amountPaid || "";
    autoRepairCost = previous.repairCost || "";
    priceChoices = {};
    setIssueTags(previous.issues || "");
    renderAccessoryPicker($("fAccessories"), previous.accessories || "");
    // Ownership of the restored entry's media moves back to the live form.
    pendingFormMedia = previous.media || [];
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
    const pendingBlank = formDevices.length > 0 && pendingDeviceIsBlank();
    container.innerHTML = formDevices.map((d, i) => `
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
    const multi = formDevices.length > 0 && !pendingBlank;
    currentLabel.hidden = !multi;
    if (multi) currentLabel.innerHTML = paymentDeviceLabelHtml($("fDevice").value.trim(), $("fDeviceColor").value.trim(), buildIssuesString());
  }

  // ---- How the client paid, on the Payment step ----------------------------
  // Money taken here goes straight to the Account tab (cash to cash on hand,
  // a bank transfer to the bank balance), so staff confirm how it was paid
  // whenever anything is being collected.
  let formPaymentMethod = "";

  // What's being collected on this save: every device's Amount paid for a
  // new check-in, or only the increase when editing (earlier payments were
  // deposited when they were taken).
  function formAmountCollected() {
    const paid = (v) => Number(String(v ?? "").trim()) || 0;
    if (editingId) {
      const original = TICKETS.find((t) => t.id === editingId);
      return roundMoney(paid($("fAmountPaid").value) - paid(original?.amountPaid));
    }
    const added = formDevices.reduce((sum, d, i) => sum + paid($("devAmountPaid_" + i)?.value ?? d.amountPaid), 0);
    const current = formDevices.length && pendingDeviceIsBlank() ? 0 : paid($("fAmountPaid").value);
    return roundMoney(added + current);
  }

  // Always on screen for a new check-in so staff see it before typing an
  // amount; when editing, only once Amount paid goes up (nothing new to
  // deposit otherwise).
  function refreshPaymentMethodField() {
    const field = $("paymentMethodField");
    if (!field) return;
    const collected = formAmountCollected();
    field.hidden = Boolean(editingId) && collected <= 0;
    $("paymentMethodQuestion").textContent = collected > 0
      ? `How did the client pay the ${formatMoney(collected)}?`
      : "How did the client pay?";
    $("paymentMethodHint").textContent = collected > 0
      ? "Recorded on the Account tab automatically — cash to cash on hand, a bank transfer to the bank balance."
      : "Enter the amount paid above — it's then recorded on the Account tab automatically (cash to cash on hand, a bank transfer to the bank balance).";
  }

  function setFormPaymentMethod(method) {
    formPaymentMethod = method;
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
    formDevices.forEach((d, i) => {
      const rc = $("devRepairCost_" + i);
      const ap = $("devAmountPaid_" + i);
      if (rc) d.repairCost = rc.value;
      if (ap) d.amountPaid = ap.value;
    });
  }

  function openForm(ticket) {
    editingId = ticket ? ticket.id : null;
    editingDeviceColor = ticket ? ticket.deviceColor || "" : "";
    currentDeviceRequestId = "";
    addToCheckinGroup = "";
    priceChoices = {};
    autoRepairCost = "";
    autoInventoryKey = "";
    inventoryChosenByStaff = false;
    const invoiceCard = $("invoiceSuccessCard");
    if (invoiceCard) { invoiceCard.hidden = true; invoiceCard.innerHTML = ""; }
    setQuickLogMode(false);
    maxStepReached = 1;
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
    addToCheckinGroup = checkinGroup || "";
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
    editingId = null;
    editingDeviceColor = "";
    setQuickLogMode(false);
    clearFormDevices();
    resetPendingFormMedia();
  }
  $("fDevice").addEventListener("input", () => {
    updateInventoryOptions($("fInventoryItem").value);
    priceChoices = {};
    refreshPriceSuggestion({ apply: true });
  });

  $("newIntakeBtn").addEventListener("click", () => openForm(null));

  // A refresh (or lost power) mid-way through Log device keeps what was typed:
  // assets/form-drafts.js saves the plain fields; this adds the parts that
  // aren't (issue chips, accessories, payment method, devices already added,
  // which step). Photos and videos can't be kept — they're added again.
  (window.RPC_DRAFT_HOOKS = window.RPC_DRAFT_HOOKS || {}).intakeFormModal = {
    capture() {
      if (formStep === 3) syncPaymentCardsToFormDevices();
      return {
        step: formStep,
        issues: buildIssuesString(),
        accessories: readAccessoryPicker($("fAccessories")),
        payMethod: formPaymentMethod,
        devices: formDevices.map(({ media, ...device }) => device),
      };
    },
    apply(data) {
      if (!data) return;
      if (data.issues) setIssueTags(data.issues);
      if (data.accessories) renderAccessoryPicker($("fAccessories"), data.accessories);
      if (data.payMethod) setFormPaymentMethod(data.payMethod);
      if (Array.isArray(data.devices) && data.devices.length && !editingId) {
        formDevices = data.devices.map((device) => ({ ...device, media: [] }));
        renderAddedDevices();
      }
      refreshPaymentMethodField();
      if (data.step > 1 && data.step < 4) setFormStep(data.step);
      // Filling the device box in opens its suggestion list; nobody asked for that.
      const suggestions = $("fDeviceDropdown");
      if (suggestions) suggestions.hidden = true;
    },
    // Once saved the form shows its success screen: nothing left to keep.
    suppress: () => formStep === 4,
    reset() { openForm(editingId ? TICKETS.find((t) => t.id === editingId) || null : null); },
  };
  function setFormStep(step) {
    // Leaving the payment step: capture any edits made in the per-device
    // payment cards before they're rebuilt or hidden.
    if (formStep === 3 && step !== 3) syncPaymentCardsToFormDevices();
    formStep = step;
    maxStepReached = Math.max(maxStepReached, step);
    document.querySelectorAll("[data-form-step]").forEach((panel) => {
      panel.hidden = Number(panel.dataset.formStep) !== step;
    });
    // Clickable now: every already-visited step, plus the one step ahead
    // (clicking it validates the current step first, same as Continue).
    const nextReachable = quickLogMode && step === 1 ? 3 : Math.min(step + 1, 3);
    document.querySelectorAll("[data-progress-step]").forEach((indicator) => {
      const indicatorStep = Number(indicator.dataset.progressStep);
      indicator.classList.toggle("active", indicatorStep === step);
      indicator.classList.toggle("complete", indicatorStep < step);
      indicator.disabled = step === 4 || !(indicatorStep <= maxStepReached || indicatorStep === nextReachable);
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
      refreshPriceSuggestion({ apply: !editingId });
    }
  }

  // Clicking a step number jumps straight there: backward or to any
  // already-visited step always works; moving to the next not-yet-seen
  // step still validates the current one first (same as Continue).
  function goToStep(target) {
    if (formStep === 4 || target === formStep) return;
    if (quickLogMode && target === 2) return;
    if (target < formStep || target <= maxStepReached) {
      setFormStep(target);
    } else if (target === formStep + 1 || (quickLogMode && formStep === 1 && target === 3)) {
      if (!validateFormStep(formStep)) return;
      setFormStep(target);
    } else {
      return;
    }
    const firstField = document.querySelector(`[data-form-step="${formStep}"] input, [data-form-step="${formStep}"] select, [data-form-step="${formStep}"] button`);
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
    if (editingId && !editingDeviceColor) return "";
    return "Enter the device color.";
  }

  function formAccessoriesError() {
    const picker = $("fAccessories");
    if (accessoryOtherMissing(picker)) return "Describe what else the client left, or untick Other.";
    if (!editingId && !quickLogMode && !readAccessoryPicker(picker)) {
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
    } else if (step === 2 && formDevices.length && pendingDeviceIsBlank()) {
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
    if (!validateFormStep(formStep)) return;
    setFormStep(quickLogMode && formStep === 1 ? 3 : formStep + 1);
    const firstField = document.querySelector(`[data-form-step="${formStep}"] input, [data-form-step="${formStep}"] select, [data-form-step="${formStep}"] button`);
    if (firstField) firstField.focus();
  });
  $("previousFormStep").addEventListener("click", () => setFormStep(quickLogMode && formStep === 3 ? 1 : formStep - 1));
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
    if (issue && repairType) priceChoices[issue] = repairType;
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
      pendingLogDevice = detail;
      toast("Set up the Check In PIN from the Repairs tab before logging a device.");
      return;
    }
    applyLogDevicePrefill(detail);
  });

  // ---- Customer info modal --------------------------------------------------
  // Quick-edits a ticket's customer details straight from its card.
  let clientModalTicket = null;

  function openClientModalForTicket(ticket) {
    clientModalTicket = ticket;
    $("clientModalTitle").textContent = "Update customer";
    $("cName").value = ticket.customerName || "";
    $("cPhone").value = ticket.phone || "";
    $("cEmail").value = ticket.email || "";
    $("cNotes").value = ticket.notes || "";
    $("saveClientModal").textContent = "Save";
    $("clientModalError").hidden = true;
    $("clientModal").hidden = false;
    $("cName").focus();
  }

  // The repair's linked invoice gets the client's corrected email address.
  async function syncInvoiceEmail(ticketId, email) {
    if (typeof window.RPC_INVOICE_REQUEST !== "function") return;
    try {
      const { invoice } = await window.RPC_INVOICE_REQUEST({ action: "forTicket", ticketId });
      if (!invoice || String(invoice.billTo?.email || "").toLowerCase() === email.toLowerCase()) return;
      const saved = await window.RPC_INVOICE_REQUEST({ action: "update", id: invoice.id, invoice: { billTo: { ...invoice.billTo, email } } });
      if (saved.ok && saved.invoice) {
        toast(`Invoice ${saved.invoice.number} will now go to ${email}.`, { tone: "info", duration: 3500 });
        window.dispatchEvent(new Event("rpc-enter-invoices"));
      }
    } catch (err) {
      toast(`Client saved, but the invoice still has the old email — update it on the invoice: ${err.message || err}`, { duration: 8000 });
    }
  }

  function closeClientModal() {
    $("clientModal").hidden = true;
    clientModalTicket = null;
  }

  $("closeClientModal").addEventListener("click", closeClientModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("clientModal").hidden) closeClientModal();
  });

  $("saveClientModal").addEventListener("click", async () => {
    const err = $("clientModalError");
    err.hidden = true;
    const name = $("cName").value.trim();
    const phone = $("cPhone").value.trim();
    const email = $("cEmail").value.trim();
    if (!name || !phone || !email) {
      err.textContent = "Enter the customer's name, phone, and email.";
      err.hidden = false;
      return;
    }
    if (!$("cEmail").checkValidity()) {
      err.textContent = "Enter a valid email address for the invoice.";
      err.hidden = false;
      return;
    }

    const ticket = clientModalTicket;
    const notes = $("cNotes").value.trim();
    const btn = $("saveClientModal");
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = "Saving…";
    try {
      const res = await api({
        action: "update",
        id: ticket.id,
        customerName: name,
        client: name,
        phone,
        email,
        notes,
        device: ticket.device,
        issues: ticket.issues,
        issue: ticket.issues,
        status: ticket.status,
      });
      if (!res.ok) throw new Error(res.error || "Rejected");
      mergeTicket(res.ticket);
      renderStatusChips();
      render();
      closeClientModal();
      // A corrected email has to reach the invoice too, or invoices keep going
      // (and bouncing) to the old address.
      if (email.toLowerCase() !== String(ticket.email || "").trim().toLowerCase()) syncInvoiceEmail(ticket.id, email);
    } catch (e) {
      err.textContent = "Couldn't save: " + e.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // ---- Technician assignment -----------------------------------------------
  // Assignment is intentionally post-check-in only: the Log device wizard never
  // shows this field. Staff assign or reassign from a saved ticket card/detail.
  function openTechnicianModalForTicket(ticket) {
    technicianModalTicket = ticket;
    $("technicianModalTitle").textContent = ticket.technician ? "Reassign technician" : "Assign technician";
    $("technicianModalSub").textContent = `${ticket.customerName || "Customer"} · ${ticket.device || "Device"} · #${ticket.id || ""}`;
    $("fTechnician").value = ticket.technician || "";
    $("fTechnician").setAttribute("aria-expanded", "false");
    $("technicianModalError").hidden = true;
    $("technicianModal").hidden = false;
    $("fTechnician").focus();
    openTechnicianDropdown({ showAll: true });
  }

  function closeTechnicianModal() {
    $("technicianModal").hidden = true;
    closeTechnicianDropdown();
    technicianModalTicket = null;
  }

  function technicianDropdownOptions(showAll = false) {
    const query = showAll ? "" : $("fTechnician").value.trim().toLowerCase();
    const names = technicianNamesWithLegacy(technicianModalTicket);
    return query ? names.filter((name) => name.toLowerCase().includes(query)) : names;
  }

  function renderTechnicianDropdown({ showAll = false } = {}) {
    const box = $("technicianDropdown");
    const input = $("fTechnician");
    const query = showAll ? "" : input.value.trim();
    const options = technicianDropdownOptions(showAll);
    const exact = findCanonicalTechnicianName(query);
    const rows = [
      `<button type="button" class="technician-option ${query ? "" : "active"}" role="option" data-tech="">Unassigned</button>`,
      ...options.map((name) =>
        `<button type="button" class="technician-option ${name === exact ? "active" : ""}" role="option" data-tech="${esc(name)}">${esc(name)}</button>`
      ),
    ];
    if (query && !exact) {
      rows.push(`<button type="button" class="technician-option add-option" role="option" data-add="${esc(query)}"><svg class="icon"><use href="#i-plus"></use></svg>Add technician “${esc(query)}”</button>`);
    }
    box.innerHTML = rows.join("");
    box.querySelectorAll("[data-tech]").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => chooseTechnicianOption(btn.dataset.tech || ""));
    });
    box.querySelectorAll("[data-add]").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => addTechnicianFromDropdown(btn.dataset.add || query));
    });
  }

  function openTechnicianDropdown({ showAll = false } = {}) {
    renderTechnicianDropdown({ showAll });
    $("technicianDropdown").hidden = false;
    $("fTechnician").setAttribute("aria-expanded", "true");
    $("technicianCombobox").classList.add("open");
  }

  function closeTechnicianDropdown() {
    $("technicianDropdown").hidden = true;
    $("fTechnician").setAttribute("aria-expanded", "false");
    $("technicianCombobox").classList.remove("open");
  }

  function chooseTechnicianOption(name) {
    $("fTechnician").value = name;
    closeTechnicianDropdown();
    suppressTechnicianFocusOpen = true;
    $("fTechnician").focus();
    setTimeout(() => { suppressTechnicianFocusOpen = false; }, 0);
  }

  async function addTechnicianFromDropdown(name) {
    const err = $("technicianModalError");
    err.hidden = true;
    try {
      const created = await createTechnician(name);
      $("fTechnician").value = created;
      closeTechnicianDropdown();
      $("fTechnician").focus();
    } catch (e) {
      err.textContent = "Couldn't add technician: " + e.message;
      err.hidden = false;
    }
  }

  async function saveTechnicianAssignment(value) {
    const ticket = technicianModalTicket;
    if (!ticket) return;
    const err = $("technicianModalError");
    err.hidden = true;
    let technician = String(value || "").trim().replace(/\s+/g, " ");
    const btn = $("saveTechnician");
    const clearBtn = $("clearTechnician");
    const original = btn.textContent;
    btn.disabled = true;
    clearBtn.disabled = true;
    btn.textContent = "Saving…";
    try {
      if (technician && !findCanonicalTechnicianName(technician, ticket)) {
        technician = await createTechnician(technician);
      } else if (technician) {
        technician = findCanonicalTechnicianName(technician, ticket);
      }
      const res = await api({
        action: "update",
        id: ticket.id,
        technician,
      });
      if (!res.ok) throw new Error(res.error || "Rejected");
      mergeTicket(res.ticket);
      renderStatusChips();
      render();
      closeTechnicianModal();
    } catch (e) {
      err.textContent = "Couldn't save assignment: " + e.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
      clearBtn.disabled = false;
      btn.textContent = original;
    }
  }

  $("closeTechnicianModal").addEventListener("click", closeTechnicianModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("technicianModal").hidden) closeTechnicianModal();
  });
  document.addEventListener("click", (e) => {
    if ($("technicianModal").hidden || $("technicianCombobox").contains(e.target)) return;
    closeTechnicianDropdown();
  });
  $("fTechnician").addEventListener("focus", () => {
    if (suppressTechnicianFocusOpen) return;
    openTechnicianDropdown({ showAll: true });
  });
  $("fTechnician").addEventListener("click", () => openTechnicianDropdown({ showAll: true }));
  $("fTechnician").addEventListener("input", () => openTechnicianDropdown());
  $("fTechnician").addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      openTechnicianDropdown({ showAll: true });
      const first = $("technicianDropdown").querySelector(".technician-option");
      if (first) first.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const value = $("fTechnician").value.trim();
      const exact = findCanonicalTechnicianName(value);
      if (exact || !value) chooseTechnicianOption(exact);
      else addTechnicianFromDropdown(value);
    } else if (e.key === "Escape") {
      closeTechnicianDropdown();
    }
  });
  $("technicianDropdown").addEventListener("keydown", (e) => {
    const options = [...$("technicianDropdown").querySelectorAll(".technician-option")];
    const i = options.indexOf(document.activeElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      (options[i + 1] || options[0])?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      (options[i - 1] || options[options.length - 1])?.focus();
    } else if (e.key === "Escape") {
      closeTechnicianDropdown();
      $("fTechnician").focus();
    }
  });
  $("openTechnicianDropdown").addEventListener("click", () => {
    if ($("technicianDropdown").hidden) openTechnicianDropdown({ showAll: true });
    else closeTechnicianDropdown();
    $("fTechnician").focus();
  });
  $("saveTechnician").addEventListener("click", () => saveTechnicianAssignment($("fTechnician").value));
  $("clearTechnician").addEventListener("click", () => saveTechnicianAssignment(""));

  $("intakeForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("formError");
    err.hidden = true;
    const customerError = customerFieldsError();
    if (customerError) {
      err.textContent = customerError;
      err.hidden = false;
      return;
    }
    const amountCollected = formAmountCollected();
    if (amountCollected > 0 && !formPaymentMethod) {
      err.textContent = "Choose how the client paid — cash or bank transfer.";
      err.hidden = false;
      return;
    }
    const currentDeviceValue = $("fDevice").value.trim();
    const currentIssuesStr = buildIssuesString();
    // A second device is optional: once one's already been added, leaving
    // the fields for the next one untouched isn't an error — it just won't
    // be saved as a device below.
    const pendingDeviceBlank = !editingId && formDevices.length > 0 && pendingDeviceIsBlank();
    if (!pendingDeviceBlank) {
      if (!currentDeviceValue) {
        err.textContent = "Enter the device model.";
        err.hidden = false;
        return;
      }
      const colorError = deviceColorError();
      if (colorError) {
        err.textContent = colorError;
        err.hidden = false;
        if (!quickLogMode) setFormStep(2);
        return;
      }
      if (!currentIssuesStr) {
        err.textContent = "Select at least one issue.";
        err.hidden = false;
        return;
      }
      const accessoriesError = formAccessoriesError();
      if (accessoriesError) {
        err.textContent = accessoriesError;
        err.hidden = false;
        if (!quickLogMode) setFormStep(2);
        return;
      }
    }
    const customerName = $("fName").value.trim();
    const phone = $("fPhone").value.trim();
    const email = $("fEmail").value.trim();
    const shouldSendInvoice = $("fSendInvoice").checked && !editingId;
    // "" lets the server find the client's existing invoice itself.
    const invoiceChoice = $("checkinInvoiceField").hidden ? "" : $("fCheckinInvoice").value;
    const invoiceDelivery = $("fInvoiceDelivery").value === "whatsapp" ? "whatsapp" : "email";
    const saveBtn = $("saveForm");
    const original = saveBtn.textContent;

    // Editing an existing ticket is always a single device.
    if (editingId) {
      // If a diagnostic-only ticket's price is changed to a price that exactly
      // matches this device's repair list, update the issue before saving.
      // Ambiguous matches ask staff which repair they meant.
      maybeInferIssueFromRepairCost({ promptOnAmbiguous: true });
      const resolvedIssuesStr = buildIssuesString();
      // Changing the status to Picked Up here goes through the same balance
      // check as the status picker.
      const original = TICKETS.find((t) => t.id === editingId);
      let pickupMethod = "";
      let pickupBalance = 0;
      const handoverStatus = $("fStatus").value;
      const handoverLabel = handoverStatus === NO_FIX_COLLECTED ? "No Fix - Client Collected" : "Picked Up";
      if (HANDOVER_STATUSES.has(handoverStatus) && original && original.status !== handoverStatus) {
        // The accessories as they'll be saved, in case they were just changed.
        const returned = await confirmAccessoriesReturned({ ...original, accessories: readAccessoryPicker($("fAccessories")) || original.accessories });
        if (!returned) {
          err.textContent = `Not saved: hand back what the client left before marking it ${handoverLabel} (or choose another status).`;
          err.hidden = false;
          return;
        }
        const draft = { ...original, customerName, device: currentDeviceValue, repairCost: $("fRepairCost").value.trim(), amountPaid: $("fAmountPaid").value.trim() };
        pickupBalance = ticketBalance(draft);
        if (pickupBalance > 0) {
          pickupMethod = await confirmPickupPayment(draft, handoverStatus);
          if (!pickupMethod) {
            err.textContent = `Not saved: confirm the balance was paid before marking it ${handoverLabel} (or choose another status).`;
            err.hidden = false;
            return;
          }
          $("fAmountPaid").value = $("fRepairCost").value.trim();
        }
      }
      // The pickup dialog's answer covers the whole balance; otherwise it's
      // whatever was picked on the Payment step for the extra amount paid.
      const paidMethod = pickupMethod || (amountCollected > 0 ? formPaymentMethod : "");
      const payload = {
        action: "update",
        id: editingId,
        customerName,
        client: customerName,
        phone,
        email,
        device: currentDeviceValue,
        deviceColor: $("fDeviceColor").value.trim(),
        issues: resolvedIssuesStr,
        issue: resolvedIssuesStr,
        status: $("fStatus").value,
        repairDueDate: $("fRepairDueDate").value,
        accessories: readAccessoryPicker($("fAccessories")),
        notes: $("fNotes").value.trim(),
        repairCost: $("fRepairCost").value.trim(),
        amountPaid: $("fAmountPaid").value.trim(),
        // With the picker hidden, leave the repair's stock part as it is.
        ...(INVENTORY_PICKER_ENABLED ? { inventoryItemKey: $("fInventoryItem").value } : {}),
        ...(paidMethod ? { paymentMethod: paidMethod, depositToAccount: true } : {}),
      };
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving…";
      try {
        const res = await api(payload);
        if (!res.ok) throw new Error(res.error || "Rejected");
        mergeTicket(res.ticket);
        reportAccountDeposits([res.accountDeposit]);
        if (pickupMethod) await settleInvoiceForTicket(editingId);
        refreshInventoryAfterStockChange();
        renderStatusChips();
        render();
        $("intakeFormTitle").textContent = "Device updated";
        $("formSuccessTitle").textContent = "Device successfully updated";
        $("formSuccessMessage").textContent = "The device check-in has been saved.";
        setFormStep(4);
        $("doneForm").focus();
        uploadMediaQueueForTicket(res.ticket, pendingFormMedia.slice(), { narrate: true });
        pendingFormMedia = [];
        await syncLinkedInvoiceFromRepair(res.ticket, original);
        if (res.ticket.status === "Repaired" && original?.status !== "Repaired") offerReadyNotice(normalizeTicket(res.ticket));
        if (HANDOVER_STATUSES.has(res.ticket.status) && !HANDOVER_STATUSES.has(original?.status)) noteAccessoriesReturned(normalizeTicket(res.ticket));
      } catch (ex) {
        err.textContent = "Couldn't save: " + ex.message;
        err.hidden = false;
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = original;
      }
      return;
    }

    // New check-in: one ticket per device, all sharing this client's details.
    // formDevices holds everything confirmed via "Add another device"; the
    // fields still on screen are always the last (or only) device.
    formDevices.forEach((d) => { if (!d.requestId) d.requestId = newRequestId(); });
    if (!currentDeviceRequestId) currentDeviceRequestId = newRequestId();
    const devices = formDevices.map((d, i) => ({
      requestId: d.requestId,
      device: d.device,
      deviceColor: d.deviceColor,
      issues: d.issues,
      status: d.status,
      inventoryItemKey: d.inventoryItemKey,
      repairDueDate: d.repairDueDate || "",
      accessories: d.accessories || "",
      notes: d.notes,
      media: d.media || [],
      priceChoices: d.priceChoices || {},
      repairCost: ($("devRepairCost_" + i)?.value ?? d.repairCost ?? "").toString().trim(),
      amountPaid: ($("devAmountPaid_" + i)?.value ?? d.amountPaid ?? "").toString().trim(),
    }));
    if (!pendingDeviceBlank) {
      devices.push({
        requestId: currentDeviceRequestId,
        device: currentDeviceValue,
        deviceColor: $("fDeviceColor").value.trim(),
        issues: currentIssuesStr,
        status: $("fStatus").value,
        repairDueDate: $("fRepairDueDate").value,
        accessories: readAccessoryPicker($("fAccessories")),
        inventoryItemKey: formInventoryItemKey(),
        notes: $("fNotes").value.trim(),
        media: pendingFormMedia.slice(),
        priceChoices: { ...priceChoices },
        repairCost: $("fRepairCost").value.trim(),
        amountPaid: $("fAmountPaid").value.trim(),
      });
    }
    // formDevices and the on-screen fields (with their queued photos) are
    // only cleared once their devices are saved — a failed save keeps
    // everything for another try. devices = formDevices…, then the on-screen
    // device last.
    const listedCount = formDevices.length;

    const invoiceNote = shouldSendInvoice
      ? `Invoice requested by ${invoiceDelivery === "whatsapp" ? "WhatsApp" : "email"}.`
      : "";
    saveBtn.disabled = true;
    const savedTickets = [];
    const accountDeposits = [];
    let failureMessage = "";
    for (let i = 0; i < devices.length; i++) {
      const dev = devices[i];
      saveBtn.textContent = devices.length > 1 ? `Saving device ${i + 1} of ${devices.length}…` : "Saving…";
      try {
        const res = await api({
          action: "add",
          customerName,
          client: customerName,
          phone,
          email,
          device: dev.device,
          deviceColor: dev.deviceColor,
          issues: dev.issues,
          issue: dev.issues,
          status: dev.status,
          repairDueDate: dev.repairDueDate,
          accessories: dev.accessories,
          notes: [invoiceNote, dev.notes].filter(Boolean).join("\n"),
          repairCost: dev.repairCost,
          amountPaid: dev.amountPaid,
          inventoryItemKey: dev.inventoryItemKey,
          checkinGroup: addToCheckinGroup,
          clientRequestId: dev.requestId,
          ...(formPaymentMethod && Number(dev.amountPaid) > 0 ? { paymentMethod: formPaymentMethod, depositToAccount: true } : {}),
        });
        if (!res.ok) throw new Error(res.error || "Rejected");
        mergeTicket(res.ticket);
        savedTickets.push(res.ticket);
        accountDeposits.push(res.accountDeposit);
      } catch (ex) {
        failureMessage = `Couldn't save ${dev.device || "a device"}: ${ex.message}`;
        break;
      }
    }

    // Every check-in gets an invoice automatically (one for all its devices);
    // "Send invoice to client" additionally emails/WhatsApps it.
    let invoiceData = null;
    let invoiceError = "";
    if (savedTickets.length) {
      saveBtn.textContent = "Creating invoice…";
      try {
        invoiceData = await createCheckinInvoice({
          tickets: savedTickets,
          devices: devices.slice(0, savedTickets.length),
          customerName,
          phone,
          email,
          send: shouldSendInvoice && invoiceDelivery === "whatsapp" ? "whatsapp" : "",
          invoiceId: invoiceChoice,
        });
      } catch (ex) {
        invoiceError = ex.message || String(ex);
      }
      // Email goes out from the linked mailbox with the PDF attached.
      if (invoiceData && shouldSendInvoice && invoiceDelivery === "email") {
        saveBtn.textContent = "Emailing invoice…";
        try {
          const sent = await window.RPC_EMAIL.sendDefault(invoiceData.invoice);
          invoiceData = { ...invoiceData, invoice: sent.invoice, emailSent: true, emailTo: sent.sent.to.join(", ") };
        } catch (ex) {
          invoiceData = { ...invoiceData, emailSent: false, emailError: ex.message || String(ex) };
        }
      }
    }

    refreshInventoryAfterStockChange();
    renderStatusChips();
    render();
    reportAccountDeposits(accountDeposits);
    saveBtn.disabled = false;
    saveBtn.textContent = original;

    if (savedTickets.length < devices.length) {
      // Keep every device that wasn't saved in the form, with the amounts
      // typed on this step, so Save can simply be tapped again.
      const saved = savedTickets.length;
      formDevices = formDevices
        .map((d, i) => ({ ...d, repairCost: devices[i].repairCost, amountPaid: devices[i].amountPaid }))
        .slice(Math.min(saved, listedCount));
      // Devices saved already joined this check-in: the retry joins it too.
      if (saved && !addToCheckinGroup) addToCheckinGroup = savedTickets[0].checkinGroup || savedTickets[0].id;
      renderAddedDevices();
      renderPaymentCards();
      savedTickets.forEach((ticket, i) => uploadMediaQueueForTicket(ticket, devices[i].media, { narrate: false }));
      const notSaved = devices.slice(saved).map((d) => d.device || "a device").join(", ");
      const reason = failureMessage.replace(/^Couldn't save [^:]*: /, "").replace(/[.\s]+$/, "") || "nothing was logged";
      err.textContent = saved
        ? `Only ${saved} of ${devices.length} devices saved. Not saved: ${notSaved} (${reason}). Their details are still here — check the connection and tap Save to try again.`
        : `Not saved (${reason}). Nothing you entered was lost — check the connection and tap Save to try again.`;
      err.hidden = false;
      return;
    }
    // Everything saved: now the form can let go of it.
    if (pendingDeviceBlank) pendingFormMedia.forEach((m) => URL.revokeObjectURL(m.url));
    formDevices = [];
    pendingFormMedia = [];
    currentDeviceRequestId = "";

    const wasPartial = false;
    $("intakeFormTitle").textContent = savedTickets.length > 1 ? "Devices logged" : "Device logged";
    $("formSuccessTitle").textContent = savedTickets.length > 1
      ? `${savedTickets.length} devices successfully logged`
      : "Device successfully logged";
    const summaryLines = [
      savedTickets.length > 1
        ? `${savedTickets.length} devices were checked in for ${customerName}.`
        : "The device check-in has been saved.",
    ];
    if (invoiceData) {
      const joined = mergedInvoiceMessage(invoiceData);
      if (joined) summaryLines.push(joined);
      const delivered = invoiceDeliveryMessage(invoiceData, shouldSendInvoice ? invoiceDelivery : "");
      if (delivered) summaryLines.push(delivered);
    }
    if (wasPartial) summaryLines.push(`${failureMessage} The remaining device(s) were not logged — add them separately.`);
    $("formSuccessMessage").textContent = summaryLines.join(" ");
    renderSuccessInvoice(invoiceData, invoiceError, {
      retry: () => createCheckinInvoice({ tickets: savedTickets, devices: devices.slice(0, savedTickets.length), customerName, phone, email, send: "", invoiceId: invoiceChoice }),
    });
    window.RPC_DRAFTS?.clear("intakeFormModal");
    setFormStep(4);
    $("doneForm").focus();
    // Fire-and-forget: queued photos/videos upload per ticket while the
    // success screen is showing.
    savedTickets.forEach((ticket, i) => uploadMediaQueueForTicket(ticket, devices[i].media, { narrate: savedTickets.length === 1 }));
  });

  function mergeTicket(t) {
    if (!t) return;
    localTicketChanges++;
    t = normalizeTicket(t);
    const i = TICKETS.findIndex((x) => x.id === t.id);
    if (i >= 0) TICKETS[i] = t;
    else TICKETS.unshift(t);
    publishTickets();
  }

  // ---- Quick status change -------------------------------------------------
  async function setStatus(ticket, status, extra = {}, { onSaved } = {}) {
    try {
      const res = await api({
        action: "update",
        id: ticket.id,
        status,
        customerName: ticket.customerName,
        client: ticket.customerName,
        phone: ticket.phone,
        email: ticket.email,
        device: ticket.device,
        issues: ticket.issues,
        issue: ticket.issues,
        notes: ticket.notes,
        repairCost: ticket.repairCost,
        amountPaid: ticket.amountPaid,
        ...extra,
      });
      if (!res.ok) throw new Error(res.error || "Rejected");
      mergeTicket(res.ticket);
      renderStatusChips();
      render();
      if (onSaved) onSaved(res);
      if (HANDOVER_STATUSES.has(status) && !HANDOVER_STATUSES.has(ticket.status)) noteAccessoriesReturned(normalizeTicket(res.ticket));
      return normalizeTicket(res.ticket);
    } catch (e) {
      toast("Couldn't update status: " + e.message);
      return null;
    }
  }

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
    const ticket = currentModalTicket;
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
      const updated = TICKETS.find((t) => t.id === ticket.id) || normalizeTicket(res.ticket);
      if (currentModalTicket && currentModalTicket.id === ticket.id) {
        currentModalTicket = updated;
        refreshPaymentRows();
      }
      render();
      await settleInvoiceForTicket(ticket.id);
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
    if (slot && currentModalTicket) slot.innerHTML = paymentActionsHtml(currentModalTicket);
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
    const ticket = currentModalTicket;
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
      const updated = TICKETS.find((t) => t.id === ticket.id) || normalizeTicket(res.ticket);
      renderStatusChips();
      render();
      // A cancelled (or already handed-back) repair's charge changed too —
      // bring the invoice's lines in step, like an edit does.
      if (String(updated.repairCost) !== String(ticket.repairCost)) await syncLinkedInvoiceFromRepair(updated, ticket);
      if (currentModalTicket && currentModalTicket.id === ticket.id) openTicketModal(updated);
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
    const names = TECHNICIANS.map((x) => x.name);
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

  // ---- Pending expenses (master device only) ----------------------------------
  // Repairs that are finished (Repaired / Checked Out / Picked Up) or fully
  // paid, with no expense recorded for them yet, wait in the Pending expenses
  // tab until the owner confirms what each used: a part from stock (taken off
  // the inventory sheet), a part bought for it (recorded on Expenses), or no
  // part. The tab only shows on the master device (Settings → Devices) and
  // the list needs the owner PIN, remembered on that device for 12 hours (Lock forgets it) — so a shared
  // laptop login can't confirm expenses. Nothing pops up at checkout.
  // Server: lib/parts-check.js.
  // Once entered on the master device, the owner PIN is remembered there for
  // 12 hours (refreshes and reopening the browser included). Lock forgets it.
  const OWNER_PIN_TTL_MS = 12 * 60 * 60 * 1000;
  const LS_PARTS_OWNER_PIN = "rpc_parts_owner_pin";
  const PENDING_COUNT_EVERY_MS = 60 * 1000;
  let partsOwnerPin = (() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LS_PARTS_OWNER_PIN) || "null");
      if (saved && saved.pin && Date.now() - Number(saved.at) < OWNER_PIN_TTL_MS) return { pin: String(saved.pin), at: Number(saved.at) };
    } catch (_) { /* storage blocked: ask each time */ }
    return { pin: "", at: 0 };
  })();
  function setPartsOwnerPin(pin) {
    partsOwnerPin = { pin: pin || "", at: pin ? Date.now() : 0 };
    try {
      if (pin) localStorage.setItem(LS_PARTS_OWNER_PIN, JSON.stringify(partsOwnerPin));
      else localStorage.removeItem(LS_PARTS_OWNER_PIN);
    } catch (_) { /* storage blocked: kept in memory only */ }
    renderPendingBadge();
  }
  const ownerPinFresh = () => partsOwnerPin.pin && Date.now() - partsOwnerPin.at < OWNER_PIN_TTL_MS;
  const isMasterDevice = () => !!window.RPC_DEVICE_ACCESS?.isMaster?.();
  let pendingCount = 0;
  let pendingCountAt = 0;
  let pendingCountTimer = null;
  let partsQueue = [];        // repairs waiting for an answer ("Needs confirming")
  let partsOverview = { notRecorded: [], recorded: [] }; // the past month's other repairs
  let partsQueueLoaded = false;
  let modalQueue = [];        // what the pop-up walks through
  let partsQueueIndex = 0;
  let partsSavedInModal = false;
  let pendingViewOpen = false;

  function setPendingCount(count) {
    pendingCount = Math.max(0, Number(count) || 0);
    renderPendingBadge();
  }
  // How many repairs still need an expense is for the owner: the count on the
  // Pending expenses tab and the phone "More" badge only shows while the owner
  // PIN is unlocked, so staff using this device don't see it.
  function renderPendingBadge() {
    const shown = ownerPinFresh() ? pendingCount : 0;
    document.querySelectorAll('.nav-btn[data-target="pendingExpenses"]').forEach((btn) => {
      let badge = btn.querySelector(".nav-badge");
      if (!shown) { badge?.remove(); return; }
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "nav-badge nav-badge-warn";
        btn.appendChild(badge);
      }
      badge.textContent = shown > 99 ? "99+" : String(shown);
      badge.setAttribute("aria-label", `${shown} repair${shown === 1 ? "" : "s"} with expenses to confirm`);
    });
    window.RPC_SET_NAV_COUNT?.("expenses", shown);
  }

  async function refreshPendingCount({ force = false } = {}) {
    if (!isMasterDevice()) { setPendingCount(0); return; }
    if (!force && Date.now() - pendingCountAt < PENDING_COUNT_EVERY_MS) return;
    pendingCountAt = Date.now();
    try {
      const res = await api({ action: "partsCheckCount" });
      if (res.ok) setPendingCount(res.count);
    } catch (_) { /* offline: keep the last count */ }
  }
  // Called after every repairs render: a status change or payment can add a
  // repair to the queue. Throttled to once a minute.
  function schedulePendingCount() {
    if (!isMasterDevice()) return;
    clearTimeout(pendingCountTimer);
    pendingCountTimer = setTimeout(() => refreshPendingCount(), 1500);
  }

  function applyMasterNav() {
    const master = isMasterDevice();
    document.querySelectorAll('.nav-btn[data-target="pendingExpenses"]').forEach((btn) => { btn.hidden = !master; });
    if (!master) {
      setPartsOwnerPin("");
      partsQueue = [];
      partsQueueLoaded = false;
      setPendingCount(0);
    } else {
      refreshPendingCount({ force: true });
    }
    if (pendingViewOpen) renderPendingView();
  }
  window.addEventListener("rpc-master-change", applyMasterNav);
  if (isMasterDevice()) applyMasterNav();

  // (The "N repairs have no expense recorded" banner that used to sit on the
  // Repairs list is gone: it lives in the Pending expenses tab, owner only.)
  window.RPC_OPEN_PARTS_CHECK = () => navigateTo("pendingExpenses");

  // Suppliers we've paid before (lib/parts-check.js listSuppliers), offered
  // as suggestions in every Supplier field. A new name typed and saved joins
  // the list straight away, so it's there next time.
  let SUPPLIERS = ["Ainsley", "Tyrone"];
  function supplierDatalist() {
    let list = $("supplierList");
    if (!list) {
      list = document.createElement("datalist");
      list.id = "supplierList";
      document.body.appendChild(list);
    }
    return list;
  }
  function setSuppliers(names) {
    if (Array.isArray(names) && names.length) SUPPLIERS = names.slice();
    supplierDatalist().innerHTML = SUPPLIERS.map((n) => `<option value="${esc(n)}"></option>`).join("");
  }
  function rememberSupplier(name) {
    const clean = String(name || "").trim();
    if (!clean) return;
    SUPPLIERS = [clean, ...SUPPLIERS.filter((n) => n.toLowerCase() !== clean.toLowerCase())];
    setSuppliers();
  }
  // Enter in a supplier / amount field saves, like pressing the button.
  function enterSaves(input, save) {
    input?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      // Let a suggestion picked with Enter fill the field first.
      setTimeout(save, 0);
    });
  }

  // "Part from our stock": a search box over the inventory sheet. Every word
  // typed must appear (any order) in the item's name, quality or section;
  // parts that match the repair come first. The last option is always "Not
  // in the inventory list", for a part we had that the sheet doesn't track.
  const STOCK_PICK_LIMIT = 40;
  function stockItemName(item) {
    return [item.item || item.device || item.label, item.quality].filter(Boolean).join(" · ");
  }
  function stockPicker(ticket, suggested) {
    const search = $("partsCheckItemSearch");
    const list = $("partsCheckItemList");
    const otherForm = $("partsCheckOtherForm");
    const suggestedKeys = new Set(suggested.map((i) => i.key));
    const inStock = INVENTORY_ITEMS.filter((i) => i.quantity > 0);
    const ordered = [...suggested, ...inStock.filter((i) => !suggestedKeys.has(i.key))];
    let selected = { key: "", other: false };
    let active = -1; // keyboard highlight

    const haystack = (i) => [i.item, i.device, i.label, i.quality, i.section, i.note].filter(Boolean).join(" ").toLowerCase();
    const matches = () => {
      const words = search.value.toLowerCase().split(/[\s·,/]+/).filter(Boolean);
      if (!words.length) return ordered.slice(0, STOCK_PICK_LIMIT);
      return ordered.filter((i) => { const h = haystack(i); return words.every((w) => h.includes(w)); }).slice(0, STOCK_PICK_LIMIT);
    };
    const render = () => {
      const found = matches();
      const typed = search.value.trim();
      const rows = found.map((i, n) => `
        <button type="button" class="stock-pick${selected.key === i.key ? " is-selected" : ""}${active === n ? " is-active" : ""}" role="option" aria-selected="${selected.key === i.key}" data-stock-key="${esc(i.key)}">
          <span class="stock-pick-name">${esc(stockItemName(i))}</span>
          <span class="stock-pick-meta">${suggestedKeys.has(i.key) ? `<span class="stock-pick-match">Matches this repair</span>` : ""}${i.section ? esc(i.section) + " · " : ""}${i.quantity} in stock</span>
        </button>`);
      if (!found.length) rows.push(`<p class="stock-pick-empty">${INVENTORY_ITEMS.length ? `Nothing in stock matches “${esc(typed)}”.` : "The inventory list isn't loaded."}</p>`);
      rows.push(`
        <button type="button" class="stock-pick stock-pick-other${selected.other ? " is-selected" : ""}${active === found.length ? " is-active" : ""}" role="option" aria-selected="${selected.other}" data-stock-other>
          <span class="stock-pick-name">Not in the inventory list${typed && !selected.key ? ` — use “${esc(typed)}”` : ""}</span>
          <span class="stock-pick-meta">A part we had that the sheet doesn't track</span>
        </button>`);
      list.innerHTML = rows.join("");
      list.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
    };
    const choose = (key, other) => {
      selected = { key: key || "", other: !!other };
      otherForm.hidden = !selected.other;
      if (selected.other) {
        const note = $("partsCheckStockNote");
        if (!note.value.trim()) note.value = search.value.trim();
        setTimeout(() => note.focus(), 0);
      } else if (selected.key) {
        const item = INVENTORY_ITEMS.find((i) => i.key === selected.key);
        if (item) search.value = stockItemName(item);
      }
      active = -1;
      partsCheckError("");
      render();
    };
    list.addEventListener("click", (e) => {
      const opt = e.target.closest("[data-stock-key], [data-stock-other]");
      if (!opt) return;
      choose(opt.dataset.stockKey, opt.hasAttribute("data-stock-other"));
    });
    search.addEventListener("input", () => {
      // Typing again starts a new search (keeps "not in the list" if chosen).
      if (selected.key) selected = { key: "", other: false };
      active = -1;
      render();
    });
    search.addEventListener("keydown", (e) => {
      const count = matches().length + 1; // + "not in the list"
      if (e.key === "ArrowDown") { e.preventDefault(); active = Math.min(count - 1, active + 1); render(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); active = Math.max(0, active - 1); render(); }
      else if (e.key === "Enter") {
        e.preventDefault();
        const found = matches();
        const n = active >= 0 ? active : (found.length === 1 ? 0 : -1);
        if (n >= 0 && n < found.length) choose(found[n].key, false);
        else if (n === found.length) choose("", true);
        else if (selected.key || selected.other) $("partsCheckSave").click();
      }
    });
    enterSaves($("partsCheckStockNote"), () => $("partsCheckSave").click());
    render();
    return { value: () => selected };
  }

  // Repairs that went out to Ainsley or Tyrone were paid to them (the
  // current status first, then the repair's history).
  function defaultSupplierFor(t) {
    for (const text of [t.status || "", t.history || ""]) {
      if (/tyrone/i.test(text) && !/ainsley/i.test(text)) return "Tyrone";
      if (/ainsley/i.test(text) && !/tyrone/i.test(text)) return "Ainsley";
      const a = text.search(/ainsley/i);
      const ty = text.search(/tyrone/i);
      if (a >= 0 && ty >= 0) return a > ty ? "Ainsley" : "Tyrone"; // the later mention wins
    }
    return "";
  }
  // What the repair brought in: what the client actually paid, or the
  // repair's price while nothing has been paid yet.
  function clientRevenue(t) {
    const paid = Number(t.amountPaid) || 0;
    return paid > 0 ? paid : (Number(t.repairCost) || 0);
  }
  // "Client paid TT$450 · we paid TT$300 · TT$150 profit" under the amount
  // field. `revenue` overrides what the client paid (the field being edited).
  function supplierProfitHtml(t, paidValue, revenue) {
    const fromClient = revenue != null && revenue !== "" ? Number(revenue) || 0 : clientRevenue(t);
    const label = (revenue != null && revenue !== "") || Number(t.amountPaid) > 0 ? "Client paid" : "Charged";
    const paid = Number(paidValue) || 0;
    if (!fromClient || !paid) return fromClient ? `${label} ${esc(formatMoney(fromClient))}.` : "";
    const profit = Math.round((fromClient - paid) * 100) / 100;
    return `${label} ${esc(formatMoney(fromClient))} · we paid ${esc(formatMoney(paid))} · <strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))} ${profit < 0 ? "loss" : "profit"}</strong>`;
  }
  // "Client paid" field: the input's value if it's a valid amount, else null.
  function clientPaidValue(input) {
    const raw = String(input?.value || "").trim();
    return /^\d+(?:\.\d{1,2})?$/.test(raw) ? Number(raw) : null;
  }
  // Saves what the client actually paid on the repair (like editing Amount
  // paid in the repair window), raising the repair's price to match if they
  // paid more than it. Returns the updated repair, or the same one if nothing
  // changed.
  async function saveClientPaid(t, value) {
    if (value == null) return t;
    const current = Number(t.amountPaid) || 0;
    if (Math.abs(current - value) < 0.005) return t;
    const previous = TICKETS.find((x) => x.id === t.id) || t;
    const changes = { amountPaid: value };
    if (value > (Number(previous.repairCost) || 0)) changes.repairCost = value;
    const res = await api(Object.assign({ action: "update", id: t.id }, changes));
    if (!res.ok) throw new Error(res.error || "Couldn't save what the client paid");
    mergeTicket(res.ticket);
    const updated = TICKETS.find((x) => x.id === t.id) || res.ticket;
    try { await syncLinkedInvoiceFromRepair(updated, { ...previous }); } catch (_) { /* invoice sync is best-effort here */ }
    if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
    return updated;
  }
  function clientPaidFieldHtml(t, id) {
    const start = clientRevenue(t);
    const charged = Number(t.repairCost) || 0;
    return `<div class="client-paid-field">
      <label class="field-label" for="${id}">Client paid (TTD)</label>
      <input id="${id}" class="text-input client-paid-input" type="number" min="0" step="0.01" inputmode="decimal" value="${start ? start.toFixed(2) : ""}" />
      <small class="client-paid-hint">${Number(t.amountPaid) > 0 ? `Recorded on the repair` : "Nothing recorded as paid yet"}${charged ? ` · repair price ${esc(formatMoney(charged))}` : ""}</small>
    </div>`;
  }

  // ---- Repair window: "Supplier cost" ----
  // What we paid out for this repair — set or corrected here at any time
  // (lib/parts-check.js setSupplierCost). Shown to devices that can see
  // Accounting, since it's an expense.
  function supplierSectionHtml(ticket) {
    if (window.RPC_DEVICE_ACCESS?.isHidden?.("accounting")) return "";
    return `<section class="ticket-detail-section" id="ticketSupplierSection" data-ticket="${esc(ticket.id)}">
      <p class="field-label">Supplier cost</p><div id="ticketSupplierBody"><p class="supplier-muted">Loading…</p></div></section>`;
  }
  let supplierState = null;
  async function loadSupplierCost(ticket) {
    if (!$("ticketSupplierBody")) return;
    supplierState = null;
    try {
      const res = await api({ action: "getSupplierCost", id: ticket.id });
      if (!res.ok) throw new Error(res.error || "Couldn't load");
      setSuppliers(res.suppliers);
      if (currentModalTicket?.id !== ticket.id) return;
      supplierState = res;
      renderSupplierStatic();
    } catch (err) {
      if ($("ticketSupplierBody")) $("ticketSupplierBody").innerHTML = `<p class="supplier-muted">Couldn't load the supplier cost: ${esc(err.message)}</p>`;
    }
  }
  function renderSupplierStatic() {
    const body = $("ticketSupplierBody");
    const t = currentModalTicket;
    if (!body || !t || !supplierState) return;
    const s = supplierState;
    let line;
    let action = `<button type="button" class="ghost-btn small-btn" data-supplier-edit><svg class="icon"><use href="#i-pencil"></use></svg>${s.partsCheck ? "Edit" : "Record"}</button>`;
    if (s.partsCheck === "stock") {
      line = `Part from our stock${s.stockItem ? `: ${esc(s.stockItem)}` : ""}`;
      action = "";
    } else if (s.partsCheck === "expense" && s.expense) {
      const charged = clientRevenue(t);
      const profit = Math.round((charged - Number(s.expense.amount)) * 100) / 100;
      line = `Paid <strong>${esc(s.expense.vendor || "supplier")}</strong> ${esc(formatMoney(s.expense.amount))}${charged && !(s.linkedExpenses || []).length ? `<span class="supplier-profit-inline"> · ${Number(t.amountPaid) > 0 ? "client paid" : "charged"} ${esc(formatMoney(charged))} · <strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))} ${profit < 0 ? "loss" : "profit"}</strong></span>` : ""}`;
    } else if (s.partsCheck === "none" || s.partsCheck === "expense") {
      line = "Nothing spent on this repair";
    } else {
      line = `<span class="supplier-muted">Not recorded yet</span>`;
    }
    // Expenses linked to this repair on the Expenses tab: listed, and in the repair's total profit.
    const linked = s.linkedExpenses || [];
    let linkedHtml = "";
    if (linked.length) {
      const extra = linked.reduce((sum, x) => sum + Number(x.amount || 0), 0);
      const supplier = s.partsCheck === "expense" && s.expense ? Number(s.expense.amount) : 0;
      const charged = clientRevenue(t);
      const spent = Math.round((extra + supplier) * 100) / 100;
      const profit = Math.round((charged - spent) * 100) / 100;
      linkedHtml = `<div class="supplier-linked">
        <p class="supplier-line">Other expenses for this repair: ${linked.map((x) => `${esc(x.vendor || x.category)} ${esc(formatMoney(x.amount))}`).join(" · ")}</p>
        ${charged ? `<p class="supplier-line supplier-profit-inline">Total spent ${esc(formatMoney(spent))} · ${Number(t.amountPaid) > 0 ? "client paid" : "charged"} ${esc(formatMoney(charged))} · <strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))} ${profit < 0 ? "loss" : "profit"}</strong></p>` : ""}
      </div>`;
      if (!s.partsCheck) line = `<span class="supplier-muted">No supplier cost recorded</span>`;
    }
    body.innerHTML = `<div class="supplier-row"><p class="supplier-line">${line}</p>${action}</div>${linkedHtml}`;
  }
  function renderSupplierEdit() {
    const body = $("ticketSupplierBody");
    const t = currentModalTicket;
    if (!body || !t || !supplierState) return;
    const e = supplierState.expense;
    body.innerHTML = `
      <div class="supplier-form">
        <div class="form-grid">
          <div class="form-field"><label class="field-label" for="supplierAmount">Amount we paid (TTD)</label>
            <input id="supplierAmount" class="text-input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="e.g. 300.00" value="${e ? Number(e.amount).toFixed(2) : ""}" /></div>
          <div class="form-field"><label class="field-label" for="supplierVendor">Supplier</label>
            <input id="supplierVendor" class="text-input" type="text" maxlength="120" list="supplierList" autocomplete="off" placeholder="Start typing — past suppliers are suggested" value="${esc(e?.vendor || defaultSupplierFor(t))}" /></div>
        </div>
        <p class="supplier-profit" id="supplierProfit"></p>
        <p class="field-error" id="supplierError" hidden></p>
        <div class="supplier-actions">
          <button type="button" class="ghost-btn" data-supplier-none>Nothing spent</button>
          <span class="supplier-actions-gap"></span>
          <button type="button" class="ghost-btn" data-supplier-cancel>Cancel</button>
          <button type="button" class="primary-btn" data-supplier-save>Save</button>
        </div>
      </div>`;
    const amount = $("supplierAmount");
    const profit = () => { $("supplierProfit").innerHTML = supplierProfitHtml(t, amount.value); };
    amount.addEventListener("input", profit);
    profit();
    supplierDatalist();
    enterSaves(amount, () => saveSupplierCost(true));
    enterSaves($("supplierVendor"), () => saveSupplierCost(true));
    amount.focus();
  }
  async function saveSupplierCost(spent) {
    const t = currentModalTicket;
    if (!t) return;
    const err = (m) => { const el = $("supplierError"); if (el) { el.textContent = m || ""; el.hidden = !m; } };
    const payload = { action: "setSupplierCost", id: t.id, spent };
    if (spent) {
      payload.amount = $("supplierAmount").value.trim();
      payload.vendor = $("supplierVendor").value.trim();
      if (!(Number(payload.amount) > 0)) return err("Enter the amount we paid the supplier.");
      if (!payload.vendor) return err("Enter the supplier's name.");
    } else if (supplierState?.expense && !confirm(`Mark this repair as nothing spent? The ${formatMoney(supplierState.expense.amount)} expense to ${supplierState.expense.vendor || "the supplier"} will be taken off Expenses.`)) {
      return;
    }
    $("ticketSupplierBody").querySelectorAll("button").forEach((b) => { b.disabled = true; });
    try {
      const res = await api(payload);
      if (!res.ok) throw new Error(res.error || "Couldn't save");
      mergeTicket(res.ticket);
      currentModalTicket = TICKETS.find((x) => x.id === t.id) || currentModalTicket;
      supplierState = {
        partsCheck: res.ticket.partsCheck,
        stockItem: "",
        expense: res.expense ? { id: res.expense.id, amount: Number(res.expense.amount), vendor: res.expense.vendor, date: res.expense.date } : null,
      };
      renderSupplierStatic();
      if (spent) rememberSupplier(payload.vendor);
      toast(spent ? `Supplier cost saved: ${payload.vendor} ${formatMoney(payload.amount)}.` : "Marked as nothing spent.", { tone: "info", duration: 2500 });
      refreshPendingCount({ force: true });
    } catch (e) {
      $("ticketSupplierBody").querySelectorAll("button").forEach((b) => { b.disabled = false; });
      err(e.message);
    }
  }
  $("ticketModalBody")?.addEventListener("click", (e) => {
    if (e.target.closest("[data-supplier-edit]")) { renderSupplierEdit(); return; }
    if (e.target.closest("[data-supplier-cancel]")) { renderSupplierStatic(); return; }
    if (e.target.closest("[data-supplier-save]")) { saveSupplierCost(true); return; }
    if (e.target.closest("[data-supplier-none]")) { saveSupplierCost(false); return; }
  });

  // ---- The Pending expenses tab ----
  window.addEventListener("rpc-enter-pending-expenses", () => {
    pendingViewOpen = true;
    if (isMasterDevice() && ownerPinFresh()) loadPartsQueue();
    else renderPendingView();
  });
  // Leaving the tab (any other view shown) stops re-rendering it.
  document.addEventListener("click", (e) => {
    const nav = e.target.closest(".nav-btn[data-target], .bottom-nav-btn[data-bottom-target]");
    if (nav && (nav.dataset.target || nav.dataset.bottomTarget) !== "pendingExpenses") pendingViewOpen = false;
  }, true);

  function partsOrdersSummary(t) {
    const orders = t.partsOrders || [];
    if (!orders.length) return null;
    const total = orders.reduce((sum, o) => sum + o.quantity * o.unitCost, 0);
    const vendors = [...new Set(orders.map((o) => o.vendor).filter(Boolean))];
    const parts = orders.map((o) => (o.quantity > 1 ? `${o.quantity} × ` : "") + o.part).filter(Boolean);
    return { total: Math.round(total * 100) / 100, vendor: vendors.join(", "), parts: parts.join(", ") };
  }

  function renderPendingView() {
    const body = $("pendingExpBody");
    if (!body) return;
    const countEl = $("pendingExpCount");
    $("pendingExpLock").hidden = !(isMasterDevice() && ownerPinFresh());
    if (!isMasterDevice()) {
      if (countEl) countEl.textContent = "";
      body.innerHTML = `<div class="pending-exp-empty"><p><strong>Only the master device shows this list.</strong></p>
        <p>Set it in Settings → Devices with the owner PIN. Each computer login or browser counts as its own device.</p></div>`;
      return;
    }
    if (!ownerPinFresh()) {
      if (countEl) countEl.textContent = "";
      body.innerHTML = `
        <form class="pending-exp-lock" id="pendingExpPinForm" autocomplete="off">
          <p>Enter the owner PIN to see and confirm repairs that have no expense recorded.</p>
          <label class="field-label" for="pendingExpPin">Owner PIN</label>
          <div class="pending-exp-lock-row">
            <input id="pendingExpPin" class="text-input" type="password" inputmode="numeric" autocomplete="off" placeholder="••••" />
            <button type="submit" class="primary-btn" id="pendingExpUnlock">Unlock</button>
          </div>
          <p class="field-error" id="pendingExpError" hidden></p>
        </form>`;
      $("pendingExpPinForm").onsubmit = (e) => {
        e.preventDefault();
        const pin = $("pendingExpPin").value.trim();
        if (!pin) return pendingViewError("Enter the owner PIN.");
        setPartsOwnerPin(pin);
        loadPartsQueue();
      };
      setTimeout(() => $("pendingExpPin")?.focus(), 30);
      return;
    }
    if (!partsQueueLoaded) {
      body.innerHTML = `<p class="ops-empty">Loading…</p>`;
      return;
    }
    if (countEl) countEl.textContent = partsQueue.length ? String(partsQueue.length) : "";
    // The overview rows carry the repair's details; prefer the app's own copy
    // when it has one (it may be newer).
    const ticketFor = (r) => TICKETS.find((x) => x.id === r.id) || r;
    const notRecorded = partsOverview.notRecorded.map((r) => ({ r, t: ticketFor(r) }));
    const recorded = partsOverview.recorded.map((r) => ({ r, t: ticketFor(r) }));
    const rowHtml = (t, { tags = "", line = "", button = "", id = t.id }) => `
      <li class="pending-exp-row" data-row-id="${esc(id)}">
        <div class="pending-exp-main">
          <p class="pending-exp-title"><strong>${esc(t.customerName || "Customer")}</strong> · ${esc(t.device || "Device")} <span class="mono pending-exp-id">#${esc(t.id)}</span></p>
          <p class="pending-exp-meta">${esc(issueSummaryText(t.issues) || "No issues recorded")} · charged ${esc(formatMoney(t.repairCost || 0))}</p>
          ${line ? `<p class="pending-exp-result">${line}</p>` : ""}
          <p class="pending-exp-tags">${tags}</p>
          <div class="pending-exp-editor" hidden></div>
        </div>
        ${button}
      </li>`;
    const statusTag = (t) => `<span class="pending-exp-tag">${esc(t.status)}</span>`;
    const sections = [];
    // Profit over the recorded repairs: what clients were charged minus what
    // we paid suppliers. Stock parts have no price here, so they're left out.
    const costed = recorded.filter(({ r }) => r.expense || r.namedExpense || (r.partsCheck === "none" && !r.stockItem));
    const fromStock = recorded.length - costed.length;
    if (costed.length) {
      const charged = costed.reduce((sum, { t }) => sum + clientRevenue(t), 0);
      const paid = costed.reduce((sum, { r }) => sum + (r.expense?.amount || r.namedExpense?.amount || 0), 0);
      const profit = Math.round((charged - paid) * 100) / 100;
      const margin = charged > 0 ? Math.round((profit / charged) * 100) : 0;
      sections.push(`
        <div class="pending-exp-summary" aria-label="Profit, last 30 days">
          <div class="pending-exp-stat"><span>Clients paid</span><strong>${esc(formatMoney(charged))}</strong></div>
          <div class="pending-exp-stat"><span>Paid suppliers</span><strong>${esc(formatMoney(paid))}</strong></div>
          <div class="pending-exp-stat pending-exp-stat-profit"><span>Profit</span><strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))}</strong>${charged > 0 ? `<small>${margin}% of what clients paid</small>` : ""}</div>
        </div>
        <p class="pending-exp-help">Last 30 days · ${costed.length} recorded repair${costed.length === 1 ? "" : "s"}${fromStock ? ` · ${fromStock} using stock parts not counted` : ""}${partsQueue.length ? ` · ${partsQueue.length} still to confirm` : ""}</p>`);
    }
    if (partsQueue.length) {
      sections.push(`
        <div class="pending-exp-section-head">
          <h3>Needs confirming <span class="pending-exp-count">${partsQueue.length}</span></h3>
          <button type="button" class="primary-btn" data-pending-start="0">Go through all ${partsQueue.length}</button>
        </div>
        <p class="pending-exp-help">Finished or fully paid, with nothing recorded for what we spent.</p>
        <ul class="pending-exp-list">${partsQueue.map((t, i) => {
          const orders = partsOrdersSummary(t);
          const tags = `<span class="pending-exp-tag">${esc(t.partsCheckReason === "paid" ? "Paid in full" : t.status)}</span>` +
            (orders ? `<span class="pending-exp-tag pending-exp-tag-order">Parts order: ${esc(orders.parts || "part")}${orders.total ? ` · ${esc(formatMoney(orders.total))}` : ""}</span>` : "");
          return rowHtml(t, { tags, button: `<button type="button" class="primary-btn pending-exp-btn" data-pending-start="${i}">Confirm</button>` });
        }).join("")}</ul>`);
    } else {
      sections.push(`<div class="pending-exp-empty"><p><strong>All caught up.</strong> Every finished or paid repair has what we spent on it recorded.</p></div>`);
    }
    if (notRecorded.length) {
      sections.push(`
        <div class="pending-exp-section-head"><h3>Not recorded yet <span class="pending-exp-count">${notRecorded.length}</span></h3></div>
        <p class="pending-exp-help">The past month's other repairs (repaired, parts to be ordered, in progress…). Record now, or they'll come up when finished or paid.</p>
        <ul class="pending-exp-list">${notRecorded.map(({ t }) => rowHtml(t, {
          tags: statusTag(t),
          button: `<button type="button" class="ghost-btn pending-exp-btn" data-record-id="${esc(t.id)}">Record</button>`,
        })).join("")}</ul>`);
    }
    if (recorded.length) {
      sections.push(`
        <div class="pending-exp-section-head"><h3>Recorded this month <span class="pending-exp-count">${recorded.length}</span></h3></div>
        <p class="pending-exp-help">Use Update to correct what we paid, the supplier, or to mark it as nothing spent.</p>
        <ul class="pending-exp-list">${recorded.map(({ r, t }) => {
          let line;
          let button = `<button type="button" class="ghost-btn pending-exp-btn" data-update-id="${esc(t.id)}"><svg class="icon"><use href="#i-pencil"></use></svg>Update</button>`;
          if (r.expense) {
            const charged = clientRevenue(t);
            const profit = Math.round((charged - r.expense.amount) * 100) / 100;
            line = `Paid <strong>${esc(r.expense.vendor || "supplier")}</strong> ${esc(formatMoney(r.expense.amount))}${charged ? ` · <strong class="${profit < 0 ? "money-due" : "money-positive"}">${esc(formatMoney(profit))} ${profit < 0 ? "loss" : "profit"}</strong>` : ""}`;
          } else if (r.partsCheck === "stock" || (r.stockItem && !r.partsCheck)) {
            line = `Part from our stock${r.stockItem ? `: ${esc(r.stockItem)}` : ""}`;
            button = "";
          } else if (r.namedExpense) {
            line = `On Expenses: ${esc(formatMoney(r.namedExpense.amount))}${r.namedExpense.vendor ? ` to ${esc(r.namedExpense.vendor)}` : ""} <span class="pending-exp-note">(change it under Accounting → Expenses)</span>`;
            button = "";
          } else {
            line = "Nothing spent";
          }
          return rowHtml(t, { tags: statusTag(t), line, button });
        }).join("")}</ul>`);
    }
    body.innerHTML = sections.join("");
  }

  // Update (Recorded this month): correct the amount / supplier, or switch
  // to nothing spent, in the row itself. Same as the repair window's
  // Supplier cost (lib/parts-check.js setSupplierCost).
  function openRowEditor(id) {
    const row = document.querySelector(`#pendingExpBody [data-row-id="${CSS.escape(id)}"]`);
    const r = partsOverview.recorded.find((x) => x.id === id);
    const t = r && (TICKETS.find((x) => x.id === id) || r);
    if (!row || !r || !t) return;
    document.querySelectorAll("#pendingExpBody .pending-exp-editor").forEach((el) => { el.hidden = true; el.innerHTML = ""; });
    document.querySelectorAll("#pendingExpBody [data-update-id]").forEach((btn) => { btn.hidden = false; });
    row.querySelector("[data-update-id]").hidden = true;
    const editor = row.querySelector(".pending-exp-editor");
    editor.hidden = false;
    editor.innerHTML = `
      ${clientPaidFieldHtml(t, "peClientPaid-" + id)}
      <div class="form-grid">
        <div class="form-field"><label class="field-label">Amount we paid (TTD)</label>
          <input class="text-input pe-amount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="e.g. 300.00" value="${r.expense ? r.expense.amount.toFixed(2) : ""}" /></div>
        <div class="form-field"><label class="field-label">Supplier</label>
          <input class="text-input pe-vendor" type="text" maxlength="120" list="supplierList" autocomplete="off" placeholder="Start typing — past suppliers are suggested" value="${esc(r.expense?.vendor || defaultSupplierFor(t))}" /></div>
      </div>
      <p class="supplier-profit pe-profit"></p>
      <p class="field-error pe-error" hidden></p>
      <div class="supplier-actions">
        <button type="button" class="ghost-btn" data-pe-none>Nothing spent</button>
        <span class="supplier-actions-gap"></span>
        <button type="button" class="ghost-btn" data-pe-cancel>Cancel</button>
        <button type="button" class="primary-btn" data-pe-save>Save</button>
      </div>`;
    const amount = editor.querySelector(".pe-amount");
    const clientInput = editor.querySelector(".client-paid-input");
    const profit = () => { editor.querySelector(".pe-profit").innerHTML = supplierProfitHtml(t, amount.value, clientPaidValue(clientInput)); };
    amount.addEventListener("input", profit);
    clientInput.addEventListener("input", profit);
    enterSaves(clientInput, () => saveRowEditor(id, true));
    profit();
    supplierDatalist();
    enterSaves(amount, () => saveRowEditor(id, true));
    enterSaves(editor.querySelector(".pe-vendor"), () => saveRowEditor(id, true));
    amount.focus();
  }
  async function saveRowEditor(id, spent) {
    const row = document.querySelector(`#pendingExpBody [data-row-id="${CSS.escape(id)}"]`);
    const r = partsOverview.recorded.find((x) => x.id === id);
    if (!row || !r) return;
    const editor = row.querySelector(".pending-exp-editor");
    const err = (m) => { const el = editor.querySelector(".pe-error"); el.textContent = m || ""; el.hidden = !m; };
    const payload = { action: "setSupplierCost", id, spent };
    const clientInput = editor.querySelector(".client-paid-input");
    const clientPaid = clientPaidValue(clientInput);
    if (clientInput.value.trim() && clientPaid == null) return err("Enter what the client paid as an amount, e.g. 450 or 450.00.");
    if (spent) {
      payload.amount = editor.querySelector(".pe-amount").value.trim();
      payload.vendor = editor.querySelector(".pe-vendor").value.trim();
      if (!(Number(payload.amount) > 0)) return err("Enter the amount we paid the supplier.");
      if (!payload.vendor) return err("Enter the supplier's name.");
    } else if (r.expense && !confirm(`Mark this repair as nothing spent? The ${formatMoney(r.expense.amount)} expense to ${r.expense.vendor || "the supplier"} will be taken off Expenses.`)) {
      return;
    }
    editor.querySelectorAll("button").forEach((btn) => { btn.disabled = true; });
    try {
      const updatedRepair = await saveClientPaid(TICKETS.find((x) => x.id === id) || r, clientPaid);
      r.amountPaid = updatedRepair.amountPaid;
      r.repairCost = updatedRepair.repairCost;
      const res = await api(payload);
      if (!res.ok) throw new Error(res.error || "Couldn't save");
      mergeTicket(res.ticket);
      r.partsCheck = res.ticket.partsCheck;
      r.expense = res.expense ? { id: res.expense.id, amount: Number(res.expense.amount), vendor: res.expense.vendor || "" } : null;
      if (spent) rememberSupplier(payload.vendor);
      if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
      toast(spent ? `Updated: paid ${payload.vendor} ${formatMoney(payload.amount)}.` : "Updated: nothing spent.", { tone: "info", duration: 2500 });
      renderPendingView();
    } catch (e) {
      editor.querySelectorAll("button").forEach((btn) => { btn.disabled = false; });
      err(e.message);
    }
  }
  function pendingViewError(message) {
    const el = $("pendingExpError");
    if (!el) return;
    el.textContent = message || "";
    el.hidden = !message;
  }
  $("pendingExpBody")?.addEventListener("click", (e) => {
    const start = e.target.closest("[data-pending-start]");
    const record = e.target.closest("[data-record-id]");
    const update = e.target.closest("[data-update-id]");
    const rowId = e.target.closest("[data-row-id]")?.dataset.rowId;
    if (update) { openRowEditor(update.dataset.updateId); return; }
    if (e.target.closest("[data-pe-cancel]")) { renderPendingView(); return; }
    if (e.target.closest("[data-pe-save]") && rowId) { saveRowEditor(rowId, true); return; }
    if (e.target.closest("[data-pe-none]") && rowId) { saveRowEditor(rowId, false); return; }
    if (start) {
      modalQueue = partsQueue.slice();
      partsQueueIndex = Number(start.dataset.pendingStart) || 0;
    } else if (record) {
      const id = record.dataset.recordId;
      const t = TICKETS.find((x) => x.id === id) || partsOverview.notRecorded.find((x) => x.id === id);
      if (!t) return;
      modalQueue = [t];
      partsQueueIndex = 0;
    } else {
      return;
    }
    partsCheckModal().hidden = false;
    showPartsQueueItem();
  });
  $("pendingExpRefresh")?.addEventListener("click", () => {
    if (isMasterDevice() && ownerPinFresh()) loadPartsQueue();
    else refreshPendingCount({ force: true }).then(renderPendingView);
  });
  $("pendingExpLock")?.addEventListener("click", () => {
    setPartsOwnerPin("");
    partsQueue = [];
    partsOverview = { notRecorded: [], recorded: [] };
    partsQueueLoaded = false;
    renderPendingView();
  });

  async function partsCheckApi(body) {
    const res = await api({ ...body, ownerPin: partsOwnerPin.pin });
    if (!res.ok) {
      if (/owner pin/i.test(String(res.error))) setPartsOwnerPin("");
      throw new Error(res.error || "Rejected");
    }
    return res;
  }

  async function loadPartsQueue() {
    partsQueueLoaded = false;
    renderPendingView();
    try {
      const [res] = await Promise.all([partsCheckApi({ action: "partsCheckOverview" }), loadInventoryForForm().catch(() => [])]);
      partsQueue = res.pending || [];
      partsOverview = { notRecorded: res.notRecorded || [], recorded: res.recorded || [] };
      setSuppliers(res.suppliers);
      partsQueueLoaded = true;
      setPendingCount(partsQueue.length);
      pendingCountAt = Date.now();
      renderPendingView();
    } catch (err) {
      renderPendingView();
      pendingViewError(err.message);
      if (ownerPinFresh()) $("pendingExpBody").innerHTML = `<p class="field-error">Couldn't load the list: ${esc(err.message)}</p>`;
    }
  }

  // The pop-up that walks through the list, one repair at a time.
  function partsCheckModal() {
    let modal = $("partsCheckModal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "partsCheckModal";
    modal.className = "modal-backdrop";
    modal.hidden = true;
    modal.innerHTML = `
      <div class="modal-panel parts-check-panel" role="dialog" aria-modal="true" aria-labelledby="partsCheckTitle">
        <div class="modal-header">
          <div><p class="modal-eyebrow" id="partsCheckEyebrow">Pending expenses</p><h3 id="partsCheckTitle">What did this repair use?</h3></div>
          <button type="button" class="modal-close" data-parts-check-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
        </div>
        <div class="modal-body" id="partsCheckBody"></div>
        <div class="modal-footer"><p class="field-error form-toast" id="partsCheckError" hidden></p><div class="form-actions" id="partsCheckActions"></div></div>
      </div>`;
    document.body.appendChild(modal);
    modal.addEventListener("click", (e) => { if (e.target === modal || e.target.closest("[data-parts-check-close]")) closePartsCheck(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !modal.hidden) closePartsCheck(); });
    return modal;
  }
  function closePartsCheck() {
    const modal = $("partsCheckModal");
    if (modal) modal.hidden = true;
    // Something was recorded: reload so it moves to "Recorded this month".
    if (partsSavedInModal && ownerPinFresh()) { partsSavedInModal = false; loadPartsQueue(); return; }
    renderPendingView();
  }
  function partsCheckError(message) {
    const el = $("partsCheckError");
    el.textContent = message || "";
    el.hidden = !message;
  }

  function showPartsQueueItem() {
    const t = modalQueue[partsQueueIndex];
    partsCheckError("");
    if (!t) {
      // Reached the end (some may have been skipped): back to the list.
      closePartsCheck();
      return;
    }
    $("partsCheckEyebrow").textContent = modalQueue.length > 1 ? `Pending expenses · ${partsQueueIndex + 1} of ${modalQueue.length}` : "Pending expenses";
    $("partsCheckTitle").textContent = "What did this repair use?";
    const orders = partsOrdersSummary(t);
    const suggested = matchingInventoryItems(t.device || "", t.issues || "").filter((i) => i.quantity > 0);
    const today = new Date();
    const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    $("partsCheckBody").innerHTML = `
      <div class="parts-check-repair">
        <p><strong>${esc(t.customerName || "Customer")}</strong> · ${esc(t.device || "Device")} · <span class="mono">#${esc(t.id)}</span></p>
        <p class="parts-check-meta">${esc(issueSummaryText(t.issues) || "No issues recorded")} · ${esc(t.partsCheckReason === "paid" ? "Paid in full" : t.status)} · charged ${esc(formatMoney(t.repairCost || 0))}</p>
        ${clientPaidFieldHtml(t, "partsCheckClientPaid")}
        ${orders ? `<p class="parts-check-meta">Parts order on file: ${esc(orders.parts || "part")}${orders.vendor ? ` from ${esc(orders.vendor)}` : ""}${orders.total ? ` · ${esc(formatMoney(orders.total))}` : ""} — filled in below.</p>` : ""}
      </div>
      <div class="parts-check-choices" role="radiogroup" aria-label="What did this repair use?">
        <button type="button" class="parts-check-choice" role="radio" aria-checked="false" data-choice="stock"><strong>Part from our stock</strong><small>Take one off inventory</small></button>
        <button type="button" class="parts-check-choice" role="radio" aria-checked="false" data-choice="expense"><strong>Paid a supplier</strong><small>Bought a part or sent it out</small></button>
        <button type="button" class="parts-check-choice" role="radio" aria-checked="false" data-choice="none"><strong>Nothing spent</strong><small>No money paid out</small></button>
      </div>
      <div class="parts-check-detail" data-detail="stock" hidden>
        <label class="field-label" for="partsCheckItemSearch">Stock item used</label>
        <input id="partsCheckItemSearch" class="text-input" type="search" autocomplete="off" placeholder="Search stock — e.g. pixel 7 screen" />
        <div id="partsCheckItemList" class="stock-pick-list" role="listbox" aria-label="Stock items"></div>
        <div class="stock-pick-other-form" id="partsCheckOtherForm" hidden>
          <label class="field-label" for="partsCheckStockNote">Part used (not on the inventory sheet)</label>
          <input id="partsCheckStockNote" class="text-input" type="text" maxlength="160" placeholder="e.g. Pixel 7 Pro screen" />
          <p class="field-hint">Noted on the repair as the stock part used. Nothing is taken off the inventory sheet.</p>
        </div>
        ${INVENTORY_ITEMS.length ? "" : `<p class="field-hint">The inventory list couldn't load — you can still type the part with “Not in the inventory list”.</p>`}
      </div>
      <div class="parts-check-detail" data-detail="expense" hidden>
        <div class="form-grid">
          <div class="form-field"><label class="field-label" for="partsCheckAmount">Amount we paid (TTD)</label>
            <input id="partsCheckAmount" class="text-input" type="number" min="0" step="0.01" inputmode="decimal" placeholder="e.g. 300.00" value="${orders?.total ? orders.total.toFixed(2) : ""}" /></div>
          <div class="form-field"><label class="field-label" for="partsCheckDate">Date paid</label>
            <input id="partsCheckDate" class="text-input" type="date" value="${ymd}" /></div>
        </div>
        <p class="supplier-profit" id="partsCheckProfit"></p>
        <label class="field-label" for="partsCheckVendor">Supplier</label>
        <input id="partsCheckVendor" class="text-input" type="text" maxlength="120" list="supplierList" autocomplete="off" placeholder="Start typing — past suppliers are suggested" value="${esc(orders?.vendor || defaultSupplierFor(t))}" />
        <label class="field-label" for="partsCheckNotes">Notes <span class="field-optional">(optional)</span></label>
        <input id="partsCheckNotes" class="text-input" type="text" maxlength="300" placeholder="e.g. OLED screen" value="${esc(orders?.parts || "")}" />
      </div>`;
    $("partsCheckActions").innerHTML = `
      <button type="button" class="ghost-btn" id="partsCheckSkip">Skip for now</button>
      <button type="button" class="primary-btn" id="partsCheckSave" disabled>Confirm</button>`;
    let choice = "";
    const body = $("partsCheckBody");
    const pick = (value) => {
      choice = value;
      body.querySelectorAll("[data-choice]").forEach((b) => {
        const on = b.dataset.choice === value;
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", on ? "true" : "false");
      });
      body.querySelectorAll("[data-detail]").forEach((d) => { d.hidden = d.dataset.detail !== choice; });
      $("partsCheckSave").disabled = false;
      partsCheckError("");
    };
    body.querySelectorAll("[data-choice]").forEach((btn) => { btn.onclick = () => pick(btn.dataset.choice); });
    const stock = stockPicker(t, suggested);
    // The search box gets focus when "Part from our stock" is chosen.
    body.querySelector('[data-choice="stock"]').addEventListener("click", () => setTimeout(() => $("partsCheckItemSearch").focus(), 30));
    // A part was ordered for this repair, or it went out to Ainsley or Tyrone: most
    // likely we paid a supplier.
    if (orders || defaultSupplierFor(t)) pick("expense");
    const profit = () => { $("partsCheckProfit").innerHTML = supplierProfitHtml(t, $("partsCheckAmount").value, clientPaidValue($("partsCheckClientPaid"))); };
    $("partsCheckAmount").addEventListener("input", profit);
    $("partsCheckClientPaid").addEventListener("input", profit);
    enterSaves($("partsCheckClientPaid"), () => $("partsCheckSave").click());
    profit();
    supplierDatalist();
    enterSaves($("partsCheckVendor"), () => $("partsCheckSave").click());
    enterSaves($("partsCheckAmount"), () => $("partsCheckSave").click());
    $("partsCheckSkip").onclick = () => { partsQueueIndex++; showPartsQueueItem(); };
    $("partsCheckSave").onclick = async () => {
      const payload = { action: "recordPartsCheck", id: t.id, choice };
      if (choice === "stock") {
        const picked = stock.value();
        if (picked.key) payload.inventoryItemKey = picked.key;
        else if (picked.other) {
          payload.stockNote = $("partsCheckStockNote").value.trim();
          if (!payload.stockNote) return partsCheckError("Type the name of the part that was used.");
        } else {
          return partsCheckError("Search and pick the part, or choose “Not in the inventory list”.");
        }
      }
      if (choice === "expense") {
        payload.amount = $("partsCheckAmount").value.trim();
        payload.date = $("partsCheckDate").value;
        payload.vendor = $("partsCheckVendor").value.trim();
        payload.notes = $("partsCheckNotes").value.trim();
        if (!(Number(payload.amount) > 0)) return partsCheckError("Enter the amount we paid the supplier.");
        if (!payload.vendor) return partsCheckError("Enter the supplier's name.");
      }
      const clientPaidRaw = $("partsCheckClientPaid").value.trim();
      const clientPaid = clientPaidValue($("partsCheckClientPaid"));
      if (clientPaidRaw && clientPaid == null) return partsCheckError("Enter what the client paid as an amount, e.g. 450 or 450.00.");
      const save = $("partsCheckSave");
      save.disabled = true;
      save.textContent = "Saving…";
      try {
        await saveClientPaid(t, clientPaid);
        const res = await partsCheckApi(payload);
        mergeTicket(res.ticket);
        if (choice === "expense") {
          rememberSupplier(payload.vendor);
          if (typeof window.RPC_ACCOUNT_REFRESH === "function") window.RPC_ACCOUNT_REFRESH();
        }
        if (choice === "stock") refreshInventoryAfterStockChange();
        toast(choice === "expense" ? `Paid ${payload.vendor} ${formatMoney(payload.amount)} — recorded on Expenses.` : choice === "stock" ? "Stock updated." : "Noted — nothing spent.", { tone: "info", duration: 2500 });
        modalQueue.splice(partsQueueIndex, 1);
        partsQueue = partsQueue.filter((x) => x.id !== t.id);
        partsSavedInModal = true;
        setPendingCount(partsQueue.length);
        pendingCountAt = Date.now();
        showPartsQueueItem();
      } catch (err) {
        save.disabled = false;
        save.textContent = "Confirm";
        if (!ownerPinFresh()) { closePartsCheck(); pendingViewError("Couldn't save: " + err.message); return; }
        partsCheckError("Couldn't save: " + err.message);
      }
    };
  }

  // ---- Devices Under Warranty ---------------------------------------------------
  // Repairs → Devices Under Warranty. A repair fixed and picked up carries the
  // shop's 60-day warranty (as printed on its invoices), counted from pickup
  // (pickedUpAt, set by the server). "Claim warranty" opens a new, free repair
  // for the same client and device, linked back to this one (warrantyOf).
  const WARRANTY_DAYS = 60;
  const DAY_MS = 24 * 60 * 60 * 1000;

  function warrantyEnds(t) {
    if (t.status !== "Picked Up" || t.warrantyOf || !t.pickedUpAt) return null;
    const ends = new Date(new Date(t.pickedUpAt).getTime() + WARRANTY_DAYS * DAY_MS);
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
    if (!loadedOnce) await loadTickets();
    renderWarrantyList();
  });
  $("warrantySearch")?.addEventListener("input", () => renderWarrantyList());

  function renderWarrantyList() {
    const list = $("warrantyList");
    if (!list) return;
    const q = ($("warrantySearch")?.value || "").trim().toLowerCase();
    const covered = TICKETS.filter(underWarranty).filter((t) => {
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
      const claims = TICKETS.filter((c) => c.warrantyOf === t.id);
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
      const t = TICKETS.find((x) => x.id === open.dataset.warrantyOpen);
      if (t) openTicketModal(t);
      return;
    }
    const claim = e.target.closest("[data-warranty-claim]");
    if (claim) {
      const t = TICKETS.find((x) => x.id === claim.dataset.warrantyClaim);
      if (t) claimWarrantyFor(t, claim);
    }
  });

  // Repairs → Existing repairs, scrolled to one repair's card, highlighted, with
  // its details open. Clears a search, status filter or date range that would
  // hide it, and expands its status group.
  function showRepairInList(id) {
    const t = TICKETS.find((x) => x.id === id);
    if (!t) return;
    navigateTo("intake");
    setRepairsPanel("existing");
    if ($("intakeSearch").value) $("intakeSearch").value = "";
    if (statusFilter !== "all" && statusFilter !== t.status) {
      statusFilter = "all";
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
    setTimeout(() => openTicketModal(TICKETS.find((x) => x.id === id) || t), 700);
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
          const local = TICKETS.find((t) => t.id === ticket.id);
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
    if (!loadedOnce) await loadTickets();
    const ticket = TICKETS.find((t) => t.id === id);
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
    statusModalTicket = ticket;
    $("statusModalSub").textContent = `${ticket.customerName || "Customer"} · ${ticket.device || "Device"} · #${ticket.id || ""}`;
    renderStatusModalOptions();
    $("statusModalError").hidden = true;
    $("statusModal").hidden = false;
  }

  function closeStatusModal() {
    $("statusModal").hidden = true;
    statusModalTicket = null;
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
    const ticket = statusModalTicket;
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
    const ticket = statusModalTicket;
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
      TICKETS = TICKETS.filter((t) => t.id !== ticket.id);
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

  // ---- Filtering / search --------------------------------------------------
  $("intakeSearch").addEventListener("input", () => {
    render();
  });
  $("statusFilterSelect")?.addEventListener("change", () => {
    statusFilter = $("statusFilterSelect").value || "all";
    render();
  });

  // ---- Order / date logged ------------------------------------------------------
  function saveRepairsDateView() {
    try { localStorage.setItem(LS_REPAIRS_DATE, JSON.stringify(repairsDateView)); } catch (_) {}
  }
  function syncRepairsDateControls() {
    if ($("repairsSort")) $("repairsSort").value = repairsDateView.sort;
    if ($("repairsDateRange")) $("repairsDateRange").value = repairsDateView.range;
    if ($("repairsDateFrom")) $("repairsDateFrom").value = repairsDateView.from;
    if ($("repairsDateTo")) $("repairsDateTo").value = repairsDateView.to;
    if ($("repairsCustomDates")) $("repairsCustomDates").hidden = repairsDateView.range !== "custom";
  }
  syncRepairsDateControls();
  if ($("repairsPinParts")) $("repairsPinParts").checked = pinPartsToTop;
  $("repairsPinParts")?.addEventListener("change", (e) => {
    pinPartsToTop = e.target.checked;
    try { localStorage.setItem(PIN_PARTS_KEY, pinPartsToTop ? "on" : "off"); } catch (_) {}
    render();
  });
  $("repairsSort")?.addEventListener("change", (e) => {
    repairsDateView.sort = e.target.value === "oldest" ? "oldest" : "newest";
    saveRepairsDateView();
    render();
  });
  $("repairsDateRange")?.addEventListener("change", (e) => {
    repairsDateView.range = e.target.value || "all";
    // Picking dates starts from today, ready to widen.
    if (repairsDateView.range === "custom" && !repairsDateView.from && !repairsDateView.to) {
      repairsDateView.from = repairsDateView.to = localDateKey(new Date());
    }
    saveRepairsDateView();
    syncRepairsDateControls();
    render();
  });
  ["repairsDateFrom", "repairsDateTo"].forEach((id) => {
    $(id)?.addEventListener("change", () => {
      repairsDateView.from = $("repairsDateFrom").value || "";
      repairsDateView.to = $("repairsDateTo").value || "";
      saveRepairsDateView();
      render();
    });
  });

  function localDateKey(date) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
  function startOfLocalDay(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  }
  // [from, to) in ms for the chosen "Logged" range, or null for any time.
  // Custom dates are whole days in the device's own time zone, either end
  // optional, and swapped if entered backwards.
  function repairsDateBounds() {
    const now = new Date();
    const today = startOfLocalDay(now);
    const day = 24 * 60 * 60 * 1000;
    switch (repairsDateView.range) {
      case "today": return [today, Infinity];
      case "7": return [startOfLocalDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6)), Infinity];
      case "30": return [startOfLocalDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29)), Infinity];
      case "month": return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), Infinity];
      case "custom": {
        const parse = (key) => {
          const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key || "");
          return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null;
        };
        let from = parse(repairsDateView.from);
        let to = parse(repairsDateView.to);
        if (from == null && to == null) return null;
        if (from != null && to != null && from > to) [from, to] = [to, from];
        return [from ?? -Infinity, to == null ? Infinity : to + day];
      }
      default: return null;
    }
  }
  // "logged today", "logged 3 Oct – 9 Oct"… for the count line; "" for any time.
  function repairsDateLabel() {
    const fixed = { today: "logged today", 7: "logged in the last 7 days", 30: "logged in the last 30 days", month: "logged this month" };
    if (repairsDateView.range === "all") return "";
    if (repairsDateView.range !== "custom") return fixed[repairsDateView.range] || "";
    const fmt = (key) => {
      const [y, m, d] = key.split("-").map(Number);
      return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: "numeric", month: "short" });
    };
    const { from, to } = repairsDateView;
    const [a, b] = from && to && from > to ? [to, from] : [from, to];
    if (a && b) return a === b ? `logged ${fmt(a)}` : `logged ${fmt(a)} – ${fmt(b)}`;
    if (a) return `logged from ${fmt(a)}`;
    if (b) return `logged up to ${fmt(b)}`;
    return "";
  }

  $("completedSearch")?.addEventListener("input", () => {
    const clear = $("clearCompletedSearch");
    if (clear) clear.hidden = !$("completedSearch").value;
    renderCompletedTickets();
    // The appointments module owns the other half of this view's list —
    // it binds its own listener on the same input for its own filtering.
  });
  $("clearCompletedSearch")?.addEventListener("click", () => {
    $("completedSearch").value = "";
    $("clearCompletedSearch").hidden = true;
    $("completedSearch").dispatchEvent(new Event("input"));
  });

  window.addEventListener("rpc-filter-intake", (event) => {
    const detail = event.detail || {};
    const filter = detail.filter || detail.status || "all";
    if (typeof window.RPC_SHOW_VIEW === "function") window.RPC_SHOW_VIEW("intake");
    else {
      setActiveNav("intake");
      showView("intake");
      enterIntake();
    }
    setRepairsPanel("existing"); // these filters (active/ready/etc) only apply to in-progress repairs
    statusFilter = filter === "active" ? "__active" : filter === "ready" ? "Repaired" : filter;
    if ($("intakeSearch")) $("intakeSearch").value = "";
    if (loadedOnce) {
      renderStatusChips();
      render();
    }
  });

  window.addEventListener("rpc-enter-completed-repairs", () => {
    if (!loadedOnce && isConfigured()) loadTickets();
    else { renderCompletedTickets(); refreshTicketsQuietly({ force: true }); }
  });

  function renderStatusChips() {
    const filterableStatuses = STATUSES.filter((s) => !COMPLETED_STATUSES.has(s));
    const counts = { all: TICKETS.filter((t) => !COMPLETED_STATUSES.has(t.status)).length };
    filterableStatuses.forEach((s) => (counts[s] = TICKETS.filter((t) => t.status === s).length));
    const select = $("statusFilterSelect");
    if (!select) return;
    // Cross-status shortcut: every repair still waiting on someone to place
    // the order, whether it's on the explicit "Part to be Ordered" status or
    // an older "Waiting for Parts" ticket whose flag was never set.
    const partsToOrder = TICKETS.filter((t) => !COMPLETED_STATUSES.has(t.status) && needsPartsOrdered(t)).length;
    const options = [{ key: "all", label: `All (${counts.all})` }]
      .concat([{ key: "__parts_needed", label: `⚠ Parts to order (${partsToOrder})` }])
      .concat(filterableStatuses.map((status) => ({ key: status, label: `${status} (${counts[status]})` })));
    const current = statusFilter === "__active" ? "all" : statusFilter;
    select.innerHTML = options.map((option) =>
      `<option value="${esc(option.key)}">${esc(option.label)}</option>`
    ).join("");
    select.value = options.some((option) => option.key === current) ? current : "all";
  }

  function currentList() {
    const q = $("intakeSearch").value.trim().toLowerCase();
    const bounds = repairsDateBounds();
    const list = TICKETS.filter((t) => {
      if (COMPLETED_STATUSES.has(t.status)) return false; // moved to the Completed Repairs tab
      if (bounds) {
        const logged = new Date(t.created).getTime();
        if (!(logged >= bounds[0] && logged < bounds[1])) return false;
      }
      if (statusFilter === "__active") {
        if (!ACTIVE_REPAIR_STATUSES.has(t.status)) return false;
      } else if (statusFilter === "__parts_needed") {
        if (!needsPartsOrdered(t)) return false;
      } else if (statusFilter !== "all" && t.status !== statusFilter) return false;
      if (!q) return true;
      return [t.device, t.issues, t.id, t.customerName, t.phone, t.email, t.technician]
        .map((x) => (x || "").toLowerCase())
        .some((x) => x.includes(q));
    });
    // By date logged, newest first unless Order says otherwise — TICKETS
    // itself comes from the API sorted by updated_at, which would otherwise
    // bump a device to the top just for getting a status change.
    const direction = repairsDateView.sort === "oldest" ? -1 : 1;
    list.sort((a, b) => direction * ((new Date(b.created).getTime() || 0) - (new Date(a.created).getTime() || 0)));
    return list;
  }

  // "Completed" shows Picked Up tickets (alongside completed appointments);
  // "No Fix Repairs" is check-in-only, since appointments have no No Fix status.
  let completedTab = "picked-up";

  $("completedTabChips")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-completed-tab]");
    if (!btn) return;
    completedTab = btn.dataset.completedTab;
    $("completedTabChips").querySelectorAll("[data-completed-tab]").forEach((b) => {
      const active = b === btn;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", active ? "true" : "false");
    });
    const appts = $("completedAppointmentsList");
    if (appts) appts.hidden = completedTab !== "picked-up";
    renderCompletedTickets();
  });

  function renderCompletedTickets() {
    const list = $("completedTicketsList");
    if (!list) return;
    const q = ($("completedSearch")?.value || "").trim().toLowerCase();
    const inTab = completedTab === "no-fix" ? (t) => NO_FIX_DONE_STATUSES.has(t.status) : (t) => t.status === "Picked Up";
    const completed = TICKETS.filter(inTab).filter((t) => {
      if (!q) return true;
      return [t.device, t.issues, t.id, t.customerName, t.phone, t.email, t.technician]
        .map((x) => (x || "").toLowerCase())
        .some((x) => x.includes(q));
    });
    const countEl = $("completedTicketsCount");
    const noun = completedTab === "no-fix" ? "no fix repair" : "completed check-in";
    if (countEl) countEl.textContent = completed.length ? `${completed.length} ${noun}${completed.length === 1 ? "" : "s"}` : "";
    list.innerHTML = "";
    const frag = document.createDocumentFragment();
    for (const group of groupTicketsByCheckin(completed)) {
      const card = checkinCard(group);
      // The card's first .ticket-customer is the client's name — on a grouped
      // card that's the header, on a single one it's the ticket row itself.
      const customerEl = card.querySelector(".ticket-customer");
      if (customerEl) customerEl.insertAdjacentHTML("beforeend", `<span class="source-tag source-tag-checkin">Check-In</span>`);
      frag.appendChild(card);
    }
    list.appendChild(frag);
    updateCompletedEmptyState();
  }

  // Completed Repairs combines this module's check-in tickets with
  // appointments.js's completed appointments in one shared search box —
  // each module re-renders its own half, then calls this to decide whether
  // the "nothing matched" message should show across both.
  function updateCompletedEmptyState() {
    const emptyEl = $("completedRepairsEmpty");
    if (!emptyEl) return;
    const hasTickets = ($("completedTicketsList")?.children.length || 0) > 0;
    const hasAppointments = completedTab === "picked-up" && ($("completedAppointmentsList")?.children.length || 0) > 0;
    const searching = !!($("completedSearch")?.value || "").trim();
    emptyEl.textContent = searching ? "No completed repairs match your search." : "No completed repairs yet.";
    emptyEl.hidden = hasTickets || hasAppointments;
  }
  window.RPC_UPDATE_COMPLETED_EMPTY = updateCompletedEmptyState;

  // With no single status picked from the filter, the list reads better
  // broken into one section per status (workflow order, same as STATUSES)
  // than as one undifferentiated scroll — "Part to be Ordered" all sits
  // together, etc. Picking an actual status from the filter collapses back
  // to a single flat section, since there's nothing left to separate.
  function buildStatusSections(list) {
    const filterableStatuses = STATUSES.filter((s) => !COMPLETED_STATUSES.has(s));
    const order = [...repairStatusOrder, ...filterableStatuses.filter((status) => !repairStatusOrder.includes(status))];
    const sections = order
      .map((status) => {
        const statusList = list.filter((t) => t.status === status);
        return { status, count: statusList.length, groups: partsAlertsFirst(groupTicketsByCheckin(statusList)) };
      })
      .filter((section) => section.count > 0);
    // A group with a "waiting on parts" warning jumps to the top so it can't
    // be missed; otherwise the dragged order stands (sort is stable).
    if (!pinPartsToTop) return sections;
    const hasAlert = (section) => section.groups.some((group) => group.some(showsPartsAlert));
    return sections.sort((a, b) => hasAlert(b) - hasAlert(a));
  }

  // Check-ins with a "waiting on parts" warning first, longest wait first —
  // unless the "Parts to order at top" switch is off.
  function partsAlertsFirst(groups) {
    if (!pinPartsToTop) return groups;
    const wait = (group) => Math.max(-1, ...group.filter(showsPartsAlert).map((t) => daysSince(t.waitingForPartsSince)));
    return groups
      .map((group, i) => ({ group, i, w: wait(group) }))
      .sort((a, b) => (b.w >= 0) - (a.w >= 0) || b.w - a.w || a.i - b.i)
      .map((x) => x.group);
  }

  function statusSectionHeaderEl(status, count, collapsed) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = `repairs-status-section ${STATUS_CLASS[status] || ""}`;
    el.draggable = true;
    el.title = "Drag to rearrange repair groups";
    el.dataset.repairStatus = status;
    el.setAttribute("aria-expanded", collapsed ? "false" : "true");
    el.setAttribute("aria-label", `${status}: ${count} device${count === 1 ? "" : "s"}. ${collapsed ? "Expand" : "Collapse"} group. Drag to reorder.`);
    el.innerHTML = `
      <span class="repairs-status-section-title">
        <span class="repairs-status-drag-handle" aria-hidden="true">⠿</span>
        <svg class="icon repairs-status-chevron${collapsed ? " is-collapsed" : ""}" aria-hidden="true"><use href="#i-chevron-down"></use></svg>
        ${esc(status)}
      </span>
      <span class="repairs-status-section-meta">
        <span class="repairs-status-drag-hint">Drag to reorder</span>
        <span class="repairs-status-section-state">${collapsed ? "Expand" : "Collapse"}</span>
        <span class="repairs-status-section-count">${count}</span>
      </span>`;
    el.addEventListener("click", () => {
      if (collapsedRepairStatuses.has(status)) collapsedRepairStatuses.delete(status);
      else collapsedRepairStatuses.add(status);
      render();
    });
    el.addEventListener("dragstart", (event) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", status);
      el.classList.add("is-dragging");
    });
    el.addEventListener("dragend", () => el.classList.remove("is-dragging"));
    el.addEventListener("dragover", (event) => {
      event.preventDefault();
      const after = event.clientY > el.getBoundingClientRect().top + el.offsetHeight / 2;
      el.classList.toggle("is-drag-before", !after);
      el.classList.toggle("is-drag-after", after);
    });
    el.addEventListener("dragleave", () => el.classList.remove("is-drag-before", "is-drag-after"));
    el.addEventListener("drop", (event) => {
      event.preventDefault();
      const placeAfter = el.classList.contains("is-drag-after");
      el.classList.remove("is-drag-before", "is-drag-after");
      const dragged = event.dataTransfer.getData("text/plain");
      if (!dragged || dragged === status) return;
      const current = buildStatusSections(currentList()).map((section) => section.status);
      const from = current.indexOf(dragged);
      let to = current.indexOf(status);
      if (from < 0 || to < 0) return;
      current.splice(from, 1);
      if (from < to) to -= 1;
      if (placeAfter) to += 1;
      current.splice(to, 0, dragged);
      repairStatusOrder = current;
      try { localStorage.setItem(REPAIR_STATUS_ORDER_KEY, JSON.stringify(current)); } catch {}
      render();
    });
    return el;
  }

  $("repairsToggleAll").addEventListener("click", () => {
    const sections = buildStatusSections(currentList());
    const collapse = sections.some((section) => !collapsedRepairStatuses.has(section.status));
    for (const section of sections) {
      if (collapse) collapsedRepairStatuses.add(section.status);
      else collapsedRepairStatuses.delete(section.status);
    }
    render();
  });

  function render() {
    const list = currentList();
    const sections = statusFilter === "all"
      ? buildStatusSections(list)
      : [{ status: null, groups: partsAlertsFirst(groupTicketsByCheckin(list)) }];
    // One continuous list — every open repair renders, no "View more" paging.
    // A section header only prints once its first card is added.
    $("intakeList").innerHTML = "";
    $("intakeEmpty").hidden = list.length > 0;
    // "Nothing logged yet" would be wrong when a date or filter is hiding repairs.
    const narrowed = !!repairsDateBounds() || statusFilter !== "all" || !!$("intakeSearch").value.trim();
    $("intakeEmptyTitle").textContent = narrowed ? "No repairs match" : "No devices logged yet";
    $("intakeEmptySub").textContent = narrowed
      ? "Try another date, status or search."
      : "Tap “+ Log device” to add the first one.";
    $("intakeError").hidden = true;
    const frag = document.createDocumentFragment();
    const grouped = statusFilter === "all" && sections.length > 0;
    // Lets phone CSS drop each row's status badge when the section header
    // above it already names the status.
    $("intakeList").classList.toggle("is-grouped-by-status", grouped);
    // The phone filter control is icon-only, so it needs its own "a filter
    // is on" cue (the full select text shows it everywhere else).
    $("statusFilterSelect")?.closest(".intake-status-filter-wrap")?.classList.toggle("is-filtered", statusFilter !== "all");
    const allCollapsed = grouped && sections.every((section) => collapsedRepairStatuses.has(section.status));
    if (allCollapsed) {
      for (const section of sections) {
        frag.appendChild(statusSectionHeaderEl(section.status, section.count, true));
      }
    } else {
      for (const section of sections) {
        let headerAdded = false;
        const collapsed = !!(section.status && collapsedRepairStatuses.has(section.status));
        for (const group of section.groups) {
          if (section.status && !headerAdded) {
            frag.appendChild(statusSectionHeaderEl(section.status, section.count, collapsed));
            headerAdded = true;
          }
          if (!collapsed) frag.appendChild(checkinCard(group));
        }
      }
    }
    const filterSelect = $("statusFilterSelect");
    const filterName = statusFilter !== "all" && filterSelect && filterSelect.selectedIndex >= 0
      ? filterSelect.options[filterSelect.selectedIndex].text.replace(/\s*\(\d+\)$/, "").replace(/^⚠\s*/, "")
      : "";
    const dateName = repairsDateLabel();
    $("intakeCount").textContent = list.length
      ? `${list.length} device${list.length === 1 ? "" : "s"}${filterName ? ` · ${filterName}` : ""}${dateName ? ` · ${dateName}` : ""}${repairsDateView.sort === "oldest" ? " · oldest first" : ""}`
      : "";
    const toggleAll = $("repairsToggleAll");
    toggleAll.hidden = !grouped;
    toggleAll.textContent = allCollapsed ? "Expand all" : "Collapse all";
    toggleAll.setAttribute("aria-expanded", allCollapsed ? "false" : "true");
    $("intakeList").appendChild(frag);
    renderCompletedTickets();
    renderWarrantyList();
    schedulePendingCount();
  }

  function issueTagsHtml(issuesStr) {
    const parts = (issuesStr || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return `<span class="issue-chip muted">No issues recorded</span>`;
    return parts.map((p) => `<span class="issue-chip">${esc(p)}</span>`).join("");
  }

  function issueSummaryText(issuesStr) {
    return (issuesStr || "").split(",").map((s) => s.trim()).filter(Boolean).join(", ");
  }

  // Preset issue tags (see ISSUES above) are all short labels; anything
  // longer is free text typed into "Other" — too long to sit as a chip on
  // the card, so the read-only card row hides it behind a "View notes"
  // button instead and surfaces it in the activity log modal.
  const ISSUE_CHIP_MAX_LEN = 30;

  function splitIssueParts(issuesStr) {
    const parts = (issuesStr || "").split(",").map((s) => s.trim()).filter(Boolean);
    return {
      parts,
      short: parts.filter((p) => p.length <= ISSUE_CHIP_MAX_LEN),
      long: parts.filter((p) => p.length > ISSUE_CHIP_MAX_LEN),
    };
  }

  // How many issue chips a repair card shows on desktop before the rest fold
  // into a "+N more" button (which opens them all in a small pop-up). Long
  // free-text issues sit behind View notes. Mobile previews the first issue
  // in recorded order and expands the rest on demand.
  const CARD_ISSUE_LIMIT = 2;

  function ticketRepairChipsHtml(t) {
    const { parts, short, long } = splitIssueParts(t.issues);
    const shown = short.length > CARD_ISSUE_LIMIT + 1 ? short.slice(0, CARD_ISSUE_LIMIT) : short;
    const hiddenCount = short.length - shown.length;
    const chips = shown.map((p) => `<span class="issue-chip">${esc(p)}</span>`).join("") +
      (hiddenCount
        ? `<button type="button" class="issue-chip issue-more-btn" data-more-issues aria-label="Show all ${short.length} issues">+${hiddenCount} more</button>`
        : "");
    const notesBtn = long.length
      ? `<button type="button" class="issue-chip issue-notes-btn" data-view-notes>
          <svg class="icon"><use href="#i-note"></use></svg>View notes
        </button>`
      : "";
    if (!chips && !notesBtn) return `<span class="issue-chip muted">No issues recorded</span>`;
    const [first, ...remaining] = parts;
    const count = remaining.length;
    const issueLabel = `${count} more ${count === 1 ? "issue" : "issues"}`;
    return `<div class="ticket-issues-desktop issue-tags">${chips}${notesBtn}</div>
      <div class="ticket-issues-mobile">
        <div class="ticket-issues-preview">
          <span class="issue-chip">${esc(first)}</span>
          ${count ? `<button type="button" class="ticket-issue-toggle" aria-expanded="false" aria-label="Show ${issueLabel}" data-issue-label="${issueLabel}"><span aria-hidden="true">+${count}</span></button>` : ""}
        </div>
        ${count ? `<div class="ticket-extra-issues issue-tags" hidden>${remaining.map((issue) => `<span class="issue-chip">${esc(issue)}</span>`).join("")}</div>` : ""}
      </div>`;
  }

  // The "+N more" pop-up: every issue on the repair, with a way into its
  // details (to edit them) and its notes.
  function openIssuesPopup(t, returnFocusTo) {
    let modal = $("issuesPopup");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "issuesPopup";
      modal.className = "modal-backdrop";
      modal.hidden = true;
      modal.innerHTML = `
        <div class="modal-panel issues-popup-panel" role="dialog" aria-modal="true" aria-labelledby="issuesPopupTitle">
          <div class="modal-header">
            <div><p class="modal-eyebrow" id="issuesPopupEyebrow"></p><h3 id="issuesPopupTitle">Invoice Notes</h3></div>
            <button type="button" class="modal-close" data-issues-popup-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button>
          </div>
          <div class="modal-body">
            <div class="issue-tags issue-tags-readonly issues-popup-list" id="issuesPopupList"></div>
            <div class="issues-popup-notes" id="issuesPopupNotes" hidden></div>
          </div>
          <div class="modal-footer"><div class="form-actions">
            <button type="button" class="ghost-btn" data-issues-popup-close>Close</button>
            <button type="button" class="primary-btn" id="issuesPopupOpen"><svg class="icon"><use href="#i-pencil"></use></svg><span>Open repair</span></button>
          </div></div>
        </div>`;
      document.body.appendChild(modal);
    }
    const { short, long } = splitIssueParts(t.issues);
    $("issuesPopupEyebrow").textContent = `${t.device || "Device"} · #${t.id}`;
    $("issuesPopupTitle").textContent = `${short.length} issue${short.length === 1 ? "" : "s"}`;
    $("issuesPopupList").innerHTML = short.map((p) => `<span class="issue-chip">${esc(p)}</span>`).join("");
    const notes = $("issuesPopupNotes");
    notes.hidden = !long.length;
    notes.innerHTML = long.length
      ? `<p class="field-label">Details</p>${long.map((p) => `<p>${esc(p)}</p>`).join("")}`
      : "";
    modal.hidden = false;
    modal.querySelector(".modal-close").focus();
    const close = () => {
      modal.hidden = true;
      document.removeEventListener("keydown", onKey, true);
      returnFocusTo?.focus?.();
    };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.addEventListener("keydown", onKey, true);
    modal.onclick = (e) => { if (e.target === modal || e.target.closest("[data-issues-popup-close]")) close(); };
    $("issuesPopupOpen").onclick = () => { close(); openTicketModal(TICKETS.find((x) => x.id === t.id) || t); };
  }

  // Full days elapsed since an ISO timestamp (0 if missing/invalid).
  function daysSince(iso) {
    if (!iso) return 0;
    const then = new Date(iso).getTime();
    if (isNaN(then)) return 0;
    return Math.floor((Date.now() - then) / 86400000);
  }

  function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function repairDueDateLabel(value) {
    if (!value) return "No due date";
    const d = new Date(value + "T12:00:00");
    if (isNaN(d)) return value;
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }

  function isActiveRepair(ticket) {
    return ACTIVE_REPAIR_STATUSES.has(ticket.status);
  }

  function isRepairDueDatePast(ticket) {
    return isActiveRepair(ticket) && !!ticket.repairDueDate && ticket.repairDueDate < todayKey();
  }

  function isRepairCheckEligible(ticket) {
    return !!ticket && REPAIR_CHECK_ALERT_STATUSES.has(ticket.status);
  }

  function repairCheckAlertReason(ticket) {
    if (!isRepairCheckEligible(ticket)) return "";
    if (isRepairDueDatePast(ticket)) return "due";
    return daysSince(ticket.created) > REPAIR_CHECK_ALERT_MIN_DAYS ? "age" : "";
  }

  function repairDuePillHtml(ticket) {
    if (!ticket.repairDueDate) return "";
    const alert = !!repairCheckAlertReason(ticket);
    return `<span class="ticket-due-pill${alert ? " is-alert" : ""}">
      <svg class="icon"><use href="#i-calendar"></use></svg>${esc(repairDueDateLabel(ticket.repairDueDate))}
    </span>`;
  }

  const PARTS_ALERT_DAYS = 3;

  function ticketPhoneLineHtml(t) {
    return t.phone
      ? `<a class="ticket-phone" href="tel:${esc(t.phone)}" aria-label="Call ${esc(t.customerName || "customer")}"><svg class="icon ticket-phone-icon"><use href="#i-phone"></use></svg>${esc(t.phone)}</a>`
      : `<span class="ticket-phone no-phone">No number on file</span>`;
  }

  // Whether this ticket is still waiting on someone to actually place the
  // order. "Part Ordered"/"Part to be Ordered" say it in the status itself;
  // the older "Waiting for Parts" carries it in the partsOrdered flag.
  function needsPartsOrdered(t) {
    if (t.status === "Part Ordered") return false;
    if (t.status === "Part to be Ordered") return true;
    return t.status === "Waiting for Parts" && !t.partsOrdered;
  }

  function showsPartsAlert(t) {
    return needsPartsOrdered(t) && daysSince(t.waitingForPartsSince) >= PARTS_ALERT_DAYS;
  }

  // The "waiting on parts" bar at the bottom of a card (and its red edge) —
  // unless this device hides it (Settings → Devices, assets/device-access.js
  // sets the hide-partsAlert class). Sorting still uses showsPartsAlert.
  function partsNoticeHidden() {
    return document.documentElement.classList.contains("hide-partsAlert");
  }
  function showsPartsNotice(t) {
    return showsPartsAlert(t) && !partsNoticeHidden();
  }
  window.addEventListener("rpc-display-change", () => { if (loadedOnce) render(); });

  // One tap from "this needs a part" to "the part is on its way". On the
  // explicit statuses that means moving the status; on the older flag-based
  // "Waiting for Parts" it means setting the flag.
  function markPartsOrdered(t) {
    if (t.status === "Part to be Ordered") return setStatus(t, "Part Ordered");
    return setPartsOrdered(t, true);
  }

  function togglePartsOrdered(t) {
    if (needsPartsOrdered(t)) return markPartsOrdered(t);
    if (t.status === "Part Ordered") return setStatus(t, "Part to be Ordered");
    return setPartsOrdered(t, false);
  }

  // The red "waiting on parts" strip under a ticket's head, or null when the
  // ticket isn't overdue on parts.
  function partsAlertEl(t) {
    if (!showsPartsNotice(t)) return null;
    const waitingDays = daysSince(t.waitingForPartsSince);
    const alert = document.createElement("div");
    alert.className = "ticket-parts-alert";
    alert.innerHTML = `
      <svg class="icon"><use href="#i-alert"></use></svg>
      <span>Waiting on parts for ${waitingDays} day${waitingDays === 1 ? "" : "s"} — order parts?</span>
      <button type="button" class="ticket-parts-alert-btn">Mark ordered</button>`;
    alert.querySelector(".ticket-parts-alert-btn").onclick = (e) => {
      e.stopPropagation();
      markPartsOrdered(t);
    };
    return alert;
  }

  function repairCheckAlertEl(t) {
    const reason = repairCheckAlertReason(t);
    if (!reason) return null;
    const openDays = daysSince(t.created);
    const alert = document.createElement("div");
    alert.className = "ticket-repair-alert";
    const text = reason === "due"
      ? `Repair due date passed (${repairDueDateLabel(t.repairDueDate)}) — reminder added to check it out.`
      : `Open for ${openDays} day${openDays === 1 ? "" : "s"} — reminder added to check it out.`;
    alert.innerHTML = `
      <svg class="icon"><use href="#i-alert"></use></svg>
      <span>${esc(text)}</span>`;
    return alert;
  }

  // Builds one ticket's clickable head row, with every control wired up.
  // `compact` drops the customer name and phone and leads with the device
  // instead — used for the device rows of a grouped check-in card, where the
  // client's details are shown once in the card header.
  function ticketHead(t, { compact = false } = {}) {
    const statusClass = STATUS_CLASS[t.status] || "st-received";
    const head = document.createElement("div");
    head.className = compact ? "ticket-head ticket-head-compact" : "ticket-head";
    head.tabIndex = 0;
    head.setAttribute("role", "button");
    head.setAttribute("aria-label", `View details for ${t.device || "device"}`);
    head.dataset.ticketId = t.id || "";
    const phoneLine = ticketPhoneLineHtml(t);
    const deviceIcon = deviceTypeIcon(t.device);
    const partsPending = needsPartsOrdered(t);
    const duePill = repairDuePillHtml(t);
    // Skip the pill once status is explicitly "Part Ordered" — the status
    // badge above already says exactly that, so the pill would just repeat
    // it. It still earns its place on "Waiting for Parts" (whose badge text
    // doesn't reveal the ordered flag) and "Part to be Ordered" (where it's
    // the action to advance the status).
    const partsBtnHtml = PARTS_STATUSES.has(t.status) && t.status !== "Part Ordered"
      ? `<button type="button" class="ticket-parts-btn${partsPending ? "" : " is-ordered"}" data-parts-toggle aria-pressed="${partsPending ? "false" : "true"}">
          <svg class="icon"><use href="#${partsPending ? "i-tools" : "i-check"}"></use></svg>${partsPending ? "Mark parts ordered" : "Parts ordered"}
        </button>`
      : "";
    const identityHtml = compact
      ? `<div class="ticket-identity">
        <span class="ticket-num mono">#${esc(t.id || "")}</span>
        <div class="ticket-customer">${esc(t.device || "—")}</div>
        ${warrantyClaimTagHtml(t)}
        ${accessoryTagHtml(t)}
      </div>`
      : `<div class="ticket-identity">
        <span class="ticket-num mono">#${esc(t.id || "")}</span>
        <div class="ticket-customer">${esc(t.customerName || "Unknown customer")}</div>
        <div class="ticket-sub">${esc(t.device || "—")}</div>
        ${warrantyClaimTagHtml(t)}
        ${accessoryTagHtml(t)}
      </div>
      <div class="ticket-phone-row">${phoneLine}</div>`;
    head.innerHTML = `
      <div class="ticket-thumb-col">
        <div class="ticket-device-thumb" title="${esc(t.device || "Device")}">
          <svg class="icon ticket-device-fallback" aria-hidden="true"><use href="#${deviceIcon}"></use></svg>
          <img alt="" />
        </div>
      </div>
      ${identityHtml}
      <div class="ticket-repair">
        <span class="ticket-repair-label">Repair</span>
        <div class="ticket-issue-list">${ticketRepairChipsHtml(t)}</div>
      </div>
      <div class="ticket-status">
        <button type="button" class="status-badge status-badge-btn ${statusClass}" aria-label="Change status (currently ${esc(t.status || "—")})">${esc(t.status || "—")}</button>
        ${partsBtnHtml}
        ${duePill}
        <div class="ticket-action-row">
        <button type="button" class="ticket-tech-btn${t.technician ? " is-assigned" : ""}" aria-label="${esc(t.technician ? `Technician: ${t.technician}. Reassign` : "Assign technician")}">
          <svg class="icon" aria-hidden="true"><use href="#${t.technician ? "i-user" : "i-user-plus"}"></use></svg><span>${esc(t.technician || "Assign technician")}</span>
        </button>
        <button type="button" class="ticket-reminder-btn" aria-label="Add a reminder for ${esc(t.device || "this repair")}" title="Add a reminder for this repair">
          <svg class="icon" aria-hidden="true"><use href="#i-clock"></use></svg><span>Reminder</span>
        </button>
        </div>
      </div>
      <div class="ticket-activity">
        ${activityLogBtnHtml(t, "")}
      </div>`;
    head.querySelectorAll("a.ticket-phone").forEach((phoneEl) => {
      phoneEl.onclick = (e) => e.stopPropagation();
      phoneEl.onkeydown = (e) => e.stopPropagation();
    });
    const statusBtn = head.querySelector(".status-badge-btn");
    if (statusBtn) {
      statusBtn.onclick = (e) => {
        e.stopPropagation();
        openStatusModalForTicket(t);
      };
      statusBtn.onkeydown = (e) => e.stopPropagation();
    }
    const partsBtn = head.querySelector("[data-parts-toggle]");
    if (partsBtn) {
      partsBtn.onclick = (e) => {
        e.stopPropagation();
        togglePartsOrdered(t);
      };
      partsBtn.onkeydown = (e) => e.stopPropagation();
    }
    const reminderBtn = head.querySelector(".ticket-reminder-btn");
    if (reminderBtn) {
      reminderBtn.onclick = (e) => {
        e.stopPropagation();
        openRepairReminder(t);
      };
      reminderBtn.onkeydown = (e) => e.stopPropagation();
    }
    const techBtn = head.querySelector(".ticket-tech-btn");
    if (techBtn) {
      techBtn.onclick = (e) => {
        e.stopPropagation();
        openTechnicianModalForTicket(t);
      };
      techBtn.onkeydown = (e) => e.stopPropagation();
    }
    bindActivityLogBtn(head.querySelector(".activity-log-btn"), t);
    const moreBtn = head.querySelector("[data-more-issues]");
    if (moreBtn) {
      moreBtn.onclick = (e) => {
        e.stopPropagation();
        openIssuesPopup(t, moreBtn);
      };
      moreBtn.onkeydown = (e) => e.stopPropagation();
    }
    const issueToggle = head.querySelector(".ticket-issue-toggle");
    if (issueToggle) {
      const extraIssues = head.querySelector(".ticket-extra-issues");
      issueToggle.onclick = (e) => {
        e.stopPropagation();
        const show = extraIssues.hidden;
        extraIssues.hidden = !show;
        issueToggle.setAttribute("aria-expanded", String(show));
        issueToggle.setAttribute("aria-label", `${show ? "Hide" : "Show"} ${issueToggle.dataset.issueLabel}`);
      };
      issueToggle.onkeydown = (e) => e.stopPropagation();
    }
    const notesBtn = head.querySelector("[data-view-notes]");
    if (notesBtn) {
      notesBtn.onclick = (e) => {
        e.stopPropagation();
        openActivityLogModal(t);
      };
      notesBtn.onkeydown = (e) => e.stopPropagation();
    }
    const thumb = head.querySelector(".ticket-device-thumb");
    const thumbImg = head.querySelector(".ticket-device-thumb img");
    if (thumbImg) {
      fetchDeviceImage(t.device).then((url) => {
        if (!url) return;
        thumbImg.onload = () => thumb.classList.add("has-image");
        thumbImg.onerror = () => thumb.classList.remove("has-image");
        thumbImg.src = url;
      });
    }
    head.onclick = () => openTicketModal(t);
    head.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openTicketModal(t);
      }
    };
    return head;
  }

  function ticketCard(t) {
    const el = document.createElement("div");
    el.className = `ticket ${STATUS_CLASS[t.status] || "st-received"}`;
    if (showsPartsNotice(t)) el.classList.add("has-parts-alert");
    if (repairCheckAlertReason(t)) el.classList.add("has-repair-alert");
    el.appendChild(ticketHead(t));
    const repairAlert = repairCheckAlertEl(t);
    if (repairAlert) el.appendChild(repairAlert);
    const alert = partsAlertEl(t);
    if (alert) el.appendChild(alert);
    return el;
  }

  // Every client card uses the same header-and-device-row pattern. This keeps
  // the customer and phone in one predictable place and makes each repair's
  // device, issues, status, and actions line up identically whether the
  // client logged one device or several.
  function ticketGroupCard(tickets) {
    const first = tickets[0];
    const el = document.createElement("div");
    el.className = "ticket ticket-group";
    const header = document.createElement("div");
    header.className = "ticket-group-head";
    header.innerHTML = `
      <div class="ticket-group-identity">
        <div class="ticket-customer">${esc(first.customerName || "Unknown customer")}</div>
        ${ticketPhoneLineHtml(first)}
      </div>
      <span class="ticket-group-count">${tickets.length} device${tickets.length === 1 ? "" : "s"}</span>
      <button type="button" class="ticket-group-add" aria-label="Add another device for ${esc(first.customerName || "this client")}" title="Add another device"><svg class="icon"><use href="#i-plus"></use></svg></button>`;
    header.querySelectorAll("a.ticket-phone").forEach((phoneEl) => {
      phoneEl.onclick = (e) => e.stopPropagation();
    });
    header.querySelector(".ticket-group-add").onclick = (e) => {
      e.stopPropagation();
      const linked = tickets.find((t) => t.checkinGroup);
      openFormForClient(first, linked ? linked.checkinGroup : first.id);
    };
    el.appendChild(header);

    const rows = document.createElement("div");
    rows.className = "ticket-group-devices";
    for (const t of tickets) {
      const row = document.createElement("div");
      row.className = `ticket-group-item ${STATUS_CLASS[t.status] || "st-received"}`;
      if (showsPartsNotice(t)) row.classList.add("has-parts-alert");
      if (repairCheckAlertReason(t)) row.classList.add("has-repair-alert");
      row.appendChild(ticketHead(t, { compact: true }));
      const repairAlert = repairCheckAlertEl(t);
      if (repairAlert) row.appendChild(repairAlert);
      const alert = partsAlertEl(t);
      if (alert) row.appendChild(alert);
      rows.appendChild(row);
    }
    el.appendChild(rows);
    return el;
  }

  // Devices logged for one client through "Add another device" are saved as
  // separate tickets (one invoice each), so the list re-joins the ones checked
  // in together and shows them on a single card.
  const CHECKIN_GROUP_WINDOW_MS = 15 * 60 * 1000;

  function checkinGroupKey(t) {
    const name = (t.customerName || "").trim().toLowerCase();
    const phone = (t.phone || "").replace(/\D/g, "");
    const email = (t.email || "").trim().toLowerCase();
    return name || phone || email ? `${name}|${phone}|${email}` : "";
  }

  // Returns the list re-grouped in place: each entry is one card's worth of
  // tickets, in the order the tickets already came in. Tickets without a
  // usable client key or timestamp always stand alone. A device added later
  // through a card's "+" carries checkinGroup (the ticket it was added to)
  // and always joins that ticket's card, however much later it was logged.
  function groupTicketsByCheckin(list) {
    const groupOf = new Map();
    const openByKey = new Map();
    for (const t of list) {
      if (t.checkinGroup) continue;
      const key = checkinGroupKey(t);
      const time = t.created ? new Date(t.created).getTime() : NaN;
      const open = key && !isNaN(time) ? openByKey.get(key) : null;
      if (open && Math.abs(time - open.time) <= CHECKIN_GROUP_WINDOW_MS) {
        groupOf.set(t.id, open);
        continue;
      }
      const group = { time, tickets: [] };
      groupOf.set(t.id, group);
      if (key && !isNaN(time)) openByKey.set(key, group);
    }
    const groups = [];
    for (const t of list) {
      let group = groupOf.get(t.checkinGroup || t.id);
      if (!group) {
        // The ticket it was added to isn't in this list (another status
        // section, or deleted) — linked devices still share a card.
        group = { time: NaN, tickets: [] };
        groupOf.set(t.checkinGroup, group);
      }
      if (!group.tickets.length) groups.push(group);
      group.tickets.push(t);
    }
    return groups.map((g) => g.tickets);
  }

  function checkinCard(tickets) {
    return ticketGroupCard(tickets);
  }

  async function setPartsOrdered(ticket, ordered) {
    try {
      const res = await api({ action: "update", id: ticket.id, partsOrdered: ordered });
      if (!res.ok) throw new Error(res.error || "Rejected");
      mergeTicket(res.ticket);
      render();
    } catch (e) {
      toast("Couldn't update parts status: " + e.message);
    }
  }

  // ---- Device images --------------------------------------------------------
  // The catalog and image files are bundled with this app. Intake therefore
  // never sends the logged model name to an image API at runtime. Models that
  // have not yet been added to the catalog keep the neutral local placeholder.
  const DEVICE_IMAGE_CATALOG_URL = "assets/device-images/catalog.json";
  let deviceImageCatalogPromise = null;

  function deviceTypeIcon(device) {
    const text = String(device || "").toLowerCase();
    if (/\b(ipad|tablet|tab)\b/.test(text)) return "i-tablet";
    if (/\b(watch|iwatch|galaxy watch|apple watch)\b/.test(text)) return "i-watch";
    if (/\b(macbook|laptop|notebook|chromebook|surface|thinkpad)\b/.test(text)) return "i-laptop";
    if (/\b(playstation|xbox|nintendo|switch|console|controller|gamepad)\b/.test(text)) return "i-gamepad";
    if (/\b(airpods|earbuds|earphones|headphones|beats|buds)\b/.test(text)) return "i-earbuds";
    if (/\b(iphone|phone|galaxy|pixel|tecno|techno|redmi|xiaomi|huawei|honor|oppo|vivo|oneplus|motorola|moto|samsung)\b/.test(text)) return "i-smartphone";
    return "i-device";
  }

  function deviceImageKey(device) {
    return String(device || "").trim().toLowerCase().replace(/\s+/g, " ");
  }

  async function fetchDeviceImage(device) {
    const key = deviceImageKey(device);
    if (!key) return null;
    if (!deviceImageCatalogPromise) {
      deviceImageCatalogPromise = fetch(DEVICE_IMAGE_CATALOG_URL)
        .then((res) => (res.ok ? res.json() : {}))
        .catch(() => ({}));
    }
    const catalog = await deviceImageCatalogPromise;
    const item = catalog[key];
    return item && item.file ? "assets/device-images/" + item.file : null;
  }

  // ---- Device autosuggest (from price list) --------------------------------
  function setupDeviceCombobox({ comboboxId, inputId, dropdownId, toggleId, onSelect }) {
    const combobox = $(comboboxId);
    const input = $(inputId);
    const dropdown = $(dropdownId);
    const toggle = $(toggleId);
    if (!combobox || !input || !dropdown) return;

    function deviceOptions(showAll) {
      const names = window.RPC_MODEL_NAMES || [];
      const query = showAll ? "" : input.value.trim();
      if (!query) return names;
      // Matches by intent, not the exact text — see assets/device-search.js.
      if (window.RPC_DEVICE_SEARCH) return window.RPC_DEVICE_SEARCH.search(names, query);
      return names.filter((name) => name.toLowerCase().includes(query.toLowerCase()));
    }

    function render(showAll) {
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
      render(showAll);
      dropdown.hidden = false;
      input.setAttribute("aria-expanded", "true");
      combobox.classList.add("open");
    }

    function close() {
      dropdown.hidden = true;
      input.setAttribute("aria-expanded", "false");
      combobox.classList.remove("open");
    }

    function choose(name) {
      input.value = name;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      close();
      input.focus();
      if (onSelect) onSelect(name);
    }

    input.addEventListener("focus", () => open(true));
    input.addEventListener("click", () => open(true));
    input.addEventListener("input", () => { open(false); if (onSelect) onSelect(input.value.trim()); });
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
      if (e.key === "ArrowDown") {
        e.preventDefault();
        (options[i + 1] || options[0])?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        (options[i - 1] || options[options.length - 1])?.focus();
      } else if (e.key === "Escape") {
        close();
        input.focus();
      }
    });
    toggle?.addEventListener("click", () => {
      if (dropdown.hidden) open(true);
      else close();
      input.focus();
    });
    document.addEventListener("click", (e) => {
      if (combobox.contains(e.target)) return;
      close();
    });
  }

  setupDeviceCombobox({ comboboxId: "fDeviceCombobox", inputId: "fDevice", dropdownId: "fDeviceDropdown", toggleId: "openFDeviceDropdown" });

  // ---- Customer name autosuggest --------------------------------------
  // Typing a name that matches a previous check-in offers it from the
  // shared customer directory (lib/customers.js); picking one fills phone
  // and email so a returning customer's details never need retyping.
  function setupCustomerNameCombobox() {
    const combobox = $("fNameCombobox");
    const input = $("fName");
    const dropdown = $("fNameDropdown");
    if (!combobox || !input || !dropdown) return;

    function matches() {
      const q = input.value.trim().toLowerCase();
      if (!q) return [];
      return CUSTOMERS.filter((c) =>
        [c.name, c.phone].some((v) => String(v || "").toLowerCase().includes(q))
      ).slice(0, 8);
    }

    function render() {
      const list = matches();
      if (!list.length) { close(); return; }
      dropdown.innerHTML = list.map((c) => `
        <button type="button" class="device-option" role="option" data-customer-id="${esc(c.id)}">
          ${esc(c.name || "Unknown customer")} <span class="rem-notes">${esc(c.phone || "")}</span>
        </button>
      `).join("");
      dropdown.hidden = false;
      input.setAttribute("aria-expanded", "true");
      combobox.classList.add("open");
    }

    function close() {
      dropdown.hidden = true;
      input.setAttribute("aria-expanded", "false");
      combobox.classList.remove("open");
    }

    function choose(customer) {
      input.value = customer.name || "";
      if (customer.phone) $("fPhone").value = customer.phone;
      if (customer.email) $("fEmail").value = customer.email;
      close();
    }

    input.addEventListener("input", render);
    input.addEventListener("focus", render);
    dropdown.addEventListener("mousedown", (e) => {
      const btn = e.target.closest("[data-customer-id]");
      if (!btn) return;
      e.preventDefault();
      const customer = CUSTOMERS.find((c) => c.id === btn.dataset.customerId);
      if (customer) choose(customer);
    });
    document.addEventListener("click", (e) => {
      if (!combobox.contains(e.target)) close();
    });
  }
  setupCustomerNameCombobox();

  // ---- Helpers -------------------------------------------------------------
  // The original Apps Script API returned `client` and `issue`. The current
  // API returns `customerName` and `issues`. Normalize both versions at the
  // boundary so existing tickets keep their caller details on the dashboard.
  function normalizeTicket(ticket) {
    return Object.assign({}, ticket, {
      customerName: ticket.customerName || ticket.client || "",
      email: ticket.email || "",
      issues: ticket.issues || ticket.issue || "",
      repairCost: ticket.repairCost ?? ticket.cost ?? "",
      amountPaid: ticket.amountPaid ?? ticket.paid ?? "",
      technician: ticket.technician || "",
      repairDueDate: ticket.repairDueDate || "",
      accessories: ticket.accessories || "",
      inventoryItemKey: ticket.inventoryItemKey || "",
      inventoryItemLabel: ticket.inventoryItemLabel || "",
      inventorySection: ticket.inventorySection || "",
      inventoryQuantityDelta: ticket.inventoryQuantityDelta || 0,
      refunded: Number(ticket.refunded) || 0,
    });
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );
  }
  function fmtDate(v) {
    if (!v) return "—";
    const d = new Date(v);
    if (isNaN(d)) return String(v);
    return d.toLocaleDateString([], { month: "short", day: "numeric" }) +
      ", " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
})();

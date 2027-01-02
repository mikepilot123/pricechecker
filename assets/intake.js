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
  // desktop, an in-page drop-down on mobile.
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

  // The mobile drop-down lists the sidebar's sections and follows them: which
  // one is open, and which are hidden on this device. Hidden ones are left out
  // altogether, as some phone pickers show hidden <option>s anyway.
  const accountSelect = $("accountPanelSelect");
  const accountButtons = [...document.querySelectorAll(".appt-subnav-btn[data-account-panel]")];
  function syncAccountSelect() {
    const shown = accountButtons.filter((btn) => !btn.hidden);
    accountSelect.replaceChildren(...shown.map((btn) => new Option(btn.textContent.trim(), btn.dataset.accountPanel)));
    accountSelect.value = shown.find((btn) => btn.classList.contains("active"))?.dataset.accountPanel || "";
  }
  accountButtons.forEach((btn) => new MutationObserver(syncAccountSelect)
    .observe(btn, { attributes: true, attributeFilter: ["class", "hidden"] }));
  syncAccountSelect();
  accountSelect.addEventListener("change", () => setAccountPanel(accountSelect.value));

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
    // What was paid is a list of dated payments, so it's changed there.
    if (pencilBtn?.dataset.editField === "amountPaid") { recordTicketPayment(); return; }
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

  // ---- Repair photos, videos and PDFs: viewer, uploads, Log Device files (assets/intake-media.js) ----
  let activeTicketMedia = [];
  let pendingFormMedia = []; // [{ file, url, type }]
  const {
    bindTicketMediaControls, closeMediaViewer, isMediaViewerOpen, loadTicketMedia,
    renderPendingFormMedia, resetPendingFormMedia, uploadMediaQueueForTicket,
  } = window.RPC_INTAKE_PARTS.media({
    $, MEDIA_ALLOWED_TYPES, MEDIA_DIRECT_MAX_BYTES, MEDIA_MAX_BYTES, MEDIA_PDF_MAX_BYTES,
    MEDIA_UPLOAD_URL, api, esc, getCfg, mediaKind, mediaKindLabel, pdfTileHtml, toast,
    viewableMedia,
    get activeTicketMedia() { return activeTicketMedia; }, set activeTicketMedia(v) { activeTicketMedia = v; },
    get currentModalTicket() { return currentModalTicket; }, set currentModalTicket(v) { currentModalTicket = v; },
    get pendingFormMedia() { return pendingFormMedia; }, set pendingFormMedia(v) { pendingFormMedia = v; },
  });

  // ---- Invoices tab, and repairs made from or suggested for an invoice (assets/intake-invoices.js) ----
  const {
    FINAL_TICKET_STATUSES, balanceDue, balanceTone, createCheckinInvoice, formatMoney,
    invoiceDeliveryMessage, invoicePaymentFromTickets, mergedInvoiceMessage, openInvoiceForTicket,
    refreshCheckinInvoiceField, renderSuccessInvoice, roundMoney, syncLinkedInvoiceFromRepair,
    whatsAppNotifyUrl,
  } = window.RPC_INTAKE_PARTS.invoices({
    $, INVOICE_URL, NO_FIX_COLLECTED, api, closeTicketModal, esc, findPriceModel, getCfg,
    isConfigured, loadCustomers, loadTickets, mergeTicket, normalizeModelName, priceNumber,
    priceSuggestionFor, render, renderStatusChips, toast,
    get CUSTOMERS() { return CUSTOMERS; }, set CUSTOMERS(v) { CUSTOMERS = v; },
    get TICKETS() { return TICKETS; }, set TICKETS(v) { TICKETS = v; },
    get customersLoadStarted() { return customersLoadStarted; }, set customersLoadStarted(v) { customersLoadStarted = v; },
    get editingId() { return editingId; }, set editingId(v) { editingId = v; },
    get formDevices() { return formDevices; }, set formDevices(v) { formDevices = v; },
    get loadedOnce() { return loadedOnce; }, set loadedOnce(v) { loadedOnce = v; },
  });

  // ---- Log Device: accessories, several devices, payment step (assets/intake-checkin.js) ----
  let formPaymentMethod = "";
  const {
    accessoryItemLabel, accessoryItems, accessoryOtherMissing, accessoryPickerHtml,
    accessoryTagHtml, applyLogDevicePrefill, bindAccessoryTag, buildIssuesString, closeForm,
    confirmAccessoriesReturned, customerFieldsError, deviceColorError, formAccessoriesError,
    formAmountCollected, formInventoryItemKey, handleAccessoryClick, hasAccessoriesToReturn,
    joinIssues, noteAccessoriesReturned, openForm, openFormForClient, parseIssuesString,
    pendingDeviceIsBlank, readAccessoryPicker, renderAddedDevices, renderPaymentCards, setFormStep,
    sizeAccessoryDetails,
  } = window.RPC_INTAKE_PARTS.checkin({
    $, ACCESSORIES, INVENTORY_PICKER_ENABLED, ISSUES, NO_ACCESSORIES, api, currentPriceSuggestion,
    ensureCustomersLoaded, esc, focusUnlessTouch, formatMoney, isConfigured, issueSummaryText,
    loadInventoryForForm, newRequestId, populateStatusSelect, refreshCheckinInvoiceField,
    refreshPriceSuggestion, renderPendingFormMedia, resetPendingFormMedia, roundMoney, toast,
    updateInventoryOptions, updateIssueSummary,
    get TICKETS() { return TICKETS; }, set TICKETS(v) { TICKETS = v; },
    get addToCheckinGroup() { return addToCheckinGroup; }, set addToCheckinGroup(v) { addToCheckinGroup = v; },
    get autoInventoryKey() { return autoInventoryKey; }, set autoInventoryKey(v) { autoInventoryKey = v; },
    get autoRepairCost() { return autoRepairCost; }, set autoRepairCost(v) { autoRepairCost = v; },
    get currentDeviceRequestId() { return currentDeviceRequestId; }, set currentDeviceRequestId(v) { currentDeviceRequestId = v; },
    get editingDeviceColor() { return editingDeviceColor; }, set editingDeviceColor(v) { editingDeviceColor = v; },
    get editingId() { return editingId; }, set editingId(v) { editingId = v; },
    get formDevices() { return formDevices; }, set formDevices(v) { formDevices = v; },
    get formPaymentMethod() { return formPaymentMethod; }, set formPaymentMethod(v) { formPaymentMethod = v; },
    get formStep() { return formStep; }, set formStep(v) { formStep = v; },
    get inventoryChosenByStaff() { return inventoryChosenByStaff; }, set inventoryChosenByStaff(v) { inventoryChosenByStaff = v; },
    get maxStepReached() { return maxStepReached; }, set maxStepReached(v) { maxStepReached = v; },
    get pendingFormMedia() { return pendingFormMedia; }, set pendingFormMedia(v) { pendingFormMedia = v; },
    get pendingLogDevice() { return pendingLogDevice; }, set pendingLogDevice(v) { pendingLogDevice = v; },
    get priceChoices() { return priceChoices; }, set priceChoices(v) { priceChoices = v; },
    get quickLogMode() { return quickLogMode; }, set quickLogMode(v) { quickLogMode = v; },
    get selectedIssues() { return selectedIssues; }, set selectedIssues(v) { selectedIssues = v; },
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

  // ---- Pickup balance, recording payments, refunds, reminders from a repair (assets/intake-money.js) ----
  const {
    accountDepositPlace, confirmPickupPayment, logTicketRefund, openRepairReminder,
    paymentActionsHtml, recordTicketPayment, refreshAccountTab, refundButtonHtml,
    reportAccountDeposits, ticketBalance,
  } = window.RPC_INTAKE_PARTS.money({
    $, FINAL_TICKET_STATUSES, NO_FIX_COLLECTED, PARTS_STATUSES, api, esc, formatMoney,
    mergeTicket, normalizeTicket, openTicketModal, refreshBalanceDueRow,
    render, renderDetailRowStatic, renderStatusChips, roundMoney, syncLinkedInvoiceFromRepair,
    toast,
    get TECHNICIANS() { return TECHNICIANS; }, set TECHNICIANS(v) { TECHNICIANS = v; },
    get TICKETS() { return TICKETS; }, set TICKETS(v) { TICKETS = v; },
    get currentModalTicket() { return currentModalTicket; }, set currentModalTicket(v) { currentModalTicket = v; },
    get settleInvoiceForTicket() { return settleInvoiceForTicket; },
  });

  // ---- Pending expenses and supplier cost (assets/intake-expenses.js) ----
  const {
    loadSupplierCost, schedulePendingCount, supplierSectionHtml,
  } = window.RPC_INTAKE_PARTS.expenses({
    $, api, esc, formatMoney, issueSummaryText, loadInventoryForForm, matchingInventoryItems,
    mergeTicket, navigateTo, refreshInventoryAfterStockChange, syncLinkedInvoiceFromRepair, toast,
    get INVENTORY_ITEMS() { return INVENTORY_ITEMS; }, set INVENTORY_ITEMS(v) { INVENTORY_ITEMS = v; },
    get TICKETS() { return TICKETS; }, set TICKETS(v) { TICKETS = v; },
    get currentModalTicket() { return currentModalTicket; }, set currentModalTicket(v) { currentModalTicket = v; },
  });

  // ---- Devices Under Warranty and the Ready for collection notice (assets/intake-collection.js) ----
  const {
    deleteTicket, offerReadyNotice, openStatusModalForTicket, renderWarrantyList,
    settleInvoiceForTicket, warrantyClaimTagHtml,
  } = window.RPC_INTAKE_PARTS.collection({
    $, HANDOVER_STATUSES, NO_FIX_COLLECTED, NO_FIX_TO_COLLECT, STATUSES, STATUS_CLASS,
    accountDepositPlace, api, collapsedRepairStatuses, confirmAccessoriesReturned,
    confirmPickupPayment, esc, fmtDate, formatMoney, hasAccessoriesToReturn,
    invoicePaymentFromTickets, issueSummaryText, loadTickets, mergeTicket, navigateTo,
    normalizeTicket, openTicketModal, publishTickets, refreshAccountTab,
    refreshInventoryAfterStockChange, render, renderStatusChips, repairsDateBounds,
    repairsDateView, reportAccountDeposits, roundMoney, saveRepairsDateView, setRepairsPanel,
    setStatus, syncRepairsDateControls, ticketBalance, toast,
    get TICKETS() { return TICKETS; }, set TICKETS(v) { TICKETS = v; },
    get loadedOnce() { return loadedOnce; }, set loadedOnce(v) { loadedOnce = v; },
    get statusFilter() { return statusFilter; }, set statusFilter(v) { statusFilter = v; },
    get statusModalTicket() { return statusModalTicket; }, set statusModalTicket(v) { statusModalTicket = v; },
  });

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
    bindAccessoryTag(head);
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

// Admin Mode, model switch and Sorin settings
// Part of assets/orin.js, which runs it where this code used to sit: load this file first.
// `app` is what it needs from there; names read as app.x can change or are set up later.
(window.RPC_ORIN_PARTS ||= {}).settings = (app) => {
  "use strict";
  const {
    $, ORIN_URL, closeReplyMenu, esc, loadConversations, modelName, ownerPin, playClip, post,
    refreshStatus, renderEmpty, renderThinkControl, setNotesPanel, setOwnerPin, setReplyQuote,
    stopSpeaking, unlockSpeech,
  } = app;

  // ---- Admin Mode & settings -------------------------------------------------------
  async function openModelSwitch(trigger) {
    if (!trigger || trigger.hidden || trigger.disabled || !ownerPin() || $("orinModelDialog")) return;
    trigger.disabled = true;
    try {
      const { settings, openaiChoices } = await post({ action: "getSettings" });
      if (!ownerPin() || $("orinModelDialog")) return;
      const dialog = document.createElement("dialog");
      dialog.id = "orinModelDialog";
      dialog.className = "orin-model-dialog";
      dialog.setAttribute("aria-labelledby", "orinModelDialogTitle");
      const models = (tier) => openaiChoices.map((m) => `<option value="${esc(m.id)}" ${settings.openaiModels[tier] === m.id ? "selected" : ""}>${esc(m.label)} · US$${m.input.toFixed(2)} in / US$${m.output.toFixed(2)} out per million tokens</option>`).join("");
      dialog.innerHTML = `<form>
        <h3 id="orinModelDialogTitle">Switch model</h3>
        <p class="orin-fine">Changes apply to Sorin for the whole shop.</p>
        <label>AI service<select name="provider" class="text-input" autofocus>
          ${[["gemini", "Google Gemini (free tier)"], ["anthropic", "Anthropic Claude (paid)"], ["openai", "OpenAI GPT (paid)"], ["openrouter", "OpenRouter (DeepSeek, Gemini, Qwen, GPT)"]].map(([id, label]) => `<option value="${id}" ${settings.provider === id ? "selected" : ""}>${label}</option>`).join("")}
        </select></label>
        <div class="orin-model-tiers" data-model-tiers>
          <label>Fast model<select name="fast" class="text-input">${models("fast")}</select></label>
          <label>Advanced model<select name="advanced" class="text-input">${models("advanced")}</select></label>
        </div>
        <div class="orin-model-tiers" data-or-tiers hidden>
          <label>Fast model id<input name="orFast" class="text-input" autocomplete="off" spellcheck="false" placeholder="e.g. deepseek/deepseek-chat" value="${esc((settings.openrouterModels || {}).fast || "")}" /></label>
          <label>Advanced model id<input name="orAdvanced" class="text-input" autocomplete="off" spellcheck="false" placeholder="e.g. google/gemini-2.5-flash" value="${esc((settings.openrouterModels || {}).advanced || "")}" /></label>
          <p class="orin-fine">Model ids from OpenRouter. The full list with prices is in Sorin settings → AI &amp; budget.</p>
        </div>
        <p class="orin-error" role="alert" hidden></p>
        <div class="form-actions"><button type="button" class="ghost-btn" data-model-cancel>Cancel</button><button type="submit" class="primary-btn">Save</button></div>
      </form>`;
      const form = dialog.querySelector("form");
      const { provider, fast, advanced, orFast, orAdvanced } = form.elements;
      const showTiers = () => {
        form.querySelector("[data-model-tiers]").hidden = provider.value !== "openai";
        form.querySelector("[data-or-tiers]").hidden = provider.value !== "openrouter";
      };
      provider.onchange = showTiers;
      showTiers();
      const cancel = dialog.querySelector("[data-model-cancel]");
      cancel.onclick = () => dialog.close();
      dialog.addEventListener("cancel", (event) => { if (cancel.disabled) event.preventDefault(); });
      dialog.addEventListener("close", () => { dialog.remove(); const opener = $(trigger.id); if (opener && !opener.hidden) opener.focus(); });
      form.onsubmit = async (event) => {
        event.preventDefault();
        const button = form.querySelector('[type="submit"]');
        if (button.disabled) return;
        cancel.disabled = button.disabled = true;
        const error = form.querySelector('[role="alert"]');
        error.hidden = true;
        try {
          await post({ action: "saveSettings", settings: { provider: provider.value, ...(provider.value === "openai" ? { openaiModels: { fast: fast.value, advanced: advanced.value } } : {}), ...(provider.value === "openrouter" ? { openrouterModels: { fast: orFast.value.trim(), advanced: orAdvanced.value.trim() } } : {}) } });
          dialog.close();
          window.dispatchEvent(new Event("rpc-orin-model-change"));
          if ($("orinBanner")) await refreshStatus();
          window.RPC_TOAST?.("Sorin model settings updated.", { tone: "success" });
        } catch (err) { error.textContent = err.message; error.hidden = false; }
        finally { cancel.disabled = button.disabled = false; }
      };
      document.body.appendChild(dialog);
      dialog.showModal();
    } catch (err) { window.RPC_TOAST?.(err.message); }
    finally { trigger.disabled = false; }
  }

  // Asks for the owner PIN; true once Admin Mode is on.
  async function unlockOwner() {
    if (app.status && !app.status.ownerPinSet) { await createOwnerPin(); return app.status?.role === "owner"; }
    const pin = prompt("Owner PIN — unlocks Admin Mode on this device for 12 hours:");
    if (!pin) return false;
    setOwnerPin(pin.trim());
    await refreshStatus();
    window.dispatchEvent(new Event("rpc-owner-mode-change"));
    if (app.status?.role !== "owner") { window.RPC_TOAST?.("Wrong owner PIN."); return false; }
    renderThinkControl();
    loadConversations();
    return true;
  }

  async function toggleOwner() {
    if (app.status?.role === "owner") {
      setOwnerPin("");
      setReplyQuote("");
      closeReplyMenu();
      renderThinkControl();
      window.dispatchEvent(new Event("rpc-owner-mode-change"));
      await refreshStatus();
      // What the owner was told stays with Admin Mode: staff start afresh.
      app.conversationId = "";
      renderEmpty();
      loadConversations();
      return;
    }
    if (app.status && !app.status.ownerPinSet) { await createOwnerPin(); return; }
    const pin = prompt("Owner PIN — unlocks financial analysis on this device for 12 hours:");
    if (!pin) return;
    setOwnerPin(pin.trim());
    await refreshStatus();
    window.dispatchEvent(new Event("rpc-owner-mode-change"));
    if (app.status?.role !== "owner") window.RPC_TOAST?.("Wrong owner PIN.");
    else {
      // The conversation on screen carries on in Admin Mode (the server lets
      // the owner continue this device's staff conversations).
      if (!$("orinThread").querySelector(".orin-msg")) renderEmpty();
      loadConversations();
    }
  }

  // First time: nobody has an owner PIN yet, so Sorin's Admin Mode (and device
  // permissions) are off. Creating one turns both on.
  async function createOwnerPin() {
    if (!confirm("Create an owner PIN?\n\nIt unlocks Admin Mode in Sorin and Settings → Devices. Creating it also turns device permissions on, so other devices only see what you allow.")) return;
    const pin = (prompt("Choose an owner PIN (at least 4 characters — different from the team PIN):") || "").trim();
    if (!pin) return;
    if ((prompt("Type the new owner PIN again to confirm:") || "").trim() !== pin) { window.RPC_TOAST?.("The two PINs didn't match."); return; }
    try {
      await post({ action: "setOwnerPin", newOwnerPin: pin });
      setOwnerPin(pin);
      await refreshStatus();
      window.dispatchEvent(new Event("rpc-owner-mode-change"));
      window.RPC_TOAST?.("Owner PIN created — Admin Mode is on.", { tone: "success" });
      renderEmpty();
    } catch (err) { window.RPC_TOAST?.(err.message || "Couldn't create the owner PIN."); }
  }

  // Sorin settings are split into tabs; the last one opened is reopened.
  const SETTINGS_TABS = [["usage", "Usage"], ["ai", "AI & budget"], ["voice", "Voice"], ["display", "Display"], ["shortcuts", "Shortcuts"], ["suppliers", "Suppliers"], ["permissions", "What Sorin can change"], ["reports", "Scheduled reports"], ["security", "Owner PIN"]];
  let settingsTab = "usage";
  const supplierRow = (x) => `<div class="orin-sup-row">
      <input class="text-input" data-sup-name maxlength="60" placeholder="Name, e.g. MobileSentrix" aria-label="Supplier name" value="${esc(x.name || "")}" />
      <input class="text-input" data-sup-sender maxlength="120" placeholder="mobilesentrix.com or orders@supplier.com" aria-label="Supplier email or domain" value="${esc(x.sender || "")}" autocapitalize="off" spellcheck="false" />
      <button type="button" class="ghost-btn orin-sup-remove" data-sup-remove aria-label="Remove supplier">×</button>
    </div>`;
  const quickReplyRow = (x) => `<div class="orin-qr-row">
      <input class="text-input" data-qr-name maxlength="40" placeholder="Shortcut name, e.g. thanks" aria-label="Shortcut name" value="${esc(x.name || "")}" />
      <textarea class="text-input" data-qr-text rows="2" maxlength="2000" placeholder="The text it puts in the chat box" aria-label="Shortcut text">${esc(x.text || "")}</textarea>
      <button type="button" class="ghost-btn orin-sup-remove" data-qr-remove aria-label="Remove shortcut">×</button>
    </div>`;
  const readQuickReplies = () => [...document.querySelectorAll("#orinQrList .orin-qr-row")]
    .map((r) => ({ name: r.querySelector("[data-qr-name]").value.trim(), text: r.querySelector("[data-qr-text]").value.trim() }))
    .filter((x) => x.name || x.text);
  const readSuppliers = () => [...document.querySelectorAll("#orinSupList .orin-sup-row")]
    .map((r) => ({ name: r.querySelector("[data-sup-name]").value.trim(), sender: r.querySelector("[data-sup-sender]").value.trim() }))
    .filter((x) => x.sender);

  // ---- OpenRouter models (Sorin settings → AI & budget) ----------------------------------
  // OpenRouter's public model list, loaded live in the browser so the choices are always
  // current: Gemini, DeepSeek, Qwen and GPT models that can use tools (Sorin needs tools)
  // models with their prices. Any other model can be typed as an id.
  let openRouterCatalog = null;
  const OR_PER_MILLION = (v) => Math.round(Number(v || 0) * 1e6 * 1000) / 1000;
  async function loadOpenRouterModels(s) {
    const selects = ["fast", "advanced"].map((t) => $("orinSetOr_" + t)).filter(Boolean);
    if (!selects.length) return;
    try {
      if (!openRouterCatalog) {
        const res = await fetch("https://openrouter.ai/api/v1/models");
        if (!res.ok) throw new Error("HTTP " + res.status);
        const list = (await res.json()).data || [];
        const tools = (m) => Array.isArray(m.supported_parameters) && m.supported_parameters.includes("tools");
        // Four makers to choose from, cheapest first. "batch" versions are for slow bulk jobs, so they're left out.
        const family = (re, max, keepBatch) => list.filter((m) => re.test(m.id) && !String(m.id).endsWith(":free") && !new RegExp(keepBatch ? "image|audio|search|deep-research|codex" : "batch|image|audio|search|deep-research|codex", "i").test(`${m.id} ${m.name}`)
            && tools(m) && Number(m.pricing?.prompt) > 0)
          .sort((a, b) => Number(a.pricing.prompt) - Number(b.pricing.prompt)).slice(0, max);
        const gemini = family(/^google\/gemini/, 10);
        const deepseek = family(/^deepseek\//, 12, true);
        const qwen = family(/^qwen\//, 10);
        const gpt = family(/^openai\/gpt-/, 10);
        openRouterCatalog = { gemini, deepseek, qwen, gpt, byId: new Map(list.map((m) => [m.id, m])) };
      }
      const { gemini, deepseek, qwen, gpt } = openRouterCatalog;
      const saved = s.openrouterModels || {};
      for (const sel of selects) {
        const tier = sel.dataset.orTier;
        // Suggested picks: a cheap model for everyday questions, the cheapest Gemini for Think harder.
        const pick = saved[tier] || (tier === "fast" ? deepseek[0]?.id || gemini[0]?.id : gemini[0]?.id) || "";
        const opt = (m, label) => `<option value="${esc(m.id)}" ${m.id === pick ? "selected" : ""}>${esc(label)}</option>`;
        const paid = (m) => opt(m, `${m.name || m.id} — US$${OR_PER_MILLION(m.pricing.prompt)} in / US$${OR_PER_MILLION(m.pricing.completion)} out per million tokens`);
        sel.innerHTML = `<option value="">Choose a model…</option>`
          + (gemini.length ? `<optgroup label="Google Gemini">${gemini.map(paid).join("")}</optgroup>` : "")
          + (deepseek.length ? `<optgroup label="DeepSeek">${deepseek.map(paid).join("")}</optgroup>` : "")
          + (qwen.length ? `<optgroup label="Qwen">${qwen.map(paid).join("")}</optgroup>` : "")
          + (gpt.length ? `<optgroup label="OpenAI GPT">${gpt.map(paid).join("")}</optgroup>` : "")
          + (pick && ![...gemini, ...deepseek, ...qwen, ...gpt].some((m) => m.id === pick) ?`<optgroup label="Typed model"><option value="${esc(pick)}" selected>${esc(pick)}</option></optgroup>` : "");
        const box = $("orinSetOrId_" + tier);
        if (box && !box.value) box.value = pick;
        sel.onchange = () => { if (box) box.value = sel.value; };
      }
    } catch (err) {
      for (const sel of selects) sel.innerHTML = `<option value="">Couldn't load OpenRouter's list — type a model id below</option>`;
    }
  }
  // What Save sends for OpenRouter: the model per tier, and its price from the list
  // (used only to hold budget before a call; the real cost is counted after).
  function openRouterChoice() {
    if (!$("orinOrModels")) return {};
    const models = {};
    const pricing = {};
    for (const tier of ["fast", "advanced"]) {
      const id = ($("orinSetOrId_" + tier)?.value || "").trim();
      models[tier] = id;
      const m = openRouterCatalog?.byId.get(id);
      if (m?.pricing) pricing[id] = { input: OR_PER_MILLION(m.pricing.prompt), output: OR_PER_MILLION(m.pricing.completion) };
    }
    return { openrouterModels: models, ...(Object.keys(pricing).length ? { openrouterPricing: pricing } : {}) };
  }

  // The line under "AI service" for the chosen service.
  function providerNote(provider) {
    if (provider === "gemini") return "Free: no charge, but a limited number of questions per minute and per day. On Gemini's free tier Google may use what's sent to improve its products, so Sorin never sends phone numbers or emails.";
    if (provider === "openrouter") return "One OpenRouter key reaches many models. Free ones cost nothing but are rate-limited; paid ones are counted against the monthly budget below at the cost OpenRouter reports. Sorin never sends phone numbers or emails.";
    return "Paid per use, counted against the monthly budget below.";
  }

  async function openSettings() {
    let data;
    try {
      const [s, u, g] = await Promise.all([post({ action: "getSettings" }), post({ action: "usage" }), post({ action: "gmailStatus" }).catch(() => ({ gmail: null }))]);
      data = { ...s, ...u, gmail: g.gmail };
    } catch (err) { window.RPC_TOAST?.("Couldn't load Sorin settings: " + err.message); return; }
    const s = data.settings;
    const b = data.budget;
    const models = data.models || (s.provider === "gemini" ? s.geminiModels : { fast: [s.models.fast], advanced: [s.models.advanced] });
    const pctUsed = Math.min(100, Math.round(b.fraction * 100));
    const rows = (list) => list.length ? list.map((g) => `<tr><td>${esc(modelName(g.key))}</td><td>${g.requests}</td><td>US$${g.costUsd.toFixed(3)}</td></tr>`).join("") : `<tr><td colspan="3">No requests yet this month.</td></tr>`;
    let modal = $("orinSettingsModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "orinSettingsModal";
      modal.className = "modal-backdrop";
      document.body.appendChild(modal);
      modal.addEventListener("click", (e) => { if (e.target === modal || e.target.closest("[data-orin-close]")) modal.hidden = true; });
    }
    const catalog = data.permissionCatalog || [];
    const levels = [["everyone", "Everyone"], ["owner", "Owner only"], ["off", "Off"]];
    const groups = new Map();
    for (const permission of catalog) {
      if (!groups.has(permission.group)) groups.set(permission.group, []);
      groups.get(permission.group).push(permission);
    }
    const permissionRow = (permission) => {
      const { key, label, hint, parent, ownerOnly } = permission;
      const level = s.permissions?.[key] ?? permission.default;
      const id = "orinPerm_" + esc(key);
      const control = ownerOnly
        ? `<label class="reclaim-toggle"><input type="checkbox" id="${id}" ${level === "owner" ? "checked" : ""} /><span><strong>${esc(label)}</strong><small>${esc(hint)} Owner only.</small></span></label>`
        : `<div class="orin-perm-row"><label for="${id}"><strong>${esc(label)}</strong><small>${esc(hint)}</small></label>
          <span class="select-wrap"><select class="text-input select-input" id="${id}">${levels.map(([value, title]) => `<option value="${value}" ${value === level ? "selected" : ""}>${title}</option>`).join("")}</select></span></div>`;
      const row = parent ? `<div class="orin-perms-sub" id="${id}_row">${control}</div>` : control;
      const words = [permission.group, label, hint, ownerOnly ? "owner only" : ""].join(" ").toLowerCase();
      return `<div class="orin-perm-item" data-perm-text="${esc(words)}">${row}</div>`;
    };
    modal.innerHTML = `
      <div class="modal-panel orin-settings-panel" role="dialog" aria-modal="true" aria-labelledby="orinSettingsTitle">
        <div class="modal-header"><div><p class="modal-eyebrow">Sorin</p><h3 id="orinSettingsTitle">Settings &amp; usage</h3></div>
          <button type="button" class="modal-close" data-orin-close aria-label="Close"><svg class="icon"><use href="#i-xmark"></use></svg></button></div>
        <div class="orin-tabs" role="tablist" aria-label="Sorin settings sections">
          ${SETTINGS_TABS.map(([key, label]) => `<button type="button" class="orin-tab" role="tab" data-orin-tab-btn="${key}" aria-selected="${key === settingsTab}">${label}</button>`).join("")}
        </div>
        <div class="modal-body orin-settings-body">
          <section data-orin-tab="usage">
            <p class="field-label">This month (${esc(b.period)})</p>
            <div class="orin-budget-bar" role="progressbar" aria-valuenow="${pctUsed}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pctUsed}%" class="${b.level !== "ok" ? "is-" + esc(b.level) : ""}"></span></div>
            <p class="orin-budget-line"><strong>US$${b.usedUsd.toFixed(2)}</strong> of US$${b.limitUsd.toFixed(2)} used · US$${b.remainingUsd.toFixed(2)} left · resets ${esc(b.resetsOn)}</p>
            <p class="orin-budget-line">Average US$${b.averageDailyUsd.toFixed(3)}/day → about <strong>US$${b.projectedMonthUsd.toFixed(2)}</strong> this month${b.projectedToExceed ? ` — on course to run out${b.projectedExhaustionDate ? " around " + esc(b.projectedExhaustionDate) : ""}` : ""}.</p>
            <table class="orin-table orin-usage-table"><thead><tr><th>Model</th><th>Requests</th><th>Cost</th></tr></thead><tbody>${rows(data.usage.byModel)}</tbody></table>
            ${data.usage.cacheHitRate != null ? `<p class="orin-budget-line">Reused from the AI's prompt cache this month: <strong>${data.usage.cacheHitRate}%</strong> of the text sent — billed at a fraction of the normal rate.</p>` : ""}
            ${s.provider === "openai" && data.openAiBudget ? `<p class="orin-budget-line">OpenAI across all months: <strong>US$${data.openAiBudget.usedUsd.toFixed(2)}</strong> of US$${data.openAiBudget.limitUsd.toFixed(2)} used or reserved.</p>` : ""}
            <p class="orin-fine">${s.provider === "gemini"
              ? "On Gemini's free tier every request is US$0 — the budget only matters if you switch to a paid key or to a paid provider."
              : "Sorin estimates costs from the provider’s reported token usage. Check the provider dashboard for the billed amount."}</p>
          </section>
          <section class="orin-settings-form" data-orin-tab="ai">
            <label class="reclaim-toggle"><input type="checkbox" id="orinSetEnabled" ${s.enabled ? "checked" : ""} /><span><strong>Sorin is on</strong><small>Switch off to stop all AI requests at once. Nothing else in the app changes.</small></span></label>
            <label class="field-label" for="orinSetProvider">AI service</label>
            <div class="select-wrap"><select id="orinSetProvider" class="text-input select-input">
              <option value="gemini" ${s.provider === "gemini" ? "selected" : ""}>Google Gemini — free tier (uses GEMINI_API_KEY)</option>
              <option value="anthropic" ${s.provider === "anthropic" ? "selected" : ""}>Anthropic Claude — paid (uses ANTHROPIC_API_KEY)</option>
              <option value="openai" ${s.provider === "openai" ? "selected" : ""}>OpenAI — GPT models, paid (uses OPENAI_API_KEY)</option>
              <option value="openrouter" ${s.provider === "openrouter" ? "selected" : ""}>OpenRouter — free or paid models from many makers (uses OPENROUTER_API_KEY)</option>
            </select></div>
            <p class="orin-fine" id="orinProviderNote">${providerNote(s.provider)}</p>
            <div class="orin-openai-models" id="orinOpenAiModels" ${s.provider === "openai" ? "" : "hidden"}>
              ${["fast", "advanced"].map((tier) => `<label class="field-label" for="orinSetOpenAi_${tier}">OpenAI model for ${tier === "fast" ? "Fast" : "Advanced"}</label>
              <div class="select-wrap"><select id="orinSetOpenAi_${tier}" class="text-input select-input">
                ${(data.openaiChoices || []).map((m) => `<option value="${esc(m.id)}" ${(s.openaiModels || {})[tier] === m.id ? "selected" : ""}>${esc(m.label)} — US$${m.input.toFixed(2)} in / US$${m.output.toFixed(2)} out per million tokens</option>`).join("")}
              </select></div>`).join("")}
              <p class="orin-fine">GPT-6 Luna is OpenAI's most affordable GPT-6 model. Sorin switches to Gemini when the next OpenAI call would exceed its cumulative US$20 limit (all OpenAI models together). This limit does not reset monthly.</p>
            </div>
            <!-- OpenRouter: pick a model per tier from OpenRouter's live list, or type any model id. -->
            <div class="orin-openai-models orin-or-models" id="orinOrModels" ${s.provider === "openrouter" ? "" : "hidden"}>
              ${["fast", "advanced"].map((tier) => `<label class="field-label" for="orinSetOr_${tier}">OpenRouter model for ${tier === "fast" ? "Fast (everyday questions)" : "Advanced (Think harder)"}</label>
              <div class="select-wrap"><select id="orinSetOr_${tier}" class="text-input select-input" data-or-tier="${tier}"><option value="">Loading OpenRouter's models…</option></select></div>
              <input id="orinSetOrId_${tier}" class="text-input orin-or-id" data-or-tier="${tier}" autocomplete="off" spellcheck="false" placeholder="or type a model id, e.g. google/gemini-2.5-flash" value="${esc((s.openrouterModels || {})[tier] || "")}" aria-label="OpenRouter model id for ${tier}" />`).join("")}
              <p class="orin-fine" id="orinOrNote">Free models (marked Free) cost nothing but are rate-limited and slower at busy times. Paid models are charged by OpenRouter and counted against the monthly budget below, at the cost OpenRouter reports for each answer.</p>
            </div>
            <label class="field-label" for="orinSetBudget">Monthly AI budget (US$)</label>
            <input id="orinSetBudget" class="text-input" type="number" min="0" max="20" step="0.01" value="${s.monthlyBudgetUsd}" />
            <p class="orin-fine">Models: ${esc(models.fast.map(modelName).join(" → "))} (Fast) · ${esc(models.advanced.map(modelName).join(" → "))} (Advanced). ${data.connected ? "Connected." : `Not connected — ${esc(data.keyName)} isn't set on the server.`}${data.environmentDisabled ? " Switched off on the server (ORIN_DISABLED)." : ""}</p>
          </section>
          <section class="orin-settings-form" data-orin-tab="voice">
            <label class="field-label" for="orinSetVoiceEngine">Spoken voice</label>
            <div class="select-wrap"><select id="orinSetVoiceEngine" class="text-input select-input">
              <option value="gemini" ${s.voice.engine === "gemini" ? "selected" : ""}>Gemini voice — natural, free tier</option>
              <option value="device" ${s.voice.engine === "device" ? "selected" : ""}>This device's own voice</option>
            </select></div>
            <div class="orin-voice-pick" id="orinVoicePick" ${s.voice.engine === "gemini" ? "" : "hidden"}>
              <div class="select-wrap"><select id="orinSetVoice" class="text-input select-input" aria-label="Gemini voice">
                ${(data.voices || []).map((v) => `<option value="${esc(v.name)}" ${s.voice.name === v.name ? "selected" : ""}>${esc(v.name)} — ${esc(v.style)}</option>`).join("")}
              </select></div>
              <button type="button" class="ghost-btn" id="orinVoiceSample"><svg class="icon"><use href="#i-speaker"></use></svg>Play sample</button>
            </div>
            <label class="reclaim-toggle"><input type="checkbox" id="orinSetHold" ${localStorage.getItem("rpc_hold_dictate") === "0" ? "" : "checked"} /><span><strong>Hold ${/Mac|iPhone|iPad/i.test(navigator.platform || "") ? "⌘" : "Ctrl"} to dictate (this device)</strong><small>Click the Sorin chat box, hold the key while speaking, then release it to insert your words. Saved on this device straight away.</small></span></label>
            <label class="reclaim-toggle"><input type="checkbox" id="orinSetLive" ${s.voice.realtime ? "checked" : ""} /><span><strong>Real-time voice (Gemini Live)</strong><small>Voice mode talks with Gemini's live voice model: answers start almost instantly and you can interrupt by talking. Off uses standard turn-by-turn voice. OpenAI always uses standard voice, so spoken questions follow the selected AI service.</small></span></label>
            <p class="orin-fine" id="orinVoiceNote">${data.geminiVoiceReady
              ? "Gemini voices are free on the free tier but limited per minute and per day. When the limit is reached, Sorin reads with the device's voice until it resets."
              : "The Gemini voice needs GEMINI_API_KEY on the server — until then Sorin uses the device's voice."}</p>
          </section>
          <section class="orin-settings-form" data-orin-tab="display">
            <label class="reclaim-toggle"><input type="checkbox" id="orinSetNotes" ${app.notesPanel === "removed" ? "" : "checked"} /><span><strong>Notes (this device)</strong><small>Your private notes beside the chat. Turn off to remove the panel and its button; what you've written is kept on this device.</small></span></label>
          </section>
          <section class="orin-settings-form orin-qr-settings" data-orin-tab="shortcuts" aria-labelledby="orinQrTitle">
            <h4 id="orinQrTitle">Saved shortcuts</h4>
            <p class="orin-fine">Like WhatsApp quick replies: type <kbd>/</kbd> in the Sorin chat box and start typing a shortcut's name (or press <kbd>/</kbd> anywhere you aren't typing, or tap <strong>Shortcuts</strong> under the chat box), pick one, and its text goes in where you're typing. If nothing matches, the list closes and "/" stays as typed. Everyone using Sorin can use them; only the owner can change them here.</p>
            <div class="orin-qr-list" id="orinQrList">
              ${(s.quickReplies || []).map(quickReplyRow).join("")}
            </div>
            <p class="orin-fine" id="orinQrEmpty" ${(s.quickReplies || []).length ? "hidden" : ""}>No shortcuts yet.</p>
            <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinQrAdd">+ Add shortcut</button></div>
            <p class="orin-fine">Saved with the Save button below. Up to 50.</p>
          </section>
            <section class="orin-settings-form orin-supplier" data-orin-tab="suppliers" aria-labelledby="orinSupplierTitle">
              <h4 id="orinSupplierTitle">Supplier emails</h4>
              <p class="orin-fine">Link your Gmail (read-only) and Sorin spots order emails from your suppliers, converts the total to TTD and checks whether the expense is recorded. It suggests the expense — nothing is saved until you confirm. Admin Mode only.</p>
              ${!data.gmail ? `<p class="orin-fine">Gmail status isn't available on this device.</p>`
                : !data.gmail.configured ? `<p class="orin-fine"><strong>One-time setup:</strong> paste the Client ID and Client secret from the Google sign-in app you created (Google Cloud → Credentials → OAuth client). Its redirect address must be <code>${esc(ORIN_URL)}</code>. The secret is stored encrypted and never shown again.</p>
                    <label class="field-label" for="orinGoogleId">Google Client ID</label>
                    <input id="orinGoogleId" class="text-input" type="text" autocomplete="off" spellcheck="false" placeholder="1234567890-abc….apps.googleusercontent.com" />
                    <label class="field-label" for="orinGoogleSecret">Google Client secret</label>
                    <input id="orinGoogleSecret" class="text-input" type="password" autocomplete="off" spellcheck="false" />
                    <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinGoogleSave">Save Google details</button></div>`
                : data.gmail.connected ? `<p class="orin-fine">✓ Connected to <strong>${esc(data.gmail.email || "Gmail")}</strong> (read-only).</p>
                    <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinSupplierScan">Check now</button> <button type="button" class="ghost-btn" id="orinGmailOff">Disconnect Gmail</button></div>`
                : `<div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinGmailConnect">Connect Gmail</button></div>`}
              ${data.gmail?.source === "app" ? `<p class="orin-fine">Google sign-in details saved (Client ID ${esc(data.gmail.clientId.slice(0, 12))}…). <button type="button" class="ghost-btn" id="orinGoogleClear">Remove them</button></p>` : ""}
              <p class="orin-fine" id="orinSupplierMsg" role="status" hidden></p>
              <label class="reclaim-toggle"><input type="checkbox" id="orinSupEnabled" ${s.supplierMail?.enabled ? "checked" : ""} /><span><strong>Look for supplier orders</strong><small>Checks when you open Admin Mode (at most every 10 minutes) and once a day.</small></span></label>
              <p class="field-label" id="orinSupListLabel">Suppliers</p>
              <p class="orin-fine">The name is how the supplier shows on expenses and suggestions (e.g. MobileSentrix). Their mail can be a whole domain (mobilesentrix.com) or one address (orders@supplier.com).</p>
              <div class="orin-sup-list" id="orinSupList" aria-labelledby="orinSupListLabel">
                ${(s.supplierMail?.suppliers || []).map(supplierRow).join("")}
              </div>
              <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinSupAdd">+ Add supplier</button></div>
              <label class="field-label" for="orinSupDays">Look back (days)</label>
              <input id="orinSupDays" class="text-input" type="number" min="1" max="60" step="1" value="${esc(s.supplierMail?.lookbackDays ?? 30)}" />
              <label class="field-label" for="orinSupRate">US$ → TT$ rate</label>
              <input id="orinSupRate" class="text-input" type="number" min="0.01" max="1000" step="0.01" value="${esc(s.supplierMail?.rate ?? 7)}" />
              <p class="orin-fine">Saved with the Save button below. Gemini (free tier) reads each supplier email with phone numbers and email addresses removed.</p>
            </section>
            <section class="orin-settings-form orin-perms" data-orin-tab="permissions" aria-labelledby="orinPermsTitle">
              <h4 id="orinPermsTitle">What Sorin can change</h4>
              <p class="orin-fine">Sorin applies allowed routine edits when asked. Financial changes require an owner to save the draft.</p>
              <div class="orin-perm-search"><svg class="icon" aria-hidden="true"><use href="#i-search"></use></svg>
                <input type="search" id="orinPermSearch" class="text-input" placeholder="Search, e.g. prices, stock, invoice" aria-label="Search what Sorin can change" autocomplete="off" /></div>
              ${[...groups].map(([group, permissions]) => `<div class="orin-perm-groupbox" data-perm-group="${esc(group.toLowerCase())}"><p class="orin-perms-group">${esc(group)}</p>${permissions.map(permissionRow).join("")}</div>`).join("")}
              <p class="orin-fine" id="orinPermNone" hidden>Nothing matches. Try another word, like price, stock, repair or invoice.</p>
            </section>
          <section class="orin-settings-form orin-reports" data-orin-tab="reports" aria-labelledby="orinReportsTitle">
            <h4 id="orinReportsTitle">Scheduled reports</h4>
            <p class="orin-fine">Emails Sorin sends you on a schedule, around 6am, from the shop's email account (Settings → Email). Built straight from your records — no AI, so they're free and can't invent anything.</p>
            <div id="orinReportsList"><p class="orin-fine">Loading…</p></div>
            <div class="orin-report-form">
              <label class="field-label" for="orinReportKind">Report</label>
              <div class="select-wrap"><select id="orinReportKind" class="text-input select-input">
                <option value="briefing">Morning briefing — what needs attention today</option>
                <option value="weekly">Weekly summary — revenue, invoiced, expenses, what's unpaid</option>
              </select></div>
              <label class="field-label" for="orinReportFreq">How often</label>
              <div class="orin-report-when">
                <div class="select-wrap"><select id="orinReportFreq" class="text-input select-input"><option value="daily">Every day</option><option value="weekly">Once a week</option></select></div>
                <div class="select-wrap" id="orinReportDayWrap" hidden><select id="orinReportDay" class="text-input select-input" aria-label="Day of the week">
                  ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((d, i) => `<option value="${i}" ${i === 5 ? "selected" : ""}>${d}</option>`).join("")}
                </select></div>
              </div>
              <label class="field-label" for="orinReportTo">Send to</label>
              <input id="orinReportTo" class="text-input" type="email" multiple autocomplete="email" placeholder="you@example.com" />
              <p class="field-error" id="orinReportError" role="status" hidden></p>
              <div class="orin-supplier-actions"><button type="button" class="ghost-btn" id="orinReportAdd">Add report</button></div>
            </div>
          </section>
          <section class="orin-settings-form orin-pin-section" data-orin-tab="security" aria-labelledby="orinPinTitle">
            <h4 id="orinPinTitle">Owner PIN</h4>
            ${data.ownerPinSource === "server"
              ? `<p class="orin-fine">The owner PIN is set on the server (the OWNER_PIN setting), so it can only be changed there.</p>`
              : `<p class="orin-fine">The PIN that unlocks Admin Mode here and Settings → Devices. Changing it signs Admin Mode out on your other devices until they enter the new one.</p>
                 <label class="field-label" for="orinPinCurrent">Current PIN</label>
                 <input id="orinPinCurrent" class="text-input" type="password" inputmode="numeric" autocomplete="current-password" />
                 <label class="field-label" for="orinPinNew">New PIN <small>(at least 4 characters)</small></label>
                 <input id="orinPinNew" class="text-input" type="password" inputmode="numeric" autocomplete="new-password" />
                 <label class="field-label" for="orinPinConfirm">Confirm new PIN</label>
                 <input id="orinPinConfirm" class="text-input" type="password" inputmode="numeric" autocomplete="new-password" />
                 <p class="field-error" id="orinPinError" hidden></p>
                 <div><button type="button" class="ghost-btn" id="orinPinChange">Change owner PIN</button></div>`}
          </section>
          <p class="field-error" id="orinSettingsError" hidden></p>
        </div>
        <div class="modal-footer"><div class="form-actions">
          <button type="button" class="ghost-btn" data-orin-close>Close</button>
          <button type="button" class="primary-btn" id="orinSettingsSave">Save</button>
        </div></div>
      </div>`;
    modal.hidden = false;
    const supMsg = (text) => { const el = $("orinSupplierMsg"); el.textContent = text; el.hidden = !text; };
    if ($("orinGoogleSave")) $("orinGoogleSave").onclick = async () => {
      try {
        await post({ action: "gmailSaveCredentials", clientId: $("orinGoogleId").value, clientSecret: $("orinGoogleSecret").value });
        modal.hidden = true;
        window.RPC_TOAST?.("Saved. Reopen Sorin settings and tap Connect Gmail.", { tone: "success" });
      } catch (err) { supMsg(err.message); }
    };
    if ($("orinGoogleClear")) $("orinGoogleClear").onclick = async () => {
      if (!confirm("Remove the saved Google sign-in details? Gmail will be disconnected.")) return;
      try { await post({ action: "gmailClearCredentials" }); modal.hidden = true; window.RPC_TOAST?.("Google details removed.", { tone: "info" }); } catch (err) { supMsg(err.message); }
    };
    if ($("orinGmailConnect")) $("orinGmailConnect").onclick = async () => {
      try {
        const { url } = await post({ action: "gmailConnect" });
        window.open(url, "_blank", "noopener");
        supMsg("Approve on the Google page that opened, then reopen Sorin settings to see it connected.");
      } catch (err) { supMsg(err.message); }
    };
    if ($("orinGmailOff")) $("orinGmailOff").onclick = async () => {
      if (!confirm("Disconnect Gmail? Sorin will stop reading supplier emails.")) return;
      try { await post({ action: "gmailDisconnect" }); modal.hidden = true; window.RPC_TOAST?.("Gmail disconnected.", { tone: "info" }); } catch (err) { supMsg(err.message); }
    };
    if ($("orinSupplierScan")) $("orinSupplierScan").onclick = async () => {
      supMsg("Checking…");
      try {
        const r = await post({ action: "supplierScan", force: true });
        supMsg(r.skipped ? (r.message || "Nothing to check: " + r.skipped + ".") : `${r.found} supplier email${r.found === 1 ? "" : "s"} in the last ${s.supplierMail?.lookbackDays || 30} days; read ${r.scanned} new — ${r.newOrders} new order${r.newOrders === 1 ? "" : "s"} found.${(r.emails || []).length ? " " + r.emails.slice(0, 5).map((e) => `“${e.subject}” (${e.date}): ${e.outcome}`).join(" · ") : ""}`);
        if (r.newOrders > 0) app.lastSupplierScan = 0;
      } catch (err) { supMsg(err.message); }
    };
    if ($("orinPinChange")) $("orinPinChange").onclick = async () => {
      const err = $("orinPinError");
      const fail = (message) => { err.textContent = message; err.hidden = false; };
      err.hidden = true;
      const current = $("orinPinCurrent").value.trim();
      const next = $("orinPinNew").value.trim();
      if (!current) return fail("Enter the current owner PIN.");
      if (next.length < 4) return fail("The new owner PIN needs at least 4 characters.");
      if (next !== $("orinPinConfirm").value.trim()) return fail("The two new PINs don't match.");
      const btn = $("orinPinChange");
      btn.disabled = true;
      try {
        await post({ action: "setOwnerPin", currentOwnerPin: current, newOwnerPin: next });
        setOwnerPin(next);
        for (const id of ["orinPinCurrent", "orinPinNew", "orinPinConfirm"]) $(id).value = "";
        window.RPC_TOAST?.("Owner PIN changed.", { tone: "success" });
      } catch (e) { fail(e.message); } finally { btn.disabled = false; }
    };
    const showTab = (key) => {
      settingsTab = key;
      // Inline display too, so a section is hidden even before (or without) the stylesheet's rule.
      modal.querySelectorAll("[data-orin-tab]").forEach((el) => { const off = el.dataset.orinTab !== key; el.hidden = off; el.style.display = off ? "none" : ""; });
      modal.querySelectorAll("[data-orin-tab-btn]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.orinTabBtn === key)));
      modal.querySelector(".orin-settings-body").scrollTop = 0;
    };
    modal.querySelector(".orin-tabs").onclick = (e) => { const b = e.target.closest("[data-orin-tab-btn]"); if (b) showTab(b.dataset.orinTabBtn); };
    showTab(settingsTab);
    $("orinSupAdd").onclick = () => {
      $("orinSupList").insertAdjacentHTML("beforeend", supplierRow({ name: "", sender: "" }));
      $("orinSupList").lastElementChild.querySelector("[data-sup-name]").focus();
    };
    const syncQrEmpty = () => { $("orinQrEmpty").hidden = !!$("orinQrList").children.length; $("orinQrAdd").disabled = $("orinQrList").children.length >= 50; };
    $("orinQrAdd").onclick = () => {
      $("orinQrList").insertAdjacentHTML("beforeend", quickReplyRow({ name: "", text: "" }));
      $("orinQrList").lastElementChild.querySelector("[data-qr-name]").focus();
      syncQrEmpty();
    };
    $("orinQrList").onclick = (e) => { if (e.target.closest("[data-qr-remove]")) { e.target.closest(".orin-qr-row").remove(); syncQrEmpty(); } };
    syncQrEmpty();
    $("orinSupList").onclick = (e) => { if (e.target.closest("[data-sup-remove]")) e.target.closest(".orin-sup-row").remove(); };
    $("orinSetProvider").addEventListener("change", () => {
      $("orinOpenAiModels").hidden = $("orinSetProvider").value !== "openai";
      $("orinOrModels").hidden = $("orinSetProvider").value !== "openrouter";
      $("orinProviderNote").textContent = providerNote($("orinSetProvider").value);
      if ($("orinSetProvider").value === "openrouter") loadOpenRouterModels(s);
    });
    if (s.provider === "openrouter") loadOpenRouterModels(s);
    // ---- Scheduled reports ----
    const reportError = (msg) => { const el = $("orinReportError"); el.textContent = msg || ""; el.hidden = !msg; };
    const drawReports = (out) => {
      const list = $("orinReportsList");
      if (!list) return;
      if (!out.ok) { list.innerHTML = `<p class="field-error">${esc(out.error || "Couldn't load the reports.")}</p>`; return; }
      list.innerHTML = (out.canSend ? "" : `<p class="field-error">No email account is set up to send from yet — add one in Settings → Email first.</p>`)
        + (out.reports.length ? out.reports.map((r) => `<div class="orin-report-row">
            <div><strong>${esc(r.label)}</strong><small>To ${esc(r.to.join(", "))}${r.lastSent ? ` · last sent ${esc(r.lastSent)}` : " · not sent yet"}${r.lastError ? ` · <span class="field-error">last attempt failed: ${esc(r.lastError)}</span>` : ""}</small></div>
            <div class="orin-report-actions"><button type="button" class="ghost-btn" data-report-send="${esc(r.id)}">Send now</button><button type="button" class="ghost-btn" data-report-del="${esc(r.id)}">Remove</button></div>
          </div>`).join("") : `<p class="orin-fine">No scheduled reports yet.</p>`);
    };
    const loadReports = async () => { try { drawReports(await post({ action: "listReports" })); } catch (err) { drawReports({ ok: false, error: err.message }); } };
    if (ownerPin()) loadReports(); else $("orinReportsList").innerHTML = `<p class="orin-fine">Tap Admin Mode to set up scheduled reports.</p>`;
    $("orinReportFreq").onchange = (e) => { $("orinReportDayWrap").hidden = e.target.value !== "weekly"; };
    $("orinReportKind").onchange = (e) => { if (e.target.value === "weekly") { $("orinReportFreq").value = "weekly"; $("orinReportDayWrap").hidden = false; } };
    $("orinReportAdd").onclick = async (e) => {
      reportError("");
      e.target.disabled = true;
      try {
        const out = await post({ action: "saveReport", report: { kind: $("orinReportKind").value, frequency: $("orinReportFreq").value, weekday: Number($("orinReportDay").value), to: $("orinReportTo").value } });
        if (!out.ok) throw new Error(out.error);
        $("orinReportTo").value = "";
        drawReports(out);
        window.RPC_TOAST?.("Report scheduled.", { tone: "success" });
      } catch (err) { reportError(err.message); } finally { e.target.disabled = false; }
    };
    $("orinReportsList").onclick = async (e) => {
      const send = e.target.closest("[data-report-send]");
      const del = e.target.closest("[data-report-del]");
      if (!send && !del) return;
      const btn = send || del;
      btn.disabled = true;
      try {
        if (send) {
          const out = await post({ action: "sendReportNow", id: send.dataset.reportSend });
          if (!out.ok) throw new Error(out.error);
          window.RPC_TOAST?.(`Sent to ${out.sent.to.join(", ")}.`, { tone: "success" });
          btn.disabled = false;
        } else {
          const out = await post({ action: "deleteReport", id: del.dataset.reportDel });
          if (!out.ok) throw new Error(out.error);
          drawReports(out);
        }
      } catch (err) { window.RPC_TOAST?.(err.message); btn.disabled = false; }
    };
    $("orinSetHold").onchange = (e) => { try { localStorage.setItem("rpc_hold_dictate", e.target.checked ? "1" : "0"); } catch (_) { /* private mode */ } };
    $("orinSetNotes").onchange = (e) => setNotesPanel(e.target.checked ? "shown" : "removed");
    $("orinSetVoiceEngine").onchange = () => { $("orinVoicePick").hidden = $("orinSetVoiceEngine").value !== "gemini"; };
    $("orinVoiceSample").onclick = async () => {
      const btn = $("orinVoiceSample");
      unlockSpeech();
      stopSpeaking();
      btn.disabled = true;
      const label = btn.innerHTML;
      btn.textContent = "Preparing…";
      try {
        const clip = await post({ action: "speak", voice: $("orinSetVoice").value, text: "Hi, I'm Sorin. Three repairs are waiting for parts, and two are ready for collection." });
        btn.textContent = "Playing…";
        await playClip(clip);
      } catch (err) {
        window.RPC_TOAST?.(err.message || "Couldn't play the sample.");
      } finally {
        btn.disabled = false;
        btn.innerHTML = label;
      }
    };
    const readPermission = (key) => {
      const input = $("orinPerm_" + key);
      return input.type === "checkbox" ? (input.checked ? "owner" : "off") : input.value;
    };
    const syncPermSub = () => {
      for (const { key, parent } of catalog) {
        if (!parent) continue;
        const parentInput = $("orinPerm_" + parent);
        const disabled = parentInput.disabled || readPermission(parent) === "off";
        $("orinPerm_" + key).disabled = disabled;
        $("orinPerm_" + key + "_row").classList.toggle("is-disabled", disabled);
      }
    };
    for (const { key } of catalog) $("orinPerm_" + key).onchange = syncPermSub;
    syncPermSub();
    // Narrow "What Sorin can change" to the edits matching every typed word
    // (a group's name shows its whole group). Only hides rows — every
    // permission is still read and saved.
    $("orinPermSearch").oninput = (e) => {
      const words = e.target.value.toLowerCase().split(/\s+/).filter(Boolean);
      let any = false;
      modal.querySelectorAll("[data-perm-group]").forEach((box) => {
        let shown = 0;
        box.querySelectorAll("[data-perm-text]").forEach((item) => {
          const text = box.dataset.permGroup + " " + item.dataset.permText;
          item.hidden = !words.every((word) => text.includes(word));
          if (!item.hidden) shown++;
        });
        box.hidden = !shown;
        any ||= shown > 0;
      });
      $("orinPermNone").hidden = any;
    };
    const readPermissions = () => Object.fromEntries(catalog.map(({ key }) => [key, readPermission(key)]));
    $("orinSettingsSave").onclick = async () => {
      const budget = Number($("orinSetBudget").value);
      const errEl = $("orinSettingsError");
      const badSupplier = [...$("orinSupList").querySelectorAll(".orin-sup-row")].find((r) => {
        const v = r.querySelector("[data-sup-sender]").value.trim();
        return v && !/^([^\s@<>(),;:"]+@)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(v);
      });
      const qrRows = [...$("orinQrList").querySelectorAll(".orin-qr-row")];
      const qrSeen = new Set();
      const badQr = qrRows.find((r) => {
        const name = r.querySelector("[data-qr-name]").value.trim().replace(/^[/@]+/, "").toLowerCase();
        const text = r.querySelector("[data-qr-text]").value.trim();
        if (!name && !text) return false;
        const bad = !name || !text || qrSeen.has(name);
        qrSeen.add(name);
        return bad;
      });
      if (badQr) {
        showTab("shortcuts");
        const nameEl = badQr.querySelector("[data-qr-name]");
        const missingText = nameEl.value.trim() && !badQr.querySelector("[data-qr-text]").value.trim();
        (missingText ? badQr.querySelector("[data-qr-text]") : nameEl).focus();
        errEl.textContent = missingText ? "Each shortcut needs some text." : nameEl.value.trim() ? "Two shortcuts have the same name — give each its own." : "Each shortcut needs a name.";
        errEl.hidden = false;
        return;
      }
      if (badSupplier) { showTab("suppliers"); badSupplier.querySelector("[data-sup-sender]").focus(); errEl.textContent = "Each supplier needs a domain (mobilesentrix.com) or an email address."; errEl.hidden = false; return; }
      if (!Number.isFinite(budget) || budget < 0 || budget > 20) { errEl.textContent = "Enter a budget between US$0 and US$20."; errEl.hidden = false; return; }
      if (budget > s.monthlyBudgetUsd && !confirm(`Raise the monthly AI budget from US$${s.monthlyBudgetUsd} to US$${budget}?`)) return;
      try {
        await post({ action: "saveSettings", settings: { enabled: $("orinSetEnabled").checked, provider: $("orinSetProvider").value, openaiModels: { fast: $("orinSetOpenAi_fast").value, advanced: $("orinSetOpenAi_advanced").value }, ...openRouterChoice(), monthlyBudgetUsd: budget, quickReplies: readQuickReplies(), supplierMail: { enabled: $("orinSupEnabled").checked, suppliers: readSuppliers(), rate: Number($("orinSupRate").value) || 7, lookbackDays: Number($("orinSupDays").value) || 30 }, permissions: readPermissions(), voice: { engine: $("orinSetVoiceEngine").value, name: $("orinSetVoice").value || s.voice.name, realtime: $("orinSetLive").checked } } });
        modal.hidden = true;
        window.RPC_TOAST?.("Sorin settings saved.", { tone: "success" });
        refreshStatus();
      } catch (err) { errEl.textContent = err.message; errEl.hidden = false; }
    };
  }

  return {
    openModelSwitch, openSettings, toggleOwner, unlockOwner,
  };
};

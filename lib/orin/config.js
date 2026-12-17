// Sorin settings — stored in app_settings under ORIN_SETTINGS_KEY, merged over
// the defaults below so a setting added in a later deploy always has a value.
// Model IDs and prices live here (not in the callers) so the owner can update
// them when Anthropic changes its lineup or rates, without a redeploy.
import { sql } from "../db.js";
import { PERMISSION_CATALOG, levelFrom, may } from "./permissions.js";
export { may } from "./permissions.js";

export const ORIN_SETTINGS_KEY = "orin_settings";
export const BUSINESS_TIMEZONE = "America/Port_of_Spain";

export const PROVIDERS = ["gemini", "anthropic", "openai", "openrouter"];
// An OpenRouter model id, e.g. "google/gemini-2.5-flash" or "meta-llama/llama-3.3-70b-instruct:free".
export const isOpenRouterModel = (id) => typeof id === "string" && /^[a-z0-9][\w.-]*\/[\w.:+-]{1,100}$/i.test(id);

// The OpenAI models the owner can pick for Fast and Advanced (Sorin settings).
// US$ per million tokens, from OpenAI's model pages. reasoning: the
// reasoning_effort sent on Chat Completions — GPT-6 models only accept tools
// there with "none".
export const OPENAI_MODEL_CHOICES = {
  "gpt-5-nano": { label: "GPT-5 nano", input: 0.05, output: 0.40, cacheRead: 0.005, cacheWrite: 0, reasoning: "low" },
  "gpt-5-mini": { label: "GPT-5 mini", input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0, reasoning: "low" },
  "gpt-6-luna": { label: "GPT-6 Luna", input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0, reasoning: "none" },
};
export const OPENAI_MODEL_IDS = Object.keys(OPENAI_MODEL_CHOICES);
// Defaults (and what older settings without openaiModels use).
export const OPENAI_MODELS = { fast: "gpt-5-nano", advanced: "gpt-5-mini" };
export const OPENAI_CAP_USD = 20;
// OpenRouter gets the same cutoff as OpenAI: one US$20 limit across every OpenRouter model.
export const OPENROUTER_CAP_USD = 20;
// The cheapest OpenAI model (input + output rate) — what Sorin falls back to,
// automatically, when the free Gemini plan is busy.
export const OPENAI_CHEAPEST = Object.entries(OPENAI_MODEL_CHOICES)
  .sort(([, a], [, b]) => (a.input + a.output) - (b.input + b.output))[0][0];
const OPENAI_PRICING = Object.fromEntries(Object.entries(OPENAI_MODEL_CHOICES).map(([id, { input, output, cacheRead, cacheWrite }]) => [id, { input, output, cacheRead, cacheWrite }]));
export const openAiReasoning = (model) => OPENAI_MODEL_CHOICES[model]?.reasoning || "low";

export const DEFAULT_ORIN_SETTINGS = {
  enabled: true,
  // Which AI service answers. "gemini" uses the app's existing GEMINI_API_KEY
  // (free tier); "anthropic" uses Claude with ANTHROPIC_API_KEY (paid).
  provider: "gemini",
  // Maximum authorised API spend per calendar month (US$), not a target.
  monthlyBudgetUsd: 20,
  // Claude models (provider "anthropic").
  models: {
    fast: "claude-haiku-5-5",       // everyday intelligence
    advanced: "claude-sonnet-5-5",  // deeper reasoning
  },
  // OpenAI models (provider "openai"), one per tier, from OPENAI_MODEL_CHOICES.
  openaiModels: { ...OPENAI_MODELS },
  // OpenRouter (provider "openrouter"): one model per tier, picked in Sorin settings
  // from OpenRouter's live list (free ones end in ":free"). Prices are what that
  // list showed when picked (US$ per million tokens), used only to hold budget
  // before a call; the actual cost OpenRouter reports is what's counted.
  openrouterModels: { fast: "", advanced: "" },
  openrouterPricing: {},
  // Gemini models (provider "gemini"), tried in order: if one is busy, over its
  // free-tier limit or retired, the next answers. Same family the PDF reader uses.
  geminiModels: {
    fast: ["gemini-3.5-flash-lite", "gemini-3.6-flash"],
    advanced: ["gemini-3.8-flash", "gemini-3.6-flash"],
  },
  // US$ per million tokens. cacheWrite = 5-minute cache writes (1.25× input).
  // Verified against Anthropic's published prices when this was written;
  // a model not listed here is costed at the most expensive listed rate.
  pricing: {
    "claude-haiku-5-5": { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
    "claude-sonnet-5-5": { input: 2.0, output: 10.0, cacheRead: 0.10, cacheWrite: 2.5 },
    // Server-side refusal fallback for Sonnet 5.5 may serve a turn on Sonnet 5.
    "claude-sonnet-5": { input: 2.0, output: 10.0, cacheRead: 0.20, cacheWrite: 2.5 },
    // Gemini free tier: no charge (rate-limited instead). On a paid Gemini key,
    // set the real prices here so the budget tracks spend.
    "gemini-3.5-flash-lite": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    "gemini-3.6-flash": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    "gemini-3.8-flash": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  },
  // How Sorin sounds when it reads answers aloud. "gemini": a Gemini voice
  // (free tier, rate-limited; falls back to the device voice when it can't
  // answer). "device": the phone or computer's own voice.
  voice: {
    engine: "gemini",
    name: "Kore",
    // Gemini speech models, tried in order (renamed/retired ones are skipped).
    models: ["gemini-3.8-flash-tts", "gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts"],
    // Voice mode uses Gemini Live (real-time speech in and out) when on.
    realtime: true,
    liveModels: ["gemini-3.8-live", "gemini-3.1-flash-live-preview"],
  },
  permissions: Object.fromEntries(PERMISSION_CATALOG.map(({ key, default: level }) => [key, level])),
  // Derived from permissions (kept for older code paths).
  allowNotes: true,
  allowExpenses: true,
  defaultMode: "auto",
  // Employees (no owner PIN) may use Advanced? Off by default to protect the budget.
  employeeAdvanced: false,
  // Per-request caps. maxTokens covers thinking + answer for one model call.
  limits: {
    fast: { maxTokens: 4000, maxRounds: 6, effort: "low" },
    advanced: { maxTokens: 8000, maxRounds: 10, effort: "medium" },
  },
  // Supplier order emails (owner only; needs the Gmail link in Sorin settings).
  // Sorin reads mail from these senders, has Gemini pick out orders, converts
  // the total to TTD at `rate` and checks whether an expense exists for it.
  supplierMail: { enabled: true, suppliers: [{ name: "MobileSentrix", sender: "mobilesentrix.com" }], senders: ["mobilesentrix.com"], rate: 7, lookbackDays: 30 },
  // Saved shortcuts (like WhatsApp quick replies): Option+@ (Option+Shift+2) in the Sorin chat box
  // lists them and drops the chosen text in. The owner sets them; everyone uses them.
  quickReplies: [],
  // Devices (ids) where Sorin is switched off.
  disabledDevices: [],
  // Conversations older than this are deleted.
  retentionDays: 180,
};

const clampNumber = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

const NOTE_PERMISSIONS = PERMISSION_CATALOG.filter((permission) => permission.group === "Notes").map(({ key }) => key);
// The legacy expense switch never controlled bank transactions.
const EXPENSE_PERMISSIONS = PERMISSION_CATALOG.filter((permission) => permission.group === "Expenses & money" && permission.key !== "bankTransaction").map(({ key }) => key);

function permissionFields(raw) {
  const permissions = Object.fromEntries(PERMISSION_CATALOG.map(({ key, default: defaultLevel }) => {
    const legacyOff = (raw.allowNotes === false && NOTE_PERMISSIONS.includes(key)) ||
      (raw.allowExpenses === false && EXPENSE_PERMISSIONS.includes(key));
    let level = levelFrom(key, raw.permissions?.[key], legacyOff ? "off" : defaultLevel);
    // Invoice editing and emailing used to be owner-only by default; once, open
    // them to everyone (the owner asked for staff to have them). A level the
    // owner picks after this is kept.
    if (!raw.invoiceAccessV2 && level === "owner" && (key === "editInvoice" || key === "emailInvoice")) level = "everyone";
    return [key, level];
  }));
  return {
    permissions,
    invoiceAccessV2: true,
    allowNotes: NOTE_PERMISSIONS.some((key) => may(permissions, key, "owner")),
    allowExpenses: may(permissions, "addExpenses", "owner") || may(permissions, "editExpenses", "owner"),
  };
}

// At most 50 shortcuts; each a short name (unique, case-insensitive) and the text it stands for.
export const QUICK_REPLY_LIMITS = { count: 50, name: 40, text: 2000 };
export function normalizeQuickReplies(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const name = String(item?.name ?? "").replace(/\s+/g, " ").trim().replace(/^[/@]+/, "").slice(0, QUICK_REPLY_LIMITS.name);
    const text = String(item?.text ?? "").replace(/\r\n?/g, "\n").trim().slice(0, QUICK_REPLY_LIMITS.text);
    if (!name || !text || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push({ name, text });
    if (out.length >= QUICK_REPLY_LIMITS.count) break;
  }
  return out;
}

export function normalizeOrinSettings(raw) {
  const v = raw && typeof raw === "object" ? raw : {};
  const d = DEFAULT_ORIN_SETTINGS;
  const pricing = { ...d.pricing };
  for (const [model, rate] of Object.entries(v.pricing || {})) {
    if (!/^[a-z0-9.-]{3,60}$/.test(model) || !rate || typeof rate !== "object") continue;
    pricing[model] = {
      input: clampNumber(rate.input, 0, 1000, 0),
      output: clampNumber(rate.output, 0, 1000, 0),
      cacheRead: clampNumber(rate.cacheRead, 0, 1000, 0),
      cacheWrite: clampNumber(rate.cacheWrite, 0, 1000, 0),
    };
  }
  const limit = (key) => ({
    maxTokens: Math.round(clampNumber(v.limits?.[key]?.maxTokens, 500, 32000, d.limits[key].maxTokens)),
    maxRounds: Math.round(clampNumber(v.limits?.[key]?.maxRounds, 1, 20, d.limits[key].maxRounds)),
    effort: ["low", "medium", "high"].includes(v.limits?.[key]?.effort) ? v.limits[key].effort : d.limits[key].effort,
  });
  const modelId = (value, fallback) => (typeof value === "string" && /^[a-z0-9.-]{3,60}$/.test(value) ? value : fallback);
  const modelList = (value, fallback) => {
    const list = (Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [])
      .map((m) => String(m).trim()).filter((m) => /^[a-z0-9.-]{3,60}$/.test(m)).slice(0, 5);
    return list.length ? list : fallback;
  };
  return {
    enabled: v.enabled == null ? d.enabled : !!v.enabled,
    provider: PROVIDERS.includes(v.provider) ? v.provider : d.provider,
    geminiModels: {
      fast: modelList(v.geminiModels?.fast, d.geminiModels.fast),
      advanced: modelList(v.geminiModels?.advanced, d.geminiModels.advanced),
    },
    monthlyBudgetUsd: Math.round(clampNumber(v.monthlyBudgetUsd, 0, d.monthlyBudgetUsd, d.monthlyBudgetUsd) * 100) / 100,
    models: { fast: modelId(v.models?.fast, d.models.fast), advanced: modelId(v.models?.advanced, d.models.advanced) },
    openaiModels: {
      fast: OPENAI_MODEL_IDS.includes(v.openaiModels?.fast) ? v.openaiModels.fast : d.openaiModels.fast,
      advanced: OPENAI_MODEL_IDS.includes(v.openaiModels?.advanced) ? v.openaiModels.advanced : d.openaiModels.advanced,
    },
    pricing: { ...pricing, ...OPENAI_PRICING },
    openrouterModels: {
      fast: isOpenRouterModel(v.openrouterModels?.fast) ? v.openrouterModels.fast : d.openrouterModels.fast,
      advanced: isOpenRouterModel(v.openrouterModels?.advanced) ? v.openrouterModels.advanced : d.openrouterModels.advanced,
    },
    openrouterPricing: Object.fromEntries(Object.entries(v.openrouterPricing && typeof v.openrouterPricing === "object" ? v.openrouterPricing : {})
      .filter(([id, r]) => isOpenRouterModel(id) && r && typeof r === "object")
      .slice(0, 20)
      .map(([id, r]) => [id, { input: clampNumber(r.input, 0, 1000, 15), output: clampNumber(r.output, 0, 1000, 60), cacheRead: clampNumber(r.cacheRead ?? r.input, 0, 1000, 15), cacheWrite: clampNumber(r.cacheWrite ?? r.input, 0, 1000, 15) }])),
    voice: {
      engine: ["gemini", "device"].includes(v.voice?.engine) ? v.voice.engine : d.voice.engine,
      name: typeof v.voice?.name === "string" && /^[A-Za-z]{2,20}$/.test(v.voice.name) ? v.voice.name : d.voice.name,
      models: modelList(v.voice?.models, d.voice.models),
      realtime: v.voice?.realtime == null ? d.voice.realtime : !!v.voice.realtime,
      liveModels: modelList(v.voice?.liveModels, d.voice.liveModels),
    },
    ...permissionFields(v),
    defaultMode: ["auto", "fast", "advanced"].includes(v.defaultMode) ? v.defaultMode : d.defaultMode,
    employeeAdvanced: v.employeeAdvanced == null ? d.employeeAdvanced : !!v.employeeAdvanced,
    limits: { fast: limit("fast"), advanced: limit("advanced") },
    supplierMail: (() => {
      const sm = v.supplierMail || {};
      // Each supplier: a name (as it should read on expenses, e.g. "MobileSentrix")
      // and where its mail comes from — a domain (mobilesentrix.com) or one address.
      const sender = (x) => String(x || "").trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, "$1");
      const okSender = (x) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x) || /^[^\s@<>(),;:"]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x);
      const cleanName = (x) => String(x || "").replace(/[\r\n<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
      let suppliers = Array.isArray(sm.suppliers)
        ? sm.suppliers.map((x) => ({ name: cleanName(x?.name), sender: sender(x?.sender) })).filter((x) => okSender(x.sender))
        : (Array.isArray(sm.senders) ? sm.senders : typeof sm.senders === "string" ? sm.senders.split(/[\s,;]+/) : [])
          .map((x) => ({ name: "", sender: sender(x).replace(/^.*@/, "") })).filter((x) => okSender(x.sender));
      const seen = new Set();
      suppliers = suppliers.filter((x) => !seen.has(x.sender) && seen.add(x.sender)).slice(0, 15);
      if (!suppliers.length && !Array.isArray(sm.suppliers)) suppliers = d.supplierMail.suppliers.map((x) => ({ ...x }));
      return {
        enabled: sm.enabled == null ? d.supplierMail.enabled : !!sm.enabled,
        suppliers,
        senders: suppliers.map((x) => x.sender),
        rate: clampNumber(sm.rate, 0.01, 1000, d.supplierMail.rate),
        lookbackDays: Math.round(clampNumber(sm.lookbackDays, 1, 60, d.supplierMail.lookbackDays)),
      };
    })(),
    quickReplies: normalizeQuickReplies(v.quickReplies),
    disabledDevices: Array.isArray(v.disabledDevices) ? v.disabledDevices.map(String).filter(Boolean).slice(0, 200) : [],
    retentionDays: Math.round(clampNumber(v.retentionDays, 7, 3650, d.retentionDays)),
  };
}

export async function getOrinSettings() {
  const rows = await sql`SELECT value FROM app_settings WHERE key = ${ORIN_SETTINGS_KEY}`;
  return normalizeOrinSettings(rows[0]?.value);
}

/** Owner-only: merges a partial update over the stored settings. */
export async function saveOrinSettings(patch = {}) {
  const current = await getOrinSettings();
  const next = normalizeOrinSettings({
    ...current,
    ...patch,
    models: { ...current.models, ...(patch.models || {}) },
    openaiModels: { ...current.openaiModels, ...(patch.openaiModels || {}) },
    openrouterModels: { ...current.openrouterModels, ...(patch.openrouterModels || {}) },
    openrouterPricing: { ...current.openrouterPricing, ...(patch.openrouterPricing || {}) },
    geminiModels: { ...current.geminiModels, ...(patch.geminiModels || {}) },
    voice: { ...current.voice, ...(patch.voice || {}) },
    supplierMail: { ...current.supplierMail, ...(patch.supplierMail || {}), ...(patch.supplierMail?.suppliers ? { senders: undefined } : {}) },
    // Older callers send allowNotes / allowExpenses; they set every permission of that kind.
    permissions: {
      ...current.permissions,
      ...(patch.allowNotes === undefined ? {} : Object.fromEntries(NOTE_PERMISSIONS.map((k) => [k, !!patch.allowNotes]))),
      ...(patch.allowExpenses === undefined ? {} : Object.fromEntries(EXPENSE_PERMISSIONS.map((k) => [k, !!patch.allowExpenses]))),
      ...(patch.permissions || {}),
    },
    pricing: { ...current.pricing, ...(patch.pricing || {}) },
    limits: {
      fast: { ...current.limits.fast, ...(patch.limits?.fast || {}) },
      advanced: { ...current.limits.advanced, ...(patch.limits?.advanced || {}) },
    },
  });
  await sql`
    INSERT INTO app_settings (key, value, updated_at) VALUES (${ORIN_SETTINGS_KEY}, ${JSON.stringify(next)}::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `;
  return next;
}

/** Emergency switch outside the database (Vercel env var). */
export function orinDisabledByEnvironment() {
  return /^(1|true|yes)$/i.test(String(process.env.ORIN_DISABLED || ""));
}

/** The models a tier tries, in order, for the configured provider. */
export function modelChain(settings, tier) {
  if (settings.provider === "openai") return [(settings.openaiModels || OPENAI_MODELS)[tier]];
  // OpenRouter: the model picked for this tier (Advanced falls back to the Fast one).
  if (settings.provider === "openrouter") return [settings.openrouterModels?.[tier] || settings.openrouterModels?.fast].filter(Boolean);
  return settings.provider === "gemini" ? settings.geminiModels[tier] : [settings.models[tier]];
}

/** US$ per million tokens for a model; unknown models get the most expensive listed rate. */
export function priceFor(settings, model) {
  const known = OPENAI_PRICING[model] || settings.pricing[model] || settings.openrouterPricing?.[model];
  if (known) return known;
  // An OpenRouter model whose price isn't known yet: hold a cautious amount.
  if (isOpenRouterModel(model)) return model.endsWith(":free") ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : { input: 15, output: 60, cacheRead: 15, cacheWrite: 15 };
  const all = Object.values(settings.pricing);
  return {
    input: Math.max(...all.map((r) => r.input)),
    output: Math.max(...all.map((r) => r.output)),
    cacheRead: Math.max(...all.map((r) => r.cacheRead)),
    cacheWrite: Math.max(...all.map((r) => r.cacheWrite)),
  };
}

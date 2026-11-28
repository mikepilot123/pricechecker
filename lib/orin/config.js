// Sorin settings — stored in app_settings under ORIN_SETTINGS_KEY, merged over
// the defaults below so a setting added in a later deploy always has a value.
// Model IDs and prices live here (not in the callers) so the owner can update
// them when Anthropic changes its lineup or rates, without a redeploy.
import { sql } from "../db.js";

export const ORIN_SETTINGS_KEY = "orin_settings";
export const BUSINESS_TIMEZONE = "America/Port_of_Spain";

export const DEFAULT_ORIN_SETTINGS = {
  enabled: true,
  // Maximum authorised API spend per calendar month (US$), not a target.
  monthlyBudgetUsd: 20,
  models: {
    fast: "claude-haiku-5-5",       // everyday intelligence
    advanced: "claude-sonnet-5-5",  // deeper reasoning
  },
  // US$ per million tokens. cacheWrite = 5-minute cache writes (1.25× input).
  // Verified against Anthropic's published prices when this was written;
  // a model not listed here is costed at the most expensive listed rate.
  pricing: {
    "claude-haiku-5-5": { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
    "claude-sonnet-5-5": { input: 2.0, output: 10.0, cacheRead: 0.10, cacheWrite: 2.5 },
    // Server-side refusal fallback for Sonnet 5.5 may serve a turn on Sonnet 5.
    "claude-sonnet-5": { input: 2.0, output: 10.0, cacheRead: 0.20, cacheWrite: 2.5 },
  },
  defaultMode: "auto",
  // Employees (no owner PIN) may use Advanced? Off by default to protect the budget.
  employeeAdvanced: false,
  // Per-request caps. maxTokens covers thinking + answer for one model call.
  limits: {
    fast: { maxTokens: 4000, maxRounds: 6, effort: "low" },
    advanced: { maxTokens: 8000, maxRounds: 10, effort: "medium" },
  },
  // Devices (ids) where Sorin is switched off.
  disabledDevices: [],
  // Conversations older than this are deleted.
  retentionDays: 180,
};

const clampNumber = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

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
  return {
    enabled: v.enabled == null ? d.enabled : !!v.enabled,
    monthlyBudgetUsd: Math.round(clampNumber(v.monthlyBudgetUsd, 0, 1000, d.monthlyBudgetUsd) * 100) / 100,
    models: { fast: modelId(v.models?.fast, d.models.fast), advanced: modelId(v.models?.advanced, d.models.advanced) },
    pricing,
    defaultMode: ["auto", "fast", "advanced"].includes(v.defaultMode) ? v.defaultMode : d.defaultMode,
    employeeAdvanced: v.employeeAdvanced == null ? d.employeeAdvanced : !!v.employeeAdvanced,
    limits: { fast: limit("fast"), advanced: limit("advanced") },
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

/** US$ per million tokens for a model; unknown models get the most expensive listed rate. */
export function priceFor(settings, model) {
  const known = settings.pricing[model];
  if (known) return known;
  const all = Object.values(settings.pricing);
  return {
    input: Math.max(...all.map((r) => r.input)),
    output: Math.max(...all.map((r) => r.output)),
    cacheRead: Math.max(...all.map((r) => r.cacheRead)),
    cacheWrite: Math.max(...all.map((r) => r.cacheWrite)),
  };
}

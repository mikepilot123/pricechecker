import { sql } from "../db.js";
import { MODEL_VERSION } from "./statistics.js";

const SETTINGS_KEY = "predictive_settings";
const RISKS_KEY = "predictive_risks";
const validDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s;
const amount = (v) => (v === "" || v == null || !Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 1e9 ? null : Math.round(Number(v) * 100) / 100);

export function normalizeSettings(value = {}) {
  const raw = value && typeof value === "object" ? value : {};
  const days = Array.isArray(raw.openDays) ? [...new Set(raw.openDays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [];
  return {
    openDays: days.length ? days : [0, 1, 2, 3, 4, 5, 6],
    closedDates: Array.isArray(raw.closedDates) ? [...new Set(raw.closedDates.slice(0, 90).filter(validDate))].sort() : [],
    revenueTarget: amount(raw.revenueTarget),
    profitTarget: amount(raw.profitTarget),
    payrollReserve: amount(raw.payrollReserve),
    otherCommitments: amount(raw.otherCommitments),
    supplierCommitments: amount(raw.supplierCommitments),
    inventoryBudget: amount(raw.inventoryBudget),
  };
}

export async function predictiveSettings() {
  const [row] = await sql`SELECT value FROM app_settings WHERE key = ${SETTINGS_KEY}`;
  return normalizeSettings(row?.value);
}

export async function savePredictiveSettings(input, deviceId) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Forecast settings are required.");
  const settings = normalizeSettings(input);
  await sql.transaction([
    sql`INSERT INTO app_settings (key, value) VALUES (${SETTINGS_KEY}, ${JSON.stringify(settings)}::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    sql`INSERT INTO predictive_audit (device_id, action, details)
      VALUES (${deviceId}, 'settings_updated', ${JSON.stringify({ fields: Object.keys(settings) })}::jsonb)`,
  ]);
  return settings;
}

export function operatingDay(settings, day) {
  return settings.openDays.includes(new Date(day + "T00:00:00Z").getUTCDay()) && !settings.closedDates.includes(day);
}

export async function recordForecast({ basis, period, cutoff, prediction }) {
  if (!prediction.available) return;
  await sql`INSERT INTO predictive_forecasts (basis, period_from, period_to, cutoff, model_version, prediction)
    VALUES (${basis}, ${period.from}::date, ${period.to}::date, ${cutoff}::date, ${MODEL_VERSION}, ${JSON.stringify(prediction)}::jsonb)
    ON CONFLICT DO NOTHING`;
}

export async function dailyRiskSnapshot() {
  const [row] = await sql`SELECT value FROM app_settings WHERE key = ${RISKS_KEY}`;
  return row?.value || null;
}

export async function auditPredictionAction(deviceId, action, details) {
  await sql`INSERT INTO predictive_audit (device_id, action, details) VALUES (${deviceId}, ${action}, ${JSON.stringify(details)}::jsonb)`;
}

export async function saveDailyRisks(snapshot) {
  await sql`INSERT INTO app_settings (key, value) VALUES (${RISKS_KEY}, ${JSON.stringify(snapshot)}::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    WHERE COALESCE(app_settings.value->>'date', '') <= EXCLUDED.value->>'date'`;
}

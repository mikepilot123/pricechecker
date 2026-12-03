import { randomUUID } from "node:crypto";
import { sql } from "../db.js";
import { budgetStatus } from "./budget.js";
import { analyzeIntelligence, businessDate } from "./intelligence-analysis.js";

const DEFAULTS = {
  enabled: true, operations: true, anomalies: true, forecasting: true, inventory: false, suppliers: true,
  briefingDays: [1, 2, 3, 4, 5, 6], staleDays: 3, collectionDays: 3, salesDropPercent: 20,
  monthlySalesTarget: 0, turnaroundTargetDays: 5, marginTargetPercent: 40, weeklyRepairTarget: 10,
  defaultLeadDays: 14, safetyDays: 7, watches: [],
};
const LIMITS = {
  staleDays: [1, 90], collectionDays: [1, 90], salesDropPercent: [5, 100], monthlySalesTarget: [0, 100000000],
  turnaroundTargetDays: [1, 90], marginTargetPercent: [1, 100], weeklyRepairTarget: [1, 1000],
  defaultLeadDays: [1, 180], safetyDays: [0, 60],
};
const SWITCHES = ["enabled", "operations", "anomalies", "forecasting", "inventory", "suppliers"];
export const INTELLIGENCE_SECTIONS = ["dashboard", "targets", "accounting", "partsOrders", "invoiceFigures"];
const settingValid = (value, min, max) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
const validDate = (date) => /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
  && new Date(date + "T00:00Z").toISOString().slice(0, 10) === date;

export function intelligenceAllowed(ctx) {
  return ctx.role === "owner" && !ctx.hidden.some((section) => INTELLIGENCE_SECTIONS.includes(section));
}

function settingsPatch(raw) {
  const patch = {};
  for (const key of SWITCHES) if (typeof raw?.[key] === "boolean") patch[key] = raw[key];
  for (const [key, range] of Object.entries(LIMITS)) if (settingValid(raw?.[key], ...range)) patch[key] = raw[key];
  if (Array.isArray(raw?.briefingDays) && raw.briefingDays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) {
    patch.briefingDays = [...new Set(raw.briefingDays)];
  }
  if (Array.isArray(raw?.watches)) {
    const watches = raw.watches.slice(0, 30).flatMap((watch) => {
      if (!watch || typeof watch.title !== "string" || !watch.title.trim()
        || !["monthlySales", "weeklyPickups"].includes(watch.metric)
        || !["below", "above"].includes(watch.direction)
        || !settingValid(watch.threshold, 0, 100000000)) return [];
      const id = typeof watch.id === "string" && /^[\w-]{1,80}$/.test(watch.id) ? watch.id : randomUUID();
      return [{ id, title: watch.title.trim().slice(0, 120), metric: watch.metric, direction: watch.direction,
        threshold: watch.threshold, until: validDate(watch.until || "") ? watch.until : null,
        enabled: watch.enabled !== false, priority: watch.priority === 1 ? 1 : 2 }];
    });
    patch.watches = [...new Map(watches.map((watch) => [watch.id, watch])).values()];
  }
  return patch;
}

function ownerTransaction(queries) {
  return sql.transaction([
    sql`SELECT set_config('app.orin_intelligence_access', 'authorized', true)`,
    ...queries,
  ]).then((results) => results.slice(1));
}

const readSettings = () => sql`SELECT value FROM orin_intelligence_state WHERE key = 'settings'`;

export async function readIntelligence(orinSettings, filter = "active") {
  const [[settingsRows, snapshotRows, findings, performanceRows], budget] = await Promise.all([
    ownerTransaction([
      readSettings(),
      sql`SELECT value FROM orin_intelligence_state WHERE key = 'snapshot'`,
      sql`SELECT * FROM orin_intelligence_findings
        WHERE CASE ${filter}
          WHEN 'saved' THEN saved
          WHEN 'history' THEN resolved_at IS NOT NULL OR disposition <> ''
          WHEN 'snoozed' THEN snoozed_until > now() AND resolved_at IS NULL
          ELSE resolved_at IS NULL AND disposition = '' AND (snoozed_until IS NULL OR snoozed_until <= now())
        END
        ORDER BY (detail->>'priority')::int, detected_at DESC, key LIMIT 100`,
      sql`SELECT COUNT(*)::int AS generated,
        COUNT(*) FILTER (WHERE feedback = 'useful')::int AS useful,
        COUNT(*) FILTER (WHERE feedback = 'irrelevant')::int AS irrelevant,
        COUNT(*) FILTER (WHERE disposition = 'accepted')::int AS accepted,
        COUNT(*) FILTER (WHERE disposition = 'accepted' AND resolved_at IS NOT NULL)::int AS accepted_resolved,
        COUNT(*) FILTER (WHERE disposition = 'dismissed')::int AS dismissed
        FROM orin_intelligence_findings`,
    ]),
    budgetStatus(orinSettings),
  ]);
  return { settings: { ...DEFAULTS, ...settingsRows[0]?.value }, snapshot: snapshotRows[0]?.value || null,
    findings, performance: performanceRows[0], budget };
}

export async function unreadIntelligenceCount(ctx) {
  if (!intelligenceAllowed(ctx)) return undefined;
  const [[row]] = await ownerTransaction([sql`
    SELECT COUNT(*)::int AS unread FROM orin_intelligence_findings
    WHERE read_at IS NULL AND resolved_at IS NULL AND disposition = ''
      AND (snoozed_until IS NULL OR snoozed_until <= now())
  `]);
  return row.unread;
}

// The chat sees only the numerical forecast, with the same owner/device gates.
export async function readIntelligenceForecast(ctx) {
  if (!intelligenceAllowed(ctx)) throw new Error("Owner access required.");
  const [[row]] = await ownerTransaction([sql`
    SELECT value->'forecast' AS forecast, value->>'generatedAt' AS generated_at
    FROM orin_intelligence_state WHERE key = 'snapshot'
  `]);
  if (!row?.forecast) return { error: "No forecast yet. Open Sorin → Findings and run the analysis." };
  const { history, days, ...forecast } = row.forecast;
  return { ...forecast, generatedAt: row.generated_at, sampleStart: history?.[0]?.day,
    sampleEnd: history?.at(-1)?.day, nextSevenDays: days?.slice(0, 7), model: "Recent weekday averages, with ranges based on observed variance." };
}

export async function saveIntelligenceSettings(raw, deviceId) {
  const patch = settingsPatch(raw);
  const [rows] = await ownerTransaction([
    sql`INSERT INTO orin_intelligence_state (key, value) VALUES ('settings', ${JSON.stringify(patch)}::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = orin_intelligence_state.value || EXCLUDED.value, updated_at = now()
      RETURNING value`,
    sql`INSERT INTO orin_intelligence_decisions (id, subject, action, device_id)
      VALUES (${randomUUID()}::uuid, 'settings', 'update', ${deviceId})`,
  ]);
  return { ...DEFAULTS, ...rows[0].value };
}

export async function actOnFinding(key, action, deviceId) {
  const actions = ["read", "save", "unsave", "dismissed", "addressed", "accepted", "useful", "irrelevant", "snooze", "reopen", "investigate"];
  if (typeof key !== "string" || key.length > 200 || !actions.includes(action)) return null;
  const [rows] = await ownerTransaction([sql`
    WITH changed AS (
      UPDATE orin_intelligence_findings SET
        read_at = COALESCE(read_at, now()),
        saved = CASE ${action} WHEN 'save' THEN true WHEN 'unsave' THEN false ELSE saved END,
        disposition = CASE WHEN ${action} = 'reopen' THEN '' WHEN ${action} IN ('dismissed', 'addressed', 'accepted') THEN ${action} ELSE disposition END,
        feedback = CASE WHEN ${action} IN ('useful', 'irrelevant') THEN ${action} ELSE feedback END,
        snoozed_until = CASE ${action} WHEN 'snooze' THEN now() + interval '1 day' WHEN 'reopen' THEN NULL ELSE snoozed_until END
      WHERE key = ${key} RETURNING key
    )
    INSERT INTO orin_intelligence_decisions (id, subject, action, device_id)
    SELECT ${randomUUID()}::uuid, key, ${action}, ${deviceId} FROM changed RETURNING subject
  `]);
  return rows[0]?.subject || null;
}

export async function runIntelligence({ now = new Date(), manual = false } = {}) {
  const today = businessDate(now);
  const started = now.toISOString();
  const [settingsRows, stored, forecastRows] = await ownerTransaction([
    readSettings(),
    sql`SELECT value FROM orin_intelligence_state WHERE key = 'snapshot'`,
    sql`SELECT value FROM orin_intelligence_state WHERE key LIKE 'forecast:%' ORDER BY key DESC LIMIT 84`,
  ]);
  const settings = { ...DEFAULTS, ...settingsRows[0]?.value };
  if (!settings.enabled) return { skipped: "off" };
  if (!manual && stored[0]?.value.day === today) return { skipped: "already run" };
  if (!manual && !settings.briefingDays.includes(new Date(today + "T00:00Z").getUTCDay())) return { skipped: "outside briefing days" };

  const { snapshot, findings } = await analyzeIntelligence(settings, now, forecastRows.map((row) => row.value));
  const serialized = JSON.stringify(findings.map(({ key, ...detail }) => ({ key, detail })));
  const [_, saved] = await ownerTransaction([
    sql`SELECT pg_advisory_xact_lock(74190062)`,
    sql`INSERT INTO orin_intelligence_state (key, value, updated_at)
      VALUES ('snapshot', ${JSON.stringify(snapshot)}::jsonb, ${started}::timestamptz)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at
      WHERE orin_intelligence_state.updated_at < EXCLUDED.updated_at RETURNING key`,
    sql`INSERT INTO orin_intelligence_findings (key, detail, detected_at, observed_at)
      SELECT key, detail, ${started}::timestamptz, ${started}::timestamptz
      FROM jsonb_to_recordset(${serialized}::jsonb) AS found(key TEXT, detail JSONB)
      WHERE EXISTS (SELECT 1 FROM orin_intelligence_state WHERE key = 'snapshot' AND updated_at = ${started}::timestamptz)
      ON CONFLICT (key) DO UPDATE SET detail = EXCLUDED.detail, observed_at = EXCLUDED.observed_at, resolved_at = NULL,
        disposition = CASE WHEN orin_intelligence_findings.resolved_at IS NOT NULL THEN '' ELSE orin_intelligence_findings.disposition END,
        read_at = CASE WHEN orin_intelligence_findings.resolved_at IS NOT NULL THEN NULL ELSE orin_intelligence_findings.read_at END,
        snoozed_until = CASE WHEN orin_intelligence_findings.resolved_at IS NOT NULL THEN NULL ELSE orin_intelligence_findings.snoozed_until END
      WHERE orin_intelligence_findings.observed_at < EXCLUDED.observed_at`,
    sql`UPDATE orin_intelligence_findings SET resolved_at = ${started}::timestamptz
      WHERE resolved_at IS NULL AND observed_at < ${started}::timestamptz
      AND EXISTS (SELECT 1 FROM orin_intelligence_state WHERE key = 'snapshot' AND updated_at = ${started}::timestamptz)
      AND NOT (detail->>'rule' = ANY(${[
        ...(!settings.operations ? ["overdue", "stalled", "collection", "parts", "balance", "quote", "order", "customer", "demand"] : []),
        ...(!settings.anomalies ? ["sales-decline", "turnaround-rise", "warranty-rise", "expense-match"] : []), ...(!settings.forecasting ? ["target"] : []),
      ]}))`,
    ...(snapshot.forecast?.reliable ? [sql`INSERT INTO orin_intelligence_state (key, value)
      SELECT ${"forecast:" + today}, ${JSON.stringify({ day: today, expected: snapshot.forecast.day.expected })}::jsonb
      WHERE EXISTS (SELECT 1 FROM orin_intelligence_state WHERE key = 'snapshot' AND updated_at = ${started}::timestamptz)
      ON CONFLICT (key) DO NOTHING`] : []),
  ]);
  return saved.length ? { generatedAt: started, findings: findings.length } : { skipped: "newer run persisted" };
}

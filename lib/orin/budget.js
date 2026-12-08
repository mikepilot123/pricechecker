// Sorin's monthly AI budget (US$20 to start). Every paid model call:
//   1. estimates its worst case (whole prompt uncached + max_tokens of output),
//   2. reserves that amount — serialised by a Postgres advisory lock, so two
//      requests can't both spend the last dollar,
//   3. settles to the cost of the tokens Anthropic reports, or releases the
//      reservation if the call never produced anything.
// Spend for the month = settled costs + open reservations. These are the
// app's own estimates from reported token usage, not the Anthropic invoice.
import { randomUUID } from "node:crypto";
import { sql } from "../db.js";
import { BUSINESS_TIMEZONE, getOrinSettings, priceFor, OPENAI_CAP_USD, OPENAI_MODEL_IDS, OPENROUTER_CAP_USD, isOpenRouterModel } from "./config.js";

const BUDGET_LOCK_KEY = 74190012;
export const THRESHOLDS = [
  { at: 0.5, level: "notice", message: "Half of this month's AI budget is used." },
  { at: 0.8, level: "warning", message: "80% of this month's AI budget is used." },
  { at: 0.9, level: "critical", message: "90% of the AI budget is used — Sorin is using the fast model only and background analysis is paused." },
  { at: 1, level: "exhausted", message: "This month's AI budget is used up. Sorin is paused until the next month starts; everything else in the app works as normal." },
];

/** 'YYYY-MM' for a moment, in the business time zone. */
export function periodFor(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TIMEZONE, year: "numeric", month: "2-digit" }).formatToParts(date);
  const y = parts.find((p) => p.type === "year").value;
  const m = parts.find((p) => p.type === "month").value;
  return `${y}-${m}`;
}

function daysInPeriod(period) {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
function dayOfPeriod(date = new Date()) {
  return Number(new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TIMEZONE, day: "2-digit" }).format(date));
}
function nextPeriodStart(period) {
  const [y, m] = period.split("-").map(Number);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-01`;
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

/** Cost in US$ of one call's reported usage. */
export function costOf(settings, model, usage = {}) {
  // OpenRouter reports what the call actually cost: count that.
  if (Number.isFinite(Number(usage?.cost_usd)) && usage.cost_usd !== null) return round6(Math.max(0, Number(usage.cost_usd)));
  const rate = priceFor(settings, model);
  const cost = (Number(usage.input_tokens) || 0) * rate.input
    + (Number(usage.output_tokens) || 0) * rate.output
    + (Number(usage.cache_read_input_tokens) || 0) * rate.cacheRead
    + (Number(usage.cache_creation_input_tokens) || 0) * rate.cacheWrite;
  return round6(cost / 1e6);
}

/** Worst case for a call: every input token uncached (written to cache) + the full output cap. */
export function worstCaseCost(settings, model, { inputTokens, maxTokens }) {
  const rate = priceFor(settings, model);
  const inputRate = Math.max(rate.input, rate.cacheWrite);
  return round6(((Number(inputTokens) || 0) * inputRate + (Number(maxTokens) || 0) * rate.output) / 1e6);
}

/** Rough, deliberately high token estimate for a request body (≈3 characters per token). */
export function estimateTokens(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return Math.ceil(text.length / 3) + 50;
}

async function spentIn(period) {
  const [row] = await sql`
    SELECT
      COALESCE(SUM(cost_usd) FILTER (WHERE status = 'settled'), 0) AS settled,
      COALESCE(SUM(reserved_usd) FILTER (WHERE status = 'reserved'), 0) AS reserved
    FROM orin_usage WHERE period = ${period}
  `;
  return { settled: Number(row.settled), reserved: Number(row.reserved) };
}

/** Keep the OpenAI cutoff across month boundaries and provider changes. */
export async function openAiBudgetStatus() {
  const [row] = await sql`
    SELECT COALESCE(SUM(CASE status WHEN 'settled' THEN cost_usd WHEN 'reserved' THEN reserved_usd ELSE 0 END), 0) AS used
    FROM orin_usage WHERE model = ANY(${OPENAI_MODEL_IDS})
  `;
  return { usedUsd: Number(row.used), limitUsd: OPENAI_CAP_USD };
}

/** OpenRouter's cutoff: every OpenRouter model id has a "maker/model" slash (OpenAI, Claude and Gemini ids don't). */
export async function openRouterBudgetStatus() {
  const [row] = await sql`
    SELECT COALESCE(SUM(CASE status WHEN 'settled' THEN cost_usd WHEN 'reserved' THEN reserved_usd ELSE 0 END), 0) AS used
    FROM orin_usage WHERE model LIKE '%/%'
  `;
  return { usedUsd: Number(row.used), limitUsd: OPENROUTER_CAP_USD };
}

export class BudgetError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "BudgetError";
    this.budget = status;
  }
}

/**
 * Reserves `amountUsd` against this month's budget. Returns the reservation
 * id, or throws BudgetError when it doesn't fit. Concurrent reservations are
 * serialised so they can't spend the same remaining balance.
 */
export async function reserve({ amountUsd, model, deviceId = "", role = "employee", feature = "chat", conversationId = "", freeFallback = false }, settings = null) {
  const s = settings || await getOrinSettings();
  const period = periodFor();
  const id = "OU" + randomUUID();
  const amount = round6(Math.max(0, Number(amountUsd) || 0));
  // Every OpenAI model counts toward the one US$5 cutoff, whichever is picked.
  const isOpenAi = OPENAI_MODEL_IDS.includes(model);
  const isOpenRouter = isOpenRouterModel(model);
  const results = await sql.transaction([
    sql`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${BUDGET_LOCK_KEY})) AS lock`,
    sql`
      INSERT INTO orin_usage (id, period, device_id, role, feature, model, status, reserved_usd, conversation_id)
      SELECT ${id}, ${period}, ${deviceId}, ${role}, ${feature}, ${model}, 'reserved', ${amount}, ${conversationId}
      WHERE (${freeFallback && amount === 0} OR (
        SELECT COALESCE(SUM(CASE WHEN status = 'settled' THEN cost_usd WHEN status = 'reserved' THEN reserved_usd ELSE 0 END), 0)
        FROM orin_usage WHERE period = ${period}
      ) + ${amount} <= ${s.monthlyBudgetUsd})
        AND (NOT ${isOpenAi} OR (
          SELECT COALESCE(SUM(CASE status WHEN 'settled' THEN cost_usd WHEN 'reserved' THEN reserved_usd ELSE 0 END), 0)
          FROM orin_usage WHERE model = ANY(${OPENAI_MODEL_IDS})
        ) + ${amount} <= ${OPENAI_CAP_USD})
        AND (NOT ${isOpenRouter} OR (
          SELECT COALESCE(SUM(CASE status WHEN 'settled' THEN cost_usd WHEN 'reserved' THEN reserved_usd ELSE 0 END), 0)
          FROM orin_usage WHERE model LIKE '%/%'
        ) + ${amount} <= ${OPENROUTER_CAP_USD})
      RETURNING id
    `,
  ]);
  const inserted = results[1];
  if (!inserted || !inserted.length) {
    throw new BudgetError(isOpenAi ? "Sorin has reached its OpenAI spending limit for this request." : isOpenRouter ? "Sorin has reached its OpenRouter spending limit for this request." : "Not enough of this month's AI budget is left for this request.", await budgetStatus(s));
  }
  return id;
}

/** Records what a call actually cost (from Anthropic's reported usage). */
export async function settle(id, { model, usage }, settings = null) {
  const s = settings || await getOrinSettings();
  const cost = costOf(s, model, usage);
  await sql`
    UPDATE orin_usage SET status = 'settled', settled_at = now(), model = ${model}, cost_usd = ${cost},
      input_tokens = ${Number(usage?.input_tokens) || 0}, output_tokens = ${Number(usage?.output_tokens) || 0},
      cache_read_tokens = ${Number(usage?.cache_read_input_tokens) || 0},
      cache_write_tokens = ${Number(usage?.cache_creation_input_tokens) || 0}
    WHERE id = ${id} AND status = 'reserved'
  `;
  return cost;
}

/** The call failed before producing anything: give the reservation back. */
export async function release(id) {
  await sql`UPDATE orin_usage SET status = 'released', settled_at = now() WHERE id = ${id} AND status = 'reserved'`;
}

/** The call was cut off mid-way and its usage is unknown: keep the worst case. */
export async function settleAtReservation(id) {
  await sql`UPDATE orin_usage SET status = 'settled', settled_at = now(), cost_usd = reserved_usd WHERE id = ${id} AND status = 'reserved'`;
}

/** Budget position for this month, with thresholds and an end-of-month projection. */
export async function budgetStatus(settings = null, now = new Date()) {
  const s = settings || await getOrinSettings();
  const period = periodFor(now);
  const { settled, reserved } = await spentIn(period);
  const used = round6(settled + reserved);
  const limit = s.monthlyBudgetUsd;
  const fraction = limit > 0 ? used / limit : 1;
  const reached = THRESHOLDS.filter((t) => fraction >= t.at);
  const current = reached[reached.length - 1] || null;
  const day = dayOfPeriod(now);
  const days = daysInPeriod(period);
  const avgDaily = day > 0 ? settled / day : 0;
  const projected = round6(avgDaily * days);
  const exhaustDay = avgDaily > 0 ? Math.floor(limit / avgDaily) + 1 : null;
  return {
    period,
    limitUsd: limit,
    settledUsd: round6(settled),
    reservedUsd: round6(reserved),
    usedUsd: used,
    remainingUsd: round6(Math.max(0, limit - used)),
    fraction: Math.round(fraction * 1000) / 1000,
    level: current ? current.level : "ok",
    message: current ? current.message : "",
    advancedAllowed: fraction < 0.9,
    exhausted: fraction >= 1,
    dayOfMonth: day,
    daysInMonth: days,
    daysLeft: days - day,
    averageDailyUsd: round6(avgDaily),
    projectedMonthUsd: projected,
    projectedToExceed: projected > limit,
    projectedExhaustionDate: exhaustDay && exhaustDay <= days ? `${period}-${String(exhaustDay).padStart(2, "0")}` : null,
    resetsOn: nextPeriodStart(period),
  };
}

/** Owner usage dashboard: totals by model, feature, device and day for a month. */
export async function usageBreakdown(period = periodFor()) {
  // One row per settled call this month; grouped here (a month is small).
  const rows = await sql`
    SELECT model, feature, role, device_id, cost_usd, input_tokens, output_tokens, cache_read_tokens,
      to_char(created_at AT TIME ZONE ${BUSINESS_TIMEZONE}, 'YYYY-MM-DD') AS day
    FROM orin_usage WHERE period = ${period} AND status = 'settled'
    ORDER BY created_at
    LIMIT 20000
  `;
  const group = (field) => {
    const map = new Map();
    for (const r of rows) {
      const key = r[field] || "—";
      const g = map.get(key) || { key, requests: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
      g.requests += 1;
      g.costUsd += Number(r.cost_usd) || 0;
      g.inputTokens += Number(r.input_tokens) || 0;
      g.outputTokens += Number(r.output_tokens) || 0;
      g.cacheReadTokens += Number(r.cache_read_tokens) || 0;
      map.set(key, g);
    }
    return [...map.values()].map((g) => ({ ...g, costUsd: round6(g.costUsd) })).sort((a, b) => b.costUsd - a.costUsd);
  };
  const totalRequests = rows.length;
  const totalCost = round6(rows.reduce((sum, r) => sum + (Number(r.cost_usd) || 0), 0));
  // Share of the text sent to the AI that its prompt cache reused (charged at
  // the much lower cache-read rate). input_tokens counts only the uncached part.
  const cached = rows.reduce((sum, r) => sum + (Number(r.cache_read_tokens) || 0), 0);
  const fresh = rows.reduce((sum, r) => sum + (Number(r.input_tokens) || 0), 0);
  return {
    period,
    totalRequests,
    cacheHitRate: cached + fresh > 0 ? Math.round((cached / (cached + fresh)) * 1000) / 10 : null,
    totalCostUsd: totalCost,
    averageCostUsd: totalRequests ? round6(totalCost / totalRequests) : 0,
    byModel: group("model"),
    byFeature: group("feature"),
    byRole: group("role"),
    byDevice: group("device_id"),
    byDay: group("day").sort((a, b) => a.key.localeCompare(b.key)),
  };
}

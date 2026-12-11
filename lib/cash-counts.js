// Cash counts (Accounting → Cash count): the cash in the drawer, counted when
// the shop opens and again at the end of the day.
//
// The count is checked against the Cash on hand records (bank_transactions with
// account_type 'cash' — cash repair payments in, expenses and deposits to the
// bank out): what the drawer should hold at close is the opening count plus
// that day's cash in, less that day's cash out. The difference is the day's
// over/short. Cash handed to staff (lib/held-money.js) isn't in the drawer
// until they bring the change back, so it's taken off what should be there.
// Counting never changes the records; it only shows where they and
// the drawer disagree.
import { sql } from "./db.js";
import { staffCashByDay } from "./held-money.js";

export const SHOP_TIMEZONE = "America/Port_of_Spain";
export const COUNT_KINDS = ["opening", "closing"];
// Trinidad and Tobago dollars: notes, then coins.
export const DENOMINATIONS = ["100", "50", "20", "10", "5", "1", "0.25", "0.10", "0.05", "0.01"];
const MAX_HISTORY_DAYS = 120;

const text = (value, max = 500) => String(value == null ? "" : value).trim().slice(0, max);
const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** Today's date in the shop's timezone, YYYY-MM-DD. */
export function shopToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: SHOP_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function addDays(date, days) {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dateFrom(value, today) {
  const date = text(value) || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(date + "T12:00:00Z").getTime())) throw new Error("Choose a valid date for the count.");
  if (date > today) throw new Error("A cash count can't be for a future day.");
  if (date < addDays(today, -MAX_HISTORY_DAYS)) throw new Error(`Counts can only be recorded for the last ${MAX_HISTORY_DAYS} days.`);
  return date;
}

function kindFrom(value) {
  const kind = text(value).toLowerCase();
  if (!COUNT_KINDS.includes(kind)) throw new Error("Choose opening or closing count.");
  return kind;
}

/**
 * The counted total: from the notes and coins when they're given (each a whole
 * number of pieces), otherwise the amount typed in.
 */
export function countTotal({ amount, denominations } = {}) {
  const pieces = {};
  let fromPieces = 0;
  let anyPieces = false;
  if (denominations && typeof denominations === "object") {
    for (const [key, raw] of Object.entries(denominations)) {
      if (raw === "" || raw == null) continue;
      const denom = DENOMINATIONS.find((d) => Number(d) === Number(key));
      if (!denom) throw new Error(`$${key} isn't a Trinidad and Tobago note or coin.`);
      const count = Number(raw);
      if (!Number.isInteger(count) || count < 0 || count > 100000) throw new Error(`Enter a whole number of $${denom} pieces.`);
      if (!count) continue;
      pieces[denom] = count;
      fromPieces += count * Number(denom);
      anyPieces = true;
    }
  }
  if (anyPieces) return { amount: round2(fromPieces), denominations: pieces };
  const typed = Number(amount);
  if (amount === "" || amount == null || !Number.isFinite(typed) || typed < 0 || typed > 10000000) throw new Error("Enter the amount counted, or the notes and coins.");
  return { amount: round2(typed), denominations: {} };
}

function rowToCount(row) {
  return {
    date: typeof row.business_date === "string" ? row.business_date.slice(0, 10) : new Date(row.business_date).toISOString().slice(0, 10),
    kind: row.kind,
    amount: Number(row.amount),
    denominations: row.denominations || {},
    countedBy: row.counted_by || "",
    notes: row.notes || "",
    countedAt: new Date(row.counted_at).toISOString(),
  };
}

/** Records (or replaces) the opening or closing count for a day. */
export async function saveCashCount(input = {}) {
  const today = shopToday();
  const date = dateFrom(input.date, today);
  const kind = kindFrom(input.kind);
  const { amount, denominations } = countTotal(input);
  const countedBy = text(input.countedBy, 80);
  const notes = text(input.notes, 500);
  await sql`
    INSERT INTO cash_counts (business_date, kind, amount, denominations, counted_by, notes, counted_at)
    VALUES (${date}, ${kind}, ${amount}, ${JSON.stringify(denominations)}::jsonb, ${countedBy}, ${notes}, now())
    ON CONFLICT (business_date, kind) DO UPDATE SET
      amount = EXCLUDED.amount, denominations = EXCLUDED.denominations, counted_by = EXCLUDED.counted_by,
      notes = EXCLUDED.notes, counted_at = now(), updated_at = now()
  `;
  return (await cashCountDays({ from: date, to: date })).days[0];
}

export async function deleteCashCount(input = {}) {
  const today = shopToday();
  const date = dateFrom(input.date, today);
  const kind = kindFrom(input.kind);
  const rows = await sql`DELETE FROM cash_counts WHERE business_date = ${date} AND kind = ${kind} RETURNING kind`;
  if (!rows.length) throw new Error("There's no such count to remove.");
  return { date, kind };
}

/**
 * Each day from `from` to `to` (default: the last 30 days, newest first) with
 * its counts, the Cash on hand records for that day, and how they compare.
 * Days with no counts and no cash movements are left out, except today.
 */
export async function cashCountDays({ from, to, days = 30 } = {}) {
  const today = shopToday();
  const end = to && /^\d{4}-\d{2}-\d{2}$/.test(to) && to <= today ? to : today;
  const span = Math.min(Math.max(Number(days) || 30, 1), MAX_HISTORY_DAYS);
  const start = from && /^\d{4}-\d{2}-\d{2}$/.test(from) && from <= end ? from : addDays(end, -(span - 1));
  // One day earlier too, so the first day can show the previous close.
  const lookback = addDays(start, -1);

  const counts = (await sql`
    SELECT * FROM cash_counts WHERE business_date BETWEEN ${lookback} AND ${end}
  `).map(rowToCount);
  const movements = await sql`
    SELECT to_char(occurred_at AT TIME ZONE ${SHOP_TIMEZONE}, 'YYYY-MM-DD') AS day,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'deposit'), 0) AS cash_in,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'withdrawal'), 0) AS cash_out,
           COUNT(*) AS entries
    FROM bank_transactions
    WHERE deleted_at IS NULL AND account_type = 'cash'
      AND (occurred_at AT TIME ZONE ${SHOP_TIMEZONE})::date BETWEEN ${lookback} AND ${end}
    GROUP BY 1
  `;
  const [{ before }] = await sql`
    SELECT COALESCE(SUM(CASE WHEN kind = 'deposit' THEN amount ELSE -amount END), 0) AS before
    FROM bank_transactions
    WHERE deleted_at IS NULL AND account_type = 'cash'
      AND (occurred_at AT TIME ZONE ${SHOP_TIMEZONE})::date < ${lookback}
  `;

  // The last close before the range, however long ago (a closed Sunday, a holiday).
  const [earlier] = await sql`
    SELECT business_date, amount FROM cash_counts
    WHERE kind = 'closing' AND business_date < ${lookback}
    ORDER BY business_date DESC LIMIT 1
  `;

  const staffByDay = await staffCashByDay(lookback, end);
  const byDay = new Map(movements.map((m) => [m.day, { cashIn: Number(m.cash_in), cashOut: Number(m.cash_out), entries: Number(m.entries) }]));
  const countOf = (date, kind) => counts.find((c) => c.date === date && c.kind === kind) || null;

  const out = [];
  let ledger = Number(before);
  let lastClosing = earlier ? { date: rowToCount({ ...earlier, kind: "closing", counted_at: new Date() }).date, amount: Number(earlier.amount) } : null;
  for (let date = lookback; date <= end; date = addDays(date, 1)) {
    const move = byDay.get(date) || { cashIn: 0, cashOut: 0, entries: 0 };
    const ledgerOpening = round2(ledger);
    ledger += move.cashIn - move.cashOut;
    const opening = countOf(date, "opening");
    const closing = countOf(date, "closing");
    const previousClosing = lastClosing;
    if (closing) lastClosing = { date, amount: closing.amount };
    if (date < start) continue;
    // More cash out with staff than this morning (positive), or back from them (negative).
    const withStaff = staffByDay.get(date) || 0;
    if (!opening && !closing && !move.entries && !withStaff && date !== today) continue;
    const expectedClosing = opening ? round2(opening.amount + move.cashIn - move.cashOut - withStaff) : null;
    out.push({
      date,
      isToday: date === today,
      opening,
      closing,
      cashIn: round2(move.cashIn),
      cashOut: round2(move.cashOut),
      movements: move.entries,
      withStaff: round2(withStaff),
      // What the drawer should hold at close, going by the opening count and the day's records.
      expectedClosing,
      // Counted at close less expected: positive is over, negative is short.
      difference: closing && expectedClosing != null ? round2(closing.amount - expectedClosing) : null,
      // The last closing count before this day, and how far this opening is from it.
      previousClosing,
      openingGap: opening && previousClosing ? round2(opening.amount - previousClosing.amount) : null,
      // The Cash on hand records' own balance at the start and end of the day.
      ledgerOpening,
      ledgerClosing: round2(ledger),
    });
  }
  out.reverse();
  const counted = out.filter((d) => d.difference != null);
  return {
    today,
    timezone: SHOP_TIMEZONE,
    denominations: DENOMINATIONS,
    days: out,
    summary: {
      daysClosed: counted.length,
      totalDifference: round2(counted.reduce((sum, d) => sum + d.difference, 0)),
      daysOver: counted.filter((d) => d.difference > 0).length,
      daysShort: counted.filter((d) => d.difference < 0).length,
    },
  };
}

/**
 * What the drawer should hold right now, going by the last count rather than
 * the Cash on hand records: the latest count (closing beats opening on the
 * same day), plus the cash in and out recorded since, less cash that has gone
 * out with staff since. Null until the drawer has been counted.
 */
export async function drawerNow() {
  const today = shopToday();
  const [last] = await sql`
    SELECT * FROM cash_counts WHERE business_date <= ${today}
    ORDER BY business_date DESC, (kind = 'closing') DESC LIMIT 1
  `;
  if (!last) return null;
  const count = rowToCount(last);
  // An opening count is before that day's cash moved; a closing count is after.
  const from = count.kind === "closing" ? addDays(count.date, 1) : count.date;
  // After a closing count, cash recorded for that same day but saved after
  // the count (a late payment) moved the drawer too.
  const lateAfter = count.kind === "closing" ? count.countedAt : null;
  const [move] = await sql`
    SELECT COALESCE(SUM(amount) FILTER (WHERE kind = 'deposit'), 0) AS cash_in,
           COALESCE(SUM(amount) FILTER (WHERE kind = 'withdrawal'), 0) AS cash_out
    FROM bank_transactions
    WHERE deleted_at IS NULL AND account_type = 'cash' AND (
      (occurred_at AT TIME ZONE ${SHOP_TIMEZONE})::date BETWEEN ${from} AND ${today}
      OR (${lateAfter}::timestamptz IS NOT NULL AND (occurred_at AT TIME ZONE ${SHOP_TIMEZONE})::date = ${count.date} AND created_at > ${lateAfter}::timestamptz)
    )
  `;
  const cashIn = Number(move.cash_in);
  const cashOut = Number(move.cash_out);
  let withStaff = 0;
  if (from <= today) for (const delta of (await staffCashByDay(from, today)).values()) withStaff += Number(delta);
  return {
    amount: round2(count.amount + cashIn - cashOut - withStaff),
    count: { date: count.date, kind: count.kind, amount: count.amount, countedAt: count.countedAt },
    cashIn: round2(cashIn),
    cashOut: round2(cashOut),
    withStaff: round2(withStaff),
  };
}

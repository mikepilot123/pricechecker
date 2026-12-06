// Dates and times the way people say them — "9am", "half past 2", "tomorrow",
// "Fri 3pm", "5/12", "next week" — turned into the exact formats the app
// stores (HH:MM, YYYY-MM-DD, an ISO timestamp in shop time). Plain code, no AI
// call: the model can pass what the person said and the tool converts it, so
// nothing has to be asked twice and nothing extra is spent.
//
// Dates are read day-first (5/12 = 5 December), as in Trinidad and Tobago, and
// relative words count from today in the shop's time zone.
import { shopToday } from "../cash-counts.js";

const SHOP_OFFSET = "-04:00"; // America/Port_of_Spain has no daylight saving
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, a: 1, an: 1 };
const pad = (n) => String(n).padStart(2, "0");
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

function addDays(date, days) {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const weekday = (date) => new Date(date + "T12:00:00Z").getUTCDay();
const valid = (y, m, d) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const dayIndex = (word) => DAYS.findIndex((d) => d.startsWith(word) && word.length >= 3);
const monthIndex = (word) => MONTHS.findIndex((m) => m.startsWith(word) && word.length >= 3);

/** "9am", "9:30 pm", "21:00", "930am", "9.30", "noon", "half past 2" → "HH:MM", or null. */
export function parseTime(value) {
  let s = String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ").replace(/^at /, "").replace(/ ?o'?clock/, "");
  if (!s) return null;
  if (/^(noon|midday|12 noon)$/.test(s)) return "12:00";
  if (/^midnight$/.test(s)) return "00:00";
  const words = /^(half past|quarter past|quarter to) (\w+)(?: ?(am|pm|a\.m\.|p\.m\.|in the morning|in the afternoon|in the evening|at night))?$/.exec(s);
  if (words) {
    const base = NUMBER_WORDS[words[2]] ?? Number(words[2]);
    if (!Number.isInteger(base) || base < 1 || base > 12) return null;
    const [h, m] = words[1] === "half past" ? [base, 30] : words[1] === "quarter past" ? [base, 15] : [base - 1 || 12, 45];
    return withMeridiem(h, m, words[3], true);
  }
  const m = /^(\d{1,2})(?:[:.h ]?(\d{2}))? ?(am|pm|a\.m\.|p\.m\.|a|p|in the morning|in the afternoon|in the evening|at night)?$/.exec(s);
  if (!m) return null;
  return withMeridiem(Number(m[1]), Number(m[2] || 0), m[3], false);
}

// No am/pm on 1–6 is the afternoon in a shop's day ("call her at 3"); 7–11 the morning.
function withMeridiem(h, min, mer, spoken) {
  if (min > 59) return null;
  const pm = mer && /^(pm|p\.m\.|p|in the afternoon|in the evening|at night)$/.test(mer);
  const am = mer && !pm;
  if (am || pm) {
    if (h < 1 || h > 12) return null;
    if (pm && h !== 12) h += 12;
    if (am && h === 12) h = 0;
  } else {
    if (h > 23) return null;
    if ((spoken || h <= 12) && h >= 1 && h <= 6) h += 12;
  }
  return `${pad(h)}:${pad(min)}`;
}

/**
 * "today", "tomorrow", "Friday", "next Fri", "in 3 days", "next week", "5/12",
 * "5 Dec", "Dec 5th", "2026-12-05" → "YYYY-MM-DD", or null. `future` (the
 * default) moves a bare weekday or day/month that has passed to its next one.
 */
export function parseDate(value, { today = shopToday(), future = true } = {}) {
  let s = String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ").replace(/,/g, "").replace(/^on /, "");
  if (!s) return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:t.*)?$/.exec(s);
  if (m) return valid(+m[1], +m[2], +m[3]) ? iso(+m[1], +m[2], +m[3]) : null;
  if (/^(today|tonight|now|this (morning|afternoon|evening))$/.test(s)) return today;
  if (/^(tomorrow|tmrw|tmr|tom)( (morning|afternoon|evening|night))?$/.test(s)) return addDays(today, 1);
  if (/^yesterday$/.test(s)) return addDays(today, -1);
  if (/^(the )?day after tomorrow$/.test(s)) return addDays(today, 2);
  m = /^in (\d+|\w+) (day|days|week|weeks)$/.exec(s);
  if (m) {
    const n = NUMBER_WORDS[m[1]] ?? Number(m[1]);
    if (!Number.isInteger(n)) return null;
    return addDays(today, n * (m[2].startsWith("week") ? 7 : 1));
  }
  m = /^(\d+|\w+) (day|days|week|weeks) ago$/.exec(s);
  if (m) {
    const n = NUMBER_WORDS[m[1]] ?? Number(m[1]);
    if (!Number.isInteger(n)) return null;
    return addDays(today, -n * (m[2].startsWith("week") ? 7 : 1));
  }
  if (/^next week$/.test(s)) return addDays(today, 7 - ((weekday(today) + 6) % 7)); // next Monday
  if (/^(end of (the )?week|this weekend|weekend)$/.test(s)) return addDays(today, (6 - weekday(today) + 7) % 7 || 0);
  m = /^(this |next |last |coming )?([a-z]{3,9})$/.exec(s);
  if (m && dayIndex(m[2]) >= 0) {
    const target = dayIndex(m[2]);
    let diff = (target - weekday(today) + 7) % 7;
    if (m[1] === "last ") return addDays(today, diff ? diff - 7 : -7);
    if (m[1] === "next " && diff === 0) diff = 7;
    if (!m[1] && !future && diff) diff -= 7;
    return addDays(today, diff);
  }
  const year = +today.slice(0, 4);
  const pick = (d, mo, y) => {
    if (y != null) return valid(y, mo, d) ? iso(y, mo, d) : null;
    if (!valid(year, mo, d)) return null;
    const date = iso(year, mo, d);
    if (future && date < addDays(today, -1)) return valid(year + 1, mo, d) ? iso(year + 1, mo, d) : null;
    return date;
  };
  const fullYear = (y) => (y == null ? null : y < 100 ? 2000 + y : y);
  // 5/12, 5-12-26, 05.12.2026 — day first.
  m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?$/.exec(s);
  if (m) return pick(+m[1], +m[2], fullYear(m[3] == null ? null : +m[3]));
  // 5 Dec, 5th December 2026, Fri 5 Dec
  m = /^(?:[a-z]{3,9} )?(\d{1,2})(?:st|nd|rd|th)?(?: of)? ([a-z]{3,9})(?: (\d{4}))?$/.exec(s);
  if (m && monthIndex(m[2]) >= 0) return pick(+m[1], monthIndex(m[2]) + 1, m[3] ? +m[3] : null);
  // Dec 5, December 5th 2026
  m = /^(?:[a-z]{3,9} )?([a-z]{3,9}) (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(s);
  if (m && monthIndex(m[1]) >= 0) return pick(+m[2], monthIndex(m[1]) + 1, m[3] ? +m[3] : null);
  // the 5th
  m = /^(?:the )?(\d{1,2})(?:st|nd|rd|th)$/.exec(s);
  if (m) {
    const [y, mo] = [year, +today.slice(5, 7)];
    let date = valid(y, mo, +m[1]) ? iso(y, mo, +m[1]) : null;
    if (date && future && date < today) date = pick(+m[1], mo === 12 ? 1 : mo + 1, mo === 12 ? y + 1 : y);
    return date;
  }
  return null;
}

/**
 * A moment: an ISO timestamp passes through; otherwise a date and/or a time in
 * any of the forms above ("tomorrow 9am", "Fri at 3", "9am", "5/12 2:30pm").
 * A time alone is today — or tomorrow when that time has already passed.
 * Returns "YYYY-MM-DDTHH:MM:00-04:00", or null.
 */
export function parseDateTime(value, { today = shopToday(), now = new Date(), future = true } = {}) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw)) {
    if (/(z|[+-]\d{2}:?\d{2})$/i.test(raw)) return Number.isNaN(Date.parse(raw)) ? null : raw;
    const local = raw.slice(0, 16) + ":00" + SHOP_OFFSET; // no zone given: shop time
    return Number.isNaN(Date.parse(local)) ? null : local;
  }
  const s = raw.toLowerCase().replace(/\s+/g, " ").replace(/,/g, "");
  // Split "<date> [at] <time>" or "<time> [on] <date>" at each space and take the first reading that works.
  const words = s.split(" ");
  for (let i = 0; i <= words.length; i++) {
    const a = words.slice(0, i).join(" ").replace(/ (at|by|@)$/, "");
    const b = words.slice(i).join(" ").replace(/^(at|by|@|on) /, "");
    for (const [dPart, tPart] of [[a, b], [b, a]]) {
      const date = dPart ? parseDate(dPart, { today, future }) : null;
      const time = tPart ? parseTime(tPart) : null;
      if ((dPart && !date) || (tPart && !time)) continue;
      if (!date && !time) continue;
      if (date && !time) return `${date}T09:00:00${SHOP_OFFSET}`; // a day with no time: 9am
      let day = date || today;
      let hhmm = time;
      // "tonight 8", "tomorrow evening at 7": the afternoon/evening hour, unless "am" was said.
      if (/\b(tonight|evening|night|afternoon)\b/.test(s) && !/(\d|\b)(am|a\.m\.?)(?=\W|$)/.test(s) && Number(hhmm.slice(0, 2)) < 12) hhmm = `${pad(Number(hhmm.slice(0, 2)) + 12)}${hhmm.slice(2)}`;
      let stamp = `${day}T${hhmm}:00${SHOP_OFFSET}`;
      if (!date && future && Date.parse(stamp) < now.getTime() - 60_000) stamp = `${addDays(day, 1)}T${time}:00${SHOP_OFFSET}`;
      return stamp;
    }
  }
  return null;
}

/**
 * A reminder asked for with no date: later the same day (shop time) — an hour
 * after now, on the next quarter hour, and never past the end of the day.
 * Resolves to an ISO timestamp in shop time.
 */
export function laterToday(now = new Date()) {
  const shop = (ms) => new Date(ms - 4 * 3600_000); // shop wall-clock fields read as UTC
  const QUARTER = 15 * 60_000;
  const target = Math.ceil((now.getTime() + 60 * 60_000) / QUARTER) * QUARTER;
  const today = shop(now.getTime()).toISOString().slice(0, 10);
  const endOfDay = Date.parse(`${today}T23:59:00${SHOP_OFFSET}`);
  const pick = target <= endOfDay ? target : Math.max(endOfDay, now.getTime() + 60_000);
  return shop(pick).toISOString().slice(0, 16) + ":00" + SHOP_OFFSET;
}

// Which fields of a tool's input hold dates and times (by name, at any depth).
const DATE_TIME_KEYS = new Set(["dueAt", "occurredAt"]);
const DATE_KEYS = new Set(["day", "date", "followUpDate", "repairDueDate", "invoiceDate", "dueDate", "from", "to"]);
const TIME_KEYS = new Set(["time"]);
// Tools about what already happened: "Monday" or "5/11" means the last one, not the next.
const PAST_TOOLS = new Set(["log_expense", "log_expenses", "draft_expense", "draft_expense_update", "find_expenses", "draft_bank_transaction"]);

/**
 * A tool's input with every date and time the model passed as words
 * ("tomorrow 9am", "Fri", "9:00 AM") put into the format the tool expects.
 * Anything that can't be read is left as it was, so the tool's own check
 * still reports it.
 */
export function normalizeWhen(input, toolName = "", { today = shopToday(), now = new Date() } = {}) {
  const past = PAST_TOOLS.has(toolName);
  const fix = (key, value) => {
    if (typeof value !== "string" || !value.trim()) return value;
    if (DATE_TIME_KEYS.has(key)) return parseDateTime(value, { today, now, future: !past }) ?? value;
    // A whole timestamp in a date field ("2026-12-04T09:00") keeps its date.
    if (DATE_KEYS.has(key)) return parseDate(value, { today, future: !past && key !== "from" && key !== "to" }) ?? parseDateTime(value, { today, now })?.slice(0, 10) ?? value;
    if (TIME_KEYS.has(key)) return parseTime(value) ?? parseDateTime(value, { today, now })?.slice(11, 16) ?? value;
    return value;
  };
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x && typeof x === "object" ? walk(x) : fix(k, x)]));
  };
  return walk(input);
}

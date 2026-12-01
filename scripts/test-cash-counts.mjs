// Accounting → Cash count (lib/cash-counts.js) against PGlite: opening and
// closing counts, the expected close from the Cash on hand records, over/short,
// the gap since the last close, and the Port of Spain day boundary.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "0000";

const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));
const { default: handler } = await import("../api/intake.js");
const { shopToday, countTotal } = await import("../lib/cash-counts.js");

async function api(body) {
  let result;
  const response = { setHeader() {}, status() { return this; }, json(value) { result = value; return this; } };
  await handler({ method: "POST", headers: {}, body: JSON.stringify({ pin: "0000", ...body }) }, response);
  return result;
}
async function ok(body) {
  const result = await api(body);
  assert.equal(result.ok, true, result.error);
  return result;
}

const today = shopToday();
const shift = (date, days) => { const d = new Date(date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
const yesterday = shift(today, -1);
const twoDaysAgo = shift(today, -2);
const day = async (date) => (await ok({ action: "listCashCounts", days: 10 })).days.find((d) => d.date === date);

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }

await test("a count adds up the notes and coins, or takes the amount typed", async () => {
  assert.deepEqual(countTotal({ denominations: { 100: 3, 50: "2", 20: 5, "0.25": 4, 5: "" } }), { amount: 501, denominations: { 100: 3, 50: 2, 20: 5, "0.25": 4 } });
  assert.deepEqual(countTotal({ amount: "812.40" }), { amount: 812.4, denominations: {} });
  assert.deepEqual(countTotal({ amount: 0 }), { amount: 0, denominations: {} }, "an empty drawer is a real count");
  assert.throws(() => countTotal({ denominations: { 3: 1 } }), /isn't a Trinidad and Tobago note or coin/);
  assert.throws(() => countTotal({ denominations: { 20: 1.5 } }), /whole number/);
  assert.throws(() => countTotal({}), /Enter the amount counted/);
});

await test("today shows even with nothing counted yet", async () => {
  const { days, today: t } = await ok({ action: "listCashCounts" });
  assert.equal(t, today);
  assert.equal(days[0].date, today);
  assert.equal(days[0].isToday, true);
  assert.equal(days[0].opening, null);
  assert.equal(days[0].expectedClosing, null);
});

await test("expected close = opening + the day's cash in − cash out; the closing count shows over/short", async () => {
  await ok({ action: "addBankTransaction", accountType: "cash", kind: "deposit", amount: 300, category: "Repair payment" });
  await ok({ action: "addBankTransaction", accountType: "cash", kind: "withdrawal", amount: 50, category: "Lunch" });
  await ok({ action: "addBankTransaction", accountType: "bank", kind: "deposit", amount: 9999, category: "Not cash" });
  const opened = (await ok({ action: "saveCashCount", kind: "opening", denominations: { 100: 3, 50: 2, 20: 5 }, countedBy: "Liana" })).day;
  assert.equal(opened.opening.amount, 500);
  assert.equal(opened.opening.countedBy, "Liana");
  assert.deepEqual([opened.cashIn, opened.cashOut, opened.expectedClosing], [300, 50, 750]);
  const closed = (await ok({ action: "saveCashCount", kind: "closing", amount: 740, notes: "Short $10?" })).day;
  assert.equal(closed.closing.amount, 740);
  assert.equal(closed.difference, -10, "short by $10");
  // A recount replaces the earlier count.
  const recount = (await ok({ action: "saveCashCount", kind: "closing", amount: 750 })).day;
  assert.equal(recount.difference, 0);
  assert.equal(recount.closing.notes, "");
});

await test("the opening is compared with the last close, and the day follows Port of Spain time", async () => {
  // 11:30pm yesterday in Trinidad is already today in UTC: it belongs to yesterday.
  await ok({ action: "addBankTransaction", accountType: "cash", kind: "deposit", amount: 40, occurredAt: `${yesterday}T23:30:00-04:00` });
  await ok({ action: "saveCashCount", date: twoDaysAgo, kind: "closing", amount: 470 });
  await ok({ action: "saveCashCount", date: yesterday, kind: "opening", amount: 470 });
  await ok({ action: "saveCashCount", date: yesterday, kind: "closing", amount: 515 });
  const y = await day(yesterday);
  assert.equal(y.cashIn, 40);
  assert.equal(y.expectedClosing, 510);
  assert.equal(y.difference, 5, "over by $5");
  assert.equal(y.openingGap, 0);
  const t = await day(today);
  assert.deepEqual(t.previousClosing, { date: yesterday, amount: 515 });
  assert.equal(t.openingGap, -15, "today opened $15 below yesterday's close");
  const { summary } = await ok({ action: "listCashCounts", days: 10 });
  assert.deepEqual(summary, { daysClosed: 2, totalDifference: 5, daysOver: 1, daysShort: 0 });
});

await test("the Cash on hand records' own balance runs across the days", async () => {
  const y = await day(yesterday);
  const t = await day(today);
  assert.equal(y.ledgerClosing, 40);
  assert.equal(t.ledgerOpening, 40);
  assert.equal(t.ledgerClosing, 40 + 300 - 50);
});

await test("bad counts are refused, and a count can be removed", async () => {
  assert.match((await api({ action: "saveCashCount", date: shift(today, 1), kind: "opening", amount: 1 })).error, /future/);
  assert.match((await api({ action: "saveCashCount", date: shift(today, -400), kind: "opening", amount: 1 })).error, /last 120 days/);
  assert.match((await api({ action: "saveCashCount", kind: "midday", amount: 1 })).error, /opening or closing/);
  assert.match((await api({ action: "saveCashCount", kind: "opening" })).error, /Enter the amount counted/);
  await ok({ action: "deleteCashCount", date: twoDaysAgo, kind: "closing" });
  assert.equal(await day(twoDaysAgo), undefined, "a day with nothing left drops out of the list");
  assert.match((await api({ action: "deleteCashCount", date: twoDaysAgo, kind: "closing" })).error, /no such count/);
  assert.equal((await day(yesterday)).openingGap, null, "no earlier close to compare with any more");
  // A close well before the range still counts as "the last close".
  await ok({ action: "saveCashCount", date: shift(today, -20), kind: "closing", amount: 470 });
  await ok({ action: "deleteCashCount", date: yesterday, kind: "closing" });
  const narrow = (await ok({ action: "listCashCounts", from: yesterday, to: yesterday })).days[0];
  assert.deepEqual(narrow.previousClosing, { date: shift(today, -20), amount: 470 });
  assert.equal(narrow.openingGap, 0);
});

console.log(`\n${passed} cash count tests passed`);

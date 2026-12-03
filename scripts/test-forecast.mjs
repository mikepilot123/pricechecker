// Accounting → Forecast & profit (lib/orin/forecast.js, api/orin.js forecast*)
// against PGlite and a fake model session — no real API calls, no spend.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "1234";
process.env.ANTHROPIC_API_KEY = "test-key-not-real";
delete process.env.VERCEL_ENV;
delete process.env.OWNER_PIN;
delete process.env.ORIN_DISABLED;
const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));

const config = await import("../lib/orin/config.js");
const fc = await import("../lib/orin/forecast.js");
const { toolsFor, runTool } = await import("../lib/orin/tools.js");
const { default: orinApi } = await import("../api/orin.js");
const { default: intake } = await import("../api/intake.js");

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }
async function call(handler, body, pin = "1234") {
  let payload; let status = 200;
  const res = {
    headersSent: false, writableEnded: false,
    setHeader() { return this; }, status(s) { status = s; return this; },
    json(v) { payload = v; this.headersSent = true; return this; }, end() { this.writableEnded = true; return this; },
    write() { return true; }, flushHeaders() {},
  };
  await handler({ method: "POST", headers: { "user-agent": "test" }, body: JSON.stringify({ pin, ...body }), on() {} }, res);
  return { status, payload };
}

// ---- Pure model --------------------------------------------------------------
await test("resolveHorizon: Monday–Sunday weeks and calendar months", async () => {
  const wed = "2026-12-02"; // a Wednesday
  assert.deepEqual([fc.resolveHorizon("thisWeek", wed).from, fc.resolveHorizon("thisWeek", wed).to], ["2026-11-30", "2026-12-06"]);
  assert.deepEqual([fc.resolveHorizon("nextWeek", wed).from, fc.resolveHorizon("nextWeek", wed).to], ["2026-12-07", "2026-12-13"]);
  assert.deepEqual([fc.resolveHorizon("thisMonth", wed).from, fc.resolveHorizon("thisMonth", wed).to], ["2026-12-01", "2026-12-31"]);
  assert.deepEqual([fc.resolveHorizon("nextMonth", wed).from, fc.resolveHorizon("nextMonth", wed).to], ["2027-01-01", "2027-01-31"]);
  const q = fc.resolveHorizon("nextQuarter", wed);
  assert.deepEqual([q.from, q.to, q.days], ["2027-01-01", "2027-03-31", 90]);
  assert.equal(fc.resolveHorizon("bogus", wed).horizon, "thisMonth");
  // A Sunday belongs to the week that started the Monday before.
  assert.equal(fc.resolveHorizon("thisWeek", "2026-12-06").from, "2026-11-30");
});

await test("fitModel/projectPeriod: flat history projects its run rate, actuals count", async () => {
  const history = [];
  for (let i = 0; i < 120; i++) history.push({ day: fc.addDays("2026-08-03", i), amount: 100 });
  const model = fc.fitModel(history);
  assert.equal(Math.round(model.level), 100);
  assert.ok(model.factors.every((f) => Math.abs(f - 1) < 1e-9));
  assert.equal(model.trendFactor, 1);
  const actuals = new Map([["2026-12-01", 300], ["2026-12-02", 40]]);
  const p = fc.projectPeriod(model, actuals, { from: "2026-12-01", to: "2026-12-10", today: "2026-12-02" });
  assert.equal(p.actualToDate, 340);
  // Today has 40 of an expected 100, so 60 more today + 8 future days × 100.
  assert.equal(p.projectedRemaining, 860);
  assert.equal(p.figure, 1200);
  assert.equal(p.remainingDays, 9);
  assert.ok(p.low >= p.actualToDate && p.low <= p.figure && p.high >= p.figure);
});

await test("fitModel: weekday pattern is learned (and shrunk), trend is damped", async () => {
  const history = [];
  for (let i = 0; i < 84; i++) {
    const day = fc.addDays("2026-09-07", i); // starts on a Monday
    const sat = new Date(day + "T00:00:00Z").getUTCDay() === 6;
    history.push({ day, amount: sat ? 400 : 100 });
  }
  const m = fc.fitModel(history);
  assert.ok(m.factors[6] > 2 && m.factors[6] < 2.8, "Saturday stands out but is shrunk toward flat");
  assert.ok(Math.abs(m.factors.reduce((a, b) => a + b, 0) / 7 - 1) < 1e-9);
  const rising = [];
  for (let i = 0; i < 84; i++) rising.push({ day: fc.addDays("2026-09-07", i), amount: i < 56 ? 100 : 200 });
  const r = fc.fitModel(rising);
  assert.equal(Math.round(r.growth * 100), 30, "growth capped at 30%");
  assert.equal(Math.round(r.trendFactor * 100), 115, "half of it applied");
});

await test("parseReview: tolerates fences, floors at sales so far, validates", async () => {
  const base = { forecast: { figure: 1000, actualToDate: 400, confidence: "medium" } };
  const r = fc.parseReview('```json\n{"verdict":"adjust","figure":900,"low":800,"high":1100,"confidence":"high","summary":"A bit lower.","reasons":["slow week"],"watch":["holiday"]}\n```', base);
  assert.deepEqual([r.verdict, r.figure, r.low, r.high, r.confidence], ["adjust", 900, 800, 1100, "high"]);
  const floored = fc.parseReview('{"verdict":"adjust","figure":100,"low":50,"high":200}', base);
  assert.deepEqual([floored.figure, floored.low, floored.high], [400, 400, 400]);
  assert.equal(fc.parseReview('{"verdict":"confirm","figure":1000}', base).verdict, "confirm");
  assert.equal(fc.parseReview("not json", base), null);
  assert.equal(fc.parseReview('{"figure":"lots"}', base), null);
});

// ---- Seeded shop ---------------------------------------------------------------
const today = fc.todayLocal();
for (let i = 1; i <= 70; i++) {
  const day = fc.addDays(today, -i);
  const payload = { number: "INV-T" + i, invoiceDate: day, billTo: { name: "Forecast Fake (test)" }, items: [{ description: "Screen", qty: 1, rate: 200 }], ticketIds: [] };
  await db.query("INSERT INTO custom_invoices (id, token, payload, created_at) VALUES ($1, $2, $3::jsonb, now())", ["INV-T" + i, "tok-" + i, JSON.stringify(payload)]);
  if (i % 7 === 0) await db.query("INSERT INTO expenses (id, date, category, vendor, amount) VALUES ($1, $2::date, 'Parts', 'Fake Supplier', 350)", ["EXP-T" + i, day]);
}

await test("salesForecast: invoiced run rate, profitability and months", async () => {
  const out = await fc.salesForecast({ horizon: "nextMonth", basis: "invoiced" });
  assert.equal(out.basis, "invoiced");
  assert.equal(Math.round(out.method.dailyRunRate), 200);
  assert.equal(out.forecast.actualToDate, 0);
  assert.equal(Math.round(out.forecast.figure), 200 * out.period.days);
  assert.equal(out.forecast.confidence, "high");
  assert.ok(out.profitability.averageDailyExpenses > 0);
  assert.equal(out.profitability.projectedNetProfit, Math.round((out.forecast.figure - out.profitability.projectedExpenses) * 100) / 100);
  assert.equal(out.months.length, 7);
  assert.equal(out.months.at(-1).partial, true);
  assert.equal(out.weekly.length, 26);
  const repairs = await fc.salesForecast({ horizon: "thisWeek", basis: "repairs" });
  assert.equal(repairs.forecast.figure, 0, "no picked-up repairs → nothing to project");
  assert.equal(repairs.forecast.confidence, "low");
});

// ---- Endpoint and permissions --------------------------------------------------
const ownerCredential = (await call(intake, { action: "registerBrowser" })).payload.credential;
const staffCredential = (await call(intake, { action: "registerBrowser" })).payload.credential;
await call(intake, { action: "setOwnerPin", newOwnerPin: "9876" }, ownerCredential);
const ownerDevice = (await call(intake, { action: "deviceAccess" }, ownerCredential)).payload.deviceId;
await call(intake, { action: "updateDevice", id: ownerDevice, hidden: [], ownerPin: "9876" }, ownerCredential);
await config.saveOrinSettings({ provider: "anthropic" });

await test("endpoint: owner only", async () => {
  const staff = await call(orinApi, { action: "forecast", horizon: "thisMonth" }, staffCredential);
  assert.equal(staff.status, 403);
  const wrong = await call(orinApi, { action: "forecast", ownerPin: "0000" }, ownerCredential);
  assert.equal(wrong.payload.ok, false);
  const ok = await call(orinApi, { action: "forecast", horizon: "thisMonth", basis: "invoiced", ownerPin: "9876" }, ownerCredential);
  assert.equal(ok.payload.ok, true, ok.payload.error);
  assert.equal(ok.payload.forecast.period.horizon, "thisMonth");
  assert.equal(ok.payload.sorin.available, true);
  assert.equal(ok.payload.sorin.models.fast, "claude-haiku-5-5");
});

await test("endpoint: Sorin reviews with the selected model and is budgeted", async () => {
  const seen = [];
  fc.setForecastSessionFactory((provider, args) => ({
    requestSize: () => ({ system: args.system, messages: args.history }),
    async turn({ model, onText, onStart }) {
      seen.push({ provider, model, tools: args.tools, content: args.history[0].content });
      onStart();
      onText('{"verdict":"adjust","figure":5000,"low":4500,"high":5600,"confidence":"medium","summary":"Slightly lower than the baseline.","reasons":["Recent weeks flat"],"watch":["Holiday closures"]}');
      return { stop: "end", calls: [], model, usage: { input_tokens: 1500, output_tokens: 120 } };
    },
  }));
  const res = await call(orinApi, { action: "forecastReview", horizon: "nextMonth", basis: "invoiced", note: "Closed 1 Jan", ownerPin: "9876" }, ownerCredential);
  assert.equal(res.payload.ok, true, res.payload.error);
  assert.equal(res.payload.review.figure, 5000);
  assert.equal(res.payload.review.verdict, "adjust");
  assert.equal(res.payload.review.model, "claude-haiku-5-5");
  assert.deepEqual(seen[0].tools, []);
  assert.match(seen[0].content, /Closed 1 Jan/);
  const usage = await db.query("SELECT feature, status, model FROM orin_usage WHERE feature = 'forecast'");
  assert.equal(usage.rows.length, 1);
  assert.equal(usage.rows[0].status, "settled");
  // Think harder uses the Advanced model.
  const hard = await call(orinApi, { action: "forecastReview", horizon: "nextMonth", thinkHarder: true, ownerPin: "9876" }, ownerCredential);
  assert.equal(hard.payload.review.model, "claude-sonnet-5-5");
  // Switched off → a clear message, baseline still available.
  await config.saveOrinSettings({ enabled: false });
  const off = await call(orinApi, { action: "forecastReview", horizon: "nextMonth", ownerPin: "9876" }, ownerCredential);
  assert.equal(off.payload.ok, false);
  assert.match(off.payload.error, /switched off/);
  const base = await call(orinApi, { action: "forecast", horizon: "nextMonth", ownerPin: "9876" }, ownerCredential);
  assert.equal(base.payload.ok, true);
  assert.equal(base.payload.sorin.available, false);
  await config.saveOrinSettings({ enabled: true });
});

await test("endpoint: confirm, replace, track actuals, delete", async () => {
  const first = await call(orinApi, { action: "forecastConfirm", horizon: "thisMonth", basis: "invoiced", figure: 6000, source: "baseline", ownerPin: "9876" }, ownerCredential);
  assert.equal(first.payload.ok, true, first.payload.error);
  assert.equal(first.payload.confirmed.length, 1);
  const again = await call(orinApi, { action: "forecastConfirm", horizon: "thisMonth", basis: "invoiced", figure: 6500, source: "sorin", review: { figure: 6500, verdict: "adjust", model: "claude-haiku-5-5", summary: "ok" }, note: "promo", ownerPin: "9876" }, ownerCredential);
  const list = again.payload.confirmed;
  assert.equal(list.length, 1, "same period + measure replaces");
  assert.equal(list[0].confirmed, 6500);
  assert.equal(list[0].sorin.model, "claude-haiku-5-5");
  assert.equal(list[0].status, "in progress");
  assert.ok(list[0].actual >= 0);
  const bad = await call(orinApi, { action: "forecastConfirm", horizon: "thisMonth", figure: "abc", ownerPin: "9876" }, ownerCredential);
  assert.equal(bad.payload.ok, false);
  await call(orinApi, { action: "forecastConfirm", horizon: "nextWeek", basis: "repairs", figure: 900, ownerPin: "9876" }, ownerCredential);
  const both = await call(orinApi, { action: "forecast", horizon: "thisMonth", ownerPin: "9876" }, ownerCredential);
  assert.equal(both.payload.confirmed.length, 2);
  assert.equal(both.payload.confirmed.find((f) => f.basis === "repairs").status, "upcoming");
  const del = await call(orinApi, { action: "forecastDelete", id: list[0].id, ownerPin: "9876" }, ownerCredential);
  assert.equal(del.payload.confirmed.length, 1);
});

await test("forecast chat carries context forward and only revises the figure when needed", async () => {
  const owner = (payload) => call(orinApi, { horizon: "thisWeek", basis: "invoiced", ownerPin: "9876", ...payload }, ownerCredential);
  const { forecast: base } = (await owner({ action: "forecast" })).payload;
  const { from, to } = base.period;
  const request = { action: "forecastReview", period: { from, to } };
  const seen = [];
  const replies = [
    { answer: "What dates do the ads run?", assumptions: ["TikTok ads for Pixel repairs"], forecast: null },
    { answer: "I included your estimated lift in the outlook.", assumptions: ["TikTok ads through Sunday; owner estimates additional sales of $400"], forecast: { verdict: "adjust", figure: base.forecast.figure + 400, low: 0, high: base.forecast.figure + 1000, confidence: "low" } },
    { answer: "The estimate depends on how many repairs are actually invoiced.", forecast: null },
  ];
  fc.setForecastSessionFactory((provider, args) => ({
    requestSize: () => ({ system: args.system, messages: args.history }),
    async turn({ model, onText, onStart }) {
      seen.push({ provider, model, evidence: JSON.parse(args.history[0].content) });
      onStart();
      onText(JSON.stringify(replies.shift()));
      return { stop: "end", calls: [], model, usage: { input_tokens: 1000, output_tokens: 80 } };
    },
  }));
  const question = "We are running TikTok ads for Pixel repairs.";
  const first = (await owner({ ...request, message: question })).payload;
  assert.equal(first.answer, "What dates do the ads run?");
  assert.equal(first.review, null);
  assert.deepEqual(first.assumptions, ["TikTok ads for Pixel repairs"]);
  const second = (await owner({ ...request, message: "Through Sunday. Include an estimated $400 of additional sales.", history: [{ question, answer: first.answer }], assumptions: first.assumptions, thinkHarder: true })).payload;
  assert.equal(second.review.figure, base.forecast.figure + 400);
  assert.equal(second.review.low, base.forecast.actualToDate);
  assert.equal(second.review.model, "claude-sonnet-5-5");
  assert.equal(seen[1].evidence.shopData.salesMeasure, "Sales invoiced");
  assert.equal(seen[1].evidence.shopData.period.from, from);
  assert.equal(seen[1].evidence.earlierDiscussion[0].answer, first.answer);
  assert.deepEqual(seen[1].evidence.priorAssumptions, first.assumptions);
  const third = (await owner({ ...request, message: "How certain is that?", assumptions: second.assumptions })).payload;
  assert.equal(third.review, null);
  assert.deepEqual(third.assumptions, second.assumptions);
  assert.match((await owner({ ...request, period: { from: "2001-01-01", to }, message: "Revise it" })).payload.error, /period changed/);
  assert.match((await owner({ ...request, message: "   " })).payload.error, /Enter a message/);
  assert.equal((await call(orinApi, { ...request, message: question }, staffCredential)).status, 403);
  assert.equal(seen.length, 3, "invalid and unauthorized requests never call a model");
  fc.setForecastSessionFactory(null);
});

await test("Sorin chat tool: owner + accounting only", async () => {
  const owner = { role: "owner", hidden: [], deviceId: ownerDevice, canSeeMoney: true, perms: (await config.getOrinSettings()).permissions };
  assert.ok(toolsFor(owner).some((t) => t.name === "sales_forecast"));
  assert.ok(!toolsFor({ ...owner, role: "employee" }).some((t) => t.name === "sales_forecast"));
  assert.ok(!toolsFor({ ...owner, hidden: ["accounting"] }).some((t) => t.name === "sales_forecast"));
  const r = await runTool("sales_forecast", { horizon: "nextMonth" }, owner);
  assert.equal(r.isError, false, r.content);
  const parsed = JSON.parse(r.content);
  assert.equal(parsed.period.horizon, "nextMonth");
  assert.equal(parsed.recentWeeks.length, 8);
  const denied = await runTool("sales_forecast", {}, { ...owner, role: "employee" });
  assert.equal(denied.isError, true);
});

console.log(`\nforecast: ${passed} passed`);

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
  assert.equal(res.payload.review.figure, res.payload.forecast.forecast.figure, "unverified model figures resolve to the statistical estimate");
  assert.equal(res.payload.review.verdict, "confirm");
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
  const shiftDay = (offset) => new Date(Date.parse(from + "T12:00:00Z") + offset * 86400000).toISOString().slice(0, 10);
  const previousWeek = { from: shiftDay(-7), to: shiftDay(-1) };
  await db.query(`INSERT INTO predictive_forecasts (basis, period_from, period_to, cutoff, model_version, generated_at, prediction)
    VALUES ('invoiced', $1, $2, $3, 'review-test', $4, '{"figure":14000}'),
           ('invoiced', $1, $2, $1, 'review-test', $5, '{"figure":99999}')`,
  [previousWeek.from, previousWeek.to, shiftDay(-8), shiftDay(-8) + "T12:00:00Z", previousWeek.from + "T12:00:00Z"]);
  const loaded = (await owner({ action: "forecast" })).payload;
  assert.equal(loaded.comparisons.lastWeek.forecast, 14000, "the page sees the automatic forecast");
  assert.equal(loaded.comparisons.lastWeek.difference, loaded.comparisons.lastWeek.actual - 14000);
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
  assert.equal(second.review.figure, base.forecast.figure);
  assert.equal(second.review.low, base.forecast.low);
  assert.equal(second.review.model, "claude-sonnet-5-5");
  const lastWeek = seen[1].evidence.shopData.savedForecastComparisons.lastWeek;
  assert.equal(lastWeek.forecast, 14000, "uses the saved pre-week prediction");
  assert.equal(lastWeek.status, "complete");
  assert.equal(lastWeek.actual, base.weekly.at(-1).total);
  assert.equal(lastWeek.difference, lastWeek.actual - 14000);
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
  await db.exec("DELETE FROM predictive_forecasts WHERE model_version = 'review-test'");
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

await test("rolling backtests select validated methods and gate sparse evidence", async () => {
  const { selectForecast, projectRange } = await import("../lib/predictive/statistics.js");
  const repeating = Array.from({ length: 196 }, (_, i) => [0, 90, 160, 150, 230, 190, 90][i % 7]);
  const model = selectForecast(repeating, 7, { active: [true, false, true, true, true, true, true], window: 1 });
  assert.equal(model.method, "seasonal");
  assert.equal(model.daily[1], 0, "explicit closures remove future expected demand");
  assert.ok(model.backtest.some((s) => s.method === "arima"));
  assert.ok(model.backtest.find((s) => s.method === model.method).mae < model.backtest.find((s) => s.method === "mean").mae);
  assert.ok(projectRange(model, 500, 6).high >= 500);
  assert.equal(selectForecast(Array(90).fill(0), 7).available, false);
  assert.equal(selectForecast([1, 1, 1], 7, { sparse: true }).available, false);
  assert.deepEqual(selectForecast(Array.from({length: 84}, (_, i) => i % 9 === 0 ? 1 : 0), 21, { sparse: true }).backtest.map((s) => s.method), ["mean", "croston", "sba", "tsb"]);
});

await test("predictive settings, analytics, cash simulation and scored vintages use owner permissions", async () => {
  const owner = (body) => call(orinApi, { ...body, ownerPin: "9876" }, ownerCredential);
  assert.equal((await call(orinApi, { action: "predictiveOverview" }, staffCredential)).status, 403);
  assert.equal((await call(orinApi, { action: "predictiveRestock" }, staffCredential)).status, 403);
  assert.equal((await call(orinApi, { action: "savePredictiveSettings", settings: {} }, staffCredential)).status, 403);
  const input = { revenueTarget: 90000, profitTarget: 50000, payrollReserve: 300, otherCommitments: 0, supplierCommitments: 0, openDays: [1,2,3,4,5,6] };
  assert.equal((await owner({ action: "savePredictiveSettings", settings: input })).payload.settings.payrollReserve, 300);
  assert.equal(Number((await db.query("SELECT COUNT(*) AS total FROM predictive_audit WHERE action = 'settings_updated'")).rows[0].total), 1);
  for (let i = 1; i <= 45; i++) {
    const day = fc.addDays(today, -i) + "T15:00:00Z";
    await db.query("INSERT INTO bank_transactions(id, occurred_at, kind, amount, account_type) VALUES ($1,$3,'deposit',100,'bank'),($2,$3,'withdrawal',40,'cash')", ["PI-IN-"+i,"PI-OUT-"+i,day]);
  }
  const overview = (await owner({ action: "predictiveOverview", basis: "invoiced" })).payload;
  assert.equal(overview.ok, true, overview.error);
  assert.equal(overview.cash.actual.liquid, 2700);
  assert.ok(overview.cash.safeToSpend < overview.cash.actual.liquid - 300);
  assert.ok(overview.target.revenue.predictedShortfall > 0);
  assert.ok(overview.risks.risks.some((r) => r.code === "sales_target"));
  assert.equal(overview.pipeline.evaluation.collection.brier, null);
  const scenario = (await owner({ action: "predictiveScenario", scenario: { inventory: 300, advertising: 150, payroll: 50 } })).payload.scenario;
  assert.equal(scenario.estimatedCashDelta, -500);
  assert.equal(scenario.projectedBalance, scenario.baselineProjectedBalance - 500);
  const toolResult = JSON.parse((await runTool("simulate_financial_decision", { inventory: 500 }, ownerCtxForPredictive())).content);
  assert.equal(toolResult.estimatedCashDelta, -500);
  const unavailable = await owner({ action: "predictiveScenario", scenario: { priceChangePercent: 10 } });
  assert.equal(unavailable.payload.ok, false);
  const forecast = await fc.salesForecast({ basis: "invoiced", horizon: "today", now: new Date(fc.addDays(today, -2) + "T16:00:00Z") });
  await fc.saveForecastVintage(forecast);
  await fc.saveForecastVintage(forecast);
  const { assessCompletedForecasts, forecastAccuracy } = await import("../lib/predictive/monitor.js");
  assert.equal(await assessCompletedForecasts(), 1);
  assert.equal(await assessCompletedForecasts(), 0);
  const accuracy = await forecastAccuracy({ basis: "invoiced" });
  assert.equal(accuracy.assessed, 1);
  assert.equal(accuracy.recent[0].actual, 200);
  assert.equal(accuracy.metrics[0].samples, 1);
  assert.ok(namesForTools(ownerCtxForPredictive()).includes("simulate_financial_decision"));
  assert.ok(!namesForTools({ ...ownerCtxForPredictive(), hidden: ["accounting"] }).includes("simulate_financial_decision"));
  assert.ok(!namesForTools({ role: "employee", hidden: [] }).includes("get_revenue_forecast"));
});

function ownerCtxForPredictive() { return { role: "owner", hidden: [] }; }
function namesForTools(ctx) { return toolsFor(ctx).map(({name}) => name); }

await test("restock uses exact movements and does not treat backorders as available", async () => {
  const { rankInventoryDemand } = await import("../lib/predictive/restock.js");
  const item = { key: "screen", section: "SCREENS", device: "Test model", quantity: 1 };
  const movements = Array.from({length: 84}, (_, i) => ({ inventory_item_key: item.key, day: fc.addDays(today, i-84), units: i % 5 ? 0 : 1 }));
  const orders = Array.from({length: 5}, (_, i) => ({ inventoryItemKey: item.key, status:"arrived", orderedAt: fc.addDays(today, i-110), arrivedAt: fc.addDays(today, i-102), unitCost: 50 }));
  orders.push({ inventoryItemKey: item.key, status: "backordered", quantity: 12 });
  const result = rankInventoryDemand({ items: [item], movements, orders, settings: { inventoryBudget: 100 }, today, days: 21 });
  const [suggestion] = result.recommendations;
  assert.ok(suggestion.reorder > 0);
  assert.equal(suggestion.onOrder, 0);
  assert.equal(suggestion.backordered, 12);
  assert.ok(suggestion.cost > 0);
  assert.equal(suggestion.expectedReturn, null);
});

await test("repair probability uses matured status cohorts and separates profits from collection cash", async () => {
  const old = fc.addDays(today, -125);
  await db.query(`
    INSERT INTO tickets (id, device, issues, status, repair_cost, parts_check, created_at, picked_up_at)
    SELECT 'PI-R-' || n, 'Test Pixel', 'Screen', CASE WHEN n % 2 = 0 THEN 'Picked Up' ELSE 'Cancelled' END,
      450, 'none', $1::date + n, CASE WHEN n % 2 = 0 THEN $1::date + n + 3 END
    FROM generate_series(1,72) AS n`, [old]);
  await db.query(`
    INSERT INTO ticket_versions (ticket_id, version_number, snapshot, change_summary, change_type, created_at)
    SELECT id, 1, '{"status":"Received","device":"Test Pixel","issues":"Screen","amountPaid":0}', 'Synthetic check-in', 'create', created_at
    FROM tickets WHERE id LIKE 'PI-R-%'`);
  await db.query(`INSERT INTO tickets (id, device, issues, status, repair_cost, parts_check, amount_paid, created_at)
    VALUES ('PI-CURRENT', 'Test Pixel', 'Screen', 'Received', 450, 'none', 50, now() - INTERVAL '1 day')`);
  const { repairCompletionPredictions } = await import("../lib/predictive/pipeline.js");
  const data = await repairCompletionPredictions({ days: 14 });
  const example = data.repairs.find(({ id }) => id === "PI-CURRENT");
  assert.ok(example.sample >= 30);
  assert.ok(example.completionProbability > 0.4 && example.completionProbability < 0.6);
  assert.ok(example.weightedProfit > example.weightedCash, "cash excludes the recorded deposit");
  assert.ok(data.evaluation.completion.brier > 0);
});

await test("the existing daily job can assess forecasts and deduplicate risk snapshots", async () => {
  const { runPredictiveMaintenance } = await import("../lib/predictive/monitor.js");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => String(url).startsWith("https://docs.google.com/spreadsheets/")
    ? new Response("SCREENS\nDevice,Quality,Quantity\nSynthetic SKU,OLED,2\n") : originalFetch(url, options);
  try {
    const first = await runPredictiveMaintenance();
    assert.equal(first.failures, 0);
    assert.ok(first.risks > 0);
    const repeated = await runPredictiveMaintenance();
    assert.equal(repeated.reused, true);
    const result = await call(orinApi, { action: "briefing", ownerPin: "9876" }, ownerCredential);
    assert.ok(result.payload.briefing.sections.some((section) => section.key === "predictive"));
    const staff = await call(orinApi, { action: "briefing" }, staffCredential);
    assert.ok(!staff.payload.briefing.sections.some((section) => section.key === "predictive"));
    const now = new Date();
    const sunday = new Date(fc.todayLocal(now) + "T12:00:00Z");
    sunday.setUTCDate(sunday.getUTCDate() + (7 - sunday.getUTCDay()));
    const sundayRun = await runPredictiveMaintenance({ now: sunday });
    assert.equal(sundayRun.failures, 0);
    const next = fc.resolveHorizon("nextWeek", fc.todayLocal(sunday));
    const saved = await db.query("SELECT basis FROM predictive_forecasts WHERE period_from = $1 AND period_to = $2 ORDER BY basis", [next.from, next.to]);
    assert.ok(saved.rows.some(row => row.basis === "invoiced"));
    assert.ok(saved.rows.some(row => row.basis === "repairs"));
    const followingMonday = fc.addDays(next.to, 1);
    const { lastWeek } = await fc.savedForecastComparisons({ basis: "invoiced", period: next, today: followingMonday });
    assert.equal(lastWeek.source, "automatic forecast");
    assert.equal(lastWeek.status, "complete");
    assert.equal(lastWeek.difference, lastWeek.actual - lastWeek.forecast);
  } finally { globalThis.fetch = originalFetch; }
});

await test("cash plan reconciles protected funding, future obligations, and pending settlements", async () => {
  const owner = (body) => call(orinApi, { ...body, ownerPin: "9876" }, ownerCredential);
  const tomorrow = fc.addDays(today, 1);
  assert.equal((await call(orinApi,{action:"cashIntelligence"},staffCredential)).status,403);
  assert.equal((await call(orinApi,{action:"saveCashPlan"},staffCredential)).status,403);
  assert.equal((await runTool("get_cash_recovery_plan",{}, {role:"employee",hidden:[]})).isError,true);
  await db.query("INSERT INTO custom_orders(id,item,amount) VALUES ('fund-test','Pixel screen',650)");
  await db.query("INSERT INTO card_payments(id,taken_at,settles_at,gross,fee) VALUES ('pending-test',now(),now()+interval '1 day',500,20)");
  const save=async (kind,id,value)=>{
    const result=await owner({action:"saveCashPlan",input:{kind,id,value}});
    assert.equal(result.payload.ok,true,result.payload.error);
  };
  await save("settings","default",{days:14,reserve:500});
  await save("obligation","payroll-test",{label:"Salaries",next:tomorrow,amount:2500,cadence:30,flexible:false});
  await config.saveOrinSettings({supplierMail:{rate:7.2}});
  await save("funding","fund-test",{usd:100,supplierFeesUsd:0,shipping:24,duty:20,processing:0,contingency:0,price:1300,due:tomorrow});
  const first=(await owner({action:"cashIntelligence",days:7})).payload;
  assert.equal(first.ok,true,first.error);
  const f=first.flow;
  assert.equal(f.pendingCards,480);
  assert.equal(f.unrestricted,f.actual.liquid-650);
  assert.equal(f.funding.orders.find(o=>o.id==="fund-test").quote.landed,764);
  assert.equal(f.funding.additionalCapital,114);
  assert.equal(f.daily[0].scheduledOut,2614);
  assert.equal(f.safeToSpend,0);
  assert.ok(f.financialRisks.some(r=>r.code==="reserve_gap"));
  const result=(await owner({action:"predictiveScenario",days:7,scenario:{inventory:250,fxIncreasePercent:10}})).payload;
  assert.equal(result.ok,true,result.error);
  assert.equal(result.scenario.estimatedCashDelta,-322);
  assert.equal(result.scenario.rows[0].revised,f.daily[0].expected-322);
  // A monthly obligation already in the spending history is removed from the
  // baseline (2,500 × 12 / 365 a day) so the dated payment is not double counted.
  assert.equal(f.baseline.coveredDaily,82.19);
  assert.ok(f.history.length>0 && f.history.at(-1).balance===f.unrestricted, "past balances meet today's figure");
  await save("obligation","payroll-test",{label:"Salaries",next:tomorrow,amount:2500,cadence:30,flexible:false,inHistory:false});
  const fresh=(await owner({action:"cashIntelligence",days:7})).payload.flow;
  assert.equal(fresh.baseline.coveredDaily,0);
  assert.ok(fresh.daily[1].outflow>f.daily[1].outflow, "a new cost leaves the baseline untouched");
  await db.query("UPDATE bank_transactions SET amount=amount+100 WHERE id='PI-IN-1'");
  assert.equal((await owner({action:"cashIntelligence",days:7})).payload.flow.unrestricted,f.unrestricted+100);
});

await test("cash assumptions, recurring expenses and incremental recovery use reproducible calculations", async () => {
  const {expensePatterns,obligationTimeline,recovery,project}=await import("../lib/financial/core.js");
  const entries=["2026-01-31","2026-02-28","2026-03-31"].map((day,id)=>({id,day,amount:950,category:"Rent",vendor:"Landlord"}));
  const patterns=expensePatterns(entries,"2026-04-02");
  assert.deepEqual(patterns.candidates.map(c=>[c.amount,c.cadence,c.next,c.mandatory]),[[950,30,"2026-04-30",true]]);
  assert.equal(obligationTimeline([{next:"2026-01-31",cadence:30}],"2026-02-01","2026-04-01")[1].day,"2026-03-31");
  const day="2026-04-03";
  // A confirmed obligation is paid on top of routine spending; the caller has
  // already removed any part of it that sits in the historical baseline.
  const model=project({opening:5000,reserve:500,historyReady:true,daily:[{day,expectedIn:600,lowIn:450,expectedOut:200,highIn:800,highOut:250,lowOut:180}],confirmed:[],obligations:[{day,amount:4000,flexible:true}]});
  assert.equal(model.rows[0].conservative,5000+450-250-4000);
  assert.equal(model.rows[0].expected,5000+600-200-4000);
  assert.equal(model.rows[0].optimistic,5000+800-180-4000);
  assert.equal(model.rows[0].deferrable,4000);
  assert.equal(model.lowest,1200);
  assert.equal(model.safe,700);
  assert.equal(model.belowReserve,null);
  // Future-dated ledger entries still replace the overlapping baseline.
  const ledger=project({opening:1000,reserve:500,historyReady:true,daily:[{day,expectedIn:0,expectedOut:200,highIn:0,highOut:250,lowOut:180}],confirmed:[{day,inflow:0,outflow:600}],obligations:[]});
  assert.equal(ledger.rows[0].expected,400);
  assert.equal(ledger.belowReserve,day);
  assert.equal(recovery([{day,amount:1000,probability:0.8,kind:"Recover receivable"}],model.rows,250,day).remainingGap,50);
  // History ends yesterday: day 1 of a cash projection is tomorrow, and a
  // weekday that never takes money is forecast low (shrunk toward even).
  const {projectedFlow}=await import("../lib/predictive/finance.js");
  const len=84, closed=(len+1)%7;
  const takings=Array.from({length:len},(_,i)=>i%7===closed?0:100);
  const flow=projectedFlow(takings,14,[]);
  assert.equal(flow.daily.length,14);
  assert.ok(flow.daily[0]<flow.daily[1]/3, "tomorrow is the closed weekday");
  assert.ok(Math.abs(flow.daily[7]-flow.daily[0])<0.01, "the pattern repeats weekly");
  assert.ok(Math.abs(flow.estimate-1200)<60, "two weeks of six 100 days");
  const masked=projectedFlow(takings,14,Array.from({length:14},(_,i)=>i%7!==0));
  assert.equal(masked.daily[0],0);
  const {dailyShare}=await import("../lib/financial/core.js");
  assert.equal(Math.round(dailyShare({amount:3650,cadence:30})*100)/100,120);
  assert.equal(dailyShare({amount:700,cadence:7}),100);
  assert.equal(dailyShare({amount:700,cadence:0}),0);
});

console.log(`\nforecast: ${passed} passed`);

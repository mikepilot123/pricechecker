// Sorin sends a question with the tools it's likely to need (lib/orin/tool-areas.js)
// and can load the rest itself. No model or network calls.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.ANTHROPIC_API_KEY = "test-key-not-real";
process.env.OPENAI_API_KEY = "test-key-not-real";
delete process.env.ORIN_ALL_TOOLS;
const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));

const config = await import("../lib/orin/config.js");
const agent = await import("../lib/orin/agent.js");
const { ORIN_TOOLS, toolsFor } = await import("../lib/orin/tools.js");
const { CORE_TOOLS, TOOL_AREAS, AREA_NAMES, LOAD_TOOLS, chooseAreas, toolLoader } = await import("../lib/orin/tool-areas.js");
const { changeIntentOf } = await import("../lib/orin/change-tools.js");
const { createAnthropicSession } = await import("../lib/orin/providers/anthropic.js");
const { createOpenAiSession } = await import("../lib/orin/providers/openai.js");
const { createOpenRouterSession } = await import("../lib/orin/providers/openrouter.js");
const { createGeminiSession } = await import("../lib/orin/providers/gemini.js");

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }
let script = [];
let seen = [];
function fakeStream(params) {
  seen.push(structuredClone(params));
  const turn = script.shift() || { text: "(no script)" };
  const handlers = {};
  return {
    on(event, cb) { (handlers[event] ||= []).push(cb); return this; },
    abort() {},
    async finalMessage() {
      if (turn.text) (handlers.text || []).forEach((cb) => cb(turn.text));
      return {
        model: params.model, role: "assistant", stop_reason: turn.tools ? "tool_use" : "end_turn",
        content: [...(turn.text ? [{ type: "text", text: turn.text }] : []), ...(turn.tools || []).map((t, i) => ({ type: "tool_use", id: `tu_${seen.length}_${i}`, name: t.name, input: t.input || {} }))],
        usage: { input_tokens: 2000, output_tokens: 300 },
      };
    },
  };
}
agent.setOrinClientFactory(() => ({ messages: { stream: fakeStream }, beta: { messages: { stream: fakeStream } } }));
await config.saveOrinSettings({ provider: "anthropic" });
const perms = config.normalizeOrinSettings({ permissions: { bankTransaction: "owner" } }).permissions;
const owner = { role: "owner", hidden: [], deviceId: "d-owner", canSeeMoney: true, allowNotes: true, allowExpenses: true, perms, ciAllowed: true };
const staff = { ...owner, role: "employee", deviceId: "d-staff", hidden: ["dashboard", "targets", "accounting", "partsOrders"], ciAllowed: false };
const all = toolsFor(owner);
const sentTools = (i = -1) => seen.at(i).tools.map((t) => t.name);
const ask = (question, extra = {}) => { seen = []; return agent.askOrin({ question, ctx: owner, ...extra }); };

await test("every tool can be reached: it's always sent or it's in an area, and no area names a tool that isn't there", () => {
  const reachable = new Set([...CORE_TOOLS, ...Object.values(TOOL_AREAS).flat()]);
  assert.deepEqual(ORIN_TOOLS.map((t) => t.name).filter((name) => !reachable.has(name)), [], "add new tools to an area in tool-areas.js");
  const real = new Set(ORIN_TOOLS.map((t) => t.name));
  assert.deepEqual([...reachable].filter((name) => !real.has(name)), []);
});

await test("the way people ask gets the tool it needs from the start", () => {
  for (const [question, tool] of [
    ["how much for an iphone 14 screen", "price_lookup"], ["what's Vanessa's number?", "customer_history"], ["which repairs are open", "work_in_progress"],
    ["mark Kobe's iPhone as repaired", "set_repair_status"], ["Lynelle is done, move David to tomorrow 9am", "update_appointment"], ["give Kobe until Friday", "set_repair_due_date"],
    ["I paid Ainsley 350 for the iPhone screen", "log_expense"], ["petrol 150", "log_expense"], ["log these: Ainsley 350 screen, 60 cash for stationery", "log_expenses"],
    ["change today's Ainsley expense to 340", "draft_expense_update"], ["how much did we make this month", "business_summary"], ["who owes us money?", "outstanding_balances"],
    ["what happens if I spend 5000 on stock", "simulate_financial_decision"], ["what should we restock", "get_smart_restock_recommendations"], ["add 3 S21 batteries", "update_inventory"],
    ["the S22 LCD should be 650 now", "update_price"], ["set iPhone 14 battery to 450", "update_price"], ["merge Apple into iPhone on the prices", "merge_price_categories"],
    ["invoice Kobe for the screen", "draft_invoice"], ["send Rivaldo his invoice", "send_invoice_email"], ["remind me to call Sandra tomorrow", "create_reminder"],
    ["Kobe paid $300 cash for the charging port", "draft_repair_payment"], ["new repair: Vanessa, iPhone 13, black, cracked screen", "draft_checkin"], ["what did Sandra say on WhatsApp", "customer_conversation"],
    ["new lead: Joel wants an iPad Air screen", "create_lead"], ["tick off number 3", "set_agenda_item_done"], ["update Tier 1's WhatsApp to 868 555 1234", "update_supplier_contact"],
    ["have we seen an iPhone 12 with no backlight before", "retrieve_repair_knowledge"], ["withdraw 500 from the bank for rent", "draft_bank_transaction"],
  ]) {
    const areas = chooseAreas({ text: question, changeIntent: changeIntentOf(question) });
    assert.ok(toolLoader(all, areas).has(tool), `"${question}" needs ${tool}; opened ${areas}`);
  }
});

await test("a lookup is sent with a fraction of the tools; an unclear message gets them all", () => {
  const size = (question) => JSON.stringify(toolLoader(all, chooseAreas({ text: question, changeIntent: changeIntentOf(question) })).tools).length;
  const full = JSON.stringify(all).length;
  assert.ok(size("how much for an iphone 14 screen") < full / 4);
  assert.ok(size("which repairs are open") < full / 3);
  assert.equal(chooseAreas({ text: "sort that thing out", changeIntent: true }).length, AREA_NAMES.length);
  assert.equal(chooseAreas({ text: "petrol 150" }).length, AREA_NAMES.length);
});

await test("only permitted tools are listed or loaded", () => {
  const loader = toolLoader(toolsFor(staff), AREA_NAMES);
  const permitted = new Set(toolsFor(staff).map((t) => t.name));
  assert.ok(loader.tools.every((t) => t.name === LOAD_TOOLS || permitted.has(t.name)));
  assert.ok(!loader.permitted.includes("forecasts") && !loader.permitted.includes("expenses"));
  assert.doesNotMatch(loader.tools.find((t) => t.name === LOAD_TOOLS).description, /log_expense|cash_position|sales_forecast/);
  assert.deepEqual(loader.open(["expenses"]), []);
});

await test("the model loads an area it's missing, uses it next step, and loading isn't counted or shown as a lookup", async () => {
  script = [{ tools: [{ name: LOAD_TOOLS, input: { areas: ["agenda"] } }] }, { tools: [{ name: "agenda", input: {} }] }, { text: "Nothing on the agenda." }];
  const events = [];
  const r = await ask("how much for an iphone 14 screen", { emit: (e) => events.push(e) });
  assert.ok(!sentTools(0).includes("agenda"));
  assert.ok(sentTools(1).includes("agenda"));
  assert.deepEqual(sentTools(1).slice(0, sentTools(0).length), sentTools(0), "added at the end: the start stays the same for the prompt cache");
  assert.deepEqual(r.toolsUsed, ["agenda"]);
  assert.ok(!events.some((e) => e.type === "tool" && e.name === LOAD_TOOLS));
  // A made-up area says which ones there are.
  script = [{ tools: [{ name: LOAD_TOOLS, input: { areas: ["nonsense"] } }] }, { text: "ok" }];
  await ask("how much for an iphone 14 screen");
  assert.match(JSON.stringify(seen.at(-1).messages.at(-1)), /Name one or more of these areas/);
  // Loading over and over still ends.
  script = Array.from({ length: 40 }, () => ({ tools: [{ name: LOAD_TOOLS, input: { areas: ["agenda"] } }] }));
  await ask("how much for an iphone 14 screen", { ctx: staff });
  assert.ok(seen.length <= 10, `${seen.length} calls`);
  script = [];
});

await test("a permitted tool the model calls without loading it still runs", async () => {
  script = [{ tools: [{ name: "agenda", input: {} }] }, { text: "Nothing on the agenda." }];
  await ask("how much for an iphone 14 screen");
  assert.doesNotMatch(JSON.stringify(seen.at(-1).messages.at(-1)), /Not permitted/);
  assert.ok(sentTools().includes("agenda"));
});

await test("a follow-up starts with exactly the tools of the question before it", async () => {
  script = [{ tools: [{ name: LOAD_TOOLS, input: { areas: ["agenda"] } }] }, { text: "Which one?" }];
  const first = await ask("which repairs are open");
  const before = seen.at(-1);
  script = [{ text: "Done." }];
  await ask("the second one", { conversationId: first.conversationId });
  assert.deepEqual(seen.at(-1).tools, before.tools);
  assert.deepEqual(seen.at(-1).system, before.system);
  // A new subject is added after them.
  script = [{ text: "Which invoice?" }];
  await ask("send her the invoice", { conversationId: first.conversationId });
  assert.deepEqual(seen.at(-1).tools.slice(0, before.tools.length), before.tools);
  assert.ok(sentTools().includes("send_invoice_email"));
});

await test("when the quick model struggles, the second try gets every tool — for that question only", async () => {
  script = [{ tools: [{ name: "search_repairs", input: { query: "zz-none" } }] }, { text: "I couldn't find that repair." }, { text: "It's not in the system." }];
  const r = await ask("where is the zz repair");
  assert.equal(r.tier, "advanced");
  assert.equal(seen.at(-1).tools.length, all.length + 1);
  script = [{ text: "ok" }];
  await ask("and the yy repair", { conversationId: r.conversationId });
  assert.ok(seen.at(-1).tools.length < all.length / 2);
});

await test("ORIN_ALL_TOOLS=1 sends everything, as before", async () => {
  process.env.ORIN_ALL_TOOLS = "1";
  script = [{ text: "ok" }];
  await ask("how much for an iphone 14 screen");
  assert.deepEqual(sentTools(), toolsFor(owner).map((t) => t.name).filter((name) => sentTools().includes(name)));
  assert.ok(!sentTools().includes(LOAD_TOOLS) && seen.at(-1).tools.length > 90);
  assert.equal(seen.at(-1).system[0].text, agent.ORIN_SYSTEM_PROMPT);
  delete process.env.ORIN_ALL_TOOLS;
});

await test("every AI service can be given more tools part-way", () => {
  const [a, b] = all;
  const args = { system: "s", tools: [a], history: [{ role: "user", content: "hi" }], tier: "fast", limits: { maxTokens: 1000, effort: "low" } };
  for (const make of [createAnthropicSession, createOpenAiSession, (x) => createOpenAiSession({ ...x, tier: "advanced" }), createOpenRouterSession, createGeminiSession]) {
    const session = make(args);
    const before = JSON.stringify(session.requestSize().tools);
    session.addTools([b]);
    const { tools } = session.requestSize();
    assert.ok(!before.includes(`"${b.name}"`) && JSON.stringify(tools).includes(`"${a.name}"`) && JSON.stringify(tools).includes(`"${b.name}"`));
  }
});

console.log(`All ${passed} Sorin tool-area tests passed`);
process.exit(0);

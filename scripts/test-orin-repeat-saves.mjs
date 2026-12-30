// When a question is answered in more than one attempt, what the first attempt
// saved isn't saved again (lib/orin/repeat-guard.js) — even by a model that
// ignores its instructions. No model or network calls.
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
const gemini = await import("../lib/orin/providers/gemini.js");
const { runTool } = await import("../lib/orin/tools.js");
const { saveLedger, nextAttempt } = await import("../lib/orin/repeat-guard.js");
const { addTicketOnce, listTicketNotes } = await import("../lib/tickets.js");

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }
let script = [];
let seen = [];
function fakeStream(params) {
  seen.push(params);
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
const { permissions: perms } = config.normalizeOrinSettings({});
const owner = { role: "owner", hidden: [], deviceId: "d-owner", canSeeMoney: true, allowNotes: true, allowExpenses: true, perms };
const saved = async (vendor) => (await db.query("SELECT amount FROM expenses WHERE vendor = $1 AND deleted_at IS NULL", [vendor])).rows.length;
const log = (input) => ({ tools: [{ name: "log_expense", input }] });
/** A tool context part-way through a question, and a way to run tools in it. */
function question() {
  const ctx = { ...owner, changeIntent: true, noteIntent: true, notesWritten: 0, ledger: saveLedger() };
  return { run: async (name, input) => JSON.parse((await runTool(name, input, ctx)).content), again: () => nextAttempt(ctx.ledger) };
}

await test("an expense saved before Advanced took over isn't saved again, and its one Undo stays", async () => {
  const events = [];
  script = [log({ amount: 350, vendor: "Twice A" }), { text: "I logged it, but I couldn't find the repair to link it to." },
    log({ amount: 350, vendor: "twice a", notes: "screen" }), { text: "Logged TT$350 to Twice A." }];
  const r = await agent.askOrin({ question: "I paid Twice A 350 for the screen, log it", ctx: owner, emit: (e) => events.push(e) });
  assert.equal(r.tier, "advanced");
  assert.equal(await saved("Twice A") + await saved("twice a"), 1);
  assert.equal(events.filter((e) => e.type === "undo").length, 1);
  assert.match(JSON.stringify(seen.at(-1).messages), /Already saved earlier while answering this same question/);
});

await test("nor when an answer is redone for naming a made-up record", async () => {
  script = [log({ amount: 60, vendor: "Twice B" }), { text: "Logged TT$60 for repair #TZZ999999." }, log({ amount: 60, vendor: "Twice B" }), { text: "Logged TT$60 to Twice B." }];
  const events = [];
  await agent.askOrin({ question: "log 60 to Twice B", ctx: owner, emit: (e) => events.push(e.type) });
  assert.ok(events.includes("restart"), "the answer was redone");
  assert.equal(await saved("Twice B"), 1);
});

await test("nor when another AI service takes over part-way", async () => {
  process.env.GEMINI_API_KEY = "test-key-not-real";
  process.env.OPENAI_API_KEY = "test-key-not-real";
  await config.saveOrinSettings({ provider: "gemini" });
  let geminiCalls = 0;
  const sse = (events) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
  gemini.setGeminiFetch(async (url) => {
    if (!String(url).includes("stream")) return new Response("{}", { status: 500 });
    if (geminiCalls++) return new Response("busy", { status: 429 });
    return sse([{ candidates: [{ content: { parts: [{ functionCall: { name: "log_expense", args: { amount: 75, vendor: "Twice C" } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }]);
  });
  const realFetch = globalThis.fetch;
  const usage = { prompt_tokens: 10, completion_tokens: 5 };
  const replies = [
    [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "log_expense", arguments: "{\"amount\":75,\"vendor\":\"Twice C\"}" } }] }, finish_reason: "tool_calls" }] }, { choices: [], usage }],
    [{ choices: [{ delta: { content: "Logged TT$75 to Twice C." }, finish_reason: "stop" }] }, { choices: [], usage }],
  ];
  globalThis.fetch = async (url) => { assert.match(String(url), /api\.openai\.com/); return sse(replies.shift()); };
  try {
    const r = await agent.askOrin({ question: "log 75 to Twice C", ctx: owner });
    assert.equal(r.provider, "openai");
    assert.deepEqual(r.toolsUsed, ["log_expense", "log_expense"]);
  } finally {
    globalThis.fetch = realFetch;
    gemini.setGeminiFetch(null);
    await config.saveOrinSettings({ provider: "anthropic" });
  }
  assert.equal(await saved("Twice C"), 1);
});

await test("a list: only what's still missing is saved, and two real payments of the same amount both count", async () => {
  const q = question();
  await q.run("log_expense", { amount: 20, vendor: "List A" });
  q.again();
  const r = await q.run("log_expenses", { expenses: [{ amount: 20, vendor: "List A" }, { amount: 20, vendor: "List A" }, { amount: 30, vendor: "List B" }] });
  assert.equal(r.count, 2);
  assert.equal(r.alreadySaved.length, 1);
  assert.equal(await saved("List A"), 2);
  assert.equal(await saved("List B"), 1);
  // And the whole list again saves nothing.
  q.again();
  const repeat = await q.run("log_expenses", { expenses: [{ amount: 20, vendor: "List A" }, { amount: 20, vendor: "List A" }, { amount: 30, vendor: "List B" }] });
  assert.equal(repeat.alreadySaved.length, 3);
  assert.equal(await saved("List A"), 2);
});

await test("a different expense, a new question, or the same attempt isn't held back", async () => {
  const q = question();
  await q.run("log_expense", { amount: 45, vendor: "Free A" });
  await q.run("log_expense", { amount: 45, vendor: "Free A" });
  assert.equal(await saved("Free A"), 2, "same attempt: as before");
  q.again();
  assert.equal((await q.run("log_expense", { amount: 46, vendor: "Free A" })).saved, true);
  assert.equal((await question().run("log_expense", { amount: 45, vendor: "Free A" })).saved, true);
  assert.equal(await saved("Free A"), 4);
});

await test("one that failed the first time can be tried again", async () => {
  const q = question();
  assert.ok((await q.run("log_expense", { amount: 90, vendor: "Retry A", date: "2999-01-01" })).error);
  q.again();
  assert.equal((await q.run("log_expense", { amount: 90, vendor: "Retry A" })).saved, true);
});

await test("notes: the same note is held; a reworded one is held once, then a second real note goes through", async () => {
  const ticket = await addTicketOnce({ customerName: "Repeat Fake (test)", phone: "8680004455", device: "iPhone 13", issues: "Screen" });
  const id = (ticket.ticket || ticket).id;
  const count = async () => (await listTicketNotes(id)).filter((n) => String(n.note).startsWith("Sorin:")).length;
  const q = question();
  await q.run("add_repair_note", { repairId: id, note: "Wants the old screen back" });
  q.again();
  assert.ok((await q.run("add_repair_note", { repairId: id, note: "wants the old screen back." })).alreadySaved);
  const held = await q.run("add_repair_note", { repairId: id, note: "Frame is bent" });
  assert.equal(held.saved, false);
  assert.match(held.note, /call the tool again/);
  assert.equal(await count(), 1);
  assert.equal((await q.run("add_repair_note", { repairId: id, note: "Frame is bent" })).added, true);
  assert.equal(await count(), 2);
});

await test("reminders aren't doubled, and setting a status again still runs", async () => {
  const q = question();
  const first = await q.run("create_reminder", { title: "Order glue (repeat test)", dueAt: "tomorrow 9am" });
  assert.ok(first.id);
  q.again();
  assert.ok((await q.run("create_reminder", { title: "Order glue (repeat test)", dueAt: "tomorrow 9am" })).alreadySaved);
  const { rows } = await db.query("SELECT id FROM reminders WHERE title = 'Order glue (repeat test)'");
  assert.equal(rows.length, 1);
  assert.equal((await q.run("update_reminder", { id: first.id, title: "Order glue (repeat test)" })).alreadySaved, undefined);
});

console.log(`All ${passed} Sorin repeat-save tests passed`);
process.exit(0);

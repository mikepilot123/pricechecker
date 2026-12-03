// Sorin's predictive autocomplete (assets/orin-predict-core.js): redaction,
// tags, the end-of-day learning pass, the matcher and the Markdown copies.
// Plain code only — these tests also check nothing reaches the network.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const source = readFileSync(new URL("../assets/orin-predict-core.js", import.meta.url), "utf8");
// No network while the feature's code runs: any attempt throws.
for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "navigator"]) {
  Object.defineProperty(globalThis, name, { configurable: true, get() { throw new Error(`network access attempted: ${name}`); } });
}
vm.runInThisContext(source);
const P = globalThis.RPC_PREDICT_CORE;

let passed = 0;
function test(name, fn) { fn(); passed++; console.log("  ok  " + name); }
const DAY = 86400000;
const at = (iso) => new Date(iso).getTime();

test("sensitive details are removed before anything is saved", () => {
  assert.equal(P.redact("Card 4111 1111 1111 1111 for Kobe"), "Card [card number] for Kobe");
  assert.equal(P.redact("pay with 4111-1111-1111-1111 cvv 123"), "pay with [card number] cvv [hidden]");
  assert.equal(P.redact("Her phone is 868 555 0142"), "Her phone is 868 555 0142", "phone numbers aren't cards");
  assert.equal(P.redact("the iCloud password is Hunter2! ok"), "the iCloud password is [hidden] ok");
  assert.equal(P.redact("pw: abc123"), "pw: [hidden]");
  assert.equal(P.redact("her pin 4821 and the OTP 552 913"), "her pin [hidden] and the OTP [hidden]");
  assert.equal(P.redact("verification code is 123456"), "verification code is [hidden]");
  assert.equal(P.redact("pin the iPhone 13 price"), "pin the iPhone 13 price", "pin as a verb is fine");
});

test("requests are tagged by business from keywords", () => {
  const tags = [{ name: "Hidden Jewels", keywords: ["jewels", "necklace"] }, { name: "JQ", keywords: ["repair", "jq electronics"] }, { name: "Lace and Go", keywords: ["lace", "wig"] }];
  assert.equal(P.tagFor("Write an IG caption for the gold necklace", tags), "Hidden Jewels");
  assert.equal(P.tagFor("post for Lace and Go", tags), "Lace and Go");
  assert.equal(P.tagFor("New repair: Vanessa iPhone 13", tags), "JQ");
  assert.equal(P.tagFor("what's the weather", tags), "");
  assert.equal(P.tagFor("necklaces", [{ name: "X", keywords: ["necklace"] }]), "", "whole words only");
});

test("similar requests become a template: shared words stay, the rest become placeholders", () => {
  assert.equal(P.buildTemplate(["Write an IG caption for the gold hoop earrings", "Write an IG caption for the silver chain", "write an IG caption for the pearl set"]), "Write an IG caption for the [details]");
  assert.equal(P.buildTemplate(["Remind Kobe to collect his iPhone at 3pm", "Remind Vanessa to collect her iPhone at 11am"]), "Remind [name] to collect [details] iPhone at [time]");
  assert.equal(P.buildTemplate(["What reminders are due today?", "What reminders are due today?"]), "What reminders are due today?", "an exact repeat has no placeholders");
  assert.equal(P.buildTemplate(["hello there", "what is the total for march"]), null, "nothing in common: no template");
  assert.equal(P.jaccard(new Set(["a", "b"]), new Set(["b", "c"])), 1 / 3);
  assert.equal(P.editDistance("kitten", "sitting"), 3);
});

test("the end-of-day pass groups, scores with decay and habits, and prunes after 30 days unless pinned", () => {
  const now = new Date("2026-12-03T23:00:00");
  const entries = [
    { ts: at("2026-12-03T09:05:00"), text: "Write an IG caption for the gold hoops" },
    { ts: at("2026-12-02T09:10:00"), text: "Write an IG caption for the silver chain" },
    { ts: at("2026-12-01T09:00:00"), text: "Write an IG caption for the pearl set" },
    { ts: at("2026-11-20T17:00:00"), text: "What reminders are due today?" },
    { ts: at("2026-11-21T17:00:00"), text: "What reminders are due today?" },
    { ts: at("2026-12-03T12:00:00"), text: "a one-off question about the weather" },
    // Last used 40 days ago: learned, then pruned.
    { ts: now.getTime() - 40 * DAY, text: "Send the October stock report" },
    { ts: now.getTime() - 41 * DAY, text: "Send the October stock report" },
  ];
  const pinned = { id: "PIN1", text: "Call [name] about [device]", pinned: true, edited: true };
  const out = P.learn({ entries, templates: [pinned], now });
  const texts = out.map((t) => t.text);
  assert.ok(texts.includes("Write an IG caption for the [details]"));
  assert.ok(texts.includes("What reminders are due today?"));
  assert.ok(!texts.some((t) => /weather/.test(t)), "a one-off isn't a template");
  assert.ok(!texts.some((t) => /stock report/.test(t)), "unused for 30+ days: removed");
  assert.ok(texts.includes("Call [name] about [device]"), "pinned stays even unused");
  const ig = out.find((t) => /IG caption/.test(t.text));
  assert.equal(ig.uses, 3);
  assert.equal(ig.hours[9], 3, "habit: 9am");
  assert.ok(ig.score > out.find((t) => /reminders/.test(t.text)).score, "recent uses outweigh older ones");
  // Running again keeps the same template (same id), and a user's edit survives.
  const again = P.learn({ entries, templates: out.map((t) => (t.id === ig.id ? { ...t, text: "Write an IG caption for [product]", edited: true } : t)), now });
  const ig2 = again.find((t) => t.id === ig.id);
  assert.equal(ig2.text, "Write an IG caption for [product]", "edited text kept");
  assert.equal(again.filter((t) => /IG caption/.test(t.text)).length, 1, "not learned twice");
  // The threshold is adjustable: very strict, and the captions no longer group.
  assert.ok(!P.learn({ entries, now, options: { threshold: 0.95 } }).some((t) => /IG caption/.test(t.text)));
});

test("matching what's typed: prefix, through placeholders, keywords, and ↑↓ order", () => {
  const now = new Date("2026-12-03T09:00:00");
  const tpls = [
    { id: "A", text: "Write an IG caption for [product]", score: 3, hours: Array.from({ length: 24 }, (_, h) => (h === 9 ? 5 : 0)), dows: [] },
    { id: "B", text: "Remind [name] to collect at [time]", score: 2, hours: [], dows: [] },
    { id: "C", text: "What reminders are due today?", score: 1, hours: [], dows: [] },
    { id: "D", text: "Write a WhatsApp reply to [name]", score: 0.5, hours: [], dows: [] },
  ];
  const p = new P.Predictor(tpls);
  const w = p.suggest("wri", { now });
  assert.deepEqual(w.map((s) => s.template.id), ["A", "D"], "best first: score and habit");
  assert.equal(w[0].ghost, "te an IG caption for [product]");
  assert.equal(w[0].full, "write an IG caption for [product]", "keeps what was typed");
  assert.equal(p.suggest("Remind Kobe", { now })[0].ghost, " to collect at [time]", "through a placeholder");
  assert.equal(p.suggest("Remind Kobe to col", { now })[0].ghost, "lect at [time]");
  assert.deepEqual(p.suggest("remind kobe to collect at 3pm", { now }), [], "fully typed: nothing to add");
  const kw = p.suggest("reminders due", { now });
  assert.equal(kw[0].template.id, "C");
  assert.equal(kw[0].mode, "replace", "a keyword match replaces the text");
  assert.deepEqual(p.suggest("zzz", { now }), []);
  assert.deepEqual(p.suggest("w", { now }), [], "one letter is too little");
  assert.equal(p.forNow({ now, limit: 3 })[0].id, "A", "empty box at 9am: the 9am habit first");
  assert.equal(P.completeFrom("Remind [name] to collect at [time]", "Remind "), "[name] to collect at [time]");
  assert.ok(P.fullMatch("Remind [name] to collect at [time]", "remind Kobe to collect at 3pm."));
});

test("suggestions take well under 50 ms with 2,000 templates", () => {
  const many = Array.from({ length: 2000 }, (_, i) => ({ id: "X" + i, text: `Task number ${i} for [name] about the ${["screen", "battery", "port"][i % 3]} at [time]`, score: (i % 17) / 3, hours: [], dows: [] }));
  const p = new P.Predictor(many);
  const t0 = performance.now();
  for (const q of ["task num", "Task number 12", "task number 1999 for Kobe", "battery", "Task number 7 for Ann about the b"]) p.suggest(q);
  const per = (performance.now() - t0) / 5;
  assert.ok(per < 50, `took ${per.toFixed(1)} ms per keystroke`);
});

test("task-log.md and templates.md: readable, and templates.md reads back in", () => {
  const log = P.logToMarkdown([{ ts: at("2026-12-03T09:05:00"), text: "Write a caption | gold", tag: "Hidden Jewels" }]);
  assert.match(log, /\| 2026-12-03 09:05 \| Thu 09h \| Hidden Jewels \| Write a caption \\\| gold \|/);
  const md = P.templatesToMarkdown([{ id: "A", text: "Write an IG caption for [product]", pinned: true, uses: 4, score: 2.5 }, { id: "B", text: "What reminders are due today?", uses: 2, score: 1 }]);
  assert.match(md, /## Pinned\n\n- 📌 Write an IG caption for \[product\]  <!-- id:A uses:4 score:2.50 -->/);
  // The owner edits it: unpins A, rewords B, adds a new one.
  const edited = md.replace("- 📌 Write", "- Write").replace("What reminders are due today?", "Which reminders are due today?") + "- 📌 Check [name]'s balance\n";
  const back = P.parseTemplatesMarkdown(edited);
  assert.deepEqual(back.map((t) => [t.id, t.text, t.pinned]), [["A", "Write an IG caption for [product]", false], ["B", "Which reminders are due today?", false], ["", "Check [name]'s balance", true]]);
});

console.log(`\n${passed} Sorin autocomplete tests passed`);

// The conversation window is worked out inside one query. It must pick the same
// messages the old count-then-read did, for every conversation length.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema, sql } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));
const { createConversation, appendMessage, getHistoryWindow } = await import("../lib/orin/store.js");

const expectedStart = (n, min = 12, step = 8) => Math.max(0, Math.floor(Math.max(0, n - min) / step) * step);
const id = await createConversation({ deviceId: "d1", role: "employee", title: "t" });
assert.deepEqual(await getHistoryWindow(id), [], "empty conversation");
let count = 0;
for (let n = 1; n <= 45; n++) {
  await appendMessage(id, { role: n % 2 ? "user" : "assistant", content: `m${n}` });
  count = n;
  const window = await getHistoryWindow(id);
  const start = expectedStart(count);
  assert.equal(window.length, count - start, `${count} messages → window of ${count - start}`);
  assert.equal(window[0].content, `m${start + 1}`, `${count} messages → starts at m${start + 1}`);
  assert.equal(window.at(-1).content, `m${count}`);
}
const other = await createConversation({ deviceId: "d1", role: "employee", title: "other" });
await appendMessage(other, { role: "user", content: "elsewhere" });
assert.deepEqual((await getHistoryWindow(other)).map((m) => m.content), ["elsewhere"], "other conversations don't count");
console.log("history window ok");
process.exit(0);

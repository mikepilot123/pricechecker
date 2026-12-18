// Invoice and ready emails are stopped before sending to an address that can
// only bounce ("Address not found"): a misspelt provider (gmail.con) or a
// domain with no mail server. DNS is faked; when DNS itself is down, nothing
// is blocked.
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
const fakeDns = "data:text/javascript," + encodeURIComponent(`
  export const state = globalThis.__fakeDns ||= { down: false, domains: { "gmail.com": true, "jqelectronics.tt": true } };
  const lookup = (d) => {
    if (state.down) return Promise.reject(Object.assign(new Error("down"), { code: "ECONNREFUSED" }));
    return state.domains[d] ? Promise.resolve([{ exchange: "mx." + d, priority: 10 }]) : Promise.reject(Object.assign(new Error("nx"), { code: "ENOTFOUND" }));
  };
  export const resolveMx = lookup;
  export const resolve4 = (d) => lookup(d).then(() => ["1.2.3.4"]);
`);
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "node:dns/promises") return { url: fakeDns, shortCircuit: true };
  return nextResolve(specifier, context);
} });
process.env.DATABASE_URL = "postgresql://user:pass@db.example.test/db";
delete process.env.EMAIL_DRY_RUN;
const { checkRecipients } = await import("../lib/email.js");
const dns = globalThis.__fakeDns;

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }
const blocked = (list) => checkRecipients(list).then(() => null, (e) => e.message);

await test("a normal address goes through", async () => {
  assert.equal(await blocked(["client@gmail.com"]), null);
  assert.equal(await blocked(["owner@jqelectronics.tt"]), null);
});
await test("a misspelt provider is stopped, with the fix suggested", async () => {
  assert.match(await blocked(["anita@gmail.con"]), /did you mean anita@gmail\.com/);
  assert.match(await blocked(["ravi@hotmial.com"]), /did you mean ravi@hotmail\.com/);
});
await test("a domain with no mail server is stopped", async () => {
  assert.match(await blocked(["x@nosuchdomain.tt"]), /can't receive email — "nosuchdomain\.tt" has no mail server/);
});
await test("when DNS is down, nothing is blocked (except clear misspellings)", async () => {
  dns.down = true;
  assert.equal(await blocked(["y@unknown-domain.tt"]), null);
  assert.match(await blocked(["y@gmail.con"]), /misspelt/);
  dns.down = false;
});
console.log(`All ${passed} email recipient tests passed`);

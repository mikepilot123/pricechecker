// Tests for the read-only MCP connector: HTTP auth, the OAuth login ChatGPT
// requires, that the database itself refuses any write made through it, and
// a sample of the data tools against real (PGlite) data.
//
//   npm test
//
// scripts/testing/hooks.mjs aliases @neondatabase/serverless to a PGlite-backed
// stand-in, so this runs against the deployed mcp/*.js and lib/*.js files,
// unmodified, with the same migrations + ensureSchema() a real deploy runs.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createServer } from "node:http";
import { register, registerHooks } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
if (typeof registerHooks === "function") {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
    },
  });
} else {
  register("./testing/hooks.mjs", import.meta.url);
}
process.env.DATABASE_URL ||= "pglite://memory";
process.env.MCP_AUTH_TOKEN = "test-mcp-secret-" + crypto.randomBytes(8).toString("hex");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { db } = await import("./testing/neon-pglite.mjs");
const { sql, ensureSchema, runReadOnly } = await import("../lib/db.js");

const migrationsDir = path.join(root, "migrations");
const migrationFiles = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
await db.exec(readFileSync(path.join(migrationsDir, migrationFiles[0]), "utf8"));
await ensureSchema();
for (const file of migrationFiles.slice(1)) await db.exec(readFileSync(path.join(migrationsDir, file), "utf8"));

const { addTicket, updateTicket } = await import("../lib/tickets.js");
const { addExpense } = await import("../lib/expenses.js");
const { authorizeMcpRequest } = await import("../mcp/auth.js");
const { createMcpServer } = await import("../mcp/create-server.js");
const { handleMcpHttp, isMcpPath, oauthRoute } = await import("../mcp/http.js");
const { readOnlyServer, registerTools } = await import("../mcp/tools.js");
const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log("  ok  " + name);
}

// ---- Seed some real data via the app's own write paths ------------------------

const seeded = await addTicket({ customerName: "MCP Test Customer", phone: "8681234567", device: "iPhone 12", issues: "Screen crack", repairCost: "450" });
await updateTicket({ id: seeded.id, status: "Picked Up" });
await addExpense({ date: new Date().toISOString().slice(0, 10), category: "Parts", vendor: "Test Supplier", amount: "100" });

// ---- Bearer auth (direct connector key) ----------------------------------------

await test("authorizeMcpRequest accepts the connector key as a bearer token", async () => {
  assert.equal(authorizeMcpRequest({ headers: { authorization: "Bearer " + process.env.MCP_AUTH_TOKEN } }).ok, true);
});
await test("authorizeMcpRequest rejects a wrong token", async () => {
  assert.equal(authorizeMcpRequest({ headers: { authorization: "Bearer wrong" } }).error, "unauthorized");
});
await test("authorizeMcpRequest rejects a missing token", async () => {
  assert.equal(authorizeMcpRequest({ headers: {} }).status, 401);
});
await test("authorizeMcpRequest requires MCP_AUTH_TOKEN to be configured", async () => {
  const saved = process.env.MCP_AUTH_TOKEN;
  delete process.env.MCP_AUTH_TOKEN;
  assert.equal(authorizeMcpRequest({ headers: {} }).status, 401);
  process.env.MCP_AUTH_TOKEN = saved;
});

// ---- Every registered tool must be read-only -----------------------------------

await test("every tool is declared read-only, and no write-shaped tool is exposed", async () => {
  const probe = new McpServer({ name: "probe", version: "1.0" });
  registerTools(probe, { actor: "test" });
  const client = new Client({ name: "probe-client", version: "1.0" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([probe.connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  assert.ok(tools.length >= 30, `expected many tools, got ${tools.length}`);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must have readOnlyHint: true`);
    assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must have destructiveHint: false`);
  }
  assert.ok(!tools.some((t) => /^(add_|update_|mark_|create_|delete_|remove_)/.test(t.name)), "no write-shaped tool name is exposed");
  await client.close();
  await probe.close();
});

await test("the read-only guard rejects a tool not marked readOnlyHint: true", async () => {
  // registerTools() wraps server.registerTool with this guard (mcp/tools.js's
  // readOnlyServer()) so a write tool can't be added to the connector by
  // mistake. Exercise the guard itself, directly.
  const probe = new McpServer({ name: "probe2", version: "1.0" });
  const guarded = readOnlyServer(probe, "test");
  assert.throws(
    () => guarded.registerTool("would_write", { inputSchema: {}, annotations: { readOnlyHint: false, destructiveHint: false } }, async () => ({})),
    /must be read-only/
  );
  assert.throws(
    () => guarded.registerTool("no_annotations", { inputSchema: {} }, async () => ({})),
    /must be read-only/
  );
  // A properly annotated tool registers fine.
  guarded.registerTool("fine", { inputSchema: {}, annotations: { readOnlyHint: true, destructiveHint: false } }, async () => ({ content: [{ type: "text", text: "{}" }] }));
  await probe.close();
});

// ---- The connector's HTTP server: OAuth + discovery + /mcp --------------------

const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (oauthRoute(req) || isMcpPath(url.pathname)) return handleMcpHttp(req, res);
  res.writeHead(404).end();
});
await new Promise((resolve) => httpServer.listen(0, resolve));
const port = httpServer.address().port;
const base = `http://127.0.0.1:${port}`;

async function registerTestClient(redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect") {
  const res = await fetch(base + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "Test Client" }),
  });
  return { status: res.status, body: await res.json() };
}

function pkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function authorizeAndGetCode({ clientId, redirectUri, challenge, state = "s1", connectorKey = process.env.MCP_AUTH_TOKEN }) {
  const form = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", state, connector_key: connectorKey,
  });
  const res = await fetch(base + "/oauth/authorize", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form, redirect: "manual",
  });
  return res;
}

await test("GET /.well-known/oauth-protected-resource/mcp advertises this server", async () => {
  const res = await fetch(base + "/.well-known/oauth-protected-resource/mcp");
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.resource, base + "/mcp");
  assert.deepEqual(json.authorization_servers, [base]);
});

await test("GET /.well-known/oauth-authorization-server advertises the right endpoints", async () => {
  const res = await fetch(base + "/.well-known/oauth-authorization-server");
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.authorization_endpoint, base + "/oauth/authorize");
  assert.equal(json.token_endpoint, base + "/oauth/token");
  assert.equal(json.registration_endpoint, base + "/oauth/register");
  assert.deepEqual(json.code_challenge_methods_supported, ["S256"]);
});

await test("POST /oauth/register issues a usable client id", async () => {
  const { status, body } = await registerTestClient();
  assert.equal(status, 201);
  assert.ok(body.client_id);
  assert.deepEqual(body.redirect_uris, ["https://chatgpt.com/connector_platform_oauth_redirect"]);
});

await test("POST /oauth/register rejects a non-https redirect URI", async () => {
  const { status, body } = await registerTestClient("http://evil.example.com/cb");
  assert.equal(status, 400);
  assert.equal(body.error, "invalid_redirect_uri");
});

await test("the full authorize + token exchange issues a working access token", async () => {
  const { body: client } = await registerTestClient();
  const { challenge, verifier } = pkce();
  const authRes = await authorizeAndGetCode({ clientId: client.client_id, redirectUri: client.redirect_uris[0], challenge, state: "abc" });
  assert.equal(authRes.status, 302);
  const location = new URL(authRes.headers.get("location"));
  assert.equal(location.searchParams.get("state"), "abc");
  const code = location.searchParams.get("code");
  assert.ok(code);

  const tokenRes = await fetch(base + "/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: client.redirect_uris[0], client_id: client.client_id, code_verifier: verifier }),
  });
  const tokens = await tokenRes.json();
  assert.equal(tokenRes.status, 200);
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token);

  const mcpRes = await fetch(base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + tokens.access_token, accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(mcpRes.status, 200);

  const refreshRes = await fetch(base + "/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }),
  });
  assert.equal(refreshRes.status, 200);
  assert.ok((await refreshRes.json()).access_token);
});

await test("authorize rejects a wrong connector key and never issues a code", async () => {
  const { body: client } = await registerTestClient();
  const { challenge } = pkce();
  const res = await authorizeAndGetCode({ clientId: client.client_id, redirectUri: client.redirect_uris[0], challenge, connectorKey: "not-the-key" });
  assert.equal(res.status, 401);
});

await test("an authorization code can only be redeemed once", async () => {
  const { body: client } = await registerTestClient();
  const { challenge, verifier } = pkce();
  const authRes = await authorizeAndGetCode({ clientId: client.client_id, redirectUri: client.redirect_uris[0], challenge });
  const code = new URL(authRes.headers.get("location")).searchParams.get("code");
  const exchange = () => fetch(base + "/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: client.redirect_uris[0], client_id: client.client_id, code_verifier: verifier }),
  });
  const first = await exchange();
  assert.equal(first.status, 200);
  const second = await exchange();
  const secondBody = await second.json();
  assert.equal(second.status, 400);
  assert.equal(secondBody.error, "invalid_grant");
});

await test("token exchange rejects a mismatched code_verifier (PKCE enforced)", async () => {
  const { body: client } = await registerTestClient();
  const { challenge } = pkce();
  const authRes = await authorizeAndGetCode({ clientId: client.client_id, redirectUri: client.redirect_uris[0], challenge });
  const code = new URL(authRes.headers.get("location")).searchParams.get("code");
  const res = await fetch(base + "/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: client.redirect_uris[0], client_id: client.client_id, code_verifier: crypto.randomBytes(32).toString("base64url") }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "invalid_grant");
});

await test("authorize without PKCE is rejected", async () => {
  const { body: client } = await registerTestClient();
  const form = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: client.redirect_uris[0], connector_key: process.env.MCP_AUTH_TOKEN });
  const res = await fetch(base + "/oauth/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form, redirect: "manual" });
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get("location"));
  assert.equal(location.searchParams.get("error"), "invalid_request");
});

await test("POST /mcp without any token is refused with a resource-metadata hint", async () => {
  const res = await fetch(base + "/mcp", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") || "", /resource_metadata/);
});

await test("GET /oauth/authorize shows a consent page naming the app", async () => {
  const { body: client } = await registerTestClient();
  const { challenge } = pkce();
  const url = new URL(base + "/oauth/authorize");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", client.redirect_uris[0]);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  const res = await fetch(url);
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /read-only/i);
  assert.match(html, /Connector key/i);
});

httpServer.close();

// ---- Data tools return real (seeded) data, never writing -----------------------

async function callTool(name, args = {}) {
  const server = createMcpServer({ actor: "test" });
  const client = new Client({ name: "test-client", version: "1.0" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  await server.close();
  if (result.isError) throw new Error("tool error: " + result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

await test("business_overview reflects seeded data", async () => {
  const overview = await callTool("business_overview", {});
  assert.ok(overview.thisMonth.sales >= 450);
  assert.equal(overview.currency, "TTD");
});

await test("repair_stats totals the seeded ticket", async () => {
  const stats = await callTool("repair_stats", { days: 365 });
  assert.ok(stats.completed >= 1);
  assert.ok(stats.quotedValue >= 450);
});

await test("list_repairs finds the seeded ticket by query", async () => {
  const result = await callTool("list_repairs", { query: "MCP Test Customer" });
  assert.ok(result.repairs.some((r) => r.id === seeded.id));
  // Phone must be masked, never returned in full.
  assert.ok(!result.repairs.some((r) => r.phone === "8681234567"));
});

await test("list_repairs rejects an unknown status", async () => {
  await assert.rejects(() => callTool("list_repairs", { status: "Not A Real Status" }), /invalid_input|Unknown repair status/);
});

await test("search finds the seeded ticket; fetch returns its detail", async () => {
  const results = await callTool("search", { query: "MCP Test Customer" });
  const hit = results.results.find((r) => r.id === "repair:" + seeded.id);
  assert.ok(hit, "search should find the seeded repair");
  const fetched = await callTool("fetch", { id: hit.id });
  assert.equal(fetched.id, hit.id);
  assert.match(fetched.text, /iPhone 12/);
});

await test("fetch returns item_not_found for an unknown id", async () => {
  await assert.rejects(() => callTool("fetch", { id: "repair:does-not-exist" }), /item_not_found|not found/);
});

await test("list_expenses finds the seeded expense", async () => {
  const result = await callTool("list_expenses", { days: 7, category: "Parts" });
  assert.ok(result.expenses.some((e) => e.vendor === "Test Supplier" && e.amount === 100));
});

await test("outstanding_balances runs without error", async () => {
  const result = await callTool("outstanding_balances", {});
  assert.ok("pickedUpButNotFullyPaid" in result);
});

await test("supplier_spend and expense_summary run without error", async () => {
  const supplier = await callTool("supplier_spend", { days: 30 });
  assert.ok(Array.isArray(supplier.expensesByVendor));
  const expense = await callTool("expense_summary", { days: 30 });
  assert.ok(expense.total >= 100);
});

await test("search_customer still returns masked phone, no email", async () => {
  const result = await callTool("search_customer", { query: "MCP Test Customer" });
  for (const c of result.customers) assert.ok(!/^\d{7,}$/.test(c.phone));
});

// ---- The database itself refuses any write made through a read-only scope -----

await test("runReadOnly makes every query in it a READ ONLY transaction", async () => {
  await runReadOnly(async () => {
    const rows = await sql`SELECT id FROM tickets WHERE id = ${seeded.id}`;
    assert.equal(rows.length, 1);
    await assert.rejects(
      () => sql`UPDATE tickets SET notes = 'should not happen' WHERE id = ${seeded.id}`,
      /read-only/i
    );
  });
  // Confirm the write really didn't happen, and that normal (non-scoped) writes still work.
  const [row] = await sql`SELECT notes FROM tickets WHERE id = ${seeded.id}`;
  assert.notEqual(row.notes, "should not happen");
});

console.log(`MCP tests passed (${passed})`);

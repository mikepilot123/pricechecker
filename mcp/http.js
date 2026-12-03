import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { runReadOnly } from "../lib/deployment.js";
import { authorizeMcpRequest } from "./auth.js";
import { createMcpServer } from "./create-server.js";
import {
  approvedRedirect,
  authorizationServerMetadata,
  checkAuthorizeRequest,
  connectorKeyMatches,
  consentPage,
  exchangeToken,
  protectedResourceMetadata,
  registerClient,
  resourceMetadataUrl,
} from "./oauth.js";

const MCP_PATHS = new Set(["/mcp", "/api/mcp"]);

export function applyMcpCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "content-type, authorization, x-mcp-auth, mcp-session-id, mcp-protocol-version");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
}

export function isMcpPath(pathname) {
  return MCP_PATHS.has(pathname.replace(/\/$/, "") || "/");
}

/**
 * Which OAuth/discovery route a request is for, or "". Works with the paths
 * themselves (local server) and with vercel.json's rewrites, which pass the
 * route as ?oauth=… to /api/mcp.
 */
export function oauthRoute(req) {
  const url = new URL(req.url || "/", "http://localhost");
  const fromQuery = String(url.searchParams.get("oauth") || (req.query && req.query.oauth) || "");
  if (fromQuery) return fromQuery;
  const path = url.pathname.replace(/\/+$/, "");
  if (path.startsWith("/.well-known/oauth-protected-resource")) return "protected-resource";
  if (path.startsWith("/.well-known/oauth-authorization-server") || path.startsWith("/.well-known/openid-configuration")) {
    return "authorization-server";
  }
  const match = /^\/oauth\/(register|authorize|token)$/.exec(path);
  return match ? match[1] : "";
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(JSON.stringify(payload));
}

function sendHtml(res, status, html) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.end(html);
}

function redirect(res, location) {
  res.statusCode = 302;
  res.setHeader("Location", location);
  res.setHeader("Cache-Control", "no-store");
  res.end();
}

async function readRawBody(req) {
  if (req.body !== undefined) return req.body;
  if (req.readableEnded) return undefined;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** A form or JSON body as a plain object (Vercel may have parsed it already). */
async function readParams(req) {
  let body = await readRawBody(req);
  if (Buffer.isBuffer(body)) body = body.toString("utf8");
  if (body && typeof body === "object") return body;
  const text = String(body || "").trim();
  if (!text) return {};
  if (text.startsWith("{")) {
    try { return JSON.parse(text); } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

function queryParams(req) {
  const url = new URL(req.url || "/", "http://localhost");
  const params = Object.fromEntries(url.searchParams);
  if (req.query && typeof req.query === "object") Object.assign(params, req.query);
  delete params.oauth;
  return params;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** OAuth + discovery endpoints. Returns true if it answered the request. */
export async function handleOAuthHttp(req, res) {
  const route = oauthRoute(req);
  if (!route) return false;
  applyMcpCors(res);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return true;
  }
  if (!process.env.MCP_AUTH_TOKEN || !String(process.env.MCP_AUTH_TOKEN).trim()) {
    sendJson(res, 503, { error: "temporarily_unavailable", error_description: "MCP_AUTH_TOKEN is not configured on the server" });
    return true;
  }

  if (route === "protected-resource") {
    sendJson(res, 200, protectedResourceMetadata(req));
    return true;
  }
  if (route === "authorization-server") {
    sendJson(res, 200, authorizationServerMetadata(req));
    return true;
  }
  if (route === "register") {
    if (req.method !== "POST") return sendJson(res, 405, { error: "invalid_request", error_description: "Use POST" }), true;
    const result = registerClient(await readParams(req));
    sendJson(res, result.status, result.body);
    return true;
  }
  if (route === "token") {
    if (req.method !== "POST") return sendJson(res, 405, { error: "invalid_request", error_description: "Use POST" }), true;
    const result = await exchangeToken(req, await readParams(req));
    sendJson(res, result.status, result.body);
    return true;
  }
  if (route === "authorize") {
    const isPost = req.method === "POST";
    const input = isPost ? await readParams(req) : queryParams(req);
    const checked = await checkAuthorizeRequest(input);
    if (!checked.ok) {
      if (checked.redirect) redirect(res, checked.redirect);
      else sendHtml(res, checked.status, `<!doctype html><meta charset="utf-8"><title>Can't connect</title><p style="font:16px system-ui;padding:24px">${checked.message.replace(/</g, "&lt;")}</p>`);
      return true;
    }
    if (!isPost) {
      sendHtml(res, 200, consentPage(checked));
      return true;
    }
    if (!connectorKeyMatches(input.connector_key)) {
      await pause(800); // slows guessing; the key itself is long and random
      sendHtml(res, 401, consentPage({ ...checked, error: "That isn't the connector key." }));
      return true;
    }
    redirect(res, approvedRedirect(req, checked.params));
    return true;
  }
  sendJson(res, 404, { error: "not_found" });
  return true;
}

export async function handleMcpHttp(req, res) {
  if (await handleOAuthHttp(req, res)) return;
  applyMcpCors(res);
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  const auth = authorizeMcpRequest(req);
  if (!auth.ok) {
    res.statusCode = auth.status;
    // Points OAuth clients (ChatGPT) at the sign-in flow.
    res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl(req)}", scope="read"`);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ ok: false, error: auth.error, message: auth.message }));
    return;
  }

  let body = req.body;
  if (Buffer.isBuffer(body)) body = body.toString("utf8");
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (!trimmed) body = undefined;
    else {
      try {
        body = JSON.parse(trimmed);
      } catch {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: false, error: "invalid_input", message: "Request body must be JSON" }));
        return;
      }
    }
  }

  const server = createMcpServer({ actor: auth.actor });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  // Every query this request makes is a READ ONLY transaction.
  await runReadOnly(async () => {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
}

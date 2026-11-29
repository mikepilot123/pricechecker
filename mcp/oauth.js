// OAuth 2.1 for the read-only MCP connector, so ChatGPT (which only connects
// with OAuth or with no auth at all) can sign in.
//
// Stateless by design — nothing is stored. Client ids, authorization codes and
// tokens are small signed blobs (HMAC-SHA256 keyed from MCP_AUTH_TOKEN), so:
//   * it works on serverless with no new table;
//   * changing MCP_AUTH_TOKEN signs every connected app out at once.
//
// The owner approves a connection by typing the connector key (MCP_AUTH_TOKEN)
// on the /oauth/authorize page. The only scope is "read": the connector has no
// write tools, and every query it runs is a READ ONLY database transaction.
//
// Endpoints (rewired to api/mcp.js by vercel.json):
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
//   GET  /.well-known/oauth-authorization-server       RFC 8414
//   POST /oauth/register                               RFC 7591 (dynamic client registration)
//   GET  /oauth/authorize   consent page   POST /oauth/authorize   approve
//   POST /oauth/token       authorization_code (PKCE S256 required) and refresh_token
import crypto from "node:crypto";
import { ensureSchema, sql } from "../lib/db.js";

export const SCOPE = "read";
const CODE_TTL_S = 5 * 60;
const ACCESS_TTL_S = 24 * 60 * 60;
const REFRESH_TTL_S = 90 * 24 * 60 * 60;
const CLIENT_DOC_TIMEOUT_MS = 5000;

const nowS = () => Math.floor(Date.now() / 1000);
const b64url = (buf) => Buffer.from(buf).toString("base64url");

function connectorKey() {
  return String(process.env.MCP_AUTH_TOKEN || "").trim();
}

function signingKey() {
  const key = connectorKey();
  if (!key) throw new Error("MCP_AUTH_TOKEN is not configured");
  return crypto.createHmac("sha256", key).update("repair-hub-mcp-oauth-v1").digest();
}

export function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ""));
  const b = Buffer.from(String(right ?? ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function sign(payload) {
  const body = b64url(JSON.stringify(payload));
  const mac = b64url(crypto.createHmac("sha256", signingKey()).update(body).digest());
  return body + "." + mac;
}

/** The payload of a blob we signed, if the signature, type and expiry all check out. */
export function verify(token, type) {
  const value = String(token || "");
  const dot = value.indexOf(".");
  if (dot < 1 || !connectorKey()) return null;
  const body = value.slice(0, dot);
  const mac = b64url(crypto.createHmac("sha256", signingKey()).update(body).digest());
  if (!safeEqual(mac, value.slice(dot + 1))) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!payload || payload.t !== type) return null;
  if (payload.exp && payload.exp < nowS()) return null;
  return payload;
}

/** A valid access token's payload, or null. */
export function verifyAccessToken(token) {
  return verify(token, "access");
}

// ---- URLs ---------------------------------------------------------------------

function headerValue(req, name) {
  const v = (req.headers || {})[name];
  return String(Array.isArray(v) ? v[0] : v || "").split(",")[0].trim();
}

/** https://host of this deployment (MCP_PUBLIC_URL overrides). */
export function baseUrl(req) {
  const configured = String(process.env.MCP_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured.replace(/\/mcp$/, "");
  const host = headerValue(req, "x-forwarded-host") || headerValue(req, "host") || "localhost";
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const proto = headerValue(req, "x-forwarded-proto") || (local ? "http" : "https");
  return `${proto}://${host}`;
}

export function resourceMetadataUrl(req) {
  return baseUrl(req) + "/.well-known/oauth-protected-resource/mcp";
}

export function protectedResourceMetadata(req) {
  const base = baseUrl(req);
  return {
    resource: base + "/mcp",
    authorization_servers: [base],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Repair Hub (read-only)",
  };
}

export function authorizationServerMetadata(req) {
  const base = baseUrl(req);
  return {
    issuer: base,
    authorization_endpoint: base + "/oauth/authorize",
    token_endpoint: base + "/oauth/token",
    registration_endpoint: base + "/oauth/register",
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [SCOPE],
    client_id_metadata_document_supported: true,
  };
}

// ---- Clients ------------------------------------------------------------------

function validRedirectUri(uri) {
  let url;
  try {
    url = new URL(String(uri));
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  // Native/desktop clients and local testing.
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** RFC 7591: the client id carries its own redirect URIs, signed, so nothing is stored. */
export function registerClient(body) {
  const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!redirectUris.length || redirectUris.length > 10 || !redirectUris.every(validRedirectUri)) {
    return { status: 400, body: { error: "invalid_redirect_uri", error_description: "redirect_uris must be 1–10 https (or http://localhost) URLs" } };
  }
  const clientName = String(body?.client_name || "").slice(0, 100);
  const clientId = sign({ t: "client", r: redirectUris, n: clientName, iat: nowS() });
  return {
    status: 201,
    body: {
      client_id: clientId,
      client_id_issued_at: nowS(),
      client_name: clientName || undefined,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: SCOPE,
    },
  };
}

// Client ID Metadata Documents: the client id is an https URL whose JSON says
// which redirect URIs it may use.
async function fetchClientDocument(clientId) {
  const url = new URL(clientId);
  if (url.protocol !== "https:" || !url.pathname || url.pathname === "/") return null;
  const res = await fetch(url, { signal: AbortSignal.timeout(CLIENT_DOC_TIMEOUT_MS), redirect: "error", headers: { accept: "application/json" } });
  if (!res.ok) return null;
  const text = await res.text();
  if (text.length > 20000) return null;
  const doc = JSON.parse(text);
  if (!doc || doc.client_id !== clientId || !Array.isArray(doc.redirect_uris)) return null;
  return { redirectUris: doc.redirect_uris.map(String).filter(validRedirectUri), name: String(doc.client_name || url.hostname).slice(0, 100) };
}

/** { redirectUris, name } for a client id we issued or a metadata-document URL; null if unknown. */
export async function resolveClient(clientId) {
  const id = String(clientId || "");
  if (!id) return null;
  if (/^https:\/\//i.test(id)) {
    try {
      return await fetchClientDocument(id);
    } catch {
      return null;
    }
  }
  const client = verify(id, "client");
  if (!client || !Array.isArray(client.r)) return null;
  return { redirectUris: client.r, name: client.n || "" };
}

const clientRef = (clientId) => crypto.createHash("sha256").update(String(clientId)).digest("base64url").slice(0, 22);

// ---- Authorize ------------------------------------------------------------------

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const AUTH_PARAMS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"];

/** Checks an authorize request. { ok, params, client } or { ok:false, status, message, redirect? }. */
export async function checkAuthorizeRequest(input) {
  const params = {};
  for (const key of AUTH_PARAMS) params[key] = input?.[key] == null ? "" : String(input[key]);
  const client = await resolveClient(params.client_id);
  if (!client) return { ok: false, status: 400, message: "This app isn't registered with Repair Hub. Remove the connector in ChatGPT and add it again." };
  if (!params.redirect_uri && client.redirectUris.length === 1) params.redirect_uri = client.redirectUris[0];
  if (!client.redirectUris.includes(params.redirect_uri)) {
    return { ok: false, status: 400, message: "The app's return address doesn't match the one it registered." };
  }
  const fail = (error, description) => ({ ok: false, status: 302, redirect: errorRedirect(params, error, description) });
  if (params.response_type !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
  if (!params.code_challenge || params.code_challenge_method !== "S256") return fail("invalid_request", "PKCE with S256 is required");
  if (params.scope && !params.scope.split(/\s+/).filter(Boolean).every((s) => s === SCOPE)) {
    return fail("invalid_scope", "The only scope is \"read\"");
  }
  return { ok: true, params, client };
}

function errorRedirect(params, error, description) {
  const url = new URL(params.redirect_uri);
  url.searchParams.set("error", error);
  if (description) url.searchParams.set("error_description", description);
  if (params.state) url.searchParams.set("state", params.state);
  return url.toString();
}

export function consentPage({ params, client, error = "" }) {
  const host = new URL(params.redirect_uri).host;
  const appName = client.name || host;
  const hidden = AUTH_PARAMS.map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params[k])}">`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Connect to Repair Hub</title>
<style>
  :root{color-scheme:light dark;--fg:#17181a;--muted:#5d6168;--bg:#f6f6f4;--card:#fff;--line:#dcdcd8;--accent:#1f5eff;--bad:#b3261e}
  @media (prefers-color-scheme:dark){:root{--fg:#ececea;--muted:#a4a7ad;--bg:#121314;--card:#1b1c1e;--line:#2e3033;--accent:#7ea2ff;--bad:#ff8a80}}
  *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;padding:24px}
  main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}
  h1{font-size:20px;margin:0 0 6px}p{margin:0 0 14px;color:var(--muted)}strong{color:var(--fg)}
  ul{margin:0 0 18px;padding-left:20px;color:var(--muted)}label{display:block;font-weight:600;margin-bottom:6px}
  input[type=password]{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:9px;background:transparent;color:var(--fg);font:inherit}
  button{margin-top:14px;width:100%;padding:11px;border:0;border-radius:9px;background:var(--accent);color:#fff;font:600 16px system-ui,sans-serif;cursor:pointer}
  .err{color:var(--bad);margin:10px 0 0}.fine{font-size:13px;margin-top:16px}
</style></head><body><main>
<h1>Connect ${escapeHtml(appName)} to Repair Hub</h1>
<p><strong>${escapeHtml(appName)}</strong> wants <strong>read-only</strong> access to the shop's data. It will return to <strong>${escapeHtml(host)}</strong>.</p>
<ul><li>It can read repairs, sales, invoices, expenses, stock, supplier orders, prices, appointments and leads.</li>
<li>It can't add, change or delete anything.</li><li>Customer phone numbers are masked and emails are never shared.</li></ul>
<form method="post" action="/oauth/authorize">${hidden}
<label for="key">Connector key</label>
<input id="key" name="connector_key" type="password" autocomplete="current-password" required autofocus>
${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ""}
<button type="submit">Allow read-only access</button></form>
<p class="fine">The connector key is the <code>MCP_AUTH_TOKEN</code> set on the server. To disconnect every app, change it.</p>
</main></body></html>`;
}

/** After the owner typed the right key: the redirect back to the app with a one-time code. */
export function approvedRedirect(req, params) {
  const code = sign({
    t: "code",
    c: clientRef(params.client_id),
    r: params.redirect_uri,
    cc: params.code_challenge,
    res: params.resource || "",
    exp: nowS() + CODE_TTL_S,
    n: crypto.randomBytes(8).toString("base64url"),
  });
  const url = new URL(params.redirect_uri);
  url.searchParams.set("code", code);
  if (params.state) url.searchParams.set("state", params.state);
  url.searchParams.set("iss", baseUrl(req));
  return url.toString();
}

export function connectorKeyMatches(provided) {
  const expected = connectorKey();
  return Boolean(expected) && safeEqual(String(provided || "").trim(), expected);
}

// ---- Token ------------------------------------------------------------------------

function tokenError(error, description, status = 400) {
  return { status, body: { error, error_description: description } };
}

/**
 * Marks a one-time authorization code as spent. Codes are signed, unstored
 * blobs (see sign()/verify() above), so this tiny ledger — keyed by the
 * code's random nonce, not shop data — is what actually makes a code
 * single-use: the INSERT only succeeds the first time. On any database
 * trouble this fails closed (denies reuse) rather than risk a silent replay.
 */
async function consumeAuthorizationCode(code) {
  let consumed;
  try {
    await ensureSchema();
    const rows = await sql`
      INSERT INTO oauth_used_codes (jti, expires_at)
      VALUES (${code.n}, to_timestamp(${code.exp}))
      ON CONFLICT (jti) DO NOTHING
      RETURNING jti`;
    consumed = rows.length > 0;
  } catch (err) {
    console.error("Couldn't record OAuth code use:", err && err.message ? err.message : err);
    return false;
  }
  // Best-effort only: never let housekeeping undo a result already decided above.
  if (consumed && Math.random() < 0.05) {
    try {
      await sql`DELETE FROM oauth_used_codes WHERE expires_at < now() - interval '1 day'`;
    } catch (err) {
      console.error("Couldn't clean up old OAuth codes:", err && err.message ? err.message : err);
    }
  }
  return consumed;
}

function issueTokens(clientId, resource) {
  const c = clientRef(clientId);
  return {
    status: 200,
    body: {
      access_token: sign({ t: "access", c, scope: SCOPE, res: resource || "", exp: nowS() + ACCESS_TTL_S, n: crypto.randomBytes(6).toString("base64url") }),
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: sign({ t: "refresh", c, res: resource || "", exp: nowS() + REFRESH_TTL_S, n: crypto.randomBytes(6).toString("base64url") }),
      scope: SCOPE,
    },
  };
}

function clientIdFromBasic(req) {
  const header = headerValue(req, "authorization");
  const match = /^Basic\s+(\S+)/i.exec(header);
  if (!match) return "";
  const decoded = Buffer.from(match[1], "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return decodeURIComponent(colon >= 0 ? decoded.slice(0, colon) : decoded);
}

/** Handles POST /oauth/token. */
export async function exchangeToken(req, body) {
  const grantType = String(body?.grant_type || "");
  const clientId = String(body?.client_id || "") || clientIdFromBasic(req);
  if (!clientId || !(await resolveClient(clientId))) return tokenError("invalid_client", "Unknown client", 401);

  if (grantType === "authorization_code") {
    const code = verify(body?.code, "code");
    if (!code) return tokenError("invalid_grant", "The code is invalid or has expired");
    if (code.c !== clientRef(clientId)) return tokenError("invalid_grant", "The code was issued to a different client");
    if (String(body?.redirect_uri || code.r) !== code.r) return tokenError("invalid_grant", "redirect_uri doesn't match");
    const verifier = String(body?.code_verifier || "");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return tokenError("invalid_grant", "A valid code_verifier is required");
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
    if (!safeEqual(challenge, code.cc)) return tokenError("invalid_grant", "code_verifier doesn't match");
    if (!(await consumeAuthorizationCode(code))) {
      return tokenError("invalid_grant", "This code has already been used or could not be verified");
    }
    return issueTokens(clientId, code.res);
  }

  if (grantType === "refresh_token") {
    const refresh = verify(body?.refresh_token, "refresh");
    if (!refresh || refresh.c !== clientRef(clientId)) return tokenError("invalid_grant", "The refresh token is invalid or has expired");
    return issueTokens(clientId, refresh.res);
  }

  return tokenError("unsupported_grant_type", "Use authorization_code or refresh_token");
}

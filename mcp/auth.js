import { safeEqual, verifyAccessToken } from "./oauth.js";

function headerValue(req, name) {
  const headers = req.headers || {};
  const direct = headers[name] || headers[name.toLowerCase()];
  if (Array.isArray(direct)) return direct[0] || "";
  return String(direct || "");
}

export function extractBearerToken(req) {
  const authorization = headerValue(req, "authorization");
  const match = /^Bearer\s+(\S+)/i.exec(authorization);
  if (match) return match[1];
  return String(headerValue(req, "x-mcp-auth") || "").trim();
}

export function mcpAuthConfigured() {
  return Boolean(String(process.env.MCP_AUTH_TOKEN || "").trim());
}

/**
 * Gate for the read-only MCP connector. Accepts either:
 *   * an OAuth access token issued by mcp/oauth.js (how ChatGPT connects), or
 *   * the connector key itself (MCP_AUTH_TOKEN) as a bearer token, for clients
 *     that can send a fixed header (Claude, scripts, the MCP inspector).
 * Separate from the shop PIN so a short numeric PIN is never the secret.
 */
export function authorizeMcpRequest(req) {
  const expected = String(process.env.MCP_AUTH_TOKEN || "").trim();
  if (!expected) {
    if (process.env.MCP_ALLOW_UNAUTHENTICATED === "1") {
      return { ok: true, actor: "unauthenticated-local" };
    }
    return { ok: false, status: 401, error: "unauthorized", message: "MCP_AUTH_TOKEN is not configured" };
  }
  const provided = extractBearerToken(req);
  if (provided && safeEqual(provided, expected)) return { ok: true, actor: "mcp-connector-key" };
  const token = provided ? verifyAccessToken(provided) : null;
  if (token) return { ok: true, actor: "oauth:" + token.c };
  return { ok: false, status: 401, error: "unauthorized", message: "Invalid or missing MCP bearer token" };
}

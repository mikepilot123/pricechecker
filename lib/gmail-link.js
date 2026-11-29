// A read-only link to the owner's Gmail, for Sorin's supplier-order detection
// (lib/orin/supplier-orders.js). Google OAuth: the owner approves on Google's
// own page — no password is ever typed into the app. The only permission asked
// for is gmail.readonly, so nothing can be sent, changed or deleted.
//
// The refresh token is stored encrypted (lib/email.js, AES-256-GCM) in
// app_settings and never returned to the browser. The Google sign-in app's
// Client ID and secret come from Sorin settings (stored encrypted, the secret
// never returned) or, if set, the server's GOOGLE_OAUTH_CLIENT_ID and
// GOOGLE_OAUTH_CLIENT_SECRET; without either "Connect" says it isn't set up
// and nothing else changes.
import { sql } from "./db.js";
import { encrypt, decrypt } from "./email.js";
import { signPublicLink, validPublicLink } from "./security.js";
import { extractPdfText } from "./pdf-text.js";

const KEY = "gmail_link";
const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const STATE_MAX_AGE_MS = 10 * 60_000;

let fetchImpl = (...args) => fetch(...args);
/** Tests replace fetch (Google's endpoints). */
export function setGmailFetch(fn) { fetchImpl = fn || ((...args) => fetch(...args)); }

const CREDS_KEY = "gmail_oauth";
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{10,200}\.apps\.googleusercontent\.com$/;

/** The Google sign-in app: server settings win; otherwise what the owner saved in Sorin settings. */
async function credentials() {
  if (process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET) {
    return { id: process.env.GOOGLE_OAUTH_CLIENT_ID, secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET, source: "server" };
  }
  const rows = await sql`SELECT value FROM app_settings WHERE key = ${CREDS_KEY}`;
  const v = rows[0]?.value;
  if (!v || !v.id || !v.secret) return null;
  try { return { id: v.id, secret: decrypt(v.secret), source: "app" }; } catch { return null; }
}
export const gmailConfigured = async () => !!(await credentials());

/**
 * Saves the Google sign-in app's Client ID and secret from Sorin settings. The
 * secret is stored encrypted and never returned. Changing them removes any
 * existing Gmail link (its token belongs to the old app).
 */
export async function saveGoogleCredentials({ clientId, clientSecret }) {
  const id = String(clientId || "").trim();
  const secret = String(clientSecret || "").trim();
  if (!CLIENT_ID_RE.test(id)) throw new Error("That doesn't look like a Google Client ID — it ends in .apps.googleusercontent.com.");
  if (secret.length < 10 || secret.length > 200 || /\s/.test(secret)) throw new Error("Paste the Client secret exactly as Google shows it.");
  const value = JSON.stringify({ id, secret: encrypt(secret), savedAt: new Date().toISOString() });
  await sql`
    INSERT INTO app_settings (key, value, updated_at) VALUES (${CREDS_KEY}, ${value}::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await sql`DELETE FROM app_settings WHERE key = ${KEY}`;
}

export async function clearGoogleCredentials() {
  await disconnectGmail();
  await sql`DELETE FROM app_settings WHERE key = ${CREDS_KEY}`;
}

async function stored() {
  const rows = await sql`SELECT value FROM app_settings WHERE key = ${KEY}`;
  const v = rows[0]?.value;
  return v && v.refresh ? v : null;
}

export async function gmailStatus() {
  const link = await stored();
  const creds = await credentials();
  // The Client ID is not secret (it's in the Google sign-in URL); the secret is never returned.
  return { configured: !!creds, source: creds?.source || "", clientId: creds?.source === "app" ? creds.id : "", connected: !!link, email: link?.email || "", connectedAt: link?.connectedAt || null };
}

/** Where Google sends the owner back to: the app's own /api/orin. */
export const redirectUri = (base) => `${String(base).replace(/\/$/, "")}/api/orin`;

/** The Google page the owner approves on. `state` is signed and expires, so only a flow this app started can finish. */
export async function authUrl(base, deviceId) {
  const creds = await credentials();
  if (!creds) throw new Error("Add the Google sign-in details in Sorin settings → Supplier emails first.");
  const payload = JSON.stringify({ d: deviceId, t: Date.now() });
  const state = Buffer.from(payload).toString("base64url") + "." + signPublicLink("gmail-link", payload);
  const q = new URLSearchParams({
    client_id: creds.id, redirect_uri: redirectUri(base), response_type: "code",
    scope: SCOPE, access_type: "offline", prompt: "consent", include_granted_scopes: "false", state,
  });
  return `${AUTH_URL}?${q}`;
}

function checkState(state) {
  const [data, signature] = String(state || "").split(".");
  let payload;
  try { payload = Buffer.from(data || "", "base64url").toString("utf8"); } catch { payload = ""; }
  if (!payload || !validPublicLink("gmail-link", payload, signature)) throw new Error("This Gmail link didn't start from the app. Start again from Sorin settings.");
  const { t } = JSON.parse(payload);
  if (!Number.isFinite(t) || Date.now() - t > STATE_MAX_AGE_MS) throw new Error("That Gmail link expired. Start again from Sorin settings.");
}

async function tokenRequest(params) {
  const creds = await credentials();
  if (!creds) throw Object.assign(new Error("Gmail isn't set up yet."), { notConnected: true });
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: creds.id, client_secret: creds.secret, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw Object.assign(new Error("Google didn't accept the sign-in."), { status: res.status, google: data.error });
  return data;
}

/** Finishes the link: swaps Google's code for tokens and keeps the refresh token, encrypted. */
export async function completeLink({ code, state, base }) {
  checkState(state);
  const tokens = await tokenRequest({ code: String(code || ""), grant_type: "authorization_code", redirect_uri: redirectUri(base) });
  if (!tokens.refresh_token) throw new Error("Google didn't give lasting access. Remove the app at myaccount.google.com/permissions and connect again.");
  if (!String(tokens.scope || SCOPE).split(" ").every((s) => s === SCOPE || /^(openid|email|profile|https:\/\/www\.googleapis\.com\/auth\/userinfo\.(email|profile))$/.test(s))) {
    throw new Error("Google granted more access than Sorin asked for, so the link wasn't saved.");
  }
  const profile = await fetchImpl(`${API}/profile`, { headers: { Authorization: `Bearer ${tokens.access_token}` } }).then((r) => r.json()).catch(() => ({}));
  const value = JSON.stringify({ refresh: encrypt(tokens.refresh_token), email: String(profile.emailAddress || ""), connectedAt: new Date().toISOString() });
  await sql`
    INSERT INTO app_settings (key, value, updated_at) VALUES (${KEY}, ${value}::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  return { email: String(profile.emailAddress || "") };
}

/** Removes the saved token (and asks Google to revoke it). */
export async function disconnectGmail() {
  const link = await stored();
  if (link) {
    try {
      await fetchImpl(`${REVOKE_URL}?token=${encodeURIComponent(decrypt(link.refresh))}`, { method: "POST" });
    } catch (_) { /* the token is deleted here either way */ }
  }
  await sql`DELETE FROM app_settings WHERE key = ${KEY}`;
}

async function accessToken() {
  const link = await stored();
  if (!link) throw Object.assign(new Error("Gmail isn't connected."), { notConnected: true });
  try {
    return (await tokenRequest({ grant_type: "refresh_token", refresh_token: decrypt(link.refresh) })).access_token;
  } catch (err) {
    if (err.google === "invalid_grant") {
      // Revoked or expired on Google's side: forget it so the owner is asked to reconnect.
      await sql`DELETE FROM app_settings WHERE key = ${KEY}`;
      throw Object.assign(new Error("Gmail access was removed on Google's side. Connect it again in Sorin settings."), { notConnected: true });
    }
    throw err;
  }
}

async function gmail(token, path) {
  const res = await fetchImpl(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Gmail returned ${res.status}.`);
  return res.json();
}

const decode = (data) => Buffer.from(String(data || ""), "base64url").toString("utf8");
function textOf(part, out = { plain: [], html: [], pdfs: [] }) {
  if (!part) return out;
  if (part.mimeType === "text/plain" && part.body?.data) out.plain.push(decode(part.body.data));
  else if (part.mimeType === "text/html" && part.body?.data) out.html.push(decode(part.body.data));
  else if ((part.mimeType === "application/pdf" || /\.pdf$/i.test(part.filename || "")) && (part.body?.attachmentId || part.body?.data)) {
    out.pdfs.push({ name: String(part.filename || "attachment.pdf").slice(0, 80), id: part.body.attachmentId || "", data: part.body.data || "", size: Number(part.body.size) || 0 });
  }
  for (const child of part.parts || []) textOf(child, out);
  return out;
}
const MAX_PDF_BYTES = 5 * 1024 * 1024;
const stripHtml = (html) => html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#36;|&dollar;/g, "$").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();

/** One message as plain text (with any attached invoice PDFs' text): { id, from, fromName, subject, date, text }. */
async function readMessage(token, id) {
  const msg = await gmail(token, `/messages/${encodeURIComponent(id)}?format=full`);
  const header = (name) => (msg.payload?.headers || []).find((h) => h.name.toLowerCase() === name)?.value || "";
  const from = header("from");
  const address = (from.match(/<([^>]+)>/) || [null, from])[1].trim().toLowerCase();
  // The sender's display name ("MobileSentrix - Shipping Department"), not their address.
  const fromName = (from.match(/^\s*"?([^"<]*?)"?\s*</) || [])[1]?.trim().slice(0, 80) || "";
  const { plain, html, pdfs } = textOf(msg.payload);
  let text = (plain.join("\n") || stripHtml(html.join("\n"))).slice(0, 20000);
  // Suppliers often put the order total only in an attached invoice PDF
  // (e.g. MobileSentrix's "Your Order # … has been Shipped!"): its text is read too.
  for (const pdf of pdfs.slice(0, 2)) {
    if (pdf.size > MAX_PDF_BYTES) continue;
    try {
      const data = pdf.data || (await gmail(token, `/messages/${encodeURIComponent(msg.id)}/attachments/${encodeURIComponent(pdf.id)}`)).data;
      const pdfText = data ? await extractPdfText(Buffer.from(String(data), "base64url")) : "";
      if (pdfText) text += `\n\n[Attached PDF: ${pdf.name}]\n${pdfText.slice(0, 12000)}`;
    } catch (_) { /* the email's own text is still read */ }
  }
  return { id: msg.id, from: address, fromName, subject: header("subject").slice(0, 200), date: msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : "", text };
}

async function search(token, q, max) {
  const list = await gmail(token, `/messages?${new URLSearchParams({ q, maxResults: String(Math.max(1, Math.min(25, max))) })}`);
  return (list.messages || []).map((m) => m.id);
}

/**
 * Recent messages from the given senders — domains (mobilesentrix.com) or single
 * addresses. Each sender is searched on its own, so one busy supplier (promotions,
 * return notices) can't crowd out another's invoices. Read-only, newest first.
 * The sender is re-checked here (Gmail's query is a search, not a guarantee).
 */
export async function recentFromSenders(domains, { days = 14, max = 10 } = {}) {
  const token = await accessToken();
  const span = Math.max(1, Math.min(180, days));
  const out = [];
  const seen = new Set();
  for (const d of domains) {
    for (const id of await search(token, `from:(${d}) newer_than:${span}d`, max)) {
      if (seen.has(id)) continue;
      seen.add(id);
      const m = await readMessage(token, id);
      const host = m.from.split("@")[1] || "";
      if (!(d.includes("@") ? m.from === d : host === d || host.endsWith("." + d))) continue;
      out.push(m);
    }
  }
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

/**
 * Messages that look like they're from a supplier named `name` ("Phone LCD
 * Parts"): its name as the sender's name, its name run together (as in
 * phonelcdparts.com), or its name in the subject. For when the owner asks about
 * a supplier that isn't in the list yet.
 */
export async function messagesFromSupplierNamed(name, { days = 120, max = 15 } = {}) {
  const words = String(name || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return [];
  const token = await accessToken();
  const phrase = words.join(" ");
  const compact = words.join("");
  const q = `{from:"${phrase}" from:${compact} subject:"${phrase}" "${compact}"} newer_than:${Math.max(1, Math.min(365, days))}d -in:sent`;
  const out = [];
  for (const id of await search(token, q, max)) out.push(await readMessage(token, id));
  return out;
}

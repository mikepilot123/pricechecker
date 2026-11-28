// Meta (WhatsApp Business coexistence, Messenger, Instagram): webhook
// verification and parsing, encrypted token storage and the Graph API calls
// Customer Intelligence makes. Everything here only READS customer
// conversations — nothing sends a message to a customer.
//
// Credentials live in the server environment (Vercel), never in the page:
//   META_APP_SECRET        verifies webhook signatures (X-Hub-Signature-256)
//   META_VERIFY_TOKEN      the token entered when subscribing the webhook
//   META_APP_ID            WhatsApp Embedded Signup + code exchange
//   META_ES_CONFIG_ID      Embedded Signup configuration (coexistence)
//   META_TOKEN_KEY         encrypts tokens stored in the database
//   META_PAGE_ID / META_PAGE_ACCESS_TOKEN   Messenger (and Instagram via the Page)
//   META_GRAPH_VERSION     optional, default v27.0
import { createHmac, createHash, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

export const GRAPH_VERSION = () => process.env.META_GRAPH_VERSION || "v27.0";
const GRAPH = () => `https://graph.facebook.com/${GRAPH_VERSION()}`;

let fetchImpl = (...args) => fetch(...args);
/** Tests replace fetch. */
export function setMetaFetch(fn) { fetchImpl = fn || ((...args) => fetch(...args)); }

/** Which settings exist (names only — values are never returned). */
export function metaConfig() {
  const has = (k) => !!process.env[k];
  return {
    webhook: has("META_APP_SECRET") && has("META_VERIFY_TOKEN"),
    appSecret: has("META_APP_SECRET"),
    verifyToken: has("META_VERIFY_TOKEN"),
    appId: has("META_APP_ID"),
    embeddedSignup: has("META_APP_ID") && has("META_ES_CONFIG_ID") && has("META_APP_SECRET") && has("META_TOKEN_KEY"),
    tokenKey: has("META_TOKEN_KEY"),
    messenger: has("META_PAGE_ID") && has("META_PAGE_ACCESS_TOKEN"),
    graphVersion: GRAPH_VERSION(),
  };
}

// ---- Webhook security -----------------------------------------------------------
/** True when the body was signed with our app secret. */
export function verifySignature(rawBody, header) {
  const secret = process.env.META_APP_SECRET;
  if (!secret || !header || !/^sha256=[0-9a-f]{64}$/i.test(String(header))) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"), "hex");
  const given = Buffer.from(String(header).slice(7), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const eventId = (rawBody) => createHash("sha256").update(rawBody).digest("hex");

// ---- Token encryption (AES-256-GCM) ---------------------------------------------
function tokenKey() {
  const raw = process.env.META_TOKEN_KEY;
  if (!raw) throw new Error("META_TOKEN_KEY isn't set on the server.");
  return createHash("sha256").update(raw).digest();
}
export function encryptToken(token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenKey(), iv);
  const enc = Buffer.concat([cipher.update(String(token), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}
export function decryptToken(stored) {
  if (!stored) return "";
  const [v, iv, tag, enc] = String(stored).split(".");
  if (v !== "v1") throw new Error("Unknown token format.");
  const decipher = createDecipheriv("aes-256-gcm", tokenKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(enc, "base64")), decipher.final()]).toString("utf8");
}

// ---- Graph API ------------------------------------------------------------------
export class MetaError extends Error {
  constructor(message, { status = 0, code = 0, kind = "other" } = {}) {
    super(message);
    this.name = "MetaError";
    this.status = status;
    this.code = code;
    this.kind = kind; // auth | rate | permission | other
  }
}

export async function graph(path, { token, method = "GET", query = {}, body = null, timeoutMs = 15000 } = {}) {
  const url = new URL(path.startsWith("http") ? path : `${GRAPH()}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(query)) if (v != null && v !== "") url.searchParams.set(k, String(v));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url.toString(), {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    throw new MetaError("Couldn't reach Meta: " + (err?.name === "AbortError" ? "timed out" : "network error"), { kind: "network" });
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    const code = Number(e.code) || 0;
    const kind = code === 190 || res.status === 401 ? "auth"
      : [4, 17, 32, 613, 80001, 80006, 130429].includes(code) || res.status === 429 ? "rate"
      : code === 10 || code === 200 || (code >= 200 && code < 300) || res.status === 403 ? "permission" : "other";
    // Meta's message, never the token: it isn't part of the error.
    throw new MetaError(String(e.message || `HTTP ${res.status}`).slice(0, 300), { status: res.status, code, kind });
  }
  return data;
}

// ---- Parsing webhooks into one message shape ------------------------------------
const tsFromSeconds = (s) => new Date(Number(s) * 1000);

function waBody(m) {
  const t = m.type;
  if (t === "text") return { kind: "text", body: m.text?.body || "" };
  if (["image", "video", "document", "sticker", "audio"].includes(t)) {
    const part = m[t] || {};
    const label = { image: "photo", video: "video", document: "document", sticker: "sticker", audio: part.voice ? "voice note" : "audio" }[t];
    return { kind: t, body: part.caption ? `[${label}] ${part.caption}` : `[${label}${part.filename ? ": " + part.filename : ""}]`, media: { type: t, mime: part.mime_type || "", id: part.id || "" } };
  }
  if (t === "button") return { kind: "button", body: m.button?.text || "" };
  if (t === "interactive") return { kind: "interactive", body: m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || "[reply]" };
  if (t === "location") return { kind: "location", body: `[location${m.location?.name ? ": " + m.location.name : ""}]` };
  if (t === "contacts") return { kind: "contacts", body: "[shared a contact]" };
  if (t === "reaction") return { kind: "reaction", body: m.reaction?.emoji ? `[reacted ${m.reaction.emoji}]` : "[removed a reaction]" };
  if (t === "order") return { kind: "order", body: "[sent an order]" };
  return { kind: t || "unsupported", body: "[message type not shown]" };
}

function waReferral(m) {
  const r = m.referral;
  if (!r) return null;
  return { source: "ad", type: r.source_type || "", id: r.source_id || "", url: r.source_url || "", headline: r.headline || "", body: (r.body || "").slice(0, 300) };
}

/**
 * Parses one webhook delivery. Returns { messages, contactNames, notes, channel }.
 * Unknown shapes are skipped, never thrown on.
 */
export function parseWebhook(payload) {
  const out = { messages: [], contactNames: [], notes: [], channel: "" };
  if (!payload || typeof payload !== "object") return out;
  if (payload.object === "whatsapp_business_account") {
    out.channel = "whatsapp";
    for (const entry of payload.entry || []) for (const change of entry.changes || []) parseWhatsAppChange(change, out);
  } else if (payload.object === "page" || payload.object === "instagram") {
    out.channel = payload.object === "page" ? "messenger" : "instagram";
    for (const entry of payload.entry || []) for (const ev of entry.messaging || []) parseMessengerEvent(out.channel, String(entry.id || ""), ev, out);
  }
  return out;
}

function waContactInfo(value) {
  const map = new Map();
  for (const c of value.contacts || []) {
    const info = { name: c.profile?.name || "", username: c.profile?.username || "", phone: c.wa_id || "" };
    if (c.wa_id) map.set(c.wa_id, info);
    if (c.user_id) map.set(c.user_id, info);
  }
  return map;
}

function parseWhatsAppChange(change, out) {
  const value = change.value || {};
  const field = change.field;
  const contacts = waContactInfo(value);
  const businessPhone = String(value.metadata?.display_phone_number || "").replace(/\D/g, "");
  const push = (m, direction, userPhone, userId, origin) => {
    const key = userPhone || (userId ? "bsuid:" + userId : "");
    if (!key || !m.id) return;
    const info = contacts.get(userPhone) || contacts.get(userId) || {};
    const { kind, body, media } = waBody(m);
    out.messages.push({
      channel: "whatsapp", contactExternalId: key, phone: userPhone || info.phone || "", name: info.name || "", username: info.username || "",
      externalId: m.id, direction, sentAt: tsFromSeconds(m.timestamp), kind, body, media, referral: waReferral(m), origin,
    });
  };
  if (field === "messages") {
    for (const m of value.messages || []) push(m, "in", m.from || "", m.from_user_id || "", "webhook");
    for (const e of value.errors || []) out.notes.push(`WhatsApp error ${e.code}: ${e.title || e.message || ""}`.trim());
  } else if (field === "smb_message_echoes") {
    for (const m of value.message_echoes || []) push(m, "out", m.to || "", m.to_user_id || "", "echo");
  } else if (field === "history") {
    for (const h of value.history || []) {
      if (h.errors?.length) { for (const e of h.errors) out.notes.push(e.code === 2593109 ? "The business chose not to share WhatsApp chat history." : `History error ${e.code}`); continue; }
      if (h.metadata) out.notes.push(`history:${h.metadata.phase}:${h.metadata.progress}`);
      for (const thread of h.threads || []) {
        const userPhone = thread.context?.wa_id || thread.id || "";
        const userId = thread.context?.user_id || "";
        if (thread.context?.username) contacts.set(userPhone || userId, { name: "", username: thread.context.username, phone: userPhone });
        for (const m of thread.messages || []) {
          const fromBusiness = m.from && businessPhone && String(m.from).replace(/\D/g, "") === businessPhone;
          push(m, fromBusiness || m.to ? "out" : "in", userPhone, userId, "history");
        }
      }
    }
  } else if (field === "smb_app_state_sync") {
    for (const s of value.state_sync || []) {
      const c = s.contact || {};
      if (c.phone_number) out.contactNames.push({ channel: "whatsapp", phone: c.phone_number, name: c.full_name || c.first_name || "", action: s.action || "add" });
    }
  } else if (field === "account_update") {
    out.notes.push(`account_update:${value.event || ""}`);
  }
}

function parseMessengerEvent(channel, businessId, ev, out) {
  const sender = String(ev.sender?.id || "");
  const recipient = String(ev.recipient?.id || "");
  const outbound = !!ev.message?.is_echo || sender === businessId;
  const contact = outbound ? recipient : sender;
  if (!contact) return;
  const sentAt = new Date(Number(ev.timestamp) || Date.now());
  const referralRaw = ev.referral || ev.message?.referral || ev.postback?.referral;
  const referral = referralRaw ? {
    source: String(referralRaw.source || "").toLowerCase() || "ref", type: referralRaw.type || "", id: referralRaw.ad_id || referralRaw.ref || "",
    headline: referralRaw.ads_context_data?.ad_title || "", url: referralRaw.source_url || "",
  } : null;
  if (ev.message?.mid) {
    const atts = ev.message.attachments || [];
    const text = ev.message.text || "";
    const attText = atts.map((a) => `[${a.type || "attachment"}]`).join(" ");
    out.messages.push({
      channel, contactExternalId: contact, phone: "", name: "", externalId: ev.message.mid,
      direction: outbound ? "out" : "in", sentAt, kind: text ? "text" : (atts[0]?.type || "attachment"),
      body: [attText, text].filter(Boolean).join(" ").trim(), media: atts.length ? { types: atts.map((a) => a.type) } : null,
      referral, origin: outbound ? "echo" : "webhook",
    });
  } else if (ev.postback) {
    out.messages.push({
      channel, contactExternalId: contact, phone: "", name: "", externalId: ev.postback.mid || `postback:${contact}:${ev.timestamp}`,
      direction: "in", sentAt, kind: "postback", body: `[tapped: ${ev.postback.title || "button"}]`, referral, origin: "webhook",
    });
  } else if (referral) {
    out.messages.push({
      channel, contactExternalId: contact, phone: "", name: "", externalId: `referral:${contact}:${ev.timestamp}`,
      direction: "in", sentAt, kind: "referral", body: `[started from ${referral.source === "ads" ? "an ad" : "a link"}${referral.headline ? ": " + referral.headline : ""}]`, referral, origin: "webhook",
    });
  }
}

// ---- Messenger --------------------------------------------------------------------
export const pageToken = () => process.env.META_PAGE_ACCESS_TOKEN || "";

export async function verifyMessenger() {
  const page = await graph(process.env.META_PAGE_ID, { token: pageToken(), query: { fields: "id,name" } });
  return { id: page.id, name: page.name || "" };
}

/** A Messenger user's name (best effort; needs the page token). */
export async function messengerName(psid) {
  try {
    const u = await graph(psid, { token: pageToken(), query: { fields: "name,first_name,last_name" } });
    return u.name || [u.first_name, u.last_name].filter(Boolean).join(" ");
  } catch (_) { return ""; }
}

/**
 * Imports one page of past Messenger conversations. Meta returns details for
 * only the 20 most recent messages of each conversation. Resumable: pass the
 * returned cursor to continue.
 */
export async function importMessengerPage({ cursor = "", pageSize = 10 } = {}) {
  const pageId = process.env.META_PAGE_ID;
  const token = pageToken();
  const list = await graph(`${pageId}/conversations`, {
    token,
    query: { platform: "messenger", fields: "id,updated_time,participants", limit: pageSize, after: cursor },
  });
  const messages = [];
  for (const conv of list.data || []) {
    const detail = await graph(conv.id, { token, query: { fields: "messages.limit(20){id,created_time,from,to,message,attachments}" } });
    const people = (conv.participants?.data || []).filter((p) => String(p.id) !== String(pageId));
    const person = people[0] || {};
    for (const m of detail.messages?.data || []) {
      const fromPage = String(m.from?.id || "") === String(pageId);
      const atts = (m.attachments?.data || []).map((a) => `[${a.mime_type?.split("/")[0] || "attachment"}]`).join(" ");
      messages.push({
        channel: "messenger", contactExternalId: String(person.id || (fromPage ? m.to?.data?.[0]?.id : m.from?.id) || ""),
        phone: "", name: person.name || (fromPage ? "" : m.from?.name || ""), externalId: m.id,
        direction: fromPage ? "out" : "in", sentAt: new Date(m.created_time), kind: m.message ? "text" : "attachment",
        body: [atts, m.message || ""].filter(Boolean).join(" ").trim(), origin: "import",
      });
    }
  }
  return { messages, conversations: (list.data || []).length, next: list.paging?.cursors?.after && list.paging?.next ? list.paging.cursors.after : "" };
}

// ---- WhatsApp coexistence (Embedded Signup) ---------------------------------------
/** Exchanges the Embedded Signup code for a business token. */
export async function exchangeCode(code) {
  const data = await graph("oauth/access_token", {
    query: { client_id: process.env.META_APP_ID, client_secret: process.env.META_APP_SECRET, code },
  });
  if (!data.access_token) throw new MetaError("Meta didn't return an access token.");
  return data.access_token;
}

export async function whatsappNumberInfo(phoneNumberId, token) {
  return graph(phoneNumberId, { token, query: { fields: "id,display_phone_number,verified_name,is_on_biz_app,platform_type" } });
}

export async function subscribeApp(wabaId, token) {
  return graph(`${wabaId}/subscribed_apps`, { token, method: "POST" });
}

/** Starts contact or history sync. Meta allows each ONCE per onboarding. */
export async function startSmbSync(phoneNumberId, token, syncType) {
  return graph(`${phoneNumberId}/smb_app_data`, { token, method: "POST", body: { messaging_product: "whatsapp", sync_type: syncType } });
}

// Sending invoices by email from the shop's own mailboxes.
//
// Staff link one or more "sender" accounts in Settings → Email (Gmail with
// an app password, Zoho Mail, or any SMTP server). Mail goes out through
// that mailbox, so it comes from the shop's real address and lands in its
// Sent folder. If Resend is configured on the server (RESEND_API_KEY +
// INVOICE_FROM_EMAIL) it's offered as an extra sender.
//
// Passwords are encrypted at rest (AES-256-GCM) and never returned to the
// browser. EMAIL_DRY_RUN=1 (the local dev server) captures messages instead
// of sending them.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import { resolveMx, resolve4 } from "node:dns/promises";
import { sql } from "./db.js";
import { collectionEmailHtml, collectionUrl } from "./collection-booking.js";

const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const RESEND_FROM = process.env.INVOICE_FROM_EMAIL || "";
const RESEND_ID = "resend";
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/* ---- Encryption ---------------------------------------------------------- */
// EMAIL_CREDENTIALS_KEY if set, else derived from DATABASE_URL (a stable
// server-only secret) — so no new setup is needed to start linking accounts.
function key() {
  const secret = process.env.EMAIL_CREDENTIALS_KEY || `email-credentials:${process.env.DATABASE_URL || process.env.POSTGRES_URL || ""}`;
  return createHash("sha256").update(secret).digest();
}

export function encrypt(plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}

export function decrypt(stored) {
  const [version, iv, tag, data] = String(stored || "").split(":");
  if (version !== "v1") throw new Error("This account's password needs to be entered again.");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("This account's password can't be read any more — edit the account and enter it again.");
  }
}

/* ---- Senders ------------------------------------------------------------- */
const clean = (v, max = 200) => String(v ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max);

function rowToSender(row) {
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    fromName: row.from_name,
    fromEmail: row.from_email,
    host: row.host,
    port: row.port,
    secure: !!row.secure,
    username: row.username,
    hasPassword: !!row.password_enc,
    isDefault: !!row.is_default,
    lastTestedAt: row.last_tested_at ? new Date(row.last_tested_at).toISOString() : null,
    lastError: row.last_error || "",
  };
}

function resendSender(anyDefault) {
  if (!RESEND_API_KEY || !RESEND_FROM) return null;
  return {
    id: RESEND_ID,
    provider: "resend",
    label: "App mail service",
    fromName: "",
    fromEmail: RESEND_FROM.replace(/^.*<([^>]+)>.*$/, "$1"),
    isDefault: !anyDefault,
    builtIn: true,
  };
}

export async function listSenders() {
  const rows = await sql`SELECT * FROM email_accounts ORDER BY is_default DESC, created_at ASC`;
  const senders = rows.map(rowToSender);
  const resend = resendSender(senders.some((s) => s.isDefault));
  return resend ? [...senders, resend] : senders;
}

export async function saveSender(input) {
  const fromEmail = clean(input.fromEmail).toLowerCase();
  if (!EMAIL_RE.test(fromEmail)) throw new Error("Enter a valid email address to send from.");
  const host = clean(input.host, 120).toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) throw new Error("Enter the mail server (SMTP host), e.g. smtp.gmail.com.");
  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Enter a valid port (usually 465 or 587).");
  const secure = input.secure == null ? port === 465 : !!input.secure;
  const username = clean(input.username, 200) || fromEmail;
  const provider = ["gmail", "zoho", "smtp"].includes(input.provider) ? input.provider : "smtp";
  const label = clean(input.label, 80) || fromEmail;
  const fromName = clean(input.fromName, 120);
  const password = input.password ? String(input.password).replace(/\s+/g, provider === "gmail" ? "" : " ").trim() : "";
  const isDefault = !!input.isDefault;

  let id = clean(input.id, 64);
  if (id) {
    const existing = await sql`SELECT id FROM email_accounts WHERE id = ${id}`;
    if (!existing.length) throw new Error("Email account not found.");
    if (password) {
      await sql`UPDATE email_accounts SET password_enc = ${encrypt(password)} WHERE id = ${id}`;
    }
    await sql`
      UPDATE email_accounts
      SET provider = ${provider}, label = ${label}, from_name = ${fromName}, from_email = ${fromEmail},
          host = ${host}, port = ${port}, secure = ${secure}, username = ${username}, updated_at = now()
      WHERE id = ${id}
    `;
  } else {
    if (!password) throw new Error("Enter the password (for Gmail, an app password).");
    id = "EML-" + randomUUID().slice(0, 8).toUpperCase();
    const count = await sql`SELECT COUNT(*)::int AS n FROM email_accounts`;
    await sql`
      INSERT INTO email_accounts (id, provider, label, from_name, from_email, host, port, secure, username, password_enc, is_default)
      VALUES (${id}, ${provider}, ${label}, ${fromName}, ${fromEmail}, ${host}, ${port}, ${secure}, ${username}, ${encrypt(password)}, ${isDefault || count[0].n === 0})
    `;
  }
  if (isDefault) await setDefaultSender(id);
  return (await listSenders()).find((s) => s.id === id);
}

export async function setDefaultSender(id) {
  await sql`UPDATE email_accounts SET is_default = (id = ${clean(id, 64)})`;
  return listSenders();
}

export async function deleteSender(id) {
  const rows = await sql`DELETE FROM email_accounts WHERE id = ${clean(id, 64)} RETURNING is_default`;
  if (!rows.length) throw new Error("Email account not found.");
  if (rows[0].is_default) {
    // Keep a default when other accounts remain.
    await sql`UPDATE email_accounts SET is_default = TRUE WHERE id = (SELECT id FROM email_accounts ORDER BY created_at ASC LIMIT 1)`;
  }
  return listSenders();
}

async function loadSender(id) {
  const all = await listSenders();
  const sender = id ? all.find((s) => s.id === id) : all.find((s) => s.isDefault) || all[0];
  if (!sender) throw new Error("No email account is linked yet — add one in Settings → Email.");
  return sender;
}

/* ---- Transport ----------------------------------------------------------- */
// Messages captured by EMAIL_DRY_RUN (local dev/testing only).
export const dryRunOutbox = [];

async function transportFor(sender) {
  if (process.env.EMAIL_DRY_RUN === "1") {
    return nodemailer.createTransport({ jsonTransport: true });
  }
  const rows = await sql`SELECT password_enc FROM email_accounts WHERE id = ${sender.id}`;
  if (!rows.length || !rows[0].password_enc) throw new Error("This account has no password saved — edit it in Settings → Email.");
  return nodemailer.createTransport({
    host: sender.host,
    port: sender.port,
    secure: sender.secure,
    requireTLS: !sender.secure,
    auth: { user: sender.username, pass: decrypt(rows[0].password_enc) },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
}

// Turns SMTP errors into something staff can act on.
function friendlySmtpError(err, sender) {
  const msg = String((err && (err.response || err.message)) || err);
  if (/535|534|Username and Password not accepted|Invalid login|authentication failed/i.test(msg)) {
    return sender.provider === "gmail"
      ? "Gmail rejected the login. Use a Google app password (not your normal password) and check the address is right."
      : "The mail server rejected the username or password.";
  }
  if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|Greeting never received|Connection timeout/i.test(msg)) {
    return `Couldn't reach ${sender.host}:${sender.port} — check the server and port.`;
  }
  return msg.slice(0, 300);
}

async function deliver(sender, message) {
  const from = sender.fromName ? { name: sender.fromName, address: sender.fromEmail } : sender.fromEmail;
  if (sender.id === RESEND_ID && process.env.EMAIL_DRY_RUN !== "1") {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: message.to,
        cc: message.cc && message.cc.length ? message.cc : undefined,
        reply_to: message.replyTo || undefined,
        subject: message.subject,
        html: message.html,
        text: message.text,
        attachments: (message.attachments || []).map((a) => ({ filename: a.filename, content: a.content.toString("base64") })),
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw Object.assign(new Error("Email failed: " + (data.message || JSON.stringify(data))), { responseCode: resp.status });
    return { id: data.id || "" };
  }
  const transport = await transportFor(sender);
  // Measured before sending: nodemailer converts attachment content in place.
  const attachmentSizes = (message.attachments || []).map((a) => ({ filename: a.filename, bytes: a.content.length }));
  try {
    const info = await transport.sendMail({ from, ...message });
    if (process.env.EMAIL_DRY_RUN === "1") {
      dryRunOutbox.push({ from, ...message, attachments: attachmentSizes });
    }
    if (sender.id !== RESEND_ID) {
      await sql`UPDATE email_accounts SET last_tested_at = now(), last_error = '' WHERE id = ${sender.id}`;
    }
    return { id: info.messageId || "" };
  } catch (err) {
    const friendly = friendlySmtpError(err, sender);
    if (sender.id !== RESEND_ID) await sql`UPDATE email_accounts SET last_error = ${friendly} WHERE id = ${sender.id}`;
    throw Object.assign(new Error(friendly), { code: err.code, responseCode: err.responseCode });
  }
}

/** Sends a short test message from the account to itself. */
export async function testSender(id) {
  const sender = await loadSender(id);
  await deliver(sender, {
    to: [sender.fromEmail],
    subject: "Test email from JQ Electronics Repair Hub",
    text: "This account is linked correctly — invoices can be emailed from it.",
    html: "<p>This account is linked correctly — invoices can be emailed from it.</p>",
  });
  return { ok: true, sentTo: sender.fromEmail };
}

/* ---- Invoice email -------------------------------------------------------- */
function parseAddresses(value, label) {
  const list = (Array.isArray(value) ? value : String(value || "").split(/[,;\s]+/))
    .map((a) => String(a || "").trim().toLowerCase())
    .filter(Boolean);
  const bad = list.find((a) => !EMAIL_RE.test(a));
  if (bad) throw new Error(`"${bad}" isn't a valid ${label} address.`);
  if (list.length > 10) throw new Error(`Too many ${label} addresses (10 max).`);
  return [...new Set(list)];
}

// Misspellings of the big mail providers seen in typed addresses. Mail to
// these bounces with "Address not found", so it's stopped before sending.
const DOMAIN_TYPOS = {
  "gmail.con": "gmail.com", "gmail.co": "gmail.com", "gmail.cm": "gmail.com", "gmail.om": "gmail.com", "gmail.comm": "gmail.com",
  "gmail.cim": "gmail.com", "gmail.vom": "gmail.com", "gmail.xom": "gmail.com", "gmail.coom": "gmail.com", "gmail.c": "gmail.com",
  "gmial.com": "gmail.com", "gmaill.com": "gmail.com", "gmai.com": "gmail.com", "gmal.com": "gmail.com", "gamil.com": "gmail.com",
  "gnail.com": "gmail.com", "gmali.com": "gmail.com", "gmil.com": "gmail.com", "gemail.com": "gmail.com", "g.mail.com": "gmail.com", "gmail.com.com": "gmail.com",
  "hotmail.con": "hotmail.com", "hotmail.co": "hotmail.com", "hotmial.com": "hotmail.com", "hotmal.com": "hotmail.com", "hotmai.com": "hotmail.com", "hotnail.com": "hotmail.com",
  "yahoo.con": "yahoo.com", "yahoo.co": "yahoo.com", "yaho.com": "yahoo.com", "yahooo.com": "yahoo.com", "yhoo.com": "yahoo.com",
  "outlook.con": "outlook.com", "outlook.co": "outlook.com", "outlok.com": "outlook.com", "outloo.com": "outlook.com",
  "icloud.con": "icloud.com", "icloud.co": "icloud.com", "iclod.com": "icloud.com", "icoud.com": "icloud.com",
  "live.con": "live.com", "aol.con": "aol.com",
};

// Whether a domain can receive mail at all: it has an MX record, or (the
// fallback mail servers use) an address record. null = couldn't tell (DNS
// slow or down) — then the send goes ahead rather than blocking on it.
const domainChecks = new Map();
// The big providers always take mail; no lookup needed.
const KNOWN_MAIL_DOMAINS = new Set(["gmail.com", "googlemail.com", "hotmail.com", "outlook.com", "live.com", "msn.com", "yahoo.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com"]);
async function dnsAnswering() {
  try {
    const mx = await Promise.race([resolveMx("gmail.com"), new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 4000))]);
    return mx.length > 0;
  } catch (_) {
    return false;
  }
}
async function domainReceivesMail(domain) {
  if (KNOWN_MAIL_DOMAINS.has(domain)) return true;
  if (domainChecks.has(domain)) return domainChecks.get(domain);
  const within = (p) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEOUT" })), 4000))]);
  const missing = (err) => ["ENOTFOUND", "ENODATA", "NXDOMAIN"].includes(err && err.code);
  let answer = null;
  try {
    const mx = await within(resolveMx(domain));
    answer = mx.some((r) => r.exchange && r.exchange !== ".");
  } catch (err) {
    if (missing(err)) {
      try { answer = (await within(resolve4(domain))).length > 0; } catch (e2) { answer = missing(e2) ? false : null; }
    }
  }
  // "No such domain" only counts when DNS is answering at all: if a domain
  // that certainly takes mail doesn't resolve either, DNS is down, not the address.
  if (answer === false && !(await dnsAnswering())) return null;
  if (answer !== null) domainChecks.set(domain, answer);
  return answer;
}

/**
 * Stops mail to an address that can only bounce ("Address not found"): a
 * misspelt provider (gmail.con) or a domain with no mail server. Throws a
 * message staff can act on; anything it can't check is let through.
 */
export async function checkRecipients(list, label = "To") {
  for (const address of list) {
    const domain = address.split("@").pop();
    const fix = DOMAIN_TYPOS[domain];
    if (fix) throw new Error(`"${address}" looks misspelt — did you mean ${address.replace(/@[^@]+$/, "@" + fix)}? Fix the ${label} address and try again.`);
    if (process.env.EMAIL_DRY_RUN === "1" || process.env.EMAIL_SKIP_DOMAIN_CHECK === "1") continue;
    if (await domainReceivesMail(domain) === false) {
      throw new Error(`"${address}" can't receive email — "${domain}" has no mail server. Check the ${label} address with the client.`);
    }
  }
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (v) => Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const displayDate = (ymd) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  return m ? `${m[3]} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "";
};

/* ---- Email template (Settings → Email → Email design) --------------------
   The customer email is Shopify-style: logo + invoice number, a heading and
   the staff's note, a "View invoice" button, an invoice summary, customer
   information and a contact footer. Staff can restyle it and reword it; the
   choices live in app_settings under "invoice_email_template". Text fields
   accept placeholders like {first_name} and are always escaped (plain text,
   never raw HTML). */
const TEMPLATE_KEY = "invoice_email_template";
const DEFAULT_LOGO_URL = process.env.INVOICE_LOGO_URL || "https://mikepilot123.github.io/pricechecker/assets/branding/jq-electronics-logo.png";

export const EMAIL_FONTS = {
  modern: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif",
  classic: "Georgia,'Times New Roman',Times,serif",
  friendly: "'Trebuchet MS','Lucida Grande',Verdana,sans-serif",
};

// Defaults reproduce the original "card" email: dark header bar with the
// shop name, a "Dear …" note, and a centred balance box with a View invoice
// button. Everything else (logo, headings, items, customer info, footer) is
// off by default but can be switched on in Settings → Email → Email design.
export const EMAIL_TEMPLATE_DEFAULTS = {
  accentColor: "#1f5fbf",
  headerColor: "#3c3d3a",
  font: "modern",
  showLogo: false,
  logoUrl: "",
  logoWidth: 140,
  logoAlign: "left",
  subject: "Invoice {invoice_number} from {business_name}",
  headingDue: "",
  headingPaid: "",
  showDueLine: false,
  message: "Dear {first_name},\n\nThank you for choosing JQ Electronics. Please find attached invoice {invoice_number} for {total}. {balance_sentence}\n\nIf you have any questions, just reply to this email.\n\nRegards,\n{sender_name}",
  buttonText: "View invoice",
  showSummary: true,
  showItems: false,
  showCustomerInfo: false,
  footerText: "",
  showAddress: false,
};

export const EMAIL_PLACEHOLDERS = [
  "first_name", "customer_name", "invoice_number", "total", "amount_paid", "balance_due", "balance_sentence",
  "due_date", "invoice_date", "business_name", "business_email", "sender_name",
];

function normalizeTemplate(raw) {
  const v = raw && typeof raw === "object" ? raw : {};
  const d = EMAIL_TEMPLATE_DEFAULTS;
  const text = (value, fallback, max) => (value == null ? fallback : String(value).slice(0, max));
  const bool = (value, fallback) => (value == null ? fallback : !!value);
  const url = String(v.logoUrl || "").trim();
  return {
    accentColor: /^#[0-9a-f]{6}$/i.test(v.accentColor || "") ? v.accentColor.toLowerCase() : d.accentColor,
    headerColor: /^#[0-9a-f]{6}$/i.test(v.headerColor || "") ? v.headerColor.toLowerCase() : d.headerColor,
    font: EMAIL_FONTS[v.font] ? v.font : d.font,
    showLogo: bool(v.showLogo, d.showLogo),
    logoUrl: /^https:\/\/[^\s"'<>]+$/i.test(url) ? url.slice(0, 500) : "",
    logoWidth: Math.min(260, Math.max(60, Math.round(Number(v.logoWidth) || d.logoWidth))),
    logoAlign: v.logoAlign === "center" ? "center" : "left",
    subject: text(v.subject, d.subject, 200).replace(/[\r\n]+/g, " "),
    headingDue: text(v.headingDue, d.headingDue, 120),
    headingPaid: text(v.headingPaid, d.headingPaid, 120),
    showDueLine: bool(v.showDueLine, d.showDueLine),
    message: text(v.message, d.message, 3000),
    buttonText: text(v.buttonText, d.buttonText, 40) || d.buttonText,
    showSummary: bool(v.showSummary, d.showSummary),
    showItems: bool(v.showItems, d.showItems),
    showCustomerInfo: bool(v.showCustomerInfo, d.showCustomerInfo),
    footerText: text(v.footerText, d.footerText, 600),
    showAddress: bool(v.showAddress, d.showAddress),
  };
}

export async function getEmailTemplate() {
  const rows = await sql`SELECT value FROM app_settings WHERE key = ${TEMPLATE_KEY}`;
  return normalizeTemplate(rows.length ? rows[0].value : null);
}

export async function saveEmailTemplate(patch) {
  const merged = normalizeTemplate({ ...(await getEmailTemplate()), ...(patch && typeof patch === "object" ? patch : {}) });
  await sql`
    INSERT INTO app_settings (key, value) VALUES (${TEMPLATE_KEY}, ${JSON.stringify(merged)}::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `;
  return merged;
}

export async function resetEmailTemplate() {
  await sql`DELETE FROM app_settings WHERE key = ${TEMPLATE_KEY}`;
  return normalizeTemplate(null);
}

// Replaces {placeholders} with this invoice's values (unknown ones are left).
export function fillPlaceholders(textValue, invoice, senderName = "") {
  const cur = invoice.currency || "TTD";
  const values = {
    first_name: (invoice.billTo?.name || "").trim().split(/\s+/)[0] || "there",
    customer_name: invoice.billTo?.name || "",
    invoice_number: invoice.number || "",
    total: `${cur}${money(invoice.total)}`,
    amount_paid: `${cur}${money(invoice.paymentMade)}`,
    balance_due: `${cur}${money(invoice.balanceDue)}`,
    balance_sentence: Number(invoice.balanceDue || 0) > 0.004
      ? `A balance of ${cur}${money(invoice.balanceDue)} is due${invoice.dueDate ? ` by ${displayDate(invoice.dueDate)}` : ""}.`
      : "This invoice is paid in full — thank you!",
    due_date: displayDate(invoice.dueDate),
    invoice_date: displayDate(invoice.invoiceDate),
    business_name: invoice.business?.name || "JQ Electronics Ltd.",
    business_email: invoice.business?.email || "",
    sender_name: senderName || "JQ Electronics",
  };
  return String(textValue || "").replace(/\{([a-z_]+)\}/g, (m, k) => (k in values ? values[k] : m));
}

// A realistic invoice for the Settings preview.
export function sampleInvoice(business) {
  return {
    number: "INV-000123",
    currency: "TTD",
    invoiceDate: new Date().toISOString().slice(0, 10),
    dueDate: new Date().toISOString().slice(0, 10),
    terms: "Due on Receipt",
    billTo: { name: "Ryan Rampersad", phone: "868 444 5555", email: "ryan@example.com" },
    items: [
      { description: "HP Stream Keyboard Replacement", detail: "Custom order — 2 weeks", qty: 1, rate: 900, amount: 900 },
      { description: "Courier Pick up and Drop off fee", detail: "", qty: 1, rate: 150, amount: 150 },
    ],
    subTotal: 1050,
    total: 1050,
    paymentMade: 750,
    balanceDue: 300,
    business,
  };
}

// The "card" email: grey page, white card, header bar, the staff's note, and
// a centred balance box with the View invoice button. Optional parts come
// from the saved design. Table-based with inline styles so it renders the
// same in Gmail, Outlook and on phones.
export function invoiceEmailHtml(invoice, message, invoiceUrl, template, senderName = "") {
  const t = normalizeTemplate(template);
  const FONT = EMAIL_FONTS[t.font];
  const accent = t.accentColor;
  const fill = (v) => fillPlaceholders(v, invoice, senderName);
  const cur = invoice.currency || "TTD";
  const b = invoice.business || {};
  const balance = Number(invoice.balanceDue || 0);
  const paid = Number(invoice.paymentMade || 0);
  const isPaid = balance <= 0.004;
  const heading = fill(isPaid ? t.headingPaid : t.headingDue).trim();
  const note = esc(message).trim().replace(/\n/g, "<br>");
  const footer = esc(fill(t.footerText)).trim().replace(/\n/g, "<br>")
    .replace(/([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/gi, `<a href="mailto:$1" style="color:${accent};text-decoration:none">$1</a>`);
  const muted = "color:#666666";

  const header = t.showLogo
    ? `<tr><td style="padding:20px 24px;border-bottom:1px solid #e3e6ea;text-align:${t.logoAlign === "center" ? "center" : "left"}">
        <img src="${esc(t.logoUrl || DEFAULT_LOGO_URL)}" width="${t.logoWidth}" alt="${esc(b.name || "JQ Electronics")}" style="display:inline-block;width:${t.logoWidth}px;max-width:100%;height:auto;border:0">
      </td></tr>`
    : `<tr><td style="background:${t.headerColor};color:#ffffff;padding:18px 24px;font-size:16px;font-weight:bold;text-align:${t.logoAlign === "center" ? "center" : "left"}">${esc(b.name || "JQ Electronics Ltd.")}</td></tr>`;

  const dueLine = t.showDueLine
    ? `<p style="margin:0 0 14px;font-size:14px;${muted}">${isPaid ? "This invoice is paid in full." : `${esc(cur)}${esc(money(balance))} is due${invoice.dueDate ? ` by ${esc(displayDate(invoice.dueDate))}` : ""}.`}</p>`
    : "";

  const itemsTable = t.showItems ? `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;text-align:left">
      ${(invoice.items || []).map((item) => `<tr>
        <td style="padding:8px 0;border-bottom:1px solid #e3e6ea;font-size:14px;color:#333333">${esc(item.description)}${Number(item.qty) !== 1 ? ` &times; ${esc(item.qty)}` : ""}${item.detail ? `<br><span style="font-size:12px;${muted}">${esc(item.detail)}</span>` : ""}</td>
        <td style="padding:8px 0 8px 12px;border-bottom:1px solid #e3e6ea;font-size:14px;color:#333333;text-align:right;white-space:nowrap">${esc(cur)}${esc(money(item.amount))}</td>
      </tr>`).join("")}
    </table>` : "";

  const button = invoiceUrl
    ? `<a href="${esc(invoiceUrl)}" style="display:inline-block;margin-top:14px;background:${accent};color:#ffffff;text-decoration:none;padding:10px 22px;border-radius:6px;font-weight:bold;font-size:14px;font-family:${FONT}">${esc(fill(t.buttonText))}</a>`
    : "";

  const summary = t.showSummary ? `
      <tr><td style="padding:0 24px 24px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e3e6ea;border-radius:6px;background:#fafafa">
          <tr><td style="padding:16px 18px;text-align:center">
            ${itemsTable}
            <div style="font-size:12px;${muted};text-transform:uppercase;letter-spacing:.06em">Invoice ${esc(invoice.number)}</div>
            <div style="font-size:26px;font-weight:bold;margin:6px 0;color:#111111">${esc(cur)}${esc(money(isPaid ? invoice.total : balance))}</div>
            <div style="font-size:13px;${muted}">${isPaid ? "Paid in full" : `Balance due${invoice.dueDate ? ` · Due ${esc(displayDate(invoice.dueDate))}` : ""}`}</div>
            <div style="font-size:12px;color:#888888;margin-top:4px">Total ${esc(cur)}${esc(money(invoice.total))}${paid ? ` · Paid ${esc(cur)}${esc(money(paid))}` : ""}</div>
            ${button}
          </td></tr>
        </table>
      </td></tr>` : (button ? `<tr><td style="padding:0 24px 24px">${button}</td></tr>` : "");

  const customerInfo = t.showCustomerInfo ? `
      <tr><td style="padding:0 24px 24px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e3e6ea"><tr>
          <td width="50%" valign="top" style="padding:14px 12px 0 0;font-size:13px;line-height:1.5;${muted}"><strong style="color:#333333">Bill to</strong><br>${[esc(invoice.billTo?.name), esc(invoice.billTo?.phone), esc(invoice.billTo?.email)].filter(Boolean).join("<br>")}</td>
          <td width="50%" valign="top" style="padding:14px 0 0;font-size:13px;line-height:1.5;${muted}"><strong style="color:#333333">Invoice details</strong><br>${[
            `Invoice ${esc(invoice.number)}`,
            invoice.invoiceDate ? `Issued ${esc(displayDate(invoice.invoiceDate))}` : "",
            invoice.dueDate ? `Due ${esc(displayDate(invoice.dueDate))}` : "",
            esc(invoice.terms || ""),
          ].filter(Boolean).join("<br>")}</td>
        </tr></table>
      </td></tr>` : "";

  const footerBlock = footer || t.showAddress ? `
    <tr><td style="padding:16px 12px 0;text-align:center;font-size:12px;line-height:1.5;color:#888888">
      ${footer ? `<div>${footer}</div>` : ""}
      ${t.showAddress ? `<div style="margin-top:4px">${esc(b.name || "JQ Electronics Ltd.")}${(b.addressLines || []).length ? " · " + (b.addressLines || []).map(esc).join(", ") : ""}</div>` : ""}
    </td></tr>` : "";

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Invoice ${esc(invoice.number)}</title></head>
<body style="margin:0;background:#f4f5f7;font-family:${FONT};color:#333333">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 12px;font-family:${FONT}"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
      <tr><td>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;overflow:hidden;border:1px solid #e3e6ea">
          ${header}
          <tr><td style="padding:24px;font-size:14px;line-height:1.6">
            ${heading ? `<h2 style="margin:0 0 10px;font-size:20px;font-weight:bold;color:#111111">${esc(heading)}</h2>` : ""}
            ${dueLine}
            ${note}
          </td></tr>
          ${summary}
          ${customerInfo}
        </table>
      </td></tr>
      ${footerBlock}
    </table>
  </td></tr></table>
</body></html>`;
}

// Plain-text version for mail apps that don't show HTML.
function invoiceEmailText(invoice, message, invoiceUrl, template, senderName) {
  const t = normalizeTemplate(template);
  const cur = invoice.currency || "TTD";
  const balance = Number(invoice.balanceDue || 0);
  const lines = [
    `Invoice ${invoice.number}`,
    "",
    String(message || "").trim(),
    "",
    ...(t.showSummary ? [
      "INVOICE SUMMARY",
      ...(t.showItems ? (invoice.items || []).map((i) => `- ${i.description}${Number(i.qty) !== 1 ? ` x ${i.qty}` : ""}: ${cur}${money(i.amount)}`) : []),
      "",
      `Subtotal: ${cur}${money(invoice.subTotal ?? invoice.total)}`,
      invoice.paymentMade ? `Paid: -${cur}${money(invoice.paymentMade)}` : "",
    ] : []),
    balance > 0.004 ? `Balance due: ${cur}${money(balance)}${invoice.dueDate ? ` (due ${displayDate(invoice.dueDate)})` : ""}` : `Total: ${cur}${money(invoice.total)} — paid in full`,
    "",
    invoiceUrl ? `${fillPlaceholders(t.buttonText, invoice, senderName)}: ${invoiceUrl}` : "",
    "The invoice PDF is attached.",
    "",
    fillPlaceholders(t.footerText, invoice, senderName),
  ];
  return lines.filter((l, i, a) => l !== "" || a[i - 1] !== "").join("\n").trim();
}

/**
 * Emails an invoice. `pdfBase64` is the PDF the app generated (the same file
 * as Download PDF) and is attached when present.
 */
export async function sendInvoiceMail({ invoice, senderId, to, cc, subject, message, pdfBase64, includeLink, invoiceUrl }) {
  const sender = await loadSender(senderId);
  const toList = parseAddresses(to, "To");
  if (!toList.length) throw new Error("Enter the customer's email address.");
  const ccList = parseAddresses(cc, "CC");
  await checkRecipients(toList, "To");
  await checkRecipients(ccList, "CC");
  const template = await getEmailTemplate();
  const subjectLine = clean(subject, 200) || clean(fillPlaceholders(template.subject, invoice, sender.fromName), 200);
  const body = String(message || "").slice(0, 5000);
  const attachments = [];
  if (pdfBase64) {
    const content = Buffer.from(String(pdfBase64).replace(/^data:[^,]+,/, ""), "base64");
    if (content.length > 5 * 1024 * 1024) throw new Error("The PDF is too large to attach.");
    if (content.slice(0, 4).toString() !== "%PDF") throw new Error("The attachment isn't a PDF.");
    attachments.push({ filename: `${String(invoice.number || "invoice").replace(/[^\w.-]+/g, "_")}.pdf`, content, contentType: "application/pdf" });
  }
  const link = includeLink ? invoiceUrl : "";
  const text = invoiceEmailText(invoice, body, link, template, sender.fromName);
  const result = await deliver(sender, {
    to: toList,
    cc: ccList,
    replyTo: sender.fromEmail,
    subject: subjectLine,
    text,
    html: invoiceEmailHtml(invoice, body, link, template, sender.fromName),
    attachments,
  });
  return {
    messageId: result.id,
    from: sender.fromEmail,
    to: toList,
    cc: ccList,
    subject: subjectLine,
    attached: attachments.length > 0,
    sentAt: new Date().toISOString(),
  };
}

/* ---- Payment reminders ----------------------------------------------------
   Staff send these from the Invoices tab, by email (same look as the invoice
   email) or WhatsApp. Nothing goes out on its own. */
export const REMINDER_SUBJECT = "Payment reminder: invoice {invoice_number} from {business_name}";

/** The prefilled reminder for an invoice with a balance. `today` is YYYY-MM-DD in the shop's time zone. */
export function invoiceReminderDraft(invoice, { senderName = "", invoiceUrl = "", today } = {}) {
  const day = today || new Date().toLocaleDateString("en-CA", { timeZone: "America/Port_of_Spain" });
  const due = invoice.dueDate || invoice.invoiceDate || "";
  const when = !due ? "" : due < day ? ", which was due on {when}" : due === day ? ", which is due today" : ", which is due on {when}";
  const part = Number(invoice.paymentMade || 0) > 0.004 ? " Thank you for the {amount_paid} already paid." : "";
  const fill = (v) => fillPlaceholders(v.replace("{when}", displayDate(due)), invoice, senderName);
  const opening = `This is a friendly reminder that a balance of {balance_due} remains on invoice {invoice_number}${when}.${part}`;
  const ignore = "If you've already made this payment, please ignore this message.";
  return {
    subject: fill(REMINDER_SUBJECT),
    message: fill(`Dear {first_name},\n\n${opening}\n\n${ignore} If you have any questions, just reply to this email.\n\nRegards,\n{sender_name}`),
    whatsapp: fill(`Hi {first_name}, this is JQ Electronics. ${opening}\n\n${ignore}`) + (invoiceUrl ? `\n\nView your invoice: ${invoiceUrl}` : ""),
  };
}

/** A plain message (Sorin's scheduled reports) from one of the shop's email accounts. */
export async function sendPlainMail({ senderId, to, subject, text, html }) {
  const sender = await loadSender(senderId);
  const toList = parseAddresses(to, "To");
  if (!toList.length) throw new Error("Enter an email address to send to.");
  const result = await deliver(sender, { to: toList, replyTo: sender.fromEmail, subject: clean(subject, 200), text: String(text || "").slice(0, 50000), html: String(html || "").slice(0, 100000) });
  return { messageId: result.id, from: sender.fromEmail, to: toList, sentAt: new Date().toISOString() };
}

/* ---- "Ready for collection" email ---------------------------------------
   Sent when a repair is marked Repaired (staff are prompted; nothing goes
   out on its own). Same mailbox and the same look as invoice emails — the
   colours, logo and footer from Settings → Email → Email design — with the
   device, the repair done, the balance to bring and where to collect it. */
export const READY_EMAIL_DEFAULTS = {
  subject: "Your {device} is ready for collection — {business_name}",
  message: "Hi {first_name},\n\nGreat news! Your {device} has been repaired and is ready for collection.\n\n{balance_sentence}\n\nOur opening hours are 8:30 AM–4:30 PM, Monday to Saturday.\n\nIf you have any questions, feel free to contact us at 482-0451 or 613-7993.\n\nThank you for choosing JQ Electronics.\n\nRegards,\nJQ Electronics",
};

// What the client still owes, or null when no charge is recorded — then the
// email never claims "fully paid". The repair's own cost and payments come
// first; with no cost on the repair, its invoice's balance is used
// (`ticket.invoice`, attached by api/invoice.js).
export function readyBalance(ticket) {
  const round = (n) => Math.max(0, Math.round(n * 100) / 100);
  const cost = Number(ticket.repairCost || 0);
  const paid = Number(ticket.amountPaid || 0);
  if (cost > 0.004) return round(cost - paid);
  const invoice = ticket.invoice;
  if (invoice && Number(invoice.total || 0) > 0.004) return round(Number(invoice.balanceDue || 0));
  return null;
}

function readyValues(ticket, business, senderName) {
  const owed = readyBalance(ticket);
  const balance = owed == null ? 0 : owed;
  const balanceSentence = owed == null
    ? "Any balance owing can be paid by cash or bank transfer upon collection."
    : owed > 0.004
      ? `The remaining balance is TTD $${money(owed)}, payable by cash or bank transfer upon collection.`
      : "Your repair is fully paid, so there's nothing to pay upon collection.";
  return {
    first_name: (ticket.customerName || "").trim().split(/\s+/)[0] || "there",
    customer_name: ticket.customerName || "",
    device: ticket.device || "device",
    repair: ticket.repair || "",
    ticket_number: ticket.id || "",
    balance_due: owed == null ? "To be confirmed" : `TTD${money(balance)}`,
    balance_sentence: balanceSentence,
    business_name: business?.name || "JQ Electronics Ltd.",
    sender_name: senderName || "JQ Electronics",
    balance,
    // "Paid in full" only when a charge is on record and nothing's left.
    paidInFull: owed != null && owed <= 0.004,
  };
}

function fillReady(textValue, values) {
  return String(textValue || "").replace(/\{([a-z_]+)\}/g, (m, k) => (k in values && k !== "balance" ? values[k] : m));
}

/** The prefilled subject and message for the prompt, from the default sender. */
export async function readyEmailDraft(ticket, business) {
  const senders = await listSenders();
  const sender = senders.find((s) => s.isDefault) || senders[0] || null;
  const values = readyValues(ticket, business, sender?.fromName);
  return {
    subject: fillReady(READY_EMAIL_DEFAULTS.subject, values),
    message: fillReady(READY_EMAIL_DEFAULTS.message, values),
    senders,
  };
}

function readyEmailHtml(ticket, message, template, business, values, collectionBaseUrl) {
  const t = normalizeTemplate(template);
  const FONT = EMAIL_FONTS[t.font];
  const b = business || {};
  const muted = "color:#666666";
  const header = t.showLogo
    ? `<tr><td style="padding:20px 24px;border-bottom:1px solid #e3e6ea;text-align:${t.logoAlign === "center" ? "center" : "left"}">
        <img src="${esc(t.logoUrl || DEFAULT_LOGO_URL)}" width="${t.logoWidth}" alt="${esc(b.name || "JQ Electronics")}" style="display:inline-block;width:${t.logoWidth}px;max-width:100%;height:auto;border:0">
      </td></tr>`
    : `<tr><td style="background:${t.headerColor};color:#ffffff;padding:18px 24px;font-size:16px;font-weight:bold;text-align:${t.logoAlign === "center" ? "center" : "left"}">${esc(b.name || "JQ Electronics Ltd.")}</td></tr>`;
  const row = (label, value) => value
    ? `<tr><td style="padding:6px 0;font-size:13px;${muted};width:42%">${esc(label)}</td><td style="padding:6px 0;font-size:14px;color:#111111;text-align:right">${esc(value)}</td></tr>`
    : "";
  const footer = esc(fillReady(t.footerText, values)).trim().replace(/\n/g, "<br>");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Ready for collection</title></head>
<body style="margin:0;background:#f4f5f7;font-family:${FONT};color:#333333">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 12px;font-family:${FONT}"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
      <tr><td>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;overflow:hidden;border:1px solid #e3e6ea">
          ${header}
          <tr><td style="padding:24px;font-size:14px;line-height:1.6">
            <h2 style="margin:0 0 12px;font-size:20px;font-weight:bold;color:#111111">Ready for collection</h2>
            ${esc(message).trim().replace(/\n/g, "<br>")}
          </td></tr>
          <tr><td style="padding:0 24px 24px">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e3e6ea;border-radius:6px;background:#fafafa"><tr><td style="padding:12px 18px">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                ${row("Device", ticket.device)}
                ${row("Repair", values.repair)}
                ${row("Ticket", `#${ticket.id}`)}
                ${row(values.paidInFull ? "Balance" : "Balance due", values.paidInFull ? "Paid in full" : values.balance_due)}
                ${row("Collect from", [b.name, ...(b.addressLines || []).slice(0, 3)].filter(Boolean).join(", "))}
              </table>
            </td></tr></table>
          </td></tr>
          ${collectionBaseUrl ? collectionEmailHtml(collectionBaseUrl, ticket.id, t.accentColor) : ""}
        </table>
      </td></tr>
      ${footer ? `<tr><td style="padding:16px 12px 0;text-align:center;font-size:12px;line-height:1.5;color:#888888">${footer}</td></tr>` : ""}
    </table>
  </td></tr></table>
</body></html>`;
}

// `collectionBaseUrl` (the API's public address) adds the "When will you
// collect it?" day buttons — see lib/collection-booking.js.
export async function sendReadyEmail({ ticket, business, senderId, to, subject, message, collectionBaseUrl }) {
  const sender = await loadSender(senderId);
  const toList = parseAddresses(to, "To");
  if (!toList.length) throw new Error("Enter the client's email address.");
  await checkRecipients(toList, "To");
  const values = readyValues(ticket, business, sender.fromName);
  const subjectLine = clean(subject, 200) || clean(fillReady(READY_EMAIL_DEFAULTS.subject, values), 200);
  const body = String(message || "").trim().slice(0, 5000) || fillReady(READY_EMAIL_DEFAULTS.message, values);
  const template = await getEmailTemplate();
  const text = [
    body,
    "",
    `Device: ${ticket.device || ""}`,
    values.repair ? `Repair: ${values.repair}` : "",
    `Ticket: #${ticket.id}`,
    values.paidInFull ? "Paid in full" : `Balance due: ${values.balance_due}`,
    `Collect from: ${[business?.name, ...(business?.addressLines || []).slice(0, 3)].filter(Boolean).join(", ")}`,
    collectionBaseUrl ? `\nLet us know which day you'll collect it: ${collectionUrl(collectionBaseUrl, ticket.id)}` : "",
  ].filter((l) => l !== "").join("\n");
  const result = await deliver(sender, {
    to: toList,
    replyTo: sender.fromEmail,
    subject: subjectLine,
    text,
    html: readyEmailHtml(ticket, body, template, business, values, collectionBaseUrl),
  });
  return { messageId: result.id, from: sender.fromEmail, to: toList, subject: subjectLine, sentAt: new Date().toISOString() };
}

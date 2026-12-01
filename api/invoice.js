import { ensureSchema, blockWritesOnReadOnlyDeployment } from "../lib/db.js";
import { recordSaveFailure, isReadAction } from "../lib/save-failures.js";
import { readyEmailDraft, sendReadyEmail, deleteSender, EMAIL_PLACEHOLDERS, EMAIL_TEMPLATE_DEFAULTS, fillPlaceholders, getEmailTemplate, invoiceEmailHtml, listSenders, resetEmailTemplate, sampleInvoice, saveEmailTemplate, saveSender, sendInvoiceMail, setDefaultSender, testSender } from "../lib/email.js";
import { checkinInvoice, createInvoice, DEFAULT_INVOICE_NOTES, findCheckinInvoice, deleteInvoice, recordInvoiceEmail, getInvoiceById, getInvoiceByToken, getInvoiceForTicket, INVOICE_BUSINESS, invoiceHtml, invoiceWhatsAppUrl, listInvoices, sendInvoiceEmail, syncInvoicePaymentForTicket, updateInvoice } from "../lib/invoices.js";
import { isRepairSyncPaymentUpdate } from "../lib/invoice-payment-sync.js";
import { applyCors, checkPin } from "../lib/security.js";
import { getTicketById, listTicketNotes, addTicketNote, updateTicket } from "../lib/tickets.js";
import { repairLabels } from "../lib/repair-labels.js";
import { connectZoho, disconnectZoho, dismissZohoWarning, retryZohoSync, zohoStatus } from "../lib/zoho.js";
import { drawInvoicePdf, invoicePdfName } from "../lib/invoice-pdf.js";
import { bookCollection, collectionPageHtml, collectionUnavailableHtml, collectionUrl, currentCollection, ticketIdFromToken } from "../lib/collection-booking.js";

export default async function handler(req, res) {
  // GET serves the customer-facing invoice page as a top-level navigation,
  // where CORS doesn't apply — the allowlist only affects staff-app POSTs.
  applyCors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (blockWritesOnReadOnlyDeployment(req, res)) return;

  try {
    await ensureSchema();
    // ?pickup= is the client's "choose your collection day" link from the
    // ready-for-collection email: GET shows the page, POST books the day.
    if (req.query?.pickup && (req.method === "GET" || req.method === "POST")) return await collectionDay(req, res);
    // Awaited so a rejection inside either handler is caught here instead of
    // escaping as an unhandled rejection (which Vercel turns into a raw
    // FUNCTION_INVOCATION_FAILED 500 with no useful error message).
    if (req.method === "GET") return await viewInvoice(req, res);
    if (req.method === "POST") return await createAndDeliverInvoice(req, res);
    return res.status(405).json({ ok: false, error: "GET or POST only" });
  } catch (err) {
    // A failed save leaves a lasting record (lib/save-failures.js); the
    // response is the same as before.
    if (req.method === "POST") {
      const body = typeof req.body === "string" ? safeJson(req.body) : (req.body || {});
      const action = req.query?.pickup ? "bookCollection" : (body.action || "legacy");
      if (!isReadAction(action)) await recordSaveFailure({ route: "/api/invoice", method: req.method, action, error: err, body });
    }
    return res.status(200).json({ ok: false, error: String((err && err.message) || err) });
  }
}

// Customer-facing link. ?format=pdf (the "View invoice" button in emails)
// returns the invoice PDF — the same file the app attaches — to open in the
// browser; without it, the web version of the invoice.
async function viewInvoice(req, res) {
  let invoice;
  try {
    invoice = await getInvoiceByToken(req.query?.token);
  } catch (err) {
    // A customer's browser hits this directly, so show a plain page instead
    // of a JSON error blob.
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(404).send(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Invoice unavailable</title></head>
      <body style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;text-align:center;padding:60px 20px;color:#334">
      <h1 style="font-size:22px">This invoice link is no longer available</h1>
      <p style="max-width:420px;margin:12px auto;line-height:1.5;color:#607086">The invoice may have been replaced or removed. Please contact ${escapeHtml(INVOICE_BUSINESS.name)}${INVOICE_BUSINESS.email ? ` at <a href="mailto:${escapeHtml(INVOICE_BUSINESS.email)}">${escapeHtml(INVOICE_BUSINESS.email)}</a>` : ""} for a current copy.</p>
      </body></html>`);
  }
  if (String(req.query?.format || "").toLowerCase() === "pdf") {
    const pdf = await invoicePdfBuffer(invoice);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${invoicePdfName(invoice)}"`);
    res.setHeader("Cache-Control", "private, no-store");
    return res.status(200).send(pdf);
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.status(200).send(invoiceHtml(invoice));
}

// The client's collection-day page (lib/collection-booking.js). No PIN: the
// signed link is the client's access, and it only reaches their own repair.
async function collectionDay(req, res) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "private, no-store");
  const accent = (await getEmailTemplate()).accentColor;
  const ticketId = ticketIdFromToken(req.query.pickup);
  const ticket = ticketId ? await getTicketById(ticketId) : null;
  if (!ticket) return res.status(404).send(collectionUnavailableHtml(INVOICE_BUSINESS, accent));
  const repair = repairLabels(ticket.issues).join(", ");
  const page = { ticket, repair, business: INVOICE_BUSINESS, accent, selfUrl: collectionUrl(publicBaseUrl(req), ticket.id) };
  if (req.method === "GET") {
    const booked = await currentCollection(ticket.id);
    return res.status(200).send(collectionPageHtml({ ...page, booked, chosenDay: String(req.query.day || "") }));
  }
  const form = formBody(req);
  try {
    const { when } = await bookCollection({ ticket, repair, day: form.day, time: form.time });
    return res.status(200).send(collectionPageHtml({ ...page, confirmed: when }));
  } catch (err) {
    const booked = await currentCollection(ticket.id);
    return res.status(200).send(collectionPageHtml({ ...page, booked, chosenDay: form.day, chosenTime: form.time, error: err.message }));
  }
}

// The collection page posts a plain HTML form (works without JavaScript).
function formBody(req) {
  const body = req.body;
  const fields = body && typeof body === "object" && !Buffer.isBuffer(body)
    ? body
    : Object.fromEntries(new URLSearchParams(String(body || "")));
  return { day: String(fields.day || ""), time: String(fields.time || "") };
}

async function invoicePdfBuffer(invoice) {
  const { jsPDF } = await import("jspdf");
  return Buffer.from(drawInvoicePdf(jsPDF, invoice).output("arraybuffer"));
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// POST actions (all PIN-protected):
//   create     – new invoice from { billTo, items, paymentMade, ticketIds, … };
//                `send: "email" | "whatsapp"` also delivers it.
//   update     – { id, invoice: { …editable fields } }
//   forTicket  – { ticketId } → the latest invoice containing that repair
//   checkin    – invoice for newly logged repairs { billTo, devices: [{ ticketId,
//                device, items, amountPaid }], invoiceId?, send? }: joins the
//                client's existing invoice (made before they were logged, or
//                covering their other active repairs) unless invoiceId is
//                "new"; an invoice id picks one explicitly
//   checkinCandidate – { billTo, devices: [{ device }] } → the invoice
//                `checkin` would join, so check-in can show it first
//   list       – every invoice (with its customer link), plus the defaults a
//                brand-new invoice starts from
//   send       – { id, delivery } re-delivers an existing invoice
//   delete     – { id } hides the invoice (soft delete)
//   email      – { id, senderId, to, cc, subject, message, pdfBase64,
//                  includeLink } sends it from a linked mailbox (lib/email.js)
//   senders / saveSender / deleteSender / defaultSender / testSender —
//                manage those mailboxes (Settings → Email)
//   emailTemplate / saveEmailTemplate / resetEmailTemplate / previewEmail —
//                the customer email's design (Settings → Email → Email design)
//   emailDraft – { id, senderName } → subject + message from the template
// No action = the original one-device create-and-send call, still accepted
// so a browser running an older copy of the app keeps working.
async function createAndDeliverInvoice(req, res) {
  const body = typeof req.body === "string" ? safeJson(req.body) : (req.body || {});
  const denied = checkPin(req, body.pin);
  if (denied) {
    return res.status(denied.status).json({ ok: false, error: denied.error });
  }
  const action = body.action || "legacy";
  if (action === "update") {
    let changes = body.invoice || {};
    // A cached older repair-card bundle may still calculate paymentMade as a
    // delta from an already-stale invoice. Before accepting that repair-sync
    // shape, rebuild Payment Made from the linked ticket records. This keeps
    // the database correct even before the phone refreshes its JS bundle.
    if (isRepairSyncPaymentUpdate(changes)) {
      const current = await getInvoiceById(body.id);
      const anchorTicketId = Array.isArray(current.ticketIds) ? current.ticketIds[0] : "";
      if (anchorTicketId) {
        const reconciled = await syncInvoicePaymentForTicket(anchorTicketId);
        if (reconciled.invoice) {
          changes = { ...changes, paymentMade: reconciled.invoice.paymentMade };
        }
      }
    }
    // Saved from the invoice editor (not a repair → invoice sync): the client
    // has confirmed, so its repairs still at Received move on to Part to be
    // Ordered. Only when the invoice actually changed.
    const before = body.fromEditor ? await getInvoiceById(body.id) : null;
    const invoice = await updateInvoice(body.id, changes);
    const repairsMoved = before && invoiceContentChanged(before, invoice)
      ? await moveConfirmedRepairs(invoice)
      : [];
    return res.status(200).json({ ok: true, invoice, invoiceUrl: publicInvoiceUrl(req, invoice.token), repairsMoved });
  }
  if (action === "emailTemplate") {
    return res.status(200).json({ ok: true, template: await getEmailTemplate(), defaults: EMAIL_TEMPLATE_DEFAULTS, placeholders: EMAIL_PLACEHOLDERS });
  }
  if (action === "saveEmailTemplate") {
    return res.status(200).json({ ok: true, template: await saveEmailTemplate(body.template || {}) });
  }
  if (action === "resetEmailTemplate") {
    return res.status(200).json({ ok: true, template: await resetEmailTemplate() });
  }
  if (action === "previewEmail") {
    // Unsaved template from the editor, rendered with a sample invoice.
    const invoice = sampleInvoice(INVOICE_BUSINESS);
    if (body.paid) { invoice.paymentMade = invoice.total; invoice.balanceDue = 0; }
    const template = body.template || (await getEmailTemplate());
    const senderName = String(body.senderName || "JQ Electronics").slice(0, 120);
    const message = fillPlaceholders(template.message ?? EMAIL_TEMPLATE_DEFAULTS.message, invoice, senderName);
    return res.status(200).json({
      ok: true,
      subject: fillPlaceholders(template.subject ?? EMAIL_TEMPLATE_DEFAULTS.subject, invoice, senderName),
      html: invoiceEmailHtml(invoice, message, "https://example.com/invoice", template, senderName),
    });
  }
  if (action === "emailDraft") {
    const invoice = await getInvoiceById(body.id);
    const template = await getEmailTemplate();
    const senderName = String(body.senderName || "").slice(0, 120);
    return res.status(200).json({
      ok: true,
      subject: fillPlaceholders(template.subject, invoice, senderName),
      message: fillPlaceholders(template.message, invoice, senderName),
    });
  }
  // "Ready for collection" email, offered when a repair is marked Repaired.
  if (action === "readyEmailDraft" || action === "sendReadyEmail") {
    const ticket = await getTicketById(body.ticketId);
    if (!ticket) throw new Error("This repair couldn't be found — it may have been deleted.");
    // Its invoice tells what's owed when no cost was entered on the repair.
    const invoice = await getInvoiceForTicket(ticket.id).catch(() => null);
    const forEmail = {
      ...ticket,
      repair: repairLabels(ticket.issues).join(", "),
      invoice: invoice ? { total: invoice.total, balanceDue: invoice.balanceDue } : null,
    };
    if (action === "readyEmailDraft") {
      const draft = await readyEmailDraft(forEmail, INVOICE_BUSINESS);
      const sent = (await listTicketNotes(ticket.id)).find((n) => n.note.startsWith(READY_NOTE));
      return res.status(200).json({ ok: true, to: ticket.email || "", ...draft, lastSent: sent ? { at: sent.created, note: sent.note } : null });
    }
    const sent = await sendReadyEmail({ ...body, ticket: forEmail, business: INVOICE_BUSINESS, collectionBaseUrl: publicBaseUrl(req) });
    // Kept on the repair so staff can see it went out (and not send twice).
    await addTicketNote({ ticketId: ticket.id, note: `${READY_NOTE} ${sent.to.join(", ")} from ${sent.from}.` });
    // A client with no email on file gets the one staff just typed.
    if (!ticket.email && body.saveEmail) await updateTicket({ id: ticket.id, email: sent.to[0] });
    return res.status(200).json({ ok: true, sent });
  }
  // Settings → Zoho Books (lib/zoho.js).
  if (action === "zohoStatus") {
    return res.status(200).json({ ok: true, zoho: await zohoStatus() });
  }
  if (action === "zohoConnect") {
    return res.status(200).json({ ok: true, zoho: await connectZoho(body) });
  }
  if (action === "zohoDisconnect") {
    return res.status(200).json({ ok: true, zoho: await disconnectZoho() });
  }
  if (action === "zohoRetry") {
    const result = await retryZohoSync();
    return res.status(200).json({ ok: true, ...result, zoho: await zohoStatus() });
  }
  if (action === "zohoDismiss") {
    return res.status(200).json({ ok: true, zoho: await dismissZohoWarning(body.type, body.id) });
  }
  if (action === "senders") {
    return res.status(200).json({ ok: true, senders: await listSenders() });
  }
  if (action === "saveSender") {
    const sender = await saveSender(body.sender || {});
    return res.status(200).json({ ok: true, sender, senders: await listSenders() });
  }
  if (action === "deleteSender") {
    return res.status(200).json({ ok: true, senders: await deleteSender(body.id) });
  }
  if (action === "defaultSender") {
    return res.status(200).json({ ok: true, senders: await setDefaultSender(body.id) });
  }
  if (action === "testSender") {
    return res.status(200).json({ ok: true, ...(await testSender(body.id)), senders: await listSenders() });
  }
  if (action === "email") {
    const invoice = await getInvoiceById(body.id);
    // The email's "View invoice" button opens the PDF.
    const invoiceUrl = publicInvoiceUrl(req, invoice.token) + "&format=pdf";
    const sent = await sendInvoiceMail({ ...body, invoice, invoiceUrl });
    const updated = await recordInvoiceEmail(invoice.id, sent);
    return res.status(200).json({ ok: true, sent, invoice: updated, invoiceUrl });
  }
  if (action === "delete") {
    return res.status(200).json({ ok: true, ...(await deleteInvoice(body.id)) });
  }
  if (action === "list") {
    const invoices = (await listInvoices()).map((invoice) => ({ ...invoice, url: publicInvoiceUrl(req, invoice.token) }));
    return res.status(200).json({ ok: true, invoices, defaults: { business: INVOICE_BUSINESS, notes: DEFAULT_INVOICE_NOTES } });
  }
  if (action === "forTicket") {
    const invoice = await getInvoiceForTicket(body.ticketId);
    return res.status(200).json({ ok: true, invoice, invoiceUrl: invoice ? publicInvoiceUrl(req, invoice.token) : "" });
  }
  if (action === "checkinCandidate") {
    const found = await findCheckinInvoice({ billTo: body.billTo, devices: body.devices });
    return res.status(200).json({ ok: true, invoice: found?.invoice || null, reason: found?.reason || "" });
  }
  let invoice;
  let delivery = "";
  let merged = null;
  if (action === "send") {
    invoice = await getInvoiceById(body.id);
    delivery = body.delivery === "whatsapp" ? "whatsapp" : "email";
  } else if (action === "checkin") {
    ({ invoice, merged } = await checkinInvoice(body));
    delivery = body.send === "whatsapp" || body.send === "email" ? body.send : "";
  } else if (action === "create") {
    invoice = await createInvoice(body);
    delivery = body.send === "whatsapp" || body.send === "email" ? body.send : "";
  } else {
    invoice = await createInvoice({ ...body, notes: undefined });
    delivery = body.delivery === "whatsapp" ? "whatsapp" : "email";
  }
  const invoiceUrl = publicInvoiceUrl(req, invoice.token);
  let emailSent = false;
  let emailError = "";
  if (delivery === "email") {
    try {
      await sendInvoiceEmail(invoice, invoiceUrl);
      emailSent = true;
    } catch (err) {
      emailError = String((err && err.message) || err);
    }
  }
  return res.status(200).json({
    ok: true,
    invoice,
    invoiceId: invoice.id,
    invoiceNumber: invoice.number,
    invoiceUrl,
    merged,
    emailSent,
    emailError,
    whatsappUrl: invoiceWhatsAppUrl(invoice, invoiceUrl),
  });
}

// What staff can change on an invoice, compared before and after a save.
function invoiceContent(invoice) {
  return JSON.stringify({
    number: invoice.number, invoiceDate: invoice.invoiceDate, dueDate: invoice.dueDate, terms: invoice.terms,
    billTo: invoice.billTo, items: invoice.items, paymentMade: invoice.paymentMade, notes: invoice.notes,
  });
}
function invoiceContentChanged(before, after) {
  return invoiceContent(before) !== invoiceContent(after);
}

// Repairs at Received when their invoice is updated go to Part to be
// Ordered (the client confirmed). Returns [{ id, device, from, to }]. A repair
// that can't be moved is skipped rather than failing the invoice save.
//
// Not a repair that was only just checked in: saving its invoice is part of
// logging it (Log device → Invoice → Save), so a new repair starts at Received.
const CONFIRMED_FROM = "Received";
const CONFIRMED_TO = "Part to be Ordered";
export const JUST_CHECKED_IN_MS = 60 * 60 * 1000;
async function moveConfirmedRepairs(invoice, now = Date.now()) {
  const moved = [];
  for (const id of invoice.ticketIds || []) {
    try {
      const ticket = await getTicketById(id);
      if (!ticket || ticket.status !== CONFIRMED_FROM) continue;
      if (ticket.created && now - Date.parse(ticket.created) < JUST_CHECKED_IN_MS) continue;
      await updateTicket({ id, status: CONFIRMED_TO });
      moved.push({ id, device: ticket.device, from: CONFIRMED_FROM, to: CONFIRMED_TO });
    } catch (err) {
      console.error("Couldn't move repair " + id + " after its invoice was updated:", err);
    }
  }
  return moved;
}

const READY_NOTE = "Ready-for-collection email sent to";

function publicBaseUrl(req) {
  const base = process.env.PUBLIC_APP_URL || `${req.headers["x-forwarded-proto"] || "https"}://${req.headers.host}`;
  return base.replace(/\/$/, "");
}

function publicInvoiceUrl(req, token) {
  return `${publicBaseUrl(req)}/api/invoice?token=${encodeURIComponent(token)}`;
}

function safeJson(str) {
  try { return JSON.parse(str); } catch { return {}; }
}

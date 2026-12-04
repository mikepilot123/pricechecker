// Notes staff write on a repair stay inside the shop: Sorin never puts them on an
// invoice. Sorin reads them (get_repair shows the check-in notes, the internal note
// log and the diagnostic notes), so when it writes invoice lines or invoice notes
// itself it could copy them across. Every invoice Sorin drafts or edits goes through
// stripRepairNotes first, which takes out any text that came from the notes of the
// invoice's repairs or of the customer's other repairs.
import { sql } from "../db.js";
import { DEFAULT_INVOICE_NOTES } from "../invoices.js";

const MIN_CHUNK = 10; // shorter bits ("screen", "no power") are too common to strip safely
const squash = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The note texts staff wrote on these repairs and on the customer's other repairs,
 * and the customer-facing text of those repairs (device and reported issues), which
 * stays on the invoice even when a note repeats it.
 */
export async function repairNoteTexts({ ticketIds = [], name = "", phone = "" } = {}) {
  const ids = [...new Set(ticketIds.map((t) => String(t || "").trim()).filter(Boolean))];
  const digits = String(phone || "").replace(/\D/g, "").slice(-7);
  const who = squash(name);
  const rows = await sql`
    SELECT t.id, t.notes, t.device, t.issues FROM tickets t
    WHERE t.deleted_at IS NULL AND (
      t.id = ANY(${ids})
      OR (${digits.length === 7} AND right(regexp_replace(coalesce(t.phone, ''), '\\D', '', 'g'), 7) = ${digits})
      OR (${who} <> '' AND lower(regexp_replace(trim(t.customer_name), '\\s+', ' ', 'g')) = ${who})
    )
    ORDER BY t.created_at DESC LIMIT 100`;
  const found = rows.map((r) => String(r.id));
  if (!found.length) return { notes: [], keep: [] };
  const [notes, diagnostics] = await Promise.all([
    sql`SELECT note FROM ticket_notes WHERE ticket_id = ANY(${found})`,
    (async () => { try { return await sql`SELECT notes FROM ticket_diagnostics WHERE ticket_id = ANY(${found})`; } catch (_) { return []; } })(),
  ]);
  return {
    notes: [...rows.map((r) => r.notes), ...notes.map((n) => n.note), ...diagnostics.map((d) => d.notes)].map((t) => String(t || "").trim()).filter(Boolean),
    keep: rows.flatMap((r) => [r.device, r.issues]).map(squash).filter(Boolean),
  };
}

// Each note whole, and each of its lines and sentences, longest first, so a line that
// quotes only part of a note is still caught.
// Bits that are also the repair's device or issues, or the shop's standard invoice
// notes, are left alone.
function chunksOf(notes, keep = []) {
  const allowed = [...keep, squash(DEFAULT_INVOICE_NOTES)];
  const out = new Set();
  for (const note of notes) {
    for (const piece of [note, ...note.split(/\n+/), ...note.split(/(?<=[.!?])\s+|\n+/)]) {
      const clean = piece.trim().replace(/^[-•*\s]+/, "").replace(/[.!?,;:\s]+$/, "");
      const flat = squash(clean);
      if (flat.length >= MIN_CHUNK && !allowed.some((k) => k.includes(flat))) out.add(clean);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function strip(text, chunks) {
  let out = String(text || "");
  let removed = false;
  for (const chunk of chunks) {
    const re = new RegExp(escapeRe(chunk.trim()).replace(/\s+/g, "\\s+") + "[.!?]?", "gi");
    if (re.test(out)) { out = out.replace(re, " "); removed = true; }
  }
  if (!removed) return { text: String(text || ""), removed };
  // Tidy what's left: stray separators, doubled spaces, empty lines.
  out = out.split("\n")
    .map((line) => line.replace(/\s{2,}/g, " ").replace(/\s+([,.;:])/g, "$1").replace(/([—–\-·,;:|])(\s*[—–\-·,;:|])+/g, "$1")
      .replace(/^[\s—–\-·,;:|]+|[\s—–\-·,;:|(]+$/g, "").replace(/\(\s*\)/g, "").trim())
    .join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: out, removed };
}

/**
 * The invoice with repair-note text taken out of its lines (description and detail)
 * and its notes. `ticketIds` (with the invoice's own) are its repairs; the customer's other
 * repairs (by phone or name) are checked too. Returns { invoice, removed }.
 */
export async function stripRepairNotes(invoice, { ticketIds = [] } = {}) {
  const { notes, keep } = await repairNoteTexts({ ticketIds: [...ticketIds, ...(invoice.ticketIds || [])], name: invoice.billTo?.name, phone: invoice.billTo?.phone });
  const chunks = chunksOf(notes, keep);
  if (!chunks.length) return { invoice, removed: false };
  let removed = false;
  const clean = (value, fallback = "") => {
    if (value == null) return value;
    const r = strip(value, chunks);
    removed ||= r.removed;
    return r.removed ? r.text || fallback : value;
  };
  const next = { ...invoice };
  if (Array.isArray(invoice.items)) next.items = invoice.items.map((line) => ({ ...line, description: clean(line.description, "Repair"), detail: clean(line.detail) }));
  if (typeof invoice.notes === "string") next.notes = clean(invoice.notes);
  return { invoice: next, removed };
}

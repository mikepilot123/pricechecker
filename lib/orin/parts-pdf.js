// A supplier order PDF dropped into Sorin's chat (Admin Mode only): read it,
// show the owner a card to check, then record it as one parts-order shipment —
// every line a parts order, each optionally its own Parts expense linked to
// the repair it's for.
//
// Reading reuses the Parts orders page's PDF reader (lib/parts-order-
// extraction.js). The card is built from what's read here; nothing is saved
// until the owner presses Save on it (savePartsShipment).
import { randomUUID } from "node:crypto";
import { sql } from "../db.js";
import { extractPartsFromPdf } from "../parts-order-extraction.js";
import { addPartsOrder } from "../parts-orders.js";
import { addExpense } from "../expenses.js";
import { getTicketById, updateTicket, COMPLETED_STATUSES } from "../tickets.js";
import { repairLabels } from "../repair-labels.js";
import { r2PublicUrl } from "../r2.js";

// Suppliers charge in US$; the books are in TT$. Same fixed rate the Parts
// orders page uses for a shipment's expense (assets/parts-orders.js).
export const USD_TO_TTD_RATE = 7;
export const PARTS_PDF_SOURCE = "sorin-pdf";
const MAX_PDF_BYTES = 2.5 * 1024 * 1024;
const MAX_LINES = 60;
// Linking a part to a repair means it's now waiting on that part; repairs this
// early on are moved to "Part Ordered" (never a finished one, never backwards).
const BEFORE_PART_ORDERED = new Set(["Received", "Diagnosing", "Waiting for Parts", "Part to be Ordered"]);
const CLOSED = new Set([...COMPLETED_STATUSES, "Cancelled", "Repaired", "Checked Out - Waiting on Client", "No Fix - Client to Collect"]);

const text = (value, max = 300) => String(value == null ? "" : value).trim().replace(/\s+/g, " ").slice(0, max);
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function base64From(value) {
  const b64 = String(value || "").trim().replace(/^data:application\/pdf;base64,/, "");
  if (!b64) throw new Error("Attach a PDF first.");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new Error("That file couldn't be read as a PDF.");
  const bytes = Buffer.byteLength(b64, "base64");
  if (bytes > MAX_PDF_BYTES) throw new Error("That PDF is over 2.5MB — compress or split it, then try again.");
  if (!Buffer.from(b64.slice(0, 8), "base64").toString("latin1").startsWith("%PDF")) throw new Error("That file isn't a PDF.");
  return b64;
}

// Only a file this app uploaded for parts orders may be kept as the document.
function documentUrlFrom(value) {
  const url = text(value, 600);
  if (!url) return "";
  let prefix = "";
  try { prefix = r2PublicUrl("parts-orders/"); } catch (_) { return ""; }
  return url.startsWith(prefix) && !/[\s"'<>]/.test(url) ? url : "";
}

// Open repairs, newest first: the card's repair picker, and the suggestions.
export async function openRepairsForParts() {
  const rows = await sql`
    SELECT id, customer_name, device, device_color, issues, status, created_at FROM tickets
    WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 600
  `;
  return rows.filter((t) => !CLOSED.has(t.status)).slice(0, 400).map((t) => ({
    id: t.id,
    customer: t.customer_name || "",
    device: t.device || "",
    repair: repairLabels(t.issues).join(", "),
    status: t.status,
  }));
}

// Repairs whose device shows up in the part's description ("OLED Assembly For
// Google Pixel 6 Pro" → a Pixel 6 Pro repair), the longest device name first —
// the same match the Parts orders page suggests. Repairs waiting on parts win
// a tie. A hint only: the card never links a part until the owner picks one.
export function suggestRepairs(part, repairs) {
  const partNorm = norm(part);
  if (!partNorm) return [];
  const waiting = (s) => (/part|waiting/i.test(s) ? 1 : 0);
  return repairs
    .map((r) => ({ r, device: norm(r.device) }))
    .filter((m) => m.device.length >= 3 && partNorm.includes(m.device))
    .sort((a, b) => b.device.length - a.device.length || waiting(b.r.status) - waiting(a.r.status))
    .map((m) => m.r.id)
    .filter((id, i, all) => all.indexOf(id) === i)
    .slice(0, 3);
}

/**
 * Reads the PDF and returns the card's starting point: supplier, the lines
 * (tax already folded into unit costs), a shipment name, open repairs to link
 * and suggestions per line. Nothing is saved.
 */
export async function readPartsPdf({ pdfBase64, fileName = "", documentUrl = "" } = {}) {
  const extracted = await extractPartsFromPdf(base64From(pdfBase64));
  const repairs = await openRepairsForParts();
  const lines = (extracted.parts || []).slice(0, MAX_LINES).map((p) => ({
    part: p.part,
    quantity: p.quantity,
    unitCost: p.unitCost,
    suggested: suggestRepairs(p.part, repairs),
  }));
  const today = new Date().toISOString().slice(0, 10);
  const vendor = extracted.vendor || "";
  return {
    batchId: "PO" + randomUUID(),
    fileName: text(fileName, 160),
    documentUrl: documentUrlFrom(documentUrl),
    vendor,
    shipmentName: [vendor || "Parts", today].join(" · "),
    orderedOn: today,
    currency: "USD",
    rate: USD_TO_TTD_RATE,
    taxAmount: extracted.taxAmount || 0,
    lines,
    repairs,
  };
}

/**
 * Records the shipment from the owner's card: each line a parts order in one
 * batch (with the PDF as its document), and — for lines marked as an expense —
 * a Parts expense in TT$ linked to the line's repair. Safe to repeat: the ids
 * come from the batch, so a retried save records nothing twice.
 */
export async function savePartsShipment(input = {}, { allowExpenses = true } = {}) {
  const batchId = text(input.batchId, 80);
  if (!/^PO[0-9a-f-]{8,}$/i.test(batchId)) throw new Error("This card has expired — attach the PDF again.");
  const vendor = text(input.vendor, 120);
  const shipmentName = text(input.shipmentName, 160) || vendor || "Parts shipment";
  const orderedOn = /^\d{4}-\d{2}-\d{2}$/.test(String(input.orderedOn || "")) ? input.orderedOn : new Date().toISOString().slice(0, 10);
  const currency = input.currency === "TTD" ? "TTD" : "USD";
  const rate = currency === "TTD" ? 1 : Number(input.rate) > 0 && Number(input.rate) <= 1000 ? Number(input.rate) : USD_TO_TTD_RATE;
  const documentUrl = documentUrlFrom(input.documentUrl);
  const lines = (Array.isArray(input.lines) ? input.lines : []).slice(0, MAX_LINES)
    .map((l) => ({
      part: text(l.part, 300),
      quantity: Math.max(1, Math.round(Number(l.quantity) || 1)),
      unitCost: Math.max(0, round2(l.unitCost)),
      ticketId: text(l.ticketId, 40).replace(/^#/, ""),
      expense: l.expense !== false && l.expense !== "false",
    }))
    .filter((l) => l.part);
  if (!lines.length) throw new Error("Add at least one part with a description.");
  if (lines.some((l) => l.expense) && !allowExpenses) throw new Error("Expenses aren't available on this device — untick “Expense” to save just the parts.");

  // Repairs must exist; a finished one can still be linked, it just isn't moved.
  const tickets = new Map();
  for (const id of new Set(lines.map((l) => l.ticketId).filter(Boolean))) {
    const t = await getTicketById(id).catch(() => null);
    if (!t) throw new Error(`There's no repair #${id}.`);
    tickets.set(id, t);
  }

  const money = (n) => (currency === "USD" ? "US$" : "TT$") + round2(n).toFixed(2);
  const orderedAt = `${orderedOn}T16:00:00.000Z`; // noon in the shop
  const parts = [];
  const expenses = [];
  for (const [i, l] of lines.entries()) {
    const id = `${batchId}-${i + 1}`;
    const ticket = l.ticketId ? tickets.get(l.ticketId) : null;
    const order = await addPartsOrder({
      id, batchId, shipmentName, vendor, part: l.part, quantity: l.quantity, unitCost: l.unitCost,
      orderedAt, ticketId: l.ticketId || "", customerName: ticket?.customerName || "", customerPhone: ticket?.phone || "",
      source: PARTS_PDF_SOURCE, sourceDocumentUrl: documentUrl,
      notes: currency === "TTD" ? "Prices in TT$" : "",
    });
    parts.push(order);
    if (!l.expense) continue;
    const total = round2(l.quantity * l.unitCost);
    const amount = round2(total * rate);
    if (!(amount > 0)) continue;
    const expense = await addExpense({
      id: "EPP" + id, date: orderedOn, category: "Parts", vendor, amount, repairId: l.ticketId || undefined,
      notes: `Parts shipment: ${shipmentName} — ${l.part}${l.quantity > 1 ? ` ×${l.quantity}` : ""}${currency === "USD" ? ` (${money(total)} × ${rate})` : ""}`.slice(0, 500),
    });
    expenses.push({ id: expense.id, amount: expense.amount, repairId: l.ticketId || "", part: l.part });
  }

  const moved = [];
  for (const [id, t] of tickets) {
    if (!BEFORE_PART_ORDERED.has(t.status)) continue;
    await updateTicket({ id, status: "Part Ordered" }).then(() => moved.push(id)).catch(() => {});
  }
  const totalOrder = round2(parts.reduce((s, p) => s + p.totalCost, 0));
  return {
    batchId,
    shipmentName,
    vendor,
    currency,
    rate,
    documentUrl,
    parts: parts.map((p) => ({ id: p.id, part: p.part, quantity: p.quantity, unitCost: p.unitCost, ticketId: p.ticketId || "" })),
    totalOrder,
    expenses,
    expensesTotal: round2(expenses.reduce((s, e) => s + Number(e.amount), 0)),
    repairsMarkedPartOrdered: moved,
  };
}


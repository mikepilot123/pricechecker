// A check on every answer, whatever the AI service: a repair or invoice number
// Sorin states must be one that is in the shop's records. A model that has a
// count but not the list ("Received: 6") can make up plausible rows — names,
// devices and repair numbers that don't exist. The numbers give it away: each
// one in the answer is looked up, and any that is neither in the database nor
// in what the person typed or the tools returned is reported as invented, so
// the agent can make the model answer again from the records (and, failing
// that, take those lines out).
import { sql } from "../db.js";

const REPAIR_REF = /(?:\brepair\s*#\s*|#repair\/|#)([A-Za-z0-9]{5,16})\b/g;
const BARE_REPAIR = /\bTM[A-Z0-9]{5,12}\b/g;
const INVOICE_REF = /\bINV-?\d{3,}\b/gi;

/** The repair and invoice numbers an answer states. */
export function recordNumbers(answer) {
  const text = String(answer || "");
  const repairs = new Set();
  for (const m of text.matchAll(REPAIR_REF)) if (/\d/.test(m[1]) && /[A-Za-z]/.test(m[1])) repairs.add(m[1].toUpperCase());
  for (const m of text.matchAll(BARE_REPAIR)) if (/\d/.test(m[0])) repairs.add(m[0].toUpperCase());
  const invoices = new Set([...text.matchAll(INVOICE_REF)].map((m) => m[0].toUpperCase()));
  return { repairs: [...repairs], invoices: [...invoices] };
}

/**
 * Numbers in the answer that aren't real: not in the database, and not in
 * `known` (the question, earlier turns and this turn's tool results — so
 * "there's no repair #NOPE" about a number the person typed is fine).
 */
export async function inventedRecords(answer, known = "") {
  const { repairs, invoices } = recordNumbers(answer);
  if (!repairs.length && !invoices.length) return [];
  const seen = String(known || "").toUpperCase();
  const invented = [];
  if (repairs.length) {
    const rows = await sql`SELECT upper(id) AS id FROM tickets WHERE upper(id) = ANY(${repairs})`;
    const real = new Set(rows.map((r) => r.id));
    // "#L…" lead numbers and the like share the "#id" form: only numbers that
    // look like a repair's, or were written as a repair, are judged.
    for (const id of repairs) if (!real.has(id) && !seen.includes(id)) invented.push({ kind: "repair", id });
  }
  if (invoices.length) {
    const rows = await sql`
      SELECT upper(COALESCE(payload->>'number', id)) AS number, upper(id) AS id FROM custom_invoices
      WHERE upper(COALESCE(payload->>'number', '')) = ANY(${invoices}) OR upper(id) = ANY(${invoices})
    `;
    const real = new Set(rows.flatMap((r) => [r.number, r.id]));
    for (const number of invoices) if (!real.has(number) && !seen.includes(number)) invented.push({ kind: "invoice", id: number });
  }
  return invented;
}

/** The answer without the lines that state an invented number. */
export function withoutInvented(answer, invented) {
  const ids = invented.map((r) => r.id.toUpperCase());
  const kept = String(answer || "").split("\n").filter((line) => !ids.some((id) => line.toUpperCase().includes(id)));
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export const describeInvented = (invented) => invented.map((r) => `${r.kind} ${r.kind === "repair" ? "#" : ""}${r.id}`).join(", ");

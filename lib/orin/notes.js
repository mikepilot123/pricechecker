// "Save as note" from a Sorin answer: the person picks (or types) the repair,
// edits the text and saves it as an internal repair note. A person's own
// action, so it doesn't need the "asked for a note" check the AI's tool has —
// but it follows the owner's "Sorin may add notes" switch and is labelled.
import { getTicketById, searchTickets, addTicketNote } from "../tickets.js";
import { SORIN_NOTE_PREFIX } from "./tools.js";

export const MAX_NOTE_CHARS = 2000;

const words = (q) => String(q || "").toLowerCase().split(/\s+/).map((w) => w.replace(/^#/, "")).filter(Boolean);

/** A repair by its number, or by words like "tina iphone". */
export async function findRepairs(query) {
  const q = String(query || "").trim().replace(/^repair\s*/i, "").replace(/^#/, "");
  if (!q) return [];
  const exact = await getTicketById(q).catch(() => null) || await getTicketById(q.toUpperCase()).catch(() => null);
  if (exact) return [exact];
  const terms = words(q);
  const seed = [...terms].sort((a, b) => b.length - a.length)[0];
  const rows = await searchTickets({ query: seed, limit: 40 });
  return rows.filter((t) => {
    const text = [t.id, t.customerName, t.device, t.issues].join(" ").toLowerCase();
    return terms.every((w) => text.includes(w));
  }).slice(0, 8);
}

const brief = (t) => ({ id: t.id, customer: t.customerName, device: t.device, status: t.status });

/**
 * Saves `note` on the repair `repair` names. Returns { saved, repair } or,
 * when the name matches several repairs, { choices } to pick from.
 */
export async function saveNoteFromChat({ repair, note }) {
  const text = String(note || "").replace(/\r/g, "").trim().slice(0, MAX_NOTE_CHARS);
  if (!text) return { error: "Write the note first." };
  const matches = await findRepairs(repair);
  if (!matches.length) return { error: `No repair matches “${String(repair || "").slice(0, 60)}”.` };
  if (matches.length > 1) return { choices: matches.map(brief) };
  const target = matches[0];
  const stored = text.startsWith(SORIN_NOTE_PREFIX) ? text : SORIN_NOTE_PREFIX + text;
  await addTicketNote({ ticketId: target.id, note: stored });
  return { saved: true, repair: brief(target), note: stored };
}

// The records an answer was based on, kept so a follow-up ("change them",
// "email that one", "the second one") still knows which records were meant.
//
// Earlier turns are replayed as text only (tool calls aren't), so without this
// the ids a tool returned are gone by the next question. After each answer the
// ids and short labels the tools returned are saved with the message
// (meta.refs) and replayed after its text. The line is fixed once saved, so
// the replayed history stays byte-identical and keeps hitting the prompt cache.

const MAX_REFS = 30;
const MAX_CHARS = 1800;
const clip = (v, n = 40) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

function describe(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const id = typeof o.id === "string" || typeof o.id === "number" ? String(o.id) : "";
  if (o.vendor !== undefined && o.amount !== undefined && id) {
    return `expense ${id} — ${[clip(o.vendor), o.amount, o.date, o.repairId ? "repair #" + o.repairId : ""].filter((x) => x !== "" && x != null).join(" · ")}`;
  }
  if (o.number && /^INV/i.test(String(o.number))) return `invoice ${clip(o.number, 20)} — ${clip(o.customer || o.billTo?.name || "")}`;
  if (id && (o.device !== undefined || o.status !== undefined) && (o.customer || o.customerName || o.device)) {
    return `${o.quoted !== undefined || o.followUp !== undefined || o.source !== undefined ? "lead" : "repair"} ${id} — ${[clip(o.customer || o.customerName), clip(o.device), clip(o.status, 30)].filter(Boolean).join(" · ")}`;
  }
  if (id && (o.client || o.title)) return `${o.client ? "appointment" : "reminder"} ${id} — ${clip(o.client || o.title)}${o.date ? " · " + o.date : ""}`;
  return null;
}

/** "Records …" line for an answer, from its tool results; "" when there are none. */
export function recordRefs(lookups) {
  const seen = new Set();
  const out = [];
  const walk = (v, depth = 0) => {
    if (out.length >= MAX_REFS || depth > 5 || v == null || typeof v !== "object") return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    const line = describe(v);
    if (line && !seen.has(line)) { seen.add(line); out.push(line); }
    for (const [k, x] of Object.entries(v)) if (k !== "changeDraft" && k !== "expenseDraft" && typeof x === "object") walk(x, depth + 1);
  };
  for (const { result } of lookups || []) {
    try { walk(JSON.parse(result)); } catch (_) { /* not JSON */ }
  }
  let text = out.join("; ");
  if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS).replace(/;[^;]*$/, "") + "; …";
  return text;
}

/** How a past answer is replayed: its text, then the records it was based on. */
export const withRefs = (content, refs) => (refs ? `${content}\n\n[Records this answer used — ids for follow-ups: ${refs}]` : content);

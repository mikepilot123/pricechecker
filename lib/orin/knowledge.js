// Low-cost retrieval over live Postgres records. No embedding service, duplicate
// index or extra model request. Model supplies synonyms in the same tool call.
import { z } from "zod";
import { sql } from "../db.js";
import { redactSensitive } from "../ci/text.js";

export function searchExpression(terms) {
  return [...new Set(terms.map(t => String(t).toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean))]
    .slice(0, 6).map(t => '"' + t + '"').join(" OR ");
}

const schema = {
  type: "object", properties: {
    terms: { type: "array", items: { type: "string", minLength: 2, maxLength: 80 }, minItems: 1, maxItems: 6 }
  }, required: ["terms"], additionalProperties: false
};
const validation = z.object({ terms: z.array(z.string().min(2).max(80)).min(1).max(6) }).strict();
const excerpt = t => redactSensitive(String(t || "").slice(0, 1400)).slice(0, 650);
const empty = { matches: [], note: "No matching records found; absence of a match is not proof it never happened." };

export async function retrieveRepairKnowledge(terms) {
  const q = searchExpression(terms);
  if (!q) return empty;
  const rows = await sql`
    WITH query AS (SELECT websearch_to_tsquery('english', ${q}) AS q),
    records AS (
      SELECT t.id AS repair_id, t.device, t.status, t.updated_at AS at,
        'repair issue' AS source, t.issues AS body FROM tickets t WHERE t.deleted_at IS NULL
      UNION ALL
      SELECT t.id, t.device, t.status, n.created_at, 'internal repair note', n.note
        FROM ticket_notes n JOIN tickets t ON t.id = n.ticket_id WHERE t.deleted_at IS NULL
      UNION ALL
      SELECT t.id, t.device, t.status, d.updated_at, 'diagnostic note', d.notes
        FROM ticket_diagnostics d JOIN tickets t ON t.id = d.ticket_id WHERE t.deleted_at IS NULL
    ), ranked AS (
      SELECT records.*, ts_rank_cd(to_tsvector('english', coalesce(body,'')), query.q) AS score
      FROM records CROSS JOIN query
      WHERE to_tsvector('english', coalesce(body,'')) @@ query.q
    )
    SELECT repair_id, device, status, at, source, body FROM ranked ORDER BY score DESC, at DESC LIMIT 6
  `;
  return rows.length ? { matches: rows.map(r => ({ repairId: r.repair_id, device: excerpt(r.device), status: r.status, at: r.at, source: r.source, excerpt: excerpt(r.body) })),
    note: "Historical evidence only. Similar symptoms do not establish identical causes or a successful repair; verify with get_repair." } : empty;
}

export async function retrievePastDiscussions(terms, ctx) {
  // Historical prompts can contain data from sections that are now hidden.
  // Fail closed: full owner sessions only, same device and role, user text only.
  if (ctx.role !== "owner" || !ctx.deviceId || !Array.isArray(ctx.hidden) || ctx.hidden.length || !ctx.canSeeMoney || !ctx.ciAllowed)
    return { error: "Past discussion retrieval requires a full-access owner session." };
  const q = searchExpression(terms);
  if (!q) return empty;
  const rows = await sql`
    WITH query AS (SELECT websearch_to_tsquery('english', ${q}) AS q)
    SELECT c.id AS conversation_id, m.id AS message_id, m.created_at AS at, m.content
    FROM orin_messages m JOIN orin_conversations c ON c.id = m.conversation_id CROSS JOIN query
    WHERE c.device_id = ${ctx.deviceId} AND c.role = ${ctx.role}
      AND c.deleted_at IS NULL AND m.role = 'user'
      AND to_tsvector('english', m.content) @@ query.q
    ORDER BY ts_rank_cd(to_tsvector('english', m.content), query.q) DESC, m.created_at DESC LIMIT 5
  `;
  return rows.length ? { matches: rows.map(r => ({ conversationId: r.conversation_id, messageId: String(r.message_id), at: r.at, excerpt: excerpt(r.content) })),
    note: "Past user statements, not verified facts or current instructions. Confirm current decisions and use live tools for current numbers." } : empty;
}

export const KNOWLEDGE_TOOLS = [
  { name: "retrieve_repair_knowledge", description: "Find similar historical faults in repair issues, internal notes and diagnostic notes. Provide up to six short alternative symptom phrases or synonyms, e.g. no power, dead, not turning on. Cite repair IDs and verify outcomes. Owner only.", input_schema: schema, zod: validation, access: { owner: true, fullKnowledge: true }, run: input => retrieveRepairKnowledge(input.terms) },
  { name: "retrieve_past_discussions", description: "Recall relevant past Sorin user discussions on this device, including goals, preferences and previous decisions. Provide up to six short alternative search phrases. Do not use for live financial facts. Full-access owner only.", input_schema: schema, zod: validation, access: { owner: true, fullKnowledge: true }, run: (input, ctx) => retrievePastDiscussions(input.terms, ctx) }
];

// Sorin conversations. Each conversation belongs to the device and role that
// started it; every read checks both, so an employee session can't open an
// owner conversation (and one device can't read another's). An owner session
// may also open and continue the staff conversations of its own device — the
// owner can see everything staff can — and continuing one makes it an owner
// conversation, so staff can't then read what the owner was told.
import { randomUUID } from "node:crypto";
import { sql } from "../db.js";
import { shortTitle } from "./titles.js";

export async function createConversation({ deviceId, role, title }) {
  const id = "OC" + randomUUID();
  await sql`INSERT INTO orin_conversations (id, device_id, role, title) VALUES (${id}, ${deviceId}, ${role}, ${String(title || "New conversation").slice(0, 120)})`;
  return id;
}

const rolesFor = (role) => (role === "owner" ? ["owner", "employee"] : [role]);

export async function ownsConversation(id, { deviceId, role }) {
  const rows = await sql`SELECT 1 FROM orin_conversations WHERE id = ${String(id || "")} AND device_id = ${deviceId} AND role = ANY(${rolesFor(role)}) AND deleted_at IS NULL`;
  return rows.length > 0;
}

/** This device's conversation, but in Admin Mode — a staff request can't open it. */
export async function isAdminConversation(id, deviceId) {
  const rows = await sql`SELECT 1 FROM orin_conversations WHERE id = ${String(id || "")} AND device_id = ${deviceId} AND role = 'owner' AND deleted_at IS NULL`;
  return rows.length > 0;
}

/** Before an owner adds to a staff conversation: it becomes the owner's from here on. */
export async function claimConversation(id, { deviceId, role }) {
  if (!(await ownsConversation(id, { deviceId, role }))) return false;
  if (role === "owner") await sql`UPDATE orin_conversations SET role = 'owner' WHERE id = ${String(id)} AND device_id = ${deviceId} AND role = 'employee'`;
  return true;
}

export async function listConversations({ deviceId, role, query = "" }) {
  const q = String(query || "").trim();
  const like = "%" + q.replace(/[%_\\]/g, "") + "%";
  const rows = await sql`
    SELECT c.id, c.title, c.created_at, c.updated_at
    FROM orin_conversations c
    WHERE c.device_id = ${deviceId} AND c.role = ANY(${rolesFor(role)}) AND c.deleted_at IS NULL
      AND (${q} = '' OR c.title ILIKE ${like} OR EXISTS (
        SELECT 1 FROM orin_messages m WHERE m.conversation_id = c.id AND m.content ILIKE ${like}))
    ORDER BY c.updated_at DESC LIMIT 50
  `;
  // Older conversations were named after the whole first question; show those short too.
  return rows.map((r) => ({ id: r.id, title: String(r.title || "").length > 40 ? shortTitle(r.title) : r.title, created: r.created_at, updated: r.updated_at }));
}

export async function renameConversation(id, title) {
  await sql`UPDATE orin_conversations SET title = ${String(title || "").slice(0, 120)} WHERE id = ${id}`;
}

export async function getMessages(id, { limit = 200 } = {}) {
  const rows = await sql`
    SELECT id, role, content, model, cost_usd, meta, created_at FROM orin_messages
    WHERE conversation_id = ${id} ORDER BY id DESC LIMIT ${limit}
  `;
  return rows.reverse().map((r) => ({
    id: String(r.id), role: r.role, content: r.content, model: r.model, costUsd: Number(r.cost_usd) || 0,
    meta: r.meta || {}, created: r.created_at,
  }));
}

/**
 * The recent messages to replay to the model, in a window that moves in steps
 * of `step` messages rather than one at a time. A window that slides every
 * turn changes the start of the conversation on every request, so the model
 * provider's prompt cache can never reuse it; a stepped one keeps the same
 * start for several turns (between `min` and `min + step - 1` messages).
 */
export async function getHistoryWindow(id, { min = 12, step = 8 } = {}) {
  // One query (the window's start is worked out inside it) instead of a count and then a read.
  const rows = await sql`
    SELECT id, role, content, model, cost_usd, meta, created_at FROM orin_messages
    WHERE conversation_id = ${id} ORDER BY id
    OFFSET (SELECT (GREATEST(0, COUNT(*) - ${min}::int) / ${step}::int) * ${step}::int FROM orin_messages WHERE conversation_id = ${id})
  `;
  return rows.map((r) => ({
    id: String(r.id), role: r.role, content: r.content, model: r.model, costUsd: Number(r.cost_usd) || 0,
    meta: r.meta || {}, created: r.created_at,
  }));
}

/** Adds a message; resolves to its id. */
export async function appendMessage(conversationId, { role, content, model = "", costUsd = 0, meta = {} }) {
  const [inserted] = await sql.transaction([
    sql`INSERT INTO orin_messages (conversation_id, role, content, model, cost_usd, meta)
        VALUES (${conversationId}, ${role}, ${String(content || "")}, ${model}, ${costUsd}, ${JSON.stringify(meta)}::jsonb)
        RETURNING id`,
    sql`UPDATE orin_conversations SET updated_at = now() WHERE id = ${conversationId}`,
  ]);
  return inserted?.[0]?.id == null ? "" : String(inserted[0].id);
}

/** Whether a message is still there (an edited question removes it and everything after). */
export async function messageExists(conversationId, id) {
  if (!/^\d+$/.test(String(id || ""))) return false;
  const rows = await sql`SELECT 1 FROM orin_messages WHERE conversation_id = ${conversationId} AND id = ${String(id)}`;
  return rows.length > 0;
}

/** What the answers from a message onward changed (assistant meta.changes), oldest first. */
export async function changesFromMessage(conversationId, id) {
  if (!/^\d+$/.test(String(id || ""))) return [];
  const rows = await sql`
    SELECT meta FROM orin_messages
    WHERE conversation_id = ${conversationId} AND id > ${String(id)} AND role = 'assistant'
    ORDER BY id
  `;
  return rows.flatMap((r) => (Array.isArray(r.meta?.changes) ? r.meta.changes : []));
}

/**
 * Editing a question: drops that question of the person's and everything after
 * it, so the edited one replaces it. Only a user message of this conversation
 * counts; resolves to whether one was found.
 */
export async function trimFromMessage(conversationId, id) {
  if (!/^\d+$/.test(String(id || ""))) return false;
  const found = await sql`SELECT 1 FROM orin_messages WHERE conversation_id = ${conversationId} AND id = ${String(id)} AND role = 'user'`;
  if (!found.length) return false;
  await sql`DELETE FROM orin_messages WHERE conversation_id = ${conversationId} AND id >= ${String(id)}`;
  return true;
}

export async function deleteConversation(id, owner) {
  if (!(await ownsConversation(id, owner))) return false;
  await sql.transaction([
    sql`UPDATE orin_conversations SET deleted_at = now() WHERE id = ${id}`,
    sql`DELETE FROM orin_messages WHERE conversation_id = ${id}`,
  ]);
  return true;
}

/** Retention: drop conversations not touched for `days`. */
export async function purgeOldConversations(days) {
  const old = await sql`SELECT id FROM orin_conversations WHERE updated_at < now() - make_interval(days => ${days}) LIMIT 500`;
  for (const { id } of old) {
    await sql.transaction([
      sql`DELETE FROM orin_messages WHERE conversation_id = ${id}`,
      sql`DELETE FROM orin_conversations WHERE id = ${id}`,
    ]);
  }
  return old.length;
}

// Customer Intelligence data layer: settings, contacts and messages (stored
// once, however often Meta delivers them), customer matching, timelines,
// manual links, deletion, retention and the audit log.
import { randomUUID } from "node:crypto";
import { sql } from "../db.js";
import { canonicalPhone } from "./text.js";

export const CI_SETTINGS_KEY = "ci_settings";
export const CHANNELS = ["whatsapp", "messenger", "instagram"];
export const ALERT_CATEGORIES = ["unanswered", "followups", "commitments", "opportunities", "complaints", "demand", "weekly"];

export const DEFAULT_CI_SETTINGS = {
  retentionDays: 365,              // messages older than this are deleted
  allowedDevices: [],              // devices (besides owner-PIN sessions) that may open Customer Intelligence
  unansweredAfterMinutes: 60,      // a customer message with no reply after this is flagged
  quietAfterDays: 3,               // a conversation that stops after our reply counts as gone quiet
  aiSummaries: true,               // Sorin may summarise conversations (counts against the AI budget)
  aiBackgroundMaxShare: 0.75,      // background AI stops once this share of the monthly budget is used
  alerts: Object.fromEntries(ALERT_CATEGORIES.map((c) => [c, true])),
  digestFrequency: "daily",        // daily | weekly | off
};

export function normalizeCiSettings(raw) {
  const v = raw && typeof raw === "object" ? raw : {};
  const d = DEFAULT_CI_SETTINGS;
  const num = (x, min, max, fallback) => { const n = Number(x); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback; };
  return {
    retentionDays: Math.round(num(v.retentionDays, 30, 3650, d.retentionDays)),
    allowedDevices: Array.isArray(v.allowedDevices) ? [...new Set(v.allowedDevices.map(String).filter(Boolean))].slice(0, 100) : [],
    unansweredAfterMinutes: Math.round(num(v.unansweredAfterMinutes, 5, 7 * 24 * 60, d.unansweredAfterMinutes)),
    quietAfterDays: Math.round(num(v.quietAfterDays, 1, 60, d.quietAfterDays)),
    aiSummaries: v.aiSummaries == null ? d.aiSummaries : !!v.aiSummaries,
    aiBackgroundMaxShare: num(v.aiBackgroundMaxShare, 0, 0.95, d.aiBackgroundMaxShare),
    alerts: Object.fromEntries(ALERT_CATEGORIES.map((c) => [c, v.alerts?.[c] == null ? true : !!v.alerts[c]])),
    digestFrequency: ["daily", "weekly", "off"].includes(v.digestFrequency) ? v.digestFrequency : d.digestFrequency,
  };
}

export async function getCiSettings() {
  const rows = await sql`SELECT value FROM app_settings WHERE key = ${CI_SETTINGS_KEY}`;
  return normalizeCiSettings(rows[0]?.value);
}

export async function saveCiSettings(patch = {}) {
  const current = await getCiSettings();
  const next = normalizeCiSettings({ ...current, ...patch, alerts: { ...current.alerts, ...(patch.alerts || {}) } });
  await sql`
    INSERT INTO app_settings (key, value, updated_at) VALUES (${CI_SETTINGS_KEY}, ${JSON.stringify(next)}::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `;
  return next;
}

/** Owner sessions, and devices the owner has allowed. */
export function ciAllowed(ctx, settings) {
  return ctx.role === "owner" || settings.allowedDevices.includes(ctx.deviceId);
}

export async function audit(ctx, action, target = "", detail = {}) {
  try {
    await sql`INSERT INTO ci_audit (device_id, role, action, target, detail) VALUES (${ctx?.deviceId || ""}, ${ctx?.role || "system"}, ${action}, ${String(target).slice(0, 200)}, ${JSON.stringify(detail)}::jsonb)`;
  } catch (_) { /* the audit log never blocks the action */ }
}

// ---- Channels -------------------------------------------------------------------
export async function getChannel(id) {
  const rows = await sql`SELECT * FROM comm_channels WHERE id = ${id}`;
  return rows[0] || null;
}

export async function upsertChannel(id, fields = {}) {
  const cur = (await getChannel(id)) || {};
  const v = { ...cur, ...fields };
  await sql`
    INSERT INTO comm_channels (id, enabled, external_id, account_id, display_name, token_enc, verified_at, last_event_at, last_sync_at, last_error, last_error_at, state, updated_at)
    VALUES (${id}, ${!!v.enabled}, ${v.external_id || ""}, ${v.account_id || ""}, ${v.display_name || ""}, ${v.token_enc || ""}, ${v.verified_at || null}, ${v.last_event_at || null}, ${v.last_sync_at || null}, ${v.last_error || ""}, ${v.last_error_at || null}, ${JSON.stringify(v.state || {})}::jsonb, now())
    ON CONFLICT (id) DO UPDATE SET
      enabled = EXCLUDED.enabled, external_id = EXCLUDED.external_id, account_id = EXCLUDED.account_id,
      display_name = EXCLUDED.display_name, token_enc = EXCLUDED.token_enc, verified_at = EXCLUDED.verified_at,
      last_event_at = EXCLUDED.last_event_at, last_sync_at = EXCLUDED.last_sync_at, last_error = EXCLUDED.last_error,
      last_error_at = EXCLUDED.last_error_at, state = EXCLUDED.state, updated_at = now()
  `;
  return getChannel(id);
}

export async function channelError(id, message) {
  await upsertChannel(id, { last_error: String(message || "").slice(0, 500), last_error_at: new Date().toISOString() });
}

// ---- Ingest ---------------------------------------------------------------------
/**
 * Stores normalised messages:
 *   { channel, contactExternalId, phone, name, username, externalId,
 *     direction: 'in'|'out', sentAt, kind, body, media, referral, origin, isDemo }
 * Contacts are created or updated; a message seen before (same channel and
 * Meta message ID) is skipped. Returns counts and the contacts touched.
 */
export async function ingestMessages(list) {
  let inserted = 0;
  let duplicates = 0;
  const touched = new Set();
  const fresh = new Set();
  for (const m of list || []) {
    if (!m || !CHANNELS.includes(m.channel) || !m.contactExternalId || !m.externalId) continue;
    const sentAt = new Date(m.sentAt || Date.now());
    if (Number.isNaN(sentAt.getTime())) continue;
    const phoneKey = canonicalPhone(m.phone);
    const contactId = await upsertContact({ channel: m.channel, externalId: String(m.contactExternalId), phoneKey, name: m.name, username: m.username, isDemo: !!m.isDemo }, fresh);
    const rows = await sql`
      INSERT INTO comm_messages (channel, external_id, contact_id, direction, sent_at, kind, body, media, referral, origin, is_demo)
      VALUES (${m.channel}, ${String(m.externalId)}, ${contactId}, ${m.direction === "out" ? "out" : "in"}, ${sentAt.toISOString()},
        ${String(m.kind || "text").slice(0, 40)}, ${String(m.body || "").slice(0, 8000)},
        ${m.media ? JSON.stringify(m.media) : null}::jsonb, ${m.referral ? JSON.stringify(m.referral) : null}::jsonb,
        ${String(m.origin || "webhook")}, ${!!m.isDemo})
      ON CONFLICT (channel, external_id) DO NOTHING
      RETURNING id
    `;
    if (!rows.length) { duplicates++; continue; }
    inserted++;
    touched.add(contactId);
    const dir = m.direction === "out" ? "out" : "in";
    await sql`
      UPDATE comm_contacts SET
        first_message_at = LEAST(COALESCE(first_message_at, ${sentAt.toISOString()}::timestamptz), ${sentAt.toISOString()}::timestamptz),
        last_message_at = GREATEST(COALESCE(last_message_at, ${sentAt.toISOString()}::timestamptz), ${sentAt.toISOString()}::timestamptz),
        last_inbound_at = CASE WHEN ${dir} = 'in' THEN GREATEST(COALESCE(last_inbound_at, ${sentAt.toISOString()}::timestamptz), ${sentAt.toISOString()}::timestamptz) ELSE last_inbound_at END,
        last_outbound_at = CASE WHEN ${dir} = 'out' THEN GREATEST(COALESCE(last_outbound_at, ${sentAt.toISOString()}::timestamptz), ${sentAt.toISOString()}::timestamptz) ELSE last_outbound_at END,
        updated_at = now()
      WHERE id = ${contactId}
    `;
  }
  for (const id of fresh) await matchContact(id);
  return { inserted, duplicates, contacts: [...touched] };
}

async function upsertContact({ channel, externalId, phoneKey, name, username, isDemo }, fresh) {
  const existing = await sql`SELECT id, phone_key, display_name, match_status FROM comm_contacts WHERE channel = ${channel} AND external_id = ${externalId}`;
  if (existing.length) {
    const c = existing[0];
    const newName = String(name || "").trim();
    const newPhone = phoneKey && !c.phone_key ? phoneKey : "";
    if ((newName && newName !== c.display_name) || newPhone || username) {
      await sql`
        UPDATE comm_contacts SET
          display_name = CASE WHEN ${newName} <> '' THEN ${newName} ELSE display_name END,
          username = CASE WHEN ${String(username || "")} <> '' THEN ${String(username || "")} ELSE username END,
          phone_key = CASE WHEN ${newPhone} <> '' THEN ${newPhone} ELSE phone_key END,
          updated_at = now()
        WHERE id = ${c.id}
      `;
      if (newPhone && c.match_status !== "manual") fresh.add(c.id);
    }
    return c.id;
  }
  const id = "CC" + randomUUID().replace(/-/g, "").slice(0, 20).toUpperCase();
  await sql`
    INSERT INTO comm_contacts (id, channel, external_id, phone_key, display_name, username, is_demo)
    VALUES (${id}, ${channel}, ${externalId}, ${phoneKey || ""}, ${String(name || "").trim()}, ${String(username || "")}, ${!!isDemo})
    ON CONFLICT (channel, external_id) DO NOTHING
  `;
  const row = await sql`SELECT id FROM comm_contacts WHERE channel = ${channel} AND external_id = ${externalId}`;
  fresh.add(row[0].id);
  return row[0].id;
}

// ---- Matching -------------------------------------------------------------------
/** Customers, repairs and leads whose phone is this canonical number. */
export async function recordsForPhone(phoneKey) {
  if (!phoneKey) return [];
  const last7 = phoneKey.slice(-7);
  const rows = await sql`
    SELECT 'customer' AS source, id, name, phone, updated_at AS at FROM customers WHERE right(phone_key, 7) = ${last7}
    UNION ALL
    SELECT 'repair', id, customer_name, phone, created_at FROM tickets WHERE deleted_at IS NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 7) = ${last7}
    UNION ALL
    SELECT 'lead', id, customer_name, phone, created_at FROM leads WHERE deleted_at IS NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 7) = ${last7}
  `;
  return rows.filter((r) => canonicalPhone(r.phone) === phoneKey)
    .map((r) => ({ source: r.source, id: r.id, name: r.name || "", at: r.at }));
}

/**
 * Links a contact to a customer only on a reliable identifier — the same
 * phone number. A name alone is never enough: those become suggestions for a
 * person to confirm. Manual links and rejected suggestions are left alone.
 */
export async function matchContact(contactId) {
  const [c] = await sql`SELECT * FROM comm_contacts WHERE id = ${contactId}`;
  if (!c || c.match_status === "manual" || c.match_status === "rejected") return c;
  if (c.phone_key) {
    const records = await recordsForPhone(c.phone_key);
    if (records.length) {
      const named = records.slice().sort((a, b) => new Date(b.at) - new Date(a.at)).find((r) => r.name) || records[0];
      await sql`UPDATE comm_contacts SET customer_key = ${c.phone_key}, match_status = 'matched',
        match_reason = ${`Same phone number as ${named.name || "an existing record"} (${records.length} record${records.length === 1 ? "" : "s"})`},
        match_candidates = '[]'::jsonb, updated_at = now() WHERE id = ${contactId}`;
      return { ...c, customer_key: c.phone_key, match_status: "matched" };
    }
    // A new customer: their number is still a reliable key for when they book in.
    await sql`UPDATE comm_contacts SET customer_key = ${c.phone_key}, match_status = 'unmatched', match_reason = 'No existing customer with this number yet', updated_at = now() WHERE id = ${contactId}`;
    return c;
  }
  const name = String(c.display_name || "").trim();
  if (name.length >= 3) {
    const rows = await sql`
      SELECT DISTINCT ON (key) key, name, source FROM (
        SELECT phone_key AS key, name, 'customer' AS source FROM customers WHERE lower(name) = lower(${name})
        UNION ALL
        SELECT regexp_replace(phone, '\\D', '', 'g'), customer_name, 'repair' FROM tickets WHERE deleted_at IS NULL AND lower(customer_name) = lower(${name})
      ) x WHERE key <> '' LIMIT 5
    `;
    const candidates = rows.map((r) => ({ key: canonicalPhone(r.key), name: r.name, source: r.source })).filter((r) => r.key);
    if (candidates.length) {
      await sql`UPDATE comm_contacts SET match_status = 'suggested', match_reason = 'Same name only — needs a person to confirm',
        match_candidates = ${JSON.stringify(candidates)}::jsonb, updated_at = now() WHERE id = ${contactId}`;
      return { ...c, match_status: "suggested" };
    }
  }
  return c;
}

/** A person links a conversation to a customer (by phone) and/or a repair. */
export async function linkContact(contactId, { customerPhone = "", ticketId = "", reject = false } = {}, ctx = {}) {
  const [c] = await sql`SELECT * FROM comm_contacts WHERE id = ${contactId}`;
  if (!c) throw new Error("Conversation not found.");
  if (reject) {
    await sql`UPDATE comm_contacts SET match_status = 'rejected', match_candidates = '[]'::jsonb, updated_at = now() WHERE id = ${contactId}`;
    await audit(ctx, "reject_match", contactId);
    return;
  }
  let key = canonicalPhone(customerPhone);
  if (ticketId) {
    const [t] = await sql`SELECT id, phone FROM tickets WHERE id = ${ticketId} AND deleted_at IS NULL`;
    if (!t) throw new Error("Repair not found.");
    await sql`INSERT INTO comm_ticket_links (contact_id, ticket_id, linked_by) VALUES (${contactId}, ${t.id}, ${ctx.deviceId || ""}) ON CONFLICT DO NOTHING`;
    if (!key) key = canonicalPhone(t.phone);
  }
  if (key) {
    await sql`UPDATE comm_contacts SET customer_key = ${key}, match_status = 'manual', match_reason = 'Linked by a person', match_candidates = '[]'::jsonb, updated_at = now() WHERE id = ${contactId}`;
  }
  await audit(ctx, "link", contactId, { customerKey: key, ticketId });
}

export async function unlinkTicket(contactId, ticketId, ctx = {}) {
  await sql`DELETE FROM comm_ticket_links WHERE contact_id = ${contactId} AND ticket_id = ${ticketId}`;
  await audit(ctx, "unlink", contactId, { ticketId });
}

// ---- Reading --------------------------------------------------------------------
export async function getContact(id) {
  const rows = await sql`SELECT * FROM comm_contacts WHERE id = ${id}`;
  return rows[0] || null;
}

/** Repairs for a customer key (their phone) plus repairs linked by hand. */
export async function ticketsForContact(contact) {
  const key = contact?.customer_key || "";
  const last7 = key.slice(-7);
  const rows = await sql`
    SELECT id, customer_name, phone, device, issues, status, repair_cost, amount_paid, created_at, picked_up_at, updated_at
    FROM tickets t
    WHERE deleted_at IS NULL AND (
      (${last7} <> '' AND right(regexp_replace(phone, '\\D', '', 'g'), 7) = ${last7})
      OR id IN (SELECT ticket_id FROM comm_ticket_links WHERE contact_id = ${contact?.id || ""})
    )
    ORDER BY created_at DESC LIMIT 50
  `;
  const linked = new Set((await sql`SELECT ticket_id FROM comm_ticket_links WHERE contact_id = ${contact?.id || ""}`).map((r) => r.ticket_id));
  return rows.filter((t) => linked.has(t.id) || (key && canonicalPhone(t.phone) === key));
}

export async function messagesForContacts(contactIds, { limit = 200, before = null } = {}) {
  if (!contactIds.length) return [];
  const rows = await sql`
    SELECT m.*, c.display_name, c.channel AS contact_channel FROM comm_messages m JOIN comm_contacts c ON c.id = m.contact_id
    WHERE m.contact_id = ANY(${contactIds}) AND (${before}::timestamptz IS NULL OR m.sent_at < ${before}::timestamptz)
    ORDER BY m.sent_at DESC, m.id DESC LIMIT ${limit}
  `;
  return rows.reverse();
}

/** Contacts that belong to the same customer (same phone key) as this one. */
export async function siblingContacts(contact) {
  if (!contact?.customer_key) return [contact].filter(Boolean);
  return sql`SELECT * FROM comm_contacts WHERE customer_key = ${contact.customer_key} ORDER BY last_message_at DESC NULLS LAST`;
}

export async function listSavedFollowups() {
  const rows = await sql`
    SELECT c.id, c.channel, c.display_name, c.is_demo, f.note
    FROM ci_saved_followups f JOIN comm_contacts c ON c.id = f.contact_id
    ORDER BY f.created_at DESC, f.contact_id
  `;
  return rows.map((r) => ({ contactId: r.id, channel: r.channel, name: r.display_name, demo: r.is_demo, note: r.note }));
}

export async function addSavedFollowup(contactId) {
  // Choose the same row for linked conversations, even when two devices add at once.
  const [candidate] = await sql`
    WITH candidate AS (
      SELECT c.id
      FROM comm_contacts opened JOIN comm_contacts c ON c.id = opened.id OR (
        opened.customer_key <> '' AND c.customer_key = opened.customer_key AND c.is_demo = opened.is_demo
      )
      LEFT JOIN ci_saved_followups f ON f.contact_id = c.id
      WHERE opened.id = ${contactId}
      ORDER BY (f.contact_id IS NOT NULL) DESC, c.id
      LIMIT 1 FOR KEY SHARE OF c
    ), inserted AS (
      INSERT INTO ci_saved_followups (contact_id) SELECT id FROM candidate
      ON CONFLICT (contact_id) DO NOTHING
    )
    SELECT id FROM candidate
  `;
  return !!candidate;
}

export async function editSavedFollowup(contactId, note) {
  const [row] = await sql`UPDATE ci_saved_followups SET note = ${note} WHERE contact_id = ${contactId} RETURNING contact_id`;
  return !!row;
}

export async function removeSavedFollowup(contactId) {
  await sql`DELETE FROM ci_saved_followups WHERE contact_id = ${contactId}`;
}

/** Contacts by customer, phone, name or repair ID. */
export async function findContacts(query, { limit = 10 } = {}) {
  const q = String(query || "").trim();
  if (!q) return [];
  const key = canonicalPhone(q);
  const like = "%" + q.replace(/[%_\\]/g, "") + "%";
  const viaTicket = await sql`SELECT phone FROM tickets WHERE id = ${q.replace(/^#/, "").toUpperCase()} AND deleted_at IS NULL`;
  const ticketKey = viaTicket.length ? canonicalPhone(viaTicket[0].phone) : "";
  return sql`
    SELECT * FROM comm_contacts
    WHERE (${key} <> '' AND (phone_key = ${key} OR customer_key = ${key}))
       OR (${ticketKey} <> '' AND customer_key = ${ticketKey})
       OR display_name ILIKE ${like} OR username ILIKE ${like}
       OR id IN (SELECT contact_id FROM comm_ticket_links WHERE ticket_id = ${q.replace(/^#/, "").toUpperCase()})
    ORDER BY last_message_at DESC NULLS LAST LIMIT ${limit}
  `;
}

export async function searchMessages(query, { limit = 30, channel = "" } = {}) {
  const words = String(query || "").trim().split(/\s+/).filter((w) => w.length >= 2).slice(0, 5);
  if (!words.length) return [];
  const first = "%" + words[0].replace(/[%_\\]/g, "") + "%";
  const rows = await sql`
    SELECT m.*, c.display_name FROM comm_messages m JOIN comm_contacts c ON c.id = m.contact_id
    WHERE m.body ILIKE ${first} AND (${channel} = '' OR m.channel = ${channel})
    ORDER BY m.sent_at DESC LIMIT 400
  `;
  return rows.filter((r) => words.every((w) => r.body.toLowerCase().includes(w.toLowerCase()))).slice(0, limit);
}

export async function listContacts({ status = "", search = "", limit = 50 } = {}) {
  const like = "%" + String(search || "").replace(/[%_\\]/g, "") + "%";
  return sql`
    SELECT * FROM comm_contacts
    WHERE (${status} = '' OR match_status = ${status})
      AND (${search} = '' OR display_name ILIKE ${like} OR phone_key LIKE ${like})
    ORDER BY last_message_at DESC NULLS LAST LIMIT ${limit}
  `;
}

// ---- Deletion and retention -----------------------------------------------------
/** Deletes everything held about one conversation, including its saved follow-up. */
export async function deleteContactData(contactId, ctx = {}) {
  const [c] = await sql`SELECT id, channel, display_name FROM comm_contacts WHERE id = ${contactId}`;
  if (!c) return false;
  const msgs = await sql`DELETE FROM comm_messages WHERE contact_id = ${contactId} RETURNING id`;
  await sql`DELETE FROM ci_items WHERE contact_id = ${contactId}`;
  await sql`DELETE FROM ci_contact_ai WHERE contact_id = ${contactId}`;
  await sql`DELETE FROM comm_ticket_links WHERE contact_id = ${contactId}`;
  await sql`DELETE FROM comm_contacts WHERE id = ${contactId}`;
  await audit(ctx, "delete_conversation", contactId, { channel: c.channel, messages: msgs.length });
  return true;
}

export async function purgeExpired(settings) {
  const days = settings.retentionDays;
  const msgs = await sql`DELETE FROM comm_messages WHERE sent_at < now() - make_interval(days => ${days}::int) RETURNING id`;
  await sql`DELETE FROM comm_events WHERE (status = 'processed' AND received_at < now() - interval '14 days') OR received_at < now() - interval '60 days'`;
  await sql`DELETE FROM ci_items WHERE status <> 'open' AND updated_at < now() - make_interval(days => ${days}::int)`;
  await sql`DELETE FROM ci_audit WHERE at < now() - interval '730 days'`;
  await sql`
    DELETE FROM comm_contacts c WHERE NOT EXISTS (SELECT 1 FROM comm_messages m WHERE m.contact_id = c.id)
      AND NOT EXISTS (SELECT 1 FROM ci_saved_followups f WHERE f.contact_id = c.id)
      AND c.updated_at < now() - make_interval(days => ${days}::int)
  `;
  return { messagesDeleted: msgs.length };
}

export async function removeDemoData(ctx = {}) {
  const c = await sql`DELETE FROM comm_contacts WHERE is_demo RETURNING id`;
  const ids = c.map((r) => r.id);
  await sql`DELETE FROM comm_messages WHERE is_demo`;
  await sql`DELETE FROM ci_items WHERE is_demo OR contact_id = ANY(${ids})`;
  await sql`DELETE FROM ci_contact_ai WHERE contact_id = ANY(${ids})`;
  await sql`DELETE FROM comm_ticket_links WHERE contact_id = ANY(${ids})`;
  await audit(ctx, "remove_demo", "", { contacts: ids.length });
  return ids.length;
}

/** What the data covers — Sorin repeats this when data may be incomplete. */
export async function dataStatus() {
  const channels = await sql`SELECT id, enabled, verified_at, last_event_at, last_sync_at, last_error FROM comm_channels`;
  const [counts] = await sql`
    SELECT COUNT(*)::int AS messages, COUNT(*) FILTER (WHERE is_demo)::int AS demo, MAX(sent_at) AS latest
    FROM comm_messages
  `;
  const live = channels.filter((c) => c.enabled && c.verified_at);
  const notes = [];
  if (!live.length) notes.push("No Meta channel is connected and verified yet, so conversation data is missing or demo only.");
  if (counts.demo) notes.push(`${counts.demo} message(s) are DEMO data, not real customers.`);
  for (const c of live) {
    if (!c.last_event_at || Date.now() - new Date(c.last_event_at).getTime() > 3 * 86400000) notes.push(`${c.id}: no new messages received for over 3 days — sync may be interrupted.`);
  }
  return {
    channels: channels.map((c) => ({ id: c.id, enabled: c.enabled, verified: !!c.verified_at, lastMessageReceived: c.last_event_at, lastSync: c.last_sync_at, error: c.last_error || undefined })),
    messages: counts.messages, demoMessages: counts.demo, latestMessageAt: counts.latest, notes,
  };
}

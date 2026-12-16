import { sql } from "./db.js";
import { shopToday } from "./cash-counts.js";
import { listAppointments } from "./appointments.js";
import { listLeads } from "./leads.js";
import { listReminders, updateReminder } from "./reminders.js";
import { workInProgress, outstandingBalances } from "./orin/metrics.js";
const dayCount = (n) => `${n} day${Number(n) === 1 ? "" : "s"}`;

const daysBetween = (from, to) => (Date.parse(to) - Date.parse(from)) / 86400000;
const currency = /(?:TT\s*)?\$\s*[\d,.]+/gi;
// The Agenda page uses one shared agenda for the whole shop: its suggestions and
// reminder list cover everyone's repairs and reminders. (A named person still works
// and narrows them to that person's.)
export const SHOP_AGENDA = "shop";
const forPerson = (person, who) => person === SHOP_AGENDA || who === person;
function scope({ person, day }) {
  if (!person?.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Choose a person and date");
}
function present(item, canSeeMoney) {
  if (canSeeMoney) return item;
  const { amount, score, ...rest } = item;
  // A to-do someone typed (or asked Sorin to add) keeps its own wording, figures included;
  // only rows built from repairs, leads and reminders carry prices to hide.
  if (item.kind === "custom") return rest;
  for (const key of ["title", "reason", "note"])
    if (rest[key]) rest[key] = rest[key].replace(currency, "").trim();
  return rest;
}
async function candidates(p) {
  scope(p);
  const { person, day } = p;
  const [work, balances, reminders, appointments, leads] = await Promise.all([
    workInProgress({ includeMoney: true, detailLimit: Infinity, asOfDay: day }),
    outstandingBalances({ detailLimit: Infinity, includeTechnician: true }),
    listReminders(),
    listAppointments(),
    listLeads(),
  ]);
  const suggestions = [],
    panel = [];
  function repair(r, reason, amount, score) {
    if (forPerson(person, r.technician))
      suggestions.push({
        kind: "repair",
        refId: r.id,
        title: [r.customer, r.device].filter(Boolean).join(" — ") || r.id,
        reason,
        amount,
        score,
      });
  }
  for (const r of work.readyNotCollected) {
    const balance = Math.round((r.price - r.paid) * 100) / 100;
    if (balance > 0) repair(r, "To collect", balance, 100 + balance / 10);
  }
  for (const r of balances.collectedButOwing.largest)
    repair(r, "Collected · balance owed", r.owed, 90 + r.owed / 10);
  for (const r of work.overdue) {
    const days = daysBetween(r.dueDate, day);
    repair(r, dayCount(days) + " overdue", null, 60 + Math.min(40, 5 * days));
  }
  for (const r of work.waitingOnParts) {
    const days = (r.daysWaitingOnParts ?? r.daysOpen) + daysBetween(shopToday(), day);
    if (days > 5) repair(r, "Waiting on parts · " + dayCount(days), null, 40 + days);
  }
  for (const l of leads)
    if (!["Won", "Lost"].includes(l.status) && l.quotedAmount && l.followUpDate && l.followUpDate <= day)
      suggestions.push({
        kind: "lead",
        refId: l.id,
        title: l.customerName,
        reason: "Quote follow-up due",
        amount: Number(l.quotedAmount),
        score: 70 + Number(l.quotedAmount) / 20 + Number(l.followUpDate === day),
      });
  for (const a of appointments)
    if (a.status === "scheduled" && a.date === day)
      suggestions.push({
        kind: "appointment",
        refId: a.id,
        title: a.client,
        reason: a.time + " appointment",
        score: 80,
      });
  for (const r of reminders)
    if (!r.done) {
      const due = shopToday(new Date(r.dueAt)),
        late = daysBetween(due, day);
      const item = {
        kind: "reminder",
        refId: r.id,
        title: r.title,
        amount: r.amount,
        reason: late > 0 ? dayCount(late) + " overdue" : late === 0 ? "Due today" : "Due " + due,
        score:
          late < 0
            ? 10
            : 50 + (r.priority === "urgent" ? 20 : 0) + Math.min(30, 2 * late) + Number(late === 0),
      };
      if (forPerson(person, r.assignee)) suggestions.push(item);
      if (forPerson(person, r.assignee) || p.everyone) panel.push(item);
    }
  suggestions.sort(
    (a, b) => b.score - a.score || a.reason.localeCompare(b.reason) || a.refId.localeCompare(b.refId),
  );
  const seen = new Set();
  return {
    reminders: panel,
    suggestions: suggestions.filter((i) => {
      const key = i.kind + ":" + i.refId;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}
export async function agendaSuggestions(p) {
  const lists = await candidates(p);
  for (const key of Object.keys(lists)) lists[key] = lists[key].map((i) => present(i, p.canSeeMoney));
  return lists;
}
export async function agendaFor(p) {
  scope(p);
  const rows =
    await sql`SELECT a.id::text, a.kind, a.ref_id AS "refId", a.title, a.note, a.done, a.reason, a.amount,
    CASE a.kind WHEN 'reminder' THEN NOT EXISTS (SELECT FROM reminders r WHERE r.id=a.ref_id AND r.deleted_at IS NULL AND (NOT r.done OR a.done))
    WHEN 'lead' THEN NOT EXISTS (SELECT FROM leads l WHERE l.id=a.ref_id AND l.deleted_at IS NULL AND l.status NOT IN ('Won','Lost'))
    WHEN 'appointment' THEN NOT EXISTS (SELECT FROM appointments b WHERE b.id=a.ref_id AND b.deleted_at IS NULL AND b.status='scheduled')
    WHEN 'repair' THEN NOT EXISTS (SELECT FROM tickets t WHERE t.id=a.ref_id AND t.deleted_at IS NULL AND t.status NOT IN ('Cancelled','No Fix') AND
      (CASE WHEN a.reason='Collected · balance owed' THEN t.repair_cost > COALESCE(t.amount_paid,0)
            WHEN a.reason='To collect' THEN t.status IN ('Repaired','Checked Out - Waiting on Client','No Fix - Client to Collect') AND t.repair_cost > COALESCE(t.amount_paid,0) ELSE t.status NOT IN ('Picked Up','No Fix - Client Collected') END))
    ELSE FALSE END AS stale FROM agenda_items a WHERE person=${p.person} AND day=${p.day} ORDER BY position,a.id`;
  return rows.map((r) => present(r, p.canSeeMoney));
}
function insert(p, item, copiedFrom = null) {
  return sql`INSERT INTO agenda_items(person,day,kind,ref_id,title,note,position,reason,amount,score,copied_from)
    SELECT ${p.person},${p.day},${item.kind},${item.refId ?? null},${item.title},${item.note || ""},COALESCE(MAX(position),0)+1,
      ${item.reason || ""},${item.amount ?? null},${item.score ?? null},${copiedFrom} FROM agenda_items WHERE person=${p.person} AND day=${p.day}
    ON CONFLICT DO NOTHING RETURNING id`;
}
function customTaskTitle(title) {
  // The list supplies its own numbers.
  const cleaned = String(title || "").replace(/^\s*\d{1,3}[.)]\s+/, "").trim();
  if (!cleaned) throw new Error("Item title required");
  return cleaned;
}

export async function addAgendaTasks(p) {
  scope(p);
  const tasks = p.tasks.map(task => ({ title: customTaskTitle(task.title), note: task.note || "" }));
  const rows = await sql`
    WITH last_task AS (
      SELECT COALESCE(MAX(position), 0) AS position FROM agenda_items WHERE person=${p.person} AND day=${p.day}
    )
    INSERT INTO agenda_items(person, day, kind, title, note, position)
    SELECT ${p.person}, ${p.day}, 'custom', task.value->>'title', task.value->>'note', last_task.position + task.ordinality
    FROM jsonb_array_elements(${JSON.stringify(tasks)}::jsonb) WITH ORDINALITY AS task
    CROSS JOIN last_task
    RETURNING id::text, title, position`;
  return rows.sort((a, b) => a.position - b.position);
}

export async function addAgendaItem(p) {
  scope(p);
  let item;
  if (p.kind === "custom") {
    item = { kind: "custom", title: customTaskTitle(p.title), note: p.note };
  } else {
    const lists = await candidates({ ...p, everyone: true });
    item = [...lists.suggestions, ...lists.reminders].find((i) => i.kind === p.kind && i.refId === p.refId);
    if (!item) throw new Error("No longer open");
  }
  const [row] = await insert(p, item);
  if (!row) throw new Error("Already added");
  // Enter on a to-do adds the next one right below it (like Notion), not at the end.
  if (p.after != null && p.after !== "") {
    const [anchor] = await sql`SELECT position FROM agenda_items WHERE id=${String(p.after)} AND person=${p.person} AND day=${p.day}`;
    if (anchor) {
      await sql.transaction([
        sql`UPDATE agenda_items SET position=position+1 WHERE person=${p.person} AND day=${p.day} AND position>${anchor.position} AND id<>${row.id}`,
        sql`UPDATE agenda_items SET position=${anchor.position + 1} WHERE id=${row.id}`,
      ]);
    }
  }
  return { id: String(row.id), title: item.title };
}
export async function updateAgendaItem(p) {
  scope(p);
  const [item] =
    await sql`SELECT * FROM agenda_items WHERE id=${p.id} AND person=${p.person} AND day=${p.day}`;
  if (!item) throw new Error("Agenda item missing");
  if (p.title != null && !p.title.trim()) throw new Error("Item title required");
  if (typeof p.done === "boolean" && item.kind === "reminder")
    await updateReminder({ id: item.ref_id, done: p.done });
  await sql`UPDATE agenda_items SET done=COALESCE(${p.done ?? null},done), done_at=CASE WHEN ${p.done ?? null}::boolean IS NULL THEN done_at WHEN ${p.done ?? false} THEN COALESCE(done_at,now()) ELSE NULL END,
    title=COALESCE(${p.title ?? null},title), note=COALESCE(${p.note ?? null},note),updated_at=now() WHERE id=${item.id}`;
}
export async function removeAgendaItem(p) {
  const rows = await sql`DELETE FROM agenda_items WHERE person=${p.person} AND day=${p.day} AND id=${p.id} RETURNING id`;
  return rows.length > 0;
}
export async function reorderAgenda(p) {
  scope(p);
  if (!Array.isArray(p.ids) || new Set(p.ids.map(String)).size !== p.ids.length)
    throw new Error("Invalid order");
  const rows =
    await sql`WITH ordering AS (SELECT value::bigint AS id, ordinality AS pos FROM jsonb_array_elements_text(${JSON.stringify(p.ids)}::jsonb) WITH ORDINALITY),
    current_items AS (SELECT id FROM agenda_items WHERE person=${p.person} AND day=${p.day})
    UPDATE agenda_items a SET position=o.pos,updated_at=now() FROM ordering o JOIN current_items c USING(id)
    WHERE a.id=o.id AND (SELECT count(*) FROM current_items)=${p.ids.length} AND (SELECT count(*) FROM ordering JOIN current_items USING(id))=${p.ids.length} RETURNING a.id`;
  if (rows.length !== p.ids.length) throw new Error("Agenda changed. Refresh and retry.");
}
export async function fillAgendaFromSuggestions(p) {
  const { suggestions } = await candidates(p);
  const selected = suggestions.slice(0, p.limit ?? 8);
  if (!selected.length) return 0;
  const results = await sql.transaction(selected.map((item) => insert(p, item)));
  return results.flat().length;
}
export async function moveUnfinished(p) {
  const today = shopToday();
  if (p.day >= today) throw new Error("Choose a past day");
  const open = (await agendaFor({ ...p, canSeeMoney: true })).filter((item) => !item.done && !item.stale);
  if (!open.length) return 0;
  const results = await sql.transaction(open.map((item) => insert({ ...p, day: today }, item, item.id)));
  return results.flat().length;
}

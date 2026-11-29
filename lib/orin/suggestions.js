// Sorin's opening suggestions, from what's actually happening in the shop.
// Plain database counts — no AI call, so they're free and instant, and they
// can't suggest something that isn't in the records. Each one is a question
// Sorin can act on ("…remind them?", "…which ones?").
//
// Staff (employee) get the day's work: pickups, overdue repairs, parts to
// order, today's bookings, reminders, follow-ups, customers waiting on a reply.
// The owner gets money and decisions: what's owed, money waiting in
// collections, supplier costs not recorded, quotes going quiet, late parts.
// Each respects the device's hidden sections and Customer Intelligence access.
import { sql } from "../db.js";
import { BUSINESS_TIMEZONE } from "./config.js";
import { ACTIVE_STATUSES, READY_STATUSES } from "./metrics.js";

const TZ = BUSINESS_TIMEZONE;
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
// Customer Intelligence tables may not exist on an older database: no rows then.
const safe = async (query) => { try { return await query; } catch (_) { return []; } };
const money = (n) => "TT$" + Math.round(Number(n) || 0).toLocaleString("en-US");

/** Up to `limit` suggestions: [{ text, question, key }] — most pressing first. */
export async function liveSuggestions(ctx, { limit = 4 } = {}) {
  const hidden = ctx.hidden || [];
  const owner = ctx.role === "owner";
  const out = [];
  const add = (key, n, text, question) => { if (n > 0) out.push({ key, text, question }); };

  const [t] = await sql`
    SELECT
      COUNT(*) FILTER (WHERE status = ANY(${READY_STATUSES}) AND updated_at < now() - interval '7 days') AS ready_week,
      COUNT(*) FILTER (WHERE status = ANY(${READY_STATUSES})) AS ready_all,
      COALESCE(SUM(GREATEST(COALESCE(repair_cost, 0) - COALESCE(amount_paid, 0), 0)) FILTER (WHERE status = ANY(${READY_STATUSES})), 0) AS ready_owed,
      COUNT(*) FILTER (WHERE status = ANY(${ACTIVE_STATUSES}) AND repair_due_date IS NOT NULL
        AND repair_due_date < (now() AT TIME ZONE ${TZ})::date) AS overdue,
      COUNT(*) FILTER (WHERE status = 'Part to be Ordered' OR (status = 'Waiting for Parts' AND NOT parts_ordered)) AS to_order,
      COUNT(*) FILTER (WHERE status = 'Picked Up' AND COALESCE(repair_cost, 0) - COALESCE(refunded_total, 0) > COALESCE(amount_paid, 0) + 0.005) AS owing,
      COALESCE(SUM(GREATEST(COALESCE(repair_cost, 0) - COALESCE(refunded_total, 0) - COALESCE(amount_paid, 0), 0))
        FILTER (WHERE status = 'Picked Up'), 0) AS owing_total,
      COUNT(*) FILTER (WHERE status = 'Picked Up' AND parts_check = '' AND COALESCE(inventory_item_key, '') = ''
        AND picked_up_at > now() - interval '60 days'
        AND NOT EXISTS (SELECT 1 FROM expenses x WHERE x.ticket_id = tickets.id AND x.deleted_at IS NULL)) AS no_cost
    FROM tickets WHERE deleted_at IS NULL
  `;
  const n = (k) => Number(t?.[k]) || 0;

  if (owner) {
    if (!hidden.includes("invoiceFigures")) {
      add("owing", n("owing"), `${plural(n("owing"), "collected repair")} still ${n("owing") === 1 ? "owes" : "owe"} ${money(t.owing_total)} — who should we chase?`,
        "Which picked-up repairs still owe us money, and how much each? Who should we chase first?");
      add("readyMoney", n("ready_all") && Number(t.ready_owed) > 0 ? n("ready_all") : 0,
        `${money(t.ready_owed)} is waiting in ${plural(n("ready_all"), "repair")} ready for pickup — remind them?`,
        "Which repairs are ready for pickup with money still to collect? Draft a reminder for each customer.");
    }
    if (!hidden.includes("accounting") && n("no_cost") === 1) {
      const [r] = await sql`
        SELECT id, device FROM tickets WHERE deleted_at IS NULL AND status = 'Picked Up' AND parts_check = ''
          AND COALESCE(inventory_item_key, '') = '' AND picked_up_at > now() - interval '60 days'
          AND NOT EXISTS (SELECT 1 FROM expenses x WHERE x.ticket_id = tickets.id AND x.deleted_at IS NULL) LIMIT 1`;
      if (r) add("noCost", 1, `Repair #${r.id}${r.device ? ` (${r.device})` : ""} has no supplier cost recorded — add it?`,
        `Repair #${r.id} has no supplier cost recorded. What did we spend on it? Help me record it.`);
    } else if (!hidden.includes("accounting")) {
      add("noCost", n("no_cost"), `${plural(n("no_cost"), "collected repair")} ${n("no_cost") === 1 ? "has" : "have"} no supplier cost — profit is unknown`,
        "Which picked-up repairs from the last 60 days have no supplier cost or linked expense, so their profit is unknown?");
    }
  } else if (n("ready_week") === 1) {
    const [r] = await sql`SELECT id, customer_name, device FROM tickets WHERE deleted_at IS NULL AND status = ANY(${READY_STATUSES}) AND updated_at < now() - interval '7 days' LIMIT 1`;
    if (r) add("readyWeek", 1, `${r.customer_name || "A customer"}'s ${r.device || "repair"} has been ready over a week — remind them?`,
      `Repair #${r.id} has been ready for pickup for over a week. Draft a short reminder for ${r.customer_name || "the customer"}.`);
  } else {
    add("readyWeek", n("ready_week"), `${plural(n("ready_week"), "repair")} ready for pickup over a week — remind the customers?`,
      "Which repairs have been ready for pickup for over a week? Draft a short reminder for each customer.");
  }
  add("overdue", n("overdue"), `${plural(n("overdue"), "repair")} past ${n("overdue") === 1 ? "its" : "their"} due date — what's holding ${n("overdue") === 1 ? "it" : "them"} up?`,
    "Which repairs are past their due date, and what's holding each one up?");
  add("toOrder", n("to_order"), `${plural(n("to_order"), "repair")} waiting on parts not ordered yet`,
    "Which repairs are waiting on parts that haven't been ordered yet?");

  // Today's bookings and reminders (everyone).
  const [day] = await sql`
    SELECT
      (SELECT COUNT(*) FROM appointments WHERE deleted_at IS NULL AND status = 'scheduled'
        AND date = (now() AT TIME ZONE ${TZ})::date) AS appts,
      (SELECT COUNT(*) FROM reminders WHERE deleted_at IS NULL AND NOT done AND due_at IS NOT NULL AND due_at < now()) AS overdue_reminders,
      (SELECT COUNT(*) FROM leads WHERE deleted_at IS NULL AND status NOT IN ('Won', 'Lost')
        AND follow_up_date IS NOT NULL AND follow_up_date <= (now() AT TIME ZONE ${TZ})::date) AS lead_followups
  `;
  const d = (k) => Number(day?.[k]) || 0;
  if (!owner) add("appts", d("appts"), `${plural(d("appts"), "appointment")} booked today — who's coming in?`, "Who's booked in today, and for what?");
  add("reminders", d("overdue_reminders"), `${plural(d("overdue_reminders"), "reminder")} overdue`, "Which reminders are overdue? Should any be done or moved?");
  add("leads", d("lead_followups"), `${plural(d("lead_followups"), "lead")} due a follow-up`, "Which leads are due a follow-up today? Suggest what to say to each.");

  // Parts orders running late (owner, Parts orders visible).
  if (owner && !hidden.includes("partsOrders")) {
    const [p] = await sql`SELECT COUNT(*) AS late FROM parts_orders WHERE deleted_at IS NULL AND status IN ('ordered', 'backordered') AND ordered_at < now() - interval '10 days'`;
    const late = Number(p?.late) || 0;
    add("lateParts", late, `${plural(late, "parts order")} over 10 days with no delivery — which repairs are waiting?`,
      "Which parts orders have been waiting more than 10 days, and which repairs are held up by them?");
  }

  // Customer conversations (where this session may see Customer Intelligence).
  if (ctx.ciAllowed) {
    const [c] = await safe(sql`
      SELECT
        COUNT(*) FILTER (WHERE kind = 'followup' AND type = 'unanswered') AS unanswered,
        COUNT(*) FILTER (WHERE kind = 'opportunity' AND quoted_amount IS NOT NULL) AS quotes,
        COALESCE(SUM(quoted_amount) FILTER (WHERE kind = 'opportunity'), 0) AS quoted
      FROM ci_items WHERE status = 'open' AND NOT is_demo
    `);
    const unanswered = Number(c?.unanswered) || 0;
    const quotes = Number(c?.quotes) || 0;
    add("unanswered", unanswered, `${plural(unanswered, "customer")} waiting on a reply — suggest replies?`,
      "Which customers are waiting on a reply from us? Suggest a reply for each.");
    if (owner && !hidden.includes("invoiceFigures") && quotes === 1) {
      const [q] = await safe(sql`
        SELECT i.quoted_amount, c.display_name FROM ci_items i LEFT JOIN comm_contacts c ON c.id = i.contact_id
        WHERE i.status = 'open' AND NOT i.is_demo AND i.kind = 'opportunity' AND i.quoted_amount IS NOT NULL LIMIT 1`);
      if (q) add("quotes", 1, `${q.display_name || "A customer"} went quiet after a ${money(q.quoted_amount)} quote — suggest a follow-up?`,
        `${q.display_name || "A customer"} went quiet after a ${money(q.quoted_amount)} quote. Look at the conversation and suggest a follow-up message.`);
    } else if (owner && !hidden.includes("invoiceFigures")) {
      add("quotes", quotes, `${plural(quotes, "quote")} gone quiet (${money(c?.quoted)}) — worth chasing?`,
        "Which quotes went quiet, and which are most worth chasing? Suggest a follow-up message for the best ones.");
    }
  }
  return out.slice(0, limit);
}

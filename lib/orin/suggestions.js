// Sorin's opening suggestions, from what's actually happening in the shop.
// Plain database counts — no AI call, so they're free and instant, and they
// can't suggest something that isn't in the records. Each is a question Sorin
// can act on ("…chase it?", "…which ones?").
//
// They follow how the shop actually works day to day: chasing the board
// technicians (Ainsley, Tyrone) for updates on repairs they hold, updating
// customers, confirming parts with suppliers, checking messages on every
// platform, and logging chat contacts as leads. The owner also gets money and
// decisions (balances owed, missing supplier costs, quotes gone quiet), but
// never for staff. Each respects the device's hidden sections and Customer
// Intelligence access.
import { sql } from "../db.js";
import { BUSINESS_TIMEZONE } from "./config.js";
import { READY_STATUSES } from "./metrics.js";
import { supplierOrders } from "./supplier-orders.js";

const TZ = BUSINESS_TIMEZONE;
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const money = (n) => "TT$" + Math.round(Number(n) || 0).toLocaleString("en-US");
// Customer Intelligence tables may not exist on an older database: no rows then.
const safe = async (query) => { try { return await query; } catch (e) { console.warn("suggestion query failed:", e.message); return []; } };
const DAY = 86400000;
const daysSince = (when) => Math.max(0, Math.floor((Date.now() - new Date(when).getTime()) / DAY));

// Statuses where a repair is out with a board technician.
const BOARD_STATUSES = ["To Be Dropped by Ainsley", "Being Repaired by Ainsley", "To Be Dropped by Tyrone", "Being Repaired by Tyrone"];
const techOf = (status) => (String(status).match(/by (\w+)$/i) || [])[1] || "a board tech";

/** Up to `limit` suggestions: [{ text, question, key }] — most pressing first. */
export async function liveSuggestions(ctx, { limit = 4 } = {}) {
  const hidden = ctx.hidden || [];
  const owner = ctx.role === "owner";
  const work = [];
  const moneyItems = [];
  const add = (list, key, n, text, question) => { if (n > 0) list.push({ key, text, question }); };

  // 1. Repairs with the board technicians and no update for 2+ days.
  const out = await sql`
    SELECT id, customer_name, device, status, updated_at FROM tickets
    WHERE deleted_at IS NULL AND status = ANY(${BOARD_STATUSES}) AND updated_at < now() - interval '2 days'
    ORDER BY updated_at`;
  if (out.length === 1) {
    const r = out[0];
    add(work, "boardTech", 1, `${r.customer_name ? r.customer_name + "'s " : ""}${r.device || "repair"} has been with ${techOf(r.status)} ${daysSince(r.updated_at)} days with no update — chase it?`,
      `Repair #${r.id} has been with ${techOf(r.status)} for ${daysSince(r.updated_at)} days with no update. Draft a message asking ${techOf(r.status)} for a status update.`);
  } else if (out.length > 1) {
    const by = {};
    for (const r of out) by[techOf(r.status)] = (by[techOf(r.status)] || 0) + 1;
    add(work, "boardTech", out.length, `${plural(out.length, "repair")} with the board techs and no update in 2+ days (${Object.entries(by).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t, n]) => `${t} ${n}`).join(", ")}) — chase them?`,
      "Which repairs are with the board technicians (Ainsley, Tyrone) with no update for 2 or more days? For each give the repair, the customer, who has it and how long, then draft a message to each tech asking for an update.");
  }

  // 2. Customers waiting on a reply, and chat contacts that aren't logged anywhere (Customer Intelligence).
  if (ctx.ciAllowed) {
    const [c] = await safe(sql`
      SELECT COUNT(*) FILTER (WHERE kind = 'followup' AND type = 'unanswered') AS unanswered,
        COUNT(*) FILTER (WHERE kind = 'opportunity' AND quoted_amount IS NOT NULL) AS quotes,
        COALESCE(SUM(quoted_amount) FILTER (WHERE kind = 'opportunity'), 0) AS quoted
      FROM ci_items WHERE status = 'open' AND NOT is_demo`);
    const unanswered = Number(c?.unanswered) || 0;
    add(work, "unanswered", unanswered, `${plural(unanswered, "customer")} waiting on a reply on Messenger, WhatsApp or Instagram — check the messages?`,
      "Which customers are waiting on a reply from us across Messenger, WhatsApp and Instagram? Suggest a reply for each.");
    const unlogged = await safe(sql`
      SELECT c.display_name, c.channel FROM comm_contacts c
      WHERE NOT c.is_demo AND c.last_inbound_at > now() - interval '14 days'
        AND NOT EXISTS (SELECT 1 FROM comm_ticket_links l WHERE l.contact_id = c.id)
        AND NOT (c.customer_key <> '' AND EXISTS (SELECT 1 FROM tickets t WHERE t.deleted_at IS NULL
              AND right(regexp_replace(t.phone, '\\D', '', 'g'), 7) = right(c.customer_key, 7)))
        AND NOT EXISTS (SELECT 1 FROM leads ld WHERE ld.deleted_at IS NULL AND (
              (c.display_name <> '' AND lower(ld.customer_name) = lower(c.display_name))
              OR (c.phone_key <> '' AND right(regexp_replace(ld.phone, '\\D', '', 'g'), 7) = right(c.phone_key, 7))))
      ORDER BY c.last_inbound_at DESC LIMIT 30`);
    if (unlogged.length === 1) {
      const u = unlogged[0];
      add(work, "unlogged", 1, `${u.display_name || "A new contact"} messaged on ${u.channel === "messenger" ? "Messenger" : u.channel === "instagram" ? "Instagram" : "WhatsApp"} and isn't logged as a lead — add them?`,
        `Look at ${u.display_name || "the newest unlogged contact"}'s recent conversation. Is it a genuine enquiry that should be logged as a lead? If so, create the lead.`);
    } else {
      add(work, "unlogged", unlogged.length, `${plural(unlogged.length, "recent chat contact")} aren't logged as a lead or repair — which should be?`,
        "Which Messenger, WhatsApp or Instagram contacts from the last two weeks aren't linked to a repair or a lead? For each, say whether it looks like a genuine enquiry and should be logged as a lead.");
    }
    if (owner && !hidden.includes("invoiceFigures")) {
      const quotes = Number(c?.quotes) || 0;
      if (quotes === 1) {
        const [q] = await safe(sql`
          SELECT i.quoted_amount, c.display_name FROM ci_items i LEFT JOIN comm_contacts c ON c.id = i.contact_id
          WHERE i.status = 'open' AND NOT i.is_demo AND i.kind = 'opportunity' AND i.quoted_amount IS NOT NULL LIMIT 1`);
        if (q) add(moneyItems, "quotes", 1, `${q.display_name || "A customer"} went quiet after a ${money(q.quoted_amount)} quote — suggest a follow-up?`,
          `${q.display_name || "A customer"} went quiet after a ${money(q.quoted_amount)} quote. Look at the conversation and suggest a follow-up message.`);
      } else {
        add(moneyItems, "quotes", quotes, `${plural(quotes, "quote")} gone quiet (${money(c?.quoted)}) — worth chasing?`,
          "Which quotes went quiet, and which are most worth chasing? Suggest a follow-up message for the best ones.");
      }
    }
  }

  // 3. Parts: repairs waiting on a supplier for 5+ days — confirm with the supplier.
  const waiting = await sql`
    SELECT id, customer_name, device, status, waiting_for_parts_since FROM tickets
    WHERE deleted_at IS NULL AND status IN ('Part Ordered', 'Waiting for Parts') AND waiting_for_parts_since < now() - interval '5 days'
    ORDER BY waiting_for_parts_since`;
  if (waiting.length === 1) {
    const r = waiting[0];
    add(work, "supplier", 1, `${r.customer_name ? r.customer_name + "'s " : ""}${r.device || "repair"} has waited ${daysSince(r.waiting_for_parts_since)} days for parts — confirm with the supplier?`,
      `Repair #${r.id} has been waiting on parts for ${daysSince(r.waiting_for_parts_since)} days. What part is it, who is the supplier, and draft a message to confirm the stock and delivery.`);
  } else {
    add(work, "supplier", waiting.length, `${plural(waiting.length, "repair")} waiting on parts 5+ days — confirm with the supplier?`,
      "Which repairs have been waiting on parts for 5 or more days? For each say what part and the supplier, and draft a message to confirm stock and delivery.");
  }

  // 4. Customers to update: repairs ready for pickup for 3+ days.
  const ready = await sql`
    SELECT id, customer_name, device FROM tickets WHERE deleted_at IS NULL AND status = ANY(${READY_STATUSES})
      AND updated_at < now() - interval '3 days' ORDER BY updated_at`;
  if (ready.length === 1) {
    const r = ready[0];
    add(work, "readyWeek", 1, `${r.customer_name || "A customer"}'s ${r.device || "repair"} has been ready 3+ days — remind them?`,
      `Repair #${r.id} has been ready for pickup for over 3 days. Draft a short reminder for ${r.customer_name || "the customer"}.`);
  } else {
    add(work, "readyWeek", ready.length, `${plural(ready.length, "customer")} to update — repairs ready 3+ days, not collected`,
      "Which repairs have been ready for pickup for over 3 days? Draft a short reminder for each customer.");
  }

  // 5. Today's bookings and overdue reminders.
  const [day] = await sql`
    SELECT
      (SELECT COUNT(*) FROM appointments WHERE deleted_at IS NULL AND status = 'scheduled' AND date = (now() AT TIME ZONE ${TZ})::date) AS appts,
      (SELECT COUNT(*) FROM reminders WHERE deleted_at IS NULL AND NOT done AND due_at IS NOT NULL AND due_at < now()) AS overdue_reminders`;
  const d = (k) => Number(day?.[k]) || 0;
  add(work, "appts", d("appts"), `${plural(d("appts"), "appointment")} booked today — who's coming in?`, "Who's booked in today, and for what?");
  add(work, "reminders", d("overdue_reminders"), `${plural(d("overdue_reminders"), "reminder")} overdue`, "Which reminders are overdue? Should any be done or moved?");

  // Owner only: money and decisions (never shown to staff).
  if (owner) {
    const [t] = await sql`
      SELECT
        COUNT(*) FILTER (WHERE status = 'Picked Up' AND COALESCE(repair_cost, 0) - COALESCE(refunded_total, 0) > COALESCE(amount_paid, 0) + 0.005) AS owing,
        COALESCE(SUM(GREATEST(COALESCE(repair_cost, 0) - COALESCE(refunded_total, 0) - COALESCE(amount_paid, 0), 0)) FILTER (WHERE status = 'Picked Up'), 0) AS owing_total,
        COUNT(*) FILTER (WHERE status = 'Picked Up' AND parts_check = '' AND COALESCE(inventory_item_key, '') = ''
          AND picked_up_at > now() - interval '60 days'
          AND NOT EXISTS (SELECT 1 FROM expenses x WHERE x.ticket_id = tickets.id AND x.deleted_at IS NULL)) AS no_cost
      FROM tickets WHERE deleted_at IS NULL`;
    const n = (k) => Number(t?.[k]) || 0;
    if (!hidden.includes("invoiceFigures")) {
      add(moneyItems, "owing", n("owing"), `${plural(n("owing"), "collected repair")} still ${n("owing") === 1 ? "owes" : "owe"} ${money(t.owing_total)} — who should we chase?`,
        "Which picked-up repairs still owe us money, and how much each? Who should we chase first?");
    }
    if (!hidden.includes("accounting")) {
      if (n("no_cost") === 1) {
        const [r] = await sql`
          SELECT id, device FROM tickets WHERE deleted_at IS NULL AND status = 'Picked Up' AND parts_check = ''
            AND COALESCE(inventory_item_key, '') = '' AND picked_up_at > now() - interval '60 days'
            AND NOT EXISTS (SELECT 1 FROM expenses x WHERE x.ticket_id = tickets.id AND x.deleted_at IS NULL) LIMIT 1`;
        if (r) add(moneyItems, "noCost", 1, `Repair #${r.id}${r.device ? ` (${r.device})` : ""} has no supplier cost recorded — add it?`,
          `Repair #${r.id} has no supplier cost recorded. What did we spend on it? Help me record it.`);
      } else {
        add(moneyItems, "noCost", n("no_cost"), `${plural(n("no_cost"), "collected repair")} have no supplier cost — profit is unknown`,
          "Which picked-up repairs from the last 60 days have no supplier cost or linked expense, so their profit is unknown?");
      }
    }
  }

  // The day's work first; for the owner, room is kept for the money items.
  // Supplier orders (read from the linked Gmail) that aren't in the expenses yet — owner only.
  if (owner && !hidden.includes("accounting")) {
    try {
      const { orders } = await supplierOrders();
      if (orders.length === 1) {
        const o = orders[0];
        const usd = o.currency === "USD" ? ` (US$${o.total.toFixed(2)} × ${o.rate})` : "";
        add(moneyItems, "supplierOrder", 1, `${o.supplier} order #${o.orderNumber} — TT$${o.amountTtd.toLocaleString("en-US", { minimumFractionDigits: 2 })}${usd} isn't in your expenses — record it?`,
          `Record an expense for the ${o.supplier} order #${o.orderNumber}: amount ${o.amountTtd}, date ${o.orderDate}, category Parts, vendor ${o.supplier}, notes "${o.suggestion.notes}". Prepare the expense for me to confirm.`);
      } else if (orders.length > 1) {
        add(moneyItems, "supplierOrder", orders.length, `${plural(orders.length, "supplier order")} from your email aren't in your expenses — record them?`,
          "Show the supplier orders from my email that aren't recorded as expenses yet, with the TTD amounts, and prepare the expenses for me to confirm.");
      }
    } catch (e) { console.warn("supplier order suggestion failed:", e.message); }
    // Money items show two at most; this one is the most actionable, so it goes first.
    const i = moneyItems.findIndex((m) => m.key === "supplierOrder");
    if (i > 0) moneyItems.unshift(...moneyItems.splice(i, 1));
  }
  return [...work.slice(0, owner ? Math.max(2, limit - 2) : limit), ...moneyItems.slice(0, 2)].slice(0, limit);
}

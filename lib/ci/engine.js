// Customer Intelligence engine: finds what needs a person's attention in
// customer conversations, using plain rules and SQL (no AI, no cost):
//   follow-ups   — unanswered customers, quotes asked for, complaints, refunds
//   commitments  — what the shop promised ("ready Friday", "we'll call you")
//   opportunities— quotes not taken up, "after payday", waiting on a part,
//                  interest that never became a repair
// Each finding has a stable key, so re-running updates instead of repeating,
// links back to the messages it came from, and is checked against the
// customer's actual repairs so nothing is counted twice.
import { sql } from "../db.js";
import { canonicalPhone, findAmounts, findDevice, findRepairType, isAcknowledgement } from "./text.js";
import { getContact, ticketsForContact, getCiSettings } from "./store.js";
import { repairProfitability } from "../orin/metrics.js";

const TZ_OFFSET_MS = -4 * 3600 * 1000; // Port of Spain: UTC−4 all year (no DST)
const DAY = 86400000;
const localDay = (d) => new Date(new Date(d).getTime() + TZ_OFFSET_MS).toISOString().slice(0, 10);
/** End of a local calendar day (23:59 Port of Spain) as a Date. */
const endOfLocalDay = (ymd) => new Date(Date.parse(ymd + "T23:59:00Z") - TZ_OFFSET_MS);
const addDaysYmd = (ymd, n) => { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (ymd) => new Date(ymd + "T12:00:00Z").getUTCDay();

const DONE_STATUSES = new Set(["Repaired", "Checked Out - Waiting on Client", "Picked Up", "No Fix - Client to Collect", "No Fix - Client Collected", "No Fix"]);
const CLOSED_STATUSES = new Set(["Picked Up", "Cancelled", "No Fix - Client Collected", "No Fix"]);
const PART_STATUSES = new Set(["Waiting for Parts", "Part to be Ordered", "Part Ordered"]);
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * A due date stated in `phrase`, relative to the day it was said.
 * Returns { ymd, precision: 'day'|'approx' } or null when no date was given —
 * a deadline is never invented.
 */
export function resolveDue(phrase, saidAt) {
  const p = String(phrase || "").toLowerCase();
  const said = localDay(saidAt);
  if (/\b(today|tonight|this evening|this afternoon|later today|by close|before close)\b/.test(p)) return { ymd: said, precision: "day" };
  if (/\btomorrow\b/.test(p)) return { ymd: addDaysYmd(said, 1), precision: "day" };
  const dm = p.match(/\b(?:on |by |the )?(\d{1,2})(?:st|nd|rd|th)?(?: of)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/) ||
    p.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (dm) {
    const [day, mon] = /^\d/.test(dm[1]) ? [Number(dm[1]), dm[2]] : [Number(dm[2]), dm[1]];
    const year = Number(said.slice(0, 4));
    let ymd = `${year}-${String(MONTHS.indexOf(mon) + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (ymd < said) ymd = `${year + 1}${ymd.slice(4)}`;
    if (!Number.isNaN(Date.parse(ymd))) return { ymd, precision: "day" };
  }
  const nth = p.match(/\b(?:on|by) the (\d{1,2})(?:st|nd|rd|th)\b/);
  if (nth) {
    const day = Number(nth[1]);
    let [y, m] = said.split("-").map(Number);
    if (day < Number(said.slice(8))) { m += 1; if (m > 12) { m = 1; y += 1; } }
    const ymd = `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (!Number.isNaN(Date.parse(ymd))) return { ymd, precision: "day" };
  }
  const wd = p.match(/\b(next\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (wd) {
    const target = DAYS.indexOf(wd[2]);
    let diff = (target - weekday(said) + 7) % 7;
    if (diff === 0) diff = 7;
    return { ymd: addDaysYmd(said, diff), precision: wd[1] ? "approx" : "day" };
  }
  if (/\b(end of (?:the )?week|this weekend|by the weekend)\b/.test(p)) {
    const diff = (6 - weekday(said) + 7) % 7 || 7;
    return { ymd: addDaysYmd(said, diff), precision: "approx" };
  }
  if (/\bnext week\b/.test(p)) return { ymd: addDaysYmd(said, 7), precision: "approx" };
  const inDays = p.match(/\b(?:in|within)\s+(?:(\d)\s*(?:-|to)\s*)?(\d{1,2}|a couple of|two|three|few)\s+(?:business |working )?days?\b/);
  if (inDays) {
    const words = { "a couple of": 2, two: 2, three: 3, few: 3 };
    const n = words[inDays[2]] || Number(inDays[2]);
    if (n) return { ymd: addDaysYmd(said, n), precision: "approx" };
  }
  return null;
}

// ---- Patterns -------------------------------------------------------------------
const P = {
  priceQuestion: /\b(how much|price|cost|quote|quotation|estimate|charge|what would it be|what you charging)\b/i,
  returnLater: /\b(pay ?day|payday|get paid|when i get paid|end of (?:the )?month|next month|(?:i'?ll|i will|will) (?:come|pass|stop|drop) (?:by|in|through)|come back|later in the week|check back|let me think|think about it|save up)\b/i,
  interest: /\b(fix|repair|replace|change|need|want|looking for|do you (?:have|do|fix|sell))\b/i,
  complaint: /\b(not working again|stopped working|still (?:not|doesn'?t|isn'?t|won'?t|waiting)|broke again|same problem|again\b.*\b(?:problem|issue)|complain|disappointed|unhappy|not happy|worse|scam|rip ?off|terrible|useless|second time|third time|nobody (?:was there|answered|responded)|no one (?:was there|answered|responded)|waste of (?:my )?time|ridiculous|unacceptable)\b/i,
  refundWarranty: /\b(refund|money back|warranty|guarantee)\b/i,
  partUnavailable: /\b(out of stock|don'?t have (?:the |that |it )?(?:part|screen|battery|one|it)?\s*(?:in stock|right now|at the moment)?|need to order|have to order|waiting (?:on|for) (?:the )?part|no stock|not in stock|sold out)\b/i,
  ready: /\b(?:will|should|'ll|would|going to)\s+be\s+(?:ready|done|finished|fixed|completed|good to go)\b([^.!?\n]*)/i,
  update: /\b(?:we|i)(?:'ll| will| shall| would| am going to| are going to)\s+(?:call|contact|message|text|update|let you know|get back to you|reach out|send you|check back|follow up)\b([^.!?\n]*)/i,
  partArrival: /\b(?:part|parts|screen|battery|charging port|it)\s+(?:should|will|would|is expected to|is supposed to)\s+(?:arrive|come in|reach|land|be here|be in)\b([^.!?\n]*)/i,
  honour: /\bhonou?r(?:ing)?\s+(?:the|your|that|our)\s+(?:original\s+)?(?:price|quote|quotation|deal)\b/i,
  check: /\b(?:we|i)(?:'ll| will)\s+(?:check|look at|look into|diagnose|test|inspect)\b([^.!?\n]*)/i,
  warrantyDiscount: /\b(\d+[- ]?(?:day|month)s?\s+warranty|covered (?:by|under) (?:the )?warranty|under warranty|free of charge|no charge|discount|\d+\s?% off)\b/i,
};

const firstSentence = (text, idx) => {
  const t = String(text || "");
  const start = Math.max(0, t.lastIndexOf(".", idx) + 1, t.lastIndexOf("\n", idx) + 1);
  const endMatch = t.slice(idx).search(/[.!?\n]/);
  return t.slice(start, endMatch < 0 ? undefined : idx + endMatch + 1).trim().slice(0, 240);
};

let marginCache = { at: 0, data: null };
/** Confirmed gross margin by repair type (only where enough repairs have a known cost). */
async function margins() {
  if (marginCache.data && Date.now() - marginCache.at < 3600000) return marginCache.data;
  const to = localDay(Date.now());
  const from = addDaysYmd(to, -180);
  let data = { overall: null, byType: {} };
  try {
    const r = await repairProfitability({ from, to, groupBy: "issue" });
    data = {
      overall: r.totals?.reliable ? r.totals.grossMarginPercent : null,
      byType: Object.fromEntries((r.groups || []).filter((g) => g.reliable && g.grossMarginPercent != null).map((g) => [String(g.group).toLowerCase(), g.grossMarginPercent])),
    };
  } catch (_) { /* no profitability data: no profit estimates */ }
  marginCache = { at: Date.now(), data };
  return data;
}
function estimateProfit(amount, service, m) {
  if (!amount) return null;
  const key = String(service || "").toLowerCase();
  const typeMargin = Object.entries(m.byType).find(([g]) => key && (g.includes(key) || key.includes(g)))?.[1];
  const pct = typeMargin ?? m.overall;
  return pct == null ? null : Math.round(amount * pct) / 100;
}

// ---- Per-conversation analysis ----------------------------------------------------
/**
 * Re-derives every finding for one conversation from its messages and the
 * customer's repairs, and saves them. Findings that no longer apply are
 * closed automatically (resolved_by 'auto'); a person's decisions
 * (done, dismissed, snoozed, assigned) are never overwritten.
 */
export async function refreshContact(contactId, { settings = null, now = new Date() } = {}) {
  const contact = await getContact(contactId);
  if (!contact) return [];
  const cfg = settings || await getCiSettings();
  const msgs = (await sql`SELECT * FROM comm_messages WHERE contact_id = ${contactId} ORDER BY sent_at ASC, id ASC`)
    .map((x) => ({ ...x, sent_at: new Date(x.sent_at) }));
  if (!msgs.length) return [];
  const tickets = (await ticketsForContact(contact)).map((t) => ({ ...t, created_at: new Date(t.created_at) }));
  const m = await margins();
  const items = analyse({ contact, msgs, tickets, now: new Date(now), cfg, margins: m });
  await saveItems(contactId, items, contact.is_demo);
  return items;
}

/** Pure analysis: messages + repairs → findings. Exported for tests. */
export function analyse({ contact, msgs, tickets, now, cfg, margins: m = { overall: null, byType: {} } }) {
  const items = [];
  const name = contact.display_name || (contact.phone_key ? "+" + contact.phone_key : "Customer");
  const ticketAfter = (when) => tickets.find((t) => new Date(t.created_at).getTime() >= new Date(when).getTime() - DAY);
  const ticketAround = (when) => tickets.filter((t) => new Date(t.created_at).getTime() <= new Date(when).getTime() + DAY)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
  const outboundAfter = (when, within = Infinity) => msgs.find((x) => x.direction === "out" && x.sent_at > when && new Date(x.sent_at) - new Date(when) <= within);
  const inboundAfter = (when) => msgs.find((x) => x.direction === "in" && x.sent_at > when && !isAcknowledgement(x.body));
  const base = (kind, type, key, extra) => ({
    kind, type, dedupe_key: `${kind}:${type}:${contact.id}:${key}`, contact_id: contact.id, customer_key: contact.customer_key || "",
    priority: 2, confidence: "medium", status: "open", evidence: [], ...extra,
  });
  const context = (idx) => {
    // Device and repair from this message or the few before it.
    const window = msgs.slice(Math.max(0, idx - 4), idx + 1).map((x) => x.body).reverse().join("\n");
    return { device: findDevice(window), service: findRepairType(window) };
  };
  const last = msgs[msgs.length - 1];
  const lastInbound = [...msgs].reverse().find((x) => x.direction === "in" && !isAcknowledgement(x.body) && x.kind !== "reaction");

  // 1. Unanswered: the customer wrote last and nobody has replied. A plain
  // statement like "I'll pass by Saturday" (no question) doesn't need one.
  const needsReply = lastInbound && (/\?/.test(lastInbound.body) || !P.returnLater.test(lastInbound.body));
  if (lastInbound && needsReply && !outboundAfter(lastInbound.sent_at)) {
    const waited = now - new Date(lastInbound.sent_at);
    if (waited >= cfg.unansweredAfterMinutes * 60000 && waited < 30 * DAY) {
      const ago = waited < 3600000 ? `${Math.round(waited / 60000)} min` : waited < 2 * DAY ? `${Math.round(waited / 3600000)} h` : `${Math.round(waited / DAY)} days`;
      items.push(base("followup", "unanswered", lastInbound.id, {
        title: `${name} is waiting for a reply`,
        detail: `Last message ${ago} ago: “${lastInbound.body.slice(0, 160)}”`,
        said_at: lastInbound.sent_at, due_at: new Date(new Date(lastInbound.sent_at).getTime() + cfg.unansweredAfterMinutes * 60000),
        last_contact_at: last.sent_at,
        // Fresh waits matter most; week-old silences are still listed, lower down.
        priority: waited > 4 * 3600000 && waited < 7 * DAY ? 1 : waited < 7 * DAY ? 2 : 3,
        confidence: "high", evidence: [lastInbound.id],
      }));
    }
  }

  msgs.forEach((msg, idx) => {
    const body = msg.body || "";
    const { device, service } = context(idx);
    if (msg.direction === "in") {
      // 2. Asked for a price and never got one.
      if (P.priceQuestion.test(body)) {
        const quoted = msgs.slice(idx + 1).find((x) => x.direction === "out" && findAmounts(x.body).length);
        const ticket = ticketAfter(msg.sent_at);
        if (!quoted && !ticket && now - new Date(msg.sent_at) < 30 * DAY) {
          items.push(base("followup", "awaiting_quote", msg.id, {
            title: `${name} asked for a price${device ? " for a " + device : ""}`, detail: `“${body.slice(0, 180)}”`,
            device, service, said_at: msg.sent_at, due_at: new Date(new Date(msg.sent_at).getTime() + 2 * 3600000),
            last_contact_at: last.sent_at, priority: 1, confidence: "high", evidence: [msg.id],
          }));
        }
        if (!quoted && !ticket) {
          items.push(base("opportunity", "enquiry", msg.id, {
            title: `${device || "Repair"} enquiry${service ? " — " + service : ""}`, detail: "Asked about a price; no quote or repair recorded yet.",
            device, service, said_at: msg.sent_at, last_contact_at: last.sent_at, priority: 2, confidence: "medium", evidence: [msg.id],
          }));
        }
      }
      // 3. "After payday" / "I'll come back".
      if (P.returnLater.test(body) && !ticketAfter(msg.sent_at)) {
        const payday = /pay ?day|get paid|end of (?:the )?month/i.test(body);
        const said = localDay(msg.sent_at);
        const due = payday ? nextPayday(said) : addDaysYmd(said, 7);
        const amount = lastQuoteBefore(msgs, idx);
        items.push(base("opportunity", "return_later", msg.id, {
          title: `${name} said they'd come back${payday ? " after payday" : ""}`, detail: `“${body.slice(0, 180)}”`,
          device, service, quoted_amount: amount, est_revenue: amount, est_gross_profit: estimateProfit(amount, service, m),
          said_at: msg.sent_at, due_at: endOfLocalDay(due), due_precision: "approx", last_contact_at: last.sent_at,
          priority: amount && amount >= 500 ? 1 : 2, confidence: amount ? "high" : "medium", evidence: [msg.id],
        }));
      }
      // 4. Complaints and refund/warranty questions with no reply.
      if (P.complaint.test(body) || P.refundWarranty.test(body)) {
        // Replied to and the customer didn't come back unhappy: handled. Otherwise it stays open.
        const reply = outboundAfter(msg.sent_at);
        const answered = reply && !msgs.some((x) => x.direction === "in" && x.sent_at > reply.sent_at && P.complaint.test(x.body));
        const refund = P.refundWarranty.test(body) && !P.complaint.test(body);
        if (now - new Date(msg.sent_at) < 45 * DAY) {
          items.push(base("followup", refund ? "refund_warranty" : "complaint", msg.id, {
            title: refund ? `${name} asked about a refund or warranty` : `Complaint from ${name}`, detail: `“${body.slice(0, 180)}”`,
            device, service, said_at: msg.sent_at, last_contact_at: last.sent_at, priority: 1, confidence: P.complaint.test(body) ? "medium" : "high",
            status: answered ? "done" : "open", evidence: [msg.id, ...(reply ? [reply.id] : [])],
          }));
        }
      }
    } else {
      // 5. Quotes the shop gave.
      const amounts = findAmounts(body);
      if (amounts.length && (P.priceQuestion.test(msgs.slice(Math.max(0, idx - 4), idx).map((x) => x.body).join(" ")) || device || service)) {
        const amount = Math.max(...amounts);
        const ticket = ticketAfter(msg.sent_at);
        const reply = inboundAfter(msg.sent_at);
        const age = now - new Date(msg.sent_at);
        const won = !!ticket;
        if (won || age > 2 * DAY) {
          items.push(base("opportunity", "quote", msg.id, {
            title: `${device || "Repair"} quoted at TT$${amount.toLocaleString("en-US")}${won ? " — booked in" : ""}`,
            detail: won ? `Became repair #${ticket.id}.` : reply ? `Customer replied (“${reply.body.slice(0, 100)}”) but no repair was booked.` : "No reply after the quote and no repair booked.",
            device, service, quoted_amount: amount, est_revenue: amount, est_gross_profit: estimateProfit(amount, service, m), ticket_id: ticket?.id || "",
            said_at: msg.sent_at, last_contact_at: last.sent_at, priority: amount >= 800 ? 1 : 2, confidence: "high",
            status: won ? "won" : "open", evidence: [msg.id, ...(reply ? [reply.id] : [])],
          }));
        }
        // Gone quiet after our quote.
        if (!won && !reply && age > cfg.quietAfterDays * DAY && age < 60 * DAY && last.id === msg.id) {
          items.push(base("followup", "gone_quiet", msg.id, {
            title: `${name} went quiet after a TT$${amount.toLocaleString("en-US")} quote`, detail: `Quoted ${Math.round(age / DAY)} days ago; no reply.`,
            device, service, quoted_amount: amount, said_at: msg.sent_at, last_contact_at: last.sent_at, priority: 2, confidence: "medium", evidence: [msg.id],
          }));
        }
      }
      // 6. Part not available.
      if (P.partUnavailable.test(body)) {
        const ticket = ticketAround(msg.sent_at);
        const done = ticket && DONE_STATUSES.has(ticket.status);
        items.push(base("opportunity", "awaiting_part", msg.id, {
          title: `${name} waiting on a part${device ? " for a " + device : ""}`, detail: `“${firstSentence(body, body.search(P.partUnavailable))}”`,
          device, service, ticket_id: ticket?.id || "", quoted_amount: lastQuoteBefore(msgs, idx + 1), est_revenue: lastQuoteBefore(msgs, idx + 1),
          said_at: msg.sent_at, last_contact_at: last.sent_at, priority: 2, confidence: "medium", status: done ? "won" : "open", evidence: [msg.id],
        }));
      }
      // 7. Commitments.
      for (const c of commitmentsIn(body)) {
        const due = c.whenText != null ? resolveDue(c.whenText, msg.sent_at) : null;
        const ticket = ticketAround(msg.sent_at);
        const status = commitmentStatus(c.type, { msg, due, ticket, msgs, now });
        items.push(base("commitment", c.type, msg.id, {
          title: c.title, detail: `“${c.sentence}”`, device, service, ticket_id: ticket?.id || "",
          said_at: msg.sent_at, due_at: due ? endOfLocalDay(due.ymd) : null, due_precision: due ? due.precision : "none",
          last_contact_at: last.sent_at, priority: status === "missed" ? 1 : due ? 2 : 3, confidence: due?.precision === "day" ? "high" : "medium",
          status, evidence: [msg.id],
        }));
      }
    }
  });

  // An enquiry that became a repair is won; one with a quote is covered by the quote.
  const quoteKeys = new Set(items.filter((i) => i.type === "quote").map((i) => i.device));
  for (const i of items) {
    if (i.type === "enquiry" && quoteKeys.has(i.device) && i.device) i.status = "won";
  }
  return items;
}

function lastQuoteBefore(msgs, idx) {
  for (let j = idx - 1; j >= 0; j--) {
    if (msgs[j].direction === "out") { const a = findAmounts(msgs[j].body); if (a.length) return Math.max(...a); }
  }
  return null;
}

function nextPayday(ymd) {
  // Trinidad: most people are paid mid-month or at month end.
  const [y, mo, d] = ymd.split("-").map(Number);
  if (d < 15) return `${y}-${String(mo).padStart(2, "0")}-15`;
  const end = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d < end) return `${y}-${String(mo).padStart(2, "0")}-${end}`;
  return addDaysYmd(ymd, 15);
}

function commitmentsIn(body) {
  const out = [];
  const add = (type, title, re, hasWhen = true) => {
    const m = body.match(re);
    if (!m) return;
    out.push({ type, title, sentence: firstSentence(body, m.index), whenText: hasWhen ? (m[1] || "") + " " + firstSentence(body, m.index) : null });
  };
  add("ready_by", "Promised the device would be ready", P.ready);
  add("update_by", "Promised to get back to the customer", P.update);
  add("part_arrival", "Said a part would arrive", P.partArrival);
  add("honour_quote", "Promised to honour a price", P.honour, false);
  add("will_check", "Promised to check the device and update", P.check);
  add("warranty_discount", "Mentioned a warranty or discount", P.warrantyDiscount, false);
  return out;
}

function commitmentStatus(type, { msg, due, ticket, msgs, now }) {
  const dueAt = due ? endOfLocalDay(due.ymd) : null;
  const overdue = dueAt && now > dueAt;
  if (type === "ready_by") {
    if (ticket && DONE_STATUSES.has(ticket.status)) return "met";
    return overdue ? "missed" : "open";
  }
  if (type === "part_arrival") {
    if (ticket && !PART_STATUSES.has(ticket.status) && ticket.status !== "Received") return "met";
    return overdue ? "missed" : "open";
  }
  if (type === "update_by" || type === "will_check") {
    const followed = msgs.find((x) => x.direction === "out" && new Date(x.sent_at) - new Date(msg.sent_at) > 10 * 60000 && (!dueAt || new Date(x.sent_at) <= dueAt.getTime() + DAY));
    if (followed) return "met";
    return overdue ? "missed" : "open";
  }
  if (ticket && CLOSED_STATUSES.has(ticket.status)) return "met";
  return "open";
}

const PERSON_DECIDED = new Set(["done", "dismissed", "snoozed"]);

async function saveItems(contactId, items, isDemo) {
  const keys = items.map((i) => i.dedupe_key);
  for (const i of items) {
    await sql`
      INSERT INTO ci_items (kind, type, dedupe_key, contact_id, customer_key, ticket_id, title, detail, device, service,
        quoted_amount, est_revenue, est_gross_profit, said_at, due_at, due_precision, last_contact_at, priority, confidence, status, evidence, source, is_demo)
      VALUES (${i.kind}, ${i.type}, ${i.dedupe_key}, ${i.contact_id}, ${i.customer_key}, ${i.ticket_id || ""}, ${i.title}, ${i.detail || ""},
        ${i.device || ""}, ${i.service || ""}, ${i.quoted_amount ?? null}, ${i.est_revenue ?? null}, ${i.est_gross_profit ?? null},
        ${i.said_at ? new Date(i.said_at).toISOString() : null}, ${i.due_at ? new Date(i.due_at).toISOString() : null}, ${i.due_precision || ""},
        ${i.last_contact_at ? new Date(i.last_contact_at).toISOString() : null}, ${i.priority}, ${i.confidence}, ${i.status},
        ${JSON.stringify(i.evidence || [])}::jsonb, 'rules', ${!!isDemo})
      ON CONFLICT (dedupe_key) DO UPDATE SET
        title = EXCLUDED.title, detail = EXCLUDED.detail, device = EXCLUDED.device, service = EXCLUDED.service,
        ticket_id = EXCLUDED.ticket_id, customer_key = EXCLUDED.customer_key,
        quoted_amount = EXCLUDED.quoted_amount, est_revenue = EXCLUDED.est_revenue, est_gross_profit = EXCLUDED.est_gross_profit,
        due_at = EXCLUDED.due_at, due_precision = EXCLUDED.due_precision, last_contact_at = EXCLUDED.last_contact_at,
        priority = EXCLUDED.priority, confidence = EXCLUDED.confidence, evidence = EXCLUDED.evidence,
        status = CASE
          WHEN ci_items.status IN ('done', 'dismissed') THEN ci_items.status
          WHEN ci_items.status = 'snoozed' AND ci_items.snoozed_until > now() AND EXCLUDED.status IN ('open', 'missed') THEN 'snoozed'
          ELSE EXCLUDED.status END,
        resolved_at = CASE WHEN EXCLUDED.status IN ('met', 'won', 'done') AND ci_items.resolved_at IS NULL THEN now() ELSE ci_items.resolved_at END,
        resolved_by = CASE WHEN EXCLUDED.status IN ('met', 'won', 'done') AND ci_items.resolved_by = '' THEN 'auto' ELSE ci_items.resolved_by END,
        updated_at = now()
    `;
  }
  // Rule findings that no longer apply (e.g. the customer got a reply) close automatically.
  await sql`
    UPDATE ci_items SET status = 'done', resolved_at = now(), resolved_by = 'auto', updated_at = now()
    WHERE contact_id = ${contactId} AND source = 'rules' AND status IN ('open', 'missed', 'snoozed')
      AND NOT (dedupe_key = ANY(${keys}))
  `;
}

/** Re-analyses recent conversations (and any with open findings). */
export async function refreshAll({ limit = 400, settings = null, now = new Date() } = {}) {
  const cfg = settings || await getCiSettings();
  const rows = await sql`
    SELECT id FROM comm_contacts
    WHERE last_message_at > now() - interval '90 days'
       OR id IN (SELECT contact_id FROM ci_items WHERE status IN ('open', 'missed', 'snoozed'))
    ORDER BY last_message_at DESC NULLS LAST LIMIT ${limit}
  `;
  for (const r of rows) await refreshContact(r.id, { settings: cfg, now });
  await sql`UPDATE ci_items SET status = 'open', snoozed_until = NULL, updated_at = now() WHERE status = 'snoozed' AND snoozed_until <= now()`;
  return rows.length;
}

// ---- Acting on findings ---------------------------------------------------------
export async function updateItem(id, { action, until = null, assignee = "" }, ctx = {}) {
  const who = ctx.role === "owner" ? "owner" : `device:${ctx.deviceId || ""}`;
  if (action === "done") await sql`UPDATE ci_items SET status = 'done', resolved_at = now(), resolved_by = ${who}, updated_at = now() WHERE id = ${id}`;
  else if (action === "dismiss") await sql`UPDATE ci_items SET status = 'dismissed', resolved_at = now(), resolved_by = ${who}, updated_at = now() WHERE id = ${id}`;
  else if (action === "snooze") {
    const until2 = until ? new Date(until) : new Date(Date.now() + DAY);
    if (Number.isNaN(until2.getTime())) throw new Error("Pick when to bring it back.");
    await sql`UPDATE ci_items SET status = 'snoozed', snoozed_until = ${until2.toISOString()}, updated_at = now() WHERE id = ${id}`;
  } else if (action === "assign") await sql`UPDATE ci_items SET assigned_to = ${String(assignee).slice(0, 60)}, updated_at = now() WHERE id = ${id}`;
  else if (action === "reopen") await sql`UPDATE ci_items SET status = 'open', resolved_at = NULL, resolved_by = '', snoozed_until = NULL, updated_at = now() WHERE id = ${id}`;
  else throw new Error("Unknown action.");
  const [row] = await sql`SELECT * FROM ci_items WHERE id = ${id}`;
  return row;
}

// ---- Reading findings -----------------------------------------------------------
const ACTIVE = ["open", "missed"];

export async function listItems({ kind = "", status = "active", priority = 0, channel = "", search = "", from = "", to = "", limit = 100 } = {}) {
  const statuses = status === "active" ? ACTIVE : status === "all" ? null : [status];
  const like = "%" + String(search || "").replace(/[%_\\]/g, "") + "%";
  const rows = await sql`
    SELECT i.*, c.display_name, c.channel, c.phone_key FROM ci_items i LEFT JOIN comm_contacts c ON c.id = i.contact_id
    WHERE (${kind} = '' OR i.kind = ${kind})
      AND (${statuses}::text[] IS NULL OR i.status = ANY(${statuses}::text[]))
      AND (${Number(priority) || 0} = 0 OR i.priority = ${Number(priority) || 0})
      AND (${channel} = '' OR c.channel = ${channel})
      AND (${search} = '' OR i.title ILIKE ${like} OR i.detail ILIKE ${like} OR c.display_name ILIKE ${like} OR i.device ILIKE ${like})
      AND (${from} = '' OR COALESCE(i.said_at, i.created_at) >= ${from || "1970-01-01"}::date)
      AND (${to} = '' OR COALESCE(i.said_at, i.created_at) < (${to || "2999-12-31"}::date + 1))
    ORDER BY i.priority ASC, COALESCE(i.due_at, i.said_at) ASC NULLS LAST, i.id DESC
    LIMIT ${Math.min(500, Number(limit) || 100)}
  `;
  return rows;
}

/** The Customer Intelligence dashboard, from SQL aggregates and saved findings. */
export async function dashboard({ from = "", to = "", channel = "" } = {}, { canSeeMoney = true, isOwner = false } = {}) {
  const now = new Date();
  const toYmd = to || localDay(now);
  const fromYmd = from || addDaysYmd(toYmd, -29);
  const start = new Date(fromYmd + "T04:00:00Z");
  const end = new Date(addDaysYmd(toYmd, 1) + "T04:00:00Z");
  const items = await sql`
    SELECT i.*, c.display_name, c.channel FROM ci_items i LEFT JOIN comm_contacts c ON c.id = i.contact_id
    WHERE i.status IN ('open', 'missed') AND (${channel} = '' OR c.channel = ${channel})
    ORDER BY i.priority, COALESCE(i.due_at, i.said_at) NULLS LAST
  `;
  const todayEnd = endOfLocalDay(localDay(now));
  const by = (fn) => items.filter(fn);
  const unanswered = by((i) => i.type === "unanswered");
  const followupsToday = by((i) => i.kind === "followup" && (!i.due_at || new Date(i.due_at) <= todayEnd));
  const overdueCommitments = by((i) => i.kind === "commitment" && (i.status === "missed" || (i.due_at && new Date(i.due_at) < now)));
  const upcomingCommitments = by((i) => i.kind === "commitment" && i.status === "open" && i.due_at && new Date(i.due_at) >= now);
  const opportunities = by((i) => i.kind === "opportunity");
  const complaints = by((i) => i.type === "complaint" || i.type === "refund_warranty");
  const sum = (list, f) => Math.round(list.reduce((s, i) => s + (Number(i[f]) || 0), 0) * 100) / 100;

  const msgs = await sql`
    SELECT m.id, m.contact_id, m.direction, m.sent_at, m.body, m.channel, m.referral FROM comm_messages m
    WHERE m.sent_at >= ${start.toISOString()} AND m.sent_at < ${end.toISOString()} AND (${channel} = '' OR m.channel = ${channel})
    ORDER BY m.sent_at ASC LIMIT 20000
  `;
  const demand = new Map();
  const services = new Map();
  for (const m of msgs) {
    if (m.direction !== "in") continue;
    const d = findDevice(m.body);
    const s = findRepairType(m.body);
    if (d) demand.set(d, (demand.get(d) || 0) + 1); // findDevice already gives one spelling per model
    if (s) services.set(s, (services.get(s) || 0) + 1);
  }
  const top = (map, n = 8) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([label, mentions]) => ({ label, mentions }));

  // Channel performance: customers who wrote in, how many booked a repair, reply times.
  const perChannel = new Map();
  const firstIn = new Map();
  const replyTimes = new Map();
  for (const m of msgs) {
    const ch = perChannel.get(m.channel) || { channel: m.channel, customers: new Set(), adReferrals: 0 };
    if (m.direction === "in") {
      ch.customers.add(m.contact_id);
      if (!firstIn.has(m.contact_id)) firstIn.set(m.contact_id, m.sent_at);
      if (m.referral) ch.adReferrals += 1;
    }
    perChannel.set(m.channel, ch);
  }
  const pending = new Map();
  for (const m of msgs) {
    if (m.direction === "in" && !pending.has(m.contact_id)) pending.set(m.contact_id, m);
    if (m.direction === "out" && pending.has(m.contact_id)) {
      const started = pending.get(m.contact_id);
      const list = replyTimes.get(m.channel) || [];
      list.push((new Date(m.sent_at) - new Date(started.sent_at)) / 60000);
      replyTimes.set(m.channel, list);
      pending.delete(m.contact_id);
    }
  }
  const contactIds = [...firstIn.keys()];
  const contacts = contactIds.length ? await sql`SELECT id, customer_key, channel FROM comm_contacts WHERE id = ANY(${contactIds})` : [];
  const keyByContact = new Map(contacts.map((c) => [c.id, c.customer_key]));
  const keys = [...new Set(contacts.map((c) => c.customer_key).filter(Boolean))];
  const ticketRows = keys.length ? await sql`
    SELECT phone, created_at FROM tickets WHERE deleted_at IS NULL AND created_at >= ${start.toISOString()}
      AND right(regexp_replace(phone, '\\D', '', 'g'), 7) = ANY(${keys.map((k) => k.slice(-7))})
  ` : [];
  const firstTicketByKey = new Map();
  for (const t of ticketRows) {
    const k = canonicalPhone(t.phone);
    if (!firstTicketByKey.has(k) || t.created_at < firstTicketByKey.get(k)) firstTicketByKey.set(k, t.created_at);
  }
  const median = (list) => { if (!list?.length) return null; const s = [...list].sort((a, b) => a - b); return Math.round(s[Math.floor(s.length / 2)]); };
  const channels = [...perChannel.values()].map((ch) => {
    const booked = [...ch.customers].filter((id) => { const k = keyByContact.get(id); const t = k && firstTicketByKey.get(k); return t && new Date(t) >= new Date(firstIn.get(id)).getTime() - DAY; }).length;
    return { channel: ch.channel, customers: ch.customers.size, bookedRepairs: booked, conversionPercent: ch.customers.size ? Math.round((booked / ch.customers.size) * 1000) / 10 : null, medianReplyMinutes: median(replyTimes.get(ch.channel)), fromAds: ch.adReferrals };
  });

  const unavailable = new Map();
  for (const i of opportunities.filter((x) => x.type === "awaiting_part")) {
    const label = [i.device, i.service].filter(Boolean).join(" — ") || "Part (unspecified)";
    const cur = unavailable.get(label) || { label, customers: 0, estRevenue: 0 };
    cur.customers += 1;
    cur.estRevenue += Number(i.est_revenue) || 0;
    unavailable.set(label, cur);
  }
  const money = (v) => (canSeeMoney ? v : undefined);
  const recent = await sql`
    SELECT m.id, m.contact_id, m.direction, m.sent_at, left(m.body, 160) AS body, m.channel, c.display_name
    FROM comm_messages m JOIN comm_contacts c ON c.id = m.contact_id
    WHERE (${channel} = '' OR m.channel = ${channel}) ORDER BY m.sent_at DESC LIMIT 15
  `;
  const slim = (i) => ({
    id: i.id, kind: i.kind, type: i.type, title: i.title, detail: i.detail, contactId: i.contact_id, customer: i.display_name || "", channel: i.channel || "",
    ticketId: i.ticket_id || "", device: i.device, service: i.service, priority: i.priority, confidence: i.confidence, status: i.status,
    saidAt: i.said_at, dueAt: i.due_at, duePrecision: i.due_precision, lastContactAt: i.last_contact_at, assignedTo: i.assigned_to,
    quoted: money(i.quoted_amount == null ? null : Number(i.quoted_amount)), estRevenue: money(i.est_revenue == null ? null : Number(i.est_revenue)),
    estGrossProfit: isOwner ? (i.est_gross_profit == null ? null : Number(i.est_gross_profit)) : undefined, evidence: i.evidence, demo: i.is_demo,
  });
  // Sorin's priorities: highest priority first, then the most money, then the oldest.
  const priorities = [...items].sort((a, b) => a.priority - b.priority || (Number(b.est_revenue) || 0) - (Number(a.est_revenue) || 0) || new Date(a.said_at || 0) - new Date(b.said_at || 0)).slice(0, 8);
  return {
    period: { from: fromYmd, to: toYmd },
    counts: {
      unanswered: unanswered.length, followupsToday: followupsToday.length, overdueCommitments: overdueCommitments.length,
      upcomingCommitments: upcomingCommitments.length, openOpportunities: opportunities.length, complaints: complaints.length,
      messagesInPeriod: msgs.length,
    },
    potential: canSeeMoney ? {
      estRevenue: sum(opportunities, "est_revenue"),
      estGrossProfit: isOwner && opportunities.some((o) => o.est_gross_profit != null) ? sum(opportunities, "est_gross_profit") : null,
      withAmount: opportunities.filter((o) => o.est_revenue != null).length,
      note: "Estimates from quotes in conversations — not confirmed sales. Gross profit only where enough past repairs of that type have a confirmed cost.",
    } : undefined,
    priorities: priorities.map(slim),
    unanswered: unanswered.slice(0, 20).map(slim),
    followupsToday: followupsToday.slice(0, 30).map(slim),
    overdueCommitments: overdueCommitments.slice(0, 20).map(slim),
    upcomingCommitments: upcomingCommitments.slice(0, 20).map(slim),
    opportunities: opportunities.slice(0, 40).map(slim),
    complaints: complaints.slice(0, 20).map(slim),
    mostRequestedDevices: top(demand),
    mostRequestedRepairs: top(services),
    unavailableParts: [...unavailable.values()].sort((a, b) => b.customers - a.customers).slice(0, 10).map((u) => ({ ...u, estRevenue: money(Math.round(u.estRevenue)) })),
    channels,
    recent: recent.map((r) => ({ id: r.id, contactId: r.contact_id, customer: r.display_name, direction: r.direction, sentAt: r.sent_at, body: r.body, channel: r.channel })),
  };
}

/** Last 7 days against the 7 before: the weekly report (no AI). */
export async function weeklyReport({ now = new Date() } = {}) {
  const end = localDay(now);
  const thisStart = addDaysYmd(end, -6);
  const prevEnd = addDaysYmd(thisStart, -1);
  const prevStart = addDaysYmd(prevEnd, -6);
  const [a, b] = await Promise.all([dashboard({ from: thisStart, to: end }, { canSeeMoney: true, isOwner: true }), dashboard({ from: prevStart, to: prevEnd }, { canSeeMoney: true, isOwner: true })]);
  const change = (x, y) => ({ now: x, before: y, change: x - y });
  const customers = (d) => d.channels.reduce((s, c) => s + c.customers, 0);
  const booked = (d) => d.channels.reduce((s, c) => s + c.bookedRepairs, 0);
  const prevDevices = new Map(b.mostRequestedDevices.map((d) => [d.label, d.mentions]));
  return {
    period: { thisWeek: { from: thisStart, to: end }, lastWeek: { from: prevStart, to: prevEnd } },
    customersWhoWroteIn: change(customers(a), customers(b)),
    repairsBookedFromConversations: change(booked(a), booked(b)),
    messages: change(a.counts.messagesInPeriod, b.counts.messagesInPeriod),
    risingDemand: a.mostRequestedDevices.map((d) => ({ ...d, lastWeek: prevDevices.get(d.label) || 0 })).filter((d) => d.mentions > d.lastWeek).slice(0, 5),
    openNow: a.counts,
    potential: a.potential,
    notes: ["Compares conversations only; small numbers aren't a trend."],
  };
}

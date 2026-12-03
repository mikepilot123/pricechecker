// The morning briefing and scheduled reports. Both are built straight from the
// records (no AI call, so they cost nothing and can't invent anything): what
// needs attention today, and — for the owner — a summary of the week.
//
// The briefing shows when the app is opened (once a day per device) and can
// be emailed. Scheduled reports are the owner's list of emails ("every day at
// 6am: the briefing", "every Friday: the week's summary"), sent by the daily
// background job.
import { sql } from "../db.js";
import { workInProgress, outstandingBalances, businessSummary, resolvePeriod } from "./metrics.js";
import { listReminders } from "../reminders.js";
import { listAppointments } from "../appointments.js";
import { cashCountDays, shopToday } from "../cash-counts.js";
import { listSenders, sendPlainMail } from "../email.js";

const PARTS_WAIT_DAYS = 5;
const UNCOLLECTED_DAYS = 7;
const tt = (n) => "TT$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plural = (n, word, many = word + "s") => `${n} ${n === 1 ? word : many}`;
const addDays = (date, days) => { const d = new Date(date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
const repairLine = (r, extra) => `${r.customer || "No name"} — ${r.device || "device"} (repair #${r.id})${extra ? ", " + extra : ""}`;

/**
 * What needs attention today. `ctx` decides what's included: money owed and
 * the cash count only for the owner (and the cash count only where this device
 * may see Accounting).
 */
export async function buildBriefing(ctx = {}, { now = new Date() } = {}) {
  const owner = ctx.role === "owner";
  const hidden = Array.isArray(ctx.hidden) ? ctx.hidden : [];
  const today = shopToday(now);
  const sections = [];
  const add = (key, title, lines, ask) => { if (lines.length) sections.push({ key, title, count: lines.length, lines: lines.slice(0, 8), more: Math.max(0, lines.length - 8), ask }); };

  const wip = await workInProgress({ includeMoney: false });
  add("overdue", "Repairs past their due date", wip.overdue.map((r) => repairLine(r, `due ${r.dueDate}`)), "Which repairs are past their due date, and what's holding each up?");
  add("parts", `Waiting on parts over ${PARTS_WAIT_DAYS} days`,
    wip.waitingOnParts.filter((r) => (r.daysWaitingOnParts ?? r.daysOpen) > PARTS_WAIT_DAYS).map((r) => repairLine(r, `${r.daysWaitingOnParts ?? r.daysOpen} days`)),
    "Which repairs have been waiting on parts the longest, and have the parts been ordered?");
  add("uncollected", `Ready but not collected for over ${UNCOLLECTED_DAYS} days`,
    wip.readyNotCollected.filter((r) => r.daysSinceLastChange > UNCOLLECTED_DAYS).map((r) => repairLine(r, `${r.daysSinceLastChange} days`)),
    "Which finished repairs haven't been collected, and how long have they waited?");

  // Due dates are timestamps: compare them as shop days (after 8pm in Trinidad the UTC date is already tomorrow).
  const dueDay = (r) => shopToday(new Date(r.dueAt));
  const reminders = (await listReminders()).filter((r) => !r.done && r.kind !== "appointment" && r.dueAt && dueDay(r) <= today)
    .sort((a, b) => String(a.dueAt).localeCompare(String(b.dueAt)));
  add("reminders", "Reminders due today or overdue", reminders.map((r) => `${r.title}${dueDay(r) < today ? ` (overdue since ${dueDay(r)})` : ""}${r.assignee ? ` — ${r.assignee}` : ""}`), "What reminders are due today?");

  const appts = (await listAppointments()).filter((a) => a.date === today && a.status !== "cancelled" && a.status !== "completed")
    .sort((a, b) => String(a.time).localeCompare(String(b.time)));
  add("appointments", "Booked today", appts.map((a) => `${a.time || "Any time"} — ${a.client || "No name"}${a.device ? `, ${a.device}` : ""}${a.issue ? ` (${a.issue})` : ""}`), "What's booked today?");

  let owed = null;
  if (owner) {
    const o = await outstandingBalances();
    const list = [...o.collectedButOwing.largest, ...o.readyAndOwing.largest].sort((a, b) => b.owed - a.owed);
    owed = { collected: o.collectedButOwing, ready: o.readyAndOwing };
    add("owed", "Customers who owe money", list.map((r) => `${r.customer || "No name"} — ${tt(r.owed)} on ${r.device || "a repair"} (repair #${r.id}, ${r.status === "Picked Up" ? "collected" : "ready"})`), "Who owes us money, largest first?");
  }

  let cash = null;
  if (owner && !hidden.includes("accounting")) {
    const yesterday = addDays(today, -1);
    const day = (await cashCountDays({ from: yesterday, to: yesterday })).days.find((d) => d.date === yesterday);
    if (day?.closing) {
      cash = { date: yesterday, counted: day.closing.amount, expected: day.expectedClosing, difference: day.difference };
      const line = day.difference == null
        ? `Closed at ${tt(day.closing.amount)} (no opening count, so nothing to compare with)`
        : Math.abs(day.difference) < 0.005 ? `Closed at ${tt(day.closing.amount)} — exactly as expected`
        : `Closed at ${tt(day.closing.amount)} — ${day.difference > 0 ? "over" : "short"} by ${tt(Math.abs(day.difference))} (expected ${tt(day.expectedClosing)})`;
      sections.push({ key: "cash", title: "Yesterday's cash count", count: 1, lines: [line], more: 0, ask: "How did yesterday's cash count compare with what was expected?", alert: day.difference != null && Math.abs(day.difference) >= 0.005 });
    } else if (day && (day.opening || day.movements)) {
      sections.push({ key: "cash", title: "Yesterday's cash count", count: 1, lines: ["No closing count was recorded yesterday."], more: 0, ask: "Show the cash counts for the last week.", alert: true });
    }
  }

  const headline = sections.length ? summary(sections) : "Nothing needs attention today.";
  return { date: today, generatedAt: now.toISOString(), role: owner ? "owner" : "staff", headline, sections, totals: { openRepairs: wip.totals.inProgress, readyForCollection: wip.totals.readyForCollection }, ...(owed ? { owed } : {}), ...(cash ? { cash } : {}) };
}

function summary(sections) {
  const bits = [];
  const n = (key) => sections.find((s) => s.key === key)?.count || 0;
  if (n("overdue")) bits.push(plural(n("overdue"), "repair") + " overdue");
  if (n("parts")) bits.push(n("parts") + " waiting long on parts");
  if (n("uncollected")) bits.push(n("uncollected") + " not collected");
  if (n("reminders")) bits.push(plural(n("reminders"), "reminder") + " due");
  if (n("appointments")) bits.push(plural(n("appointments"), "booking") + " today");
  if (n("owed")) bits.push(plural(n("owed"), "customer") + " owing");
  const cash = sections.find((s) => s.key === "cash" && s.alert);
  if (cash) bits.push("check yesterday's cash");
  return bits.length ? bits.join(" · ") : "Nothing urgent today.";
}

/** The week (the 7 days to yesterday, or to today) in figures, for the owner. */
export async function buildWeekly({ now = new Date() } = {}) {
  const today = shopToday(now);
  const period = resolvePeriod({ from: addDays(today, -6), to: today });
  const s = await businessSummary({ from: period.from, to: period.to, includeMoney: true });
  const o = await outstandingBalances();
  const arrow = (c) => (c?.percent == null ? "" : ` (${c.percent > 0 ? "+" : ""}${c.percent}% on the week before)`);
  const lines = [
    `Repairs: ${s.repairs.current.received} came in, ${s.repairs.current.completed} collected${s.repairs.current.medianTurnaroundDays != null ? `, typical turnaround ${s.repairs.current.medianTurnaroundDays} days` : ""}`,
    `Invoiced: ${tt(s.invoiced?.current.total)} across ${plural(s.invoiced?.current.count || 0, "invoice")}${arrow(s.changes?.invoiced)}`,
    `Revenue from repairs collected: ${tt(s.repairs.current.revenue)}${arrow(s.changes?.revenue)}`,
    `Money collected: ${tt(s.cash?.current.totalCollected)} (cash and transfers ${tt(s.cash?.current.cashAndTransfers)}, cards ${tt(s.cash?.current.cardTakings)})`,
    `Expenses: ${tt(s.expenses?.current.total)} (${plural(s.expenses?.current.count || 0, "expense")})${arrow(s.changes?.expenses)}`,
  ];
  const unpaid = [...o.collectedButOwing.largest, ...o.readyAndOwing.largest].sort((a, b) => b.owed - a.owed);
  const unpaidTotal = Math.round((o.collectedButOwing.total + o.readyAndOwing.total) * 100) / 100;
  return {
    period, lines,
    unpaid: { total: unpaidTotal, count: o.collectedButOwing.count + o.readyAndOwing.count, largest: unpaid.slice(0, 10).map((r) => `${r.customer || "No name"} — ${tt(r.owed)} (repair #${r.id})`) },
  };
}

// ---- Scheduled reports ---------------------------------------------------------------
export const REPORT_KINDS = { briefing: "Morning briefing", weekly: "Weekly summary" };
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MAX_REPORTS = 10;
const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

export async function listReports() {
  const [row] = await sql`SELECT value FROM app_settings WHERE key = 'orin_reports'`;
  return Array.isArray(row?.value?.reports) ? row.value.reports : [];
}

async function storeReports(reports) {
  await sql`
    INSERT INTO app_settings (key, value, updated_at) VALUES ('orin_reports', ${JSON.stringify({ reports })}::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `;
  return reports;
}

/** Adds or changes a report. kind: briefing | weekly; frequency: daily | weekly (with weekday 0–6). */
export async function saveReport(input = {}) {
  const reports = await listReports();
  const kind = Object.hasOwn(REPORT_KINDS, input.kind) ? input.kind : null;
  if (!kind) throw new Error("Choose which report: the morning briefing or the weekly summary.");
  const frequency = input.frequency === "weekly" ? "weekly" : "daily";
  const weekday = Number(input.weekday);
  if (frequency === "weekly" && !(Number.isInteger(weekday) && weekday >= 0 && weekday <= 6)) throw new Error("Choose the day of the week.");
  const to = String(input.to || "").split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
  if (!to.length) throw new Error("Enter the email address to send it to.");
  if (to.length > 5) throw new Error("Send to at most 5 addresses.");
  const bad = to.find((a) => !EMAIL.test(a) || a.length > 200);
  if (bad) throw new Error(`"${bad}" isn't a valid email address.`);
  const report = { id: String(input.id || "") || "R" + Date.now().toString(36).toUpperCase(), kind, frequency, ...(frequency === "weekly" ? { weekday } : {}), to, enabled: input.enabled !== false, lastSent: "" };
  const at = reports.findIndex((r) => r.id === report.id);
  if (at >= 0) { report.lastSent = reports[at].lastSent || ""; reports[at] = report; }
  else { if (reports.length >= MAX_REPORTS) throw new Error(`At most ${MAX_REPORTS} scheduled reports.`); reports.push(report); }
  await storeReports(reports);
  return report;
}

export async function deleteReport(id) {
  const reports = await listReports();
  const next = reports.filter((r) => r.id !== id);
  if (next.length === reports.length) throw new Error("There's no such report.");
  await storeReports(next);
}

const describe = (r) => `${REPORT_KINDS[r.kind]}, ${r.frequency === "weekly" ? "every " + WEEKDAYS[r.weekday] : "every day"}`;
export const describeReport = describe;

/** The email for one report: subject, plain text and simple HTML. */
export async function reportEmail(report, { now = new Date() } = {}) {
  const today = shopToday(now);
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const blocks = [];
  let subject;
  if (report.kind === "weekly") {
    const w = await buildWeekly({ now });
    subject = `Weekly summary — ${w.period.from} to ${w.period.to}`;
    blocks.push({ title: "This week", lines: w.lines });
    blocks.push({ title: `Still unpaid: ${tt(w.unpaid.total)} from ${plural(w.unpaid.count, "repair")}`, lines: w.unpaid.largest });
  } else {
    const b = await buildBriefing({ role: "owner", hidden: [] }, { now });
    subject = `Morning briefing — ${today}: ${b.headline}`;
    for (const s of b.sections) blocks.push({ title: `${s.title} (${s.count})`, lines: [...s.lines, ...(s.more ? [`…and ${s.more} more`] : [])] });
    if (!blocks.length) blocks.push({ title: "Nothing needs attention today", lines: [`${plural(b.totals.openRepairs, "repair")} in progress, ${b.totals.readyForCollection} ready for collection.`] });
  }
  const footer = `Sent by Sorin (${describe(report)}). Change or stop it in Sorin settings → Scheduled reports.`;
  const text = [subject, "", ...blocks.flatMap((b) => [b.title, ...b.lines.map((l) => "• " + l), ""]), footer].join("\n");
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1d1d2b;max-width:640px">
    <h2 style="font-size:18px;margin:0 0 12px">${esc(subject)}</h2>
    ${blocks.map((b) => `<h3 style="font-size:15px;margin:16px 0 6px">${esc(b.title)}</h3><ul style="margin:0;padding-left:20px">${b.lines.map((l) => `<li style="margin:2px 0">${esc(l)}</li>`).join("")}</ul>`).join("")}
    <p style="color:#6b6b80;font-size:12px;margin-top:20px">${esc(footer)}</p></div>`;
  return { subject: subject.slice(0, 200), text, html };
}

/** Is this report due today (and not yet sent today)? */
export function isDue(report, now = new Date()) {
  if (!report.enabled) return false;
  const today = shopToday(now);
  if (report.lastSent === today) return false;
  if (report.frequency === "weekly") return new Date(today + "T12:00:00Z").getUTCDay() === report.weekday;
  return true;
}

/** Sends one report now (also the "Send a test" button). */
export async function sendReport(report, { now = new Date() } = {}) {
  const senders = await listSenders();
  const sender = senders.find((s) => s.isDefault) || senders[0];
  if (!sender) throw new Error("No email account is set up to send from — add one in Settings → Email.");
  const mail = await reportEmail(report, { now });
  return sendPlainMail({ senderId: sender.id, to: report.to, ...mail });
}

/** The daily job: sends every report due today, once. */
export async function runScheduledReports({ now = new Date() } = {}) {
  const reports = await listReports();
  const today = shopToday(now);
  const out = { sent: 0, failed: [] };
  let changed = false;
  for (const r of reports) {
    if (!isDue(r, now)) continue;
    try {
      await sendReport(r, { now });
      r.lastSent = today;
      r.lastError = "";
      out.sent++;
    } catch (err) {
      r.lastError = String(err?.message || err).slice(0, 200);
      out.failed.push({ id: r.id, error: r.lastError });
    }
    changed = true;
  }
  if (changed) await storeReports(reports);
  return out;
}

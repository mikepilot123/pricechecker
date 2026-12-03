// Sorin's morning briefing and scheduled report emails (lib/orin/briefing.js)
// against PGlite: what the briefing lists for staff and for the owner, the
// weekly summary, and the reports the daily job sends — once, on the right day.
import { registerHooks } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

const standin = new URL("./testing/neon-pglite.mjs", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(specifier === "@neondatabase/serverless" ? standin : specifier, context);
} });
process.env.DATABASE_URL = "pglite://memory";
process.env.INTAKE_PIN = "0000";
process.env.EMAIL_DRY_RUN = "1";
process.env.EMAIL_ENCRYPTION_KEY ||= "test-email-key-0123456789abcdef0123456789";

const { db } = await import("./testing/neon-pglite.mjs");
const { ensureSchema } = await import("../lib/db.js");
const migrations = new URL("../migrations/", import.meta.url);
const files = readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort();
await db.exec(readFileSync(new URL(files[0], migrations), "utf8"));
await ensureSchema();
for (const file of files.slice(1)) await db.exec(readFileSync(new URL(file, migrations), "utf8"));

const { addTicket } = await import("../lib/tickets.js");
const { addReminder } = await import("../lib/reminders.js");
const { addAppointment } = await import("../lib/appointments.js");
const { saveCashCount, shopToday } = await import("../lib/cash-counts.js");
const { saveSender, dryRunOutbox } = await import("../lib/email.js");
const briefing = await import("../lib/orin/briefing.js");

const today = shopToday();
const shift = (date, days) => { const d = new Date(date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("  ok  " + name); }

// The shop's day: one of each thing the briefing looks for, and one that shouldn't show.
const overdue = await addTicket({ customerName: "Olivia Overdue", phone: "868 555 0001", device: "iPhone 12", deviceColor: "Blue", issues: "Screen", repairCost: 800, repairDueDate: shift(today, -2) });
const parts = await addTicket({ customerName: "Peter Parts", device: "Pixel 7", deviceColor: "Black", issues: "Battery", status: "Waiting for Parts", repairCost: 400 });
await db.query("UPDATE tickets SET waiting_for_parts_since = $1, created_at = $1 WHERE id = $2", [daysAgo(9), parts.id]);
const fresh = await addTicket({ customerName: "Fiona Fresh", device: "iPad 9", deviceColor: "Silver", issues: "Charging port", status: "Waiting for Parts" });
const ready = await addTicket({ customerName: "Rachel Ready", device: "Galaxy S21", deviceColor: "Pink", issues: "Back glass", status: "Repaired", repairCost: 600, amountPaid: 100 });
await db.query("UPDATE tickets SET updated_at = $1 WHERE id = $2", [daysAgo(12), ready.id]);
const owing = await addTicket({ customerName: "Oscar Owing", device: "MacBook Air", deviceColor: "Grey", issues: "Keyboard", status: "Picked Up", repairCost: 1200, amountPaid: 700 });
await addReminder({ title: "Call the Samsung supplier", dueAt: new Date(Date.now() - 3600000).toISOString(), assignee: "Liana" });
await addReminder({ title: "Next week's job", dueAt: new Date(Date.now() + 8 * 86400000).toISOString() });
await addAppointment({ client: "Andre Appointment", device: "iPhone 14", issue: "Screen", date: today, time: "14:30" });
await saveCashCount({ date: shift(today, -1), kind: "opening", amount: 500 });
await saveCashCount({ date: shift(today, -1), kind: "closing", amount: 480 });

await test("staff briefing: overdue, long waits on parts, uncollected, reminders and today's bookings — no money", async () => {
  const b = await briefing.buildBriefing({ role: "employee", hidden: ["accounting"] });
  const sec = (key) => b.sections.find((s) => s.key === key);
  assert.equal(b.date, today);
  assert.match(sec("overdue").lines[0], new RegExp(`Olivia Overdue — iPhone 12 \\(repair #${overdue.id}\\), due ${shift(today, -2)}`));
  assert.deepEqual(sec("parts").lines.map((l) => l.includes(parts.id)), [true], "only the long wait, not the fresh one");
  assert.ok(!JSON.stringify(sec("parts")).includes(fresh.id));
  assert.match(sec("uncollected").lines[0], /Rachel Ready — Galaxy S21 .*12 days/);
  assert.deepEqual(sec("reminders").lines, ["Call the Samsung supplier — Liana"], "not next week's");
  assert.deepEqual(sec("appointments").lines, ["14:30 — Andre Appointment, iPhone 14 (Screen)"]);
  assert.equal(sec("owed"), undefined, "staff don't see who owes what");
  assert.equal(sec("cash"), undefined);
  assert.equal(b.owed, undefined);
  assert.match(b.headline, /1 repair overdue · 1 waiting long on parts · 1 not collected · 1 reminder due · 1 booking today/);
  for (const s of b.sections) assert.ok(s.ask, "each section can be asked about in the chat");
});

await test("owner briefing adds who owes money and yesterday's cash count", async () => {
  const b = await briefing.buildBriefing({ role: "owner", hidden: [] });
  const owed = b.sections.find((s) => s.key === "owed");
  assert.match(owed.lines[0], new RegExp(`Oscar Owing — TT\\$500\\.00 on MacBook Air \\(repair #${owing.id}, collected\\)`));
  assert.match(owed.lines[1], /Rachel Ready — TT\$500\.00 .*ready/);
  const cash = b.sections.find((s) => s.key === "cash");
  assert.match(cash.lines[0], /Closed at TT\$480\.00 — short by TT\$20\.00 \(expected TT\$500\.00\)/);
  assert.equal(cash.alert, true);
  assert.match(b.headline, /2 customers owing · check yesterday's cash/);
  assert.equal((await briefing.buildBriefing({ role: "owner", hidden: ["accounting"] })).sections.find((s) => s.key === "cash"), undefined, "Accounting hidden on this device");
  // Every repair number in it is a real one.
  const ids = [...JSON.stringify(b).matchAll(/repair #(\w+)/g)].map((m) => m[1]);
  const real = new Set((await db.query("SELECT id FROM tickets")).rows.map((r) => r.id));
  assert.ok(ids.length && ids.every((id) => real.has(id)));
});

await test("the weekly summary: the week in figures and what's still unpaid", async () => {
  const w = await briefing.buildWeekly();
  assert.equal(w.period.to, today);
  assert.equal(w.period.from, shift(today, -6));
  assert.match(w.lines[0], /Repairs: \d+ came in, 1 collected/);
  assert.ok(w.lines.some((l) => /^Expenses: TT\$/.test(l)));
  assert.equal(w.unpaid.total, 1000);
  assert.equal(w.unpaid.count, 2);
  assert.match(w.unpaid.largest[0], /TT\$500\.00/);
});

await test("scheduled reports: checked when saved, sent by the daily job once, and on the right weekday", async () => {
  await assert.rejects(briefing.saveReport({ kind: "gossip", to: "a@b.co" }), /Choose which report/);
  await assert.rejects(briefing.saveReport({ kind: "briefing", to: "" }), /Enter the email address/);
  await assert.rejects(briefing.saveReport({ kind: "briefing", to: "not-an-email" }), /isn't a valid email/);
  await assert.rejects(briefing.saveReport({ kind: "weekly", frequency: "weekly", weekday: 9, to: "a@b.co" }), /day of the week/);
  const daily = await briefing.saveReport({ kind: "briefing", frequency: "daily", to: "owner@example.test" });
  const todayDow = new Date(today + "T12:00:00Z").getUTCDay();
  const weeklyToday = await briefing.saveReport({ kind: "weekly", frequency: "weekly", weekday: todayDow, to: "owner@example.test, partner@example.test" });
  const weeklyOther = await briefing.saveReport({ kind: "weekly", frequency: "weekly", weekday: (todayDow + 1) % 7, to: "owner@example.test" });
  assert.equal(briefing.describeReport(weeklyToday), `Weekly summary, every ${briefing.WEEKDAYS[todayDow]}`);
  assert.equal((await briefing.listReports()).length, 3);

  // No mailbox yet: nothing sent, and the reason is kept on the report.
  await db.exec("DELETE FROM email_accounts");
  const none = await briefing.runScheduledReports();
  assert.equal(none.sent, 0);
  assert.match((await briefing.listReports()).find((r) => r.id === daily.id).lastError, /Settings → Email/);

  await saveSender({ fromEmail: "shop@example.test", fromName: "JQ Electronics", host: "smtp.example.test", port: 465, password: "app-pass", isDefault: true });
  const before = dryRunOutbox.length;
  const run = await briefing.runScheduledReports();
  assert.equal(run.sent, 2, "the daily one and today's weekly one");
  const sent = dryRunOutbox.slice(before);
  const morning = sent.find((m) => /^Morning briefing/.test(m.subject));
  assert.deepEqual(morning.to, ["owner@example.test"]);
  assert.match(morning.subject, new RegExp(`Morning briefing — ${today}: 1 repair overdue`));
  assert.match(morning.text, /Repairs past their due date \(1\)\n• Olivia Overdue — iPhone 12/);
  assert.match(morning.text, /Customers who owe money \(2\)/);
  assert.match(morning.html, /<li[^>]*>Olivia Overdue/);
  const weekly = sent.find((m) => /^Weekly summary/.test(m.subject));
  assert.deepEqual(weekly.to, ["owner@example.test", "partner@example.test"]);
  assert.match(weekly.text, /Still unpaid: TT\$1,000\.00 from 2 repairs/);
  const stored = await briefing.listReports();
  assert.equal(stored.find((r) => r.id === daily.id).lastSent, today);
  assert.equal(stored.find((r) => r.id === weeklyOther.id).lastSent, "");

  // Run again the same day (a retry of the job): nothing goes out twice.
  assert.equal((await briefing.runScheduledReports()).sent, 0);
  assert.equal(dryRunOutbox.length, before + 2);
  // Tomorrow the daily one is due again; the weekly one isn't.
  const tomorrow = new Date(Date.now() + 86400000);
  assert.equal(briefing.isDue(stored.find((r) => r.id === daily.id), tomorrow), true);
  assert.equal(briefing.isDue(stored.find((r) => r.id === weeklyToday.id), tomorrow), false);
  assert.equal(briefing.isDue({ ...stored.find((r) => r.id === daily.id), enabled: false }, tomorrow), false);

  await briefing.deleteReport(weeklyOther.id);
  assert.equal((await briefing.listReports()).length, 2);
  await assert.rejects(briefing.deleteReport("NOPE"), /no such report/);
});

console.log(`\n${passed} Sorin briefing & report tests passed`);

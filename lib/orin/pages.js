// Pages of the app that can be @-mentioned in Sorin's chat ("@Reminders",
// "@Agenda", "@Parts orders"). Picking one tells Sorin which part of the app
// the person means, what that page shows, which tools read it, and a small live
// snapshot of it, so "what's left on @Agenda?" or "anything overdue on
// @Reminders?" is answered about exactly that page. Plain SQL, no AI call.
//
// A page a device has hidden (Settings → Devices) isn't offered or read.
import { sql } from "../db.js";
import { shopToday } from "../cash-counts.js";
import { OPEN_STATUSES } from "../tickets.js";

const clip = (value, n) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
// A timestamp in the shop's own time, e.g. "2026-12-04 15:00".
const shopTime = (v) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Port_of_Spain", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(v)).replace(",", "");

// key: the app's view name. section: the device section that hides it. owner: owner only.
export const PAGES = [
  { key: "intake", name: "Repairs", words: "repairs existing tickets check in jobs devices", about: "open repairs (Existing repairs) and finished ones (Completed Repairs)", tools: "work_in_progress, search_repairs, list_repairs, get_repair" },
  { key: "agenda", name: "Agenda", words: "agenda today plan to-do todo day", about: "the shop's to-do list for the day", tools: "agenda, agenda_suggestions, add_agenda_tasks, add_agenda_task, add_agenda_link, edit_agenda_task, delete_agenda_task, set_agenda_item_done, reorder_agenda, fill_agenda, move_unfinished_agenda" },
  { key: "reminders", name: "Reminders", words: "reminders follow ups tasks due", about: "staff reminders, due and overdue", tools: "open_reminders" },
  { key: "appointments", name: "Appointments", words: "appointments bookings calendar schedule", about: "booked appointments", tools: "upcoming_appointments" },
  { key: "leads", name: "Leads", words: "leads quotes prospects enquiries pipeline", about: "repair leads and quotes", tools: "search_leads, leads_overview" },
  { key: "supplierContacts", name: "Supplier Contact List", words: "supplier suppliers contact contacts vendor vendors phone number whatsapp email", about: "who the shop buys from and how to reach them", tools: "supplier_contacts, add_supplier_contact, update_supplier_contact, remove_supplier_contact" },
  { key: "invoices", name: "Invoices", words: "invoices billing bills receipts", about: "customer invoices", tools: "search_invoices, get_invoice" },
  { key: "partsOrders", name: "Parts orders", section: "partsOrders", words: "parts orders suppliers shipments", about: "parts ordered from suppliers", tools: "find_parts_orders, parts_orders_summary" },
  { key: "inventory", name: "Inventory", words: "inventory stock parts on hand", about: "parts and stock on hand", tools: "inventory_lookup" },
  { key: "prices", name: "Prices", words: "prices price list repair costs", about: "the shop's repair price list", tools: "price_lookup, price_categories" },
  { key: "diagnostics", name: "Diagnostics", words: "diagnostics tests device checks", about: "before/after device diagnostics", tools: "get_repair (its diagnostic)" },
  { key: "intel", name: "Customer Intelligence", words: "customer intelligence messages whatsapp conversations follow ups", about: "customer conversations and follow-ups", tools: "customer_followups, customer_conversation, search_conversations" },
  { key: "dashboard", name: "Dashboard", section: "dashboard", owner: true, words: "dashboard overview business summary", about: "the business overview", tools: "business_summary, daily_briefing" },
  { key: "targets", name: "Targets", section: "targets", owner: true, words: "targets goals sales target", about: "sales targets and goals", tools: "sales_forecast, business_summary" },
  { key: "account", name: "Accounting", section: "accounting", owner: true, words: "accounting expenses cash bank money", about: "expenses, cash on hand and bank", tools: "expense_breakdown, find_expenses, cash_position" },
];
const BY_KEY = new Map(PAGES.map((p) => [p.key, p]));

/** May this caller see this page? ctx: { role, hidden } */
export function pageAllowed(page, ctx = {}) {
  if (!page) return false;
  if (page.owner && ctx.role !== "owner") return false;
  const hidden = Array.isArray(ctx.hidden) ? ctx.hidden : [];
  return !page.section || !hidden.includes(page.section);
}

/** Pages matching what was typed after "@". */
export function searchPages(query, ctx) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return PAGES
    .filter((p) => pageAllowed(p, ctx))
    .filter((p) => words.every((w) => `${p.name} ${p.words}`.toLowerCase().includes(w)))
    .slice(0, 4)
    .map((p) => ({ type: "page", key: p.key, name: p.name, about: p.about }));
}

export const pageByKey = (key) => BY_KEY.get(String(key || ""));

// ---- Live snapshots ------------------------------------------------------------------
async function snapshot(page, ctx) {
  const today = shopToday();
  const canSeeMoney = ctx.canSeeMoney !== false;
  switch (page.key) {
    case "intake": {
      const rows = await sql`SELECT status, count(*)::int AS n FROM tickets WHERE deleted_at IS NULL AND status = ANY(${OPEN_STATUSES}) GROUP BY status ORDER BY n DESC`;
      const total = rows.reduce((s, r) => s + r.n, 0);
      return `${total} open repair${total === 1 ? "" : "s"}${total ? ` — ${rows.map((r) => `${r.status} ${r.n}`).join(", ")}` : ""}`;
    }
    case "agenda": {
      const rows = await sql`SELECT title, done, kind FROM agenda_items WHERE person = 'shop' AND day = ${today}::date ORDER BY position, id LIMIT 30`;
      if (!rows.length) return "nothing on today's agenda yet";
      const open = rows.filter((r) => !r.done);
      const done = rows.filter((r) => r.done);
      return `today ${done.length} of ${rows.length} done; still to do: ${open.slice(0, 12).map((r) => `${rows.indexOf(r) + 1}. ${clip(r.title, 80)}`).join("; ") || "nothing"}${done.length ? `; done: ${done.slice(0, 12).map((r) => `${rows.indexOf(r) + 1}. ${clip(r.title, 60)}`).join("; ")}` : ""}`;
    }
    case "reminders": {
      const rows = await sql`
        SELECT title, due_at, assignee FROM reminders
        WHERE deleted_at IS NULL AND done = false ORDER BY due_at NULLS LAST LIMIT 40`;
      const now = Date.now();
      const overdue = rows.filter((r) => r.due_at && new Date(r.due_at).getTime() < now);
      const list = rows.slice(0, 10).map((r) => `${clip(r.title, 70)}${r.assignee ? ` (${r.assignee})` : ""}${r.due_at ? `, due ${shopTime(r.due_at)}` : ""}`);
      return `${rows.length} open reminder${rows.length === 1 ? "" : "s"}, ${overdue.length} overdue${list.length ? `; soonest: ${list.join("; ")}` : ""}`;
    }
    case "appointments": {
      const rows = await sql`
        SELECT client, device, date, time FROM appointments
        WHERE deleted_at IS NULL AND status = 'scheduled' AND date >= ${today}::date ORDER BY date, time LIMIT 12`;
      return rows.length ? `upcoming: ${rows.map((r) => `${String(r.date?.toISOString?.() || r.date).slice(0, 10)} ${r.time || ""} ${clip(r.client, 40)}${r.device ? ` (${clip(r.device, 40)})` : ""}`.trim()).join("; ")}` : "no upcoming appointments";
    }
    case "leads": {
      const rows = await sql`SELECT status, count(*)::int AS n FROM leads WHERE deleted_at IS NULL GROUP BY status ORDER BY n DESC`;
      const [due] = await sql`SELECT count(*)::int AS n FROM leads WHERE deleted_at IS NULL AND status NOT IN ('Won','Lost') AND follow_up_date IS NOT NULL AND follow_up_date <= ${today}::date`;
      return `${rows.map((r) => `${r.status} ${r.n}`).join(", ") || "no leads"}; ${due?.n || 0} follow-up${due?.n === 1 ? "" : "s"} due or overdue`;
    }
    case "supplierContacts": {
      const rows = await sql`SELECT company FROM supplier_contacts WHERE deleted_at IS NULL ORDER BY lower(company) LIMIT 40`;
      return rows.length ? `${rows.length} supplier${rows.length === 1 ? "" : "s"} listed: ${rows.map((r) => clip(r.company, 50)).join(", ")}` : "no suppliers listed yet";
    }
    case "invoices": {
      const rows = await sql`SELECT payload FROM custom_invoices WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 300`;
      const due = rows.map((r) => r.payload || {}).filter((p) => Number(p.balanceDue ?? 0) > 0.004);
      return `${rows.length} recent invoice${rows.length === 1 ? "" : "s"}, ${due.length} with a balance due${canSeeMoney && due.length ? ` (TT$${money(due.reduce((s, p) => s + Number(p.balanceDue || 0), 0))} in all)` : ""}`;
    }
    case "partsOrders": {
      const rows = await sql`SELECT status, count(*)::int AS n FROM parts_orders WHERE deleted_at IS NULL GROUP BY status ORDER BY n DESC`;
      return rows.length ? `parts orders by status: ${rows.map((r) => `${r.status} ${r.n}`).join(", ")}` : "no parts orders";
    }
    default:
      return "";
  }
}

/** The context line for an @-mentioned page, or "" when it isn't allowed here. */
export async function pageContext(key, ctx) {
  const page = pageByKey(key);
  if (!pageAllowed(page, ctx)) return "";
  const snap = await snapshot(page, ctx).catch(() => "");
  return `page "${page.name}" — ${page.about}; read it with ${page.tools}${snap ? `; right now: ${snap}` : ""}`;
}

// The connector's business-insight tools, plus the generic search/fetch pair
// ChatGPT's "connect to a source" (non-developer-mode) flow calls by name.
// Everything here is read-only: see mcp/tools.js's readOnlyServer() wrapper,
// which this module's registerTool calls go through.
import { z } from "zod";
import { ensureSchema } from "../lib/db.js";
import { getCustomerById, searchCustomers } from "../lib/customers.js";
import { getPartsOrder, searchPartsOrders } from "../lib/parts-orders.js";
import { getTicketById, searchTickets, TICKET_STATUSES } from "../lib/tickets.js";
import { listInventory } from "../lib/inventory.js";
import { listAppointments } from "../lib/appointments.js";
import { listLeads, LEAD_STATUSES } from "../lib/leads.js";
import { listReminders } from "../lib/reminders.js";
import { listPriceModels, searchDemand } from "../lib/prices.js";
import { bankAccountSummary } from "../lib/bank-transactions.js";
import { fail, ok, runTool } from "./errors.js";
import { clampLimit, currency, matchesQuery, summarizeCustomer, summarizeInventoryItem, summarizePartsOrder, summarizePriceModel, summarizeTicket } from "./format.js";
import {
  businessOverview,
  expenseSummary,
  findInvoice,
  findInvoices,
  issueCategory,
  listExpenses,
  listRepairs,
  outstandingBalances,
  repairFromRow,
  repairProfitability,
  repairStats,
  salesByMonth,
  supplierSpend,
  topCustomers,
} from "./insights.js";

const limitSchema = z.number().int().min(1).max(100).optional();
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
const periodSchema = { from: dateSchema, to: dateSchema, days: z.number().int().min(1).max(3660).optional() };

export function registerInsightTools(server) {
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool("business_overview", {
    title: "Business overview",
    description: "A one-screen snapshot: this month vs last month's sales, open repairs by status, what's owed by waiting clients and on unpaid invoices, incoming parts, appointments this week, open leads, and open reminders. Start here for \"how's the shop doing\" questions.",
    inputSchema: {},
    annotations,
  }, async () => runTool("business_overview", async () => {
    await ensureSchema();
    return ok(await businessOverview());
  }));

  server.registerTool("sales_by_month", {
    title: "Sales by month",
    description: "Monthly sales (completed repairs), repairs logged, expenses, and parts ordered, most recent month first. Use for trend questions like \"how are sales this quarter\" or \"compare this month to last month\".",
    inputSchema: { months: z.number().int().min(1).max(60).optional() },
    annotations,
  }, async ({ months }) => runTool("sales_by_month", async () => {
    await ensureSchema();
    return ok(await salesByMonth({ months }));
  }));

  server.registerTool("repair_stats", {
    title: "Repair stats for a period",
    description: "Repair counts, turnaround time, and revenue over a date range, broken down by status, issue type, device brand/model, technician, and payment method. Defaults to the last 30 days.",
    inputSchema: periodSchema,
    annotations,
  }, async (args) => runTool("repair_stats", async () => {
    await ensureSchema();
    return ok(await repairStats(args));
  }));

  server.registerTool("repair_profitability", {
    title: "Repair profitability",
    description: "Revenue minus recorded parts cost for completed repairs over a period, broken down by issue type and device, with the lowest-margin repairs listed. Parts cost comes from supplier orders or expenses linked to the repair; missingCost counts repairs with no recorded cost. Labour isn't included. Defaults to the last 90 days.",
    inputSchema: periodSchema,
    annotations,
  }, async (args) => runTool("repair_profitability", async () => {
    await ensureSchema();
    return ok(await repairProfitability(args));
  }));

  server.registerTool("outstanding_balances", {
    title: "Outstanding balances",
    description: "Money owed right now: picked-up repairs not fully paid, ready repairs waiting on the client, repairs still in progress, and unpaid invoices. Use for \"who owes us money\" and cash-collection questions.",
    inputSchema: { limit: limitSchema },
    annotations,
  }, async ({ limit }) => runTool("outstanding_balances", async () => {
    await ensureSchema();
    return ok(await outstandingBalances({ limit }));
  }));

  server.registerTool("top_customers", {
    title: "Top customers",
    description: "Customers ranked by completed-repair spend over a period, with repeat-customer counts. Phone numbers are masked.",
    inputSchema: { ...periodSchema, limit: limitSchema },
    annotations,
  }, async (args) => runTool("top_customers", async () => {
    await ensureSchema();
    return ok(await topCustomers(args));
  }));

  server.registerTool("list_repairs", {
    title: "List / search repairs",
    description: "Search repair tickets with filters: date range, status, technician, or a text query over device/issue/customer/notes. Returns full repair detail (phone masked, no email). Prefer repair_stats for aggregate questions and this for specific repairs.",
    inputSchema: { ...periodSchema, status: z.string().optional(), technician: z.string().optional(), query: z.string().optional(), limit: limitSchema, offset: z.number().int().min(0).optional() },
    annotations,
  }, async (args) => runTool("list_repairs", async () => {
    if (args.status && !TICKET_STATUSES.includes(args.status)) {
      return fail("invalid_input", "Unknown repair status. Use one of: " + TICKET_STATUSES.join(", "));
    }
    await ensureSchema();
    return ok(await listRepairs(args));
  }));

  server.registerTool("list_expenses", {
    title: "List expenses",
    description: "Shop expenses over a date range, optionally filtered by category, vendor, or a text query. Defaults to the last 30 days.",
    inputSchema: { ...periodSchema, category: z.string().optional(), vendor: z.string().optional(), query: z.string().optional(), limit: limitSchema },
    annotations,
  }, async (args) => runTool("list_expenses", async () => {
    await ensureSchema();
    return ok(await listExpenses(args));
  }));

  server.registerTool("expense_summary", {
    title: "Expense summary",
    description: "Expenses totaled by category and by top vendor over a period. Defaults to the last 30 days.",
    inputSchema: periodSchema,
    annotations,
  }, async (args) => runTool("expense_summary", async () => {
    await ensureSchema();
    return ok(await expenseSummary(args));
  }));

  server.registerTool("supplier_spend", {
    title: "Supplier spend",
    description: "Money spent with each supplier over a period, from both parts orders and logged expenses, including backorder/cancellation counts and average delivery time. Defaults to the last 90 days.",
    inputSchema: periodSchema,
    annotations,
  }, async (args) => runTool("supplier_spend", async () => {
    await ensureSchema();
    return ok(await supplierSpend(args));
  }));

  server.registerTool("find_invoices", {
    title: "Find invoices",
    description: "Search invoices by date range, unpaid-only, or a text query over customer/items/id. Returns invoice totals and balance due; use get_invoice for full line items.",
    inputSchema: { ...periodSchema, unpaidOnly: z.boolean().optional(), query: z.string().optional(), limit: limitSchema },
    annotations,
  }, async (args) => runTool("find_invoices", async () => {
    await ensureSchema();
    return ok(await findInvoices(args));
  }));

  server.registerTool("get_invoice", {
    title: "Get invoice",
    description: "Fetch one invoice by id or invoice number, with full line items.",
    inputSchema: { id: z.string().min(1) },
    annotations,
  }, async ({ id }) => runTool("get_invoice", async () => {
    await ensureSchema();
    const invoice = await findInvoice(id);
    if (!invoice) return fail("item_not_found", "Invoice not found: " + id);
    return ok({ invoice });
  }));

  server.registerTool("list_appointments", {
    title: "List appointments",
    description: "Scheduled drop-off/collection appointments, soonest first. Pass status to filter (scheduled, completed, cancelled).",
    inputSchema: { status: z.string().optional(), limit: limitSchema },
    annotations,
  }, async ({ status, limit }) => runTool("list_appointments", async () => {
    await ensureSchema();
    const rows = (await listAppointments())
      .filter((a) => !status || a.status === status)
      .slice(0, clampLimit(limit, 40))
      .map((a) => ({ ...a, phone: a.phone ? a.phone.replace(/\d(?=\d{4})/g, "•") : "" }));
    return ok({ count: rows.length, appointments: rows });
  }));

  server.registerTool("list_leads", {
    title: "List leads",
    description: "Sales leads/prospects, optionally filtered by status (New, Contacted, Quoted, Follow-up, Won, Lost). Phone is masked.",
    inputSchema: { status: z.string().optional(), limit: limitSchema },
    annotations,
  }, async ({ status, limit }) => runTool("list_leads", async () => {
    if (status && !LEAD_STATUSES.includes(status)) return fail("invalid_input", "Unknown lead status. Use one of: " + LEAD_STATUSES.join(", "));
    await ensureSchema();
    const rows = (await listLeads())
      .filter((l) => !status || l.status === status)
      .slice(0, clampLimit(limit, 30))
      .map((l) => ({ ...l, phone: l.phone ? l.phone.replace(/\d(?=\d{4})/g, "•") : "", email: l.email ? "(set)" : "" }));
    return ok({ count: rows.length, leads: rows });
  }));

  server.registerTool("list_reminders", {
    title: "List reminders",
    description: "Open shop reminders/to-dos, soonest due first. Use for \"what needs attention\" questions.",
    inputSchema: { includeDone: z.boolean().optional(), limit: limitSchema },
    annotations,
  }, async ({ includeDone, limit }) => runTool("list_reminders", async () => {
    await ensureSchema();
    const rows = (await listReminders()).filter((r) => includeDone || !r.done).slice(0, clampLimit(limit, 30));
    return ok({ count: rows.length, reminders: rows });
  }));

  server.registerTool("account_summary", {
    title: "Cash and bank summary",
    description: "Current bank and cash balances, this month's deposits/withdrawals, and transaction counts.",
    inputSchema: {},
    annotations,
  }, async () => runTool("account_summary", async () => {
    await ensureSchema();
    return ok({ accounts: await bankAccountSummary() });
  }));

  server.registerTool("search_price_catalog", {
    title: "Search price catalog",
    description: "Search the shop's published repair price list by device/brand and optionally repair type. Use for \"what do we charge for X\" questions; use search_repairs / repair history tools for what was actually charged in the past.",
    inputSchema: { device: z.string().min(1), repairType: z.string().optional(), limit: limitSchema },
    annotations,
  }, async ({ device, repairType, limit }) => runTool("search_price_catalog", async () => {
    await ensureSchema();
    const models = (await listPriceModels())
      .filter((m) => !m.deleted && matchesQuery(m.name + " " + m.brand, device))
      .map((m) => summarizePriceModel(m, repairType || ""))
      .filter((m) => m.entries.length)
      .slice(0, clampLimit(limit, 15));
    return ok({ count: models.length, currency: currency(), models });
  }));

  server.registerTool("search_demand", {
    title: "Search demand (price lookups)",
    description: "What customers/staff have searched for in the price list recently, ranked by frequency. Useful for spotting demand for stock not yet carried.",
    inputSchema: { days: z.number().int().min(1).max(400).optional() },
    annotations,
  }, async ({ days }) => runTool("search_demand", async () => {
    await ensureSchema();
    return ok(await searchDemand(days));
  }));
}

// ---- search / fetch -----------------------------------------------------------
// ChatGPT's "add as a source" (non-developer-mode) connector flow requires
// exactly these two tools. search(query) returns lightweight result refs;
// fetch(id) returns one full record. IDs are "<kind>:<key>" so fetch can
// dispatch without guessing.

function repairResult(ticket) {
  return { id: "repair:" + ticket.id, title: `${ticket.device || "Repair"} — ${ticket.customerName || ticket.client || "customer"} (${ticket.status})`.trim(), url: null };
}

async function runSearch(query) {
  const q = String(query || "").trim();
  if (!q) return [];
  await ensureSchema();
  const results = [];
  const tickets = await searchTickets({ query: q, limit: 8 });
  for (const t of tickets) results.push(repairResult(summarizeTicket(t)));
  const customers = await searchCustomers({ query: q, limit: 5 });
  for (const c of customers) results.push({ id: "customer:" + c.id, title: `Customer: ${c.name || c.id}`, url: null });
  const orders = await searchPartsOrders({ query: q, limit: 5 });
  for (const o of orders) results.push({ id: "order:" + o.id, title: `Supplier order: ${o.part} from ${o.vendor || "unknown vendor"}`, url: null });
  const invoice = await findInvoice(q).catch(() => null);
  if (invoice) results.push({ id: "invoice:" + invoice.id, title: `Invoice ${invoice.number}`, url: null });
  const inventory = (await listInventory().catch(() => ({ items: [] }))).items || [];
  for (const item of inventory.filter((i) => matchesQuery([i.item, i.quality, i.section, i.note].join(" "), q)).slice(0, 5)) {
    results.push({ id: "inventory:" + item.key, title: `Stock: ${item.item}${item.quality ? " (" + item.quality + ")" : ""} — qty ${item.quantity}`, url: null });
  }
  return results.slice(0, 20);
}

async function runFetch(id) {
  const [kind, ...rest] = String(id || "").split(":");
  const key = rest.join(":");
  if (!key) return null;
  await ensureSchema();
  if (kind === "repair") {
    const ticket = await getTicketById(key);
    return ticket ? { id, title: `${ticket.device} — ${ticket.customerName}`, text: JSON.stringify(summarizeTicket(ticket), null, 2), url: null } : null;
  }
  if (kind === "customer") {
    const customer = await getCustomerById(key);
    return customer ? { id, title: `Customer: ${customer.name}`, text: JSON.stringify(summarizeCustomer(customer), null, 2), url: null } : null;
  }
  if (kind === "order") {
    const order = await getPartsOrder(key).catch(() => null);
    return order ? { id, title: `Supplier order: ${order.part}`, text: JSON.stringify(summarizePartsOrder(order), null, 2), url: null } : null;
  }
  if (kind === "invoice") {
    const invoice = await findInvoice(key);
    return invoice ? { id, title: `Invoice ${invoice.number}`, text: JSON.stringify(invoice, null, 2), url: null } : null;
  }
  if (kind === "inventory") {
    const inventory = await listInventory();
    const item = (inventory.items || []).find((i) => i.key === key);
    return item ? { id, title: `Stock: ${item.item}`, text: JSON.stringify(summarizeInventoryItem(item), null, 2), url: null } : null;
  }
  return null;
}

export function registerSearchAndFetch(server) {
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  server.registerTool("search", {
    title: "Search",
    description: "Search repairs, customers, supplier orders, invoices, and stock by a text query. Returns short result references; use fetch to get the full record for one.",
    inputSchema: { query: z.string().min(1) },
    annotations,
  }, async ({ query }) => runTool("search", async () => ok({ results: await runSearch(query) })));

  server.registerTool("fetch", {
    title: "Fetch",
    description: "Fetch one full record by the id a search result returned (e.g. \"repair:T123\", \"invoice:INV-000045\").",
    inputSchema: { id: z.string().min(1) },
    annotations,
  }, async ({ id }) => runTool("fetch", async () => {
    const record = await runFetch(id);
    if (!record) return fail("item_not_found", "No record found for id: " + id);
    return ok(record);
  }));
}

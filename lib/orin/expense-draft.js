// Sorin and expenses: Sorin only PREPARES a draft. The expense is recorded when
// a person taps "Save expense" on the card in the chat (action "saveExpense"),
// which goes through the app's normal addExpense — so the cash comes off Cash
// on hand exactly as for an expense entered by hand. Owner sessions only, and
// only where this device may see Accounting.
import { sql } from "../db.js";
import { addExpense, updateExpense, listExpenses, getExpense, repairIdFrom } from "../expenses.js";
import { updateBankTransaction } from "../bank-transactions.js";
import { getSupplierCost, setSupplierCost } from "../parts-check.js";
import { may } from "./config.js";

const OFF = {
  linkRepairs: "Linking expenses to repairs is switched off in Sorin settings.",
  editWithdrawals: "Changing expenses that come from a bank or cash withdrawal is switched off in Sorin settings — change it on the Bank account page.",
  editSupplierCosts: "Changing repair supplier costs is switched off in Sorin settings — change it from the repair's Supplier cost.",
};
const check = (perms, key) => (may(perms, key, "owner") ? null : OFF[key]);

export const EXPENSE_CATEGORIES = ["Parts", "Tools", "Rent", "Utilities", "Marketing", "Other"];
export const MAX_EXPENSE_AMOUNT = 1000000;
const TZ = "America/Port_of_Spain";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const clean = (v, max) => String(v == null ? "" : v).split(/\s+/).join(" ").trim().slice(0, max);

/**
 * Checks and normalises an expense. Returns { expense } or { error }.
 * A date in the future, older than a year, or an amount that is zero or
 * implausible is rejected rather than guessed.
 */
export function validateExpense(raw, { keepDate = "", keepCategory = "" } = {}) {
  const amount = Math.round(Number(raw?.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) return { error: "The amount must be more than zero." };
  if (amount > MAX_EXPENSE_AMOUNT) return { error: `TT$${amount.toLocaleString("en-US")} is above the TT$${MAX_EXPENSE_AMOUNT.toLocaleString("en-US")} limit for an expense added from Sorin.` };
  const date = clean(raw?.date, 10) || today();
  const unchangedDate = keepDate && date === keepDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T00:00:00Z"))) return { error: "The date must be YYYY-MM-DD." };
  const now = Date.parse(today() + "T00:00:00Z");
  if (!unchangedDate && Date.parse(date + "T00:00:00Z") > now) return { error: "The expense date can't be in the future." };
  if (!unchangedDate && Date.parse(date + "T00:00:00Z") < now - 366 * 86400000) return { error: "That date is over a year ago — enter older expenses in Accounting." };
  const wanted = clean(raw?.category, 30).toLowerCase();
  // An existing expense can carry a category outside the usual list (e.g. "Cash withdrawal"); leaving it as it is is fine.
  const category = (keepCategory && wanted === keepCategory.toLowerCase()) ? keepCategory : (EXPENSE_CATEGORIES.find((c) => c.toLowerCase() === wanted) || "Other");
  return { expense: { amount, date, category, vendor: clean(raw?.vendor, 80), notes: clean(raw?.notes, 300) } };
}

/** The repair an expense is for: { repairId, repairLabel } or { error }. */
async function resolveRepair(value) {
  if (value == null || String(value).trim() === "") return { repairId: "", repairLabel: "" };
  try {
    const repairId = await repairIdFrom(value);
    const [t] = await sql`SELECT device, customer_name FROM tickets WHERE id = ${repairId}`;
    return { repairId, repairLabel: [t?.device, t?.customer_name].filter(Boolean).join(" · ") };
  } catch (err) {
    return { error: err.message + " Search for the repair first (search_repairs or list_repairs)." };
  }
}

/** The draft the chat shows for confirmation. */
export async function buildDraft(input, perms) {
  const v = validateExpense(input);
  if (v.error) return { error: v.error };
  if (input?.repairId && check(perms, "linkRepairs")) return { error: check(perms, "linkRepairs") };
  const repair = await resolveRepair(input?.repairId);
  if (repair.error) return { error: repair.error };
  const id = "ESRN" + crypto.randomUUID().split("-").join("").slice(0, 20).toUpperCase();
  return { draft: { id, ...v.expense, ...repair, categories: EXPENSE_CATEGORIES } };
}

/**
 * Saves a confirmed draft. The draft's own id is the expense id, so tapping
 * Save twice (or a retry) can't record it twice.
 */
export async function saveExpenseDraft(raw, perms) {
  if (raw?.repairId && check(perms, "linkRepairs")) throw new Error(check(perms, "linkRepairs"));
  const id = String(raw?.id || "");
  if (!/^ESRN[A-Z0-9]{20}$/.test(id)) throw new Error("This expense draft isn't valid — ask Sorin to prepare it again.");
  const v = validateExpense(raw);
  if (v.error) throw new Error(v.error);
  const e = v.expense;
  const notes = [e.notes, "Added via Sorin"].filter(Boolean).join(" — ");
  return addExpense({ id, date: e.date, category: e.category, vendor: e.vendor, amount: e.amount, notes, repairId: raw?.repairId || "" });
}

/**
 * Batch entry: several expenses are recorded directly, with no draft card and
 * no separate confirm tap — e.g. "log these: Ainsley 350 screen, Tier 1 120
 * digitizer, 60 cash for stationery". One at a time (draft_expense) still
 * goes through a card so a single slip can be checked before it's saved;
 * typing out a list of several is itself the owner's confirmation, and a
 * card-per-item for a batch is exactly what this is for — avoiding that.
 * Each entry is validated and saved independently: one bad entry doesn't
 * block the rest. Returns what was logged and what failed, for Sorin to summarise.
 */
export async function logExpenses(list, perms) {
  const items = Array.isArray(list) ? list.slice(0, 40) : [];
  if (!items.length) return { error: "No expenses were given to log." };
  const logged = [];
  const failed = [];
  for (const raw of items) {
    if (raw?.repairId && check(perms, "linkRepairs")) { failed.push({ input: raw, error: check(perms, "linkRepairs") }); continue; }
    const v = validateExpense(raw);
    if (v.error) { failed.push({ input: raw, error: v.error }); continue; }
    const e = v.expense;
    const notes = [e.notes, items.length > 1 ? "Added via Sorin (batch)" : "Added via Sorin"].filter(Boolean).join(" — ");
    try {
      const expense = await addExpense({ date: e.date, category: e.category, vendor: e.vendor, amount: e.amount, notes, repairId: raw?.repairId || "" });
      logged.push({ id: expense.id, date: expense.date, category: expense.category, vendor: expense.vendor, amount: expense.amount, repairId: expense.repairId || undefined });
    } catch (err) {
      failed.push({ input: raw, error: err.message || "Couldn't save this one." });
    }
  }
  const total = Math.round(logged.reduce((sum, e) => sum + e.amount, 0) * 100) / 100;
  return { logged, failed, count: logged.length, total };
}

/** One expense, saved straight away (the chat shows an Undo button). */
export async function logExpense(raw, perms) {
  const out = await logExpenses([raw], perms);
  if (out.error) return out;
  if (!out.logged.length) return { error: out.failed[0]?.error || "Couldn't save the expense." };
  return { logged: out.logged[0] };
}

// ---- Changing an existing expense (also draft-and-confirm) -------------------------
const FIELDS = ["amount", "date", "category", "vendor", "notes"];
const view = (e) => ({ id: e.id, date: e.date, category: e.category, vendor: e.vendor, amount: Number(e.amount), notes: e.notes || "", repairId: e.repairId || "" });

/**
 * How a change to this expense is saved. Most are changed directly. Two kinds
 * belong to another record, and a change goes through that record so the two
 * stay in step:
 *  - "bank": made by a withdrawal on the Bank account page — the withdrawal is
 *    changed (amount, date, paid to, notes) and its expense follows. Its
 *    category is always Cash/Bank withdrawal.
 *  - "supplier": a repair's supplier cost — changed as that repair's Supplier
 *    cost, so the repair's record of what was paid is updated too.
 */
export async function editability(expense) {
  const id = String(expense.id);
  const [bank] = await sql`SELECT id, notes FROM bank_transactions WHERE expense_id = ${id} AND deleted_at IS NULL LIMIT 1`;
  if (bank) return { ok: true, route: "bank", linkedId: bank.id, bankNotes: bank.notes || "", lockCategory: true, reason: "", linkedNote: "This expense comes from a withdrawal on the Bank account page — saving changes that withdrawal too." };
  const [ticket] = await sql`SELECT id FROM tickets WHERE parts_check_expense_id = ${id} LIMIT 1`;
  if (ticket) {
    const cost = await getSupplierCost({ id: ticket.id }).catch(() => null);
    if (cost?.expense?.id === id) return { ok: true, route: "supplier", linkedId: ticket.id, reason: "", linkedNote: `This is the supplier cost of repair #${ticket.id} — saving updates that repair's Supplier cost too.` };
  }
  return { ok: true, route: "direct", reason: "" };
}

/** Recent expenses with their ids, for finding the one to change. */
// Words that say what kind of search it is rather than what to find.
const FILLER = new Set(["a", "an", "the", "for", "of", "to", "by", "with", "from", "in", "on", "its", "it's", "it", "one", "ones", "them", "those", "these", "all", "any", "my", "our", "find", "show", "check", "list", "search", "expense", "expenses", "spend", "spent", "paid", "payment", "payments", "records", "recorded", "tab", "go", "please", "can", "could", "you", "look", "at", "see", "is", "are", "was", "were", "which", "what", "there", "they", "their", "be", "i", "me", "we", "us", "that", "this", "those", "have", "has", "do", "does", "did"]);
const termsOf = (part) => part.toLowerCase().replace(/[^\p{L}\p{N}#.$-]+/gu, " ").split(/\s+/).map((w) => w.replace(/^#|^\$/, "")).filter((w) => w && !FILLER.has(w));

/**
 * Expenses matching a search. The query may name several things — "ingram,
 * repair guys, sandra and ainsley" — and an expense matching any one of them
 * is found (commas, "and", "or", "&" and "/" separate them). Within one name
 * every word must match. Searched: vendor, category, notes, amount, date, and
 * the linked repair (its id, customer and device). If nothing matches that
 * way, expenses matching the most words are returned instead, so a run-on list
 * of names ("ingram repair guys sandra ainsley") still finds each of them.
 * linkedToRepair: true = only expenses linked to a repair; false = only unlinked.
 */
export async function findExpenses({ query = "", from = "", to = "", limit = 25, linkedToRepair, repairId = "" } = {}) {
  const all = await listExpenses();
  const ids = [...new Set(all.map((e) => e.repairId).filter(Boolean))];
  const repairs = new Map((ids.length ? await sql`SELECT id, customer_name, device FROM tickets WHERE id = ANY(${ids})` : []).map((t) => [t.id, t]));
  const wantRepair = String(repairId || "").replace(/^#/, "").toUpperCase();
  const pool = all.filter((e) => {
    if (from && e.date < from) return false;
    if (to && e.date > to) return false;
    if (linkedToRepair === true && !e.repairId) return false;
    if (linkedToRepair === false && e.repairId) return false;
    if (wantRepair && String(e.repairId).toUpperCase() !== wantRepair) return false;
    return true;
  });
  const textOf = (e) => {
    const t = repairs.get(e.repairId);
    return [e.vendor, e.category, e.notes, String(e.amount), e.date, e.repairId, t?.customer_name, t?.device].join(" ").toLowerCase();
  };
  const groups = String(query || "").split(/,|;|&|\/|\band\b|\bor\b/i).map(termsOf).filter((g) => g.length);
  let hits = pool;
  if (groups.length) {
    hits = pool.filter((e) => { const text = textOf(e); return groups.some((g) => g.every((w) => text.includes(w))); });
    if (!hits.length) {
      // No name matched whole: rank by how many of the words each expense has.
      const words = [...new Set(groups.flat())];
      hits = pool.map((e) => { const text = textOf(e); return { e, n: words.filter((w) => text.includes(w)).length }; })
        .filter((x) => x.n > 0).sort((a, b) => b.n - a.n).map((x) => x.e);
    }
  }
  const total = hits.length;
  hits = hits.slice(0, Math.min(40, limit));
  const rows = await Promise.all(hits.map(async (e) => {
    const { route, linkedId, linkedNote } = await editability(e);
    const t = repairs.get(e.repairId);
    return { ...view(e), ...(t ? { repair: [t.device, t.customer_name].filter(Boolean).join(" · ") } : {}), updatedAt: e.updated,
      linkedTo: route === "direct" ? undefined : { kind: route === "bank" ? "bank withdrawal" : "repair supplier cost", id: linkedId }, ...(linkedNote ? { note: linkedNote } : {}) };
  }));
  return Object.assign(rows, { total });
}

/** A draft change: the current values, and what they would become. */
// The permission a change through this route needs (beyond editExpenses).
const routePerm = (route) => (route === "bank" ? "editWithdrawals" : route === "supplier" ? "editSupplierCosts" : null);

export async function buildUpdateDraft(input, perms) {
  const expense = await getExpense(String(input?.expenseId || "")).catch(() => null);
  if (!expense) return { error: "No expense with that id. Use find_expenses first." };
  const can = await editability(expense);
  if (!can.ok) return { error: can.reason };
  if (routePerm(can.route) && check(perms, routePerm(can.route))) return { error: check(perms, routePerm(can.route)) };
  if (can.lockCategory && input?.category && input.category !== expense.category) return { error: `This expense comes from a withdrawal on the Bank account page, so its category is always "${expense.category}". I can change the amount, date, who was paid or the notes.` };
  const changes = Object.fromEntries(FIELDS.filter((f) => input?.[f] !== undefined && input[f] !== null && input[f] !== "").map((f) => [f, input[f]]));
  const wantsRepair = input?.repairId !== undefined && input?.repairId !== null;
  if (!Object.keys(changes).length && !wantsRepair) return { error: "Say what should change (amount, date, category, who was paid, notes, or the linked repair)." };
  const before = view(expense);
  if (wantsRepair && expense.supplierCostOf && String(input.repairId).replace(/^#/, "").toUpperCase() !== expense.supplierCostOf.toUpperCase()) {
    return { error: `This expense is the supplier cost of repair #${expense.supplierCostOf}, so it stays linked to that repair.` };
  }
  if (wantsRepair && String(input.repairId).replace(/^#/, "").toUpperCase() !== String(before.repairId).toUpperCase() && check(perms, "linkRepairs")) return { error: check(perms, "linkRepairs") };
  const repair = wantsRepair ? await resolveRepair(input.repairId) : { repairId: before.repairId };
  if (repair.error) return { error: repair.error };
  if (before.repairId) before.repairLabel = (await resolveRepair(before.repairId)).repairLabel || "";
  // A withdrawal's expense notes are built from its reference + notes; the notes are what can change.
  if (can.route === "bank") before.notes = can.bankNotes;
  const v = validateExpense({ ...before, ...changes }, { keepDate: before.date, keepCategory: before.category });
  if (v.error) return { error: v.error };
  const after = { ...v.expense, repairId: repair.repairId, ...(repair.repairLabel !== undefined ? { repairLabel: repair.repairLabel } : { repairLabel: before.repairLabel || "" }) };
  const changed = [...FIELDS, "repairId"].filter((f) => String(after[f]) !== String(before[f]));
  if (!changed.length) return { error: "That's already how the expense is recorded — nothing to change." };
  return { draft: { kind: "update", id: expense.id, updatedAt: expense.updated, before, ...after, changed, categories: EXPENSE_CATEGORIES, route: can.route, ...(can.linkedNote ? { linkedNote: can.linkedNote } : {}), ...(can.lockCategory ? { lockCategory: true } : {}) } };
}

/**
 * Saves a confirmed change. Refused if the expense was changed by anyone
 * since Sorin prepared the draft. Linked expenses are saved through the record
 * they belong to (see editability).
 */
export async function saveExpenseUpdate(raw, perms) {
  const expense = await getExpense(String(raw?.id || "")).catch(() => null);
  if (!expense) throw new Error("That expense no longer exists.");
  const can = await editability(expense);
  if (!can.ok) throw new Error(can.reason);
  if (routePerm(can.route) && check(perms, routePerm(can.route))) throw new Error(check(perms, routePerm(can.route)));
  if (String(raw?.updatedAt || "") !== String(expense.updated || "")) throw new Error("This expense was changed after Sorin prepared the edit. Ask Sorin to prepare it again.");
  const v = validateExpense(raw, { keepDate: expense.date, keepCategory: expense.category });
  if (v.error) throw new Error(v.error);
  const e = v.expense;
  // The linked repair is the expense's own field, whichever record it belongs to.
  const repairId = raw?.repairId === undefined ? undefined : await repairIdFrom(raw.repairId);
  if (repairId !== undefined && repairId !== (expense.repairId || "") && check(perms, "linkRepairs")) throw new Error(check(perms, "linkRepairs"));
  const relink = async () => {
    if (repairId !== undefined && repairId !== (expense.repairId || "")) await updateExpense({ id: expense.id, repairId });
  };
  if (can.route === "bank") {
    if (e.category !== expense.category) throw new Error(`A withdrawal's category is always "${expense.category}" — change the other details, or the withdrawal on the Bank account page.`);
    // Midday Trinidad time keeps the withdrawal (and its expense) on the chosen date.
    await updateBankTransaction({ id: can.linkedId, amount: e.amount, category: e.vendor, notes: e.notes, ...(e.date !== expense.date ? { occurredAt: `${e.date}T12:00:00-04:00` } : {}) });
    await relink();
    return getExpense(expense.id);
  }
  if (can.route === "supplier") {
    if (!e.vendor) throw new Error("A supplier cost needs the supplier's name (Paid to).");
    await setSupplierCost({ id: can.linkedId, spent: true, amount: e.amount, vendor: e.vendor, ...(e.date !== expense.date ? { date: e.date } : {}) });
    // The supplier cost covers amount, supplier and date; category and notes are the expense's own.
    if (e.category !== expense.category || e.notes !== (expense.notes || "")) await updateExpense({ id: expense.id, category: e.category, notes: e.notes });
    return getExpense(expense.id);
  }
  return updateExpense({ id: expense.id, date: e.date, category: e.category, vendor: e.vendor, amount: e.amount, notes: e.notes, ...(repairId !== undefined ? { repairId } : {}) });
}

// Sorin and expenses: Sorin only PREPARES a draft. The expense is recorded when
// a person taps "Save expense" on the card in the chat (action "saveExpense"),
// which goes through the app's normal addExpense — so the cash comes off Cash
// on hand exactly as for an expense entered by hand. Owner sessions only, and
// only where this device may see Accounting.
import { sql } from "../db.js";
import { addExpense, updateExpense, listExpenses, getExpense } from "../expenses.js";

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
export function validateExpense(raw, { keepDate = "" } = {}) {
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
  const category = EXPENSE_CATEGORIES.find((c) => c.toLowerCase() === wanted) || "Other";
  return { expense: { amount, date, category, vendor: clean(raw?.vendor, 80), notes: clean(raw?.notes, 300) } };
}

/** The draft the chat shows for confirmation. */
export function buildDraft(input) {
  const v = validateExpense(input);
  if (v.error) return { error: v.error };
  const id = "ESRN" + crypto.randomUUID().split("-").join("").slice(0, 20).toUpperCase();
  return { draft: { id, ...v.expense, categories: EXPENSE_CATEGORIES } };
}

/**
 * Saves a confirmed draft. The draft's own id is the expense id, so tapping
 * Save twice (or a retry) can't record it twice.
 */
export async function saveExpenseDraft(raw) {
  const id = String(raw?.id || "");
  if (!/^ESRN[A-Z0-9]{20}$/.test(id)) throw new Error("This expense draft isn't valid — ask Sorin to prepare it again.");
  const v = validateExpense(raw);
  if (v.error) throw new Error(v.error);
  const e = v.expense;
  const notes = [e.notes, "Added via Sorin"].filter(Boolean).join(" — ");
  return addExpense({ id, date: e.date, category: e.category, vendor: e.vendor, amount: e.amount, notes });
}

// ---- Changing an existing expense (also draft-and-confirm) -------------------------
const FIELDS = ["amount", "date", "category", "vendor", "notes"];
const view = (e) => ({ id: e.id, date: e.date, category: e.category, vendor: e.vendor, amount: Number(e.amount), notes: e.notes || "" });

/**
 * Whether Sorin may change this expense. Two kinds are tied to other records and
 * are changed where they live: a repair's supplier cost (its parts check) and
 * a cash withdrawal on the Bank account page.
 */
export async function editability(expense) {
  if (String(expense.id).startsWith("BANKEXP_")) return { ok: false, reason: "This expense comes from a cash withdrawal on the Bank account page — change it there." };
  const [linked] = await sql`SELECT id FROM tickets WHERE parts_check_expense_id = ${expense.id} LIMIT 1`;
  if (linked) return { ok: false, reason: `This is the supplier cost of repair #${linked.id} — change it from that repair (Supplier cost).` };
  return { ok: true, reason: "" };
}

/** Recent expenses with their ids, for finding the one to change. */
export async function findExpenses({ query = "", from = "", to = "", limit = 15 } = {}) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const all = await listExpenses();
  const hits = all.filter((e) => {
    if (from && e.date < from) return false;
    if (to && e.date > to) return false;
    const text = [e.vendor, e.category, e.notes, String(e.amount), e.date].join(" ").toLowerCase();
    return words.every((w) => text.includes(w));
  }).slice(0, Math.min(40, limit));
  return Promise.all(hits.map(async (e) => ({ ...view(e), updatedAt: e.updated, ...(await editability(e)) })));
}

/** A draft change: the current values, and what they would become. */
export async function buildUpdateDraft(input) {
  const expense = await getExpense(String(input?.expenseId || "")).catch(() => null);
  if (!expense) return { error: "No expense with that id. Use find_expenses first." };
  const can = await editability(expense);
  if (!can.ok) return { error: can.reason };
  const changes = Object.fromEntries(FIELDS.filter((f) => input?.[f] !== undefined && input[f] !== null && input[f] !== "").map((f) => [f, input[f]]));
  if (!Object.keys(changes).length) return { error: "Say what should change (amount, date, category, who was paid, or notes)." };
  const before = view(expense);
  const v = validateExpense({ ...before, ...changes }, { keepDate: before.date });
  if (v.error) return { error: v.error };
  const after = v.expense;
  const changed = FIELDS.filter((f) => String(after[f]) !== String(before[f]));
  if (!changed.length) return { error: "That's already how the expense is recorded — nothing to change." };
  return { draft: { kind: "update", id: expense.id, updatedAt: expense.updated, before, ...after, changed, categories: EXPENSE_CATEGORIES } };
}

/**
 * Saves a confirmed change. Refused if the expense was changed by anyone
 * since Sorin prepared the draft, or is one of the linked kinds.
 */
export async function saveExpenseUpdate(raw) {
  const expense = await getExpense(String(raw?.id || "")).catch(() => null);
  if (!expense) throw new Error("That expense no longer exists.");
  const can = await editability(expense);
  if (!can.ok) throw new Error(can.reason);
  if (String(raw?.updatedAt || "") !== String(expense.updated || "")) throw new Error("This expense was changed after Sorin prepared the edit. Ask Sorin to prepare it again.");
  const v = validateExpense(raw, { keepDate: expense.date });
  if (v.error) throw new Error(v.error);
  const e = v.expense;
  return updateExpense({ id: expense.id, date: e.date, category: e.category, vendor: e.vendor, amount: e.amount, notes: e.notes });
}

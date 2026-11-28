// Sorin and expenses: Sorin only PREPARES a draft. The expense is recorded when
// a person taps "Save expense" on the card in the chat (action "saveExpense"),
// which goes through the app's normal addExpense — so the cash comes off Cash
// on hand exactly as for an expense entered by hand. Owner sessions only, and
// only where this device may see Accounting.
import { addExpense } from "../expenses.js";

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
export function validateExpense(raw) {
  const amount = Math.round(Number(raw?.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) return { error: "The amount must be more than zero." };
  if (amount > MAX_EXPENSE_AMOUNT) return { error: `TT$${amount.toLocaleString("en-US")} is above the TT$${MAX_EXPENSE_AMOUNT.toLocaleString("en-US")} limit for an expense added from Sorin.` };
  const date = clean(raw?.date, 10) || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + "T00:00:00Z"))) return { error: "The date must be YYYY-MM-DD." };
  const now = Date.parse(today() + "T00:00:00Z");
  if (Date.parse(date + "T00:00:00Z") > now) return { error: "The expense date can't be in the future." };
  if (Date.parse(date + "T00:00:00Z") < now - 366 * 86400000) return { error: "That date is over a year ago — enter older expenses in Accounting." };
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

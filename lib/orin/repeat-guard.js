// One question, saved once. A question is sometimes answered in more than one
// attempt: the quick model struggles and Advanced starts again, an answer that
// named made-up records is redone, or another AI service takes over part-way.
// Whatever an earlier attempt already SAVED is still saved, so the next one must
// not save it again. The instructions say so, but a model can ignore those; this
// is the code that holds it.
//
// Only tools that would add something twice are listed. Setting a status, a
// date or a price to the same value again changes nothing, and draft cards
// save nothing, so those always run.
//
//   same    — the same save as before: never repeated for this question.
//   related — the same kind of save on the same record, worded differently.
//             It may be the same thing reworded or a second one the person did
//             ask for, so it's held back once, showing what's already saved;
//             calling again then goes through.
import { shopToday } from "../cash-counts.js";

const norm = (value) => String(value ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const repairKey = (value) => norm(value).replace(/\s+/g, "");
/** Input as comparable text: key order, capitals, punctuation and empty fields don't matter. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined && value[k] !== "" && value[k] !== null).map((k) => `${k}:${canonical(value[k])}`).join(",")}}`;
  }
  return typeof value === "number" || typeof value === "boolean" ? String(value) : norm(value);
}
const both = (a, b) => !!norm(a) && norm(a) === norm(b);
/** Equal, or one of them wasn't given. */
const agrees = (a, b) => !norm(a) || !norm(b) || norm(a) === norm(b);

// tool → { kind, related(before, now), same?(before, now) }. `same` defaults to identical input.
const RULES = {
  add_repair_note: { kind: "note", related: (a, b) => repairKey(a.repairId) === repairKey(b.repairId) },
  add_lead_note: { kind: "lead note", related: (a, b) => both(a.leadId, b.leadId) },
  book_appointment: { kind: "appointment", related: (a, b) => both(a.client, b.client) },
  create_reminder: { kind: "reminder", related: (a, b) => both(a.title, b.title) || both(a.dueAt, b.dueAt) || both(a.ticketId, b.ticketId) },
  create_lead: { kind: "lead", related: (a, b) => both(a.customerName, b.customerName) || both(a.phone, b.phone) },
  add_supplier_contact: { kind: "supplier contact", related: (a, b) => both(a.company, b.company) },
  add_agenda_task: { kind: "agenda", related: (a, b) => a.day === b.day },
  add_agenda_tasks: { kind: "agenda", related: (a, b) => a.day === b.day },
  // Filling the day again would add the next suggestions on top.
  fill_agenda: { kind: "agenda fill", related: (a, b) => a.day === b.day },
  create_price: { kind: "price", related: () => false },
  create_inventory_item: { kind: "stock item", related: (a, b) => both(a.item, b.item) && both(a.section, b.section) },
  // "Take away 1" twice takes away 2.
  update_inventory: { kind: "stock", related: (a, b) => both(a.item, b.item) },
  // Lines are added, and removed by position, so repeating an edit isn't harmless.
  edit_invoice: { kind: "invoice edit", related: (a, b) => both(a.invoice, b.invoice) },
  send_invoice_email: {
    kind: "invoice email", related: () => false,
    same: (a, b) => both(a.invoice, b.invoice) && agrees(a.to, b.to),
  },
};

const expenseRow = (e = {}) => ({ amount: Math.round(Number(e.amount) * 100), date: e.date || shopToday(), vendor: e.vendor, category: e.category, notes: e.notes, repairId: e.repairId });
const relatedExpense = (a, b) => a.amount === b.amount && a.date === b.date && agrees(a.vendor, b.vendor);
const sameExpense = (a, b) => relatedExpense(a, b) && agrees(a.category, b.category) && agrees(a.notes, b.notes) && agrees(repairKey(a.repairId), repairKey(b.repairId));

export function saveLedger() {
  return { attempt: 0, saved: [] };
}

/** A new attempt at the same question starts: everything saved so far is off limits to it. */
export function nextAttempt(ledger) {
  if (ledger) ledger.attempt++;
}

const SAME_NOTE = "Already saved earlier while answering this same question, so it was NOT saved again. Treat it as done and tell the person it's saved.";
const RELATED_NOTE = "Something like this was already saved earlier while answering this same question (alreadySaved), so nothing was saved now. If it's the same thing in other words, treat it as done and don't save it again. Only if the person asked for this one as well, call the tool again with the same details.";

/**
 * Before a tool saves. Resolves to:
 *   null                  — go ahead as asked
 *   { held }              — don't run it; `held` is the result to give the model
 *   { input, alreadySaved } — run it with only the part that's still to do
 */
export function guardRepeat(name, input, ledger) {
  const earlier = (ledger?.saved || []).filter((entry) => entry.attempt < ledger.attempt);
  if (!earlier.length) return null;
  if (name === "log_expense" || name === "log_expenses") return guardExpenses(name, input, earlier.filter((entry) => entry.kind === "expense"));

  const rule = RULES[name];
  if (!rule) return null;
  const ofKind = earlier.filter((entry) => entry.kind === rule.kind);
  const isSame = rule.same || ((a, b) => canonical(a) === canonical(b));
  const same = ofKind.find((entry) => entry.tool === name && isSame(entry.input, input));
  if (same) return { held: { alreadySaved: same.result, note: SAME_NOTE } };
  const related = ofKind.filter((entry) => !entry.shown && rule.related(entry.input, input));
  if (!related.length) return null;
  for (const entry of related) entry.shown = true;
  return { held: { saved: false, alreadySaved: related.map((entry) => entry.result), note: RELATED_NOTE } };
}

function guardExpenses(name, input, earlier) {
  const wanted = name === "log_expense" ? [input] : input.expenses;
  // Each saved expense answers for one asked-for expense, so two real
  // payments of the same amount still both get recorded.
  const free = [...earlier];
  const take = (test) => {
    const at = free.findIndex(test);
    return at < 0 ? null : free.splice(at, 1)[0];
  };
  const already = [];
  const reworded = [];
  let left = wanted.filter((item) => {
    const hit = take((entry) => sameExpense(entry.row, expenseRow(item)));
    if (hit) already.push(hit.result);
    return !hit;
  });
  left = left.filter((item) => {
    const hit = take((entry) => !entry.shown && relatedExpense(entry.row, expenseRow(item)));
    if (hit) { hit.shown = true; reworded.push(hit.result); }
    return !hit;
  });
  if (!already.length && !reworded.length) return null;
  const alreadySaved = [...already, ...reworded];
  const note = reworded.length ? RELATED_NOTE : SAME_NOTE;
  if (!left.length) return { held: { ...(reworded.length ? { saved: false } : {}), alreadySaved, note } };
  return { input: { ...input, expenses: left }, alreadySaved: { alreadySaved, alreadySavedNote: `These were not saved again. ${note}` } };
}

/** After a tool ran: remembers what it saved. Errors and "nothing sent" results save nothing. */
export function noteSaved(name, input, result, ledger) {
  if (!ledger || !result || typeof result !== "object" || result.error || result.alreadySent || result.unchanged) return;
  if (name === "log_expense" || name === "log_expenses") {
    // What was actually logged, not what was asked for: one that failed may be tried again.
    for (const e of name === "log_expense" ? [result.expense] : result.logged || []) {
      if (!e) continue;
      const asked = name === "log_expense" ? input : input.expenses.find((x) => Number(x.amount) === Number(e.amount) && agrees(x.vendor, e.vendor)) || {};
      ledger.saved.push({ attempt: ledger.attempt, tool: name, kind: "expense", row: expenseRow({ ...e, notes: asked.notes }), result: e });
    }
    return;
  }
  const rule = RULES[name];
  if (!rule) return;
  const { undo, ...shown } = result;
  ledger.saved.push({ attempt: ledger.attempt, tool: name, kind: rule.kind, input, result: { tool: name, asked: input, ...shown } });
}

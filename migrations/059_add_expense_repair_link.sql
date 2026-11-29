-- An expense can be linked to the repair it was spent on (lib/expenses.js),
-- so the Expenses tab can show what was spent on that repair and the profit.
-- '' = not linked. A repair's supplier cost is also linked through
-- tickets.parts_check_expense_id. Additive and nullable-safe; also run,
-- idempotently, by lib/db.js's ensureSchema().
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS ticket_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_expenses_ticket ON expenses (ticket_id) WHERE ticket_id <> '';

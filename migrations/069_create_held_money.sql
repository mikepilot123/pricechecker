-- Money the shop holds but can't spend (lib/held-money.js):
--
-- custom_orders: a customer's payment for a custom order, held for that order
-- until it's spent on the supplier, refunded, or released when the order is
-- done. What's spent on it is the expenses linked by expenses.custom_order_id;
-- refunds are the bank_transactions listed in refunds (each {id, txId}).
--
-- cash_advances: cash handed to a member of staff (to buy parts, run an
-- errand). What they spent is the expenses linked by expenses.cash_advance_id;
-- the change they brought back is in returns. Whatever is left is change still
-- to collect, and isn't in the drawer.
CREATE TABLE IF NOT EXISTS custom_orders (
  id TEXT PRIMARY KEY,
  customer TEXT NOT NULL DEFAULT '',
  item TEXT NOT NULL DEFAULT '',
  ticket_id TEXT NOT NULL DEFAULT '',
  account_type TEXT NOT NULL DEFAULT 'cash' CHECK (account_type IN ('cash', 'bank')),
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deposit_tx_id TEXT,
  refunds JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'closed')),
  closed_at TIMESTAMPTZ,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_custom_orders_open ON custom_orders (status) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS cash_advances (
  id TEXT PRIMARY KEY,
  person TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  given_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  returns JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);

ALTER TABLE expenses ADD COLUMN IF NOT EXISTS custom_order_id TEXT NOT NULL DEFAULT '';
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS cash_advance_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_expenses_custom_order ON expenses (custom_order_id) WHERE custom_order_id <> '';
CREATE INDEX IF NOT EXISTS idx_expenses_cash_advance ON expenses (cash_advance_id) WHERE cash_advance_id <> '';

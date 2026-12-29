-- Every payment a client makes, with its own date, amount and method — the
-- breakdown behind a repair's Amount paid and an invoice's Payment Made.
-- See lib/payment-log.js. Payments made before this table existed are filled
-- in once from the repairs' activity history (lib/payment-log-schema.js).
CREATE TABLE IF NOT EXISTS client_payments (
  id TEXT PRIMARY KEY,
  -- One payment covering several repairs is several rows with one group_id.
  group_id TEXT NOT NULL,
  -- '' for a payment on an invoice that has no repairs (invoice_id says which).
  ticket_id TEXT NOT NULL DEFAULT '',
  invoice_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'payment', -- 'payment', or 'refund' (negative amount)
  amount NUMERIC(12, 2) NOT NULL,
  method TEXT NOT NULL DEFAULT '',      -- 'cash', 'transfer', 'card' (old) or '' (not recorded)
  paid_on DATE,                         -- NULL: paid before dates were kept
  note TEXT NOT NULL DEFAULT '',        -- for staff, never printed on the invoice
  bank_tx_id TEXT,                      -- its entry on the Accounting tab, if any
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_client_payments_ticket ON client_payments (ticket_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_client_payments_invoice ON client_payments (invoice_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_client_payments_group ON client_payments (group_id);

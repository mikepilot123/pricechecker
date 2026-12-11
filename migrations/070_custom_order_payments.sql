-- Custom orders track money set aside for orders on their own: they no longer
-- add payments to Cash on hand or the bank. Supplier payments are kept on the
-- order (each {id, date, vendor, amount, notes}); refunds in refunds now carry
-- their own amount ({id, amount, at, notes}) instead of a bank transaction.
ALTER TABLE custom_orders ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;

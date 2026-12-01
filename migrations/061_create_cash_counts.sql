-- Cash counts: the cash in the drawer, counted at opening and at the end of
-- the day (Accounting → Cash count). One opening and one closing count per
-- business day (Port of Spain); a recount replaces the earlier one.
CREATE TABLE IF NOT EXISTS cash_counts (
  business_date DATE NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('opening', 'closing')),
  amount        NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
  denominations JSONB NOT NULL DEFAULT '{}'::jsonb,
  counted_by    TEXT NOT NULL DEFAULT '',
  notes         TEXT NOT NULL DEFAULT '',
  counted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (business_date, kind)
);

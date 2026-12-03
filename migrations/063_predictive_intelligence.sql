-- Immutable forecast vintages, with outcome assessment after the period closes.
CREATE TABLE IF NOT EXISTS predictive_forecasts (
  basis TEXT NOT NULL,
  period_from DATE NOT NULL,
  period_to DATE NOT NULL,
  cutoff DATE NOT NULL,
  model_version TEXT NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  prediction JSONB NOT NULL,
  assessment JSONB,
  assessed_at TIMESTAMPTZ,
  PRIMARY KEY (basis, period_from, period_to, cutoff, model_version)
);
CREATE INDEX IF NOT EXISTS idx_predictive_forecasts_unassessed
  ON predictive_forecasts (period_to) WHERE assessment IS NULL;

CREATE TABLE IF NOT EXISTS predictive_audit (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  device_id TEXT NOT NULL,
  action TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_versions_predictive_time ON ticket_versions (created_at, ticket_id);

-- Owner strategic intelligence. Access only in authorized server transactions.
CREATE TABLE IF NOT EXISTS orin_intelligence_state (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

CREATE TABLE IF NOT EXISTS orin_intelligence_findings (
      key TEXT PRIMARY KEY,
      detail JSONB NOT NULL,
      detected_at TIMESTAMPTZ NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL,
      resolved_at TIMESTAMPTZ,
      read_at TIMESTAMPTZ,
      saved BOOLEAN NOT NULL DEFAULT false,
      disposition TEXT NOT NULL DEFAULT '',
      feedback TEXT NOT NULL DEFAULT '',
      snoozed_until TIMESTAMPTZ
    );

CREATE TABLE IF NOT EXISTS orin_intelligence_decisions (
      id UUID PRIMARY KEY,
      subject TEXT NOT NULL,
      action TEXT NOT NULL,
      device_id TEXT NOT NULL,
      at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

ALTER TABLE orin_intelligence_state ENABLE ROW LEVEL SECURITY;

ALTER TABLE orin_intelligence_state FORCE ROW LEVEL SECURITY;

ALTER TABLE orin_intelligence_findings ENABLE ROW LEVEL SECURITY;

ALTER TABLE orin_intelligence_findings FORCE ROW LEVEL SECURITY;

ALTER TABLE orin_intelligence_decisions ENABLE ROW LEVEL SECURITY;

ALTER TABLE orin_intelligence_decisions FORCE ROW LEVEL SECURITY;

DO $$
    DECLARE relation TEXT;
    BEGIN
      FOREACH relation IN ARRAY ARRAY['orin_intelligence_state', 'orin_intelligence_findings', 'orin_intelligence_decisions']
      LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = current_schema()
          AND tablename = relation AND policyname = 'orin_intelligence_access') THEN
          EXECUTE format('CREATE POLICY orin_intelligence_access ON %I USING (current_setting(''app.orin_intelligence_access'', true) = ''authorized'')', relation);
        END IF;
        EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', relation);
      END LOOP;
    END $$;

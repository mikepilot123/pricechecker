CREATE TABLE IF NOT EXISTS agenda_items (
  id BIGSERIAL PRIMARY KEY, person TEXT NOT NULL, day DATE NOT NULL,
  kind TEXT NOT NULL, ref_id TEXT, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  position INT NOT NULL, done BOOLEAN NOT NULL DEFAULT FALSE, done_at TIMESTAMPTZ,
  score NUMERIC, reason TEXT NOT NULL DEFAULT '', amount NUMERIC,
  copied_from BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (person, day, copied_from)
);
CREATE UNIQUE INDEX IF NOT EXISTS agenda_reference ON agenda_items(person, day, kind, ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agenda_order ON agenda_items(person, day, position);

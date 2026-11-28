-- Sorin, the business assistant (lib/orin/). Additive only: nothing existing
-- changes. Settings live in app_settings (key 'orin_settings').

-- One row per paid model call. A call reserves its worst-case cost first
-- (status 'reserved'), then settles to the cost of the tokens it actually
-- used, or releases the reservation if it never ran. Monthly spend is the sum
-- of settled costs plus open reservations, so parallel requests can't spend
-- the same remaining budget.
CREATE TABLE IF NOT EXISTS orin_usage (
  id            TEXT PRIMARY KEY,
  period        TEXT NOT NULL,                 -- 'YYYY-MM' in America/Port_of_Spain
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at    TIMESTAMPTZ,
  device_id     TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL DEFAULT 'employee', -- owner | employee
  feature       TEXT NOT NULL DEFAULT 'chat',
  model         TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'reserved', -- reserved | settled | released
  reserved_usd  NUMERIC(12, 6) NOT NULL DEFAULT 0,
  cost_usd      NUMERIC(12, 6) NOT NULL DEFAULT 0,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  conversation_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_orin_usage_period ON orin_usage (period, status);

-- Conversations are private to the device and role that held them: an
-- employee session never sees an owner conversation.
CREATE TABLE IF NOT EXISTS orin_conversations (
  id          TEXT PRIMARY KEY,
  device_id   TEXT NOT NULL DEFAULT '',
  role        TEXT NOT NULL DEFAULT 'employee',
  title       TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_orin_conversations_owner ON orin_conversations (device_id, role, updated_at DESC);

CREATE TABLE IF NOT EXISTS orin_messages (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role            TEXT NOT NULL,               -- user | assistant
  content         TEXT NOT NULL DEFAULT '',
  model           TEXT NOT NULL DEFAULT '',
  cost_usd        NUMERIC(12, 6) NOT NULL DEFAULT 0,
  meta            JSONB NOT NULL DEFAULT '{}'::jsonb,  -- tools used, data periods, links
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_orin_messages_conversation ON orin_messages (conversation_id, id);

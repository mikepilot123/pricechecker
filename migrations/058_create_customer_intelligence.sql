-- Customer Intelligence (lib/ci/): customer conversations from Meta
-- (WhatsApp Business coexistence, Messenger, Instagram) linked to customers
-- and repairs, plus the follow-ups, commitments and opportunities Sorin finds
-- in them. Additive only: nothing existing changes. Settings live in
-- app_settings (key 'ci_settings').

-- One row per connected Meta channel. Access tokens obtained at runtime
-- (WhatsApp Embedded Signup) are stored AES-256-GCM encrypted with a key that
-- lives only in the server environment (META_TOKEN_KEY).
CREATE TABLE IF NOT EXISTS comm_channels (
  id            TEXT PRIMARY KEY,                 -- whatsapp | messenger | instagram
  enabled       BOOLEAN NOT NULL DEFAULT FALSE,   -- sync on/off (owner)
  external_id   TEXT NOT NULL DEFAULT '',         -- phone number ID / page ID / IG account ID
  account_id    TEXT NOT NULL DEFAULT '',         -- WhatsApp messaging account (WABA) ID
  display_name  TEXT NOT NULL DEFAULT '',
  token_enc     TEXT NOT NULL DEFAULT '',
  verified_at   TIMESTAMPTZ,                      -- last time Meta confirmed the connection works
  last_event_at TIMESTAMPTZ,                      -- last signed webhook received
  last_sync_at  TIMESTAMPTZ,
  last_error    TEXT NOT NULL DEFAULT '',
  last_error_at TIMESTAMPTZ,
  state         JSONB NOT NULL DEFAULT '{}'::jsonb, -- import progress, onboarding steps
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A person on one channel (WhatsApp number / business-scoped ID, Messenger
-- PSID, Instagram IGSID), linked to a customer by their phone number only
-- when the match is reliable; uncertain matches wait for a person to confirm.
CREATE TABLE IF NOT EXISTS comm_contacts (
  id                 TEXT PRIMARY KEY,
  channel            TEXT NOT NULL,
  external_id        TEXT NOT NULL,
  phone_key          TEXT NOT NULL DEFAULT '',     -- canonical digits, e.g. 18685551234
  display_name       TEXT NOT NULL DEFAULT '',
  username           TEXT NOT NULL DEFAULT '',
  customer_key       TEXT NOT NULL DEFAULT '',     -- canonical phone of the matched customer
  match_status       TEXT NOT NULL DEFAULT 'unmatched', -- matched | suggested | manual | unmatched | rejected
  match_reason       TEXT NOT NULL DEFAULT '',
  match_candidates   JSONB NOT NULL DEFAULT '[]'::jsonb,
  first_message_at   TIMESTAMPTZ,
  last_message_at    TIMESTAMPTZ,
  last_inbound_at    TIMESTAMPTZ,
  last_outbound_at   TIMESTAMPTZ,
  is_demo            BOOLEAN NOT NULL DEFAULT FALSE,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (channel, external_id)
);
CREATE INDEX IF NOT EXISTS idx_comm_contacts_customer ON comm_contacts (customer_key);
CREATE INDEX IF NOT EXISTS idx_comm_contacts_phone ON comm_contacts (phone_key);
CREATE INDEX IF NOT EXISTS idx_comm_contacts_last ON comm_contacts (last_message_at DESC);

-- Original messages, kept exactly as received (AI summaries live elsewhere).
-- (channel, external_id) is unique, so a webhook delivered twice, an echo of a
-- message also seen in history, or a re-run import never duplicates a message.
CREATE TABLE IF NOT EXISTS comm_messages (
  id           BIGSERIAL PRIMARY KEY,
  channel      TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  contact_id   TEXT NOT NULL,
  direction    TEXT NOT NULL,                     -- in (customer → shop) | out (shop → customer)
  sent_at      TIMESTAMPTZ NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'text',
  body         TEXT NOT NULL DEFAULT '',
  media        JSONB,
  referral     JSONB,                             -- ad / link the conversation came from, if Meta sent it
  origin       TEXT NOT NULL DEFAULT 'webhook',   -- webhook | echo | history | import | demo
  is_demo      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (channel, external_id)
);
CREATE INDEX IF NOT EXISTS idx_comm_messages_contact ON comm_messages (contact_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_comm_messages_sent ON comm_messages (sent_at DESC);

-- Raw webhook deliveries: deduplicated by a hash of the body, kept for
-- retrying failures and for the owner's error review; purged with retention.
CREATE TABLE IF NOT EXISTS comm_events (
  id           TEXT PRIMARY KEY,                  -- sha256 of the raw body
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  source       TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'received',  -- received | processed | failed
  attempts     INTEGER NOT NULL DEFAULT 0,
  error        TEXT NOT NULL DEFAULT '',
  payload      JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_comm_events_status ON comm_events (status, received_at DESC);

-- Conversations a person has linked to a repair by hand.
CREATE TABLE IF NOT EXISTS comm_ticket_links (
  contact_id  TEXT NOT NULL,
  ticket_id   TEXT NOT NULL,
  linked_by   TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (contact_id, ticket_id)
);

-- What Sorin found: follow-ups, commitments and opportunities. Each has a
-- stable dedupe_key, so re-running the analysis updates rather than repeats.
CREATE TABLE IF NOT EXISTS ci_items (
  id               BIGSERIAL PRIMARY KEY,
  kind             TEXT NOT NULL,                 -- followup | commitment | opportunity
  type             TEXT NOT NULL,
  dedupe_key       TEXT NOT NULL UNIQUE,
  contact_id       TEXT NOT NULL DEFAULT '',
  customer_key     TEXT NOT NULL DEFAULT '',
  ticket_id        TEXT NOT NULL DEFAULT '',
  title            TEXT NOT NULL DEFAULT '',
  detail           TEXT NOT NULL DEFAULT '',
  device           TEXT NOT NULL DEFAULT '',
  service          TEXT NOT NULL DEFAULT '',
  quoted_amount    NUMERIC(12, 2),
  est_revenue      NUMERIC(12, 2),
  est_gross_profit NUMERIC(12, 2),
  said_at          TIMESTAMPTZ,
  due_at           TIMESTAMPTZ,
  due_precision    TEXT NOT NULL DEFAULT '',      -- day | approx | none
  last_contact_at  TIMESTAMPTZ,
  priority         INTEGER NOT NULL DEFAULT 2,    -- 1 high · 2 medium · 3 low
  confidence       TEXT NOT NULL DEFAULT 'medium',
  status           TEXT NOT NULL DEFAULT 'open',  -- open | done | dismissed | snoozed | met | missed | won | lost
  snoozed_until    TIMESTAMPTZ,
  assigned_to      TEXT NOT NULL DEFAULT '',
  evidence         JSONB NOT NULL DEFAULT '[]'::jsonb,  -- comm_messages ids
  source           TEXT NOT NULL DEFAULT 'rules', -- rules | ai
  is_demo          BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_at      TIMESTAMPTZ,
  resolved_by      TEXT NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ci_items_open ON ci_items (kind, status, priority);
CREATE INDEX IF NOT EXISTS idx_ci_items_contact ON ci_items (contact_id);

-- Sorin's running summary of one conversation, updated incrementally: only
-- messages after through_message_id are sent to the AI next time.
CREATE TABLE IF NOT EXISTS ci_contact_ai (
  contact_id          TEXT PRIMARY KEY,
  summary             TEXT NOT NULL DEFAULT '',
  facts               JSONB NOT NULL DEFAULT '{}'::jsonb,
  through_message_id  BIGINT NOT NULL DEFAULT 0,
  model               TEXT NOT NULL DEFAULT '',
  cost_usd            NUMERIC(12, 6) NOT NULL DEFAULT 0,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Who looked at, changed, linked, exported or deleted customer conversations.
CREATE TABLE IF NOT EXISTS ci_audit (
  id         BIGSERIAL PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  device_id  TEXT NOT NULL DEFAULT '',
  role       TEXT NOT NULL DEFAULT '',
  action     TEXT NOT NULL,
  target     TEXT NOT NULL DEFAULT '',
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_ci_audit_at ON ci_audit (at DESC);

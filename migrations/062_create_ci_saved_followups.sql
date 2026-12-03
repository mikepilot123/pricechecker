CREATE TABLE IF NOT EXISTS ci_saved_followups (
  contact_id TEXT PRIMARY KEY REFERENCES comm_contacts(id) ON DELETE CASCADE,
  note       TEXT NOT NULL DEFAULT '' CHECK (char_length(note) <= 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A running notes log on each reminder (Reminders → edit a reminder → Notes log),
-- like the one on repairs. reminders.notes stays the reminder's own note.
CREATE TABLE IF NOT EXISTS reminder_notes (
  id BIGSERIAL PRIMARY KEY,
  reminder_id TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_reminder_notes_reminder ON reminder_notes (reminder_id, created_at DESC);

-- Repair notes can be edited (Repairs → a repair's timeline → pencil on a note).
-- updated_at is set when a note's text changes, so the timeline can say "edited".
ALTER TABLE ticket_notes ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

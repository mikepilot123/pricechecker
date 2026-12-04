-- Repairs can carry PDF files (receipts, quotes, diagnostics reports) beside
-- photos and videos: ticket_media.type 'pdf', with the file's own name kept
-- so it shows on the repair's media tile.
ALTER TABLE ticket_media ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';

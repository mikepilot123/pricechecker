-- Payment reminders sent for an invoice, by email or WhatsApp (newest last):
-- [{ via, to: [..], sentAt }]. Emailed ones are also in email_log.
ALTER TABLE custom_invoices ADD COLUMN IF NOT EXISTS reminder_log JSONB NOT NULL DEFAULT '[]'::jsonb;

import { ensureCashSchema } from "./financial/schema.js";
import { ensurePaymentLog } from "./payment-log-schema.js";
import { neon } from "@neondatabase/serverless";
import { ensureIntelligenceSchema } from "./orin/intelligence-schema.js";
import { PRICE_SEEDS } from "./price-seed.js";
import { databaseUrl, inReadOnlyScope, isReadOnlyDeployment, READ_ONLY_MESSAGE, READ_ONLY_SCOPE_MESSAGE } from "./deployment.js";

export { isReadOnlyDeployment, blockWritesOnReadOnlyDeployment, READ_ONLY_MESSAGE, runReadOnly } from "./deployment.js";

// Production and local runs/tests use DATABASE_URL (or POSTGRES_URL) and work
// exactly as before. A preview/development deployment without its own
// PREVIEW_DATABASE_URL is read-only — see lib/deployment.js.

const connectionString = databaseUrl();
if (!connectionString) {
  throw new Error("DATABASE_URL or POSTGRES_URL must be set");
}

// Neon's HTTP-based driver — each query is a single fetch() call, so there's
// no connection pool to exhaust across the many short-lived serverless
// function invocations a low-traffic shop tool like this gets.
const neonSql = neon(connectionString);

// On a read-only deployment each query is sent as a one-query READ ONLY
// transaction (the driver only passes readOnly for transactions), and the
// database's "read-only transaction" error is reworded for staff.
const readOnlyOriginal = new WeakMap();
function readOnlyError(err) {
  if (err && (err.code === "25006" || /read-only transaction/i.test(String(err.message)))) {
    const friendly = new Error(inReadOnlyScope() ? READ_ONLY_SCOPE_MESSAGE : READ_ONLY_MESSAGE);
    friendly.code = "PREVIEW_READ_ONLY";
    return friendly;
  }
  return err;
}
function asReadOnly(query) {
  const run = () => neonSql.transaction([query], { readOnly: true }).then((rows) => rows[0], (err) => { throw readOnlyError(err); });
  const wrapped = {
    [Symbol.toStringTag]: "NeonQueryPromise",
    parameterizedQuery: query.parameterizedQuery,
    opts: query.opts,
    then: (onOk, onErr) => run().then(onOk, onErr),
    catch: (onErr) => run().catch(onErr),
    finally: (onDone) => run().finally(onDone),
  };
  readOnlyOriginal.set(wrapped, query);
  return wrapped;
}

// Same as the driver's tagged-template function in production; read-only
// wrapped on a preview deployment.
export function sql(...args) {
  const query = neonSql(...args);
  return isReadOnlyDeployment() ? asReadOnly(query) : query;
}
sql.transaction = (queries, opts) => {
  if (!isReadOnlyDeployment()) return neonSql.transaction(queries, opts);
  const list = typeof queries === "function" ? queries(neonSql) : queries;
  return neonSql
    .transaction(list.map((q) => readOnlyOriginal.get(q) || q), { ...(opts || {}), readOnly: true })
    .catch((err) => { throw readOnlyError(err); });
};


// Deploys can reach the API before a manual migration is run. Keep these
// additive migrations idempotent so new columns become available safely on
// the first request after deployment as well as through migrations/*.
let schemaPromise;
export function ensureSchema() {
  // Never change the live database's structure or data from a preview.
  if (isReadOnlyDeployment()) return Promise.resolve();
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS repair_cost NUMERIC(12, 2)`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(12, 2)`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS technician TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS inventory_item_key TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS inventory_item_label TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS inventory_section TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS inventory_quantity_delta INTEGER NOT NULL DEFAULT 0`;
      // Pins the month a ticket was first marked "Picked Up" (completed), so
      // the monthly_sales ledger below always credits/adjusts the right
      // month even if a repair-cost correction happens much later. See
      // lib/tickets.js's "Monthly sales ledger" comment for the full design.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sales_month_key TEXT`;
      // Set when a single picked-up repair is deleted and its sale taken back
      // off the ledger — see migrations/041_add_ticket_sales_reversed.sql.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sales_reversed BOOLEAN NOT NULL DEFAULT FALSE`;
      // Powers the "order parts" reminder: set the moment a ticket enters
      // Waiting for Parts, cleared the moment it leaves. parts_ordered is a
      // staff-set flag (a sub-status of Waiting for Parts) that quiets the
      // reminder once parts have actually been ordered. See lib/tickets.js's
      // updateTicket() for the transition logic.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS waiting_for_parts_since TIMESTAMPTZ`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS parts_ordered BOOLEAN NOT NULL DEFAULT FALSE`;
      // Optional promised date for a repair. Tickets older than one day in an
      // active work status also get a shared Reminders entry to prompt a check.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS repair_due_date DATE`;
      // How a repair was paid for, and the card takings row it created — see
      // migrations/026_add_ticket_payment_method.sql and lib/card-payments.js.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS card_payment_id TEXT`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS payment_card_type TEXT NOT NULL DEFAULT ''`;
      // Links a device added to an earlier check-in back to that check-in's
      // ticket — see migrations/036_add_ticket_checkin_group.sql.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS checkin_group TEXT NOT NULL DEFAULT ''`;
      // What the client left with the device (charger, case…) — see
      // migrations/048_add_ticket_accessories.sql.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS accessories TEXT NOT NULL DEFAULT ''`;
      // Device color recorded at check-in — see migrations/060_add_ticket_device_color.sql.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS device_color TEXT NOT NULL DEFAULT ''`;
      // Running total refunded to the client — see
      // migrations/051_add_ticket_refunded_total.sql.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS refunded_total NUMERIC(12, 2) NOT NULL DEFAULT 0`;
      // When a repair was picked up (its 60-day warranty runs from here) and,
      // on a warranty claim, the repair it claims on — see
      // migrations/052_add_warranty_and_device_display.sql.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS picked_up_at TIMESTAMPTZ`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS warranty_of TEXT NOT NULL DEFAULT ''`;
      // The device's id for one "log this repair" attempt, so a retry after a
      // lost answer can't log it twice — see addTicket() in lib/tickets.js and
      // migrations/055_add_ticket_client_request_id.sql.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS client_request_id TEXT`;
      // Parts check on the master device — see lib/parts-check.js and
      // migrations/056_add_ticket_parts_check.sql.
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS parts_check TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS parts_check_at TIMESTAMPTZ`;
      await sql`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS parts_check_expense_id TEXT NOT NULL DEFAULT ''`;
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_client_request_id ON tickets (client_request_id) WHERE client_request_id IS NOT NULL`;
      await sql`
        CREATE TABLE IF NOT EXISTS inventory_movements (
          id BIGSERIAL PRIMARY KEY,
          ticket_id TEXT NOT NULL,
          inventory_item_key TEXT NOT NULL,
          inventory_item_label TEXT NOT NULL DEFAULT '',
          inventory_section TEXT NOT NULL DEFAULT '',
          delta INTEGER NOT NULL,
          reason TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_inventory_movements_ticket ON inventory_movements (ticket_id, created_at DESC)`;
      // One-time-use ledger for the read-only MCP connector's OAuth login
      // (mcp/oauth.js) — every authorization code is single-use per the OAuth
      // spec, enforced here since codes themselves are signed, unstored blobs.
      // Not shop data: nothing else about the connector writes to the database.
      await sql`
        CREATE TABLE IF NOT EXISTS oauth_used_codes (
          jti TEXT PRIMARY KEY,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS technicians (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_technicians_name ON technicians (lower(name))`;
      await sql`
        INSERT INTO technicians (id, name)
        VALUES
          ('TECH_LIANA', 'Liana'),
          ('TECH_MICHAEL', 'Michael'),
          ('TECH_MARCUS', 'Marcus')
        ON CONFLICT (name) DO NOTHING
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS leads (
          id TEXT PRIMARY KEY,
          customer_name TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          email TEXT NOT NULL DEFAULT '',
          device TEXT NOT NULL DEFAULT '',
          issue TEXT NOT NULL DEFAULT '',
          quoted_amount NUMERIC(12, 2),
          source TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'New',
          follow_up_date DATE,
          notes TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_leads_deleted_status ON leads (deleted_at, status)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_leads_follow_up ON leads (follow_up_date)`;
      // A lead used to hold a single free-text "notes" field, overwritten on
      // every edit. This is now a running log — one row per note — so a
      // lead's history isn't lost each time someone updates it.
      await sql`
        CREATE TABLE IF NOT EXISTS lead_notes (
          id BIGSERIAL PRIMARY KEY,
          lead_id TEXT NOT NULL,
          note TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_lead_notes_lead ON lead_notes (lead_id, created_at DESC)`;
      // Internal running note log for tickets — see
      // migrations/022_create_ticket_notes.sql. Deliberately separate from
      // tickets.notes, which is invoice-visible.
      await sql`
        CREATE TABLE IF NOT EXISTS ticket_notes (
          id BIGSERIAL PRIMARY KEY,
          ticket_id TEXT NOT NULL,
          note TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_ticket_notes_ticket ON ticket_notes (ticket_id, created_at DESC)`;
      // Set when a note is edited (migrations/064_ticket_note_edits.sql).
      await sql`ALTER TABLE ticket_notes ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`;
      // Before/after device diagnostics saved against a repair — see
      // lib/diagnostics.js and migrations/046_create_ticket_diagnostics.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS ticket_diagnostics (
          ticket_id TEXT PRIMARY KEY,
          device_type TEXT NOT NULL DEFAULT 'phone',
          before_results JSONB NOT NULL DEFAULT '{}'::jsonb,
          after_results JSONB NOT NULL DEFAULT '{}'::jsonb,
          notes TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_ticket_diagnostics_updated ON ticket_diagnostics (updated_at DESC)`;
      // Inventory row → price list model + repair it supplies — see
      // lib/inventory-links.js and migrations/047_create_inventory_price_links.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS inventory_price_links (
          item_key TEXT PRIMARY KEY,
          model_key TEXT NOT NULL,
          model_name TEXT NOT NULL DEFAULT '',
          repair_type TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_inventory_price_links_model ON inventory_price_links (model_key)`;
      // One-time backfill: carry each lead's old single notes field into the
      // log as its first entry, so nothing written before this feature
      // existed gets lost. Tracked with a dedicated column (rather than
      // "does lead_notes already have a row") and claimed via an UPDATE ...
      // RETURNING, which Postgres row-locks — safe against ensureSchema
      // running concurrently across multiple serverless cold starts, unlike
      // a NOT EXISTS check (two instances can both pass that check before
      // either commits, double-inserting the same note).
      await sql`ALTER TABLE leads ADD COLUMN IF NOT EXISTS legacy_notes_migrated_at TIMESTAMPTZ`;
      const claimed = await sql`
        UPDATE leads
        SET legacy_notes_migrated_at = now()
        WHERE notes <> '' AND legacy_notes_migrated_at IS NULL
        RETURNING id, notes, updated_at
      `;
      for (const row of claimed) {
        await sql`INSERT INTO lead_notes (lead_id, note, created_at) VALUES (${row.id}, ${row.notes}, ${row.updated_at})`;
      }
      // (The one-time cleanup of duplicate backfilled notes runs further
      // down, once app_settings exists to record that it has run.)
      await sql`CREATE INDEX IF NOT EXISTS idx_leads_updated_at ON leads (updated_at DESC)`;
      // Durable month-over-month sales ledger — kept separate from the
      // tickets table so a soft-delete or "Clear all" never erases a past
      // month's recognized revenue. Revenue is credited only for tickets
      // that reach "Picked Up" (matching Completed Repairs), via
      // lib/tickets.js's updateTicket()/rebuildMonthlySales() — never by
      // blindly recomputing from every ticket regardless of status.
      await sql`
        CREATE TABLE IF NOT EXISTS monthly_sales (
          month_key TEXT PRIMARY KEY,
          total_sales NUMERIC(12, 2) NOT NULL DEFAULT 0,
          ticket_count INTEGER NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS ticket_media (
          id BIGSERIAL PRIMARY KEY,
          ticket_id TEXT NOT NULL,
          url TEXT NOT NULL,
          type TEXT NOT NULL DEFAULT 'photo',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_ticket_media_ticket ON ticket_media (ticket_id, created_at DESC)`;
      // New ticket media uploads now go to Cloudflare R2 instead of Vercel
      // Blob (see lib/r2.js, api/media-upload.js). Existing rows default to
      // 'vercel_blob' since that's where those files already live; deleteMedia()
      // in lib/media.js reads this to know which storage API to call.
      await sql`ALTER TABLE ticket_media ADD COLUMN IF NOT EXISTS storage TEXT NOT NULL DEFAULT 'vercel_blob'`;
      await sql`ALTER TABLE ticket_media ADD COLUMN IF NOT EXISTS storage_key TEXT`;
      // PDFs on repairs keep their file name (migrations/067_ticket_media_pdfs.sql).
      await sql`ALTER TABLE ticket_media ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT ''`;
      await sql`
        CREATE TABLE IF NOT EXISTS custom_invoices (
          id TEXT PRIMARY KEY,
          token TEXT NOT NULL UNIQUE,
          ticket_id TEXT NOT NULL DEFAULT '',
          customer_name TEXT NOT NULL DEFAULT '',
          email TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          device TEXT NOT NULL DEFAULT '',
          issues TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          repair_cost NUMERIC(12, 2) NOT NULL DEFAULT 0,
          amount_paid NUMERIC(12, 2) NOT NULL DEFAULT 0,
          currency TEXT NOT NULL DEFAULT 'TTD',
          payload JSONB NOT NULL DEFAULT '{}'::jsonb,
          emailed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_custom_invoices_ticket ON custom_invoices (ticket_id, created_at DESC)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_custom_invoices_token ON custom_invoices (token)`;
      // Zoho-style sequential invoice numbers (INV-000090, …) — see
      // migrations/037_create_invoice_number_seq.sql.
      await sql`CREATE SEQUENCE IF NOT EXISTS invoice_number_seq START WITH 90`;
      // Deleted invoices are hidden, not dropped — see lib/invoices.js deleteInvoice().
      await sql`ALTER TABLE custom_invoices ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`;
      // Zoho Books sync state — see lib/zoho.js and migrations/042_create_zoho_links.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS zoho_links (
          local_type TEXT NOT NULL,
          local_id TEXT NOT NULL,
          zoho_id TEXT,
          zoho_customer_id TEXT,
          label TEXT NOT NULL DEFAULT '',
          synced_hash TEXT NOT NULL DEFAULT '',
          paid_synced NUMERIC(12, 2) NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'syncing',
          last_error TEXT NOT NULL DEFAULT '',
          attempts INTEGER NOT NULL DEFAULT 0,
          synced_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (local_type, local_id)
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_zoho_links_status ON zoho_links (status, updated_at)`;
      await sql`
        CREATE TABLE IF NOT EXISTS zoho_contacts (
          contact_key TEXT PRIMARY KEY,
          zoho_contact_id TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // Invoice email: linked sender mailboxes and a per-invoice sent log —
      // see lib/email.js and migrations/039_create_email_accounts.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS email_accounts (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL DEFAULT 'smtp',
          label TEXT NOT NULL DEFAULT '',
          from_name TEXT NOT NULL DEFAULT '',
          from_email TEXT NOT NULL,
          host TEXT NOT NULL,
          port INTEGER NOT NULL DEFAULT 465,
          secure BOOLEAN NOT NULL DEFAULT TRUE,
          username TEXT NOT NULL DEFAULT '',
          password_enc TEXT NOT NULL DEFAULT '',
          is_default BOOLEAN NOT NULL DEFAULT FALSE,
          last_tested_at TIMESTAMPTZ,
          last_error TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`ALTER TABLE custom_invoices ADD COLUMN IF NOT EXISTS email_log JSONB NOT NULL DEFAULT '[]'::jsonb`;
      // Payment reminders — see migrations/072_invoice_reminders.sql.
      await sql`ALTER TABLE custom_invoices ADD COLUMN IF NOT EXISTS reminder_log JSONB NOT NULL DEFAULT '[]'::jsonb`;
      // Appointments used to live only in each device's localStorage, which
      // meant a booking made on the shop tablet was invisible on a phone and
      // one cleared browser lost the whole schedule. Now shared, like leads.
      await sql`
        CREATE TABLE IF NOT EXISTS appointments (
          id TEXT PRIMARY KEY,
          client TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          device TEXT NOT NULL DEFAULT '',
          issue TEXT NOT NULL DEFAULT '',
          technician TEXT NOT NULL DEFAULT '',
          date DATE NOT NULL,
          time TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'scheduled',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_appointments_date ON appointments (deleted_at, date, time)`;
      // Client-booked collections and whether staff have seen them — see
      // migrations/049_add_appointment_client_booked.sql.
      await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS client_booked_at TIMESTAMPTZ`;
      await sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ`;
      // Same story for expenses — device-local before, shared now.
      await sql`
        CREATE TABLE IF NOT EXISTS expenses (
          id TEXT PRIMARY KEY,
          date DATE NOT NULL,
          category TEXT NOT NULL DEFAULT 'Other',
          vendor TEXT NOT NULL DEFAULT '',
          amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
          notes TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses (deleted_at, date DESC)`;
      // Reminders tab — see migrations/016_create_reminders.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS reminders (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          due_at TIMESTAMPTZ,
          done BOOLEAN NOT NULL DEFAULT FALSE,
          done_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_reminders_open ON reminders (deleted_at, done, due_at)`;
      await sql`CREATE TABLE IF NOT EXISTS agenda_items (
  id BIGSERIAL PRIMARY KEY, person TEXT NOT NULL, day DATE NOT NULL,
  kind TEXT NOT NULL, ref_id TEXT, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  position INT NOT NULL, done BOOLEAN NOT NULL DEFAULT FALSE, done_at TIMESTAMPTZ,
  score NUMERIC, reason TEXT NOT NULL DEFAULT '', amount NUMERIC,
  copied_from BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (person, day, copied_from)
)`;
      await sql`CREATE UNIQUE INDEX IF NOT EXISTS agenda_reference ON agenda_items(person, day, kind, ref_id) WHERE ref_id IS NOT NULL`;
      await sql`CREATE INDEX IF NOT EXISTS agenda_order ON agenda_items(person, day, position)`;
      // The Supplier Contact List tab — see migrations/068_create_supplier_contacts.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS supplier_contacts (
          id TEXT PRIMARY KEY,
          company TEXT NOT NULL,
          contact_name TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          whatsapp TEXT NOT NULL DEFAULT '',
          email TEXT NOT NULL DEFAULT '',
          website TEXT NOT NULL DEFAULT '',
          address TEXT NOT NULL DEFAULT '',
          supplies TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_supplier_contacts_company ON supplier_contacts (lower(company)) WHERE deleted_at IS NULL`;
      // A notes log per reminder — see migrations/065_create_reminder_notes.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS reminder_notes (
          id BIGSERIAL PRIMARY KEY,
          reminder_id TEXT NOT NULL,
          note TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_reminder_notes_reminder ON reminder_notes (reminder_id, created_at DESC)`;
      // See migrations/017_add_reminder_fields.sql.
      await sql`ALTER TABLE reminders ADD COLUMN IF NOT EXISTS assignee TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE reminders ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE reminders ADD COLUMN IF NOT EXISTS ticket_id TEXT`;
      await sql`ALTER TABLE reminders ADD COLUMN IF NOT EXISTS ticket_label TEXT NOT NULL DEFAULT ''`;
      // See migrations/020_add_expense_cash_reclaim.sql. Cash fronted for an
      // expense (typically out of the owner's other business) that has to be
      // collected back; lib/expenses.js mirrors each one into a reminder.
      await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS cash_reclaim BOOLEAN NOT NULL DEFAULT FALSE`;
      await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS reclaim_from TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS reclaim_due_at TIMESTAMPTZ`;
      await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS reclaimed_at TIMESTAMPTZ`;
      // NULL preserves the legacy collected/not-collected state until first edit.
      await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS reclaimed_amount NUMERIC(12, 2)`;
      await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS reclaim_collections JSONB NOT NULL DEFAULT '[]'::jsonb`;
      // The repair an expense was spent on — migrations/059_add_expense_repair_link.sql.
      await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS ticket_id TEXT NOT NULL DEFAULT ''`;
      await sql`CREATE INDEX IF NOT EXISTS idx_expenses_ticket ON expenses (ticket_id) WHERE ticket_id <> ''`;
      await sql`CREATE INDEX IF NOT EXISTS idx_expenses_cash_reclaim ON expenses (deleted_at, cash_reclaim, reclaimed_at)`;
      await sql`ALTER TABLE reminders ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE reminders ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2)`;
      await sql`ALTER TABLE reminders ADD COLUMN IF NOT EXISTS expense_id TEXT`;
      // See migrations/021_add_appointment_reminder_link.sql — every
      // appointment gets a mirrored "coming up" reminder; see
      // lib/appointments.js's syncAppointmentReminder().
      await sql`ALTER TABLE reminders ADD COLUMN IF NOT EXISTS appointment_id TEXT`;
      await sql`CREATE INDEX IF NOT EXISTS idx_reminders_appointment ON reminders (appointment_id) WHERE appointment_id IS NOT NULL`;
      // Shared customer directory — see migrations/014_create_customers.sql
      // and lib/customers.js for how it's kept in sync with tickets.
      await sql`
        CREATE TABLE IF NOT EXISTS customers (
          id          TEXT PRIMARY KEY,
          phone_key   TEXT NOT NULL UNIQUE,
          name        TEXT NOT NULL DEFAULT '',
          phone       TEXT NOT NULL DEFAULT '',
          email       TEXT NOT NULL DEFAULT '',
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_customers_name ON customers (lower(name))`;
      // Parts ordered from suppliers — see migrations/028_create_parts_orders.sql
      // and lib/parts-orders.js. One row per part; batch_id groups rows
      // uploaded from the same PDF (see lib/parts-order-extraction.js).
      await sql`
        CREATE TABLE IF NOT EXISTS parts_orders (
          id                  TEXT PRIMARY KEY,
          batch_id            TEXT NOT NULL,
          vendor              TEXT NOT NULL DEFAULT '',
          part                TEXT NOT NULL,
          quantity            INTEGER NOT NULL DEFAULT 1,
          unit_cost           NUMERIC(12, 2) NOT NULL DEFAULT 0,
          status              TEXT NOT NULL DEFAULT 'ordered',
          ordered_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
          arrived_at          TIMESTAMPTZ,
          customer_id         TEXT,
          customer_name       TEXT NOT NULL DEFAULT '',
          customer_phone      TEXT NOT NULL DEFAULT '',
          ticket_id           TEXT,
          source              TEXT NOT NULL DEFAULT 'manual',
          source_document_url TEXT,
          notes               TEXT NOT NULL DEFAULT '',
          deleted_at          TIMESTAMPTZ,
          created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`ALTER TABLE parts_orders ADD COLUMN IF NOT EXISTS shipment_name TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE parts_orders ADD COLUMN IF NOT EXISTS inventory_item_key TEXT`;
      await sql`ALTER TABLE parts_orders ADD COLUMN IF NOT EXISTS inventory_item_label TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE parts_orders ADD COLUMN IF NOT EXISTS inventory_stocked_quantity INTEGER`;
      await sql`ALTER TABLE parts_orders ADD COLUMN IF NOT EXISTS inventory_stocked_at TIMESTAMPTZ`;
      await sql`ALTER TABLE parts_orders ADD COLUMN IF NOT EXISTS inventory_stock_state TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE parts_orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'pending'`;
      await sql`CREATE INDEX IF NOT EXISTS idx_parts_orders_batch ON parts_orders (batch_id)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_parts_orders_customer ON parts_orders (customer_id)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_parts_orders_ticket ON parts_orders (ticket_id)`;
      // Card takings ledger — see migrations/023_create_card_payments.sql and
      // 024_create_payouts.sql. The shop's card machine is registered to the
      // owner's brother, so every swipe is money sitting in his account until
      // he transfers it across; these two tables track what is owed and what
      // has been collected. State is derived, never stored — lib/card-payments.js.
      await sql`
        CREATE TABLE IF NOT EXISTS card_payments (
          id           TEXT PRIMARY KEY,
          business     TEXT NOT NULL DEFAULT 'jq',
          card_type    TEXT NOT NULL DEFAULT 'debit',
          taken_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
          gross        NUMERIC(12, 2) NOT NULL DEFAULT 0,
          fee          NUMERIC(12, 2) NOT NULL DEFAULT 0,
          settles_at   TIMESTAMPTZ NOT NULL,
          payout_id    TEXT,
          ticket_id    TEXT,
          customer     TEXT NOT NULL DEFAULT '',
          receipt_ref  TEXT NOT NULL DEFAULT '',
          last4        TEXT NOT NULL DEFAULT '',
          notes        TEXT NOT NULL DEFAULT '',
          voided_at    TIMESTAMPTZ,
          void_reason  TEXT NOT NULL DEFAULT '',
          created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at   TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_card_payments_owed ON card_payments (deleted_at, voided_at, payout_id, settles_at)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_card_payments_taken ON card_payments (deleted_at, taken_at DESC)`;
      await sql`CREATE INDEX IF NOT EXISTS idx_card_payments_ticket ON card_payments (ticket_id)`;
      await sql`
        CREATE TABLE IF NOT EXISTS payouts (
          id           TEXT PRIMARY KEY,
          paid_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
          amount       NUMERIC(12, 2) NOT NULL DEFAULT 0,
          method       TEXT NOT NULL DEFAULT '',
          reference    TEXT NOT NULL DEFAULT '',
          notes        TEXT NOT NULL DEFAULT '',
          voided_at    TIMESTAMPTZ,
          void_reason  TEXT NOT NULL DEFAULT '',
          created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at   TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_payouts_paid_at ON payouts (deleted_at, paid_at DESC)`;
      // Actual shop bank balance. Deposits and withdrawals are deliberately a
      // small standalone ledger: card takings remain available in their own
      // detail panel without being mistaken for money already in this account.
      await sql`
        CREATE TABLE IF NOT EXISTS bank_transactions (
          id TEXT PRIMARY KEY,
          occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          kind TEXT NOT NULL CHECK (kind IN ('deposit', 'withdrawal')),
          amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
          category TEXT NOT NULL DEFAULT '',
          reference TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_bank_transactions_date ON bank_transactions (deleted_at, occurred_at DESC)`;
      await sql`ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS expense_id TEXT`;
      await sql`CREATE INDEX IF NOT EXISTS idx_bank_transactions_expense ON bank_transactions (expense_id) WHERE expense_id IS NOT NULL`;
      // Cash on hand tracked in the same ledger as the bank account, kept
      // apart only by this column — a deposit or withdrawal is either one,
      // never both. Existing rows default to 'bank': every transaction ever
      // recorded before this column existed was a bank one, since cash
      // wasn't tracked at all.
      await sql`ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS account_type TEXT NOT NULL DEFAULT 'bank'`;
      // Depositing cash into the bank is one real-world event recorded as two
      // linked rows (a cash withdrawal, a bank deposit) — this column pairs
      // them so editing or deleting one side keeps the other in sync.
      await sql`ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS transfer_id TEXT`;
      // Opening and end-of-day cash counts — see migrations/061_create_cash_counts.sql
      // and lib/cash-counts.js.
      await sql`
        CREATE TABLE IF NOT EXISTS cash_counts (
          business_date DATE NOT NULL,
          kind          TEXT NOT NULL CHECK (kind IN ('opening', 'closing')),
          amount        NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
          denominations JSONB NOT NULL DEFAULT '{}'::jsonb,
          counted_by    TEXT NOT NULL DEFAULT '',
          notes         TEXT NOT NULL DEFAULT '',
          counted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (business_date, kind)
        )
      `;
      // Custom order money and cash given to staff — see
      // migrations/069_create_held_money.sql and lib/held-money.js.
      await sql`
        CREATE TABLE IF NOT EXISTS custom_orders (
          id TEXT PRIMARY KEY,
          customer TEXT NOT NULL DEFAULT '',
          item TEXT NOT NULL DEFAULT '',
          ticket_id TEXT NOT NULL DEFAULT '',
          account_type TEXT NOT NULL DEFAULT 'cash' CHECK (account_type IN ('cash', 'bank')),
          amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
          received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deposit_tx_id TEXT,
          refunds JSONB NOT NULL DEFAULT '[]'::jsonb,
          status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'closed')),
          closed_at TIMESTAMPTZ,
          notes TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_custom_orders_open ON custom_orders (status) WHERE deleted_at IS NULL`;
      await sql`ALTER TABLE custom_orders ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb`;
      await sql`
        CREATE TABLE IF NOT EXISTS cash_advances (
          id TEXT PRIMARY KEY,
          person TEXT NOT NULL DEFAULT '',
          purpose TEXT NOT NULL DEFAULT '',
          amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
          given_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          returns JSONB NOT NULL DEFAULT '[]'::jsonb,
          notes TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at TIMESTAMPTZ
        )
      `;
      await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS custom_order_id TEXT NOT NULL DEFAULT ''`;
      await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS cash_advance_id TEXT NOT NULL DEFAULT ''`;
      await sql`CREATE INDEX IF NOT EXISTS idx_expenses_custom_order ON expenses (custom_order_id) WHERE custom_order_id <> ''`;
      await sql`CREATE INDEX IF NOT EXISTS idx_expenses_cash_advance ON expenses (cash_advance_id) WHERE cash_advance_id <> ''`;
      // Shared settings — see migrations/025_create_app_settings.sql and
      // lib/settings.js. Backs the card-machine fee rates, which staff need to
      // change themselves and every device has to agree on.
      await sql`
        CREATE TABLE IF NOT EXISTS app_settings (
          key        TEXT PRIMARY KEY,
          value      JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // Predictive analytics — see migrations/063_predictive_intelligence.sql.
      await sql`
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
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_predictive_forecasts_unassessed ON predictive_forecasts (period_to) WHERE assessment IS NULL`;
      await sql`
        CREATE TABLE IF NOT EXISTS predictive_audit (
          id BIGSERIAL PRIMARY KEY,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          device_id TEXT NOT NULL,
          action TEXT NOT NULL,
          details JSONB NOT NULL DEFAULT '{}'::jsonb
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_versions_predictive_time ON ticket_versions (created_at, ticket_id)`;
      // Saves that failed, kept so they leave a lasting trace (Vercel's logs
      // only last an hour) — see lib/save-failures.js and
      // migrations/054_create_save_failures.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS save_failures (
          id         BIGSERIAL PRIMARY KEY,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          route      TEXT NOT NULL DEFAULT '',
          method     TEXT NOT NULL DEFAULT '',
          action     TEXT NOT NULL DEFAULT '',
          source     TEXT NOT NULL DEFAULT 'server',
          error      TEXT NOT NULL DEFAULT '',
          body       JSONB NOT NULL DEFAULT '{}'::jsonb,
          device_id  TEXT NOT NULL DEFAULT ''
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_save_failures_created ON save_failures (created_at DESC)`;
      // Sorin, the business assistant — see migrations/057_create_orin.sql
      // and lib/orin/. Additive tables only.
      await sql`
        CREATE TABLE IF NOT EXISTS orin_usage (
          id TEXT PRIMARY KEY,
          period TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          settled_at TIMESTAMPTZ,
          device_id TEXT NOT NULL DEFAULT '',
          role TEXT NOT NULL DEFAULT 'employee',
          feature TEXT NOT NULL DEFAULT 'chat',
          model TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'reserved',
          reserved_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
          cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          conversation_id TEXT NOT NULL DEFAULT ''
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_orin_usage_period ON orin_usage (period, status)`;
      await sql`
        CREATE TABLE IF NOT EXISTS orin_conversations (
          id TEXT PRIMARY KEY,
          device_id TEXT NOT NULL DEFAULT '',
          role TEXT NOT NULL DEFAULT 'employee',
          title TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_orin_conversations_owner ON orin_conversations (device_id, role, updated_at DESC)`;
      await sql`
        CREATE TABLE IF NOT EXISTS orin_messages (
          id BIGSERIAL PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL DEFAULT '',
          cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
          meta JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_orin_messages_conversation ON orin_messages (conversation_id, id)`;
      await ensureIntelligenceSchema(sql);
      await ensureCashSchema(sql);
      // Customer Intelligence — see migrations/058_create_customer_intelligence.sql
      // and lib/ci/. Additive tables only.
      await sql`
        CREATE TABLE IF NOT EXISTS comm_channels (
          id            TEXT PRIMARY KEY,
          enabled       BOOLEAN NOT NULL DEFAULT FALSE,
          external_id   TEXT NOT NULL DEFAULT '',
          account_id    TEXT NOT NULL DEFAULT '',
          display_name  TEXT NOT NULL DEFAULT '',
          token_enc     TEXT NOT NULL DEFAULT '',
          verified_at   TIMESTAMPTZ,
          last_event_at TIMESTAMPTZ,
          last_sync_at  TIMESTAMPTZ,
          last_error    TEXT NOT NULL DEFAULT '',
          last_error_at TIMESTAMPTZ,
          state         JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS comm_contacts (
          id                 TEXT PRIMARY KEY,
          channel            TEXT NOT NULL,
          external_id        TEXT NOT NULL,
          phone_key          TEXT NOT NULL DEFAULT '',
          display_name       TEXT NOT NULL DEFAULT '',
          username           TEXT NOT NULL DEFAULT '',
          customer_key       TEXT NOT NULL DEFAULT '',
          match_status       TEXT NOT NULL DEFAULT 'unmatched',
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
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_comm_contacts_customer ON comm_contacts (customer_key)
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_comm_contacts_phone ON comm_contacts (phone_key)
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_comm_contacts_last ON comm_contacts (last_message_at DESC)
      `;
      // Staff's saved follow-ups — see migrations/062_create_ci_saved_followups.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS ci_saved_followups (
          contact_id TEXT PRIMARY KEY REFERENCES comm_contacts(id) ON DELETE CASCADE,
          note       TEXT NOT NULL DEFAULT '' CHECK (char_length(note) <= 1000),
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS comm_messages (
          id           BIGSERIAL PRIMARY KEY,
          channel      TEXT NOT NULL,
          external_id  TEXT NOT NULL,
          contact_id   TEXT NOT NULL,
          direction    TEXT NOT NULL,
          sent_at      TIMESTAMPTZ NOT NULL,
          kind         TEXT NOT NULL DEFAULT 'text',
          body         TEXT NOT NULL DEFAULT '',
          media        JSONB,
          referral     JSONB,
          origin       TEXT NOT NULL DEFAULT 'webhook',
          is_demo      BOOLEAN NOT NULL DEFAULT FALSE,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (channel, external_id)
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_comm_messages_contact ON comm_messages (contact_id, sent_at)
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_comm_messages_sent ON comm_messages (sent_at DESC)
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS comm_events (
          id           TEXT PRIMARY KEY,
          received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          source       TEXT NOT NULL DEFAULT '',
          status       TEXT NOT NULL DEFAULT 'received',
          attempts     INTEGER NOT NULL DEFAULT 0,
          error        TEXT NOT NULL DEFAULT '',
          payload      JSONB NOT NULL DEFAULT '{}'::jsonb
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_comm_events_status ON comm_events (status, received_at DESC)
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS comm_ticket_links (
          contact_id  TEXT NOT NULL,
          ticket_id   TEXT NOT NULL,
          linked_by   TEXT NOT NULL DEFAULT '',
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (contact_id, ticket_id)
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS ci_items (
          id               BIGSERIAL PRIMARY KEY,
          kind             TEXT NOT NULL,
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
          due_precision    TEXT NOT NULL DEFAULT '',
          last_contact_at  TIMESTAMPTZ,
          priority         INTEGER NOT NULL DEFAULT 2,
          confidence       TEXT NOT NULL DEFAULT 'medium',
          status           TEXT NOT NULL DEFAULT 'open',
          snoozed_until    TIMESTAMPTZ,
          assigned_to      TEXT NOT NULL DEFAULT '',
          evidence         JSONB NOT NULL DEFAULT '[]'::jsonb,
          source           TEXT NOT NULL DEFAULT 'rules',
          is_demo          BOOLEAN NOT NULL DEFAULT FALSE,
          resolved_at      TIMESTAMPTZ,
          resolved_by      TEXT NOT NULL DEFAULT '',
          created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_ci_items_open ON ci_items (kind, status, priority)
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_ci_items_contact ON ci_items (contact_id)
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS ci_contact_ai (
          contact_id          TEXT PRIMARY KEY,
          summary             TEXT NOT NULL DEFAULT '',
          facts               JSONB NOT NULL DEFAULT '{}'::jsonb,
          through_message_id  BIGINT NOT NULL DEFAULT 0,
          model               TEXT NOT NULL DEFAULT '',
          cost_usd            NUMERIC(12, 6) NOT NULL DEFAULT 0,
          updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS ci_audit (
          id         BIGSERIAL PRIMARY KEY,
          at         TIMESTAMPTZ NOT NULL DEFAULT now(),
          device_id  TEXT NOT NULL DEFAULT '',
          role       TEXT NOT NULL DEFAULT '',
          action     TEXT NOT NULL,
          target     TEXT NOT NULL DEFAULT '',
          detail     JSONB NOT NULL DEFAULT '{}'::jsonb
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS idx_ci_audit_at ON ci_audit (at DESC)
      `;
      // One-time cleanup of the duplicate notes an earlier version of the
      // lead-notes backfill (above) let through. It used to run on EVERY cold
      // start, and its second rule deletes any older note with the same text
      // as a newer one on the same lead — so a genuine repeated note ("Called,
      // no answer" on two days) was silently deleted. Now it runs once,
      // recorded in app_settings; already-cleaned databases just skip it.
      const dedupeClaim = await sql`
        INSERT INTO app_settings (key, value) VALUES ('lead_notes_dedupe_done', ${JSON.stringify({ at: new Date().toISOString() })}::jsonb)
        ON CONFLICT (key) DO NOTHING
        RETURNING key
      `;
      if (dedupeClaim.length) {
        await sql`
          DELETE FROM lead_notes a
          USING lead_notes b
          WHERE a.lead_id = b.lead_id AND a.note = b.note AND a.created_at = b.created_at AND a.id > b.id
        `;
        await sql`
          DELETE FROM lead_notes old
          USING lead_notes keep
          WHERE old.lead_id = keep.lead_id
            AND btrim(old.note) = btrim(keep.note)
            AND (old.created_at < keep.created_at OR (old.created_at = keep.created_at AND old.id < keep.id))
        `;
      }
      // Price catalog — see migrations/015_create_price_catalog.sql and
      // lib/prices.js. Layers over the published Google Sheet the Prices tab
      // reads, and backs the Settings price editor.
      await sql`
        CREATE TABLE IF NOT EXISTS price_models (
          id          TEXT PRIMARY KEY,
          model_key   TEXT NOT NULL UNIQUE,
          name        TEXT NOT NULL,
          brand       TEXT NOT NULL DEFAULT '',
          sort_order  INTEGER NOT NULL DEFAULT 0,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at  TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_price_models_sort ON price_models (sort_order, lower(name))`;
      await sql`
        CREATE TABLE IF NOT EXISTS price_entries (
          id          BIGSERIAL PRIMARY KEY,
          model_id    TEXT NOT NULL REFERENCES price_models (id) ON DELETE CASCADE,
          repair_type TEXT NOT NULL,
          value       TEXT NOT NULL DEFAULT '',
          created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (model_id, repair_type)
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_price_entries_model ON price_entries (model_id)`;
      // Shared saved searches in the Prices tab. Staff can pin the common
      // questions they answer every day, and clicks keep the most-used ones
      // bubbling up for everyone.
      await sql`
        CREATE TABLE IF NOT EXISTS price_common_searches (
          id           TEXT PRIMARY KEY,
          query        TEXT NOT NULL,
          query_key    TEXT NOT NULL UNIQUE,
          label        TEXT NOT NULL DEFAULT '',
          use_count    INTEGER NOT NULL DEFAULT 0,
          last_used_at TIMESTAMPTZ,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
          deleted_at   TIMESTAMPTZ
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_price_common_searches_active ON price_common_searches (deleted_at, use_count DESC, last_used_at DESC, updated_at DESC)`;
      // One row per Prices search, with its time — price_common_searches only
      // keeps an all-time count. Powers Smart restock's "searched N× in the
      // last 30 days". See migrations/040_create_price_search_events.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS price_search_events (
          id         BIGSERIAL PRIMARY KEY,
          query_key  TEXT NOT NULL,
          query      TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`CREATE INDEX IF NOT EXISTS idx_price_search_events_created ON price_search_events (created_at DESC)`;
      // One row per registered browser, for Settings → Devices. See
      // migrations/044_create_devices.sql.
      await sql`
        CREATE TABLE IF NOT EXISTS devices (
          id              TEXT PRIMARY KEY,
          name            TEXT NOT NULL DEFAULT '',
          user_agent      TEXT NOT NULL DEFAULT '',
          hidden_sections TEXT[] NOT NULL DEFAULT '{}',
          created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
          last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      // What a device is for ("backup" for the nightly backup). See
      // migrations/045_add_device_purpose.sql.
      await sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT ''`;
      // Hide the "waiting on parts" notice on this device's repair cards —
      // migrations/052_add_warranty_and_device_display.sql.
      await sql`ALTER TABLE devices ADD COLUMN IF NOT EXISTS hide_parts_alert BOOLEAN NOT NULL DEFAULT FALSE`;
      // "Drop by Ainsley" became two statuses; repairs still on the old one
      // move to "Being Repaired by Ainsley" — migrations/053_split_ainsley_status.sql.
      await sql`UPDATE tickets SET status = 'Being Repaired by Ainsley', updated_at = now() WHERE status = 'Drop by Ainsley'`;
      // Picked-up repairs from before picked_up_at existed: when they were
      // picked up, from the activity log. Only touches rows still missing it.
      await sql`
        UPDATE tickets t
        SET picked_up_at = COALESCE(
          (SELECT max(v.created_at) FROM ticket_versions v
           WHERE v.ticket_id = t.id AND v.change_summary LIKE '%→ Picked Up%'),
          t.created_at)
        WHERE t.status = 'Picked Up' AND t.picked_up_at IS NULL
      `;
      // Pixel and Samsung A-series prices ship as seed data (lib/price-seed.js):
      // Pixel because that tab was never wired into the sheet CSV list the
      // Prices tab reads, Samsung A-series from the shop's screen price list.
      // DO NOTHING on both conflicts: once a price is edited in the app, or a
      // model deleted, the seed must never overwrite or resurrect it. Two
      // batched statements per line-up, since this runs on every cold start.
      for (const seed of PRICE_SEEDS) {
        const keys = seed.models.map((model) => model.name.trim().toLowerCase().replace(/\s+/g, " "));
        const ids = keys.map((key) => "PM:" + key);
        await sql`
          INSERT INTO price_models (id, model_key, name, brand, sort_order)
          SELECT id, model_key, name, ${seed.brand}, sort_order
          FROM unnest(${ids}::text[], ${keys}::text[], ${seed.models.map((model) => model.name)}::text[],
                      ${seed.models.map((_, i) => String(seed.sortBase + i))}::int[])
            AS seed (id, model_key, name, sort_order)
          ON CONFLICT (model_key) DO NOTHING
        `;
        const entries = seed.models.flatMap((model, i) =>
          Object.entries(model.entries).map(([repairType, value]) => [ids[i], repairType, value]));
        await sql`
          INSERT INTO price_entries (model_id, repair_type, value)
          SELECT model_id, repair_type, value
          FROM unnest(${entries.map((e) => e[0])}::text[], ${entries.map((e) => e[1])}::text[],
                      ${entries.map((e) => e[2])}::text[])
            AS seed (model_id, repair_type, value)
          ON CONFLICT (model_id, repair_type) DO NOTHING
        `;
      }
      // One-time: Apple Watches were filed under three categories ("Apple",
      // "Apple Watch", "Apple watch"). They become one, "Apple Watch"; any other
      // Apple device under "Apple" stays. Recorded in app_settings with what each
      // model was filed under, so a later re-filing by hand is never undone.
      await sql`
        WITH moving AS (
          SELECT id, name, brand FROM price_models
          WHERE brand <> 'Apple Watch'
            AND (lower(regexp_replace(btrim(brand), '\\s+', ' ', 'g')) = 'apple watch'
              OR (lower(btrim(brand)) = 'apple' AND name !~* '(mac|iphone|ipad|ipod|airpod|airtag|homepod|pencil|vision|apple tv)'))
        ), claim AS (
          INSERT INTO app_settings (key, value)
          SELECT 'apple_watch_category_merged', jsonb_build_object('at', now(), 'previous', COALESCE((SELECT jsonb_object_agg(name, brand) FROM moving), '{}'::jsonb))
          ON CONFLICT (key) DO NOTHING
          RETURNING key
        )
        UPDATE price_models SET brand = 'Apple Watch', updated_at = now()
        WHERE id IN (SELECT id FROM moving) AND EXISTS (SELECT 1 FROM claim)
      `;
      // Dated client payments — see migrations/073_create_client_payments.sql.
      await ensurePaymentLog(sql);
    })();
  }
  return schemaPromise;
}

/** @deprecated use ensureSchema */
export function ensurePaymentFields() {
  return ensureSchema();
}

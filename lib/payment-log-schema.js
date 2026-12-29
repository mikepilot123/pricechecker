// Creates the client payments table (migrations/073_create_client_payments.sql)
// and, once, fills it in from what's already recorded: each repair's activity
// history says when its Amount paid changed and to what, and the Accounting
// tab's "Repair #…" entries say how it was paid.

const SHOP_TIME_ZONE = "America/Port_of_Spain";
const BACKFILL_KEY = "client_payments_backfilled";
const cents = (v) => Math.round((Number(String(v ?? "").replace(/[^0-9.-]/g, "")) || 0) * 100);
const shopDay = (value) => new Date(value).toLocaleDateString("en-CA", { timeZone: SHOP_TIME_ZONE });

export async function ensurePaymentLog(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS client_payments (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      ticket_id TEXT NOT NULL DEFAULT '',
      invoice_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'payment',
      amount NUMERIC(12, 2) NOT NULL,
      method TEXT NOT NULL DEFAULT '',
      paid_on DATE,
      note TEXT NOT NULL DEFAULT '',
      bank_tx_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      deleted_at TIMESTAMPTZ
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_client_payments_ticket ON client_payments (ticket_id) WHERE deleted_at IS NULL`;
  await sql`CREATE INDEX IF NOT EXISTS idx_client_payments_invoice ON client_payments (invoice_id) WHERE deleted_at IS NULL`;
  await sql`CREATE INDEX IF NOT EXISTS idx_client_payments_group ON client_payments (group_id)`;
  const done = await sql`SELECT key FROM app_settings WHERE key = ${BACKFILL_KEY}`;
  if (done.length) return;
  // The app must still open if this can't finish; the next start tries again.
  try { await backfill(sql); } catch (err) { console.error("Filling in past client payments failed:", err); }
}

async function backfill(sql) {
  const [tickets, changes, bank, invoices] = await Promise.all([
    sql`SELECT id, amount_paid, payment_method FROM tickets`,
    sql`
      SELECT ticket_id, version_number, created_at, change_summary, paid FROM (
        SELECT ticket_id, version_number, created_at, change_summary, snapshot->>'amountPaid' AS paid,
               lag(snapshot->>'amountPaid') OVER (PARTITION BY ticket_id ORDER BY version_number) AS prev
        FROM ticket_versions
      ) v
      WHERE paid IS DISTINCT FROM prev
      ORDER BY ticket_id, version_number
    `,
    sql`
      SELECT id, occurred_at, kind, account_type, amount, reference FROM bank_transactions
      WHERE reference LIKE 'Repair #%' AND deleted_at IS NULL
    `,
    // Invoices with no repairs keep only a total, so their date isn't known.
    sql`
      SELECT id, amount_paid FROM custom_invoices
      WHERE deleted_at IS NULL AND amount_paid > 0 AND ticket_id = ''
        AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(payload->'ticketIds') = 'array' THEN payload->'ticketIds' END), 0) = 0
    `,
  ]);
  const byTicket = (rows, key) => {
    const map = new Map();
    for (const row of rows) map.set(key(row), [...(map.get(key(row)) || []), row]);
    return map;
  };
  const changesOf = byTicket(changes, (r) => r.ticket_id);
  const bankOf = byTicket(bank, (r) => r.reference.slice("Repair #".length));
  const rows = [
    ...tickets.flatMap((t) => paymentsFromHistory(t, changesOf.get(t.id) || [], bankOf.get(t.id) || [])),
    ...invoices.map((i) => ({ id: `BF_${i.id}`, ticket_id: "", invoice_id: i.id, kind: "payment", amount: Number(i.amount_paid), method: "", paid_on: null, note: "", bank_tx_id: null, created_at: null })),
  ];
  // One statement, so two servers starting together can't both fill it in.
  await sql`
    WITH claim AS (
      INSERT INTO app_settings (key, value)
      VALUES (${BACKFILL_KEY}, jsonb_build_object('at', now(), 'rows', ${rows.length}::int))
      ON CONFLICT (key) DO NOTHING
      RETURNING key
    )
    INSERT INTO client_payments (id, group_id, ticket_id, invoice_id, kind, amount, method, paid_on, note, bank_tx_id, created_at)
    SELECT r.id, r.id, r.ticket_id, r.invoice_id, r.kind, r.amount, r.method, r.paid_on, r.note, r.bank_tx_id, COALESCE(r.created_at, now())
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS r(id text, ticket_id text, invoice_id text, kind text, amount numeric, method text, paid_on date, note text, bank_tx_id text, created_at timestamptz)
    WHERE EXISTS (SELECT 1 FROM claim)
      AND NOT EXISTS (SELECT 1 FROM client_payments p WHERE p.ticket_id = r.ticket_id AND p.invoice_id = r.invoice_id)
    ON CONFLICT (id) DO NOTHING
  `;
}

/** One repair's dated payments, rebuilt from its history. Exported for the tests. */
export function paymentsFromHistory(ticket, changes, bankRows) {
  const rows = [];
  // A lowered amount is a correction: it comes off the latest payments.
  const takeOff = (amount) => {
    for (let i = rows.length - 1; i >= 0 && amount > 0; i--) {
      if (rows[i].kind !== "payment") continue;
      const take = Math.min(rows[i].cents, amount);
      rows[i].cents -= take;
      amount -= take;
      if (!rows[i].cents) rows.splice(i, 1);
    }
  };
  let paid = 0;
  for (const change of changes) {
    const next = cents(change.paid);
    const delta = next - paid;
    paid = next;
    if (!delta) continue;
    const refund = /Refunded TT\$[\d.]+ by (cash|bank transfer) — ([^;]*)/.exec(change.change_summary || "");
    if (delta < 0 && !refund) { takeOff(-delta); continue; }
    rows.push({
      cents: delta, kind: delta < 0 ? "refund" : "payment", at: change.created_at, paid_on: shopDay(change.created_at),
      method: refund && delta < 0 ? (refund[1] === "cash" ? "cash" : "transfer") : "", note: refund && delta < 0 ? refund[2].trim() : "",
    });
  }
  const missing = cents(ticket.amount_paid) - paid;
  if (missing > 0) rows.unshift({ cents: missing, kind: "payment", at: null, paid_on: null, method: "", note: "" });
  else if (missing < 0) takeOff(-missing);

  const free = [...bankRows];
  for (const row of rows) {
    if (!row.at) continue;
    const i = free.findIndex((b) => cents(b.amount) === Math.abs(row.cents) && (b.kind === "deposit") === (row.kind === "payment")
      && Math.abs(new Date(b.occurred_at) - new Date(row.at)) < 2 * 86_400_000);
    if (i < 0) continue;
    const [entry] = free.splice(i, 1);
    row.bank_tx_id = entry.id;
    row.method = entry.account_type === "cash" ? "cash" : "transfer";
  }
  // The repair's "Paid by" is how the latest payment was made.
  const last = rows.filter((r) => r.kind === "payment").pop();
  if (last && !last.method) last.method = ticket.payment_method || "";
  return rows.map((r, i) => ({
    id: `BF_${ticket.id}_${i + 1}`, ticket_id: ticket.id, invoice_id: "", kind: r.kind, amount: r.cents / 100,
    method: r.method, paid_on: r.paid_on, note: r.note, bank_tx_id: r.bank_tx_id || null, created_at: r.at || null,
  }));
}

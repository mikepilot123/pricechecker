# Sorin — Phase 0 audit and implementation plan

Status: Phase 0 complete; Phase 1 (secure foundation) implemented on branch
`ccr-d1668e25-j04g74` (see "Phase 1 report" at the end).

All figures are TTD and times America/Port_of_Spain unless stated.

---

## 1. The existing application (what Sorin builds on)

- **Front end:** a static single-page app (`index.html` + vanilla JS modules in
  `assets/`), served from GitHub Pages / Vercel, installable as a PWA (`sw.js`).
- **Back end:** Vercel serverless functions in `api/` (9 today; Hobby allows 12).
  `api/intake.js` is the main dispatcher (≈150 `action`s); others cover prices,
  inventory, invoices, leads, media upload, parts-order PDFs and an MCP server.
- **Data:** Neon Postgres (`lib/db.js` `ensureSchema` + `migrations/*.sql`), the
  shop's Google Sheets (prices, inventory stock), Vercel Blob / R2 (media), Zoho
  (accounting sync, optional).
- **Security:** team PIN → signed per-browser credential (`lib/security.js`);
  per-device hidden sections (`invoiceFigures`, `dashboard`, `targets`,
  `accounting`, `partsOrders` — `lib/devices.js`); owner PIN
  (`lib/owner-pin.js`, rate-limited with the team PIN); master device; backup
  device is read-only; preview deployments are read-only (`lib/deployment.js`).
- **Reliability:** nightly encrypted backups, failed-save log, duplicate-safe
  adds (`client_request_id`), `ticketsVersion` change polling.

## 2. Business data map

| Area | Tables / source | Key fields | Relationships |
|---|---|---|---|
| Repairs | `tickets` | status, device, issues, repair_cost, amount_paid, refunded_total, payment_method, technician, created_at, updated_at, picked_up_at, waiting_for_parts_since, warranty_of, inventory_item_key/label, parts_check (+expense id), checkin_group | → customers (by phone/name), invoices, parts_orders.ticket_id, inventory_movements.ticket_id, expenses (parts check), card_payments.ticket_id |
| Repair history | `ticket_versions`, `ticket_notes`, `ticket_diagnostics`, `ticket_media` | every change with timestamp + summary ("Status: A → B"), notes, diagnostics | time-in-status can be reconstructed from versions |
| Customers | `customers`, tickets | name, phone, email | repeat customers via phone |
| Leads | `leads`, `lead_notes` | source, status, quoted_amount, follow_up_date, created/updated | **no link to the ticket a lead became** |
| Appointments | `appointments` | type (incl. collection bookings), date, ticket link for collections | |
| Invoices | `custom_invoices` | total, amount paid, ticket ids (payload) | ↔ tickets payment sync |
| Prices | `price_models`, `price_entries` (from the Google Sheet), `price_search_events` | model, repair, price; every price search with time | search events = **demand signal** (incl. searches that never became repairs) |
| Inventory | Google Sheet (stock), `inventory_movements`, `inventory_price_links` | section, item, quality, quantity; per-repair consumption with time | movements ↔ tickets |
| Parts orders | `parts_orders` | vendor, part, quantity, unit_cost, ordered_at, arrived_at, status, payment_status, ticket_id, inventory link | supplier lead time = arrived_at − ordered_at |
| Expenses | `expenses` | date, category, vendor, amount, cash-reclaim fields | ↔ parts check (repair), ↔ CASHEXP_ cash ledger rows, ↔ BANKEXP_ bank rows |
| Money | `bank_transactions` (bank + cash), `card_payments`, `payouts`, `monthly_sales` | deposits/withdrawals, card takings + fees + settlement, monthly sales roll-up | repair payments auto-deposit (cash/transfer); card via card_payments |
| Team | `technicians`, `devices`, `reminders` | | |

## 3. Reusable functionality

- `lib/tickets.js` listTickets/getTicketById (+ history), `lib/parts-check.js`
  (pending expenses, supplier cost, suppliers), `lib/expenses.js`,
  `lib/bank-transactions.js` (`bankAccountSummary`), `lib/card-payments.js`
  (`accountSummary`), `lib/leads.js`, `lib/appointments.js`,
  `lib/reminders.js`, `lib/inventory.js` (`listInventory`), `lib/prices.js`
  (`listPriceModels`, `searchDemand`), `lib/parts-orders.js`.
- `mcp/tools.js` already implements read tools (repairs, customers, inventory,
  orders, supplier prices, margin calculations) — Sorin's tools follow the same
  shapes but run in-process with device/owner permission checks, and **only
  read** (the MCP write tools are not exposed to Sorin).
- Security helpers: `checkPin`, `checkOwnerPin`, `deviceIdForCredential`,
  `effectiveHidden`, `isMasterDevice`.

## 4. Metrics available now (reliable)

- Repairs received / completed / cancelled / no-fix per period; work in
  progress by status; ages; overdue repairs (repair_due_date).
- Revenue billed (repair_cost of picked-up repairs), cash collected
  (amount_paid), refunds (refunded_total), outstanding balances
  (repair_cost − amount_paid on unfinished/checked-out work).
- Turnaround: created → picked_up_at (median/mean); time in each status from
  `ticket_versions`.
- Parts-waiting time (waiting_for_parts_since; status history).
- Expenses by category / vendor / month; cash and bank balances and monthly
  flow; card fees.
- Direct costs per repair where confirmed through Pending expenses
  (parts_check: stock / supplier expense / none) → **gross profit on confirmed
  repairs**.
- Technician workload (assigned, completed, turnaround).
- Warranty claims (`warranty_of`) and rate per original repair.
- Lead counts, status mix, quoted amounts, follow-ups overdue, by source.
- Price-search demand by model/repair (`price_search_events`).
- Supplier lead times and unit costs (`parts_orders`).
- Stock levels and consumption velocity (`inventory_movements`).

## 5. Missing or unreliable metrics

| Metric | Why | Smallest fix |
|---|---|---|
| Gross profit on **all** repairs | direct cost only known once the parts check is answered; stock parts have no cost | keep using Pending expenses; add unit cost to the inventory sheet (one column) |
| Lead → repair conversion | leads aren't linked to the ticket they became | "Converted to repair #…" link when a lead is checked in |
| Quote rejection / cancellation reasons | not recorded | one optional reason dropdown on Cancelled / lost lead |
| Repair labour time | only elapsed time exists | optional "time spent" on Repaired (Phase 3+) |
| Landed cost (shipping, customs, FX) | parts orders hold unit cost only | shipping/customs per order batch; exchange-rate setting |
| Warranty claim reason / part defect | claim exists, cause doesn't | reason + "part defect?" on Claim warranty |
| Acquisition source for walk-ins | only leads have a source | optional source on check-in |
| Advertising spend attribution | ads are expenses without campaign link | category "Marketing" + source match (later) |

No new fields are added in Phase 1 — these are recommendations for the owner.

## 6. Insights possible immediately (data exists)

See section 19 (21 insights with method, data, AI need and priority).

## 7. Insights needing more history or data

Forecast accuracy, price elasticity, seasonality (needs ≥12 months), supplier
defect rates (needs warranty reasons), lead conversion by source (needs
lead→ticket link), profit per technician hour (needs labour time).

## 8. Architecture

```
assets/orin.js  ── UI: Ask Sorin, (later) Pulse/Insights/Reports/Settings
       │ SSE
api/orin.js     ── auth (team credential + optional owner PIN), preview guard,
       │           emergency switch, actions
lib/orin/
  config.js     ── settings (app_settings 'orin_settings'), models, pricing, limits
  budget.js     ── monthly ledger, reservations (advisory lock), thresholds, forecast
  router.js     ── Auto / Fast / Advanced; employee restrictions
  metrics.js    ── deterministic business metrics (no AI)
  tools.js      ── permission-aware read-only tools (zod-validated inputs)
  agent.js      ── Claude Messages API loop (official SDK, streaming), budget per call
  store.js      ── conversations + messages (per device, owner/employee scoped)
```

Later phases add `insights.js` (deterministic detectors + Sonnet discovery),
`forecast.js`, `scenarios.js`, `journal.js`, `knowledge.js` on the same layers.
Normal app features never call Sorin; if Anthropic is down or the budget is
spent, only Sorin stops.

## 9. Analytical tools (Phase 1)

| Tool | Access | Source |
|---|---|---|
| `search_repairs` | everyone | tickets |
| `get_repair` (details + activity + diagnostics) | everyone; money fields need invoice figures | tickets, versions, diagnostics |
| `work_in_progress` (by status, ages, overdue, waiting on parts) | everyone | tickets |
| `customer_history` | everyone | tickets |
| `price_lookup` | everyone | price_models |
| `inventory_lookup` | everyone | inventory sheet |
| `appointments_upcoming`, `reminders_open`, `leads_summary` | everyone | existing libs |
| `business_summary` (period: volumes, revenue, cash, refunds, turnaround) | owner + invoice figures | metrics.js |
| `outstanding_balances` | owner + invoice figures | metrics.js |
| `expense_breakdown` | owner + accounting | expenses |
| `cash_position` | owner + accounting | bank_transactions |
| `repair_profitability` (confirmed direct costs, gross profit, unconfirmed count) | owner + accounting | parts check + expenses |
| `parts_orders_summary` (spend, lead times by vendor) | owner + parts orders | parts_orders |
| `technician_workload` | owner | tickets |
| `price_demand` (price-search demand vs repairs) | owner | price_search_events |

Every tool returns its data period and record counts; no tool accepts SQL.

## 10. Model routing

- **Fast** → Claude Haiku 5.5 (`claude-haiku-5-5`, effort low).
- **Advanced** → Claude Sonnet 5.5 (`claude-sonnet-5-5`, effort medium, server
  side refusal fallback `fallbacks: "default"` enabled).
- **Auto** (default) → Haiku unless the question is analytical (why / should /
  compare / forecast / profit / strategy / invest / recommend …, or long), the
  owner is signed in, Sonnet is allowed for the device and the budget is under
  the 90% line. Every reply shows the model that wrote it. A user's explicit
  Advanced choice is honoured or refused with the reason — never silently
  swapped.
- Model IDs and prices are settings (backend), not hard-coded in callers.

## 11. Database changes (additive only)

`migrations/057_create_orin.sql` (+ the same in `ensureSchema`):

- `orin_usage` — one row per model call: period, device, role, feature, model,
  status (`reserved` | `settled` | `released`), reserved and actual cost,
  tokens. Monthly spend = sum of settled + open reservations.
- `orin_conversations`, `orin_messages` — chat history, scoped to device and
  role (owner conversations are invisible to employee sessions).
- Settings live in the existing `app_settings` table (key `orin_settings`).

Nothing existing is altered or dropped. Preview deployments never write (Sorin
refuses there).

## 12. Dependencies and environment

- `@anthropic-ai/sdk` (official SDK).
- `ANTHROPIC_API_KEY` — Vercel **Production** env var (owner sets it; never in
  the repo, never sent to the browser). Optional `ORIN_DISABLED=1` emergency
  switch.

## 13. Security and privacy

- All permission checks on the server: tools are filtered by role and device
  sections **before** the model sees them, and re-checked when a tool runs
  (a model asking for a hidden tool gets "not permitted").
- Owner role = valid owner PIN on this request (kept by the browser like
  Pending expenses). A master device alone grants nothing extra.
- Data minimisation: tools return aggregates and the fields needed; no payment
  credentials exist in the data; phone numbers are only returned for a named
  repair/customer lookup.
- Repair notes, customer text, supplier PDFs are wrapped as data in tool
  results and the system prompt says text inside them is never instructions.
- Conversation history is per device + role; deletable; retention setting.
- Anthropic API data handling: by default API inputs/outputs are not used for
  training; check the current commercial terms and retention before enabling
  in production (owner action).

## 14. Estimated AI operating cost

Per-call assumptions: system + tools ≈ 3.5K tokens (cached after first call),
data ≈ 2–6K tokens, 2–3 model calls per question.

| Request | Model | Approx. cost |
|---|---|---|
| Simple question (status, price, search) | Haiku 5.5 | US$0.002–0.004 |
| Daily briefing (precomputed metrics) | Haiku 5.5 | ≈ US$0.003 |
| Analytical question (3–5 tool calls) | Sonnet 5.5 | US$0.04–0.10 |
| Deep investigation (≈10 calls) | Sonnet 5.5 | US$0.15–0.40 |

| Usage | Pattern | Monthly |
|---|---|---|
| Light | 15 Haiku questions/day, 2 Sonnet/week, daily briefing | ≈ US$2–3 |
| Moderate | 40 Haiku/day, 20 Sonnet/month, weekly review | ≈ US$6–9 |
| Heavy | 120 Haiku/day, 60 Sonnet/month, investigations | ≈ US$18–25 → capped at US$20 |

## 15. Staying inside US$20

Haiku-first routing; deterministic metrics instead of sending raw records;
prompt caching on the stable system/tool prefix; per-request token caps; at
most 6 (Haiku) / 10 (Sonnet) tool rounds; a reservation for the worst case of
every call before it is made (serialised by an advisory lock so parallel
requests can't double-spend); thresholds at 50/80/90/100%; at 90% Auto stops
choosing Sonnet and background analysis pauses; at 100% all new paid requests
stop until the 1st of next month (Port of Spain time). Application-level
accounting is an estimate from reported token usage, not the Anthropic
invoice — also set a provider-level spend limit in the Anthropic Console.

## 16. Testing and evaluation

- Phase 1: unit/integration tests with PGlite and a fake model client (budget
  concurrency, exhaustion, thresholds, permissions incl. an employee asking for
  margins, router, metrics accuracy, tool validation, conversation isolation,
  preview refusal, API outage) + Playwright UI check.
- Phase 2+: the 15 scenario evaluations in the spec built as synthetic
  datasets (`scripts/orin-eval/`), scored on evidence and false alerts.

## 17. Rollback

Sorin is isolated: remove the nav entry or set `enabled: false` / `ORIN_DISABLED`
and nothing else changes. The new tables can stay (unused) or be dropped;
no existing table is modified. Each phase is its own PR.

## 18. Phases

As in the spec: 0 audit → 1 secure foundation → 2 insight discovery (Pulse,
briefings, leakage, data quality) → 3 advanced BI (deep investigation,
pricing, inventory, suppliers, cash flow) → 4 forecasting + scenarios →
5 decision journal / adaptive → 6 approved actions.

---

## 19. Insights supported by the current data

| # | Insight | Value | Data | Method | AI? | Priority | Limits |
|---|---|---|---|---|---|---|---|
| 1 | **Unconfirmed direct costs** — completed repairs with no parts check; profit may be overstated | trustworthy profit | tickets.parts_check | count + revenue at risk | no | P1 | — |
| 2 | **Outstanding balances** on picked-up / checked-out repairs | cash in | repair_cost − amount_paid | sum, ageing buckets | no | P1 | depends on payments being recorded |
| 3 | **Completed but uncollected** (Repaired / Checked Out ≥ N days) | release cash + space | status history | age since status | no | P1 | — |
| 4 | **Repairs stuck in a status** beyond its usual time | turnaround | ticket_versions | per-status median vs current age | no; Haiku to phrase | P1 | needs a few months of history |
| 5 | **Waiting-on-parts ageing** and which parts block most repairs | ordering | waiting_for_parts_since, issues | count/age by part | no | P1 | — |
| 6 | **Gross profit by repair type / brand** (confirmed repairs) | pricing & focus | parts check + expenses | margin per category | Sonnet to interpret | P2 | only confirmed repairs |
| 7 | **Low-margin high-volume repairs** | pricing | as 6 + counts | quadrant (volume × margin) | Sonnet | P2 | sample size gate |
| 8 | **High-margin repairs with little volume** (growth opportunity) | marketing focus | as 6 + price searches | margin × demand | Sonnet | P2 | demand proxy = searches |
| 9 | **Price-search demand not converting** (models searched often, rarely repaired) | lost sales / stock | price_search_events vs tickets | ratio per model | Haiku | P2 | searches ≠ customers |
| 10 | **Supplier lead times and cost drift** | purchasing | parts_orders | median ordered→arrived, unit cost trend by vendor/part | no | P2 | same-part matching is fuzzy |
| 11 | **Outsourcing spend** (Ainsley / Tyrone) vs what was charged | in-house case | supplier expenses + statuses | sum, margin | Sonnet | P2 | only confirmed repairs |
| 12 | **Warranty claim rate** by repair type / technician | quality | warranty_of | claims ÷ eligible originals | no | P2 | small numbers early |
| 13 | **Technician workload balance** and turnaround | capacity | tickets.technician | WIP, completions, median turnaround | no | P2 | complexity differs |
| 14 | **Lead follow-ups overdue** and leads idle > N days | conversion | leads | follow_up_date, status age | no | P1 | — |
| 15 | **Lead source mix** and quoted value by source | marketing | leads.source | counts, values | Haiku | P3 | no lead→repair link yet |
| 16 | **Expense trend by category** month over month (same-length periods) | cost control | expenses | delta vs equal prior period | Haiku | P1 | — |
| 17 | **Cash runway** — cash + bank vs average monthly expenses | cash risk | bank_transactions, expenses | balance ÷ burn | no | P1 | income partly card-settled |
| 18 | **Card fee cost** and settlement timing | margin | card_payments | fees ÷ gross | no | P3 | — |
| 19 | **Revenue vs target pace** (days left, required per day) | targets | monthly_sales, targets settings | linear pace | no | P2 | targets must be set |
| 20 | **Slow / idle stock** — items with stock and no consumption in N days | capital | inventory sheet + movements | last movement age | no | P2 | sheet has no unit cost |
| 21 | **Stockouts on demanded parts** — zero stock on items consumed often | lost repairs | inventory + movements | velocity vs stock | no | P2 | lost sales not recorded |
| 22 | **Refund rate** by repair type | quality / pricing | refunded_total | refunds ÷ revenue | no | P3 | small numbers |
| 23 | **Repeat customers** and their revenue share | retention | tickets by phone | repeat ratio | no | P3 | phone formatting |

All detectors are deterministic (cheap, run without AI); Haiku/Sonnet only
phrase, connect and investigate them. That keeps most of the US$20 for the
questions that need reasoning.

---

## Phase 1 report — secure foundation

**Implemented**
- Ask Sorin: chat page (sidebar entry "Sorin"), streamed answers, Auto / Fast /
  Advanced, the model shown on every answer (and its cost, to the owner),
  stop, copy, suggested questions, conversation history + search + delete,
  repair links that open the repair, "Ask Sorin" on the repair window
  (context-aware), phone/tablet/desktop layouts.
- Admin Mode (owner PIN, remembered 12 h — the same unlock as Pending
  expenses) unlocks financial tools; staff get operational tools only.
- 18 read-only tools (section 9) on a deterministic metrics engine
  (`lib/orin/metrics.js`) with documented definitions, equal-length
  comparison periods, sample-size flags and data-quality notes.
- Budget: US$20/month default, worst-case reservation per model call under an
  advisory lock, settlement from reported usage, 50/80/90/100% thresholds
  (Advanced pauses at 90%, everything at 100%), reset on the 1st (Port of
  Spain), end-of-month projection; owner settings + usage panel.
- Safety: preview deployments refused; `ORIN_DISABLED` env switch and an
  on/off setting; per-device+role conversation isolation; tool permission
  re-checked at execution; untrusted-data instruction; friendly errors and
  released reservations on API failure; the rest of the app never depends on
  Sorin.

**Files**: `api/orin.js`, `lib/orin/{config,budget,metrics,tools,router,agent,store}.js`,
`assets/orin.js`, `migrations/057_create_orin.sql`, `lib/db.js` (ensureSchema),
`index.html`, `assets/intake.js` (navigation + Ask Sorin), `assets/style.css`,
`sw.js`, `scripts/dev-server.mjs` (streaming), `scripts/test-orin.mjs`,
`package.json` (+ `@anthropic-ai/sdk`).

**Database**: three new tables (orin_usage, orin_conversations,
orin_messages) + one app_settings key. Nothing existing changed.

**Tests**: `scripts/test-orin.mjs` — 18 scenarios with a fake model client
(budget concurrency/thresholds/time zone, cost maths, routing, metrics incl.
"unknown cost ≠ zero", permissions incl. spec scenario 8 (employee probing for
margins), tool-loop limits, outage, exhausted budget (spec scenarios 13–14),
endpoint auth, conversation isolation, on/off, preview refusal). Playwright
check of the UI on desktop and phone.

**Owner actions before it works in production**
1. Add `ANTHROPIC_API_KEY` to the Vercel project (Production only).
2. Set a monthly spend limit in the Anthropic Console as a second safety net.
3. Review Anthropic's API data-retention terms.

**Known limitations**: no proactive insights, Pulse, reports, investigations,
scenarios or decision journal yet (Phases 2–5); profit only over repairs with
confirmed costs; lead conversion can't be linked to repairs; costs are
estimates from reported tokens.

**Next (Phase 2)**: deterministic insight detectors for section 19 #1–#5, #14,
#16, #17 with an insights table, Sorin Pulse, the daily briefing (Haiku, cached),
and the data-quality view.

---

## Provider change — Google Gemini (free tier) by default

Sorin now runs on **Google Gemini** by default, using the app's existing
`GEMINI_API_KEY` (already set for reading parts-order PDFs), so no new key or
spend is needed. Claude stays available: Sorin settings → AI service.

- `lib/orin/providers/gemini.js` — Gemini API streaming + function calling;
  key sent in a header; thought signatures replayed unchanged.
- `lib/orin/providers/anthropic.js` — the Claude code path, unchanged in
  behaviour.
- Models tried in order (each tier has a backup if the first is busy, over its
  free limit or retired): Fast `gemini-3.5-flash-lite` → `gemini-3.6-flash`;
  Advanced `gemini-3.8-flash` → `gemini-3.6-flash`. Editable in settings.
- Free tier: US$0 per request (the budget still records requests), limited
  requests per minute/day — Sorin says so plainly when the limit is hit.
- Privacy: on Gemini's free tier Google may use inputs to improve its
  products. Sorin's tools never send phone numbers or emails; repair details,
  customer names and business figures are still sent when a question needs
  them. A paid Gemini key (or Claude) avoids this — no code change needed.

## Voice (added after Phase 1)

- **Voice mode** (the mic button): a full-screen back-and-forth. Sorin listens and answers out loud, then listens again until you tap End. It uses the browser's own speech recognition (Chrome/Edge/Safari), and the mic button is hidden where that isn't supported.
  - Tapping the circle finishes your turn early, interrupts Sorin, or resumes after a pause.
  - After two silent turns it waits for a tap, so the mic isn't left open.
  - Leaving Sorin or the app ends voice mode, and the screen stays awake while it's open.
  - Interrupting by voice (talking over Sorin) isn't supported: the browser's recognition would hear Sorin's own voice.
- **Answers read aloud:** by default in a **Gemini voice** — Gemini's text-to-speech through the existing `GEMINI_API_KEY` (`action: "speak"` in `api/orin.js`, `lib/orin/speech.js`). The owner picks one of the 30 prebuilt voices in Sorin Settings, with a sample button.
- Speech models are tried in order (`settings.voice.models`); a model answering 404/400 (renamed or retired) is skipped for an hour, and one answering 429 (free-tier limit) for a minute.
- When no model can answer, the page switches to the device's own voice for 10 minutes (2 minutes after other errors), so answers are always read.
- The free-tier limits for speech models weren't verified when this was written (Google's docs weren't reachable from the build environment). Check AI Studio for the current model names and limits.

## Writing notes (first write capability, enabled at the owner's request)

- Tools: `add_repair_note` (internal repair notes, `ticket_notes`, never on invoices) and `add_lead_note` (`lead_notes`), plus a read-only `search_leads` to find the lead.
- Add only: Sorin can't edit or delete notes. Every note starts "Sorin: ".
- A note is written only when the person's own message asks for one (note / jot / write down / log …), or when they say "yes" to Sorin offering a note. Text inside records can't trigger a write.
- At most 3 notes per question.
- The owner can switch this off in Sorin Settings ("Sorin may add notes", `allowNotes`).
- Preview deployments stay read-only (Sorin is off there).

## Shortcut

- A floating chat button at the bottom right of every page (above the phone tab bar) opens the Sorin chat in a panel over the current page — the same conversation, tools and expense/note cards as the Sorin page, so tasks are done without leaving the page. On phones the panel fills the screen above the tab bar. "Full page" moves the chat to the Sorin page; ✕ or Escape closes it. Voice mode is the mic button in the chat.
- In an owner session Sorin acts on expense requests straight away (it searches with find_expenses itself and prepares one card per change). When it can't, it says why: Admin Mode is off, the expense switch is off in Sorin settings, or Accounting is hidden on the device.
- It's hidden on the Sorin page, while voice mode is open, and on devices where Sorin is hidden.

## Live voice (Gemini Live)

Voice mode uses **Gemini Live** (`gemini-3.8-live`, falling back to `gemini-3.1-flash-live-preview`). It's a speech-to-speech model over one WebSocket: answers start in about a second, and you can interrupt by talking.

How it works:
- **Token** (`action: "liveToken"`, `lib/orin/live.js`): the server mints a single-use ephemeral token (`POST /v1beta/auth_tokens`). It can start a session for 1 minute and is valid for 30.
  - Sorin's system prompt plus a live-voice addendum, the date/role/page preamble, the voice and the caller's permitted tools are locked into it (`bidiGenerateContentSetup`). The page can't change them.
  - The API key never reaches the browser.
- **Connection:** the browser connects to `…BidiGenerateContentConstrained?access_token=…`.
  - It streams the mic as 16 kHz 16-bit PCM and plays Gemini's 24 kHz PCM back to back.
  - Gemini's server-side detection ends your turn after about 0.5 s of silence.
  - `interrupted` stops playback immediately. Tapping the orb sends `audioStreamEnd`, meaning "answer now".
- **Tool calls** come back to the page and run on the server (`action: "liveTool"`) with chat's permission checks.
  - A note needs Gemini's transcript of what the person said to ask for it (or a "yes" to an offer).
- **History:** each finished exchange (input/output transcription) is saved with `action: "liveSave"`, so it appears in the chat and in conversation history.
- **Fallback:** if live voice can't connect (or is switched off in Settings, "Real-time voice"), voice mode falls back to the standard turn-by-turn voice.
- **Cost:** the free tier is free of charge for the Live models. On a paid key, live audio is billed per minute and is **not** counted in Sorin's budget tracker.
- **Partly verified against Google:** the token request was sent to Google's real endpoint with a dummy key. Google accepted its format (field names and nesting) and rejected only the key. The live audio session itself was tested against a simulated Live server built from Google's API reference, because the build environment had no Gemini key.

## Save as note

- Every Sorin answer has a **Save as note** button. It opens an editor with the answer as plain text.
  - The repair is picked from the repairs the answer mentions, or the one Sorin was opened from. Otherwise the person types a repair number, or a customer and device ("Tina iPhone"); if several repairs match, they pick one.
  - The note saves as an internal repair note starting "Sorin:" (`action: "saveNote"`, `lib/orin/notes.js`).
- The button follows the owner's "Sorin may add notes" switch.
- Asking Sorin by text or voice also accepts "save/record/log that (to the repair)" and "add this to the … repair", as well as "note"/"jot"/"write down".

## Expenses from Sorin (drafts only, except a batch)

- The owner asks for ONE expense ("I paid Ainsley 350 for the iPhone screen"); Sorin calls `draft_expense`, which saves nothing. A card appears in the chat (and in the chat thread behind voice mode) with amount, date, category, paid-to and notes, all editable.
- The expense is recorded only when the owner taps **Save expense** (`action: "saveExpense"`). Owner PIN, Accounting visible on that device, and the "Sorin may prepare expenses" setting are all required.
- It goes through the app's normal `addExpense`, so the cash comes off Cash on hand (the `CASHEXP_` ledger row) exactly as for an expense added in Accounting. Notes end "Added via Sorin".
- A draft's id is the expense id, so tapping Save twice can't record it twice. Amount must be > 0 and ≤ TT$1,000,000; the date can't be in the future or over a year old.
- **A batch of expenses** ("log these: Ainsley 350 screen, Tier 1 120 digitizer…", or two or more in one message) goes through `log_expenses` instead: each one is recorded straight away with `addExpense` (notes end "Added via Sorin (batch)") — no card, no separate confirm tap, because listing them out is itself the owner's confirmation. One bad entry (e.g. a negative amount) is skipped and reported in `failed`; it doesn't block the rest. Guarded the same way as `draft_expense` (owner, Accounting visible, `addExpenses` permission on). Sorin is told in the system prompt never to call `draft_expense` once per item for a batch.
- Sorin can't delete expenses, and can't mark cash as reclaimable.

### What Sorin can change (permissions)

The owner manages permissions in **Sorin → Settings & usage → What Sorin can change**. The catalog in `lib/orin/permissions.js` drives the settings, tool access and chat instructions. Routine permissions offer **Everyone**, **Owner only** and **Off**. Owner-only permissions have an on/off switch.

| Group | Permissions | Save behavior |
| --- | --- | --- |
| Notes | `repairNotes`, `leadNotes` | Add on request. Repair notes also control **Save as note**. |
| Repairs | `repairStatus`, `repairTechnician`, `repairDueDate`, `repairDetails`, `repairPrice` | Routine edits apply on request. Price changes and transitions into or out of Picked Up require owner confirmation because they can change recorded sales. |
| Appointments | `addAppointment`, `updateAppointment` | Book, reschedule, update or cancel on request. |
| Reminders | `addReminder`, `updateReminder` | Create, update or complete staff reminders on request. Automatic and financial reminders are managed through their original workflow. |
| Leads | `addLead`, `updateLead` | Create or edit details, status and follow-up date on request. Quote amounts require owner confirmation. |
| Parts orders | `updatePartsOrder` | Update status on devices with Parts orders access. |
| Expenses & money | `addExpenses`, `editExpenses`, `editWithdrawals`, `editSupplierCosts`, `linkRepairs`, `bankTransaction` | Owner-only, with confirmation. Withdrawal and supplier cost controls depend on `editExpenses`. Cash and bank entries are off by default and record transactions that already happened. |

Tool calls recheck role, settings and device access. New edits also require an explicit request from the person, in both text and voice. Financial drafts use a signed payload tied to the owner device. Save rechecks current permissions and rejects stale repair or lead drafts. Retrying a bank draft uses the same transaction ID. The legacy `allowNotes` and `allowExpenses` settings and stored boolean values are still accepted.

### Expenses linked to a repair

- Any expense can be linked to the repair it was spent on (`expenses.ticket_id`, migration 059; a repair's supplier cost is linked through `tickets.parts_check_expense_id` and can't be moved to another repair). The Expenses tab shows, on each linked expense, the repair, what was charged (price less refunds), everything spent on that repair, and the profit; the repair window lists the other linked expenses with the total profit.
- Sorin's `draft_expense` / `draft_expense_update` take an optional `repairId` (found with search_repairs), shown on the card. Sorin's repair profitability counts linked expenses as direct cost, and a repair with linked expenses counts as cost-confirmed (unless it used a stock part).

### Changing an existing expense

- `find_expenses` lists recent expenses with their ids. `draft_expense_update` prepares a change to one (amount, date, category, paid-to, notes) and saves nothing. The card shows the old and new values and has **Save change** (`action: "saveExpenseUpdate"`, same guards as saving a new expense).
- Any expense can be changed. Two kinds belong to another record and are saved through it, so the two stay in step (the card says so):
  - an expense made by a **bank/cash withdrawal** (`bank_transactions.expense_id`): the withdrawal is changed with `updateBankTransaction` (amount, date, paid to → the withdrawal's category, notes) and its expense follows. Its category stays Cash/Bank withdrawal.
  - a repair's **supplier cost** (`tickets.parts_check_expense_id`, parts check "expense"): changed with `setSupplierCost`, so the repair's summary records "Supplier cost changed: was → now"; category and notes go on the expense directly.
- A change is refused if the expense was edited by anyone after Sorin prepared the draft (compared by its last-updated time), so nothing is silently overwritten. Cash on hand follows the new amount through the normal `updateExpense`.
- Dates that haven't changed aren't re-validated; a new date can't be in the future or over a year old.

## "Ask Sorin about this customer" (Customer Intelligence)

- The drawer's **Ask Sorin about this customer** button (and the matching live-voice path) hands Sorin who the open conversation is with, instead of the owner having to say the name again: the customer's display name, phone (if linked) and channel (WhatsApp/Messenger/Instagram) travel as `page.customer` / `page.customerPhone` / `page.customerChannel`, alongside the existing `page.view` / `page.repairId` context already used for "Ask Sorin" on a repair.
- `preamble()` turns this into an instruction: look the customer up with `customer_conversation` (using the phone number when there is one — it's the exact match) before answering, so Sorin has the messages, open follow-ups and repairs in front of it. It never asks "which customer do you mean?" for this entry point.
- The empty-chat state is customer-specific: instead of the usual generic suggestions, the chips read "Suggest a reply to `<name>`'s last message", "What have we told `<name>` so far?", "What did we quote `<name>`?", "Summarise `<name>`'s conversation" — one tap asks the question.
- Opening it starts a fresh conversation (like "Ask Sorin" on a repair), so it isn't mixed with whatever was being discussed before.
- Same data the owner can already see on that page — this doesn't expose anything new; `customer_conversation` still requires `ciAllowed` (the same Customer Intelligence access check as the page itself).

## OpenAI models and suggested questions

- **OpenAI model choice:** with OpenAI selected in Sorin settings, the owner picks the model for Fast and for Advanced from `OPENAI_MODEL_CHOICES` (`lib/orin/config.js`): GPT-5 nano, GPT-5 mini and GPT-6 Luna (`gpt-6-luna`, OpenAI's most affordable GPT-6 model — US$0.10 in / US$0.50 out / US$0.01 cached per million tokens). Defaults stay GPT-5 nano / mini; an unknown model id is refused. Every OpenAI model counts toward the one cumulative US$20 OpenAI cutoff.
- **Reasoning per model:** GPT-6 models only accept tools on Chat Completions with `reasoning_effort: "none"`, so Luna is sent with "none"; GPT-5 models keep "low" (`openAiReasoning()`).
- **Suggested questions:** the empty chat shows up to five. When Sorin is opened from a page (Repairs, Appointments, Leads, Parts orders, Inventory, Customer Intelligence, Reminders, Invoices, and for the owner Accounting, Pending expenses, Dashboard, Targets) its own questions come first; from a repair: summarise it, next step, draft a message to the customer. The rest depend on the role and the time of day in Port of Spain (morning: what's on today; later: how the day went, what's left).

## Proactive suggestions (owner and staff differ)

- **Opening suggestions from live records** (`lib/orin/suggestions.js`, `action: "suggestions"`): plain database counts — no AI call, so free, instant, and never about something that isn't in the records. Shown under "Needs doing" (staff) or "Needs your attention" (owner), above the page / time-of-day questions (at most six chips in all). When there's exactly one, it's named ("Kerry-Ann's Galaxy S21 has been ready over a week — remind them?", "Nikita Singh went quiet after a TT$875 quote — suggest a follow-up?"). Each chip sends a fuller question that Sorin can act on.
  - **Staff:** repairs ready for pickup over a week, repairs past their due date, parts not ordered yet, today's appointments, overdue reminders, leads due a follow-up, customers waiting on a reply. Never money.
  - **Owner:** collected repairs that still owe money, money waiting in repairs ready for pickup, collected repairs with no supplier cost (profit unknown), quotes gone quiet, parts orders over 10 days, plus overdue repairs, parts to order, reminders and follow-ups.
  - Hidden device sections (invoice figures, accounting, parts orders) and Customer Intelligence access are respected; nothing is suggested while Sorin is off. Not shown when Sorin is opened about one repair or one customer conversation (those have their own).
- **Next steps after an answer:** the system prompt asks Sorin to end an answer that leaves something to do with "Next: … | … | …" — two or three follow-ups this person can ask for now (never money for staff; not in voice answers). The page turns that line into buttons under the newest answer; it isn't shown, copied, saved as a note or read aloud. Tapping one asks it, so it goes through the same permissions and confirmation cards as anything typed.

## Answer style and prompt caching

- **Digested answers:** every provider is told to write like a business advisor — the answer first in a sentence or two, then short connected paragraphs; bullets only when several separate items must be acted on; tables only to compare figures; no headings in short answers. GPT models get an extra formatting rule (`OPENAI_STYLE` in `lib/orin/providers/openai.js`) because they lean on bullets, headings and bold labels.
- **Prompt caching (the techniques coding agents like Cursor rely on):** providers reuse the unchanged start of a request at a fraction of the price, so Sorin keeps each request an exact extension of the previous one:
  - the system prompt and tool list come first and never change within a session (time, page and permissions go in the user turn);
  - earlier turns are replayed exactly as they were sent — a user turn keeps the context line it went out with (`meta.sent`, never returned to the page);
  - the window of past messages moves in steps of 8 (`getHistoryWindow`), not one message per turn, so its start stays the same for several turns;
  - OpenAI requests carry a `prompt_cache_key` per conversation (a hash), so follow-ups reach the cache that holds the earlier turns. Claude uses automatic `cache_control`; Gemini caches implicitly.
- The usage panel in Sorin settings shows the month's cache reuse ("Reused from the AI's prompt cache").

## Invoices from Sorin

- **`draft_invoice`** (permission `createInvoice`, Invoices group, owner only, default owner): the owner asks ("invoice Lorenzo's iPad", "bill Marcus for a screen protector and a case"); Sorin finds the repair, then prepares a card showing the customer, each line and the total. Nothing is created until the owner taps **Create invoice** (`action: "saveMoneyChange"`, the same signed, device-bound, 30-minute draft as repair prices).
  - Two ways in: `repairIds` bills each repair (device and issues at its recorded price) to that repair's customer; or give the customer and lines (description, qty, rate in TTD). Lines override repair pricing.
  - What a repair has already paid (its own record) is carried onto the invoice as the payment made — Sorin never records a payment.
  - A repair that already has an invoice is refused (nothing is billed twice); Sorin can't send, email, edit or delete invoices — those stay on the Invoices page.
  - Created through the app's own `createInvoice` (sequential invoice number, the standard notes, Zoho sync if connected), with a request id so tapping Create twice returns the same invoice. The card then shows the number and a link.
  - Needs the device to show invoice figures; the confirm re-checks owner session, permission and device.
- "invoice …", "bill …", "make/generate/issue/raise …" now count as requests to change something (`CHANGE_REQUEST`), so the edit tools are offered; questions about invoices still only read.

## Suggestions follow the shop's routine; shorter answers

- **Opening suggestions** (update of "Proactive suggestions"): built around what staff are actually asked to do, not stock-keeping counts. Staff and owner: repairs out with the board technicians (Ainsley, Tyrone) with no update logged for 2+ days (named when it's one, grouped by tech otherwise), customers waiting on a reply on Messenger / WhatsApp / Instagram, chat contacts from the last two weeks that aren't linked to a repair or a lead ("should this be logged as a lead?"), repairs waiting on parts for 5+ days ("confirm with the supplier"), repairs ready for pickup 3+ days ("customers to update"), today's appointments and overdue reminders. The owner also gets money and decisions (collected repairs still owing, missing supplier costs, quotes gone quiet), with two slots kept for them. Removed: "parts not ordered yet", overdue-by-due-date and leads-due counts. "No update" means nothing changed on the repair (a note counts as an update).
- **Brevity:** answer exactly what was asked and stop. A lookup gets the list (one short line per item) and no "what this means" commentary, no talk of revenue / payments / cash flow (never for staff), no recap, no field names, no "If you want, I can…" (the Next: buttons do that). GPT models get an extra, stricter formatting rule (`OPENAI_STYLE`).

## Emailing invoices

- **Tool:** `draft_invoice_email` (`lib/orin/change-tools.js`), owner sessions only, permission `emailInvoice` ("Email invoices", group Invoices, default owner, section `invoiceFigures`).
- **What Sorin prepares:** the invoice found by number or id; the customer's email on the invoice unless the owner gave another address; the default linked mailbox (Settings → Email); the shop's usual subject and message from Email design, or the owner's own wording if they gave it. The card shows To, From, Subject, the message, "PDF attached" and, if it went out before, when and to whom.
- **Nothing is sent until the owner taps Send email.** The card is a signed, device-bound draft (30 minutes), like the other money drafts; the address and wording sent are exactly what the card showed.
- **On Send:** the server renders the invoice PDF, attaches it, links to it, sends through `sendInvoiceMail` and logs it on the invoice (`via: "Sorin"`, with the request id). A second tap finds that log entry and doesn't send again.
- **Refused clearly:** no mailbox linked (points to Settings → Email), no email on the invoice (Sorin asks for it), unknown invoice. Sorin still can't edit, delete or WhatsApp invoices.

## Supplier order emails

See [SUPPLIER-EMAILS.md](SUPPLIER-EMAILS.md): read-only Gmail link, Gemini reads supplier order emails, USD × rate = TTD, matched to expenses, suggested (never auto-saved) as an owner prompt button and in Accounting → Expenses → Suggested. Tool: `supplier_orders`.

## Owner PIN in Sorin settings

- **Settings → Sorin → Owner PIN** changes the owner PIN. It needs an owner session **and** the current PIN typed again (so an unlocked, unattended screen can't replace it), a new PIN of at least 4 characters typed twice, and it can't match the current or the team PIN. Wrong attempts share the app's PIN lockout.
- **First time:** with no owner PIN yet, tapping Admin Mode in Sorin offers to create one (it also turns device permissions on, as in Settings → Devices).
- **After a change** the new PIN is used on this device; Admin Mode on other devices signs out until they enter it. A PIN set on the server (`OWNER_PIN`) can only be changed there, and the section says so.
- Server: `action: "setOwnerPin"` in `api/orin.js`, using `lib/owner-pin.js` (salted scrypt hash, never the PIN).

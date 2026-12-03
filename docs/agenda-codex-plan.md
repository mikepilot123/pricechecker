# Agenda tab — plan for Codex

## Context
The shop owner wants a daily **Agenda**: a per-person, ordered checklist of what to do today, built so the most profitable work comes first. It sits as a new sidebar tab **directly above Reminders**. On the right side of the page, a **Reminders preview** panel lists open reminders, so any of them can be added to the day's agenda in one click. Prioritising uses **plain code only, no AI calls**: it never spends the Sorin budget.

Decisions already made by the owner:
- **One agenda per person.** A picker at the top switches whose day it is: Liana, Marcus, Michael… (the same staff list as the "Assign to" field on reminders). It defaults to the last person picked on this device.
- **Ordered checklist**, not time slots: a ranked list with checkboxes and drag to reorder.
- **"Profitable" = rules only.** Each item gets a score from money and urgency (below). Sorin is never called.

## What the user sees
**Left/main column: "Today's agenda for [person ▾]"**
- Date header with ‹ › to look at other days, plus a "Today" button.
- An ordered checklist. Each row has a checkbox, title, a source tag (Reminder / Repair #… / Appointment / Lead / Custom), a short "why it matters" line (e.g. "TT$650 to collect", "3 days overdue", "Quote TT$900 waiting"), a drag handle, and a remove (×).
- Ticking a row marks it done on the agenda. For a reminder, it also marks the reminder done. Other kinds just mark the agenda item done.
- "+ Add item" for a quick custom to-do (title, optional note).
- A summary strip at the top shows the item count, how many are done, and the TT$ value in play today (sum of the money on today's items).
- An empty state with a **"Suggest my day"** button that fills the list from the suggestions below, already in the best order.

**Right column: "Add to agenda" panel**
- Tabs: **Reminders** (default) · **Suggested**.
- **Reminders:** open reminders, overdue first, then due today, then upcoming, filtered to the selected person (with a "Show everyone's" toggle). Each row has a **+ Add** button; reminders already on the agenda show "Added". Clicking a reminder's title opens the existing reminder edit window.
- **Suggested:** scored items from the rules below (repairs ready to collect, overdue repairs, waiting parts, today's appointments, lead follow-ups due, money owed), highest score first, each with **+ Add**.
- On phones (< 900px) the panel moves under the list as a collapsible "Add to agenda" section.

## Scoring rules (plain code, in a new `lib/agenda.js`)
score = money weight + urgency weight, plus a small bonus for anything due today:
- **Ready for collection with a balance due:** 100 + balance/10 (getting paid).
- **Collected but still owes:** 90 + owed/10.
- **Lead with a quote and a follow-up due today or overdue:** 70 + quote/20.
- **Appointment today:** 80 (fixed: a customer is coming), ordered by time.
- **Overdue repair:** 60 + 5 × days overdue (max +40).
- **Waiting on parts longer than the threshold:** 40 + days waited.
- **Reminder due today or overdue:** 50 (+20 if priority "urgent"), plus 2 per day overdue (max +30).
- **Upcoming reminder:** 10.

Each suggestion carries `{ kind, refId, title, reason, amount, score }`. Reuse existing data, don't re-query by hand:
- `workInProgress()` and `outstandingBalances()` in `lib/orin/metrics.js` (overdue, waiting on parts, ready not collected, owed).
- `listReminders()` in `lib/reminders.js`, `listAppointments()` in `lib/appointments.js`, `listLeads()` in `lib/leads.js`.
- Follow the same "due today in shop time" handling as `buildBriefing()` in `lib/orin/briefing.js` (it uses `shopToday()` from `lib/cash-counts.js`). Treat that function as the model for gathering today's items.
- Filtering by person: reminders by `assignee`, repairs by `technician`. Appointments and leads have no owner, so show them for everyone.
- Money figures only for an owner or a device that may see money (same rule as `outstandingBalances`): staff see the reason without TT$ amounts.

## Data (new table)
`migrations/066_create_agenda_items.sql` and the matching `CREATE TABLE IF NOT EXISTS` in `ensureSchema()` in `lib/db.js` (same pattern as `reminder_notes`):
```
agenda_items(
  id BIGSERIAL PK, person TEXT NOT NULL, day DATE NOT NULL,
  kind TEXT NOT NULL,            -- reminder | repair | appointment | lead | custom
  ref_id TEXT,                   -- reminder/ticket/appointment/lead id; null for custom
  title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  position INT NOT NULL, done BOOLEAN NOT NULL DEFAULT FALSE, done_at TIMESTAMPTZ,
  score NUMERIC, reason TEXT NOT NULL DEFAULT '', amount NUMERIC,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)
UNIQUE (person, day, kind, ref_id) WHERE ref_id IS NOT NULL   -- the same reminder can't be added twice
INDEX (person, day, position)
```
`lib/agenda.js` exports: `agendaFor({ person, day })`, `agendaSuggestions({ person, day, canSeeMoney })`, `addAgendaItem(p)`, `updateAgendaItem(p)` (done/title/note), `reorderAgenda({ person, day, ids })`, `removeAgendaItem(p)`, `fillAgendaFromSuggestions({ person, day, limit = 8 })`.
- When an item's linked record is gone (reminder deleted, repair collected), `agendaFor` marks it `stale: true`, and the UI greys it out with "No longer open".
- Unfinished items stay on their day; a "Move unfinished to today" button on past days copies them forward.

## API
Add actions to `api/intake.js`, next to the reminder actions (reads are named `list…`/`get…` so `isReadAction` in `lib/save-failures.js` treats them as reads):
`listAgenda`, `listAgendaSuggestions`, `addAgendaItem`, `updateAgendaItem`, `reorderAgenda`, `removeAgendaItem`, `fillAgenda`.
Ticking a reminder-kind item calls the existing `updateReminder({ id, done: true })` inside `updateAgendaItem`, so both stay in step.

## Front end
- **Nav:** in `index.html`, add `<button class="nav-btn" data-target="agenda" …><svg class="icon"><use href="#i-check"></use></svg>Agenda</button>` immediately **above** the Reminders nav button (around line 164). Add `<main class="container view" id="view-agenda" hidden>` with the two-column layout.
- **View switching:** in `navigateTo()` in `assets/intake.js` (≈ line 280–315), dispatch `rpc-enter-agenda` like the other tabs. Add `agenda: "Agenda"` to both view-name maps in `assets/orin.js` (≈ lines 526 and 3141) so Sorin and the command bar know the page.
- **New `assets/agenda.js`** (an IIFE like the other modules), loaded in `index.html` after `dashboard.js`. Reuse:
  - the API call pattern of `remindersApi()` in `assets/dashboard.js` (≈ line 1980), which POSTs to the intake API with the PIN;
  - the staff list: `listTechnicians`, as `REM_TECHNICIANS` is loaded in `dashboard.js` (≈ line 2032);
  - opening a reminder: expose `window.RPC_EDIT_REMINDER = (id) => editReminder(REMINDERS.find(…))` from `dashboard.js` (next to the existing `window.RPC_NEW_REMINDER`);
  - refreshing reminders after ticking: `window.RPC_REFRESH_REMINDERS`.
  - Drag to reorder: native HTML5 drag events on desktop, plus ▲/▼ buttons for touch screens. Save the new order with `reorderAgenda`.
- **Styles:** append to `assets/style.css`, reusing the reminder list look (`.rem-item`, `.rem-tag`) for rows, and a two-column grid that collapses under 900px.
- **Cache versions:** bump the `?v=` on any changed asset in `index.html` and the `VERSION` in `sw.js`.

## Out of scope
- No AI or Sorin calls.
- No time slots or calendar grid.
- Agenda items aren't printed or emailed.

## Verification
1. `node scripts/test-agenda.mjs`: a new test, copying the PGlite setup of `scripts/test-reminder-notes.mjs`, added to `npm test` in `package.json`. It should cover:
   - scores rank a ready-with-balance repair above an upcoming reminder;
   - person filtering;
   - adding the same reminder twice is refused;
   - reorder persists;
   - ticking a reminder item marks the reminder done;
   - a deleted reminder makes its item `stale`;
   - staff responses have no TT$ amounts.
2. Run `npm test`. All files should pass except `test-card-payments.mjs`, which already fails on main.
3. Run the dev server (`.claude/launch.json` → "pricechecker", port 8123) and check:
   - Agenda appears above Reminders;
   - picking a person, then "Suggest my day", fills the list;
   - "+ Add" on a reminder in the right panel adds it and the panel shows "Added";
   - drag reorder survives a reload;
   - ticking a reminder item marks it done in Reminders;
   - at phone width the panel moves below the list.

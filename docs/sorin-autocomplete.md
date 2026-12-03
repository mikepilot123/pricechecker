# Sorin predictive autocomplete

Sorin suggests what you're about to type and Tab completes it. Logging,
learning and suggesting all run **in the browser on this device**, with no AI
model and no network request. Tokens are only spent when the finished request
is sent to Sorin, exactly as before.

| Part | File |
|---|---|
| Logic: redaction, tags, grouping, templates, scoring, trie, Markdown | `assets/orin-predict-core.js` |
| Storage, nightly schedule, input-box behaviour, management screen | `assets/orin-predict.js` |
| Hooks: chat box (`send()`), ⌘K bar (`runQuick()`) | `assets/orin.js`, `assets/orin-bar.js` |
| Tests (also prove nothing touches the network) | `scripts/test-orin-predict.mjs` |

## Storage

The app runs in a browser, which has no built-in SQLite. Getting SQLite there
means downloading a ~1 MB WebAssembly build, and its storage support on iPads
is unreliable. So the database is **IndexedDB**, the database every browser
already has. It's local to the device, survives reloads and app updates, and
makes no network calls. The stores match the tables below.

```sql
-- IndexedDB "sorin-autocomplete", version 1 (equivalent SQL)
CREATE TABLE log (            -- store "log", autoIncrement
  id          INTEGER PRIMARY KEY,
  ts          INTEGER NOT NULL,    -- ms since epoch           (index "ts")
  text        TEXT    NOT NULL,    -- the request, redacted
  dow         INTEGER NOT NULL,    -- 0 = Sunday … 6
  hour        INTEGER NOT NULL,    -- 0–23, device time
  tag         TEXT,                -- business/project, from keywords (index "tag")
  templateId  TEXT,                -- set when it was sent from a Tab-completed template
  source      TEXT                 -- chat | voice | bar
);
CREATE TABLE templates (      -- store "templates"
  id          TEXT PRIMARY KEY,
  text        TEXT NOT NULL,       -- "Write an IG caption for [product]"
  learnedText TEXT,                -- wording it was learned from (so edits are matched)
  pinned      BOOLEAN,             -- never pruned
  edited      BOOLEAN,             -- the person changed the text; learning keeps it
  uses        INTEGER,             -- logged requests that fit it (last 90 days)
  score       REAL,                -- Σ 0.5^(age_days / 14)
  lastUsed    INTEGER,
  hours       TEXT,                -- JSON [24] uses by hour
  dows        TEXT,                -- JSON [7]  uses by weekday
  keywords    TEXT,                -- JSON fixed words, for keyword matching
  createdAt   INTEGER, updatedAt INTEGER
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value JSON);
-- settings {logging, suggest, threshold, tags:[{name, keywords[]}]}, lastLearn, templatesMd
```

**Markdown copies.** A web page can't write files to disk on its own. Instead,
*Autocomplete & task log* (⌘K → "auto…", or **Manage** under the suggestions)
has buttons to **Download task-log.md** and **Download templates.md**, and to
**Import templates.md** after editing it. Importing syncs edits, pins (📌),
deletions and new lines back into the database. The learning pass also keeps
an up-to-date `templates.md` copy in `meta`.

## 1. Task log

`RPC_PREDICT.log(text)` runs on every request sent from the chat box (typed or
spoken) and from the ⌘K bar. It is skipped while **Log my requests** is off.

Before the request is saved, `redact()` replaces:
- card numbers (13–19 digits that pass the card checksum, so phone numbers are left alone);
- CVV and CVC codes;
- the word after "password", "pw" or "login";
- the number after "pin", "OTP", "code" or "verification code".

`tagFor()` sets the business tag from your **Business tags** setting, written
one per line as `Hidden Jewels: jewels, necklace`. It matches whole words only,
including the tag's own name.

## 2. The learning pass, nightly

The pass runs once the clock has passed 11 PM since the last run. That's
checked when the app opens and every 10 minutes after, so a device that was off
at 11 PM learns the next time it's opened. **Learn now** runs it at once.
`learn()`:

1. **Groups requests.** It takes the last 90 days, newest first. Each request
   joins the group it's most similar to, provided the similarity is at least
   the threshold. Similarity is the larger of:
   - word overlap (Jaccard), and
   - `1 − edit distance / length`, for near-identical spellings.

   The threshold is adjustable in the settings (default 50%).
2. **Builds templates.** A group needs at least 2 requests. The words all of
   them share (found with the longest common subsequence of words) stay as
   written. Each run of words that differs becomes one placeholder, named from
   its values: `[name]`, `[amount]`, `[time]`, `[date]`, `[repair]`,
   `[invoice]`, `[device]`, or `[details]` otherwise. Groups that share too
   little (fewer than 2 fixed words, or under 40% of the words) are skipped.
3. **Scores each template.** Every logged request that fits it counts, as does
   any request sent from it. Each use adds 0.5^(age in days / 14), so a use
   counts half as much after 14 days. The pass also records how often it's used
   at each hour and on each weekday.
4. **Prunes.** Templates unused for 30 days are removed unless pinned. Edited
   templates keep your wording; they're recognised by the text they were
   learned from, so they're never learned twice.
5. **Saves.** Writes the templates to the database and refreshes `templatesMd`.
   Log entries older than 180 days are deleted.

## 3. Suggestions while typing

Templates are loaded into a **trie** of their opening words, up to the first
placeholder, when the app starts and after every change.

**What's typed is matched two ways:**
- **Prefix match:** the typed text is checked against each template's
  beginning. `completeFrom()` lets a placeholder take whatever is typed up to
  the template's next fixed words, so "Remind Kobe to col" still matches
  "Remind [name] to collect at [time]".
- **Keyword match:** every typed word appears in the template, with the last
  word matched as a prefix.

**Ranking:** results are ranked by `(score + pinned bonus) × time boost`. The
time boost is `1 + 3 × share of uses at this hour (±1 hour) + 1.5 × share of
uses on this weekday`. A prefix match counts double a keyword match. The top 3
are kept.

**In the chat box:**
- **Ghost text:** the rest of a prefix match shows as faded text. A keyword
  match shows as "Tab ‹template›" under the box.
- **Tab:** accepts the suggestion and selects the first `[placeholder]`, so
  typing replaces it. Tab again selects the next placeholder. With nothing to
  complete, Tab behaves as usual.
- **↑/↓:** cycle through the top 3. Esc hides the suggestion. Typing updates it.
- **Empty box:** shows the 3 templates that fit this hour and weekday as chips.
- **Other menus:** the @ and / menus keep their own keys while open.

Speed: well under 50 ms per keystroke. The test checks 2,000 templates, and in
the browser typing three letters made **0 network requests**.

## 4. Your control

**Autocomplete & task log** (⌘K → type "auto", or **Manage**) has:
- **Settings:** switches for logging and suggestions, business tags, and the
  grouping threshold;
- **Templates:** edit, pin (📌), delete or add your own;
- **Actions:** Learn now, download task-log.md and templates.md, import
  templates.md, and clear the log.

All of it is stored per device and per browser.

## No API calls, anywhere

Nothing in `orin-predict-core.js` or `orin-predict.js` calls `fetch`,
XMLHttpRequest, WebSockets or any AI model. The test suite blocks those globals
while the logic runs, so any attempt would fail the tests. The only network
call is the request you send to Sorin, the same one the app already made.

## What's in this first version, and what's next

**Now:**
- logging and redaction;
- business tags;
- the nightly pass;
- the trie with ghost text, Tab and placeholders, and ↑/↓;
- empty-box suggestions;
- the management screen;
- Markdown download and import.

**Next, roughly in order:**
1. Ghost text in the ⌘K bar too. Its Tab key already does something else, so it
   needs its own design.
2. Better placeholder names from your own words. For example, after "for the"
   it could use `[product]` when the business tag is a shop.
3. Placeholder values: remember the last few values used and offer them in each
   placeholder.
4. Shared templates across devices: an optional sync of templates only (never
   the log) through the app's own database.
5. Per-business suggestions: weight templates by the tag of the page or client
   you're on.
6. A daily "accepted vs ignored" count, so templates that are always ignored
   are demoted.

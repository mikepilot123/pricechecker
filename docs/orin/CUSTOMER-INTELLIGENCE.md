# Customer Intelligence — Meta integration (Sorin)

Customer conversations from WhatsApp Business (coexistence), Facebook Messenger and Instagram DMs, linked to customers and repairs. From them the app finds:
- follow-ups;
- commitments the shop made;
- sales opportunities;
- business-wide demand.

Sorin, the assistant (formerly "Orin"), can read all of it when asked. It is **read-only towards customers**: nothing sends a message. Suggested replies are drafts for a person to copy and send.

## 1. Audit — what existed and what was reused

| Area | Existing | How it's used |
|---|---|---|
| Customers | `customers` (phone-keyed directory), plus phone/name on `tickets` and `leads` | Matching uses the canonical phone across all three (`lib/ci/store.js recordsForPhone`). No new customer table, so nothing is duplicated. |
| Repairs, quotes, payments | `tickets`, `custom_invoices`, `leads.quoted_amount` | Findings are checked against real repairs; an enquiry that became a repair is "won", not double-counted. |
| Profitability | `lib/orin/metrics.js repairProfitability` | Estimated gross profit uses the confirmed margin for that repair type. It's shown only when enough repairs have a known cost; otherwise there's no estimate. |
| AI | Sorin's providers (Gemini free tier by default, or Claude), router, budget with concurrency-safe reservations | Conversation summaries use the same `reserve → settle` budget and the same US$ cap. |
| Permissions | Team PIN per device, owner PIN, device sections | Owner sessions always have access. Other devices need the owner to allow them. Money follows "invoice figures"; estimated profit is owner-only. |
| Infrastructure | Vercel functions (10 of the Hobby plan's 12), Neon, `ensureSchema` + migrations | One new function: `api/meta.js` (webhook + cron + app actions). One migration: `058`, additive only. |

## 2. What Meta requires (researched November 2026 on developers.facebook.com)

**Costs (read-only use = US$0/month)**
- WhatsApp charges per message only for messages businesses send through the API. Messages from customers are free.
- After coexistence onboarding, messages your staff send from the WhatsApp Business app stay free.
- The Messenger Platform is free.
- Sorin never sends through the API.

**WhatsApp Business coexistence** (keep the WhatsApp Business app and number; mirror chats to the API):
- **Tech Provider requirement:** onboarding is done through Embedded Signup, which is only available to a **Solution Partner or Tech Provider**. To become a free Tech Provider, JQ Electronics needs:
  1. **Meta business verification.**
  2. **App Review** for Advanced Access to `whatsapp_business_messaging` and `whatsapp_business_management`. Meta asks for a video showing message sending and template management, even though Sorin won't send.
- **App version:** WhatsApp Business app 2.24.17 or later.
- **History:** up to **6 months** of 1:1 chat history can be shared, if the business chooses to share it. Contacts and history can each be requested **once**, within **24 hours** of onboarding. Group chats are not synced.
- **Changes Meta makes on the app:**
  - linked devices are unlinked once (re-link them);
  - WhatsApp for Windows isn't a supported companion;
  - broadcast lists become read-only;
  - disappearing, view-once and live-location messages are turned off.
- **Disconnecting:** from the WhatsApp Business app → Settings → Account → Business Platform → Disconnect.

**Messenger:**
- **Token and permissions:** a Page access token with `pages_messaging`, `pages_manage_metadata` and `pages_read_engagement`.
- **Advanced Access:** reading conversations with people who have no role on the app needs Advanced Access (App Review) and a verified business.
- **History:** the Conversations API returns full details for only the **20 most recent messages** of each conversation.

**Instagram DMs:** the same Page token flow, with `instagram_basic`, `instagram_manage_messages` and `pages_manage_metadata`. Webhooks are accepted and stored once the owner turns on Instagram in settings.

**Webhooks:** Meta signs every delivery with `X-Hub-Signature-256` (HMAC-SHA256 with the app secret). Subscription uses the `hub.verify_token` handshake.

## 3. What you need to do (external prerequisites)

1. **Create a Meta developer app** (type: Business) owned by the JQ Electronics business portfolio. Complete **business verification** in Meta Business Manager.
2. **Set the Vercel environment variables** (Vercel → Project → Settings → Environment Variables). They're never shown in the app.
   - `META_APP_SECRET`: from App settings → Basic.
   - `META_VERIFY_TOKEN`: any long random string. Enter the same value in the webhook setup.
   - `META_TOKEN_KEY`: a long random string; it encrypts tokens stored in the database.
   - `CRON_SECRET`: a long random string, for the daily background run (Vercel sends it automatically).
   - For Messenger: `META_PAGE_ID` and `META_PAGE_ACCESS_TOKEN` (a long-lived Page token).
   - For WhatsApp coexistence: `META_APP_ID` and `META_ES_CONFIG_ID` (the Embedded Signup configuration, created under Facebook Login for Business with the WhatsApp onboarding variation).
3. **Subscribe the webhooks** in the Meta app:
   - Callback URL: `https://<your-domain>/api/meta`. Settings → Connections shows the exact URL.
   - Verify token: your `META_VERIFY_TOKEN`.
   - WhatsApp fields: `messages`, `smb_message_echoes`, `history`, `smb_app_state_sync`, `account_update`.
   - Page fields: `messages`, `message_echoes`, `messaging_referrals`, `messaging_postbacks`.
4. **Submit App Review** for:
   - `pages_messaging`, `pages_manage_metadata` and `pages_read_engagement` (Messenger);
   - `whatsapp_business_messaging` and `whatsapp_business_management` (Tech Provider);
   - `instagram_manage_messages` and `instagram_basic` (optional, for Instagram).
5. **After approval, in the app:**
   - Customer Intelligence → ⚙︎ → **Verify connection** (Messenger) → **Import past conversations**.
   - For WhatsApp: read the coexistence notes, tick the confirmation, press **Connect WhatsApp Business app**, then within 24 hours press **Import contacts** and **Import chat history**.
6. Allow staff devices under **Employee access**, if they should see Customer Intelligence.

Nothing in your WhatsApp account changes until you complete Meta's sign-up window yourself in step 5.

## 4. What works now and what waits on Meta

| | Status |
|---|---|
| Database, matching, rules engine, dashboard, conversation drawer, repair-window panel, follow-up actions, Sorin tools, AI summaries, budget, retention, deletion, export, audit log, daily job | **Working now**. Testable with **Demo data** (Settings → Load demo conversations, all marked "Demo"). |
| Webhook endpoint (signature check, dedupe, storage, retries) | **Working now**. It receives real messages as soon as the env vars and webhook subscription exist. |
| Messenger verify and history import | **Built**. It needs the Page token and Advanced Access; tested against a mocked Graph API. |
| WhatsApp coexistence onboarding and sync | **Built**. It needs Tech Provider approval, `META_APP_ID` and `META_ES_CONFIG_ID`; tested against a mocked Graph API. |
| Instagram | **Future-ready**: webhooks are parsed and stored when enabled. |

**Not verified against Meta:** this build environment has no Meta credentials, so every Meta call was tested against mocks built from Meta's documentation.

## 5. How it works

- **Storage:**
  - `comm_contacts` holds a person on a channel; `comm_messages` holds the original messages, unique on (channel, Meta message id).
  - `comm_events` holds raw webhook deliveries, deduplicated by body hash and retried by the daily job.
  - `comm_ticket_links` holds manual links.
  - `ci_items` holds findings, each with a stable `dedupe_key`.
  - `ci_contact_ai` holds the incremental AI summary; `ci_audit` is the audit log.
- **Matching:**
  - Only the **same phone number** links automatically. Trinidad numbers are normalised to `1868XXXXXXX`; 7-digit, `868…` and `+1 868…` forms all match.
  - A name alone becomes a "suggested" match for a person to confirm or reject.
  - Staff can link a conversation to a repair by hand.
- **Rules engine** (`lib/ci/engine.js`, no AI, no cost):
  - **Follow-ups:** no reply yet; asked for a price; complaint (stays open if the customer comes back unhappy); refund/warranty; went quiet after a quote.
  - **Commitments:** ready-by, will update, part arrival, honour price, check and update, warranty/discount. Due dates are taken **only** from what was said (today, tomorrow, weekdays, "on the 3rd", "Dec 15", "next week" ≈ approx). No date is invented.
  - **Opportunities:** quote not taken up, "after payday" (next mid-month or month-end, approx.), waiting on a part, enquiry without a quote.
  - Each finding is checked against the customer's actual repairs: an enquiry that became a repair is "won", and "ready by" is "met" once the repair is ready.
  - A person's decision (done, dismissed, snoozed, assigned) is never overwritten. Findings that no longer apply close automatically.
- **AI** (`lib/ci/ai.js`):
  - One call per conversation, only when it has new messages, sending only those messages, redacted.
  - The previous summary is carried forward.
  - Background summaries stop at 75% of the monthly budget, so chat keeps a reserve. Manual summaries stop at 90%.
  - Promises the AI finds are added only if they cite a real message in that conversation.
- **Sorin tools:** `customer_conversation`, `customer_followups`, `customer_intelligence` (including weekly comparison) and `search_conversations`. They're available only to the owner and allowed devices.
  - Sorin is told to cite message dates, channels and repairs; to separate facts, interpretation and recommendations; and to repeat data gaps.
  - For business questions, its answers cover: what it found, why it matters, the evidence, the impact, the action to take, and its confidence.
- **Daily job** (`vercel.json` cron, 06:17 Trinidad time, needs `CRON_SECRET`). It:
  - retries failed webhooks;
  - re-analyses conversations;
  - applies retention;
  - runs background summaries;
  - stores a digest, plus the weekly comparison on Mondays or daily.

## 6. Security and privacy

- **Credentials:** Meta tokens and keys live only in the server environment. Tokens obtained at runtime are stored **AES-256-GCM encrypted**, never sent to the page and never logged. Graph calls send the token in a header, not the URL.
- **Webhooks:** every delivery's signature is verified (constant-time compare). The handshake needs the verify token. Preview deployments ignore webhooks and app actions.
- **AI input:** before anything reaches an AI model, PINs, passcodes, passwords, one-time codes, card numbers (Luhn-checked), bank account numbers and emails are removed, and phone numbers are masked. Customer text is treated as data, never instructions.
- **Access:**
  - Owner sessions, and only the devices the owner allows.
  - Money follows "invoice figures"; estimated profit is owner-only.
  - Settings, connections, export, delete and demo data are owner-only.
- **Rate limit:** per-device rate limiting.
- **Audit log:** views, links, exports, deletions, summaries and setting changes are recorded.
- **Retention:** messages older than the retention period (default 365 days) are deleted daily; webhook payloads are kept 14 days once processed (60 days at most).
- **Deletion:** the owner can delete everything held about a conversation. Nothing changes in WhatsApp or Messenger.

## 7. Phases

- **Phase 1 — Foundation:** done (audit, Meta research, schema, matching, secure webhook, settings).
- **Phase 2 — Communication awareness:** done in code. Live sync waits on Meta approval.
- **Phase 3 — Revenue and operational intelligence:** done (rules engine, dashboard, follow-ups, commitments, opportunities, repair panel).
- **Phase 4 — Advanced business intelligence:** partly done:
  - demand, unavailable parts, channel conversion, reply times and the weekly comparison are in;
  - deeper forecasting and pricing analysis will be added as real conversation volume makes them reliable;
  - Sorin can already combine conversation data with metrics and inventory on request.

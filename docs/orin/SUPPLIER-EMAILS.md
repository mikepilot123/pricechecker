# Supplier order emails (owner only)

Sorin can watch your Gmail for order emails from your suppliers (Mobilesentrix to start), work out
the TTD amount, check whether that expense is already recorded, and **suggest** the expense.
Nothing is saved until you confirm it.

## What you'll see

- **Sorin → Needs your attention** (Admin Mode): "Mobilesentrix order #X — TT$7,598.50 (US$1085.50 × 7)
  isn't in your expenses — record it?" Tapping it asks Sorin to prepare the usual expense card; you tap Save.
- **Accounting → Expenses → Suggested** (Admin Mode): the same order as a dashed "needs your OK" row with
  **Review & add** (opens the normal expense form, filled in) and **Dismiss**.
- Ask Sorin directly: "Any new supplier orders?" / "Check my email for Mobilesentrix orders."
- **Sorin settings → Suppliers tab:** Connect / Disconnect Gmail, Check now, the US$ → TT$ rate (default 7), and
  the **list of suppliers** — each with a name (how it reads on expenses, e.g. "MobileSentrix") and its domain
  (mobilesentrix.com) or one address. Add or remove as many as you like.
- **Names, not addresses:** an order is filed under the supplier's name from that list; for a sender not named
  there, the email's display name ("MobileSentrix - Shipping Department" → "MobileSentrix"), else the domain.

## How it works

1. **Gmail, read-only.** Google's own sign-in page; only the `gmail.readonly` permission is requested, so
   nothing can be sent, changed or deleted. The long-lived token is stored encrypted (like the mailbox
   passwords) and never sent to the browser. Disconnect removes it and revokes it at Google.
2. **Only your suppliers' mail is looked at** — the domains in settings, and the real sender address is
   re-checked (a look-alike domain is dropped).
3. **Gemini (free tier) reads each new email** and says whether it is an order confirmation, with the order
   number, currency, total and date. Phone numbers and email addresses are removed first, the email is
   treated as data (never instructions), and the answer is checked: the order number and the total must
   appear in the email's own text, otherwise it's ignored.
4. **TTD = total × rate** (USD), plain arithmetic, not AI. Your card's real charge may differ slightly.
5. **Matching:** an expense already covers an order if its notes/vendor contain the order number, or the
   vendor is the supplier with an amount within about 6% of the converted total and a date within 3 weeks.
   Suggested expenses carry "Order #X (US$… × rate)" in the notes, so once you save it, it's recognised.
6. **When it checks:** when you open Admin Mode or the Expenses tab (at most every 10 minutes), when you press
   Check now, and once a day (Vercel cron, `/api/orin?job=supplierMail`, authenticated with `CRON_SECRET`).

No database tables are added: state is kept in `app_settings` (`gmail_link`, `supplier_orders`).

## One-time setup (you, not the app)

The app can't connect to Google until a Google sign-in app exists. You do this once:

1. Go to <https://console.cloud.google.com/>, create (or pick) a project.
2. **APIs & Services → Library →** enable the **Gmail API**.
3. **APIs & Services → OAuth consent screen:** User type **External**, add your Gmail as a **test user**
   (Testing mode is fine for one user; the refresh token may expire after 7 days in Testing mode — publish the
   app to "In production" to avoid reconnecting weekly; it only requests a sensitive read scope for your own account).
4. **Credentials → Create credentials → OAuth client ID → Web application.** Under **Authorised redirect URIs** add
   exactly: `https://pricechecker-cyan.vercel.app/api/orin` (your live app's address + `/api/orin`).
5. Copy the **Client ID** and **Client secret**, then paste them into **Sorin settings → Supplier emails → Google
   sign-in details** (Admin Mode) and tap **Save Google details**. The secret is stored encrypted and never shown
   again; Remove deletes it. (Advanced: setting `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` on the
   server also works and takes priority.) Never paste them into chat or commit them.
6. Open **Sorin settings → Supplier emails → Connect Gmail** and approve on Google's page.

Until step 5 is done, the Connect button is hidden, and nothing else changes.

## Privacy note

Gemini's free tier may use inputs to improve Google's products. Only supplier order emails (matching your
domains) are sent, with phone numbers and email addresses removed. If you'd rather not, turn off
"Look for supplier orders" in Sorin settings.

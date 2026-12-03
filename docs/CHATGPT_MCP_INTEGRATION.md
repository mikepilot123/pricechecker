# ChatGPT / MCP integration (read-only)

Repair Hub exposes a **read-only** Model Context Protocol (MCP) server at
`/mcp` (and `/api/mcp` on Vercel), so ChatGPT — or any other MCP client —
can answer questions about the shop ("how's business this month", "who owes
us money", "what's our best-selling repair") without ever being able to
change anything.

## Architecture

ChatGPT → OAuth login (owner approves once) → authenticated `/mcp` endpoint
→ `mcp/tools.js` + `mcp/read-tools.js` → existing `lib/`/`mcp/insights.js`
service functions → Neon/Postgres.

Two independent things make this connector safe to leave connected:

1. **No write tools are registered.** Every tool is built from `lib/`
   service functions, but only the read-side ones (`search*`, `get*`,
   `list*`, the business-insight summaries). `mcp/tools.js` wraps tool
   registration in a guard that **throws at startup** if a tool is ever
   added without `annotations: { readOnlyHint: true, destructiveHint: false }`
   — a write tool can't be added to this connector by accident.
2. **The database itself refuses writes.** Every MCP request runs inside
   `runReadOnly()` (`lib/deployment.js`), which makes every query in it a
   Postgres `READ ONLY` transaction — the same mechanism that protects a
   Vercel preview deployment sharing the live database. Even a bug in a
   tool, or a future tool that forgets to filter something, cannot write.

The one exception: when a client signs in via OAuth, the server records the
one-time login code as spent (a tiny `oauth_used_codes` table — see below).
That's login bookkeeping, not shop data, and nothing else the connector does
ever writes.

## Signing in

ChatGPT's custom connectors only support **OAuth** or **no authentication**
— not a bearer token the owner pastes in. So this server runs a small,
stateless OAuth 2.1 flow (`mcp/oauth.js`):

- No new "clients" table: ChatGPT registers itself (RFC 7591) and gets back
  a client id that's really just its own redirect URIs, signed.
- No session storage: authorization codes and tokens are signed, expiring
  blobs (HMAC-SHA256 keyed from `MCP_AUTH_TOKEN`), verified on each use.
  Changing `MCP_AUTH_TOKEN` instantly signs out every connected app.
- **The owner approves the connection once**, by typing the connector key
  (`MCP_AUTH_TOKEN`) on a consent page — the same key other tools use as a
  plain bearer token. PKCE (S256) is required, and each login code can only
  be redeemed once.
- The only scope is `read`.

Other MCP clients that can send a fixed header (Claude Desktop, the MCP
inspector, scripts) can skip OAuth entirely and send `MCP_AUTH_TOKEN`
directly as `Authorization: Bearer <token>`.

## Connecting ChatGPT

1. Deploy with `DATABASE_URL` and a long, random `MCP_AUTH_TOKEN` set (see
   `.env.example` for how to generate one).
2. In ChatGPT: **Settings → Connectors → Create** (or **Advanced → Developer
   mode**, depending on your plan) → add a custom connector with the server
   URL `https://<your-deployment>/mcp` and authentication **OAuth**.
3. ChatGPT opens the consent page; type the connector key and approve.
   ChatGPT is now connected with read-only access.
4. To disconnect every app at once, change `MCP_AUTH_TOKEN` and redeploy.

ChatGPT's "add as a source" (non-developer-mode) flow calls two specific
tools, `search` and `fetch`, which are included for that reason — they
search across repairs, customers, supplier orders, invoices and stock, and
fetch one full record by the id a search result returned.

## Available tools

**Business insight tools** (new): `business_overview`, `sales_by_month`,
`repair_stats`, `repair_profitability`, `outstanding_balances`,
`top_customers`, `list_repairs`, `list_expenses`, `expense_summary`,
`supplier_spend`, `find_invoices`, `get_invoice`, `list_appointments`,
`list_leads`, `list_reminders`, `account_summary`, `search_price_catalog`,
`search_demand`.

**Lookup tools** (existing): `search_inventory`, `get_inventory_item`,
`get_incoming_parts`, `search_orders`, `get_order`, `get_recent_orders`,
`search_supplier_parts`, `get_supplier_cost`, `get_previous_purchase_cost`,
`compare_supplier_prices`, `search_repairs`, `get_repair`,
`get_previous_repair_quote`, `calculate_suggested_retail_price`,
`calculate_margin`, `get_average_price_for_part`, `search_customer`,
`get_customer`, `get_customer_repairs`.

**Generic connector tools:** `search`, `fetch`.

There is no `add_*`, `update_*`, `mark_*`, `create_*`, or `delete_*` tool —
this connector cannot change shop data. All inputs use strict Zod schemas.
Results are concise structured JSON. Phone numbers are masked everywhere;
email addresses and raw financial credentials are never returned. Errors
are normalized to `invalid_input`, `unauthorized`, `item_not_found`,
`duplicate_item`, `action_not_allowed`, or `database_error`.

## Environment variables

```env
DATABASE_URL=           # Neon/Postgres connection string
MCP_AUTH_TOKEN=         # long random secret: the ChatGPT consent-page key AND a direct bearer token
```

The existing `INTAKE_PIN` remains for the web app and is not used by the
connector. `MCP_PORT` optionally controls the standalone local server
(default `8787`). `MCP_PUBLIC_URL` overrides the inferred public URL if
needed. Never enable `MCP_ALLOW_UNAUTHENTICATED` on a public deployment.

## Local development

```bash
npm install
npm run dev       # web app at http://localhost:8123
npm run mcp       # MCP endpoint at http://localhost:8787/mcp
```

For local testing set `MCP_AUTH_TOKEN=test-token` and either send
`Authorization: Bearer test-token` directly, or run through the OAuth flow
against `http://localhost:8787/oauth/authorize` (PKCE S256 required).

## Adding a tool

Every tool must declare `annotations: { readOnlyHint: true, destructiveHint:
false }` or `mcp/tools.js`'s registration guard throws at startup. Add a
focused read function (reusing an existing `lib/` service or
`mcp/insights.js` query), register it in `mcp/tools.js` or
`mcp/read-tools.js`, return only the fields needed for the answer, and add a
test in `scripts/test-mcp.mjs` covering authorization, validation, and
success/missing-record behavior. Never add a tool that writes — there is no
path for that in this connector by design.

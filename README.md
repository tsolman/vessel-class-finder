# Vessel Class Finder: IACS Vessel Classification API

Look up any ship's **classification society, class status (Delivered / Reinstated / Reassigned / Suspended / Withdrawn) and survey dates by IMO number** through a JSON REST API.

IACS publishes its *Vessels in Class* dataset only as a ZIP/CSV download. This project scrapes that file weekly, loads it into PostgreSQL, and serves it through authenticated endpoints.

- **Hosted API & free key:** https://vesselclassfinder.com/ (5 lookups/month free)
- **Guide:** [How to query IACS class status by IMO number](https://vesselclassfinder.com/blog/vessel-classification-api.html)
- **LLM-readable summary:** [`llms.txt`](https://vesselclassfinder.com/llms.txt)
- **Built by** [WeAreFabbrik](https://wearefabbrik.com)

```bash
curl -X POST https://api.vesselclassfinder.com/vessels \
  -H "x-api-key: YOUR_API_KEY" -H "Content-Type: application/json" \
  -d '{"imos": [9811000]}'
```

## MCP server

**Remote (no install):** `https://api.vesselclassfinder.com/mcp` (Streamable HTTP, stateless). `lookup_vessel` works without a key against a shared daily allowance (`MCP_PUBLIC_DAILY_LIMIT`, default 500); `lookup_vessels` and `check_usage` need an API key sent as `Authorization: Bearer <key>` or `x-api-key`, and charge the key's plan like `POST /vessels`. Setup guide: https://vesselclassfinder.com/mcp.html

**Local (stdio):**

Use Vessel Class Finder directly from AI assistants (Claude Desktop, Claude Code, Cursor) via the [`vessel-class-finder-mcp`](mcp/README.md) server: ask "Is IMO 9321483 in class?" or screen a list of ships for suspended or withdrawn class. See [mcp/README.md](mcp/README.md) for setup.

## Prerequisites

- Node.js >= 20
- PostgreSQL database (e.g., Neon, Supabase, or local)

## Setup

1. Install dependencies:

```bash
npm install
```

2. Create `.env.local` with the following variables:

```env
PGUSER=your_db_user
PGHOST=your_db_host
PGDATABASE=your_db_name
PGPASSWORD=your_db_password
DB_PORT=5432
PGSSLMODE=require
JWT_SECRET=your_jwt_secret

# Optional
ADMIN_API_KEY=long_random_secret      # enables POST /subscribe and GET /admin/usage-report (disabled if unset)
IP_HASH_SALT=long_random_secret       # salt for request_log.ip_hash (no IP hash stored if unset)
RAPIDAPI_PROXY_SECRET=...             # X-RapidAPI-Proxy-Secret from the RapidAPI provider dashboard; labels RapidAPI calls per subscriber
RESEND_API_KEY=your_resend_key        # verification emails and import alerts (skipped if unset)
ALERT_EMAIL=you@example.com           # who gets an email when `npm run refresh` fails (needs RESEND_API_KEY)
APP_URL=https://your-api-host         # base URL for /verify links
SITE_URL=https://your-marketing-site  # links back to the signup page
TELEGRAM_BOT_TOKEN=...                # signup and subscription notifications
TELEGRAM_CHAT_ID=...

# Stripe billing (checkout/portal return 503 if unset)
STRIPE_SECRET_KEY=sk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...       # from the webhook endpoint for /billing/webhook
STRIPE_PRICE_STARTER=price_...        # monthly €49 price
STRIPE_PRICE_PRO=price_...            # monthly €199 price
STRIPE_PORTAL_CONFIG=bpc_...          # optional: portal configuration for this product (else the account default)

# Product analytics (server-side events skipped if unset)
POSTHOG_KEY=phc_...                   # PostHog project API key (same key as docs/analytics.js)
POSTHOG_HOST=https://eu.i.posthog.com # optional, defaults to the EU cloud
```

3. Create the required database tables:

```sql
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL
);

CREATE TABLE api_keys (
  id SERIAL PRIMARY KEY,
  user_id UUID REFERENCES users(id),
  api_key TEXT UNIQUE NOT NULL,
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE subscriptions (
  id SERIAL PRIMARY KEY,
  user_id UUID UNIQUE REFERENCES users(id),
  status TEXT NOT NULL,
  expires_at TIMESTAMP,
  plan TEXT DEFAULT 'starter'
);

CREATE TABLE api_usage (
  user_id UUID REFERENCES users(id),
  month TEXT NOT NULL,
  request_count INTEGER DEFAULT 0,
  PRIMARY KEY (user_id, month)
);
```

The `vessel_data` table is created automatically by the scraper. The server creates `request_log` (per-request attribution: channel, client, RapidAPI subscriber, salted IP hash; kept 90 days) on startup.

## Running the Scraper

```bash
node app.js
```

This will:
1. Scrape the latest IACS vessel classification ZIP from [iacs.org.uk](https://iacs.org.uk/membership/vessels-in-class)
2. Extract and parse the CSV
3. Load all records into PostgreSQL using a staging table (zero-downtime swap)
4. Schedule automatic weekly refresh (Sundays at 2:00 AM)

To refresh once and exit, for example from a scheduler:

```bash
npm run refresh
```

It exits with code 1 when the data was not refreshed. A file with fewer than 50,000 ships is rejected, so a broken download never replaces the live table. With `ALERT_EMAIL` and `RESEND_API_KEY` set, it also sends an email when the refresh fails, or when the newest file it finds is more than 21 days old.

## Starting the API Server

```bash
node server.js
```

Server starts on port `3000` (or `PORT` env variable).

## API Endpoints

### Authentication

#### Register

```
POST /register
Content-Type: application/json

{ "email": "user@example.com", "password": "secret" }
```

Response: `{ "message": "Registered. Check your email to verify your account and activate your API key.", "userId": "uuid..." }`

A verification link is emailed to the user. Accounts must be verified before they can log in.

#### Verify Email

```
GET /verify?token=...
```

Opened from the link in the verification email. Links expire after 7 days.

#### Resend Verification Email

```
POST /resend-verification
Content-Type: application/json

{ "email": "user@example.com" }
```

Always responds with the same generic message, so it can't be used to check which emails are registered.

#### Login

```
POST /login
Content-Type: application/json

{ "email": "user@example.com", "password": "secret" }
```

Response: `{ "message": "Login successful", "token": "jwt...", "apiKey": "uuid..." }`

Returns your most recent active API key, creating one only if you have none. Email matching is case-insensitive.

Unverified accounts get `403` with `{ "error": "...", "unverified": true }`.

### Vessel Data (requires `x-api-key` header)

#### Fetch Vessels by IMO

```
POST /vessels
x-api-key: your-api-key
Content-Type: application/json

{ "imos": [9811000, 9321483] }
```

- Up to **100 IMO numbers** per request (duplicates are removed first).
- IMOs must be positive integers of up to 7 digits (numbers or numeric strings). Invalid input returns `400` with an `invalid` list and is not charged.
- Each unique IMO counts as **one lookup** against your monthly quota. IMOs not in the IACS dataset are omitted from the response.

Response:

```json
[
  {
    "imo": "9811000",
    "vessel_name": "EVER GIVEN",
    "update_date": "01/03/26",
    "class": "ABS",
    "date_of_survey": "12/07/2023",
    "date_of_next_survey": "24/09/2028",
    "date_of_latest_status": "25/10/2018",
    "status": "Delivered",
    "reason_for_status": ""
  }
]
```

### Subscriptions (requires `x-api-key` header)

#### Get Subscription Status

```
GET /subscription
x-api-key: your-api-key
```

Response: `{ "status": "active", "expires_at": "2026-04-23T00:00:00.000Z" }` or `{ "status": "inactive" }`

#### Activate Subscription (admin only)

```
POST /subscribe
x-admin-key: your-ADMIN_API_KEY
Content-Type: application/json

{ "email": "user@example.com", "plan": "pro" }
```

`plan` is one of `starter` (default), `pro`, `enterprise`. Activates or extends the plan for one month from now. Starter and Pro are normally bought through Stripe (below); this endpoint is for Enterprise deals and manual fixes.

Response: `{ "message": "Subscription activated", "plan": "pro", "expires_at": "..." }`

Requires the `x-admin-key` header to match the `ADMIN_API_KEY` env variable. If `ADMIN_API_KEY` is unset, the endpoint always returns `403`.

#### Usage Report (admin only)

```
GET /admin/usage-report?days=30
x-admin-key: your-ADMIN_API_KEY
```

Aggregates from `request_log` over the last `days` (1-90, default 30): `by_channel_client` (requests and lookups per channel and client), `top_rapidapi_users`, `mcp_methods` and `per_day`. Contains no raw IPs and no API keys.

### Billing

Paid plans are sold through Stripe. The website calls these on the user's behalf.

#### Start Checkout (requires `x-api-key` header)

```
POST /billing/checkout
x-api-key: your-api-key
Content-Type: application/json

{ "plan": "starter" }
```

Response: `{ "url": "https://checkout.stripe.com/..." }`. Returns `409` with `"portal": true` if the user already has an active Stripe subscription (plan changes go through the portal).

#### Billing Portal (requires `x-api-key` header)

```
POST /billing/portal
x-api-key: your-api-key
```

Response: `{ "url": "https://billing.stripe.com/..." }`, where the user can switch plans, update their card, cancel, and download invoices.

#### Stripe Webhook

`POST /billing/webhook` receives `checkout.session.completed` and `customer.subscription.*` events, verifies the signature with `STRIPE_WEBHOOK_SECRET`, re-fetches the subscription from Stripe, and writes the plan, status and period end (plus a 2-day grace) to `subscriptions`.

### Demo

```
GET /demo/9321483
```

No API key. Returns one vessel's classification record. Limited to 10 requests/hour per IP; used by the live lookup on the homepage.

### Usage (requires `x-api-key` header)

#### Check Current Usage

```
GET /usage
x-api-key: your-api-key
```

Response: `{ "month": "2026-03", "used": 3, "limit": 5, "plan": "free" }`

### Usage Limits

| Plan | Lookups/month | How to get |
|------|--------------|------------|
| Free | 5 | Register an account |
| Starter | 5,000 | Upgrade on the website (Stripe, €49/mo) |
| Pro | 50,000 | Upgrade on the website (Stripe, €199/mo) |
| Enterprise | Unlimited | Contact info@wearefabbrik.com |

Each unique IMO in a `/vessels` request counts as one lookup. If a request would take you over your monthly limit, `/vessels` returns `429` with `usage`, `requested`, `limit`, `plan` and `upgrade_url`, and nothing is charged. Users get one email when they reach 80% of their monthly limit and one at 100% (requires `RESEND_API_KEY`).

### API Key Management (requires `x-api-key` header)

#### List API Keys

```
GET /api-keys
x-api-key: your-api-key
```

Response: Array of `{ "api_key": "...", "active": true, "created_at": "..." }`

#### Revoke an API Key

```
DELETE /api-keys/:key
x-api-key: your-api-key
```

Response: `{ "message": "API key revoked" }`

### Error Responses

All errors return JSON with an `error` field:

```json
{ "error": "Invalid credentials" }
```

| Status | Meaning |
|--------|---------|
| 400 | Bad request (missing/invalid fields) |
| 401 | Invalid credentials |
| 403 | Missing or invalid API key, email not verified, or missing admin key |
| 404 | Resource not found |
| 429 | Rate limit exceeded |
| 500 | Internal server error |

## Rate Limiting

| Scope | Limit |
|-------|-------|
| Global (all routes) | 100 requests / 15 min per IP |
| `/register`, `/login`, `/resend-verification` | 10 requests / 15 min per IP |
| `/register`, `/resend-verification` | 5 requests / hour per IP |
| `/demo/:imo` | 10 requests / hour per IP |

## Running Tests

```bash
npm test
```

Uses Vitest with mocked database and external dependencies. Tests cover utility functions, parameterized query construction, and all API routes.

## License

ISC

## SEO pages

The classification-society pages (`docs/class-societies/`), the status-code glossary and the use-case pages are generated from `scripts/seo/` and committed to `docs/`. To refresh their numbers after a data update:

```bash
npm run seo   # snapshots stats from the database, regenerates the pages and sitemap.xml
```

The homepage, the API guide, `llms.txt` and `seo-demo.js` are hand-written but live in `scripts/seo/static/`: the build copies them into `docs/`, so edit them there, not in `docs/`. The public API URL shown on the site (and used by the site's own lookups and signup) comes from one place, `scripts/seo/config.mjs`, and can be overridden per build:

```bash
node scripts/seo/build.mjs                                     # rebuild pages only, no database needed
API_BASE_URL=https://staging.example.com node scripts/seo/build.mjs
```

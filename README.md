# Vincent's Fix & Fetch OS

Free Cloudflare-hosted system for Vincent's Fix & Fetch (Topeka, Kansas):

- **Public diagnostic dashboard** — customer picks equipment (push mower, riding mower,
  snow blower, trimmer/blower, generator), walks a simple decision tree of safe
  "won't start" checks, then **Book Now**. No customer accounts.
- **Admin job tracker** — Carter only. Queue, statuses, call/text templates,
  diagnostic answers attached to every job.
- **Automated invoicing** — line items (presets: Diagnostic $30, Labor $40/hr,
  Blade sharpening $5), printable invoice, **Paid checkbox** (cash/check).
- **Accounting sync** — issuing an invoice reserves a row in the 2027 Master
  Cashflow sheet's Jobs tab (Invoice # auto-fills from the row); ticking Paid
  updates the payment method. Income tab fills itself from Jobs. Duplicate-proof
  via a sync ID stored in the row's Notes.

Stack: Cloudflare Workers + static assets + D1 (SQLite). No build step, no
framework, no paid services. Money stored as integer cents.

## Local development / verification

```sh
npm test                                   # logic + tree + API end-to-end tests
ADMIN_PASSWORD=test123 npm run dev:local   # http://localhost:8787 (admin: /admin)
```

## Deploy (one-time setup)

Prereqs Carter does once: free Cloudflare account, GitHub repo `fix-and-fetch-os`.

```sh
npm install
npx wrangler login
npx wrangler d1 create fix-fetch-os        # paste the database_id into wrangler.toml
npm run db:init                            # create tables in production D1
npx wrangler secret put ADMIN_PASSWORD     # strong password, Carter chooses
npx wrangler secret put SESSION_SECRET     # long random string
npm run deploy                             # -> https://vincents-fix-and-fetch.<account>.workers.dev
```

### Google Sheets sync (one-time)

1. Google Cloud Console → create project → enable **Google Sheets API**.
2. Create a **service account**, download its JSON key.
3. Share **only** the "Master Cashflow Spreadsheet 2027" with the service
   account's email as Editor. (Not the whole Drive.)
4. `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON` (paste the JSON)
5. `npx wrangler secret put SHEET_ID` (the spreadsheet ID from its URL)
6. Redeploy. Admin banner disappears when sync is connected; use
   "Retry sheet sync" on any job that was issued before setup.

Invoice numbering: the sheet's Invoice # is `ROW()-1`, so the app reserves the
first empty Jobs row when an invoice is issued and reads the number back.
Manual sheet entries and app entries share one numbering sequence — no collisions.

### Spam protection (recommended before posting publicly)

1. Cloudflare dashboard → Turnstile → add widget for the site hostname.
2. Put the site key in `public/index.html`:
   `<meta name="turnstile-site-key" content="...">` in `<head>`.
3. `npx wrangler secret put TURNSTILE_SECRET`, redeploy.

Honeypot + rate limits + duplicate detection are always on.

### Admin hardening (recommended)

1. Cloudflare Zero Trust → Access → add application for `/admin*` and
   `/api/admin/*`, allow only Carter's email.
2. In `wrangler.toml` set `ADMIN_EMAIL`, `CF_ACCESS_TEAM_DOMAIN` (the
   `<team>` in `<team>.cloudflareaccess.com`), `CF_ACCESS_AUD` (the Access
   application's Audience tag), and `DISABLE_PASSWORD_LOGIN = "1"`, redeploy.
   Password login turns off and old session cookies stop working; the Worker
   verifies the Access JWT signature on every API call.
3. `SESSION_SECRET` must be set (16+ chars) or admin sign-in fails closed.
   Bump `SESSION_VERSION` to revoke all sessions.

### New-booking email alerts (optional, free)

Create a Resend account, then:
`npx wrangler secret put RESEND_API_KEY` and set `ALERT_EMAIL` as a secret/var.
Without it, bookings simply appear in the admin queue.

## Security notes

- Customer data (name/phone/email/address) lives in D1; only the admin API can
  read it, behind password session (httpOnly, Secure, SameSite cookie, 12 h,
  login rate-limited) and optionally Cloudflare Access.
- Public booking endpoint: server-side validation, length limits, honeypot,
  per-IP rate limit, duplicate guard, optional Turnstile. No PII in URLs.
- Secrets live in Cloudflare secrets, never in git. Service account can touch
  only the one spreadsheet.
- Security headers + CSP via `public/_headers`.
- Backups: `npx wrangler d1 export fix-fetch-os --remote --output=backup.sql`
  regularly; test a restore before relying on it. The Google Sheet is an
  independent accounting record.
- No payment card data ever enters the system (cash/check only).

## Phase 2 ideas

Photo upload of model plate (R2), Workers AI symptom summaries, seasonal
reminder emails, customer status lookup link, parts inventory.

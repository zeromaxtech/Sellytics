# Sellytics

An order-monitoring, shipping-alert, and weekly-digest platform for print-on-demand (POD) sellers. Users register, connect a Printify store with their own API token (encrypted at rest with AES-256-GCM), view live order feeds, receive issue alerts, and get digest emails via Brevo.

## Features

- Email/password accounts (Supabase Auth, sessions via access tokens)
- Connect a Printify store with **your own API token** — never your password; tokens are encrypted at rest (AES-256-GCM) and decrypted only server-side while making requests on your behalf
- Live shop stats: shop title + total order count (from Printify pagination metadata, not just the first page)
- Live order feed via signature-verified Printify webhooks (`X-Pfy-Signature`) and Supabase Realtime (buyer PII stripped before storage)
- Browser push alerts for problem orders (VAPID web push), with `on-hold` / `payment-not-received` cancellation from the dashboard
- Installable PWA with an offline app shell (`public/sw.js`; API data is never cached)
- On-demand and weekly digest emails via Brevo HTTPS Transactional API
- Scheduled weekly digest triggered by GitHub Actions (`.github/workflows/weekly-digest.yml`)
- Built-in seller playbook tips for product, YouTube and Instagram growth (no external AI service required)
- Account deletion cascades to stored connections and user-owned records
- Privacy Policy, Terms of Service, and Impressum pages

## Tech Stack

| Layer | Technology |
| --- | --- |
| API & Server | Node.js + Express 5 (`server.js`) |
| Hosting | Render Docker Web Service (`Dockerfile`) |
| Scheduled Jobs | GitHub Actions (`POST /api/cron/digest`) |
| Database + Auth | Supabase (Postgres, Row Level Security) |
| Store Integration | Printify REST API v1 + Webhooks |
| Email | Brevo HTTPS Transactional API |

## Setup (Local)

```bash
npm install
cp .env.example .env   # fill in real values
npm test               # run automated tests
npm start              # http://localhost:3000
```

Trigger the digest manually:
```bash
curl -X POST localhost:3000/api/cron/digest -H "x-cron-secret: $CRON_SECRET"
```

## Environment Variables

See [`.env.example`](.env.example) for the complete list of environment variables (`PORT`, `ALLOWED_ORIGINS`, `APP_BASE_URL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `ENCRYPTION_KEY`, `CRON_SECRET`, `BREVO_API_KEY`, `EMAIL_FROM`, `SUPPORT_DESTINATION_EMAIL`, `PRINTIFY_WEBHOOK_SECRET`, `DELAYED_SHIPPING_DAYS`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`).

## Supabase Migrations

Run these in order in the Supabase SQL editor:
1. `supabase/migrations/000_store_connections.sql`
2. `supabase/migrations/001_daily_tips.sql`
3. `supabase/migrations/002_orders_feed.sql`
4. `supabase/migrations/003_alerts_push_rate_limit.sql`

For existing databases, run `supabase/preflight_store_connections.sql` first and confirm `shop_id` / `shop_title` permissions are owned by the server role only. `000_store_connections.sql` installs RLS plus a trigger that blocks browser roles from setting or changing `shop_id` / `shop_title`.

## API Routes

- `GET /health` — unauthenticated Render health check
- `GET /public-config` — public Supabase URL/anon key + VAPID public key
- `POST /register` / `POST /login` / `POST /auth/refresh` — Supabase authentication and silent token refresh
- `POST /connect-printify` — encrypt and save Printify API token
- `GET /api/printify/capabilities` — read-only Printify endpoint capability check
- `GET /shop-stats` — shop title and total order count
- `GET /orders` / `POST /orders/:id/cancel` — live order feed & guarded cancellation
- `POST /webhooks/printify` / `POST /webhooks/register` — Printify webhooks
- `POST /send-digest` / `POST /api/cron/digest` — digest email triggers
- `GET /daily-tips` — built-in seller tips
- `POST /contact` — support message relay via Brevo
- `POST /push/subscribe` / `POST /push/unsubscribe` — Web Push subscriptions
- `POST /delete-account` — permanent account and data deletion

## Trademark

Sellytics is an independent tool and is not affiliated with, endorsed by, or certified by Printify.

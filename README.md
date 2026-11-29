# MacroSnap backend

The API behind the MacroSnap Flutter app: meal analysis, diet plans, the Guru
chat, subscriptions, leaderboards, friend leagues, account deletion, and the
cron jobs that keep the leaderboard bounded. It runs as a single Node/Express
service on Vercel and answers JSON only.

## Run it

```bash
npm install
cp .env.example .env      # then fill in the values
npm start                 # http://127.0.0.1:3000 (PORT overrides)
```

```bash
npm test                  # route tests against an in-memory Firestore/PG fake
npm run lint              # eslint.config.js — recommended rules, Node globals
npm run test:rules        # Firestore rules, needs a JVM (emulator on :8085)
```

CI (`.github/workflows/ci.yml`) runs lint and the route tests on every push and
pull request to `main`; the rules suite runs as a second job with Java 17.

## What it talks to

- **Postgres** (`DATABASE_URL`) — the source of truth for meals, users,
  referrals and payment records. Without it the server boots "degraded": routes
  that need it answer 503 and Firestore-backed routes keep working.
- **Firestore** (Firebase Admin, `FIREBASE_SERVICE_ACCOUNT_JSON`) — the app's own
  store: meals backup, habits, water, weight, step history, scan counts, the
  leaderboard, friend leagues and the deletion tombstones. The server writes
  here directly for everything the app reads.
- **Gemini** (`GEMINI_KEY`) — meal vision and the diet plan / chat generations.
- **Razorpay** (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`) — subscriptions and
  webhooks; the webhook signature is verified against the raw body.

### The Postgres ↔ Firestore split is frozen, not half-migrated

Meals were mirrored into Firestore as "phase 1" of a migration that was never
finished. That is now the settled shape, not a work in progress: Postgres stays
authoritative for anything money- or history-critical (payments, subscriptions,
meal rows), Firestore is authoritative for what the app reads on device. A new
write that both stores need must be written to both, in that order, and a
failure in the Firestore half must not roll back a committed payment. There is
no scheduled cutover; a future migration is a project of its own.

## Layout

```
server.js          every route, the middleware and the cron handlers
auth.js            Firebase ID-token verification (checkRevoked on) + identityOf
leaderboard.js     scoring table, week/day keys, name keys, board paths
firestore.js       Admin initialisation, getDb/del/set helpers, enabled flag
backfill_firestore.js  one-off backfill tool (npm run backfill)
test/              node:test route suites + test/rules for the emulator
```

`server.js` is 5,400 lines and 48 routes; splitting it into modules
(`routes/leaderboard.js`, `routes/payments.js`, …) with no behaviour change is
the next structural task. Until then, keep new helpers next to the routes that
use them rather than adding more globals to the top.

## Operational notes

- **Leaderboard retention.** `GET|POST /cron/leaderboard-gc` (Vercel cron,
  weekly) deletes boards older than 28 days. It requires `CRON_SECRET` in
  `x-cron-secret` or as `Authorization: Bearer`, compared in constant time, and
  reads only the 50 oldest week documents per run.
- **Rate limiting.** Counters live in Firestore (`rateLimits`) and are
  incremented in a transaction, so the cap holds across serverless instances.
  If that store is down the guard falls back to a per-process counter and logs a
  warning: the limit is weaker while the outage lasts, but a Firestore hiccup
  does not take every limited route offline. That trade is deliberate.
- **App Check is not enforced.** Requests are authenticated by a Firebase ID
  token and nothing else, so a modified client can still call the API directly.
  Adding it means registering the provider in the Firebase console, ship­ping a
  client that sends `X-Firebase-AppCheck`, and only then verifying it here —
  enforcing first would 401 every installed app.
- **Secrets.** `TOMBSTONE_SECRET` is required in production (the server refuses
  to boot without it) and must never change: it keys the HMAC that stops a
  deleted account from claiming the intro offer again.

## Deploy

```bash
vercel --prod --yes
curl https://macro-snap-backend.vercel.app/health
```

`vercel.json` holds the cron schedule. `CRON_SECRET` and the rest of the
production values live in the Vercel project's environment, never in the repo.

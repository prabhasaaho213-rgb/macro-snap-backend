# MacroSnap backend

The API behind the MacroSnap Flutter app: meal analysis, diet plans, the Guru
chat, subscriptions, leaderboards, friend leagues, account deletion, and the
cron jobs that keep the leaderboard bounded. It runs as a single Node/Express
service on Vercel and answers JSON only.

## Run it

Use Node.js 24 (24.12 or newer) for the backend and rules tests. The version is pinned in package.json for Vercel deployments.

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
- **Razorpay** (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`) — legacy subscription
  webhooks and cancellation. New checkout is disabled.

### Data stores

Firestore serves the app's synced data and entitlements. PostgreSQL remains
available for legacy records when configured. Meal edits sync on launch/resume
with per-record conflict handling. Retire the legacy store only after auditing
and migrating its remaining records and verifying backups.

## Authentication and payments

The API accepts Google sign-in and verified legacy password sessions. Keep
Email/Password enabled in Firebase while password-only accounts recover and
link Google. Unverified email sessions are rejected.

The Play AAB uses Google Play Billing. Set `PLAY_PACKAGE_NAME`,
`PLAY_MONTHLY_PRODUCT_ID`, `PLAY_YEARLY_PRODUCT_ID`, `PLAY_PUSH_AUDIENCE`
and `PLAY_PUSH_SERVICE_ACCOUNT`. Grant the Firebase service account Android
Publisher access, configure authenticated Pub/Sub push at
`/payment/google-play/notifications`, then run
`node tools/check_play_setup.js`. Send a Play Console test notification
separately and confirm receipt. Existing subscriptions without a verifiable
token need support reconciliation.

The GitHub APK does not offer new purchases. Keep the legacy Razorpay keys
and webhook secret configured securely while existing mandates are active.
Verify webhook delivery and cancellation before retiring them.

Gemini usage is logged as aggregate token counts. Set the optional input and
output USD-per-million variables to the actual model and tier prices for
approximate cost estimates. Chat and diet generation have daily per-account
limits, and AI routes require the shared rate-limit store.

## Layout

```
server.js          app setup, middleware, and remaining feature routes
payment_routes.js  legacy Razorpay verification, webhooks and payment status
gemini_prompts.js   scan schema and prompts for scanning, meal plans and Guru
auth.js            Firebase ID-token verification (checkRevoked on) + identityOf
leaderboard.js     scoring table, week/day keys, name keys, board paths
firestore.js       Admin initialisation, getDb/del/set helpers, enabled flag
backfill_firestore.js  one-off backfill tool (npm run backfill)
test/              node:test route suites + test/rules for the emulator
```


The payment routes use the shared authentication and storage services. Scan
responses use Gemini structured output and still pass through server-side
normalization before reaching the app.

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
- **App Check.** The pre-sign-in Play install endpoint validates the Firebase
  App Check token for the registered Android app. Account routes use Firebase
  ID tokens. Firebase service enforcement is managed separately in the console.
- **Secrets.** `TOMBSTONE_SECRET` is required in production (the server refuses
  to boot without it) and must never change: it keys the HMAC that stops a
  deleted account from claiming the intro offer again.

## Legacy referrals and entitlements

New referral rewards are discontinued. `/referral/apply` returns HTTP 410 and
cannot grant Pro. The rate-limit entry remains to protect that compatibility
endpoint. The code-generation and lookup endpoints and `referral_code` storage
remain for older app versions. They do not award subscriptions.

Keep `pro_until` and its expiry checks. Existing time-limited grants and paid
access may still use it, and removing it could revoke valid access. Retire
legacy fields only after checking deployed data and older-client usage.

## Deploy

```bash
vercel --prod --yes
curl https://macro-snap-backend.vercel.app/health
```

`vercel.json` holds the cron schedule. `CRON_SECRET` and the rest of the
production values live in the Vercel project's environment, never in the repo.
# Free photo rechecks

`POST /analyze` charges the original scan and returns a short-lived
`scan_receipt` for a result. `POST /analyze/recheck` accepts that
receipt with the same photo and does not consume the daily scan allowance.
Receipts are bound to the signed-in user and photo, expire after one hour,
and permit three successful rechecks. Failed or low-confidence responses return
the recheck slot. Older results without a receipt need a new scan.

Configure Firestore TTL on the `expiresAt` field of the
`scanCorrectionReceipts` collection group to remove expired receipt documents.
Clients have no access to this collection under the supplied rules.

## Admin Gemini usage

The admin dashboard reads `GET /admin/gemini-usage` using the same verified
owner authorization as the other admin tools. The backend records daily
aggregate counts in `geminiUsageDaily`. No prompts, images, user IDs or API
keys are stored in these documents. Existing calls are not backfilled.
Writes are best effort and bounded so a monitoring outage cannot block a scan.
Daily counters are spread across eight shards per model to reduce write
contention. Check `gemini_usage_tracking_unconfirmed` in server logs if
dashboard totals look low. A failed or timed-out write can leave gaps.
The dashboard shows UTC-day and trailing seven-day totals, operation counts,
429 responses and estimated cost. Estimates can differ from Google billing.

Set `GEMINI_DAILY_REQUEST_ALERT` and `GEMINI_DAILY_USD_ALERT` to customize
dashboard warnings. Defaults are 1,000 requests and USD 1 per UTC day.
Warnings appear at 80% and become critical at 100%. Set either to 0 to
disable it. These are display thresholds and do not stop requests or reflect
the project's Google quota. View the actual limits in Google AI Studio.

The default standard-price estimate for `gemini-3.5-flash-lite` is USD
0.30/M input tokens and 2.50/M output tokens including thinking tokens.
Set both `GEMINI_INPUT_USD_PER_MILLION` and
`GEMINI_OUTPUT_USD_PER_MILLION` if using different pricing or a different
model. Calls without usable token metadata or prices are marked unpriced.
Deploy this backend and the updated app to see the card. Alerts are shown
inside the dashboard and do not send push notifications.

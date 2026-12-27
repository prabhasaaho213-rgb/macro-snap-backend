const { usageSummary, reserveDailyAi, refundDailyAi } = require('./ai_usage');
const { usageConfig, usageEvent, recordUsage } = require('./gemini_usage_dashboard');
require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const sharp = require('sharp');
const { Pool } = require('pg');
const firestore = require('./firestore');
const { requireAuth, identityOf } = require('./auth');
const { registerAdminDashboard } = require('./admin_dashboard');
const { scanRequest, parseScanCorrection, verifyScanCorrection, parseScanResponse, dietPlanPrompt, CHAT_SYSTEM_PROMPT, guruContextBlock } = require('./gemini_prompts');
const { registerPaymentRoutes } = require('./payment_routes');
const { createPlayBilling } = require('./play_billing');
const playBilling = createPlayBilling(firestore);
const { registerFoodCatalog } = require('./food_catalog');
const { registerTextLog } = require('./text_log');
const lb = require('./leaderboard');
const { maintainFriendLeagues } = require('./friend_maintenance');

const Razorpay = require('razorpay');
const crypto = require('crypto');

const app = express();
// Vercel terminates requests at its trusted proxy. Do not trust arbitrary
// forwarded headers on a directly exposed self-hosted server.
if (process.env.VERCEL === '1' && typeof app.set === 'function') {
  app.set('trust proxy', 1);
}

// ─── Security headers ─────────────────────────────────────────────────
// helmet owns the baseline now: it sets the same headers this file used to
// hand-roll (nosniff, DENY framing, no-referrer, HSTS, a permissions policy)
// plus the cross-origin isolation headers that list was missing, and it removes
// X-Powered-By. Nothing here governs CORS — the origin allowlist below does —
// and none of it can break a JSON client.
app.use(
  helmet({
    // The API is JSON except for /join/:code, which sets a nonce-based CSP
    // below. Framing stays DENY rather than helmet's SAMEORIGIN default.
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    frameguard: { action: 'deny' },
    hsts: { maxAge: 31536000, includeSubDomains: true },
    referrerPolicy: { policy: 'no-referrer' },
  })
);

// Uploads are buffered in MEMORY, so an unbounded body is an unbounded RAM
// allocation per request — one oversized file could take the process down.
// Cap it well above anything the app actually sends (the client compresses to
// a ~1024px JPEG) and let multer reject anything bigger with LIMIT_FILE_SIZE,
// which the error handler below turns into a clean 413.
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

// Capture the raw request body for every request so the Razorpay payment
// webhook can verify its HMAC signature against the exact bytes sent
// (express.json alone would only give us the parsed object).
// A 100 KB (Express's default) body cap is too small for /meals/sync, which
// posts the user's whole history on a first login: ~200 bytes per meal means a
// few hundred meals is already past it, and the client would get a 413 that
// looks like a server fault. 1 MB is far above any legitimate batch and still
// bounds the parse. (Images never come through here — they are multipart.)
app.use(
  express.json({
    limit: '1mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

// ─── CORS: allowlist, not `*` ──────────────────────────────────────────
// The Flutter app is not a browser and sends no Origin header, so it needs no
// CORS at all. Only the web build (and the marketing/docs pages) do, and
// `Access-Control-Allow-Origin: *` on an API that authenticates with a Bearer
// token lets ANY site a user visits call it with that user's token.
//
// CORS_ORIGINS is a comma-separated allowlist. When it is unset nothing is
// echoed, which is correct for the app and fails closed for the web.
const CORS_ORIGINS = String(process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim().replace(/\/$/, ''))
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.includes(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    // Any response can differ per Origin, so caches must key on it.
    res.header('Vary', 'Origin');
    res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Authorization,Content-Type');
    res.header('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Postgres is now OPTIONAL. When DATABASE_URL is unset (e.g. Vercel free
// tier) the server runs fully on Firestore: every Postgres call degrades
// gracefully through the safe dbq() helper below and scan limits /
// subscription state are read from Firestore instead.
const dbAvailable = !!process.env.DATABASE_URL;
// TLS to Postgres is VERIFIED by default. `rejectUnauthorized: false` accepted
// any certificate, so anyone able to answer on the database host could present
// their own and read every query (IDs, payment rows, subscription state) in
// clear. Managed providers ship a trusted CA, so verification normally just
// works; PG_SSL_NO_VERIFY=1 is the escape hatch for a provider with a private
// CA (mount its CA and pass it in PGSSLROOTCERT instead when possible).
const pgSsl = process.env.DATABASE_SSL === 'disable'
  ? false
  : {
      rejectUnauthorized: process.env.PG_SSL_NO_VERIFY !== '1',
      ca: process.env.PGSSLROOTCERT || undefined,
    };
const pool = dbAvailable
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: pgSsl })
  : null;
firestore.init();

// Safe DB query: never throws when Postgres is absent or down.
async function dbq(sql, params) {
  if (!pool) return { rows: [] };
  try {
    return await pool.query(sql, params);
  } catch (e) {
    console.error('DB query failed (continuing without Postgres):', e.message);
    // _failed lets callers distinguish "query errored" from "clean miss" —
    // security checks (the deletion tombstone) must fail closed on errors.
    return { rows: [], _failed: true };
  }
}

// Gemini model — the 2.5 generation is retired for new API keys (2026), so
// the default is a current vision-capable lite model. Override via GEMINI_MODEL.
//
// Verify what YOUR key can actually use with the Models API (the listing lives
// under v1beta, not v1):
//   curl 'https://generativelanguage.googleapis.com/v1beta/models' \
//     -H "x-goog-api-key: $GEMINI_KEY"
// then pick an id whose supportedGenerationMethods include generateContent.
// A model that is in the public catalogue can still be unavailable to a given
// key, so this is the only real confirmation.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

// The API version is configurable because the newest models are not always
// served on every version: the Models API itself is documented under v1beta,
// while v1 is the long-stable surface. If a key reports the model as not found
// on v1, switch to v1beta (or another model) with an env var rather than a
// code change — no redeploy of logic, just a variable.
const GEMINI_API_VERSION = process.env.GEMINI_API_VERSION || 'v1';

// One call site for Gemini's generateContent, so the API key lives in exactly
// one place. The key goes in the x-goog-api-key HEADER, never the URL: a
// ?key= query string leaks into request logs, proxies, and any error message
// that echoes the URL. (Authorization: Bearer is for OAuth access tokens, not
// for API keys, so it is deliberately not used here.)
// Every Gemini call is bounded. Without a timeout a hung upstream connection
// held the request open until the platform killed the function — and on a
// serverless host that kill also took the scan refund with it, so the user
// paid an allowance for a photo that was never analysed. 25 s leaves room for
// a large image plus the model's thinking, and short of Vercel's 60 s cap.
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 25000;
const geminiUsageConfig = usageConfig(GEMINI_MODEL);
let lastUsageWarningAt = 0;

function warnUsageUnavailable() {
  const now = Date.now();
  if (now - lastUsageWarningAt < 60000) return;
  lastUsageWarningAt = now;
  console.warn(JSON.stringify({ event: 'gemini_usage_tracking_unconfirmed' }));
}

// Metrics are best effort and must never hold up a user request indefinitely.
async function trackGeminiUsage(operation, status, metadata) {
  let timer;
  try {
    const recorded = await Promise.race([
      recordUsage(firestore, geminiUsageConfig,
        usageEvent(geminiUsageConfig, operation, status, metadata)),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 750); }),
    ]);
    if (recorded !== true) warnUsageUnavailable();
  } catch (_) {
    // A metrics outage must not interrupt Gemini.
    warnUsageUnavailable();
  } finally {
    clearTimeout(timer);
  }
}

async function geminiGenerate(body, operation = 'other') {
  let response;
  try {
    response = await fetch(
    `https://generativelanguage.googleapis.com/${GEMINI_API_VERSION}/models/${GEMINI_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': String(process.env.GEMINI_KEY || ''),
      },
      // Accepts a pre-stringified body or a plain object, whichever the
      // caller already has (the /analyze prompt is built as a string).
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    }
    );
  } catch (error) {
    await trackGeminiUsage(operation, 0, null);
    throw error;
  }
  let metadata = null;
  if (response.ok && typeof response.clone === 'function') {
    try {
      const payload = await response.clone().json();
      metadata = payload.usageMetadata;
      const summary = usageSummary(metadata, operation);
      if (summary) console.info(JSON.stringify(summary));
    } catch (_) {
      // Metrics must never prevent a valid response from reaching the user.
    }
  }
  await trackGeminiUsage(operation, response.status, metadata);
  return response;
}

// ─── Shared per-user rate limiting ───────────────────────────────────────
// Gemini spending must be capped across serverless instances, so counters
// live in Firestore and are incremented atomically. If the shared store is
// unavailable, these expensive routes fail closed instead of falling back to
// per-instance limits that can be bypassed by instance fan-out.
const RATE_WINDOWS = {
  // route            per-minute cap
  '/chat': 30,
  '/analyze': 20,
  '/scan/consume': 30,
  '/analyze/text': 10,
  '/food/barcode': 30,
  '/food/submissions': 10,
  '/meals/photo': 20,
  '/meals/sync': 5,
  '/payment/verify': 10,
  '/payment/google-play/account': 10,
  '/payment/google-play/verify': 20,
  '/generate-diet-plan': 6,
  // Referral codes are 6 characters from a 32-symbol alphabet. Nothing stopped
  // a signed-in script from trying thousands a minute until one hit, and each
  // hit is a month of Pro for the guesser (and for the referrer). A tight cap
  // makes enumeration impractical while a real user, who types one code once,
  // never notices.
  '/referral/apply': 10,
  // Each call creates a Razorpay customer and subscription, so an unlimited
  // loop is a way to fill the merchant account with junk mandates.
  '/payment/create-subscription': 5,
  // Each sync reads a week of meals/habits and writes three board rows.
  '/leaderboard/sync': 12,
  // Account-scoped step history. The app pushes after a step batch (throttled
  // to a few a minute), so this only has to stop a runaway loop.
  '/steps/sync': 20,
  // A rename happens a handful of times in an account's life.
  '/user/profile': 10,
  // A profile edit is cheap, but it is still a write: enough for someone
  // trying names and avatars out, far too few to be used as a write pump.
  '/profile/publish': 15,
  // Creating a league mints a unique code, so it is the route worth capping.
  '/friends/league': 5,
  // Joining is a 6-character code typed by hand; the cap makes guessing a
  // stranger's league impractical while a real invite never notices.
  '/friends/join': 10,
  '/friends/sync': 12,
  '/friends/leave': 10,
  // Unauthenticated install/join analytics: each call writes a new
  // inviteEvents document, so an open loop is a way to inflate the database
  // and the bill. A real client sends a handful per install; this cap stops
  // spam without touching a legitimate flow.
  '/join/event': 20,
};
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_COLLECTION = 'rateLimits';

// Returns null when allowed, or milliseconds until the window resets.
async function sharedRateLimitFor(bucketKey, limit) {
  if (!firestore.isEnabled()) throw new Error('Firestore rate-limit store is disabled');
  const db = firestore.getDb();
  if (!db || typeof db.runTransaction !== 'function') {
    throw new Error('Firestore transactions are unavailable');
  }

  const docId = crypto.createHash('sha256').update(bucketKey).digest('hex');
  const ref = db.collection(RATE_LIMIT_COLLECTION).doc(docId);
  let retryAfterMs = null;

  await db.runTransaction(async (tx) => {
    const now = Date.now();
    const snapshot = await tx.get(ref);
    const data = snapshot.exists ? snapshot.data() || {} : {};
    const windowStartMs = Number(data.windowStartMs);
    const count = Number(data.count) || 0;

    if (!Number.isFinite(windowStartMs) || now < windowStartMs || now - windowStartMs >= RATE_WINDOW_MS) {
      tx.set(ref, {
        windowStartMs: now,
        count: 1,
        expiresAt: new Date(now + RATE_WINDOW_MS * 2),
      });
      retryAfterMs = null;
      return;
    }

    if (count >= limit) {
      retryAfterMs = windowStartMs + RATE_WINDOW_MS - now;
      return;
    }

    tx.set(ref, {
      count: count + 1,
      expiresAt: new Date(windowStartMs + RATE_WINDOW_MS * 2),
    }, { merge: true });
    retryAfterMs = null;
  });

  return retryAfterMs;
}

// Per-process fallback for the shared limiter. Failing closed turned a
// Firestore hiccup into a 503 on every limited route, so the API went down
// whenever its rate-limit store did. A local counter still stops a runaway
// client on this instance; it is per instance, so the cap is weaker while the
// shared store is unavailable — an acceptable trade for availability.
const memoryLimits = new Map();
function memoryRateLimitFor(bucketKey, limit) {
  const now = Date.now();
  if (memoryLimits.size > 10000) memoryLimits.clear();
  const entry = memoryLimits.get(bucketKey);
  if (!entry || now - entry.startMs >= RATE_WINDOW_MS) {
    memoryLimits.set(bucketKey, { startMs: now, count: 1 });
    return null;
  }
  entry.count += 1;
  if (entry.count > limit) return entry.startMs + RATE_WINDOW_MS - now;
  return null;
}

// Express guard for one of the RATE_WINDOWS routes. 429 with Retry-After.
const SHARED_LIMIT_REQUIRED = new Set([
  '/chat', '/analyze', '/analyze/text', '/generate-diet-plan', '/scan/consume',
  '/meals/photo',
]);

function rateLimit(route) {
  const limit = RATE_WINDOWS[route];
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`Missing rate limit for ${route}`);
  }
  return async (req, res, next) => {
    const uid = (req.user && req.user.uid) || null;
    const key = uid || (req.ip || 'anon') + ':' + route;
    let retryAfterMs;
    try {
      retryAfterMs = await sharedRateLimitFor(key + ':' + route, limit);
    } catch (e) {
      if (SHARED_LIMIT_REQUIRED.has(route)) {
        return res.status(503).json({ error: 'temporarily_unavailable' });
      }
      // Non-AI routes retain their local availability fallback.
      console.warn('Shared rate-limit check failed, using local counter:', e.message);
      retryAfterMs = memoryRateLimitFor(key + ':' + route, limit);
    }
    if (retryAfterMs == null) return next();
    res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    return res.status(429).json({
      error: 'rate_limited',
      message: 'Too many requests. Please wait a moment and try again.',
      retry_after_ms: retryAfterMs,
    });
  };
}

// ─── Safe error replies ──────────────────────────────────────────────────
// A raw e.message can leak internals: Gemini's own error text, a Postgres
// column name, a filesystem path. Known, deliberate messages (thrown as
// SafeError) reach the user; everything else becomes a generic apology and
// is logged server-side instead.
class SafeError extends Error {}

// Every catch block below funnels through here. `req.route.path` names the
// route in the server log (falling back to 'api' when the harness omits it),
// so an operator can still trace a failure without the client seeing guts.
function sendFailure(req, res, e) {
  if (e instanceof SafeError) {
    return res.status(500).json({ error: e.message });
  }
  const route = (req && req.route && req.route.path) || (req && req.originalUrl) || 'api';
  console.error(`[${route}]`, e && e.stack ? e.stack : e);
  return res.status(500).json({
    error: 'Something went wrong. Please try again.',
  });
}

// Razorpay is optional: when the keys are unset the server still runs (the
// payment endpoints return a clear 'not configured' error instead).
const razorpay =
  process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
    ? new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET,
      })
    : null;

app.get('/', (req, res) => res.send('OK'));

// Liveness probe. Deliberately says nothing sensitive — no keys, no counts of
// users, no configuration values — just whether the process is up, whether the
// Firestore Admin SDK initialised, and for how long. Vercel and uptime checks
// need this; a 404 here made a healthy deployment look down.
const BOOTED_AT = Date.now();
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    firestore: firestore.isEnabled(),
    postgres: dbAvailable,
    uptimeSeconds: Math.round((Date.now() - BOOTED_AT) / 1000),
  });
});

// A malformed JSON body is a CLIENT BUG, not a success. This used to answer
// 200 {ok:true}, which quietly hid broken requests — worst on /payment/verify,
// where an "ok" response reads like a verified payment. It is a 400 now.
//
// Registered as error middleware, so Express routes everything that calls
// next(err) here, including express.json() above and multer's body limits.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'invalid_json', message: 'Request body must be valid JSON.' });
  }
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'image_too_large', message: 'Image is too large. Please send a photo under 10 MB.' });
  }
  if (err && err.code === 'LIMIT_FILE_COUNT') {
    return res.status(400).json({ error: 'too_many_files', message: 'Send exactly one image.' });
  }
  next(err);
});

async function initDB(retries = 5) {
  if (!dbAvailable) {
    console.log('DATABASE_URL not set — running without Postgres (Firestore only)');
    return;
  }
  for (let i = 0; i < retries; i++) {
    try {
      const client = await pool.connect();
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS users (
            phone TEXT PRIMARY KEY,
            email TEXT,
            name TEXT DEFAULT '',
            subscribed BOOLEAN DEFAULT false,
            created_at TIMESTAMPTZ DEFAULT NOW()
          );
          CREATE TABLE IF NOT EXISTS meals (
            id TEXT PRIMARY KEY,
            phone TEXT REFERENCES users(phone),
            date TIMESTAMPTZ NOT NULL,
            name TEXT NOT NULL,
            category TEXT DEFAULT '',
            calories INTEGER NOT NULL,
            protein DOUBLE PRECISION NOT NULL,
            carbs DOUBLE PRECISION NOT NULL,
            fats DOUBLE PRECISION NOT NULL,
            fiber DOUBLE PRECISION NOT NULL,
            serving TEXT DEFAULT '',
            created_at TIMESTAMPTZ DEFAULT NOW()
          );
          CREATE TABLE IF NOT EXISTS habit_data (
            phone TEXT PRIMARY KEY,
            habits JSONB NOT NULL DEFAULT '[]'::jsonb,
            water_log JSONB NOT NULL DEFAULT '{}'::jsonb,
            water_goal INTEGER DEFAULT 8,
            updated_at TIMESTAMPTZ DEFAULT NOW()
          );
          CREATE TABLE IF NOT EXISTS subscriptions (
            id TEXT PRIMARY KEY,
            phone TEXT,
            status TEXT DEFAULT 'created',
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW()
          );
        `);;
        try { await client.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT'); } catch (_) {}
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT DEFAULT ''"); } catch (_) {}
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS scan_count INTEGER DEFAULT 0"); } catch (_) {}
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS scan_month INTEGER DEFAULT 0"); } catch (_) {}
        // The free-scan counter is per IST DAY now (YYYY-MM-DD), not per
        // calendar month — see istDayKey().
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS scan_day TEXT"); } catch (_) {}
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT"); } catch (_) {}
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by TEXT"); } catch (_) {}
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_id TEXT"); } catch (_) {}
        // trial_started_at was missing from both CREATE TABLE and this ALTER
        // list, so every Postgres trial read/grant silently failed and
        // /trial/status re-issued an UNPERSISTED fresh 30-day window on each
        // check. Adding it makes the one-time grant actually persist.
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ"); } catch (_) {}
        // pro_until: a 30-day Pro window (referral reward). A paid subscription
        // sets `subscribed`; a referral only ever sets a date.
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS pro_until TIMESTAMPTZ"); } catch (_) {}
        // intro_used: this account has already collected the ₹1 first month;
        // every later subscription bills ₹49 from day one.
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS intro_used BOOLEAN DEFAULT false"); } catch (_) {}
        // FREE TRIALS ARE GONE: erase every leftover trial marker so no code
        // path — old or new — can ever reinterpret one as an entitlement.
        try { await client.query("UPDATE users SET trial_started_at = NULL WHERE trial_started_at IS NOT NULL"); } catch (_) {}
        try { await client.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_referral_code ON users (referral_code)"); } catch (_) {}
        await client.query(`
          CREATE TABLE IF NOT EXISTS payments (
            id SERIAL PRIMARY KEY,
            phone TEXT NOT NULL,
            transaction_ref TEXT NOT NULL,
            amount INTEGER DEFAULT 49,
            status TEXT DEFAULT 'pending',
            created_at TIMESTAMPTZ DEFAULT NOW()
          );
        `);
        // Deleted-account tombstone: an HMAC fingerprint of the account's
        // identifier plus its PRE-REMOVAL trial metadata, written when the
        // account is deleted. phone/email are legacy columns left over from
        // the cleartext version and are no longer written; the identifier
        // column now holds the fingerprint. Rows expire after
        // TOMBSTONE_RETENTION_MONTHS, so this is not kept forever.
        await client.query(`
          CREATE TABLE IF NOT EXISTS deleted_accounts (
            identifier TEXT PRIMARY KEY,
            phone TEXT,
            email TEXT,
            trial_started_at TIMESTAMPTZ,
            deleted_at TIMESTAMPTZ DEFAULT NOW()
          );
        `);
        console.log('Database tables ready');
        return;
      } finally {
        client.release();
      }
    } catch (e) {
      console.log(`DB init attempt ${i + 1}/${retries} failed: ${e.message}`);
      if (i < retries - 1) await new Promise(r => setTimeout(r, 3000));
    }
  }
  console.log('DB init failed after all retries, running without database');
}
initDB();

async function prepareImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Invalid scan image');
  }
  // Dart's multipart client can send application/octet-stream for a valid JPEG.
  // Never trust the MIME label: decode the bytes, bound their pixel count,
  // and encode a fresh JPEG so EXIF/location data never reaches Gemini.
  return sharp(buffer, { limitInputPixels: 24_000_000 })
    .rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();
}

// Free AI scans per IST day, per verified user. THE SERVER IS THE AUTHORITY:
// the app's counter is only a display estimate (lib/services/scan_gate.dart).
const SCAN_LIMIT_DAILY = 10;
const CHAT_DAILY_LIMIT = 30;
const DIET_DAILY_LIMIT = 3;
async function reserveFeature(req, res, kind, limit) {
  const result = await reserveDailyAi({
    firestore, uid: identityOf(req).uid, day: istDayKey(), kind, limit,
  });
  if (result.unavailable) {
    res.status(503).json({ error: 'temporarily_unavailable' });
    return false;
  }
  if (!result.ok) {
    res.status(429).json({ error: 'daily_limit_reached' });
    return false;
  }
  return result;
}

// Asia/Kolkata is UTC+5:30 year-round (no DST), so IST is just a fixed
// offset. Everything about the daily reset is derived from it — a UTC reset
// would hand Indian users a fresh allowance at 5:30 AM instead of midnight.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// The IST calendar day ('YYYY-MM-DD') a scan counts against.
function istDayKey(now = Date.now()) {
  return new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// The instant the current IST day ends (next IST midnight) as a UTC ISO
// string, so the app can show a countdown to the reset.
function istDayEndsAt(now = Date.now()) {
  const start = Date.parse(`${istDayKey(now)}T00:00:00.000Z`) - IST_OFFSET_MS;
  return new Date(start + 24 * 60 * 60 * 1000).toISOString();
}

// The owner/admin account is always Pro — exempt from the free scan limit.
//
// The privilege is a Firebase CUSTOM CLAIM (`admin: true`), minted with the
// Admin SDK right here by ensureAdminClaim() and mirrored by `hasPro()` in
// firestore.rules. It used to be an email string compared against the token:
// the address sat in the source of both the server and the app, and anyone who
// could register that address held the same "proof". A custom claim is signed
// by Google into the ID token, so a client cannot mint it.
function isAdminUser(identity) {
  return !!identity && identity.isAdmin === true;
}

// Grants the `admin` claim to the owner account(s) at boot.
//
// Set ADMIN_EMAIL (comma-separated) in the environment — this is the ONE place
// the owner's address lives, it never ships in the app, and removing it from
// the env revokes nothing by itself: run `ensureAdminClaim` with the claim set
// to false, or clear custom claims, to revoke. No-op when Firebase Admin is not
// configured (local/dev without a service account).
async function ensureAdminClaim() {
  const emails = String(process.env.ADMIN_EMAIL || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!emails.length) return;
  const admin = firestore.getAdmin ? firestore.getAdmin() : null;
  if (!admin) {
    console.warn('ADMIN_EMAIL is set but Firebase Admin is unavailable — admin claim not applied');
    return;
  }
  for (const email of emails) {
    try {
      const user = await admin.auth().getUserByEmail(email);
      const claims = user.customClaims || {};
      if (claims.admin !== true) {
        await admin.auth().setCustomUserClaims(user.uid, { ...claims, admin: true });
        console.log('admin claim granted');
      }
    } catch (e) {
      console.warn('admin claim update failed:', (e && e.code) || 'unknown');
    }
  }
}

// ── Run the admin-claim sync on the FIRST REQUEST ────────────────────────
// ensureAdminClaim() used to run only inside `if (require.main === module)`,
// which is the `node server.js` path (local / Railway). Vercel IMPORTS this
// module as its handler and never executes that block, so on Vercel the
// owner's `admin` claim was never minted: no free Pro, no scan-limit
// exemption, and firestore.rules denied the owner's admin writes. Running it
// once, lazily, on the first request works on every host.
//
// It needs ADMIN_EMAIL in the environment to do anything; without it the call
// returns immediately (and this is a no-op).
let adminClaimStarted = false;
function startAdminClaimOnce() {
  if (adminClaimStarted) return;
  adminClaimStarted = true;
  ensureAdminClaim().catch((e) =>
    console.warn(`ensureAdminClaim failed: ${e.message}`)
  );
}
app.use((req, res, next) => {
  startAdminClaimOnce();
  next();
});

// ── Pricing: first month free ──────────────────────────────────────────
// The old 30-day free trial is GONE — for new and existing users alike (the
// owner/admin account keeps its permanent claim-based Pro). Pro now starts
// with a Razorpay subscription. The payment module owns price and timing.

// ── Intro offer eligibility: ₹1 once per ACCOUNT, not once per signup ───
// Every subscription app that runs an intro price enforces it against a
// durable record of the person, not their current state: Spotify excludes
// anyone who ever subscribed, YouTube re-qualifies only after 6 months,
// Apple allows one intro offer per subscription group. Razorpay offers no
// such check — nothing stops the same customer creating a new subscription
// — so the ledger lives here.
//
// An account has "used" the ₹1 month when EITHER:
//   * intro_used was recorded on a previous successful charge, or
//   * any payment record exists for the identifier (accounts that paid
//     before this flag existed — the flag is only written from this release
//     on, and a legacy payer must not be handed ₹1 again), or
//   * a deletion tombstone exists for it — the payment records are wiped by
//     /account/delete, so for a deleted account this is the only evidence.
//
// Fail-open: when the stores cannot be read, the intro price is offered
// rather than withheld — wrongly charging a first-timer ₹49 at checkout
// (after the app already showed them ₹1) is the worse mismatch, and the
// abuse costs at most one ₹1 month per incident.

// ── Deletion tombstone: a fingerprint, never an address ─────────────
// The tombstone has exactly one purpose (see /account/delete): stop the ₹1
// first month being collected twice by deleting and re-registering. Keeping an
// email address for that is both unnecessary and the most sensitive thing in
// the database — an identifier retained with no expiry is precisely what an
// erasure request targets.
//
// It was also never read by any code path, so the record enforced nothing while
// being stored forever. Both halves are fixed here: what is stored is an HMAC
// of the normalised identifier, keyed with a server secret, so the same input
// always matches and nothing can be read back out of it; and rows older than
// TOMBSTONE_RETENTION_MONTHS are deleted, so the record has a defined lifetime
// instead of "indefinitely".
const TOMBSTONE_RETENTION_MONTHS = 24;

// A DEDICATED key, never the Razorpay secret. Reusing that one would silently
// re-key every fingerprint the day the payment keys rotate — and every deleted
// account would then be offered ₹1 again, because their tombstone no longer
// matches. The fallback chain also used to include a constant in this file,
// which made "cannot be reversed without our key" false: anyone with the source
// could hash a guessed address and check the table for a match.
const TOMBSTONE_SECRET = (process.env.TOMBSTONE_SECRET || '').trim();
const IS_PRODUCTION_ENV =
  process.env.VERCEL_ENV === 'production' ||
  process.env.NODE_ENV === 'production';

if (!TOMBSTONE_SECRET && IS_PRODUCTION_ENV) {
  // Refuse to serve rather than quietly weaken. This throws at module load, so
  // the deployment fails its health check instead of writing fingerprints
  // nobody can reproduce.
  throw new Error(
    'TOMBSTONE_SECRET is required in production. Generate one with ' +
      '`openssl rand -hex 32` and set it as an environment variable; it keys ' +
      'the deletion-tombstone fingerprints and must stay stable (changing it ' +
      'lets every deleted account claim the ₹1 month again).'
  );
}

// Development and tests only: a fixed key, loudly labelled, so local
// fingerprints are reproducible but can never be mistaken for production's.
const TOMBSTONE_KEY = TOMBSTONE_SECRET || 'insecure-development-key';
if (!TOMBSTONE_SECRET) {
  console.warn(
    'TOMBSTONE_SECRET not set — using an insecure development key. ' +
      'Fingerprints created here will not match production.'
  );
}

// ── Key canary ─────────────────────────────────────────────────────
// A migration run with the wrong TOMBSTONE_SECRET writes fingerprints the
// server will never match, and that mistake is invisible from the data: in the
// normal case no legacy record's fingerprint already exists (the delete handler
// removes the legacy document when that account deletes again), so a correct run
// looks exactly like a wrong one.
//
// So the server publishes a value only the right key can produce, and the
// migration compares. The constant is not a secret — the HMAC is.
const TOMBSTONE_CANARY_CONSTANT = 'macrosnap-tombstone-key-check-v1';
const TOMBSTONE_CANARY_COLLECTION = 'meta';
const TOMBSTONE_CANARY_DOC = 'tombstone_key_check';

function tombstoneCanary() {
  return crypto
    .createHmac('sha256', TOMBSTONE_KEY)
    .update(TOMBSTONE_CANARY_CONSTANT)
    .digest('hex');
}

/// Publishes meta/tombstone_key_check so the migration can prove which key is
/// in force. Best effort: a failure is logged, never thrown, and nothing else in
/// the server depends on it.
///
/// It only ever writes when the document is ABSENT. A stored value that does
/// not match is a key change — deliberate or not — and overwriting it would
/// make the canary vouch for whatever key this instance holds, which is the one
/// thing it exists to prevent. So a mismatch is reported loudly and the document
/// is left alone; rotating the key means deleting the document on purpose,
/// after which the next instance publishes the new value.
async function ensureTombstoneCanary() {
  // Only a real key may vouch for itself. A preview deployment or a laptop run
  // that shares production credentials has no TOMBSTONE_SECRET and falls back
  // to the development key; if it published first, production would then see a
  // mismatch and (correctly) refuse to overwrite it — leaving a document that
  // vouches for the wrong key and a migration nothing can verify. So without a
  // real key the canary is not touched at all.
  if (!TOMBSTONE_SECRET) {
    console.log(
      "tombstone canary not published: TOMBSTONE_SECRET is unset (the development key cannot vouch for anything)"
    );
    return false;
  }
  if (!firestore.isEnabled()) return false;
  try {
    const ref = firestore.getDb().collection(TOMBSTONE_CANARY_COLLECTION).doc(TOMBSTONE_CANARY_DOC);
    const doc = await ref.get();
    const current = (doc && doc.exists && (doc.data() || {}).canary) || null;
    const expected = tombstoneCanary();
    if (current === expected) {
      // Logged once per instance so "the canary is in place" is answerable from
      // the logs, not inferred from silence.
      console.log('tombstone canary already matches this key');
      return true;
    }
    if (current) {
      // Two ways to get here, and both must stay visible: TOMBSTONE_SECRET was
      // changed in production, or this code was run locally with production
      // credentials and no secret (so the development key was used). Writing
      // here would erase the only evidence of the correct key.
      console.error(
        'tombstone canary MISMATCH: meta/tombstone_key_check holds a value from ' +
          'a different TOMBSTONE_SECRET. Left unchanged (fingerprints made with ' +
          'this key will not match). If the key was rotated on purpose, delete ' +
          'meta/tombstone_key_check so the next request publishes the new value.'
      );
      return false;
    }
    await ref.set(
      { canary: expected, updated_at: new Date().toISOString() },
      { merge: true }
    );
    // Observable on purpose: "did this deployment publish the canary" is a
    // question worth being able to answer from the logs alone.
    console.log('tombstone canary written to meta/tombstone_key_check');
    return true;
  } catch (e) {
    console.error(
      'tombstone canary write failed:',
      e && e.message ? e.message : e
    );
    return false;
  }
}

// The canary is written during the first request, not at module load. A
// serverless instance is frozen as soon as it answers, and an un-awaited write
// started at import time is exactly the work that gets dropped — the earlier
// version logged nothing either way, which is the worst of both. It is awaited
// once per instance with a short cap, so a slow Firestore costs one request a
// few hundred milliseconds rather than delaying every request.
const CANARY_WAIT_MS = 750;
let tombstoneCanaryPromise = null;

function canaryOnce() {
  if (!tombstoneCanaryPromise) {
    tombstoneCanaryPromise = Promise.race([
      ensureTombstoneCanary(),
      new Promise((resolve) => setTimeout(() => resolve(false), CANARY_WAIT_MS)),
    ]).catch(() => false);
  }
  return tombstoneCanaryPromise;
}

app.use((req, res, next) => {
  canaryOnce().then(() => next(), () => next());
});

function tombstoneFingerprint(identifier) {
  return crypto
    .createHmac('sha256', TOMBSTONE_KEY)
    .update(String(identifier).trim().toLowerCase())
    .digest('hex');
}

// How long a fingerprint still counts against the ₹1 offer. The purge only runs
// when an account is deleted, so a document can outlive its own window by
// weeks; this is what makes the policy's "24 months" describe behaviour rather
// than a cleanup schedule. A missing or unparseable date counts as NOT expired:
// when in doubt, withhold the offer rather than hand out a second one.
function tombstoneExpired(deletedAt) {
  if (!deletedAt) return false;
  const t =
    deletedAt instanceof Date
      ? deletedAt.getTime()
      : Date.parse(typeof deletedAt === 'string' ? deletedAt : String(deletedAt));
  if (!Number.isFinite(t)) return false;
  return Date.now() - t > TOMBSTONE_RETENTION_MONTHS * 30.44 * 24 * 3600 * 1000;
}

async function introUsedFor({ uid, identifier }) {
  // Checked first, and deliberately: every other record of a payment is wiped
  // by /account/delete, so for a deleted account this is the only thing that
  // still remembers the ₹1 was taken.
  if (identifier) {
    const fp = tombstoneFingerprint(identifier);
    if (firestore.isEnabled()) {
      try {
        const d = await firestore
          .getDb()
          .collection('deletedAccounts')
          .doc(fp)
          .get();
        if (d.exists && !tombstoneExpired((d.data() || {}).deleted_at)) {
          return true;
        }
      } catch (_) {}
    }
    if (dbAvailable) {
      const t = await dbq(
        'SELECT deleted_at FROM deleted_accounts WHERE identifier = $1 LIMIT 1',
        [fp]
      );
      if (t.rows[0] && !tombstoneExpired(t.rows[0].deleted_at)) return true;
    }
  }
  if (uid && firestore.isEnabled()) {
    try {
      const doc = await firestore.getDb().collection('users').doc(uid).get();
      if (doc.exists && (doc.data() || {}).intro_used === true) return true;
    } catch (_) {}
  }
  // Payments are only ever written by /payment/verify after a genuine
  // signature check, so any record here means this identity has paid.
  if (identifier && firestore.isEnabled()) {
    try {
      const snap = await firestore
        .getDb()
        .collection('payments')
        .where('identifier', '==', identifier)
        .get();
      if (snap && !snap.empty) return true;
    } catch (_) {}
  }
  if (dbAvailable && identifier) {
    const u = await dbq(
      'SELECT intro_used FROM users WHERE phone = $1 OR email = $1 LIMIT 1',
      [identifier]
    );
    if (u.rows[0] && u.rows[0].intro_used) return true;
    const p = await dbq(
      "SELECT id FROM payments WHERE phone = $1 AND status = 'approved' LIMIT 1",
      [identifier]
    );
    if (p.rows[0]) return true;
  }
  return false;
}

// A referral grants a 30-DAY Pro WINDOW (`pro_until`), not a permanent
// `subscribed` flag — an expired referral therefore drops the user back to
// free instead of giving away Pro forever. True for a parseable future date.
function proUntilActive(iso) {
  if (!iso) return false;
  const value = typeof iso.toDate === 'function' ? iso.toDate() : iso;
  const t = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(t) && t > Date.now();
}

// ─── Free-scan entitlements — the SERVER is the authority ─────────────────
//
// Reads this user's subscription/trial state and their daily scan counter in
// ONE place, so /analyze, GET /me/entitlements and the 403 response can never
// disagree. Identity comes from the verified token (see auth.js) — never from
// anything the client typed.
//
// The counter resets at IST midnight: a value stored for a previous IST day
// is stale and reads as zero, so a user gets a fresh 3 every Indian morning.
async function entitlementsFor({ uid, identifier, emailVerified, isAdmin }) {
  const day = istDayKey();
  const resetAt = istDayEndsAt();
  // The owner/admin account is always Pro — exempt from the free limit.
  // The paid flag comes from the Razorpay webhook/verify (subscribed:true).
  // The old 30-day trial no longer applies to anyone: trial_started_at may
  // still exist on old docs and is ignored everywhere now.
  let subscribed = isAdminUser({ isAdmin });
  let storedDay = null;
  let count = 0;

  // Firestore users/{uid} is the source of truth (production runs DB-less).
  if (uid && firestore.isEnabled()) {
    try {
      const doc = await firestore.getDb().collection('users').doc(uid).get();
      const d = (doc.exists ? doc.data() : {}) || {};
      if (d.subscribed === true) subscribed = true;
      // A referral's 30-day window counts as Pro until it passes.
      if (!subscribed && proUntilActive(d.pro_until)) subscribed = true;
      // Refresh an existing Play entitlement when needed, including a missed
      // renewal notification. Legacy records without tokens retain paid access
      // through their recorded expiry.
      if (!subscribed && d.play_pro_until_at) {
        const play = await playBilling.status(uid);
        subscribed = play ? play.active : proUntilActive(d.play_pro_until_at);
      }
      storedDay = d.scanDay || null;
      count = Number(d.scanCount) || 0;
    } catch (_) {}
  }

  // Postgres fallback (legacy deployments).
  if (dbAvailable && identifier) {
    if (!subscribed) {
      const u = await dbq(
        'SELECT subscribed, trial_started_at, pro_until FROM users WHERE phone = $1 OR email = $1 LIMIT 1',
        [identifier]
      );
      const row = u.rows[0];
      if (row && row.subscribed) subscribed = true;
      if (!subscribed && proUntilActive(row && row.pro_until)) subscribed = true;
    }
    if (storedDay === null) {
      const r = await dbq('SELECT scan_count, scan_day FROM users WHERE phone = $1 LIMIT 1', [identifier]);
      const row = r.rows[0] || {};
      storedDay = row.scan_day || null;
      count = Number(row.scan_count) || 0;
    }
  }

  const used = storedDay === day ? count : 0;
  return {
    subscribed,
    scans_used: used,
    // null = no limit (Pro/admin). The app shows "Unlimited" then.
    scans_limit: subscribed ? SCAN_LIMIT_DAILY : 0,
    scans_remaining: subscribed ? Math.max(0, SCAN_LIMIT_DAILY - used) : 0,
    scan_day: day,
    reset_at: resetAt,
  };
}

// ── Atomic scan reservation ────────────────────────────────────────────────
//
// The old flow checked the count up front and only incremented AFTER Gemini
// answered. Two requests in flight at the same moment both read "2 of 3
// used", both passed the check, and both got a scan — so parallel requests
// walked straight past the free limit. The increment was also a plain
// read-then-write, which loses updates under concurrency.
//
// Fix: take the scan BEFORE the expensive call, in ONE atomic step that both
// checks and increments. If the analysis later fails, [releaseScan] hands the
// scan back, so a Gemini error never costs the user an allowance.
//
// Firestore uses a real transaction (read -> decide -> write), so two
// concurrent requests serialise and cannot both pass the same limit check.
// Postgres does the same check-and-increment in a single conditional
// statement, which is atomic by construction.

// Reserves one free scan for today. Returns { ok, used } — used is the count
// AFTER the reservation, or the unchanged count when ok is false.
async function reserveScan({ uid, identifier, day }) {
  if (uid && firestore.isEnabled()) {
    const db = firestore.getDb();
    const ref = db.collection('users').doc(uid);
    try {
      return await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        const d = (doc.exists ? doc.data() : {}) || {};
        const used = d.scanDay === day ? (Number(d.scanCount) || 0) : 0;
        if (used >= SCAN_LIMIT_DAILY) return { ok: false, used };
        tx.set(ref, { scanCount: used + 1, scanDay: day }, { merge: true });
        return { ok: true, used: used + 1 };
      });
    } catch (_) {
      // Unreachable / no transaction support — fail closed: no scan granted.
      return { ok: false, used: null };
    }
  }
  if (dbAvailable && identifier) {
    // One statement: insert-or-conditionally-increment. The WHERE on the
    // DO UPDATE clause is what makes the limit check atomic — when it fails,
    // no row comes back and the caller treats it as "limit reached".
    const r = await dbq(
      `INSERT INTO users (phone, scan_day, scan_count) VALUES ($1, $2, 1)
       ON CONFLICT (phone) DO UPDATE SET
         scan_day = EXCLUDED.scan_day,
         scan_count = CASE WHEN users.scan_day = EXCLUDED.scan_day
                           THEN COALESCE(users.scan_count, 0) + 1 ELSE 1 END
       WHERE users.scan_day IS DISTINCT FROM EXCLUDED.scan_day
          OR COALESCE(users.scan_count, 0) < $3
       RETURNING scan_count`,
      [identifier, day, SCAN_LIMIT_DAILY]
    );
    if (r._failed) return { ok: false, used: null };
    if (r.rows && r.rows[0]) return { ok: true, used: r.rows[0].scan_count };
    return { ok: false, used: null }; // limit genuinely reached
  }
  // Never grant an unmetered scan when the counter store is unavailable.
  return { ok: false, used: null, unavailable: true };
}

// ─── Server-side scan records ─────────────────────────────────────────────
// One document per account: `days: { 'YYYY-MM-DD': count }`, written ONLY here,
// after a scan returned a confident food identification. This is the evidence
// the leaderboard pays meal points against, because a `meals` document is
// writable by the app: a modified client could file three "meals" a day
// without photographing anything and collect the full nutrition bucket.
//
// Pruned to the last 60 days, the same window as the step log — it is score
// evidence, not history.
const SCAN_LOG = 'scanLog';
const SCAN_LOG_DAYS = 60;

function pruneDayCounts(days) {
  const kept = {};
  for (const key of Object.keys(days)
    .filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k))
    .sort()
    .slice(-SCAN_LOG_DAYS)) {
    kept[key] = days[key];
  }
  return kept;
}

// Counts one successful scan for [day]. Best-effort: a logged failure means a
// meal may not score, never that the scan itself fails.
async function recordScan({ uid, day }) {
  if (!uid || !firestore.isEnabled()) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return;
  const ref = firestore.getDb().collection(SCAN_LOG).doc(uid);
  try {
    const db = firestore.getDb();
    await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      const days = { ...(((doc.exists ? doc.data() : {}) || {}).days || {}) };
      days[day] = (Number(days[day]) || 0) + 1;
      tx.set(ref, { days: pruneDayCounts(days), updatedAt: new Date() });
    });
  } catch (e) {
    console.error(
      '[leaderboard] scan log write failed for',
      uid,
      e && e.message ? e.message : e
    );
  }
}

async function readScanDays(db, uid) {
  const out = {};
  try {
    const doc = await db.collection(SCAN_LOG).doc(uid).get();
    const days = doc.exists ? (doc.data() || {}).days : null;
    if (days && typeof days === 'object') {
      for (const [key, value] of Object.entries(days)) {
        const n = Number(value);
        if (/^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(n) && n > 0) {
          out[key] = Math.trunc(n);
        }
      }
    }
  } catch (e) {
    console.error(
      '[leaderboard] scan log read failed:',
      e && e.message ? e.message : e
    );
  }
  return out;
}

// Hands a reserved scan back after a failed analysis. Best-effort: a lost
// refund only over-counts by one, which is strictly better than the old
// behaviour of granting extra scans.
async function releaseScan({ uid, identifier, day }) {
  if (uid && firestore.isEnabled()) {
    const db = firestore.getDb();
    const ref = db.collection('users').doc(uid);
    try {
      await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        const d = (doc.exists ? doc.data() : {}) || {};
        if (d.scanDay !== day) return;
        const used = Number(d.scanCount) || 0;
        if (used <= 0) return;
        tx.set(ref, { scanCount: used - 1, scanDay: day }, { merge: true });
      });
    } catch (_) {}
    return;
  }
  if (dbAvailable && identifier) {
    await dbq(
      'UPDATE users SET scan_count = GREATEST(COALESCE(scan_count, 0) - 1, 0) WHERE phone = $1 AND scan_day = $2',
      [identifier, day]
    );
  }
}

// ─── Unidentified-scan refund budget ──────────────────────────────────
// A low-confidence or "Unknown" scan is refunded below, which is right for the
// user and free for them — and that is the problem. A stream of photos that
// are not food keeps being refunded, so ONE account can drive unlimited Gemini
// spend at our cost, bounded only by 20 requests a minute. Each account gets
// REFUND_CAP_PER_DAY refunds a day; past that an unidentified photo simply
// counts as a scan, so the worst case is REFUND_CAP + SCAN_LIMIT_DAILY model
// calls per account per day.
const REFUND_CAP_PER_DAY = 15;

// Claims one refund from today's budget. Returns true when the refund may be
// given. Never throws: when the counter store cannot be read or written it
// returns true, because a wrongly withheld refund is a user-visible bug while
// an extra Gemini call is only money.
async function takeRefundBudget({ uid, day }) {
  if (!uid || !firestore.isEnabled()) return true;
  const db = firestore.getDb();
  const ref = db.collection('users').doc(uid);
  try {
    return await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      const d = (doc.exists ? doc.data() : {}) || {};
      const count = d.refundDay === day ? (Number(d.refundCount) || 0) : 0;
      if (count >= REFUND_CAP_PER_DAY) return false;
      tx.set(ref, { refundCount: count + 1, refundDay: day }, { merge: true });
      return true;
    });
  } catch (e) {
    console.error('Refund budget check failed (allowing the refund):', e.message);
    return true;
  }
}

// Meal weight in grams, or 0 when the AI did not send a usable number.
// Clamped to the same 5–5000 g range the card can render.
function clampGrams(value) {
  // numOr, not Number: the model writes "150 g" as often as 150, and Number
  // turned every one of those into 0 — which silently fell back to the whole
  // dish's weight for that component.
  const n = numOr(value, 0);
  if (n <= 0) return 0;
  return Math.min(5000, Math.round(n));
}

// ─── AI output is untrusted input ──────────────────────────────────────
// The model is asked for numbers, and it usually sends numbers — but it also
// sends "250 kcal", "~12", null, or an object, depending on the day. The app
// casts these with `as num`, so ONE bad value used to throw a TypeError while
// building the result card, stranding the user on a blank screen after a scan
// they had already paid for. Everything below coerces and clamps so the shape
// is guaranteed, whatever the model produced.
const MAX_DISHES = 12;
const MAX_NAME_LEN = 60;

// A number, or [fallback]. Accepts a numeric string ("250") and a string that
// merely starts with one ("250 kcal"), which is the common model slip.
function numOr(value, fallback = 0) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  const parsed = parseFloat(String(value == null ? '' : value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clampRange(value, min, max, fallback = 0) {
  const n = numOr(value, fallback);
  return Math.min(max, Math.max(min, n));
}

// A trimmed, bounded string. Non-strings (objects, arrays, numbers) collapse to
// [fallback] rather than reaching the app as the wrong JSON type.
function cleanText(value, fallback = '', maxLen = MAX_NAME_LEN) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

// A dish's weight, with a fallback the prompt cannot always guarantee: when

// the model sent no usable dish weight but DID name component weights (which
// it must, per the prompt, sum to the dish), their sum is the dish weight.
function dishGramsFrom(d, ingredients) {
  const direct = clampGrams(d.grams);
  if (direct > 0) return direct;
  const sum = ingredients.reduce((s, i) => s + i.grams, 0);
  return sum > 0 ? Math.min(5000, Math.round(sum)) : 0;
}

// Total edible weight of EVERYTHING visible — the app opens its serving here.
// Trust the model's total when it sent one; otherwise the sum of the per-dish
// weights (already clamped). 0 means "unknown": the caller keeps the
// historical 100 g baseline so old prompts behave exactly as before.
function totalGramsFrom(json, normalizedDishes) {
  const raw = numOr(json.total_grams, 0);
  if (raw > 0) {
    return Math.min(3000, Math.max(5, Math.round(raw)));
  }
  const sum = normalizedDishes.reduce((s, d) => s + Math.max(0, d.grams || 0), 0);
  return sum > 0 ? Math.min(3000, Math.max(5, Math.round(sum))) : 0;
}

const SUITABLE_FOR = new Set(['bulk', 'diet', 'both']);
function cleanSuitableFor(value) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SUITABLE_FOR.has(v) ? v : 'both';
}

// Per-100 g nutrition, clamped to what is physically possible: no food is
// above 900 kcal/100 g (pure fat) and no macronutrient is above 100 g/100 g.
function macrosFrom(d) {
  return {
    calories_per_100g: Math.round(clampRange(d.calories_per_100g ?? d.calories, 0, 900)),
    protein_g_per_100g: clampRange(d.protein_g_per_100g ?? d.protein_g, 0, 100),
    carbs_g_per_100g: clampRange(d.carbs_g_per_100g ?? d.carbs_g, 0, 100),
    fats_g_per_100g: clampRange(d.fats_g_per_100g ?? d.fats_g, 0, 100),
    fiber_g_per_100g: clampRange(d.fiber_g_per_100g ?? d.fiber_g, 0, 100),
    sugar_g_per_100g: clampRange(d.sugar_g_per_100g ?? d.sugar_g, 0, 100),
  };
}

// The visible components of one dish. Optional and defensive: the model is
// asked for them, but a photo of a smoothie genuinely has none, and a bad
// shape from the model must never turn into a 500 or a card full of zeros.
function normalizeIngredients(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((i) => i && typeof i === 'object' && cleanText(i.name, ''))
    .slice(0, 12)
    .map((i) => ({
      name: cleanText(i.name, ''),
      grams: clampGrams(i.grams),
      health_score: Number.isFinite(numOr(i.health_score, NaN))
        ? Math.min(5, Math.max(0, Math.round(numOr(i.health_score))))
        : null
    }));
}





// Keyword scan used to verify /generate-diet-plan output. Kept broad on
// purpose: a false positive costs one retry, a false negative serves meat to
// a vegetarian user.
const NON_VEG_RE = /\b(chicken|mutton|fish|prawn|shrimp|crab|lobster|lamb|beef|pork|bacon|sausage|keema|egg|omlet|omelette|salmon|tuna|meat)\b/i;
const NON_VEGAN_RE = /\b(chicken|mutton|fish|prawn|shrimp|crab|lobster|lamb|beef|pork|bacon|sausage|keema|egg|omlet|omelette|salmon|tuna|meat|milk|curd|yogurt|yoghurt|paneer|cheese|butter|ghee|whey|casein|honey|dairy)\b/i;
const planText = (plan) => [
  ...((plan && plan.meals) || []).map((m) => `${m.name || ''} ${m.description || ''}`),
  ...((plan && plan.tips) || []).map(String),
].join('\n');
const dietCheckText = (plan, wantsVegan) => wantsVegan
  ? planText(plan)
    .replace(/\b(?:almond|oat|soy|soya|coconut|rice|cashew|pea)\s+milk\b/gi, 'plant drink')
    .replace(/\b(?:peanut|almond|cashew|sunflower|soy|vegan)\s+butter\b/gi, 'nut spread')
  : planText(plan);



// The identifier an account has PROVED it owns, or null.
//
// `identifier` is the email/phone the legacy tables and userIndex are keyed by,
// and any signed-in token can carry any email string it likes — an
// email/password account can sit on an address it never verified. Indexing that
// address lets it claim a `userIndex/{email}` document, and resolveUid() would
// then hand the REAL owner's later sign-in the impostor's uid: their restored
// nickname, and every identifier-keyed subscription lookup, would point at the
// attacker's document. A phone number arrives verified by SMS, so it is always
// trustworthy; an email must carry email_verified.
function trustedIdentifier(id) {
  if (!id) return null;
  if (id.phone) return id.phone;
  if (id.email && id.emailVerified === true) return id.email;
  return null;
}

registerAdminDashboard(app, { requireAuth, identityOf, firestore, proUntilActive, sendFailure,
  geminiUsageConfig });







function generateReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

// Referral code helper: Firestore-first (DB-less deployment), then Postgres,
// then generate — so the same code is always returned for the same user and
// the Firestore-only production never regenerates codes on every call.
async function getOrCreateReferralCode(identifier) {
  try {
    const fUid = await firestore.resolveUid(identifier);
    if (fUid && firestore.isEnabled()) {
      const doc = await firestore.getDb().collection('users').doc(fUid).get();
      if (doc.exists && doc.data().referralCode) return doc.data().referralCode;
    }
  } catch (_) {}
  try {
    const existing = await dbq('SELECT referral_code FROM users WHERE phone = $1', [identifier]);
    if (existing.rows[0]?.referral_code) return existing.rows[0].referral_code;
  } catch (_) {}
  let code;
  for (let attempt = 0; attempt < 10; attempt++) {
    code = generateReferralCode();
    const dup = await dbq('SELECT 1 FROM users WHERE referral_code = $1', [code]);
    if (dup.rows.length === 0) break;
  }
  await dbq('UPDATE users SET referral_code = $1 WHERE phone = $2', [code, identifier]);
  try {
    const fUid = await firestore.resolveUid(identifier);
    if (fUid) {
      await firestore.set('users/' + fUid, { referralCode: code }, { merge: true });
      await firestore.set('referrals/' + code, { uid: fUid, identifier, createdAt: new Date() }, { merge: true });
    }
  } catch (_) {}
  return code;
}











// ─── Meal photo cloud backup (Pro, opt-in) ─────────────────────────────────
// The app (lib/services/meal_photo_sync.dart) uploads, restores and deletes a
// meal's photo through THESE routes. They were missing from this backend, so
// the whole feature silently did nothing: every upload answered 404 and the app
// treats a failed upload as best-effort, so nobody was told the backup was
// never happening. Photos live in `mealPhotos/{uid}:{mealId}` — a Firestore
// document written only by the Admin SDK, which is also where the Pro gate
// lives (firestore.rules denies clients the collection outright).
const PHOTO_DOC_MAX_BYTES = 700 * 1024; // Firestore caps a document at 1 MiB
const MEAL_ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;

function photoDocId(uid, mealId) {
  return uid + ':' + mealId;
}

// True only when the meal document is this account's. /meals/sync keys meal
// documents `{uid}:{mealId}`, so the direct get covers today's writes; the
// query covers documents written by other paths. The URL's meal id is never
// trusted on its own.
async function ownedMeal(uid, mealId) {
  const db = firestore.getDb();
  try {
    const doc = await db.collection('meals').doc(photoDocId(uid, mealId)).get();
    if (doc.exists) return true;
  } catch (_) {}
  try {
    const snap = await db.collection('meals').where('uid', '==', uid).limit(400).get();
    return snap.docs.some((d) => {
      const data = d.data() || {};
      return data.uid === uid && (data.mealId === mealId || data.id === mealId);
    });
  } catch (_) {
    return false;
  }
}







// ─── Leaderboard: server-scored weekly boards ───────────────────────────────
// The app posts its raw activity once per sync; the SERVER scores it with
// `leaderboard.js` and writes the board entries through the Admin SDK (which
// bypasses firestore.rules, so clients cannot write points at all).
//
// What the client sends (field names taken from the shipped 1.5.22 build):
//   { name, stateKey, districtKey, weekId?, days: [
//       { dateKey|date, steps, stepGoal, weighIn, meals?, habits?, water?,
//         waterGoal? } ] }
// Meals, habits and water are re-read from Firestore here and only fall back to
// the client's numbers when that read fails, so a modified app cannot inflate
// them. Steps and weigh-ins exist only on the phone, so they are asserted — and
// bounded (`stepCeiling` refuses "20,000 steps at 00:30").
const MAX_MOVES_PER_WEEK = 3;
const LEADERBOARD_META = 'leaderboardMeta';
// The free plan's daily step ceiling. Must match StepLimit.freeDaily in the app.
const FREE_STEP_CAP = 5000;

function dayKeyOf(value) {
  if (typeof value === 'string') {
    const direct = value.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(direct)) return direct;
    return lb.mealDayKey({ date: value });
  }
  return lb.mealDayKey({ date: value });
}

// Meals for this account, grouped by IST day. `ok:false` means the read failed
// (the caller then falls back to the client's counts rather than scoring zero).
//
// Only the days of the week being scored are read. This used to fetch EVERY
// meal the account had ever logged on every sync — a cost that grew with the
// history it could never score — so a long-time user paid for their whole log
// each time the app opened.
//
// Both date shapes are queried: the app writes `date` as an ISO string and the
// Postgres mirror writes a Firestore Timestamp, and an inequality only matches
// values of its own type. The (uid, date) composite index in
// firestore.indexes.json serves both.
async function readMealDays(db, uid, week) {
  const byDay = new Map();
  const from = week.dates[0];
  const toExclusive = lb.addDays(week.dates[6], 1);
  let ok = false;
  const add = (doc) => {
    const data = doc.data() || {};
    if (data.uid !== uid) return;
    const key = lb.mealDayKey(data);
    if (!key) return;
    const entry = byDay.get(key) || { count: 0, calories: 0 };
    entry.count += 1;
    entry.calories += Math.max(0, Number(data.calories) || 0);
    byDay.set(key, entry);
  };

  for (const range of [
    { from, to: toExclusive },
    {
      from: new Date(from + 'T00:00:00.000+05:30'),
      to: new Date(toExclusive + 'T00:00:00.000+05:30'),
    },
  ]) {
    try {
      const snap = await db
        .collection('meals')
        .where('uid', '==', uid)
        .where('date', '>=', range.from)
        .where('date', '<', range.to)
        .get();
      snap.docs.forEach(add);
      ok = true;
    } catch (e) {
      // A project without the composite index rejects the range query. That
      // must not silently score zero meals, so the caller falls back to a full
      // scan (below), which only needs the automatic single-field index.
      console.error(
        '[leaderboard/sync] meal range read failed:',
        e && e.message ? e.message : e
      );
    }
  }
  if (ok) return { ok: true, byDay };

  try {
    const snap = await db.collection('meals').where('uid', '==', uid).get();
    byDay.clear();
    snap.docs.forEach(add);
    return { ok: true, byDay };
  } catch (e) {
    console.error(
      '[leaderboard/sync] meal read failed:',
      e && e.message ? e.message : e
    );
    return { ok: false, byDay };
  }
}

// Claims a display name that is unique on [scope].
//
// This used to read the ENTIRE district board and compare the names in memory,
// which costs the most exactly where the feature matters — a big district, on
// every sync. Board rows carry `nameKey` (the case- and punctuation-insensitive
// form the app already compares by), so one equality query answers it.
async function claimName(db, weekId, scope, uid, rawName) {
  const entries = () =>
    db
      .collection('leaderboard')
      .doc(weekId)
      .collection('scopes')
      .doc(scope)
      .collection('entries');
  const base = lb.publicName(rawName);
  const takenByOther = async (candidate) => {
    try {
      const snap = await entries()
        .where('nameKey', '==', lb.nameKey(candidate))
        .get();
      return snap.docs.some((d) => d.id !== uid);
    } catch (_) {
      // An unreadable board must not fail a sync; the plain name is used and the
      // next sync tries again.
      return false;
    }
  };
  if (!(await takenByOther(base))) return base;
  // The suffix is derived from the uid, so the same account always gets the
  // same label and the board does not churn on every sync.
  return lb.uniqueName(base, uid, [base]);
}

// Commit queued set/delete operations in chunks. A Firestore commit accepts at
// most 500 operations, so anything larger is split instead of failing the whole
// sync — the board cleanup below adds one delete per board the account left.
const COMMIT_CHUNK = 400;

async function commitOps(db, ops) {
  for (let i = 0; i < ops.length; i += COMMIT_CHUNK) {
    const batch = db.batch();
    for (const op of ops.slice(i, i + COMMIT_CHUNK)) {
      if (op.del) batch.delete(op.ref);
      else batch.set(op.ref, op.data);
    }
    await batch.commit();
  }
}

async function readHabitDay(db, uid) {
  try {
    const doc = await db.collection('habitData').doc(uid).get();
    return { ok: true, data: (doc.exists ? doc.data() : null) || null };
  } catch (e) {
    console.error(
      '[leaderboard/sync] habit read failed:',
      e && e.message ? e.message : e
    );
    return { ok: false, data: null };
  }
}

async function readDietProfile(db, uid) {
  try {
    const doc = await db.collection('dietProfiles').doc(uid).get();
    return (doc.exists ? doc.data() : null) || null;
  } catch (_) {
    return null;
  }
}

// Weigh-ins are asserted by the phone, not read from Firestore.
//
// `weightLog` used to be read here and OR'd with the client's own flag, so the
// read changed nothing a caller could not already claim — and no client build
// writes that collection any more (weight history lives in WeightStore), which
// meant the read was two requests for a document that never existed. Only the
// flag is left, bounded to 5 points a day by the scoring table.
// Steps are the one activity the server has to REMEMBER on its own: the phone's
// own step sensor counts them, and no other stored document knows them. Keeping
// the day totals here is what makes yesterday's movement points survive a
// reinstall, a new phone, or a day the app was never opened — the board is
// recomputed from this log plus Firestore (meals, habits, water, weigh-ins).
const STEP_LOG = 'stepLog';
const STEP_LOG_DAYS = 60;

function normalizeDayMap(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, raw] of Object.entries(value)) {
    const day = String(key).slice(0, 10);
    const steps = Number(raw);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    if (!Number.isFinite(steps) || steps <= 0) continue;
    out[day] = Math.min(Math.max(0, Math.trunc(steps)), 200000);
  }
  return out;
}

async function readStepDays(db, uid) {
  try {
    const doc = await db.collection(STEP_LOG).doc(uid).get();
    return normalizeDayMap(doc.exists ? (doc.data() || {}).days : null);
  } catch (e) {
    console.error(
      '[leaderboard] step log read failed:',
      e && e.message ? e.message : e
    );
    return {};
  }
}

// The whole map is rewritten (not merged field by field) so old days are
// pruned in the same write; `firestore.set` does not merge.
async function writeStepDays(db, uid, days) {
  const kept = {};
  for (const key of Object.keys(days).sort().slice(-STEP_LOG_DAYS)) {
    kept[key] = days[key];
  }
  const ok = await firestore.set(STEP_LOG + '/' + uid, {
    days: kept,
    updatedAt: new Date(),
  });
  if (!ok) console.error('[leaderboard] step log write failed for', uid);
  return ok;
}





function habitsCompletedOn(habitData, key) {
  const list =
    habitData && Array.isArray(habitData.habits) ? habitData.habits : [];
  let done = 0;
  for (const habit of list) {
    if (!habit || typeof habit !== 'object' || habit.paused === true) continue;
    const dates = Array.isArray(habit.completedDates)
      ? habit.completedDates
      : [];
    if (dates.some((d) => typeof d === 'string' && d.slice(0, 10) === key)) {
      done += 1;
    }
  }
  return done;
}

function waterOn(habitData, key) {
  const log =
    habitData && habitData.waterLog && typeof habitData.waterLog === 'object'
      ? habitData.waterLog
      : {};
  const value = Number(log[key]);
  return Number.isFinite(value) ? value : 0;
}

// ─── Week scoring, shared by the public board and friends leagues ────────
// The facts and the table must be the same on both boards: a private league
// is a smaller audience, never an easier set of rules. Extracted verbatim
// from /leaderboard/sync so there is exactly one scoring path.
async function scoreWeekFacts(db, uid, body, week, today, stepCap = null) {
  // ── Per-day client facts ────────────────────────────────────────────
  const clientDays = new Map();
  const rawDays = Array.isArray(body.days)
    ? body.days
    : Array.isArray(body.facts)
      ? body.facts
      : Array.isArray(body.entries)
        ? body.entries
        : [];
  for (const day of rawDays) {
    if (!day || typeof day !== 'object') continue;
    const key = dayKeyOf(day.dateKey || day.date || day.key || day.day);
    if (key) clientDays.set(key, day);
  }
  // A client that posts a single flat day still gets its steps counted.
  if (clientDays.size === 0 && typeof body.steps !== 'undefined') {
    clientDays.set(today, body);
  }

  // ── Server-side truth ───────────────────────────────────────────────
  const [meals, habits, profile, storedSteps, scanDays] = await Promise.all([
    readMealDays(db, uid, week),
    readHabitDay(db, uid),
    readDietProfile(db, uid),
    readStepDays(db, uid),
    readScanDays(db, uid),
  ]);
  const stepLog = { ...storedSteps };
  const calorieTarget = lb.dietTargetCalories(profile);
  const habitData = habits.ok ? habits.data : null;
  const waterGoal = lb.clampInt(habitData && habitData.waterGoal, 0, 5000);

  const dayPoints = [];
  let weekPoints = 0;
  for (const key of week.dates) {
    if (key > today) {
      dayPoints.push({ dateKey: key, points: 0, buckets: {} });
      continue;
    }
    const client = clientDays.get(key) || {};
    const mealsForDay = meals.ok
      ? meals.byDay.get(key) || { count: 0, calories: 0 }
      : { count: 0, calories: 0 };
    // Meal points are paid against the SERVER's scan log, not against the
    // `meals` collection: a meal document is written by the app, so a modified
    // client could file three meals a day without scanning anything and take
    // the whole nutrition bucket. A scan is a real /analyze request, and only a
    // confident identification is recorded. The client's count still bounds it,
    // so a scan that was never turned into a meal pays nothing.
    const scanned = scanDays[key] || 0;
    const mealCount = Math.min(
      scanned,
      meals.ok ? mealsForDay.count : lb.clampInt(client.meals, 0, 3)
    );
    const completedHabits = habits.ok
      ? habitsCompletedOn(habitData, key)
      : lb.clampInt(client.habits, 0, 3);
    const glasses = habits.ok
      ? waterOn(habitData, key)
      : lb.clampInt(client.water, 0, 100);
    const stepGoal = lb.normalizeStepGoal(
      client.stepGoal !== undefined
        ? client.stepGoal
        : client.goal !== undefined
          ? client.goal
          : body.stepGoal
    );
    void stepGoal; // Scoring no longer depends on a chosen target.
    // Today's claims may only reach what a phone could plausibly have counted
    // by now; a PAST day is still bounded, because no real day walks 200,000
    // steps and the client is the only source for it.
    const ceiling =
      key === today ? lb.stepCeiling() : lb.MAX_PAST_DAY_STEPS;
    const storedForDay = stepLog[key] || 0;
    // A day older than yesterday is FROZEN: its stored total is final and no
    // client can raise it. An offline phone gets the whole following day to
    // catch up; after that a modified app cannot go back and rewrite Tuesday.
    const frozen = lb.stepDayFrozen(key, today);
    const claimed = frozen
      ? storedForDay
      : lb.clampInt(
          client.steps !== undefined ? client.steps : client.stepCount,
          0,
          200000
        );
    // Keep the HIGHEST figure seen for the day. The sensor only counts up,
    // so a later sync reporting fewer steps (a reboot, a reinstall, a
    // client that started late) must not walk yesterday's points back.
    const rawSteps = Math.min(Math.max(claimed, storedForDay), ceiling);
    // The RAW total is what the account keeps: a free user who upgrades later
    // must see the steps already walked, not a history rewritten to 5,000.
    if (rawSteps > 0) stepLog[key] = rawSteps;
    // What this week may be SCORED on. Two caps, neither of which touches the
    // stored history: the plan's daily ceiling (a free account scores at most
    // 5,000 steps), and MAX_SCORED_DAY_STEPS for everyone — 30,000 steps is
    // already a very long day, and scoring the storage ceiling would let a
    // doctored week buy the full movement bucket seven days running.
    const steps = Math.min(
      rawSteps,
      lb.MAX_SCORED_DAY_STEPS,
      stepCap == null ? Infinity : stepCap
    );
    const weighedIn = client.weighIn === true || client.weighedIn === true;
    const calorieGoalMet =
      calorieTarget > 0 && mealsForDay.calories >= calorieTarget;

    const scored = lb.scoreDay({
      mealCount,
      completedHabits,
      waterGlasses: glasses,
      waterGoal: lb.clampInt(client.waterGoal, 0, 5000) || waterGoal,
      steps,
      stepGoal,
      weighedIn,
      calorieGoalMet,
    });
    weekPoints += scored.points;
    dayPoints.push({
      dateKey: key,
      points: scored.points,
      buckets: scored.buckets,
    });
  }
  weekPoints = Math.min(weekPoints, lb.WEEK_MAX);
  return { dayPoints, weekPoints, stepLog };
}

// Reconcile late Sunday logs on Monday/Tuesday. Only update rows that already
// exist, so this cannot rejoin a board or recreate a removed membership.
async function reconcilePriorWeek(db, uid, body, week, today, pro, moderation, refsFor) {
  if (today > lb.addDays(week.dates[0], 1)) return;
  const previous = lb.isoWeek(Date.now() - 7 * 86400000);
  const refs = refsFor(previous);
  const snapshots = await Promise.all(refs.map((ref) => ref.get()));
  const existing = refs.filter((_, i) => snapshots[i].exists);
  if (!existing.length) return;
  const scored = await scoreWeekFacts(db, uid, body, previous, previous.dates[6],
    pro ? null : FREE_STEP_CAP);
  await writeStepDays(db, uid, scored.stepLog);
  const points = moderation?.resetWeek === previous.week ? 0 : scored.weekPoints;
  await Promise.all(existing.map((ref) => db.runTransaction(async (tx) => {
    const current = await tx.get(ref);
    if (current.exists) tx.set(ref, { points, updatedAt: new Date() }, { merge: true });
  })));
}







// ─── Private friends leagues (Pro) ─────────────────────────────────────────
//
// A small, invite-only weekly board for people who already know each other.
// The score is NOT a separate number: the same `scoreWeekFacts()` pass that
// ranks the public board writes these rows, so a private league can never pay
// more (or less) than the public one — a "friends" board is a smaller
// audience, not an easier set of rules.
//
// Collections:
//   friendLeagues/{id}                              league meta (name, code, owner)
//   friendLeagues/{id}/members/{uid}                membership + display name
//   friendLeagues/{id}/weeks/{week}/entries/{uid}   the scored row
//   friendCodes/{CODE}                              code -> league id (unique)
//   friendIndex/{uid}                               the leagues this account is in
//
// Pro gate: creating and joining are the paid acts. An account that is already
// a member keeps reading and scoring after a lapse, because one expired card
// must not silently drop a person off a league their friends still see.
const FRIEND_LEAGUE = 'friendLeagues';
const FRIEND_CODES = 'friendCodes';
const FRIEND_INDEX = 'friendIndex';
const FRIEND_MAX_LEAGUES = 5;
const FRIEND_MAX_MEMBERS = 50;
const FRIEND_NAME_MAX = 30;
const FRIEND_CODE_LENGTH = 6;
// No 0/O/1/I: a code is read aloud and typed by hand.
const FRIEND_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const OPEN_SQUAD_PREFIX = 'open_';

function friendCode() {
  let out = '';
  for (let i = 0; i < FRIEND_CODE_LENGTH; i++) {
    out += FRIEND_CODE_ALPHABET[crypto.randomInt(FRIEND_CODE_ALPHABET.length)];
  }
  return out;
}

function normalizeFriendCode(value) {
  if (typeof value !== 'string') return null;
  const clean = value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return clean.length === FRIEND_CODE_LENGTH ? clean : null;
}

// The league name is the only free text a user writes here. Clamped and
// stripped the same way a board name is, with a default that cannot impersonate
// the app.
function cleanLeagueName(value) {
  const clean = String(value == null ? '' : value)
    // Stripping control and bidi-override characters is the point of this
    // regex, so the control-character range is deliberate.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'Friends league';
  return clean.length > FRIEND_NAME_MAX ? clean.slice(0, FRIEND_NAME_MAX) : clean;
}

// Pro, from the verified identity: the admin claim, or users/{uid} saying the
// account paid (or is inside a referral window). Same truth the paywall uses.
async function isProAccount(id) {
  if (!id || !id.uid) return false;
  if (isAdminUser(id)) return true;
  const ent = await entitlementsFor({
    uid: id.uid,
    identifier: id.identifier,
    emailVerified: id.emailVerified,
    isAdmin: id.isAdmin,
  });
  return ent.subscribed === true;
}

async function isLeaderboardSuspended(uid) {
  const snap = await firestore.getDb().collection('leaderboardModeration').doc(uid).get();
  return snap.exists && snap.data()?.suspended === true;
}

// Members who arrived through an invite, newest first — what the inviter sees
// as "Riya joined with your invite". Capped and name-only: the league board
// already shows points, this is the social half.
async function friendInvites(leagueId, uid) {
  try {
    const members = await friendMembers(leagueId);
    return members
      .filter((m) => m.via === 'invite' && m.id !== uid)
      .sort((a, b) => joinedMs(b.joinedAt) - joinedMs(a.joinedAt))
      .slice(0, 5)
      .map((m) => ({
        name:
          typeof m.name === 'string' && m.name.trim()
            ? m.name.trim()
            : 'MacroSnap user',
        at: joinedMs(m.joinedAt),
      }));
  } catch (_) {
    return [];
  }
}

async function friendIndexIds(uid) {
  const doc = await firestore.get(FRIEND_INDEX + '/' + uid);
  const ids = doc && Array.isArray(doc.ids)
    ? doc.ids.filter((v) => typeof v === 'string')
    : [];
  return [...new Set(ids)].slice(0, 20);
}

async function saveFriendIndexIds(uid, ids) {
  return firestore.set(FRIEND_INDEX + '/' + uid, {
    ids: [...new Set(ids)].slice(0, 20),
    updatedAt: new Date(),
  });
}

async function friendMembers(leagueId) {
  const snap = await firestore
    .getDb()
    .collection(FRIEND_LEAGUE)
    .doc(leagueId)
    .collection('members')
    .get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
}

function joinedMs(value) {
  if (value instanceof Date) return value.getTime();
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// The league's board for this week. Sorted here rather than by a Firestore
// orderBy: a league holds at most 50 rows, and this keeps the collection free
// of an index to deploy.
async function friendRows(leagueId, week, uid) {
  const snap = await firestore
    .getDb()
    .collection(FRIEND_LEAGUE)
    .doc(leagueId)
    .collection('weeks')
    .doc(week)
    .collection('entries')
    .get();
  const rows = snap.docs.map((d) => {
    const data = d.data() || {};
    return {
      uid: d.id,
      name: typeof data.name === 'string' && data.name.trim()
        ? data.name
        : 'MacroSnap user',
      avatar: lb.publicAvatar(data.avatar),
      points: Number(data.points) || 0,
    };
  });
  rows.sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
  const mine = rows.findIndex((r) => r.uid === uid);
  return {
    rows: rows.map((r) => ({ ...r, isMe: r.uid === uid })),
    rank: mine >= 0 ? mine + 1 : null,
    points: mine >= 0 ? rows[mine].points : 0,
  };
}

async function friendLeagueView(leagueId, league, week, uid) {
  const board = await friendRows(leagueId, week, uid);
  return {
    id: leagueId,
    name: league.name || 'Friends league',
    code: league.code || '',
    ownerUid: league.ownerUid || '',
    isOwner: league.ownerUid === uid,
    memberCount: Number(league.memberCount) || board.rows.length,
    week,
    points: board.points,
    rank: board.rank,
    rows: board.rows,
    invites: await friendInvites(leagueId, uid),
  };
}

async function listFriendLeagues(uid) {
  const ids = await friendIndexIds(uid);
  const week = lb.isoWeek().week;
  const out = [];
  const alive = [];
  for (const id of ids) {
    const league = await firestore.get(FRIEND_LEAGUE + '/' + id);
    if (!league) continue; // deleted: drop the stale pointer
    if (league.public === true && league.week !== week) continue;
    alive.push(id);
    out.push(await friendLeagueView(id, league, week, uid));
  }
  if (alive.length !== ids.length) await saveFriendIndexIds(uid, alive);
  return out;
}

async function removeFriendLeague(leagueId, code) {
  const db = firestore.getDb();
  const ref = db.collection(FRIEND_LEAGUE).doc(leagueId);
  if (code && !await firestore.del(FRIEND_CODES + '/' + code)) {
    throw new Error('Could not remove friend league code');
  }
  if (typeof db.recursiveDelete === 'function') {
    await db.recursiveDelete(ref);
  } else {
    await ref.delete();
  }
}

// Remove a member and adjust the capacity counter in the same transaction.
// The league document serializes joins and removals. Closing leagues reject
// joins while their remaining subcollections are being removed.
async function removeFriendMembership(leagueId, uid) {
  const db = firestore.getDb();
  const leagueRef = db.collection(FRIEND_LEAGUE).doc(leagueId);
  const memberRef = leagueRef.collection('members').doc(uid);
  const result = await db.runTransaction(async (tx) => {
    const [league, member, members] = await Promise.all([
      tx.get(leagueRef), tx.get(memberRef), tx.get(leagueRef.collection('members')),
    ]);
    const data = league.data();
    if (!member.exists) return data?.closing ? { code: data.code } : null;
    const remaining = members.docs.filter((m) => m.id !== uid)
      .sort((a, b) => joinedMs(a.data()?.joinedAt) - joinedMs(b.data()?.joinedAt));
    tx.delete(memberRef);
    if (!data) return null;
    if (remaining.length === 0) {
      tx.set(leagueRef, { memberCount: 0, closing: true }, { merge: true });
      return { code: data.code };
    }
    const patch = { memberCount: remaining.length };
    if (data.ownerUid === uid) patch.ownerUid = remaining[0].id;
    tx.set(leagueRef, patch, { merge: true });
    return null;
  });
  if (result) {
    await removeFriendLeague(leagueId, result.code);
    return;
  }
  // Remove this account's historical rows too, including weeks whose parent
  // document was never explicitly created. Retrying is safe after a failure.
  const weeks = await leagueRef.collection('weeks').listDocuments();
  for (const week of weeks) {
    await week.collection('entries').doc(uid).delete();
  }
}

// ─── Friends-league invite links ──────────────────────────────────────────
// A shared invite is a plain https link: https://<host>/join/ABC123.
//
// Android intercepts it when MacroSnap is installed (the app registers this
// host as an app link and applies the code), so this route is what runs when
// the app is NOT installed: it sends the visitor to the Play Store with the
// code carried in the install referrer, so a fresh install can still land on
// the right league.
//
// Deliberately unauthenticated and side-effect free: it stores nothing, so a
// guessed code reveals nothing and a broken link still installs the app.
const PLAY_STORE_URL =
  'https://play.google.com/store/apps/details?id=com.macrosnap.macro_snap';

// Android App Links verification. Without this file Android refuses to open
// https://<host>/join/CODE in the app and every invite falls through to the
// browser, even for someone who already has MacroSnap.
//
// The fingerprints are the app-signing certificate SHA-256s (Play Console →
// App integrity → App signing key certificate), a comma-separated list so the
// upload key and Play's signing key can both be trusted during a rollout. The
// variable is configuration, not code: the certificate is public, so no
// secret material lives here.
// The certificate that signs the APKs published with each release. Its digest is
// public — it ships inside every APK — so it belongs in the repo rather than in
// configuration nobody remembers to set. This file used to answer `[]` whenever
// ASSETLINKS_SHA256 was unset, which is a valid App Links response that verifies
// NOTHING: Android therefore sent every /join link to the browser, and the
// browser (identifying as Android) was redirected to the Play Store.
//
// Play-installed builds are signed by Google's app-signing key instead, so that
// digest still has to be added through ASSETLINKS_SHA256 (Play Console → App
// integrity → App signing key certificate). Both keys are trusted at once, which
// is what a rollout needs anyway.
const KNOWN_SIGNING_SHA256 = [
  '24:0F:92:80:E7:47:23:71:93:AF:36:7B:54:90:15:F8:DC:EB:B2:78:1A:30:8D:2F:CD:56:36:04:B7:9F:84:4F',
];

app.get('/.well-known/assetlinks.json', (req, res) => {
  const fromEnv = String(process.env.ASSETLINKS_SHA256 || '')
    .split(/[,\s]+/)
    .map((v) => v.trim().toUpperCase())
    .filter((v) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(v));
  const fingerprints = [...new Set([...fromEnv, ...KNOWN_SIGNING_SHA256])];
  res.set('Cache-Control', 'public, max-age=300');
  res.type('application/json');
  return res.json([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.macrosnap.macro_snap',
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ]);
});

require('./invite_pages').registerInvitePages(app, PLAY_STORE_URL);

// Invite-funnel counters. One document per event, so the owner can count
// installs→opens→joins with a Firestore query instead of guessing whether the
// link, the referrer or the paywall is where invites die. Unauthenticated on
// purpose: the referrer is read before anyone signs in. Only the fixed event
// names below are accepted, and the body is never trusted for anything else.
const INVITE_EVENTS = new Set([
  'referrer',
  'link_open',
  'screen_open',
  'join_attempt',
  'join_ok',
  'join_fail',
]);



















// ─── Leaderboard cleanup (cron) ─────────────────────────────────────────────
// Weekly boards are disposable: a row is a name and a number for one week. This
// removes boards older than four weeks so the collection cannot grow forever.
// Fail closed: without a matching CRON_SECRET nothing is deleted.
const LEADERBOARD_RETENTION_DAYS = 28;
// How many week documents one run may read. Retention only adds about one week
// per week, so a batch this large always keeps up and a backlog drains over
// successive runs instead of turning one cron run into an unbounded read.
const LEADERBOARD_GC_BATCH = 50;

// Constant-time secret comparison. `!==` on strings returns at the first
// differing byte, so a caller can learn the secret byte by byte from response
// timing; the Razorpay signature checks already compare this way. Lengths are
// compared first because timingSafeEqual throws on a length mismatch.
function secretsMatch(candidate, secret) {
  const a = Buffer.from(String(candidate == null ? '' : candidate), 'utf8');
  const b = Buffer.from(String(secret), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function leaderboardGc(req, res) {
  const secret = process.env.CRON_SECRET;
  const header = String(req.headers['x-cron-secret'] || '');
  const bearer = String(req.headers.authorization || '').replace(
    /^Bearer\s+/i,
    ''
  );
  if (!secret || (!secretsMatch(header, secret) && !secretsMatch(bearer, secret))) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (!firestore.isEnabled()) {
    return res.status(503).json({ error: 'leaderboard_unavailable' });
  }
  try {
    const db = firestore.getDb();
    const cutoff = lb.addDays(
      lb.todayKey(),
      -LEADERBOARD_RETENTION_DAYS
    );
    // Only the oldest weeks are read, and only a batch of them: a whole-
    // collection read grew with every week ever played. Doc ids sort as
    // YYYY-Www, so ordering by id visits the weeks that can be past retention
    // first and the limit bounds the cost of one run.
    const snap = await db
      .collection('leaderboard')
      .orderBy('__name__')
      .limit(LEADERBOARD_GC_BATCH)
      .get();
    const deleted = [];
    for (const doc of snap.docs) {
      const weekId = doc.id;
      const start = lb.weekStartDate(weekId);
      if (!start || start >= cutoff) continue;
      if (typeof db.recursiveDelete === 'function') {
        await db.recursiveDelete(doc.ref);
      } else {
        await doc.ref.delete();
      }
      deleted.push(weekId);
    }
    let friends = null;
    try {
      friends = await maintainFriendLeagues(db, lb, cutoff, LEADERBOARD_GC_BATCH / 2);
    } catch (e) {
      console.error('[friends] maintenance failed:', e && e.message);
    }
    res.json({ ok: true, deleted, cutoff, friends });
  } catch (e) {
    return sendFailure(req, res, e);
  }
}




// ─── Habits & Water Log ─────────────────────────────────────────────────────
// REMOVED: POST /habits/sync and GET /habits/list/:phone (audit).
// The comment that used to sit here said the Flutter app's MealSyncService
// "hits" these routes. It does not: habits are written to and read from the
// `habitData` COLLECTION IN CLOUD FIRESTORE (MealSyncService ->
// _db.collection('habitData')), and the app contains no '/habits/sync' or
// '/habits/list' call anywhere. They were dead, so they are removed.

registerFoodCatalog(app, { requireAuth, rateLimit, identityOf, firestore });
registerTextLog(app, { requireAuth, rateLimit, identityOf, entitlementsFor, firestore, geminiGenerate, istDayKey });

playBilling.register(app, { requireAuth, rateLimit, identityOf, entitlementsFor });

registerPaymentRoutes(app, {
  razorpay, firestore, requireAuth, rateLimit, identityOf, entitlementsFor,
  introUsedFor, dbAvailable, dbq, sendFailure, proUntilActive,
});





// In-app self-service account deletion.
//
// Wipes ALL of the user's data (Postgres + Firestore) and keeps exactly one
// thing: a tombstone holding an HMAC fingerprint of the identifier and the
// deletion timestamp. It exists so the once-per-account ₹1 first month cannot
// be collected again by deleting and re-registering — see tombstoneFingerprint
// for why the record is a keyed hash rather than the email, and
// TOMBSTONE_RETENTION_MONTHS for how long it lives.
// Deletes every document matching [query], in batches of 400 — Firestore caps
// a commit at 500 writes, so the old "one batch for the whole account" broke
// silently for anyone with more than 500 meals. Throws on failure: the caller
// records it instead of reporting a clean deletion.
async function deleteEveryMatching(db, query) {
  const snap = await query.get();
  const docs = (snap && snap.docs) || [];
  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch();
    docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
  return docs.length;
}



require('./chat_routes').registerChatRoutes(app, {
  requireAuth, rateLimit, identityOf, entitlementsFor, reserveFeature,
  CHAT_DAILY_LIMIT, CHAT_SYSTEM_PROMPT, guruContextBlock, geminiGenerate,
  refundDailyAi, firestore, sendFailure,
});
require('./subscription_status').registerSubscriptionStatus(app, {
  requireAuth, identityOf, isAdminUser, playBilling, firestore,
  proUntilActive, dbq, dbAvailable, sendFailure,
});

require('./routes/scan_routes').registerScanRoutes(app, {
  correctionReceipts: require('./scan_correction_receipts').createScanCorrectionReceipts(firestore),
  MAX_DISHES,
  SCAN_LIMIT_DAILY,
  clampRange,
  cleanSuitableFor,
  cleanText,
  dishGramsFrom,
  entitlementsFor,
  geminiGenerate,
  identityOf,
  macrosFrom,
  normalizeIngredients,
  parseScanCorrection,
  parseScanResponse,
  prepareImage,
  rateLimit,
  recordScan,
  releaseScan,
  requireAuth,
  reserveScan,
  scanRequest,
  sendFailure,
  takeRefundBudget,
  totalGramsFrom,
  upload,
  verifyScanCorrection
});
require('./routes/diet_routes').registerDietRoutes(app, {
  DIET_DAILY_LIMIT,
  NON_VEGAN_RE,
  NON_VEG_RE,
  SafeError,
  dietCheckText,
  dietPlanPrompt,
  entitlementsFor,
  firestore,
  geminiGenerate,
  identityOf,
  rateLimit,
  refundDailyAi,
  requireAuth,
  reserveFeature,
  sendFailure
});
require('./routes/account_routes').registerAccountRoutes(app, {
  FRIEND_INDEX,
  LEADERBOARD_META,
  TOMBSTONE_RETENTION_MONTHS,
  TOMBSTONE_SECRET,
  crypto,
  dbAvailable,
  dbq,
  deleteEveryMatching,
  entitlementsFor,
  firestore,
  getOrCreateReferralCode,
  identityOf,
  isAdminUser,
  playBilling,
  pool,
  rateLimit,
  razorpay,
  removeFriendMembership,
  requireAuth,
  sendFailure,
  tombstoneFingerprint,
  trustedIdentifier
});
require('./routes/meals_routes').registerMealsRoutes(app, {
  MEAL_ID_RE,
  PHOTO_DOC_MAX_BYTES,
  dbAvailable,
  dbq,
  entitlementsFor,
  firestore,
  identityOf,
  ownedMeal,
  photoDocId,
  pool,
  rateLimit,
  requireAuth,
  sendFailure,
  sharp,
  upload
});
require('./routes/leaderboard_routes').registerLeaderboardRoutes(app, {
  FREE_STEP_CAP,
  LEADERBOARD_META,
  MAX_MOVES_PER_WEEK,
  claimName,
  commitOps,
  firestore,
  identityOf,
  isProAccount,
  lb,
  leaderboardGc,
  normalizeDayMap,
  rateLimit,
  readStepDays,
  reconcilePriorWeek,
  requireAuth,
  scoreWeekFacts,
  sendFailure,
  writeStepDays
});
require('./routes/friends_routes').registerFriendsRoutes(app, {
  FREE_STEP_CAP,
  FRIEND_CODES,
  FRIEND_INDEX,
  FRIEND_LEAGUE,
  FRIEND_MAX_LEAGUES,
  FRIEND_MAX_MEMBERS,
  INVITE_EVENTS,
  LEADERBOARD_META,
  OPEN_SQUAD_PREFIX,
  claimName,
  cleanLeagueName,
  crypto,
  firestore,
  friendCode,
  friendIndexIds,
  friendLeagueView,
  friendMembers,
  identityOf,
  isLeaderboardSuspended,
  isProAccount,
  lb,
  listFriendLeagues,
  normalizeFriendCode,
  rateLimit,
  reconcilePriorWeek,
  removeFriendMembership,
  requireAuth,
  saveFriendIndexIds,
  scoreWeekFacts,
  sendFailure,
  writeStepDays
});

// Vercel (serverless) imports this module as the request handler; local /
// Railway runs call listen() directly.
if (require.main === module) {
  const port = process.env.PORT || 3000;
  // Say which model is actually in use. A wrong or unavailable Gemini model
  // shows up as a generic 500 on /analyze and /chat, so naming it here turns a
  // opaque failure into an obvious one at the first log line of a boot.
  console.log(
    `Gemini model in use: ${GEMINI_API_VERSION}/models/${GEMINI_MODEL} ` +
      '(override with GEMINI_MODEL / GEMINI_API_VERSION)'
  );
  app.listen(port, () => console.log(`MacroSnap server on port ${port}`));
  // Make sure the owner's `admin` claim exists (no-op without ADMIN_EMAIL).
  // On serverless hosts the first-request middleware above does this instead.
  startAdminClaimOnce();
}

module.exports = app;
module.exports._rateLimits = RATE_WINDOWS;
module.exports._prepareImage = prepareImage;
// Test seam: the shared week scorer (step ceiling behaviour is unit-tested
// without needing the clock to cooperate).
module.exports._scoreWeekFacts = scoreWeekFacts;
// Test hook: the deletion tombstone's fingerprint and retention window. The
// retained record must not be a readable identifier, and that is worth a test
// rather than a comment (test/tombstone.test.js).
module.exports._tombstone = {
  fingerprint: tombstoneFingerprint,
  retentionMonths: TOMBSTONE_RETENTION_MONTHS,
  expired: tombstoneExpired,
  canary: tombstoneCanary,
  ensureCanary: ensureTombstoneCanary,
  introUsedFor,
};
// Test hook: the pure AI-output sanitizers. They are the only thing standing
// between a hallucinated "250 kcal" and a result card that throws, so they are
// unit-tested directly (test/scan_output.test.js).
module.exports._scanSanitizers = {
  numOr,
  clampRange,
  cleanText,
  cleanSuitableFor,
  macrosFrom,
  clampGrams,
  normalizeIngredients,
  dishGramsFrom,
  totalGramsFrom,
};

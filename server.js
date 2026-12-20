const { usageSummary, reserveDailyAi } = require('./ai_usage');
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

const Razorpay = require('razorpay');
const crypto = require('crypto');

const app = express();

// â”€â”€â”€ Security headers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// helmet owns the baseline now: it sets the same headers this file used to
// hand-roll (nosniff, DENY framing, no-referrer, HSTS, a permissions policy)
// plus the cross-origin isolation headers that list was missing, and it removes
// X-Powered-By. Nothing here governs CORS â€” the origin allowlist below does â€”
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
// allocation per request â€” one oversized file could take the process down.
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
// bounds the parse. (Images never come through here â€” they are multipart.)
app.use(
  express.json({
    limit: '1mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

// â”€â”€â”€ CORS: allowlist, not `*` â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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
    // _failed lets callers distinguish "query errored" from "clean miss" â€”
    // security checks (the deletion tombstone) must fail closed on errors.
    return { rows: [], _failed: true };
  }
}

// Gemini model â€” the 2.5 generation is retired for new API keys (2026), so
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
// code change â€” no redeploy of logic, just a variable.
const GEMINI_API_VERSION = process.env.GEMINI_API_VERSION || 'v1';

// One call site for Gemini's generateContent, so the API key lives in exactly
// one place. The key goes in the x-goog-api-key HEADER, never the URL: a
// ?key= query string leaks into request logs, proxies, and any error message
// that echoes the URL. (Authorization: Bearer is for OAuth access tokens, not
// for API keys, so it is deliberately not used here.)
// Every Gemini call is bounded. Without a timeout a hung upstream connection
// held the request open until the platform killed the function â€” and on a
// serverless host that kill also took the scan refund with it, so the user
// paid an allowance for a photo that was never analysed. 25 s leaves room for
// a large image plus the model's thinking, and short of Vercel's 60 s cap.
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 25000;

async function geminiGenerate(body, operation = 'other') {
  const response = await fetch(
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
  if (response.ok && typeof response.clone === 'function') {
    try {
      const payload = await response.clone().json();
      const summary = usageSummary(payload.usageMetadata, operation);
      if (summary) console.info(JSON.stringify(summary));
    } catch (_) {
      // Metrics must never prevent a valid response from reaching the user.
    }
  }
  return response;
}

// â”€â”€â”€ Shared per-user rate limiting â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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
// shared store is unavailable â€” an acceptable trade for availability.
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

// â”€â”€â”€ Safe error replies â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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

// Log only boolean readiness conditions. Never log payment credentials.
if (process.env.VERCEL_ENV === 'production') {
  console.info('Razorpay direct checkout readiness', {
    enabled: process.env.RAZORPAY_DIRECT_ENABLED === 'true',
    credentialsPresent: Boolean(razorpay),
    liveKey: /^rzp_live_/.test(process.env.RAZORPAY_KEY_ID || ''),
    webhookConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET),
    firestoreReady: firestore.isEnabled(),
    productionMode: process.env.NODE_ENV === 'production',
  });
}

app.get('/', (req, res) => res.send('OK'));

// Liveness probe. Deliberately says nothing sensitive â€” no keys, no counts of
// users, no configuration values â€” just whether the process is up, whether the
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
// 200 {ok:true}, which quietly hid broken requests â€” worst on /payment/verify,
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
    console.log('DATABASE_URL not set â€” running without Postgres (Firestore only)');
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
        // calendar month â€” see istDayKey().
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
        // intro_used: this account has already collected the â‚¹1 first month;
        // every later subscription bills â‚¹49 from day one.
        try { await client.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS intro_used BOOLEAN DEFAULT false"); } catch (_) {}
        // FREE TRIALS ARE GONE: erase every leftover trial marker so no code
        // path â€” old or new â€” can ever reinterpret one as an entitlement.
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
  return true;
}

// Asia/Kolkata is UTC+5:30 year-round (no DST), so IST is just a fixed
// offset. Everything about the daily reset is derived from it â€” a UTC reset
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

// The owner/admin account is always Pro â€” exempt from the free scan limit.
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
// Set ADMIN_EMAIL (comma-separated) in the environment â€” this is the ONE place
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
    console.warn('ADMIN_EMAIL is set but Firebase Admin is unavailable â€” admin claim not applied');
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

// â”€â”€ Run the admin-claim sync on the FIRST REQUEST â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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

// â”€â”€ Pricing: first month free â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The old 30-day free trial is GONE â€” for new and existing users alike (the
// owner/admin account keeps its permanent claim-based Pro). Pro now starts
// with a Razorpay subscription. The payment module owns price and timing.

// â”€â”€ Intro offer eligibility: â‚¹1 once per ACCOUNT, not once per signup â”€â”€â”€
// Every subscription app that runs an intro price enforces it against a
// durable record of the person, not their current state: Spotify excludes
// anyone who ever subscribed, YouTube re-qualifies only after 6 months,
// Apple allows one intro offer per subscription group. Razorpay offers no
// such check â€” nothing stops the same customer creating a new subscription
// â€” so the ledger lives here.
//
// An account has "used" the â‚¹1 month when EITHER:
//   * intro_used was recorded on a previous successful charge, or
//   * any payment record exists for the identifier (accounts that paid
//     before this flag existed â€” the flag is only written from this release
//     on, and a legacy payer must not be handed â‚¹1 again), or
//   * a deletion tombstone exists for it â€” the payment records are wiped by
//     /account/delete, so for a deleted account this is the only evidence.
//
// Fail-open: when the stores cannot be read, the intro price is offered
// rather than withheld â€” wrongly charging a first-timer â‚¹49 at checkout
// (after the app already showed them â‚¹1) is the worse mismatch, and the
// abuse costs at most one â‚¹1 month per incident.

// â”€â”€ Deletion tombstone: a fingerprint, never an address â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The tombstone has exactly one purpose (see /account/delete): stop the â‚¹1
// first month being collected twice by deleting and re-registering. Keeping an
// email address for that is both unnecessary and the most sensitive thing in
// the database â€” an identifier retained with no expiry is precisely what an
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
// re-key every fingerprint the day the payment keys rotate â€” and every deleted
// account would then be offered â‚¹1 again, because their tombstone no longer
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
      'lets every deleted account claim the â‚¹1 month again).'
  );
}

// Development and tests only: a fixed key, loudly labelled, so local
// fingerprints are reproducible but can never be mistaken for production's.
const TOMBSTONE_KEY = TOMBSTONE_SECRET || 'insecure-development-key';
if (!TOMBSTONE_SECRET) {
  console.warn(
    'TOMBSTONE_SECRET not set â€” using an insecure development key. ' +
      'Fingerprints created here will not match production.'
  );
}

// â”€â”€ Key canary â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// A migration run with the wrong TOMBSTONE_SECRET writes fingerprints the
// server will never match, and that mistake is invisible from the data: in the
// normal case no legacy record's fingerprint already exists (the delete handler
// removes the legacy document when that account deletes again), so a correct run
// looks exactly like a wrong one.
//
// So the server publishes a value only the right key can produce, and the
// migration compares. The constant is not a secret â€” the HMAC is.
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
/// not match is a key change â€” deliberate or not â€” and overwriting it would
/// make the canary vouch for whatever key this instance holds, which is the one
/// thing it exists to prevent. So a mismatch is reported loudly and the document
/// is left alone; rotating the key means deleting the document on purpose,
/// after which the next instance publishes the new value.
async function ensureTombstoneCanary() {
  // Only a real key may vouch for itself. A preview deployment or a laptop run
  // that shares production credentials has no TOMBSTONE_SECRET and falls back
  // to the development key; if it published first, production would then see a
  // mismatch and (correctly) refuse to overwrite it â€” leaving a document that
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
// started at import time is exactly the work that gets dropped â€” the earlier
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

// How long a fingerprint still counts against the â‚¹1 offer. The purge only runs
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
  // still remembers the â‚¹1 was taken.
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
// `subscribed` flag â€” an expired referral therefore drops the user back to
// free instead of giving away Pro forever. True for a parseable future date.
function proUntilActive(iso) {
  if (!iso) return false;
  const value = typeof iso.toDate === 'function' ? iso.toDate() : iso;
  const t = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(t) && t > Date.now();
}

// â”€â”€â”€ Free-scan entitlements â€” the SERVER is the authority â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Reads this user's subscription/trial state and their daily scan counter in
// ONE place, so /analyze, GET /me/entitlements and the 403 response can never
// disagree. Identity comes from the verified token (see auth.js) â€” never from
// anything the client typed.
//
// The counter resets at IST midnight: a value stored for a previous IST day
// is stale and reads as zero, so a user gets a fresh 3 every Indian morning.
async function entitlementsFor({ uid, identifier, emailVerified, isAdmin }) {
  const day = istDayKey();
  const resetAt = istDayEndsAt();
  // The owner/admin account is always Pro â€” exempt from the free limit.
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

// â”€â”€ Atomic scan reservation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// The old flow checked the count up front and only incremented AFTER Gemini
// answered. Two requests in flight at the same moment both read "2 of 3
// used", both passed the check, and both got a scan â€” so parallel requests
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

// Reserves one free scan for today. Returns { ok, used } â€” used is the count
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
      // Unreachable / no transaction support â€” fail closed: no scan granted.
      return { ok: false, used: null };
    }
  }
  if (dbAvailable && identifier) {
    // One statement: insert-or-conditionally-increment. The WHERE on the
    // DO UPDATE clause is what makes the limit check atomic â€” when it fails,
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

// â”€â”€â”€ Server-side scan records â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// One document per account: `days: { 'YYYY-MM-DD': count }`, written ONLY here,
// after a scan returned a confident food identification. This is the evidence
// the leaderboard pays meal points against, because a `meals` document is
// writable by the app: a modified client could file three "meals" a day
// without photographing anything and collect the full nutrition bucket.
//
// Pruned to the last 60 days, the same window as the step log â€” it is score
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

// â”€â”€â”€ Unidentified-scan refund budget â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// A low-confidence or "Unknown" scan is refunded below, which is right for the
// user and free for them â€” and that is the problem. A stream of photos that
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
// Clamped to the same 5â€“5000 g range the card can render.
function clampGrams(value) {
  // numOr, not Number: the model writes "150 g" as often as 150, and Number
  // turned every one of those into 0 â€” which silently fell back to the whole
  // dish's weight for that component.
  const n = numOr(value, 0);
  if (n <= 0) return 0;
  return Math.min(5000, Math.round(n));
}

// â”€â”€â”€ AI output is untrusted input â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The model is asked for numbers, and it usually sends numbers â€” but it also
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

// Total edible weight of EVERYTHING visible â€” the app opens its serving here.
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

app.post('/scan/consume', requireAuth, rateLimit('/scan/consume'), async (req, res) => {
  try {
    if (req.body?.kind !== 'barcode') return res.status(400).json({ error: 'Invalid scan type' });
    const id = identityOf(req);
    const ent = await entitlementsFor(id);
    if (!ent.subscribed) return res.status(403).json({ error: 'pro_required' });
    const reservation = await reserveScan({ uid: id.uid, identifier: id.identifier, day: ent.scan_day });
    if (reservation.unavailable) return res.status(503).json({ error: 'temporarily_unavailable' });
    if (!reservation.ok) return res.status(403).json({ error: 'scan_limit_reached', ...ent,
      scans_used: reservation.used ?? SCAN_LIMIT_DAILY, scans_remaining: 0 });
    return res.json({ ...ent, scans_used: reservation.used, scans_remaining: SCAN_LIMIT_DAILY - reservation.used });
  } catch (e) { return sendFailure(req, res, e); }
});

app.post('/analyze', requireAuth, rateLimit('/analyze'), upload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No image uploaded' });
    let correction;
    try {
      correction = parseScanCorrection(req.body?.item_name_correction, MAX_DISHES);
    } catch (_) {
      return res.status(400).json({ error: 'Invalid item correction' });
    }

    // Identity comes from the VERIFIED TOKEN (auth.js) â€” the name is not
    // taken from req.body, so one user can never spend another user's scans
    // (or dodge their own limit) by sending a different phone/email.
    const id = identityOf(req);
    const ent = await entitlementsFor(id);
    if (!ent.subscribed) return res.status(403).json({ error: 'pro_required' });
    if (ent.scans_used >= SCAN_LIMIT_DAILY) {
      return res.status(403).json({ error: 'scan_limit_reached', ...ent });
    }
    // Reserve from the same daily allowance used by barcode scans.
    let reservation = await reserveScan({ uid: id.uid, identifier: id.identifier, day: ent.scan_day });
    if (reservation.unavailable) return res.status(503).json({ error: 'temporarily_unavailable' });
    if (!reservation.ok) {
      return res.status(403).json({ error: 'scan_limit_reached', ...ent,
        scans_used: reservation.used ?? SCAN_LIMIT_DAILY, scans_remaining: 0 });
    }

    // From here on the scan is paid for. Any failure below must hand it
    // back, so a Gemini error never burns a user's allowance.
    //
    // AWAITED, deliberately: on a serverless host the function is frozen the
    // moment the response is sent, and an un-awaited refund is simply lost â€”
    // which is exactly the "paid for a photo that failed" bug the refund was
    // added to prevent. The write is a single transaction, so the wait is
    // milliseconds.
    const refundScan = async () => {
      if (!reservation) return;
      try {
        await releaseScan({ uid: id.uid, identifier: id.identifier, day: ent.scan_day });
      } catch (e) {
        console.error('Scan refund failed:', e.message);
      }
    };

    let json;
    try {
      let jpegBuffer;
      try {
        jpegBuffer = await prepareImage(req.file.buffer);
      } catch (_) {
        await refundScan();
        return res.status(400).json({ error: 'not_an_image' });
      }
      const base64 = jpegBuffer.toString('base64');

      const resp = await geminiGenerate(scanRequest(base64, correction), 'scan');

      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error?.message || `HTTP ${resp.status}`);

      json = parseScanResponse(data);
      verifyScanCorrection(json, correction);
    } catch (e) {
      // The analysis failed AFTER the scan was reserved â€” hand it back so a
      // Gemini/parse error never costs the user an allowance.
      await refundScan();
      throw e;
    }

    // The scan was already reserved up front, so there is nothing left to
    // increment here â€” these are just the numbers the reservation produced.
    // Pro/admin never reserved, so they still report the untouched count.
    let scansUsed = reservation ? reservation.used : ent.scans_used;
    let scansLimit = SCAN_LIMIT_DAILY;

    // A single dish is the common case; a model that returns a non-array (or
    // an array of junk) falls back to the flat top-level shape, which older
    // prompts produced.
    let dishes = Array.isArray(json.dishes)
      ? json.dishes.filter((d) => d && typeof d === 'object').slice(0, MAX_DISHES)
      : [];
    if (dishes.length === 0) {
      dishes = [{ ...json, name: json.meal_name || json.name }];
    }

    // Total edible weight of EVERYTHING visible â€” the app uses it as the
    // starting serving, so one egg opens at ~55 g instead of a fixed 100 g.
    // The model's total wins; without one, the per-dish weights are summed;
    // 100 g preserves the old behaviour when neither was sent. Clamped so a
    // wild AI number can't wreck the log.
    const normalizedDishes = dishes.map((d) => {
      const ingredients = normalizeIngredients(d.ingredients);
      return {
        name: cleanText(d.name, 'Unknown'),
        portion_description: cleanText(d.portion_description, '', 80),
        ...macrosFrom(d),
        suitable_for: cleanSuitableFor(d.suitable_for),
        // Per-dish weight and component list (see the prompt above). Both are
        // optional: an older prompt, or a photo where the components cannot be
        // told apart, sends nothing and the app falls back to the dish itself.
        // When the dish has no weight of its own but its components do, the
        // components' sum is the dish â€” a single "one egg" scan stays one egg.
        grams: dishGramsFrom(d, ingredients),
        ingredients,
      };
    });
    const totalGrams = totalGramsFrom(json, normalizedDishes) || 100;

    const normalized = {
      description: cleanText(json.description, '', 200),
      confidence: clampRange(json.confidence, 0, 1, 0.7),
      grams: totalGrams,
      dishes: normalizedDishes,
      scans_used: scansUsed,
      scans_limit: scansLimit,
      scans_remaining: scansLimit == null ? null : Math.max(0, scansLimit - scansUsed),
      subscribed: ent.subscribed,
      scan_day: ent.scan_day,
      reset_at: ent.reset_at
    };
    if (correction) normalized.correction_applied = true;

    // A low-confidence or "Unknown" result is not a real identification. The
    // app's low-confidence banner tells the user such a scan is NOT counted,
    // so honour that promise: hand the reservation back and report the
    // corrected numbers. Without this the server kept the scan while the app
    // showed it as free, so the user's remaining count drifted below the
    // server's and a later scan 403'd with no warning.
    //
    // The rule mirrors the app EXACTLY (confidence < 0.5, or an "Unknown"
    // dish) so the two sides never disagree. Pro/admin hold no reservation,
    // so this is a no-op for them. The /analyze rate limit still bounds how
    // much Gemini work a stream of unidentified images can trigger.
    let refunded = false;
    if (reservation) {
      const unidentified =
        normalized.confidence < 0.5 ||
        normalized.dishes.some((d) => String(d.name || '').toLowerCase() === 'unknown');
      // Refunds are budgeted per account per day (REFUND_CAP_PER_DAY): the
      // first few unidentified shots are free, after that they count, which
      // is what stops one account from feeding us non-food photos forever.
      const withinBudget = unidentified
        ? await takeRefundBudget({ uid: id.uid, day: ent.scan_day })
        : false;
      if (withinBudget) {
        await releaseScan({ uid: id.uid, identifier: id.identifier, day: ent.scan_day });
        const used = Math.max(0, reservation.used - 1);
        reservation = null;
        scansUsed = used;
        normalized.scans_used = used;
        normalized.scans_remaining = Math.max(0, SCAN_LIMIT_DAILY - used);
        refunded = true;
      }
    }

    // The leaderboard's meal evidence. Recorded for every account (Pro never
    // reserves, so its scans must be counted here or a paying user could earn
    // no meal points), and only for a scan that actually identified food.
    if (!refunded) await recordScan({ uid: id.uid, day: ent.scan_day });

    res.json(normalized);
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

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

app.post('/generate-diet-plan', requireAuth, rateLimit('/generate-diet-plan'), async (req, res) => {
  try {
    const { weight, height, age, gender, goal, activity, diet } = req.body || {};
    // Presence was the only check here, so a Pro client could post "abc" or a
    // 5 cm height and get a plan for BMI NaN â€” a paid Gemini call wasted on a
    // nonsensical answer. Bound the numbers before any arithmetic runs.
    const num = (v) => (typeof v === 'number' ? v : Number(v));
    const w = num(weight);
    const h = num(height);
    const a = num(age);
    const validBody =
      Number.isFinite(w) && w >= 20 && w <= 300 &&
      Number.isFinite(h) && h >= 80 && h <= 250 &&
      Number.isFinite(a) && a >= 13 && a <= 120;
    if (!validBody) {
      return res.status(400).json({
        error: 'invalid_body',
        message: 'Weight, height and age must be within a realistic range.',
      });
    }

    // The AI meal plan is a PRO feature, gated exactly like /chat: a plan is a
    // Gemini call we pay for, so a signed-in free user must not be able to
    // generate one. The app already shows free users the subscribe screen
    // instead of the plan builder, but the client is not the authority â€” this
    // is what makes that paywall real rather than cosmetic.
    //
    // Placed after the input check (matching /chat's order) so a malformed
    // request is still reported as malformed, and before any work is done.
    const ent = await entitlementsFor(identityOf(req));
    if (!ent.subscribed) {
      return res.status(403).json({
        error: 'pro_required',
        message: 'The AI meal plan is a Pro feature. Upgrade to build your plan.',
      });
    }

    if (!await reserveFeature(req, res, 'diet', DIET_DAILY_LIMIT)) return;

    const sex = gender === 'female' ? 'female' : 'male';
    const bmr = sex === 'male'
      ? 10 * w + 6.25 * h - 5 * a + 5
      : 10 * w + 6.25 * h - 5 * a - 161;
    const multipliers = { sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, veryActive: 1.9 };
    const activityKey = Object.prototype.hasOwnProperty.call(multipliers, activity) ? activity : 'sedentary';
    const tdee = bmr * multipliers[activityKey];
    const bmi = w / ((h / 100) * (h / 100));

    // The same 18.5 floor the app enforces with a dialog. The client is not the
    // authority: a crafted request could otherwise buy a deficit plan for an
    // underweight user.
    const goalKey = goal === 'gainMuscle' || goal === 'loseWeight' ? goal : 'maintain';
    // Compare the PRINTED BMI (one decimal), exactly like the app: 18.46 shows
    // as "18.5" and a plan built from the raw value would refuse a goal the
    // app itself allows.
    const shownBmi = Math.round(bmi * 10) / 10;
    const safeGoal = goalKey === 'loseWeight' && shownBmi < 18.5 ? 'maintain' : goalKey;

    // Mirrors lib/models/diet_profile.dart, because the app prints its OWN
    // targets next to this plan: the plan's meals have to add up to the numbers
    // on that screen. The old figures (2.0 g/kg on a loss goal, and a plain
    // TDEE âˆ’ 500 with no floor) disagreed with it on both counts â€” the header
    // said 1.8 g/kg and 1,200 kcal while the meals were built for a lower
    // protein target and, for a small sedentary user, a sub-1,200 deficit.
    const SAFE_MIN_KCAL = sex === 'female' ? 1200 : 1500;
    const proteinPerKg = safeGoal === 'gainMuscle' ? 2.2 : safeGoal === 'loseWeight' ? 1.8 : 1.6;
    const proteinTarget = Math.min(w * proteinPerKg, 180);

    const rawCalTarget =
      safeGoal === 'loseWeight' ? tdee - 500 : safeGoal === 'gainMuscle' ? tdee + 300 : tdee;
    const calTarget = safeGoal === 'loseWeight'
      ? Math.max(rawCalTarget, Math.round(bmr), SAFE_MIN_KCAL)
      : rawCalTarget;
    const fatTarget = calTarget * 0.25 / 9;
    // Protein + fat can overshoot a low calorie target; a negative carb figure
    // would go straight into the prompt and the app's numbers row.
    const carbTarget = Math.max(0, (calTarget - (proteinTarget * 4) - (fatTarget * 9)) / 4);

    // Diet preference: the app sends DietPreference.name. Absent/unknown
    // values fall back to vegetarian: offering
    // meat to someone who never opted in is the worse failure mode.
    const wantsVegan = diet === 'vegan';
    const wantsVeg = wantsVegan || !String(diet ?? 'vegetarian').toLowerCase().includes('non');
    const prompt = dietPlanPrompt({
      wantsVeg, wantsVegan, sex, a, w, h, bmi, safeGoal, activityKey, tdee, calTarget,
      proteinTarget, carbTarget, fatTarget,
    });

    const callGemini = async (p) => {
      const resp = await geminiGenerate({ contents: [{ parts: [{ text: p }] }] }, 'diet');
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error?.message || `HTTP ${resp.status}`);
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (!text) throw new Error('Empty response from AI');
      const cleaned = text.replace(/```json?/g, '').replace(/```/g, '').trim();
      return JSON.parse(cleaned.substring(cleaned.indexOf('{'), cleaned.lastIndexOf('}') + 1));
    };

    let plan = await callGemini(prompt);

    // An instruction alone is not a guarantee â€” verify the returned plan and
    // retry once with the offending items called out. If the retry still
    // violates the diet, fail loudly rather than serve meat to a vegetarian.
    const forbiddenFood = wantsVegan ? NON_VEGAN_RE : NON_VEG_RE;
    if (wantsVeg && forbiddenFood.test(dietCheckText(plan, wantsVegan))) {
      const offender = forbiddenFood.exec(dietCheckText(plan, wantsVegan))[0];
      const retry = await callGemini(
        `${prompt}\n\nYour previous plan was rejected: it contained forbidden items ` +
        `("${offender}"). Regenerate the same one-day plan but strictly ` +
        (wantsVegan
          ? 'vegan â€” no animal ingredients in any meal, snack or tip.'
          : 'vegetarian â€” no meat, fish, poultry, eggs or seafood in any meal, snack or tip.')
      );
      if (forbiddenFood.test(dietCheckText(retry, wantsVegan))) {
        // Deliberate, user-facing message â€” sent as SafeError so it survives
        // the sanitizing catch below (diet_plan.test.js pins this wording).
        throw new SafeError(`The AI could not produce a ${wantsVegan ? 'vegan' : 'vegetarian'} plan. Please try again.`);
      }
      plan = retry;
    }

    res.json({ bmi: bmi.toFixed(1), bmr: Math.round(bmr), tdee: Math.round(tdee), targetCalories: Math.round(calTarget), targetProtein: proteinTarget.toFixed(0), targetCarbs: carbTarget.toFixed(0), targetFats: fatTarget.toFixed(0), plan });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// The identifier an account has PROVED it owns, or null.
//
// `identifier` is the email/phone the legacy tables and userIndex are keyed by,
// and any signed-in token can carry any email string it likes â€” an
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

registerAdminDashboard(app, { requireAuth, identityOf, firestore, proUntilActive, sendFailure });

app.post('/register', requireAuth, async (req, res) => {
  try {
    // The name is user data the client may choose; the IDENTITY is not â€” it
    // comes from the verified token (auth.js), never from the request body.
    const { name } = req.body;
    // Bounded: the app caps a nickname at 15 characters, but this is a public
    // endpoint and the value is mirrored into userIndex for every future
    // restore, so an unbounded string (up to the 1 MB body limit) would be
    // stored and replayed onto every device.
    const safeName =
      typeof name === 'string' ? name.trim().slice(0, 40) : '';
    const id = identityOf(req);
    const identifier = id.identifier;
    const email = id.email;
    if (!identifier) return res.status(400).json({ error: 'Identity required' });
    if (email && safeName) {
      await dbq(
        'INSERT INTO users (phone, email, name) VALUES ($1, $2, $3) ON CONFLICT (phone) DO UPDATE SET email = $2, name = $3',
        [identifier, email, safeName]
      );
    } else {
      await dbq('INSERT INTO users (phone) VALUES ($1) ON CONFLICT (phone) DO NOTHING', [identifier]);
    }
    const user = await dbq('SELECT * FROM users WHERE phone = $1', [identifier]);
    const row = user.rows[0] || {};
    // Firestore mirror: user doc + identifier index (best-effort). NOTE: the
    // mirror never writes `subscribed` â€” registration must not touch an
    // existing user's paid state, and on the DB-less deployment the Postgres
    // row is empty so `row.subscribed` would be undefined (which the Admin
    // SDK rejects as an invalid field value).
    {
      const fUid = await firestore.resolveUid(identifier);
      if (fUid) {
        await firestore.set('users/' + fUid, {
          identifier: identifier,
          email: email || null,
          name: safeName,
        }, { merge: true });
        // Only an identifier the account has proved it owns may be indexed â€”
        // see trustedIdentifier().
        if (trustedIdentifier(id) === identifier) {
          await firestore.set('userIndex/' + identifier, { uid: fUid, name: safeName }, { merge: true });
        }
      }
    }
    res.json({ phone: row.phone || identifier, subscribed: row.subscribed || false });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// Returns the stored profile name for an identifier (phone or email) so the
// app can restore a previously-chosen nickname after a reinstall / on a new
// device â€” an existing user must never be re-asked for a nickname.
app.get('/user/profile', requireAuth, async (req, res) => {
  try {
    // Query params are ignored: the profile returned is always the caller's.
    const id = identityOf(req);
    const identifier = id.identifier;
    if (!identifier) return res.status(400).json({ error: 'Identity required' });
    // An unverified email must not read the index entry either: that document
    // may belong to the address's real owner.
    const indexable = trustedIdentifier(id) === identifier;
    // Firestore first (the DB-less deployment's source of truth): the
    // /register mirror writes userIndex/{identifier}.name so a nickname is
    // never lost after reinstall. Falls back to Postgres when absent.
    let name = null;
    try {
      const fUid = indexable ? await firestore.resolveUid(identifier) : null;
      if (fUid && firestore.isEnabled()) {
        const idx = await firestore.getDb().collection('userIndex').doc(identifier).get();
        if (idx.exists && typeof idx.data().name === 'string') {
          name = idx.data().name;
        }
      }
    } catch (_) {}
    if (name === null) {
      const user = await dbq('SELECT name FROM users WHERE phone = $1', [identifier]);
      name = (user.rows[0] || {}).name || null;
    }
    res.json({ name });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// Saves a renamed profile to the ACCOUNT.
//
// GET /user/profile above is what a fresh install calls to restore the name,
// and it reads `userIndex` â€” which only /register ever wrote. A rename never
// reached it, so uninstalling and signing in again fetched the registration
// name and visibly undid the rename. This writes every copy the restore path
// and the boards read, so the name follows the account, not the device.
app.post('/user/profile', requireAuth, rateLimit('/user/profile'), async (req, res) => {
  try {
    const raw = (req.body || {}).name;
    const safeName = typeof raw === 'string' ? raw.trim().slice(0, 40) : '';
    if (!safeName) return res.status(400).json({ error: 'name_required' });

    const id = identityOf(req);
    const identifier = id.identifier;
    if (!identifier) return res.status(400).json({ error: 'Identity required' });

    // Postgres is the non-Firestore deployment's store; best-effort here so a
    // DB-less host still saves the Firestore copies below.
    try {
      await dbq(
        'INSERT INTO users (phone, name) VALUES ($1, $2) ON CONFLICT (phone) DO UPDATE SET name = $2',
        [identifier, safeName]
      );
    } catch (e) {
      console.warn('name save (postgres) failed:', e && e.message);
    }

    const fUid = await firestore.resolveUid(identifier);
    if (fUid && firestore.isEnabled()) {
      // Same rule as /register: only an identifier the account proved it owns
      // may be written into the shared index.
      if (trustedIdentifier(id) === identifier) {
        await firestore.set(
          'userIndex/' + identifier,
          { uid: fUid, name: safeName },
          { merge: true }
        );
      }
      await firestore.set('users/' + fUid, { name: safeName }, { merge: true });
      // A member's leaderboard row carries its own copy of the name. Update it
      // in place, but never create meta for an account that never joined.
      const meta = await firestore.get(LEADERBOARD_META + '/' + fUid);
      if (meta) {
        await firestore.set(
          LEADERBOARD_META + '/' + fUid,
          { name: safeName, updatedAt: new Date() },
          { merge: true }
        );
      }
    }
    res.json({ name: safeName });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

function generateReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

// Referral code helper: Firestore-first (DB-less deployment), then Postgres,
// then generate â€” so the same code is always returned for the same user and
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

app.post('/referral/generate', requireAuth, async (req, res) => {
  try {
    // A referral code belongs to the caller â€” the body's phone is ignored.
    const identifier = identityOf(req).identifier;
    if (!identifier) return res.status(400).json({ error: 'Identity required' });
    res.json({ referral_code: await getOrCreateReferralCode(identifier) });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.get('/me/referral-code', requireAuth, async (req, res) => {
  try {
    const identifier = identityOf(req).identifier;
    if (!identifier) return res.status(400).json({ error: 'Identity required' });
    res.json({ referral_code: await getOrCreateReferralCode(identifier) });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// â”€â”€â”€ Referral reward â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// A referral buys BOTH accounts 30 days of Pro â€” which is what the app has
// always told the user ("both get Pro free for a month", ReferralService
// returns 'free_month'). The old version wrote `subscribed: true` with NO end
// date, so one code made two accounts Pro forever.
//
// It had two more holes:
//   - The "already used a code" guard read only Postgres. Production runs
//     Firestore-only, so that query always came back empty and the guard never
//     fired â€” a code could be applied again and again, and the referrer earned
//     permanent Pro each time.
//   - Self-referral was only blocked by comparing the referrer's PHONE, which
//     is NULL on the Firestore-only path, against a non-null identifier â€” so
//     the check could never succeed there.
//
// Now the Firestore transaction is the authority: it checks "already used"
// and grants the window in one atomic step, and self-referral is blocked by
// UID as well as by identifier.
const REFERRAL_PRO_DAYS = 30;

// Later of two Pro end dates â€” extending a Pro window must never shorten one
// the user already has (paid, an earlier referral, ...).
function laterOfProUntil(a, b) {
  const ta = Date.parse(a || '') || 0;
  const tb = Date.parse(b || '') || 0;
  return new Date(Math.max(ta, tb)).toISOString();
}

app.post('/referral/apply', requireAuth, rateLimit('/referral/apply'), async (req, res) => {
  try {
    const { code } = req.body;
    const id = identityOf(req);
    // The reward is applied to the signed-in account, never to a phone/email
    // the client claims.
    const phone = id.identifier;
    const upper = typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (!phone || !upper) return res.status(400).json({ error: 'Phone and code required' });

    let referrerPhone = null;
    let referrerUid = null;

    // The Firestore referrals index is the live path; Postgres is legacy.
    if (firestore.isEnabled()) {
      try {
        const refDoc = await firestore.getDb().collection('referrals').doc(upper).get();
        if (refDoc.exists) referrerUid = refDoc.data().uid || null;
      } catch (_) {}
    }
    if (!referrerUid) {
      const referrer = await dbq('SELECT phone FROM users WHERE referral_code = $1', [upper]);
      if (referrer.rows[0]?.phone) {
        referrerPhone = referrer.rows[0].phone;
        referrerUid = await firestore.resolveUid(referrerPhone);
      }
    }
    if (!referrerPhone && !referrerUid) return res.status(404).json({ error: 'Invalid referral code' });

    // Self-referral: blocked by UID (authoritative on Firestore) as well as by
    // identifier, so the Firestore-only path can no longer slip through.
    if ((referrerUid && id.uid && referrerUid === id.uid) ||
        (referrerPhone && referrerPhone === phone)) {
      return res.status(400).json({ error: 'Cannot use your own code' });
    }

    const proUntil = new Date(Date.now() + REFERRAL_PRO_DAYS * 24 * 60 * 60 * 1000).toISOString();

    // Legacy deployments: this check has to happen BEFORE the Firestore grant,
    // not after, or a Postgres-only user could be granted and then rejected.
    if (dbAvailable && phone) {
      const newUser = await dbq('SELECT referred_by FROM users WHERE phone = $1', [phone]);
      if (newUser.rows[0]?.referred_by) {
        return res.status(400).json({ error: 'Already used a referral code' });
      }
    }

    // Firestore is authoritative. ONE transaction does the check and the
    // grant, so the guard cannot be skipped when Postgres is absent, and two
    // concurrent submissions cannot both win. A transaction failure fails
    // closed: no reward is granted.
    if (firestore.isEnabled() && id.uid) {
      const db = firestore.getDb();
      let alreadyUsed = false;
      await db.runTransaction(async (tx) => {
        const myRef = db.collection('users').doc(id.uid);
        const myDoc = await tx.get(myRef);
        const mine = (myDoc.exists ? myDoc.data() : {}) || {};
        if (mine.referredBy || mine.referred_by) {
          alreadyUsed = true;
          return;
        }
        tx.set(myRef, {
          referredBy: upper,
          pro_until: laterOfProUntil(mine.pro_until, proUntil),
          pro_until_at: new Date(laterOfProUntil(mine.pro_until, proUntil)),
        }, { merge: true });

        // The referrer is rewarded only once the invitee has actually
        // redeemed, so a code cannot be farmed from a second account.
        if (referrerUid) {
          const theirRef = db.collection('users').doc(referrerUid);
          const theirDoc = await tx.get(theirRef);
          const theirs = (theirDoc.exists ? theirDoc.data() : {}) || {};
          const referrerProUntil = laterOfProUntil(theirs.pro_until, proUntil);
          tx.set(theirRef, {
            pro_until: referrerProUntil,
            pro_until_at: new Date(referrerProUntil),
          }, { merge: true });
        }
      });
      if (alreadyUsed) return res.status(400).json({ error: 'Already used a referral code' });
    }

    // Legacy Postgres mirror. It records the referral and the WINDOW â€” never a
    // permanent `subscribed = true`, which is the bug being fixed here.
    if (dbAvailable && phone) {
      await dbq('UPDATE users SET referred_by = $1 WHERE phone = $2', [upper, phone]);
      await dbq(
        'UPDATE users SET pro_until = GREATEST(COALESCE(pro_until, NOW()), $1::timestamptz) WHERE phone = $2',
        [proUntil, phone]
      );
      if (referrerPhone) {
        await dbq(
          'UPDATE users SET pro_until = GREATEST(COALESCE(pro_until, NOW()), $1::timestamptz) WHERE phone = $2',
          [proUntil, referrerPhone]
        );
      }
    }

    res.json({
      subscribed: true,
      referrer: referrerPhone || 'referred',
      pro_until: proUntil,
    });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.get('/meals/:phone', requireAuth, async (req, res) => {
  try {
    // Legacy route: the path identifier is ignored, so a valid token can only
    // ever read its OWN meals.
    const phone = identityOf(req).identifier;
    const result = await dbq('SELECT * FROM meals WHERE phone = $1 ORDER BY date DESC', [phone]);
    res.json(result.rows);
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// â”€â”€â”€ Meal backup â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// REMOVED: GET /meals/list/:phone and POST /meals/remove (audit).
// A comment here used to claim "the app's MealSyncService always used" them,
// which is false: MealSyncService writes and reads the `meals` COLLECTION IN
// CLOUD FIRESTORE directly (lib/services/meal_sync_service.dart), and there is
// not a single `meals/list` or `meals/remove` string anywhere in the app. They
// date from Phase 1 (f2ff4c5), before that migration. Dead routes are attack
// surface for nothing in return, so they are gone.
app.post('/meals/sync', requireAuth, rateLimit('/meals/sync'), async (req, res) => {
  try {
    const { meals, meal } = req.body;
    const caller = identityOf(req);
    const phone = caller.identifier;
    const replaceAll = Array.isArray(meals);
    // The app's single-meal sync posts { phone, meal }; the bulk path posts
    // { phone, meals: [...] }. Accept both so Firestore mirrors real traffic.
    const mealList = replaceAll ? meals : (meal ? [meal] : null);
    if (!phone || !mealList) return res.status(400).json({ error: 'Phone and meals required' });
    if (mealList.length > 400 || mealList.some((row) =>
      !row || typeof row !== 'object' || Array.isArray(row) ||
      !/^[A-Za-z0-9._:-]{1,120}$/.test(String(row.id || '')) ||
      !row.date || Number.isNaN(Date.parse(row.date)))) {
      return res.status(400).json({ error: 'Invalid meals' });
    }
    if (dbAvailable) {
      const client = await pool.connect();
      try {
        // ONE transaction: the old code deleted every meal and then inserted
        // them one by one on autocommit, so a failure midway (a bad date, a
        // dropped connection) left the user's history truncated with no way
        // back. Either the whole sync lands or nothing changes.
        await client.query('BEGIN');
        // A legacy client can post one edited meal. Replacing the entire
        // history in that case silently erased every other meal in Postgres
        // and its Firestore mirror.
        if (replaceAll) await client.query('DELETE FROM meals WHERE phone = $1', [phone]);
        for (const row of mealList) {
          if (!row || typeof row !== 'object') continue;
          await client.query(
            `INSERT INTO meals (id, phone, date, name, category, calories, protein, carbs, fats, fiber, serving)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (id) DO UPDATE SET
               date = EXCLUDED.date, name = EXCLUDED.name, category = EXCLUDED.category,
               calories = EXCLUDED.calories, protein = EXCLUDED.protein,
               carbs = EXCLUDED.carbs, fats = EXCLUDED.fats, fiber = EXCLUDED.fiber,
               serving = EXCLUDED.serving
             WHERE meals.phone = EXCLUDED.phone`,
            [row.id, phone, row.date, row.name, row.category, row.calories, row.protein, row.carbs, row.fats, row.fiber, row.serving]
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw e;
      } finally {
        client.release();
      }
    }

    // Mirror legacy meal writes to Firestore, where the current app reads them.
    // Return a retryable error if the mirror fails.
    let mirrorOk = false;
    {
      const fUid = caller.uid || await firestore.resolveUid(phone);
      if (fUid) {
        try {
          const db = firestore.getDb();
          const col = db.collection('meals');
          if (replaceAll) {
            const snap = await col.where('uid', '==', fUid).get();
            // Firestore permits at most 500 writes per commit. Long histories
            // used to leave Postgres updated while the mirror failed outright.
            for (let i = 0; i < snap.docs.length; i += 400) {
              const batch = db.batch();
              snap.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
              await batch.commit();
            }
          }
          for (let i = 0; i < mealList.length; i += 400) {
            const batch = db.batch();
            for (const m of mealList.slice(i, i + 400)) {
              // The doc id is namespaced by uid. Admin SDK writes bypass rules.
              batch.set(col.doc(fUid + ':' + m.id), {
                uid: fUid,
                mealId: m.id,
                date: new Date(m.date),
                name: m.name || '',
                category: m.category || '',
                calories: m.calories || 0,
                protein: m.protein || 0,
                carbs: m.carbs || 0,
                fats: m.fats || 0,
                fiber: m.fiber || 0,
                serving: m.serving || '',
                createdAt: new Date(),
              });
            }
            await batch.commit();
          }
          mirrorOk = true;
        } catch (e) {
          console.error('Firestore meals mirror failed:', e.message);
        }
      }
    }
    if (firestore.isEnabled() && !mirrorOk) {
      return res.status(503).json({ error: 'meal_sync_pending' });
    }
    res.json({ synced: true });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// â”€â”€â”€ Meal photo cloud backup (Pro, opt-in) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The app (lib/services/meal_photo_sync.dart) uploads, restores and deletes a
// meal's photo through THESE routes. They were missing from this backend, so
// the whole feature silently did nothing: every upload answered 404 and the app
// treats a failed upload as best-effort, so nobody was told the backup was
// never happening. Photos live in `mealPhotos/{uid}:{mealId}` â€” a Firestore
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

app.post(
  '/meals/:mealId/photo',
  requireAuth,
  rateLimit('/meals/photo'),
  upload.single('image'),
  async (req, res) => {
    try {
      const id = identityOf(req);
      const mealId = String(req.params.mealId || '');
      if (!id.uid) return res.status(400).json({ error: 'identity_required' });
      if (!MEAL_ID_RE.test(mealId)) {
        return res.status(400).json({ error: 'bad_meal_id' });
      }
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'photo_backup_unavailable' });
      }
      if (!req.file || !req.file.buffer || !req.file.buffer.length) {
        return res.status(400).json({ error: 'No image uploaded' });
      }
      // Pro gate: the Settings toggle is cosmetic on its own, so the server
      // decides. A lapsed Pro account keeps the copies it already has and can
      // still delete them â€” it just cannot store new ones.
      const ent = await entitlementsFor(id);
      if (!ent.subscribed) return res.status(403).json({ error: 'pro_required' });
      if (!(await ownedMeal(id.uid, mealId))) {
        return res.status(404).json({ error: 'meal_not_found' });
      }
      // Re-encode instead of storing what arrived: a camera original would not
      // fit in a Firestore document, and EXIF (GPS included) has no business in
      // a backup.
      let jpeg;
      try {
        jpeg = await sharp(req.file.buffer, { limitInputPixels: 24_000_000 })
          .rotate()
          .resize({
            width: 1280,
            height: 1280,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .jpeg({ quality: 72, mozjpeg: true })
          .toBuffer();
      } catch (_) {
        return res.status(400).json({ error: 'not_an_image' });
      }
      if (jpeg.length > PHOTO_DOC_MAX_BYTES) {
        return res.status(413).json({ error: 'image_too_large' });
      }
      const saved = await firestore.set('mealPhotos/' + photoDocId(id.uid, mealId), {
        uid: id.uid,
        mealId: mealId,
        contentType: 'image/jpeg',
        bytes: jpeg.length,
        data: jpeg.toString('base64'),
        updatedAt: new Date(),
      });
      if (!saved) return res.status(503).json({ error: 'photo_not_saved' });
      res.json({ ok: true, bytes: jpeg.length });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  }
);

app.get('/meals/:mealId/photo', requireAuth, async (req, res) => {
  try {
    const id = identityOf(req);
    const mealId = String(req.params.mealId || '');
    if (!id.uid) return res.status(400).json({ error: 'identity_required' });
    if (!MEAL_ID_RE.test(mealId)) {
      return res.status(400).json({ error: 'bad_meal_id' });
    }
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'photo_backup_unavailable' });
    }
    const doc = await firestore
      .getDb()
      .collection('mealPhotos')
      .doc(photoDocId(id.uid, mealId))
      .get();
    const data = doc.exists ? doc.data() || {} : null;
    // Someone else's photo answers 404, same as a missing one: the owner check
    // must not tell a stranger which meal ids have backups.
    if (!data || data.uid !== id.uid || typeof data.data !== 'string') {
      return res.status(404).json({ error: 'not_found' });
    }
    res.json({
      data: data.data,
      contentType: data.contentType || 'image/jpeg',
      bytes: typeof data.bytes === 'number' ? data.bytes : null,
    });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.delete('/meals/:mealId/photo', requireAuth, async (req, res) => {
  try {
    const id = identityOf(req);
    const mealId = String(req.params.mealId || '');
    if (!id.uid) return res.status(400).json({ error: 'identity_required' });
    if (!MEAL_ID_RE.test(mealId)) {
      return res.status(400).json({ error: 'bad_meal_id' });
    }
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'photo_backup_unavailable' });
    }
    // Deleting rides on ownership only, never on the Pro flag: a lapsed
    // account must still be able to remove the backups it already has.
    const ref = firestore
      .getDb()
      .collection('mealPhotos')
      .doc(photoDocId(id.uid, mealId));
    const doc = await ref.get();
    if (doc.exists && (doc.data() || {}).uid === id.uid) {
      try {
        await ref.delete();
      } catch (e) {
        console.error('mealPhotos delete failed:', e && e.message ? e.message : e);
        return res.status(503).json({ error: 'photo_not_deleted' });
      }
    }
    res.json({ ok: true });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// â”€â”€â”€ Leaderboard: server-scored weekly boards â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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
// them. Steps and weigh-ins exist only on the phone, so they are asserted â€” and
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
// meal the account had ever logged on every sync â€” a cost that grew with the
// history it could never score â€” so a long-time user paid for their whole log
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
// which costs the most exactly where the feature matters â€” a big district, on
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
// sync â€” the board cleanup below adds one delete per board the account left.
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
// read changed nothing a caller could not already claim â€” and no client build
// writes that collection any more (weight history lives in WeightStore), which
// meant the read was two requests for a document that never existed. Only the
// flag is left, bounded to 5 points a day by the scoring table.
// Steps are the one activity the server has to REMEMBER on its own: the phone's
// own step sensor counts them, and no other stored document knows them. Keeping
// the day totals here is what makes yesterday's movement points survive a
// reinstall, a new phone, or a day the app was never opened â€” the board is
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

// â”€â”€ Account-scoped step history â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Steps used to reach the server only through /leaderboard/sync, which rejects
// an account that has not joined a board (`area_required`). So a non-member's
// walking lived on one phone only and a reinstall destroyed it. These two
// routes store the per-day totals against the verified account instead, which
// is what makes "delete and reinstall, sign in, steps are back" true â€” with or
// without Health Connect and with or without a leaderboard entry.
app.post('/steps/sync', requireAuth, rateLimit('/steps/sync'), async (req, res) => {
  try {
    const uid = identityOf(req).uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'steps_unavailable' });
    }
    const db = firestore.getDb();
    const incoming = normalizeDayMap((req.body || {}).days);
    const stored = await readStepDays(db, uid);
    const merged = { ...stored };
    const today = lb.todayKey();
    let changed = false;
    for (const [day, steps] of Object.entries(incoming)) {
      // A future day cannot have been walked yet: a phone whose clock is ahead
      // would otherwise pre-load the rest of the week.
      if (day > today) continue;
      // A day that is more than a day old is final. Without this a modified
      // app could keep topping up every past day of the week it liked.
      if (lb.stepDayFrozen(day, today)) continue;
      // Every day has a plausible maximum. Today's grows with the elapsed
      // hours (`stepCeiling`); a past day is capped at a full day's walking.
      // This is the only path that writes step history without a board, so it
      // needs the same ceiling the scoring pass applies.
      const ceiling =
        day === today ? lb.stepCeiling() : lb.MAX_PAST_DAY_STEPS;
      const claim = Math.min(steps, ceiling);
      // A day only grows. A device that has been offline for a week must not
      // overwrite a fuller history another device already uploaded.
      if (claim > (merged[day] || 0)) {
        merged[day] = claim;
        changed = true;
      }
    }
    if (changed) await writeStepDays(db, uid, merged);
    res.json({ ok: true, stepDays: merged });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.get('/steps/me', requireAuth, async (req, res) => {
  try {
    const uid = identityOf(req).uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'steps_unavailable' });
    }
    const stepDays = await readStepDays(firestore.getDb(), uid);
    res.json({ stepDays });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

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

// â”€â”€â”€ Week scoring, shared by the public board and friends leagues â”€â”€â”€â”€â”€â”€â”€â”€
// The facts and the table must be the same on both boards: a private league
// is a smaller audience, never an easier set of rules. Extracted verbatim
// from /leaderboard/sync so there is exactly one scoring path.
async function scoreWeekFacts(db, uid, body, week, today, stepCap = null) {
  // â”€â”€ Per-day client facts â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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

  // â”€â”€ Server-side truth â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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
    // 5,000 steps), and MAX_SCORED_DAY_STEPS for everyone â€” 30,000 steps is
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

app.post(
  '/leaderboard/sync',
  requireAuth,
  rateLimit('/leaderboard/sync'),
  async (req, res) => {
    try {
      const id = identityOf(req);
      const uid = id.uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'leaderboard_unavailable' });
      }
      const db = firestore.getDb();
      const body = req.body && typeof req.body === 'object' ? req.body : {};

      // Field names as seen in the shipped 1.5.22 build, with the obvious
      // aliases tolerated so an app build that nests them still syncs.
      const area = body.location || body.area || body.profile || {};
      const state = lb.stateKey(
        body.stateKey || body.state || area.stateKey || area.state
      );
      const district = lb.slug(
        body.districtKey || body.district || area.districtKey || area.district || ''
      );
      if (!state || !district) {
        return res.status(400).json({ error: 'area_required' });
      }

      const week = lb.isoWeek();
      const today = lb.todayKey();
      const moderationDoc = await db.collection('leaderboardModeration').doc(uid).get();
      const moderation = moderationDoc.exists ? moderationDoc.data() : null;
      if (moderation?.suspended === true) {
        return res.status(403).json({ error: 'leaderboard_suspended' });
      }

      // â”€â”€ Where this account competes, with the 3-moves-a-week limit â”€â”€â”€â”€â”€â”€
      let meta = null;
      try {
        const doc = await db.collection(LEADERBOARD_META).doc(uid).get();
        meta = (doc.exists ? doc.data() : null) || null;
      } catch (_) {}
      let moves = Number(meta && meta.week === week.week ? meta.moves : 0) || 0;
      let finalState = state;
      let finalDistrict = district;
      let locationLocked = false;
      const sameArea =
        !!meta && meta.stateKey === state && meta.districtKey === district;
      if (
        meta &&
        meta.week === week.week &&
        !sameArea &&
        moves >= MAX_MOVES_PER_WEEK
      ) {
        // Out of moves: keep them on the board they already compete in.
        finalState = lb.stateKey(meta.stateKey) || state;
        finalDistrict = lb.slug(meta.districtKey || '') || district;
        locationLocked = true;
      } else if (!sameArea) {
        moves = Math.min(moves + 1, MAX_MOVES_PER_WEEK);
      }

      const scopes = lb.boardsFor(finalState, finalDistrict);

      // Movement is the one bucket no stored document proves, so the free
      // tier's step ceiling is enforced server-side too: a modified client
      // must not be able to buy the whole 100 movement points.
      const pro = await isProAccount(id);
      const { dayPoints, weekPoints: scoredWeekPoints, stepLog } = await scoreWeekFacts(
        db,
        uid,
        body,
        week,
        today,
        pro ? null : FREE_STEP_CAP
      );
      const weekPoints = moderation?.resetWeek === week.week ? 0 : scoredWeekPoints;

      // â”€â”€ Display name, unique on the board it lands on â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const claimedName =
        typeof body.name === 'string' && body.name.trim()
          ? body.name
          : typeof body.displayName === 'string' && body.displayName.trim()
            ? body.displayName
            : (meta && meta.name) || '';
      const name = await claimName(db, week.week, scopes[2], uid, claimedName);
      // The picture rides with the row: the boards are read straight from
      // these documents by every other phone, so the avatar has to be in them.
      const avatar = lb.publicAvatar(body.avatar);

      // Persist the merged step history BEFORE the board write: a board that
      // survives without its steps would score zero tomorrow.
      await writeStepDays(db, uid, stepLog);

      // â”€â”€ Write the three boards â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      // Queued as plain operations, committed in chunks (see commitOps): a
      // commit is capped at 500 operations, and the cleanup below used to queue
      // a delete for EVERY scope in the week. That collection grows with each
      // district that scores (India has 700+), so one week could exceed the cap
      // and fail the whole sync for everyone â€” stalling the feature.
      const ops = [];
      // Marker documents: a scope (or week) that only holds subcollections is
      // invisible to `.get()`, and both the stale-board cleanup below and the
      // cleanup cron enumerate these collections.
      const weekRef = db.collection('leaderboard').doc(week.week);
      ops.push({
        ref: weekRef,
        data: { week: week.week, startDate: week.dates[0], updatedAt: new Date() },
      });
      for (const scope of scopes) {
        ops.push({
          ref: weekRef.collection('scopes').doc(scope),
          data: { scope, week: week.week, updatedAt: new Date() },
        });
        ops.push({
          ref: db
            .collection('leaderboard')
            .doc(week.week)
            .collection('scopes')
            .doc(scope)
            .collection('entries')
            .doc(uid),
          data: {
            uid,
            name,
            // The comparison key for name uniqueness: one equality query can
            // then answer "is this name taken?" without reading the board.
            nameKey: lb.nameKey(name),
            avatar,
            points: weekPoints,
            week: week.week,
            scope,
            stateKey: finalState,
            districtKey: finalDistrict,
            updatedAt: new Date(),
          },
        });
      }
      // Leaving a district must not leave a row behind on the old board. Only
      // the boards this account was actually on can hold such a row, and the
      // meta document remembers that area â€” so the cleanup is the account's own
      // three boards, never every scope in the week.
      const previousState = meta ? lb.stateKey(meta.stateKey) : null;
      const previousDistrict = meta ? lb.slug(meta.districtKey || '') : '';
      if (previousState && previousDistrict) {
        for (const scope of lb.boardsFor(previousState, previousDistrict)) {
          if (scopes.includes(scope)) continue;
          ops.push({
            ref: db
              .collection('leaderboard')
              .doc(week.week)
              .collection('scopes')
              .doc(scope)
              .collection('entries')
              .doc(uid),
            del: true,
          });
        }
      }
      await commitOps(db, ops);

      const metaSet = await firestore.set(LEADERBOARD_META + '/' + uid, {
        week: week.week,
        stateKey: finalState,
        districtKey: finalDistrict,
        moves,
        name,
        avatar,
        joined: true,
        updatedAt: new Date(),
      });
      if (!metaSet) {
        console.error('[leaderboard/sync] meta write failed for', uid);
      }

      res.json({
        ok: true,
        status: 'ok',
        week: week.week,
        weekId: week.week,
        scopes,
        points: weekPoints,
        todayPoints: dayPoints
          .filter((d) => d.dateKey === today)
          .reduce((sum, d) => sum + d.points, 0),
        dayPoints,
        stepDays: stepLog,
        name,
        stateKey: finalState,
        districtKey: finalDistrict,
        locationLocked,
      });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  }
);

// â”€â”€â”€ Restore this account's leaderboard state â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Join state, area and step history used to live ONLY in the phone's
// SharedPreferences, so uninstalling the app (or signing in on a new phone)
// lost all three: the page asked a joined user to join again, and yesterday's
// movement points vanished because the step totals that produced them were
// gone. This route is the restore path for a fresh install.
app.get('/leaderboard/me', requireAuth, async (req, res) => {
  try {
    const id = identityOf(req);
    const uid = id.uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'leaderboard_unavailable' });
    }
    const db = firestore.getDb();
    const week = lb.isoWeek();
    const today = lb.todayKey();

    const meta = await firestore.get(LEADERBOARD_META + '/' + uid);
    const name = meta && typeof meta.name === 'string' ? meta.name : '';
    const state = meta ? lb.stateKey(meta.stateKey) : null;
    const district = meta ? lb.slug(meta.districtKey || '') : '';

    let joined = !!(meta && meta.joined === true);
    // Meta documents written by the OLD sync had no `joined` field, and that
    // sync only ever wrote one for an account that had joined. Absence of the
    // flag is therefore a join, not a leave (a leave deleted the document).
    if (meta && typeof meta.joined === 'undefined' && state && district) {
      joined = true;
    }
    if (!joined && state && district) {
      // Legacy rows (written before `joined` existed) still count as joined
      // while this week's entry is on the account's country board.
      try {
        const entry = await db
          .collection('leaderboard')
          .doc(week.week)
          .collection('scopes')
          .doc(lb.boardsFor(state, district)[0])
          .collection('entries')
          .doc(uid)
          .get();
        joined = entry.exists;
      } catch (_) {}
    }

    res.json({
      ok: true,
      joined,
      name,
      stateKey: state,
      districtKey: district,
      week: week.week,
      weekId: week.week,
      today,
      stepDays: await readStepDays(db, uid),
    });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.post('/leaderboard/leave', requireAuth, async (req, res) => {
  try {
    const id = identityOf(req);
    const uid = id.uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'leaderboard_unavailable' });
    }
    const db = firestore.getDb();
    const week = lb.isoWeek().week;
    const meta = await firestore.get(LEADERBOARD_META + '/' + uid);
    const state = meta ? lb.stateKey(meta.stateKey) : null;
    const district = meta ? lb.slug(meta.districtKey || '') : '';

    // One batched delete, aimed at the boards this account could be on.
    //
    // This used to read EVERY scope in the week and then make one request per
    // row, and it only ever cleaned the CURRENT week â€” last week's row (name
    // and points included) stood until the 28-day cron. Now the account's own
    // area tells us the three boards, the weeks still inside retention are
    // covered, and the whole thing is one commit (chunked, see commitOps).
    const weeks = [week];
    for (let i = 1; i < 4; i++) {
      weeks.push(lb.isoWeek(Date.now() - i * 7 * 86400000).week);
    }
    const ops = [];
    if (state && district) {
      for (const w of weeks) {
        for (const scope of lb.boardsFor(state, district)) {
          ops.push({
            ref: db
              .collection('leaderboard')
              .doc(w)
              .collection('scopes')
              .doc(scope)
              .collection('entries')
              .doc(uid),
            del: true,
          });
        }
      }
    } else {
      // Legacy meta without an area: the scope list is the only way to find the
      // rows, and only the current week is enumerable cheaply.
      try {
        const scopesSnap = await db
          .collection('leaderboard')
          .doc(week)
          .collection('scopes')
          .get();
        for (const doc of scopesSnap.docs) {
          ops.push({ ref: doc.ref.collection('entries').doc(uid), del: true });
        }
      } catch (e) {
        console.error(
          '[leaderboard/leave] board read failed:',
          e && e.message ? e.message : e
        );
        return res.status(503).json({ error: 'leaderboard_unavailable' });
      }
    }
    try {
      await commitOps(db, ops);
    } catch (e) {
      console.error(
        '[leaderboard/leave] board delete failed:',
        e && e.message ? e.message : e
      );
      return res.status(503).json({ error: 'leaderboard_unavailable' });
    }
    // Keep the meta document, marked as left. Deleting it (what this used to
    // do) threw away the only server-side memory of the join, so a reinstall
    // could not tell "never joined" from "joined and left" and asked the user
    // to join again with an account that was already on the board.
    await firestore.set(LEADERBOARD_META + '/' + uid, {
      ...(meta || {}),
      joined: false,
      week,
      updatedAt: new Date(),
    });
    res.json({ ok: true, joined: false });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// â”€â”€â”€ Private friends leagues (Pro) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// A small, invite-only weekly board for people who already know each other.
// The score is NOT a separate number: the same `scoreWeekFacts()` pass that
// ranks the public board writes these rows, so a private league can never pay
// more (or less) than the public one â€” a "friends" board is a smaller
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

// Days of Pro granted to a free account that joins through an invite, or 0.
//
// An invite is the highest-intent moment a free account will ever have, and
// the old answer was a paywall. Off unless INVITE_TRIAL_DAYS is set: this is a
// pricing decision, so the code ships inert and the owner turns it on.
const INVITE_TRIAL_DAYS = Math.max(0, Number(process.env.INVITE_TRIAL_DAYS) || 0);

async function grantInviteTrial(uid) {
  if (!(INVITE_TRIAL_DAYS > 0) || !uid || !firestore.isEnabled()) return 0;
  try {
    const ref = firestore.getDb().collection('users').doc(uid);
    const doc = await ref.get();
    const d = (doc.exists ? doc.data() : {}) || {};
    // One window per ACCOUNT, so reinstalling does not farm trials.
    if (d.invite_trial_used === true) return 0;
    const until = new Date(Date.now() + INVITE_TRIAL_DAYS * 86400000);
    await ref.set(
      { pro_until: until, invite_trial_used: true },
      { merge: true }
    );
    return INVITE_TRIAL_DAYS;
  } catch (e) {
    console.error('[friends] invite trial failed:', e && e.message);
    return 0;
  }
}

// Members who arrived through an invite, newest first â€” what the inviter sees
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
  try {
    const db = firestore.getDb();
    const ref = db.collection(FRIEND_LEAGUE).doc(leagueId);
    if (typeof db.recursiveDelete === 'function') {
      await db.recursiveDelete(ref);
    } else {
      await ref.delete();
    }
  } catch (e) {
    console.error('[friends] league delete failed:', e && e.message);
  }
  if (code) await firestore.del(FRIEND_CODES + '/' + code);
}

// â”€â”€â”€ Friends-league invite links â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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
// The fingerprints are the app-signing certificate SHA-256s (Play Console â†’
// App integrity â†’ App signing key certificate), a comma-separated list so the
// upload key and Play's signing key can both be trusted during a rollout. The
// variable is configuration, not code: the certificate is public, so no
// secret material lives here.
// The certificate that signs the APKs published with each release. Its digest is
// public â€” it ships inside every APK â€” so it belongs in the repo rather than in
// configuration nobody remembers to set. This file used to answer `[]` whenever
// ASSETLINKS_SHA256 was unset, which is a valid App Links response that verifies
// NOTHING: Android therefore sent every /join link to the browser, and the
// browser (identifying as Android) was redirected to the Play Store.
//
// Play-installed builds are signed by Google's app-signing key instead, so that
// digest still has to be added through ASSETLINKS_SHA256 (Play Console â†’ App
// integrity â†’ App signing key certificate). Both keys are trusted at once, which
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

// The page an invitee sees when the link is opened anywhere but Android: the
// store link is useless on an iPhone or a laptop, so show the code itself and
// let them type it into the app (or send it to an Android phone).
function joinLandingPage(code, nonce) {
  const codeLine = code
    ? `<p class="code" id="code">${code}</p>
       <button id="copy-code">Copy code</button>`
    : `<p class="muted">This invite link is incomplete. Ask your friend to share it again.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Join a MacroSnap league</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#0B0B0F;color:#fff;font-family:-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:380px;padding:32px 24px;text-align:center}
h1{font-size:20px;margin:0 0 8px}
p{font-size:14px;line-height:1.5;color:#B9B4C7;margin:0 0 18px}
.code{font-size:34px;letter-spacing:8px;font-weight:800;color:#FF6B2B;margin:18px 0}
button{background:#FF6B2B;color:#0B0B0F;border:0;border-radius:12px;padding:12px 22px;
font-size:15px;font-weight:700}
a{display:block;margin-top:22px;color:#B9B4C7;font-size:13px}
</style></head><body><main>
<h1>You have a MacroSnap league invite</h1>
${codeLine}
<p>Open MacroSnap and enter this code under Friends league to join.</p>
<a href="${PLAY_STORE_URL}">Get MacroSnap for Android</a>
<script nonce="${nonce}">
var copy = document.getElementById('copy-code');
if (copy) copy.addEventListener('click', function() {
  var code = document.getElementById('code');
  if (code && navigator.clipboard) navigator.clipboard.writeText(code.textContent).then(function() {
    copy.textContent = 'Copied';
  });
});
</script>
</main></body></html>`;
}

// Android visitors need the app, not the store. This page asks Android to start
// MacroSnap through an `intent://` URL that names the package, which starts the
// app WITHOUT Digital Asset Links verification â€” the case that matters while a
// build is signed by a key assetlinks.json does not list. With no app installed
// Chrome follows `browser_fallback_url` to the store, still carrying the invite
// as the install referrer, so nothing is lost.
//
// This used to be a bare 302 to the Play Store, which is what made a tapped
// invite "open in the browser, then jump to Play" even for someone who already
// had the app installed.
function androidJoinPage(code, storeUrl, nonce) {
  const intentUrl =
    `intent://join/${code}#Intent;scheme=macrosnap;` +
    `package=com.macrosnap.macro_snap;` +
    `S.browser_fallback_url=${encodeURIComponent(storeUrl)};end`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Join a MacroSnap league</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#0B0B0F;color:#fff;font-family:-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:380px;padding:32px 24px;text-align:center}
h1{font-size:20px;margin:0 0 8px}
p{font-size:14px;line-height:1.5;color:#B9B4C7;margin:0 0 18px}
.code{font-size:34px;letter-spacing:8px;font-weight:800;color:#FF6B2B;margin:18px 0}
.btn{display:block;box-sizing:border-box;background:#FF6B2B;color:#0B0B0F;border:0;
border-radius:12px;padding:14px 22px;font-size:15px;font-weight:700;text-align:center;
text-decoration:none}
.btn.alt{background:transparent;color:#B9B4C7;border:1px solid #2A2A2A;margin-top:10px}
</style></head><body><main>
<h1>You have a MacroSnap league invite</h1>
<p class="code">${code}</p>
<p id="hint">Opening MacroSnapâ€¦</p>
<a class="btn" href="${intentUrl}">Open MacroSnap</a>
<a class="btn alt" href="${storeUrl}">Get it on Google Play</a>
<script nonce="${nonce}">
// One automatic attempt, then the buttons stay for anyone Chrome would not
// launch into the app (a blocked intent, or no app installed).
setTimeout(function(){ window.location.href = '${intentUrl}'; }, 60);
setTimeout(function(){
  var hint = document.getElementById('hint');
  if (hint) hint.textContent = 'Tap to open MacroSnap, or install it below.';
}, 1500);
</script>
</main></body></html>`;
}

app.get('/join/:code', (req, res) => {
  const raw = String(req.params.code || '').trim();
  const code = /^[A-Za-z0-9]{6}$/.test(raw) ? raw.toUpperCase() : null;
  const nonce = crypto.randomBytes(16).toString('base64');
  res.set('Cache-Control', 'no-store');
  res.set('Content-Security-Policy',
    `default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; ` +
    `style-src 'unsafe-inline'; script-src 'nonce-${nonce}'`);
  // A link without a usable code cannot open anything: show the page that
  // explains that, on every platform.
  if (!code) {
    res.type('html').send(joinLandingPage(null, nonce));
    return;
  }
  // The store link carries the invite as the install referrer, so an install
  // from here still joins the league on first launch.
  const storeUrl = `${PLAY_STORE_URL}&referrer=${encodeURIComponent(`join_code=${code}`)}`;
  const isAndroid = /android/i.test(String(req.headers['user-agent'] || ''));
  res.type('html').send(
    isAndroid ? androidJoinPage(code, storeUrl, nonce) : joinLandingPage(code, nonce)
  );
});

// Invite-funnel counters. One document per event, so the owner can count
// installsâ†’opensâ†’joins with a Firestore query instead of guessing whether the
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

app.post('/join/event', rateLimit('/join/event'), async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const event = typeof body.event === 'string' ? body.event : '';
    // Validate before anything else, so the contract holds even where
    // Firestore is not configured.
    if (!INVITE_EVENTS.has(event)) {
      return res.status(400).json({ error: 'invalid_event' });
    }
    if (!firestore.isEnabled()) return res.json({ ok: true, skipped: true });
    const code = normalizeFriendCode(body.code) || '';
    const id = crypto.randomBytes(8).toString('hex');
    await firestore.set('inviteEvents/' + id, {
      event,
      code,
      at: new Date(),
    });
    return res.json({ ok: true });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.post('/friends/league', requireAuth, rateLimit('/friends/league'), async (req, res) => {
  try {
    const id = identityOf(req);
    const uid = id.uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'friends_unavailable' });
    }
    if (!(await isProAccount(id))) {
      return res.status(403).json({ error: 'pro_required' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const ids = await friendIndexIds(uid);
    if (ids.length >= FRIEND_MAX_LEAGUES) {
      return res.status(409).json({
        error: 'too_many_leagues',
        limit: FRIEND_MAX_LEAGUES,
      });
    }

    // A code must be unique FOREVER: friendCodes is the lookup, so a collision
    // would deliver an invite to a stranger's league.
    let code = null;
    for (let attempt = 0; attempt < 6 && !code; attempt++) {
      const candidate = friendCode();
      const taken = await firestore.get(FRIEND_CODES + '/' + candidate);
      if (!taken) code = candidate;
    }
    if (!code) return res.status(503).json({ error: 'code_unavailable' });

    const week = lb.isoWeek().week;
    const leagueId = crypto.randomBytes(9).toString('hex');
    const league = {
      name: cleanLeagueName(body.name),
      code,
      ownerUid: uid,
      createdAt: new Date(),
      week,
      memberCount: 1,
    };
    const displayName = lb.publicName(
      typeof body.displayName === 'string' ? body.displayName : ''
    );
    const ownerAvatar = lb.publicAvatar(body.avatar);

    await firestore.set(FRIEND_LEAGUE + '/' + leagueId, league);
    await firestore.set(FRIEND_CODES + '/' + code, {
      leagueId,
      createdAt: new Date(),
    });
    await firestore.set(FRIEND_LEAGUE + '/' + leagueId + '/members/' + uid, {
      uid,
      name: displayName,
      avatar: ownerAvatar,
      joinedAt: new Date(),
    });
    // A zero row now, so the owner sees themselves on the board before the
    // first score sync rather than an "empty" league.
    await firestore.set(
      FRIEND_LEAGUE + '/' + leagueId + '/weeks/' + week + '/entries/' + uid,
      {
        uid,
        name: displayName,
        avatar: ownerAvatar,
        points: 0,
        week,
        updatedAt: new Date(),
      }
    );
    await saveFriendIndexIds(uid, [...ids, leagueId]);

    res.json({
      ok: true,
      league: await friendLeagueView(leagueId, league, week, uid),
    });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// What a code points at, without joining. Lets the app say "that invite
// expired" or "that league is full" before it opens a league screen or sends
// a free account into the paywall, instead of failing after the fact.
app.get('/friends/invite/:code', requireAuth, async (req, res) => {
  try {
    const uid = identityOf(req).uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'friends_unavailable' });
    }
    const code = normalizeFriendCode(req.params.code);
    if (!code) return res.status(400).json({ error: 'invalid_code' });
    const pointer = await firestore.get(FRIEND_CODES + '/' + code);
    const leagueId =
      pointer && typeof pointer.leagueId === 'string' ? pointer.leagueId : null;
    const league = leagueId
      ? await firestore.get(FRIEND_LEAGUE + '/' + leagueId)
      : null;
    if (!leagueId || !league) {
      return res.status(404).json({ error: 'code_not_found' });
    }
    const members = await friendMembers(leagueId);
    const ids = await friendIndexIds(uid);
    return res.json({
      ok: true,
      valid: true,
      code,
      name: cleanLeagueName(league.name),
      memberCount: members.length,
      full: members.length >= FRIEND_MAX_MEMBERS,
      alreadyMember: ids.includes(leagueId),
    });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.post('/friends/join', requireAuth, rateLimit('/friends/join'), async (req, res) => {
  try {
    const id = identityOf(req);
    const uid = id.uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'friends_unavailable' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const code = normalizeFriendCode(body.code);
    if (!code) return res.status(400).json({ error: 'invalid_code' });
    let trialDays = 0;
    if (!(await isProAccount(id))) {
      // A free account that came here through an invite gets the configured
      // window instead of a paywall â€” one per account, and 0 (paywall) when
      // INVITE_TRIAL_DAYS is unset.
      trialDays = await grantInviteTrial(uid);
      if (!trialDays) return res.status(403).json({ error: 'pro_required' });
    }

    const pointer = await firestore.get(FRIEND_CODES + '/' + code);
    const leagueId =
      pointer && typeof pointer.leagueId === 'string' ? pointer.leagueId : null;
    const league = leagueId
      ? await firestore.get(FRIEND_LEAGUE + '/' + leagueId)
      : null;
    if (!leagueId || !league) {
      return res.status(404).json({ error: 'code_not_found' });
    }

    const week = lb.isoWeek().week;
    const ids = await friendIndexIds(uid);
    if (ids.includes(leagueId)) {
      return res.json({
        ok: true,
        alreadyMember: true,
        league: await friendLeagueView(leagueId, league, week, uid),
      });
    }
    if (ids.length >= FRIEND_MAX_LEAGUES) {
      return res.status(409).json({
        error: 'too_many_leagues',
        limit: FRIEND_MAX_LEAGUES,
      });
    }

    const members = await friendMembers(leagueId);
    if (members.length >= FRIEND_MAX_MEMBERS) {
      return res.status(409).json({ error: 'league_full' });
    }

    const joinerName = lb.publicName(
      typeof body.displayName === 'string' ? body.displayName : ''
    );
    const joinerAvatar = lb.publicAvatar(body.avatar);
    await firestore.set(FRIEND_LEAGUE + '/' + leagueId + '/members/' + uid, {
      uid,
      name: joinerName,
      avatar: joinerAvatar,
      joinedAt: new Date(),
      // How this member arrived: what the inviter's "joined with your invite"
      // line is built from.
      via: 'invite',
      invitedByCode: code,
    });
    // A zero row now, so a new member appears on the board immediately.
    await firestore.set(
      FRIEND_LEAGUE + '/' + leagueId + '/weeks/' + week + '/entries/' + uid,
      {
        uid,
        name: joinerName,
        avatar: joinerAvatar,
        points: 0,
        week,
        updatedAt: new Date(),
      }
    );
    await firestore.set(
      FRIEND_LEAGUE + '/' + leagueId,
      { memberCount: members.length + 1 },
      { merge: true }
    );
    await saveFriendIndexIds(uid, [...ids, leagueId]);

    const fresh =
      (await firestore.get(FRIEND_LEAGUE + '/' + leagueId)) || league;
    res.json({
      ok: true,
      trialDays,
      league: await friendLeagueView(leagueId, fresh, week, uid),
    });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.get('/friends/leagues', requireAuth, async (req, res) => {
  try {
    const uid = identityOf(req).uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'friends_unavailable' });
    }
    res.json({
      ok: true,
      week: lb.isoWeek().week,
      leagues: await listFriendLeagues(uid),
    });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// Match a Pro member into this week's public district squad. The area comes
// from server-owned leaderboardMeta, never from a client-supplied district.
app.post('/friends/open-squad', requireAuth, rateLimit('/friends/join'), async (req, res) => {
  try {
    const id = identityOf(req);
    const uid = id.uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) return res.status(503).json({ error: 'friends_unavailable' });
    if (!(await isProAccount(id))) return res.status(403).json({ error: 'pro_required' });
    const week = lb.isoWeek().week;
    const meta = await firestore.get(LEADERBOARD_META + '/' + uid);
    const state = lb.stateKey(meta?.stateKey);
    const district = lb.slug(meta?.districtKey || '');
    if (meta?.joined !== true || !state || !district) {
      return res.status(409).json({ error: 'join_district_first' });
    }
    const leagueId = OPEN_SQUAD_PREFIX + crypto.createHash('sha256')
      .update([week, state, district].join(':')).digest('hex').slice(0, 24);
    const db = firestore.getDb();
    const leagueRef = db.collection(FRIEND_LEAGUE).doc(leagueId);
    const memberRef = leagueRef.collection('members').doc(uid);
    const indexRef = db.collection(FRIEND_INDEX).doc(uid);
    const entryRef = leagueRef.collection('weeks').doc(week).collection('entries').doc(uid);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const name = lb.publicName(body.displayName);
    const avatar = lb.publicAvatar(body.avatar);
    const result = await db.runTransaction(async (tx) => {
      const [leagueSnap, memberSnap, indexSnap] = await Promise.all([
        tx.get(leagueRef), tx.get(memberRef), tx.get(indexRef),
      ]);
      const current = leagueSnap.data() || null;
      const ids = Array.isArray(indexSnap.data()?.ids)
        ? [...new Set(indexSnap.data().ids.filter((v) =>
          typeof v === 'string' && (!v.startsWith(OPEN_SQUAD_PREFIX) || v === leagueId)))]
        : [];
      if (memberSnap.exists) return 'already_member';
      if (ids.length >= FRIEND_MAX_LEAGUES) return 'too_many_leagues';
      if ((Number(current?.memberCount) || 0) >= FRIEND_MAX_MEMBERS) return 'league_full';
      const league = current || {
        name: district.replace(/-/g, ' ') + ' squad', code: '', ownerUid: '',
        week, stateKey: state, districtKey: district, public: true,
        createdAt: new Date(), memberCount: 0,
      };
      tx.set(leagueRef, { ...league, memberCount: (Number(league.memberCount) || 0) + 1 });
      tx.set(memberRef, { uid, name, avatar, via: 'open_squad', joinedAt: new Date() });
      tx.set(entryRef, { uid, name, avatar, points: 0, week, updatedAt: new Date() });
      tx.set(indexRef, { ids: [...ids, leagueId], updatedAt: new Date() });
      return 'joined';
    });
    if (result === 'too_many_leagues' || result === 'league_full') {
      return res.status(409).json({ error: result });
    }
    const league = await firestore.get(FRIEND_LEAGUE + '/' + leagueId);
    return res.json({ ok: true, alreadyMember: result === 'already_member',
      league: await friendLeagueView(leagueId, league, week, uid) });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// Scores the week once and writes the row into every league this account is
// still a member of. The phone sends the same raw facts as the public sync; the
// server decides every point.
app.post('/friends/sync', requireAuth, rateLimit('/friends/sync'), async (req, res) => {
  try {
    const id = identityOf(req);
    const uid = id.uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'friends_unavailable' });
    }
    const db = firestore.getDb();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const week = lb.isoWeek();
    const today = lb.todayKey();
    const moderationDoc = await db.collection('leaderboardModeration').doc(uid).get();
    const moderation = moderationDoc.exists ? moderationDoc.data() : null;
    if (moderation?.suspended === true) {
      return res.status(403).json({ error: 'leaderboard_suspended' });
    }

    const ids = await friendIndexIds(uid);
    if (!ids.length) {
      return res.json({ ok: true, week: week.week, points: 0, leagues: [] });
    }

    // A member whose Pro lapsed keeps scoring, but on the free ceiling: the
    // league must not become a way around the step limit.
    const pro = await isProAccount(id);
    const scored = await scoreWeekFacts(
      db,
      uid,
      body,
      week,
      today,
      pro ? null : FREE_STEP_CAP
    );
    // Persist the merged step history before the rows, exactly like the public
    // sync: a row that survives without its steps would score zero tomorrow.
    await writeStepDays(db, uid, scored.stepLog);
    const name = lb.publicName(
      typeof body.name === 'string' ? body.name : ''
    );
    const avatar = lb.publicAvatar(body.avatar);

    const leagues = [];
    const alive = [];
    for (const leagueId of ids) {
      const league = await firestore.get(FRIEND_LEAGUE + '/' + leagueId);
      if (!league) continue;
      if (league.public === true && league.week !== week.week) continue;
      const memberPath = FRIEND_LEAGUE + '/' + leagueId + '/members/' + uid;
      const member = await firestore.get(memberPath);
      if (!member) continue; // removed from the group: never write a row back
      alive.push(leagueId);
      await firestore.set(memberPath, { name, avatar }, { merge: true });
      await firestore.set(
        FRIEND_LEAGUE + '/' + leagueId + '/weeks/' + week.week +
          '/entries/' + uid,
        {
          uid,
          name,
          avatar,
          points: moderation?.resetWeek === week.week ? 0 : scored.weekPoints,
          week: week.week,
          updatedAt: new Date(),
        }
      );
      leagues.push(await friendLeagueView(leagueId, league, week.week, uid));
    }
    if (alive.length !== ids.length) await saveFriendIndexIds(uid, alive);

    res.json({
      ok: true,
      week: week.week,
      points: moderation?.resetWeek === week.week ? 0 : scored.weekPoints,
      dayPoints: scored.dayPoints,
      leagues,
    });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// A profile edit is not a scoring round.
//
// Renaming or changing the picture used to call /leaderboard/sync AND
// /friends/sync â€” two full passes that re-read a week of meals, habits, water
// and weigh-ins to recompute points a label cannot move, and that wrote board
// rows for an account which had never joined. This route writes only the fields
// that changed, and only onto rows that ALREADY EXIST: an account with no board
// and no league costs a single document read and writes nothing at all.
//
// The display name is de-duplicated exactly as the scoring sync does it, so a
// rename cannot put two identical names on one board.
app.post('/profile/publish', requireAuth, rateLimit('/profile/publish'), async (req, res) => {
  try {
    const uid = identityOf(req).uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'profile_unavailable' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    // Presence, not truthiness: an EMPTY avatar is a real edit that clears the
    // picture, while an absent field means "leave it alone".
    const hasAvatar = Object.prototype.hasOwnProperty.call(body, 'avatar');
    const hasName =
      typeof body.name === 'string' && body.name.trim().length > 0;
    if (!hasAvatar && !hasName) {
      return res.status(400).json({ error: 'nothing_to_update' });
    }
    const fields = {};
    if (hasAvatar) fields.avatar = lb.publicAvatar(body.avatar);

    const db = firestore.getDb();
    const week = lb.isoWeek().week;

    // â”€â”€ Where this account is, if anywhere â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    const meta = await firestore.get(LEADERBOARD_META + '/' + uid);
    const stateKey = meta ? lb.stateKey(meta.stateKey) : null;
    const districtKey = meta ? lb.slug(meta.districtKey || '') : '';
    const onBoard =
      !!meta && meta.joined === true && meta.week === week && stateKey && districtKey;
    const scopes = onBoard ? lb.boardsFor(stateKey, districtKey) : [];

    // â”€â”€ Display name, unique on the board it lands on â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    if (hasName) {
      // The same check as the sync, narrowed to the one board a clash can
      // happen on. A failed read publishes the plain name rather than failing
      // the rename.
      const name = onBoard
        ? await claimName(db, week, scopes[2], uid, body.name)
        : lb.publicName(body.name);
      fields.name = name;
      fields.nameKey = lb.nameKey(name);
    }

    const batch = db.batch();
    let writes = 0;
    let boards = 0;
    let leagues = 0;

    // â”€â”€ Public board: this week's rows, where the account already has one â”€â”€
    for (const scope of scopes) {
      const ref = db
        .collection('leaderboard')
        .doc(week)
        .collection('scopes')
        .doc(scope)
        .collection('entries')
        .doc(uid);
      const snap = await ref.get();
      // Never create a row from a profile edit: that would be joining a board
      // through the name or picture editor.
      if (!snap.exists) continue;
      batch.set(ref, { ...fields, updatedAt: new Date() }, { merge: true });
      writes += 1;
      boards += 1;
    }

    // â”€â”€ Private leagues: membership and this week's league row â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    for (const leagueId of await friendIndexIds(uid)) {
      const members = db
        .collection(FRIEND_LEAGUE)
        .doc(leagueId)
        .collection('members');
      const memberSnap = await members.doc(uid).get();
      if (memberSnap.exists) {
        batch.set(members.doc(uid), fields, { merge: true });
        writes += 1;
        leagues += 1;
      }
      const rowRef = db
        .collection(FRIEND_LEAGUE)
        .doc(leagueId)
        .collection('weeks')
        .doc(week)
        .collection('entries')
        .doc(uid);
      const rowSnap = await rowRef.get();
      if (rowSnap.exists) {
        batch.set(rowRef, fields, { merge: true });
        writes += 1;
      }
    }

    if (writes) await batch.commit();
    // Keep the meta copy in step even when there is no row yet, so the next
    // scoring sync does not write the old label or picture back over this one.
    if (meta && meta.joined === true) {
      await firestore.set(
        LEADERBOARD_META + '/' + uid,
        fields,
        { merge: true }
      );
    }
    // `name` only when a name was published, so an avatar-only push answers
    // exactly what it did before (and never sends an undefined field).
    const out = { ok: true, boards, leagues };
    if (fields.name) out.name = fields.name;
    return res.json(out);
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.post('/friends/leave', requireAuth, rateLimit('/friends/leave'), async (req, res) => {
  try {
    const uid = identityOf(req).uid;
    if (!uid) return res.status(400).json({ error: 'identity_required' });
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'friends_unavailable' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const leagueId = typeof body.leagueId === 'string' ? body.leagueId : '';
    if (!/^(?:[a-f0-9]{8,32}|open_[a-f0-9]{24})$/.test(leagueId)) {
      return res.status(400).json({ error: 'invalid_league' });
    }

    const ids = await friendIndexIds(uid);
    if (!ids.includes(leagueId)) {
      return res.status(404).json({ error: 'not_a_member' });
    }
    const league = await firestore.get(FRIEND_LEAGUE + '/' + leagueId);

    await firestore.del(FRIEND_LEAGUE + '/' + leagueId + '/members/' + uid);
    await saveFriendIndexIds(uid, ids.filter((v) => v !== leagueId));

    const remaining = await friendMembers(leagueId);
    if (!league || remaining.length === 0) {
      // The last member leaving takes the league and its code with them.
      await removeFriendLeague(leagueId, league && league.code);
      return res.json({ ok: true, deleted: true });
    }

    // An owner who leaves hands the league to its longest-standing member
    // rather than stranding a group with nobody able to administer it.
    if (league.ownerUid === uid) {
      const next = remaining
        .slice()
        .sort((a, b) => joinedMs(a.joinedAt) - joinedMs(b.joinedAt))[0];
      await firestore.set(
        FRIEND_LEAGUE + '/' + leagueId,
        { ownerUid: next.id },
        { merge: true }
      );
    }
    await firestore.set(
      FRIEND_LEAGUE + '/' + leagueId,
      { memberCount: remaining.length },
      { merge: true }
    );
    res.json({ ok: true, deleted: false });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// â”€â”€â”€ Leaderboard cleanup (cron) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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
    res.json({ ok: true, deleted, cutoff });
  } catch (e) {
    return sendFailure(req, res, e);
  }
}

app.post('/cron/leaderboard-gc', leaderboardGc);
app.get('/cron/leaderboard-gc', leaderboardGc);

// â”€â”€â”€ Habits & Water Log â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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

// Everything the app needs to show the free-scan allowance: the server is
// the authority, the app's local counter is only a display estimate.
// `scans_limit`/`scans_remaining` are null for Pro/admin (no limit), and
// `reset_at` is the next IST midnight (the daily reset) as a UTC ISO string.
app.get('/me/entitlements', requireAuth, async (req, res) => {
  try {
    const id = identityOf(req);
    if (!id.identifier && !id.uid) return res.status(400).json({ error: 'Identity required' });
    res.json(await entitlementsFor(id));
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// --- Subscription verification (Firestore first, Postgres fallback) ------
// Grants or reports the one-time 30-day free plan. Called by the app at
// startup and after login â€” that is also what hands existing users their
// trial after an app update.
app.get('/trial/status', requireAuth, async (req, res) => {
  try {
    // FREE TRIALS ARE REMOVED â€” for existing and new users alike. The endpoint
    // still answers so older installed app versions receive a clean "no
    // trial" answer and drop their stored countdown (the server's no-trial
    // verdict is authoritative) instead of erroring on the removed grant.
    // The owner/admin account is the only always-free Pro tier.
    const id = identityOf(req);
    if (isAdminUser(id)) return res.json({ admin: true, active: false, daysLeft: 0 });
    res.json({ active: false, expired: false, daysLeft: 0 });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

// In-app self-service account deletion.
//
// Wipes ALL of the user's data (Postgres + Firestore) and keeps exactly one
// thing: a tombstone holding an HMAC fingerprint of the identifier and the
// deletion timestamp. It exists so the once-per-account â‚¹1 first month cannot
// be collected again by deleting and re-registering â€” see tombstoneFingerprint
// for why the record is a keyed hash rather than the email, and
// TOMBSTONE_RETENTION_MONTHS for how long it lives.
// Deletes every document matching [query], in batches of 400 â€” Firestore caps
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

app.post('/account/delete', requireAuth, async (req, res) => {
  try {
    // You can only delete the account you are signed in as.
    const id = identityOf(req);
    const phone = id.phone || id.identifier;
    const email = id.email;
    const identifier = phone || email;
    if (!identifier) return res.status(400).json({ error: 'Identity required' });
    if (isAdminUser(id)) return res.status(403).json({ error: 'Admin account cannot be deleted' });

    // 1) Resolve the uid before anything is wiped: it is the key for the
    //    Firestore documents removed in step 4.
    //
    //    Nothing about the old free trial is captured any more. The trial is
    //    gone, nothing reads its marker, and "when this person started a trial
    //    that no longer exists" is not something worth remembering about a
    //    deleted account.
    const fUid = id.uid || await firestore.resolveUid(identifier);
      // Keep the purchase-token index until Google confirms cancellation.
      if (fUid && firestore.isEnabled()) {
        try { await playBilling.cancelForDeletion(fUid); }
        catch (err) {
          console.error('[account/delete] Play cancellation failed:', err.message);
          return res.status(503).json({ error: 'play_cancellation_failed',
            message: 'Could not stop Google Play renewal. Manage your subscription in Google Play and retry.' });
        }
      }


      // 2) Write the tombstone. It holds NO email, phone or name â€” only an HMAC
    //    fingerprint of the identifier, which is enough to answer "has this
    //    identity spent the â‚¹1 month?" and useless for anything else. See
    //    tombstoneFingerprint() for why, and for the retention window.
    const fingerprint = tombstoneFingerprint(identifier);
    // Without a real key a fingerprint enforces nothing (anyone with the
    // source can reproduce the development key), and writing one also deletes
    // the legacy cleartext document â€” the only remaining evidence that this
    // account deleted. So a run using the development key leaves the tombstone
    // store completely alone, and says why.
    const tombstonesEnforce = Boolean(TOMBSTONE_SECRET);
    if (!tombstonesEnforce && (firestore.isEnabled() || dbAvailable)) {
      console.error(
        "tombstone NOT written: TOMBSTONE_SECRET is unset, so the fingerprint would " +
          "use the insecure development key and enforce nothing. Set TOMBSTONE_SECRET " +
          "to the production value, or do not point this run at a real database."
      );
    }
    if (tombstonesEnforce && firestore.isEnabled()) {
      await firestore.set('deletedAccounts/' + fingerprint, {
        deleted_at: new Date().toISOString(),
      });
      // Remove the old raw-identifier document written by earlier builds: it
      // carries the email in cleartext and nothing reads that id any more.
      try {
        await firestore.del(
          'deletedAccounts/' + String(identifier).toLowerCase()
        );
      } catch (_) {}
      // Storage limitation, Firestore half. This matters more than the SQL copy
      // below: production runs without DATABASE_URL (the startup log says
      // "running without Postgres"), so the SQL purge never executes there and
      // the policy's "deleted automatically after 24 months" would be a promise
      // no code keeps. Expired fingerprints are removed here, on the next
      // deletion, whichever store the deployment actually uses.
      try {
        const db = firestore.getDb();
        const cutoff = new Date(
          Date.now() - TOMBSTONE_RETENTION_MONTHS * 30.44 * 24 * 3600 * 1000
        ).toISOString();
        const snap = await db
          .collection('deletedAccounts')
          .where('deleted_at', '<', cutoff)
          .get();
        const expired = (snap && snap.docs) || [];
        // Firestore commits cap at 500 operations, so a busy year's worth of
        // expired records cannot go in one batch. 400 leaves room to spare.
        for (let i = 0; i < expired.length; i += 400) {
          const batch = db.batch();
          expired.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
          await batch.commit();
        }
      } catch (e) {
        // A purge that fails silently is a retention promise nobody can see
        // breaking. The deletion itself still succeeds â€” this must never turn
        // into a failed account deletion â€” but it has to be in the logs.
        console.error(
          'tombstone purge failed (Firestore):',
          e && e.message ? e.message : e
        );
      }
    }
    if (tombstonesEnforce && dbAvailable) {
      try {
        await dbq(
          `INSERT INTO deleted_accounts (identifier) VALUES ($1)
           ON CONFLICT (identifier) DO UPDATE SET deleted_at = NOW()`,
          [fingerprint]
        );
        // Storage limitation, enforced by the write that creates the rows:
        // fingerprints older than the retention window go on the next deletion.
        await dbq(
          `DELETE FROM deleted_accounts
           WHERE deleted_at < NOW() - ($1 || ' months')::interval`,
          [String(TOMBSTONE_RETENTION_MONTHS)]
        );
      } catch (e) {
        // Same rule as the Firestore half: never fail the deletion, always
        // leave a trace that the purge did not run.
        console.error(
          'tombstone purge failed (Postgres):',
          e && e.message ? e.message : e
        );
      }
    }

    // 3) Wipe personal data â€” Postgres.
    if (dbAvailable) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM meals WHERE phone = $1', [identifier]);
        await client.query('DELETE FROM habit_data WHERE phone = $1', [identifier]);
        await client.query('DELETE FROM subscriptions WHERE phone = $1', [identifier]);
        await client.query('DELETE FROM payments WHERE phone = $1', [identifier]);
        await client.query('DELETE FROM users WHERE phone = $1 OR email = $1', [identifier]);
        await client.query('COMMIT');
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw e;
      } finally {
        client.release();
      }
    }

    // 4) Wipe personal data â€” Firestore. Every step is CHECKED now. This used
    //    to delete the account's meals in ONE unbounded batch (Firestore caps a
    //    commit at 500 writes), swallow every failure, skip the `mealPhotos`
    //    collection the privacy policy promises to delete, and answer
    //    {ok:true} regardless â€” so a large account or a transient Firestore
    //    error left data behind while the app said the account was gone.
    const failures = [];
    let authDeleted = false;
    if (fUid && firestore.isEnabled()) {
      const db = firestore.getDb();
      const note = (what, e) => {
        const detail = e && e.message ? e.message : String(e || 'failed');
        console.error('[account/delete] ' + what + ':', detail);
        failures.push(what);
      };

      // 4a) Stop the billing FIRST. A deleted account whose Razorpay mandate is
      //     still live keeps being auto-charged for a subscription it can no
      //     longer see, let alone cancel.
      let subs = [];
      try {
        const snap = await db
          .collection('subscriptions')
          .where('uid', '==', fUid)
          .get();
        subs = snap.docs;
      } catch (e) {
        note('subscription lookup', e);
      }
      for (const doc of subs) {
        const subId = doc.id;
        const status = String((doc.data() || {}).status || '').toLowerCase();
        if (['cancelled', 'completed', 'expired', 'halted'].includes(status)) {
          continue;
        }
        if (!razorpay) {
          note('subscription ' + subId + ' not cancelled (Razorpay not configured)');
          continue;
        }
        try {
          // false = cancel now rather than at the end of the cycle: this is an
          // account deletion, and a final charge after it would be
          // unexplainable to the user who asked to be deleted.
          await razorpay.subscriptions.cancel(subId, false);
        } catch (e) {
          // A mandate that is already gone answers 400. Re-read before treating
          // it as a failure, so retrying the deletion is not blocked forever.
          let alreadyGone = false;
          try {
            const live = await razorpay.subscriptions.fetch(subId);
            alreadyGone = ['cancelled', 'completed', 'expired', 'halted'].includes(
              String((live && live.status) || '').toLowerCase()
            );
          } catch (_) {}
          if (!alreadyGone) note('subscription ' + subId + ' not cancelled', e);
        }
      }

      // Remove server-only Play indexes after cancellation.
      if (fUid && firestore.isEnabled()) {
        try {
          await db.collection('playAccountIds').doc(crypto.createHash('sha256').update(fUid).digest('hex')).delete();
          const tokens = await db.collection('playPurchaseTokens').where('uid', '==', fUid).get();
          for (let i = 0; i < tokens.docs.length; i += 400) {
            const batch = db.batch();
            for (const doc of tokens.docs.slice(i, i + 400)) batch.delete(doc.ref);
            await batch.commit();
          }
        } catch (e) { note('Play index cleanup', e); }
      }

      // 4b) Account-owned collections, in bounded batches.
      const owned = [
        ['meals', () => db.collection('meals').where('uid', '==', fUid)],
        ['mealPhotos', () => db.collection('mealPhotos').where('uid', '==', fUid)],
        ['payments', () => db.collection('payments').where('uid', '==', fUid)],
        ['referrals', () => db.collection('referrals').where('uid', '==', fUid)],
      ];
      for (const [label, query] of owned) {
        try {
          await deleteEveryMatching(db, query());
        } catch (e) {
          note(label + ' not fully deleted', e);
        }
      }
      // Leaderboard entries carry the display name, so they are personal data
      // too. The collection-group query needs an index; a failure is recorded
      // rather than fatal, and the retry can finish it.
      // Board rows are ephemeral (weekly reset, name + points only), so a
      // missing collection-group index is logged rather than turning every
      // deletion into a "failed" state the user cannot act on.
      try {
        await deleteEveryMatching(
          db,
          db.collectionGroup('entries').where('uid', '==', fUid)
        );
      } catch (e) {
        console.error(
          '[account/delete] leaderboard entries not cleared:',
          e && e.message ? e.message : e
        );
      }
      // Private-league membership: the league index, the member document
      // (display name) and this week's rows. The collection-group delete above
      // clears every `entries` row, but a `members` document is keyed by uid
      // and carries the name, so it is not covered by that query.
      try {
        const indexDoc = await db.collection(FRIEND_INDEX).doc(fUid).get();
        const leagueIds =
          indexDoc.exists && Array.isArray(indexDoc.data().ids)
            ? [
                ...new Set(
                  indexDoc.data().ids.filter((v) => typeof v === 'string')
                ),
              ].slice(0, 20)
            : [];
        for (const leagueId of leagueIds) {
          const ok = await firestore.del(
            FRIEND_LEAGUE + '/' + leagueId + '/members/' + fUid
          );
          if (!ok) note('friend league membership ' + leagueId + ' not deleted');
        }
      } catch (e) {
        note('friend league memberships', e);
      }
      // Two-way sync adds a tombstone tree for deleted meals and year-sized
      // water-history documents below habitData/{uid}. Delete those child
      // records before removing account data, or nested personal data survives.
      for (const [label, root, child] of [
        ['meal deletion markers', db.collection('mealTombstones').doc(fUid), 'meals'],
        ['habit data and water history', db.collection('habitData').doc(fUid), 'waterHistory'],
      ]) {
        try {
          if (typeof db.recursiveDelete === 'function') {
            await db.recursiveDelete(root);
          } else {
            const documents = await root.collection(child).get();
            for (let i = 0; i < documents.docs.length; i += 400) {
              const batch = db.batch();
              documents.docs.slice(i, i + 400).forEach((doc) => batch.delete(doc.ref));
              await batch.commit();
            }
            await root.delete();
          }
        } catch (e) {
          note(label + ' not fully deleted', e);
        }
      }
      // Single documents. The safe helpers return false on failure instead of
      // throwing, so every result is checked.
      // `leaderboardMeta` holds the display name, area and join state;
      // `stepLog` is the account's walking history; `scanLog` is the per-day
      // scan counts the score is paid against. All three are personal data and
      // none is inside an `entries` collection, so all three have to go here.
      for (const col of [
        'dietProfiles',
        'recentFoods',
        'userPreferences',
        'analytics',
        'recipes',
        'leaderboardMeta',
        'stepLog',
        'scanLog',
        'playSubscriptions',
        'textLogUsage',
        'aiDailyUsage',
        'friendIndex',
        'userIndex',
        'users',
      ]) {
        const docId = col === 'userIndex' ? identifier : fUid;
        const ok = await firestore.del(col + '/' + docId);
        if (!ok) note(col + '/' + docId + ' not deleted');
      }
      // The Play account index is keyed by a hash of the Firebase UID.
      const playAccountKey = crypto.createHash('sha256').update(fUid).digest('hex');
      if (!await firestore.del('playAccountIds/' + playAccountKey)) {
        note('playAccountIds not deleted');
      }
      // Remove stored Play tokens and contributed records for this account.
      for (const [collection, field] of [['playPurchaseTokens', 'uid'], ['foodSubmissions', 'submittedBy']]) {
        try {
          const docs = await db.collection(collection).where(field, '==', fUid).get();
          for (let i = 0; i < docs.size; i += 400) {
            const batch = db.batch();
            docs.docs.slice(i, i + 400).forEach((doc) => batch.delete(doc.ref));
            await batch.commit();
          }
        } catch (e) { note(collection + ' not fully deleted', e); }
      }
      // The subscription and payment records themselves, after the mandate is
      // dead â€” never before, or the cancellation would have nothing to look up.
      for (const doc of subs) {
        const ok = await firestore.del('subscriptions/' + doc.id);
        if (!ok) note('subscriptions/' + doc.id + ' not deleted');
      }
    }

    // 5) The sign-in identity itself. When the device's own delete() failed
    //    (Firebase requires a recent login) the app used to sign out anyway,
    //    leaving a usable Firebase account behind a screen that said the
    //    account was gone. The Admin SDK needs no fresh login.
    if (fUid) {
      const admin = firestore.getAdmin ? firestore.getAdmin() : null;
      if (!admin) {
        // Unreachable for a real request: requireAuth verifies tokens WITH the
        // Admin SDK, so no authenticated call arrives without it. Logged so a
        // misconfigured deployment is visible instead of silent.
        console.error('[account/delete] auth not deleted: Firebase Admin unavailable');
      } else {
        try {
          await admin.auth().deleteUser(fUid);
          authDeleted = true;
        } catch (e) {
          if (e && e.code === 'auth/user-not-found') {
            authDeleted = true; // already gone â€” the desired end state
          } else {
            console.error(
              '[account/delete] auth deleteUser:',
              e && e.message ? e.message : e
            );
            failures.push('auth account not deleted');
          }
        }
      }
    }

    if (failures.length) {
      // 202, not 200: most of the account is gone (its sign-in may already be),
      // but the app must not claim a clean deletion. "Partly deleted" is a
      // retryable state â€” neither success nor "nothing happened".
      return res.status(202).json({
        ok: false,
        incomplete: true,
        auth_deleted: authDeleted,
        error: 'account_deletion_incomplete',
        message:
          'Some account data could not be deleted yet. Retry from Settings, or email macrosnap7@gmail.com and we will finish it.',
      });
    }

    res.json({ ok: true, auth_deleted: authDeleted });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.post('/chat', requireAuth, rateLimit('/chat'), async (req, res) => {
  try {
    const { message, history, context } = req.body || {};
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'message required' });
    }

    // Guru is a PRO feature. Every chat turn is billed to us through Gemini,
    // so it is gated on the same paid or owner entitlements the scans use. The app mirrors this
    // by only opening the assistant for Pro users, but the check lives here
    // because the client is not the authority.
    const ent = await entitlementsFor(identityOf(req));
    if (!ent.subscribed) {
      return res.status(403).json({
        error: 'pro_required',
        message: 'Guru is a Pro feature. Upgrade to keep chatting.',
      });
    }

    if (!await reserveFeature(req, res, 'chat', CHAT_DAILY_LIMIT)) return;

    const userMsg = message.trim().slice(0, 2000);
    const turns = (Array.isArray(history) ? history : [])
      .slice(-10)
      .filter((t) => t && (t.role === 'user' || t.role === 'model') && typeof t.text === 'string')
      .map((t) => ({ role: t.role, parts: [{ text: String(t.text).slice(0, 500) }] }));
    turns.push({ role: 'user', parts: [{ text: userMsg }] });

    const resp = await geminiGenerate({
      systemInstruction: { parts: [{ text: CHAT_SYSTEM_PROMPT + guruContextBlock(context) }] },
      contents: turns,
    }, 'chat');
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error?.message || `HTTP ${resp.status}`);
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!text) throw new Error('Empty response from AI');
    res.json({ reply: text.slice(0, 2000) });
  } catch (e) {
    return sendFailure(req, res, e);
  }
});

app.get('/subscription/status', requireAuth, async (req, res) => {
  try {
    // Identity from the token; query params are ignored.
    const id = identityOf(req);
    const phone = id.phone || id.identifier;
    const email = id.email;
    if (!phone && !email) return res.status(400).json({ error: 'Identity required' });
    // resolveUid() looks the account up in userIndex by its primary identifier.
    const identifier = id.identifier || email || phone;

    // The owner is always subscribed (custom claim, never an email match).
    if (isAdminUser(id)) return res.json({ subscribed: true });
    const play = await playBilling.status(id.uid);
    if (play?.active) return res.json({ subscribed: true, pro_until: play.until });

    // Firestore is the source of truth (Phase 3) â€” check users/{uid} first.
    // introUsed rides along so the FREE answer can say whether the â‚¹1 intro
    // month is still available (the paywall and upsell teasers only promise
    // â‚¹1 when the server says it is real for this account).
    let introUsed = false;
    const fUid = await firestore.resolveUid(identifier);
    if (fUid && firestore.isEnabled()) {
      try {
        const doc = await firestore.getDb().collection('users').doc(fUid).get();
        if (doc.exists && doc.data().subscribed === true) {
          // pro_until rides along so the app can show the end date.
          return res.json({
            subscribed: true,
            ...(doc.data().pro_until ? { pro_until: doc.data().pro_until } : {}),
          });
        }
        if (doc.exists && proUntilActive(doc.data().play_pro_until_at)) {
          return res.json({ subscribed: true, pro_until: new Date(doc.data().play_pro_until_at.toDate?.() || doc.data().play_pro_until_at).toISOString() });
        }
        if (doc.exists) introUsed = doc.data().intro_used === true;
        // Legacy payers predate the flag: their payment record is the proof.
        const paid = await firestore
          .getDb()
          .collection('payments')
          .where('identifier', '==', identifier)
          .get();
        if (paid && !paid.empty) introUsed = true;
        // A referral's 30-day window counts as Pro until pro_until passes.
        if (doc.exists && proUntilActive(doc.data().pro_until)) {
          const proUntil = doc.data().pro_until;
          if (!doc.data().pro_until_at) {
            await firestore.set('users/' + fUid, {
              pro_until_at: new Date(proUntil),
            }, { merge: true });
          }
          return res.json({ subscribed: true, pro_until: proUntil });
        }
        // The old 30-day free trial no longer applies to anyone â€” a stored
        // trial_started_at on an old doc is ignored here, exactly like in
        // entitlementsFor(). Only a paid/referral/admin account is Pro.
      } catch (_) {}
    }

    // Postgres fallback (legacy / when Firestore has no user doc).
    let user = null;
    if (phone) {
      const r = await dbq('SELECT subscribed, pro_until, intro_used FROM users WHERE phone = $1 LIMIT 1', [phone]);
      user = r.rows[0] || null;
    }
    if (!user && email) {
      const r = await dbq('SELECT subscribed, pro_until, intro_used FROM users WHERE email = $1 LIMIT 1', [email]);
      user = r.rows[0] || null;
    }
    if (user?.subscribed) {
      return res.json({
        subscribed: true,
        ...(user.pro_until ? { pro_until: user.pro_until } : {}),
      });
    }
    if (user && user.intro_used) introUsed = true;
    if (user && identifier) {
      const paid = await dbq(
        "SELECT id FROM payments WHERE phone = $1 AND status = 'approved' LIMIT 1",
        [identifier]
      );
      if (paid.rows[0]) introUsed = true;
    }
    if (proUntilActive(user && user.pro_until)) return res.json({ subscribed: true, pro_until: user.pro_until });
    res.json({ subscribed: false, intro_eligible: !introUsed });
  } catch (e) {
    return sendFailure(req, res, e);
  }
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

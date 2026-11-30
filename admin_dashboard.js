'use strict';

const alerts = require('./admin_alerts');
const { playInstallTotals } = require('./play_install_reports');
const androidAppId = '1:562037381:android:1b2ad3ac42dc3c3a145fec';

const activeDays = 30;
const dayMs = 24 * 60 * 60 * 1000;
const reportMonths = { '1m': 1, '3m': 3, '6m': 6, lifetime: 0 };

function canViewDashboard(identity, dashboardEmail) {
  return !!dashboardEmail && !!identity.uid &&
    identity.isAdmin === true &&
    identity.emailVerified === true &&
    identity.email === dashboardEmail;
}

function millis(value) {
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return Date.parse(value || '') || 0;
}

function monthsAgo(now, months) {
  if (!months) return 0;
  const start = new Date(now);
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - months);
  const last = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
  start.setUTCDate(Math.min(day, last.getUTCDate()));
  return start.getTime();
}

function latestSubscriptions(subscriptions, accounts) {
  const uidByIdentifier = new Map();
  for (const account of accounts) {
    if (account.email) uidByIdentifier.set(account.email.toLowerCase(), account.uid);
    if (account.phoneNumber) uidByIdentifier.set(account.phoneNumber, account.uid);
  }
  const latest = new Map();
  const byId = new Map();
  for (const doc of subscriptions.docs) {
    const subscription = doc.data();
    const uid = subscription.uid ||
      uidByIdentifier.get(String(subscription.identifier || subscription.phone || '').toLowerCase());
    if (!uid) continue;
    const at = Math.max(millis(subscription.updatedAt), millis(subscription.createdAt));
    const entry = { ...subscription, uid, at };
    byId.set(doc.id, entry);
    if (!latest.has(uid) || latest.get(uid).at < at) latest.set(uid, entry);
  }
  return { latest, byId };
}

async function listAccounts(auth) {
  const accounts = [];
  let pageToken;
  do {
    const page = await auth.listUsers(1000, pageToken);
    accounts.push(...page.users.filter((user) => !user.disabled));
    pageToken = page.pageToken;
  } while (pageToken);
  return accounts;
}

async function dashboardSnapshot(firestore, proUntilActive, now = Date.now()) {
  const db = firestore.getDb();
  const [accounts, profiles, payments, subscriptions, playConsole] = await Promise.all([
    listAccounts(firestore.getAdmin().auth()),
    db.collection('users').select('firstPlayActivityAt', 'lastPlayActivityAt', 'subscribed', 'pro_until', 'subscriptionId').get(),
    db.collection('payments').where('status', '==', 'approved')
      .select('amount', 'currency', 'transactionRef', 'createdAt').get(),
    db.collection('subscriptions').select('uid', 'identifier', 'phone', 'status', 'createdAt', 'updatedAt').get(),
    playInstallTotals(now),
  ]);
  const periods = Object.fromEntries(Object.keys(reportMonths).map((period) =>
    [period, { totalUsers: 0, grossRevenuePaise: 0, recordedPayments: 0 }]));
  const windows = Object.entries(reportMonths).map(([period, months]) =>
    ({ start: monthsAgo(now, months), lifetime: months === 0, totals: periods[period] }));
  const { latest, byId } = latestSubscriptions(subscriptions, accounts);
  const cutoff = now - activeDays * dayMs;
  const profileByUid = new Map(profiles.docs.map((doc) => [doc.id, doc.data()]));
  let playUsers = 0;
  let activePlayUsers = 0;
  let proPlayUsers = 0;
  let activeSubscribers = 0;
  let activeProUsers = 0;
  for (const account of accounts) {
    const profile = profileByUid.get(account.uid);
    const subscription = profile?.subscriptionId
      ? byId.get(profile.subscriptionId) : latest.get(account.uid);
    const subscribed = profile?.subscribed === true ||
      (profile?.subscribed !== false && subscription?.uid === account.uid &&
        ['active', 'authenticated', 'pending'].includes(subscription.status));
    const hasPro = subscribed || proUntilActive(profile?.pro_until);
    if (subscribed) activeSubscribers++;
    if (hasPro) activeProUsers++;
    const lastPlayActivity = millis(profile?.lastPlayActivityAt);
    if (lastPlayActivity <= 0) continue;
    playUsers++;
    if (account.customClaims?.admin === true || hasPro) proPlayUsers++;
    if (lastPlayActivity >= cutoff) activePlayUsers++;
    const firstSeen = millis(profile?.firstPlayActivityAt) || lastPlayActivity;
    for (const window of windows) {
      if (window.lifetime || (firstSeen >= window.start && firstSeen <= now)) window.totals.totalUsers++;
    }
  }

  const counted = new Map();
  for (const doc of payments.docs) {
    const payment = doc.data();
    const id = payment.transactionRef || doc.id;
    const paise = Math.round(payment.amount * 100);
    // Earlier Razorpay payment documents store rupees without a currency.
    if ((payment.currency && payment.currency !== 'INR') ||
        !Number.isSafeInteger(paise) || paise <= 0) continue;
    const timestamp = millis(payment.createdAt);
    const previous = counted.get(id);
    const rank = (timestamp ? 2 : 0) + (doc.id === id ? 1 : 0);
    if (!previous || previous.rank < rank) counted.set(id, { timestamp, paise, rank });
  }
  for (const { timestamp, paise } of counted.values()) {
    for (const window of windows) {
      if (!window.lifetime && (!timestamp || timestamp < window.start || timestamp > now)) continue;
      window.totals.grossRevenuePaise += paise;
      window.totals.recordedPayments++;
    }
  }

  const googlePlay = {
    totalUsers: playUsers,
    activeUsers: activePlayUsers,
    freeUsers: playUsers - proPlayUsers,
    proUsers: proPlayUsers,
  };
  return {
    ...googlePlay,
    activeDays,
    googlePlay,
    playConsole,
    activeSubscribers,
    activeProUsers,
    periods,
    grossRevenuePaise: periods.lifetime.grossRevenuePaise,
    recordedPayments: periods.lifetime.recordedPayments,
    asOf: new Date(now).toISOString(),
  };
}

async function recordPlayActivity(firestore, path, now) {
  if (!firestore.isEnabled()) return false;
  const db = firestore.getDb();
  const ref = db.doc(path);
  try {
    await db.runTransaction(async (tx) => {
      const profile = (await tx.get(ref)).data();
      const lastPlayActivityAt = millis(profile?.lastPlayActivityAt) > now.getTime()
        ? profile.lastPlayActivityAt : now;
      tx.set(ref, {
        lastActiveAt: now,
        firstPlayActivityAt: profile?.firstPlayActivityAt || profile?.lastPlayActivityAt || now,
        lastPlayActivityAt,
      }, { merge: true });
    });
    return true;
  } catch (_) {
    return false;
  }
}

function registerAdminDashboard(app, {
  requireAuth, identityOf, firestore, proUntilActive, sendFailure,
  dashboardEmail = alerts.dashboardEmail(),
}) {
  async function requireDashboardAccess(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    const identity = identityOf(req);
    const deny = () => res.status(403).json({ error: 'admin_dashboard_forbidden' });
    if (!dashboardEmail || !identity.uid || identity.email !== dashboardEmail) return deny();
    try {
      const account = await firestore.getAdmin().auth().getUser(identity.uid);
      if (account.disabled || !canViewDashboard({
        uid: account.uid,
        email: account.email?.toLowerCase(),
        emailVerified: account.emailVerified,
        isAdmin: account.customClaims?.admin,
      }, dashboardEmail)) return deny();
      return next();
    } catch (error) {
      if (error.code === 'auth/user-not-found') return deny();
      return sendFailure(req, res, error);
    }
  }

  app.get('/admin/dashboard/access', requireAuth, requireDashboardAccess, (_req, res) =>
    res.json({ allowed: true }));

  app.post('/admin/dashboard/notification-token', requireAuth, requireDashboardAccess, async (req, res) => {
    const token = req.body?.token;
    if (typeof token !== 'string' || !/^[A-Za-z0-9_.:-]{20,4096}$/.test(token)) {
      return res.status(400).json({ error: 'invalid_notification_token' });
    }
    if (!firestore.isEnabled()) return res.status(503).json({ error: 'alerts_unavailable' });
    try {
      await alerts.saveToken(firestore, identityOf(req).uid, token);
      try {
        await alerts.flushPendingSubscriptionAlerts(firestore, dashboardEmail);
      } catch (_) {
        console.warn('Pending subscription alert lookup will retry');
      }
      return res.json({ registered: true });
    } catch (error) {
      return sendFailure(req, res, error);
    }
  });

  app.post('/play-install', async (req, res) => {
    const installId = alerts.trackedPlayInstall(req.body, Date.now());
    const token = req.get('X-Firebase-AppCheck');
    if (!installId) return res.status(400).json({ error: 'invalid_install' });
    if (!token || token.length > 4096) return res.status(401).json({ error: 'app_check_required' });
    if (!firestore.isEnabled()) return res.status(503).json({ error: 'alerts_unavailable' });
    let attestation;
    try {
      attestation = await firestore.getAdmin().appCheck().verifyToken(token);
    } catch (_) {
      return res.status(401).json({ error: 'app_check_invalid' });
    }
    if (attestation.appId !== androidAppId) return res.status(403).json({ error: 'unexpected_app' });
    try {
      await alerts.sendAdminAlert(firestore, 'play_install', installId, dashboardEmail);
      return res.json({ recorded: true });
    } catch (error) {
      return sendFailure(req, res, error);
    }
  });

  let cached;
  let pending;
  app.get('/admin/dashboard', requireAuth, requireDashboardAccess, async (req, res) => {
    if (!firestore.isEnabled()) {
      return res.status(503).json({ error: 'dashboard_unavailable' });
    }
    try {
      if (cached && cached.expires > Date.now()) return res.json(cached.payload);
      pending ??= dashboardSnapshot(firestore, proUntilActive).finally(() => { pending = null; });
      const payload = await pending;
      cached = { payload, expires: Date.now() + 60_000 };
      return res.json(payload);
    } catch (error) {
      return sendFailure(req, res, error);
    }
  });

  app.post('/me/activity', requireAuth, async (req, res) => {
    const { uid } = identityOf(req);
    if (!uid) return res.status(401).json({ error: 'authentication_required' });
    if (req.body?.accountUid !== undefined && req.body.accountUid !== uid) {
      return res.status(403).json({ error: 'activity_account_changed' });
    }
    const now = new Date();
    const fromPlay = req.body?.distribution === 'google_play';
    const path = 'users/' + uid;
    const recorded = fromPlay
      ? await recordPlayActivity(firestore, path, now)
      : await firestore.set(path, { lastActiveAt: now }, { merge: true });
    if (!recorded) return res.status(503).json({ error: 'activity_unavailable' });
    const installId = alerts.trackedPlayInstall(req.body, now.getTime());
    if (installId) {
      try {
        if (await alerts.allowPlayInstallAlert(firestore, uid, installId)) {
          await alerts.sendAdminAlert(firestore, 'play_install', installId, dashboardEmail);
        }
      } catch (error) {
        return sendFailure(req, res, error);
      }
    }
    return res.json({ recorded: true });
  });
}

module.exports = { registerAdminDashboard, canViewDashboard, dashboardSnapshot };

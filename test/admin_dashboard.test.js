'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { canViewDashboard, dashboardSnapshot, registerAdminDashboard } = require('../admin_dashboard');
const { firstSubscriptionCharge, flushPendingSubscriptionAlerts, trackedPlayInstall, sendAdminAlert } = require('../admin_alerts');

const owner = {
  uid: 'owner', email: 'owner@example.com', emailVerified: true, isAdmin: true,
};

test('dashboard access requires the exact verified admin account', () => {
  assert.equal(canViewDashboard(owner, owner.email), true);
  assert.equal(canViewDashboard(owner, ''), false);
  assert.equal(canViewDashboard({ ...owner, isAdmin: false }, owner.email), false);
  assert.equal(canViewDashboard({ ...owner, emailVerified: false }, owner.email), false);
  assert.equal(canViewDashboard({ ...owner, email: 'another@example.com' }, owner.email), false);
  assert.equal(canViewDashboard({ ...owner, uid: null }, owner.email), false);
});

test('dashboard data route rejects another admin before reading metrics', () => {
  const routes = new Map();
  const app = {
    get: (path, ...handlers) => routes.set(path, handlers),
    post: (path, ...handlers) => routes.set(path, handlers),
  };
  const requireAuth = () => {};
  registerAdminDashboard(app, {
    requireAuth, identityOf: (req) => req.identity, dashboardEmail: owner.email,
  });
  const [auth, guard] = routes.get('/admin/dashboard');
  assert.equal(auth, requireAuth);
  const response = {
    set(name, value) { assert.equal(name, 'Cache-Control'); assert.equal(value, 'private, no-store'); },
    status(code) { assert.equal(code, 403); return this; },
    json(body) { assert.equal(body.error, 'admin_dashboard_forbidden'); },
  };
  guard({ identity: { ...owner, email: 'another@example.com' } }, response, () => assert.fail('Metrics handler must not run'));
});

test('metrics page through accounts, count access and deduplicate INR payments', async () => {
  const now = '2026-11-30T10:00:00.000Z';
  const rows = {
    users: [
      { id: 'a', lastActiveAt: now, lastPlayActivityAt: { toMillis: () => Date.parse(now) } },
      { id: 'b', play_pro_until_at: 'future', lastPlayActivityAt: '2020-01-01T00:00:00Z' },
      { id: 'orphan', subscribed: true, lastPlayActivityAt: now },
      { id: 'subscriber', subscribed: true },
      { id: 'cancelled', subscribed: false },
    ],
    payments: [
      { id: 'payment1', amount: 49, currency: 'INR', status: 'approved', createdAt: now },
      { id: 'duplicate', transactionRef: 'payment1', amount: 49, status: 'approved' },
      { id: 'payment2', amount: 1, status: 'approved' },
      { id: 'other', amount: 12, currency: 'USD', status: 'approved' },
      { id: 'failed', amount: 49, status: 'failed' },
    ],
    playOrderRevenue: [
      { id: 'play1', currency: 'INR', minorDigits: 2, amountMinor: 9900, createdAt: now },
      { id: 'play2', currency: 'USD', minorDigits: 2, amountMinor: 199, createdAt: now },
    ],
    subscriptions: [
      { id: 'old', uid: 'legacy', status: 'cancelled', updatedAt: '2026-05-01T12:00:00Z' },
      { id: 'current', identifier: 'legacy@example.com', status: 'active', updatedAt: now },
      { id: 'outdated', uid: 'cancelled', status: 'active' },
    ],
  };
  const auth = {
    async listUsers(_limit, token) {
      return token ? { users: [
        { uid: 'a' }, { uid: 'b' }, { uid: 'subscriber' }, { uid: 'cancelled' },
        { uid: 'legacy', email: 'legacy@example.com' }, { uid: 'disabled', disabled: true },
      ] } : {
        users: [{ uid: 'owner', customClaims: { admin: true }, metadata: { lastSignInTime: now } }],
        pageToken: 'next',
      };
    },
  };
  const firestore = {
    getAdmin: () => ({ auth: () => auth }),
    getDb: () => ({
      collection(name) {
        let selected = rows[name];
        return {
          select() { return this; },
          where(field, _operator, value) {
            selected = selected.filter((row) => row[field] === value);
            return this;
          },
          async get() { return { docs: selected.map((row) => ({ id: row.id, data: () => row })) }; },
        };
      },
    }),
  };

  const { asOf, ...metrics } = await dashboardSnapshot(firestore, (until) => until === 'future', Date.parse(now));
  const playTotals = { playGrossRevenuePaise: 9900, playRecordedPayments: 1,
    playOtherCurrencies: { USD: { amountMinor: 199, minorDigits: 2, recordedPayments: 1 } } };
  assert.ok(Number.isFinite(Date.parse(asOf)));
  assert.deepEqual(metrics, {
    totalUsers: 2, activeUsers: 1, activeDays: 30, freeUsers: 1,
    proUsers: 1, grossRevenuePaise: 14900, recordedPayments: 3,
    googlePlay: { totalUsers: 2, activeUsers: 1, freeUsers: 1, proUsers: 1 },
    playConsole: { asOf: null, totals: {} },
    activeSubscribers: 2,
    activeProUsers: 3,
    periods: {
      '1m': { totalUsers: 1, grossRevenuePaise: 14800, recordedPayments: 2, ...playTotals },
      '3m': { totalUsers: 1, grossRevenuePaise: 14800, recordedPayments: 2, ...playTotals },
      '6m': { totalUsers: 1, grossRevenuePaise: 14800, recordedPayments: 2, ...playTotals },
      lifetime: { totalUsers: 2, grossRevenuePaise: 14900, recordedPayments: 3, ...playTotals },
    },
  });
});

test('activity tags only Play installs without clearing previous Play attribution', async () => {
  const routes = new Map();
  const writes = [];
  const app = { get() {}, post: (path, ...handlers) => routes.set(path, handlers) };
  let profile;
  const record = async (...args) => { writes.push(args); return true; };
  const firestore = {
    isEnabled: () => true,
    set: record,
    getDb: () => ({
      doc: (path) => path,
      runTransaction: (fn) => fn({
        get: async () => ({ data: () => profile }),
        set: (path, data, options) => { profile = data; return record(path, data, options); },
      }),
    }),
  };
  registerAdminDashboard(app, { requireAuth() {}, identityOf: () => ({ uid: 'user1' }), firestore });
  const [, handler] = routes.get('/me/activity');
  const res = { json: (body) => assert.equal(body.recorded, true) };
  await handler({ body: { distribution: 'google_play', uid: 'someone-else' } }, res);
  await handler({ body: { distribution: 'sideload' } }, res);

  assert.equal(writes[0][0], 'users/user1');
  assert.equal(writes[0][1].lastPlayActivityAt, writes[0][1].lastActiveAt);
  assert.equal(writes[0][1].firstPlayActivityAt, writes[0][1].lastActiveAt);
  assert.equal(writes[1][1].lastPlayActivityAt, undefined);
  assert.deepEqual(writes[1][2], { merge: true });
  await handler({ body: { distribution: 'google_play' } }, res);
  assert.equal(writes[2][1].firstPlayActivityAt, writes[0][1].firstPlayActivityAt);
});

test('dashboard reads the current owner claim when the signed token has a stale claim', async () => {
  const routes = new Map();
  const app = { get: (path, ...handlers) => routes.set(path, handlers), post() {} };
  let hasClaim = true;
  const firestore = {
    getAdmin: () => ({ auth: () => ({
      getUser: async () => ({ ...owner, customClaims: { admin: hasClaim } }),
    }) }),
  };
  registerAdminDashboard(app, { requireAuth() {}, identityOf: (req) => req.identity, dashboardEmail: owner.email, firestore });
  const [, guard] = routes.get('/admin/dashboard/access');
  const res = { set() {}, status(code) { return code; }, json: () => 403 };
  const req = { identity: { ...owner, isAdmin: false } };
  let next = 0;
  await guard(req, res, () => { next++; });
  assert.equal(next, 1);
  hasClaim = false;
  const denied = { ...res, status: () => res };
  assert.equal(await guard(req, denied, () => { next++; }), 403);
  assert.equal(next, 1);
});

test('moderation requires owner access and stores a durable weekly reset', async () => {
  const routes = new Map();
  const docs = new Map();
  const app = {
    get: (path, ...handlers) => routes.set('GET ' + path, handlers),
    post: (path, ...handlers) => routes.set('POST ' + path, handlers),
  };
  const firestore = {
    isEnabled: () => true,
    get: async (path) => docs.get(path) || null,
    set: async (path, value) => { docs.set(path, value); return true; },
    getAdmin: () => ({ auth: () => ({
      getUser: async (uid) => uid === owner.uid
        ? { ...owner, customClaims: { admin: true } }
        : { uid, email: 'member@example.com', customClaims: {} },
      getUserByEmail: async () => ({ uid: 'member', email: 'member@example.com' }),
    }) }),
    getDb: () => ({ collection: (name) => ({ doc: (id) => ({
      collection: () => { throw Error('No leaderboard area to update'); },
    }) }) }),
  };
  registerAdminDashboard(app, {
    requireAuth() {}, identityOf: (req) => req.identity,
    firestore, dashboardEmail: owner.email,
    sendFailure: (_req, res) => res.status(500).json({ error: 'failed' }),
  });
  const res = () => ({
    statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  });
  const [auth, guard, handler] = routes.get('POST /admin/moderation/user');
  assert.equal(typeof auth, 'function');
  let response = res();
  await guard({ identity: { ...owner, email: 'other@example.com' } }, response, () => assert.fail('must deny'));
  assert.equal(response.statusCode, 403);
  response = res();
  const req = { identity: owner, body: { uid: 'member', action: 'reset_week' } };
  await guard(req, response, () => {});
  await handler(req, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.reset, true);
  assert.equal(docs.get('leaderboardModeration/member').resetWeek, response.body.week);
});

test('install alerts accept late first launches of tracked Play installs', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  const install = {
    distribution: 'google_play', installId: '41f8fa8c-9dea-403a-a6bf-bb7c8af981fe', installedAt: now,
  };
  assert.equal(trackedPlayInstall(install, now), install.installId);
  assert.equal(trackedPlayInstall({ ...install, distribution: 'apk' }, now), null);
  assert.equal(trackedPlayInstall({ ...install, installedAt: Date.parse('2026-11-30T10:00:00Z') }, now), install.installId);
  assert.equal(trackedPlayInstall({ ...install, installedAt: Date.parse('2026-11-29T10:00:00Z') }, now), null);
  assert.equal(trackedPlayInstall({ ...install, installedAt: now + 3600_000 }, now), null);
  assert.equal(trackedPlayInstall({ ...install, installId: 'invalid' }, now), null);
});

test('subscription alerts include the paid upfront intro, first cycle and exclude renewals', () => {
  const sub = { id: 'sub_abc123', paid_count: 0 };
  const payment = { amount: 100, status: 'captured' };
  assert.equal(firstSubscriptionCharge('subscription.authenticated', sub, payment), true);
  assert.equal(firstSubscriptionCharge('subscription.charged', { ...sub, paid_count: 1 }, payment), true);
  assert.equal(firstSubscriptionCharge('subscription.charged', { ...sub, paid_count: 2 }, payment), false);
  assert.equal(firstSubscriptionCharge('subscription.authenticated', sub, { ...payment, status: 'authorized' }), false);
  assert.equal(firstSubscriptionCharge('subscription.authenticated', sub, { ...payment, amount: 0 }), false);
});

test('install alerts without sign-in require App Check for the registered Android app', async () => {
  const routes = new Map();
  const app = { get() {}, post: (path, ...handlers) => routes.set(path, handlers) };
  const firestore = {
    isEnabled: () => true,
    getAdmin: () => ({
      appCheck: () => ({ verifyToken: async (token) => ({ appId: token }) }),
    }),
  };
  registerAdminDashboard(app, { requireAuth() {}, firestore, dashboardEmail: '' });
  const [handler] = routes.get('/play-install');
  const body = {
    distribution: 'google_play', installId: '41f8fa8c-9dea-403a-a6bf-bb7c8af981fe', installedAt: Date.now(),
  };
  for (const [token, expected] of [[undefined, 401], ['other', 403], ['1:562037381:android:1b2ad3ac42dc3c3a145fec', 200]]) {
    const res = { code: 200, status(code) { this.code = code; return this; }, json() {} };
    await handler({ body, get: () => token }, res);
    assert.equal(res.code, expected);
  }
});

test('subscription alerts wait for the owner phone and deliver only once', async () => {
  let data;
  let sends = 0;
  let registered = false;
  const event = {
    async get() { return { data: () => data }; },
    async set(value) { data = value; },
  };
  const db = {
    collection(name) {
      if (name === 'adminNotificationEvents') return {
        doc: () => event,
        where(field, operator) {
          assert.deepEqual([field, operator], ['pendingSince', '>=']);
          return this;
        },
        orderBy() { return this; },
        limit() { return this; },
        async get() { return { docs: data?.pendingSince ? [await event.get()] : [] }; },
      };
      assert.equal(name, 'adminNotificationTokens');
      return {
        where(field, operator, uid) {
          assert.deepEqual([field, operator, uid], ['uid', '==', 'owner']);
          return this;
        },
        limit() { return this; },
        async get() { return { docs: registered ? [{ data: () => ({ token: 'owner-token' }) }] : [] }; },
      };
    },
    runTransaction(fn) { return fn({ get: () => event.get(), set: (_doc, value) => { data = { ...data, ...value }; } }); },
  };
  const admin = {
    auth: () => ({
      async getUserByEmail(email) {
        assert.equal(email, owner.email);
        return { ...owner, customClaims: { admin: true } };
      },
    }),
    messaging: () => ({
      async sendEachForMulticast(message) {
        sends++;
        assert.deepEqual(message.tokens, ['owner-token']);
        assert.deepEqual(message.data, { ownerUid: 'owner', type: 'new_subscription', eventId: 'new_subscription_sub_123' });
        assert.equal(message.android.priority, 'high');
        return { responses: [{ success: true }], successCount: 1 };
      },
    }),
  };
  const firestore = { isEnabled: () => true, getAdmin: () => admin, getDb: () => db };
  await sendAdminAlert(firestore, 'new_subscription', 'sub_123', owner.email);
  assert.equal(sends, 0);
  assert.equal(data.subscriptionId, 'sub_123');
  assert.ok(data.pendingSince);
  registered = true;
  await flushPendingSubscriptionAlerts(firestore, owner.email);
  await sendAdminAlert(firestore, 'new_subscription', 'sub_123', owner.email);
  assert.equal(sends, 1);
});

test('admin alert acknowledgement is owner-only and idempotent', async () => {
  const routes = new Map();
  const saved = { sentAt: new Date() };
  let writes = 0;
  const requireAuth = () => {};
  const firestore = {
    isEnabled: () => true,
    getAdmin: () => ({
      auth: () => ({ getUser: async () => ({ ...owner, customClaims: { admin: true } }) }),
    }),
    getDb: () => ({
      collection: () => ({ doc: (id) => id }),
      runTransaction: (fn) => fn({
        get: async () => ({ data: () => saved }),
        update: (_ref, changes) => { Object.assign(saved, changes); writes++; },
      }),
    }),
  };
  registerAdminDashboard({
    get: (path, ...handlers) => routes.set(path, handlers),
    post: (path, ...handlers) => routes.set(path, handlers),
  }, { requireAuth, identityOf: (req) => req.identity, dashboardEmail: owner.email, firestore });

  const [auth, guard, acknowledge] = routes.get('/admin/alerts/:id/acknowledge');
  assert.equal(auth, requireAuth);
  const response = {
    code: 200,
    body: null,
    set() {},
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  const request = { identity: { ...owner, email: 'other@example.com' }, params: { id: 'play_install_test' } };
  await guard(request, response, () => assert.fail('Other admins cannot acknowledge alerts'));
  assert.equal(response.code, 403);
  assert.equal(writes, 0);

  request.identity = owner;
  response.code = 200;
  await guard(request, response, () => acknowledge(request, response));
  await guard(request, response, () => acknowledge(request, response));
  assert.deepEqual(response.body, { acknowledged: true });
  assert.equal(writes, 1);
});

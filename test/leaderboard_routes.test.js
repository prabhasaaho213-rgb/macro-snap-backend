'use strict';
// Route tests for the server-scored leaderboard: /leaderboard/sync,
// /leaderboard/leave and /cron/leaderboard-gc.
//
// The express app is stubbed the same way the other suites do it — only the
// LAST handler of each route is captured, so auth and rate limiting (which need
// the Firebase Admin SDK) are out of the way and the route body is what runs.
//
// Run: node --test test/
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const lb = require('../leaderboard');

// ── In-memory Firestore ─────────────────────────────────────────────────
const store = new Map(); // "collection/doc/..." -> data

function docsUnder(path) {
  const prefix = path + '/';
  const out = [];
  for (const [key, data] of store) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    if (rest.includes('/')) continue; // subcollection, not a document here
    out.push({ id: rest, data: () => data, ref: docRef(key) });
  }
  return out;
}

function docRef(path) {
  return {
    path,
    id: path.split('/').pop(),
    async get() {
      const data = store.get(path);
      return { exists: data !== undefined, data: () => data };
    },
    async set(data) {
      store.set(path, { ...data });
    },
    async delete() {
      store.delete(path);
    },
    collection: (name) => collectionRef(path + '/' + name),
  };
}

function compare(value, op, target) {
  if (op === '==') return value === target;
  if (typeof value === 'undefined' || value === null) return false;
  // ISO day strings and Dates both order correctly with < and >=, which is
  // what the leaderboard's date-range meal query relies on.
  if (op === '>=') return value >= target;
  if (op === '<') return value < target;
  return false;
}

function queryRef(path, filters) {
  return {
    where(field, op, value) {
      return queryRef(path, [...filters, { field, op, value }]);
    },
    async get() {
      const docs = docsUnder(path).filter((d) =>
        filters.every((f) => compare((d.data() || {})[f.field], f.op, f.value))
      );
      return { docs, empty: docs.length === 0 };
    },
  };
}

function collectionRef(path) {
  return {
    doc: (id) => docRef(path + '/' + id),
    async get() {
      return { docs: docsUnder(path), empty: docsUnder(path).length === 0 };
    },
    where(field, op, value) {
      return queryRef(path, [{ field, op, value }]);
    },
    // The cleanup cron orders by document id (oldest week first) and takes a
    // bounded batch, so the fake sorts by id the way Firestore does.
    orderBy() {
      const sorted = () =>
        docsUnder(path)
          .slice()
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return {
        async get() {
          return { docs: sorted(), empty: sorted().length === 0 };
        },
        limit(n) {
          return {
            async get() {
              const docs = sorted().slice(0, n);
              return { docs, empty: docs.length === 0 };
            },
          };
        },
      };
    },
  };
}

const db = {
  async runTransaction(work) {
    const writes = [];
    const result = await work({
      get: (ref) => ref.get(),
      set: (ref, data, options) => writes.push(() => {
        store.set(ref.path, options?.merge ? { ...(store.get(ref.path) || {}), ...data } : { ...data });
      }),
    });
    writes.forEach((write) => write());
    return result;
  },
  collection: (name) => collectionRef(name),
  batch() {
    const ops = [];
    return {
      set(ref, data) {
        ops.push(() => store.set(ref.path, { ...data }));
      },
      delete(ref) {
        ops.push(() => store.delete(ref.path));
      },
      async commit() {
        // Real Firestore refuses a commit larger than 500 operations.
        if (ops.length > 500) {
          throw new Error('maximum 500 writes allowed per request');
        }
        ops.forEach((op) => op());
      },
    };
  },
  async recursiveDelete(ref) {
    const prefix = ref.path + '/';
    for (const key of [...store.keys()]) {
      if (key === ref.path || key.startsWith(prefix)) store.delete(key);
    }
  },
};

const firestoreStub = {
  init: () => true,
  isEnabled: () => true,
  getDb: () => db,
  getAdmin: () => null,
  resolveUid: async () => 'uid1',
  async get(path) {
    return store.get(path) || null;
  },
  async set(path, data) {
    store.set(path, { ...(store.get(path) || {}), ...(data || {}) });
    return true;
  },
  async del(path) {
    store.delete(path);
    return true;
  },
};

// ── express stub: capture the handler that does the work ────────────────
const routes = { get: {}, post: {} };
const appStub = {
  use: () => {},
  get: (p, ...fns) => {
    routes.get[p] = fns[fns.length - 1];
  },
  post: (p, ...fns) => {
    routes.post[p] = fns[fns.length - 1];
  },
  delete: (p, ...fns) => {},
  listen: () => {},
};
function express() {
  return appStub;
}
express.json = () => (req, res, next) => next();
express.static = () => () => {};

const origLoad = Module._load;
Module._load = function (request) {
  switch (request) {
    case 'dotenv':
      return { config: () => ({}) };
    case 'express':
      return express;
    case 'multer':
      return Object.assign(() => ({ single: () => (r, s, n) => n() }), {
        memoryStorage: () => ({}),
      });
    case 'sharp':
      return () => ({ rotate: () => ({ resize: () => ({ jpeg: () => ({ toBuffer: async () => Buffer.from('') }) }) }) });
    case 'pg':
      return { Pool: class { query() { return { rows: [] }; } } };
    case './firestore':
      return firestoreStub;
    case './auth':
      return {
        requireAuth: (req, res, next) => next(),
        identityOf: () => ({
          uid: 'uid1',
          identifier: 'a@example.com',
          phone: null,
          email: 'a@example.com',
          // Google sign-in always carries a verified address; identityOf()
          // only trusts an email that says so (see trustedIdentifier).
          emailVerified: true,
          isAdmin: false,
        }),
      };
    default:
      return origLoad.apply(this, arguments);
  }
};

process.env.CRON_SECRET = 'test-cron-secret';
const server = require('../server.js');
Module._load = origLoad;

function makeRes() {
  const res = { statusCode: 200, body: undefined };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (o) => {
    res.body = o;
    return res;
  };
  return res;
}

function makeReq(body, headers) {
  return { body: body || {}, headers: headers || {}, query: {}, params: {} };
}

function mealDoc(date, calories) {
  return { uid: 'uid1', date, calories, name: 'Test meal' };
}

beforeEach(() => {
  store.clear();
  store.set('users/uid1', { identifier: 'a@example.com', name: 'Asha' });
});

test('sync scores meals, habits and water from Firestore, not the client', async () => {
  const today = lb.todayKey();
  store.set('meals/m1', mealDoc(today + 'T09:00:00.000', 600));
  store.set('meals/m2', mealDoc(today + 'T13:00:00.000', 600));
  store.set('meals/m3', mealDoc(today + 'T20:00:00.000', 600));
  // Meal points are paid against the server's own scan records.
  store.set('scanLog/uid1', { days: { [today]: 3 } });
  store.set('habitData/uid1', {
    habits: [
      { completedDates: [today] },
      { completedDates: [today] },
      { completedDates: [today] },
    ],
    waterLog: { [today]: 8 },
    waterGoal: 8,
  });

  const res = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      name: 'Asha',
      stateKey: 'maharashtra',
      districtKey: 'pune',
      // 5,000 steps is one movement award (10). Kept at the smallest unit so
      // the total does not depend on the time of day `stepCeiling()` sees.
      days: [{ dateKey: today, steps: 5000, weighIn: true }],
    }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.match(res.body.week, /^\d{4}-W\d{2}$/);

  // Meals 30 + habits 15 + water 10 + steps 10 + weigh-in 5 = 70.
  assert.equal(res.body.points, 70);
  assert.deepEqual(res.body.scopes, [
    'india',
    'state_maharashtra',
    'district_maharashtra_pune',
  ]);
  assert.equal(res.body.name, 'Asha');

  // Three board rows, all server-written.
  for (const scope of res.body.scopes) {
    const entry = store.get(
      `leaderboard/${res.body.week}/scopes/${scope}/entries/uid1`
    );
    assert.ok(entry, `missing entry for ${scope}`);
    assert.equal(entry.points, 70);
    assert.equal(entry.name, 'Asha');
    assert.equal(entry.uid, 'uid1');
  }
});

test('weekly reset survives another score sync and suspension blocks entries', async () => {
  const week = lb.isoWeek().week;
  store.set('leaderboardModeration/uid1', { resetWeek: week });
  const request = makeReq({
    name: 'Asha', stateKey: 'maharashtra', districtKey: 'pune',
    days: [{ dateKey: lb.todayKey(), weighIn: true }],
  });
  const reset = makeRes();
  await routes.post['/leaderboard/sync'](request, reset);
  assert.equal(reset.statusCode, 200);
  assert.equal(reset.body.points, 0);
  for (const scope of reset.body.scopes) {
    assert.equal(store.get(`leaderboard/${week}/scopes/${scope}/entries/uid1`).points, 0);
  }
  store.set('leaderboardModeration/uid1', { suspended: true });
  const blocked = makeRes();
  await routes.post['/leaderboard/sync'](request, blocked);
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.body.error, 'leaderboard_suspended');
});

test('changing country moves the user from India to the new three boards', async () => {
  const sync = routes.post['/leaderboard/sync'];
  const india = makeRes();
  await sync(makeReq({ stateKey: 'maharashtra', districtKey: 'pune' }), india);
  assert.equal(india.statusCode, 200);

  const usa = makeRes();
  await sync(makeReq({ stateKey: 'geo-us-5332921', districtKey: 'geo-5368381' }), usa);
  assert.equal(usa.statusCode, 200);
  assert.deepEqual(usa.body.scopes, [
    'country_us', 'state_geo-us-5332921', 'district_geo-us-5332921_geo-5368381',
  ]);
  for (const scope of india.body.scopes) {
    assert.equal(store.get(`leaderboard/${usa.body.week}/scopes/${scope}/entries/uid1`), undefined);
  }
  for (const scope of usa.body.scopes) {
    assert.ok(store.get(`leaderboard/${usa.body.week}/scopes/${scope}/entries/uid1`));
  }
});

test('client-claimed meals do not count when Firestore has none', async () => {
  const today = lb.todayKey();
  const res = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      name: 'Asha',
      stateKey: 'maharashtra',
      districtKey: 'pune',
      days: [{ dateKey: today, meals: 3, habits: 3, water: 8, weighIn: true }],
    }),
    res
  );
  assert.equal(res.statusCode, 200);
  // No meals, habits or water in Firestore → only the weigh-in scores.
  assert.equal(res.body.points, 5);
});

test('meal documents without a server scan score nothing', async () => {
  const today = lb.todayKey();
  for (const [i, hour] of [9, 13, 20].entries()) {
    store.set(`meals/m${i}`, mealDoc(`${today}T${hour}:00:00.000`, 600));
  }

  // The app wrote three meals but the server never identified any food: a
  // modified client could do exactly this to take the nutrition bucket.
  const unbacked = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({ stateKey: 'maharashtra', districtKey: 'pune', days: [{ dateKey: today }] }),
    unbacked
  );
  assert.equal(unbacked.statusCode, 200);
  assert.equal(unbacked.body.points, 0);

  // One real scan pays one meal, no matter how many documents exist.
  store.set('scanLog/uid1', { days: { [today]: 1 } });
  const backed = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({ stateKey: 'maharashtra', districtKey: 'pune', days: [{ dateKey: today }] }),
    backed
  );
  assert.equal(backed.body.points, 10);
});

test('an absurd step count cannot exceed the daily cap', async () => {
  const today = lb.todayKey();
  const res = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      stateKey: 'maharashtra',
      districtKey: 'pune',
      days: [{ dateKey: today, steps: 200000, stepGoal: 5000 }],
    }),
    res
  );
  assert.equal(res.statusCode, 200);
  const todayPoints = res.body.dayPoints.find((d) => d.dateKey === today);
  // `stepCeiling()` trims whatever the phone claims, and no day can out-score
  // the per-day maximum, so a doctored payload cannot buy extra points.
  assert.ok(todayPoints.points <= lb.DAILY_MAX);
});

test('sync rejects a missing or unknown area', async () => {
  for (const body of [
    { name: 'Asha' },
    { name: 'Asha', stateKey: 'atlantis', districtKey: 'pune' },
    { name: 'Asha', stateKey: 'maharashtra' },
  ]) {
    const res = makeRes();
    await routes.post['/leaderboard/sync'](makeReq(body), res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'area_required');
  }
});

test('moving district three times in a week is refused', async () => {
  const today = lb.todayKey();
  const week = lb.isoWeek().week;
  store.set('leaderboardMeta/uid1', {
    week,
    stateKey: 'maharashtra',
    districtKey: 'pune',
    moves: 3,
    name: 'Asha',
  });

  const res = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      name: 'Asha',
      stateKey: 'maharashtra',
      districtKey: 'nagpur',
      days: [{ dateKey: today, weighIn: true }],
    }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.locationLocked, true);
  assert.equal(res.body.districtKey, 'pune');
  assert.ok(
    store.get(`leaderboard/${week}/scopes/district_maharashtra_pune/entries/uid1`)
  );
  assert.equal(
    store.get(`leaderboard/${week}/scopes/district_maharashtra_nagpur/entries/uid1`),
    undefined
  );
});

test('leave removes every entry for this week', async () => {
  const week = lb.isoWeek().week;
  for (const scope of ['india', 'state_maharashtra', 'district_maharashtra_pune']) {
    store.set(`leaderboard/${week}`, { week });
    store.set(`leaderboard/${week}/scopes/${scope}`, { scope, week });
    store.set(`leaderboard/${week}/scopes/${scope}/entries/uid1`, {
      uid: 'uid1',
      points: 10,
    });
  }
  store.set('leaderboardMeta/uid1', { week, stateKey: 'maharashtra' });

  const res = makeRes();
  await routes.post['/leaderboard/leave'](makeReq({}), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(
    store.get(`leaderboard/${week}/scopes/india/entries/uid1`),
    undefined
  );
  // The meta document STAYS: it is the only server-side memory that this
  // account joined, and a reinstall has to be able to tell "left" from
  // "never joined" (otherwise it asks a joined user to join again).
  const meta = store.get('leaderboardMeta/uid1');
  assert.ok(meta);
  assert.equal(meta.joined, false);
  assert.equal(meta.stateKey, 'maharashtra');
});

test('step history is stored server-side and survives a client that sends none', async () => {
  const today = lb.todayKey();
  store.set('habitData/uid1', { habits: [], waterLog: {}, waterGoal: 8 });

  const first = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      name: 'Asha',
      stateKey: 'maharashtra',
      districtKey: 'pune',
      days: [{ dateKey: today, steps: 5000 }],
    }),
    first
  );
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.stepDays[today], 5000);

  // A second sync that reports no steps (fresh install, late start) must keep
  // the stored total instead of zeroing the day's movement points.
  const second = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      name: 'Asha',
      stateKey: 'maharashtra',
      districtKey: 'pune',
      days: [],
    }),
    second
  );
  assert.equal(second.statusCode, 200);
  const todayEntry = second.body.dayPoints.find((d) => d.dateKey === today);
  assert.equal(todayEntry.buckets.movement, 10);
  assert.equal(store.get('stepLog/uid1').days[today], 5000);
});

test('a lower step count never takes points back', async () => {
  const today = lb.todayKey();
  // 6,000 is under the earliest possible ceiling (6,000 + 2,000/hour), so this
  // assertion does not depend on the time of day the suite runs.
  store.set('stepLog/uid1', { days: { [today]: 6000 } });

  const res = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      stateKey: 'maharashtra',
      districtKey: 'pune',
      days: [{ dateKey: today, steps: 5000 }],
    }),
    res
  );
  assert.equal(res.statusCode, 200);
  const todayEntry = res.body.dayPoints.find((d) => d.dateKey === today);
  assert.equal(todayEntry.buckets.movement, 10);
  assert.equal(store.get('stepLog/uid1').days[today], 6000);
});

test('GET /leaderboard/me restores a join and the step history', async () => {
  const today = lb.todayKey();
  store.set('leaderboardMeta/uid1', {
    week: lb.isoWeek().week,
    stateKey: 'maharashtra',
    districtKey: 'pune',
    name: 'Asha',
    joined: true,
  });
  store.set('stepLog/uid1', { days: { [today]: 9000 } });

  const res = makeRes();
  await routes.get['/leaderboard/me'](makeReq({}), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.joined, true);
  assert.equal(res.body.stateKey, 'maharashtra');
  assert.equal(res.body.districtKey, 'pune');
  assert.equal(res.body.stepDays[today], 9000);
});

test('GET /leaderboard/me reports a fresh account as not joined', async () => {
  const res = makeRes();
  await routes.get['/leaderboard/me'](makeReq({}), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.joined, false);
  assert.deepEqual(res.body.stepDays, {});
});

// A week's `scopes` collection grows with every district that scores. The
// cleanup used to queue one delete per scope, so once that collection passed
// 500 the whole sync failed; India alone has 700+ districts.
test('a week with hundreds of boards still syncs', async () => {
  const today = lb.todayKey();
  const week = lb.isoWeek().week;
  store.set(`leaderboard/${week}`, { week });
  for (let i = 0; i < 600; i++) {
    store.set(`leaderboard/${week}/scopes/district_state_district${i}`, {
      scope: `district_state_district${i}`,
      week,
    });
  }

  const res = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      name: 'Asha',
      stateKey: 'maharashtra',
      districtKey: 'pune',
      days: [{ dateKey: today, weighIn: true }],
    }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.ok(
    store.get(`leaderboard/${week}/scopes/district_maharashtra_pune/entries/uid1`)
  );
});

test('moving district removes the row from the board left behind', async () => {
  const week = lb.isoWeek().week;
  store.set('leaderboardMeta/uid1', {
    week,
    stateKey: 'maharashtra',
    districtKey: 'pune',
    moves: 0,
    name: 'Asha',
  });
  store.set(`leaderboard/${week}/scopes/district_maharashtra_pune/entries/uid1`, {
    uid: 'uid1',
    points: 10,
  });

  const res = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      name: 'Asha',
      stateKey: 'karnataka',
      districtKey: 'bengaluru',
      days: [],
    }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(
    store.get(`leaderboard/${week}/scopes/district_maharashtra_pune/entries/uid1`),
    undefined,
    'the old district board must not keep a stale row'
  );
  assert.ok(
    store.get(`leaderboard/${week}/scopes/district_karnataka_bengaluru/entries/uid1`)
  );
});

test('the cleanup cron fails closed without the secret', async () => {
  const res = makeRes();
  await routes.get['/cron/leaderboard-gc'](makeReq({}, {}), res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'forbidden');
});

test('the cleanup cron rejects a wrong secret, same length included', async () => {
  // The comparison is constant-time, so a wrong secret of the right LENGTH is
  // the case that would otherwise be told apart by response timing.
  for (const bad of ['test-cron-secreu', 'short', 'test-cron-secret-and-more']) {
    for (const headers of [
      { 'x-cron-secret': bad },
      { authorization: 'Bearer ' + bad },
    ]) {
      const res = makeRes();
      await routes.get['/cron/leaderboard-gc'](makeReq({}, headers), res);
      assert.equal(res.statusCode, 403, 'rejected: ' + JSON.stringify(headers));
    }
  }
  const ok = makeRes();
  await routes.get['/cron/leaderboard-gc'](
    makeReq({}, { authorization: 'Bearer test-cron-secret' }),
    ok
  );
  assert.equal(ok.statusCode, 200, 'the bearer form still works');
});

// ── account-scoped steps (non-members included) ──────────────────────────
// Steps used to reach the server only through /leaderboard/sync, which refuses
// an account with no area — so a non-member's history died with the app data.

test('steps/sync stores a non-member account\'s days and echoes them back', async () => {
  const today = lb.todayKey();
  const yesterday = lb.addDays(today, -1);
  const res = makeRes();
  await routes.post['/steps/sync'](
    makeReq({
      days: {
        [yesterday]: 8200,
        [today]: 4100,
        // Junk is dropped, not stored: a key that is not a day, and a
        // negative count, must never become history.
        notaday: 5,
        [lb.addDays(today, -2)]: -3,
      },
    }),
    res
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.stepDays, {
    [yesterday]: 8200,
    [today]: 4100,
  });
  assert.deepEqual(store.get('stepLog/uid1').days, {
    [yesterday]: 8200,
    [today]: 4100,
  });
});

test('steps/sync caps a past day and ignores a future one', async () => {
  const today = lb.todayKey();
  const yesterday = lb.addDays(today, -1);
  const tomorrow = lb.addDays(today, 1);
  const res = makeRes();
  await routes.post['/steps/sync'](
    makeReq({
      days: { [yesterday]: 200000, [tomorrow]: 9000 },
    }),
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(
    res.body.stepDays[yesterday],
    lb.MAX_PAST_DAY_STEPS,
    'no past day can hold more than a full day of walking'
  );
  assert.equal(
    res.body.stepDays[tomorrow],
    undefined,
    'a day that has not happened cannot be pre-loaded'
  );
});

test('steps/sync never lowers a stored day', async () => {
  const today = lb.todayKey();
  const yesterday = lb.addDays(today, -1);
  store.set('stepLog/uid1', { days: { [yesterday]: 9000 } });
  const res = makeRes();
  await routes.post['/steps/sync'](
    makeReq({ days: { [yesterday]: 3000, [today]: 100 } }),
    res
  );
  assert.deepEqual(res.body.stepDays, {
    [yesterday]: 9000,
    [today]: 100,
  });
});

test('steps/sync ignores a day that is already final', async () => {
  const today = lb.todayKey();
  const old = lb.addDays(today, -3);
  const res = makeRes();
  await routes.post['/steps/sync'](makeReq({ days: { [old]: 30000 } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.stepDays[old], undefined, 'a final day cannot be back-filled');
});

test('a frozen day keeps the steps it already stored', async () => {
  const today = lb.todayKey();
  const old = lb.addDays(today, -3);
  store.set('stepLog/uid1', { days: { [old]: 4000 } });

  const res = makeRes();
  await routes.post['/leaderboard/sync'](
    makeReq({
      stateKey: 'maharashtra',
      districtKey: 'pune',
      days: [{ dateKey: old, steps: 54000 }],
    }),
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(store.get('stepLog/uid1').days[old], 4000);
});

test('a day\'s score is capped at 30,000 steps even for Pro', async () => {
  const week = lb.isoWeek();
  const monday = week.dates[0];
  // The day after Monday: not frozen, and past enough that only the scoring
  // cap applies.
  const tuesday = lb.addDays(monday, 1);
  const body = { days: [{ dateKey: monday, steps: 200000 }] };
  const scored = await server._scoreWeekFacts(db, 'uid1', body, week, tuesday, null);
  // 30,000 / 5,000 per award * 10 = 60, never the full 100 of the bucket.
  assert.equal(scored.dayPoints[0].buckets.movement, 60);
});

test('steps/me returns the history a reinstall restores', async () => {
  store.set('stepLog/uid1', { days: { '2026-11-20': 12000 } });
  const res = makeRes();
  await routes.get['/steps/me'](makeReq(), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.stepDays, { '2026-11-20': 12000 });
});

// ── rename saved against the account ─────────────────────────────────────
test('a rename is written where a reinstall reads it back', async () => {
  const saved = makeRes();
  await routes.post['/user/profile'](makeReq({ name: '  Asha R  ' }), saved);
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.body, { name: 'Asha R' });
  assert.equal(store.get('userIndex/a@example.com').name, 'Asha R');
  assert.equal(store.get('users/uid1').name, 'Asha R');

  // The exact call a fresh install makes after signing in.
  const restored = makeRes();
  await routes.get['/user/profile'](makeReq(), restored);
  assert.deepEqual(restored.body, { name: 'Asha R' });
});

test('user/profile POST refuses an empty name', async () => {
  const res = makeRes();
  await routes.post['/user/profile'](makeReq({ name: '   ' }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'name_required');
});

test('user/profile POST updates a member row without creating one', async () => {
  store.set('leaderboardMeta/uid1', { joined: true, name: 'Old' });
  await routes.post['/user/profile'](makeReq({ name: 'New' }), makeRes());
  assert.equal(store.get('leaderboardMeta/uid1').name, 'New');

  store.delete('leaderboardMeta/uid1');
  await routes.post['/user/profile'](makeReq({ name: 'Other' }), makeRes());
  assert.equal(store.get('leaderboardMeta/uid1'), undefined);
});

test('the cleanup cron deletes boards older than four weeks', async () => {
  const today = lb.todayKey();
  const oldWeek = lb.isoWeek(Date.now() - 60 * 24 * 3600 * 1000).week;
  const thisWeek = lb.isoWeek().week;
  store.set(`leaderboard/${oldWeek}`, { week: oldWeek });
  store.set(`leaderboard/${thisWeek}`, { week: thisWeek });
  store.set(`leaderboard/${oldWeek}/scopes/india/entries/uid1`, {
    uid: 'uid1',
    points: 5,
  });
  store.set(`leaderboard/${thisWeek}/scopes/india/entries/uid1`, {
    uid: 'uid1',
    points: 5,
  });

  const res = makeRes();
  await routes.get['/cron/leaderboard-gc'](
    makeReq({}, { 'x-cron-secret': 'test-cron-secret' }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.deleted, [oldWeek]);
  assert.equal(
    store.get(`leaderboard/${oldWeek}/scopes/india/entries/uid1`),
    undefined
  );
  assert.ok(store.get(`leaderboard/${thisWeek}/scopes/india/entries/uid1`));
  assert.ok(today);
});

test('the free step ceiling caps the score, not the stored history', async () => {
  const week = lb.isoWeek();
  const monday = week.dates[0];
  // "Today" one day after Monday: the phone-clock ceiling is not the binding
  // constraint and Monday is not frozen yet, so this measures the plan's 5,000
  // cap and nothing else.
  const afterWeek = lb.addDays(monday, 1);
  const body = { days: [{ dateKey: monday, steps: 20000 }] };

  const free = await server._scoreWeekFacts(
    db,
    'uid1',
    body,
    week,
    afterWeek,
    5000
  );
  const pro = await server._scoreWeekFacts(
    db,
    'uid1',
    body,
    week,
    afterWeek,
    null
  );

  // 10 points per 5,000 steps: the free plan banks one award, Pro banks four.
  assert.equal(free.dayPoints[0].buckets.movement, 10);
  assert.equal(pro.dayPoints[0].buckets.movement, 40);
  assert.equal(
    free.stepLog[monday],
    20000,
    'the raw total must survive so an upgrade reveals it'
  );
});

test('a new week does not inherit or increment last week’s district moves', async () => {
  const week = lb.isoWeek().week;
  const previous = lb.isoWeek(Date.now() - 7 * 86400000).week;
  store.set('leaderboardMeta/uid1', {
    week: previous, stateKey: 'maharashtra', districtKey: 'pune', moves: 3,
  });
  const res = makeRes();
  await routes.post['/leaderboard/sync'](makeReq({
    name: 'Asha', stateKey: 'maharashtra', districtKey: 'nagpur', days: [],
  }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.locationLocked, false);
  assert.equal(store.get('leaderboardMeta/uid1').week, week);
  assert.equal(store.get('leaderboardMeta/uid1').moves, 0);
});

test('late prior-week logs refresh existing rows without erasing closed-week points', async () => {
  const week = lb.isoWeek();
  const previous = lb.isoWeek(Date.now() - 7 * 86400000);
  const sunday = previous.dates[6];
  const scope = 'district_maharashtra_pune';
  const path = `leaderboard/${previous.week}/scopes/${scope}/entries/uid1`;
  store.set(path, { uid: 'uid1', points: 1 });
  store.set('meals/late1', mealDoc(sunday + 'T12:00:00.000', 500));
  store.set('scanLog/uid1', { days: { [sunday]: 1 } });
  const res = makeRes();
  await routes.post['/leaderboard/sync'](makeReq({
    name: 'Asha', stateKey: 'maharashtra', districtKey: 'pune', days: [],
  }), res);
  assert.equal(res.statusCode, 200);
  assert.ok(store.get(path).points > 1);
  assert.equal(store.get(`leaderboard/${previous.week}/scopes/state_maharashtra/entries/uid1`), undefined);
  assert.equal(res.body.week, week.week);
});

test('prior-week reconciliation also accepts late Thursday syncs', async () => {
  const week = lb.isoWeek();
  const previous = lb.isoWeek(Date.now() - 7 * 86400000);
  const path = `leaderboard/${previous.week}/scopes/india/entries/uid1`;
  store.set(path, { uid: 'uid1', points: 90 });
  const ref = db.collection(`leaderboard/${previous.week}/scopes/india/entries`).doc('uid1');
  await server._reconcilePriorWeek(db, 'uid1', {}, week, lb.addDays(week.dates[0], 3),
    false, null, () => [ref]);
  assert.equal(store.get(path).points, 90, 'closed-week points survive missing client-only facts');
  await server._reconcilePriorWeek(db, 'uid1', {}, week, lb.addDays(week.dates[0], 3),
    false, { resetWeek: previous.week }, () => [ref]);
  assert.equal(store.get(path).points, 0, 'moderation reset still applies');
});

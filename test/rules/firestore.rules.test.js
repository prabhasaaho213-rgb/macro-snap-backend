'use strict';

// Real Firestore rules tests, run against the emulator.
//
// test/firestore_rules_test.dart in the app only greps the rules TEXT, so it
// would pass while a client write actually succeeded. These assertions run the
// rules themselves:
//
//   npx firebase-tools emulators:exec --only firestore \
//     --project demo-macrosnap "node --test test/rules"
//
// (npm run test:rules does exactly that.)

const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require('@firebase/rules-unit-testing');

// pretest:rules stages the canonical app rules here when both repos are present.
const RULES_PATH = path.join(__dirname, '..', '..', 'firestore.rules');
const RULES = fs.readFileSync(RULES_PATH, 'utf8');

let env;

test.before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-macrosnap',
    firestore: { rules: RULES },
  });
});

test.after(async () => {
  if (env) await env.cleanup();
});

test.beforeEach(async () => {
  await env.clearFirestore();
});

const WEEK = '2026-W47';

function asUser(uid, token = {}) {
  return env.authenticatedContext(uid, token).firestore();
}

test('only verified password accounts can recover their own data', async () => {
  const unverified = asUser('uid-a', { firebase: { sign_in_provider: 'password' }, email_verified: false });
  const verified = asUser('uid-a', { firebase: { sign_in_provider: 'password' }, email_verified: true });
  await assertFails(unverified.doc('users/uid-a').get());
  await assertSucceeds(verified.doc('users/uid-a').get());
  await assertFails(verified.doc('users/uid-b').get());
});

async function seed(fn) {
  await env.withSecurityRulesDisabled(async (context) => {
    await fn(context.firestore());
  });
}

const boardDoc = (db, uid, scope = 'india') =>
  db.doc(`leaderboard/${WEEK}/scopes/${scope}/entries/${uid}`);

const entry = (uid) => ({
  uid,
  name: 'Rahul',
  week: WEEK,
  scope: 'india',
  points: 90,
  stateKey: 'maharashtra',
  district: 'pune',
  districtKey: 'pune',
});

// ─── The board is server-write-only ──────────────────────────────────────

test('a signed-in user cannot write their own board row', async () => {
  const db = asUser('uid-a');
  await assertFails(boardDoc(db, 'uid-a').set(entry('uid-a')));
  await assertFails(boardDoc(db, 'uid-a').update({ points: 630 }));
  await assertFails(boardDoc(db, 'uid-a').delete());
});

test('a user cannot write someone else\'s board row either', async () => {
  const db = asUser('uid-a');
  await assertFails(boardDoc(db, 'uid-b').set(entry('uid-b')));
});

test('a signed-in user can read the board, a signed-out one cannot', async () => {
  await seed((db) => boardDoc(db, 'uid-b').set(entry('uid-b')));
  await assertSucceeds(boardDoc(asUser('uid-a'), 'uid-b').get());
  await assertFails(
    boardDoc(env.unauthenticatedContext().firestore(), 'uid-b').get()
  );
});

test('the server score documents are invisible to clients', async () => {
  const db = asUser('uid-a');
  await seed(async (admin) => {
    await admin.doc('leaderboardDays/uid-a/days/2026-11-16').set({
      date: '2026-11-16',
      points: 90,
    });
    await admin.doc('leaderboardPublish/uid-a').set({
      week: WEEK,
      scopes: ['india'],
    });
  });
  await assertFails(db.doc('leaderboardDays/uid-a/days/2026-11-16').get());
  await assertFails(db.doc('leaderboardPublish/uid-a').get());
  await assertFails(
    db.doc('leaderboardDays/uid-a/days/2026-11-16').set({ points: 630 })
  );
});

// ─── Entitlements stay server-side ───────────────────────────────────────

test('nobody can grant themselves Pro on users/{uid}', async () => {
  const db = asUser('uid-a');
  await seed((admin) =>
    admin.doc('users/uid-a').set({ subscribed: false, referralCode: 'ABC123' })
  );
  await assertSucceeds(db.doc('users/uid-a').get());
  await assertFails(db.doc('users/uid-a').update({ subscribed: true }));
  await assertFails(db.doc('users/uid-a').set({ subscribed: true }));
});

// ─── Meals keep their owner ──────────────────────────────────────────────

const meal = (uid) => ({
  uid,
  name: 'Dal',
  calories: 220,
  date: '2026-11-22',
});

test('a meal can only be created as yourself', async () => {
  const db = asUser('uid-a');
  await assertSucceeds(db.doc('meals/m1').set(meal('uid-a')));
  await assertFails(db.doc('meals/m2').set(meal('uid-b')));
});

test('a meal cannot be moved to another account on update', async () => {
  await seed((admin) => admin.doc('meals/m1').set(meal('uid-a')));
  await assertFails(asUser('uid-a').doc('meals/m1').update({ uid: 'uid-b' }));
});

test('legacy meal clients keep working until a record is versioned', async () => {
  const db = asUser('uid-a');
  const legacy = db.doc('meals/legacy');
  await assertSucceeds(legacy.set(meal('uid-a')));
  await assertSucceeds(legacy.update({ calories: 230 }));
  await assertSucceeds(legacy.delete());

  const current = db.doc('meals/current');
  await assertSucceeds(current.set({
    ...meal('uid-a'),
    updatedAt: '2026-12-13T10:00:00.000Z',
    revision: 1,
  }));
  await assertFails(current.set(meal('uid-a')));
  await assertFails(current.delete());
  await assertSucceeds(current.update({
    calories: 240,
    updatedAt: '2026-12-13T10:01:00.000Z',
    revision: 2,
  }));

  const marker = db.doc('mealTombstones/uid-a/meals/current');
  await assertSucceeds(db.runTransaction(async (transaction) => {
    transaction.set(marker, { uid: 'uid-a', deletedAt: 1797160000000 });
    transaction.delete(current);
  }));
});

test('legacy habit writes work, but stale writes cannot alter versioned fields', async () => {
  const ref = asUser('uid-a').doc('habitData/uid-a');
  await assertSucceeds(ref.set({
    habits: [{ id: 'h1' }],
    waterLog: { '2026-12-13': 1 },
    waterGoal: 8,
  }));
  await assertSucceeds(ref.update({ waterGoal: 9 }));

  await assertSucceeds(ref.set({
    habits: [{ id: 'h1', updatedAt: '2026-12-13T10:00:00.000Z' }],
    habitsUpdatedAt: 1797165600000,
    waterLog: { '2026-12-13': 1 },
    waterUpdatedAt: { '2026-12-13': 1797165600000 },
    waterGoal: 9,
    waterGoalUpdatedAt: 1797165600000,
    deletedHabits: {},
  }));

  await assertFails(ref.update({
    habits: [{ id: 'h1', updatedAt: '2026-12-13T10:02:00.000Z' }],
  }));
  await assertFails(ref.update({
    waterLog: { '2026-12-13': 2 },
  }));
  await assertSucceeds(ref.update({
    habits: [{ id: 'h1', updatedAt: '2026-12-13T10:02:00.000Z' }],
    habitsUpdatedAt: 1797165720000,
  }));
  await assertSucceeds(ref.update({
    waterLog: { '2026-12-13': 2 },
    waterUpdatedAt: { '2026-12-13': 1797165720000 },
  }));
});

// ─── Legacy weight history ───────────────────────────────────────────────
// No client release writes weightLog any more (weight history lives in
// WeightStore), and the backend no longer scores from it: a weigh-in is the
// sync's own flag. The collection stays owner-readable and is NOT
// client-writable, so a modified app cannot file weigh-in "proof" for every
// day of the week.
test('weightLog is owner-readable and never client-written', async () => {
  const day = '2026-11-22';
  await seed((admin) =>
    admin.doc(`weightLog/uid-a/days/${day}`).set({ date: day, kg: 72.5 })
  );
  const own = asUser('uid-a').doc(`weightLog/uid-a/days/${day}`);
  const other = asUser('uid-b').doc(`weightLog/uid-a/days/${day}`);

  await assertSucceeds(own.get());
  await assertFails(other.get());

  await assertFails(own.set({ date: day, kg: 72.5 }));
  await assertFails(own.update({ kg: 72.5 }));
  await assertFails(own.delete());
  await assertFails(
    asUser('uid-a').doc('weightLog/uid-a/days/2026-11-23').set({
      date: '2026-11-23',
      kg: 72,
      points: 630,
    })
  );
});

// ─── Server-written collections the current backend relies on ────────────
// The 1.5.24 backend keeps join state in leaderboardMeta, scores from stepLog
// and stores meal photos in mealPhotos. A client that could read or write any
// of them could rewrite its own score or another account's history.

test('leaderboardMeta and stepLog are invisible and unwritable', async () => {
  await seed(async (admin) => {
    await admin.doc('leaderboardMeta/uid-a').set({
      joined: true,
      week: WEEK,
      stateKey: 'maharashtra',
      districtKey: 'pune',
    });
    await admin.doc('stepLog/uid-a').set({ days: { '2026-11-22': 9000 } });
  });

  const db = asUser('uid-a');
  await assertFails(db.doc('leaderboardMeta/uid-a').get());
  await assertFails(db.doc('leaderboardMeta/uid-a').set({ joined: true }));
  await assertFails(db.doc('leaderboardMeta/uid-a').update({ joined: false }));

  await assertFails(db.doc('stepLog/uid-a').get());
  await assertFails(
    db.doc('stepLog/uid-a').set({ days: { '2026-11-22': 200000 } })
  );
  await assertFails(asUser('uid-b').doc('stepLog/uid-a').get());
});

test('meal photos are server-only', async () => {
  await seed((admin) =>
    admin.doc('mealPhotos/uid-a:m1').set({ uid: 'uid-a', url: 'x' })
  );
  const db = asUser('uid-a');
  await assertFails(db.doc('mealPhotos/uid-a:m1').get());
  await assertFails(db.doc('mealPhotos/uid-a:m1').set({ uid: 'uid-a', url: 'y' }));
  await assertFails(asUser('uid-b').doc('mealPhotos/uid-a:m1').delete());
});

test('payments and subscriptions are owner-readable, server-written', async () => {
  await seed(async (admin) => {
    await admin.doc('payments/p1').set({ uid: 'uid-a', amount: 4900 });
    await admin.doc('subscriptions/s1').set({ uid: 'uid-a', status: 'active' });
  });

  await assertSucceeds(asUser('uid-a').doc('payments/p1').get());
  await assertFails(asUser('uid-b').doc('payments/p1').get());
  await assertFails(
    asUser('uid-a').doc('payments/p1').set({ uid: 'uid-a', amount: 0 })
  );

  await assertSucceeds(asUser('uid-a').doc('subscriptions/s1').get());
  await assertFails(asUser('uid-b').doc('subscriptions/s1').get());
  await assertFails(
    asUser('uid-a').doc('subscriptions/s1').update({ status: 'none' })
  );
});

test('userIndex answers only the identifier that owns it', async () => {
  await seed((admin) =>
    admin.doc('userIndex/a@example.com').set({ uid: 'uid-a', name: 'Asha' })
  );

  await assertSucceeds(
    asUser('uid-a', { email: 'a@example.com' })
      .doc('userIndex/a@example.com')
      .get()
  );
  await assertFails(
    asUser('uid-b', { email: 'b@example.com' })
      .doc('userIndex/a@example.com')
      .get()
  );
  await assertFails(
    asUser('uid-a', { email: 'a@example.com' })
      .doc('userIndex/a@example.com')
      .set({ uid: 'uid-b' })
  );
  await assertFails(
    env.unauthenticatedContext().firestore()
      .doc('userIndex/a@example.com').get()
  );
});

test('water-history archives are owner-only and capped at one year per doc', async () => {
  const owner = asUser('uid-a');
  const ownArchive = owner.doc('habitData/uid-a/waterHistory/2025');
  const days = Object.fromEntries(
    Array.from({ length: 366 }, (_, index) => [`day-${index}`, index])
  );

  await assertSucceeds(ownArchive.set({
    days,
    dayUpdatedAt: Object.fromEntries(
      Array.from({ length: 366 }, (_, index) => [`day-${index}`, index])
    ),
    updatedAt: new Date(),
  }));
  await assertSucceeds(ownArchive.get());
  await assertFails(
    asUser('uid-b').doc('habitData/uid-a/waterHistory/2025').get()
  );
  await assertFails(
    asUser('uid-b')
      .doc('habitData/uid-a/waterHistory/2025')
      .set({ days: { '2025-01-01': 1 }, updatedAt: new Date() })
  );
  await assertFails(
    ownArchive.set({
      days: { ...days, 'day-366': 366 },
      updatedAt: new Date(),
    })
  );
});

// Play entitlements are server-owned and expire at the recorded time.
test('only a current Play entitlement permits more than three habits', async () => {
  const ref = asUser('play-user').doc('habitData/play-user');
  const data = { habits: [1, 2, 3, 4].map((id) => ({ id: String(id) })), waterLog: {}, waterGoal: 8 };
  await seed((db) => db.doc('users/play-user').set({ play_pro_until_at: new Date(Date.now() - 60000) }));
  await assertFails(ref.set(data));
  await seed((db) => db.doc('users/play-user').set({ play_pro_until_at: new Date(Date.now() + 600000) }));
  await assertSucceeds(ref.set(data));
  await assertFails(asUser('play-user').doc('users/play-user').update({ play_pro_until_at: new Date(Date.now() + 9999999) }));
});

test('billing tokens and submitted products are inaccessible to clients', async () => {
  const db = asUser('uid-a');
  for (const collection of ['playPurchaseTokens', 'playSubscriptions', 'playAccountIds', 'foodSubmissions', 'textLogUsage', 'aiMonthlySpend', 'aiMonthlyUsage']) {
    const ref = db.doc(collection + '/uid-a');
    await assertFails(ref.get());
    await assertFails(ref.set({ uid: 'uid-a' }));
  }
});

test('account preferences accept the complete client profile payload', async () => {
  const db = asUser('preferences-user');
  const payload = {
    name: 'Alex', nickname: 'Alex', photo_url: 'avatar-1',
    email: 'alex@example.com', height: 175, weight: 72,
    heightUnit: 'cm', weightUnit: 'kg', age: 25, sex: 'male',
    goal: 'maintain', activityLevel: 'moderate', diet: 'vegetarian',
  };
  await assertSucceeds(db.doc('userPreferences/preferences-user').set(payload));
  await assertFails(db.doc('userPreferences/other-user').set(payload));
});

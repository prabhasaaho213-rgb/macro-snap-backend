'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerSubscriptionStatus } = require('../subscription_status');

function handler({ readUser, enabled = true, dbAvailable = false, dbq, playStatus } = {}) {
  let route;
  registerSubscriptionStatus({ get: (_, __, fn) => { route = fn; } }, {
    requireAuth: () => {}, identityOf: () => ({ uid: 'current-uid', email: 'a@example.com' }),
    isAdminUser: () => false, playBilling: { status: playStatus || (async () => null) },
    firestore: {
      isEnabled: () => enabled,
      resolveUid: async () => { throw new Error('must use authenticated uid'); },
      getDb: () => ({ collection: name => name === 'users'
        ? { doc: uid => ({ get: () => readUser(uid) }) }
        : { where: () => ({ get: async () => ({ empty: true }) }) } }),
    },
    proUntilActive: () => false, dbAvailable,
    dbq: dbq || (async () => ({ rows: [] })),
    sendFailure: (_, res) => res.status(500).json({ error: 'failure' }),
  });
  return route;
}
async function call(route) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } };
  await route({}, res);
  return res;
}

test('a failed Firestore read returns unavailable, never free', async () => {
  const res = await call(handler({ readUser: async () => { throw Error('offline'); } }));
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.subscribed, undefined);
});

test('status uses authenticated uid and returns a paid entitlement', async () => {
  const res = await call(handler({ readUser: async uid => {
    assert.equal(uid, 'current-uid');
    return { exists: true, data: () => ({ subscribed: true }) };
  } }));
  assert.equal(res.body.subscribed, true);
});

test('a failed legacy lookup cannot downgrade an account', async () => {
  const res = await call(handler({
    readUser: async () => ({ exists: false }), dbAvailable: true,
    dbq: async () => ({ rows: [], _failed: true }),
  }));
  assert.equal(res.statusCode, 503);
});

test('an unavailable Play verification cannot downgrade an account', async () => {
  const res = await call(handler({ playStatus: async () => { throw Error('Play offline'); } }));
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.subscribed, undefined);
});

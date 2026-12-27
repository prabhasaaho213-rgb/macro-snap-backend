const test = require('node:test');
const assert = require('node:assert/strict');
const { entitlement, accountId, createPlayBilling } = require('../play_billing');

const now = Date.parse('2026-12-20T00:00:00Z');
const uid = 'test-user';

test('an expired cached period cannot prove a subscription is free during a Play outage', async () => {
  const billing = createPlayBilling({
    isEnabled: () => true,
    getDb: () => ({ collection: () => ({ doc: () => ({ get: async () => ({
      exists: true,
      data: () => ({ token: 'valid-test-token', active: true, until: '2000-01-01T00:00:00Z', checkedAt: 0 }),
    }) }) }) }),
  }, async () => { throw Error('offline'); });
  await assert.rejects(billing.status(uid), /offline/);
});
function purchase(state, expiry = '2027-01-20T00:00:00Z') {
  return {
    externalAccountIdentifiers: { obfuscatedExternalAccountId: accountId(uid) },
    subscriptionState: state,
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    lineItems: [{ productId: process.env.PLAY_MONTHLY_PRODUCT_ID || 'macrosnap_pro_monthly', expiryTime: expiry }],
  };
}
test('only verified matching account and known products can receive Play access', () => {
  assert.throws(() => entitlement(purchase('SUBSCRIPTION_STATE_ACTIVE'), 'another-user', now));
  const unknown = purchase('SUBSCRIPTION_STATE_ACTIVE');
  unknown.lineItems[0].productId = 'unknown';
  assert.throws(() => entitlement(unknown, uid, now));
});
test('honors paid-through cancellation and grace, rejects expired or pending access', () => {
  for (const state of ['ACTIVE', 'IN_GRACE_PERIOD', 'CANCELED']) {
    assert.equal(entitlement(purchase('SUBSCRIPTION_STATE_' + state), uid, now).active, true);
  }
  for (const state of ['PENDING', 'ON_HOLD', 'PAUSED', 'EXPIRED']) {
    assert.equal(entitlement(purchase('SUBSCRIPTION_STATE_' + state), uid, now).active, false);
  }
  assert.equal(entitlement(purchase('SUBSCRIPTION_STATE_ACTIVE', '2026-12-19T00:00:00Z'), uid, now).active, false);
});
test('verification rejects missing tokens before calling Google', async () => {
  const billing = createPlayBilling({ isEnabled: () => true }, () => assert.fail('unexpected API request'));
  await assert.rejects(billing.verify(uid, 'short'), /Invalid purchase token/);
});

test('a purchase is persisted before it is acknowledged', async () => {
  const docs = new Map();
  let committed = false;
  const db = {
    collection: (name) => ({ doc: (id) => ({ key: name + '/' + id }) }),
    runTransaction: async (fn) => {
      const writes = [];
      const result = await fn({
        get: async (ref) => ({ exists: docs.has(ref.key), data: () => docs.get(ref.key) }),
        set: (ref, data) => writes.push([ref.key, data]),
      });
      for (const [key, data] of writes) docs.set(key, data);
      committed = true;
      return result;
    },
  };
  const unacknowledged = purchase('SUBSCRIPTION_STATE_ACTIVE', '2099-01-20T00:00:00Z');
  unacknowledged.acknowledgementState = 'ACKNOWLEDGEMENT_STATE_PENDING';
  const billing = createPlayBilling({ isEnabled: () => true, getDb: () => db },
    async (path, method) => {
      assert.equal(method, 'POST');
      assert.equal(committed, true);
      assert.match(path, /:acknowledge$/);
    });
  const result = await billing.verify(uid, 'valid-test-token', { purchase: unacknowledged });
  assert.equal(result.active, true);
  assert.ok(docs.has('playSubscriptions/' + uid));
});
test('a failed database write never acknowledges the purchase', async () => {
  const billing = createPlayBilling({
    isEnabled: () => true,
    getDb: () => ({
      collection: () => ({ doc: () => ({}) }),
      runTransaction: async () => { throw new Error('storage unavailable'); },
    }),
  }, () => assert.fail('must not acknowledge'));
  await assert.rejects(billing.verify(uid, 'valid-test-token', {
    purchase: { ...purchase('SUBSCRIPTION_STATE_ACTIVE', '2099-01-20T00:00:00Z'),
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING' },
  }), /storage unavailable/);
});

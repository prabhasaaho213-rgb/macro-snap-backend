const test = require('node:test');
const assert = require('node:assert/strict');
const { entitlement, accountId } = require('../play_billing');
const { fromUsda } = require('../food_catalog');
const { validEstimate } = require('../text_log');

test('Play entitlement is bound to the verified account and expires', () => {
  const uid = 'test-user';
  const purchase = {
    externalAccountIdentifiers: { obfuscatedExternalAccountId: accountId(uid) },
    subscriptionState: 'SUBSCRIPTION_STATE_CANCELED',
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    lineItems: [{ productId: 'macrosnap_pro_monthly', expiryTime: '2030-01-01T00:00:00Z' }],
  };
  assert.equal(entitlement(purchase, uid, 0).active, true);
  assert.equal(entitlement(purchase, uid, Date.parse('2031-01-01')).active, false);
  assert.throws(() => entitlement(purchase, 'another-user', 0));
  assert.equal(entitlement({ ...purchase, subscriptionState: 'SUBSCRIPTION_STATE_ON_HOLD' }, uid, 0).active, false);
  assert.throws(() => entitlement({ ...purchase, lineItems: [{ productId: 'other' }] }, uid, 0));
});

test('USDA requires an exact barcode and valid per-100g nutrients', () => {
  const food = { gtinUpc: '00123456789012', description: 'Oats', foodNutrients: [
    { nutrientId: 1008, unitName: 'KCAL', value: 380 },
    { nutrientId: 1003, unitName: 'G', value: 13 },
    { nutrientId: 1005, unitName: 'G', value: 67 },
    { nutrientId: 1004, unitName: 'G', value: 7 },
  ] };
  assert.equal(fromUsda(food, '123456789012').calories, 380);
  assert.equal(fromUsda(food, '123456789013'), null);
  assert.equal(fromUsda({ ...food, foodNutrients: [] }, '123456789012'), null);
});

test('text estimates reject impossible or missing macros', () => {
  const estimate = { name: 'Toast', grams: 100, calories: 250, protein: 8, carbs: 45, fat: 4 };
  assert.equal(validEstimate(estimate), true);
  assert.equal(validEstimate({ ...estimate, protein: 200 }), false);
  assert.equal(validEstimate({ ...estimate, grams: 0 }), false);
});

test('food evaluation reports failures and excludes zero calories from percentage error', () => {
  const { score } = require('../tools/evaluate_food');
  const result = score([
    { cuisine: 'US', name: 'Toast', predictedNames: ['toast'], calories: 100, predictedCalories: 120 },
    { cuisine: 'US', name: 'Water', predictedNames: ['water'], calories: 0, predictedCalories: 0 },
    { cuisine: 'US', name: 'Soup', calories: 50, error: 'timeout' },
  ]).US;
  assert.equal(result.failures, 1);
  assert.equal(result.nameMatchRate, 2 / 3);
  assert.equal(result.calorieMAE, 10);
  assert.equal(result.calorieMAPE, 20);
});

test('old Play notifications cannot replace a newer active subscription', async () => {
  const { createPlayBilling } = require('../play_billing');
  const docs = new Map();
  const ref = (collection, id) => collection + '/' + id;
  const db = {
    collection: (collection) => ({ doc: (id) => ref(collection, id) }),
    runTransaction: async (fn) => fn({
      get: async (key) => ({ exists: docs.has(key), data: () => docs.get(key) }),
      set: (key, value, options) => docs.set(key, options?.merge ? { ...docs.get(key), ...value } : value),
    }),
  };
  const uid = 'user';
  const now = Date.now();
  const request = async (url) => ({
    externalAccountIdentifiers: { obfuscatedExternalAccountId: accountId(uid) },
    subscriptionState: url.includes('old-token') ? 'SUBSCRIPTION_STATE_EXPIRED' : 'SUBSCRIPTION_STATE_ACTIVE',
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    lineItems: [{ productId: 'macrosnap_pro_monthly', expiryTime: new Date(now + 86400000).toISOString() }],
  });
  const billing = createPlayBilling({ isEnabled: () => true, getDb: () => db }, request);
  await billing.verify(uid, 'new-token-123');
  const result = await billing.verify(uid, 'old-token-123', { notification: true });
  assert.equal(result.active, true);
  assert.equal(docs.get('playSubscriptions/user').token, 'new-token-123');
});

test('failed Play acknowledgement never grants access', async () => {
  const { createPlayBilling } = require('../play_billing');
  let writes = 0;
  const request = async (url, method) => {
    if (method === 'POST') throw new Error('ack failed');
    return {
      externalAccountIdentifiers: { obfuscatedExternalAccountId: accountId('user') },
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [{ productId: 'macrosnap_pro_monthly', expiryTime: new Date(Date.now() + 86400000).toISOString() }],
    };
  };
  const db = { runTransaction: async () => { writes++; } };
  const billing = createPlayBilling({ isEnabled: () => true, getDb: () => db }, request);
  await assert.rejects(billing.verify('user', 'purchase-token-123'), /ack failed/);
  assert.equal(writes, 0);
});

test('Play notification resolves a pre-registered account and linked tokens', async () => {
  const { createPlayBilling, resolveNotificationAccount } = require('../play_billing');
  const docs = new Map();
  const db = { collection: (name) => ({ doc: (id) => ({
    set: async (value) => docs.set(name + '/' + id, value),
    get: async () => ({ exists: docs.has(name + '/' + id), data: () => docs.get(name + '/' + id) }),
  }) }) };
  const billing = createPlayBilling({ isEnabled: () => true, getDb: () => db });
  await billing.registerAccount('user');
  assert.equal(await resolveNotificationAccount(db, {
    externalAccountIdentifiers: { obfuscatedExternalAccountId: accountId('user') },
  }), 'user');
  const crypto = require('crypto');
  docs.set('playPurchaseTokens/' + crypto.createHash('sha256').update('old-token').digest('hex'), { uid: 'user' });
  assert.equal(await resolveNotificationAccount(db, { linkedPurchaseToken: 'old-token' }), 'user');
  assert.equal(await resolveNotificationAccount(db, { externalAccountIdentifiers: { obfuscatedExternalAccountId: accountId('other') } }), null);
});

test('late Play responses cannot overwrite a newer verification or replacement', async () => {
  const { createPlayBilling } = require('../play_billing');
  const docs = new Map();
  const db = {
    collection: (name) => ({ doc: (id) => name + '/' + id }),
    runTransaction: async (fn) => fn({
      get: async (key) => ({ exists: docs.has(key), data: () => docs.get(key) }),
      set: (key, value, opts) => docs.set(key, opts?.merge ? { ...docs.get(key), ...value } : value),
    }),
  };
  const purchase = (state, extra = {}) => ({
    externalAccountIdentifiers: { obfuscatedExternalAccountId: accountId('user') },
    subscriptionState: state, acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    lineItems: [{ productId: 'macrosnap_pro_monthly', expiryTime: new Date(Date.now() + 86400000).toISOString() }],
    ...extra,
  });
  const billing = createPlayBilling({ isEnabled: () => true, getDb: () => db });
  await billing.verify('user', 'first-token-123', { observedAt: 100, purchase: purchase('SUBSCRIPTION_STATE_ACTIVE') });
  await billing.verify('user', 'first-token-123', { observedAt: 300, purchase: purchase('SUBSCRIPTION_STATE_ACTIVE') });
  await billing.verify('user', 'first-token-123', { observedAt: 200, purchase: purchase('SUBSCRIPTION_STATE_EXPIRED') });
  assert.equal(docs.get('playSubscriptions/user').active, true);
  await billing.verify('user', 'second-token-123', { observedAt: 250, notification: true,
    purchase: purchase('SUBSCRIPTION_STATE_ACTIVE', { linkedPurchaseToken: 'first-token-123' }) });
  await billing.verify('user', 'first-token-123', { observedAt: 350, expectedToken: 'first-token-123',
    purchase: purchase('SUBSCRIPTION_STATE_EXPIRED') });
  assert.equal(docs.get('playSubscriptions/user').token, 'second-token-123');
});

test('text estimates respect stored serving and macro limits', () => {
  const estimate = { name: 'Soup', grams: 1500, calories: 600, protein: 20, carbs: 80, fat: 10 };
  assert.equal(validEstimate(estimate), true);
  assert.equal(validEstimate({ ...estimate, grams: 5001 }), false);
  assert.equal(validEstimate({ ...estimate, protein: 1001 }), false);
});

test('account deletion stops Play renewals and propagates cancellation failures', async () => {
  const { createPlayBilling } = require('../play_billing');
  const db = { collection: (name) => name === 'playSubscriptions'
    ? { doc: () => ({ get: async () => ({ exists: true }) }) }
    : { where: () => ({ get: async () => ({
      docs: [{ data: () => ({ token: 'purchase-token-123' }) }],
    }) }) } };
  const calls = [];
  const request = async (url, method, body) => {
    calls.push({ url, method, body });
    if (method === 'POST') return null;
    return { externalAccountIdentifiers: { obfuscatedExternalAccountId: accountId('user') },
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [{ productId: 'macrosnap_pro_monthly', expiryTime: new Date(Date.now() + 86400000).toISOString() }] };
  };
  const store = { isEnabled: () => true, getDb: () => db };
  await createPlayBilling(store, request).cancelForDeletion('user');
  assert.match(calls[1].url, /:cancel$/);
  assert.equal(calls[1].body.cancellationContext.cancellationType, 'USER_REQUESTED_STOP_RENEWALS');
  const fail = async (url, method, body) => {
    if (method === 'POST') throw new Error('Play unavailable');
    return request(url, method, body);
  };
  await assert.rejects(createPlayBilling(store, fail).cancelForDeletion('user'), /Play unavailable/);
});

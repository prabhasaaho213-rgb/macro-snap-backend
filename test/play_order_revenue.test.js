'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { moneyMinor, orderRecord, syncPlayOrder, orderKey, isInitialPaidOrder } = require('../play_order_revenue');

const id = 'GPA.1234-5678-9012-34567..1';
const token = 'purchase-token';
const products = new Set(['monthly']);
const purchase = { lineItems: [{ productId: 'monthly', latestSuccessfulOrderId: id }] };
const order = { orderId: id, purchaseToken: token, state: 'PROCESSED',
  createTime: '2026-12-01T12:00:00Z', total: { currencyCode: 'INR', units: '99', nanos: 500000000 },
  lineItems: [{ productId: 'monthly', subscriptionDetails: {} }] };

test('money uses currency minor units without mixing currencies', () => {
  assert.deepEqual(moneyMinor(order.total), { currency: 'INR', minor: 9950, digits: 2 });
  assert.deepEqual(moneyMinor({ currencyCode: 'JPY', units: '120' }), { currency: 'JPY', minor: 120, digits: 0 });
  assert.equal(moneyMinor({ currencyCode: 'INR', units: '-1' }), null);
});

test('only verified subscription orders are recorded', () => {
  const options = { id, token, uid: 'user', products };
  assert.equal(orderRecord(order, options).amountMinor, 9950);
  assert.equal(orderRecord({ ...order, purchaseToken: 'other' }, options), null);
  assert.equal(orderRecord(order, { ...options, test: true }), null);
  assert.equal(orderRecord({ ...order, state: 'PENDING' }, options), null);
  assert.equal(orderRecord({ ...order, lineItems: [{ productId: 'unknown', subscriptionDetails: {} }] }, options), null);
});

test('only a paid initial Play order triggers a new subscription alert', () => {
  const record = orderRecord(order, { id, token, uid: 'user', products });
  assert.equal(isInitialPaidOrder(record), false); // renewal
  assert.equal(isInitialPaidOrder({ ...record, orderId: 'GPA.1234-5678-9012-34567' }), true);
  assert.equal(isInitialPaidOrder({ ...record, orderId: 'GPA.1234-5678-9012-34567', state: 'REFUNDED' }), false);
  assert.equal(isInitialPaidOrder(null), false);
});

test('renewal orders are idempotent and refresh on notifications', async () => {
  const records = new Map();
  const db = { collection: () => ({ doc: (key) => ({
    get: async () => ({ exists: records.has(key) }), set: async (value) => records.set(key, value),
  }) }) };
  let requests = 0;
  const request = async (path) => { requests++; assert.equal(path, 'orders/' + id); return order; };
  const args = { purchase, token, uid: 'user', products };
  await syncPlayOrder(db, request, args);
  await syncPlayOrder(db, request, args);
  await syncPlayOrder(db, request, { ...args, refresh: true });
  assert.equal(requests, 2);
  assert.equal(records.size, 1);
  assert.equal(records.get(orderKey(id)).uid, 'user');
  await syncPlayOrder(db, () => assert.fail('test purchase must not be recorded'),
    { ...args, purchase: { ...purchase, testPurchase: {} } });
});

test('a stored order is offered again for alert retry without refetching', async () => {
  const record = orderRecord(order, { id, token, uid: 'user', products });
  const db = { collection: () => ({ doc: () => ({
    get: async () => ({ exists: true, data: () => record }),
  }) }) };
  let callbacks = 0;
  await syncPlayOrder(db, () => assert.fail('already stored'), {
    purchase, token, uid: 'user', products,
    onOrder: async (value) => { assert.equal(value, record); callbacks++; },
  });
  assert.equal(callbacks, 1);
});

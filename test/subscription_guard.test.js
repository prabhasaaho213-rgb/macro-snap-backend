'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CheckoutBusy, withSubscriptionCreation } = require('../subscription_guard');

function fakeFirestore() {
  const rows = new Map();
  let tail = Promise.resolve();
  const db = {
    collection: name => ({ doc: id => ({ key: name + '/' + id }) }),
    runTransaction: fn => {
      const result = tail.then(async () => {
        const writes = [];
        const value = await fn({
          get: async ref => ({ exists: rows.has(ref.key), data: () => rows.get(ref.key) }),
          set: (ref, data, opts) => writes.push(() => rows.set(ref.key,
            opts?.merge ? { ...rows.get(ref.key), ...data } : data)),
        });
        for (const write of writes) write();
        return value;
      });
      tail = result.catch(() => {});
      return result;
    },
  };
  return { isEnabled: () => true, getDb: () => db };
}

test('uncertain provider creation is recovered and cancelled before another checkout', async () => {
  const firestore = fakeFirestore();
  let time = 1700000000000;
  let providerAttempt;
  const cancelled = [];
  const razorpay = { subscriptions: {
    all: async () => ({ items: [{ id: 'sub_OLD', notes: { checkout_attempt: providerAttempt } }] }),
    fetch: async id => ({ id, status: 'created' }),
    cancel: async id => { cancelled.push(id); return { status: 'cancelled' }; },
  } };
  await assert.rejects(withSubscriptionCreation(firestore, razorpay, 'uid', async attempt => {
    await attempt.start();
    providerAttempt = attempt.id;
    throw new Error('response lost');
  }, () => time), /response lost/);
  await assert.rejects(withSubscriptionCreation(firestore, razorpay, 'uid', async () => {}, () => time), CheckoutBusy);
  time += 300001;
  await withSubscriptionCreation(firestore, razorpay, 'uid', async attempt => {
    assert.deepEqual(cancelled, ['sub_OLD']);
    await attempt.start();
    await attempt.created('sub_NEW');
  }, () => time);
});

test('an active provider subscription prevents a replacement checkout', async () => {
  const firestore = fakeFirestore();
  const razorpay = { subscriptions: { fetch: async id => ({ id, status: 'active' }) } };
  await withSubscriptionCreation(firestore, razorpay, 'uid', async attempt => {
    await attempt.start();
    await attempt.created('sub_ACTIVE');
  });
  await assert.rejects(withSubscriptionCreation(firestore, razorpay, 'uid', async () => {
    assert.fail('must not create another subscription');
  }), CheckoutBusy);
});

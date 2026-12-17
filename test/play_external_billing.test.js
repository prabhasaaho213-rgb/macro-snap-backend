'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { choiceEnabled, amounts, createExternalBilling } = require('../play_external_billing');

test('alternative billing remains disabled until explicitly configured', () => {
  const env = {
    PLAY_USER_CHOICE_ENABLED: 'true',
    RAZORPAY_KEY_ID: 'test', RAZORPAY_KEY_SECRET: 'test',
    RAZORPAY_WEBHOOK_SECRET: 'test', PLAY_EXTERNAL_RETRY_SECRET: 'test', CRON_SECRET: 'test',
    PLAY_EXTERNAL_TAX_BPS: '1800',
  };
  assert.equal(choiceEnabled(env), true);
  for (const key of Object.keys(env)) {
    assert.equal(choiceEnabled({ ...env, [key]: '' }), false, key);
  }
  assert.equal(choiceEnabled({ ...env, PLAY_EXTERNAL_TAX_BPS: '10001' }), false);
});

test('tax-inclusive INR amounts are split without losing micros', () => {
  const result = amounts(9900, 1800);
  assert.equal(Number(result.originalPreTaxAmount.priceMicros) +
    Number(result.originalTaxAmount.priceMicros), 99000000);
  assert.equal(amounts(99900, 0).originalTaxAmount.priceMicros, '0');
  assert.throws(() => amounts(0, 1800));
  assert.throws(() => amounts(9900, -1));
});

test('captured charges and refunds remain queued until reported in order', async () => {
  const settings = {
    PLAY_USER_CHOICE_ENABLED: 'true', RAZORPAY_KEY_ID: 'test',
    RAZORPAY_KEY_SECRET: 'test', RAZORPAY_WEBHOOK_SECRET: 'test',
    PLAY_EXTERNAL_RETRY_SECRET: 'test', CRON_SECRET: 'test', PLAY_EXTERNAL_TAX_BPS: '1800',
  };
  const saved = Object.fromEntries(Object.keys(settings).map(k => [k, process.env[k]]));
  Object.assign(process.env, settings);
  try {
    const rows = new Map();
    let next = 0;
    const store = {
      collection: name => ({
        doc: (id = 'choice' + (++next)) => {
          const key = name + '/' + id;
          const ref = {
            id,
            get: async () => ({ exists: rows.has(key), data: () => rows.get(key), ref }),
            set: async (value, options) => rows.set(key, options?.merge ? { ...rows.get(key), ...value } : value),
            create: async value => {
              if (rows.has(key)) throw Object.assign(new Error('exists'), { code: 6 });
              rows.set(key, value);
            },
          };
          return ref;
        },
        where: (field, _op, value) => {
          function query(after = null, count = Infinity) {
            const get = async () => ({ docs: [...rows.entries()]
              .filter(([key, row]) => key.startsWith(name + '/') && row[field] === value)
              .map(([key, row]) => ({ id: key.split('/')[1], data: () => row }))
              .sort((a, b) => a.id.localeCompare(b.id))
              .filter(doc => after === null || doc.id.localeCompare(after) > 0).slice(0, count) });
            return { get, orderBy: () => query(after, count), startAfter: id => query(id, count),
              limit: n => query(after, n) };
          }
          return query();
        },
      }),
      runTransaction: async fn => fn({
        get: ref => ref.get(),
        set: (ref, value, options) => {
          // The fake's set updates synchronously before returning its promise.
          void ref.set(value, options);
        },
      }),
    };
    const sent = [];
    const billing = createExternalBilling({ isEnabled: () => true, getDb: () => store },
      async (path, body) => { sent.push({ path, body }); });
    const choice = await billing.prepare('uid', 'external-token-123456', 'monthly');
    await billing.attach(choice, 'sub_ABC');
    const payment = { id: 'pay_ABC', status: 'captured', currency: 'INR', amount: 9900, created_at: 1700000000 };
    await billing.refund('pay_ABC', { id: 'rfnd_ABC', amount: 9900, created_at: 1700000200 });
    assert.equal(rows.get('playExternalReports/rfnd_ABC').state, 'waiting_original');
    await assert.rejects(() => billing.deliver('rfnd_ABC'), /Original report pending/);
    await billing.record(choice, 'sub_ABC', payment);
    assert.equal(rows.get('playExternalReports/rfnd_ABC').state, 'pending');
    await billing.record(choice, 'sub_ABC', payment);
    await billing.record(choice, 'sub_ABC', { ...payment, id: 'pay_DEF', created_at: 1700000100 });
    await assert.rejects(() => billing.deliver('pay_DEF'), /Initial report pending/);
    await billing.deliver('pay_ABC');
    await billing.deliver('pay_DEF');
    await billing.refund('pay_ABC', { id: 'rfnd_ABC', amount: 9900, created_at: 1700000200 });
    await billing.deliver('rfnd_ABC');
    assert.equal(sent.length, 3);
    assert.equal(sent[0].body.recurringTransaction.externalTransactionToken, 'external-token-123456');
    assert.equal(sent[1].body.recurringTransaction.initialExternalTransactionId, 'sub_ABC');
    assert.deepEqual(sent[2].body.fullRefund, {});
    // Permanently failing entries must not prevent later pages being tried.
    for (let i = 0; i < 25; i++) {
      rows.set('playExternalReports/pay_BAD' + String(i).padStart(2, '0'),
        { state: 'pending', initial: false, subscriptionId: 'sub_missing', body: {} });
    }
    rows.set('playExternalReports/pay_ZZZ', { state: 'pending', initial: true, externalId: 'sub_ZZZ', body: {} });
    for (let i = 0; i < 8; i++) await billing.flush();
    assert.equal(rows.get('playExternalReports/pay_ZZZ').state, 'reported');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

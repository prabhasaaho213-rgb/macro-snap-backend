'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { usageSummary, reserveDailyAi } = require('../ai_usage');
const { checkProducts } = require('../tools/check_play_setup');

test('usage logs contain counts and optional estimates only', () => {
  assert.equal(usageSummary(null, 'scan'), null);
  const usage = usageSummary({ promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 },
    'scan', { GEMINI_INPUT_USD_PER_MILLION: '1', GEMINI_OUTPUT_USD_PER_MILLION: '2' });
  assert.deepEqual(usage, { event: 'gemini_usage', operation: 'scan', inputTokens: 100,
    outputTokens: 25, estimatedUsd: 0.00015 });
  assert.equal(usageSummary({}, 'chat', {}).estimatedUsd, null);
});

test('daily quota fails closed and resets by day', async () => {
  let data;
  const firestore = { isEnabled: () => true, getDb: () => ({
    collection: () => ({ doc: () => ({}) }),
    runTransaction: fn => fn({ get: async () => ({ exists: !!data, data: () => data }),
      set: (_, value) => { data = value; } }),
  }) };
  const reserve = day => reserveDailyAi({ firestore, uid: 'uid', day, kind: 'chat', limit: 1 });
  assert.deepEqual(await reserve('day1'), { ok: true });
  assert.deepEqual(await reserve('day1'), { ok: false });
  assert.deepEqual(await reserve('day2'), { ok: true });
  assert.deepEqual(await reserveDailyAi({ firestore: { isEnabled: () => false }, uid: 'uid' }), { unavailable: true });
});

test('Play setup checks require an active recurring plan with available regions', () => {
  const products = [{ productId: 'monthly', basePlans: [{ basePlanId: 'm', state: 'ACTIVE',
    autoRenewingBasePlanType: { billingPeriodDuration: 'P1M' },
    regionalConfigs: [{ regionCode: 'IN', newSubscriberAvailability: true }] }] }];
  const checks = checkProducts(products, ['monthly', 'yearly']);
  assert.equal(checks[0].ok, true);
  assert.equal(checks[1].ok, false);
});

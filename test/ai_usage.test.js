'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { usageSummary, reserveDailyAi, refundDailyAi } = require('../ai_usage');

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
  const first = await reserve('day1');
  assert.equal(first.ok, true);
  assert.deepEqual(await reserve('day1'), { ok: false });
  assert.equal(await refundDailyAi({ firestore, reservation: first }), true);
  assert.equal(await refundDailyAi({ firestore, reservation: first }), false);
  const second = await reserve('day1');
  assert.equal(second.ok, true);
  assert.equal((await reserve('day2')).ok, true);
  assert.equal(await refundDailyAi({ firestore, reservation: second }), false);
  assert.deepEqual(await reserveDailyAi({ firestore: { isEnabled: () => false }, uid: 'uid' }), { unavailable: true });
});

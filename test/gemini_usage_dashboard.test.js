'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { usageConfig, usageEvent, recordUsage, summarizeUsage, readUsage } = require('../gemini_usage_dashboard');

const now = Date.parse('2026-12-27T12:00:00Z');
const config = usageConfig('gemini-3.5-flash-lite', {});

test('counts thinking tokens, prices calls and records rate limits without sensitive fields', () => {
  const event = usageEvent(config, 'scan', 200, { promptTokenCount: 6000,
    candidatesTokenCount: 500, thoughtsTokenCount: 300 });
  assert.equal(event.usd, 0.0038);
  assert.equal(event.output, 800);
  const limited = usageEvent(config, 'unknown', 429, null);
  assert.equal(limited.operation, 'other');
  assert.equal(limited.rateLimited, true);
  assert.equal(limited.priced, false);
  assert.equal(usageEvent(config, 'scan', 200, {}).priced, false);
  assert.equal(usageConfig('unknown-model', {}).inputUsdPerMillion, null);
});

test('daily and seven-day totals and alerts use UTC and ignore old data', () => {
  const c = usageConfig('test', { GEMINI_DAILY_REQUEST_ALERT: '10', GEMINI_DAILY_USD_ALERT: '2' });
  const result = summarizeUsage([
    { day: '2026-12-27', model: 'test', requests: 8, estimatedUsd: 2, rateLimited: 1, operations: { scan: 8 } },
    { day: '2026-12-21', model: 'old', requests: 3 },
    { day: '2026-12-20', requests: 99 },
    { day: '2026-12-28', requests: 99 },
  ], c, now);
  assert.equal(result.current.requests, 8);
  assert.equal(result.week.requests, 11);
  assert.deepEqual(result.alerts.map(a => [a.kind, a.level]), [
    ['requests', 'warning'], ['cost', 'critical'], ['rate_limited', 'warning'],
  ]);
  assert.equal(result.current.operations.scan, 8);
});

test('writes aggregate increments only and tolerates unavailable storage', async () => {
  let stored;
  const firestore = { isEnabled: () => true, getDb: () => ({
    collection: name => ({ doc: id => ({ set: async (data, options) => { stored = { name, id, data, options }; } }) }),
  }) };
  const event = usageEvent(config, 'chat', 200, { promptTokenCount: 10, candidatesTokenCount: 2 });
  assert.equal(await recordUsage(firestore, config, event, now, n => ({ increment: n })), true);
  assert.equal(stored.name, 'geminiUsageDaily');
  assert.deepEqual(stored.data.operations, { chat: { increment: 1 } });
  assert.deepEqual(stored.options, { merge: true });
  assert.equal(await recordUsage({ isEnabled: () => false }, config, event), false);
  await assert.rejects(readUsage({ isEnabled: () => false }, config), /usage_store_unavailable/);
});

test('unpriced usage is surfaced and all shards are included in totals', () => {
  const result = summarizeUsage([
    { day: '2026-12-27', model: config.model, requests: 3, unpricedRequests: 2 },
    { day: '2026-12-27', model: config.model, requests: 4, estimatedUsd: 0.1 },
  ], config, now);
  assert.equal(result.current.requests, 7);
  assert.ok(result.alerts.some(a => a.kind === 'unpriced' && a.value === 2));
});

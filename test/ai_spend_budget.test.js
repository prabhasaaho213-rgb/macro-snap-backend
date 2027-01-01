const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AiBudgetError, budgetConfig, monthKey, costMicros, prepareBudgetRequest,
  actualCost, reserveSpend, settleSpend,
} = require('../ai_spend_budget');

function fakeStore() {
  const docs = new Map();
  let queue = Promise.resolve();
  const db = {
    collection: name => ({ doc: id => name + '/' + id }),
    runTransaction: fn => {
      const result = queue.then(() => fn({
        get: async ref => ({ exists: docs.has(ref), data: () => docs.get(ref) }),
        set: (ref, data) => docs.set(ref, structuredClone(data)),
      }));
      queue = result.catch(() => {});
      return result;
    },
  };
  return { docs, isEnabled: () => true, getDb: () => db };
}

test('budget is shared, capped below 100 INR, and month follows IST', () => {
  assert.equal(budgetConfig('gemini-3.5-flash-lite', { AI_MONTHLY_BUDGET_INR: '150' }).capMicros, 99_000_000);
  assert.equal(budgetConfig('other', {}).input, null);
  assert.equal(monthKey(Date.parse('2026-01-31T18:29:59Z')), '2026-01');
  assert.equal(monthKey(Date.parse('2026-01-31T18:30:00Z')), '2026-02');
});

test('requests reserve costs and cap output for each operation', () => {
  const config = budgetConfig('gemini-3.5-flash-lite', {});
  for (const [op, limit] of Object.entries({ scan: 4096, recheck: 4096, chat: 1024, diet: 2048, text: 512 })) {
    const request = prepareBudgetRequest({ contents: [{ parts: [{ text: 'hello' }] }] }, op, config);
    assert.equal(request.body.generationConfig.maxOutputTokens, limit);
    assert.ok(request.reserve > 0);
  }
  const image = { inlineData: { mimeType: 'image/jpeg', data: 'abc' } };
  assert.throws(() => prepareBudgetRequest({ contents: [image, image] }, 'scan', config), AiBudgetError);
  assert.throws(() => prepareBudgetRequest({ contents: [image] }, 'chat', config), AiBudgetError);
  assert.throws(() => prepareBudgetRequest({ text: 'x'.repeat(65537) }, 'chat', config), AiBudgetError);
  assert.equal(actualCost(config, {}), null);
  assert.equal(actualCost(config, { promptTokenCount: 100, candidatesTokenCount: 10 }), costMicros(config, 100, 10));
});

test('concurrent features share a user cap and accounts and months remain separate', async () => {
  const store = fakeStore(), config = { capMicros: 100 };
  const now = Date.parse('2026-01-01T00:00:00Z');
  const results = await Promise.allSettled([
    reserveSpend(store, 'user-a', 60, config, now),
    reserveSpend(store, 'user-a', 60, config, now),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'ai_budget_reached');
  await reserveSpend(store, 'user-b', 100, config, now);
  const held = results.find(r => r.status === 'fulfilled').value;
  await settleSpend(store, held, 20);
  await settleSpend(store, held, 20);
  await reserveSpend(store, 'user-a', 80, config, now);
  await reserveSpend(store, 'user-a', 100, config, Date.parse('2026-02-01T00:00:00Z'));
  await settleSpend(store, held, 20);
  await assert.rejects(reserveSpend(store, 'user-a', 1, config, now), e => e.code === 'ai_budget_unavailable');
});

test('missing usage retains the hold as spend; outages fail closed', async () => {
  const store = fakeStore(), config = { capMicros: 100 };
  const held = await reserveSpend(store, 'user', 90, config);
  await settleSpend(store, held, null);
  await assert.rejects(reserveSpend(store, 'user', 11, config), e => e.code === 'ai_budget_reached');
  await assert.rejects(reserveSpend({ isEnabled: () => false }, 'user', 1, config),
    e => e.code === 'ai_budget_unavailable');
});

test('a higher actual charge is recorded and blocks subsequent requests', async () => {
  const store = fakeStore(), config = { capMicros: 100 };
  const held = await reserveSpend(store, 'user', 50, config);
  await settleSpend(store, held, 110);
  await assert.rejects(reserveSpend(store, 'user', 1, config), e => e.code === 'ai_budget_reached');
});

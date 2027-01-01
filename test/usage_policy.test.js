'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerTextLog } = require('../text_log');
const { registerFoodCatalog, fromOpenFoodFacts } = require('../food_catalog');

function response() {
  return { code: 200, body: null, status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }, sendStatus(code) { this.code = code; return this; } };
}
function routes() {
  const handlers = {};
  return { handlers, post(path, ...fns) { handlers[path] = fns.at(-1); },
    get(path, ...fns) { handlers[path] = fns.at(-1); } };
}

test('typed AI estimates share the scan counter and refund failures', async () => {
  const app = routes();
  let used = 7, calls = 0, fail = false;
  registerTextLog(app, {
    requireAuth() {}, rateLimit: () => () => {}, identityOf: () => ({ uid: 'u' }),
    entitlementsFor: async () => ({ subscribed: true }), istDayKey: () => '2026-12-28',
    istDayEndsAt: () => 'reset', SCAN_LIMIT_DAILY: 8,
    reserveScan: async () => used >= 8 ? { ok: false, used } : { ok: true, used: ++used },
    releaseScan: async () => { used--; },
    geminiGenerate: async () => {
      calls++;
      if (fail) throw new Error('offline');
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text:
        JSON.stringify({ name: 'Rice', calories: 130, protein: 3, carbs: 28, fat: 1, grams: 100 })
      }] } }] }) };
    },
  });
  const handle = app.handlers['/analyze/text'], req = { body: { description: 'rice' } };
  const ok = response(); await handle(req, ok);
  assert.equal(ok.body.scans_used, 8);
  const denied = response(); await handle(req, denied);
  assert.equal(denied.code, 403);
  assert.equal(calls, 1);
  used = 2; fail = true;
  const failed = response(); await handle(req, failed);
  assert.equal(failed.code, 503);
  assert.equal(used, 2);
});

test('barcode catalog uses database data without an AI reservation', async () => {
  const app = routes();
  registerFoodCatalog(app, { requireAuth() {}, rateLimit: () => () => {},
    identityOf: () => ({ uid: 'u' }), entitlementsFor: async () => ({ subscribed: true }) });
  const original = global.fetch;
  try {
    global.fetch = async () => ({ ok: true, json: async () => ({ status: 1, product: {
      product_name: 'Rice', brands: 'Example', nutriments: {
        'energy-kcal_100g': 130, proteins_100g: 3, carbohydrates_100g: 28, fat_100g: 1,
      },
    } }) });
    const res = response();
    await app.handlers['/food/barcode/:code']({ params: { code: '12345678' } }, res);
    assert.equal(res.body.food.name, 'Rice');
    assert.equal(res.body.food.calories, 130);
    assert.equal(fromOpenFoodFacts({ status: 0 }, '12345678'), null);
    assert.equal(fromOpenFoodFacts({ status: 1, product: { product_name: 'Unknown' } }, '12345678'), null);
  } finally { global.fetch = original; }
});

test('barcode catalog denies non-Pro before contacting providers', async () => {
  const app = routes();
  registerFoodCatalog(app, { requireAuth() {}, rateLimit: () => () => {},
    identityOf: () => ({ uid: 'u' }), entitlementsFor: async () => ({ subscribed: false }) });
  const res = response();
  await app.handlers['/food/barcode/:code']({ params: { code: '12345678' } }, res);
  assert.equal(res.code, 403);
  assert.equal(res.body.error, 'pro_required');
});

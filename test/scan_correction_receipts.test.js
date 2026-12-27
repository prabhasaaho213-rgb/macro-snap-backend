'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScanCorrectionReceipts, MAX_RECHECKS } = require('../scan_correction_receipts');
const { registerScanRoutes } = require('../routes/scan_routes');
const { parseScanCorrection, parseScanResponse, verifyScanCorrection } = require('../gemini_prompts');

function fakeFirestore() {
  const docs = new Map();
  const collection = { doc: (key) => ({
    key, set: async (value) => docs.set(key, value),
  }) };
  const db = {
    collection: () => collection,
    runTransaction: async (fn) => fn({
      get: async (ref) => ({ exists: docs.has(ref.key), data: () => docs.get(ref.key) }),
      update: (ref, value) => docs.set(ref.key, { ...docs.get(ref.key), ...value }),
    }),
  };
  return { isEnabled: () => true, getDb: () => db };
}

test('free rechecks are bound to the owner, photo, lifetime and attempt budget', async () => {
  let now = 1000;
  const receipts = createScanCorrectionReceipts(fakeFirestore(), () => now);
  const photo = Buffer.from('photo');
  const token = await receipts.issue('owner', photo);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(await receipts.claim(token, 'other', photo), false);
  assert.equal(await receipts.claim(token, 'owner', Buffer.from('other photo')), false);
  assert.equal(await receipts.claim('bad-token', 'owner', photo), false);
  for (let i = 0; i < MAX_RECHECKS; i++) assert.equal(await receipts.claim(token, 'owner', photo), true);
  assert.equal(await receipts.claim(token, 'owner', photo), false);
  await receipts.release(token, 'other');
  assert.equal(await receipts.claim(token, 'owner', photo), false);
  await receipts.release(token, 'owner');
  assert.equal(await receipts.claim(token, 'owner', photo), true);
  const expired = await receipts.issue('owner', photo);
  now += 60 * 60 * 1000;
  assert.equal(await receipts.claim(expired, 'owner', photo), false);
});

test('recheck works at the daily scan limit without reserving or recording a scan', async () => {
  const routes = {};
  const photo = Buffer.from('photo');
  let confidence = 0.9;
  let modelFails = false;
  let releases = 0;
  const unexpected = () => { throw new Error('A recheck must not spend a scan'); };
  registerScanRoutes({ post: (path, ...handlers) => { routes[path] = handlers.at(-1); } }, {
    MAX_DISHES: 12, SCAN_LIMIT_DAILY: 10,
    requireAuth: () => {}, rateLimit: () => {}, upload: { single: () => {} },
    identityOf: () => ({ uid: 'owner' }),
    entitlementsFor: async () => ({ subscribed: true, scans_used: 10, scan_day: '2026-12-27' }),
    reserveScan: unexpected, releaseScan: unexpected, recordScan: unexpected,
    correctionReceipts: {
      claim: async (token, uid, image) => token === 'receipt' && uid === 'owner' && image.equals(photo),
      release: async () => { releases++; },
    },
    prepareImage: async (image) => image,
    geminiGenerate: async () => {
      if (modelFails) throw new Error('model unavailable');
      return { ok: true, json: async () => ({ candidates: [{
        content: { parts: [{ text: JSON.stringify({ confidence, dishes: [{ name: 'Paneer' }] }) }] },
      }] }) };
    },
    parseScanCorrection, parseScanResponse, verifyScanCorrection, scanRequest: () => ({}),
    clampRange: (n) => n, cleanText: (s, fallback) => s || fallback,
    cleanSuitableFor: () => 'both', macrosFrom: () => ({}), normalizeIngredients: () => [],
    dishGramsFrom: () => 100, totalGramsFrom: () => 100, sendFailure: (_, __, e) => { throw e; },
  });
  const req = { file: { buffer: photo }, body: { item_name_correction: JSON.stringify({
    index: 0, name: 'Paneer', dishes: ['Tofu'], targetOnly: true, receipt: 'receipt',
  }) } };
  let status = 200;
  let body;
  const res = { status: (code) => { status = code; return res; }, json: (value) => { body = value; } };
  await routes['/analyze/recheck'](req, res);
  assert.equal(status, 200);
  assert.equal(body.scans_used, 10);
  assert.equal(body.correction_applied, true);
  assert.equal(body.dishes[0].name, 'Paneer');
  assert.equal(releases, 0);
  modelFails = true;
  await assert.rejects(() => routes['/analyze/recheck'](req, res), /model unavailable/);
  assert.equal(releases, 1);
  modelFails = false;
  confidence = 0.2;
  await routes['/analyze/recheck'](req, res);
  assert.equal(releases, 2);
  req.file.buffer = Buffer.from('different photo');
  await routes['/analyze/recheck'](req, res);
  assert.equal(status, 409);
});

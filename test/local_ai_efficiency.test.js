'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildLocalPlan } = require('../local_diet_planner');
const { referenceForDish, applyReferenceNutrition } = require('../food_reference');
const { answerLocalGuru } = require('../local_guru');
const { registerDietRoutes } = require('../routes/diet_routes');
const { registerChatRoutes } = require('../chat_routes');
const { usageConfig, usageEvent, summarizeUsage, recordLocalUsage } = require('../gemini_usage_dashboard');

test('local plans respect dietary choices and existing macro targets', () => {
  for (const diet of ['vegan', 'vegetarian', 'nonveg']) for (const variant of [0, 1, 2]) {
    const calories = 2200, protein = 112, fat = calories * .25 / 9;
    const carbs = (calories - 4 * protein - 9 * fat) / 4;
    const plan = buildLocalPlan({ wantsVeg: diet !== 'nonveg', wantsVegan: diet === 'vegan',
      calTarget: calories, proteinTarget: protein, carbTarget: carbs, fatTarget: fat, variant });
    assert.ok(plan, diet);
    assert.equal(plan.meals.length, 4);
    const total = key => plan.meals.reduce((sum, meal) => sum + meal[key], 0);
    assert.ok(Math.abs(total('calories') - calories) < calories * .05);
    assert.ok(Math.abs(total('protein_g') - protein) < 2);
    assert.ok(Math.abs(total('carbs_g') - carbs) < 2);
    assert.ok(Math.abs(total('fats_g') - fat) < 2);
    if (diet !== 'nonveg') assert.doesNotMatch(JSON.stringify(plan.meals), /chicken|salmon|egg/i);
    if (diet === 'vegan') assert.doesNotMatch(JSON.stringify(plan.meals), /yogurt|milk|cheese/i);
  }
  assert.equal(buildLocalPlan({ calTarget: 0 }), null);
});

test('reference nutrition only replaces explicit single-food matches', () => {
  const dish = { name: 'Cooked white rice', grams: 150, ingredients: [{ name: 'cooked white rice' }] };
  assert.equal(applyReferenceNutrition(dish), true);
  assert.equal(dish.calories_per_100g, 130);
  assert.equal(dish.fdc_id, 168878);
  assert.equal(dish.grams, 150);
  assert.equal(referenceForDish({ name: 'fried cooked white rice' }), null);
  assert.equal(referenceForDish({ name: 'cooked white rice',
    ingredients: [{ name: 'cooked white rice' }, { name: 'oil' }] }), null);
  assert.equal(referenceForDish({ name: 'cooked white rice', ingredients: [{ name: 'oil' }] }), null);
  assert.equal(referenceForDish({ name: 'rice' }), null);
  assert.equal(referenceForDish({ name: 'cooked salmon' }), null);
});

test('Guru answers only explicit snapshot questions', () => {
  const context = { targets: { protein_g: 110, calories: 2200 }, today: { protein_g: 72.5, calories: 1400 },
    water: { glasses: 3, goal: 6 }, habits: { completed: 2, due: 3 } };
  assert.equal(answerLocalGuru('How much protein do I have left today?', context), '37.5 g of protein remaining today.');
  assert.equal(answerLocalGuru('How many calories are left today?', context), '800 kcal remaining today.');
  assert.equal(answerLocalGuru('How much water have I drunk today?', context), 'You have logged 3 of 6 glasses of water today.');
  assert.equal(answerLocalGuru('How many habits did I complete today?', context), 'You have completed 2 of 3 habits due today.');
  assert.equal(answerLocalGuru('How much protein should I eat with kidney disease?', context), null);
  assert.equal(answerLocalGuru('How much protein do I have left today?', {}), null);
  assert.equal(answerLocalGuru('How much protein do I have left today?', { ...context, today: { protein_g: '0' } }), null);
});

function response() {
  const r = { code: 200, body: null, status(n) { this.code = n; return this; },
    json(body) { this.body = body; return this; } };
  return r;
}
function routes() {
  const handlers = {};
  return { handlers, post(path, ...fns) { handlers[path] = fns.at(-1); } };
}
const deps = {
  requireAuth() {}, rateLimit: () => () => {}, identityOf: () => ({ uid: 'test' }),
  entitlementsFor: async () => ({ subscribed: true }), reserveFeature: async () => ({ id: 1 }),
  refundDailyAi: async () => {}, refundMonthlyAi: async () => {}, sendFailure: (req, res, error) => res.status(500).json({ error: error.message }),
  geminiGenerate: async () => { throw new Error('unexpected Gemini call'); },
  trackLocalUsage: async () => {}, DIET_MONTHLY_LIMIT: 4, CHAT_DAILY_LIMIT: 3,
  NON_VEG_RE: /chicken|fish|egg/i, NON_VEGAN_RE: /chicken|fish|egg|milk/i,
  SafeError: Error, dietCheckText: p => JSON.stringify(p), dietPlanPrompt: () => '',
  CHAT_SYSTEM_PROMPT: '', guruContextBlock: () => '',
};

test('paid diet and Guru routes serve local results without calling Gemini', async () => {
  const app = routes(), tracked = [];
  const d = { ...deps, trackLocalUsage: async kind => tracked.push(kind) };
  registerDietRoutes(app, d);
  registerChatRoutes(app, d);
  const diet = response();
  await app.handlers['/generate-diet-plan']({ body: { weight: 70, height: 170, age: 25,
    gender: 'male', goal: 'maintain', activity: 'moderate', diet: 'vegetarian' } }, diet);
  assert.equal(diet.code, 200);
  assert.equal(diet.body.plan.meals.length, 4);
  const chat = response();
  await app.handlers['/chat']({ body: { message: 'How many calories are left today?', history: [{ role: 'user', text: 'hello' }],
    context: { targets: { calories: 2000 }, today: { calories: 700 } } } }, chat);
  assert.equal(chat.body.reply, '1300 kcal remaining today.');
  assert.deepEqual(tracked, ['diet', 'chat']);
});

test('diet route reserves the monthly allowance and refunds a failed generation', async () => {
  const app = routes();
  const reservations = [], refunds = [];
  registerDietRoutes(app, {
    ...deps,
    reserveFeature: async (_req, _res, kind, limit) => {
      const reservation = { kind, limit };
      reservations.push(reservation);
      return reservation;
    },
    refundMonthlyAi: async ({ reservation }) => refunds.push(reservation),
  });
  const req = { body: {
    weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain',
    activity: 'moderate', diet: 'vegetarian',
  } };
  const res = response();
  await app.handlers['/generate-diet-plan'](req, res);
  assert.equal(res.code, 200);
  assert.deepEqual(reservations, [{ kind: 'diet', limit: 4 }]);
  assert.equal(refunds.length, 0);
  registerDietRoutes(app, { ...deps,
    reserveFeature: async () => ({ kind: 'diet' }),
    trackLocalUsage: async () => { throw new Error('generation failed'); },
    refundMonthlyAi: async ({ reservation }) => refunds.push(reservation),
  });
  const failed = response();
  await app.handlers['/generate-diet-plan'](req, failed);
  assert.equal(failed.code, 500);
  assert.deepEqual(refunds, [{ kind: 'diet' }]);
});

test('usage reports distinguish local results and priced model calls', async () => {
  const config = usageConfig('gemini-3.5-flash-lite', {});
  const event = usageEvent(config, 'diet', 200, { promptTokenCount: 1000, candidatesTokenCount: 100 });
  let stored;
  const db = { isEnabled: () => true, getDb: () => ({ collection: () => ({
    doc: () => ({ set: async data => { stored = data; } }),
  }) }) };
  const now = Date.parse('2026-12-28T12:00:00Z');
  assert.equal(await recordLocalUsage(db, config, 'diet', now, n => n, 0), true);
  assert.deepEqual(stored.localResults, { diet: 1 });
  assert.equal(await recordLocalUsage(db, config, 'unknown', now, n => n, 0), false);
  const summary = summarizeUsage([{ day: '2026-12-28', localResults: { diet: 2 },
    operationUsage: { diet: { requests: 1, estimatedUsd: event.usd, inputTokens: 1000, outputTokens: 100 } } }], config, now);
  assert.equal(summary.current.localResults.diet, 2);
  assert.equal(summary.current.operationUsage.diet.estimatedUsd, event.usd);
});

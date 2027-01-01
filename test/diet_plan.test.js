'use strict';
// /generate-diet-plan diet-preference tests. Same zero-dep harness as
// payment.test.js: express and friends are stubbed through Module._load and
// the Gemini HTTP call is replaced with a canned fetch, so the handler's
// prompt construction and output verification are exercised directly.
//
// Run: node --test test/
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// ── express / multer / pg / sharp / dotenv fakes ────────────────────────
const routes = { get: {}, post: {}, delete: {} };
const appStub = {
  use: () => {},
  get: (p, ...fns) => { routes.get[p] = fns[fns.length - 1]; },
  post: (p, ...fns) => { routes.post[p] = fns[fns.length - 1]; },
  // DELETE routes are captured too: the meal-photo backup is deleted
  // with a DELETE request, and a stub without it cannot load server.js.
  delete: (p, ...fns) => { routes.delete[p] = fns[fns.length - 1]; },
  listen: () => {},
};
function express() { return appStub; }
express.json = () => (req, res, next) => next();
express.static = () => () => {};
function multer() { return { single: () => (req, res, next) => next() }; }
multer.memoryStorage = () => ({});
const pgStub = { Pool: class { query() { return { rows: [] }; } } };
const sharpStub = (buf) => {
  const chain = {
    rotate: () => chain,
    resize: () => chain,
    jpeg: () => ({ toBuffer: async () => buf }),
  };
  return chain;
};
// /generate-diet-plan is Pro-only, so the harness has to be able to produce a
// SUBSCRIBED user. entitlementsFor reads Firestore users/{uid}.subscribed, so
// the stub reports exactly that for the uids in `subscribedUids` (and an empty
// doc for everyone else, i.e. a free user).
const subscribedUids = new Set(['uidPro']);
const quotaDocs = new Map();
const firestoreStub = {
  init: () => true,
  isEnabled: () => true,
  resolveUid: async () => null,
  set: async () => true,
  del: async () => true,
  getDb: () => ({
    runTransaction: async fn => fn({
      get: async ref => ({ exists: quotaDocs.has(ref.id), data: () => quotaDocs.get(ref.id) }),
      set: (ref, data) => quotaDocs.set(ref.id, data),
    }),
    collection: () => ({
      doc: (id) => ({
        id,
        get: async () => {
          const subscribed = subscribedUids.has(id);
          return { exists: subscribed, data: () => (subscribed ? { subscribed: true } : {}) };
        },
      }),
    }),
  }),
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  switch (request) {
    case 'dotenv': return { config: () => ({}) };
    case 'express': return express;
    case 'multer': return multer;
    case 'sharp': return sharpStub;
    case 'pg': return pgStub;
    case 'razorpay': return { subscriptions: { create: async () => ({}) }, payments: { fetch: async () => ({}) } };
    case './firestore': return firestoreStub;
    // Exercise the Gemini fallback and its dietary validation independently
    // of the local planner, which has its own integration tests.
    case '../local_diet_planner': return { buildLocalPlan: () => null };
    default: return origLoad.apply(this, arguments);
  }
};

process.env.GEMINI_KEY = 'test-key';
delete process.env.DATABASE_URL;

// ── Fake Gemini: records every prompt, replies from a scripted queue ────
const gemini = { prompts: [], replies: [] };
const origFetch = global.fetch;
global.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  gemini.prompts.push(body.contents[0].parts[0].text);
  const reply = gemini.replies.shift();
  if (reply === undefined) throw new Error('no scripted Gemini reply left');
  return {
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }],
    }),
  };
};

require('../server.js'); // registers the routes
const handler = routes.post['/generate-diet-plan'];
assert.ok(handler, '/generate-diet-plan handler must be registered');

const vegPlan = {
  meals: [
    { name: 'Breakfast', time: '8:00 AM', description: '2 paneer parathas with curd', calories: 500, protein_g: 22, carbs_g: 60, fats_g: 18 },
    { name: 'Lunch', time: '1:00 PM', description: 'Dal tadka, rice, mixed veg sabzi, salad', calories: 650, protein_g: 20, carbs_g: 100, fats_g: 15 },
  ],
  water: '3 liters',
  tips: ['Add curd at lunch for probiotics'],
};
const meatPlan = JSON.parse(JSON.stringify(vegPlan));
meatPlan.meals[1].description = '1 cup chicken breast curry (150g chicken) with rice';
meatPlan.tips = ['Swap paneer for chicken to hit protein faster'];
const veganPlan = JSON.parse(JSON.stringify(vegPlan));
veganPlan.meals[0].description = 'Tofu scramble with roti and oat milk';
veganPlan.tips = ['Add lentils at lunch for protein'];

// Stands in for requireAuth: auth.js reads the caller's identity from
// `req.user`, so the harness sets verified claims directly. `user` defaults to
// a paying subscriber so the prompt tests below exercise the real path; the
// free-user 403 has its own test.
const PRO_USER = { uid: 'uidPro', email: 'pro@example.com', email_verified: true };
const FREE_USER = { uid: 'uidFree', email: 'free@example.com', email_verified: true };
function makeReq(body, user = PRO_USER) { return { body, user }; }
function makeRes() {
  const res = { statusCode: 200, payload: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (p) => { res.payload = p; return res; };
  return res;
}

beforeEach(() => {
  quotaDocs.clear();
  gemini.prompts.length = 0;
  gemini.replies.length = 0;
});

test('Pro can generate four diet plans per month and the fifth is blocked', async () => {
  const body = { weight: 70, height: 170, age: 25, gender: 'male',
    goal: 'maintain', activity: 'moderate', diet: 'vegetarian' };
  for (let i = 0; i < 4; i++) {
    gemini.replies.push(vegPlan);
    const res = makeRes();
    await handler(makeReq(body), res);
    assert.equal(res.statusCode, 200);
  }
  const blocked = makeRes();
  await handler(makeReq(body), blocked);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.payload.error, 'monthly_limit_reached');
  assert.equal(gemini.prompts.length, 4);
});

test('vegetarian request puts a strict vegetarian constraint in the prompt', async () => {
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(makeReq({ weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain', activity: 'moderate', diet: 'vegetarian' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(gemini.prompts.length, 1);
  assert.match(gemini.prompts[0], /STRICTLY VEGETARIAN/);
  assert.doesNotMatch(gemini.prompts[0], /NON-VEGETARIAN/);
});

test('vegan request asks for plant foods and accepts oat milk', async () => {
  gemini.replies.push(veganPlan);
  const res = makeRes();
  await handler(makeReq({ weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain', activity: 'moderate', diet: 'vegan' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(gemini.prompts.length, 1);
  assert.match(gemini.prompts[0], /STRICTLY VEGAN/);
});

test('vegan request retries a dairy-containing plan', async () => {
  gemini.replies.push(vegPlan, veganPlan);
  const res = makeRes();
  await handler(makeReq({ weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain', activity: 'moderate', diet: 'vegan' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(gemini.prompts.length, 2);
  assert.match(gemini.prompts[1], /paneer/);
});

test('a meat-containing plan is rejected and retried once, retry result is served', async () => {
  gemini.replies.push(meatPlan, vegPlan);
  const res = makeRes();
  await handler(makeReq({ weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain', activity: 'moderate', diet: 'vegetarian' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(gemini.prompts.length, 2, 'one violation must trigger exactly one retry');
  assert.match(gemini.prompts[1], /rejected/, 'retry prompt must name the rejection');
  assert.match(gemini.prompts[1], /chicken/, 'retry prompt must cite the offending item');
  assert.equal(res.payload.plan.meals[1].description, vegPlan.meals[1].description, 'the clean retry plan must be served');
});

test('two violating plans fail loudly instead of serving meat to a vegetarian', async () => {
  gemini.replies.push(meatPlan, meatPlan);
  const res = makeRes();
  await handler(makeReq({ weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain', activity: 'moderate', diet: 'vegetarian' }), res);
  assert.equal(res.statusCode, 500);
  assert.match(res.payload.error, /vegetarian plan/);
});

test('nonVegetarian request allows meat and skips the strict clause', async () => {
  gemini.replies.push(meatPlan);
  const res = makeRes();
  await handler(makeReq({ weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain', activity: 'moderate', diet: 'nonVegetarian' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(gemini.prompts.length, 1, 'no retry loop for non-veg');
  assert.match(gemini.prompts[0], /NON-VEGETARIAN/);
  assert.doesNotMatch(gemini.prompts[0], /STRICTLY VEGETARIAN/);
});

test('a missing diet field is treated as vegetarian (safe default)', async () => {
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(makeReq({ weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain', activity: 'moderate' }), res);
  assert.equal(res.statusCode, 200);
  assert.match(gemini.prompts[0], /STRICTLY VEGETARIAN/);
});

test('prompt demands inline plain-English glosses for Indian dish names', async () => {
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(makeReq({ weight: 70, height: 170, age: 25, gender: 'female', goal: 'loseWeight', activity: 'light', diet: 'vegetarian' }), res);
  assert.equal(res.statusCode, 200);
  assert.match(gemini.prompts[0], /simple English/);
  assert.match(gemini.prompts[0], /plain-English explanation in parentheses/);
  assert.match(gemini.prompts[0], /right after the term/);
});

test('a free user gets 403 pro_required and no Gemini call is made', async () => {
  // The loudest half of the paywall: the app hides the plan builder from a
  // free user, but the server must refuse even if that is bypassed — every
  // plan is a Gemini call we pay for.
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(
    makeReq({ weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain', activity: 'moderate', diet: 'vegetarian' }, FREE_USER),
    res
  );
  assert.equal(res.statusCode, 403);
  assert.equal(res.payload.error, 'pro_required');
  assert.equal(gemini.prompts.length, 0, 'a refused request must not cost a Gemini call');
});

test('a malformed request is still reported as malformed, not as Pro-gated', async () => {
  // Input validation runs before the entitlement check, matching /chat.
  const res = makeRes();
  await handler(makeReq({ height: 170, age: 25 }, FREE_USER), res);
  assert.equal(res.statusCode, 400);
  assert.equal(gemini.prompts.length, 0);
});

test('a subscribed user is not Pro-gated (the gate is not a blanket refusal)', async () => {
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(
    makeReq({ weight: 70, height: 170, age: 25, gender: 'male', goal: 'maintain', activity: 'moderate', diet: 'vegetarian' }, PRO_USER),
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(gemini.prompts.length, 1);
});

test('numbers outside a plausible range are refused before any Gemini call', async () => {
  // "abc", a 5 cm height and a negative weight all used to reach the BMR
  // arithmetic and come back as BMI NaN — one paid call per attempt.
  for (const body of [
    { weight: 'abc', height: 170, age: 25 },
    { weight: 70, height: 5, age: 25 },
    { weight: -70, height: 170, age: 25 },
    { weight: 70, height: 170, age: 250 },
  ]) {
    const res = makeRes();
    await handler(makeReq({ ...body, gender: 'male', goal: 'maintain', activity: 'moderate' }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.equal(res.payload.error, 'invalid_body');
  }
  assert.equal(gemini.prompts.length, 0, 'invalid input must not cost a Gemini call');
});

test('a deficit is never generated for an underweight user', async () => {
  // 40 kg at 180 cm is BMI 12.3. The app asks with a dialog; the server has to
  // hold the same 18.5 floor because the client is not the authority.
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(makeReq({ weight: 40, height: 180, age: 25, gender: 'male', goal: 'loseWeight', activity: 'moderate', diet: 'vegetarian' }), res);
  assert.equal(res.statusCode, 200);
  assert.match(gemini.prompts[0], /Goal: maintain/);
  assert.doesNotMatch(gemini.prompts[0], /Goal: loseWeight/);
  assert.equal(res.payload.targetCalories, res.payload.tdee, 'maintain means no deficit');
});

// ── Targets must equal what the app prints ──────────────────────────────
// The app shows its own DietProfile numbers above this plan and sends them to
// the user as "your targets", so the plan has to be built from the same
// figures. These pin the two that used to disagree.
test('protein uses the app\u2019s 1.8 g/kg on a loss goal', async () => {
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(
    makeReq({ weight: 70, height: 175, age: 30, gender: 'male', goal: 'loseWeight', activity: 'moderate', diet: 'vegetarian' }),
    res
  );
  assert.equal(res.payload.targetProtein, '126', '70 kg x 1.8 g/kg');
  assert.match(gemini.prompts[0], /Protein 126g/);
});

test('protein is capped at 180 g however heavy the user is', async () => {
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(
    makeReq({ weight: 110, height: 185, age: 30, gender: 'male', goal: 'gainMuscle', activity: 'active', diet: 'nonVegetarian' }),
    res
  );
  assert.equal(res.payload.targetProtein, '180', '110 kg x 2.2 would be 242 g');
});

test('a loss target never falls below the safe calorie floor', async () => {
  // 45 kg / 150 cm / 60 / sedentary woman: raw TDEE − 500 is around 400 kcal,
  // which the app refuses to show and the server used to hand to Gemini.
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(
    makeReq({ weight: 45, height: 150, age: 60, gender: 'female', goal: 'loseWeight', activity: 'sedentary', diet: 'vegetarian' }),
    res
  );
  assert.equal(res.payload.targetCalories, 1200);
});

test('the printed BMI decides the underweight guard, not the raw value', async () => {
  // BMI 18.47 prints "18.5", which the app allows for a loss goal. A raw
  // compare would quietly downgrade this to maintain and hand back a surplus.
  gemini.replies.push(vegPlan);
  const res = makeRes();
  await handler(
    makeReq({ weight: 53.38, height: 170, age: 30, gender: 'male', goal: 'loseWeight', activity: 'sedentary', diet: 'vegetarian' }),
    res
  );
  assert.equal(res.payload.bmi, '18.5');
  assert.ok(res.payload.targetCalories < res.payload.tdee, 'a loss goal must stay a deficit');
});

test('restored after tests', () => { global.fetch = origFetch; });

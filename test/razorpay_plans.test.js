'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { matchesPlan } = require('../payment_routes');

test('existing Razorpay plans match regardless of name capitalization', () => {
  const monthly = { period: 'monthly', interval: 1,
    item: { name: 'MacroSnap Pro Monthly', amount: 9900, currency: 'INR' } };
  const yearly = { period: 'yearly', interval: 1,
    item: { name: 'MacroSnap Pro Yearly', amount: 99900, currency: 'INR' } };
  assert.equal(matchesPlan(monthly, 'monthly'), true);
  assert.equal(matchesPlan(yearly, 'yearly'), true);
  assert.equal(matchesPlan(monthly, 'yearly'), false);
  assert.equal(matchesPlan({ ...monthly, item: { ...monthly.item, amount: 100 } }, 'monthly'), false);
  assert.equal(matchesPlan({ ...monthly, item: { ...monthly.item, currency: 'USD' } }, 'monthly'), false);
  assert.equal(matchesPlan(null, 'monthly'), false);
});

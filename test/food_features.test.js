const test = require('node:test');
const assert = require('node:assert/strict');
const { fromUsda } = require('../food_catalog');
const { validEstimate } = require('../text_log');

test('USDA requires an exact barcode and valid per-100g nutrients', () => {
  const food = { gtinUpc: '00123456789012', description: 'Oats', foodNutrients: [
    { nutrientId: 1008, unitName: 'KCAL', value: 380 },
    { nutrientId: 1003, unitName: 'G', value: 13 },
    { nutrientId: 1005, unitName: 'G', value: 67 },
    { nutrientId: 1004, unitName: 'G', value: 7 },
  ] };
  assert.equal(fromUsda(food, '123456789012').calories, 380);
  assert.equal(fromUsda(food, '123456789013'), null);
  assert.equal(fromUsda({ ...food, foodNutrients: [] }, '123456789012'), null);
});

test('text estimates reject impossible or missing macros', () => {
  const estimate = { name: 'Toast', grams: 100, calories: 250, protein: 8, carbs: 45, fat: 4 };
  assert.equal(validEstimate(estimate), true);
  assert.equal(validEstimate({ ...estimate, protein: 200 }), false);
  assert.equal(validEstimate({ ...estimate, grams: 0 }), false);
});

test('food evaluation reports failures and excludes zero calories from percentage error', () => {
  const { score } = require('../tools/evaluate_food');
  const result = score([
    { cuisine: 'US', name: 'Toast', predictedNames: ['toast'], calories: 100, predictedCalories: 120 },
    { cuisine: 'US', name: 'Water', predictedNames: ['water'], calories: 0, predictedCalories: 0 },
    { cuisine: 'US', name: 'Soup', calories: 50, error: 'timeout' },
  ]).US;
  assert.equal(result.failures, 1);
  assert.equal(result.nameMatchRate, 2 / 3);
  assert.equal(result.calorieMAE, 10);
  assert.equal(result.calorieMAPE, 20);
});

test('text estimates respect stored serving and macro limits', () => {
  const estimate = { name: 'Soup', grams: 1500, calories: 600, protein: 20, carbs: 80, fat: 10 };
  assert.equal(validEstimate(estimate), true);
  assert.equal(validEstimate({ ...estimate, grams: 5001 }), false);
  assert.equal(validEstimate({ ...estimate, protein: 1001 }), false);
});

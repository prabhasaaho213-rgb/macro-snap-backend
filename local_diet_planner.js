'use strict';
const { foods } = require('./food_reference');
const { randomInt } = require('node:crypto');

// Components are weighed as served. Fixed produce plus three adjustable
// ingredients are fitted to the app's existing daily macro targets.
const labels = {
  rice: 'cooked white rice', brown_rice: 'cooked brown rice', quinoa: 'cooked quinoa',
  lentils: 'cooked lentils', chickpeas: 'boiled chickpeas', tofu: 'plain firm tofu',
  soybeans: 'boiled green soybeans', chicken: 'roasted chicken breast',
  salmon: 'cooked salmon', egg: 'hard-boiled egg', yogurt: 'plain nonfat Greek yogurt',
  oats: 'oatmeal cooked in water', bread: 'whole-wheat bread', potato: 'boiled potatoes',
  broccoli: 'cooked broccoli', spinach: 'cooked spinach', carrot: 'cooked carrots',
  banana: 'banana', apple: 'apple', peanut_butter: 'peanut butter',
  walnuts: 'walnuts', olive_oil: 'olive oil', avocado: 'avocado',
};
const meals = [
  { name: 'Breakfast', time: '8:00 AM', fraction: .25, produce: 'banana', grams: 80 },
  { name: 'Lunch', time: '1:00 PM', fraction: .30, produce: 'broccoli', grams: 100 },
  { name: 'Snack', time: '4:00 PM', fraction: .15, produce: 'apple', grams: 80 },
  { name: 'Dinner', time: '7:00 PM', fraction: .30, produce: 'spinach', grams: 100 },
];
const breakfast = {
  vegan: [['tofu', 'bread', 'avocado'], ['soybeans', 'bread', 'avocado']],
  vegetarian: [['yogurt', 'oats', 'peanut_butter'], ['yogurt', 'bread', 'peanut_butter']],
  nonveg: [['yogurt', 'oats', 'peanut_butter'], ['egg', 'bread', 'avocado']],
};
const main = {
  vegan: [['tofu', 'rice', 'olive_oil'], ['soybeans', 'rice', 'olive_oil'], ['tofu', 'quinoa', 'olive_oil']],
  vegetarian: [['lentils', 'rice', 'olive_oil'], ['tofu', 'rice', 'olive_oil'], ['yogurt', 'rice', 'olive_oil']],
  nonveg: [['chicken', 'rice', 'olive_oil'], ['salmon', 'potato', 'olive_oil'], ['chicken', 'quinoa', 'olive_oil']],
};
function nutrients(key) { return foods[key].per100g; }
function vector(key) {
  const n = nutrients(key);
  return [n.protein / 100, n.carbs / 100, n.fat / 100];
}
function solve(columns, target) {
  const m = target.map((v, row) => [...columns.map(c => c[row]), v]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    if (Math.abs(m[pivot][col]) < 1e-8) return null;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const d = m[col][col];
    for (let j = col; j < 4; j++) m[col][j] /= d;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = m[r][col];
      for (let j = col; j < 4; j++) m[r][j] -= f * m[col][j];
    }
  }
  return m.map(r => r[3]);
}
function buildLocalPlan({ wantsVeg, wantsVegan, calTarget, proteinTarget, carbTarget, fatTarget,
  variant = randomInt(3) }) {
  const targets = [proteinTarget, carbTarget, fatTarget];
  if (![calTarget, ...targets].every(n => Number.isFinite(n) && n > 0)) return null;
  const diet = wantsVegan ? 'vegan' : wantsVeg ? 'vegetarian' : 'nonveg';
  const result = [];
  for (const [mealIndex, meal] of meals.entries()) {
    const options = meal.name === 'Breakfast' || meal.name === 'Snack' ? breakfast[diet] : main[diet];
    const fixed = vector(meal.produce);
    let chosen = null;
    for (let optionIndex = 0; optionIndex < options.length; optionIndex++) {
      const keys = options[(optionIndex + variant + mealIndex) % options.length];
      const amounts = solve(keys.map(vector), targets.map((v, i) => v * meal.fraction - fixed[i] * meal.grams));
      if (!amounts) continue;
      const grams = amounts.map(Math.round);
      // Reject unrealistic or negative servings instead of inventing nutrition.
      const max = keys.map(k => k === 'olive_oil' ? 30 :
        k === 'peanut_butter' || k === 'avocado' ? 180 :
          k === 'oats' ? 800 : k === 'rice' || k === 'quinoa' ? 600 : 400);
      if (grams.some((g, i) => !Number.isFinite(g) || g < 0 || g > max[i])) continue;
      const parts = keys.map((key, i) => ({ key, grams: grams[i] })).concat({ key: meal.produce, grams: meal.grams })
        .filter(p => p.grams > 0);
      const total = { calories: 0, protein: 0, carbs: 0, fat: 0 };
      for (const part of parts) for (const k of Object.keys(total)) total[k] += nutrients(part.key)[k] * part.grams / 100;
      if (Math.abs(total.calories - calTarget * meal.fraction) > calTarget * meal.fraction * .15) continue;
      chosen = {
        name: meal.name, time: meal.time,
        description: parts.map(p => p.grams + ' g ' + labels[p.key]).join(', '),
        calories: Math.round(total.calories), protein_g: Math.round(total.protein * 10) / 10,
        carbs_g: Math.round(total.carbs * 10) / 10, fats_g: Math.round(total.fat * 10) / 10,
      };
      break;
    }
    if (!chosen) return null;
    result.push(chosen);
  }
  return {
    meals: result,
    water: 'Drink water regularly and adjust to thirst, activity and any medical guidance.',
    tips: ['Weights are for the listed foods as served.', 'Adjust portions for your needs and check packaged food labels.',
      'These are estimated portions; consult a dietitian for medical dietary requirements.'],
  };
}
module.exports = { buildLocalPlan };

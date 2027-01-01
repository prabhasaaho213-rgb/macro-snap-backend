'use strict';

// Conservative exact matches to USDA SR Legacy entries. Preparation matters.
// Mixed dishes and unspecified preparations remain model estimates.
const foods = require('./data/usda_sr_reference.json');
const aliases = {
  rice: ['cooked white rice', 'plain cooked white rice'],
  brown_rice: ['cooked brown rice'],
  quinoa: ['cooked quinoa'],
  lentils: ['cooked lentils', 'boiled lentils'],
  chickpeas: ['boiled chickpeas', 'cooked chickpeas'],
  kidney_beans: ['cooked kidney beans', 'boiled kidney beans'],
  black_beans: ['cooked black beans'],
  chicken: ['cooked chicken breast', 'roasted chicken breast'],
  salmon: ['cooked salmon', 'roasted salmon'],
  egg: ['hard boiled egg', 'boiled egg'],
  tofu: ['plain raw firm tofu'],
  soybeans: ['boiled green soybeans', 'cooked green soybeans'],
  yogurt: ['plain nonfat greek yogurt', 'nonfat plain greek yogurt'],
  milk: ['1% milk', 'low fat 1% milk'],
  whole_milk: ['whole milk', 'plain whole milk'],
  oats: ['plain cooked oatmeal', 'cooked oatmeal'],
  bread: ['whole wheat bread'],
  potato: ['boiled potato', 'boiled potatoes'],
  broccoli: ['cooked broccoli', 'boiled broccoli'],
  carrot: ['cooked carrots', 'boiled carrots'],
  spinach: ['cooked spinach', 'boiled spinach'],
  peas: ['cooked green peas'],
  banana: ['banana', 'raw banana'],
  apple: ['raw apple', 'apple with skin'],
  peanut_butter: ['plain peanut butter'],
  walnuts: ['plain walnuts'],
  olive_oil: ['olive oil'],
  avocado: ['raw avocado', 'avocado'],
};
function normalizeName(s) {
  return typeof s === 'string' ? s.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}
const lookup = new Map(Object.entries(aliases).flatMap(([key, names]) =>
  names.map(name => [normalizeName(name), key])));
function referenceForDish(dish) {
  if (!dish || typeof dish !== 'object') return null;
  // Any explicit additional component makes the entry a mixed dish.
  const ingredients = Array.isArray(dish.ingredients) ? dish.ingredients : [];
  if (ingredients.length > 1) return null;
  const key = lookup.get(normalizeName(dish.name));
  if (!key || !foods[key]) return null;
  // The app's scan response expects all six values. A missing USDA nutrient
  // is unknown, so keep the model estimate instead of treating it as zero.
  if (['calories', 'protein', 'carbs', 'fat', 'fiber', 'sugar']
    .some(nutrient => !Number.isFinite(foods[key].per100g[nutrient]))) return null;
  if (ingredients.length === 1) {
    const name = normalizeName(ingredients[0]?.name);
    if (lookup.get(name) !== key) return null;
  }
  return foods[key];
}
function applyReferenceNutrition(dish) {
  const reference = referenceForDish(dish);
  if (!reference) return false;
  const n = reference.per100g;
  Object.assign(dish, {
    calories_per_100g: n.calories, protein_g_per_100g: n.protein,
    carbs_g_per_100g: n.carbs, fats_g_per_100g: n.fat,
    fiber_g_per_100g: n.fiber, sugar_g_per_100g: n.sugar,
    nutrition_source: 'usda_sr_legacy', fdc_id: reference.fdcId,
  });
  return true;
}
// Keep the prompt short. Other aliases can still use the reference when the
// model returns a full estimate.
const referenceNames = ['rice', 'brown_rice', 'quinoa', 'lentils', 'chickpeas',
  'chicken', 'egg', 'yogurt', 'oats', 'potato', 'broccoli', 'banana']
  .map(key => aliases[key][0]);
module.exports = { foods, referenceForDish, applyReferenceNutrition, referenceNames };

'use strict';

// Only answer narrowly phrased personal tracking questions from the supplied
// snapshot. All other requests retain the normal Guru flow.
function number(value, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}
function answerLocalGuru(message, context) {
  if (typeof message !== 'string' || !context || typeof context !== 'object') return null;
  const q = message.toLowerCase().trim().replace(/[?!.]+$/, '').replace(/\s+/g, ' ');
  const fields = [
    [/^(?:how many|how much) (?:calories|kcal) (?:do i have left|are left|remaining)(?: today)?$/, 'calories', 'kcal', 100000],
    [/^(?:how much) (?:protein) (?:do i have left|is left|remaining)(?: today)?$/, 'protein_g', 'g of protein', 5000],
    [/^(?:how many|how much) (?:carbs|carbohydrates) (?:do i have left|are left|remaining)(?: today)?$/, 'carbs_g', 'g of carbs', 5000],
    [/^(?:how much|how many) (?:fat|fats) (?:do i have left|is left|are left|remaining)(?: today)?$/, 'fats_g', 'g of fat', 5000],
  ];
  for (const [pattern, key, unit, max] of fields) {
    if (!pattern.test(q)) continue;
    const target = number(context.targets?.[key], max);
    const eaten = number(context.today?.[key], max);
    if (target == null || eaten == null) return null;
    return Math.round(Math.max(0, target - eaten) * 10) / 10 + ' ' + unit + ' remaining today.';
  }
  if (/^(?:how much water (?:have i (?:drunk|had)|did i drink)|how many (?:glasses of water|water glasses) (?:have i (?:had|drunk)|did i drink))(?: today)?$/.test(q)) {
    const glasses = number(context.water?.glasses, 100);
    const goal = number(context.water?.goal, 100);
    if (glasses == null || goal == null) return null;
    return 'You have logged ' + glasses + ' of ' + goal + ' glasses of water today.';
  }
  if (/^how many habits (?:have i completed|did i complete)(?: today)?$/.test(q)) {
    const done = number(context.habits?.completed, 500);
    const due = number(context.habits?.due, 500);
    if (done == null || due == null || done > due) return null;
    return 'You have completed ' + done + ' of ' + due + ' habits due today.';
  }
  return null;
}
module.exports = { answerLocalGuru };

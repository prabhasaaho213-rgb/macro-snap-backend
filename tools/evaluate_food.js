// Run only with licensed, consented photos and explicit --run approval.
require('dotenv').config();
const fs = require('fs/promises');
const path = require('path');
const sharp = require('sharp');
const { scanRequest, parseScanResponse } = require('../gemini_prompts');

const normalize = (s) => String(s || '').normalize('NFKD').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function score(rows) {
  const groups = {};
  for (const r of rows) {
    const g = groups[r.cuisine] ||= { total: 0, failed: 0, identified: 0, calorieN: 0, absolute: 0, relative: 0, relativeN: 0 };
    g.total++;
    if (r.error) { g.failed++; continue; }
    const expected = [r.name, ...(r.aliases || [])].map(normalize);
    if ((r.predictedNames || []).some((n) => expected.includes(normalize(n)))) g.identified++;
    if (Number.isFinite(r.calories) && Number.isFinite(r.predictedCalories)) {
      const error = Math.abs(r.predictedCalories - r.calories);
      g.calorieN++; g.absolute += error;
      if (r.calories > 0) { g.relativeN++; g.relative += error / r.calories; }
    }
  }
  return Object.fromEntries(Object.entries(groups).map(([name, g]) => [name, {
    samples: g.total, failures: g.failed, nameMatchRate: g.identified / g.total,
    calorieMAE: g.calorieN ? g.absolute / g.calorieN : null,
    calorieMAPE: g.relativeN ? 100 * g.relative / g.relativeN : null,
    calorieSamples: g.calorieN,
  }]));
}

async function main() {
  const [mode, manifest, output] = process.argv.slice(2);
  if (!['--run', '--score'].includes(mode) || !manifest || !output) {
    throw new Error('Usage: node tools/evaluate_food.js --run manifest.json output.jsonl OR --score output.jsonl report.json');
  }
  if (mode === '--score') {
    const rows = (await fs.readFile(manifest, 'utf8')).split(/\r?\n/).filter(Boolean).map(JSON.parse);
    const report = JSON.stringify(score(rows), null, 2);
    await fs.writeFile(output, report); console.log(report); return;
  }
  if (!process.env.GEMINI_KEY) throw new Error('GEMINI_KEY is required');
  const samples = JSON.parse(await fs.readFile(manifest, 'utf8'));
  if (!Array.isArray(samples) || !samples.length || samples.some((s) =>
    !s.id || !s.image || !s.name || !s.cuisine || !Number.isFinite(s.calories) || s.calories < 0) ||
    new Set(samples.map((s) => s.id)).size !== samples.length) throw new Error('Invalid manifest');
  // Refuse to overwrite a prior run or silently incur duplicate API costs.
  const file = await fs.open(output, 'wx');
  const rows = [];
  try {
    for (const sample of samples) {
      const base = { id: sample.id, cuisine: sample.cuisine, name: sample.name,
        aliases: sample.aliases || [], calories: sample.calories };
      let row;
      try {
        const image = await sharp(path.resolve(path.dirname(manifest), sample.image))
          .rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
        const version = process.env.GEMINI_API_VERSION || 'v1';
        const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
        const response = await fetch('https://generativelanguage.googleapis.com/' + version +
          '/models/' + model + ':generateContent', { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_KEY },
          body: JSON.stringify(scanRequest(image.toString('base64'))),
          signal: AbortSignal.timeout(Number(process.env.GEMINI_TIMEOUT_MS) || 45000) });
        if (!response.ok) throw new Error('API status ' + response.status);
        const scan = parseScanResponse(await response.json());
        if (!Array.isArray(scan.dishes) || !scan.dishes.length) throw new Error('No dishes');
        const predictedCalories = scan.dishes.reduce((sum, d) => {
          if (!Number.isFinite(d.grams) || !Number.isFinite(d.calories_per_100g)) throw new Error('Invalid nutrition');
          return sum + d.grams * d.calories_per_100g / 100;
        }, 0);
        row = { ...base, predictedNames: scan.dishes.map((d) => d.name), predictedCalories };
      } catch (err) { row = { ...base, error: String(err.message).slice(0, 100) }; }
      rows.push(row);
      await file.write(JSON.stringify(row) + '\n');
    }
  } finally { await file.close(); }
  console.log(JSON.stringify(score(rows), null, 2));
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
module.exports = { score };

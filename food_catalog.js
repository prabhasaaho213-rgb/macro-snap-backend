const GTIN = /^\d{8,14}$/;
const normalized = (s) => String(s).replace(/^0+/, '');

function fromUsda(food, barcode) {
  if (!food.gtinUpc || normalized(food.gtinUpc) !== normalized(barcode)) return null;
  const nutrients = new Map((food.foodNutrients || []).map((n) => [n.nutrientId, n]));
  const value = (id, unit) => {
    const n = nutrients.get(id);
    const v = Number(n?.value);
    return n && String(n.unitName).toUpperCase() === unit && Number.isFinite(v) && v >= 0 ? v : null;
  };
  const kcal = value(1008, 'KCAL');
  const protein = value(1003, 'G');
  const carbs = value(1005, 'G');
  const fat = value(1004, 'G');
  if (!food.description || kcal == null || kcal > 900 ||
      [protein, carbs, fat].some((v) => v == null || v > 100)) return null;
  return { barcode, name: food.description, brand: food.brandName || food.brandOwner || '',
    calories: kcal, protein, carbs, fat, fiber: value(1079, 'G') || 0,
    sugar: value(2000, 'G') || 0, source: 'USDA FoodData Central' };
}

function fromOpenFoodFacts(data, barcode) {
  if (Number(data?.status) !== 1 || !data.product) return null;
  const p = data.product;
  const name = typeof p.product_name === 'string' ? p.product_name.trim() : '';
  if (!name) return null;
  const n = p.nutriments || {};
  const value = (v, max) => {
    if (v == null || v === '') return null;
    const x = Number(v);
    return Number.isFinite(x) && x >= 0 && x <= max ? x : null;
  };
  const protein = value(n.proteins_100g, 100);
  const carbs = value(n.carbohydrates_100g, 100);
  const fat = value(n.fat_100g, 100);
  const kcal = value(n['energy-kcal_100g'], 900) ??
    value(n.energy_100g == null ? null : Number(n.energy_100g) / 4.184, 900);
  if ([kcal, protein, carbs, fat].every(x => x == null)) return null;
  return { barcode, name, brand: String(p.brands || '').split(',')[0].trim(),
    calories: kcal ?? (protein || 0) * 4 + (carbs || 0) * 4 + (fat || 0) * 9,
    protein: protein || 0, carbs: carbs || 0, fat: fat || 0,
    fiber: value(n.fiber_100g, 100) || 0, sugar: value(n.sugars_100g, 100) || 0,
    source: 'Open Food Facts' };
}

function registerFoodCatalog(app, { requireAuth, rateLimit, firestore, identityOf, entitlementsFor }) {
  app.get('/food/barcode/:code', requireAuth, rateLimit('/food/barcode'), async (req, res) => {
    const code = req.params.code;
    if (!GTIN.test(code)) return res.status(400).json({ error: 'Invalid barcode' });
    try {
      if (!(await entitlementsFor(identityOf(req))).subscribed) {
        return res.status(403).json({ error: 'pro_required' });
      }
    } catch (_) { return res.status(503).json({ error: 'Catalog unavailable' }); }
    let offFailed = false;
    try {
      const off = await fetch('https://world.openfoodfacts.org/api/v2/product/' + code +
        '.json?fields=product_name,brands,nutriments', {
        headers: { 'User-Agent': 'MacroSnap (macrosnap7@gmail.com)', Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
      if (!off.ok) throw new Error('Open Food Facts request failed');
      const food = fromOpenFoodFacts(await off.json(), code);
      if (food) return res.json({ food });
    } catch (_) { offFailed = true; }
    if (!process.env.USDA_FDC_API_KEY) {
      return offFailed ? res.status(503).json({ error: 'Catalog unavailable' }) : res.json({ food: null });
    }
    try {
      const url = new URL('https://api.nal.usda.gov/fdc/v1/foods/search');
      url.searchParams.set('api_key', process.env.USDA_FDC_API_KEY);
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: code, dataType: ['Branded'], pageSize: 20 }),
        signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('USDA request failed');
      const data = await response.json();
      const food = (data.foods || []).map((item) => fromUsda(item, code)).find(Boolean);
      return res.json({ food: food || null });
    } catch (_) { return res.status(503).json({ error: 'Catalog unavailable' }); }
  });
  app.post('/food/submissions', requireAuth, rateLimit('/food/submissions'), async (req, res) => {
    const { barcode, name, brand = '', calories, protein, carbs, fat } = req.body || {};
    const valid = (n, max) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= max;
    if (!GTIN.test(barcode || '') || typeof name !== 'string' || !name.trim() || name.length > 120 ||
        typeof brand !== 'string' || brand.length > 120 || !valid(calories, 900) ||
        ![protein, carbs, fat].every((v) => valid(v, 100))) {
      return res.status(400).json({ error: 'Invalid product information' });
    }
    if (!firestore.isEnabled()) return res.sendStatus(503);
    try {
      await firestore.getDb().collection('foodSubmissions').doc().set({
        barcode, name: name.trim(), brand: brand.trim(), calories, protein, carbs, fat,
        submittedBy: identityOf(req).uid, createdAt: new Date().toISOString(), status: 'pending',
      });
      return res.status(201).json({ submitted: true });
    } catch (_) { return res.sendStatus(503); }
  });
}
module.exports = { registerFoodCatalog, fromUsda, fromOpenFoodFacts };

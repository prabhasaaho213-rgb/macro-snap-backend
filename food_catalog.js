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

function registerFoodCatalog(app, { requireAuth, rateLimit, firestore, identityOf }) {
  app.get('/food/barcode/:code', requireAuth, rateLimit('/food/barcode'), async (req, res) => {
    const code = req.params.code;
    if (!GTIN.test(code)) return res.status(400).json({ error: 'Invalid barcode' });
    if (!process.env.USDA_FDC_API_KEY) return res.status(503).json({ error: 'Catalog unavailable' });
    try {
      const url = new URL('https://api.nal.usda.gov/fdc/v1/foods/search');
      url.searchParams.set('api_key', process.env.USDA_FDC_API_KEY);
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: code, dataType: ['Branded'], pageSize: 20 }),
        signal: AbortSignal.timeout(8000) });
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
module.exports = { registerFoodCatalog, fromUsda };

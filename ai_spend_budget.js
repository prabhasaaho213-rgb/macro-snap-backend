'use strict';
const { createHash, randomUUID } = require('node:crypto');

const MICRO = 1_000_000;
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const OUTPUT_LIMITS = Object.freeze({ scan: 4096, recheck: 4096, chat: 1024, diet: 2048, text: 512 });

class AiBudgetError extends Error {
  constructor(unavailable = false) {
    super(unavailable ? 'AI usage is temporarily unavailable. Please try again later.' :
      'Your monthly AI allowance has been reached. Local features remain available.');
    this.code = unavailable ? 'ai_budget_unavailable' : 'ai_budget_reached';
    this.status = unavailable ? 503 : 429;
  }
}

function positive(value) {
  const n = Number(value);
  return value != null && value !== '' && Number.isFinite(n) && n > 0 ? n : null;
}
function budgetConfig(model, env = process.env) {
  const defaults = model === DEFAULT_MODEL;
  const input = positive(env.GEMINI_INPUT_USD_PER_MILLION) ?? (defaults ? .30 : null);
  const output = positive(env.GEMINI_OUTPUT_USD_PER_MILLION) ?? (defaults ? 2.50 : null);
  // Keep the configured ceiling below ₹100. USD conversion and the buffer
  // are conservative estimates, not a provider billing guarantee.
  const cap = Math.min(positive(env.AI_MONTHLY_BUDGET_INR) ?? 99, 99);
  const usdInr = positive(env.AI_BUDGET_USD_INR) ?? 100;
  return { input, output, capMicros: Math.floor(cap * MICRO), usdInr };
}
function monthKey(now = Date.now()) {
  return new Date(now + 330 * 60_000).toISOString().slice(0, 7);
}
function costMicros(config, input, output) {
  if (!config.input || !config.output || !Number.isFinite(input) || !Number.isFinite(output) ||
      input < 0 || output < 0) return null;
  return Math.ceil((input * config.input + output * config.output) * config.usdInr * 1.2);
}
// Limit output and bound the request shape used by our own routes. Count UTF-8
// text/schema bytes conservatively and allow 16,384 input tokens per resized
// image. Actual provider tokenization can differ, so reconcile every response.
function prepareBudgetRequest(body, operation, config) {
  const limit = OUTPUT_LIMITS[operation];
  if (!limit || !config.input || !config.output || !body || typeof body !== 'object' || body.tools) {
    throw new AiBudgetError(true);
  }
  let images = 0;
  const copy = JSON.parse(JSON.stringify(body, (key, value) => {
    if (key === 'inlineData') {
      if (!value || value.mimeType !== 'image/jpeg' || typeof value.data !== 'string') throw new AiBudgetError(true);
      images++;
      return { mimeType: value.mimeType };
    }
    if (key === 'fileData' || key === 'functionCall' || key === 'functionResponse') throw new AiBudgetError(true);
    return value;
  }));
  if (images > 1 || (images && operation !== 'scan' && operation !== 'recheck')) throw new AiBudgetError(true);
  const bytes = Buffer.byteLength(JSON.stringify(copy), 'utf8');
  if (bytes > 65536) throw new AiBudgetError(true);
  const estimatedInput = bytes + 1024 + images * 16384;
  const reserve = costMicros(config, estimatedInput, limit);
  if (!Number.isSafeInteger(reserve) || reserve <= 0) throw new AiBudgetError(true);
  return { body: { ...body, generationConfig: { ...body.generationConfig, maxOutputTokens: limit } }, reserve };
}
function actualCost(config, metadata) {
  if (!metadata || !Number.isFinite(metadata.promptTokenCount) ||
      (!Number.isFinite(metadata.candidatesTokenCount) && !Number.isFinite(metadata.thoughtsTokenCount))) return null;
  return costMicros(config, metadata.promptTokenCount,
    (metadata.candidatesTokenCount || 0) + (metadata.thoughtsTokenCount || 0));
}
function refFor(firestore, uid) {
  if (!firestore.isEnabled() || typeof uid !== 'string' || !uid || uid.length > 256) throw new AiBudgetError(true);
  const hash = createHash('sha256').update(uid).digest('hex');
  return firestore.getDb().collection('aiMonthlySpend').doc(hash);
}
async function reserveSpend(firestore, uid, amount, config, now = Date.now()) {
  if (!Number.isSafeInteger(amount) || amount <= 0 || !config.capMicros) throw new AiBudgetError(true);
  const month = monthKey(now), id = randomUUID();
  try {
    const ref = refFor(firestore, uid);
    await firestore.getDb().runTransaction(async tx => {
      const snap = await tx.get(ref);
      const saved = snap.exists ? snap.data() : {};
      if (saved.month && saved.month > month) throw new AiBudgetError(true);
      const data = saved.month === month ? saved : {};
      const spent = data.spentMicros || 0, pending = data.pending || {};
      const held = Object.values(pending).reduce((sum, n) => sum + n, 0);
      if (!Number.isSafeInteger(spent) || spent < 0 || !Number.isSafeInteger(held) || held < 0) throw new AiBudgetError(true);
      if (spent + held + amount > config.capMicros) throw new AiBudgetError();
      tx.set(ref, { month, spentMicros: spent, pending: { ...pending, [id]: amount } });
    });
    return { uid, month, id, amount };
  } catch (e) {
    if (e instanceof AiBudgetError) throw e;
    throw new AiBudgetError(true);
  }
}
// A timeout or missing metadata retains the full reservation as spend. A
// crashed instance leaves a pending hold, which also counts against the cap.
async function settleSpend(firestore, reservation, actual) {
  if (!reservation) return;
  try {
    const ref = refFor(firestore, reservation.uid);
    await firestore.getDb().runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const data = snap.data(), pending = { ...(data.pending || {}) };
      if (data.month !== reservation.month) return;
      if (pending[reservation.id] !== reservation.amount) return;
      delete pending[reservation.id];
      const charge = Number.isSafeInteger(actual) && actual >= 0 ? actual : reservation.amount;
      tx.set(ref, { month: reservation.month, spentMicros: (data.spentMicros || 0) + charge, pending });
    });
  } catch (_) {
    // The pending reservation remains counted if settlement fails.
  }
}
module.exports = { AiBudgetError, budgetConfig, monthKey, costMicros, prepareBudgetRequest,
  actualCost, reserveSpend, settleSpend };

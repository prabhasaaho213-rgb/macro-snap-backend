'use strict';
const { randomInt } = require('node:crypto');

const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const DAY_MS = 86400000;
const SHARDS = 8;
const OPERATIONS = new Set(['scan', 'recheck', 'chat', 'diet', 'text', 'other']);
const LOCAL_KINDS = new Set(['diet', 'chat', 'scan_reference']);

function positive(value) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function usageConfig(model, env = process.env) {
  const defaults = model === DEFAULT_MODEL;
  return {
    model,
    // Operational alert targets, not Google quota limits. Set 0 to disable.
    dailyRequestTarget: positive(env.GEMINI_DAILY_REQUEST_ALERT ?? 1000),
    dailyUsdTarget: positive(env.GEMINI_DAILY_USD_ALERT ?? 1),
    inputUsdPerMillion: positive(env.GEMINI_INPUT_USD_PER_MILLION) ?? (defaults ? 0.30 : null),
    outputUsdPerMillion: positive(env.GEMINI_OUTPUT_USD_PER_MILLION) ?? (defaults ? 2.50 : null),
  };
}

function dayKey(now) { return new Date(now).toISOString().slice(0, 10); }
function safeCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function usageEvent(config, operation, status, metadata) {
  const input = safeCount(metadata?.promptTokenCount);
  const output = safeCount(metadata?.candidatesTokenCount) + safeCount(metadata?.thoughtsTokenCount);
  const priced = Number.isFinite(metadata?.promptTokenCount) &&
    (Number.isFinite(metadata?.candidatesTokenCount) || Number.isFinite(metadata?.thoughtsTokenCount)) &&
    config.inputUsdPerMillion != null && config.outputUsdPerMillion != null;
  return {
    operation: OPERATIONS.has(operation) ? operation : 'other',
    failed: status < 200 || status >= 300,
    rateLimited: status === 429,
    input, output, priced,
    usd: priced ? (input * config.inputUsdPerMillion + output * config.outputUsdPerMillion) / 1e6 : 0,
  };
}

// Atomic increments work across serverless instances. No prompt, image, UID or key is stored.
async function recordUsage(firestore, config, event, now = Date.now(), increment, shard = randomInt(SHARDS)) {
  if (!firestore.isEnabled()) return false;
  try {
    const inc = increment || require('firebase-admin/firestore').FieldValue.increment;
    const day = dayKey(now);
    // Spread concurrent writes across documents to reduce contention.
    const id = day + '_' + Buffer.from(config.model).toString('base64url') + '_' + shard;
    const ref = firestore.getDb().collection('geminiUsageDaily').doc(id);
    await ref.set({
      day, model: config.model,
      requests: inc(1), failures: inc(event.failed ? 1 : 0),
      rateLimited: inc(event.rateLimited ? 1 : 0),
      inputTokens: inc(event.input), outputTokens: inc(event.output),
      estimatedUsd: inc(event.usd), unpricedRequests: inc(event.priced ? 0 : 1),
      operations: { [event.operation]: inc(1) },
      operationUsage: { [event.operation]: {
        requests: inc(1), inputTokens: inc(event.input), outputTokens: inc(event.output),
        estimatedUsd: inc(event.usd), unpricedRequests: inc(event.priced ? 0 : 1),
      } },
    }, { merge: true });
    return true;
  } catch (_) {
    return false;
  }
}

async function recordLocalUsage(firestore, config, kind, now = Date.now(), increment, shard = randomInt(SHARDS)) {
  if (!LOCAL_KINDS.has(kind) || !firestore.isEnabled()) return false;
  try {
    const inc = increment || require('firebase-admin/firestore').FieldValue.increment;
    const day = dayKey(now);
    const id = day + '_' + Buffer.from(config.model).toString('base64url') + '_' + shard;
    await firestore.getDb().collection('geminiUsageDaily').doc(id).set({
      day, model: config.model, localResults: { [kind]: inc(1) },
    }, { merge: true });
    return true;
  } catch (_) { return false; }
}

function summarizeUsage(docs, config, now = Date.now()) {
  const today = dayKey(now);
  const empty = () => ({ requests: 0, failures: 0, rateLimited: 0, inputTokens: 0,
    outputTokens: 0, estimatedUsd: 0, unpricedRequests: 0, operations: {}, operationUsage: {}, localResults: {} });
  const current = empty();
  const week = empty();
  const models = new Set([config.model]);
  function add(target, data) {
    for (const key of ['requests', 'failures', 'rateLimited', 'inputTokens', 'outputTokens',
      'estimatedUsd', 'unpricedRequests']) target[key] += safeCount(data[key]);
    for (const [op, count] of Object.entries(data.operations || {})) {
      if (OPERATIONS.has(op)) target.operations[op] = (target.operations[op] || 0) + safeCount(count);
    }
    for (const [op, values] of Object.entries(data.operationUsage || {})) {
      if (!OPERATIONS.has(op) || !values || typeof values !== 'object') continue;
      const dest = target.operationUsage[op] ||= { requests: 0, inputTokens: 0, outputTokens: 0, estimatedUsd: 0, unpricedRequests: 0 };
      for (const key of Object.keys(dest)) dest[key] += safeCount(values[key]);
    }
    for (const [kind, count] of Object.entries(data.localResults || {})) {
      if (LOCAL_KINDS.has(kind)) target.localResults[kind] = (target.localResults[kind] || 0) + safeCount(count);
    }
  }
  const first = dayKey(now - 6 * DAY_MS);
  for (const data of docs) {
    if (typeof data.day !== 'string' || data.day < first || data.day > today) continue;
    if (typeof data.model === 'string') models.add(data.model);
    add(week, data);
    if (data.day === today) add(current, data);
  }
  const alerts = [];
  function threshold(value, target, kind) {
    if (target == null) return;
    if (value >= target * 0.8) alerts.push({ kind, level: value >= target ? 'critical' : 'warning', value, target });
  }
  threshold(current.requests, config.dailyRequestTarget, 'requests');
  threshold(current.estimatedUsd, config.dailyUsdTarget, 'cost');
  if (current.rateLimited > 0) alerts.push({ kind: 'rate_limited', level: 'warning', value: current.rateLimited });
  if (current.unpricedRequests > 0) alerts.push({ kind: 'unpriced', level: 'warning', value: current.unpricedRequests });
  return { model: config.model, models: [...models], today, current, week, alerts,
    dailyRequestTarget: config.dailyRequestTarget, dailyUsdTarget: config.dailyUsdTarget,
    inputUsdPerMillion: config.inputUsdPerMillion, outputUsdPerMillion: config.outputUsdPerMillion };
}

async function readUsage(firestore, config, now = Date.now()) {
  if (!firestore.isEnabled()) throw new Error('usage_store_unavailable');
  const snap = await firestore.getDb().collection('geminiUsageDaily')
    .where('day', '>=', dayKey(now - 6 * DAY_MS)).get();
  return summarizeUsage(snap.docs.map(doc => doc.data()), config, now);
}

module.exports = { usageConfig, usageEvent, recordUsage, recordLocalUsage, summarizeUsage, readUsage };

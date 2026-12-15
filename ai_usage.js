'use strict';

// Only aggregate token counts are logged. Prompts, photos and account IDs are excluded.
function nonnegative(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function usageSummary(metadata, operation, env = process.env) {
  if (!metadata) return null;
  const input = nonnegative(metadata.promptTokenCount) ?? 0;
  const output = (nonnegative(metadata.candidatesTokenCount) ?? 0) +
    (nonnegative(metadata.thoughtsTokenCount) ?? 0);
  const inputPrice = nonnegative(env.GEMINI_INPUT_USD_PER_MILLION);
  const outputPrice = nonnegative(env.GEMINI_OUTPUT_USD_PER_MILLION);
  return {
    event: 'gemini_usage', operation, inputTokens: input, outputTokens: output,
    estimatedUsd: inputPrice == null || outputPrice == null
      ? null : (input * inputPrice + output * outputPrice) / 1000000,
  };
}

async function reserveDailyAi({ firestore, uid, day, kind, limit }) {
  if (!uid || !firestore.isEnabled()) return { unavailable: true };
  try {
    const db = firestore.getDb();
    const ref = db.collection('aiDailyUsage').doc(uid);
    return await db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      const data = snapshot.exists ? snapshot.data() || {} : {};
      const counts = data.day === day ? (data.counts || {}) : {};
      const count = Number(counts[kind]) || 0;
      if (count >= limit) return { ok: false };
      tx.set(ref, { day, counts: { ...counts, [kind]: count + 1 } });
      return { ok: true };
    });
  } catch (_) {
    return { unavailable: true };
  }
}

module.exports = { usageSummary, reserveDailyAi };

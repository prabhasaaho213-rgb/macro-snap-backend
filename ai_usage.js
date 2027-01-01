'use strict';
const { randomUUID } = require('node:crypto');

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
    const reservationId = randomUUID();
    return await db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      const data = snapshot.exists ? snapshot.data() || {} : {};
      const counts = data.day === day ? (data.counts || {}) : {};
      const count = Number(counts[kind]) || 0;
      if (count >= limit) return { ok: false };
      const reservations = data.day === day ? (data.reservations || {}) : {};
      tx.set(ref, { day, counts: { ...counts, [kind]: count + 1 },
        reservations: { ...reservations, [reservationId]: kind } });
      return { ok: true, reservationId, day, kind, uid };
    });
  } catch (_) {
    return { unavailable: true };
  }
}

// A reservation can be refunded only once and never against a newer day.
async function refundDailyAi({ firestore, reservation }) {
  if (!reservation?.reservationId || !firestore.isEnabled()) return false;
  try {
    const db = firestore.getDb();
    const ref = db.collection('aiDailyUsage').doc(reservation.uid);
    return await db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      const data = snapshot.exists ? snapshot.data() || {} : {};
      const reservations = { ...(data.reservations || {}) };
      if (data.day !== reservation.day || reservations[reservation.reservationId] !== reservation.kind) return false;
      delete reservations[reservation.reservationId];
      const counts = { ...(data.counts || {}) };
      counts[reservation.kind] = Math.max(0, (Number(counts[reservation.kind]) || 0) - 1);
      tx.set(ref, { day: data.day, counts, reservations });
      return true;
    });
  } catch (_) {
    return false;
  }
}

// Monthly plan generation uses a separate document so a daily reset cannot
// erase the monthly allowance. The month boundary follows the app's IST day.
async function reserveMonthlyAi({ firestore, uid, month, kind, limit }) {
  if (!uid || !/^\d{4}-\d{2}$/.test(month) || !firestore.isEnabled()) return { unavailable: true };
  try {
    const db = firestore.getDb();
    const ref = db.collection('aiMonthlyUsage').doc(uid);
    const reservationId = randomUUID();
    return await db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      const data = snapshot.exists ? snapshot.data() || {} : {};
      const counts = data.month === month ? (data.counts || {}) : {};
      const count = Number(counts[kind]) || 0;
      if (count >= limit) return { ok: false };
      const reservations = data.month === month ? (data.reservations || {}) : {};
      tx.set(ref, { month, counts: { ...counts, [kind]: count + 1 },
        reservations: { ...reservations, [reservationId]: kind } });
      return { ok: true, reservationId, month, kind, uid };
    });
  } catch (_) { return { unavailable: true }; }
}

async function refundMonthlyAi({ firestore, reservation }) {
  if (!reservation?.reservationId || !firestore.isEnabled()) return false;
  try {
    const db = firestore.getDb();
    const ref = db.collection('aiMonthlyUsage').doc(reservation.uid);
    return await db.runTransaction(async tx => {
      const snapshot = await tx.get(ref);
      const data = snapshot.exists ? snapshot.data() || {} : {};
      const reservations = { ...(data.reservations || {}) };
      if (data.month !== reservation.month || reservations[reservation.reservationId] !== reservation.kind) return false;
      delete reservations[reservation.reservationId];
      const counts = { ...(data.counts || {}) };
      counts[reservation.kind] = Math.max(0, (Number(counts[reservation.kind]) || 0) - 1);
      tx.set(ref, { month: data.month, counts, reservations });
      return true;
    });
  } catch (_) { return false; }
}

module.exports = { usageSummary, reserveDailyAi, refundDailyAi, reserveMonthlyAi, refundMonthlyAi };

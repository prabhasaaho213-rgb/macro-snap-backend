'use strict';

const crypto = require('crypto');

class CheckoutBusy extends Error {
  constructor() { super('A subscription checkout is already in progress'); this.code = 'checkout_pending'; }
}

// Serialize checkout creation across server instances. The attempt ID also lets
// us recover a provider creation if the process dies before saving its ID.
async function withSubscriptionCreation(firestore, razorpay, uid, work, now = Date.now) {
  if (!firestore.isEnabled() || !uid) throw new Error('Checkout storage unavailable');
  const db = firestore.getDb();
  const key = crypto.createHash('sha256').update(uid).digest('hex');
  const ref = db.collection('subscriptionCheckoutGuards').doc(key);
  const owner = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const previous = await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : {};
    if (data.owner && data.leaseUntil > now()) throw new CheckoutBusy();
    tx.set(ref, { ...data, owner, leaseUntil: now() + 300000 });
    return data;
  });
  let started = false;
  let saved = false;
  let retained = previous;
  async function update(fields) {
    await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data().owner !== owner) throw new CheckoutBusy();
      tx.set(ref, fields, { merge: true });
    });
  }
  try {
    let priorId = previous.subscriptionId;
    if (!priorId && previous.attemptId) {
      // Search from the attempt time; if the provider cannot be checked, keep
      // the guard and fail closed until a later retry.
      for (let skip = 0; ; skip += 100) {
        if (skip >= 10000) throw new Error('Checkout recovery requires reconciliation');
        const page = await razorpay.subscriptions.all({ count: 100, skip, from: Math.floor(previous.startedAt / 1000) - 60 });
        const items = page.items || [];
        const match = items.find(s => s.notes?.checkout_attempt === previous.attemptId);
        if (match) { priorId = match.id; break; }
        if (items.length < 100) break;
      }
    }
    if (priorId) {
      const prior = await razorpay.subscriptions.fetch(priorId);
      if (prior.status === 'created') {
        const cancelled = await razorpay.subscriptions.cancel(priorId, false);
        if (cancelled.status !== 'cancelled') throw new CheckoutBusy();
      } else if (!['cancelled', 'completed', 'expired'].includes(prior.status)) {
        throw new CheckoutBusy();
      }
    }
    const result = await work({
      id: attemptId,
      start: async () => {
        await update({ attemptId, startedAt: now(), subscriptionId: null });
        started = true;
      },
      created: async id => {
        await update({ subscriptionId: id });
        saved = true;
      },
    });
    return result;
  } finally {
    // An uncertain provider response retains the lease and attempt for recovery.
    if (!started || saved) {
      if (!started) retained = previous;
      await update({ owner: null, leaseUntil: 0, ...(saved ? {} : {
        attemptId: retained.attemptId || null, startedAt: retained.startedAt || null,
        subscriptionId: retained.subscriptionId || null,
      }) });
    }
  }
}

module.exports = { CheckoutBusy, withSubscriptionCreation };

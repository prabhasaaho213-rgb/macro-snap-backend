'use strict';

const { GoogleAuth } = require('google-auth-library');
const crypto = require('crypto');

// Alternative billing is opt-in. A deployment must finish Play enrollment,
// configure tax treatment and schedule the retry endpoint before enabling it.
function choiceEnabled(env = process.env) {
  return env.PLAY_USER_CHOICE_ENABLED === 'true' &&
    !!env.RAZORPAY_KEY_ID && !!env.RAZORPAY_KEY_SECRET && !!env.RAZORPAY_WEBHOOK_SECRET &&
    !!env.PLAY_EXTERNAL_RETRY_SECRET && !!env.CRON_SECRET && /^\d{1,5}$/.test(env.PLAY_EXTERNAL_TAX_BPS || '') &&
    Number(env.PLAY_EXTERNAL_TAX_BPS) <= 10000;
}

function amounts(paise, taxBps) {
  if (!Number.isSafeInteger(paise) || paise <= 0 || !Number.isInteger(taxBps) || taxBps < 0 || taxBps > 10000) {
    throw new Error('Invalid payment amount or tax rate');
  }
  const total = paise * 10000; // INR micros
  const preTax = Math.round(total * 10000 / (10000 + taxBps));
  return {
    originalPreTaxAmount: { priceMicros: String(preTax), currency: 'INR' },
    originalTaxAmount: { priceMicros: String(total - preTax), currency: 'INR' },
  };
}

function createExternalBilling(firestore, send) {
  let auth;
  async function publish(path, body) {
    if (send) return send(path, body);
    if (!auth) {
      const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/androidpublisher'],
        ...(raw ? { credentials: JSON.parse(raw) } : {}) });
    }
    const client = await auth.getClient();
    const token = (await client.getAccessToken()).token;
    if (!token) throw new Error('Play API authentication unavailable');
    const pkg = process.env.PLAY_PACKAGE_NAME || 'com.macrosnap.macro_snap';
    const response = await fetch('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' +
      encodeURIComponent(pkg) + '/externalTransactions' + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    if (response.status === 409 && path.startsWith('?externalTransactionId=')) {
      const id = new URLSearchParams(path.slice(1)).get('externalTransactionId');
      const existing = await fetch('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' +
        encodeURIComponent(pkg) + '/externalTransactions/' + encodeURIComponent(id), {
        headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000),
      });
      if (existing.ok) {
        const data = await existing.json();
        if (data.originalPreTaxAmount?.priceMicros === body.originalPreTaxAmount?.priceMicros &&
            data.originalTaxAmount?.priceMicros === body.originalTaxAmount?.priceMicros &&
            Date.parse(data.transactionTime) === Date.parse(body.transactionTime)) return;
      }
    }
    if (!response.ok) {
      const error = new Error('Play external transaction API failed (' + response.status + ')');
      error.status = response.status;
      throw error;
    }
  }
  function db() {
    if (!firestore.isEnabled()) throw new Error('External billing storage unavailable');
    return firestore.getDb();
  }
  async function prepare(uid, token, plan) {
    if (!choiceEnabled() || !uid || typeof token !== 'string' || token.length < 16 || token.length > 16384 ||
        !['monthly', 'yearly'].includes(plan)) throw new Error('Invalid billing choice');
    const ref = db().collection('playExternalChoices').doc();
    await ref.set({ uid, token, plan, taxBps: Number(process.env.PLAY_EXTERNAL_TAX_BPS), createdAt: new Date() });
    return ref.id;
  }
  async function attach(choiceId, subscriptionId) {
    await db().collection('playExternalChoices').doc(choiceId).set({ subscriptionId }, { merge: true });
  }
  async function record(choiceId, subscriptionId, payment) {
    if (!choiceId || !/^sub_[A-Za-z0-9]+$/.test(subscriptionId || '') ||
        !/^pay_[A-Za-z0-9]+$/.test(payment?.id || '') || payment.status !== 'captured' ||
        payment.currency !== 'INR' || !Number.isSafeInteger(payment.amount) || payment.amount <= 0 ||
        !Number.isFinite(Number(payment.created_at)) || Number(payment.created_at) <= 0) return;
    const store = db();
    const choiceRef = store.collection('playExternalChoices').doc(choiceId);
    const entry = store.collection('playExternalReports').doc(payment.id);
    await store.runTransaction(async (tx) => {
      const choice = await tx.get(choiceRef);
      const existing = await tx.get(entry);
      if (existing.exists) return;
      if (!choice.exists || choice.data().subscriptionId !== subscriptionId) throw new Error('Unknown billing choice');
      const data = choice.data();
      const initial = !data.initialPaymentId;
      const externalId = initial ? subscriptionId : payment.id;
      const body = {
        ...amounts(payment.amount, data.taxBps),
        transactionTime: new Date(Number(payment.created_at) * 1000).toISOString(),
        recurringTransaction: {
          ...(initial ? { externalTransactionToken: data.token } : { initialExternalTransactionId: subscriptionId }),
          externalSubscription: { subscriptionType: 'RECURRING' },
        },
        userTaxAddress: { regionCode: 'IN' },
      };
      tx.set(entry, { externalId, subscriptionId, initial, body, state: 'pending', createdAt: new Date() });
      if (initial) tx.set(choiceRef, { initialPaymentId: payment.id }, { merge: true });
    });
    // A refund may have arrived before its charge. Wake it even if the
    // scheduled reconciler previously classified it as unmatched.
    const refunds = await store.collection('playExternalReports').where('paymentId', '==', payment.id).get();
    for (const refundDoc of refunds.docs) {
      if (!['waiting_original', 'unmatched'].includes(refundDoc.data().state)) continue;
      const ref = store.collection('playExternalReports').doc(refundDoc.id);
      await store.runTransaction(async tx => {
        const current = await tx.get(ref);
        if (current.exists && ['waiting_original', 'unmatched'].includes(current.data().state)) {
          tx.set(ref, { state: 'pending' }, { merge: true });
        }
      });
    }
  }
  async function refund(paymentId, refundData) {
    if (!firestore.isEnabled()) return;
    if (!/^pay_[A-Za-z0-9]+$/.test(paymentId || '') ||
        !/^rfnd_[A-Za-z0-9]+$/.test(refundData?.id || '') ||
        !Number.isSafeInteger(refundData.amount) || refundData.amount <= 0 ||
        !Number.isFinite(Number(refundData.created_at)) || Number(refundData.created_at) <= 0) return;
    const store = db();
    const originalRef = store.collection('playExternalReports').doc(paymentId);
    const refundRef = store.collection('playExternalReports').doc(refundData.id);
    // Keep the webhook even if the captured-payment webhook has not arrived.
    // Reading both documents in a transaction also covers concurrent delivery.
    await store.runTransaction(async tx => {
      const original = await tx.get(originalRef);
      const existing = await tx.get(refundRef);
      if (existing.exists) return;
      tx.set(refundRef, {
        kind: 'refund', paymentId,
        refundData: { id: refundData.id, amount: refundData.amount, created_at: refundData.created_at },
        state: original.exists ? 'pending' : 'waiting_original', createdAt: new Date(),
      });
    });
  }
  function refundBody(data, refundData) {
    const total = Number(data.body.originalPreTaxAmount.priceMicros) + Number(data.body.originalTaxAmount.priceMicros);
    const refunded = refundData.amount * 10000;
    if (refunded > total) throw new Error('Invalid refund amount');
    const preTax = Math.round(refunded * Number(data.body.originalPreTaxAmount.priceMicros) / total);
    return {
      refundTime: new Date(Number(refundData.created_at) * 1000).toISOString(),
      ...(refunded === total ? { fullRefund: {} } : {
        partialRefund: { refundId: refundData.id, refundPreTaxAmount: { currency: 'INR', priceMicros: String(preTax) } },
      }),
    };
  }
  async function deliver(id) {
    const store = db();
    const ref = store.collection('playExternalReports').doc(id);
    const owner = crypto.randomUUID();
    const data = await store.runTransaction(async tx => {
      const doc = await tx.get(ref);
      if (!doc.exists || doc.data().state === 'reported') return null;
      const row = doc.data();
      if (row.leaseUntil > Date.now()) throw new Error('Report delivery in progress');
      tx.set(ref, { owner, leaseUntil: Date.now() + 90000 }, { merge: true });
      return row;
    });
    if (!data) return;
    try {
      if (data.kind === 'refund') {
        const original = await store.collection('playExternalReports').doc(data.paymentId).get();
        if (!original.exists || original.data().state !== 'reported') throw new Error('Original report pending');
        const source = original.data();
        await publish('/' + encodeURIComponent(source.externalId) + ':refund', data.body || refundBody(source, data.refundData));
      } else {
        if (!data.initial) {
          const choices = await store.collection('playExternalChoices').where('subscriptionId', '==', data.subscriptionId).limit(1).get();
          const firstId = choices.docs[0]?.data().initialPaymentId;
          const first = firstId && await store.collection('playExternalReports').doc(firstId).get();
          if (!first || !first.exists || first.data().state !== 'reported') throw new Error('Initial report pending');
        }
        await publish('?externalTransactionId=' + encodeURIComponent(data.externalId), data.body);
      }
      await finish({ state: 'reported', reportedAt: new Date() });
    } catch (e) {
      await finish({});
      throw e;
    }
    async function finish(fields) {
      await store.runTransaction(async tx => {
        const current = await tx.get(ref);
        if (current.exists && current.data().owner === owner) {
          tx.set(ref, { ...fields, owner: null, leaseUntil: 0 }, { merge: true });
        }
      });
    }
  }
  async function flush() {
    const store = db();
    const stateRef = store.collection('playExternalQueueState').doc('retry');
    const owner = crypto.randomUUID();
    const cursors = await store.runTransaction(async tx => {
      const snap = await tx.get(stateRef);
      const row = snap.exists ? snap.data() : {};
      if (row.leaseUntil > Date.now()) return null;
      tx.set(stateRef, { owner, leaseUntil: Date.now() + 120000,
        nextState: row.nextState === 'waiting_original' ? 'pending' : 'waiting_original' }, { merge: true });
      return row;
    });
    if (!cursors) return { attempted: 0, failed: 0, busy: true };
    const deadline = Date.now() + 45000;
    let attempted = 0;
    let failed = 0;
    try {
      const states = cursors.nextState === 'waiting_original' ? ['waiting_original', 'pending'] : ['pending', 'waiting_original'];
      for (const state of states) {
        if (Date.now() >= deadline) break;
        let query = store.collection('playExternalReports').where('state', '==', state).orderBy('__name__');
        if (cursors[state]) query = query.startAfter(cursors[state]);
        const page = await query.limit(10).get();
        let cursor = cursors[state] || null;
        for (const doc of page.docs) {
          if (Date.now() >= deadline) break;
          if (state === 'waiting_original') {
            const original = await store.collection('playExternalReports').doc(doc.data().paymentId).get();
            if (!original.exists) {
              // Unrelated Razorpay refunds can arrive on the same webhook.
              // Retain their minimal record for reconciliation without polling forever.
              const created = doc.data().createdAt;
              const at = created?.toMillis ? created.toMillis() : Number(created);
              if (Number.isFinite(at) && Date.now() - at > 30 * 86400000) {
                const ref = store.collection('playExternalReports').doc(doc.id);
                await store.runTransaction(async tx => {
                  const current = await tx.get(ref);
                  if (current.exists && current.data().state === 'waiting_original') tx.set(ref, { state: 'unmatched' }, { merge: true });
                });
              }
              attempted++;
              cursor = doc.id;
              continue;
            }
          }
          try { await deliver(doc.id); } catch (_) { failed++; }
          attempted++;
          cursor = doc.id;
        }
        // Wrap after the last page so failed entries get another turn.
        if (page.docs.length < 10 && (!page.docs.length || cursor === page.docs.at(-1).id)) cursor = null;
        await store.runTransaction(async tx => {
          const snap = await tx.get(stateRef);
          if (snap.data().owner === owner) tx.set(stateRef, { [state]: cursor }, { merge: true });
        });
      }
    } finally {
      await store.runTransaction(async tx => {
        const snap = await tx.get(stateRef);
        if (snap.exists && snap.data().owner === owner) tx.set(stateRef, { owner: null, leaseUntil: 0 }, { merge: true });
      });
    }
    return { attempted, failed };
  }
  function register(app) {
    app.get('/cron/play-external-billing', async (req, res) => {
      const secret = process.env.CRON_SECRET;
      const supplied = req.get('Authorization') || '';
      const a = Buffer.from(secret ? 'Bearer ' + secret : '');
      const b = Buffer.from(supplied);
      if (!secret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(403);
      try { return res.json(await flush()); } catch (_) { return res.sendStatus(503); }
    });
    app.post('/payment/google-play/external/retry', async (req, res) => {
      const secret = process.env.PLAY_EXTERNAL_RETRY_SECRET;
      const supplied = (req.get('Authorization') || '').replace(/^Bearer /, '');
      const a = Buffer.from(secret || '');
      const b = Buffer.from(supplied);
      if (!secret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(403);
      try { return res.json(await flush()); } catch (_) { return res.sendStatus(503); }
    });
  }
  return { prepare, attach, record, refund, deliver, flush, register };
}

module.exports = { choiceEnabled, amounts, createExternalBilling };

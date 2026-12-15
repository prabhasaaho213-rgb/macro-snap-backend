'use strict';

const { GoogleAuth } = require('google-auth-library');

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
  }
  async function refund(paymentId, refundData) {
    if (!firestore.isEnabled()) return;
    if (!/^pay_[A-Za-z0-9]+$/.test(paymentId || '') ||
        !/^rfnd_[A-Za-z0-9]+$/.test(refundData?.id || '') ||
        !Number.isSafeInteger(refundData.amount) || refundData.amount <= 0 ||
        !Number.isFinite(Number(refundData.created_at)) || Number(refundData.created_at) <= 0) return;
    const store = db();
    const original = await store.collection('playExternalReports').doc(paymentId).get();
    if (!original.exists) return;
    const data = original.data();
    const total = Number(data.body.originalPreTaxAmount.priceMicros) + Number(data.body.originalTaxAmount.priceMicros);
    const refunded = refundData.amount * 10000;
    if (refunded > total) throw new Error('Invalid refund amount');
    const preTax = Math.round(refunded * Number(data.body.originalPreTaxAmount.priceMicros) / total);
    const body = {
      refundTime: new Date(Number(refundData.created_at) * 1000).toISOString(),
      ...(refunded === total ? { fullRefund: {} } : {
        partialRefund: { refundId: refundData.id, refundPreTaxAmount: { currency: 'INR', priceMicros: String(preTax) } },
      }),
    };
    await store.collection('playExternalReports').doc(refundData.id).create({
      kind: 'refund', externalId: data.externalId, paymentId, body, state: 'pending', createdAt: new Date(),
    }).catch(e => { if (e.code !== 6 && e.code !== 'already-exists') throw e; });
  }
  async function deliver(id) {
    const store = db();
    const doc = await store.collection('playExternalReports').doc(id).get();
    if (!doc.exists || doc.data().state === 'reported') return;
    const data = doc.data();
    if (data.kind === 'refund') {
      const original = await store.collection('playExternalReports').doc(data.paymentId).get();
      if (!original.exists || original.data().state !== 'reported') throw new Error('Original report pending');
      await publish('/' + encodeURIComponent(data.externalId) + ':refund', data.body);
    } else {
      if (!data.initial) {
        const choices = await store.collection('playExternalChoices').where('subscriptionId', '==', data.subscriptionId).limit(1).get();
        const firstId = choices.docs[0]?.data().initialPaymentId;
        const first = firstId && await store.collection('playExternalReports').doc(firstId).get();
        if (!first || !first.exists || first.data().state !== 'reported') throw new Error('Initial report pending');
      }
      await publish('?externalTransactionId=' + encodeURIComponent(data.externalId), data.body);
    }
    await doc.ref.set({ state: 'reported', reportedAt: new Date() }, { merge: true });
  }
  async function flush() {
    const store = db();
    const pending = await store.collection('playExternalReports').where('state', '==', 'pending').limit(20).get();
    // Report initial purchases before their renewals, including across retries.
    const docs = [...pending.docs].sort((a, b) => Number(b.data().initial) - Number(a.data().initial));
    let failed = 0;
    for (const doc of docs) {
      try {
        await deliver(doc.id);
      } catch (_) { failed++; }
    }
    return { attempted: docs.length, failed };
  }
  function register(app) {
    app.get('/cron/play-external-billing', async (req, res) => {
      const secret = process.env.CRON_SECRET;
      const supplied = req.get('Authorization') || '';
      const crypto = require('crypto');
      const a = Buffer.from(secret ? 'Bearer ' + secret : '');
      const b = Buffer.from(supplied);
      if (!secret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(403);
      try { return res.json(await flush()); } catch (_) { return res.sendStatus(503); }
    });
    app.post('/payment/google-play/external/retry', async (req, res) => {
      const secret = process.env.PLAY_EXTERNAL_RETRY_SECRET;
      const supplied = (req.get('Authorization') || '').replace(/^Bearer /, '');
      const crypto = require('crypto');
      const a = Buffer.from(secret || '');
      const b = Buffer.from(supplied);
      if (!secret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(403);
      try { return res.json(await flush()); } catch (_) { return res.sendStatus(503); }
    });
  }
  return { prepare, attach, record, refund, deliver, flush, register };
}

module.exports = { choiceEnabled, amounts, createExternalBilling };

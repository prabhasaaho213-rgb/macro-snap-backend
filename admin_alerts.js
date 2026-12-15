'use strict';

const { createHash } = require('node:crypto');

const installTrackingStart = Date.parse('2026-11-30T00:00:00Z');
const alertTtlMs = 48 * 60 * 60 * 1000;
const leaseMs = 60 * 1000;

const dashboardEmail = () => String(process.env.ADMIN_DASHBOARD_EMAIL || '').trim().toLowerCase();

function trackedPlayInstall(body, now) {
  if (body?.distribution !== 'google_play' ||
      typeof body.installId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(body.installId) ||
      !Number.isSafeInteger(body.installedAt) ||
      body.installedAt < installTrackingStart ||
      body.installedAt > now + 5 * 60 * 1000) return null;
  return body.installId;
}

function firstSubscriptionCharge(type, subscription, payment) {
  const first = type === 'subscription.authenticated' ||
    (type === 'subscription.charged' && subscription?.paid_count === 1);
  return first &&
    /^sub_[A-Za-z0-9]+$/.test(subscription?.id || '') &&
    payment?.status === 'captured' &&
    Number.isSafeInteger(payment.amount) && payment.amount > 0;
}

async function findCapturedSubscriptionPayment(razorpay, subscription, payment, eventAt) {
  if (!razorpay || !/^sub_[A-Za-z0-9]+$/.test(subscription?.id || '')) return null;
  let paymentId = payment?.id;
  if (!/^pay_[A-Za-z0-9_]+$/.test(paymentId || '')) {
    if (!Number.isSafeInteger(eventAt) || eventAt <= 0) return null;
    const { items } = await razorpay.invoices.all({ subscription_id: subscription.id });
    const invoices = (items || []).filter((invoice) => {
      const paidAt = Number(invoice.paid_at);
      return invoice.subscription_id === subscription.id && invoice.status === 'paid' &&
        /^pay_[A-Za-z0-9_]+$/.test(invoice.payment_id || '') &&
        paidAt >= eventAt - 600 && paidAt <= eventAt + alertTtlMs / 1000;
    }).sort((left, right) => Number(left.paid_at) - Number(right.paid_at));
    paymentId = invoices[0]?.payment_id;
  }
  if (!paymentId) return null;
  const captured = await razorpay.payments.fetch(paymentId);
  return captured?.id === paymentId && captured.currency === 'INR' &&
    firstSubscriptionCharge('subscription.authenticated', subscription, captured) ? captured : null;
}

async function saveToken(firestore, uid, token) {
  const key = createHash('sha256').update(token).digest('hex');
  await firestore.getDb().collection('adminNotificationTokens').doc(key)
    .set({ uid, token, updatedAt: new Date() });
}

async function flushPendingSubscriptionAlerts(firestore, email) {
  const pending = await firestore.getDb().collection('adminNotificationEvents')
    .where('pendingSince', '>=', new Date(Date.now() - alertTtlMs))
    .orderBy('pendingSince').limit(10).get();
  const results = await Promise.allSettled(pending.docs.map((doc) =>
    sendAdminAlert(firestore, 'new_subscription', doc.data().subscriptionId, email)));
  if (results.some((result) => result.status === 'rejected')) {
    console.warn('Some pending subscription alerts will retry');
  }
}

// One install alert per newly observed account. An install shared by more
// than one account is also deduplicated by its installation ID at delivery.
async function allowPlayInstallAlert(firestore, uid, installId) {
  const db = firestore.getDb();
  const profile = db.collection('users').doc(uid);
  return db.runTransaction(async (tx) => {
    const prior = (await tx.get(profile)).data()?.playInstallAlertId;
    if (prior) return prior === installId;
    tx.set(profile, { playInstallAlertId: installId }, { merge: true });
    return true;
  });
}

async function sendAdminAlert(firestore, type, id, email = dashboardEmail()) {
  if (!email || !firestore.isEnabled()) return;
  const admin = firestore.getAdmin();
  const db = firestore.getDb();
  const eventId = type + '_' + id;
  const event = db.collection('adminNotificationEvents').doc(eventId);
  const previous = (await event.get()).data();
  if (previous?.sentAt) return;

  let owner;
  try {
    owner = await admin.auth().getUserByEmail(email);
  } catch (error) {
    if (error.code === 'auth/user-not-found') return;
    throw error;
  }
  if (owner.disabled || !owner.emailVerified || owner.customClaims?.admin !== true) return;
  const { docs } = await db.collection('adminNotificationTokens')
    .where('uid', '==', owner.uid).limit(100).get();
  const queueSubscription = type === 'new_subscription';
  if (!docs.length && !queueSubscription) return;
  const claimed = await db.runTransaction(async (tx) => {
    const data = (await tx.get(event)).data();
    if (data?.sentAt) return false;
    const pending = queueSubscription && !data?.pendingSince
      ? { subscriptionId: id, pendingSince: new Date() } : {};
    if (!docs.length) {
      if (!data?.pendingSince) tx.set(event, pending, { merge: true });
      return false;
    }
    if (data?.leaseUntil > Date.now()) throw new Error('Admin alert is already being delivered');
    tx.set(event, { ...pending, leaseUntil: Date.now() + leaseMs }, { merge: true });
    return true;
  });
  if (!claimed) return;
  const release = () => queueSubscription ? event.set({ leaseUntil: 0 }, { merge: true }) : event.delete();
  try {
    const result = await admin.messaging().sendEachForMulticast({
      tokens: docs.map((doc) => doc.data().token),
      data: { eventId, type, ownerUid: owner.uid },
      android: { priority: 'high', ttl: alertTtlMs },
    });
    const invalid = new Set([
      'messaging/registration-token-not-registered', 'messaging/invalid-registration-token',
    ]);
    let retry = false;
    await Promise.all(result.responses.map(async (response, index) => {
      if (response.success) return;
      if (invalid.has(response.error?.code)) await docs[index].ref.delete();
      else retry = true;
    }));
    if (retry) throw new Error('Firebase could not deliver an admin alert');
    if (result.successCount > 0) {
      await event.set({ sentAt: new Date() });
      if (type === 'new_subscription') console.info('Admin subscription alert accepted by Firebase');
    } else await release();
  } catch (error) {
    await release();
    throw error;
  }
}

module.exports = {
  allowPlayInstallAlert, dashboardEmail, firstSubscriptionCharge, findCapturedSubscriptionPayment, trackedPlayInstall, saveToken,
  flushPendingSubscriptionAlerts, sendAdminAlert,
};

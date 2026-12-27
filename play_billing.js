const crypto = require('crypto');
const { GoogleAuth, OAuth2Client } = require('google-auth-library');
const { syncPlayOrder, orderRecord, orderKey, validOrderId, isInitialPaidOrder } = require('./play_order_revenue');
const { sendAdminAlert } = require('./admin_alerts');

const PACKAGE = process.env.PLAY_PACKAGE_NAME || 'com.macrosnap.macro_snap';
const PRODUCTS = new Set([
  process.env.PLAY_MONTHLY_PRODUCT_ID || 'macrosnap_pro_monthly',
  process.env.PLAY_YEARLY_PRODUCT_ID || 'macrosnap_pro_yearly',
]);
const CACHE_MS = 5 * 60 * 1000;
const observationTime = () => performance.timeOrigin + performance.now();
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const accountId = (uid) => hash(uid);

function entitlement(purchase, uid, now = Date.now()) {
  if (purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId !== accountId(uid)) {
    throw new Error('Purchase is not associated with this account');
  }
  const states = new Set(['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED']);
  const lines = (purchase.lineItems || []).filter((item) => PRODUCTS.has(item.productId));
  if (!lines.length) throw new Error('Unknown subscription product');
  const expiry = Math.max(...lines.map((item) => Date.parse(item.expiryTime) || 0));
  return {
    active: states.has(purchase.subscriptionState) && expiry > now,
    until: expiry ? new Date(expiry).toISOString() : null,
    productId: lines[0].productId,
    acknowledged: purchase.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
  };
}

let auth;
async function accessToken() {
  if (!auth) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/androidpublisher'],
      ...(raw ? { credentials: JSON.parse(raw) } : {}),
    });
  }
  const client = await auth.getClient();
  const token = await client.getAccessToken();
  if (!token.token) throw new Error('Play API access unavailable');
  return token.token;
}

async function publisher(path, method = 'GET', body) {
  const token = await accessToken();
  const response = await fetch('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' +
    encodeURIComponent(PACKAGE) + (path.startsWith('orders/') ? '/' : '/purchases/') + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const error = new Error('Play API request failed (' + response.status + ')');
    error.status = response.status;
    throw error;
  }
  return method === 'GET' ? response.json() : null;
}

async function resolveNotificationAccount(db, purchase) {
  const account = purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId;
  if (typeof account === 'string' && /^[a-f0-9]{64}$/.test(account)) {
    const index = await db.collection('playAccountIds').doc(account).get();
    if (index.exists && accountId(index.data().uid) === account) return index.data().uid;
  }
  if (purchase.linkedPurchaseToken) {
    const linked = await db.collection('playPurchaseTokens').doc(hash(purchase.linkedPurchaseToken)).get();
    if (linked.exists) return linked.data().uid;
  }
  return null;
}

function createPlayBilling(firestore, request = publisher) {
  async function registerAccount(uid) {
    if (!uid || !firestore.isEnabled()) throw new Error('Account storage unavailable');
    await firestore.getDb().collection('playAccountIds').doc(accountId(uid)).set({ uid });
  }

  async function verify(uid, token, { notification = false, expectedToken = null, purchase: suppliedPurchase = null, observedAt = observationTime() } = {}) {
    if (!uid || typeof token !== 'string' || token.length < 10 || token.length > 4096) {
      throw new Error('Invalid purchase token');
    }
    const purchase = suppliedPurchase || await request('subscriptionsv2/tokens/' + encodeURIComponent(token));
    const result = entitlement(purchase, uid);
    const db = firestore.getDb();
    if (!firestore.isEnabled() || !db) throw new Error('Purchase storage unavailable');
    const tokenRef = db.collection('playPurchaseTokens').doc(hash(token));
    const userRef = db.collection('playSubscriptions').doc(uid);
    const verified = await db.runTransaction(async (tx) => {
      const existing = await tx.get(tokenRef);
      const current = await tx.get(userRef);
      if (existing.exists && existing.data().uid !== uid) throw new Error('Purchase belongs to another account');
      const previous = current.exists ? current.data() : null;
      const previousResult = () => ({
        active: previous?.active === true && Date.parse(previous.until) > Date.now(),
        until: previous?.until || null,
      });
      // A status refresh or notification must never overwrite a replacement
      // purchase, or a newer observation of the same purchase.
      if (previous && ((previous.token === token && previous.checkedAt >= observedAt) ||
          (expectedToken && previous.token !== expectedToken))) return previousResult();
      if (previous && previous.token !== token) {
        const linked = purchase.linkedPurchaseToken === previous.token;
        const started = Date.parse(purchase.startTime) || 0;
        const previousStart = Number(previous.purchaseStart) || 0;
        const newer = started > 0 && previousStart > 0 && started > previousStart;
        const older = started > 0 && previousStart > 0 && started < previousStart;
        const currentActive = previous.active === true && Date.parse(previous.until) > Date.now();
        // A token already seen before is an old purchase, unless Play explicitly
        // links the incoming token to the current one.
        if ((older && !linked) || (existing.exists && !linked) ||
            (notification && !linked && !newer && currentActive) ||
            (!result.active && currentActive)) return previousResult();
      }
      tx.set(tokenRef, { uid, token });
      tx.set(userRef, { token, ...result, checkedAt: observedAt,
        purchaseStart: Date.parse(purchase.startTime) || 0 });
      tx.set(db.collection('users').doc(uid), {
        play_pro_until_at: result.active ? new Date(result.until) : null,
      }, { merge: true });
      return result;
    });
    // Persist the token and entitlement before acknowledging. If the write
    // fails, Play can redeliver the unacknowledged purchase for a retry.
    if (verified.active && result.active && !result.acknowledged) {
      await request('subscriptions/' + encodeURIComponent(result.productId) + '/tokens/' +
        encodeURIComponent(token) + ':acknowledge', 'POST', {});
    }
    try {
      await syncPlayOrder(db, request, {
        purchase, token, uid, products: PRODUCTS, refresh: notification,
        onOrder: async (record) => {
          if (isInitialPaidOrder(record)) {
            await sendAdminAlert(firestore, 'new_subscription', 'play_' + orderKey(record.orderId));
          }
        },
      });
    } catch (err) {
      // A reporting outage must not block the customer's verified entitlement.
      // RTDN retries the report write; a later status refresh can also retry.
      if (notification) throw err;
      console.error('Play order reporting failed:', err.message);
    }
    return verified;
  }

  // Stop renewals before deleting the account and its token index. A failed
  // cancellation must leave the account available for a retry.
  async function cancelForDeletion(uid) {
    const db = firestore.getDb();
    if (!uid || !firestore.isEnabled() || !db) throw new Error('Purchase storage unavailable');
    // The subscription and token index are written in one transaction.
    const subscription = await db.collection('playSubscriptions').doc(uid).get();
    if (!subscription.exists) {
      const user = await db.collection('users').doc(uid).get();
      if (user.exists && user.data().play_pro_until_at != null) {
        throw new Error('Legacy Play subscription requires support review');
      }
      return;
    }
    const tokens = await db.collection('playPurchaseTokens').where('uid', '==', uid).get();
    for (const doc of tokens.docs) {
      const token = doc.data().token;
      if (typeof token !== 'string' || token.length < 10) throw new Error('Invalid stored purchase');
      let purchase;
      try { purchase = await request('subscriptionsv2/tokens/' + encodeURIComponent(token)); }
      catch (err) {
        if (err.status === 404 || err.status === 410) continue;
        throw err;
      }
      entitlement(purchase, uid);
      if (['SUBSCRIPTION_STATE_EXPIRED', 'SUBSCRIPTION_STATE_CANCELED'].includes(purchase.subscriptionState)) continue;
      await request('subscriptionsv2/tokens/' + encodeURIComponent(token) + ':cancel', 'POST', {
        cancellationContext: { cancellationType: 'USER_REQUESTED_STOP_RENEWALS' },
      });
    }
  }

  async function invalidate(uid, token, observedAt = observationTime()) {
    const db = firestore.getDb();
    const ref = db.collection('playSubscriptions').doc(uid);
    await db.runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (!doc.exists || doc.data().token !== token || doc.data().checkedAt > observedAt) return;
      tx.set(ref, { active: false, until: null, checkedAt: observedAt }, { merge: true });
      tx.set(db.collection('users').doc(uid), { play_pro_until_at: null }, { merge: true });
    });
  }

  async function status(uid) {
    if (!uid || !firestore.isEnabled()) return null;
    const doc = await firestore.getDb().collection('playSubscriptions').doc(uid).get();
    if (!doc.exists) return null;
    const data = doc.data();
    if (Date.now() - data.checkedAt > CACHE_MS) {
      const observedAt = observationTime();
      try { return await verify(uid, data.token, { expectedToken: data.token, observedAt }); }
      catch (err) {
        if (err.status === 404 || err.status === 410) {
          await invalidate(uid, data.token, observedAt);
          const latest = await firestore.getDb().collection('playSubscriptions').doc(uid).get();
          const value = latest.data();
          return { active: value?.active === true && Date.parse(value.until) > Date.now(), until: value?.until || null };
        }
        console.error('Play subscription refresh failed:', err.message);
        // An expired cached period may have renewed while Play was down.
        // Report an unknown status so callers retain their last local state.
        if (!(data.active === true && Date.parse(data.until) > Date.now())) throw err;
      }
    }
    return { active: data.active === true && Date.parse(data.until) > Date.now(), until: data.until };
  }

  function register(app, { requireAuth, rateLimit, identityOf, entitlementsFor }) {
    app.post('/payment/google-play/account', requireAuth, rateLimit('/payment/google-play/account'), async (req, res) => {
      try {
        const identity = identityOf(req);
        if (await entitlementsFor(identity).then((ent) => ent.subscribed)) {
          return res.status(409).json({ error: 'already_subscribed' });
        }
        await registerAccount(identity.uid);
        return res.sendStatus(204);
      } catch (_) { return res.sendStatus(503); }
    });
    app.post('/payment/google-play/verify', requireAuth, rateLimit('/payment/google-play/verify'), async (req, res) => {
      try {
        const uid = identityOf(req).uid;
        const result = await verify(uid, req.body.purchaseToken);
        return res.json({ subscribed: result.active, pro_until: result.until });
      } catch (err) {
        console.error('Play purchase verification failed:', err.message);
        return res.status(400).json({ error: 'Purchase could not be verified. Please retry or restore purchases.' });
      }
    });
    // Configure a Pub/Sub authenticated push subscription with this audience and service account.
    app.post('/payment/google-play/notifications', async (req, res) => {
      const audience = process.env.PLAY_PUSH_AUDIENCE;
      const email = process.env.PLAY_PUSH_SERVICE_ACCOUNT;
      if (!audience || !email) return res.sendStatus(503);
      try {
        const bearer = (req.get('Authorization') || '').match(/^Bearer (.+)$/);
        if (!bearer) return res.sendStatus(401);
        const ticket = await new OAuth2Client().verifyIdToken({ idToken: bearer[1], audience });
        const payload = ticket.getPayload();
        if (!payload?.email_verified || payload.email !== email) return res.sendStatus(403);
        const event = JSON.parse(Buffer.from(req.body.message.data, 'base64').toString('utf8'));
        if (event.packageName !== PACKAGE) return res.sendStatus(400);
        if (event.testNotification) {
          console.info('Authenticated Play test notification received');
          return res.sendStatus(204);
        }
        const voided = event.voidedPurchaseNotification;
        if (voided) {
          if (!firestore.isEnabled()) return res.sendStatus(503);
          if (!validOrderId(voided.orderId) || typeof voided.purchaseToken !== 'string') return res.sendStatus(204);
          const ref = firestore.getDb().collection('playOrderRevenue').doc(orderKey(voided.orderId));
          const previous = await ref.get();
          if (!previous.exists) return res.sendStatus(204);
          const order = await request('orders/' + encodeURIComponent(voided.orderId));
          const record = orderRecord(order, { id: voided.orderId, token: voided.purchaseToken,
            uid: previous.data().uid, products: PRODUCTS });
          if (record) await ref.set(record);
          return res.sendStatus(204);
        }
        const token = event.subscriptionNotification?.purchaseToken;
        if (!token) return res.sendStatus(204);
        if (!firestore.isEnabled()) return res.sendStatus(503);
        const db = firestore.getDb();
        const doc = await db.collection('playPurchaseTokens').doc(hash(token)).get();
        let uid = doc.exists ? doc.data().uid : null;
        let purchase = null;
        const observedAt = observationTime();
        if (!uid) {
          // RTDN may arrive before the app verifies a new purchase. Resolve
          // only an account pre-registered by an authenticated client, using
          // identifiers returned by the authenticated Play API.
          try { purchase = await request('subscriptionsv2/tokens/' + encodeURIComponent(token)); }
          catch (err) {
            if (err.status === 404 || err.status === 410) return res.sendStatus(204);
            throw err;
          }
          uid = await resolveNotificationAccount(db, purchase);
          if (!uid) {
            // Ask Pub/Sub to retry while registration/verification catches up.
            console.warn('Play notification has no registered account');
            return res.sendStatus(503);
          }
        }
        try { await verify(uid, token, { notification: true, purchase, observedAt }); }
        catch (err) {
          if (err.status === 404 || err.status === 410) await invalidate(uid, token, observedAt);
          else throw err;
        }
        return res.sendStatus(204);
      } catch (err) {
        console.error('Play notification failed:', err.message);
        return res.sendStatus(503);
      }
    });
  }
  return { verify, status, register, registerAccount, cancelForDeletion };
}

module.exports = { createPlayBilling, entitlement, accountId, resolveNotificationAccount, publisher, PRODUCTS };

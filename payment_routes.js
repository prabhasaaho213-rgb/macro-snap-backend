'use strict';

const crypto = require('crypto');
const { choiceEnabled, createExternalBilling } = require('./play_external_billing');
const { firstSubscriptionCharge, findCapturedSubscriptionPayment, sendAdminAlert } = require('./admin_alerts');
const { CheckoutBusy, withSubscriptionCreation } = require('./subscription_guard');

function matchesPlan(plan, period) {
  if (!['monthly', 'yearly'].includes(period)) return false;
  const amount = period === 'yearly' ? 99900 : 9900;
  return plan?.item?.amount === amount && plan.item.currency === 'INR' &&
    typeof plan.item.name === 'string' &&
    plan.item.name.trim().toLowerCase() === 'macrosnap pro ' + period &&
    plan.period === period && plan.interval === 1;
}

// End of the billing period the customer has ALREADY paid for, as an ISO
// string — null when Razorpay reported no cycle, or the cycle is already over.
//
// `current_end` is the end of the running cycle; `start_at` is the day the
// ₹49 autopay begins, which for a new account is exactly the end of the ₹1
// first month it just paid for. Cancelling a mandate used to switch Pro off on
// the spot and take those paid days with it, so both dates count here.
function paidCycleEnd(sub) {
  if (!sub) return null;
  const future = [sub.current_end, sub.start_at]
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0)
    // Razorpay sends unix seconds; a millisecond value (a fixture, or a newer
    // API) would otherwise read as the year 55000.
    .map((v) => (v > 1e12 ? v : v * 1000))
    .filter((ms) => ms > Date.now());
  if (!future.length) return null;
  return new Date(Math.max(...future)).toISOString();
}

function registerPaymentRoutes(app, {
  razorpay, firestore, requireAuth, rateLimit, identityOf, entitlementsFor,
  introUsedFor, dbAvailable, dbq, sendFailure, proUntilActive, playBilling,
}) {
  const external = createExternalBilling(firestore);
  const directRazorpayEnabled = () =>
    process.env.RAZORPAY_DIRECT_ENABLED === 'true' && !!razorpay &&
    !!process.env.RAZORPAY_WEBHOOK_SECRET && firestore.isEnabled() &&
    (process.env.NODE_ENV !== 'production' ||
      /^rzp_live_/.test(process.env.RAZORPAY_KEY_ID || ''));
  external.register(app);
  app.get('/payment/google-play/choice-config', requireAuth, (req, res) => {
    res.json({ enabled: choiceEnabled() && !!razorpay && firestore.isEnabled() });
  });
  // The separately distributed GitHub APK can use Razorpay without Play's
  // user-choice flow. Play builds never request this route.
  // This reports a boolean only. Subscription creation and verification
  // still require a verified account. The offer can load while Firebase
  // restores the signed-in session.
  let readinessCache;
  async function checkRazorpayReadiness() {
    if (!directRazorpayEnabled()) return false;
    const now = Date.now();
    if (readinessCache && readinessCache.until > now) return readinessCache.result;
    // A configured key can still be revoked or paired with the wrong secret.
    // Check a read-only API call before offering checkout; coalesce concurrent
    // requests so opening the paywall cannot flood Razorpay.
    const result = (async () => {
      let timer;
      try {
        await Promise.race([
          razorpay.plans.all({ count: 1, skip: 0 }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 6000); }),
        ]);
        return true;
      } catch (error) {
        // Provider errors may contain credentials or customer data. Log only
        // the HTTP status and a fixed category.
        const status = Number(error?.statusCode || error?.status || 0);
        console.error('Razorpay read-only readiness failed', { status: Number.isFinite(status) ? status : 0 });
        return false;
      } finally {
        clearTimeout(timer);
      }
    })();
    readinessCache = { until: now + 30000, result };
    return result;
  }
  app.get('/payment/razorpay/direct-config', async (req, res) => {
    res.json({ enabled: await checkRazorpayReadiness() });
  });

  // Existing subscriptions keep their original plan.
  const planIds = new Map();
  async function getPlanId(period) {
    if (!razorpay || !['monthly', 'yearly'].includes(period)) throw new Error('Invalid plan');
    if (planIds.has(period)) return planIds.get(period);
    const amount = period === 'yearly' ? 99900 : 9900;
    const name = 'MacroSnap Pro ' + period;
    let match;
    for (let skip = 0; ; skip += 100) {
      const page = await razorpay.plans.all({ count: 100, skip });
      const items = page.items || [];
      match = items.find(p => matchesPlan(p, period));
      if (match || items.length < 100) break;
    }
    const plan = match || await razorpay.plans.create({
      period, interval: 1,
      item: { name, amount, currency: 'INR', description: 'MacroSnap Pro ' + period + ' subscription' },
      notes: { app: 'macrosnap' },
    });
    planIds.set(period, plan.id);
    return plan.id;
  }

  // ─── Razorpay: Create Recurring Subscription ───────────────────────────────
  // Real ₹49/month recurring billing (first month ₹0): creates a Razorpay
  // Subscription (auto-
  // charges every month) instead of a one-time order. The app opens checkout
  // with the returned subscription_id; Razorpay then charges the customer
  // automatically each billing cycle and fires webhooks we verify below.
  // Turn a user-supplied identifier into a Razorpay contact (+<country><10
  // digits>) when it actually looks like a mobile number. Email logins are
  // common here, so anything that isn't a plain number returns undefined — the
  // hosted page then asks only for the mobile (required for UPI) and prefills
  // the email from the attached customer.
  function normalizeContact(phone) {
    if (!phone || typeof phone !== 'string') return undefined;
    const digits = phone.replace(/\D/g, '');
    if (/^\d{10}$/.test(digits)) return '+91' + digits;
    if (/^91\d{10}$/.test(digits)) return '+91' + digits.slice(-10);
    if (/^\+\d{7,15}$/.test(phone)) return phone;
    return undefined;
  }

  app.post(
    '/payment/create-subscription',
    requireAuth,
    rateLimit('/payment/create-subscription'),
    async (req, res) => {
    let checkoutStage = 'account';
    try {
      // The subscription is created for the TOKEN's user: a client-sent phone
      // would otherwise let anyone attach a payment to someone else's account.
      const id = identityOf(req);
      const phone = id.identifier;
      const name = typeof req.body.name === 'string' ? req.body.name : '';
      const email = id.email;
      if (!phone) return res.status(400).json({ error: 'Identity required' });
      if (!process.env.RAZORPAY_KEY_ID) {
        return res.status(500).json({ error: 'Razorpay not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to .env' });
      }

      // One auto-charging subscription per account. Razorpay happily creates a
      // second one, so without this a second device (or a second tap after a
      // slow network) begins billing the same person twice — and nothing in the
      // app would show it until the statement arrived. With the free trial
      // gone, no skipped path remains: any subscribed account is told
      // "already subscribed" instead of being double-billed.
      const ent = await entitlementsFor(id);
      if (ent.subscribed) {
        return res.status(409).json({
          error: 'already_subscribed',
          message: 'This account already has an active Pro subscription.',
        });
      }

      const planType = req.body.plan_type || 'monthly';
      if (!['monthly', 'yearly'].includes(planType)) return res.status(400).json({ error: 'Invalid plan' });
      const token = req.body.external_transaction_token;
      if (token && !choiceEnabled()) return res.status(503).json({ error: 'Alternative billing unavailable' });
      if (!token && !directRazorpayEnabled()) {
        return res.status(403).json({ error: 'Use the Google Play billing choice flow' });
      }
      const result = await withSubscriptionCreation(firestore, razorpay, id.uid, async (attempt) => {
        // Recheck while holding the shared checkout reservation.
        if ((await entitlementsFor(id)).subscribed) throw new CheckoutBusy();
        let choiceId = null;
        if (token) {
          choiceId = await external.prepare(id.uid, token, planType);
        }
        checkoutStage = 'plan';
        const planId = await getPlanId(planType);

        // Attach a Razorpay customer so the hosted payment page prefills the
        // user's email (and mobile when we have one) instead of asking for them
        // — the user already logged in with their email, so it should never be
        // re-typed. Best-effort: a customer failure never blocks the payment;
        // without a customer the page simply asks for the details as before.
        let customerId;
        try {
          const customerPayload = {
            name: (name && name.trim()) || 'MacroSnap User',
            fail_existing: 0, // reuse the existing customer for repeat subscribers
          };
          if (email && email.trim()) customerPayload.email = email.trim();
          const contact = normalizeContact(phone);
          if (contact) customerPayload.contact = contact;
          if (customerPayload.email || customerPayload.contact) {
            const customer = await razorpay.customers.create(customerPayload);
            customerId = customer.id;
          }
        } catch (e) {
          console.error('Customer prefill failed (continuing without it):', e.message);
        }

        checkoutStage = 'reservation';
        await attempt.start();
        checkoutStage = 'provider_create';
        const subscription = await razorpay.subscriptions.create({
          plan_id: planId,
          // Razorpay stops charging after total_count cycles, so 12 silently
          // ended Pro (and the billing) one year after signup. 100 is Razorpay's
          // own maximum — effectively open-ended — and the webhook still reacts to
          // `halted`/`cancelled`, so a failed card ends the subscription properly.
          total_count: 100,
          customer_notify: 1,
          ...(customerId ? { customer_id: customerId } : {}),
          // NOTE: do NOT pass an inline `customer` block here — Razorpay's
          // Subscriptions API rejects it ("customer is/are not required and
          // should not be sent"). Attach a pre-created customer via `customer_id`
          // instead (verified live) so the hosted page prefills the user's
          // email/contact. The phone travels in `notes` so webhooks can still
          // map the subscription back to the user.
          notes: { phone, checkout_attempt: attempt.id, ...(choiceId ? { play_choice_id: choiceId } : {}) },
        });
        checkoutStage = 'save';
        await attempt.created(subscription.id);

        if (choiceId) await external.attach(choiceId, subscription.id);

        // Track the subscription → user mapping so webhooks can find the user.
        // Write BOTH Postgres (legacy) and Firestore — the Firestore-only
        // deployment has no Postgres, and the webhook falls back to Firestore.
        await dbq(
          `INSERT INTO subscriptions (id, phone, status) VALUES ($1, $2, $3)
           ON CONFLICT (id) DO UPDATE SET phone = EXCLUDED.phone, status = EXCLUDED.status`,
          [subscription.id, phone, subscription.status || 'created']
        );
        try {
          // The token's uid first: resolveUid(phone) is a lookup that misses for an
          // email identity (or a number Firebase does not hold), and this mapping
          // is what /payment/verify trusts to decide who owns the payment.
          const fUid = id.uid || (await firestore.resolveUid(phone));
          await firestore.set(
            'subscriptions/' + subscription.id,
            {
              uid: fUid || null,
              identifier: phone,
              phone: phone,
              status: subscription.status || 'created',
              updatedAt: new Date(),
            },
            { merge: true }
          );
        } catch (_) {}

        return {
          subscription_id: subscription.id,
          amount: planType === 'yearly' ? 99900 : 9900,
          currency: 'INR',
          intro_offer: false,
          razorpay_key: process.env.RAZORPAY_KEY_ID,
          checkout_url: subscription.short_url || null,
        };
      });
      return res.json(result);
    } catch (e) {
      if (e instanceof CheckoutBusy) return res.status(409).json({ error: e.code, message: e.message });
      // Never return raw Razorpay errors, which can contain customer data.
      // Record the failing stage and status so production failures can be traced.
      const status = Number(e?.statusCode || e?.status || 0);
      console.error('Razorpay checkout creation failed', {
        stage: checkoutStage, status: Number.isFinite(status) ? status : 0,
      });
      return res.status(500).json({ error: 'checkout_unavailable' });
    }
  });

  // ─── Razorpay: Verify Payment (order or subscription) ──────────────────────
  // Supports both the legacy one-time order flow and the new recurring
  // subscription flow. Signature format differs:
  //   order:        HMAC(order_id|payment_id)
  //   subscription: HMAC(subscription_id|payment_id)
  app.post('/payment/verify', requireAuth, rateLimit('/payment/verify'), async (req, res) => {
    try {
      const {
        razorpay_order_id,
        razorpay_subscription_id,
        razorpay_payment_id,
        razorpay_signature,
      } = req.body;
      if (!razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ error: 'Missing required fields' });
      }

      // Verify signature using HMAC SHA256
      const signingId = razorpay_subscription_id || razorpay_order_id;
      if (!signingId) {
        return res.status(400).json({ error: 'Missing order or subscription id' });
      }
      // NOTE: the signature field order DIFFERS between flows (Razorpay docs +
      // official SDKs):
      //   orders:        HMAC(order_id|payment_id)
      //   subscriptions: HMAC(payment_id|subscription_id)
      // Getting this backwards makes valid payments fail verification.
      const body = razorpay_subscription_id
        ? `${razorpay_payment_id}|${signingId}`
        : `${signingId}|${razorpay_payment_id}`;
      const expectedSignature = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(body)
        .digest('hex');

      // Timing-safe, like the webhook: `!==` on two strings returns at the first
      // differing byte, which leaks how much of a forged signature was correct
      // to anyone who can time the response.
      const expectedBuf = Buffer.from(expectedSignature, 'hex');
      const receivedBuf = Buffer.from(
        typeof razorpay_signature === 'string' ? razorpay_signature : '',
        'hex'
      );
      if (
        receivedBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(receivedBuf, expectedBuf)
      ) {
        return res.status(400).json({ error: 'Invalid signature' });
      }

      const id = identityOf(req);
      const payment = await razorpay.payments.fetch(razorpay_payment_id);
      if (payment.status !== 'captured') return res.status(202).json({ error: 'payment_pending' });
      if (razorpay_subscription_id && payment.subscription_id && payment.subscription_id !== razorpay_subscription_id) {
        return res.status(400).json({ error: 'Payment subscription mismatch' });
      }

      // ── Who owns this payment? ──────────────────────────────────────────
      // This used to REQUIRE payment.notes.phone and answer 400 without it.
      // Razorpay does not reliably copy a subscription's notes onto its
      // payments, so real subscription payments could be rejected before the
      // webhook ever got a chance to activate them.
      //
      // Sources, most trustworthy first:
      //   1. our own subscriptions/{id} document, written by
      //      create-subscription from the VERIFIED token — it holds uid + phone;
      //   2. the payment's own notes (the legacy order flow puts the phone here);
      //   3. the subscription object, whose notes we set at creation.
      // The token's identity is the last resort: it is verified, and the
      // signature check above already proved the payment is genuine.
      let ownerPhone = null;
      let ownerUid = null;
      if (razorpay_subscription_id) {
        const mapping = await firestore.get(
          'subscriptions/' + razorpay_subscription_id
        );
        if (mapping) {
          if (typeof mapping.uid === 'string' && mapping.uid) ownerUid = mapping.uid;
          if (typeof mapping.identifier === 'string' && mapping.identifier) {
            ownerPhone = mapping.identifier;
          } else if (typeof mapping.phone === 'string' && mapping.phone) {
            ownerPhone = mapping.phone;
          }
        }
      }
      if (!ownerPhone && typeof payment.notes?.phone === 'string' && payment.notes.phone) {
        ownerPhone = payment.notes.phone;
      }
      if (!ownerPhone && payment.subscription_id) {
        try {
          const sub = await razorpay.subscriptions.fetch(payment.subscription_id);
          if (typeof sub?.notes?.phone === 'string' && sub.notes.phone) {
            ownerPhone = sub.notes.phone;
          }
        } catch (e) {
          console.warn(
            'Could not read subscription ' + payment.subscription_id + ':',
            e.message
          );
        }
      }

      const phone = ownerPhone || id.identifier;
      if (!phone) {
        console.error('Could not determine the owner of payment', {
          payment_id: razorpay_payment_id,
          subscription_id: razorpay_subscription_id || null,
        });
        return res.status(400).json({ error: 'Could not identify user for this payment' });
      }

      // Only the account that paid may verify this payment. The uid from our own
      // mapping is definitive; the identifier comparison is the fallback for a
      // subscription created before that mapping existed. When the mapping names
      // the caller, a different identifier must NOT lock them out (the same
      // person can have both a phone and an email identity).
      const foreignByUid = !!(ownerUid && id.uid && ownerUid !== id.uid);
      const foreignById = !!(
        !ownerUid &&
        ownerPhone &&
        id.identifier &&
        ownerPhone !== id.identifier
      );
      if (foreignByUid || foreignById) {
        return res.status(403).json({ error: 'Payment does not belong to this account' });
      }

      if (razorpay_subscription_id) {
        const sub = await razorpay.subscriptions.fetch(razorpay_subscription_id);
        if (sub.notes?.play_choice_id) {
          await external.record(sub.notes.play_choice_id, sub.id, payment);
          try { await external.deliver(payment.id); }
          catch (_) { console.warn('Play external report queued for retry'); }
        }
      }

      // Where the activation actually landed. A response of success:true means
      // "you are Pro", and the app unlocks Pro locally on it — so it may only be
      // sent when a store really recorded the subscription.
      let activatedIn = null;

      // Postgres rows are keyed by the identifier and only exist where Postgres
      // is configured; dbq() is a silent no-op without it.
      if (dbAvailable) {
        const p = await dbq(
          `INSERT INTO payments (phone, transaction_ref, amount, status)
           VALUES ($1, $2, $3, 'approved')`,
          [phone, razorpay_payment_id, (payment.amount || 4900) / 100]
        );
        if (p._failed) {
          console.error('Payment insert failed for', razorpay_payment_id);
        }
        // intro_used: a verified payment means the ₹1 intro (if any) is spent;
        // every later subscription for this account bills ₹49 from day one.
        const u = await dbq(
          'INSERT INTO users (phone, subscribed, intro_used) VALUES ($1, true, true) ON CONFLICT (phone) DO UPDATE SET subscribed = true, intro_used = true',
          [phone]
        );
        if (!u._failed) activatedIn = 'postgres';
        if (razorpay_subscription_id) {
          try {
            await dbq(
              'UPDATE users SET subscription_id = $1 WHERE phone = $2',
              [razorpay_subscription_id, phone]
            );
          } catch (e) {
            console.error('subscription_id save failed:', e.message);
          }
        }
      }

      // Firestore is the source of truth in production, and its docs are keyed
      // by the Firebase UID. That UID comes from the VERIFIED TOKEN — not from
      // resolveUid(payment.notes.phone), which returns null for an email login
      // or a number Firebase does not know. That miss used to skip activation
      // entirely while the response still said success:true, so a paying user
      // stayed on the free tier and nothing anywhere recorded a failure.
      const fUid = ownerUid || id.uid || (await firestore.resolveUid(phone));
      if (fUid && firestore.isEnabled()) {
        const userDocs = await firestore.set(
          'users/' + fUid,
          {
            subscribed: true,
            // Marks the ₹1 intro as spent the moment a genuine payment is
            // verified — the same ledger YouTube/Apple keep per account.
            intro_used: true,
            subscriptionId: razorpay_subscription_id || null,
          },
          { merge: true }
        );
        if (userDocs) activatedIn = 'firestore';
        // The subscription/payment records are audit trail, not activation, so
        // they do not decide the response.
        if (razorpay_subscription_id) {
          await firestore.set('subscriptions/' + razorpay_subscription_id, {
            uid: fUid,
            identifier: phone,
            status: 'active',
            createdAt: new Date(),
          }, { merge: true });
        }
        await firestore.set('payments/' + razorpay_payment_id, {
          uid: fUid,
          identifier: phone,
          transactionRef: razorpay_payment_id,
          amount: (payment.amount || 4900) / 100,
          currency: payment.currency || 'INR',
          status: 'approved',
          createdAt: Number(payment.created_at) > 0
            ? new Date(Number(payment.created_at) * 1000) : new Date(),
        }, { merge: true });
      }

      if (!activatedIn) {
        console.error('Payment verified but not persisted', {
          payment_id: razorpay_payment_id,
          uid: id.uid || null,
          firestore: firestore.isEnabled(),
          postgres: dbAvailable,
        });
        // 202 (not 5xx): the money DID go through, and the webhook may still
        // activate the account. The client shows "payment received, Pro will
        // activate shortly" instead of pretending everything is fine.
        return res.status(202).json({
          error: 'activation_pending',
          message:
            'Payment received but the subscription could not be saved yet. ' +
            'It will activate automatically; quote this payment id to support if it does not.',
          payment_id: razorpay_payment_id,
        });
      }

      // Checkout sees the paid authorization, including the ₹1 upfront addon.
      // The webhook uses the same subscription ID to deduplicate both paths.
      const checkoutPaymentAge = Date.now() - Number(payment.created_at) * 1000;
      if (checkoutPaymentAge >= 0 && checkoutPaymentAge < 48 * 60 * 60 * 1000 &&
          firstSubscriptionCharge('subscription.authenticated', { id: razorpay_subscription_id }, payment)) {
        try {
          await sendAdminAlert(firestore, 'new_subscription', razorpay_subscription_id);
        } catch (error) {
          console.warn('Admin checkout alert failed:', error.code || error.message);
        }
      }
      res.json({ success: true, subscribed: true });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // ─── Razorpay: Webhook (recurring billing lifecycle) ───────────────────────
  // Razorpay calls this on every subscription event: initial charge, monthly
  // auto-charges, pauses, cancellations, failures. We verify the HMAC signature
  // against the raw body, then update the user's Pro status accordingly so
  // access stays in sync even when the app never re-opens.
  //
  // Events handled:
  //   subscription.activated / payment.captured / subscription.charged → Pro ON
  //   subscription.completed (all 12 charges paid)                      → Pro ON
  //   subscription.cancelled / subscription.paused / subscription.halted→ Pro OFF
  app.post('/payment/webhook', async (req, res) => {
    try {
      const signature = req.headers['x-razorpay-signature'];
      if (!signature) return res.status(400).json({ error: 'Missing signature' });
      const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
      if (!secret) {
        console.error('Razorpay webhook received but RAZORPAY_WEBHOOK_SECRET is not set.');
        return res.status(500).json({ error: 'Webhook secret not configured' });
      }

      // The signature covers the EXACT bytes Razorpay sent. Re-serializing
      // req.body would verify a body we constructed, not the one that arrived, so
      // a missing raw capture is a rejection rather than a fallback.
      if (!req.rawBody) {
        return res.status(400).json({ error: 'Missing raw body' });
      }
      const rawBody = req.rawBody.toString();
      const expected = crypto
        .createHmac('sha256', secret)
        .update(rawBody)
        .digest();
      const received = Buffer.from(signature, 'hex');
      // Timing-safe comparison (constant length guard first so mismatched
      // lengths can't throw in timingSafeEqual).
      if (received.length !== expected.length ||
          !crypto.timingSafeEqual(received, expected)) {
        return res.status(400).json({ error: 'Invalid webhook signature' });
      }

      const event = req.body;
      const eventType = event?.event || '';
      if (eventType === 'refund.processed') {
        const refund = event?.payload?.refund?.entity;
        if (refund?.payment_id) {
          await external.refund(refund.payment_id, refund);
          try { await external.deliver(refund.id); }
          catch (_) { console.warn('Play external refund report queued for retry'); }
        }
      }
      const eventAt = Number(event?.created_at) || 0;
      let sub = event?.payload?.subscription?.entity;
      let payment = event?.payload?.payment?.entity;
      const subscriptionId = sub?.id || payment?.subscription_id;
      // Payment-only webhooks can omit the subscription entity and its
      // billing-choice note. Fetch it before acknowledging the charge.
      if (!sub && /^sub_[A-Za-z0-9]+$/.test(subscriptionId || '') && payment?.status === 'captured') {
        sub = await razorpay.subscriptions.fetch(subscriptionId);
      }
      // Razorpay may authenticate the subscription before its first payment
      // appears as captured, or omit the payment entirely in this event.
      if (eventType === 'subscription.authenticated' &&
          /^sub_[A-Za-z0-9]+$/.test(sub?.id || '') &&
          !firstSubscriptionCharge(eventType, sub, payment) &&
          await firestore.get('subscriptions/' + subscriptionId)) {
        try {
          payment = await findCapturedSubscriptionPayment(razorpay, sub, payment, eventAt);
        } catch (_) {
          console.warn('First subscription payment lookup will retry');
        }
        if (!firstSubscriptionCharge(eventType, sub, payment)) {
          // Leave webhookLog untouched so the provider can retry after capture.
          return res.status(503).json({ error: 'payment_capture_pending' });
        }
      }
      const alertNewSubscription = firstSubscriptionCharge(eventType, sub, payment);
      const finish = async (body) => {
        if (alertNewSubscription) await sendAdminAlert(firestore, 'new_subscription', subscriptionId);
        return res.json(body);
      };
      // Razorpay retries a webhook until it gets a 2xx, and it does not promise
      // delivery order. Two consequences the old handler ignored:
      //   * a retried `subscription.charged` re-activated an account whose
      //     subscription had since been cancelled;
      //   * an event that arrives late (after a newer one was applied) rewound
      //     the state it carried.
      // Both are settled against what this server has already applied: the
      // event id is recorded once, and state changes are only applied when the
      // event is at least as new as the last one applied to that subscription.
      // Every processed event is recorded in webhookLog/{id} — a payment that
      // never activates (or an event we can't map to a user) is visible within
      // minutes instead of silently returning { received: true }.
      const eventHeader = req.headers['x-razorpay-event-id'] || event?.id || '';
      const logEventId = /^[A-Za-z0-9_-]{1,128}$/.test(eventHeader)
        ? eventHeader
        : 'evt_' + crypto.createHash('sha256').update(rawBody).digest('hex');
      // Idempotency: an event id we have already logged is a RETRY, not new
      // information. Answering 200 (not an error) is what stops Razorpay
      // retrying it forever.
      const seen = await firestore.get('webhookLog/' + logEventId);
      if (seen && seen.seenAt) {
        return await finish({ received: true, duplicate: true });
      }

      if (!subscriptionId) {
        try {
          await firestore.set('webhookLog/' + logEventId, {
            event: event?.event || '',
            outcome: 'no_subscription',
            seenAt: new Date(),
            receivedAt: new Date(),
          }, { merge: true });
        } catch (_) {}
        return res.json({ received: true });
      }

      // Find the phone for this subscription. Try, in order: Postgres (legacy),
      // payment notes, the subscription entity's own notes, and finally the
      // Firestore subscriptions/{id} mapping written by create-subscription.
      // The Firestore-only deployment has no Postgres rows, so the Firestore
      // mapping (or the subscription's notes) is what actually resolves the
      // user — without it the webhook would silently do nothing.
      let phone = null;
      try {
        const row = await dbq('SELECT phone FROM subscriptions WHERE id = $1', [subscriptionId]);
        phone = row.rows[0]?.phone || null;
      } catch (_) {}
      if (!phone && payment?.notes?.phone) phone = payment.notes.phone;
      if (!phone && sub?.notes?.phone) phone = sub.notes.phone;
      if (!phone) {
        try {
          const subDoc = await firestore
            .getDb()
            .collection('subscriptions')
            .doc(subscriptionId)
            .get();
          if (subDoc.exists) phone = (subDoc.data() || {}).phone || null;
        } catch (_) {}
      }
      if (sub?.notes?.play_choice_id && payment?.status === 'captured') {
        await external.record(sub.notes.play_choice_id, subscriptionId, payment);
        try { await external.deliver(payment.id); }
        catch (_) { console.warn('Play external report queued for retry'); }
      }
      // Count actual captured charges, including renewals that do not open
      // Checkout. Both paths use the same payment ID, so retries and replays
      // cannot add a second revenue entry.
      if (phone && ['subscription.authenticated', 'subscription.charged', 'payment.captured'].includes(eventType) &&
          payment?.status === 'captured' && payment.currency === 'INR' &&
          /^pay_[A-Za-z0-9_]+$/.test(payment.id || '') &&
          Number.isSafeInteger(payment.amount) && payment.amount > 0) {
        const fUid = await firestore.resolveUid(phone);
        await firestore.set('payments/' + payment.id, {
          uid: fUid || null,
          identifier: phone,
          transactionRef: payment.id,
          amount: payment.amount / 100,
          currency: payment.currency,
          status: 'approved',
          createdAt: new Date((Number(payment.created_at) || eventAt || Date.now() / 1000) * 1000),
        }, { merge: true });
      }
      // Activate on first charge + each monthly auto-charge. NOTE: Razorpay
      // subscriptions have a max of 12 charges, then subscription.completed
      // fires — we treat that as the term ending (Pro off, user re-subscribes)
      // rather than giving free Pro forever after month 12.
      const turnOn =
        alertNewSubscription ||
        eventType.includes('activated') ||
        eventType.includes('captured') ||
        eventType === 'subscription.charged';
      const turnOff =
        eventType === 'subscription.completed' ||
        eventType.includes('cancelled') ||
        eventType.includes('paused') ||
        eventType.includes('halted');
      // A single failed charge is NOT the end of a subscription. Razorpay retries
      // every failed attempt and only emits subscription.halted once those
      // retries are exhausted (or the mandate is revoked). Treating the first
      // payment.failed as an off-switch cut off customers whose card was charged
      // successfully on the last retry minutes later — they paid, and the app had
      // already told them they were not Pro.
      const paymentFailed = eventType.includes('failed');

      // Ordering: never rewind a subscription to an older event than the last
      // one applied. The marker is written with each state change below.
      let lastEventAt = 0;
      if (eventAt) {
        try {
          const applied = await firestore.get('subscriptions/' + subscriptionId);
          lastEventAt = Number(applied && applied.lastEventAt) || 0;
        } catch (_) {}
        if (lastEventAt && eventAt < lastEventAt) {
          try {
            await firestore.set('webhookLog/' + logEventId, {
              event: eventType,
              subscriptionId,
              phone: phone || null,
              outcome: 'stale',
              eventAt,
              lastEventAt,
              seenAt: new Date(),
              receivedAt: new Date(),
            }, { merge: true });
          } catch (_) {}
          return await finish({ received: true, stale: true });
        }
      }

      let outcome;
      if (!phone) {
        outcome = 'unresolved';
      } else if (turnOn) {
        await dbq(
          'INSERT INTO users (phone, subscribed, intro_used) VALUES ($1, true, true) ON CONFLICT (phone) DO UPDATE SET subscribed = true, intro_used = true, subscription_id = $2',
          [phone, subscriptionId]
        );
        try {
          await dbq('UPDATE subscriptions SET status = $1, updated_at = NOW() WHERE id = $2', [sub?.status || 'active', subscriptionId]);
        } catch (_) {}
        // Firestore mirror: activate user + subscription doc (best-effort).
        {
          const fUid = await firestore.resolveUid(phone);
          if (fUid) {
            // intro_used rides along on every charge: after the first one the
            // ₹1 intro is spent, so a later re-subscribe bills ₹49 from day one.
            await firestore.set('users/' + fUid, { subscribed: true, intro_used: true, subscriptionId: subscriptionId || null }, { merge: true });
          }
          if (subscriptionId) {
            await firestore.set('subscriptions/' + subscriptionId, { uid: fUid || null, identifier: phone, status: sub?.status || 'active', lastEventAt: eventAt || Date.now(), updatedAt: new Date() }, { merge: true });
          }
        }
        outcome = 'activated';
      } else if (paymentFailed) {
        // Keep whatever state the account already has: a paying customer stays
        // Pro through the retry window, and someone who never paid stays free.
        outcome = 'payment_failed_grace';
      } else if (turnOff) {
        // ── Cancelling stops the NEXT charge, not days already paid for ──
        // This used to switch Pro off the moment the mandate died. Subscribe
        // with the ₹1 first month, cancel the autopay a week later, and the app
        // answered "not Pro — subscribe again" for a month the customer had
        // already paid for. The paid cycle now runs to its end: `subscribed`
        // goes false (nothing will ever auto-charge again) while `pro_until`
        // carries the window — the same field the referral reward uses, so
        // entitlementsFor() and /subscription/status already honour it.
        const paidUntil = paidCycleEnd(sub);
        await dbq(
          paidUntil
            ? 'UPDATE users SET subscribed = false, pro_until = $1 WHERE phone = $2'
            : 'UPDATE users SET subscribed = false WHERE phone = $1',
          paidUntil ? [paidUntil, phone] : [phone]
        );
        try {
          await dbq('UPDATE subscriptions SET status = $1, updated_at = NOW() WHERE id = $2', [sub?.status || 'cancelled', subscriptionId]);
        } catch (_) {}
        // Firestore mirror: deactivate user + subscription doc (best-effort).
        {
          const fUid = await firestore.resolveUid(phone);
          if (fUid) {
            await firestore.set(
              'users/' + fUid,
              paidUntil
                ? { subscribed: false, pro_until: paidUntil, pro_until_at: new Date(paidUntil) }
                : { subscribed: false },
              { merge: true }
            );
          }
          if (subscriptionId) {
            await firestore.set('subscriptions/' + subscriptionId, { status: sub?.status || 'cancelled', lastEventAt: eventAt || Date.now(), updatedAt: new Date() }, { merge: true });
          }
        }
        outcome = 'deactivated';
      } else {
        // Known event but no state change required (e.g. subscription.created).
        outcome = 'ignored';
      }

      try {
        const fUid = phone ? await firestore.resolveUid(phone) : null;
        await firestore.set('webhookLog/' + logEventId, {
          event: eventType,
          subscriptionId,
          phone: phone || null,
          uid: fUid || null,
          outcome,
          status: sub?.status || null,
          eventAt: eventAt || null,
          seenAt: new Date(),
          receivedAt: new Date(),
        }, { merge: true });
      } catch (_) {}

      return await finish({ received: true });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });



  async function paymentStatusHandler(req, res) {
    try {
      // Identity from the token — the URL no longer carries an identifier.
      const identity = identityOf(req);
      const phone = identity.identifier;
      const play = await playBilling?.status(identity.uid);
      // Firestore first (DB-less deployment's source of truth), Postgres
      // fallback — same pattern as /subscription/status.
      let subscribed = false;
      let payment = null;
      // Whether the ₹1 intro month is still available to this account — the
      // paywall shows ₹1 copy only when the server says so, so a re-subscriber
      // is never promised a price their checkout will not charge.
      let proUntil = null;
      let introUsed = false;
      try {
        const fUid = await firestore.resolveUid(phone);
        if (fUid && firestore.isEnabled()) {
          const doc = await firestore.getDb().collection('users').doc(fUid).get();
          if (doc.exists) {
            subscribed = doc.data().subscribed === true;
            introUsed = doc.data().intro_used === true;
            // A cancelled subscription can still have days of the cycle it has
            // already paid for. Reporting false here made the app's payment poll
            // say "free" while /subscription/status said "Pro".
            if (!subscribed && proUntilActive(doc.data().pro_until)) {
              subscribed = true;
              proUntil = doc.data().pro_until;
            }
          }
          const snap = await firestore
            .getDb()
            .collection('payments')
            .where('identifier', '==', phone)
            .get();
          let newest = null;
          (snap.docs || []).forEach((d) => {
            const data = d.data();
            const t = data.createdAt ? new Date(data.createdAt).getTime() : 0;
            if (!newest || t > newest._t) newest = { ...data, _t: t };
          });
          if (newest) {
            // Any payment record means this identity has paid before.
            introUsed = true;
            payment = {
              transactionRef: newest.transactionRef || null,
              amount: newest.amount || null,
              status: newest.status || null,
              createdAt: newest.createdAt ? new Date(newest.createdAt).toISOString() : null,
            };
          }
        }
      } catch (_) {}
      if (!subscribed && !payment) {
        const user = await dbq('SELECT subscribed, intro_used, pro_until FROM users WHERE phone = $1', [phone]);
        const payments = await dbq(
          'SELECT * FROM payments WHERE phone = $1 ORDER BY created_at DESC LIMIT 1',
          [phone]
        );
        subscribed = user.rows[0]?.subscribed || false;
        introUsed = introUsed || user.rows[0]?.intro_used === true;
        if (!subscribed && proUntilActive(user.rows[0]?.pro_until)) {
          subscribed = true;
          proUntil = user.rows[0].pro_until;
        }
        payment = payments.rows[0] || null;
        if (payment) introUsed = true;
      }
      if (!subscribed && play?.active) {
        subscribed = true;
        proUntil = play.until;
      }
      res.json({
        subscribed,
        payment,
        intro_eligible: !introUsed,
        ...(proUntil ? { pro_until: proUntil } : {}),
      });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  }

  // Phase 2: the user's own payment status, identified by the token alone. The
  // legacy path still answers (its param is ignored) for installed versions.
  app.get('/me/payment/status', requireAuth, paymentStatusHandler);
  app.get('/payment/status/:phone', requireAuth, paymentStatusHandler);
}

module.exports = { registerPaymentRoutes, matchesPlan };

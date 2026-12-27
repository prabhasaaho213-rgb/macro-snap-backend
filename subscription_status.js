'use strict';

function registerSubscriptionStatus(app, {
  requireAuth, identityOf, isAdminUser, playBilling, firestore,
  proUntilActive, dbq, dbAvailable = false, sendFailure,
}) {
  app.get('/subscription/status', requireAuth, async (req, res) => {
    try {
      // Identity from the token; query params are ignored.
      const id = identityOf(req);
      const phone = id.phone || id.identifier;
      const email = id.email;
      if (!phone && !email) return res.status(400).json({ error: 'Identity required' });
      // resolveUid() looks the account up in userIndex by its primary identifier.
      const identifier = id.identifier || email || phone;

      // The owner is always subscribed (custom claim, never an email match).
      if (isAdminUser(id)) return res.json({ subscribed: true });
      let play;
      try {
        play = await playBilling.status(id.uid);
      } catch (err) {
        console.error('Play subscription status unavailable:', err.message);
        return res.status(503).json({ error: 'subscription_status_unavailable' });
      }
      if (play?.active) return res.json({ subscribed: true, pro_until: play.until });

      // Firestore is the source of truth (Phase 3) — check users/{uid} first.
      // introUsed rides along so the FREE answer can say whether the ₹1 intro
      // month is still available (the paywall and upsell teasers only promise
      // ₹1 when the server says it is real for this account).
      let introUsed = false;
      const fUid = id.uid || await firestore.resolveUid(identifier);
      if (!firestore.isEnabled() && !dbAvailable) {
        return res.status(503).json({ error: 'subscription_status_unavailable' });
      }
      if (firestore.isEnabled() && !fUid) {
        return res.status(503).json({ error: 'subscription_status_unavailable' });
      }
      if (fUid && firestore.isEnabled()) {
        try {
          const doc = await firestore.getDb().collection('users').doc(fUid).get();
          if (doc.exists && doc.data().subscribed === true) {
            // pro_until rides along so the app can show the end date.
            return res.json({
              subscribed: true,
              ...(doc.data().pro_until ? { pro_until: doc.data().pro_until } : {}),
            });
          }
          if (doc.exists && proUntilActive(doc.data().play_pro_until_at)) {
            return res.json({ subscribed: true, pro_until: new Date(doc.data().play_pro_until_at.toDate?.() || doc.data().play_pro_until_at).toISOString() });
          }
          if (doc.exists) introUsed = doc.data().intro_used === true;
          // Legacy payers predate the flag: their payment record is the proof.
          const paid = await firestore
            .getDb()
            .collection('payments')
            .where('identifier', '==', identifier)
            .get();
          if (paid && !paid.empty) introUsed = true;
          // A referral's 30-day window counts as Pro until pro_until passes.
          if (doc.exists && proUntilActive(doc.data().pro_until)) {
            const proUntil = doc.data().pro_until;
            if (!doc.data().pro_until_at) {
              await firestore.set('users/' + fUid, {
                pro_until_at: new Date(proUntil),
              }, { merge: true });
            }
            return res.json({ subscribed: true, pro_until: proUntil });
          }
          // The old 30-day free trial no longer applies to anyone — a stored
          // trial_started_at on an old doc is ignored here, exactly like in
          // entitlementsFor(). Only a paid/referral/admin account is Pro.
        } catch (err) {
          console.error('Subscription lookup failed:', err.message);
          return res.status(503).json({ error: 'subscription_status_unavailable' });
        }
      }

      // Postgres fallback (legacy / when Firestore has no user doc).
      let user = null;
      if (phone) {
        const r = await dbq('SELECT subscribed, pro_until, intro_used FROM users WHERE phone = $1 LIMIT 1', [phone]);
        if (r._failed) return res.status(503).json({ error: 'subscription_status_unavailable' });
        user = r.rows[0] || null;
      }
      if (!user && email) {
        const r = await dbq('SELECT subscribed, pro_until, intro_used FROM users WHERE email = $1 LIMIT 1', [email]);
        if (r._failed) return res.status(503).json({ error: 'subscription_status_unavailable' });
        user = r.rows[0] || null;
      }
      if (user?.subscribed) {
        return res.json({
          subscribed: true,
          ...(user.pro_until ? { pro_until: user.pro_until } : {}),
        });
      }
      if (user && user.intro_used) introUsed = true;
      if (user && identifier) {
        const paid = await dbq(
          "SELECT id FROM payments WHERE phone = $1 AND status = 'approved' LIMIT 1",
          [identifier]
        );
        if (paid.rows[0]) introUsed = true;
      }
      if (proUntilActive(user && user.pro_until)) return res.json({ subscribed: true, pro_until: user.pro_until });
      res.json({ subscribed: false, intro_eligible: !introUsed });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });
}

module.exports = { registerSubscriptionStatus };

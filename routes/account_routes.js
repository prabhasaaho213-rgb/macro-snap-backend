'use strict';

function registerAccountRoutes(app, {
  FRIEND_INDEX,
  LEADERBOARD_META,
  TOMBSTONE_RETENTION_MONTHS,
  TOMBSTONE_SECRET,
  crypto,
  dbAvailable,
  dbq,
  deleteEveryMatching,
  entitlementsFor,
  firestore,
  getOrCreateReferralCode,
  identityOf,
  isAdminUser,
  playBilling,
  pool,
  rateLimit,
  razorpay,
  removeFriendMembership,
  requireAuth,
  sendFailure,
  tombstoneFingerprint,
  trustedIdentifier
}) {
  app.post('/register', requireAuth, async (req, res) => {
    try {
      // The name is user data the client may choose; the IDENTITY is not — it
      // comes from the verified token (auth.js), never from the request body.
      const { name } = req.body;
      // Bounded: the app caps a nickname at 15 characters, but this is a public
      // endpoint and the value is mirrored into userIndex for every future
      // restore, so an unbounded string (up to the 1 MB body limit) would be
      // stored and replayed onto every device.
      const safeName =
        typeof name === 'string' ? name.trim().slice(0, 40) : '';
      const id = identityOf(req);
      const identifier = id.identifier;
      const email = id.email;
      if (!identifier) return res.status(400).json({ error: 'Identity required' });
      if (email && safeName) {
        await dbq(
          'INSERT INTO users (phone, email, name) VALUES ($1, $2, $3) ON CONFLICT (phone) DO UPDATE SET email = $2, name = $3',
          [identifier, email, safeName]
        );
      } else {
        await dbq('INSERT INTO users (phone) VALUES ($1) ON CONFLICT (phone) DO NOTHING', [identifier]);
      }
      const user = await dbq('SELECT * FROM users WHERE phone = $1', [identifier]);
      const row = user.rows[0] || {};
      // Firestore mirror: user doc + identifier index (best-effort). NOTE: the
      // mirror never writes `subscribed` — registration must not touch an
      // existing user's paid state, and on the DB-less deployment the Postgres
      // row is empty so `row.subscribed` would be undefined (which the Admin
      // SDK rejects as an invalid field value).
      {
        const fUid = id.uid;
        if (fUid) {
          await firestore.set('users/' + fUid, {
            identifier: identifier,
            email: email || null,
            name: safeName,
          }, { merge: true });
          // Only an identifier the account has proved it owns may be indexed —
          // see trustedIdentifier().
          if (trustedIdentifier(id) === identifier) {
            await firestore.set('userIndex/' + identifier, { uid: fUid, name: safeName }, { merge: true });
          }
        }
      }
      res.json({ phone: row.phone || identifier, subscribed: row.subscribed || false });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // Returns the stored profile name for an identifier (phone or email) so the
  // app can restore a previously-chosen nickname after a reinstall / on a new
  // device — an existing user must never be re-asked for a nickname.
  app.get('/user/profile', requireAuth, async (req, res) => {
    try {
      // Query params are ignored: the profile returned is always the caller's.
      const id = identityOf(req);
      const identifier = id.identifier;
      if (!identifier) return res.status(400).json({ error: 'Identity required' });
      // An unverified email must not read the index entry either: that document
      // may belong to the address's real owner.
      const indexable = trustedIdentifier(id) === identifier;
      // Firestore first (the DB-less deployment's source of truth): the
      // /register mirror writes userIndex/{identifier}.name so a nickname is
      // never lost after reinstall. Falls back to Postgres when absent.
      let name = null;
      try {
        const fUid = indexable ? id.uid : null;
        if (fUid && firestore.isEnabled()) {
          const user = await firestore.getDb().collection('users').doc(fUid).get();
          if (user.exists && typeof user.data().name === 'string') name = user.data().name;
          const idx = await firestore.getDb().collection('userIndex').doc(identifier).get();
          if (name === null && idx.exists && idx.data().uid === fUid && typeof idx.data().name === 'string') {
            name = idx.data().name;
          }
        }
      } catch (_) {}
      if (name === null) {
        const user = await dbq('SELECT name FROM users WHERE phone = $1', [identifier]);
        name = (user.rows[0] || {}).name || null;
      }
      res.json({ name });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // Saves a renamed profile to the ACCOUNT.
  //
  // GET /user/profile above is what a fresh install calls to restore the name,
  // and it reads `userIndex` — which only /register ever wrote. A rename never
  // reached it, so uninstalling and signing in again fetched the registration
  // name and visibly undid the rename. This writes every copy the restore path
  // and the boards read, so the name follows the account, not the device.
  app.post('/user/profile', requireAuth, rateLimit('/user/profile'), async (req, res) => {
    try {
      const raw = (req.body || {}).name;
      const safeName = typeof raw === 'string' ? raw.trim().slice(0, 40) : '';
      if (!safeName) return res.status(400).json({ error: 'name_required' });

      const id = identityOf(req);
      const identifier = id.identifier;
      if (!identifier) return res.status(400).json({ error: 'Identity required' });

      // Postgres is the non-Firestore deployment's store; best-effort here so a
      // DB-less host still saves the Firestore copies below.
      try {
        await dbq(
          'INSERT INTO users (phone, name) VALUES ($1, $2) ON CONFLICT (phone) DO UPDATE SET name = $2',
          [identifier, safeName]
        );
      } catch (e) {
        console.warn('name save (postgres) failed:', e && e.message);
      }

      const fUid = id.uid;
      if (fUid && firestore.isEnabled()) {
        // Same rule as /register: only an identifier the account proved it owns
        // may be written into the shared index.
        if (trustedIdentifier(id) === identifier) {
          await firestore.set(
            'userIndex/' + identifier,
            { uid: fUid, name: safeName },
            { merge: true }
          );
        }
        await firestore.set('users/' + fUid, { name: safeName }, { merge: true });
        // A member's leaderboard row carries its own copy of the name. Update it
        // in place, but never create meta for an account that never joined.
        const meta = await firestore.get(LEADERBOARD_META + '/' + fUid);
        if (meta) {
          await firestore.set(
            LEADERBOARD_META + '/' + fUid,
            { name: safeName, updatedAt: new Date() },
            { merge: true }
          );
        }
      }
      res.json({ name: safeName });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.post('/referral/generate', requireAuth, async (req, res) => {
    try {
      // A referral code belongs to the caller — the body's phone is ignored.
      const identifier = identityOf(req).identifier;
      if (!identifier) return res.status(400).json({ error: 'Identity required' });
      res.json({ referral_code: await getOrCreateReferralCode(identifier) });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.get('/me/referral-code', requireAuth, async (req, res) => {
    try {
      const identifier = identityOf(req).identifier;
      if (!identifier) return res.status(400).json({ error: 'Identity required' });
      res.json({ referral_code: await getOrCreateReferralCode(identifier) });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // Retired endpoint for older clients. Existing time-limited entitlements
  // still expire normally; this route never grants a new reward.
  app.post('/referral/apply', requireAuth, rateLimit('/referral/apply'), (req, res) => {
    return res.status(410).json({ error: 'referral_rewards_discontinued' });
  });

  // The server owns the shared daily scan allowance. Local counts are a
  // display estimate; reset_at is the next IST midnight in UTC.
  app.get('/me/entitlements', requireAuth, async (req, res) => {
    try {
      const id = identityOf(req);
      if (!id.identifier && !id.uid) return res.status(400).json({ error: 'Identity required' });
      res.json(await entitlementsFor(id));
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // --- Subscription verification (Firestore first, Postgres fallback) ------
  // Compatibility status for older clients. New free trials are disabled; this
  // endpoint always reports inactive unless the signed-in account is admin.
  app.get('/trial/status', requireAuth, async (req, res) => {
    try {
      // FREE TRIALS ARE REMOVED — for existing and new users alike. The endpoint
      // still answers so older installed app versions receive a clean "no
      // trial" answer and drop their stored countdown (the server's no-trial
      // verdict is authoritative) instead of erroring on the removed grant.
      // The owner/admin account is the only always-free Pro tier.
      const id = identityOf(req);
      if (isAdminUser(id)) return res.json({ admin: true, active: false, daysLeft: 0 });
      res.json({ active: false, expired: false, daysLeft: 0 });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.post('/account/delete', requireAuth, async (req, res) => {
    try {
      // You can only delete the account you are signed in as.
      const id = identityOf(req);
      const phone = id.phone || id.identifier;
      const email = id.email;
      const identifier = phone || email;
      if (!identifier) return res.status(400).json({ error: 'Identity required' });
      if (isAdminUser(id)) return res.status(403).json({ error: 'Admin account cannot be deleted' });

      // 1) Resolve the uid before anything is wiped: it is the key for the
      //    Firestore documents removed in step 4.
      //
      //    Nothing about the old free trial is captured any more. The trial is
      //    gone, nothing reads its marker, and "when this person started a trial
      //    that no longer exists" is not something worth remembering about a
      //    deleted account.
      const fUid = id.uid || await firestore.resolveUid(identifier);
        // Keep the purchase-token index until Google confirms cancellation.
        if (fUid && firestore.isEnabled()) {
          try { await playBilling.cancelForDeletion(fUid); }
          catch (err) {
            console.error('[account/delete] Play cancellation failed:', err.message);
            return res.status(503).json({ error: 'play_cancellation_failed',
              message: 'Could not stop Google Play renewal. Manage your subscription in Google Play and retry.' });
          }
        }


        // 2) Write the tombstone. It holds NO email, phone or name — only an HMAC
      //    fingerprint of the identifier, which is enough to answer "has this
      //    identity spent the ₹1 month?" and useless for anything else. See
      //    tombstoneFingerprint() for why, and for the retention window.
      const fingerprint = tombstoneFingerprint(identifier);
      // Without a real key a fingerprint enforces nothing (anyone with the
      // source can reproduce the development key), and writing one also deletes
      // the legacy cleartext document — the only remaining evidence that this
      // account deleted. So a run using the development key leaves the tombstone
      // store completely alone, and says why.
      const tombstonesEnforce = Boolean(TOMBSTONE_SECRET);
      if (!tombstonesEnforce && (firestore.isEnabled() || dbAvailable)) {
        console.error(
          "tombstone NOT written: TOMBSTONE_SECRET is unset, so the fingerprint would " +
            "use the insecure development key and enforce nothing. Set TOMBSTONE_SECRET " +
            "to the production value, or do not point this run at a real database."
        );
      }
      if (tombstonesEnforce && firestore.isEnabled()) {
        await firestore.set('deletedAccounts/' + fingerprint, {
          deleted_at: new Date().toISOString(),
        });
        // Remove the old raw-identifier document written by earlier builds: it
        // carries the email in cleartext and nothing reads that id any more.
        try {
          await firestore.del(
            'deletedAccounts/' + String(identifier).toLowerCase()
          );
        } catch (_) {}
        // Storage limitation, Firestore half. This matters more than the SQL copy
        // below: production runs without DATABASE_URL (the startup log says
        // "running without Postgres"), so the SQL purge never executes there and
        // the policy's "deleted automatically after 24 months" would be a promise
        // no code keeps. Expired fingerprints are removed here, on the next
        // deletion, whichever store the deployment actually uses.
        try {
          const db = firestore.getDb();
          const cutoff = new Date(
            Date.now() - TOMBSTONE_RETENTION_MONTHS * 30.44 * 24 * 3600 * 1000
          ).toISOString();
          const snap = await db
            .collection('deletedAccounts')
            .where('deleted_at', '<', cutoff)
            .get();
          const expired = (snap && snap.docs) || [];
          // Firestore commits cap at 500 operations, so a busy year's worth of
          // expired records cannot go in one batch. 400 leaves room to spare.
          for (let i = 0; i < expired.length; i += 400) {
            const batch = db.batch();
            expired.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
            await batch.commit();
          }
        } catch (e) {
          // A purge that fails silently is a retention promise nobody can see
          // breaking. The deletion itself still succeeds — this must never turn
          // into a failed account deletion — but it has to be in the logs.
          console.error(
            'tombstone purge failed (Firestore):',
            e && e.message ? e.message : e
          );
        }
      }
      if (tombstonesEnforce && dbAvailable) {
        try {
          await dbq(
            `INSERT INTO deleted_accounts (identifier) VALUES ($1)
           ON CONFLICT (identifier) DO UPDATE SET deleted_at = NOW()`,
            [fingerprint]
          );
          // Storage limitation, enforced by the write that creates the rows:
          // fingerprints older than the retention window go on the next deletion.
          await dbq(
            `DELETE FROM deleted_accounts
           WHERE deleted_at < NOW() - ($1 || ' months')::interval`,
            [String(TOMBSTONE_RETENTION_MONTHS)]
          );
        } catch (e) {
          // Same rule as the Firestore half: never fail the deletion, always
          // leave a trace that the purge did not run.
          console.error(
            'tombstone purge failed (Postgres):',
            e && e.message ? e.message : e
          );
        }
      }

      // 3) Wipe personal data — Postgres.
      if (dbAvailable) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('DELETE FROM meals WHERE phone = $1', [identifier]);
          await client.query('DELETE FROM habit_data WHERE phone = $1', [identifier]);
          await client.query('DELETE FROM subscriptions WHERE phone = $1', [identifier]);
          await client.query('DELETE FROM payments WHERE phone = $1', [identifier]);
          await client.query('DELETE FROM users WHERE phone = $1 OR email = $1', [identifier]);
          await client.query('COMMIT');
        } catch (e) {
          try { await client.query('ROLLBACK'); } catch (_) {}
          throw e;
        } finally {
          client.release();
        }
      }

      // 4) Wipe personal data — Firestore. Every step is CHECKED now. This used
      //    to delete the account's meals in ONE unbounded batch (Firestore caps a
      //    commit at 500 writes), swallow every failure, skip the `mealPhotos`
      //    collection the privacy policy promises to delete, and answer
      //    {ok:true} regardless — so a large account or a transient Firestore
      //    error left data behind while the app said the account was gone.
      const failures = [];
      let authDeleted = false;
      if (fUid && firestore.isEnabled()) {
        const db = firestore.getDb();
        const note = (what, e) => {
          const detail = e && e.message ? e.message : String(e || 'failed');
          console.error('[account/delete] ' + what + ':', detail);
          failures.push(what);
        };

        // 4a) Stop the billing FIRST. A deleted account whose Razorpay mandate is
        //     still live keeps being auto-charged for a subscription it can no
        //     longer see, let alone cancel.
        let subs = [];
        try {
          const snap = await db
            .collection('subscriptions')
            .where('uid', '==', fUid)
            .get();
          subs = snap.docs;
        } catch (e) {
          note('subscription lookup', e);
        }
        for (const doc of subs) {
          const subId = doc.id;
          const status = String((doc.data() || {}).status || '').toLowerCase();
          if (['cancelled', 'completed', 'expired', 'halted'].includes(status)) {
            continue;
          }
          if (!razorpay) {
            note('subscription ' + subId + ' not cancelled (Razorpay not configured)');
            continue;
          }
          try {
            // false = cancel now rather than at the end of the cycle: this is an
            // account deletion, and a final charge after it would be
            // unexplainable to the user who asked to be deleted.
            await razorpay.subscriptions.cancel(subId, false);
          } catch (e) {
            // A mandate that is already gone answers 400. Re-read before treating
            // it as a failure, so retrying the deletion is not blocked forever.
            let alreadyGone = false;
            try {
              const live = await razorpay.subscriptions.fetch(subId);
              alreadyGone = ['cancelled', 'completed', 'expired', 'halted'].includes(
                String((live && live.status) || '').toLowerCase()
              );
            } catch (_) {}
            if (!alreadyGone) note('subscription ' + subId + ' not cancelled', e);
          }
        }

        // Remove server-only Play indexes after cancellation.
        if (fUid && firestore.isEnabled()) {
          try {
            await db.collection('playAccountIds').doc(crypto.createHash('sha256').update(fUid).digest('hex')).delete();
            const tokens = await db.collection('playPurchaseTokens').where('uid', '==', fUid).get();
            for (let i = 0; i < tokens.docs.length; i += 400) {
              const batch = db.batch();
              for (const doc of tokens.docs.slice(i, i + 400)) batch.delete(doc.ref);
              await batch.commit();
            }
          } catch (e) { note('Play index cleanup', e); }
        }

        // 4b) Account-owned collections, in bounded batches.
        const owned = [
          ['meals', () => db.collection('meals').where('uid', '==', fUid)],
          ['mealPhotos', () => db.collection('mealPhotos').where('uid', '==', fUid)],
          ['payments', () => db.collection('payments').where('uid', '==', fUid)],
          ['Play order revenue', () => db.collection('playOrderRevenue').where('uid', '==', fUid)],
          ['referrals', () => db.collection('referrals').where('uid', '==', fUid)],
        ];
        for (const [label, query] of owned) {
          try {
            await deleteEveryMatching(db, query());
          } catch (e) {
            note(label + ' not fully deleted', e);
          }
        }
        // Leaderboard entries carry the display name, so they are personal data
        // too. The collection-group query needs an index; a failure is recorded
        // rather than fatal, and the retry can finish it.
        // Board rows are ephemeral (weekly reset, name + points only), so a
        // missing collection-group index is logged rather than turning every
        // deletion into a "failed" state the user cannot act on.
        try {
          await deleteEveryMatching(
            db,
            db.collectionGroup('entries').where('uid', '==', fUid)
          );
        } catch (e) {
          note('leaderboard entries not cleared', e);
        }
        // Private-league membership: the league index, the member document
        // (display name) and this week's rows. The collection-group delete above
        // clears every `entries` row, but a `members` document is keyed by uid
        // and carries the name, so it is not covered by that query.
        let friendCleanupOk = true;
        try {
          const indexDoc = await db.collection(FRIEND_INDEX).doc(fUid).get();
          const leagueIds =
            indexDoc.exists && Array.isArray(indexDoc.data().ids)
              ? [
                  ...new Set(
                    indexDoc.data().ids.filter((v) => typeof v === 'string')
                  ),
                ].slice(0, 20)
              : [];
          for (const leagueId of leagueIds) {
            try {
              await removeFriendMembership(leagueId, fUid);
            } catch (e) {
              friendCleanupOk = false;
              note('friend league membership ' + leagueId, e);
            }
          }
        } catch (e) {
          friendCleanupOk = false;
          note('friend league memberships', e);
        }
        // Two-way sync adds a tombstone tree for deleted meals and year-sized
        // water-history documents below habitData/{uid}. Delete those child
        // records before removing account data, or nested personal data survives.
        for (const [label, root, child] of [
          ['meal deletion markers', db.collection('mealTombstones').doc(fUid), 'meals'],
          ['habit data and water history', db.collection('habitData').doc(fUid), 'waterHistory'],
        ]) {
          try {
            if (typeof db.recursiveDelete === 'function') {
              await db.recursiveDelete(root);
            } else {
              const documents = await root.collection(child).get();
              for (let i = 0; i < documents.docs.length; i += 400) {
                const batch = db.batch();
                documents.docs.slice(i, i + 400).forEach((doc) => batch.delete(doc.ref));
                await batch.commit();
              }
              await root.delete();
            }
          } catch (e) {
            note(label + ' not fully deleted', e);
          }
        }
        // Single documents. The safe helpers return false on failure instead of
        // throwing, so every result is checked.
        // `leaderboardMeta` holds the display name, area and join state;
        // `stepLog` is the account's walking history; `scanLog` is the per-day
        // scan counts the score is paid against. All three are personal data and
        // none is inside an `entries` collection, so all three have to go here.
        for (const col of [
          'dietProfiles',
          'recentFoods',
          'userPreferences',
          'analytics',
          'recipes',
          'leaderboardMeta',
          'stepLog',
          'scanLog',
          'playSubscriptions',
          'textLogUsage',
          'aiDailyUsage',
          'aiMonthlyUsage',
          'friendIndex',
          'userIndex',
          'users',
        ]) {
          if (col === 'friendIndex' && !friendCleanupOk) continue;
          const docId = col === 'userIndex' ? identifier : fUid;
          const ok = await firestore.del(col + '/' + docId);
          if (!ok) note(col + '/' + docId + ' not deleted');
        }
        // The Play account index is keyed by a hash of the Firebase UID.
        const playAccountKey = crypto.createHash('sha256').update(fUid).digest('hex');
        if (!await firestore.del('aiMonthlySpend/' + playAccountKey)) {
          note('aiMonthlySpend not deleted');
        }
        if (!await firestore.del('playAccountIds/' + playAccountKey)) {
          note('playAccountIds not deleted');
        }
        // Remove stored Play tokens and contributed records for this account.
        for (const [collection, field] of [['playPurchaseTokens', 'uid'], ['foodSubmissions', 'submittedBy']]) {
          try {
            const docs = await db.collection(collection).where(field, '==', fUid).get();
            for (let i = 0; i < docs.size; i += 400) {
              const batch = db.batch();
              docs.docs.slice(i, i + 400).forEach((doc) => batch.delete(doc.ref));
              await batch.commit();
            }
          } catch (e) { note(collection + ' not fully deleted', e); }
        }
        // The subscription and payment records themselves, after the mandate is
        // dead — never before, or the cancellation would have nothing to look up.
        for (const doc of subs) {
          const ok = await firestore.del('subscriptions/' + doc.id);
          if (!ok) note('subscriptions/' + doc.id + ' not deleted');
        }
      }

      // 5) The sign-in identity itself. When the device's own delete() failed
      //    (Firebase requires a recent login) the app used to sign out anyway,
      //    leaving a usable Firebase account behind a screen that said the
      //    account was gone. The Admin SDK needs no fresh login.
      // Keep the identity usable for a retry until every cleanup step succeeds.
      // Deleting it first would make the remaining personal data unreachable.
      if (fUid && failures.length === 0) {
        const admin = firestore.getAdmin ? firestore.getAdmin() : null;
        if (!admin) {
          // Unreachable for a real request: requireAuth verifies tokens WITH the
          // Admin SDK, so no authenticated call arrives without it. Logged so a
          // misconfigured deployment is visible instead of silent.
          console.error('[account/delete] auth not deleted: Firebase Admin unavailable');
          failures.push('auth account not deleted');
        } else {
          try {
            await admin.auth().deleteUser(fUid);
            authDeleted = true;
          } catch (e) {
            if (e && e.code === 'auth/user-not-found') {
              authDeleted = true; // already gone — the desired end state
            } else {
              console.error(
                '[account/delete] auth deleteUser:',
                e && e.message ? e.message : e
              );
              failures.push('auth account not deleted');
            }
          }
        }
      }

      if (failures.length) {
        // 202, not 200: most of the account is gone (its sign-in may already be),
        // but the app must not claim a clean deletion. "Partly deleted" is a
        // retryable state — neither success nor "nothing happened".
        return res.status(202).json({
          ok: false,
          incomplete: true,
          auth_deleted: authDeleted,
          error: 'account_deletion_incomplete',
          message:
            'Some account data could not be deleted yet. Retry from Settings, or email macrosnap7@gmail.com and we will finish it.',
        });
      }

      res.json({ ok: true, auth_deleted: authDeleted });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });
}

module.exports = { registerAccountRoutes };

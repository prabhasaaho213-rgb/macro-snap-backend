'use strict';

function registerLeaderboardRoutes(app, {
  FREE_STEP_CAP,
  LEADERBOARD_META,
  MAX_MOVES_PER_WEEK,
  claimName,
  commitOps,
  firestore,
  identityOf,
  isProAccount,
  lb,
  leaderboardGc,
  normalizeDayMap,
  rateLimit,
  readStepDays,
  reconcilePriorWeek,
  requireAuth,
  scoreWeekFacts,
  sendFailure,
  writeStepDays
}) {
  // ── Account-scoped step history ──────────────────────────────────────────
  //
  // Steps used to reach the server only through /leaderboard/sync, which rejects
  // an account that has not joined a board (`area_required`). So a non-member's
  // walking lived on one phone only and a reinstall destroyed it. These two
  // routes store the per-day totals against the verified account instead, which
  // is what makes "delete and reinstall, sign in, steps are back" true — with or
  // without Health Connect and with or without a leaderboard entry.
  app.post('/steps/sync', requireAuth, rateLimit('/steps/sync'), async (req, res) => {
    try {
      const uid = identityOf(req).uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'steps_unavailable' });
      }
      const db = firestore.getDb();
      const incoming = normalizeDayMap((req.body || {}).days);
      const stored = await readStepDays(db, uid);
      const merged = { ...stored };
      const today = lb.todayKey();
      let changed = false;
      for (const [day, steps] of Object.entries(incoming)) {
        // A future day cannot have been walked yet: a phone whose clock is ahead
        // would otherwise pre-load the rest of the week.
        if (day > today) continue;
        // A day that is more than a day old is final. Without this a modified
        // app could keep topping up every past day of the week it liked.
        if (lb.stepDayFrozen(day, today)) continue;
        // Every day has a plausible maximum. Today's grows with the elapsed
        // hours (`stepCeiling`); a past day is capped at a full day's walking.
        // This is the only path that writes step history without a board, so it
        // needs the same ceiling the scoring pass applies.
        const ceiling =
          day === today ? lb.stepCeiling() : lb.MAX_PAST_DAY_STEPS;
        const claim = Math.min(steps, ceiling);
        // A day only grows. A device that has been offline for a week must not
        // overwrite a fuller history another device already uploaded.
        if (claim > (merged[day] || 0)) {
          merged[day] = claim;
          changed = true;
        }
      }
      if (changed) await writeStepDays(db, uid, merged);
      res.json({ ok: true, stepDays: merged });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.get('/steps/me', requireAuth, async (req, res) => {
    try {
      const uid = identityOf(req).uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'steps_unavailable' });
      }
      const stepDays = await readStepDays(firestore.getDb(), uid);
      res.json({ stepDays });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.post(
    '/leaderboard/sync',
    requireAuth,
    rateLimit('/leaderboard/sync'),
    async (req, res) => {
      try {
        const id = identityOf(req);
        const uid = id.uid;
        if (!uid) return res.status(400).json({ error: 'identity_required' });
        if (!firestore.isEnabled()) {
          return res.status(503).json({ error: 'leaderboard_unavailable' });
        }
        const db = firestore.getDb();
        const body = req.body && typeof req.body === 'object' ? req.body : {};

        // Field names as seen in the shipped 1.5.22 build, with the obvious
        // aliases tolerated so an app build that nests them still syncs.
        const area = body.location || body.area || body.profile || {};
        const state = lb.stateKey(
          body.stateKey || body.state || area.stateKey || area.state
        );
        const district = lb.slug(
          body.districtKey || body.district || area.districtKey || area.district || ''
        );
        if (!state || !district) {
          return res.status(400).json({ error: 'area_required' });
        }

        const week = lb.isoWeek();
        const today = lb.todayKey();
        const moderationDoc = await db.collection('leaderboardModeration').doc(uid).get();
        const moderation = moderationDoc.exists ? moderationDoc.data() : null;
        if (moderation?.suspended === true) {
          return res.status(403).json({ error: 'leaderboard_suspended' });
        }

        // ── Where this account competes, with the 3-moves-a-week limit ──────
        // A failed metadata read must not reset the move limit or leave old rows.
        const metaDoc = await db.collection(LEADERBOARD_META).doc(uid).get();
        const meta = (metaDoc.exists ? metaDoc.data() : null) || null;
        let moves = Number(meta && meta.week === week.week ? meta.moves : 0) || 0;
        let finalState = state;
        let finalDistrict = district;
        let locationLocked = false;
        const sameArea =
          !!meta && meta.stateKey === state && meta.districtKey === district;
        if (
          meta &&
          meta.week === week.week &&
          !sameArea &&
          moves >= MAX_MOVES_PER_WEEK
        ) {
          // Out of moves: keep them on the board they already compete in.
          finalState = lb.stateKey(meta.stateKey) || state;
          finalDistrict = lb.slug(meta.districtKey || '') || district;
          locationLocked = true;
        } else if (meta && meta.week === week.week && !sameArea) {
          // A new week starts at zero moves, even when the area changed.
          moves = Math.min(moves + 1, MAX_MOVES_PER_WEEK);
        }

        const scopes = lb.boardsFor(finalState, finalDistrict);

        // Movement is the one bucket no stored document proves, so the free
        // tier's step ceiling is enforced server-side too: a modified client
        // must not be able to buy the whole 100 movement points.
        const pro = await isProAccount(id);
        // A final Sunday log can arrive late. Refresh existing prior-week
        // rows on subsequent syncs without recreating a departed membership.
        try {
          await reconcilePriorWeek(db, uid, body, week, today, pro, moderation,
            (previous) => scopes.map((scope) => db.collection('leaderboard')
              .doc(previous.week).collection('scopes').doc(scope).collection('entries').doc(uid)));
        } catch (e) {
          console.error('[leaderboard] prior week refresh failed:', e && e.message);
        }
        const { dayPoints, weekPoints: scoredWeekPoints, stepLog } = await scoreWeekFacts(
          db,
          uid,
          body,
          week,
          today,
          pro ? null : FREE_STEP_CAP
        );
        const weekPoints = moderation?.resetWeek === week.week ? 0 : scoredWeekPoints;

        // ── Display name, unique on the board it lands on ──────────────────
        const claimedName =
          typeof body.name === 'string' && body.name.trim()
            ? body.name
            : typeof body.displayName === 'string' && body.displayName.trim()
              ? body.displayName
              : (meta && meta.name) || '';
        const name = await claimName(db, week.week, scopes[2], uid, claimedName);
        // The picture rides with the row: the boards are read straight from
        // these documents by every other phone, so the avatar has to be in them.
        const avatar = lb.publicAvatar(body.avatar);

        // Persist the merged step history BEFORE the board write: a board that
        // survives without its steps would score zero tomorrow.
        await writeStepDays(db, uid, stepLog);

        // ── Write the three boards ─────────────────────────────────────────
        // Queued as plain operations, committed in chunks (see commitOps): a
        // commit is capped at 500 operations, and the cleanup below used to queue
        // a delete for EVERY scope in the week. That collection grows with each
        // district that scores (India has 700+), so one week could exceed the cap
        // and fail the whole sync for everyone — stalling the feature.
        const ops = [];
        // Marker documents: a scope (or week) that only holds subcollections is
        // invisible to `.get()`, and both the stale-board cleanup below and the
        // cleanup cron enumerate these collections.
        const weekRef = db.collection('leaderboard').doc(week.week);
        ops.push({
          ref: weekRef,
          data: { week: week.week, startDate: week.dates[0], updatedAt: new Date() },
        });
        for (const scope of scopes) {
          ops.push({
            ref: weekRef.collection('scopes').doc(scope),
            data: { scope, week: week.week, updatedAt: new Date() },
          });
          ops.push({
            ref: db
              .collection('leaderboard')
              .doc(week.week)
              .collection('scopes')
              .doc(scope)
              .collection('entries')
              .doc(uid),
            data: {
              uid,
              name,
              // The comparison key for name uniqueness: one equality query can
              // then answer "is this name taken?" without reading the board.
              nameKey: lb.nameKey(name),
              avatar,
              points: weekPoints,
              week: week.week,
              scope,
              stateKey: finalState,
              districtKey: finalDistrict,
              updatedAt: new Date(),
            },
          });
        }
        // Leaving a district must not leave a row behind on the old board. Only
        // the boards this account was actually on can hold such a row, and the
        // meta document remembers that area — so the cleanup is the account's own
        // three boards, never every scope in the week.
        const previousState = meta ? lb.stateKey(meta.stateKey) : null;
        const previousDistrict = meta ? lb.slug(meta.districtKey || '') : '';
        if (previousState && previousDistrict) {
          for (const scope of lb.boardsFor(previousState, previousDistrict)) {
            if (scopes.includes(scope)) continue;
            for (let offset = 0; offset < 4; offset++) {
              const oldWeek = lb.isoWeek(Date.now() - offset * 7 * 86400000).week;
              ops.push({
                ref: db.collection('leaderboard').doc(oldWeek)
                  .collection('scopes').doc(scope).collection('entries').doc(uid),
                del: true,
              });
            }
          }
        }
        // Keep the area pointer and board changes in the same batch. Otherwise
        // a failed metadata write can strand a row in an untracked district.
        ops.push({
          ref: db.collection(LEADERBOARD_META).doc(uid),
          data: {
            week: week.week,
            stateKey: finalState,
            districtKey: finalDistrict,
            moves,
            name,
            avatar,
            joined: true,
            updatedAt: new Date(),
          },
        });
        await commitOps(db, ops);

        res.json({
          ok: true,
          status: 'ok',
          week: week.week,
          weekId: week.week,
          scopes,
          points: weekPoints,
          todayPoints: dayPoints
            .filter((d) => d.dateKey === today)
            .reduce((sum, d) => sum + d.points, 0),
          dayPoints,
          stepDays: stepLog,
          name,
          stateKey: finalState,
          districtKey: finalDistrict,
          locationLocked,
        });
      } catch (e) {
        return sendFailure(req, res, e);
      }
    }
  );

  // ─── Restore this account's leaderboard state ──────────────────────────────
  // Join state, area and step history used to live ONLY in the phone's
  // SharedPreferences, so uninstalling the app (or signing in on a new phone)
  // lost all three: the page asked a joined user to join again, and yesterday's
  // movement points vanished because the step totals that produced them were
  // gone. This route is the restore path for a fresh install.
  app.get('/leaderboard/me', requireAuth, async (req, res) => {
    try {
      const id = identityOf(req);
      const uid = id.uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'leaderboard_unavailable' });
      }
      const db = firestore.getDb();
      const week = lb.isoWeek();
      const today = lb.todayKey();

      const meta = await firestore.get(LEADERBOARD_META + '/' + uid);
      const name = meta && typeof meta.name === 'string' ? meta.name : '';
      const state = meta ? lb.stateKey(meta.stateKey) : null;
      const district = meta ? lb.slug(meta.districtKey || '') : '';

      let joined = !!(meta && meta.joined === true);
      // Meta documents written by the OLD sync had no `joined` field, and that
      // sync only ever wrote one for an account that had joined. Absence of the
      // flag is therefore a join, not a leave (a leave deleted the document).
      if (meta && typeof meta.joined === 'undefined' && state && district) {
        joined = true;
      }
      if (!joined && state && district) {
        // Legacy rows (written before `joined` existed) still count as joined
        // while this week's entry is on the account's country board.
        try {
          const entry = await db
            .collection('leaderboard')
            .doc(week.week)
            .collection('scopes')
            .doc(lb.boardsFor(state, district)[0])
            .collection('entries')
            .doc(uid)
            .get();
          joined = entry.exists;
        } catch (_) {}
      }

      res.json({
        ok: true,
        joined,
        name,
        stateKey: state,
        districtKey: district,
        week: week.week,
        weekId: week.week,
        today,
        stepDays: await readStepDays(db, uid),
      });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.post('/leaderboard/leave', requireAuth, async (req, res) => {
    try {
      const id = identityOf(req);
      const uid = id.uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'leaderboard_unavailable' });
      }
      const db = firestore.getDb();
      const week = lb.isoWeek().week;
      const metaDoc = await db.collection(LEADERBOARD_META).doc(uid).get();
      const meta = (metaDoc.exists ? metaDoc.data() : null) || null;
      const state = meta ? lb.stateKey(meta.stateKey) : null;
      const district = meta ? lb.slug(meta.districtKey || '') : '';

      // One batched delete, aimed at the boards this account could be on.
      //
      // This used to read EVERY scope in the week and then make one request per
      // row, and it only ever cleaned the CURRENT week — last week's row (name
      // and points included) stood until the 28-day cron. Now the account's own
      // area tells us the three boards, the weeks still inside retention are
      // covered, and the whole thing is one commit (chunked, see commitOps).
      const weeks = [week];
      for (let i = 1; i < 4; i++) {
        weeks.push(lb.isoWeek(Date.now() - i * 7 * 86400000).week);
      }
      const ops = [];
      if (state && district) {
        for (const w of weeks) {
          for (const scope of lb.boardsFor(state, district)) {
            ops.push({
              ref: db
                .collection('leaderboard')
                .doc(w)
                .collection('scopes')
                .doc(scope)
                .collection('entries')
                .doc(uid),
              del: true,
            });
          }
        }
      } else {
        // Legacy meta without an area: the scope list is the only way to find the
        // rows, and only the current week is enumerable cheaply.
        try {
          const scopesSnap = await db
            .collection('leaderboard')
            .doc(week)
            .collection('scopes')
            .get();
          for (const doc of scopesSnap.docs) {
            ops.push({ ref: doc.ref.collection('entries').doc(uid), del: true });
          }
        } catch (e) {
          console.error(
            '[leaderboard/leave] board read failed:',
            e && e.message ? e.message : e
          );
          return res.status(503).json({ error: 'leaderboard_unavailable' });
        }
      }
      // Mark membership as left in the same batch that removes its rows.
      ops.push({
        ref: db.collection(LEADERBOARD_META).doc(uid),
        data: {
          ...(meta || {}),
          joined: false,
          moves: meta?.week === week ? (Number(meta.moves) || 0) : 0,
          week,
          updatedAt: new Date(),
        },
      });
      try {
        await commitOps(db, ops);
      } catch (e) {
        console.error(
          '[leaderboard/leave] board delete failed:',
          e && e.message ? e.message : e
        );
        return res.status(503).json({ error: 'leaderboard_unavailable' });
      }
      res.json({ ok: true, joined: false });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.post('/cron/leaderboard-gc', leaderboardGc);

  app.get('/cron/leaderboard-gc', leaderboardGc);
}

module.exports = { registerLeaderboardRoutes };

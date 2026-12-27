'use strict';

function registerFriendsRoutes(app, {
  FREE_STEP_CAP,
  FRIEND_CODES,
  FRIEND_INDEX,
  FRIEND_LEAGUE,
  FRIEND_MAX_LEAGUES,
  FRIEND_MAX_MEMBERS,
  INVITE_EVENTS,
  LEADERBOARD_META,
  OPEN_SQUAD_PREFIX,
  claimName,
  cleanLeagueName,
  crypto,
  firestore,
  friendCode,
  friendIndexIds,
  friendLeagueView,
  friendMembers,
  identityOf,
  isLeaderboardSuspended,
  isProAccount,
  lb,
  listFriendLeagues,
  normalizeFriendCode,
  rateLimit,
  reconcilePriorWeek,
  removeFriendMembership,
  requireAuth,
  saveFriendIndexIds,
  scoreWeekFacts,
  sendFailure,
  writeStepDays
}) {
  app.post('/join/event', rateLimit('/join/event'), async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const event = typeof body.event === 'string' ? body.event : '';
      // Validate before anything else, so the contract holds even where
      // Firestore is not configured.
      if (!INVITE_EVENTS.has(event)) {
        return res.status(400).json({ error: 'invalid_event' });
      }
      if (!firestore.isEnabled()) return res.json({ ok: true, skipped: true });
      const code = normalizeFriendCode(body.code) || '';
      const id = crypto.randomBytes(8).toString('hex');
      await firestore.set('inviteEvents/' + id, {
        event,
        code,
        at: new Date(),
      });
      return res.json({ ok: true });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.post('/friends/league', requireAuth, rateLimit('/friends/league'), async (req, res) => {
    try {
      const id = identityOf(req);
      const uid = id.uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'friends_unavailable' });
      }
      if (await isLeaderboardSuspended(uid)) {
        return res.status(403).json({ error: 'leaderboard_suspended' });
      }
      if (!(await isProAccount(id))) {
        return res.status(403).json({ error: 'pro_required' });
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const ids = await friendIndexIds(uid);
      if (ids.length >= FRIEND_MAX_LEAGUES) {
        return res.status(409).json({
          error: 'too_many_leagues',
          limit: FRIEND_MAX_LEAGUES,
        });
      }

      // A code must be unique FOREVER: friendCodes is the lookup, so a collision
      // would deliver an invite to a stranger's league.
      let code = null;
      for (let attempt = 0; attempt < 6 && !code; attempt++) {
        const candidate = friendCode();
        const taken = await firestore.get(FRIEND_CODES + '/' + candidate);
        if (!taken) code = candidate;
      }
      if (!code) return res.status(503).json({ error: 'code_unavailable' });

      const week = lb.isoWeek().week;
      const leagueId = crypto.randomBytes(9).toString('hex');
      const league = {
        name: cleanLeagueName(body.name),
        code,
        ownerUid: uid,
        createdAt: new Date(),
        week,
        memberCount: 1,
      };
      const displayName = lb.publicName(
        typeof body.displayName === 'string' ? body.displayName : ''
      );
      const ownerAvatar = lb.publicAvatar(body.avatar);

      await firestore.set(FRIEND_LEAGUE + '/' + leagueId, league);
      await firestore.set(FRIEND_CODES + '/' + code, {
        leagueId,
        createdAt: new Date(),
      });
      await firestore.set(FRIEND_LEAGUE + '/' + leagueId + '/members/' + uid, {
        uid,
        name: displayName,
        avatar: ownerAvatar,
        joinedAt: new Date(),
      });
      // A zero row now, so the owner sees themselves on the board before the
      // first score sync rather than an "empty" league.
      await firestore.set(
        FRIEND_LEAGUE + '/' + leagueId + '/weeks/' + week + '/entries/' + uid,
        {
          uid,
          name: displayName,
          avatar: ownerAvatar,
          points: 0,
          week,
          updatedAt: new Date(),
        }
      );
      await saveFriendIndexIds(uid, [...ids, leagueId]);

      res.json({
        ok: true,
        league: await friendLeagueView(leagueId, league, week, uid),
      });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // What a code points at, without joining. Lets the app say "that invite
  // expired" or "that league is full" before it opens a league screen or sends
  // a free account into the paywall, instead of failing after the fact.
  app.get('/friends/invite/:code', requireAuth, async (req, res) => {
    try {
      const uid = identityOf(req).uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'friends_unavailable' });
      }
      const code = normalizeFriendCode(req.params.code);
      if (!code) return res.status(400).json({ error: 'invalid_code' });
      const pointer = await firestore.get(FRIEND_CODES + '/' + code);
      const leagueId =
        pointer && typeof pointer.leagueId === 'string' ? pointer.leagueId : null;
      const league = leagueId
        ? await firestore.get(FRIEND_LEAGUE + '/' + leagueId)
        : null;
      if (!leagueId || !league) {
        return res.status(404).json({ error: 'code_not_found' });
      }
      const members = await friendMembers(leagueId);
      const ids = await friendIndexIds(uid);
      return res.json({
        ok: true,
        valid: true,
        code,
        name: cleanLeagueName(league.name),
        memberCount: members.length,
        full: members.length >= FRIEND_MAX_MEMBERS,
        alreadyMember: ids.includes(leagueId),
      });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.post('/friends/join', requireAuth, rateLimit('/friends/join'), async (req, res) => {
    try {
      const id = identityOf(req);
      const uid = id.uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'friends_unavailable' });
      }
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const code = normalizeFriendCode(body.code);
      if (!code) return res.status(400).json({ error: 'invalid_code' });
      const db = firestore.getDb();
      const pro = await isProAccount(id);
      const week = lb.isoWeek().week;
      const joinerName = lb.publicName(body.displayName);
      const joinerAvatar = lb.publicAvatar(body.avatar);
      const pointerRef = db.collection(FRIEND_CODES).doc(code);
      const indexRef = db.collection(FRIEND_INDEX).doc(uid);
      const moderationRef = db.collection('leaderboardModeration').doc(uid);
      const result = await db.runTransaction(async (tx) => {
        const [pointer, index, moderation] = await Promise.all([
          tx.get(pointerRef), tx.get(indexRef), tx.get(moderationRef),
        ]);
        if (moderation.data()?.suspended === true) return { error: 'leaderboard_suspended' };
        const leagueId = pointer.data()?.leagueId;
        if (typeof leagueId !== 'string') return { error: 'code_not_found' };
        const leagueRef = db.collection(FRIEND_LEAGUE).doc(leagueId);
        const memberRef = leagueRef.collection('members').doc(uid);
        const [league, member] = await Promise.all([tx.get(leagueRef), tx.get(memberRef)]);
        if (!league.exists || league.data()?.closing) return { error: 'code_not_found' };
        const ids = Array.isArray(index.data()?.ids)
          ? [...new Set(index.data().ids.filter(v => typeof v === 'string'))] : [];
        if (member.exists) return { leagueId, alreadyMember: true, trialDays: 0 };
        if (ids.length >= FRIEND_MAX_LEAGUES) return { error: 'too_many_leagues' };
        const count = Number(league.data()?.memberCount) || 0;
        if (count >= FRIEND_MAX_MEMBERS) return { error: 'league_full' };
        if (!pro) return { error: 'pro_required' };
        const trialDays = 0;
        tx.set(memberRef, { uid, name: joinerName, avatar: joinerAvatar,
          joinedAt: new Date(), via: 'invite', invitedByCode: code });
        tx.set(leagueRef.collection('weeks').doc(week).collection('entries').doc(uid),
          { uid, name: joinerName, avatar: joinerAvatar, points: 0, week, updatedAt: new Date() });
        tx.set(leagueRef, { memberCount: count + 1 }, { merge: true });
        tx.set(indexRef, { ids: [...new Set([...ids, leagueId])], updatedAt: new Date() });
        return { leagueId, alreadyMember: false, trialDays };
      });
      if (result.error) {
        const status = result.error === 'code_not_found' ? 404 :
          ['pro_required', 'leaderboard_suspended'].includes(result.error) ? 403 : 409;
        return res.status(status).json({ error: result.error });
      }
      const { leagueId, trialDays, alreadyMember } = result;
      const league = await firestore.get(FRIEND_LEAGUE + '/' + leagueId);
      const fresh =
        (await firestore.get(FRIEND_LEAGUE + '/' + leagueId)) || league;
      res.json({
        ok: true,
        trialDays,
        alreadyMember,
        league: await friendLeagueView(leagueId, fresh, week, uid),
      });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.get('/friends/leagues', requireAuth, async (req, res) => {
    try {
      const uid = identityOf(req).uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'friends_unavailable' });
      }
      res.json({
        ok: true,
        week: lb.isoWeek().week,
        leagues: await listFriendLeagues(uid),
      });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // Match a Pro member into this week's public district squad. The area comes
  // from server-owned leaderboardMeta, never from a client-supplied district.
  app.post('/friends/open-squad', requireAuth, rateLimit('/friends/join'), async (req, res) => {
    try {
      const id = identityOf(req);
      const uid = id.uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) return res.status(503).json({ error: 'friends_unavailable' });
      if (await isLeaderboardSuspended(uid)) {
        return res.status(403).json({ error: 'leaderboard_suspended' });
      }
      if (!(await isProAccount(id))) return res.status(403).json({ error: 'pro_required' });
      const week = lb.isoWeek().week;
      const meta = await firestore.get(LEADERBOARD_META + '/' + uid);
      const state = lb.stateKey(meta?.stateKey);
      const district = lb.slug(meta?.districtKey || '');
      if (meta?.joined !== true || !state || !district) {
        return res.status(409).json({ error: 'join_district_first' });
      }
      const leagueId = OPEN_SQUAD_PREFIX + crypto.createHash('sha256')
        .update([week, state, district].join(':')).digest('hex').slice(0, 24);
      const db = firestore.getDb();
      const leagueRef = db.collection(FRIEND_LEAGUE).doc(leagueId);
      const memberRef = leagueRef.collection('members').doc(uid);
      const indexRef = db.collection(FRIEND_INDEX).doc(uid);
      const entryRef = leagueRef.collection('weeks').doc(week).collection('entries').doc(uid);
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const name = lb.publicName(body.displayName);
      const avatar = lb.publicAvatar(body.avatar);
      const result = await db.runTransaction(async (tx) => {
        const [leagueSnap, memberSnap, indexSnap] = await Promise.all([
          tx.get(leagueRef), tx.get(memberRef), tx.get(indexRef),
        ]);
        const current = leagueSnap.data() || null;
        const ids = Array.isArray(indexSnap.data()?.ids)
          ? [...new Set(indexSnap.data().ids.filter((v) =>
            typeof v === 'string' && (!v.startsWith(OPEN_SQUAD_PREFIX) || v === leagueId)))]
          : [];
        if (memberSnap.exists) return 'already_member';
        if (current?.closing) return 'league_full';
        if (ids.length >= FRIEND_MAX_LEAGUES) return 'too_many_leagues';
        if ((Number(current?.memberCount) || 0) >= FRIEND_MAX_MEMBERS) return 'league_full';
        const league = current || {
          name: district.replace(/-/g, ' ') + ' squad', code: '', ownerUid: '',
          week, stateKey: state, districtKey: district, public: true,
          createdAt: new Date(), memberCount: 0,
        };
        tx.set(leagueRef, { ...league, memberCount: (Number(league.memberCount) || 0) + 1 });
        tx.set(memberRef, { uid, name, avatar, via: 'open_squad', joinedAt: new Date() });
        tx.set(entryRef, { uid, name, avatar, points: 0, week, updatedAt: new Date() });
        tx.set(indexRef, { ids: [...ids, leagueId], updatedAt: new Date() });
        return 'joined';
      });
      if (result === 'too_many_leagues' || result === 'league_full') {
        return res.status(409).json({ error: result });
      }
      const league = await firestore.get(FRIEND_LEAGUE + '/' + leagueId);
      return res.json({ ok: true, alreadyMember: result === 'already_member',
        league: await friendLeagueView(leagueId, league, week, uid) });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // Scores the week once and writes the row into every league this account is
  // still a member of. The phone sends the same raw facts as the public sync; the
  // server decides every point.
  app.post('/friends/sync', requireAuth, rateLimit('/friends/sync'), async (req, res) => {
    try {
      const id = identityOf(req);
      const uid = id.uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'friends_unavailable' });
      }
      const db = firestore.getDb();
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const week = lb.isoWeek();
      const today = lb.todayKey();
      const moderationDoc = await db.collection('leaderboardModeration').doc(uid).get();
      const moderation = moderationDoc.exists ? moderationDoc.data() : null;
      if (moderation?.suspended === true) {
        return res.status(403).json({ error: 'leaderboard_suspended' });
      }

      const ids = await friendIndexIds(uid);
      if (!ids.length) {
        return res.json({ ok: true, week: week.week, points: 0, leagues: [] });
      }

      // A member whose Pro lapsed keeps scoring, but on the free ceiling: the
      // league must not become a way around the step limit.
      const pro = await isProAccount(id);
      const scored = await scoreWeekFacts(
        db,
        uid,
        body,
        week,
        today,
        pro ? null : FREE_STEP_CAP
      );
      // Persist the merged step history before the rows, exactly like the public
      // sync: a row that survives without its steps would score zero tomorrow.
      await writeStepDays(db, uid, scored.stepLog);
      const name = lb.publicName(
        typeof body.name === 'string' ? body.name : ''
      );
      const avatar = lb.publicAvatar(body.avatar);

      const leagues = [];
      const alive = [];
      for (const leagueId of ids) {
        const league = await firestore.get(FRIEND_LEAGUE + '/' + leagueId);
        if (!league) continue;
        if (league.public === true && league.week !== week.week) continue;
        const memberPath = FRIEND_LEAGUE + '/' + leagueId + '/members/' + uid;
        const member = await firestore.get(memberPath);
        if (!member) continue; // removed from the group: never write a row back
        alive.push(leagueId);
        await firestore.set(memberPath, { name, avatar }, { merge: true });
        await firestore.set(
          FRIEND_LEAGUE + '/' + leagueId + '/weeks/' + week.week +
            '/entries/' + uid,
          {
            uid,
            name,
            avatar,
            points: moderation?.resetWeek === week.week ? 0 : scored.weekPoints,
            week: week.week,
            updatedAt: new Date(),
          }
        );
        leagues.push(await friendLeagueView(leagueId, league, week.week, uid));
      }
      if (alive.length !== ids.length) await saveFriendIndexIds(uid, alive);
      try {
        await reconcilePriorWeek(db, uid, body, week, today, pro, moderation,
          (previous) => alive.map((leagueId) => db.collection(FRIEND_LEAGUE).doc(leagueId)
            .collection('weeks').doc(previous.week).collection('entries').doc(uid)));
      } catch (e) {
        console.error('[friends] prior week refresh failed:', e && e.message);
      }

      res.json({
        ok: true,
        week: week.week,
        points: moderation?.resetWeek === week.week ? 0 : scored.weekPoints,
        dayPoints: scored.dayPoints,
        leagues,
      });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // A profile edit is not a scoring round.
  //
  // Renaming or changing the picture used to call /leaderboard/sync AND
  // /friends/sync — two full passes that re-read a week of meals, habits, water
  // and weigh-ins to recompute points a label cannot move, and that wrote board
  // rows for an account which had never joined. This route writes only the fields
  // that changed, and only onto rows that ALREADY EXIST: an account with no board
  // and no league costs a single document read and writes nothing at all.
  //
  // The display name is de-duplicated exactly as the scoring sync does it, so a
  // rename cannot put two identical names on one board.
  app.post('/profile/publish', requireAuth, rateLimit('/profile/publish'), async (req, res) => {
    try {
      const uid = identityOf(req).uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'profile_unavailable' });
      }
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      // Presence, not truthiness: an EMPTY avatar is a real edit that clears the
      // picture, while an absent field means "leave it alone".
      const hasAvatar = Object.prototype.hasOwnProperty.call(body, 'avatar');
      const hasName =
        typeof body.name === 'string' && body.name.trim().length > 0;
      if (!hasAvatar && !hasName) {
        return res.status(400).json({ error: 'nothing_to_update' });
      }
      const fields = {};
      if (hasAvatar) fields.avatar = lb.publicAvatar(body.avatar);

      const db = firestore.getDb();
      const week = lb.isoWeek().week;

      // ── Where this account is, if anywhere ─────────────────────────────────
      const meta = await firestore.get(LEADERBOARD_META + '/' + uid);
      const stateKey = meta ? lb.stateKey(meta.stateKey) : null;
      const districtKey = meta ? lb.slug(meta.districtKey || '') : '';
      const onBoard =
        !!meta && meta.joined === true && meta.week === week && stateKey && districtKey;
      const scopes = onBoard ? lb.boardsFor(stateKey, districtKey) : [];

      // ── Display name, unique on the board it lands on ──────────────────────
      if (hasName) {
        // The same check as the sync, narrowed to the one board a clash can
        // happen on. A failed read publishes the plain name rather than failing
        // the rename.
        const name = onBoard
          ? await claimName(db, week, scopes[2], uid, body.name)
          : lb.publicName(body.name);
        fields.name = name;
        fields.nameKey = lb.nameKey(name);
      }

      const batch = db.batch();
      let writes = 0;
      let boards = 0;
      let leagues = 0;

      // ── Public board: this week's rows, where the account already has one ──
      for (const scope of scopes) {
        const ref = db
          .collection('leaderboard')
          .doc(week)
          .collection('scopes')
          .doc(scope)
          .collection('entries')
          .doc(uid);
        const snap = await ref.get();
        // Never create a row from a profile edit: that would be joining a board
        // through the name or picture editor.
        if (!snap.exists) continue;
        batch.set(ref, { ...fields, updatedAt: new Date() }, { merge: true });
        writes += 1;
        boards += 1;
      }

      // ── Private leagues: membership and this week's league row ─────────────
      for (const leagueId of await friendIndexIds(uid)) {
        const members = db
          .collection(FRIEND_LEAGUE)
          .doc(leagueId)
          .collection('members');
        const memberSnap = await members.doc(uid).get();
        if (memberSnap.exists) {
          batch.set(members.doc(uid), fields, { merge: true });
          writes += 1;
          leagues += 1;
        }
        const rowRef = db
          .collection(FRIEND_LEAGUE)
          .doc(leagueId)
          .collection('weeks')
          .doc(week)
          .collection('entries')
          .doc(uid);
        const rowSnap = await rowRef.get();
        if (rowSnap.exists) {
          batch.set(rowRef, fields, { merge: true });
          writes += 1;
        }
      }

      if (writes) await batch.commit();
      // Keep the meta copy in step even when there is no row yet, so the next
      // scoring sync does not write the old label or picture back over this one.
      if (meta && meta.joined === true) {
        await firestore.set(
          LEADERBOARD_META + '/' + uid,
          fields,
          { merge: true }
        );
      }
      // `name` only when a name was published, so an avatar-only push answers
      // exactly what it did before (and never sends an undefined field).
      const out = { ok: true, boards, leagues };
      if (fields.name) out.name = fields.name;
      return res.json(out);
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.post('/friends/leave', requireAuth, rateLimit('/friends/leave'), async (req, res) => {
    try {
      const uid = identityOf(req).uid;
      if (!uid) return res.status(400).json({ error: 'identity_required' });
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'friends_unavailable' });
      }
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const leagueId = typeof body.leagueId === 'string' ? body.leagueId : '';
      if (!/^(?:[a-f0-9]{8,32}|open_[a-f0-9]{24})$/.test(leagueId)) {
        return res.status(400).json({ error: 'invalid_league' });
      }

      const ids = await friendIndexIds(uid);
      if (!ids.includes(leagueId)) {
        return res.status(404).json({ error: 'not_a_member' });
      }
      const db = firestore.getDb();
      await db.collection(FRIEND_LEAGUE).doc(leagueId).collection('weeks')
        .doc(lb.isoWeek().week).collection('entries').doc(uid).delete();
      await removeFriendMembership(leagueId, uid);
      await saveFriendIndexIds(uid, ids.filter((v) => v !== leagueId));
      const remainingLeague = await firestore.get(FRIEND_LEAGUE + '/' + leagueId);
      if (!remainingLeague) return res.json({ ok: true, deleted: true });
      res.json({ ok: true, deleted: false });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });
}

module.exports = { registerFriendsRoutes };

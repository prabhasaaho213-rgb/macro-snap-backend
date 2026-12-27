'use strict';

function registerMealsRoutes(app, {
  MEAL_ID_RE,
  PHOTO_DOC_MAX_BYTES,
  dbAvailable,
  dbq,
  entitlementsFor,
  firestore,
  identityOf,
  ownedMeal,
  photoDocId,
  pool,
  rateLimit,
  requireAuth,
  sendFailure,
  sharp,
  upload
}) {
  app.get('/meals/:phone', requireAuth, async (req, res) => {
    try {
      // Legacy route: the path identifier is ignored, so a valid token can only
      // ever read its OWN meals.
      const phone = identityOf(req).identifier;
      const result = await dbq('SELECT * FROM meals WHERE phone = $1 ORDER BY date DESC', [phone]);
      res.json(result.rows);
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  // ─── Meal backup ───────────────────────────────────────────────────────────
  // REMOVED: GET /meals/list/:phone and POST /meals/remove (audit).
  // A comment here used to claim "the app's MealSyncService always used" them,
  // which is false: MealSyncService writes and reads the `meals` COLLECTION IN
  // CLOUD FIRESTORE directly (lib/services/meal_sync_service.dart), and there is
  // not a single `meals/list` or `meals/remove` string anywhere in the app. They
  // date from Phase 1 (f2ff4c5), before that migration. Dead routes are attack
  // surface for nothing in return, so they are gone.
  app.post('/meals/sync', requireAuth, rateLimit('/meals/sync'), async (req, res) => {
    try {
      const { meals, meal } = req.body;
      const caller = identityOf(req);
      const phone = caller.identifier;
      const replaceAll = Array.isArray(meals);
      // The app's single-meal sync posts { phone, meal }; the bulk path posts
      // { phone, meals: [...] }. Accept both so Firestore mirrors real traffic.
      const mealList = replaceAll ? meals : (meal ? [meal] : null);
      if (!phone || !mealList) return res.status(400).json({ error: 'Phone and meals required' });
      if (mealList.length > 400 || mealList.some((row) =>
        !row || typeof row !== 'object' || Array.isArray(row) ||
        !/^[A-Za-z0-9._:-]{1,120}$/.test(String(row.id || '')) ||
        !row.date || Number.isNaN(Date.parse(row.date)))) {
        return res.status(400).json({ error: 'Invalid meals' });
      }
      if (dbAvailable) {
        const client = await pool.connect();
        try {
          // ONE transaction: the old code deleted every meal and then inserted
          // them one by one on autocommit, so a failure midway (a bad date, a
          // dropped connection) left the user's history truncated with no way
          // back. Either the whole sync lands or nothing changes.
          await client.query('BEGIN');
          // A legacy client can post one edited meal. Replacing the entire
          // history in that case silently erased every other meal in Postgres
          // and its Firestore mirror.
          if (replaceAll) await client.query('DELETE FROM meals WHERE phone = $1', [phone]);
          for (const row of mealList) {
            if (!row || typeof row !== 'object') continue;
            await client.query(
              `INSERT INTO meals (id, phone, date, name, category, calories, protein, carbs, fats, fiber, serving)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (id) DO UPDATE SET
               date = EXCLUDED.date, name = EXCLUDED.name, category = EXCLUDED.category,
               calories = EXCLUDED.calories, protein = EXCLUDED.protein,
               carbs = EXCLUDED.carbs, fats = EXCLUDED.fats, fiber = EXCLUDED.fiber,
               serving = EXCLUDED.serving
             WHERE meals.phone = EXCLUDED.phone`,
              [row.id, phone, row.date, row.name, row.category, row.calories, row.protein, row.carbs, row.fats, row.fiber, row.serving]
            );
          }
          await client.query('COMMIT');
        } catch (e) {
          try { await client.query('ROLLBACK'); } catch (_) {}
          throw e;
        } finally {
          client.release();
        }
      }

      // Mirror legacy meal writes to Firestore, where the current app reads them.
      // Return a retryable error if the mirror fails.
      let mirrorOk = false;
      {
        const fUid = caller.uid || await firestore.resolveUid(phone);
        if (fUid) {
          try {
            const db = firestore.getDb();
            const col = db.collection('meals');
            if (replaceAll) {
              const snap = await col.where('uid', '==', fUid).get();
              // Firestore permits at most 500 writes per commit. Long histories
              // used to leave Postgres updated while the mirror failed outright.
              for (let i = 0; i < snap.docs.length; i += 400) {
                const batch = db.batch();
                snap.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
                await batch.commit();
              }
            }
            for (let i = 0; i < mealList.length; i += 400) {
              const batch = db.batch();
              for (const m of mealList.slice(i, i + 400)) {
                // The doc id is namespaced by uid. Admin SDK writes bypass rules.
                batch.set(col.doc(fUid + ':' + m.id), {
                  uid: fUid,
                  mealId: m.id,
                  date: new Date(m.date),
                  name: m.name || '',
                  category: m.category || '',
                  calories: m.calories || 0,
                  protein: m.protein || 0,
                  carbs: m.carbs || 0,
                  fats: m.fats || 0,
                  fiber: m.fiber || 0,
                  serving: m.serving || '',
                  createdAt: new Date(),
                });
              }
              await batch.commit();
            }
            mirrorOk = true;
          } catch (e) {
            console.error('Firestore meals mirror failed:', e.message);
          }
        }
      }
      if (firestore.isEnabled() && !mirrorOk) {
        return res.status(503).json({ error: 'meal_sync_pending' });
      }
      res.json({ synced: true });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.post(
    '/meals/:mealId/photo',
    requireAuth,
    rateLimit('/meals/photo'),
    upload.single('image'),
    async (req, res) => {
      try {
        const id = identityOf(req);
        const mealId = String(req.params.mealId || '');
        if (!id.uid) return res.status(400).json({ error: 'identity_required' });
        if (!MEAL_ID_RE.test(mealId)) {
          return res.status(400).json({ error: 'bad_meal_id' });
        }
        if (!firestore.isEnabled()) {
          return res.status(503).json({ error: 'photo_backup_unavailable' });
        }
        if (!req.file || !req.file.buffer || !req.file.buffer.length) {
          return res.status(400).json({ error: 'No image uploaded' });
        }
        // Pro gate: the Settings toggle is cosmetic on its own, so the server
        // decides. A lapsed Pro account keeps the copies it already has and can
        // still delete them — it just cannot store new ones.
        const ent = await entitlementsFor(id);
        if (!ent.subscribed) return res.status(403).json({ error: 'pro_required' });
        if (!(await ownedMeal(id.uid, mealId))) {
          return res.status(404).json({ error: 'meal_not_found' });
        }
        // Re-encode instead of storing what arrived: a camera original would not
        // fit in a Firestore document, and EXIF (GPS included) has no business in
        // a backup.
        let jpeg;
        try {
          jpeg = await sharp(req.file.buffer, { limitInputPixels: 24_000_000 })
            .rotate()
            .resize({
              width: 1280,
              height: 1280,
              fit: 'inside',
              withoutEnlargement: true,
            })
            .jpeg({ quality: 72, mozjpeg: true })
            .toBuffer();
        } catch (_) {
          return res.status(400).json({ error: 'not_an_image' });
        }
        if (jpeg.length > PHOTO_DOC_MAX_BYTES) {
          return res.status(413).json({ error: 'image_too_large' });
        }
        const saved = await firestore.set('mealPhotos/' + photoDocId(id.uid, mealId), {
          uid: id.uid,
          mealId: mealId,
          contentType: 'image/jpeg',
          bytes: jpeg.length,
          data: jpeg.toString('base64'),
          updatedAt: new Date(),
        });
        if (!saved) return res.status(503).json({ error: 'photo_not_saved' });
        res.json({ ok: true, bytes: jpeg.length });
      } catch (e) {
        return sendFailure(req, res, e);
      }
    }
  );

  app.get('/meals/:mealId/photo', requireAuth, async (req, res) => {
    try {
      const id = identityOf(req);
      const mealId = String(req.params.mealId || '');
      if (!id.uid) return res.status(400).json({ error: 'identity_required' });
      if (!MEAL_ID_RE.test(mealId)) {
        return res.status(400).json({ error: 'bad_meal_id' });
      }
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'photo_backup_unavailable' });
      }
      const doc = await firestore
        .getDb()
        .collection('mealPhotos')
        .doc(photoDocId(id.uid, mealId))
        .get();
      const data = doc.exists ? doc.data() || {} : null;
      // Someone else's photo answers 404, same as a missing one: the owner check
      // must not tell a stranger which meal ids have backups.
      if (!data || data.uid !== id.uid || typeof data.data !== 'string') {
        return res.status(404).json({ error: 'not_found' });
      }
      res.json({
        data: data.data,
        contentType: data.contentType || 'image/jpeg',
        bytes: typeof data.bytes === 'number' ? data.bytes : null,
      });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });

  app.delete('/meals/:mealId/photo', requireAuth, async (req, res) => {
    try {
      const id = identityOf(req);
      const mealId = String(req.params.mealId || '');
      if (!id.uid) return res.status(400).json({ error: 'identity_required' });
      if (!MEAL_ID_RE.test(mealId)) {
        return res.status(400).json({ error: 'bad_meal_id' });
      }
      if (!firestore.isEnabled()) {
        return res.status(503).json({ error: 'photo_backup_unavailable' });
      }
      // Deleting rides on ownership only, never on the Pro flag: a lapsed
      // account must still be able to remove the backups it already has.
      const ref = firestore
        .getDb()
        .collection('mealPhotos')
        .doc(photoDocId(id.uid, mealId));
      const doc = await ref.get();
      if (doc.exists && (doc.data() || {}).uid === id.uid) {
        try {
          await ref.delete();
        } catch (e) {
          console.error('mealPhotos delete failed:', e && e.message ? e.message : e);
          return res.status(503).json({ error: 'photo_not_deleted' });
        }
      }
      res.json({ ok: true });
    } catch (e) {
      return sendFailure(req, res, e);
    }
  });
}

module.exports = { registerMealsRoutes };

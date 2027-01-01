'use strict';
const { applyReferenceNutrition } = require('../food_reference');

function registerScanRoutes(app, {
  MAX_DISHES,
  SCAN_LIMIT_DAILY,
  correctionReceipts,
  clampRange,
  cleanSuitableFor,
  cleanText,
  dishGramsFrom,
  entitlementsFor,
  geminiGenerate,
  identityOf,
  macrosFrom,
  normalizeIngredients,
  parseScanCorrection,
  parseScanResponse,
  prepareImage,
  rateLimit,
  recordScan,
  releaseScan,
  requireAuth,
  reserveScan,
  scanRequest,
  sendFailure,
  takeRefundBudget,
  totalGramsFrom,
  trackLocalUsage,
  upload,
  verifyScanCorrection
}) {
  app.post('/scan/consume', requireAuth, rateLimit('/scan/consume'), async (req, res) => {
    try {
      if (req.body?.kind !== 'barcode') return res.status(400).json({ error: 'Invalid scan type' });
      const id = identityOf(req);
      const ent = await entitlementsFor(id);
      if (!ent.subscribed) return res.status(403).json({ error: 'pro_required' });
      // Compatibility for older clients. Database lookups do not spend AI scans.
      return res.json(ent);
    } catch (e) { return sendFailure(req, res, e); }
  });

  const analyze = async (req, res, recheck) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No image uploaded' });
      let correction;
      try {
        correction = parseScanCorrection(req.body?.item_name_correction, MAX_DISHES);
      } catch (_) {
        return res.status(400).json({ error: 'Invalid item correction' });
      }
      if (recheck !== Boolean(correction)) {
        return res.status(400).json({ error: 'Invalid scan request' });
      }

      // Identity comes from the VERIFIED TOKEN (auth.js) — the name is not
      // taken from req.body, so one user can never spend another user's scans
      // (or dodge their own limit) by sending a different phone/email.
      const id = identityOf(req);
      const ent = await entitlementsFor(id);
      if (!ent.subscribed) return res.status(403).json({ error: 'pro_required' });
      if (correction && !correction.receipt) {
        return res.status(400).json({ error: 'scan_receipt_required' });
      }
      if (ent.scans_used >= SCAN_LIMIT_DAILY) {
        return res.status(403).json({ error: 'scan_limit_reached', ...ent });
      }
      // Rechecks share the same daily allowance as new scans.
      let reservation = await reserveScan({ uid: id.uid, identifier: id.identifier, day: ent.scan_day });
      if (reservation.unavailable) return res.status(503).json({ error: 'temporarily_unavailable' });
      if (!reservation.ok) {
        return res.status(403).json({ error: 'scan_limit_reached', ...ent,
          scans_used: reservation.used ?? SCAN_LIMIT_DAILY, scans_remaining: 0 });
      }

      // From here on the scan is paid for. Any failure below must hand it
      // back, so a Gemini error never burns a user's allowance.
      //
      // AWAITED, deliberately: on a serverless host the function is frozen the
      // moment the response is sent, and an un-awaited refund is simply lost —
      // which is exactly the "paid for a photo that failed" bug the refund was
      // added to prevent. The write is a single transaction, so the wait is
      // milliseconds.
      const refundScan = async () => {
        if (!reservation) return;
        try {
          await releaseScan({ uid: id.uid, identifier: id.identifier, day: ent.scan_day });
        } catch (e) {
          console.error('Scan refund failed:', e.message);
        }
      };

      let json;
      let usedReference = false;
      let jpegBuffer;
      let correctionClaimed = false;
      const releaseCorrection = async () => {
        if (!correctionClaimed) return;
        correctionClaimed = false;
        try {
          await correctionReceipts.release(correction.receipt, id.uid);
        } catch (e) {
          console.error('Could not restore recheck receipt slot:', e.message);
        }
      };
      try {
        try {
          jpegBuffer = await prepareImage(req.file.buffer);
        } catch (_) {
          await refundScan();
          return res.status(400).json({ error: 'not_an_image' });
        }
        if (correction) {
          correctionClaimed = await correctionReceipts.claim(correction.receipt, id.uid, jpegBuffer);
          if (!correctionClaimed) {
            await refundScan();
            return res.status(409).json({ error: 'scan_receipt_invalid_or_expired' });
          }
        }
        const base64 = jpegBuffer.toString('base64');
        const modelCorrection = correction ? { ...correction } : null;
        if (modelCorrection) delete modelCorrection.receipt;
        const resp = await geminiGenerate(scanRequest(base64, modelCorrection), correction ? 'recheck' : 'scan', id.uid);

        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error?.message || `HTTP ${resp.status}`);

        json = parseScanResponse(data);
        verifyScanCorrection(json, correction);
        const candidates = Array.isArray(json.dishes) && json.dishes.length
          ? json.dishes : [json];
        for (const dish of candidates) {
          if (!dish || typeof dish !== 'object') continue;
          if (applyReferenceNutrition(dish)) {
            usedReference = true;
            continue;
          }
          if (String(dish.name || '').trim().toLowerCase() === 'unknown') continue;
          const required = [['calories_per_100g', 'calories'], ['protein_g_per_100g', 'protein_g'],
            ['carbs_g_per_100g', 'carbs_g'], ['fats_g_per_100g', 'fats_g']];
          if (required.some(keys => {
            const value = dish[keys[0]] ?? dish[keys[1]];
            return typeof value !== 'number' || !Number.isFinite(value) || value < 0;
          })) {
            throw new Error('Incomplete nutrition estimate from AI');
          }
        }
      } catch (e) {
        // The analysis failed AFTER the scan was reserved — hand it back so a
        // Gemini/parse error never costs the user an allowance.
        await refundScan();
        await releaseCorrection();
        throw e;
      }

      // The scan was already reserved up front, so there is nothing left to
      // increment here — these are just the numbers the reservation produced.
      // Both original scans and rechecks use the reserved count.
      let scansUsed = reservation ? reservation.used : ent.scans_used;
      let scansLimit = SCAN_LIMIT_DAILY;

      // A single dish is the common case; a model that returns a non-array (or
      // an array of junk) falls back to the flat top-level shape, which older
      // prompts produced.
      let dishes = Array.isArray(json.dishes)
        ? json.dishes.filter((d) => d && typeof d === 'object').slice(0, MAX_DISHES)
        : [];
      if (dishes.length === 0) {
        dishes = [{ ...json, name: json.meal_name || json.name }];
      }

      // Total edible weight of EVERYTHING visible — the app uses it as the
      // starting serving, so one egg opens at ~55 g instead of a fixed 100 g.
      // The model's total wins; without one, the per-dish weights are summed;
      // 100 g preserves the old behaviour when neither was sent. Clamped so a
      // wild AI number can't wreck the log.
      const normalizedDishes = dishes.map((d) => {
        const ingredients = normalizeIngredients(d.ingredients);
        return {
          name: cleanText(d.name, 'Unknown'),
          portion_description: cleanText(d.portion_description, '', 80),
          ...macrosFrom(d),
          ...(d.nutrition_source ? { nutrition_source: d.nutrition_source, fdc_id: d.fdc_id } : {}),
          suitable_for: cleanSuitableFor(d.suitable_for),
          // Per-dish weight and component list (see the prompt above). Both are
          // optional: an older prompt, or a photo where the components cannot be
          // told apart, sends nothing and the app falls back to the dish itself.
          // When the dish has no weight of its own but its components do, the
          // components' sum is the dish — a single "one egg" scan stays one egg.
          grams: dishGramsFrom(d, ingredients),
          ingredients,
        };
      });
      const totalGrams = totalGramsFrom(json, normalizedDishes) || 100;

      const normalized = {
        description: cleanText(json.description, '', 200),
        confidence: clampRange(json.confidence, 0, 1, 0.7),
        grams: totalGrams,
        dishes: normalizedDishes,
        scans_used: scansUsed,
        scans_limit: scansLimit,
        scans_remaining: scansLimit == null ? null : Math.max(0, scansLimit - scansUsed),
        subscribed: ent.subscribed,
        scan_day: ent.scan_day,
        reset_at: ent.reset_at
      };
      if (usedReference && trackLocalUsage) await trackLocalUsage('scan_reference');
      if (correction) normalized.correction_applied = true;
      if (correction?.targetOnly) normalized.correction_target_only = true;

      if (!correction) {
        try {
          normalized.scan_receipt = await correctionReceipts.issue(id.uid, jpegBuffer);
        } catch (e) {
          console.error('Could not issue scan correction receipt:', e.message);
        }
      }
      if (correction && normalized.confidence < 0.5) await releaseCorrection();

      // A low-confidence or "Unknown" original result is not a real identification. The
      // app's low-confidence banner tells the user such a scan is NOT counted,
      // so honour that promise: hand the reservation back and report the
      // corrected numbers. Without this the server kept the scan while the app
      // showed it as free, so the user's remaining count drifted below the
      // server's and a later scan 403'd with no warning.
      //
      // The rule mirrors the app EXACTLY (confidence < 0.5, or an "Unknown"
      // dish) so the two sides never disagree. Pro/admin hold no reservation,
      // so this is a no-op for them. The /analyze rate limit still bounds how
      // much Gemini work a stream of unidentified images can trigger.
      let refunded = false;
      if (reservation && !correction) {
        const unidentified =
          normalized.confidence < 0.5 ||
          normalized.dishes.some((d) => String(d.name || '').toLowerCase() === 'unknown');
        // Refunds are budgeted per account per day (REFUND_CAP_PER_DAY): the
        // first few unidentified shots are free, after that they count, which
        // is what stops one account from feeding us non-food photos forever.
        const withinBudget = unidentified
          ? await takeRefundBudget({ uid: id.uid, day: ent.scan_day })
          : false;
        if (withinBudget) {
          await releaseScan({ uid: id.uid, identifier: id.identifier, day: ent.scan_day });
          const used = Math.max(0, reservation.used - 1);
          reservation = null;
          scansUsed = used;
          normalized.scans_used = used;
          normalized.scans_remaining = Math.max(0, SCAN_LIMIT_DAILY - used);
          refunded = true;
        }
      }

      // The leaderboard's meal evidence. Recorded for every account (Pro never
      // reserves, so its scans must be counted here or a paying user could earn
      // no meal points), and only for a scan that actually identified food.
      if (!refunded && !correction) await recordScan({ uid: id.uid, day: ent.scan_day });

      res.json(normalized);
    } catch (e) {
      return sendFailure(req, res, e);
    }
  };
  app.post('/analyze', requireAuth, rateLimit('/analyze'), upload.single('image'),
    (req, res) => analyze(req, res, false));
  app.post('/analyze/recheck', requireAuth, rateLimit('/analyze'), upload.single('image'),
    (req, res) => analyze(req, res, true));
}

module.exports = { registerScanRoutes };

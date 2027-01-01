'use strict';
const { buildLocalPlan } = require('../local_diet_planner');

function registerDietRoutes(app, {
  DIET_MONTHLY_LIMIT,
  NON_VEGAN_RE,
  NON_VEG_RE,
  SafeError,
  dietCheckText,
  dietPlanPrompt,
  entitlementsFor,
  firestore,
  geminiGenerate,
  identityOf,
  rateLimit,
  refundMonthlyAi,
  requireAuth,
  reserveFeature,
  sendFailure,
  trackLocalUsage
}) {
  app.post('/generate-diet-plan', requireAuth, rateLimit('/generate-diet-plan'), async (req, res) => {
    let reservation;
    try {
      const { weight, height, age, gender, goal, activity, diet } = req.body || {};
      // Presence was the only check here, so a Pro client could post "abc" or a
      // 5 cm height and get a plan for BMI NaN — a paid Gemini call wasted on a
      // nonsensical answer. Bound the numbers before any arithmetic runs.
      const num = (v) => (typeof v === 'number' ? v : Number(v));
      const w = num(weight);
      const h = num(height);
      const a = num(age);
      const validBody =
        Number.isFinite(w) && w >= 20 && w <= 300 &&
        Number.isFinite(h) && h >= 80 && h <= 250 &&
        Number.isFinite(a) && a >= 13 && a <= 120;
      if (!validBody) {
        return res.status(400).json({
          error: 'invalid_body',
          message: 'Weight, height and age must be within a realistic range.',
        });
      }

      // The AI meal plan is a PRO feature, gated exactly like /chat: a plan is a
      // Gemini call we pay for, so a signed-in free user must not be able to
      // generate one. The app already shows free users the subscribe screen
      // instead of the plan builder, but the client is not the authority — this
      // is what makes that paywall real rather than cosmetic.
      //
      // Placed after the input check (matching /chat's order) so a malformed
      // request is still reported as malformed, and before any work is done.
      const ent = await entitlementsFor(identityOf(req));
      if (!ent.subscribed) {
        return res.status(403).json({
          error: 'pro_required',
          message: 'The AI meal plan is a Pro feature. Upgrade to build your plan.',
        });
      }

      reservation = await reserveFeature(req, res, 'diet', DIET_MONTHLY_LIMIT);
      if (!reservation) return;

      const sex = gender === 'female' ? 'female' : 'male';
      const bmr = sex === 'male'
        ? 10 * w + 6.25 * h - 5 * a + 5
        : 10 * w + 6.25 * h - 5 * a - 161;
      const multipliers = { sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725, veryActive: 1.9 };
      const activityKey = Object.prototype.hasOwnProperty.call(multipliers, activity) ? activity : 'sedentary';
      const tdee = bmr * multipliers[activityKey];
      const bmi = w / ((h / 100) * (h / 100));

      // The same 18.5 floor the app enforces with a dialog. The client is not the
      // authority: a crafted request could otherwise buy a deficit plan for an
      // underweight user.
      const goalKey = goal === 'gainMuscle' || goal === 'loseWeight' ? goal : 'maintain';
      // Compare the PRINTED BMI (one decimal), exactly like the app: 18.46 shows
      // as "18.5" and a plan built from the raw value would refuse a goal the
      // app itself allows.
      const shownBmi = Math.round(bmi * 10) / 10;
      const safeGoal = goalKey === 'loseWeight' && shownBmi < 18.5 ? 'maintain' : goalKey;

      // Mirrors lib/models/diet_profile.dart, because the app prints its OWN
      // targets next to this plan: the plan's meals have to add up to the numbers
      // on that screen. The old figures (2.0 g/kg on a loss goal, and a plain
      // TDEE − 500 with no floor) disagreed with it on both counts — the header
      // said 1.8 g/kg and 1,200 kcal while the meals were built for a lower
      // protein target and, for a small sedentary user, a sub-1,200 deficit.
      const SAFE_MIN_KCAL = sex === 'female' ? 1200 : 1500;
      const proteinPerKg = safeGoal === 'gainMuscle' ? 2.2 : safeGoal === 'loseWeight' ? 1.8 : 1.6;
      const proteinTarget = Math.min(w * proteinPerKg, 180);

      const rawCalTarget =
        safeGoal === 'loseWeight' ? tdee - 500 : safeGoal === 'gainMuscle' ? tdee + 300 : tdee;
      const calTarget = safeGoal === 'loseWeight'
        ? Math.max(rawCalTarget, Math.round(bmr), SAFE_MIN_KCAL)
        : rawCalTarget;
      const fatTarget = calTarget * 0.25 / 9;
      // Protein + fat can overshoot a low calorie target; a negative carb figure
      // would go straight into the prompt and the app's numbers row.
      const carbTarget = Math.max(0, (calTarget - (proteinTarget * 4) - (fatTarget * 9)) / 4);

      // Diet preference: the app sends DietPreference.name. Absent/unknown
      // values fall back to vegetarian: offering
      // meat to someone who never opted in is the worse failure mode.
      const wantsVegan = diet === 'vegan';
      const wantsVeg = wantsVegan || !String(diet ?? 'vegetarian').toLowerCase().includes('non');
      const localPlan = buildLocalPlan({
        wantsVeg, wantsVegan, calTarget, proteinTarget, carbTarget, fatTarget,
      });
      if (localPlan) {
        if (trackLocalUsage) await trackLocalUsage('diet');
        return res.json({ bmi: bmi.toFixed(1), bmr: Math.round(bmr), tdee: Math.round(tdee),
          targetCalories: Math.round(calTarget), targetProtein: proteinTarget.toFixed(0),
          targetCarbs: carbTarget.toFixed(0), targetFats: fatTarget.toFixed(0), plan: localPlan });
      }
      const prompt = dietPlanPrompt({
        wantsVeg, wantsVegan, sex, a, w, h, bmi, safeGoal, activityKey, tdee, calTarget,
        proteinTarget, carbTarget, fatTarget,
      });

      const callGemini = async (p) => {
        const resp = await geminiGenerate({ contents: [{ parts: [{ text: p }] }] }, 'diet', identityOf(req).uid);
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error?.message || `HTTP ${resp.status}`);
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (!text) throw new Error('Empty response from AI');
        const cleaned = text.replace(/```json?/g, '').replace(/```/g, '').trim();
        return JSON.parse(cleaned.substring(cleaned.indexOf('{'), cleaned.lastIndexOf('}') + 1));
      };

      let plan = await callGemini(prompt);

      // An instruction alone is not a guarantee — verify the returned plan and
      // retry once with the offending items called out. If the retry still
      // violates the diet, fail loudly rather than serve meat to a vegetarian.
      const forbiddenFood = wantsVegan ? NON_VEGAN_RE : NON_VEG_RE;
      if (wantsVeg && forbiddenFood.test(dietCheckText(plan, wantsVegan))) {
        const offender = forbiddenFood.exec(dietCheckText(plan, wantsVegan))[0];
        const retry = await callGemini(
          `${prompt}\n\nYour previous plan was rejected: it contained forbidden items ` +
          `("${offender}"). Regenerate the same one-day plan but strictly ` +
          (wantsVegan
            ? 'vegan — no animal ingredients in any meal, snack or tip.'
            : 'vegetarian — no meat, fish, poultry, eggs or seafood in any meal, snack or tip.')
        );
        if (forbiddenFood.test(dietCheckText(retry, wantsVegan))) {
          // Deliberate, user-facing message — sent as SafeError so it survives
          // the sanitizing catch below (diet_plan.test.js pins this wording).
          throw new SafeError(`The AI could not produce a ${wantsVegan ? 'vegan' : 'vegetarian'} plan. Please try again.`);
        }
        plan = retry;
      }

      res.json({ bmi: bmi.toFixed(1), bmr: Math.round(bmr), tdee: Math.round(tdee), targetCalories: Math.round(calTarget), targetProtein: proteinTarget.toFixed(0), targetCarbs: carbTarget.toFixed(0), targetFats: fatTarget.toFixed(0), plan });
    } catch (e) {
      if (reservation) await refundMonthlyAi({ firestore, reservation });
      return sendFailure(req, res, e);
    }
  });
}

module.exports = { registerDietRoutes };

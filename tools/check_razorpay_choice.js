'use strict';
// Read-only checks. Never creates a payment, subscription or Play transaction.
const { choiceEnabled } = require('../play_external_billing');
const { inspectPlaySetup } = require('./check_play_setup');
const Razorpay = require('razorpay');
const { matchesPlan } = require('../payment_routes');

async function main() {
  const configured = Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
  console.log('Razorpay credentials configured:', configured);
  console.log('Razorpay key mode:', process.env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') ? 'live' :
    process.env.RAZORPAY_KEY_ID?.startsWith('rzp_test_') ? 'test' : 'unknown');
  console.log('User choice enabled:', choiceEnabled());
  console.log('Webhook secret configured:', Boolean(process.env.RAZORPAY_WEBHOOK_SECRET));
  console.log('Tax rate configured:', Boolean(process.env.PLAY_EXTERNAL_TAX_BPS));
  if (configured) {
    try {
      const r = new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
      const plans = [];
      for (let skip = 0; ; skip += 100) {
        const page = await r.plans.all({ count: 100, skip });
        const items = page.items || [];
        plans.push(...items);
        if (items.length < 100) break;
      }
      console.log('Razorpay API read: OK');
      for (const period of ['monthly', 'yearly']) {
        const found = plans.some(plan => matchesPlan(plan, period));
        console.log('MacroSnap ' + period + ' plan found:', found);
        if (!found) process.exitCode = 1;
      }
    } catch (_) { console.log('Razorpay API read: FAILED'); process.exitCode = 1; }
  } else {
    process.exitCode = 1;
  }
  if (!process.env.RAZORPAY_KEY_ID?.startsWith('rzp_live_')) process.exitCode = 1;
  if (process.argv.includes('--razorpay-only')) return;
  try {
    const result = await inspectPlaySetup();
    console.log('Play products:', JSON.stringify(result.products));
    console.log('Play push configured:', result.pushConfigured);
  } catch (_) { console.log('Play API read: FAILED'); process.exitCode = 1; }
}
main().catch(() => { console.error('Billing check failed'); process.exitCode = 1; });

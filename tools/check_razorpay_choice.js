'use strict';
// Read-only checks. Never creates a payment, subscription or Play transaction.
const { choiceEnabled } = require('../play_external_billing');
const { inspectPlaySetup } = require('./check_play_setup');
const Razorpay = require('razorpay');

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
      await r.plans.all({ count: 1 });
      console.log('Razorpay API read: OK');
    } catch (_) { console.log('Razorpay API read: FAILED'); process.exitCode = 1; }
  }
  try {
    const result = await inspectPlaySetup();
    console.log('Play products:', JSON.stringify(result.products));
    console.log('Play push configured:', result.pushConfigured);
  } catch (_) { console.log('Play API read: FAILED'); process.exitCode = 1; }
}
main().catch(() => { console.error('Billing check failed'); process.exitCode = 1; });

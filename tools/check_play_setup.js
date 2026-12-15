'use strict';
require('dotenv').config();
const { GoogleAuth } = require('google-auth-library');

function checkProducts(products, expected) {
  return expected.map(productId => {
    const product = products.find(p => p.productId === productId);
    const plans = (product?.basePlans || []).map(plan => ({
      id: plan.basePlanId, state: plan.state, duration: plan.autoRenewingBasePlanType?.billingPeriodDuration || null,
      availableRegions: (plan.regionalConfigs || []).filter(r => r.newSubscriberAvailability === true).length,
    }));
    return { productId, ok: plans.some(p => p.state === 'ACTIVE' && p.duration && p.availableRegions > 0), plans };
  });
}

async function inspectPlaySetup() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const auth = new GoogleAuth({
    ...(raw ? { credentials: JSON.parse(raw) } : {}),
    scopes: ['https://www.googleapis.com/auth/androidpublisher'],
  });
  const client = await auth.getClient();
  const url = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' +
    encodeURIComponent(process.env.PLAY_PACKAGE_NAME || 'com.macrosnap.macro_snap') + '/subscriptions';
  let pageToken;
  const products = [];
  do {
    const { data } = await client.request({ url, params: { pageToken, pageSize: 100 } });
    products.push(...(data.subscriptions || []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return {
    products: checkProducts(products, [
      process.env.PLAY_MONTHLY_PRODUCT_ID || 'macrosnap_pro_monthly',
      process.env.PLAY_YEARLY_PRODUCT_ID || 'macrosnap_pro_yearly',
    ]),
    pushConfigured: Boolean(process.env.PLAY_PUSH_AUDIENCE && process.env.PLAY_PUSH_SERVICE_ACCOUNT),
  };
}

async function main() {
  const result = await inspectPlaySetup();
  console.log(JSON.stringify(result, null, 2));
  if (!result.products.every(p => p.ok) || !result.pushConfigured) process.exitCode = 1;
  console.log('Send a Play Console test notification and check backend logs separately.');
}
if (require.main === module) main().catch(error => {
  const status = error.response?.status || error.code || 'unknown';
  const reason = error.response?.data?.error?.details?.find(d => d.reason)?.reason;
  console.error('Play API check failed. Status:', status, 'Reason:', reason || 'unavailable');
  process.exitCode = 1;
});
module.exports = { checkProducts, inspectPlaySetup };

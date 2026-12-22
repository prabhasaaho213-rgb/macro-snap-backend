'use strict';

// Read the latest successful order for each known purchase token. Pass --apply
// to save verified results. Older renewals require Play financial reports.
require('dotenv').config();
const firestore = require('../firestore');
const { publisher, PRODUCTS } = require('../play_billing');
const { syncPlayOrder } = require('../play_order_revenue');

async function main() {
  if (!firestore.init()) throw new Error('Firestore credentials are required');
  const db = firestore.getDb();
  const apply = process.argv.includes('--apply');
  let cursor;
  let checked = 0;
  let failed = 0;
  do {
    let query = db.collection('playPurchaseTokens').orderBy('__name__').limit(100);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      const { token, uid } = doc.data();
      if (!token || !uid) continue;
      try {
        const purchase = await publisher('subscriptionsv2/tokens/' + encodeURIComponent(token));
        await syncPlayOrder(db, publisher, { purchase, token, uid, products: PRODUCTS, refresh: true, dryRun: !apply });
        checked++;
      } catch (_) { failed++; }
    }
    cursor = page.docs.length === 100 ? page.docs[page.docs.length - 1] : null;
  } while (cursor);
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'preview', checked, failed }));
  if (failed) process.exitCode = 1;
}

if (require.main === module) main().catch(() => {
  console.error('Play order backfill failed. Check server credentials and permissions.');
  process.exitCode = 1;
});

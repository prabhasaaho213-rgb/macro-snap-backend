# Google Play revenue in the admin dashboard

The backend records verified subscription orders using the Play Developer Orders API. Purchase verification and authenticated real-time notifications record each order once, including renewals. Test purchases are excluded. The dashboard shows gross customer amounts before Play fees and taxes, with INR included in the main total and other currencies shown separately. Gross amounts include refunded orders; this is not a payout or net-revenue report.

The service account needs access to the app and order information in Play Console. Deploy the matching backend and enable authenticated Play notifications for ongoing renewals.

For existing purchase tokens, run `node tools/backfill_play_orders.js` in the backend environment to preview, then `node tools/backfill_play_orders.js --apply` to save verified latest orders. This does not reconstruct every older renewal. Use Play Console financial reports to reconcile historical orders, refunds and payouts.

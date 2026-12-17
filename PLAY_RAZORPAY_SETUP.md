# Razorpay with Google Play user choice

The app launches Google's user-choice screen when the backend enables it.
Google determines eligible Play countries. Razorpay charges INR 99 monthly
or INR 999 yearly. Existing Razorpay subscriptions retain their original plans.

Before enabling:

1. Enroll the app in the applicable Play alternative billing program and
   complete its requirements, including PCI compliance and customer support.
2. Grant the Play service account Manage orders and subscriptions and enable
   the Android Publisher API and External Transactions access.
3. Configure Razorpay live keys and a signed webhook for subscription events,
   payment capture and refund.processed. Test with Razorpay test credentials.
4. Set PLAY_EXTERNAL_TAX_BPS to the actual tax rate included in the prices.
   Confirm the tax treatment and any required Indian administrative-area data
   with your tax adviser before accepting payments.
5. Set a long random PLAY_EXTERNAL_RETRY_SECRET and retain CRON_SECRET.
   Charges are reported immediately when possible. The Vercel cron at
   /cron/play-external-billing retries daily using CRON_SECRET. For timely
   recovery, configure an external scheduler to POST to
   /payment/google-play/external/retry with Authorization: Bearer <secret>
   every 15 minutes. Alert on failed counts and pending reports.
6. Set PLAY_USER_CHOICE_ENABLED=true only after enrollment and testing.
   Deploy the backend before the updated app. Test both choices, pending
   payments, renewals, cancellations and refunds with license testers.

RAZORPAY_DIRECT_ENABLED is only for a separately distributed non-Play
checkout. The Play app offers Razorpay only through the Google choice flow.

The GitHub APK is built with `MACROSNAP_GITHUB_DIRECT_BILLING=true`; its
checkout calls `/payment/razorpay/direct-config` before offering Razorpay.
Set `RAZORPAY_DIRECT_ENABLED=true` only for that separate APK channel. The
Play AAB is built without the flag and never offers direct Razorpay checkout.

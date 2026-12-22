# Billing and legacy Razorpay subscriptions

New purchases use Google Play Billing. Direct APKs do not offer checkout.

For Play setup, configure the monthly and yearly products, Android Publisher
API access, and authenticated Pub/Sub push to
`/payment/google-play/notifications`. Set the `PLAY_*` variables and run
`node tools/check_play_setup.js`. Test purchases and renewals with license
testers before release.

Existing Razorpay mandates can continue renewing. Keep the API credentials and
webhook secret configured securely and deliver signed events to
`/payment/webhook`. Account deletion cancels known active mandates. Check
webhook delivery and cancellation in the provider dashboard. Retire these
credentials only after all mandates have been resolved.

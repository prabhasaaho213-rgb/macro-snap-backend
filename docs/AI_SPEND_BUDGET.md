# AI usage budget

Pro accounts can use up to 8 photo scans, rechecks and typed AI estimates per IST day. The scan
counter resets at midnight IST. Barcode database lookups use a separate rate limit of 30 requests per minute per account. Guru allows 3 chats per IST day and diet plans allow 4 per IST calendar month. Failed requests return their reservation. All Gemini calls
for scans, rechecks, Guru, diet plans and typed
meals share one estimated spend ceiling per account per IST calendar month.
Local answers and local meal plans do not spend this budget.

The default ceiling is ₹99 per user per month. Set `AI_MONTHLY_BUDGET_INR`
to a lower amount if needed. Values above 99 are capped at 99. A request is
reserved in Firestore before it is sent. The reservation is reconciled with
Gemini token usage when available. Failed requests and missing usage metadata
retain the reservation. A failed budget check blocks the AI request.

The estimate uses `GEMINI_INPUT_USD_PER_MILLION` and
`GEMINI_OUTPUT_USD_PER_MILLION`, the model defaults for Gemini 3.5 Flash-Lite,
`AI_BUDGET_USD_INR` (default 100), and a 20% buffer. Configure both token
prices for other models. Image input is estimated conservatively and output
tokens are capped by operation. Review model pricing, exchange rates, actual
usage and billing regularly.

This is an application-side estimated budget. Provider token accounting,
exchange rates, taxes and pricing changes can differ, and a response may
exceed its reservation. Any measured overage is recorded and subsequent AI
requests are blocked. The ceiling is not a guarantee of the final provider
invoice or a global project spending limit. Existing usage before deployment
is not retroactively included. A user may reach the monthly budget before
using all 8 scans on a given day.

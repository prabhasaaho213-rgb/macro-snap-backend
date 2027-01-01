# AI usage and cost efficiency

## Behavior

The existing subscription prices and entitlements remain configured through the
billing providers. This change does not alter prices, scan allowances, chat
limits or diet limits. Local answers still use the existing feature reservation
and refund behavior.

* Diet plans first use a small set of USDA-based, portioned meal templates.
  They honor vegetarian and vegan preferences and the existing calorie and
  macro targets. If portions cannot be fitted within the planner's bounds,
  the existing Gemini flow and dietary validation remain available.
* Guru answers narrowly phrased questions about remaining daily macros,
  water and completed habits from the app-provided snapshot. Other questions
  continue through Gemini. The snapshot is not an authorization source.
* Photo recognition still requires Gemini. For exact matches to a single
  plain food, nutrition comes from the reference data. Mixed dishes,
  ambiguous names and different preparations retain the model estimate.
  The model may omit nutrient fields for a matching reference. Incomplete
  nonmatching results fail and follow the existing scan refund path.
* Admin usage shows local result counts alongside per-operation recorded
  Gemini requests, tokens and estimated cost. A scan using reference
  nutrition still makes a recognition call. Historical per-operation
  breakdowns are available only for calls recorded after this change.

## Reference data

The bundled subset is from [USDA FoodData Central SR Legacy](https://fdc.nal.usda.gov/download-datasets/).
The source archive is
[FoodData Central SR Legacy CSV, April 2018](https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_sr_legacy_food_csv_2018-04.zip).
Its SHA-256 is `b80817294b8850530aaedf2e515c02593b1824f763a0ff356e5c2081643e6fd0`.
Run `python tools/extract_food_reference.py PATH_TO_ARCHIVE` to reproduce
`data/usda_sr_reference.json`. The full archive is not needed at runtime.

Values are per 100 g of the specified preparation. Real recipes, brands and
cooking methods vary. Local plans are estimates and do not account for allergies,
medical conditions or every cuisine. A qualified dietitian should review the
templates before clinical use. Missing optional reference nutrients may be
unavailable in the source.

## Verification and monitoring

Run `npm run lint` and `npm test` in the backend. Run Flutter analysis and
the app tests before release. Deploy the matching backend and app together.
Review the admin dashboard's actual recorded usage and compare estimates
with Google billing. Missing metadata or unavailable telemetry can make
estimates incomplete. Keep existing limits until real cost data supports
a change. No guaranteed profit or measured savings is implied.

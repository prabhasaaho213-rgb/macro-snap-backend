# Food photo evaluation

Use a consented, appropriately licensed set of approximately 200 representative photos, balanced across US, European, East Asian, Middle Eastern and Latin American cuisines. Include mixed plates, drinks and difficult lighting. Record ground-truth edible calories from weighed ingredients or a documented reference. Do not commit private photos or credentials.

Create a JSON manifest, with paths relative to the manifest. Example:

```json
[
  {"id":"us-001","image":"photos/us-001.jpg","cuisine":"US","name":"Pancakes","aliases":["Pancakes with syrup"],"calories":420}
]
```

From the backend directory, set `GEMINI_KEY` in the environment and optionally `GEMINI_MODEL` and `GEMINI_API_VERSION` to match production. The run sends images to Google and incurs API usage. Run only after confirming consent and budget:

```sh
node tools/evaluate_food.js --run path/to/manifest.json results.jsonl
node tools/evaluate_food.js --score results.jsonl report.json
```

The first command refuses to overwrite an existing results file. If interrupted, its partial JSONL can still be scored. Name match uses exact normalized names or aliases and counts failures in the denominator. Calorie MAE uses successful samples; MAPE excludes zero-calorie references. Review mismatches and failures manually. These metrics do not establish clinical accuracy. Compare prompt changes against the same held-out data.

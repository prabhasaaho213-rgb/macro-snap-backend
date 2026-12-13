'use strict';

const fs = require('node:fs');
const path = require('node:path');

const destination = path.join(__dirname, 'firestore.rules');
// In a release checkout the backend is nested beneath the app, so the
// canonical rules file is the parent directory's firestore.rules. CI also
// passes APP_FIRESTORE_RULES explicitly. Do not silently copy from an
// unrelated sibling `app/` checkout: local worktrees can contain stale rules.
const source = process.env.APP_FIRESTORE_RULES
  ? path.resolve(process.env.APP_FIRESTORE_RULES)
  : path.resolve(__dirname, '../firestore.rules');

if (fs.existsSync(source)) {
  fs.copyFileSync(source, destination);
} else if (!process.argv.includes('--if-present') || !fs.existsSync(destination)) {
  console.error('Set APP_FIRESTORE_RULES or place firestore.rules beside the backend checkout.');
  process.exitCode = 1;
}

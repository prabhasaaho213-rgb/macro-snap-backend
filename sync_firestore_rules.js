'use strict';

const fs = require('node:fs');
const path = require('node:path');

const source = path.resolve(__dirname, '../app/firestore.rules');
const destination = path.join(__dirname, 'firestore.rules');

if (fs.existsSync(source)) {
  fs.copyFileSync(source, destination);
} else if (!process.argv.includes('--if-present') || !fs.existsSync(destination)) {
  console.error('Check out the app beside the backend to refresh the Firestore rules.');
  process.exitCode = 1;
}

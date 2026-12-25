const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');

test('initializes Firestore, Auth and Messaging with the installed Admin SDK', () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
    projectId: 'demo-macrosnap',
    clientEmail: 'test@demo-macrosnap.iam.gserviceaccount.com',
    privateKey,
  });
  const firestore = require('../firestore');
  assert.equal(firestore.init(), true);
  assert.ok(firestore.getDb());
  assert.ok(firestore.getAdmin().auth());
  assert.ok(firestore.getAdmin().messaging());
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
});

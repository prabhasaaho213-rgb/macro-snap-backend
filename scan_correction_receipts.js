'use strict';

const crypto = require('node:crypto');
const LIFETIME_MS = 60 * 60 * 1000;
const MAX_RECHECKS = 3;

// One receipt is tied to the authenticated owner and the processed photo.
// Transactions prevent concurrent requests from spending the same allowance.
function createScanCorrectionReceipts(firestore, now = Date.now) {
  const hash = (image) => crypto.createHash('sha256').update(image).digest('hex');
  const collection = () => firestore.getDb().collection('scanCorrectionReceipts');
  const valid = (token) => typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
  return {
    async issue(uid, image) {
      if (!uid || !firestore.isEnabled()) return null;
      const token = crypto.randomBytes(32).toString('hex');
      const expires = now() + LIFETIME_MS;
      await collection().doc(token).set({ uid, imageHash: hash(image),
        expiresAt: new Date(expires), expires, attempts: 0 });
      return token;
    },
    async claim(token, uid, image) {
      if (!valid(token) || !uid || !firestore.isEnabled()) return false;
      const db = firestore.getDb();
      const ref = collection().doc(token);
      const imageHash = hash(image);
      return db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        const data = doc.exists ? doc.data() : null;
        if (!data || data.uid !== uid || data.imageHash !== imageHash ||
            !Number.isFinite(data.expires) || data.expires <= now() ||
            !Number.isInteger(data.attempts) || data.attempts >= MAX_RECHECKS) return false;
        tx.update(ref, { attempts: data.attempts + 1 });
        return true;
      });
    },
    // Return a slot when the model or network failed. The endpoint's separate
    // rate limit still bounds repeated failed requests.
    async release(token, uid) {
      if (!valid(token) || !uid || !firestore.isEnabled()) return;
      const db = firestore.getDb();
      const ref = collection().doc(token);
      await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        const data = doc.exists ? doc.data() : null;
        if (data?.uid === uid && Number.isInteger(data.attempts) && data.attempts > 0) {
          tx.update(ref, { attempts: data.attempts - 1 });
        }
      });
    },
  };
}

module.exports = { createScanCorrectionReceipts, MAX_RECHECKS };

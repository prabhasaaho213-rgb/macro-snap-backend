'use strict';

// Bounded maintenance. The cursor advances across runs so large installations
// eventually revisit every league without scanning the entire collection.
async function maintainFriendLeagues(db, lb, cutoff, batchSize = 25) {
  const cursorRef = db.collection('maintenance').doc('friendLeagueGc');
  const cursor = (await cursorRef.get()).data()?.after || null;
  let query = db.collection('friendLeagues').orderBy('__name__').limit(batchSize);
  if (cursor) query = query.startAfter(cursor);
  const page = await query.get();
  let deleted = 0;
  let corrected = 0;
  for (const league of page.docs) {
    // Joins and removals also update the league document, so concurrent
    // changes cause this transaction to retry.
    const changed = await db.runTransaction(async (tx) => {
      const current = await tx.get(league.ref);
      if (!current.exists || current.data()?.closing) return false;
      const members = await tx.get(league.ref.collection('members'));
      const count = members.docs.length;
      const data = current.data() || {};
      const patch = {};
      if (data.memberCount !== count) patch.memberCount = count;
      if (data.ownerUid && !members.docs.some((m) => m.id === data.ownerUid) && count) {
        patch.ownerUid = members.docs[0].id;
      }
      if (!Object.keys(patch).length) return false;
      tx.set(league.ref, patch, { merge: true });
      return true;
    });
    if (changed) corrected++;
    // listDocuments includes missing parent documents with subcollections.
    const weeks = await league.ref.collection('weeks').listDocuments();
    for (const week of weeks) {
      const start = lb.weekStartDate(week.id);
      if (!start || start >= cutoff) continue;
      await db.recursiveDelete(week);
      deleted++;
    }
  }
  await cursorRef.set({ after: page.docs.length === batchSize
    ? page.docs[page.docs.length - 1].id : null, updatedAt: new Date() });
  return { corrected, deleted };
}

module.exports = { maintainFriendLeagues };

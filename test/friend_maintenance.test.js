'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { maintainFriendLeagues } = require('../friend_maintenance');
const lb = require('../leaderboard');

test('maintenance repairs counts, removes expired weeks and advances its cursor', async () => {
  const data = { memberCount: 9, ownerUid: 'gone' };
  let cursor = null;
  const removed = [];
  const league = {
    id: 'league-a',
    collection: (name) => name === 'members'
      ? { docs: [{ id: 'member-a' }, { id: 'member-b' }] }
      : { listDocuments: async () => [{ id: '2025-W01' }, { id: '2026-W52' }] },
  };
  const db = {
    collection: (name) => name === 'maintenance'
      ? { doc: () => ({
          get: async () => ({ data: () => ({ after: cursor }) }),
          set: async (v) => { cursor = v.after; },
        }) }
      : {
          orderBy() { return this; },
          limit() { return this; },
          startAfter() { return this; },
          get: async () => ({ docs: [{ id: league.id, ref: league }] }),
        },
    runTransaction: async (work) => work({
      get: async (ref) => ref === league
        ? { exists: true, data: () => data } : ref,
      set: (_ref, patch) => Object.assign(data, patch),
    }),
    recursiveDelete: async (ref) => removed.push(ref.id),
  };
  const result = await maintainFriendLeagues(db, lb, '2026-12-01', 1);
  assert.equal(data.memberCount, 2);
  assert.equal(data.ownerUid, 'member-a');
  assert.deepEqual(removed, ['2025-W01']);
  assert.deepEqual(result, { corrected: 1, deleted: 1 });
  assert.equal(cursor, 'league-a');
});

#!/usr/bin/env node
// Regression test for the pending-pull journal (data/sync/pending-pulls.mjs)
// and the MaildirStore methods built on it. Run from the extension root:
// node data/sync/pending-pulls.test.mjs

import assert from 'node:assert/strict';
import {register} from 'node:module';
import {FILE, loadPendingPulls, pullKey, pendingPullEntry} from './pending-pulls.mjs';

// maildir.mjs transitively imports browser-absolute modules ('/core/…', the
// extension's import-map spelling) — resolve them against the cwd here, then
// import it dynamically (hooks apply to imports made after registration)
register('data:text/javascript,' + encodeURIComponent(`
  export function resolve(spec, context, next) {
    if (spec.startsWith('/')) {
      return {url: 'file://' + process.cwd() + spec, shortCircuit: true};
    }
    return next(spec);
  }
`), import.meta.url);
const {MaildirStore} = await import('./maildir.mjs');

// ---- a tiny in-memory fs facade (readText/write/move/remove are needed) ----

function memFs() {
  const files = new Map();
  const notFound = () => {
    const e = new Error('not found');
    e.name = 'NotFoundError';
    return e;
  };
  return {
    files,
    reader: {
      async readText(path) {
        if (!files.has(path)) {
          throw notFound();
        }
        return files.get(path);
      }
    },
    writer: {
      async write(path, text) {
        files.set(path, text);
      },
      async move(path, dest) {
        if (!files.has(path)) {
          throw notFound();
        }
        files.set(dest, files.get(path));
        files.delete(path);
      },
      async remove(path) {
        files.delete(path);
      }
    }
  };
}

const ACC = 'acc1';
const path = `${ACC}/${FILE}`;
const backupPath = `${ACC}/${FILE}.bak`;

// ---- entry normalization ---------------------------------------------------

{
  // a valid entry survives (msgid optional)
  const e = pendingPullEntry({folder: 'INBOX', uid: 7, uidvalidity: 1000, at: '2026-01-01T00:00:00Z'});
  assert.deepEqual(e, {folder: 'INBOX', uid: 7, uidvalidity: 1000, msgid: null, at: '2026-01-01T00:00:00Z'});
  // a content identity passes through; junk msgids become null
  assert.equal(pendingPullEntry({folder: 'INBOX', uid: 7, msgid: '<a@b>'}).msgid, '<a@b>');
  assert.equal(pendingPullEntry({folder: 'INBOX', uid: 7, msgid: 42}).msgid, null);
  // junk shapes are dropped, never thrown
  assert.equal(pendingPullEntry(null), null);
  assert.equal(pendingPullEntry('x'), null);
  assert.equal(pendingPullEntry({uid: 7}), null);                    // no folder
  assert.equal(pendingPullEntry({folder: 'INBOX'}), null);           // no uid
  assert.equal(pendingPullEntry({folder: 'INBOX', uid: 0}), null);   // uid ≤ 0
  assert.equal(pendingPullEntry({folder: 'INBOX', uid: 'x'}), null); // NaN uid
  // uidvalidity/at may be missing → null, uid coerced from a numeric string;
  // a non-positive uidvalidity is stored as null (never matchable)
  assert.deepEqual(pendingPullEntry({folder: 'INBOX', uid: '9', uidvalidity: 0}),
    {folder: 'INBOX', uid: 9, uidvalidity: null, msgid: null, at: null});
  assert.equal(pullKey('INBOX', 9), 'INBOX/9');
}

// ---- load: missing reads as empty, corruption FAILS CLOSED -----------------

{
  const fs = memFs();
  assert.deepEqual(await loadPendingPulls(fs, ACC), []);
  fs.files.set(path, '{not json');
  await assert.rejects(() => loadPendingPulls(fs, ACC),
    /invalid pending-pull journal/);
  fs.files.set(path, JSON.stringify({version: 99, entries: []}));
  await assert.rejects(() => loadPendingPulls(fs, ACC),
    /invalid pending-pull journal/);
  fs.files.set(path, JSON.stringify({version: 1, entries: [{folder: 'INBOX', uid: 1}, 'junk']}));
  assert.deepEqual(await loadPendingPulls(fs, ACC),
    [{folder: 'INBOX', uid: 1, uidvalidity: null, msgid: null, at: null}]);
}

// ---- load: recovery from the previous commit's backup ----------------------

{
  const fs = memFs();
  const good = JSON.stringify({version: 1, entries: [
    {folder: 'INBOX', uid: 4, uidvalidity: 1000, msgid: '<m4@x>', at: '2026-01-02T00:00:00Z'}
  ]});
  // a damaged live file heals from the backup
  fs.files.set(path, '{torn');
  fs.files.set(backupPath, good);
  assert.equal((await loadPendingPulls(fs, ACC))[0].uid, 4);
  // so does a live file LOST between the backup rotation and the rename
  fs.files.delete(path);
  assert.equal((await loadPendingPulls(fs, ACC))[0].uid, 4);
  // both damaged → the sync fails closed
  fs.files.set(path, '{torn');
  fs.files.set(backupPath, '{also torn');
  await assert.rejects(() => loadPendingPulls(fs, ACC),
    /invalid pending-pull journal/);
}

// ---- MaildirStore.addPendingPulls: merge, dedupe, re-pull replaces ---------

{
  const fs = memFs();
  const store = new MaildirStore(fs, ACC);
  assert.equal(await store.addPendingPulls([
    {folder: 'INBOX', uid: 3, uidvalidity: 1000, at: '2026-01-01T00:00:00Z'},
    {folder: 'Work', uid: 4, uidvalidity: 2000, msgid: '<w4@x>'},
    {folder: null, uid: 5},                                           // invalid
    {folder: 'INBOX', uid: 99, uidvalidity: 1000}
  ]), 3);
  let list = await store.loadPendingPulls();
  assert.equal(list.length, 3);
  // a re-pull of the same folder/uid REPLACES the earlier entry — the fresh
  // pull's uidvalidity epoch is the truth (a resync's new epoch must retire
  // the stale record, unlike the tombstone merge which keeps the oldest)
  assert.equal(await store.addPendingPulls([
    {folder: 'INBOX', uid: 3, uidvalidity: 3001, at: '2026-02-01T00:00:00Z'}
  ]), 1);
  list = await store.loadPendingPulls();
  assert.equal(list.length, 3);
  const inbox3 = list.find(e => pullKey(e.folder, e.uid) === 'INBOX/3');
  assert.equal(inbox3.uidvalidity, 3001);
  assert.equal(inbox3.at, '2026-02-01T00:00:00Z');
  // the file on disk is the durable truth, committed without leftovers
  const onDisk = JSON.parse(fs.files.get(path));
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.entries.length, 3);
  assert.ok(![...fs.files.keys()].some(p => p.includes('.tmp-')),
    'no temporary file survives a commit: ' + JSON.stringify([...fs.files.keys()]));
  // the previous commit rode the backup rotation
  assert.ok(fs.files.has(backupPath), 'a known-good backup is retained');
}

// ---- MaildirStore: a corrupt journal fails the store methods closed --------

{
  const fs = memFs();
  fs.files.set(path, '{torn');
  const store = new MaildirStore(fs, ACC);
  await assert.rejects(() => store.loadPendingPulls());
  await assert.rejects(() => store.addPendingPulls([{folder: 'INBOX', uid: 1}]));
  await assert.rejects(() => store.clearPendingPulls());
}

// ---- MaildirStore.clearPendingPulls: predicate and full clear --------------

{
  const fs = memFs();
  const store = new MaildirStore(fs, ACC);
  await store.addPendingPulls([
    {folder: 'INBOX', uid: 1, uidvalidity: 1000},
    {folder: 'INBOX', uid: 2, uidvalidity: 1000},
    {folder: 'Work', uid: 3, uidvalidity: 2000}
  ]);
  // predicate: only the entry it accepts is removed (the engine's
  // commit-time prune — "folder committed AND the snapshot tracks the uid")
  assert.equal(await store.clearPendingPulls(
    e => e.folder === 'INBOX' && e.uid === 2), 1);
  let list = await store.loadPendingPulls();
  assert.deepEqual(list.map(e => pullKey(e.folder, e.uid)), ['INBOX/1', 'Work/3']);
  // a predicate that removes nothing leaves the file untouched
  assert.equal(await store.clearPendingPulls(() => false), 0);
  assert.equal((await store.loadPendingPulls()).length, 2);
  // full clear
  assert.equal(await store.clearPendingPulls(), 2);
  assert.deepEqual(await store.loadPendingPulls(), []);
  assert.deepEqual(JSON.parse(fs.files.get(path)), {version: 1, entries: []});
}

// ---- serialized updates cannot lose one another's entries ------------------

{
  const fs = memFs();
  const store = new MaildirStore(fs, ACC);
  // two concurrent merges: both must land (the update is one transaction)
  await Promise.all([
    store.addPendingPulls([{folder: 'INBOX', uid: 1, uidvalidity: 1000}]),
    store.addPendingPulls([{folder: 'Work', uid: 2, uidvalidity: 2000}])
  ]);
  const list = await store.loadPendingPulls();
  assert.deepEqual(list.map(e => pullKey(e.folder, e.uid)).sort(), ['INBOX/1', 'Work/2']);
}

console.log('pending-pulls.test.mjs: all assertions passed');

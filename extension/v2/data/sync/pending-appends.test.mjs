#!/usr/bin/env node
// Regression test for the pending-append journal (data/sync/pending-appends.mjs)
// and the MaildirStore methods built on it. Run:
// node data/sync/pending-appends.test.mjs

import assert from 'node:assert/strict';
import {register} from 'node:module';
// maildir.mjs transitively imports browser-absolute modules ('/core/…', the
// extension's import-map spelling) — root-loader grounds them at the v2 root
register('./offscreen/root-loader.mjs', import.meta.url);
import {FILE, loadPendingAppends, appendKey, pendingAppendEntry} from './pending-appends.mjs';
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
  // a valid entry survives
  const e = pendingAppendEntry({folder: 'INBOX', msgid: '<a@b>', uidvalidity: 1000, at: '2026-01-01T00:00:00Z'});
  assert.deepEqual(e, {folder: 'INBOX', msgid: '<a@b>', uidvalidity: 1000, at: '2026-01-01T00:00:00Z'});
  // a headerless append's content hash passes through
  assert.equal(pendingAppendEntry({folder: 'INBOX', msgid: 'sha256:abc'}).msgid, 'sha256:abc');
  // junk shapes are dropped, never thrown
  assert.equal(pendingAppendEntry(null), null);
  assert.equal(pendingAppendEntry('x'), null);
  assert.equal(pendingAppendEntry({folder: 'INBOX'}), null);            // no msgid
  assert.equal(pendingAppendEntry({folder: 'INBOX', msgid: 42}), null); // junk msgid
  assert.equal(pendingAppendEntry({msgid: '<a@b>'}), null);             // no folder
  // uidvalidity/at may be missing → null; a non-positive uidvalidity is
  // stored as null (never matchable — the epoch check fails closed)
  assert.deepEqual(pendingAppendEntry({folder: 'INBOX', msgid: '<a@b>', uidvalidity: 0}),
    {folder: 'INBOX', msgid: '<a@b>', uidvalidity: null, at: null});
  assert.equal(appendKey('INBOX', '<a@b>'), 'INBOX/<a@b>');
}

// ---- load: missing reads as empty, corruption FAILS CLOSED -----------------

{
  const fs = memFs();
  assert.deepEqual(await loadPendingAppends(fs, ACC), []);
  fs.files.set(path, '{not json');
  await assert.rejects(() => loadPendingAppends(fs, ACC),
    /invalid pending-append journal/);
  fs.files.set(path, JSON.stringify({version: 99, entries: []}));
  await assert.rejects(() => loadPendingAppends(fs, ACC),
    /invalid pending-append journal/);
  fs.files.set(path, JSON.stringify({version: 1, entries: [
    {folder: 'INBOX', msgid: '<m@x>'}, 'junk'
  ]}));
  assert.deepEqual(await loadPendingAppends(fs, ACC),
    [{folder: 'INBOX', msgid: '<m@x>', uidvalidity: null, at: null}]);
}

// ---- load: recovery from the previous commit's backup ----------------------

{
  const fs = memFs();
  const good = JSON.stringify({version: 1, entries: [
    {folder: 'INBOX', msgid: 'sha256:ff00', uidvalidity: 1000, at: '2026-01-02T00:00:00Z'}
  ]});
  // a damaged live file heals from the backup
  fs.files.set(path, '{torn');
  fs.files.set(backupPath, good);
  assert.equal((await loadPendingAppends(fs, ACC))[0].msgid, 'sha256:ff00');
  // so does a live file LOST between the backup rotation and the rename
  fs.files.delete(path);
  assert.equal((await loadPendingAppends(fs, ACC))[0].msgid, 'sha256:ff00');
  // both damaged → the sync fails closed
  fs.files.set(path, '{torn');
  fs.files.set(backupPath, '{also torn');
  await assert.rejects(() => loadPendingAppends(fs, ACC),
    /invalid pending-append journal/);
}

// ---- MaildirStore.addPendingAppends: merge, dedupe, re-append replaces ------

{
  const fs = memFs();
  const store = new MaildirStore(fs, ACC);
  assert.equal(await store.addPendingAppends([
    {folder: 'INBOX', msgid: '<a@x>', uidvalidity: 1000, at: '2026-01-01T00:00:00Z'},
    {folder: 'Work', msgid: 'sha256:beef', uidvalidity: 2000},
    {folder: 'INBOX', msgid: null},                                   // invalid
    {folder: 'INBOX', msgid: '<z@x>', uidvalidity: 1000}
  ]), 3);
  let list = await store.loadPendingAppends();
  assert.equal(list.length, 3);
  // a re-append of the same content REPLACES the earlier entry — the fresh
  // attempt's uidvalidity epoch is the truth (a replay after a run that died
  // before its dispatch must re-vouch under the current epoch)
  assert.equal(await store.addPendingAppends([
    {folder: 'INBOX', msgid: '<a@x>', uidvalidity: 3001, at: '2026-02-01T00:00:00Z'}
  ]), 1);
  list = await store.loadPendingAppends();
  assert.equal(list.length, 3);
  const inboxA = list.find(e => appendKey(e.folder, e.msgid) === 'INBOX/<a@x>');
  assert.equal(inboxA.uidvalidity, 3001);
  assert.equal(inboxA.at, '2026-02-01T00:00:00Z');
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
  await assert.rejects(() => store.loadPendingAppends());
  await assert.rejects(() => store.addPendingAppends([{folder: 'INBOX', msgid: '<a@x>'}]));
  await assert.rejects(() => store.clearPendingAppends());
}

// ---- MaildirStore.clearPendingAppends: predicate and full clear ------------

{
  const fs = memFs();
  const store = new MaildirStore(fs, ACC);
  await store.addPendingAppends([
    {folder: 'INBOX', msgid: '<a@x>', uidvalidity: 1000},
    {folder: 'INBOX', msgid: '<b@x>', uidvalidity: 1000},
    {folder: 'Work', msgid: '<c@x>', uidvalidity: 2000}
  ]);
  // predicate: only the entry it accepts is removed (the engine's
  // commit-time prune — "folder committed on the same epoch AND the
  // snapshot tracks the msgid")
  assert.equal(await store.clearPendingAppends(
    e => e.folder === 'INBOX' && e.msgid === '<b@x>'), 1);
  let list = await store.loadPendingAppends();
  assert.deepEqual(list.map(e => appendKey(e.folder, e.msgid)).sort(),
    ['INBOX/<a@x>', 'Work/<c@x>']);
  // a predicate that removes nothing leaves the file untouched
  assert.equal(await store.clearPendingAppends(() => false), 0);
  assert.equal((await store.loadPendingAppends()).length, 2);
  // full clear
  assert.equal(await store.clearPendingAppends(), 2);
  assert.deepEqual(await store.loadPendingAppends(), []);
  assert.deepEqual(JSON.parse(fs.files.get(path)), {version: 1, entries: []});
}

// ---- serialized updates cannot lose one another's entries ------------------

{
  const fs = memFs();
  const store = new MaildirStore(fs, ACC);
  // two concurrent merges: both must land (the update is one transaction)
  await Promise.all([
    store.addPendingAppends([{folder: 'INBOX', msgid: '<a@x>', uidvalidity: 1000}]),
    store.addPendingAppends([{folder: 'Work', msgid: '<b@x>', uidvalidity: 2000}])
  ]);
  const list = await store.loadPendingAppends();
  assert.deepEqual(list.map(e => appendKey(e.folder, e.msgid)).sort(),
    ['INBOX/<a@x>', 'Work/<b@x>']);
}

console.log('pending-appends.test.mjs: all assertions passed');

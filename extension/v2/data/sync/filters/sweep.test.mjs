#!/usr/bin/env node
// sweep.test.mjs — the self-healing INBOX sweep (filters/sweep.mjs).
// Run: node data/sync/filters/sweep.test.mjs
//
// Pinned behavior:
// 1. the mtime window: only messages whose FILE landed since the
//    watermark are candidates — a message with an old Date header but a
//    fresh file is still swept (recency is the landing time, not the
//    sent time), and old mail is never re-decided;
// 2. a missing watermark (0) sweeps NOTHING — the engine initializes
//    the window on that run instead;
// 3. routing exclusions: uids this run's landing-time router already
//    decided are never re-decided by the sweep;
// 4. the deferred path: candidates inside the window but no runnable
//    filters → nothing moves, deferred: true (the next filtered run
//    heals them);
// 5. moves carry the audit events (match → moved) and leave the listing;
// 6. findInboxDir: the account's INBOX spelling is found among the
//    mirror's folders; null when there is none.

import {register} from 'node:module';
register('../offscreen/root-loader.mjs', import.meta.url);

import assert from 'node:assert/strict';

// dynamic: the resolve hook above must be in place before '/core/...'
// specifiers (sweep.mjs's bundled postal-mime via run.mjs) are resolved
const {runInboxSweep, findInboxDir} = await import('./sweep.mjs');

// ------------------------------------------------------------ mock store

// The surface sweep.mjs touches: delimiter, listFolders() → [names],
// listLocal(dir) → {entries: Map}, fs.reader.stat(path) → {exists, kind,
// lastModified}, readFile(entry), moveMessage(dir, entry, dest, uid),
// loadState() → snapshot-like {folders}. Duck-typed — no MaildirStore.
class MockStore {
  constructor({folders = ['INBOX', 'Zoo'], raws = [], mtimeOf = () => 0,
    delimiter = '/'} = {}) {
    this.delimiter = delimiter;
    this.folders = folders;
    this.moves = [];
    this.files = new Map();      // uid → entry
    this.bodies = new Map();     // uid → raw bytes
    this.mtimes = new Map();     // uid → lastModified ms
    let uid = 0;
    for (const raw of raws) {
      uid++;
      this.files.set(uid, {uid, path: 'INBOX/' + uid, fileName: String(uid),
        flags: []});
      this.bodies.set(uid, raw);
      this.mtimes.set(uid, mtimeOf(uid));
    }
  }
  async listFolders() {
    return this.folders.slice();
  }
  async listLocal(dir) {
    return dir === 'INBOX' ? {entries: new Map(this.files)} : null;
  }
  async stat(path) {
    const uid = Number(String(path).split('/').pop());
    return {
      exists: this.mtimes.has(uid),
      kind: 'file',
      lastModified: this.mtimes.get(uid) ?? 0
    };
  }
  get fs() {
    return {reader: {stat: path => this.stat(path)}};
  }
  async readFile(entry) {
    return this.bodies.get(entry.uid);
  }
  async moveMessage(dir, entry, dest, uid) {
    this.moves.push({dir, dest, uid});
    this.files.delete(uid);
  }
  async loadState() {
    return {folders: {Zoo: {}}};
  }
}

const message = ({from, subject}) =>
  new TextEncoder().encode(
    `From: ${from}\r\nTo: me@example.com\r\nSubject: ${subject}\r\n` +
    `Date: Wed, 23 Sep 2026 10:00:00 +0000\r\nMessage-Id: <t${Math.random()}@test>\r\n\r\nbody\r\n`);

const MOVE = {id: 'm', enabled: true, accountId: '', action: 'move',
  query: 'shipme', folder: 'Zoo', createFolder: false};

const NEW_ENOUGH = 10_000;    // inside any window that starts before this
const TOO_OLD = 1_000;        // before every window used below

const ok = what => console.log('  ✓ ' + what);

// ------------------------------------------------------------ tests

// 1. the window: fresh file swept despite the old Date header; old file
//    untouched
{
  const store = new MockStore({
    raws: [message({from: 'a@example.com', subject: 'shipme now'}),
      message({from: 'b@example.com', subject: 'shipme later'})],
    mtimeOf: uid => (uid === 1 ? NEW_ENOUGH : TOO_OLD)
  });
  const res = await runInboxSweep(store, {
    filters: [MOVE], accountId: '', sinceMs: 5_000
  });
  assert.equal(res.dir, 'INBOX');
  assert.equal(res.counted, 1, 'only the fresh file is in the window');
  assert.equal(res.moved, 1);
  assert.deepEqual(store.moves, [{dir: 'INBOX', dest: 'Zoo', uid: 1}]);
  ok('mtime window: fresh file swept, old file untouched (Date header irrelevant)');
}

// 2. a missing watermark sweeps nothing
{
  const store = new MockStore({
    raws: [message({from: 'a@example.com', subject: 'shipme now'})],
    mtimeOf: () => NEW_ENOUGH
  });
  const res = await runInboxSweep(store, {filters: [MOVE], sinceMs: 0});
  assert.equal(res.counted, 0);
  assert.equal(res.moved, 0);
  assert.deepEqual(store.moves, []);
  ok('watermark 0: nothing is a candidate (the engine initializes instead)');
}

// 3. exclusions: a uid this run already routed is never re-decided
{
  const store = new MockStore({
    raws: [message({from: 'a@example.com', subject: 'shipme now'})],
    mtimeOf: () => NEW_ENOUGH
  });
  const res = await runInboxSweep(store, {
    filters: [MOVE], sinceMs: 5_000, excludeUids: new Set([1])
  });
  assert.equal(res.counted, 0);
  assert.deepEqual(store.moves, []);
  ok('excluded uids are never re-decided');
}

// 4. deferred: candidates in the window, no runnable filters
{
  const store = new MockStore({
    raws: [message({from: 'a@example.com', subject: 'shipme now'})],
    mtimeOf: () => NEW_ENOUGH
  });
  const res = await runInboxSweep(store, {filters: [], sinceMs: 5_000});
  assert.equal(res.counted, 1);
  assert.equal(res.deferred, true);
  assert.deepEqual(store.moves, []);
  ok('no runnable filters: deferred, the window stays open');
}

// 4b. a disabled filter defers the same way
{
  const store = new MockStore({
    raws: [message({from: 'a@example.com', subject: 'shipme now'})],
    mtimeOf: () => NEW_ENOUGH
  });
  const res = await runInboxSweep(store, {
    filters: [{...MOVE, enabled: false}], sinceMs: 5_000
  });
  assert.equal(res.deferred, true);
  assert.deepEqual(store.moves, []);
  ok('a disabled filter list defers too');
}

// 5. moves emit the audit events in order and leave the listing
{
  const store = new MockStore({
    raws: [message({from: 'a@example.com', subject: 'shipme one'}),
      message({from: 'b@example.com', subject: 'keepme'})],
    mtimeOf: () => NEW_ENOUGH
  });
  const events = [];
  const res = await runInboxSweep(store, {
    filters: [MOVE], sinceMs: 5_000,
    onEvent: e => events.push(e)
  });
  assert.equal(res.matched, 1);
  assert.equal(res.moved, 1);
  assert.deepEqual(
    events.map(e => e.kind), ['match', 'moved']);
  assert.equal(events[0].dest, 'Zoo');
  assert.equal(events[0].subject, 'shipme one');
  assert.equal(store.files.size, 1, 'the moved file left the listing');
  ok('audit events: match then moved, with destination and subject');
}

// 5b. a move failure surfaces as a move-failed event
{
  const store = new MockStore({
    raws: [message({from: 'a@example.com', subject: 'shipme one'})],
    mtimeOf: () => NEW_ENOUGH
  });
  store.moveMessage = async () => {
    throw new Error('disk full');
  };
  const events = [];
  await runInboxSweep(store, {
    filters: [MOVE], sinceMs: 5_000,
    onEvent: e => events.push(e)
  });
  assert.deepEqual(events.map(e => e.kind), ['match', 'move-failed']);
  assert.equal(events[1].why, 'disk full');
  ok('a failed move emits move-failed with the reason');
}

// 6. findInboxDir: the account's INBOX spelling, or null
{
  assert.equal(await findInboxDir(new MockStore({folders: ['Archive', 'INBOX']})), 'INBOX');
  assert.equal(await findInboxDir(new MockStore({folders: ['Archive', 'Zoo']})), null);
  ok('findInboxDir: server spelling found / null when absent');
}

console.log('sweep.test: all scenarios pass');

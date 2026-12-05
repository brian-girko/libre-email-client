#!/usr/bin/env node
// offscreen.test.mjs — the engine host's queue-merge and lifecycle races.
// Run: node data/sync/offscreen/offscreen.test.mjs
//
// The races these pin (P1 — queue and watcher lifecycle races can skip
// synchronization):
//
// 1. Stop window — the engine refuses jobs once its sync-stop ran
//    ({started:false, reason:'stopping'}, NO 'sync-request-accepted'
//    broadcast): a job accepted between the ack and the worker's
//    closeNow() used to die with the document unreported, while its
//    acceptance broadcast had already cleared the caller's dirty marks.
// 2. Scoped work behind an in-flight full run — a folder-based request
//    arriving while a full run of the same account+family is RUNNING is
//    queued behind it, not dropped: the in-flight run's survey predates
//    the request, and the old drop-and-wipe cleared the request's dirty
//    marks for work the running plan can never cover. An identical full
//    request queues behind the in-flight full run too (same stale-survey
//    loss, account-level). A QUEUED (not yet surveyed) full run still
//    covers folder-based requests — dropping those stays correct.
// 3. Watcher session binding — a delayed fs-event callback that resumes
//    after its session ended (the serial queue started the next job's
//    session, possibly for another account) must not feed the new
//    session's engines with the old account's tombstones; the durable
//    write into the captured session's store still happens.

import {register} from 'node:module';
register('./root-loader.mjs', import.meta.url);

import assert from 'node:assert/strict';

// ------------------------------------------------------------ chrome stub

// the module registers its fs-event listener and broadcasts everything
// over chrome.runtime — enough surface to load and to observe. Storage is
// left absent on purpose: a session boot fails its gate fast and settles,
// which keeps the background drain inert for these tests.
const broadcasts = [];
globalThis.chrome = {
  runtime: {
    sendMessage: msg => {
      broadcasts.push(msg);
      return Promise.resolve(undefined);
    },
    onMessage: {addListener() {}},
    onConnect: {addListener() {}}
  }
};

const engine = await import('./offscreen.mjs');
const {handle, _test} = engine;
const {md5hex, makeFilename} = await import('../maildir.mjs');

const ok = what => console.log('  ✓ ' + what);
const ofKind = type => broadcasts.filter(m => m?.type === type);
const acceptedRids = () => ofKind('sync-request-accepted').map(m => m.rid);

const ACC = {id: 'a1', slug: 'accA', host: 'imap.test', port: 993, user: 'u'};

// ---- 1. scoped work queues behind an in-flight full run -------------------

{
  _test.seedQueue([]);
  const full = {rid: 'F', kind: 'sync', account: ACC, filters: null};
  _test.setActiveJob(full);
  assert.equal(_test.mergeQueue({kind: 'sync-dir', dir: 'INBOX', account: ACC}),
    'queued', 'a dir request queues behind the RUNNING full run');
  assert.equal(_test.mergeQueue({kind: 'sync-dirs', dirs: ['Work'], account: ACC}),
    'queued', 'a dirs request queues behind the RUNNING full run');

  // filter parity: a bare in-flight full run adopts a filter-carrying
  // request's list for its post-sync pass — and the request still queues
  const filters = [{id: 'f1', query: 'x', action: 'move', folder: 'Work', enabled: true}];
  assert.equal(
    _test.mergeQueue({kind: 'sync-dir', dir: 'Work', account: ACC, filters}),
    'queued');
  assert.deepEqual(full.filters, filters,
    'the in-flight bare full run adopted the request\'s filter list');
  // the sweep watermark adopts the same way: a bare survivor must not
  // reset the healing window the absorbed request carried
  assert.equal(
    _test.mergeQueue({kind: 'sync-dir', dir: 'Sent', account: ACC,
      filters: null, sweepAt: 12345}),
    'queued');
  assert.equal(full.sweepAt, 12345,
    'the in-flight bare full run adopted the request\'s sweep watermark');
  ok('dir requests queue behind an in-flight full run (filter parity kept)');
}

// ---- 2. an identical full request queues behind the in-flight full run ----

{
  _test.seedQueue([]);
  _test.setActiveJob({rid: 'F', kind: 'sync', account: ACC, filters: null});
  assert.equal(_test.mergeQueue({kind: 'sync', account: ACC}),
    'queued', 'an identical full request queues behind the RUNNING full run');
  assert.equal(_test.mergeQueue({kind: 'dry', account: ACC}),
    'queued', 'a dry full request queues behind the RUNNING sync full run');
  ok('full requests queue behind an in-flight full run of the same family');
}

// ---- 3. a QUEUED full run still covers folder-based requests --------------

{
  _test.seedQueue([{rid: 'F2', kind: 'sync', account: ACC, filters: null}]);
  _test.setActiveJob(null);
  assert.equal(_test.mergeQueue({kind: 'sync-dir', dir: 'Work', account: ACC}),
    'dropped',
    'a dir request is still covered by a QUEUED full run (it has not surveyed yet)');
  assert.equal(_test.mergeQueue({kind: 'sync', account: ACC}),
    'dropped', 'a full request still dedupes against a queued twin');
  ok('queued (not yet surveyed) full runs keep their covering drops');
}

// ---- 4. fall-through: pending-queue decisions still apply after "follows"

{
  // a full run in flight AND a queued dir job: the request merges into the
  // queued job (it will run after the full run anyway)
  _test.seedQueue([{rid: 'd0', kind: 'sync-dir', dir: 'A', account: ACC}]);
  _test.setActiveJob({rid: 'F', kind: 'sync', account: ACC, filters: null});
  assert.equal(_test.mergeQueue({kind: 'sync-dir', dir: 'B', account: ACC}),
    'merged',
    'a dir request merges into a queued dir job even behind an in-flight full run');
  assert.deepEqual(_test.peekQueue()[0].dirs, ['A', 'B'],
    'the merged job carries both folders in sorted order');

  // a full run in flight AND a queued full twin: the request dedupes
  // against the twin (it has not surveyed yet)
  _test.seedQueue([{rid: 'F2', kind: 'sync', account: ACC, filters: null}]);
  assert.equal(_test.mergeQueue({kind: 'sync', account: ACC}),
    'dropped',
    'a full request still dedupes against a queued twin behind an in-flight full run');
  ok('in-flight "follows" falls through to the pending-queue decisions');
}

// ---- 5. folder merge sanity (unchanged behavior) --------------------------

{
  _test.seedQueue([{rid: 'd0', kind: 'sync-dir', dir: 'A', account: ACC}]);
  _test.setActiveJob(null);
  assert.equal(_test.mergeQueue({kind: 'sync-dir', dir: 'B', account: ACC}),
    'merged');
  ok('folder merge into a queued dir job unchanged');
}

// ---- 6. the Stop window: no acceptance after sync-stop --------------------

{
  _test.seedQueue([]);
  _test.setActiveJob(null);
  const job = {rid: 'r1', kind: 'sync-dir', dir: 'INBOX', account: ACC};
  const first = handle({type: 'sync-job', ...job});
  assert.deepEqual(
    {ok: first.ok, started: first.started, queued: first.queued},
    {ok: true, started: true, queued: 1});
  assert.deepEqual(acceptedRids(), ['r1'],
    'the accepted job broadcast its acceptance (marks cleared)');

  assert.deepEqual(handle({type: 'sync-stop'}), {ok: true},
    'sync-stop acks');

  const second = handle({type: 'sync-job', rid: 'r2', kind: 'sync-dir',
    dir: 'Work', account: ACC});
  assert.deepEqual(
    {ok: second.ok, started: second.started, reason: second.reason},
    {ok: true, started: false, reason: 'stopping'},
    'a job arriving inside the Stop window is refused');
  assert.deepEqual(acceptedRids(), ['r1'],
    'the refused job broadcast NO acceptance — its dirty marks survive');
  ok('the Stop window refuses jobs without clearing their dirty marks');
}

// ---- 7. the watcher feed is bound to its captured session -----------------

{
  const persisted = {};
  const fakeStore = slug => ({
    slug,
    account: slug,
    delimiter: '/',
    listFolders: async () => [],
    loadState: async () => null,
    loadTombstones: async () => [],
    addTombstones: async entries => {
      (persisted[slug] ??= []).push(...entries);
    }
  });

  // an engine's tombstone markers are canonical (fmd5 = md5hex(folder));
  // for the marker case the canonical fmd5 belongs to INBOX while the file
  // sits in Work — the foreign-FMD5 branch awaits listFolders(), which is
  // exactly the window a session switch can fall into
  const markerFor = slug => makeFilename('INBOX', 5, [], {fmd5: md5hex('INBOX')});
  const fsEvent = slug => ({
    type: 'fs-event', origin: 'client', operation: 'delete',
    src: `${slug}/Work/cur/${markerFor(slug)}`, dest: null
  });
  const fakeEngine = name => ({noteTombstones: entries => fed.push([name, entries])});
  const fed = [];

  // 7a. in-session delivery: feed + durable persistence both land
  {
    const storeA = fakeStore('accA');
    const session = _test.beginWatchSession(storeA);
    session.engines.add(fakeEngine('A'));
    await _test.feedFsEvent(fsEvent('accA'));
    assert.deepEqual(fed.map(([name]) => name), ['A'],
      'a live session\'s engine receives the tombstone');
    assert.deepEqual(persisted.accA?.map(e => [e.folder, e.uid]), [['Work', 5]],
      'the tombstone persists into the captured session\'s store');
  }

  // 7b. cross-session delivery: the callback resumes after its session
  // ended and a new one (another account) started — nobody is cross-fed,
  // the durable write still reaches the CAPTURED store
  {
    fed.length = 0;
    persisted.accA = undefined;
    persisted.accB = undefined;

    let releaseFolders;
    const foldersGate = new Promise(res => { releaseFolders = res; });
    const storeA = {
      ...fakeStore('accA'),
      listFolders: () => foldersGate   // parks the delivery mid-flight
    };
    const sessionA = _test.beginWatchSession(storeA);
    sessionA.engines.add(fakeEngine('A'));

    const pending = _test.feedFsEvent(fsEvent('accA'));
    await Promise.resolve();   // let it park on the folders gate

    // the serial queue starts the next job's session while A's delivery
    // is still parked: B binds, for ANOTHER account
    _test.endWatchSession(sessionA);
    const sessionB = _test.beginWatchSession(fakeStore('accB'));
    sessionB.engines.add(fakeEngine('B'));

    releaseFolders([]);        // A's delivery finally resumes
    await pending;

    assert.deepEqual(fed, [],
      'a resumed stale callback feeds NEITHER session\'s engines');
    assert.deepEqual(persisted.accA?.map(e => [e.folder, e.uid]), [['Work', 5]],
      'the durable tombstone still reaches the captured session\'s store');
    assert.equal(persisted.accB, undefined,
      'the new account\'s store is untouched');
  }

  // 7c. after the sessions are gone the watcher is inert
  {
    _test.endWatchSession(_test.beginWatchSession(fakeStore('accC')));
    await _test.feedFsEvent(fsEvent('accC'));
    assert.equal(persisted.accC, undefined,
      'no live session — nothing delivered, nothing persisted');
  }

  ok('the watcher feed is bound to its captured session (store persisted, engines not cross-fed)');
}

// ---- 8. a no-bridge abort re-marks a scoped job's dirty marks --------------
//
// The P1 the queue races above could not catch: a scoped job accepted on
// the dirty cadence has its marks cleared at acceptance ('sync-request-
// accepted' → the dirty store's clearJob). When the bridge round-trip then
// fails or times out (bridgeEnsure's .catch → null), the early return ran
// WITHOUT reportUnsynced — the store was never opened, so the pending-move
// scan cannot re-mark either, and the run never throws (a clean return, no
// catch). The dirs sat unmarked until the full cadence. Every other abort
// path (gate failure, run failure, session death, Stop, drop) hands its
// dirs back; the no-bridge return must too. A full 'sync'/'discard' job is
// a no-op either way: dirsOfJob returns [] (the store is dir-level).

{
  // the gate passes (stubbed handles), the bridge round-trip fails
  _test.setGateOverride(async () => ({gate: {ok: true}}));
  const send = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = msg =>
    msg?.type === 'sync-bridge-ensure'
      ? Promise.reject(new Error('bridge refused'))
      : send(msg);

  try {
    const res = await _test.withSession({
      rid: 'NB1', kind: 'sync-dir', dir: 'INBOX',
      account: ACC, prefs: {purge: null, drop: null}
    });
    assert.deepEqual(res, {started: true, reason: 'no-bridge'},
      'the job aborts as no-bridge (nothing started)');
    const report = ofKind('sync-pending-dirs').at(-1);
    assert.equal(report?.rid, 'NB1', 'the re-mark report carries the job\'s rid');
    assert.deepEqual(report?.dirs, ['INBOX'],
      'the scoped dir\'s acceptance clear is handed back to the dirty store');
    assert.equal(report?.accountId, ACC.id, 'the report keys the account');

    // a full run in the same abort re-marks nothing (dirsOfJob [])
    const before = ofKind('sync-pending-dirs').length;
    await _test.withSession({
      rid: 'NB2', kind: 'sync', account: ACC, filters: null
    });
    assert.equal(ofKind('sync-pending-dirs').length, before,
      'a full job\'s no-bridge abort re-marks nothing (dir-level store)');
  }
  finally {
    chrome.runtime.sendMessage = send;
    _test.setGateOverride(null);
  }

  ok('a no-bridge abort re-marks a scoped job\'s dirs (full jobs stay no-ops)');
}

// ---- 5. the persistent filter audit rides every session --------------------
//
// The engine document's log used to die with the document — a run that
// misrouted (or never routed) new INBOX mail left no trace. Now every
// session ends with a 'sync-run-log' broadcast (the tail the options
// page renders), and the sweep driver owns the watermark semantics:
// initialize on 0, advance only after a filtered sweep, hold it open
// for a bare run's landed mail.

// a minimal mirror for runSweep: INBOX with one fresh and one old file
function sweepStore(mtimes) {
  const raw = new TextEncoder().encode(
    'From: a@example.com\r\nTo: me@example.com\r\nSubject: shipme\r\n' +
    'Message-Id: <s1@test>\r\n\r\nbody\r\n');
  const files = new Map([[1, {uid: 1, path: 'INBOX/1', fileName: '1', flags: []}]]);
  const moves = [];
  return {
    delimiter: '/',
    listFolders: async () => ['INBOX'],
    listLocal: async dir => dir === 'INBOX' ? {entries: new Map(files)} : null,
    readFile: async () => raw,
    moveMessage: async (dir, entry, dest, uid) => {
      moves.push({dir, dest, uid});
      files.delete(uid);
    },
    loadState: async () => ({folders: {}}),
    moves,
    get fs() {
      return {reader: {stat: async path => ({
        exists: true,
        kind: 'file',
        lastModified: mtimes.get(Number(String(path).split('/').pop())) ?? 0
      })}};
    }
  };
}

{
  const MOVE = {id: 'm', enabled: true, accountId: ACC.id, action: 'move',
    query: 'shipme', folder: 'Zoo', createFolder: false};
  const recent = Date.now() - 1000;   // a realistic watermark: 1s ago
  const fresh = new Map([[1, Date.now() - 500]]);   // landed after it

  // 1. watermark 0 → initialize the window, sweep nothing
  let store = sweepStore(fresh);
  await _test.runSweep({kind: 'sync', account: ACC, filters: [MOVE], sweepAt: 0},
    store, ACC, new Set(), () => {});
  const init = ofKind('sync-sweep').at(-1);
  assert.equal(init?.initialized, true, 'a missing watermark initializes');
  assert.ok(Number(init?.sweepAt) > 0, 'the initialized stamp is a real time');
  assert.equal(store.moves.length, 0, 'initialization moves nothing');

  // 2. a watermark + candidates in the window → swept and advanced
  store = sweepStore(fresh);
  const audit = [];
  await _test.runSweep({kind: 'sync', account: ACC, filters: [MOVE], sweepAt: recent},
    store, ACC, new Set(), e => audit.push(e));
  const swept = ofKind('sync-sweep').at(-1);
  assert.equal(swept?.counted, 1, 'the fresh file is in the window');
  assert.equal(swept?.moved, 1, 'the sweep moved the match');
  assert.deepEqual(store.moves, [{dir: 'INBOX', dest: 'Zoo', uid: 1}]);
  assert.ok(audit.some(e => e.decision === 'sweep-ran'),
    'the sweep outcome lands in the audit');
  assert.ok(audit.some(e => e.kind === 'moved'),
    'per-message sweep events land in the audit');

  // 3. a bare job (no filters) defers: candidates stay in the window
  store = sweepStore(fresh);
  const before = ofKind('sync-sweep').length;
  await _test.runSweep({kind: 'sync', account: ACC, filters: null, sweepAt: recent},
    store, ACC, new Set(), () => {});
  assert.equal(ofKind('sync-sweep').length, before,
    'a deferred sweep advances nothing');
  assert.equal(store.moves.length, 0, 'a deferred sweep moves nothing');

  // 3b. the deferred window is capped: a watermark older than seven days
  //     advances WITHOUT filtering (an account with no filters must not
  //     hand its first filter a months-old mass-move)
  store = sweepStore(fresh);
  const weekOld = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const expiredBefore = ofKind('sync-sweep').length;
  const audit2 = [];
  await _test.runSweep({kind: 'sync', account: ACC, filters: null, sweepAt: weekOld},
    store, ACC, new Set(), e => audit2.push(e));
  assert.equal(ofKind('sync-sweep').length, expiredBefore + 1,
    'the expired window advances (a sync-sweep goes out)');
  assert.equal(ofKind('sync-sweep').at(-1)?.expired, true,
    'the advance is marked as a window expiry');
  assert.equal(store.moves.length, 0, 'an expired window moves nothing');
  assert.ok(audit2.some(e => e.decision === 'sweep-expired'),
    'the expiry lands in the audit');

  // 4. dry and discard jobs never sweep
  store = sweepStore(fresh);
  await _test.runSweep({kind: 'dry', account: ACC, filters: [MOVE], sweepAt: recent},
    store, ACC, new Set(), () => {});
  await _test.runSweep({kind: 'discard', account: ACC, filters: [MOVE], sweepAt: recent},
    store, ACC, new Set(), () => {});
  assert.equal(ofKind('sync-sweep').at(-1)?.counted, 1,
    'the last broadcast is still test 3\'s — dry/discard swept nothing');
  assert.equal(store.moves.length, 0, 'dry/discard jobs move nothing');

  // 5. every session broadcasts its log tail (the NB1/NB2 no-bridge runs
  // above included) — the reconstructable trace of a panel-less run
  const tail = ofKind('sync-run-log').find(m => m?.rid === 'NB1');
  assert.ok(tail, 'the no-bridge run\'s log tail was broadcast');
  assert.equal(tail?.accountId, ACC.id, 'the tail keys the account');
  assert.ok(Array.isArray(tail?.lines), 'the tail carries log lines');

  ok('the filter audit + sweep: init, sweep+advance, defer, dry/discard, run tail');
}

console.log('offscreen.test: all assertions passed');

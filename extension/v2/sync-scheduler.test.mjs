#!/usr/bin/env node
// sync-scheduler.test.mjs — the scheduler's offline-postpone loop.
// Run: node extension/v2/sync-scheduler.test.mjs
//
// Pins the NETWAIT_S redesign — before every submit navigator.onLine is
// read, and an offline browser POSTPONES instead of submitting doomed
// jobs (each would only burn the engine's connect timeout) or skipping
// and waiting out a whole cadence:
//
// 1. an offline FULL fire postpones: the account's own alarm re-arms to
//    the 30s floor, no job goes out, no strike lands
// 2. the same alarm's first ONLINE fire submits the full run and
//    re-arms the normal cadence — the postponed state ends by run
// 3. an offline DIRTY fire postpones the same way (marks stay); the
//    first online fire submits and the alarm is consumed (the engine's
//    acceptance broadcast is the one clear path, so no re-arm on
//    success)
// 4. the badge sweep arms the fixed 'sync.auto.badge.postpone' alarm
//    while offline; an ONLINE sweep run consumes that alarm itself — a
//    sweep that is about to run leaves no stale timer behind
// 5. the postpone alarm's own first online fire drops it and runs the
//    sweep (fire-and-forget on the chain — no deadlock)
// 6. the idle-return catch-up pulls a long-due full alarm forward to
//    the strike-backed retry delay and leaves a postpone alarm (due
//    inside the floor) alone — pull forward only, never push back
// 7. connectivity reads fail open: a host with no navigator (or no
//    onLine read) runs as online — no postpone is ever armed from a
//    missing read

import {register} from 'node:module';
register('./data/sync/offscreen/root-loader.mjs', import.meta.url);

import assert from 'node:assert/strict';

// ------------------------------------------------------------ chrome stub

const sent = [];                       // every chrome.runtime.sendMessage
const alarmListeners = [];             // chrome.alarms.onAlarm
const idleListeners = [];              // chrome.idle.onStateChanged
const messageListeners = new Set();    // chrome.runtime.onMessage
const alarms = new Map();              // name → {name, scheduledTime}
const localStore = new Map();          // chrome.storage.local
const sessionStore = new Map();        // chrome.storage.session

const storageArea = store => ({
  get(query) {
    if (query === null || query === undefined) {
      return Promise.resolve(Object.fromEntries(store));
    }
    const keys = Array.isArray(query) ? query : [query];
    const out = {};
    for (const key of keys) {
      if (store.has(key)) {
        out[key] = store.get(key);
      }
    }
    return Promise.resolve(out);
  },
  set(patch) {
    for (const [key, value] of Object.entries(patch)) {
      store.set(key, value);
    }
    return Promise.resolve();
  },
  remove(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      store.delete(key);
    }
    return Promise.resolve();
  },
  clear() {
    store.clear();
    return Promise.resolve();
  }
});

globalThis.chrome = {
  runtime: {
    sendMessage: msg => {
      sent.push(msg);
      return Promise.resolve({ok: true, started: true});
    },
    getURL: path => path,
    getContexts: () => Promise.resolve([]),
    onMessage: {
      addListener: fn => messageListeners.add(fn),
      removeListener: fn => messageListeners.delete(fn)
    },
    onStartup: {addListener() {}}
  },
  alarms: {
    create: (name, opts) => {
      alarms.set(name, {name, scheduledTime: opts?.when ?? null});
      return Promise.resolve();
    },
    clear: name => {
      alarms.delete(name);
      return Promise.resolve(true);
    },
    getAll: () => Promise.resolve([...alarms.values()]),
    onAlarm: {addListener: fn => alarmListeners.push(fn)}
  },
  idle: {
    setDetectionInterval() {},
    onStateChanged: {addListener: fn => idleListeners.push(fn)}
  },
  storage: {
    local: storageArea(localStore),
    session: storageArea(sessionStore),
    onChanged: {addListener() {}}
  },
  action: {
    setBadgeText: () => Promise.resolve(),
    setBadgeBackgroundColor: () => Promise.resolve()
  },
  offscreen: {
    // the waitForReady handshake: the fresh document broadcasts its stamp
    createDocument() {
      for (const listener of messageListeners) {
        listener({type: 'offscreen-ready', gen: 1});
      }
      return Promise.resolve();
    },
    closeDocument: () => Promise.resolve()
  }
};

// navigator: node (>= 21) exposes one without an onLine read — the test
// replaces it wholesale so onLine can flip, and be removed entirely
const setNavigator = value => {
  Object.defineProperty(globalThis, 'navigator', {
    value, configurable: true, writable: true
  });
};
setNavigator({onLine: false});

// the module registers its listeners and boots against the (empty)
// stores at import; accounts are seeded AFTER, so the boot arms nothing
const scheduler = await import('/sync-scheduler.mjs');
const {syncBadgeDirs, clearSchedules} = scheduler;

const ok = what => console.log('  ✓ ' + what);
const FULL = id => 'sync.auto.full.' + id;
const DIRTY = id => 'sync.auto.dirty.' + id;
const BADGE = 'sync.auto.badge.postpone';
const drain = () => scheduler._test.chainTail();
const arm = (name, ms) => chrome.alarms.create(name, {when: Date.now() + ms});
const left = name => {
  const a = alarms.get(name);
  return a?.scheduledTime ? a.scheduledTime - Date.now() : null;
};
const kinds = type => sent.filter(m => m?.type === type);

// the idle-transition handler is a standalone async IIFE (not on the
// chain) — poll a predicate until the stub's microtask work settles
const waitUntil = async (what, fn, tries = 200) => {
  for (let i = 0; i < tries; i++) {
    if (fn()) {
      return;
    }
    await new Promise(r => setImmediate(r));
  }
  assert.ok(false, 'timed out waiting for ' + what);
};

// fire one alarm exactly like Chrome would: a fired one-shot is
// consumed, the listener runs sync, the task it enqueues lands on the
// chain — drain settles the whole tail
const fire = async name => {
  alarms.delete(name);
  for (const listener of alarmListeners) {
    listener({name});
  }
  await drain();
};

localStore.set('accounts', [{id: 'a1', label: 'One'}, {id: 'b2', label: 'Two'}]);
for (const id of ['a1', 'b2']) {
  localStore.set('imap.host.' + id, 'imap.test');
  localStore.set('imap.port.' + id, 993);
  localStore.set('user.name.' + id, 'u' + id);
}

// ---- 1 + 2. the full cycle: offline postpone, online release -------------

{
  setNavigator({onLine: false});
  await fire(FULL('a1'));
  const wait = left(FULL('a1'));
  assert.ok(wait !== null, 'the postponed cycle keeps its alarm');
  assert.ok(wait >= 29_000 && wait <= 31_500,
    'the alarm re-armed at the postpone floor, not the cadence: ' + wait);
  assert.equal(kinds('sync-job').length, 0,
    'an offline fire submits no doomed job');
  const streaks = sessionStore.get('sync.auto.fullStreaks');
  assert.ok(!streaks?.a1, 'an offline postpone is not a strike');
  ok('offline full fire postpones (30s re-arm, no submit, no strike)');

  const sentBefore = sent.length;
  setNavigator({onLine: true});
  await fire(FULL('a1'));
  const job = kinds('sync-job').slice(sentBefore)
    .find(m => m.kind === 'sync');
  assert.ok(job, 'the online fire submitted the full run');
  assert.equal(job.account.id, 'a1', '…for the postponed account');
  const cadence = left(FULL('a1'));
  assert.ok(cadence > 800_000,
    'the normal cadence re-armed from the run: ' + cadence);
  ok('the first online fire submits and re-arms the cadence');
}

// ---- 3. the dirty cycle: offline postpone, online submit + consume -------

{
  setNavigator({onLine: false});
  await fire(DIRTY('a1'));
  const wait = left(DIRTY('a1'));
  assert.ok(wait >= 29_000 && wait <= 31_500,
    'the dirty alarm re-armed at the postpone floor: ' + wait);
  assert.equal(kinds('sync-job').filter(m => m.kind === 'sync-dirs').length, 0,
    'an offline dirty fire submits nothing');

  setNavigator({onLine: true});
  await fire(DIRTY('a1'));   // no marks yet: the alarm is consumed, nothing runs
  assert.equal(left(DIRTY('a1')), null,
    'a markless online fire consumes the dirty alarm (no re-arm)');

  sessionStore.set('sync.dirty', {a1: {INBOX: 123}});   // getNeeded's shape
  const sentBefore = sent.length;
  await fire(DIRTY('a1'));
  const job = kinds('sync-job').slice(sentBefore)
    .find(m => m.kind === 'sync-dirs');
  assert.ok(job, 'the online fire submitted the dirty resync');
  assert.deepEqual(job.dirs, ['INBOX'], '…carrying the marked dirs');
  assert.equal(left(DIRTY('a1')), null,
    'a successful fire does not re-arm: the acceptance broadcast clears');
  ok('offline dirty fire postpones; the online fire submits and consumes');
}

// ---- 4. the badge sweep: offline arms the postpone, online consumes it ---

{
  setNavigator({onLine: false});
  const accepted = await syncBadgeDirs('test offline');
  assert.equal(accepted, 0, 'an offline sweep submits nothing');
  const wait = left(BADGE);
  assert.ok(wait >= 29_000 && wait <= 31_500,
    'the sweep armed the fixed postpone alarm: ' + wait);
  ok('an offline badge sweep postpones onto its own alarm');

  setNavigator({onLine: true});
  const sentBefore = sent.length;
  await syncBadgeDirs('test online');
  assert.equal(left(BADGE), null,
    'an online sweep run consumed the leftover postpone alarm');
  const dirs = kinds('sync-job').slice(sentBefore)
    .filter(m => m.kind === 'sync-dirs');
  assert.equal(dirs.length, 2, 'the sweep ran for both badge accounts');
  assert.deepEqual(dirs.map(m => m.dirs[0]).sort(), ['INBOX', 'INBOX'],
    'folder-mode accounts default to INBOX');
  ok('an online sweep consumes the stale postpone and runs');
}

// ---- 5. the postpone fire itself: drop the alarm, run the sweep ----------

{
  setNavigator({onLine: false});
  await syncBadgeDirs('test offline again');
  assert.ok(left(BADGE) !== null, 'the postpone is armed again');

  const sentBefore = sent.length;
  setNavigator({onLine: true});
  await fire(BADGE);
  // the sweep is queued fire-and-forget BEHIND the fire's task — the
  // first drain settles that task, the second settles the sweep
  await drain();
  assert.equal(left(BADGE), null, 'the first online fire dropped the alarm');
  const dirs = kinds('sync-job').slice(sentBefore)
    .filter(m => m.kind === 'sync-dirs');
  assert.equal(dirs.length, 2, '…and ran the sweep under its own cause');
  ok('the postpone fire consumes itself and runs the sweep');
}

// ---- 6. the idle-return catch-up: pull forward, never push back ----------

{
  sessionStore.set('sync.auto.idleState', 'idle');
  setNavigator({onLine: true});
  arm(FULL('a1'), 20_000);     // a postpone-shaped alarm: due inside the floor
  arm(FULL('b2'), 900_000);    // a long-cadence alarm: waiting out its cycle
  const a1Before = left(FULL('a1'));

  for (const listener of idleListeners) {
    listener('active');        // the real transition: idle → active
  }
  await waitUntil('the catch-up pull',
    () => left(FULL('b2')) !== null && left(FULL('b2')) <= 61_500);
  await drain();               // the handler's own badge sweep, for tidiness

  const a1After = left(FULL('a1'));
  assert.ok(a1After !== null && a1After <= a1Before + 2_000,
    'the postpone alarm was left alone: ' + a1After + 'ms');
  const b2 = left(FULL('b2'));
  assert.ok(b2 >= 55_000 && b2 <= 61_500,
    'the long-cadence alarm pulled forward to the retry delay: ' + b2);
  ok('the idle return pulls overdue fulls forward and spares postpone alarms');
}

// ---- 7. connectivity reads fail open -------------------------------------

{
  setNavigator(undefined);     // no navigator at all
  const sentBefore = sent.length;
  await syncBadgeDirs('fail-open');
  assert.equal(left(BADGE), null,
    'a missing navigator never arms a postpone');
  assert.ok(kinds('sync-job').length > sentBefore,
    'a missing navigator runs as online');
  ok('connectivity reads fail open (no navigator = online)');
}

await clearSchedules();
console.log('sync-scheduler.test: all postpone-loop checks passed');

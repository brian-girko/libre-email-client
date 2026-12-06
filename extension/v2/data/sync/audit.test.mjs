#!/usr/bin/env node
// audit.test.mjs — the run-log recording gate (data/sync/audit.mjs).
// Run: node data/sync/audit.test.mjs
//
// Pins the opt-in redesign: run log tails are debug data, recorded ONLY
// while the options page's 'Include run logs' switch is on
// (sync.runLogs.enabled, default off) — a closed gate drops the engine's
// 'sync-run-log' broadcast and touches nothing stored: deleting the
// stored tails is the options page's explicit offer on switch-off
// (delete or keep, Esc keeps), so the gate never purges on its own. The
// always-on audit records (sync.filterAudit) are unaffected by the gate.

import assert from 'node:assert/strict';

// ------------------------------------------------------------ chrome stub

const store = new Map();     // chrome.storage.local
globalThis.chrome = {
  storage: {
    local: {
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
      }
    }
  }
};

const {clearLogs, recordRun, recordRunLog} = await import('./audit.mjs');

const ok = what => console.log('  ✓ ' + what);
const ring = () => store.get('sync.runLogs');
const line = n => ({ts: 1000 + n, type: 'log', cls: '', content: 'line ' + n});

// ---- 1. the default gate: off — nothing recorded, stored tails kept -----

{
  // tails stored while the switch was on
  store.set('sync.runLogs', [{ts: 1, rid: 'old', lines: [line(1)]}]);
  assert.ok(ring()?.length === 1, 'stored tails sit in storage first');

  await recordRunLog({rid: 'r1', accountId: 'a1', kind: 'sync', lines: [line(1)]});
  const runs = ring();
  assert.equal(runs?.length, 1, 'the stored tail survived the disabled gate');
  assert.equal(runs[0].rid, 'old',
    'the dropped broadcast replaced nothing — deletion is the page\'s offer');
  assert.equal(store.get('sync.runLogs.enabled'), undefined,
    'the switch itself is untouched (absent = off)');
  ok('default-off gate drops the broadcast and leaves stored tails alone');
}

// ---- 2. the audit records are NOT gated ---------------------------------

{
  store.delete('sync.runLogs');
  await recordRun({rid: 'r1', accountId: 'a1', kind: 'sync', filterCount: 2});
  const audit = store.get('sync.filterAudit');
  assert.equal(audit?.length, 1,
    'the run header is recorded with the gate off (audit stays always-on)');
  ok('the filter-audit records ignore the run-log gate');
}

// ---- 3. opt-in: tails record, replace by rid, cap at 5 ------------------

{
  store.set('sync.runLogs.enabled', true);
  await recordRunLog({rid: 'r1', accountId: 'a1', kind: 'sync', lines: [line(1)]});
  let runs = ring();
  assert.equal(runs.length, 1, 'an enabled gate records the tail');
  assert.equal(runs[0].rid, 'r1');
  assert.equal(runs[0].lines.length, 1);

  // a re-broadcast of the SAME rid replaces (a retry path), not stacks
  await recordRunLog({rid: 'r1', accountId: 'a1', kind: 'sync',
    lines: [line(1), line(2)]});
  runs = ring();
  assert.equal(runs.length, 1, 'same-rid re-broadcast replaced, not stacked');
  assert.equal(runs[0].lines.length, 2);

  // the ring keeps the newest RUNLOGS_CAP tails
  for (let i = 2; i <= 6; i++) {
    await recordRunLog({rid: 'r' + i, accountId: 'a1', kind: 'sync',
      lines: [line(i)]});
  }
  runs = ring();
  assert.equal(runs.length, 5, 'the ring trimmed to its cap');
  assert.deepEqual(runs.map(r => r.rid), ['r2', 'r3', 'r4', 'r5', 'r6'],
    'the OLDEST tail left first');
  ok('opted-in recording works (replace-by-rid, capped ring)');
}

// ---- 4. opt back out: nothing new records, stored tails stay ------------

{
  store.set('sync.runLogs.enabled', false);
  assert.ok(ring()?.length === 5, 'tails still stored right after opting out');
  await recordRunLog({rid: 'r7', accountId: 'a1', kind: 'sync', lines: [line(7)]});
  const runs = ring();
  assert.equal(runs?.length, 5,
    'a disabled broadcast left the stored tails alone');
  assert.ok(!runs.some(r => r.rid === 'r7'),
    'no new tail was recorded while off');
  ok('opting out records nothing new — the page\'s offer deletes, not the gate');
}

// ---- 5. clearLogs: both rings leave, functional state stays -------------

{
  // a clean slate: earlier phases left their own records behind
  store.delete('sync.filterAudit');
  store.delete('sync.runLogs');
  // repopulate: the audit records always-on shape + opted-in tails
  await recordRun({rid: 'c1', accountId: 'a1', kind: 'sync', filterCount: 1});
  store.set('sync.runLogs.enabled', true);
  await recordRunLog({rid: 'c1', accountId: 'a1', kind: 'sync', lines: [line(1)]});
  store.set('filter.sweepAt.a1', 12345);       // functional sync state
  assert.ok(store.get('sync.filterAudit')?.length >= 1, 'records stored');
  assert.ok(ring()?.length >= 1, 'tails stored');

  const out = await clearLogs();
  assert.equal(store.get('sync.filterAudit'), undefined, 'records ring cleared');
  assert.equal(store.get('sync.runLogs'), undefined, 'tails ring cleared');
  assert.equal(store.get('filter.sweepAt.a1'), 12345,
    'the sweep watermark is functional state — untouched');
  assert.equal(store.get('sync.runLogs.enabled'), true,
    'the recording switch itself is untouched');
  assert.equal(out.records, 1, 'the status count reports the deleted records');
  assert.equal(out.tails, 1, '…and the deleted tails');
  ok('clearLogs wipes both rings and spares functional state');
}

console.log('audit.test: all run-log gate checks passed');

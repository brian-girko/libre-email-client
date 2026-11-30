#!/usr/bin/env node
// Regression tests for folder-safe queued Maildir actions and fail-closed
// purge journaling. Run from extension/v2: node data/client/local-api-actions.test.mjs

import assert from 'node:assert/strict';
import {register} from 'node:module';
register('../sync/offscreen/root-loader.mjs', import.meta.url);

const {apiForStore} = await import('./local-api.mjs');
const {md5hex} = await import('../sync/maildir.mjs');
const enc = new TextEncoder();

function fixture({readError = false, tombstoneError = false, marker = false} = {}) {
  const entry = folder => ({
    uid: 5,
    fileName: `${folder}-5,U=5`,
    path: `acc/${folder}/cur/${folder}-5`,
    folder,
    ...(marker && folder === 'Trash' ? {fmd5: md5hex('INBOX')} : {}),
    flags: [],
    raw: enc.encode(`From: a@example.com\r\nSubject: ${folder}\r\n\r\nbody\r\n`)
  });
  const entries = {
    INBOX: entry('INBOX'),
    Archive: entry('Archive'),
    Trash: entry('Trash')
  };
  const removed = [];
  const tombstones = [];
  const moves = [];
  const renames = [];
  const store = {
    account: 'acc',
    delimiter: '/',
    async listFolders() { return ['INBOX', 'Archive', 'Trash']; },
    async listLocal(folder) {
      return {
        entries: new Map([[5, entries[folder]]]),
        untracked: [], interlopers: [], excluded: [], stranded: []
      };
    },
    async readUidValidity(folder) { return folder === 'INBOX' ? 1000 : 2000; },
    async loadState() {
      return {
        folders: {
          INBOX: {
            uidvalidity: 1000,
            messages: {5: {msgid: '<snapshot@example.com>', flags: []}}
          }
        }
      };
    },
    async readFile(value) {
      if (readError) throw new Error('read failed');
      return value.raw;
    },
    async addTombstones(values) {
      if (tombstoneError) throw new Error('disk full');
      tombstones.push(...values);
    },
    async removeMessage(value) {
      removed.push(value.folder);
      return true;
    },
    async renameMessage(folder, value, patch) {
      renames.push({folder, uid: value.uid, flags: patch.flags});
    },
    async moveMessage(source, value, target, uid, options) {
      moves.push({source, entry: value, target, uid, options});
    }
  };
  return {api: apiForStore(store, 'acc'), removed, tombstones, moves, renames};
}

{
  const {api} = fixture();
  await api.openDir('INBOX');
  await api.openDir('Archive');
  const raw = await api.readFile(5, 'INBOX');
  assert.match(new TextDecoder().decode(raw), /Subject: INBOX/,
    'an explicit source folder wins over the mutable UI selection');
}

{
  const {api, moves} = fixture();
  await api.openDir('Archive');
  await api.moveTo([5], 'Trash', 'INBOX');
  assert.equal(moves.length, 1);
  assert.equal(moves[0].source, 'INBOX');
  assert.equal(moves[0].target, 'Trash');
  assert.equal(moves[0].options.keepFmd5, true);
}

{
  const {api, removed, tombstones} = fixture();
  await api.openDir('Archive');
  const purged = await api.purgeMessages([5], 'INBOX', {approveServerDelete: true});
  assert.equal(purged, 1);
  assert.deepEqual(removed, ['INBOX']);
  assert.equal(tombstones.length, 1);
  assert.equal(tombstones[0].folder, 'INBOX');
  assert.equal(tombstones[0].uid, 5);
  assert.match(tombstones[0].msgid, /^sha256:/);
  assert.equal(tombstones[0].uidvalidity, 1000);
  assert.equal(tombstones[0].approved, true);
}

{
  const {api, removed, tombstones} = fixture({marker: true});
  await api.openDir('Trash');
  await api.purgeMessages([5], 'Trash', {approveServerDelete: true});
  assert.deepEqual(removed, ['Trash']);
  assert.equal(tombstones[0].folder, 'INBOX',
    'a moved marker is journaled under its source UID space');
  assert.equal(tombstones[0].uidvalidity, 1000);
  assert.equal(tombstones[0].foreign, undefined);
}

{
  const {api, removed} = fixture({tombstoneError: true});
  await api.openDir('INBOX');
  await assert.rejects(
    api.purgeMessages([5], 'INBOX', {approveServerDelete: true}),
    /disk full/
  );
  assert.deepEqual(removed, [],
    'a failed tombstone write must leave every local message untouched');
}

{
  const {api, removed, tombstones} = fixture({readError: true});
  await api.openDir('INBOX');
  await api.purgeMessages([5], 'INBOX', {approveServerDelete: true});
  assert.equal(tombstones[0].msgid, '<snapshot@example.com>',
    'a content-read failure falls back to the last snapshot identity');
  assert.deepEqual(removed, ['INBOX']);
}

// ---- racing openDir() calls must not corrupt the open-dir slot --------------
//
// openDir awaits the folder-list read before it commits `selected`; two
// racing calls can complete out of order, and the older call's late
// completion used to overwrite the newer call's folder — every
// selection-bound read/mutation then silently targeted the wrong folder.
// The generation stamp (bumped at CALL time) retires the stale completion.

{
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const store = {
    account: 'acc',
    delimiter: '/',
    async listFolders() {
      calls++;
      // the FIRST call (the older openDir) hangs until the second has
      // completed — completion order inverts call order
      if (calls === 1) {
        await gate;
      }
      return ['INBOX', 'Archive'];
    },
    async listLocal() {
      return {entries: new Map(), untracked: [], interlopers: [], excluded: [], stranded: []};
    },
    async readUidValidity() { return 1; }
  };
  const api = apiForStore(store, 'acc');
  const older = api.openDir('INBOX');            // gen 1 — stalls on listFolders
  const newer = await api.openDir('Archive');    // gen 2 — completes first
  assert.equal(api.selectedDir(), 'Archive', 'the newer call owns the slot');
  release();
  const stale = await older;
  assert.equal(stale?.stale, true, 'the stale completion reports itself');
  assert.equal(api.selectedDir(), 'Archive',
    'the older slow completion must not overwrite the newer folder');
}

{
  // sequential calls keep the last one, and a stale completion that lost
  // the race still ran its existence check on the right name
  const {api} = fixture();
  await api.openDir('INBOX');
  await api.openDir('Archive');
  assert.equal(api.selectedDir(), 'Archive');
}

// ---- explicit-folder flag ops: the open dir is never trusted ----------------

{
  const {api, renames} = fixture();
  await api.openDir('Archive');
  await api.setFlags([5], ['\\Seen'], [], 'INBOX');
  assert.equal(renames.length, 1);
  assert.equal(renames[0].folder, 'INBOX',
    'the flag rewrite lands in the named folder, not the open dir');
}

{
  const {api} = fixture();
  await api.openDir('Archive');
  assert.deepEqual(await api.readFlags(5, 'INBOX'), [],
    'readFlags reads the named folder');
  assert.equal(await api.readFlags(999, 'INBOX'), null,
    'an unknown uid reads as gone, in the right folder');
}

{
  const {api, renames} = fixture();
  await api.openDir('Archive');
  await api.deleteMessages([5], 'INBOX');
  assert.equal(renames.length, 1);
  assert.equal(renames[0].folder, 'INBOX');
  assert.deepEqual(renames[0].flags, ['\\Deleted'],
    'the \\Deleted rename lands in the named folder');
}

// ---- folder reads stamp every thread with its folder ------------------------

{
  const {api} = fixture();
  await api.openDir('INBOX');
  const threads = await api.listThreads({folder: 'INBOX'});
  assert.ok(threads.length, 'the folder read returns its threads');
  assert.ok(threads.every(t => t.dir === 'INBOX'),
    'a folder read stamps dir on every thread');
  // an explicit folder wins over the open slot — and stamps itself
  const archive = await api.listThreads({folder: 'Archive'});
  assert.ok(archive.length);
  assert.ok(archive.every(t => t.dir === 'Archive'),
    'the explicit folder is the identity the rows carry');
}

console.log('local-api-actions.test.mjs: all assertions passed');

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
    async moveMessage(source, value, target, uid, options) {
      moves.push({source, entry: value, target, uid, options});
    }
  };
  return {api: apiForStore(store, 'acc'), removed, tombstones, moves};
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

console.log('local-api-actions.test.mjs: all assertions passed');

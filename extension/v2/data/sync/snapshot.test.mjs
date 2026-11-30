#!/usr/bin/env node
// Regression test for the snapshot file (.sync-state.json — snapshot.mjs):
// fail-open loads and non-atomic writes used to turn a damaged snapshot
// into empty K, and empty K makes the classifier re-upload every locally
// stored mail the server no longer lists. Run from the extension root:
// node data/sync/snapshot.test.mjs

import assert from 'node:assert/strict';
import {register} from 'node:module';

// snapshot.mjs transitively imports browser-absolute modules ('/core/…', the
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
const {loadSnapshot, saveSnapshot, emptySnapshot} = await import('./snapshot.mjs');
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
      },
      async list(path) {
        const prefix = path.replace(/\/?$/, '/');
        const seen = new Map();
        for (const p of files.keys()) {
          if (!p.startsWith(prefix)) {
            continue;
          }
          const rest = p.slice(prefix.length);
          if (!rest || rest.includes('/')) {
            continue;   // not a direct child
          }
          seen.set(rest, {name: rest, kind: 'file'});
        }
        return [...seen.values()];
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
const path = `${ACC}/.sync-state.json`;
const backupPath = `${path}.bak`;

const goodSnap = folder => JSON.stringify({
  version: 2, lastSyncAt: '2026-01-01T00:00:00Z',
  folders: {[folder]: {uidvalidity: 1000, uidnext: 5, messages: {4: {msgid: '<a@b>', flags: [], size: 10}}}}
});

// ---- load: missing → empty; corrupt/wrong shape → FAILS CLOSED -------------

{
  const fs = memFs();
  assert.deepEqual(await loadSnapshot(fs, ACC), emptySnapshot());
  fs.files.set(path, '{torn');
  await assert.rejects(() => loadSnapshot(fs, ACC), /invalid snapshot file/);
  fs.files.set(path, 'null');
  await assert.rejects(() => loadSnapshot(fs, ACC), /invalid snapshot file/);
  fs.files.set(path, JSON.stringify({version: 2, folders: null}));
  await assert.rejects(() => loadSnapshot(fs, ACC), /invalid snapshot file/);
  fs.files.set(path, JSON.stringify({version: 2, folders: []}));
  await assert.rejects(() => loadSnapshot(fs, ACC), /invalid snapshot file/);
  fs.files.set(path, JSON.stringify({version: 2, folders: {}}));
  assert.deepEqual(await loadSnapshot(fs, ACC), {version: 2, folders: {}});
}

// ---- load: a well-formed wrong-version file is the documented fresh start ---

{
  const fs = memFs();
  fs.files.set(path, JSON.stringify({version: 1, folders: {}}));
  assert.deepEqual(await loadSnapshot(fs, ACC), emptySnapshot());
}

// ---- load: recovery from the previous commit's backup -----------------------

{
  const fs = memFs();
  // a damaged live file heals from the backup (a stale K is safe — the next
  // run re-detects the diffs it spans; an EMPTY K re-uploads deleted mail)
  fs.files.set(path, '{torn');
  fs.files.set(backupPath, goodSnap('INBOX'));
  const healed = await loadSnapshot(fs, ACC);
  assert.equal(healed.folders.INBOX.uidvalidity, 1000);
  // so does a live file LOST between the backup rotation and the rename
  fs.files.delete(path);
  assert.equal((await loadSnapshot(fs, ACC)).folders.INBOX.uidvalidity, 1000);
  // both damaged → the sync fails closed
  fs.files.set(path, '{torn');
  fs.files.set(backupPath, '{also torn');
  await assert.rejects(() => loadSnapshot(fs, ACC), /invalid snapshot file/);
}

// ---- save: atomic commit, backup rotation, no leftover temp files ----------

{
  const fs = memFs();
  const store = new MaildirStore(fs, ACC);
  const snap = {version: 2, lastSyncAt: null, folders: {'INBOX': {uidvalidity: 1000, uidnext: 5, messages: {}}}};
  await store.saveState(snap);
  assert.ok(JSON.parse(fs.files.get(path)).lastSyncAt, 'the live file carries the commit stamp');
  assert.equal(fs.files.get(backupPath), undefined, 'a first save has no backup yet');
  // a second save rotates the previous commit into the backup
  const snap2 = {version: 2, lastSyncAt: null, folders: {'INBOX': {uidvalidity: 2000, uidnext: 7, messages: {}}}};
  await store.saveState(snap2);
  assert.equal(JSON.parse(fs.files.get(backupPath)).folders.INBOX.uidvalidity, 1000,
    'the previous commit is the retained backup');
  assert.equal(JSON.parse(fs.files.get(path)).folders.INBOX.uidvalidity, 2000);
  assert.ok(![...fs.files.keys()].some(p => p.includes('.tmp-')),
    'no temporary file survives a commit: ' + JSON.stringify([...fs.files.keys()]));
  // the account's layout code ignores account-root dot-files — the backup
  // must not confuse the folder listing
  assert.deepEqual(await store.listFolders(), []);
}

// ---- save + load round-trip: a failed rename keeps the backup good ---------

{
  const fs = memFs();
  fs.files.set(path, goodSnap('INBOX'));
  // a writer whose rename always fails: the backup rotation must still land
  const brokenFs = {
    files: fs.files,
    reader: fs.reader,
    writer: {
      write: fs.writer.write,
      move: async (src, dest) => {
        if (dest === path) {
          throw new Error('disk full');
        }
        return fs.writer.move(src, dest);
      },
      remove: fs.writer.remove
    }
  };
  await assert.rejects(() => saveSnapshot(brokenFs, ACC,
    {version: 2, lastSyncAt: null, folders: {}}), /disk full/);
  // the live file is gone (rotated), but the backup holds the known-good view
  const recovered = await loadSnapshot(brokenFs, ACC);
  assert.equal(recovered.folders.INBOX.uidvalidity, 1000);
}

console.log('snapshot.test.mjs: all assertions passed');

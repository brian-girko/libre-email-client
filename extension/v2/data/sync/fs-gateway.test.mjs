#!/usr/bin/env node
// fs-gateway.test.mjs — regression tests for the fs gateway (core/fs.mjs)
// and the MaildirStore on top of it, against an in-memory File System
// Access mock. Run: node data/sync/fs-gateway.test.mjs
//
// Pinned behavior:
// 1. events: every successful mutation emits exactly one
//    {type:'fs-event', origin, operation, src, dest} — create vs change
//    distinguished, move carries src+dest, deletes of missing paths emit
//    nothing, and failed operations emit nothing at all;
// 2. quiet: scratch writes (maildir tmp/) emit nothing — an atomic
//    writeMessage is ONE 'move' event (src in tmp/, dest in new//cur/);
// 3. guards: absolute paths and '..' segments are refused; the root
//    itself can never be written, moved into or removed;
// 4. store: open/listFolders/listLocal/rename/move/remove/removeFolder/
//    reset keep their maildir semantics through the gateway, entries
//    carry root-relative `path`s (no handles leave the gateway);
// 5. local api: listThreadsDelta() is a PROPOSAL — the reconciled rows
//    install on commit() only, so a caller discarding a superseded read
//    leaves the cache honest for the winning read (no lost delete/flag
//    diff, no stale row until refresh).

import {register} from 'node:module';
register('./offscreen/root-loader.mjs', import.meta.url);

import assert from 'node:assert/strict';

// ------------------------------------------------------------ FS mock

// Minimal in-memory FileSystemDirectoryHandle/FileSystemFileHandle:
// just enough of the spec surface the gateway touches (getDirectoryHandle,
// getFileHandle, removeEntry, entries, createWritable, getFile, move,
// remove).

class MockFile {
  constructor(parent, name) {
    this.parent = parent;
    this.name = name;
    this.kind = 'file';
    this.bytes = new Uint8Array();
    this.lastModified = Date.now();
  }
  async createWritable() {
    const file = this;
    return {
      chunks: [],
      async write(data) {
        this.chunks.push(data instanceof Uint8Array ? data
          : typeof data === 'string' ? new TextEncoder().encode(data)
          : new Uint8Array(await data.arrayBuffer()));
      },
      async close() {
        let len = 0;
        for (const c of this.chunks) {
          len += c.length;
        }
        const out = new Uint8Array(len);
        let off = 0;
        for (const c of this.chunks) {
          out.set(c, off);
          off += c.length;
        }
        file.bytes = out;
        file.lastModified = Date.now();
      }
    };
  }
  async getFile() {
    const bytes = this.bytes;
    return {
      size: bytes.length,
      lastModified: this.lastModified,
      slice: (start, end) => ({
        arrayBuffer: async () => bytes.slice(start, end).buffer
      }),
      arrayBuffer: async () => bytes.slice().buffer,
      text: async () => new TextDecoder().decode(bytes)
    };
  }
  async move(dest, name) {
    const newName = typeof dest === 'string' ? dest : name;
    const destDir = typeof dest === 'string' ? this.parent : dest;
    if (destDir.children.has(newName) && destDir.children.get(newName) !== this) {
      throw Object.assign(new Error('name exists'), {name: 'InvalidModificationError'});
    }
    this.parent.children.delete(this.name);
    this.parent = destDir;
    this.name = newName;
    destDir.children.set(newName, this);
  }
  async remove() {
    this.parent.children.delete(this.name);
  }
}

class MockDir {
  constructor(parent, name) {
    this.parent = parent;
    this.name = name;
    this.kind = 'directory';
    this.children = new Map();
  }
  async getDirectoryHandle(name, {create = false} = {}) {
    const hit = this.children.get(name);
    if (hit) {
      if (hit.kind !== 'directory') {
        throw Object.assign(new Error('type mismatch'), {name: 'TypeMismatchError'});
      }
      return hit;
    }
    if (!create) {
      throw Object.assign(new Error('not found'), {name: 'NotFoundError'});
    }
    const dir = new MockDir(this, name);
    this.children.set(name, dir);
    return dir;
  }
  async getFileHandle(name, {create = false} = {}) {
    const hit = this.children.get(name);
    if (hit) {
      if (hit.kind !== 'file') {
        throw Object.assign(new Error('type mismatch'), {name: 'TypeMismatchError'});
      }
      return hit;
    }
    if (!create) {
      throw Object.assign(new Error('not found'), {name: 'NotFoundError'});
    }
    const file = new MockFile(this, name);
    this.children.set(name, file);
    return file;
  }
  async removeEntry(name, {recursive = false} = {}) {
    const hit = this.children.get(name);
    if (!hit) {
      throw Object.assign(new Error('not found'), {name: 'NotFoundError'});
    }
    if (hit.kind === 'directory' && !recursive && hit.children.size) {
      throw Object.assign(new Error('not empty'), {name: 'InvalidModificationError'});
    }
    this.children.delete(name);
  }
  async *entries() {
    for (const [name, handle] of this.children) {
      yield [name, handle];
    }
  }
  async move(dest, name) {
    const newName = typeof dest === 'string' ? dest : name;
    const destDir = typeof dest === 'string' ? this.parent : dest;
    this.parent.children.delete(this.name);
    this.parent = destDir;
    this.name = newName;
    destDir.children.set(newName, this);
  }
}

// ------------------------------------------------------------ harness

const events = [];

globalThis.chrome = {
  runtime: {
    sendMessage: async msg => {
      events.push(msg);
      return undefined;
    }
  }
};

const {prepare} = await import('/core/fs.mjs');
const {MaildirStore} = await import('/data/sync/maildir.mjs');
const {onFsEvent} = await import('/core/fs.mjs');

const root = new MockDir(null, 'usb-drive');
const fs = await prepare('test', {handle: root, fresh: true});

function drain() {
  return events.splice(0, events.length);
}
const types = list => list.map(e => `${e.operation}:${e.src}${e.dest ? '→' + e.dest : ''}`);

let n = 0;
const ok = label => {
  n++;
  console.log('  ✓', label);
};

// ---- 1. events: create vs change vs move vs delete -------------------------

await fs.writer.mkdir('docs');
assert.deepEqual(drain(), [{type: 'fs-event', origin: 'test', operation: 'create', src: 'docs', dest: null}]);
ok('mkdir emits one create event');

await fs.writer.mkdir('docs');
assert.deepEqual(drain(), []);
ok('mkdir of an existing dir emits nothing');

await fs.writer.write('docs/a.txt', 'one');
assert.deepEqual(types(drain()), ['create:docs/a.txt']);
ok('first write emits create');

await fs.writer.write('docs/a.txt', 'two');
assert.deepEqual(types(drain()), ['change:docs/a.txt']);
ok('second write emits change');

assert.equal(await fs.reader.readText('docs/a.txt'), 'two');
ok('readText round-trips');

await fs.writer.move('docs/a.txt', 'docs/b.txt');
assert.deepEqual(types(drain()), ['move:docs/a.txt→docs/b.txt']);
ok('same-dir rename emits move with src and dest');

await fs.writer.mkdir('docs/other');
await fs.writer.move('docs/b.txt', 'docs/other/c.txt');
assert.deepEqual(types(drain()), ['create:docs/other', 'move:docs/b.txt→docs/other/c.txt']);
ok('cross-dir move emits move with full paths');

await fs.writer.remove('docs/other/c.txt');
assert.deepEqual(types(drain()), ['delete:docs/other/c.txt']);
ok('delete emits delete');

assert.equal(await fs.writer.remove('docs/other/c.txt'), false);
assert.deepEqual(drain(), []);
ok('delete of a missing path is a no-op without an event');

// ---- 2. guards -------------------------------------------------------------

await assert.rejects(() => fs.writer.write('/abs.txt', 'x'), /absolute/);
await assert.rejects(() => fs.reader.list('../etc'), /bad path segment/);
await assert.rejects(() => fs.writer.remove(''), /refusing to remove the root/);
await assert.rejects(() => fs.writer.write('', 'x'), /cannot write the root/);
assert.deepEqual(drain(), []);
ok('path guards refuse absolute paths, .. and root operations');

// ---- 3. quiet writes and the maildir atomic commit -------------------------

await fs.writer.write('docs/scratch', 'x', {quiet: true});
assert.deepEqual(drain(), []);
ok('quiet writes emit nothing');

// ---- 4. MaildirStore through the gateway -----------------------------------

const store = new MaildirStore(fs, 'acc');
await store.open();
const boot = drain();
assert.deepEqual(types(boot), ['create:acc']);
ok('store.open() creates the account dir (one event)');

const raw = new TextEncoder().encode('From: a@b.c\r\n\r\nhello\r\n');
await store.writeMessage('INBOX', 5, ['\\Seen'], raw);
const wrote = drain();
const move = wrote.at(-1);
assert.equal(wrote.at(-5).operation, 'create');
assert.equal(wrote.at(-5).src, 'acc/INBOX');
assert.deepEqual(types(wrote.slice(-4, -1)), [
  'create:acc/INBOX/tmp',
  'create:acc/INBOX/new',
  'create:acc/INBOX/cur'
]);
assert.equal(move.operation, 'move');
assert.match(move.src, /^acc\/INBOX\/tmp\//);
assert.match(move.dest, /^acc\/INBOX\/cur\//);
ok('writeMessage: dirs created, then ONE move tmp→cur (tmp stays quiet)');

const folders = await store.listFolders();
assert.deepEqual(folders, ['INBOX']);
ok('listFolders finds the Maildir');

const local = await store.listLocal('INBOX');
assert.equal(local.entries.size, 1);
const entry = [...local.entries.values()][0];
assert.equal(entry.uid, 5);
assert.ok(entry.path.startsWith('acc/INBOX/cur/'));
assert.equal(entry.file, undefined);
ok('listLocal entries carry root-relative paths (no handles)');

assert.deepEqual([...(await store.readFile(entry))], [...raw]);
assert.equal(await store.fileSize(entry), raw.length);
ok('readFile/fileSize serve bytes via the entry path');

// flag rename: S already set, add \Flagged — a cur/-internal move event
await store.renameMessage('INBOX', entry, {flags: ['\\Seen', '\\Flagged']});
const renamed = types(drain());
assert.equal(renamed.length, 1);
assert.match(renamed[0], /^move:acc\/INBOX\/cur\/.*→acc\/INBOX\/cur\/.*I=2,FS$/);
ok('renameMessage emits one move with the flag letters in the dest');

// move between folders, keepFmd5 (the pending-move marker)
await store.writeMessage('Work', 9, [], raw);
drain();   // folder creations + move — already covered above
const work = [...(await store.listLocal('Work')).entries.values()][0];
await store.moveMessage('Work', work, 'INBOX', 9, {keepFmd5: true});
const moved = drain().at(-1);
assert.equal(moved.operation, 'move');
assert.match(moved.dest, /^acc\/INBOX\/(new|cur)\/.*FMD5=[0-9a-f]{32}/);
const kept = [...(await store.listLocal('INBOX')).interlopers.values()][0];
assert.ok(kept, 'keepFmd5 file lands as an interloper in INBOX');
ok('moveMessage(keepFmd5) is one move event; file reads as interloper');

// remove + removeFolder + reset
assert.equal(await store.removeMessage(kept), true);
assert.deepEqual(drain().at(-1).operation, 'delete');
const gone = await store.removeFolder('Work');
assert.equal(gone.removed, true);
assert.ok(!await fs.reader.exists('acc/Work'));
const last = drain();
assert.equal(last.at(-1).operation, 'delete');
assert.match(last.at(-1).src, /^acc\/Work$/);
ok('removeFolder deletes the tree; one delete event for its root');

const cleaned = await store.reset();
assert.ok(cleaned >= 1);
assert.equal(await fs.reader.exists('acc'), false);
assert.equal(drain().at(-1).operation, 'delete');
ok('reset removes the whole account dir');

// ---- 4b. missing PARENT dirs read as "not exists", never a crash ------------
// (regression: the initial-sync survey crashed its whole run — fsStat
// resolved the parent OUTSIDE its catch, so a missing <slug>/<dir> threw
// NotFoundError instead of answering {exists: false} / null. The survey's
// listLocal() → null IS the designed "local dir missing" signal.)

assert.equal(await fs.reader.exists('new-account/INBOX/tmp'), false);
assert.deepEqual(await fs.reader.stat('new-account/INBOX/new'),
  {exists: false, kind: null, size: 0, lastModified: 0});
ok('exists/stat answer "not exists" when a parent dir is missing');

let listed = null;
try {
  await fs.reader.list('new-account/INBOX/cur');
}
catch (e) {
  listed = e;
}
assert.equal(listed?.name, 'NotFoundError');   // listLocal's catch keys on the NAME
assert.match(listed?.message ?? '', /'new-account\/INBOX\/cur'/);
ok('list of a missing dir still throws, but tagged with its path (name kept)');

const fresh = new MaildirStore(fs, 'new-account');
await fresh.open();   // only the account dir exists — no folders yet
drain();
assert.equal(await fresh.listLocal('INBOX'), null);
assert.equal(await fresh.readUidValidity('INBOX'), null);
ok('store survey helpers survive a virgin account (listLocal/readUidValidity → null)');

let moveErr = null;
try {
  await fs.writer.move('new-account/nope/a', 'new-account/nope/b');
}
catch (e) {
  moveErr = e;
}
assert.match(moveErr?.message ?? '',
  /^fs move 'new-account\/nope\/a' → 'new-account\/nope\/b'/);
assert.equal(moveErr?.name, 'NotFoundError');
ok('move failures carry the src → dest path, name preserved');

await fs.writer.write('tag-blocker', 'x');   // a FILE where a dir is wanted
drain();
let shape = null;
try {
  await fs.writer.mkdir('tag-blocker/sub');
}
catch (e) {
  shape = e;
}
assert.equal(shape?.name, 'TypeMismatchError');
assert.match(shape?.message ?? '', /'tag-blocker\/sub'/);
ok('a file blocking a dir chain surfaces as TypeMismatchError with its path');

await fs.writer.remove('tag-blocker', {quiet: true});
drain();

// ---- 5. a failing gate refuses every operation ------------------------------

const bare = await prepare('nogate', {silent: true, fresh: true});
assert.equal(bare.gate.ok, false);
await assert.rejects(() => bare.reader.list(''), /no granted storage root/);
await assert.rejects(() => bare.writer.write('x', 'y'), /no granted storage root/);
ok('a failed gate returns a verdict facade whose calls reject');

// ---- 6. classifyEvent: fs-event → current-account view routing --------------
//
// The client's routing table (data/client/fs-events.mjs): other accounts,
// metadata, scratch and triple mkdirs never call a view; dir-view rides
// folder-set changes only; the open dir delta-deltas the mails view; a
// renamed-away/deleted open message adds the mail view.

const {classifyEvent} = await import('/data/client/fs-events.mjs');
const CTX = {account: 'acc', dir: 'INBOX'};
const MD5 = '0f9263536b9fc61ada745644735bfd8f';
const name = (uid, extra) =>
  `1790660635.M822P9ae4Q1.sync,U=${uid},FMD5=${MD5}${extra ?? ''}`;
const ev = (operation, src, dest) =>
  ({type: 'fs-event', origin: 'offscreen', operation, src, dest});

const c = (msg, ctx = CTX) => classifyEvent(msg, ctx);

assert.deepEqual(c(ev('create', 'other/INBOX/cur/x')),
  {match: 'other', slug: 'other', dirs: [], calls: [], actions: [], note: 'other account'});
ok('other-account events match nothing');

assert.deepEqual(c(ev('change', 'acc/.sync-state.json')).calls, []);
assert.equal(c(ev('change', 'acc/.sync-state.json')).note, 'meta');
assert.equal(c(ev('change', 'acc/INBOX/cur/.hidden')).note, 'meta');
ok('metadata files never call a view');

assert.deepEqual(c(ev('move', 'acc/INBOX/tmp/x.tmp-1-1', `acc/INBOX/cur/${name(5, ',I=2,S')}`)).calls,
  ['mails-view(delta INBOX)', 'dir-view(counts INBOX)']);
ok('atomic commit: tmp src ignored; dest deltas the open dir and its counters');

assert.deepEqual(c(ev('create', 'acc/Work')).calls, ['dir-view']);
assert.deepEqual(c(ev('delete', 'acc/Work')).calls, ['dir-view']);
assert.deepEqual(c(ev('delete', 'acc')).calls, ['accounts-view', 'dir-view']);
ok('folder set changes call dir-view; the account dir also re-reads the picker');

const rootOther = c(ev('create', 'newacct'));
assert.deepEqual(rootOther.calls, ['accounts-view']);
assert.deepEqual(rootOther.actions, [{component: 'accounts-view'}]);
assert.equal(rootOther.match, 'other');
assert.equal(rootOther.note, 'other account');
assert.deepEqual(c(ev('delete', 'newacct')).calls, ['accounts-view']);
assert.deepEqual(c(ev('create', 'brandnew'), {account: null, dir: null}).calls,
  ['accounts-view']);
assert.deepEqual(c(ev('create', '.picker-probe')).calls, []);
ok('root-level account dirs reach the picker even for other/unselected ' +
  'matches; hidden root entries stay meta');

assert.equal(c(ev('create', 'acc/Work/tmp')).note, 'maildir triple');
ok('triple mkdirs call nothing');

assert.deepEqual(c(ev('create', `acc/INBOX/cur/${name(7, ',I=2,S')}`)).calls,
  ['mails-view(delta INBOX)', 'dir-view(counts INBOX)']);
assert.deepEqual(c(ev('change', `acc/INBOX/new/${name(7)}`)).calls,
  ['mails-view(delta INBOX)']);
assert.deepEqual(c(ev('create', `acc/Work/cur/${name(7)}`)).calls,
  ['dir-view(counts Work)']);
assert.equal(c(ev('change', `acc/Work/cur/${name(7)}`)).note, 'other dir (Work)');
ok('open-dir ops delta + count; other dirs count only; change never counts');

const flagRename = c(ev('move', `acc/INBOX/cur/${name(5, ',I=2,S')}`, `acc/INBOX/cur/${name(5, ',I=2,FS')}`));
assert.deepEqual(flagRename.calls,
  ['mails-view(delta INBOX)', 'dir-view(counts INBOX)', 'mail-view(uid 5)']);
ok('flag rename: delta + counters (\Seen moved) + mail view (uid from src)');

const purge = c(ev('delete', `acc/INBOX/cur/${name(5, ',I=2,S')}`));
assert.deepEqual(purge.calls,
  ['mails-view(delta INBOX)', 'dir-view(counts INBOX)', 'mail-view(uid 5)']);
ok('delete in the open dir: delta + counters + mail view');

const crossMove = c(ev('move', `acc/INBOX/cur/${name(9)}`, `acc/Work/cur/${name(9)}`));
assert.deepEqual(crossMove.dirs, ['INBOX', 'Work']);
assert.deepEqual(crossMove.calls,
  ['mails-view(delta INBOX)', 'dir-view(counts INBOX, Work)', 'mail-view(uid 9)']);
ok('cross-dir move out of the open dir: both folders counted, message left');

const intoOpen = c(ev('move', `acc/Work/cur/${name(9)}`, `acc/INBOX/cur/${name(9)}`));
assert.deepEqual(intoOpen.calls,
  ['mails-view(delta INBOX)', 'dir-view(counts Work, INBOX)']);
ok('move INTO the open dir deltas without a mail view (src dir counted first)');

// sub-folder spelling: the flat Maildir dir segment maps back to the server
// name with the account's OWN delimiter — a '.'-hierarchy account's
// "Parent.Sub" used to classify as the '/'-spelled "Parent/Sub", missing
// the open dir and leaving its rows stale until a page refresh
const dotMove = c(ev('move', `acc/Parent.Sub/cur/${name(9)}`, `acc/INBOX/cur/${name(9)}`),
  {account: 'acc', dir: 'Parent.Sub', delimiter: '.'});
assert.deepEqual(dotMove.calls,
  ['mails-view(delta Parent.Sub)', 'dir-view(counts Parent.Sub, INBOX)', 'mail-view(uid 9)']);
ok('dot-delimiter subfolder move OUT of the open dir deltas + mail view');

const dotInto = c(ev('move', `acc/INBOX/cur/${name(9)}`, `acc/Parent.Sub/cur/${name(9)}`),
  {account: 'acc', dir: 'Parent.Sub', delimiter: '.'});
assert.deepEqual(dotInto.calls,
  ['mails-view(delta Parent.Sub)', 'dir-view(counts INBOX, Parent.Sub)']);
ok('move INTO an open dot-delimiter subfolder deltas too');

const backMove = c(ev('move', `acc/Parent.Sub/cur/${name(9)}`, `acc/INBOX/cur/${name(9)}`),
  {account: 'acc', dir: 'Parent\\Sub', delimiter: '\\'});
assert.deepEqual(backMove.calls,
  ['mails-view(delta Parent\\Sub)', 'dir-view(counts Parent\\Sub, INBOX)', 'mail-view(uid 9)']);
ok('backslash-delimiter subfolder spelling roundtrips the same way');

const slashFlat = c(ev('move', `acc/Parent%2eSub/cur/${name(9)}`, `acc/INBOX/cur/${name(9)}`),
  {account: 'acc', dir: 'Parent.Sub', delimiter: '/'});
assert.deepEqual(slashFlat.calls,
  ['mails-view(delta Parent.Sub)', 'dir-view(counts Parent.Sub, INBOX)', 'mail-view(uid 9)']);
ok('a literal dot in a /-hierarchy name (%2e-escaped on disk) still matches');

const wrongStamp = c(ev('move', `acc/Parent.Sub/cur/${name(9)}`, `acc/INBOX/cur/${name(9)}`),
  {account: 'acc', dir: 'Parent.Sub', delimiter: '/'});
assert.ok(!wrongStamp.calls.some(s => s.startsWith('mails-view')));
ok('a mismatched delimiter misses the open dir — the mapping is delimiter-driven');

const noDir = c(ev('create', `acc/INBOX/cur/${name(7)}`), {account: 'acc', dir: null});
assert.deepEqual(noDir.calls, ['dir-view(counts INBOX)']);
assert.equal(c(ev('create', 'acc/INBOX'), {account: null, dir: null}).match, 'unselected');
ok('no open dir still counts; no account selected degrades cleanly');

// ---- 7. machine-readable actions + the same-context echo --------------------

const withActions = c(ev('move', `acc/INBOX/cur/${name(5, ',I=2,S')}`, `acc/Work/cur/${name(5)}`));
assert.deepEqual(withActions.actions, [
  {component: 'mails-view', dir: 'INBOX'},
  {component: 'dir-view', kind: 'counts', dirs: ['INBOX', 'Work']},
  {component: 'mail-view', uid: 5}
]);
ok('actions carry the machine-readable view ops alongside the print strings');

const echoed = [];
const unecho = onFsEvent(msg => echoed.push(msg));
await fs.writer.write('echo-probe.txt', 'x');
assert.deepEqual(echoed, [{type: 'fs-event', origin: 'test', operation: 'create',
  src: 'echo-probe.txt', dest: null}]);
unecho();
await fs.writer.remove('echo-probe.txt', {quiet: true});
assert.equal(echoed.length, 1);
ok('gateway echoes same-context events to onFsEvent (unsubscribe works)');

// ---- 8. local api: listThreadsDelta() is a proposal until commit ------------
//
// The client's reconcile read (data/client/local-api.mjs) must NOT mutate
// its per-folder delta cache while reading: list.mjs sync() discards the
// result of a read whose token was superseded mid-flight, and a cache
// already advanced by the discarded read would make the WINNING read diff
// clean (changed:false) — the row stays on screen until a manual refresh.
// Sequence-pinned here deterministically: read #1 discards its commit (the
// "superseded caller"), read #2 must still see the change.

const {apiForStore} = await import('/data/client/local-api.mjs');

const deltaRoot = new MockDir(null, 'delta-root');
const deltaFs = await prepare('delta-test', {handle: deltaRoot, fresh: true});
const deltaStore = new MaildirStore(deltaFs, 'acc');
await deltaStore.open();
drain();   // store.open()'s account create — the event stream isn't under test here

const mail = new TextEncoder().encode('From: x@y.z\r\n\r\nbody one\r\n');
const mail2 = new TextEncoder().encode('From: p@q.r\r\n\r\nbody two\r\n');
await deltaStore.writeMessage('INBOX', 11, ['\\Seen'], mail);
await deltaStore.writeMessage('INBOX', 12, ['\\Seen'], mail2);
drain();

const deltaApi = apiForStore(deltaStore, 'acc');
await deltaApi.openDir('INBOX');
await deltaApi.listThreads();   // seeds the delta cache with uid 11 + 12

// ---- 8a. a superseded read must not eat the diff ----------------------------

await deltaStore.removeMessage([...(await deltaStore.listLocal('INBOX')).entries.values()]
  .find(e => e.uid === 11));

const read1 = await deltaApi.listThreadsDelta();
assert.equal(read1.changed, true);
assert.deepEqual(read1.removed, [11]);
ok('delta sees the deletion (changed:true, removed:[11])');

const read2 = await deltaApi.listThreadsDelta();  // read1's commit is DISCARDED
assert.equal(read2.changed, true, 'the winning read must still diff the deletion');
assert.deepEqual(read2.removed, [11]);
assert.ok(read2.commit, 'a changed delta carries its commit');
ok('superseded read leaves the cache honest — the next read re-diffs the deletion');

// a peek at the untouched disk: only uid 12 remains (the deletion ran for real)
const remaining = [...(await deltaStore.listLocal('INBOX')).entries.values()]
  .map(e => e.uid);
assert.deepEqual(remaining.sort(), [12]);
ok('sanity: disk carries uid 12 only — the read/cache split is what is under test');

read2.commit();   // the winning read installs its rows

const read3 = await deltaApi.listThreadsDelta();
assert.equal(read3.changed, false);
assert.equal(read3.commit, null);
assert.deepEqual(read3.threads, null);
ok('after commit the delta is a clean no-op (changed:false, commit null)');

// ---- 8b. flag changes hold off the cache the same way -----------------------

const entry12 = [...(await deltaStore.listLocal('INBOX')).entries.values()]
  .find(e => e.uid === 12);
await deltaStore.renameMessage('INBOX', entry12, {flags: []});   // strip \Seen

const flagRead = await deltaApi.listThreadsDelta();
assert.equal(flagRead.changed, true);
assert.deepEqual(flagRead.flagged, [12]);
assert.deepEqual(flagRead.added, []);
assert.deepEqual(flagRead.removed, []);
// the cache row's flags must be UNTOUCHED until commit — a discarded read
// must not have already flipped them in place
flagRead.commit();
const afterCommit = await deltaApi.listThreadsDelta();
assert.equal(afterCommit.changed, false);
ok('flag reconcile also lands on commit only (no in-place cache flip)');

// ---- 8c. a \Deleted interloper leaves every view ------------------------------
//
// The reported bug: deleting a routed/moved message (the client's Trash or
// purge on a pending-move marker file — a foreign-FMD5 interloper) never
// removed the row, because folderRows()/listThreadsDelta() served
// interlopers UNCONDITIONALLY ("they never trip the \Deleted gate").
// During a sync every reconcile burst re-served the deleted mail — "the
// email returns back before the sync is over". \Deleted must leave every
// view for interlopers exactly like it does for regular rows (the badge
// already counts them as deleted).

{
  const {md5hex} = await import('/data/sync/maildir.mjs');
  const viewRoot = new MockDir(null, 'view-root');
  const viewFs = await prepare('view-test', {handle: viewRoot, fresh: true});
  const viewStore = new MaildirStore(viewFs, 'acc2');
  await viewStore.open();
  const mail = new TextEncoder().encode('From: v@x.y\r\n\r\nview me\r\n');
  await viewStore.writeMessage('Work', 21, ['\\Seen'], mail);
  // the pending-move marker: a foreign FMD5 (INBOX's) in Work — the shape a
  // routed pull or a local Trash move lands
  await viewStore.writeMessage('Work', 22, [], mail, {fmd5: md5hex('INBOX')});
  drain();

  const viewApi = apiForStore(viewStore, 'acc2');
  await viewApi.openDir('Work');
  const uidsOf = threads => threads.flatMap(t => t.uids).sort((a, b) => a - b);
  const before = await viewApi.listThreads();
  assert.deepEqual(uidsOf(before), [21, 22],
    'sanity: the regular row and the marker are both visible before');

  // the delete: the T letter renames the marker in place, FMD5 preserved —
  // it STAYS an interloper, exactly the shape that used to linger
  const marker = [...(await viewStore.listLocal('Work')).interlopers]
    .find(e => e.uid === 22);
  await viewStore.renameMessage('Work', marker, {flags: ['\\Deleted']});
  drain();

  const deltaRead = await viewApi.listThreadsDelta();
  assert.equal(deltaRead.changed, true, 'the delete must reach the reconcile');
  assert.deepEqual(deltaRead.removed, [22],
    'the delta drops the deleted marker — the row never returns with the ' +
    'sync\'s reconcile bursts: ' + JSON.stringify(deltaRead.removed));
  deltaRead.commit();

  const after = await viewApi.listThreads();
  assert.deepEqual(uidsOf(after), [21],
    'the full read keeps the deleted marker out too');
  assert.equal(await viewApi.readFlags(22), null,
    'the preview side reconciles the deleted marker away');
  ok('\\Deleted interlopers leave every view (deleted routed mail stays deleted)');
}

// ---- 8c. a pending-move marker and a canonical file with the SAME numeric
// uid coexist — the listing dedups per uid space (source FMD5), never per
// bare number. A marker for INBOX/5 living in Work while Work holds its own
// uid 5 used to exile one of the two as `duplicate-uid`: the loser dropped
// out of the listing entirely, so the sync either lost the pending move
// (marker purged as a local-born duplicate while the source read as a
// local deletion) or shadowed the canonical copy with the marker.

{
  const {md5hex} = await import('/data/sync/maildir.mjs');
  const collRoot = new MockDir(null, 'coll-root');
  const collFs = await prepare('coll-test', {handle: collRoot, fresh: true});
  const collStore = new MaildirStore(collFs, 'acc3');
  await collStore.open();
  const canonical = new TextEncoder().encode('From: a@x.y\r\n\r\nlives here\r\n');
  const moved = new TextEncoder().encode('From: b@x.y\r\n\r\non its way\r\n');
  await collStore.writeMessage('Work', 5, ['\\Flagged'], canonical);
  // the pending-move marker: INBOX's FMD5 and INBOX's uid 5 — the same
  // number in a different folder's uid space
  await collStore.writeMessage('Work', 5, [], moved, {fmd5: md5hex('INBOX')});

  const coll = await collStore.listLocal('Work');
  assert.equal(coll.entries.size, 1,
    'the canonical Work/5 stays a tracked entry');
  assert.equal(coll.interlopers.length, 1,
    'the INBOX/5 marker stays a tracked interloper beside it');
  assert.equal(coll.excluded.length, 0,
    'nothing is exiled as duplicate-uid: the uid spaces never collide');
  const canonicalEntry = [...coll.entries.values()][0];
  assert.equal(canonicalEntry.uid, 5);
  assert.deepEqual(canonicalEntry.flags, ['\\Flagged']);
  const markerEntry = coll.interlopers[0];
  assert.equal(markerEntry.uid, 5);
  assert.equal(markerEntry.fmd5, md5hex('INBOX'));
  ok('pending-move marker and canonical mail share a numeric uid untouched (per-space dedup)');
}

// ---- 9. the header-index sidecar follows the messages it caches -------------
//
// store.wipe() (the UIDVALIDITY resync) must remove <folder>/.headers.json:
// the folder is about to be re-pulled under possibly re-used uids, and the
// resync clears .uidvalidity first, so a surviving cache could serve the
// new files the old headers while the marker is absent. .uidvalidity itself
// survives the wipe (the caller decides).

// the listThreads runs above already wrote the sidecar through the real
// gateway; assert it exists, then wipe and check it went with the mail
const sidecar = 'acc/INBOX/.headers.json';
assert.ok(await deltaFs.reader.exists(sidecar), 'sanity: listThreads wrote the sidecar');
// a resync in flight: the marker goes down before the wipe and must survive
// it (the next survey reads it as `resync` until the resync's own commit)
await deltaStore.markResyncStart('INBOX');
assert.ok(await deltaFs.reader.exists('acc/INBOX/.resyncing'),
  'sanity: markResyncStart wrote the marker');
const wipedFiles = await deltaStore.wipe('INBOX');
assert.equal(wipedFiles, 1, 'the message file went');
assert.equal(await deltaFs.reader.exists(sidecar), false, 'the sidecar went with it');
assert.ok(await deltaFs.reader.exists('acc/INBOX/.resyncing'),
  'the resync marker survives the wipe — the interrupted-run guard holds');
assert.ok(await deltaStore.readResyncMarker('INBOX'),
  'readResyncMarker sees the surviving marker (any content counts)');
await deltaStore.clearResyncMarker('INBOX');
assert.equal(await deltaStore.readResyncMarker('INBOX'), null,
  'clearResyncMarker spends the marker');
// (this fixture never wrote a .uidvalidity — only the sync engine's pull
// path does; the wipe leaves it alone either way, maildir.wipeFolder only
// sweeps tmp/new/cur plus the sidecar)

// ---- 10. the resync wipe fails closed on a failed remove --------------------
//
// wipeFolder() used to catch every remove failure and return as if the
// folder were clean: the engine's resync op then committed a snapshot over
// the stale files (they re-classify as local-born mail next run) and a
// surviving .headers.json could serve re-used uids the old headers. A
// remove() that THROWS must fail the wipe; a `false` (gone already — the
// gateway's NotFound no-op) and a missing tmp/new/cur stay successes.

{
  const {wipeFolder} = await import('/data/sync/maildir.mjs');
  const dir = {dir: 'acc/X', tmp: 'acc/X/tmp', new: 'acc/X/new', cur: 'acc/X/cur'};

  // 10a. a throwing message-file remove fails the whole wipe
  const stuckFs = {
    reader: {list: async p => p === 'acc/X/new'
      ? [{name: 'gone.eml', kind: 'file'}, {name: 'stuck.eml', kind: 'file'}]
      : []},
    writer: {remove: async p => {
      if (String(p).includes('stuck')) {
        throw new Error('mock-fs: wedged');
      }
      return true;
    }}
  };
  let wipeErr = null;
  try {
    await wipeFolder(stuckFs, dir);
  }
  catch (e) {
    wipeErr = e;
  }
  assert.match(wipeErr?.message ?? '', /wipe acc\/X/,
    'the error names the wiped dir');
  assert.match(wipeErr?.message ?? '', /stuck\.eml/,
    'the error names the file that could not be removed');
  ok('wipeFolder fails on a throwing message-file remove');

  // 10b. a throwing sidecar remove fails the wipe too (it must go with the mail)
  const sidecarFs = {
    reader: {list: async () => []},
    writer: {remove: async p => {
      if (String(p).endsWith('.headers.json')) {
        throw new Error('mock-fs: wedged sidecar');
      }
      return true;
    }}
  };
  wipeErr = null;
  try {
    await wipeFolder(sidecarFs, dir);
  }
  catch (e) {
    wipeErr = e;
  }
  assert.match(wipeErr?.message ?? '', /\.headers\.json/,
    'the error names the stuck sidecar');
  ok('wipeFolder fails on a throwing .headers.json remove');

  // 10c. "gone already" (false) and missing subdirs are successes, not failures
  const partialFs = {
    reader: {list: async p => {
      if (p === 'acc/X/cur') {
        throw Object.assign(new Error('no such dir'), {name: 'NotFoundError'});
      }
      return p === 'acc/X/new' ? [{name: 'stale.eml', kind: 'file'}] : [];
    }},
    writer: {remove: async p => String(p).includes('stale')   // the race winner
      ? false
      : true}
  };
  assert.equal(await wipeFolder(partialFs, dir), 0,
    'a false remove (gone already) wipes clean without failing');
  ok('wipeFolder treats "gone already" removes and missing subdirs as success');

  // 10d. removeFolder on the real gateway: the wipe failure stays contained —
  // the dir removal is the arbiter, and `removed:false` is only reported when
  // the DIR itself survived every attempt
  const realRemove = deltaFs.writer.remove.bind(deltaFs.writer);
  let wedged = false;
  deltaFs.writer.remove = (path, opts) => {
    if (wedged && String(path).startsWith('acc/INBOX')) {
      return Promise.reject(new Error('mock-fs: wedged FS'));
    }
    return realRemove(path, opts);
  };
  await deltaStore.writeMessage('INBOX', 21, [], mail);
  drain();
  wedged = true;
  const wedgedDrop = await deltaStore.removeFolder('INBOX');
  assert.equal(wedgedDrop.removed, false,
    'the dir survived: removeFolder reports removed:false');
  wedged = false;
  const retryDrop = await deltaStore.removeFolder('INBOX');
  assert.equal(retryDrop.removed, true, 'the retry takes the dir');
  assert.ok(retryDrop.files >= 1, 'the retry wiped its message file(s)');
  // 10e. a dir that is not there is a SUCCESSFUL no-op (removed:true — the
  // drop's goal is met; the engine must not fail a vanished dir)
  const ghostDrop = await deltaStore.removeFolder('Never.Existed');
  assert.deepEqual(ghostDrop, {removed: true, files: 0},
    'the missing-dir no-op reads as an idempotent success');
  drain();
  deltaFs.writer.remove = realRemove;
  ok('removeFolder: wipe failures stay contained; missing dirs succeed');
}

console.log(`fs-gateway.test: all ${n} checks pass`);

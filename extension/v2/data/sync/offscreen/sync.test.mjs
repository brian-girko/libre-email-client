#!/usr/bin/env node
// Regression tests for the sync engine's foreign-FMD5 (interloper) handling,
// plus the moveServer marker-removal hardening — and the pull-time filter
// routing (route-finder writes INTO the destination Maildir).
// Run: node data/sync/offscreen/sync.test.mjs
//
// The bugs these pin down:
// 1. a keepFmd5 pending-move file whose claimed source uid is gone from the
//    source folder's server AND snapshot (an earlier run already replayed
//    the move on the server but its marker-file removal failed) was never
//    claimed by any classifier path — it warned
//    `foreign file from "INBOX", left unmatched` on EVERY run, and the
//    post-run pending-move report re-marked the holding dirs dirty forever,
//    so the scheduler re-armed resyncs in an infinite loop. The plan() final
//    sweep now resolves such files by msgid and purges the stale copy.
// 2. a message whose snapshot msgid is null (a size-adopted row that never
//    learned its identity) was invisible to that msgid matcher, so markers
//    pointing at it stayed unmatched too. Server rows without a snapshot
//    identity now fall back to their canonical local file's msgid, and the
//    commit stops writing null identities.
// 3. a marker whose message is served NOWHERE (source uid gone from server
//    and snapshot, message nowhere on the server) is the only copy: it was
//    left on disk with the warning, which re-marked the dir dirty forever.
//    It is now uploaded to the folder it sits in (append) so the move
//    completes and the marker becomes resolvable.
// 4. a pending-move marker and a canonical file can share a numeric uid
//    (different uid spaces): the listing dedups per FMD5 namespace, the
//    classifier plans the marker's move and never touches the canonical
//    copy (scenario M1);
// 5. flag edits on a pending marker are STOREd to the source uid BEFORE
//    the MOVE, so the fresh destination uid inherits them and the pairing
//    rename cannot erase the local delta (scenario M2);
// 6. the lost-move heal verifies by IDENTITY only — the survey's ENVELOPE
//    msgid when the raw is unavailable (M3), the ordinary pull when the
//    move is unprovable (M4) — byte-size equality never authorizes the
//    destructive replay; and a fallback append that cannot be proven
//    either way DEFERS instead of re-appending a duplicate (M5).
//
// Pull-time routing (the `route` finder): a pulled INBOX message whose
// first matching filter is a MOVE is written STRAIGHT into the destination
// dir with the SOURCE folder's FMD5 (the pending-move marker the next run
// replays as a server MOVE) — the same end state the old
// write-into-INBOX-then-rename pass reached, minus the rename. Stop
// windows, self-targeted moves and no-matches keep landing in INBOX with
// their own FMD5, marked routed so the post-sync pass never re-filters
// them; a throwing finder leaves the message unrouted (INBOX, own FMD5).

import {register} from 'node:module';
register('./root-loader.mjs', import.meta.url);

const {md5hex, makeFilename} = await import('../maildir.mjs');
const {msgidOf} = await import('../snapshot.mjs');
const {createSync, describeOp, describeOpGroup} = await import('./sync.mjs');
// the pull-time routing tests drive the real filter walk (route.mjs — the
// postal-mime specifier resolves through the loader registered above)
const {routeMessage} = await import('../filters/route.mjs');

import assert from 'node:assert/strict';

const enc = new TextEncoder();
const rawOf = msgid => enc.encode(
  `From: a@b.c\r\nSubject: t\r\nMessage-Id: <${msgid}>\r\n\r\nbody\r\n`);
const idOf = async msgid => await msgidOf(rawOf(msgid));

// ---- mock mail (IMAP facade) + store (MaildirStore) ------------------------

function mockMail(server, {failMove = false, moveError = 'mock-fs: move failed', noFlagsFetch = false} = {}) {
  return {
    fetches: 0,      // raw downloads (readMail/readMails)
    windows: 0,      // listMails calls — the envelope sweeps' cost unit
    flagsCalls: 0,   // listFlags calls — the flag-only sweeps' cost unit
    current: null,
    // every deleteMail call — {folder, uids}: the no-MOVE fallback's
    // source delete rides the same call the deleteServer op uses
    deletes: [],
    // every markMail call — {folder, uid, add, remove}
    marks: [],
    // every uploadMail call — {folder, bytes}: the duplicate-append guard
    // pins exactly what was APPENDed, when
    uploads: [],
    // every moveMail call — {folder, uids, mailbox}: the real-MOVE guard
    // pins when a MOVE/COPY was actually sent
    moves: [],
    async folders() {
      return [...server.keys()].map(name => ({name, delimiter: '.', attrs: []}));
    },
    async readDir(name) {
      this.current = name;
      return server.get(name).status;
    },
    async listMails(opts = {}) {
      this.windows++;
      const {fromUid, toUid, uids} = opts ?? {};
      const wanted = uid => Array.isArray(uids)
        ? uids.map(Number).includes(uid)
        : uid >= fromUid && uid <= toUid;
      const rows = [];
      for (const [uid, row] of server.get(this.current).rows) {
        if (wanted(uid)) {
          rows.push({uid, ...row});
        }
      }
      return rows.sort((a, b) => a.uid - b.uid);
    },
    // flag-only sweep (the incremental survey's Tier 2): uid + flags, no
    // ENVELOPE, no size. `noFlagsFetch` simulates an older core build
    // without the fetch_flags export (the facade's null → full sweep).
    async listFlags({fromUid, toUid}) {
      if (noFlagsFetch) {
        return null;
      }
      this.flagsCalls++;
      const rows = [];
      for (const [uid, row] of server.get(this.current).rows) {
        if (uid >= fromUid && uid <= toUid) {
          rows.push({uid, flags: row.flags});
        }
      }
      return rows.sort((a, b) => a.uid - b.uid);
    },
    async readMails(uids) {
      this.fetches++;
      const dir = server.get(this.current);
      return uids.map(uid => ({uid, raw: dir.raws.get(uid)}));
    },
    async readMail(uid) {
      this.fetches++;
      const dir = server.get(this.current);
      return {uid, folder: this.current, size: dir.raws.get(uid).length, raw: dir.raws.get(uid)};
    },
    async moveMail(uid, mailbox) {
      this.moves.push({folder: this.current, uids: (Array.isArray(uid) ? uid : [uid]).map(Number), mailbox});
      if (failMove) {
        throw new Error(moveError);
      }
      const dir = server.get(this.current);
      const raw = dir.raws.get(uid);
      const row = dir.rows.get(uid);
      dir.rows.delete(uid);
      dir.raws.delete(uid);
      const dst = server.get(mailbox);
      // MOVE assigns a FRESH uid in the destination: the next value in the
      // dest folder's uid space — the post-apply survey sees the arrival
      const newUid = dst.status.uidnext;
      dst.status.uidnext += 1;
      dst.raws.set(newUid, raw);
      dst.rows.set(newUid, {
        flags: row.flags, subject: row.subject ?? null,
        from: null, date: null, size: raw.length
      });
      dir.status.exists = dir.rows.size;
      dst.status.exists = dst.rows.size;
      this.bumpModseq(dir);
      this.bumpModseq(dst);
      return newUid;
    },
    /**
     * APPEND: the local-born upload path (`append` op). The server assigns
     * the next uid — mocked via status.uidnext so the post-apply survey
     * sees the arrival (uid beyond the pre-surveyed space) — and stores
     * the raw for the post-pull FETCH.
     */
    async uploadMail(mailbox, raw, flags = []) {
      this.uploads.push({folder: mailbox, bytes: raw.byteLength});
      const dst = server.get(mailbox);
      const uid = dst.status.uidnext;
      dst.status.uidnext += 1;
      dst.raws.set(uid, raw);
      dst.rows.set(uid, {flags: flags ?? [], subject: null, from: null, date: null, size: raw.length});
      dst.status.exists = dst.rows.size;
      this.bumpModseq(dst);
      return true;
    },
    /** UID STORE flags: the mock folds add/remove into the row's flags */
    async markMail(uid, add = [], remove = []) {
      const dir = server.get(this.current);
      const row = dir.rows.get(Number(uid));
      if (!row) {
        throw new Error('mock-fs: no such message');
      }
      const set = new Set(row.flags);
      for (const f of remove ?? []) {
        set.delete(f);
      }
      for (const f of add ?? []) {
        set.add(f);
      }
      row.flags = [...set];
      this.marks.push({folder: this.current, uid: Number(uid), add, remove});
      // CONDSTORE: any server-side mutation bumps the folder's modseq
      this.bumpModseq(dir);
      return true;
    },
    /** marks \\Deleted and purges: the mock just drops the rows */
    async deleteMail(uids) {
      const list = Array.isArray(uids) ? uids : [uids];
      const dir = server.get(this.current);
      for (const uid of list) {
        dir.rows.delete(Number(uid));
        dir.raws.delete(Number(uid));
      }
      dir.status.exists = dir.rows.size;
      this.deletes.push({folder: this.current, uids: list.map(Number)});
      this.bumpModseq(dir);
      return true;
    },
    /** CONDSTORE: one decimal bump per mutating call (null-safe: folders
     *  without a modseq get one — nothing reads it unless a snapshot does) */
    bumpModseq(dir) {
      dir.status.highestModSeq =
        String(Number(dir.status.highestModSeq ?? 0) + 1);
    }
  };
}

function mockStore(snapshot, listings, delimiter = '/', failRenames = false, prefs = {}, pendingPulls = [], tombstones = [], pendingAppends = []) {
  const saved = [];
  // the pending-pull journal (.pending-pulls.json): in-memory, seeded per
  // scenario; addPendingPulls merges (a re-pull replaces), clearPendingPulls
  // keeps what the engine's predicate rejects — mirroring MaildirStore
  const journal = structuredClone(pendingPulls);
  return {
    delimiter,
    saved,
    prefs,
    // the live journal view + every addPendingPulls/clearPendingPulls call,
    // for the lifecycle assertions (what was journaled when, what survived
    // a failed commit)
    journal,
    journalAdds: [],
    journalClears: [],
    async loadPendingPulls() {
      return structuredClone(journal);
    },
    async addPendingPulls(entries) {
      for (const raw of entries ?? []) {
        const folder = typeof raw?.folder === 'string' && raw.folder ? raw.folder : null;
        const uid = Number(raw?.uid);
        if (!folder || !Number.isInteger(uid) || uid <= 0) {
          continue;
        }
        this.journalAdds.push({folder, uid, uidvalidity: raw.uidvalidity ?? null,
          msgid: raw.msgid ?? null});
        const entry = {folder, uid, uidvalidity: raw.uidvalidity ?? null, at: raw.at ?? null,
          ...(typeof raw.msgid === 'string' && raw.msgid ? {msgid: raw.msgid} : {})};
        const i = journal.findIndex(e => e.folder === folder && Number(e.uid) === uid);
        if (i >= 0) {
          journal[i] = entry;
        }
        else {
          journal.push(entry);
        }
      }
      return (entries ?? []).length;
    },
    async clearPendingPulls(removeFn = null) {
      const kept = removeFn ? journal.filter(e => !removeFn(e)) : [];
      const removed = journal.length - kept.length;
      this.journalClears.push(removed);
      journal.length = 0;
      journal.push(...kept);
      return removed;
    },
    // the pending-append journal (.pending-appends.json): seeded per
    // scenario (see the appendJournal declaration near `tomb` below);
    // addPendingAppends merges (a re-append replaces), clearPendingAppends
    // keeps what the engine's predicate rejects — mirroring MaildirStore so
    // the append-intent scenarios can pin what was journaled when, what
    // survived a failed commit
    appendAdds: [],
    appendClears: [],
    async loadPendingAppends() {
      return structuredClone(this.appendJournal);
    },
    async addPendingAppends(entries) {
      for (const raw of entries ?? []) {
        const folder = typeof raw?.folder === 'string' && raw.folder ? raw.folder : null;
        const msgid = typeof raw?.msgid === 'string' && raw.msgid ? raw.msgid : null;
        if (!folder || !msgid) {
          continue;
        }
        this.appendAdds.push({folder, msgid, uidvalidity: raw.uidvalidity ?? null});
        const entry = {folder, msgid, uidvalidity: raw.uidvalidity ?? null,
          at: raw.at ?? null};
        const i = this.appendJournal.findIndex(e => e.folder === folder && e.msgid === msgid);
        if (i >= 0) {
          this.appendJournal[i] = entry;
        }
        else {
          this.appendJournal.push(entry);
        }
      }
      return (entries ?? []).length;
    },
    async clearPendingAppends(removeFn = null) {
      const kept = removeFn ? this.appendJournal.filter(e => !removeFn(e)) : [];
      const removed = this.appendJournal.length - kept.length;
      this.appendClears.push(removed);
      this.appendJournal.length = 0;
      this.appendJournal.push(...kept);
      return removed;
    },
    // the tombstone list (.tombstones.json): seeded per scenario, merged
    // by addTombstones (a mid-run purge hook) and pruned by the engine's
    // commit-time clearTombstones — mirroring MaildirStore's semantics so
    // the mid-run deletion scenarios can pin what the engine saw, when
    tomb: structuredClone(tombstones),
    appendJournal: structuredClone(pendingAppends),
    async loadTombstones() {
      return structuredClone(this.tomb);
    },
    async addTombstones(entries) {
      for (const raw of entries ?? []) {
        const folder = typeof raw?.folder === 'string' && raw.folder ? raw.folder : null;
        const uid = Number(raw?.uid);
        if (!folder || !Number.isInteger(uid) || uid <= 0) {
          continue;
        }
        const entry = {
          folder, uid, msgid: raw.msgid ?? null, at: raw.at ?? null,
          ...(raw.uidvalidity != null ? {uidvalidity: raw.uidvalidity} : {}),
          ...(typeof raw.approved === 'boolean' ? {approved: raw.approved} : {}),
          ...(raw.foreign === true ? {foreign: true} : {})
        };
        const i = this.tomb.findIndex(e => e.folder === folder && Number(e.uid) === uid);
        if (i < 0) {
          this.tomb.push(entry);
          continue;
        }
        const prev = this.tomb[i];
        const epochChanged = entry.uidvalidity != null && prev.uidvalidity != null &&
          entry.uidvalidity !== prev.uidvalidity;
        const identityChanged = !!entry.msgid && !!prev.msgid && entry.msgid !== prev.msgid;
        if (epochChanged || identityChanged) {
          this.tomb[i] = entry;
          continue;
        }
        if (entry.msgid && !prev.msgid) prev.msgid = entry.msgid;
        if (entry.uidvalidity != null && prev.uidvalidity == null) prev.uidvalidity = entry.uidvalidity;
        if (entry.approved === true || (prev.approved == null && entry.approved != null)) {
          prev.approved = entry.approved;
        }
        if (entry.foreign === true) prev.foreign = true;
        else delete prev.foreign;
        if (entry.at && (!prev.at || entry.at > prev.at)) prev.at = entry.at;
      }
      return (entries ?? []).length;
    },
    async clearTombstones(removeFn = null) {
      const kept = removeFn ? this.tomb.filter(e => !removeFn(e)) : [];
      const removed = this.tomb.length - kept.length;
      this.tomb = kept;
      return removed;
    },
    // every writeMessage call the engine makes — {folder, uid, flags, bytes,
    // fmd5|null}: pull-time routing lands in the DESTINATION dir with the
    // SOURCE folder's md5, unrouted pulls land in their folder unmarked
    written: [],
    // every moveMessage call — {srcFolder, dstFolder, uid, keepFmd5,
    // flags}: the kept-copy rename of a replayed server move is a
    // same-folder call with keepFmd5 false, the fresh uid and the fresh
    // server row's flags
    moves: [],
    removed: [],
    // every renameMessage call — {folder, entry, patch}: the reflag exec's
    // local rename; the entry's flags adopt the patch
    renames: [],
    async renameMessage(folder, entry, patch = {}) {
      if (failRenames) {
        throw new Error('mock-fs: rename failed');
      }
      this.renames.push({folder, entry, patch: {...patch}});
      if (patch.flags) {
        entry.flags = [...patch.flags];
      }
      return entry.fileName;
    },
    async loadState() {
      return structuredClone(snapshot);
    },
    async loadPrefs() {
      return {...prefs};
    },
    async savePrefs(next) {
      Object.assign(prefs, next);
      return true;
    },
    async listFolders() {
      return [...listings.keys()];
    },
    async listLocal(name) {
      return listings.get(name);
    },
    async readFile(entry) {
      if (entry.unreadable) {
        throw new Error('mock-fs: read failed');
      }
      return entry.raw;
    },
    async fileSize(entry) {
      return entry.raw.length;
    },
    async removeMessage(entry) {
      this.removed.push(entry);
      return false;   // the wedged-FS failure mode
    },
    async moveMessage(srcFolder, entry, dstFolder, uid, opts) {
      if (failRenames) {
        throw new Error('mock-fs: rename failed');
      }
      this.moves.push({
        srcFolder,
        dstFolder,
        uid: Number(uid),
        keepFmd5: !!opts?.keepFmd5,
        flags: opts?.flags ?? null
      });
    },
    async writeMessage(folder, uid, flags, raw, opts) {
      this.written.push({
        folder,
        uid: Number(uid),
        flags: flags ?? [],
        bytes: raw?.byteLength ?? null,
        fmd5: opts?.fmd5 ?? null
      });
      return {fileName: `${folder}-${uid}`, path: `${folder}/cur/${folder}-${uid}`};
    },
    async writeUidValidity() {},
    async saveState(snap) {
      saved.push(snap);
    },
    async clearUidValidity() {},
    // the resync-in-progress markers (<dir>/.resyncing): an in-memory set,
    // seeded per scenario (a previous run died between its wipe and its
    // commit); markResyncStart/clearResyncMarker record for lifecycle
    // assertions (what was stamped when, what the commit spent)
    resyncMarkers: new Set(),
    resyncMarks: [],
    resyncClears: [],
    async readResyncMarker(folder) {
      return this.resyncMarkers.has(folder) ? 'resyncing' : null;
    },
    async markResyncStart(folder) {
      this.resyncMarks.push(folder);
      this.resyncMarkers.add(folder);
    },
    async clearResyncMarker(folder) {
      this.resyncClears.push(folder);
      this.resyncMarkers.delete(folder);
    },
    // the resync op's destructive step: the mock records the call and drops
    // the tracked message files from its OWN listing view — the next store
    // instance models the post-wipe disk (scenarios build fresh listings).
    // A scenario can set failWipe to model a wedged FS: the resync op must
    // fail (no snapshot commit, marker survives) instead of committing over
    // files it failed to clear.
    wiped: [],
    failWipe: false,
    async wipe(folder) {
      this.wiped.push(folder);
      if (this.failWipe) {
        throw new Error('mock-fs: wipe failed');
      }
      const l = listings.get(folder);
      if (l) {
        l.entries.clear();
      }
    },
    // the engine's dropLocal op: the mock deletes the folder's listing (the
    // post-drop survey view) and reports removed:true; a scenario can set
    // dropResult ({removed, files}) to model a dir the fs could not delete
    removeFolders: [],
    dropResult: null,
    async removeFolder(folder) {
      this.removeFolders.push(folder);
      if (this.dropResult) {
        return {...this.dropResult};
      }
      const l = listings.get(folder);
      listings.delete(folder);
      return {removed: true, files: l?.entries.size ?? 0};
    }
  };
}

// local file entry as listLocal() would produce it
function fileEntry(fileName, uid, fmd5, raw, flags = []) {
  return {
    fileName, uid, fmd5, flags, raw,
    dir: 'cur', unique: fileName.split(',')[0], folder: null, maildir: null
  };
}

function listing(entries, interlopers = []) {
  return {
    entries: new Map(entries.map(e => [e.uid, e])),
    untracked: [],
    interlopers,
    excluded: [],
    stranded: []
  };
}

const quietLog = () => {};

// server picture helper: uid → {flags: []}, raws uid → raw
function dirState(uidvalidity, uidnext, rows, highestModSeq = null) {
  return {
    status: {folder: 'x', exists: rows.length, uidvalidity, uidnext, highestModSeq},
    rows: new Map([...rows].map(([uid, msgid]) =>
      [uid, {flags: [], subject: msgid, from: null, date: null, size: rawOf(msgid).length}])),
    raws: new Map([...rows].map(([uid, msgid]) => [uid, rawOf(msgid)]))
  };
}

// ---- scenario A: the replayed-move orphan (the user's bug) -----------------
// K committed the move already: INBOX's snapshot lost uid 5, the server
// never serves it again, the message sits in the destination (uid 10) —
// yet the keepFmd5 marker file survived. Must purge the stale copy.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const m8 = await idOf('m8');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7'], [8, 'm8']])],
    ['Silent.Broken Links', dirState(2000, 11, [[10, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        7: {msgid: m7, flags: []}, 8: {msgid: m8, flags: []}
      }},
      'Silent.Broken Links': {uidvalidity: 2000, uidnext: 11, messages: {
        10: {msgid: m5, flags: []}
      }}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: '1790237428.M147P299eQ1.sync', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7')),
      fileEntry('f8', 8, md5hex('INBOX'), rawOf('m8'))
    ])],
    ['Silent.Broken Links', listing([
      fileEntry('f10', 10, md5hex('Silent.Broken Links'), rawOf('m10'))
    ], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {plan} = await engine.plan();

  assert.equal(plan.ops.length, 1, 'exactly one op: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].kind, 'purgeLocal');
  assert.equal(plan.ops[0].folder, 'Silent.Broken Links');
  assert.equal(plan.ops[0].uid, 5);
  assert.equal(plan.ops[0].entry.fileName, interloperName);
  assert.ok(plan.warnings.some(w => w.includes('stale pending-move copy dropped')),
    'stale-copy warning present: ' + JSON.stringify(plan.warnings));
  assert.ok(!plan.warnings.some(w => w.includes('left unmatched')),
    'no "left unmatched" warning: ' + JSON.stringify(plan.warnings));
  assert.equal(plan.conflicts.length, 0);
}

// ---- scenario B: duplicate copy — the source still owns the uid ------------
// INBOX still has its own file for uid 5 (so the marker is a duplicate of
// server mail, not a pending move): must purge the marker, never plan a
// moveServer or a deleteServer for the source uid.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const m9 = await idOf('m9');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']])],
    ['Silent.Broken Links', dirState(2000, 11, [[9, 'm9']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }},
      'Silent.Broken Links': {uidvalidity: 2000, uidnext: 11, messages: {
        9: {msgid: m9, flags: []}
      }}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])],
    ['Silent.Broken Links', listing([
      fileEntry('f9', 9, md5hex('Silent.Broken Links'), rawOf('m9'))
    ], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {plan} = await engine.plan();

  assert.deepEqual(plan.ops.map(o => o.kind), ['purgeLocal'],
    'only the stale marker is purged: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].folder, 'Silent.Broken Links');
  assert.equal(plan.ops[0].uid, 5);
  assert.ok(!plan.warnings.some(w => w.includes('left unmatched')));
}

// ---- scenario C: marker whose message is served nowhere — uploaded ---------
// The marker's message is served NOWHERE (source uid expunged, message not
// on the server in any folder): the file is the only copy. Leaving it keeps
// the warning AND re-marks the dir dirty on every run, so the move is
// completed as an APPEND into the folder it already sits in (no purge, no
// "left unmatched" warning left to loop the resync scheduler).
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const m9 = await idOf('m9');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7']])],
    ['Silent.Broken Links', dirState(2000, 11, [[9, 'm9']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }},
      'Silent.Broken Links': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])],
    ['Silent.Broken Links', listing([
      fileEntry('f9', 9, md5hex('Silent.Broken Links'), rawOf('m9'))
    ], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {plan} = await engine.plan();

  assert.ok(!plan.ops.some(o => o.kind === 'purgeLocal'),
    'genuine pending move is never purged: ' + JSON.stringify(plan.ops.map(describeOp)));
  const appendOp = plan.ops.find(o => o.kind === 'append');
  assert.ok(appendOp, 'the only-copy marker is uploaded: ' +
    JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(appendOp.folder, 'Silent.Broken Links',
    'the marker is uploaded to the folder it sits in');
  assert.ok(!plan.warnings.some(w => w.includes('left unmatched')),
    'no "left unmatched" warning: ' + JSON.stringify(plan.warnings));
}

// ---- scenario P1: an uncommitted engine pull the server deleted ----------
// The reported bug's shape: this engine pulled uid 5 in a run that never
// committed (the client went offline mid-sync), another client deleted the
// mail on the server in the window, so uid 5 is gone from BOTH the server
// and the snapshot while the file sits in INBOX. The local-born rule alone
// re-uploads the deleted mail (the control below locks that in); the
// pending-pull journal vouches the file as this engine's own download and
// the orphan copy drops instead — never pushed back to the server.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {7: {msgid: m7, flags: []}}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);
  const journal = [{folder: 'INBOX', uid: 5, uidvalidity: 1000, at: '2026-11-21T00:00:00.000Z'}];

  // control — the pre-fix behavior: no journal, the orphan reads as
  // locally-born mail and the plan re-uploads it
  const control = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  {
    const {plan} = await control.plan();
    const appendOp = plan.ops.find(o => o.kind === 'append');
    assert.ok(appendOp, 'without the journal the orphan is re-uploaded: ' +
      JSON.stringify(plan.ops.map(describeOp)));
    assert.equal(appendOp.folder, 'INBOX');
    assert.equal(appendOp.entry?.uid, 5);
  }

  // the fix: the journal vouches the file → one purgeLocal, never an append
  const engine = createSync(mockMail(server),
    mockStore(snapshot, listings, '/', false, {}, journal), {log: quietLog});
  const {plan} = await engine.plan();
  assert.deepEqual(plan.ops.map(o => o.kind), ['purgeLocal'],
    'the orphaned engine pull is dropped, never uploaded: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].folder, 'INBOX');
  assert.equal(plan.ops[0].uid, 5);
  assert.ok(plan.warnings.some(w => w.includes('uncommitted engine pull')),
    'the orphan warning is narrated: ' + JSON.stringify(plan.warnings));
}

// ---- scenario P2: committed K — the same deletion is a plain purgeLocal -----
// The steady-state regression: when the snapshot still records the uid (the
// offline client's last sync committed), a server-side delete by another
// client must drop the local copy — one purgeLocal op, never an append, a
// deleteServer or a pull.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);
  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {plan} = await engine.plan();
  assert.deepEqual(plan.ops.map(o => o.kind), ['purgeLocal'],
    'a server-side delete reaches the local mirror as one purge: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].folder, 'INBOX');
  assert.equal(plan.ops[0].uid, 5);
}

// ---- scenario P3: the reported bug, end to end — pull, crash, delete -------
// Run 1 pulls uid 5 but dies before the snapshot commit (the client went
// offline): the file is on disk, the journal remembers it, the snapshot does
// not. Another client deletes uid 5 on the server. Run 2 must purge the local
// orphan — the pre-fix engine APPENDed the deleted mail back to the server.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {INBOX: {uidvalidity: 1000, uidnext: 9, messages: {}}}
  };
  const listings = new Map([
    ['INBOX', listing([])]
  ]);

  // run 1: the pull lands, the commit dies — a crash right before the
  // snapshot rewrite
  const store = mockStore(snapshot, listings);
  store.saveState = async () => {
    throw new Error('mock-fs: state save failed');
  };
  const engine1 = createSync(mockMail(server), store, {log: quietLog});
  await assert.rejects(engine1.run({dry: false}), /state save failed/);
  assert.ok(store.written.some(w => w.folder === 'INBOX' && w.uid === 5),
    'run 1 landed the pulled file on disk');
  assert.ok(store.journalAdds.some(e => e.folder === 'INBOX' && e.uid === 5 && e.uidvalidity === 1000),
    'run 1 journaled the pull before the file landed');
  assert.equal(store.journal.length, 1,
    'the failed run leaves its journal entry behind: ' + JSON.stringify(store.journal));

  // run 2: uid 5 is gone from the server (another client deleted it), the
  // file survived run 1 — the orphan must drop, never re-upload
  const server2 = new Map([
    ['INBOX', dirState(1000, 9, [])]
  ]);
  const listings2 = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);
  const store2 = mockStore(snapshot, listings2, '/', false, {}, store.journal);
  const engine2 = createSync(mockMail(server2), store2, {log: quietLog});
  const {plan} = await engine2.plan();
  assert.deepEqual(plan.ops.map(o => o.kind), ['purgeLocal'],
    'the deleted mail is dropped locally, never pushed back: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].uid, 5);
}

// ---- scenario P4: an uncommitted ROUTED pull — the marker never uploads -----
// Same window, filter-routed shape: run 1 wrote the pulled message straight
// into its destination with the SOURCE folder's FMD5 and died before the
// commit; another client deleted the source uid on the server. The marker is
// an uncommitted engine pull, not a sole-copy pending move — the orphan drops
// instead of the append scenario C plans for a genuinely local move.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const m9 = await idOf('m9');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7']])],
    ['Silent.Broken Links', dirState(2000, 11, [[9, 'm9']])]
  ]);
  // uid 5 is NOT in the snapshot — the routed pull never committed
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {7: {msgid: m7, flags: []}}},
      'Silent.Broken Links': {uidvalidity: 2000, uidnext: 11, messages: {9: {msgid: m9, flags: []}}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])],
    ['Silent.Broken Links', listing([
      fileEntry('f9', 9, md5hex('Silent.Broken Links'), rawOf('m9'))
    ], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);
  const journal = [{folder: 'INBOX', uid: 5, uidvalidity: 1000, at: '2026-11-21T00:00:00.000Z'}];

  const engine = createSync(mockMail(server),
    mockStore(snapshot, listings, '/', false, {}, journal), {log: quietLog});
  const {plan} = await engine.plan();

  assert.ok(!plan.ops.some(o => o.kind === 'append'),
    'the uncommitted routed pull is never uploaded: ' + JSON.stringify(plan.ops.map(describeOp)));
  const purge = plan.ops.find(o => o.kind === 'purgeLocal' && o.folder === 'Silent.Broken Links');
  assert.ok(purge, 'the stale marker copy drops: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(purge.uid, 5);
  assert.ok(plan.warnings.some(w => w.includes('uncommitted engine pull')),
    'the orphan warning is narrated: ' + JSON.stringify(plan.warnings));
}

// ---- scenario P5: pairing-rename orphan — the fresh uid is journaled -----
// A replayed server MOVE keeps the local copy and the post-apply pairing
// renames it to the destination's FRESH uid. A run that dies between the
// rename and the commit leaves the file under a uid no snapshot record
// knows — the journal entry that vouched the original pull is keyed by the
// OLD source uid and can no longer match the file. The rename therefore
// journals the DESTINATION uid before the file adopts it: another client
// deleting the destination uid in that window must never turn the kept
// copy into a locally-born re-upload.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {5: {msgid: m5, flags: []}}},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  // run 1: the replayed MOVE lands, the pairing renames the kept copy to
  // the fresh uid 11, the commit dies right before the snapshot rewrite
  const store = mockStore(snapshot, listings);
  store.saveState = async () => {
    throw new Error('mock-fs: state save failed');
  };
  const engine1 = createSync(mockMail(server), store, {log: quietLog});
  await assert.rejects(engine1.run({dry: false}), /state save failed/);
  assert.ok(store.moves.some(m => m.dstFolder === 'Work' && m.uid === 11),
    'run 1 renamed the kept copy to the fresh destination uid: ' + JSON.stringify(store.moves));
  assert.ok(store.journalAdds.some(e => e.folder === 'Work' && e.uid === 11 && e.uidvalidity === 2000),
    'the rename journaled the FRESH uid before the file adopted it: ' + JSON.stringify(store.journalAdds));
  assert.ok(store.journal.some(e => e.folder === 'Work' && Number(e.uid) === 11),
    'the failed run leaves the fresh uid\'s entry behind: ' + JSON.stringify(store.journal));

  // run 2: another client deleted the destination uid on the server — the
  // renamed file must drop, never re-upload
  const server2 = new Map([
    ['INBOX', dirState(1000, 9, [])],
    ['Work', dirState(2000, 12, [])]
  ]);
  const listings2 = new Map([
    ['INBOX', listing([])],
    ['Work', listing([
      fileEntry(makeFilename('Work', 11), 11, md5hex('Work'), rawOf('m5'))
    ])]
  ]);

  // control — without the fresh uid's journal entry (the pre-fix shape)
  // the renamed file reads as locally-born mail and the plan re-uploads it
  const control = createSync(mockMail(server2), mockStore(snapshot, listings2), {log: quietLog});
  {
    const {plan} = await control.plan();
    assert.ok(plan.ops.some(o => o.kind === 'append' && o.folder === 'Work'),
      'without the fresh uid\'s entry the kept copy is re-uploaded: ' +
      JSON.stringify(plan.ops.map(describeOp)));
  }

  // the fix: the entry vouches the file → one purgeLocal, never an append
  const engine2 = createSync(mockMail(server2),
    mockStore(snapshot, listings2, '/', false, {}, store.journal), {log: quietLog});
  const {plan} = await engine2.plan();
  assert.deepEqual(plan.ops.map(o => o.kind), ['purgeLocal'],
    'the pairing-rename orphan is dropped, never uploaded: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].folder, 'Work');
  assert.equal(plan.ops[0].uid, 11);
  assert.ok(plan.warnings.some(w => w.includes('uncommitted engine pull')),
    'the orphan warning is narrated: ' + JSON.stringify(plan.warnings));
}

// ---- scenario P6: relocate orphan — the adopted uid is journaled ---------
// Another client moved the message server-side (INBOX/5 → Trash/10); the
// plan relocates the local copy onto the fresh uid and the run dies before
// the commit. A third party deleting Trash/10 inside that window leaves the
// file under a uid no snapshot record knows — the relocate journals the
// DESTINATION uid before the file adopts it, so the orphan drops instead
// of re-uploading.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [])],
    ['Trash', {status: {folder: 'x', exists: 1, uidvalidity: 3000, uidnext: 21},
      rows: new Map([[10, {flags: [], subject: 'm5', from: null, date: null, size: rawOf('m5').length, messageId: m5}]]),
      raws: new Map([[10, rawOf('m5')]])}]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {5: {msgid: m5, flags: []}}},
      'Trash': {uidvalidity: 3000, uidnext: 21, messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry(makeFilename('INBOX', 5), 5, md5hex('INBOX'), rawOf('m5'))
    ])],
    ['Trash', listing([])]
  ]);

  // run 1: the relocate renames the copy into Trash as uid 10, the commit
  // dies right before the snapshot rewrite
  const store = mockStore(snapshot, listings);
  store.saveState = async () => {
    throw new Error('mock-fs: state save failed');
  };
  const engine1 = createSync(mockMail(server), store, {log: quietLog});
  await assert.rejects(engine1.run({dry: false}), /state save failed/);
  assert.ok(store.moves.some(m => m.srcFolder === 'INBOX' && m.dstFolder === 'Trash' && m.uid === 10),
    'run 1 relocated the copy to the fresh uid: ' + JSON.stringify(store.moves));
  assert.ok(store.journalAdds.some(e => e.folder === 'Trash' && e.uid === 10 && e.uidvalidity === 3000),
    'the relocate journaled the DESTINATION uid before the file adopted it: ' + JSON.stringify(store.journalAdds));
  assert.ok(store.journal.some(e => e.folder === 'Trash' && Number(e.uid) === 10),
    'the failed run leaves the adopted uid\'s entry behind: ' + JSON.stringify(store.journal));

  // run 2: a third client deleted Trash/10 — the relocated file must drop,
  // never re-upload
  const server2 = new Map([
    ['INBOX', dirState(1000, 9, [])],
    ['Trash', dirState(3000, 21, [])]
  ]);
  const listings2 = new Map([
    ['INBOX', listing([])],
    ['Trash', listing([
      fileEntry(makeFilename('Trash', 10), 10, md5hex('Trash'), rawOf('m5'))
    ])]
  ]);

  // control — without the adopted uid's journal entry (the pre-fix shape)
  const control = createSync(mockMail(server2), mockStore(snapshot, listings2), {log: quietLog});
  {
    const {plan} = await control.plan();
    assert.ok(plan.ops.some(o => o.kind === 'append' && o.folder === 'Trash'),
      'without the adopted uid\'s entry the relocated copy is re-uploaded: ' +
      JSON.stringify(plan.ops.map(describeOp)));
  }

  // the fix: the entry vouches the file → one purgeLocal, never an append
  const engine2 = createSync(mockMail(server2),
    mockStore(snapshot, listings2, '/', false, {}, store.journal), {log: quietLog});
  const {plan} = await engine2.plan();
  assert.deepEqual(plan.ops.map(o => o.kind), ['purgeLocal'],
    'the relocate orphan is dropped, never uploaded: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].folder, 'Trash');
  assert.equal(plan.ops[0].uid, 10);
  assert.ok(plan.warnings.some(w => w.includes('uncommitted engine pull')),
    'the orphan warning is narrated: ' + JSON.stringify(plan.warnings));
}

// ---- scenario P7: an entry from ANOTHER epoch never vetoes ---------------
// The orphan match requires the folder's CURRENT uidvalidity to agree —
// uids are not comparable across a folder rebuild, and a stale-epoch entry
// could otherwise drop a file whose uid the rebuilt folder handed to
// DIFFERENT mail. The veto must miss and the classifier fall through to
// the normal rules — the guard fails toward upload (keeping a possibly
// stray copy), never toward silent local deletion. This is the discipline
// the write side enforces too: a record without an epoch cannot be
// journaled at all — journalPulls fails the affected ops closed instead
// of writing inert entries (the files never land unvouchable).
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {7: {msgid: m7, flags: []}}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);
  // uid 5's entry carries a PRE-rebuild epoch: it must not vouch now
  const journal = [{folder: 'INBOX', uid: 5, uidvalidity: 999, at: '2026-11-21T00:00:00.000Z'}];

  const engine = createSync(mockMail(server),
    mockStore(snapshot, listings, '/', false, {}, journal), {log: quietLog});
  const {plan} = await engine.plan();
  const appendOp = plan.ops.find(o => o.kind === 'append');
  assert.ok(appendOp, 'a stale-epoch entry never vetoes the local-born rule: ' +
    JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(appendOp.entry?.uid, 5);
  assert.ok(!plan.warnings.some(w => w.includes('uncommitted engine pull')),
    'no orphan warning for a stale-epoch entry: ' + JSON.stringify(plan.warnings));
}

// ---- scenario E: size-adopted destination message with a null msgid --------
// The destination holds the moved message (canonical local file + server
// row) but its snapshot msgid is null — a size-adopted row that never
// learned its identity. The stale marker must still be purged: server rows
// without a snapshot identity fall back to their canonical local file.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const m8 = await idOf('m8');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7'], [8, 'm8']])],
    ['Trash', dirState(3000, 20, [[10, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        7: {msgid: m7, flags: []}, 8: {msgid: m8, flags: []}
      }},
      'Trash': {uidvalidity: 3000, uidnext: 20, messages: {
        10: {msgid: null, flags: []}
      }}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7')),
      fileEntry('f8', 8, md5hex('INBOX'), rawOf('m8'))
    ])],
    ['Trash', listing([
      fileEntry('f10', 10, md5hex('Trash'), rawOf('m5'))
    ], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {plan} = await engine.plan();

  assert.deepEqual(plan.ops.map(o => o.kind), ['purgeLocal'],
    'the stale marker is purged via the local identity fallback: ' +
    JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].folder, 'Trash');
  assert.ok(plan.warnings.some(w => w.includes('stale pending-move copy dropped')),
    'stale-copy warning present: ' + JSON.stringify(plan.warnings));
  assert.ok(!plan.warnings.some(w => w.includes('left unmatched')),
    'no "left unmatched" warning: ' + JSON.stringify(plan.warnings));
}

// ---- scenario D: a failed server MOVE keeps the marker, never commits -----
// The replay fails on the IMAP side (moveMail throws — the mock's fail path
// replaces the old failing-removeMarker shape, which no longer exists: the
// op keeps the file for the post-apply pairing). The op counts as failed,
// the snapshot stays uncommitted, and the next run re-detects the whole
// state instead of orphaning the file forever.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Silent.Broken Links', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Silent.Broken Links': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([])],
    ['Silent.Broken Links', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server, {failMove: true}), store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 1, 'the moveServer op failed');
  assert.equal(summary.moveServer, 0, 'the moveServer op was not counted as done');
  assert.equal(store.saved.length, 0, 'snapshot NOT committed');
  assert.deepEqual(store.moves, [], 'no local rename happened on a failed MOVE');
}

// ---- scenario F: duplicate-uid, same message → purge, no rename -----------
// A leftover duplicate of uid 9 (same Message-ID as the tracked file) must
// be classified as a stale copy and purged — never renamed to a surrogate
// uid, never left to warn on every run.
{
  const m9 = await idOf('m9');
  const server = new Map([
    ['INBOX', dirState(1000, 10, [[9, 'm9']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 10, messages: {
        9: {msgid: m9, flags: []}
      }}
    }
  };
  const dupName = makeFilename('INBOX', 9, [], {unique: 'dup1', fmd5: md5hex('INBOX')});
  const loser = fileEntry(dupName, 9, md5hex('INBOX'), rawOf('m9'));
  const listings = new Map([
    ['INBOX', listing([fileEntry('f9', 9, md5hex('INBOX'), rawOf('m9'))])]
  ]);
  listings.get('INBOX').excluded.push(loser);

  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {plan} = await engine.plan();

  assert.deepEqual(plan.ops.map(o => o.kind), ['purgeLocal'],
    'the same-message duplicate is purged: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].uid, 9);
  assert.ok(!plan.ops.some(o => o.kind === 'append'),
    'no append for an already-served message');
}

// ---- scenario G: duplicate-uid, different message → APPEND this run --------
// The loser carries DIFFERENT mail under the winner's uid. It must join the
// ordinary local-born classification and be planned for upload in the SAME
// sync — no surrogate rename, no "kept on disk" warning loop.
{
  const m9 = await idOf('m9');
  const m20 = await idOf('m20');
  const server = new Map([
    ['INBOX', dirState(1000, 10, [[9, 'm9']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 10, messages: {
        9: {msgid: m9, flags: []}
      }}
    }
  };
  const dupName = makeFilename('INBOX', 9, [], {unique: 'dup1', fmd5: md5hex('INBOX')});
  const loser = fileEntry(dupName, 9, md5hex('INBOX'), rawOf('m20'));
  const listings = new Map([
    ['INBOX', listing([fileEntry('f9', 9, md5hex('INBOX'), rawOf('m9'))])]
  ]);
  listings.get('INBOX').excluded.push(loser);

  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {plan} = await engine.plan();

  assert.deepEqual(plan.ops.map(o => o.kind), ['append'],
    'the different-message duplicate is uploaded this run: ' +
    JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].msgid, m20, 'the upload carries the loser message');
  assert.ok(!plan.warnings.some(w => w.includes('already tracked by another file')),
    'no permanent duplicate-uid warning: ' + JSON.stringify(plan.warnings));
}

// ---- scenario H: duplicate-uid whose message lives in ANOTHER folder -------
// Cross-folder identity: the loser's Message-ID is served in Trash, so the
// local copy is dropped instead of being APPENDed twice.
{
  const m9 = await idOf('m9');
  const server = new Map([
    ['INBOX', dirState(1000, 10, [[9, 'm9']])],
    ['Trash', dirState(3000, 30, [[20, 'm9']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 10, messages: {
        9: {msgid: m9, flags: []}
      }},
      'Trash': {uidvalidity: 3000, uidnext: 30, messages: {
        20: {msgid: m9, flags: []}
      }}
    }
  };
  // loser shares the winner's uid in INBOX but its message is m9 — whose
  // identity is ALSO served in Trash; the winner file serves it in INBOX,
  // so the loser is a plain duplicate of the served message
  const dupName = makeFilename('INBOX', 9, [], {unique: 'dup1', fmd5: md5hex('INBOX')});
  const loser = fileEntry(dupName, 9, md5hex('INBOX'), rawOf('m9'));
  const listings = new Map([
    ['INBOX', listing([fileEntry('f9', 9, md5hex('INBOX'), rawOf('m9'))])],
    ['Trash', listing([fileEntry('f20', 20, md5hex('Trash'), rawOf('m9'))])]
  ]);
  listings.get('INBOX').excluded.push(loser);

  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {plan} = await engine.plan();

  assert.deepEqual(plan.ops.map(o => o.kind), ['purgeLocal'],
    'same-uid duplicate of a served message is purged, not appended: ' +
    JSON.stringify(plan.ops.map(describeOp)));
}

// ---- scenario I: unreadable duplicate-uid loser → kept + warned ------------
// A loser whose bytes cannot be read must stay on disk with its warning —
// never a plan op that would fail the run later.
{
  const m9 = await idOf('m9');
  const server = new Map([
    ['INBOX', dirState(1000, 10, [[9, 'm9']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 10, messages: {
        9: {msgid: m9, flags: []}
      }}
    }
  };
  const dupName = makeFilename('INBOX', 9, [], {unique: 'dup1', fmd5: md5hex('INBOX')});
  const loser = fileEntry(dupName, 9, md5hex('INBOX'), rawOf('m9'));
  loser.unreadable = true;
  const listings = new Map([
    ['INBOX', listing([fileEntry('f9', 9, md5hex('INBOX'), rawOf('m9'))])]
  ]);
  listings.get('INBOX').excluded.push(loser);

  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {plan} = await engine.plan();

  assert.deepEqual(plan.ops.map(o => o.kind), [],
    'no ops for an unreadable loser: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.ok(plan.warnings.some(w => w.includes('unreadable local file left alone')),
    'the unreadable duplicate is warned about: ' + JSON.stringify(plan.warnings));
}

// ---- scenario J: scoped run never touches other folders' duplicates -------
// `only` = INBOX: a duplicate-uid loser in Trash must produce zero ops and
// zero classification there.
{
  const m9 = await idOf('m9');
  const server = new Map([
    ['INBOX', dirState(1000, 10, [[9, 'm9']])],
    ['Trash', dirState(3000, 30, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 10, messages: {
        9: {msgid: m9, flags: []}
      }},
      'Trash': {uidvalidity: 3000, uidnext: 30, messages: {}}
    }
  };
  const dupName = makeFilename('Trash', 9, [], {unique: 'dup1', fmd5: md5hex('Trash')});
  const loser = fileEntry(dupName, 9, md5hex('Trash'), rawOf('m9'));
  const listings = new Map([
    ['INBOX', listing([fileEntry('f9', 9, md5hex('INBOX'), rawOf('m9'))])],
    ['Trash', listing([])]
  ]);
  listings.get('Trash').excluded.push(loser);

  const engine = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog, only: 'INBOX'});
  const {plan} = await engine.plan();

  assert.deepEqual(plan.ops.map(o => o.kind), [],
    'scoped run plans nothing for the out-of-scope duplicate: ' +
    JSON.stringify(plan.ops.map(describeOp)));
}

// `only` resolved onto the server's own spelling: a '/'-typed dir scope
// ('Zoo/Test' — the spelling the dirty marks carry from the client's
// tree, or a user-typed badge folder) on a '.'-delimiter server whose
// folder is 'Zoo.Test' must run against that folder, not throw.
{
  const m1 = await idOf('m1');
  const server = new Map([
    ['INBOX', dirState(1000, 10, [[1, 'm1']])],
    ['Zoo.Test', dirState(2000, 20, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 10, messages: {}},
      'Zoo.Test': {uidvalidity: 2000, uidnext: 20, messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([])],
    ['Zoo.Test', listing([])]
  ]);
  const engine = createSync(mockMail(server), mockStore(snapshot, listings),
    {log: quietLog, only: 'Zoo/Test'});
  // the plan itself is the assertion: a strict `f.name === only` survey
  // would have thrown "survey: folder "Zoo/Test" not found on the server"
  // BEFORE resolving; a resolved plan returns cleanly
  const {plan} = await engine.plan();
  assert.ok(Array.isArray(plan.ops), "the '/'-typed scope resolved to 'Zoo.Test': plan ran");

  // resolution runs how the sync-dirs path consumes it: the whole scoped
  // diff runs against the RESOLVED folder — INBOX's new mail stays out
  {
    const m2 = await idOf('m2');
    const server = new Map([
      ['INBOX', dirState(1000, 10, [[1, 'm1']])],
      ['Zoo.Test', dirState(2000, 20, [[2, 'm2']])]
    ]);
    const snapshotZoo = structuredClone(snapshot);
    snapshotZoo.folders['INBOX'].messages = {1: {msgid: m1, flags: []}};   // INBOX is clean
    const engine = createSync(mockMail(server), mockStore(snapshotZoo, listings),
      {log: quietLog, only: 'Zoo/Test'});
    const {plan} = await engine.plan();
    const described = plan.ops.map(describeOp);
    assert.deepEqual(described.filter(op => op.includes('INBOX')), [],
      'INBOX stays out of the resolved scoped run: ' + JSON.stringify(described));
    assert.ok(described.some(op => op.includes('Zoo.Test')),
      "the pull runs in the resolved 'Zoo.Test': " + JSON.stringify(described));
  }

  // and a scope that matches NO spelling (before or after normalization)
  // still reports the not-found error
  const missing = createSync(mockMail(server), mockStore(snapshot, listings),
    {log: quietLog, only: 'Nowhere/None'});
  await assert.rejects(() => missing.plan(),
    /survey: folder "Nowhere\/None" not found on the server/,
    'an unmatched dir scope still fails loudly');
}

// ---- helpers for the pull-time routing scenarios ---------------------------

// a raw message with a DISTINCT subject (routing matches on subject:)
const rawOfSubject = (msgid, subject) => enc.encode(
  `From: a@b.c\r\nSubject: ${subject}\r\nMessage-Id: <${msgid}>\r\n\r\nbody\r\n`);

// like dirState, but the rows carry custom raw bytes (subject matters for
// the filter walk; the engine routes on the raw, never on the row)
function dirRawState(uidvalidity, uidnext, rows) {
  return {
    status: {folder: 'x', exists: rows.size, uidvalidity, uidnext},
    rows: new Map([...rows].map(([uid, raw]) =>
      [uid, {flags: [], subject: null, from: null, date: null, size: raw.length}])),
    raws: new Map(rows)
  };
}

const MOVE_TO_WORK = {id: 'f1', enabled: true, accountId: '', action: 'move',
  query: 'subject: routed', folder: 'Work', description: 'to Work'};
const STOP_FILTER = {id: 's1', enabled: true, accountId: '', action: 'stop',
  query: 'subject: stop', folder: '', description: 'guard'};

const emptyFolders = () => ({
  INBOX: {uidvalidity: 1000, uidnext: 7, messages: {}},
  Work: {uidvalidity: 2000, uidnext: 2, messages: {}}
});

// ---- routing scenario 1: a matching MOVE lands in the destination dir ------
// The old shape wrote every pull into INBOX and renamed it afterwards; the
// routed pull must be written into "Work" carrying the SOURCE folder's
// FMD5 (the pending-move marker), INBOX must get NOTHING for it, and the
// snapshot must still describe the server row (INBOX/uid). The un-matched
// message keeps landing in INBOX, marked routed (no-match ends the walk).
{
  const server = new Map([
    ['INBOX', dirRawState(1000, 7, new Map([
      [5, rawOfSubject('r5', 'routed')],
      [6, rawOfSubject('r6', 'plain news')]
    ]))],
    ['Work', dirState(2000, 2, [])]
  ]);
  const snapshot = {version: 2, lastSyncAt: null, folders: emptyFolders()};
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([])]
  ]);
  const routeLogs = [];
  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server), store,
    {log: (l) => routeLogs.push(l), route: raw => routeMessage(raw, {
      filters: [MOVE_TO_WORK], accountId: null
    })});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.equal(store.saved.length, 1, 'the snapshot committed');
  assert.deepEqual(
    store.written.map(w => [w.folder, w.uid, w.fmd5 === md5hex('INBOX') ? 'SOURCE' : 'own']),
    [['Work', 5, 'SOURCE'], ['INBOX', 6, 'own']],
    'routed uid 5 lands in Work with the SOURCE FMD5, uid 6 stays INBOX: ' +
      JSON.stringify(store.written));
  const snap = store.saved[0];
  assert.deepEqual(Object.keys(snap.folders['INBOX'].messages), ['5', '6'],
    'the snapshot still describes the server rows (INBOX/uid)');
  assert.equal(snap.folders['INBOX'].messages[5].msgid, await idOf('r5'),
    'the routed message keeps its INBOX identity in the snapshot');
  assert.deepEqual([...engine.landedInboxUids()].sort((a, b) => a - b), [5, 6],
    'both pulls are "received"');
  assert.deepEqual([...engine.routedInboxUids()].sort((a, b) => a - b), [5, 6],
    'both routings were evaluated (a no-match is final too)');
  assert.deepEqual(engine.routeStats(), {moved: 1, kept: 0, unmatched: 1, failed: 0},
    'route counters: 1 move, 1 unmatched');
  assert.ok(routeLogs.some(l => l.type === 'filter' && l.content.includes('-> Work')),
    'the match narration line is logged: ' + JSON.stringify(routeLogs));
  assert.ok(routeLogs.some(l => l.content.includes('filter routing: 2 message(s) evaluated — 1 moved, 0 kept, 1 unmatched')),
    'the end-of-apply route summary is logged');
}

// ---- routing scenario 2: a stop filter shields a message from later moves --
// stop-above-move: the stop match keeps uid 5 in INBOX (no rename, later
// filters skipped) and the move filter still routes uid 6 into Work.
{
  const server = new Map([
    ['INBOX', dirRawState(1000, 7, new Map([
      [5, rawOfSubject('r5', 'stop me')],
      [6, rawOfSubject('r6', 'routed')]
    ]))],
    ['Work', dirState(2000, 2, [])]
  ]);
  const snapshot = {version: 2, lastSyncAt: null, folders: emptyFolders()};
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([])]
  ]);
  const routeLogs = [];
  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server), store,
    {log: (l) => routeLogs.push(l), route: raw => routeMessage(raw, {
      filters: [STOP_FILTER, MOVE_TO_WORK], accountId: null
    })});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(
    store.written.map(w => [w.folder, w.uid, w.fmd5 === md5hex('INBOX') ? 'SOURCE' : 'own']),
    [['INBOX', 5, 'own'], ['Work', 6, 'SOURCE']],
    'the stop match stays INBOX (own FMD5), the move match lands in Work: ' +
      JSON.stringify(store.written));
  assert.deepEqual(engine.routeStats(), {moved: 1, kept: 1, unmatched: 0, failed: 0},
    'route counters: 1 move, 1 stop-anchored');
  assert.ok(routeLogs.some(l => l.type === 'filter' && l.content.includes('stop filters (message stays in INBOX')),
    'the stop narration line is logged');
}

// ---- routing scenario 3: a throwing finder leaves the message unrouted ----
// A finder failure must degrade to today's behavior: the message lands in
// INBOX with its OWN FMD5, is NOT marked routed, and the post-sync pass
// (which is readonly-notified via the landed set plus routed set) re-tries.
{
  const server = new Map([
    ['INBOX', dirRawState(1000, 7, new Map([
      [5, rawOfSubject('r5', 'boom me')]]))],
    ['Work', dirState(2000, 2, [])]
  ]);
  const snapshot = {version: 2, lastSyncAt: null, folders: emptyFolders()};
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([])]
  ]);
  const routeLogs = [];
  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server), store, {
    log: (l) => routeLogs.push(l),
    route: async () => {
      throw new Error('boom');
    }
  });
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the pull itself still succeeds');
  assert.deepEqual(
    store.written.map(w => [w.folder, w.uid, w.fmd5 === md5hex('INBOX') ? 'SOURCE' : 'own']),
    [['INBOX', 5, 'own']],
    'the pull lands in INBOX with its own FMD5: ' + JSON.stringify(store.written));
  assert.deepEqual([...engine.landedInboxUids()], [5], 'the pull is received');
  assert.equal(engine.routedInboxUids().size, 0,
    'the finder never decided — nothing is marked routed');
  assert.deepEqual(engine.routeStats(), {moved: 0, kept: 0, unmatched: 0, failed: 1},
    'the finder failure is counted, never turned into a failed pull');
  assert.ok(routeLogs.some(l => l.cls === 'warn' && l.content.includes('routing INBOX/5 FAILED')),
    'the failure is warned');
}

// ---- routing scenario 3b: a PARSE FAILURE is not a no-match ---------------
// A finder answer of {matched: false, parsed: false} (routeMessage on an
// unparseable message) must behave like a throwing finder: the message
// lands in INBOX unrouted, so the post-sync pass retries it — a no-match
// answer (parsed: true) anchors the message in INBOX as final.
{
  const server = new Map([
    ['INBOX', dirRawState(1000, 7, new Map([
      [5, rawOfSubject('r5', 'mystery mail')]]))],
    ['Work', dirState(2000, 2, [])]
  ]);
  const snapshot = {version: 2, lastSyncAt: null, folders: emptyFolders()};
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([])]
  ]);
  const routeLogs = [];
  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server), store, {
    log: (l) => routeLogs.push(l),
    // the finder answer routeMessage produces for an unparseable message
    route: async () => ({
      matched: false, parsed: false, action: null, folder: null,
      createFolder: false, filter: null, detail: {reason: 'unparseable: broken'}
    })
  });
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the pull itself still succeeds');
  assert.deepEqual(
    store.written.map(w => [w.folder, w.uid, w.fmd5 === md5hex('INBOX') ? 'SOURCE' : 'own']),
    [['INBOX', 5, 'own']],
    'the pull lands in INBOX with its own FMD5: ' + JSON.stringify(store.written));
  assert.deepEqual([...engine.landedInboxUids()], [5], 'the pull is received');
  assert.equal(engine.routedInboxUids().size, 0,
    'a parse failure is NOT "no match" — the uid stays unrouted for the post-sync pass');
  assert.deepEqual(engine.routeStats(), {moved: 0, kept: 0, unmatched: 0, failed: 1},
    'the parse failure is counted as failed, never as unmatched');
  assert.ok(routeLogs.some(l => l.cls === 'warn' &&
      l.content.includes('routing INBOX/5 FAILED (unparseable: broken)')),
    'the parse failure is warned: ' + JSON.stringify(routeLogs));
}

// ---- routing scenario 4: a destination folder the server does not have ----
// Warn once, still land locally: the file is a pending move the next run
// replays once the folder exists (the engine's localOnly/create machinery
// already covers the "local dir without a server folder" case).
{
  const server = new Map([
    ['INBOX', dirRawState(1000, 7, new Map([
      [5, rawOfSubject('r5', 'routed')]]))],
    ['Work', dirState(2000, 2, [])]
  ]);
  const snapshot = {version: 2, lastSyncAt: null, folders: emptyFolders()};
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([])]
  ]);
  const routeLogs = [];
  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server), store, {
    log: (l) => routeLogs.push(l),
    route: raw => routeMessage(raw, {
      filters: [{...MOVE_TO_WORK, folder: 'Ghost'}], accountId: null
    })
  });
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(
    store.written.map(w => [w.folder, w.uid, w.fmd5 === md5hex('INBOX') ? 'SOURCE' : 'own']),
    [['Ghost', 5, 'SOURCE']],
    'the message lands in the missing destination anyway');
  assert.ok(routeLogs.some(l => l.cls === 'warn' &&
      l.content.includes('destination "Ghost" is not a folder of this server')),
    'the missing-destination warning is logged');
}

// ---- routing scenario 5: a message arriving DURING the run also routes ----
// The local-born dup upload (append op) lands a fresh uid; the post-apply
// survey fetches it ("arrived during the run") and the finder routes it
// into Work with the INBOX marker — the snapshot still records INBOX/uid.
{
  const winner = rawOfSubject('r9', 'already mine');
  const loser = rawOfSubject('ap', 'routed');
  const server = new Map([
    ['INBOX', dirRawState(1000, 10, new Map([[9, winner]]))],
    ['Work', dirState(2000, 2, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 10, messages: {}},
      Work: {uidvalidity: 2000, uidnext: 2, messages: {}}
    }
  };
  const dupName = makeFilename('INBOX', 9, [], {unique: 'dup1', fmd5: md5hex('INBOX')});
  const loserEntry = fileEntry(dupName, 9, md5hex('INBOX'), loser);
  const listings = new Map([
    ['INBOX', listing([fileEntry('f9', 9, md5hex('INBOX'), winner)])],
    ['Work', listing([])]
  ]);
  listings.get('INBOX').excluded.push(loserEntry);

  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server), store, {
    log: quietLog,
    route: raw => routeMessage(raw, {filters: [MOVE_TO_WORK], accountId: null})
  });
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  // uid 9 is size-ADOPTED (winner matches the server size): no pull, no
  // write — the loser joins the ordinary local-born classification as an
  // `append` op; its fresh server uid (10) becomes the mid-run arrival
  assert.ok(!store.written.some(w => w.folder === 'INBOX' && w.uid === 9),
    'the winner is adopted (no write)');
  const arrival = store.written.filter(w => w.uid === 10);
  assert.deepEqual(
    arrival.map(w => [w.folder, w.fmd5 === md5hex('INBOX') ? 'SOURCE' : 'own']),
    [['Work', 'SOURCE']],
    'the mid-run arrival was uploaded (uid 10) and routed into Work: ' +
      JSON.stringify(store.written.filter(w => w.uid === 10)));
  assert.ok(engine.landedInboxUids().has(10), 'the arrival counts as received');
  assert.ok(engine.routedInboxUids().has(10), 'the arrival counts as routed');
  assert.equal(store.saved.length, 1, 'the snapshot committed');
  assert.deepEqual(Object.keys(store.saved[0].folders['INBOX'].messages).sort(), ['10', '9'],
    'the snapshot records the arrival under its INBOX uid');
}

// ---- routing scenario 6: a '/'-typed destination on a '.'-delimiter server
// The filter's folder is spelled with '/' (the options page normalizes on
// save; already-stored rows defend here): normalizeFolderPath maps it onto
// the account delimiter BEFORE the survey comparison or the write, so the
// write targets the SERVER spelling and no missing-destination warning
// fires for a folder that does exist.
{
  const server = new Map([
    ['INBOX', dirRawState(1000, 7, new Map([
      [5, rawOfSubject('r5', 'routed')]]))],
    ['Work.Test', dirState(2000, 2, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 7, messages: {}},
      'Work.Test': {uidvalidity: 2000, uidnext: 2, messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work.Test', listing([])]
  ]);
  const routeLogs = [];
  const store = mockStore(snapshot, listings, '.');
  const engine = createSync(mockMail(server), store, {
    log: (l) => routeLogs.push(l),
    route: raw => routeMessage(raw, {
      filters: [{...MOVE_TO_WORK, folder: 'Work/Test'}], accountId: null
    })
  });
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(
    store.written.map(w => [w.folder, w.uid, w.fmd5 === md5hex('INBOX') ? 'SOURCE' : 'own']),
    [['Work.Test', 5, 'SOURCE']],
    "the '/'-typed destination is written in the account delimiter's spelling");
  assert.ok(!routeLogs.some(l => l.content.includes('not a folder of this server')),
    'no missing-destination warning for an existing folder');
}
// ---- scenario K1: a replayed server move KEEPS the local copy -------------
// The marker survives the move; the post-apply survey pairs it with the
// message's FRESH destination uid (unique byte size) and renames it in
// place — msgid from the local file, ZERO re-download.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const moveLogs = [];
  const store = mockStore(snapshot, listings);
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: l => moveLogs.push(l)});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.equal(summary.serverMoves, 1, 'the server move landed');
  assert.equal(summary.keptLocalMoves, 1, 'the local copy was kept');
  assert.equal(mail.fetches, 0,
    'no re-download: the moved bytes were already on disk');
  assert.deepEqual(store.moves, [{
    srcFolder: 'Work', dstFolder: 'Work', uid: 11, keepFmd5: false, flags: []
  }], 'the copy was renamed in place: fresh uid, dest FMD5, server flags');
  const snap = store.saved[0];
  assert.equal(snap.folders['Work'].messages[11].msgid, m5,
    'the snapshot carries the kept copy\'s identity under the fresh uid');
  assert.ok(!snap.folders['INBOX'].messages?.[5],
    'the source uid left the snapshot with the move');
  assert.ok(moveLogs.some(l => l.content.includes('moved copy kept: INBOX/5 → Work/11 (no refetch)')),
    'the kept-copy narration line is logged');
}

// ---- scenario K2: ambiguous byte size → drop + refetch (today's shape) ----
// Two replayed moves whose copies have EQUAL byte sizes cannot be paired by
// size alone: both markers are dropped and the fresh uids are re-fetched.
{
  const m7 = await idOf('m7');
  const m8 = await idOf('m8');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7'], [8, 'm8']])],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        7: {msgid: m7, flags: []}, 8: {msgid: m8, flags: []}
      }},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry('i7', 7, md5hex('INBOX'), rawOf('m7')),
      fileEntry('i8', 8, md5hex('INBOX'), rawOf('m8'))
    ])]
  ]);

  const moveLogs = [];
  const store = mockStore(snapshot, listings);
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: l => moveLogs.push(l)});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean (fallback refetch)');
  assert.equal(summary.keptLocalMoves, 0, 'nothing was kept: sizes are ambiguous');
  assert.deepEqual(store.moves, [], 'no blind rename under ambiguity');
  assert.equal(mail.fetches, 2, 'both fresh uids were re-fetched instead');
  const snap = store.saved[0];
  assert.equal(snap.folders['Work'].messages[11].msgid, m7,
    'the fetched copies restore the right identities');
  assert.ok(moveLogs.some(l => l.cls === 'warn' &&
      l.content.includes('2 fresh uid(s) match its byte size')),
    'the ambiguity warns and explains the refetch');
}

// ---- scenario K3: a failed rename falls back to drop + refetch ------------
// The move replayed, the copy kept, but the rename throws: the fallback
// warns, drops the marker (best effort) and the fresh uid is re-fetched.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const moveLogs = [];
  const store = mockStore(snapshot, listings, '/', true);
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: l => moveLogs.push(l)});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the rename failure never fails the run');
  assert.equal(summary.keptLocalMoves, 0, 'the rename failed — nothing kept, no count');
  assert.equal(mail.fetches, 1, 'the fresh uid was re-fetched');
  const snap = store.saved[0];
  assert.equal(snap.folders['Work'].messages[11].msgid, m5,
    'the snapshot carries the identity from the fetched raw');
  assert.ok(moveLogs.some(l => l.cls === 'warn' && l.content.includes('the keep failed')),
    'the failed rename warns');
}

// ---- scenario K4: the heal path (lost-snapshot replay) also keeps ---------
// healLostMove plans the same moveServer op: verification mined the raw,
// the move replayed and the kept copy is renamed to the fresh uid with no
// additional download.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {}},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const moveLogs = [];
  const store = mockStore(snapshot, listings);
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: l => moveLogs.push(l)});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.equal(summary.serverMoves, 1, 'the healed move replayed');
  assert.equal(summary.keptLocalMoves, 1, 'the local copy was kept');
  assert.equal(mail.fetches, 1,
    'the only download is the heal-verification mining raw — no post-pull');
  assert.deepEqual(
    store.moves,
    [{srcFolder: 'Work', dstFolder: 'Work', uid: 11, keepFmd5: false, flags: []}],
    'the healed copy was renamed in place too');
  assert.equal(store.saved[0].folders['Work'].messages[11].msgid, m5,
    'the sweep-kept copy\'s identity reaches the snapshot');
  assert.ok(moveLogs.some(l => l.content.includes('moved copy kept: INBOX/5 → Work/11 (no refetch)')),
    'the heal replay keeps the copy with the same narration');
}

// ---- scenario N: native move + scoped run — mail must not return as new ----
// The bug: done OUTSIDE this client (another device moving INBOX mail to
// Trash, or deleting it), a native move leaves the snapshot's uid gone from
// the server while the destination folder was never surveyed. If a SCOPED
// run (a dirty-dir or badge sweep — only: 'INBOX') lands in between, its
// snapshot rewrite used to drop that uid from K: the next FULL run then saw
// no lost snapshot uids anywhere, skipped msgid mining entirely, and pulled
// the moved copy as a plain fresh arrival — "the mail returns as new".
// The scoped run now CARRIES lost-uid records forward, so the full run
// still mines, matches by msgid, and reconciles destination-side with the
// server's own flags instead of a blind re-pull.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    // uid 5 left INBOX on the server (native move); m5 lives in Trash as
    // fresh uid 2, READ there by the client that moved it
    ['INBOX', dirState(1000, 9, [[7, 'm7']])],
    ['Trash', {status: {folder: 'x', exists: true, uidvalidity: 3000, uidnext: 3},
      rows: new Map([[2, {flags: ['\\Seen'], subject: 'm5', from: null, date: null, size: rawOf('m5').length}]]),
      raws: new Map([[2, rawOf('m5')]])}]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }},
      'Trash': {uidvalidity: 3000, uidnext: 3, messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7')),
      fileEntry(makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')}),
        5, md5hex('INBOX'), rawOf('m5'))
    ])],
    ['Trash', listing([])]
  ]);

  // run 1: a scoped run over the dirty INBOX dir
  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server), store, {log: quietLog, only: 'INBOX'});
  const {summary} = await engine.run({dry: false});
  assert.equal(summary.failed, 0, 'the scoped run is clean');

  // THE regression: the snapshot keeps the moved-away uid + its identity
  const committed = store.saved[0];
  assert.equal(committed.folders['INBOX'].messages[5].msgid, m5,
    'the natively moved uid stays in the snapshot until a full run traces it');

  // run 2: the next FULL run must mine Trash's fresh uid, match it to the
  // carried record, and reconcile — a pull (the local copy was purged as
  // stale) that PRESERVES the moved copy's read state, never a re-fetch
  // without identity
  const engine2 = createSync(mockMail(server), store, {log: quietLog});
  store.saved.length = 0;
  const {summary: s2} = await engine2.run({dry: false});
  assert.equal(s2.failed, 0, 'the full run is clean');
  assert.equal(s2.localMoves, 1,
    'the moved copy reconcile = a relocate by msgid (no re-download): ' + JSON.stringify(s2));
  assert.deepStrictEqual(store.moves, [
    {srcFolder: 'INBOX', dstFolder: 'Trash', uid: 2, keepFmd5: false, flags: null}
  ], 'the copy was renamed into Trash as its fresh uid');
  // and the carried record is consumed: no stale entries left behind
  assert.ok(!store.saved[0].folders['INBOX']?.messages[5],
    'the carried record is cleaned by the full run\'s rewrite');
}

// ---- scenario O: ENVELOPE adoption — mining without raw downloads ----------
// The survey's summaries fetch already carries each row's ENVELOPE message-id
// (rowsFor keeps it as `msgid`). A fresh uid whose survey row has that
// identity must be classified WITHOUT a mining download: the cross-folder
// move detection runs on the adopted identity alone, and only headerless
// mail (the sha256-of-raw fallback) still costs a raw fetch. Modeled on
// scenario N's run 2 (a full run after a native move done on another
// device) — but the moved copy's fresh uid carries its ENVELOPE messageId
// in the survey, so the run downloads nothing.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    // uid 5 left INBOX on the server; m5 lives in Trash as fresh uid 2,
    // READ there by the client that moved it — its ENVELOPE messageId is
    // exactly the identity the snapshot knows
    ['INBOX', dirState(1000, 9, [[7, 'm7']])],
    ['Trash', {status: {folder: 'x', exists: true, uidvalidity: 3000, uidnext: 3},
      rows: new Map([[2, {flags: ['\\Seen'], subject: 'm5', from: null, date: null, size: rawOf('m5').length, messageId: m5}]]),
      raws: new Map([[2, rawOf('m5')]])}]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }},
      'Trash': {uidvalidity: 3000, uidnext: 3, messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7')),
      fileEntry(makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')}),
        5, md5hex('INBOX'), rawOf('m5'))
    ])],
    ['Trash', listing([])]
  ]);

  const store = mockStore(snapshot, listings);
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: quietLog});
  const {plan, summary} = await engine.plan();

  const relocations = plan.ops.filter(o => o.kind === 'relocate');
  assert.equal(relocations.length, 1,
    'the server-side move is still detected: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(relocations[0].toFolder, 'Trash');
  assert.equal(relocations[0].toUid, 2);
  assert.equal(relocations[0].msgid, m5, 'the identity is the ENVELOPE-adopted one');
  assert.equal(mail.fetches, 0,
    'no mining raw was downloaded — the survey ENVELOPE identity sufficed');

  // and apply() completes the reconcile without touching the network either
  const {summary: s2} = await engine.run({dry: false});
  assert.equal(s2.failed, 0, 'the run is clean: ' + JSON.stringify(s2));
  assert.deepStrictEqual(store.moves, [
    {srcFolder: 'INBOX', dstFolder: 'Trash', uid: 2, keepFmd5: false, flags: null}
  ], 'the copy was renamed into Trash as its fresh uid');
  assert.equal(mail.fetches, 0, 'apply added no raw download either');
}

// ---- scenario O2: headerless fresh mail is still raw-mined -----------------
// A fresh uid whose ENVELOPE message-id is absent (no Message-ID header —
// identity is the sha256-of-raw fallback) cannot be adopted from the survey:
// it must still cost one mining download so cross-folder detection keeps
// working for such mail.
{
  const m7 = await idOf('m7');
  const headerless = enc.encode('From: a@b.c\r\nSubject: t\r\n\r\nbody\r\n');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7']])],
    ['Trash', {status: {folder: 'x', exists: true, uidvalidity: 3000, uidnext: 3},
      rows: new Map([[2, {flags: [], subject: null, from: null, date: null, size: headerless.length, messageId: null}]]),
      raws: new Map([[2, headerless]])}]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: await idOf('m5'), flags: []}, 7: {msgid: m7, flags: []}
      }},
      'Trash': {uidvalidity: 3000, uidnext: 3, messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7')),
      fileEntry(makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')}),
        5, md5hex('INBOX'), rawOf('m5'))
    ])],
    ['Trash', listing([])]
  ]);

  const mail = mockMail(server);
  const engine = createSync(mail, mockStore(snapshot, listings), {log: quietLog});
  const {plan, summary} = await engine.plan();
  assert.equal(plan.ops.filter(o => o.kind === 'relocate').length, 0,
    'a headerless fresh uid matches nothing: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(mail.fetches, 1,
    'the headerless fresh uid was still raw-mined (sha256 fallback needs the bytes)');
}

// ---- scenario: the folder ignore list --------------------------------------
// Ignored folders (job-carried `ignores`) are never surveyed, planned or
// applied — their local mirror copies stay untouched, their snapshot entries
// carry forward through full-run commits, and a scoped run onto one stands
// down. Subtree rule: ignoring "Zoo" covers "Zoo.Sub"; the exact entry
// "Work.Sub" ignores only that folder, not its parent.
{
  const i1 = await idOf('i1');
  const z5 = await idOf('z5');
  const zs1 = await idOf('zs1');
  const w1 = await idOf('w1');
  const ws1 = await idOf('ws1');
  const server = new Map([
    ['INBOX', dirState(1000, 2, [[1, 'i1']])],
    ['Zoo', dirState(2000, 2, [[1, 'z1']])],
    ['Zoo.Sub', dirState(3000, 2, [[1, 'zs1']])],
    ['Work', dirState(4000, 2, [[1, 'w1']])],
    ['Work.Sub', dirState(5000, 2, [[1, 'ws1']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 2, messages: {}},
      'Zoo': {uidvalidity: 2000, uidnext: 2, messages: {5: {msgid: z5, flags: []}}},
      'Zoo.Sub': {uidvalidity: 3000, uidnext: 2, messages: {1: {msgid: zs1, flags: []}}},
      'Work': {uidvalidity: 4000, uidnext: 2, messages: {1: {msgid: w1, flags: []}}},
      'Work.Sub': {uidvalidity: 5000, uidnext: 2, messages: {1: {msgid: ws1, flags: []}}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([])],
    ['Zoo', listing([
      fileEntry('f5', 5, md5hex('Zoo'), rawOf('z5'))
    ])],
    ['Zoo.Sub', listing([
      fileEntry('f1', 1, md5hex('Zoo.Sub'), rawOf('zs1'))
    ])],
    ['Work', listing([
      fileEntry('f1', 1, md5hex('Work'), rawOf('w1'))
    ])],
    ['Work.Sub', listing([
      fileEntry('f1', 1, md5hex('Work.Sub'), rawOf('ws1'))
    ])]
  ]);
  const ignores = ['Zoo', 'Work.Sub'];

  // 1. the plan: only INBOX's new mail is pulled — the ignored folders
  //    contribute NOTHING, and their kept local copies never classify as
  //    dropLocal (a kept mirror with a snapshot entry would otherwise be
  //    read as "server folder gone" and destroyed behind the dir-drop gate)
  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server), store,
    {log: quietLog, ignores});
  const {plan} = await engine.plan();
  assert.deepEqual(plan.ops.map(o => `${o.kind}:${o.folder}`), ['pull:INBOX'],
    'only the un-ignored folder diffs: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.ok(!plan.warnings.some(w => w.includes('never uploaded')),
    'no kept-copy warning: ' + JSON.stringify(plan.warnings));

  // 2. the commit: an ignored folder's snapshot entry CARRIES FORWARD
  //    through the full run's rewrite — the un-ignore diff baseline
  await engine.run({dry: false});
  const committed = store.saved[0];
  assert.equal(committed.folders['INBOX'].messages[1].msgid, i1,
    'the surveyed folder commits its fresh state');
  assert.equal(committed.folders['Zoo'].messages[5].msgid, z5,
    'the ignored folder\'s snapshot entry survives the commit');
  assert.equal(committed.folders['Work.Sub'].messages[1].msgid, ws1,
    'the exactly-ignored folder\'s snapshot entry survives the commit');
  assert.ok(committed.folders['Work']?.messages[1],
    'the surveyed (not ignored) folder still commits');

  // 3. the scoped run: a dir-scoped job onto an ignored folder syncs
  //    nothing and says so
  const lines = [];
  const scoped = createSync(mockMail(server), mockStore(snapshot, listings), {
    log: line => lines.push(line),
    only: 'Zoo',
    ignores
  });
  const {plan: scopedPlan} = await scoped.run({dry: true});
  assert.deepEqual(scopedPlan.ops, [],
    'the ignored folder\'s scoped run plans nothing');
  assert.ok(lines.some(l => String(l.content).includes('on the ignore list')),
    'the stand-down is narrated: ' + JSON.stringify(lines));
}

// ---- scenario G: a core build without MOVE latches the prefs once ---------
// The pending-move replay fails with the definitive build error ("does not
// support MOVE") on EVERY run — the old behavior re-planned the same doomed
// moveServer op forever and the scheduler re-armed the dirty alarm every
// delay. The failed op now pins moveSupported:false in the account prefs,
// so the NEXT plan routes pending moves through the append+delete fallback.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Silent.Broken Links', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Silent.Broken Links': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([])],
    ['Silent.Broken Links', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const prefs = {};
  const store = mockStore(snapshot, listings, '/', false, prefs);
  const engine = createSync(mockMail(server, {
    failMove: true,
    moveError: 'moveTo: mail core build does not support MOVE; rebuild rust-client with move_messages export'
  }), store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 1, 'the doomed moveServer op still fails this run');
  assert.equal(summary.moveServer, 0, 'the failed MOVE is not counted as done');
  assert.equal(prefs.moveSupported, false,
    'the definitive build error latched moveSupported:false');
  assert.deepEqual(store.moves, [], 'no local rename happened on a failed MOVE');
  assert.equal(store.saved.length, 0, 'snapshot NOT committed');

  // a transient-looking move failure must NOT latch: the account keeps
  // replaying server MOVEs after a one-off hiccup
  const prefs2 = {};
  const engine2 = createSync(mockMail(server, {
    failMove: true,
    moveError: 'mock-fs: connection reset mid-move'
  }), mockStore(snapshot, listings, '/', false, prefs2), {log: quietLog});
  await engine2.run({dry: false});
  assert.ok(!('moveSupported' in prefs2),
    'a transient move failure does not disable MOVE');
}

// ---- scenario H: the latched fallback replays the move WITHOUT MOVE -------
// With moveSupported:false the same pending-move state plans ONE moveServer
// op flagged as the append+delete fallback: the marker's bytes upload into
// the destination, the source uid is deleted, and the kept marker pairs with
// the fresh destination uid and renames in place — the same end state a
// server MOVE produces, with no re-download and no dirty-report loop.
{
  const m5 = await idOf('m5');
  // fresh state per engine: plan() stamps `claimed` on the listing
  // entries it consumes, so the dry engine and the run engine must not
  // share one listings object
  const freshServer = () => new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Silent.Broken Links', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Silent.Broken Links': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const freshListings = () => new Map([
    ['INBOX', listing([])],
    ['Silent.Broken Links', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  // the dry plan alone shows the fallback shape
  const dryStore = mockStore(snapshot, freshListings(), '/', false, {moveSupported: false});
  const dryEngine = createSync(mockMail(freshServer()), dryStore, {log: quietLog});
  const {plan: dryPlan} = await dryEngine.plan();
  assert.deepEqual(dryPlan.ops.map(o => o.kind), ['moveServer'],
    'one server-move op: ' + JSON.stringify(dryPlan.ops.map(describeOp)));
  assert.equal(dryPlan.ops[0].fallback, true,
    'the move rides the append+delete fallback: ' + describeOp(dryPlan.ops[0]));

  // the full run completes the move: upload + source delete + in-place rename
  const server = freshServer();
  const store = mockStore(snapshot, freshListings(), '/', false, {moveSupported: false});
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the fallback run is clean');
  assert.equal(summary.serverMoves, 1, 'the fallback counts as a server move');
  assert.deepEqual(mail.deletes, [{folder: 'INBOX', uids: [5]}],
    'the source uid was deleted on the server');
  assert.ok(!server.get('INBOX').rows.has(5),
    'the message left its source folder');
  assert.ok(server.get('Silent.Broken Links').rows.has(11),
    'the appended copy landed in the destination (fresh uid 11)');
  assert.equal(server.get('Silent.Broken Links').raws.get(11).length,
    rawOf('m5').length, 'the uploaded bytes are the marker file\'s bytes');
  assert.deepEqual(store.moves, [{
    srcFolder: 'Silent.Broken Links', dstFolder: 'Silent.Broken Links',
    uid: 11, keepFmd5: false, flags: []
  }], 'the kept marker paired with the fresh uid and renamed in place');
  assert.equal(summary.keptLocalMoves, 1, 'the copy was kept (no re-download)');
  assert.equal(mail.fetches, 0, 'no message was re-fetched');
  assert.equal(mail.windows, 1,
    'ONE delta window (the destination\'s fresh-uid region) — the surveys ' +
    'ran flag-only, no envelope sweep of either folder');
  assert.equal(mail.flagsCalls, 1,
    'one flag-only sweep for INBOX — the empty destination skips the sweep');
  assert.equal(summary.warnings, 0, 'no unmatched-marker warning');
  assert.equal(store.saved.length, 1, 'the snapshot committed');
  assert.equal(store.saved[0].folders['Silent.Broken Links'].messages[11].msgid, m5,
    'the snapshot carries the moved message under its fresh uid');
}

// ---- scenario H2: the fallback's append already landed — never re-upload ---
// A previous run's fallback append hit the server while its tagged response
// was lost, and the run died before the delete half (snapshot uncommitted):
// the server already serves the message in the destination (fresh uid 11),
// the source uid is still there, the marker is still on disk. The plan must
// recognize the half-applied move through the destination's mined identity
// and downgrade to purgeLocal (stale marker) + approved deleteServer (the
// move's source delete) — an APPEND here would DUPLICATE the message on the
// server, and both copies would be committed forever (the facade's in-run
// no-replay cannot help across runs: this run re-plans the op from scratch).
{
  const m5 = await idOf('m5');
  // fresh state per engine: plan() stamps `claimed` on the listing
  // entries it consumes, so the dry engine and the run engine must not
  // share one listings object
  const freshServer = () => new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    // uid 11 = the earlier run's landed append, fresh to the snapshot
    ['Silent.Broken Links', dirState(2000, 12, [[11, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Silent.Broken Links': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const freshListings = () => new Map([
    ['INBOX', listing([])],
    ['Silent.Broken Links', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  // the dry plan alone shows the downgrade
  const dryStore = mockStore(snapshot, freshListings(), '/', false, {moveSupported: false});
  const dryEngine = createSync(mockMail(freshServer()), dryStore, {log: quietLog});
  const {plan: dryPlan} = await dryEngine.plan();
  assert.deepEqual(dryPlan.ops.map(o => o.kind), ['purgeLocal', 'deleteServer', 'pull'],
    'no upload op — the move is already half-applied: ' +
    JSON.stringify(dryPlan.ops.map(describeOp)));
  assert.equal(dryPlan.ops[1].approved, true,
    'the source delete carries the replayed-move authority (no purge gate): ' +
    describeOp(dryPlan.ops[1]));
  assert.equal(dryPlan.ops[0].entry.fileName, interloperName,
    'the stale marker is the purged file');

  // the full run completes the move WITHOUT a second append
  const server = freshServer();
  const store = mockStore(snapshot, freshListings(), '/', false, {moveSupported: false});
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(mail.uploads, [],
    'the destination was NEVER uploaded to — no duplicate APPEND');
  assert.deepEqual(mail.deletes, [{folder: 'INBOX', uids: [5]}],
    'the source uid was deleted on the server');
  assert.ok(!server.get('INBOX').rows.has(5),
    'the message left its source folder');
  assert.equal(server.get('Silent.Broken Links').rows.size, 1,
    'the destination still holds exactly ONE copy of the message');
  assert.ok(server.get('Silent.Broken Links').rows.has(11),
    'the landed copy keeps its uid (nothing re-uploaded beside it)');
  assert.equal(store.removed.length, 1,
    'the stale marker left the disk (the canonical copy arrives with the pull)');
  assert.equal(mail.fetches, 1,
    'one download: the mined raw rides the raws cache into the arrival pull');
  assert.deepEqual(store.written, [{
    folder: 'Silent.Broken Links', uid: 11, flags: [], bytes: rawOf('m5').length, fmd5: null
  }], 'the canonical destination copy was pulled under its own uid');
  assert.equal(store.saved.length, 1, 'the snapshot committed');
  assert.equal(store.saved[0].folders['Silent.Broken Links'].messages[11].msgid, m5,
    'the snapshot tracks the half-applied move\'s landed copy');
}

// ---- scenario H3: the same guard for the REAL-MOVE replay ------------------
// A server can also half-land a move without the capability: the wasm core
// falls back to COPY+\Deleted+EXPUNGE when MOVE is not advertised, and an
// ambiguous COPY failure (response lost after the server applied it) leaves
// the destination holding the copy while the replay is planned as a real
// MOVE again (moveSupported is only latched for the definitive missing-
// export error). The served-check must downgrade this shape too — no second
// COPY/MOVE, the stale marker purged, the source deleted.
{
  const m5 = await idOf('m5');
  const freshServer = () => new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Silent.Broken Links', dirState(2000, 12, [[11, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Silent.Broken Links': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const freshListings = () => new Map([
    ['INBOX', listing([])],
    ['Silent.Broken Links', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  // no prefs latch (moveSupported unset): the MOVE replay path is live —
  // and the guard still downgrades it
  const dryStore = mockStore(snapshot, freshListings());
  const dryEngine = createSync(mockMail(freshServer()), dryStore, {log: quietLog});
  const {plan: dryPlan} = await dryEngine.plan();
  assert.deepEqual(dryPlan.ops.map(o => o.kind), ['purgeLocal', 'deleteServer', 'pull'],
    'a real MOVE replay that already half-landed downgrades the same way: ' +
    JSON.stringify(dryPlan.ops.map(describeOp)));
  assert.ok(!dryPlan.ops.some(o => o.kind === 'moveServer'),
    'no second MOVE/COPY is planned');
  assert.equal(dryPlan.ops[1].approved, true,
    'the source delete rides the replayed-move authority');

  const server = freshServer();
  const store = mockStore(snapshot, freshListings());
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(mail.uploads, [], 'nothing was APPENDed');
  assert.equal(mail.moves.length, 0, 'no server MOVE was sent');
  assert.deepEqual(mail.deletes, [{folder: 'INBOX', uids: [5]}],
    'only the source delete went out');
  assert.equal(server.get('Silent.Broken Links').rows.size, 1,
    'the destination still holds exactly ONE copy');
}

// ---- post-apply sweep derivation ------------------------------------------
// The old shape re-swept the WHOLE uid space of every folder after apply.
// The post pass now derives most of its state from the pre-survey rows plus
// this run's own ops, guarded by two free SELECT counters (uidnext only
// grows via APPEND, exists only shrinks via EXPUNGE) — either tripping
// falls back to the honest full sweep.

// ---- scenario P1: steady state — the post pass sweeps NOTHING -------------
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);

  const mail = mockMail(server);
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the steady-state run is clean');
  assert.equal(mail.windows, 0,
    'flag-only survey (no envelope window), ZERO post-apply windows');
  assert.equal(mail.flagsCalls, 1, 'one flag-only sweep for INBOX');
  assert.equal(mail.fetches, 0, 'nothing was re-fetched');
  assert.equal(store.saved.length, 1, 'the snapshot committed');
  assert.deepEqual(Object.keys(store.saved[0].folders.INBOX.messages), ['5', '7'],
    'the snapshot is unchanged');
}

// ---- scenario P2: an append op → exactly ONE delta window ------------------
// The uploaded message's fresh uid (server-assigned) is discovered by a
// sweep of just the fresh-uid region, and the canonical copy is re-pulled
// as an arrival (the same post-pull the full sweep used to trigger).
{
  const m9 = await idOf('m9');
  const m20 = await idOf('m20');
  const server = new Map([
    ['INBOX', dirState(1000, 10, [[9, 'm9']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 10, messages: {
        9: {msgid: m9, flags: []}
      }}
    }
  };
  const dupName = makeFilename('INBOX', 9, [], {unique: 'dup1', fmd5: md5hex('INBOX')});
  const loser = fileEntry(dupName, 9, md5hex('INBOX'), rawOf('m20'));
  const listings = new Map([
    ['INBOX', listing([fileEntry('f9', 9, md5hex('INBOX'), rawOf('m9'))])]
  ]);
  listings.get('INBOX').excluded.push(loser);

  const mail = mockMail(server);
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the append run is clean');
  assert.equal(summary.pushed, 1, 'the upload happened');
  assert.equal(mail.windows, 1,
    'ONE delta window over [10, 11) — the pre-survey ran flag-only: ' + mail.windows);
  assert.equal(mail.flagsCalls, 1, 'one flag-only sweep for INBOX');
  assert.equal(mail.fetches, 1,
    'the uploaded copy is re-pulled once (the canonical post-pull)');
  const msgs = store.saved[0].folders.INBOX.messages;
  assert.equal(msgs[9]?.msgid, m9, 'the tracked message keeps its record');
  assert.equal(msgs[10]?.msgid, m20,
    'the uploaded message\'s fresh uid reached the snapshot');
}

// ---- scenario P3: flagsServer — folded into the snapshot, zero windows -----
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }}
    }
  };
  // the local file carries \\Seen where the snapshot says plain: a local
  // flag edit → pushed to the server as a flagsServer op
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5'), ['\\Seen'])
    ])]
  ]);

  const mail = mockMail(server);
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the flags run is clean');
  assert.equal(summary.serverFlagChanges, 1, 'the STORE happened');
  assert.deepEqual(mail.marks, [{folder: 'INBOX', uid: 5, add: ['\\Seen'], remove: []}],
    'the server saw the flag edit');
  assert.equal(mail.windows, 0,
    'flag-only survey, ZERO post-apply windows (flagsServer folds into the derived rows)');
  assert.equal(mail.flagsCalls, 1, 'one flag-only sweep for INBOX');
  assert.deepEqual(store.saved[0].folders.INBOX.messages[5].flags, ['\\Seen'],
    'the snapshot folded this run\'s own STORE into the derived rows');
}

// ---- scenario P4: a third-party APPEND mid-run → honest full re-sweep ------
// Another client appends a message between the pre-survey and the post
// pass: uidnext moves beyond this run's own appends, the invariant trips,
// and the post pass re-sweeps the whole folder — the arrival is pulled
// exactly as the full-sweep shape always did.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const m10 = await idOf('m10');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);

  const mail = mockMail(server);
  const baseListFlags = mail.listFlags.bind(mail);
  let sweeps = 0;
  mail.listFlags = async opts => {
    const rows = await baseListFlags(opts);
    if (++sweeps === 1) {
      // a third-party client appends right after the pre-survey flag sweep
      const dir = server.get('INBOX');
      dir.raws.set(10, rawOf('m10'));
      dir.rows.set(10, {flags: [], subject: m10, from: null, date: null,
        size: rawOf('m10').length});
      dir.status.uidnext = 11;
      dir.status.exists = dir.rows.size;
    }
    return rows;
  };
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.equal(mail.windows, 1,
    'the tripped invariant fell back to a full post sweep: ' + mail.windows);
  assert.equal(mail.flagsCalls, 1, 'the pre-survey ran flag-only');
  assert.equal(mail.fetches, 1, 'the third-party arrival was pulled');
  const msgs = store.saved[0].folders.INBOX.messages;
  assert.deepEqual(Object.keys(msgs).sort(), ['10', '5', '7'],
    'the snapshot describes all three server rows');
  assert.equal(msgs[10].msgid, m10, 'the arrival keeps its identity');
}

// ---- scenario P5: a third-party EXPUNGE mid-run → honest full re-sweep -----
// Another client deletes a message between the pre-survey and the post
// pass: exists drops beyond this run's own removals, the invariant trips,
// and the post pass re-sweeps — the snapshot drops the vanished uid exactly
// as the full-sweep shape always did.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);

  const mail = mockMail(server);
  const baseListFlags = mail.listFlags.bind(mail);
  let sweeps = 0;
  mail.listFlags = async opts => {
    const rows = await baseListFlags(opts);
    if (++sweeps === 1) {
      // a third-party client expunges uid 7 right after the pre-survey
      // flag sweep
      const dir = server.get('INBOX');
      dir.rows.delete(7);
      dir.raws.delete(7);
      dir.status.exists = dir.rows.size;
    }
    return rows;
  };
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.equal(mail.windows, 1,
    'the tripped invariant fell back to a full post sweep: ' + mail.windows);
  assert.equal(mail.flagsCalls, 1, 'the pre-survey ran flag-only');
  assert.deepEqual(Object.keys(store.saved[0].folders.INBOX.messages), ['5'],
    'the snapshot dropped the uid the server no longer serves');
}

// ---- scenario P2: a truncated flag-only response → the full sweep ---------
// A malformed/partial server response (the first flag window is short one
// row) must never reach the classifier: a uid missing from the sweep reads
// as expunged and plans purges/deletes from the gap before the post-apply
// invariant ever runs. The sweep's row count must equal SELECT's EXISTS —
// the mismatch falls back to the honest full envelope sweep instead, and
// the run stays non-destructive (no purgeLocal, no deleteServer).
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);

  const mail = mockMail(server);
  const baseListFlags = mail.listFlags.bind(mail);
  let sweeps = 0;
  mail.listFlags = async opts => {
    const rows = await baseListFlags(opts);
    if (++sweeps === 1) {
      // a truncated/garbled response: uid 7 missing from the window the
      // sweep believes fully covers [1, uidnext)
      return rows.filter(r => r.uid !== 7);
    }
    return rows;
  };
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.equal(mail.flagsCalls, 1, 'the survey ran flag-only exactly once');
  assert.equal(mail.windows, 1,
    'the count mismatch fell back to the full envelope sweep: ' + mail.windows);
  assert.deepEqual(mail.deletes, [],
    'no deleteServer planned from the truncated sweep');
  assert.deepEqual(store.removed, [],
    'no purgeLocal planned from the truncated sweep');
  assert.deepEqual(
    Object.keys(store.saved[0].folders.INBOX.messages).sort(), ['5', '7'],
    'the snapshot keeps both live uids');
}

// ---- scenario C1: CONDSTORE skip — an unchanged folder costs NO calls ------
// The snapshot carries the folder's PRE-survey HIGHESTMODSEQ (RFC 7162) and
// the server still reports the same value, uidnext and EXISTS: the folder is
// exactly what the last committed run left it. The survey derives its server
// rows from the snapshot — zero flag fetches, zero envelope windows, zero
// downloads — and the commit persists the same modseq, so the next run skips
// again until anything (this engine or another client) touches the folder.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']], '100')]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, highestModSeq: '100', messages: {
        5: {msgid: m5, flags: [], size: rawOf('m5').length},
        7: {msgid: m7, flags: [], size: rawOf('m7').length}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);

  const mail = mockMail(server);
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {plan, summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the skip run is clean');
  assert.deepEqual(plan.ops, [], 'nothing to do');
  assert.equal(mail.flagsCalls, 0, 'the skip fired: zero flag fetches');
  assert.equal(mail.windows, 0, 'zero envelope windows');
  assert.equal(mail.fetches, 0, 'zero downloads');
  const snap = store.saved[0].folders.INBOX;
  assert.equal(snap.highestModSeq, '100', 'the modseq persists');
  assert.equal(snap.messages[5].size, rawOf('m5').length, 'sizes ride the snapshot');
}

// ---- scenario C2: a local flag edit under the skip, and the next run -------
// Run 1: the skip fires (no server changes), the local \Seen edit plans a
// flagsServer STORE — the server modseq moves past the persisted value.
// Run 2: no skip — one flag sweep proves it, zero ops (server and local
// agree), and the FRESH pre-survey modseq commits, so run 3 skips again.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']], '100')]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, highestModSeq: '100', messages: {
        5: {msgid: m5, flags: [], size: rawOf('m5').length},
        7: {msgid: m7, flags: [], size: rawOf('m7').length}
      }}
    }
  };

  // run 1: skip + local \Seen edit on uid 7
  const listings1 = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'), ['\\Seen'])
    ])]
  ]);
  const mail1 = mockMail(server);
  const store1 = mockStore(snapshot, listings1);
  const engine1 = createSync(mail1, store1, {log: quietLog});
  const {plan: plan1, summary: summary1} = await engine1.run({dry: false});

  assert.equal(summary1.failed, 0, 'run 1 is clean');
  assert.deepEqual(plan1.ops.map(o => o.kind), ['flagsServer'],
    'the local edit pushes to the server: ' + JSON.stringify(plan1.ops.map(describeOp)));
  assert.equal(mail1.flagsCalls, 0, 'run 1 skipped the sweep');
  assert.deepEqual(mail1.marks, [{folder: 'INBOX', uid: 7, add: ['\\Seen'], remove: []}],
    'the STORE happened');
  // the mock bumped the server modseq; the snapshot keeps the PRE-survey one
  assert.equal(server.get('INBOX').status.highestModSeq, '101',
    'the STORE bumped the server modseq');
  assert.equal(store1.saved[0].folders.INBOX.highestModSeq, '100',
    'the snapshot commits the pre-survey modseq, not the post-apply one');
  assert.deepEqual(store1.saved[0].folders.INBOX.messages[7].flags, ['\\Seen'],
    'the derived rows folded the STORE');

  // run 2: the server's modseq moved past the snapshot's — one flag sweep
  const committed = store1.saved[0];
  const listings2 = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'), ['\\Seen'])
    ])]
  ]);
  const mail2 = mockMail(server);
  const store2 = mockStore(committed, listings2);
  const engine2 = createSync(mail2, store2, {log: quietLog});
  const {plan: plan2, summary: summary2} = await engine2.run({dry: false});

  assert.equal(summary2.failed, 0, 'run 2 is clean');
  assert.deepEqual(plan2.ops, [], 'server and local agree — nothing to do');
  assert.equal(mail2.flagsCalls, 1, 'run 2 paid exactly one flag sweep');
  assert.equal(mail2.windows, 0, 'no envelope window');
  assert.equal(store2.saved[0].folders.INBOX.highestModSeq, '101',
    'the fresh modseq commits — run 3 would skip again');
}

// ---- scenario C3: a third-party flag change is caught through the sweep ----
// Another client marked uid 5 read between the runs: the server modseq
// moved, the skip cannot fire, and the flag sweep sees \Seen where the
// snapshot says plain — a reflag op renames the local copy.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']], '100')]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, highestModSeq: '100', messages: {
        5: {msgid: m5, flags: [], size: rawOf('m5').length},
        7: {msgid: m7, flags: [], size: rawOf('m7').length}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);

  // a third-party client marked uid 5 read and bumped the modseq
  const dir = server.get('INBOX');
  dir.rows.get(5).flags = ['\\Seen'];
  dir.status.highestModSeq = '101';

  const mail = mockMail(server);
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {plan, summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(plan.ops.map(o => o.kind), ['reflag'],
    'the server flag change lands locally: ' + JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(mail.flagsCalls, 1, 'one flag sweep — the skip could not fire');
  assert.equal(mail.windows, 0, 'no envelope window needed');
  assert.deepEqual(store.saved[0].folders.INBOX.messages[5].flags, ['\\Seen'],
    'the snapshot carries the server\'s flags');
}

// ---- scenario C4: carried records never let the skip fire ------------------
// A scoped run carried a lost-uid record forward (a native move another
// client made — see scenario O). The entry's uidnext/EXISTS can still match
// a quiet server, so the skip MUST be gated on the carried stamp: the next
// FULL run has to sweep (and mine) to trace the move by msgid — the skip
// would freeze the carried record forever.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    // uid 5 left INBOX on the server (native move); m5 lives in Trash as
    // fresh uid 2, READ there by the client that moved it
    ['INBOX', dirState(1000, 9, [[7, 'm7']], '100')],
    ['Trash', {status: {folder: 'x', exists: true, uidvalidity: 3000, uidnext: 3, highestModSeq: '200'},
      rows: new Map([[2, {flags: ['\\Seen'], subject: 'm5', from: null, date: null, size: rawOf('m5').length}]]),
      raws: new Map([[2, rawOf('m5')]])}]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, highestModSeq: '100', carried: 1, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }},
      'Trash': {uidvalidity: 3000, uidnext: 3, highestModSeq: '200', messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7')),
      fileEntry(makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')}),
        5, md5hex('INBOX'), rawOf('m5'))
    ])],
    ['Trash', listing([])]
  ]);

  const mail = mockMail(server);
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the tracing run is clean');
  assert.equal(summary.localMoves, 1,
    'the carried record was traced: the move reconciled by msgid');
  assert.equal(mail.flagsCalls, 2,
    'no skip fired (the carried entry must sweep): INBOX + Trash swept');
  assert.equal(mail.fetches, 1, 'only Trash/2\'s raw was mined — no re-download');
  assert.ok(!store.saved[0].folders.INBOX?.messages[5],
    'the carried record is consumed');
  assert.ok(!store.saved[0].folders.INBOX.carried,
    'the carried stamp is gone once nothing is carried');
}

// ---- scenario C5: a core without the flags fetch sweeps envelopes ----------
// An older wasm build (no fetch_flags export) must behave exactly like the
// pre-incremental engine: the facade's listFlags answers null, the survey
// falls back to the full envelope sweep, and the run result is identical.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);

  const mail = mockMail(server, {noFlagsFetch: true});
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the fallback run is clean');
  assert.equal(mail.flagsCalls, 0, 'the facade reported the core as incapable');
  assert.equal(mail.windows, 1, 'one full envelope sweep — the old behavior');
  assert.deepEqual(Object.keys(store.saved[0].folders.INBOX.messages).sort(), ['5', '7'],
    'the snapshot is unchanged');
}

// ---- scenario R1: incremental survey + new mail still routes --------------
// A committed snapshot exists (run 1 clean, no filters). New mail arrives
// (uid 9, subject matches the filter). Run 2 runs with a route finder:
// the survey's tier-2 flag sweep covers the known region, the fresh uid
// region is envelope-fetched, and the new message must be ROUTED into
// Work — exactly like a first-sync pull. Regression guard for the
// incremental survey (flag-only sweeps + CONDSTORE skip): the cheap
// paths must never hide fresh INBOX mail from the pull-time router.
{
  const known1 = await idOf('k1');
  const server = new Map([
    ['INBOX', {
      status: {folder: 'x', exists: 2, uidvalidity: 1000, uidnext: 10, highestModSeq: '101'},
      rows: new Map([
        [5, {flags: ['\\Seen'], subject: 'k1', from: null, date: null, size: rawOf('k1').length}],
        [9, {flags: [], subject: 'routed', from: null, date: null, size: rawOfSubject('r9', 'routed').length}]
      ]),
      raws: new Map([
        [5, rawOf('k1')],
        [9, rawOfSubject('r9', 'routed')]
      ])
    }],
    ['Work', dirState(2000, 2, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 9, highestModSeq: '100', messages: {
        5: {msgid: known1, flags: ['\\Seen'], size: rawOf('k1').length}
      }},
      Work: {uidvalidity: 2000, uidnext: 2, messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([fileEntry('f5', 5, md5hex('INBOX'), rawOf('k1'), ['\\Seen'])])],
    ['Work', listing([])]
  ]);
  const store = mockStore(snapshot, listings);
  const mail = mockMail(server);
  const engine = createSync(mail, store,
    {log: quietLog, route: raw => routeMessage(raw, {
      filters: [MOVE_TO_WORK], accountId: null
    })});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the incremental run is clean');
  assert.deepEqual(
    store.written.map(w => [w.folder, w.uid, w.fmd5 === md5hex('INBOX') ? 'SOURCE' : 'own']),
    [['Work', 9, 'SOURCE']],
    'the fresh uid under the flag-only survey still routes into Work: ' +
    JSON.stringify(store.written));
  assert.ok(mail.flagsCalls >= 1,
    'the survey actually took the incremental path (flag fetch(es) issued)');
  assert.deepEqual(engine.routeStats(), {moved: 1, kept: 0, unmatched: 0, failed: 0},
    'route counters: 1 move under the incremental survey');
  assert.deepEqual([...engine.landedInboxUids()], [9],
    'the routed pull is "received" for the post-sync pass');
  const snap = store.saved[0];
  assert.equal(snap.folders.INBOX.messages[9].msgid, await idOf('r9'),
    'the snapshot keeps the server-row identity (INBOX/uid 9)');
  assert.equal(snap.folders.INBOX.highestModSeq, '101',
    "the pre-survey modseq persists for the next run's CONDSTORE probe");
}

// ---- scenario T1: a purge landing mid-chunk must not be re-written ---------
// The user deletes a message WHILE the run applies its pulls: the client's
// purge writes the durable tombstone during the chunk's network fetch —
// after the chunk-boundary reload, before the writes. The old engine
// checked only in-memory maps loaded at the boundary, so the write
// re-created the file and the deleted mail returned before the run ended.
// The write phase now re-reads the tombstone file after the fetches, the
// skip keeps the row's identity for the commit, and the next run plans the
// gated deleteServer instead of a pull.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {}}}
  };
  const listings = new Map([['INBOX', listing([])]]);

  const mail = mockMail(server);
  const store = mockStore(snapshot, listings);
  // the user's purge lands while the chunk's FETCH is in flight — after
  // the boundary reload, before the writes (in the real extension the
  // fixed fs-event watcher is the instant path; this pins the boundary
  // fallback that must catch up before the first write)
  const baseReadMails = mail.readMails.bind(mail);
  mail.readMails = async uids => {
    const out = await baseReadMails(uids);
    await store.addTombstones([{folder: 'INBOX', uid: 5, msgid: m5,
      at: new Date().toISOString()}]);
    return out;
  };
  const lines = [];
  const engine = createSync(mail, store, {log: l => lines.push(l)});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(store.written.map(w => w.uid), [7],
    'the purged uid 5 is NOT re-written — only uid 7 lands: ' +
    JSON.stringify(store.written));
  assert.equal(summary.skipped, 1, 'the purge is accounted as a skip');
  assert.ok(lines.some(l => l.content.includes(
      'skipped pull INBOX/5: deleted locally (tombstone)')),
    'the skip is narrated');
  // the deleted mail stays deleted: the snapshot still records the server
  // row WITH its identity, so the next run classifies "in K, gone locally,
  // still on the server" → the gated deleteServer, never a re-pull
  const snap = store.saved[0];
  assert.equal(snap.folders.INBOX.messages[5].msgid, m5,
    'the skipped row keeps its identity for the next run');
  // and the tombstone survives the commit (the message is still on the
  // server under the same identity — the prune only clears resolved ones)
  assert.deepEqual(store.tomb.map(e => `${e.folder}/${e.uid}`), ['INBOX/5'],
    'the tombstone survives: the server copy is still there to guard');
}

// ---- scenario T2: a purged pending-move copy is not re-fetched -------------
// The replayed server MOVE assigns the moved message a FRESH uid, and the
// kept local copy is paired onto it. When the user purges that copy while
// the run applies (the client's purge tombstone keyed by the marker's
// source folder under its OLD uid), the pairing falls back — and the old
// fallback re-FETCHED the fresh uid, resurrecting the deleted mail before
// the run ended. The fallback now consults the tombstone (the per-folder
// post-apply reload keeps it fresh), pins the one unclaimed fresh uid, and
// the arrival branch skips the fetch — leaving the server copy for the
// next run's gated deleteServer.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const mail = mockMail(server);
  const store = mockStore(snapshot, listings);
  // the purge lands while the run replays the move: the marker file goes
  // (unreadable from here on) and the durable tombstone is written under
  // the marker's source folder with its OLD uid
  const baseMoveMail = mail.moveMail.bind(mail);
  const marker = listings.get('Work').interlopers[0];
  mail.moveMail = async (uid, mailbox) => {
    const fresh = await baseMoveMail(uid, mailbox);
    marker.raw = null;   // the file is gone: no size, no bytes to keep
    await store.addTombstones([{folder: 'INBOX', uid: 5, msgid: m5,
      at: new Date().toISOString()}]);
    return fresh;
  };
  const lines = [];
  const engine = createSync(mail, store, {log: l => lines.push(l)});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.equal(summary.serverMoves, 1, 'the pending move replayed on the server');
  assert.deepEqual(store.written, [],
    'the fresh uid is NOT re-fetched — the deleted mail never returns: ' +
    JSON.stringify(store.written));
  assert.deepEqual(store.moves, [], 'no blind pairing rename either');
  assert.equal(mail.fetches, 0,
    'the pairing veto skipped the download of the purged copy');
  assert.ok(lines.some(l => l.content.includes(
      'deleted locally (tombstone); the fresh uid is not re-fetched')),
    'the fallback names the tombstone instead of announcing a re-fetch');
  assert.ok(lines.some(l => l.content.includes(
      'skipped Work/11 (arrived): deleted locally (tombstone)')),
    'the arrival branch skips the pinned fresh uid');
  // the snapshot tracks the fresh uid (the server still serves it there),
  // so the NEXT run plans the gated deleteServer for the moved copy —
  // the local deletion wins through the gate, never a re-pull
  const snap = store.saved[0];
  assert.ok(snap.folders.Work.messages[11],
    'the fresh uid is in the snapshot — the next run sees the deletion diff');
}

// ---- scenario T3: a moved server identity keeps its tombstone ---------------
// The source uid can leave the server while the same message remains live
// under a fresh destination uid. Cleanup must follow msgid across folders;
// clearing on the missing source uid alone re-opens the resurrection window.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [])],
    ['Trash', dirState(2000, 10, [[9, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      Trash: {uidvalidity: 2000, uidnext: 9, messages: {}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([])],
    ['Trash', listing([])]
  ]);
  const tombstones = [{folder: 'INBOX', uid: 5, msgid: m5, uidvalidity: 1000}];
  const store = mockStore(snapshot, listings, '/', false, {}, [], tombstones);
  const engine = createSync(mockMail(server), store, {log: quietLog});
  const {summary} = await engine.run();

  assert.equal(summary.failed, 0);
  assert.deepEqual(store.written, [], 'the tombstoned identity is not written back locally');
  assert.equal(store.saved[0].folders.Trash.messages[9].msgid, m5);
  assert.deepEqual(store.tomb.map(e => `${e.folder}/${e.uid}`), ['INBOX/5'],
    'the message still exists as Trash/9, so its deletion identity survives');
}

// ---- scenario T4: client-approved purges bypass the headless gate -----------
// The native-save override and permanent-delete dialog already authorize the
// server purge. A second generic gate must not auto-decline it when no sync
// interface is open.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }}
    }
  };
  const listings = new Map([['INBOX', listing([])]]);
  const tombstones = [{
    folder: 'INBOX', uid: 5, msgid: m5, uidvalidity: 1000, approved: true
  }];
  const mail = mockMail(server);
  const store = mockStore(snapshot, listings, '/', false, {}, [], tombstones);
  const engine = createSync(mail, store, {
    log: quietLog,
    confirmPurge() { throw new Error('approved purge must not ask again'); }
  });
  const {summary} = await engine.run();

  assert.equal(summary.failed, 0);
  assert.equal(summary.serverDeletes, 1);
  assert.deepEqual(mail.deletes, [{folder: 'INBOX', uids: [5]}]);
  assert.deepEqual(store.tomb, [], 'the confirmed server deletion spends the tombstone');
}

// ---- scenario T5: a foreign marker never owns the holding folder's uid ------
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {INBOX: {uidvalidity: 1000, uidnext: 9, messages: {}}}
  };
  const listings = new Map([['INBOX', listing([])]]);
  const tombstones = [{
    folder: 'INBOX', uid: 5, msgid: '<foreign@example.com>', foreign: true, approved: true
  }];
  const mail = mockMail(server);
  const store = mockStore(snapshot, listings, '/', false, {}, [], tombstones);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run();

  assert.equal(summary.failed, 0);
  assert.deepEqual(mail.deletes, [], 'an unrelated INBOX/5 must not be purged');
  assert.deepEqual(store.written.map(write => write.uid), [5],
    'the real server message is still pulled normally');
}

// ---- scenario T6: a damaged deletion journal fails the sync closed ---------
{
  const server = new Map([['INBOX', dirState(1000, 9, [[5, 'm5']])]]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {INBOX: {uidvalidity: 1000, uidnext: 9, messages: {}}}
  };
  const store = mockStore(snapshot, new Map([['INBOX', listing([])]]));
  store.loadTombstones = async () => { throw new Error('invalid tombstone file'); };
  const engine = createSync(mockMail(server), store, {log: quietLog});
  await assert.rejects(engine.run(), /invalid tombstone file/);
  assert.deepEqual(store.written, [], 'no message is pulled from an unreadable journal');
  assert.deepEqual(store.saved, [], 'no snapshot is committed');
}

// ---- scenario T7: a purge landing during the write has its landing undone -
{
  const m5 = await idOf('m5');
  const server = new Map([['INBOX', dirState(1000, 9, [[5, 'm5']])]]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {INBOX: {uidvalidity: 1000, uidnext: 9, messages: {}}}
  };
  const store = mockStore(snapshot, new Map([['INBOX', listing([])]]));
  const write = store.writeMessage.bind(store);
  store.writeMessage = async (...args) => {
    const written = await write(...args);
    await store.addTombstones([{
      folder: 'INBOX', uid: 5, msgid: m5, uidvalidity: 1000,
      at: new Date().toISOString()
    }]);
    return written;
  };
  const engine = createSync(mockMail(server), store, {log: quietLog});
  const {summary} = await engine.run();

  assert.equal(summary.failed, 0);
  assert.equal(summary.skipped, 1);
  assert.equal(store.written.length, 1, 'the pull reached the write before the purge landed');
  assert.equal(store.removed.length, 1, 'the just-created file is removed again');
  assert.equal(store.removed[0].path, store.written[0].folder + '/cur/' + store.written[0].folder + '-5');
  assert.equal(store.saved[0].folders.INBOX.messages[5].msgid, m5);
  assert.deepEqual(store.tomb.map(entry => `${entry.folder}/${entry.uid}`), ['INBOX/5']);
}

// ---- scenario T8: a tombstoned uid with a recreated local file is purged ----
{
  const m5 = await idOf('m5');
  const server = new Map([['INBOX', dirState(1000, 9, [[5, 'm5']])]]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {INBOX: {uidvalidity: 1000, uidnext: 9, messages: {
      5: {msgid: m5, flags: []}
    }}}
  };
  const entry = fileEntry(makeFilename('INBOX', 5, []), 5, md5hex('INBOX'), rawOf('m5'));
  const listings = new Map([['INBOX', listing([entry])]]);
  const tombstones = [{
    folder: 'INBOX', uid: 5, msgid: m5, uidvalidity: 1000, approved: true
  }];
  const mail = mockMail(server);
  const store = mockStore(snapshot, listings, '/', false, {}, [], tombstones);
  const engine = createSync(mail, store, {log: quietLog});
  const {plan, summary} = await engine.run();

  assert.equal(summary.failed, 0);
  assert.ok(plan.ops.some(op => op.kind === 'purgeLocal' && op.uid === 5));
  assert.ok(plan.ops.some(op => op.kind === 'deleteServer' && op.uid === 5));
  assert.deepEqual(mail.deletes, [{folder: 'INBOX', uids: [5]}]);
  assert.deepEqual(store.tomb, []);
}

// ---- scenario T9: an orphaned marker of deleted mail is never re-uploaded --
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [])],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 9, messages: {}},
      Work: {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const marker = fileEntry(
    makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')}),
    5, md5hex('INBOX'), rawOf('m5'));
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [marker])]
  ]);
  const tombstones = [{folder: 'INBOX', uid: 5, msgid: m5, uidvalidity: 1000}];
  const mail = mockMail(server);
  const store = mockStore(snapshot, listings, '/', false, {}, [], tombstones);
  const engine = createSync(mail, store, {log: quietLog});
  const {plan, summary} = await engine.run();

  assert.equal(summary.failed, 0);
  assert.ok(plan.ops.some(op => op.kind === 'purgeLocal' && op.folder === 'Work'));
  assert.equal(plan.ops.some(op => op.kind === 'append'), false,
    'a tombstoned orphan marker must never be uploaded');
  assert.equal(server.get('Work').rows.size, 0);
}

// ---- scenario X: a transport-down SELECT must never drive a resync ---------
// A disconnect mid-SELECT used to settle as a SUCCESSFUL empty mailbox
// ({exists: 0, uidvalidity: 0, uidnext: 0} — the wasm core's defaults).
// Surveyed against a real snapshot epoch, the 0 reads as an epoch change:
// the run planned a resync (wipe + full re-pull of a healthy mirror) and
// would have committed a 0 epoch into the snapshot. The survey now aborts
// the run instead — nothing wiped, nothing committed, the scheduler
// retries on the next cadence.
{
  const m7 = await idOf('m7');
  const m8 = await idOf('m8');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7'], [8, 'm8']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 9, messages: {
        7: {msgid: m7, flags: []}, 8: {msgid: m8, flags: []}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7')),
      fileEntry('f8', 8, md5hex('INBOX'), rawOf('m8'))
    ])]
  ]);

  const mail = mockMail(server);
  // the transport died mid-SELECT: the facade's garbage defaults, not an
  // error — exactly what a clean WS EOF used to produce
  mail.readDir = async () => ({folder: 'x', exists: 0, uidvalidity: 0, uidnext: 0});
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: quietLog});

  await assert.rejects(() => engine.run({dry: false}),
    /no UIDVALIDITY/);

  // nothing wiped, nothing committed: the local files survive and no
  // snapshot rewrite landed (a resync would have removed every message
  // file and saved a 0-epoch snapshot)
  assert.deepEqual(store.removed, [], 'no local file was removed');
  assert.deepEqual(store.saved, [], 'no snapshot was committed');
}

// ---- scenario X2: a failed arrival post-pull must abort the commit ---------
// The post-apply pass re-fetches uids that appeared on the server during the
// run (here: the canonical post-pull of an uploaded copy). An ordinary FETCH
// failure used to count as `skipped` ONLY — the uid still entered the
// committed snapshot, and the next run classified the never-downloaded
// message as a local deletion and planned deleteServer: mail expunged that
// never reached disk. The failure now counts as failed and the commit guard
// holds the old snapshot back.
{
  const m9 = await idOf('m9');
  const m20 = await idOf('m20');
  const server = new Map([
    ['INBOX', dirState(1000, 10, [[9, 'm9']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 10, messages: {
        9: {msgid: m9, flags: []}
      }}
    }
  };
  const dupName = makeFilename('INBOX', 9, [], {unique: 'dup2', fmd5: md5hex('INBOX')});
  const loser = fileEntry(dupName, 9, md5hex('INBOX'), rawOf('m20'));
  const listings = new Map([
    ['INBOX', listing([fileEntry('f9', 9, md5hex('INBOX'), rawOf('m9'))])]
  ]);
  listings.get('INBOX').excluded.push(loser);

  const logs = [];
  const mail = mockMail(server);
  const realReadMail = mail.readMail.bind(mail);
  mail.readMail = async uid => {
    if (Number(uid) === 10) {
      throw new Error('mock-fetch: connection reset');
    }
    return realReadMail(uid);
  };
  const store = mockStore(snapshot, listings);
  const engine = createSync(mail, store, {log: l => logs.push(l)});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 1, 'the failed post-pull counts as failed');
  assert.equal(summary.skipped, 1, 'the failed post-pull is also skipped (failedOp convention)');
  assert.deepEqual(store.saved, [], 'the snapshot was NOT committed');
  assert.deepEqual(store.written, [],
    'the message never landed locally: ' + JSON.stringify(store.written));
  assert.ok(logs.some(l => l.cls === 'warn' && l.content.includes('FAILED INBOX/10 post-pull')),
    'the failure is warned');
  assert.ok(logs.some(l => l.cls === 'warn' && l.content.includes('SNAPSHOT NOT COMMITTED')),
    'the commit guard narrates the held-back snapshot');

  // the NEXT run (no injection) re-detects the diff and pulls honestly —
  // nothing was expunged and the message reaches disk
  const mail2 = mockMail(server);
  const store2 = mockStore(snapshot, listings);
  const engine2 = createSync(mail2, store2, {log: quietLog});
  const summary2 = (await engine2.run({dry: false})).summary;
  assert.equal(summary2.failed, 0, 'the follow-up run is clean');
  assert.equal(summary2.serverDeletes, 0, 'no deleteServer was planned');
  assert.equal(store2.saved.length, 1, 'the follow-up run committed');
  const msgs = store2.saved[0].folders.INBOX.messages;
  assert.equal(msgs['10']?.msgid, m20,
    'the message the failed run never downloaded is pulled, not deleted');
}

// ---- scenario X3: a mid-run UIDVALIDITY change must abort before persisting -
// The post-apply SELECT used to validate only that UIDVALIDITY is nonzero.
// If the mailbox is rebuilt mid-run (epoch changes), postRows folds the
// SURVEY epoch's rows and the pairing/tombstones/journal all speak the old
// epoch — committing a snapshot under the NEW epoch while every uid names a
// DIFFERENT message. The run now aborts before deriving or saving anything.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 6, [[5, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 6, messages: {
        5: {msgid: m5, flags: []}
      }}
    }
  };
  const listings = new Map([
    ['INBOX', listing([fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5'))])]
  ]);

  const mail = mockMail(server);
  // the survey SELECT is the first readDir; the post-apply SELECT is the
  // second (one folder, nothing else calls readDir) — the epoch moved
  // between them
  let dirs = 0;
  const realReadDir = mail.readDir.bind(mail);
  mail.readDir = async name => {
    const st = await realReadDir(name);
    if (++dirs === 2) {
      return {...st, uidvalidity: 2000};
    }
    return st;
  };
  const store = mockStore(snapshot, listings);
  const epochs = [];
  store.writeUidValidity = async (name, v) => { epochs.push([name, Number(v)]); };
  const engine = createSync(mail, store, {log: quietLog});

  await assert.rejects(() => engine.run({dry: false}),
    /post-apply UIDVALIDITY changed mid-run/);

  assert.deepEqual(store.saved, [], 'no snapshot was committed');
  assert.deepEqual(epochs, [],
    'the wrong epoch never reached the uidvalidity store: ' + JSON.stringify(epochs));
  assert.deepEqual(store.removed, [], 'no resync wiped the local files');

  // a clean run against the REAL epoch still works — nothing was corrupted
  const engine2 = createSync(mockMail(server), mockStore(snapshot, listings), {log: quietLog});
  const {summary} = await engine2.run({dry: false});
  assert.equal(summary.failed, 0, 'the follow-up run is clean');
}

// ---- scenario R1: an interrupted resync never plans mass server deletes ----
// A resync wipes the local mirror BEFORE its snapshot can commit. A run that
// dies inside that window leaves an existing empty dir under a full snapshot:
// the next survey used to read every snapshot uid as a local deletion and
// plan deleteServer for all of them (the P0 mass-delete). The resync marker
// the interrupted run stamped keeps resync semantics alive: the plan is a
// resync op + full initial pulls, and the deletion inference never fires.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const m8 = await idOf('m8');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7'], [8, 'm8']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}, 8: {msgid: m8, flags: []}
      }}
    }
  };
  // the wiped mirror: the dir exists, every message file is gone
  const listings = new Map([['INBOX', listing([])]]);
  const store = mockStore(snapshot, listings);
  store.resyncMarkers.add('INBOX');
  const engine = createSync(mockMail(server), store, {log: quietLog});
  const {plan} = await engine.plan();

  assert.deepEqual(plan.ops.map(o => o.kind), ['resync', 'pull', 'pull', 'pull'],
    'the marker resumes the resync: wipe + full re-pull, ' +
    JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].reason, 'resync in progress',
    'the resync op names its marker-driven cause');
  assert.equal(plan.ops.filter(op => op.kind === 'deleteServer').length, 0,
    'no deleteServer was inferred from the wiped mirror');
  assert.equal(plan.ops.filter(op => op.kind === 'purgeLocal').length, 0,
    'no purgeLocal was inferred from the wiped mirror');
  assert.ok(plan.ops.filter(op => op.kind === 'pull').every(op => op.initial),
    'every pull is an initial (resync) pull');
}

// ---- scenario R2: the interrupted resync resumes end to end ----------------
// Run A stamps the marker, wipes, and dies mid-pull (one FETCH fails): the
// snapshot is NOT committed and the marker stays. Run B (fresh store, empty
// mirror, marker present) re-plans the resync, re-pulls EVERYTHING, commits,
// and only then spends the marker. No run in between may infer mass
// local deletion.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const m8 = await idOf('m8');
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}, 7: {msgid: m7, flags: []}, 8: {msgid: m8, flags: []}
      }}
    }
  };
  const freshServer = () => new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7'], [8, 'm8']])]
  ]);

  // run A: the resync's FETCH for uid 8 fails — the run dies mid-pull
  // (the local dir is MISSING: the same-epoch "local dir missing" resync —
  // its apply stamps the marker, wipes, and starts the full re-pull)
  const serverA = freshServer();
  serverA.get('INBOX').raws.delete(8);   // row survives, bytes are unreachable
  const storeA = mockStore(snapshot, new Map());
  const engineA = createSync(mockMail(serverA), storeA, {log: quietLog});
  const summaryA = (await engineA.run({dry: false})).summary;

  assert.equal(summaryA.failed, 1, 'the failed pull failed the run');
  assert.deepEqual(storeA.wiped, ['INBOX'], 'the resync op wiped the mirror');
  assert.deepEqual(storeA.resyncMarks, ['INBOX'],
    'the marker was stamped BEFORE the wipe');
  assert.deepEqual(storeA.saved, [], 'the snapshot was NOT committed');
  assert.ok(storeA.resyncMarkers.has('INBOX'),
    'the marker survived the failed run');

  // run B: the marker still reads as resync — full re-pull, clean commit
  const serverB = freshServer();
  const storeB = mockStore(snapshot, new Map([['INBOX', listing([])]]));
  storeB.resyncMarkers.add('INBOX');
  const engineB = createSync(mockMail(serverB), storeB, {log: quietLog});
  const summaryB = (await engineB.run({dry: false})).summary;

  assert.equal(summaryB.failed, 0, 'the resumed run is clean');
  assert.equal(summaryB.serverDeletes, 0, 'no deleteServer was planned');
  assert.equal(summaryB.added, 3, 'every message was re-pulled');
  assert.deepEqual(storeB.wiped, ['INBOX'],
    'the resumed resync re-wipes (idempotent) before re-pulling');
  assert.equal(storeB.saved.length, 1, 'the resumed run committed');
  const msgs = storeB.saved[0].folders.INBOX.messages;
  assert.equal(msgs['5']?.msgid, m5, 'uid 5 is back in K');
  assert.equal(msgs['7']?.msgid, m7, 'uid 7 is back in K');
  assert.equal(msgs['8']?.msgid, m8, 'uid 8 — the one run A lost — is back in K');
  assert.deepEqual(storeB.resyncClears, ['INBOX'],
    'the commit spent the resync marker');
  assert.equal(storeB.resyncMarkers.size, 0, 'no marker is left behind');
}

// ---- scenario R3: a failed marker write fails the resync closed -------------
// The marker must be on disk before anything destructive happens: a store
// that cannot stamp it aborts the resync op — nothing is wiped unmarked, the
// snapshot stays, and the next run re-detects the missing local dir.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }}
    }
  };
  // the whole Maildir dir is missing (the "local dir missing" resync shape)
  const store = mockStore(snapshot, new Map());
  store.markResyncStart = async () => { throw new Error('mock-fs: marker write failed'); };
  const engine = createSync(mockMail(server), store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 1, 'the marker write failure failed the resync op');
  assert.deepEqual(store.wiped, [],
    'nothing was wiped without its marker: ' + JSON.stringify(store.wiped));
  assert.deepEqual(store.saved, [], 'no snapshot was committed');
  assert.equal(store.resyncMarkers.size, 0, 'no marker was recorded');
}

// ---- scenario R4: a missing purge gate declines gated deletes ---------------
// The "in K, gone locally, still on the server" inference with an empty
// mirror (no tombstone, no marker) plans a gated deleteServer. A run whose
// engine has NO confirmPurge callback used to execute it unattended; it now
// fails closed — the op is dropped exactly like a declined prompt, and only
// an explicit gate can let the delete through.
{
  const m5 = await idOf('m5');
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }}
    }
  };
  const freshServer = () => new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])]
  ]);
  // the wiped mirror again, but NO resync marker: the deletion inference
  // legitimately fires (this is what protects a genuine local deletion)
  const freshListings = () => new Map([['INBOX', listing([])]]);

  const serverA = freshServer();
  const storeA = mockStore(snapshot, freshListings());
  const engineA = createSync(mockMail(serverA), storeA, {log: quietLog});
  const summaryA = (await engineA.run({dry: false})).summary;

  assert.equal(summaryA.serverDeletes, 0,
    'no purge gate, no delete: the gated purge was declined');
  assert.equal(summaryA.skipped, 1, 'the declined op counts as skipped');
  assert.deepEqual(serverA.get('INBOX').rows.has(5), true,
    'the server copy was kept');

  const serverB = freshServer();
  const storeB = mockStore(snapshot, freshListings());
  const engineB = createSync(mockMail(serverB), storeB, {
    log: quietLog,
    confirmPurge: () => true
  });
  const summaryB = (await engineB.run({dry: false})).summary;

  assert.equal(summaryB.serverDeletes, 1,
    'an explicit gate lets the delete through');
  assert.equal(serverB.get('INBOX').rows.has(5), false,
    'the server copy is gone');
}

// ---- scenario M1: a pending-move marker and a canonical file with the ------
// SAME numeric uid coexist — the listing dedups per uid space (source FMD5),
// so Work's own uid 5 and an INBOX/5 marker in Work are BOTH tracked. The
// plan must replay the marker's move and leave Work/5 completely alone (the
// old shared-namespace dedup exiled one of the two as `duplicate-uid`:
// the move was lost to a purge while the source read as a local deletion,
// or the canonical copy was shadowed by the marker).
{
  const m5 = await idOf('m5');
  const m9 = await idOf('m9');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Work', dirState(2000, 11, [[5, 'm9']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {
        5: {msgid: m9, flags: []}
      }}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const freshListings = () => new Map([
    ['INBOX', listing([])],
    ['Work', listing([
      fileEntry('work5', 5, md5hex('Work'), rawOf('m9'))
    ], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const dryStore = mockStore(snapshot, freshListings());
  const dryEngine = createSync(mockMail(server), dryStore, {log: quietLog});
  const {plan: dryPlan} = await dryEngine.plan();
  assert.deepEqual(dryPlan.ops.map(o => o.kind), ['moveServer'],
    'the marker\'s move is planned and NOTHING else: ' +
    JSON.stringify(dryPlan.ops.map(describeOp)));

  const store = mockStore(snapshot, freshListings());
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.equal(summary.serverMoves, 1, 'the move replayed');
  assert.equal(summary.keptLocalMoves, 1, 'the marker paired with the fresh uid');
  assert.ok(server.get('Work').rows.has(5),
    'Work\'s own uid 5 was never touched');
  assert.ok(!server.get('INBOX').rows.has(5),
    'the source uid left INBOX with the move');
  const snap = store.saved[0];
  assert.equal(snap.folders['Work'].messages[5].msgid, m9,
    'the canonical Work/5 stays tracked');
  assert.equal(snap.folders['Work'].messages[11].msgid, m5,
    'the moved message arrived under its fresh uid');
}

// ---- scenario M2: local flag edits on a pending marker reach the -----------
// destination. A marker read while its move was pending carries \\Seen in
// its filename; a MOVE propagates the SOURCE server flags, and the pairing
// stamps the fresh server row's flags onto the renamed file — the local
// delta used to be erased there. The planner now STOREs the reconcile to
// the source uid BEFORE the move, so the server itself propagates it.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, ['\\Seen'], {unique: 'u5', fmd5: md5hex('INBOX')});
  const freshListings = () => new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'), ['\\Seen'])
    ])]
  ]);

  const dryStore = mockStore(snapshot, freshListings());
  const dryEngine = createSync(mockMail(server), dryStore, {log: quietLog});
  const {plan: dryPlan} = await dryEngine.plan();
  assert.deepEqual(dryPlan.ops.map(o => o.kind), ['flagsServer', 'moveServer'],
    'the flag reconcile precedes the MOVE: ' +
    JSON.stringify(dryPlan.ops.map(describeOp)));
  assert.deepEqual(
    {add: dryPlan.ops[0].add, remove: dryPlan.ops[0].remove},
    {add: ['\\Seen'], remove: []},
    'the marker\'s local \\Seen is pushed to the source uid');

  const store = mockStore(snapshot, freshListings());
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(mail.marks, [{folder: 'INBOX', uid: 5, add: ['\\Seen'], remove: []}],
    'the STORE landed on the source uid before the MOVE');
  assert.deepEqual(store.moves, [{
    srcFolder: 'Work', dstFolder: 'Work', uid: 11, keepFmd5: false, flags: ['\\Seen']
  }], 'the renamed copy carries the local flag edit, not the stale server flags');
  assert.deepEqual(store.saved[0].folders['Work'].messages[11].flags, ['\\Seen'],
    'the snapshot tracks the moved message as read');
}

// ---- scenario M3: the heal verifies by the survey's ENVELOPE msgid ---------
// when the raw is unavailable (the mining fetch failed). Byte-size equality
// used to authorize the destructive replay here — two different messages of
// the same size moved the wrong mail and expunged the source.
{
  const m5 = await idOf('m5');
  const server = new Map([
    // the source row carries its ENVELOPE message-id — proof enough without
    // any raw download
    ['INBOX', {status: {folder: 'x', exists: 1, uidvalidity: 1000, uidnext: 9, highestModSeq: null},
      rows: new Map([[5, {flags: [], subject: null, from: null, date: null,
        size: rawOf('m5').length, messageId: m5}]]),
      raws: new Map([[5, rawOf('m5')]])}],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {}},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const listings = new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const store = mockStore(snapshot, listings);
  const mail = mockMail(server);
  // every raw fetch of INBOX fails (the mining budget's network shape):
  // the raw is unavailable, the ENVELOPE identity is the only proof
  mail.readMails = async () => { throw new Error('mock-net: mining fetch failed'); };
  mail.readMail = async () => { throw new Error('mock-net: mining fetch failed'); };
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.equal(summary.serverMoves, 1,
    'the healed move replayed on the ENVELOPE identity — no size guess');
  assert.equal(summary.keptLocalMoves, 1, 'the local copy was kept');
  assert.ok(!server.get('INBOX').rows.has(5), 'the source uid was moved');
  assert.ok(!store.removed.length, 'the marker was not purged behind the replay');
}

// ---- scenario M4: an unprovable heal stays non-destructive -----------------
// No ENVELOPE msgid on the source row AND the mining fetch failed: the move
// cannot be proven either way. The uid takes the ordinary pull (a revert
// the evidence supports) and the marker is claimed but never planned away —
// no blind size match may move the wrong mail, and the orphan sweep must
// not upload the marker behind the pull either.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Work', dirState(2000, 11, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {}},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const freshListings = () => new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const buildMail = () => {
    const mail = mockMail(server);
    let failLeft = 2;   // one mining readMails + one per-uid readMail retry
    mail.readMails = async function (uids) {
      if (failLeft > 0 && this.current === 'INBOX') {
        failLeft--;
        throw new Error('mock-net: mining fetch failed');
      }
      const dir = server.get(this.current);
      return uids.map(uid => ({uid, raw: dir.raws.get(uid)}));
    };
    mail.readMail = async function (uid) {
      if (failLeft > 0 && this.current === 'INBOX') {
        failLeft--;
        throw new Error('mock-net: mining fetch failed');
      }
      const dir = server.get(this.current);
      return {uid, folder: this.current, size: dir.raws.get(uid).length, raw: dir.raws.get(uid)};
    };
    return mail;
  };

  const dryStore = mockStore(snapshot, freshListings());
  const dryEngine = createSync(buildMail(), dryStore, {log: quietLog});
  const {plan: dryPlan} = await dryEngine.plan();
  assert.deepEqual(dryPlan.ops.map(o => o.kind), ['pull'],
    'the unprovable heal degrades to the ordinary pull — no destructive op: ' +
    JSON.stringify(dryPlan.ops.map(describeOp)));
  assert.ok(dryPlan.warnings.some(w => w.includes('cannot be proven by identity')),
    'the plan warns that the move was left unproven');
  assert.ok(!dryPlan.warnings.some(w => w.includes('left unmatched')),
    'the claimed marker never reaches the orphan sweep');

  const store = mockStore(snapshot, freshListings());
  const mail = buildMail();
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(mail.uploads, [],
    'the marker was never uploaded behind the pull');
  assert.deepEqual(mail.moves, [], 'no MOVE was sent on a size guess');
  assert.ok(server.get('INBOX').rows.has(5), 'the source uid was kept');
  assert.equal(store.saved[0].folders['INBOX'].messages[5].msgid, m5,
    'the re-pulled source copy restored the snapshot record');
}

// ---- scenario M5: a fallback append that cannot be proven never lands ------
// A previous run's fallback APPEND hit the server (fresh uid 11) before the
// run died; this run's mining fetch of that uid FAILS, so the blind-replay
// guard has no identity to match. A retry would append ANOTHER destination
// copy on every run — the move is deferred instead: the marker stays
// claimed-but-unplanned, the fresh uid is pulled canonically, and the next
// run re-mines and reconciles.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])],
    ['Work', dirState(2000, 12, [[11, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {
        5: {msgid: m5, flags: []}
      }},
      'Work': {uidvalidity: 2000, uidnext: 11, messages: {}}
    }
  };
  const interloperName = makeFilename('INBOX', 5, [], {unique: 'u5', fmd5: md5hex('INBOX')});
  const freshListings = () => new Map([
    ['INBOX', listing([])],
    ['Work', listing([], [
      fileEntry(interloperName, 5, md5hex('INBOX'), rawOf('m5'))
    ])]
  ]);

  const buildMail = () => {
    const mail = mockMail(server);
    let failLeft = 2;   // one mining readMails + one per-uid readMail retry
    mail.readMails = async function (uids) {
      if (failLeft > 0 && this.current === 'Work') {
        failLeft--;
        throw new Error('mock-net: mining fetch failed');
      }
      const dir = server.get(this.current);
      return uids.map(uid => ({uid, raw: dir.raws.get(uid)}));
    };
    mail.readMail = async function (uid) {
      if (failLeft > 0 && this.current === 'Work') {
        failLeft--;
        throw new Error('mock-net: mining fetch failed');
      }
      const dir = server.get(this.current);
      return {uid, folder: this.current, size: dir.raws.get(uid).length, raw: dir.raws.get(uid)};
    };
    return mail;
  };

  const dryStore = mockStore(snapshot, freshListings(), '/', false, {moveSupported: false});
  const dryEngine = createSync(buildMail(), dryStore, {log: quietLog});
  const {plan: dryPlan} = await dryEngine.plan();
  assert.deepEqual(dryPlan.ops.map(o => o.kind), ['pull'],
    'no upload op — the half-applied append is unprovable, the move defers: ' +
    JSON.stringify(dryPlan.ops.map(describeOp)));
  assert.ok(dryPlan.warnings.some(w => w.includes('deferred') &&
      w.includes('could not be identified')),
    'the deferral warns about the unidentified fresh uid');

  const store = mockStore(snapshot, freshListings(), '/', false, {moveSupported: false});
  const mail = buildMail();
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});

  assert.equal(summary.failed, 0, 'the run is clean');
  assert.deepEqual(mail.uploads, [],
    'the destination was NEVER uploaded to — no duplicate APPEND');
  assert.deepEqual(mail.deletes, [],
    'the source uid was not deleted behind an unproven move');
  assert.ok(server.get('Work').rows.has(11),
    'the landed copy stayed (its canonical pull keeps it tracked)');
  assert.equal(store.removed.length, 0,
    'the marker stayed on disk for the next run to reconcile');
}

// ---- scenario P8: a journal write failure lands NOTHING (fail-closed) ------
// The journal is what keeps an interrupted run's files from being re-uploaded
// as locally-born mail, so a chunk whose journal record cannot be persisted
// must abort BEFORE any file lands — the failed-op accounting holds the
// snapshot back and the next run replays the diffs. (The pre-fix engine
// logged a warning and landed the pulls anyway.)
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {INBOX: {uidvalidity: 1000, uidnext: 9, messages: {}}}
  };
  const listings = new Map([
    ['INBOX', listing([])]
  ]);
  const store = mockStore(snapshot, listings);
  store.addPendingPulls = async () => {
    throw new Error('mock-fs: journal unwritable');
  };
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: quietLog});
  const {summary} = await engine.run({dry: false});
  assert.equal(summary.failed, 1,
    'the pull is accounted as failed: ' + JSON.stringify(summary));
  assert.deepEqual(store.written, [],
    'no message landed while the journal could not vouch: ' + JSON.stringify(store.written));
  assert.deepEqual(store.saved, [],
    'the snapshot stays uncommitted: ' + JSON.stringify(store.saved));
  assert.ok(mail.fetches > 0, 'the failure came after the fetch (the journal gate is the last step before the write)');

  // and the retry with a working journal replays the identical diff
  const store2 = mockStore(snapshot, listings);
  const engine2 = createSync(mockMail(server), store2, {log: quietLog});
  const {summary: summary2} = await engine2.run({dry: false});
  assert.equal(summary2.failed, 0, 'the next run with a working journal is clean');
  assert.ok(store2.written.some(w => w.folder === 'INBOX' && w.uid === 5),
    'the replayed pull lands');
  assert.ok(store2.journalAdds.some(e => e.folder === 'INBOX' && e.uid === 5),
    'the pull was journaled before landing');
}

// ---- scenario P9: a journaled identity keeps look-alike files safe ---------
// The journal vouches a file by folder/uid/epoch — but an UNRELATED message
// under the same folder/UID name (a hand-dropped file, a name collision) is
// not the engine's leftover: with the entry's content identity recorded, the
// orphan match must verify the file's identity before purging. A mismatch
// falls through to the normal classification (a sole copy is uploaded —
// it may be real local mail); a match still drops the orphan.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const m9 = await idOf('m9');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      'INBOX': {uidvalidity: 1000, uidnext: 9, messages: {7: {msgid: m7, flags: []}}}
    }
  };
  const listings = () => new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m9')),   // NOT the journaled mail
      fileEntry('f7', 7, md5hex('INBOX'), rawOf('m7'))
    ])]
  ]);

  // the entry carries the identity of the mail that WAS pulled (m5) — the
  // file holds different content (m9): no orphan purge, normal classification
  const journaled = [{folder: 'INBOX', uid: 5, uidvalidity: 1000, msgid: m5, at: '2026-11-21T00:00:00.000Z'}];
  const engine = createSync(mockMail(server),
    mockStore(snapshot, listings(), '/', false, {}, journaled), {log: quietLog});
  const {plan} = await engine.plan();
  assert.deepEqual(plan.ops.map(o => o.kind), ['append'],
    'a different message under a journaled uid is never purged as an orphan: ' +
    JSON.stringify(plan.ops.map(describeOp)));
  assert.equal(plan.ops[0].entry?.uid, 5);
  assert.ok(!plan.warnings.some(w => w.includes('uncommitted engine pull')),
    'no orphan warning for the identity mismatch: ' + JSON.stringify(plan.warnings));

  // the same file WITH a matching journaled identity still drops as an orphan
  const matching = [{folder: 'INBOX', uid: 5, uidvalidity: 1000, msgid: m9, at: '2026-11-21T00:00:00.000Z'}];
  const engine2 = createSync(mockMail(server),
    mockStore(snapshot, listings(), '/', false, {}, matching), {log: quietLog});
  const {plan: plan2} = await engine2.plan();
  assert.deepEqual(plan2.ops.map(o => o.kind), ['purgeLocal'],
    'a matching identity still vouches the orphan: ' + JSON.stringify(plan2.ops.map(describeOp)));
  assert.ok(plan2.warnings.some(w => w.includes('uncommitted engine pull')),
    'the orphan warning is narrated');

  // a LEGACY entry (no msgid — an older journal) keeps the uid+epoch vouch
  const legacy = [{folder: 'INBOX', uid: 5, uidvalidity: 1000, at: '2026-11-21T00:00:00.000Z'}];
  const engine3 = createSync(mockMail(server),
    mockStore(snapshot, listings(), '/', false, {}, legacy), {log: quietLog});
  const {plan: plan3} = await engine3.plan();
  assert.deepEqual(plan3.ops.map(o => o.kind), ['purgeLocal'],
    'a legacy entry without an identity still vouches by folder/uid/epoch: ' +
    JSON.stringify(plan3.ops.map(describeOp)));
}

// ---- scenario P10: journal entries carry the content identity --------------
// The pull-side journal write stamps each uid with its message's identity
// (computed from the raw in hand, shared with the landing write — no double
// parse), so the next run's orphan match can verify what it purges.
{
  const m5 = await idOf('m5');
  const m7 = await idOf('m7');
  const server = new Map([
    ['INBOX', dirState(1000, 9, [[5, 'm5'], [7, 'm7']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {INBOX: {uidvalidity: 1000, uidnext: 9, messages: {7: {msgid: m7, flags: []}}}}
  };
  const listings = new Map([
    ['INBOX', listing([])]
  ]);
  const store = mockStore(snapshot, listings);
  const engine = createSync(mockMail(server), store, {log: quietLog});
  const {summary} = await engine.run({dry: false});
  assert.equal(summary.failed, 0, 'the run is clean');
  const add = store.journalAdds.find(e => e.folder === 'INBOX' && e.uid === 5);
  assert.ok(add, 'the pull was journaled: ' + JSON.stringify(store.journalAdds));
  assert.equal(add.msgid, m5,
    'the journal entry carries the pulled message\'s content identity: ' + JSON.stringify(add));
  assert.equal(store.journal.length, 0,
    'the committed run spent its entries (uid 5 is tracked by K now)');
}

// ---- describeOpGroup: the grouped narration line ---------------------------
// Math.min(...uids)/Math.max(...uids) used to spread the whole run as
// arguments: a whole-folder plan (tens of thousands of uids) blew the
// max-arguments limit and threw mid-narration. The span is now a plain
// loop, and a huge run must narrate exactly like a small one.
{
  const op = uid => ({kind: 'purgeLocal', folder: 'INBOX', uid});
  assert.equal(describeOpGroup([op(7)]), 'drop  local INBOX/7',
    'a lone op keeps its describeOp shape');
  assert.equal(describeOpGroup([op(3), op(4), op(9)]),
    'drop  local INBOX/3…9 (3 message(s))',
    'a run of ≥2 collapses into one count/range line');
  // the regression itself: 200k uids — past every engine's argument limit
  const huge = Array.from({length: 200000}, (_, i) => op(i + 1));
  assert.equal(describeOpGroup(huge),
    'drop  local INBOX/1…200000 (200000 message(s))',
    'a huge run narrates without throwing');
  // uids that are not positive numbers stay out of the span (the count
  // still reports the whole run)
  assert.equal(describeOpGroup([op(0), op(5), {kind: 'purgeLocal', folder: 'INBOX', uid: 'x'}]),
    'drop  local INBOX/5 (3 message(s))',
    'non-positive uids stay out of the span');
}

// ---- scenario X1: a landed APPEND is deduped on the next run ---------------
// The cross-run half of the no-replay fix: run 1 APPENDed a local-born file,
// the upload hit the server (fresh INBOX/10 with Message-ID <m10>), then the
// run died before its snapshot commit. Run 2's survey DOES carry the fresh
// row's ENVELOPE msgid, but the old matchers (serverIdsFor,
// msgidServedElsewhere) read only snapshot + mined ids — and mining is
// skipped when no server-side move is possible. The local-born classifier
// re-planned the upload, and apply's op order (append tier 4 < pull tier 8)
// sent the duplicate BEFORE the canonical pull. Now the survey row's own
// msgid joins both matchers: the copy is purged, the canonical copy pulled.
{
  const m5 = await idOf('m5');
  const m10 = await idOf('m10');
  const raw10 = rawOf('m10');
  // server state with a survey ENVELOPE identity on the fresh uid (the
  // plain dirState helper leaves messageId unset)
  const buildServer = () => new Map([
    ['INBOX', {
      status: {folder: 'x', exists: 2, uidvalidity: 1000, uidnext: 11, highestModSeq: null},
      rows: new Map([
        [5, {flags: [], subject: 'm5', from: null, date: null, size: rawOf('m5').length}],
        [10, {flags: [], subject: 'm10', from: null, date: null, size: raw10.length, messageId: m10}]
      ]),
      raws: new Map([[5, rawOf('m5')], [10, raw10]])
    }]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 6, messages: {5: {msgid: m5, flags: []}}}
    }
  };
  const listings = () => new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      // the original local file the crashed append never removed
      fileEntry('dropped.eml', 6, md5hex('INBOX'), raw10)
    ])]
  ]);

  // plan phase: no append op, the file is purged, the canonical copy pulled
  const engine = createSync(mockMail(buildServer()), mockStore(snapshot, listings()), {log: quietLog});
  const {plan} = await engine.plan();
  assert.deepEqual([...plan.ops.map(o => o.kind)].sort(), ['pull', 'purgeLocal'],
    'the landed append is deduped by the survey row identity: ' +
    JSON.stringify(plan.ops.map(describeOp)));

  // full run: the server never sees a second copy of <m10>, the run commits
  const server2 = buildServer();
  const mail2 = mockMail(server2);
  const store2 = mockStore(snapshot, listings());
  const engine2 = createSync(mail2, store2, {log: quietLog});
  const {summary} = await engine2.run({dry: false});
  assert.equal(summary.failed, 0, 'the run commits: ' + JSON.stringify(summary));
  assert.deepEqual(mail2.uploads, [],
    'no duplicate upload reaches the server: ' + JSON.stringify(mail2.uploads));
  assert.deepEqual([...server2.get('INBOX').rows.keys()], [5, 10],
    'the server still serves exactly one copy of each message');
  const savedMsgs = store2.saved?.[0]?.folders?.INBOX?.messages ?? {};
  assert.equal(savedMsgs[10]?.msgid, m10,
    'the canonical copy is committed: ' + JSON.stringify(savedMsgs));
  assert.ok(!Object.prototype.hasOwnProperty.call(savedMsgs, 6),
    'the purged file leaves no snapshot record');
}

// ---- scenario X2: a landed HEADERLESS append is deduped via the intent -----
// Headerless mail has no Message-ID, so the survey ENVELOPE carries nothing:
// even with the survey-row identities above, the fresh uid is unidentifiable
// without a raw download. The crashed run journaled an append intent (its
// content hash, written before dispatch); the plan forces the mining pass on
// the intent folder, the mined hash matches the intent, and the classifier
// purges the duplicate instead of re-uploading. The commit spends the intent.
{
  const m5 = await idOf('m5');
  const headerless = enc.encode(
    'From: a@b.c\r\nSubject: t\r\nDate: Wed, 01 Dec 2026 00:00:00 GMT\r\n\r\nbody\r\n');
  const shaId = await msgidOf(headerless);
  const buildServer = () => new Map([
    ['INBOX', {
      status: {folder: 'x', exists: 2, uidvalidity: 1000, uidnext: 11, highestModSeq: null},
      rows: new Map([
        [5, {flags: [], subject: 'm5', from: null, date: null, size: rawOf('m5').length}],
        [10, {flags: [], subject: null, from: null, date: null, size: headerless.length, messageId: null}]
      ]),
      raws: new Map([[5, rawOf('m5')], [10, headerless]])
    }]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 6, messages: {5: {msgid: m5, flags: []}}}
    }
  };
  const listings = () => new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('dropped.eml', 6, md5hex('INBOX'), headerless)
    ])]
  ]);
  const intents = () => [{folder: 'INBOX', msgid: shaId, uidvalidity: 1000,
    at: '2026-12-01T00:00:00.000Z'}];

  // plan phase: the intent forces the mining fetch, the hash matches, and
  // no append op is planned
  const mail1 = mockMail(buildServer());
  const engine = createSync(mail1, mockStore(snapshot, listings(), '/', false, {}, [], [], intents()), {log: quietLog});
  const {plan} = await engine.plan();
  assert.deepEqual([...plan.ops.map(o => o.kind)].sort(), ['pull', 'purgeLocal'],
    'the headerless landed append is deduped via the intent hash: ' +
    JSON.stringify(plan.ops.map(describeOp)));
  assert.ok(mail1.fetches > 0,
    'the intent folder\'s fresh uid was mined (raw download) to verify the hash');

  // full run: no duplicate upload, the canonical copy lands, the intent is
  // spent by the commit
  const server2 = buildServer();
  const mail2 = mockMail(server2);
  const store2 = mockStore(snapshot, listings(), '/', false, {}, [], [], intents());
  const engine2 = createSync(mail2, store2, {log: quietLog});
  const {summary} = await engine2.run({dry: false});
  assert.equal(summary.failed, 0, 'the run commits: ' + JSON.stringify(summary));
  assert.deepEqual(mail2.uploads, [],
    'no duplicate upload reaches the server: ' + JSON.stringify(mail2.uploads));
  assert.deepEqual([...server2.get('INBOX').rows.keys()], [5, 10],
    'the server still serves exactly one copy of each message');
  const savedMsgs = store2.saved?.[0]?.folders?.INBOX?.messages ?? {};
  assert.equal(savedMsgs[10]?.msgid, shaId,
    'the canonical copy is committed under its content hash: ' + JSON.stringify(savedMsgs));
  assert.equal(store2.appendJournal.length, 0,
    'the committed run spent its append intent: ' + JSON.stringify(store2.appendJournal));
}

// ---- scenario X3: an intent without a landed copy lets the append replay ---
// The journal write happens BEFORE dispatch, so a run that died earlier (the
// upload never left) still carries its intent. The next run mines the
// folder's fresh uids, finds NO hash match, and correctly re-plans the
// upload — journaled again before the dispatch, spent by the commit once
// the landed copy is recorded.
{
  const m5 = await idOf('m5');
  const headerless = enc.encode(
    'From: a@b.c\r\nSubject: t\r\nDate: Wed, 01 Dec 2026 00:00:00 GMT\r\n\r\nbody\r\n');
  const shaId = await msgidOf(headerless);
  const server = new Map([
    ['INBOX', dirState(1000, 6, [[5, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 6, messages: {5: {msgid: m5, flags: []}}}
    }
  };
  const listings = () => new Map([
    ['INBOX', listing([
      fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5')),
      fileEntry('dropped.eml', 4, md5hex('INBOX'), headerless)
    ])]
  ]);
  const intents = () => [{folder: 'INBOX', msgid: shaId, uidvalidity: 1000,
    at: '2026-12-01T00:00:00.000Z'}];

  const store = mockStore(snapshot, listings(), '/', false, {}, [], [], intents());
  const mail = mockMail(server);
  const engine = createSync(mail, store, {log: quietLog});
  // capture the journal-before-dispatch ordering on the live instances
  const order = [];
  const addRaw = store.addPendingAppends.bind(store);
  store.addPendingAppends = async (...a) => {
    order.push('journal');
    return addRaw(...a);
  };
  const uploadRaw = mail.uploadMail.bind(mail);
  mail.uploadMail = async (...a) => {
    order.push('upload');
    return uploadRaw(...a);
  };
  const {summary} = await engine.run({dry: false});
  assert.equal(summary.failed, 0, 'the run commits: ' + JSON.stringify(summary));
  assert.equal(summary.pushed, 1,
    'no fresh uid matches the intent hash — the append replays: ' +
    JSON.stringify(summary.ops));
  assert.deepEqual(order, ['journal', 'upload'],
    'the append intent is journaled BEFORE the upload is dispatched');
  assert.equal(mail.uploads.length, 1, 'exactly one upload happened');
  assert.deepEqual([...server.get('INBOX').rows.keys()], [5, 6],
    'the upload landed as the fresh uid 6');
  const savedMsgs = store.saved?.[0]?.folders?.INBOX?.messages ?? {};
  assert.equal(savedMsgs[6]?.msgid, shaId,
    'the landed copy is committed under its content hash: ' + JSON.stringify(savedMsgs));
  assert.equal(store.appendJournal.length, 0,
    'the committed run spent its (replaced) append intent: ' + JSON.stringify(store.appendJournal));
}

// ---- scenario X: a dropLocal op that could not delete the dir fails closed --
// The op used to succeed regardless of store.removeFolder's {removed} verdict:
// a dir the fs could not delete still committed a snapshot WITHOUT the
// folder's entry while the dir lived on — its files re-classified as
// local-born mail (and re-uploaded) next run. The op now fails, the snapshot
// is not committed, and the next run re-plans the drop behind the gate.
{
  const g1 = await idOf('g1');
  const server = new Map([
    ['INBOX', dirState(1000, 1, [])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 1, messages: {}},
      Gone: {uidvalidity: 1000, uidnext: 2, messages: {1: {msgid: g1, flags: []}}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([])],
    ['Gone', listing([fileEntry('f1', 1, md5hex('Gone'), rawOf('g1'))])]
  ]);
  const store = mockStore(snapshot, listings);
  const lines = [];
  const engine = createSync(mockMail(server), store, {log: line => lines.push(line)});
  const {plan} = await engine.plan();
  assert.deepEqual(plan.ops.map(o => `${o.kind}:${o.folder}`), ['dropLocal:Gone'],
    'the gone server folder plans one dropLocal: ' + JSON.stringify(plan.ops.map(describeOp)));

  // the healthy drop: the dir goes away, the op counts, the commit drops
  // the folder's snapshot entry
  const summary = (await engine.run({dry: false})).summary;
  assert.equal(summary.failed, 0, 'the healthy drop succeeds: ' + JSON.stringify(summary));
  assert.deepEqual(store.removeFolders, ['Gone']);
  assert.equal(store.saved.length, 1, 'the run commits');
  assert.ok(!('Gone' in store.saved[0].folders),
    'the committed snapshot drops the gone folder: ' + JSON.stringify(Object.keys(store.saved[0].folders)));

  // the wedged drop: the dir survives every removal attempt — the op must
  // fail, the snapshot must NOT commit
  const wedgedListings = new Map([
    ['INBOX', listing([])],
    ['Gone', listing([fileEntry('f1', 1, md5hex('Gone'), rawOf('g1'))])]
  ]);
  const wedgedStore = mockStore(snapshot, wedgedListings);
  wedgedStore.dropResult = {removed: false, files: 1};
  const wedgedLines = [];
  const wedgedEngine = createSync(mockMail(server), wedgedStore,
    {log: line => wedgedLines.push(line)});
  const wedgedSummary = (await wedgedEngine.run({dry: false})).summary;
  assert.equal(wedgedSummary.failed, 1, 'the undropped dir failed the op');
  assert.deepEqual(wedgedStore.removeFolders, ['Gone']);
  assert.deepEqual(wedgedStore.saved, [],
    'SNAPSHOT NOT COMMITTED: the surviving dir keeps its snapshot record');
  assert.ok(wedgedLines.some(l => String(l.content).includes('could not be removed')),
    'the failure is narrated: ' + JSON.stringify(wedgedLines.map(l => l.content)));
}

// ---- scenario Y: a failed resync wipe fails the op — no commit over stale files
// wipeFolder used to swallow every remove failure: the resync op committed a
// snapshot over the stale files it failed to clear (they re-classify as
// local-born mail next run) and a surviving .headers.json could serve
// re-used uids the old headers. The wipe now throws — the op fails, the
// snapshot is not committed and the resync marker survives: the next run
// re-resyncs (fail-safe), never reuses the half-wiped mirror.
{
  const m5 = await idOf('m5');
  const server = new Map([
    ['INBOX', dirState(1000, 6, [[5, 'm5']])]
  ]);
  const snapshot = {
    version: 2, lastSyncAt: null,
    folders: {
      INBOX: {uidvalidity: 1000, uidnext: 6, messages: {5: {msgid: m5, flags: []}}}
    }
  };
  const listings = new Map([
    ['INBOX', listing([fileEntry('f5', 5, md5hex('INBOX'), rawOf('m5'))])]
  ]);
  const store = mockStore(snapshot, listings);
  store.resyncMarkers.add('INBOX');   // a previous run died mid-resync
  store.failWipe = true;
  const lines = [];
  const engine = createSync(mockMail(server), store, {log: line => lines.push(line)});
  const summary = (await engine.run({dry: false})).summary;

  assert.deepEqual(store.wiped, ['INBOX'], 'the resync op attempted the wipe');
  assert.equal(summary.failed, 1, 'the failed wipe failed the resync op');
  assert.deepEqual(store.saved, [],
    'SNAPSHOT NOT COMMITTED: stale files keep their snapshot record');
  assert.ok(store.resyncMarkers.has('INBOX'),
    'the marker survives a failed run: the next run re-resyncs');
  assert.deepEqual(store.resyncClears, [],
    'the marker is spent only by a committed snapshot');
  assert.ok(lines.some(l => String(l.content).includes('FAILED resync')),
    'the failure is narrated: ' + JSON.stringify(lines.map(l => l.content)));
}

console.log('sync.test: all scenarios pass');
'use strict';

// local-api.mjs — the MailApi the client UI talks to: a local-only facade
// over the offlineimap-style Maildir tree on the granted directory handle
// (data/sync/maildir.mjs). No server, no worker, no OPFS mirror — every read
// and every mutation is a file operation inside the root handle:
//
//   listDirs/count lists  → account-tree walk (MaildirStore.listFolders)
//   threads/bodies/search → per-message headers via the persistent index
//                           (.headers.json, header-index.mjs); bodies parse
//                           fully with postal-mime only on demand
//   listThreadsDelta()    → the post-sync in-place reconcile's read: a uid
//                           +flag sweep over the filenames diffed against a
//                           per-folder cache of the last full read — only
//                           new mail parses headers; unchanged rows recycle.
//                           The read is a PROPOSAL: its reconciled rows
//                           install on the returned commit() only (called
//                           by list.mjs past its token guard) — a read
//                           superseded mid-flight leaves the cache for
//                           the winning read to re-diff.
//                           The read returns its reconciliation behind a
//                           commit() and never mutates the cache itself:
//                           a caller whose token was superseded mid-read
//                           discards the result and the cache stays honest
//                           for the winning read
//   setFlags/delete/move  → file renames (renameFile/moveBetweenFolders);
//                           delete = \Deleted flag rename, the sync engine
//                           replays the server effect from those names
//   createDir/deleteDir   → {tmp,new,cur} triple create / recursive delete
//   composeMessage        → one RFC822 file written into new/ (compose.mjs
//                           builds the bytes from the dialog's fields);
//                           the sync engine's local-born classification
//                           APPENDs it to the server folder on the next run
//
// Flag truth is the maildir filename info part (S R F T D letters — see
// data/sync/maildir.mjs): a local change is visible the moment the file
// rename happens, exactly like the old mirror semantics.
//
// Events: none. Every mutation is a file operation through the fs gateway
// (core/fs.mjs), whose fs-event stream — broadcast plus the same-context
// echo — is the ONE change feed the client's views refresh from
// (data/client/fs-events.mjs routes it).

import {prepare, joinPath} from '/core/fs.mjs';
import {
  MaildirStore,
  dirNameFor,
  md5hex,
  normalizeFolderPath,
  writeMessage as writeFile,
} from '../sync/maildir.mjs';
import {delimiterFor} from '../sync/client/delimiter.mjs';
import {loadSnapshot, msgidOf} from '../sync/snapshot.mjs';
import {hydrateMeta} from './header-index.mjs';
import {groupThreads} from './threads.mjs';
import {buildMessage, sanitizeHtml, htmlToPlain} from './compose.mjs';
import postalMime from '/core/parser/postal-mime.mjs';

// ---- resync reports (worker bookkeeping) -------------------------------------
//
// Every local edit reports itself to the worker's dirty.mjs module — one
// fire-and-forget message per operation, carrying the operation's email
// ids, source dir, move destination and flag changes. The module marks the
// touched dirs as needing a server resync in chrome.storage.session (and
// clears them again when a sync actually runs). Nothing here depends on an
// answer: a worker that is not up must never break an edit.

function reportEdit(payload) {
  try {
    chrome.runtime.sendMessage({type: 'sync-dirty-report', ...payload})
      .catch(() => {});
  }
  catch {
    /* extension context gone (reload/close) — the edit itself still ran */
  }
}

// ---- compose support ---------------------------------------------------------

// Synthetic uids for locally-composed mail: seeded at Date.now() and
// strictly increasing per session, they sit far above any server's
// sequential uid space — the sync classifier never mistakes one for a
// known server row, and the list view (newest uid first) tops out with
// the message the user just wrote. The placeholder survives only until
// the next sync's APPEND replaces the file with the canonical copy.
let composeUidSeq = 0;

function nextComposeUid() {
  composeUidSeq = Math.max(composeUidSeq + 1, Date.now());
  return composeUidSeq;
}

// ---- per-message metadata (persistent per-folder header index) ---------------

// subject/from/date/threading headers come from the folder's .headers.json
// sidecar (header-index.mjs): known uids serve from the cache with no
// message-file read, unknown ones parse their header slice once and join
// the index. No cap: every row carries metadata, so the views can sort the
// whole folder by date. Mutations just notify the views, whose refetch
// reconciles fresh disk truth (flags live in the filenames, header content
// never changes under one uid).

// Rows for one folder: uid/flags from the filenames, subject/from/date from
// the header block. \\Deleted rows leave every view — interlopers
// (routed/moved marker files) included: a locally deleted message must
// disappear once, not reappear with every sync's reconcile burst.
async function folderRows(store, account, folder) {
  const local = await store.listLocal(folder);
  if (!local) {
    return {rows: [], entries: new Map()};
  }
  const entries = local.entries; // Map<uid, entry>
  const rows = [];
  for (const entry of entries.values()) {
    const flags = [...(entry.flags ?? [])];
    if (flags.includes('\\Deleted')) {
      continue;
    }
    rows.push({
      entry,
      folder,
      uid: entry.uid,
      flags,
      subject: null,
      from: null,
      date: null,
      messageId: null,
      references: null,
      inReplyTo: null,
    });
  }
  for (const interloper of local.interlopers ?? []) {
    // \Deleted leaves every view for interlopers too (the module
    // invariant): a locally deleted routed/moved message must not stay
    // on (or return to) the list during a sync's reconcile bursts — the
    // badge already counts them as deleted, and the T letter survives the
    // rename so the sync still sees the pending move in the filename
    if ((interloper.flags ?? []).includes('\\Deleted')) {
      continue;
    }
    rows.push({
      entry: interloper,
      folder,
      uid: interloper.uid,
      flags: [...(interloper.flags ?? [])],
      subject: null,
      from: null,
      date: null,
      messageId: null,
      references: null,
      inReplyTo: null,
    });
  }
  rows.sort((a, b) => b.uid - a.uid);
  return {rows, entries};
}

// Fill the header-derived fields of the rows through the persistent
// per-folder index (header-index.mjs). Cheap after the first read of a
// folder: known uids come straight from .headers.json. `prune` only on
// FULL-folder reads — subset reads must never shrink the index.
async function withMeta(rows, store, opts = {}) {
  return hydrateMeta(rows, store.fs, opts);
}

// Raw RFC822 of one message, resilient to the maildir flag-rename races:
// a \Seen (or any flag) change renames the file (new/ <-> cur/, plus the
// info letters), and a listing taken just before the rename holds file
// handles whose paths no longer exist — getFile() then fails with the FS
// Access API's NotFoundError ("a requested file or directory could not be
// found"). Each attempt re-lists the folder so the entry reflects the
// current path; retries only the transient not-found cases and rethrows
// anything else untouched.
const READ_RETRIES = 3;
const READ_RETRY_DELAY = 25;

function isNotFound(e) {
  return e?.name === 'NotFoundError' || /could not be found/i.test(String(e?.message ?? e));
}

async function readMessage(store, accountId, folder, uid, entry = null) {
  const wanted = Number(uid);
  for (let attempt = 0; ; attempt++) {
    try {
      // A caller holding the row (search) hands the entry in: no full
      // folder re-list per message. The retry path still re-lists — a
      // flag-rename race invalidated the entry's path, and only a fresh
      // listing reflects where the file lives now.
      let use = entry;
      if (!use || attempt > 0) {
        const {rows} = await folderRows(store, accountId, folder);
        use = rows.find(r => r.uid === wanted)?.entry ?? null;
        if (!use) {
          throw new Error('body not available locally: uid ' + uid);
        }
      }
      return await store.readFile(use);
    }
    catch (e) {
      if (attempt >= READ_RETRIES - 1 || !isNotFound(e)) {
        throw e;
      }
      await new Promise(resolve => setTimeout(resolve, READ_RETRY_DELAY));
    }
  }
}

// ---- the API facade ------------------------------------------------------------

const apis = new Map(); // accountId -> Promise<api>

export function getRootHandle() {
  // the client context's fs gateway (core/fs.mjs): resolves the granted
  // root or bounces to the picker; the facade's .reader/.writer are the
  // only ways this page touches files
  return prepare('client');
}

export async function getLocalApi(accountId) {
  if (!accountId) {
    throw new Error('getLocalApi: accountId required');
  }
  let memo = apis.get(accountId);
  // A memoized promise that rejected once must not poison every later call:
  // one transient root-read failure (sleep/wake, a momentary drive drop)
  // would otherwise be replayed instantly on every refresh — the fs-events
  // keep arriving while the views silently no-op forever.
  if (memo) {
    try {
      return await memo;
    }
    catch (e) {
      apis.delete(accountId);
      throw e;
    }
  }
  memo = buildApi(accountId).catch(e => {
    apis.delete(accountId);
    throw e;
  });
  apis.set(accountId, memo);
  return await memo;
}

export function dropLocalApi(accountId) {
  apis.delete(accountId);
  bodyCache.clear();
}

async function buildApi(accountId) {
  // the account's engine-discovered hierarchy delimiter (delimiterFor() —
  // the same stamp the sync panel and the options page read): folder names
  // everywhere here — tree display, dir composition and the dirty reports
  // (srcDir/destDir to the worker's dirty store) — must be spelled the way
  // the engine and the server spell them, never the '/' default
  const delimiter = await delimiterFor(accountId);
  return apiForStore(
    new MaildirStore(await getRootHandle(), accountId, {delimiter: delimiter ?? '/'}),
    accountId
  );
}

/**
 * Builds the MailApi facade over an INJECTED store. buildApi() resolves the
 * granted root and delegates here; tests inject an in-memory store-backed
 * facade instead (the same seam style data/sync/filters/run.test.mjs uses).
 * @param {MaildirStore} store an open store bound to the account dir
 * @param {string} accountId the account slug (== store.account)
 */
export function apiForStore(store, accountId) {
  let selected = null;
  // openDir() generation, bumped SYNCHRONOUSLY at call time. openDir awaits
  // the folder-list read before it commits `selected`, so two racing calls
  // can complete out of order — without the stamp, the older call's late
  // completion would overwrite the newer call's folder and every
  // selection-bound read/mutation would silently target the wrong folder.
  // A completion whose generation is no longer current retires quietly:
  // the newer call owns the slot and the caller (list.mjs's token guard)
  // discards its result anyway.
  let openGeneration = 0;
  // single-slot delta cache for listThreadsDelta(): the folder's last read
  // rows (uid → folderRows row shape, meta included). Lives per memoized api;
  // a re-granted handle builds a fresh instance, so invalidation comes free.
  //
  // A delta read NEVER mutates this cache itself — it returns the reconciled
  // rows behind a commit() and the CALLER decides (list.mjs sync(): a read
  // whose token was superseded mid-flight discards its result, and a cache
  // already advanced by the discarded read would make the winning read diff
  // clean and skip the render — the stale-row-until-refresh race). A full
  // listThreads() read still seeds it eagerly on purpose: the seeded rows
  // ARE the disk truth at that moment (not a diff), so a discarded load()
  // cannot lose an update — any later delta re-diffs that truth and any
  // newer load() re-renders it in full.
  let dirCache = null;

  const folderOrSelected = value => {
    const folder = normalizeFolderPath(value ?? selected, store.delimiter);
    if (!folder) {
      throw new Error('openDir() first');
    }
    return folder;
  };

  const api = {
    // the old MailApi remnants (compatibility for stragglers)
    async connect() {},
    async close() {
      selected = null;
    },
    selectedDir() {
      return selected;
    },

    accountDir() {
      return store.account;
    },

    async listDirs() {
      // every local Maildir of this account, as the tree expects it —
      // names spelled in the account's own hierarchy delimiter so the
      // tree's parent composition (parent + delimiter + name) builds
      // server-spelled names the sync engine resolves
      const folders = await store.listFolders();
      return folders.filter(name => upper(name) !== 'EXPORTS').map(name => ({
        name,
        delimiter: store.delimiter,
        attrs: [],
      }));
    },

    async openDir(name) {
      const gen = ++openGeneration;
      // '/'-typed names (a saved tree state from before the delimiter
      // stamp, or a hand-typed path) map onto the account's hierarchy
      // spelling — 'Zoo/Test' opens the mirror of server 'Zoo.Test'
      const wanted = normalizeFolderPath(name, store.delimiter);
      const exists = (await store.listFolders()).some(f => f === wanted);
      if (gen !== openGeneration) {
        // a newer openDir() started while the folder list was read: it owns
        // the selection — this stale completion touches nothing
        return {exists: 0, uidvalidity: 0, uidnext: 0, unseen: 0, stale: true};
      }
      if (!exists) {
        const err = new Error('no such mailbox: ' + name);
        err.code = 'mirror';
        throw err;
      }
      selected = wanted;
      const rows = (await folderRows(store, accountId, wanted)).rows;
      const uidvalidity = Number(await store.readUidValidity(wanted)) || 0;
      const unseen = rows.filter(r => !r.flags.includes('\\Seen')).length;
      return {
        exists: rows.length,
        uidvalidity,
        uidnext: 0,
        unseen,
      };
    },

    /**
     * Rows of the given folder (default: the open dir; or an explicit
     * fromUid/toUid range), newest uid first, \\Deleted rows gone. Headers
     * come from the persistent index (subset reads never prune it).
     */
    async listFiles({page = 0, pageSize = 20, fromUid, toUid, folder = selected} = {}) {
      const source = folderOrSelected(folder);
      let rows = (await folderRows(store, accountId, source)).rows;
      if (fromUid != null) {
        const lo = Number(fromUid);
        const hi = toUid != null ? Number(toUid) : lo;
        return summarize(await withMeta(rows.filter(r => r.uid >= lo && r.uid <= hi), store));
      }
      const start = page * pageSize;
      return summarize(await withMeta(rows.slice(start, start + pageSize), store));
    },

    /**
     * Conversations of the given folder (default: the open dir), newest
     * thread first (threads.mjs). A full-folder read: the index prunes
     * against it, and the first read of a cold folder parses every header —
     * report {done, total} through `onProgress` so the view can show the
     * indexing progress. Every thread is stamped with its folder (`dir`) —
     * the row identity the views and events carry around, so a caller never
     * has to trust the mutable open-dir slot.
     */
    async listThreads({folder = selected, onProgress = null} = {}) {
      const source = folderOrSelected(folder);
      const {rows} = await folderRows(store, accountId, source);
      const threads = groupThreads(await withMeta(rows, store, {prune: true, onProgress}));
      // seed the delta cache from the full read: the rows are fresh,
      // meta-parsed folderRows shape — the next delta only diffs. Eager is
      // fine here (unlike the delta path): these rows are the disk truth
      // itself, so a caller discarding this load() loses nothing.
      const uidvalidity = Number(await store.readUidValidity(source)) || 0;
      dirCache = {
        folder: source,
        uidvalidity,
        rows: new Map(rows.map(row => [row.uid, row])),
      };
      return withDir(threads, source);
    },

    /**
     * Delta-aware variant of listThreads() for the post-sync in-place
     * reconcile: one cheap listing sweep (uid + flags come from the
     * filenames — no content reads), then a per-uid diff against the
     * single-slot cache of the last full read. Unchanged messages reuse
     * the cached row objects — no header re-parse; a message's headers
     * cannot change under one uid (flag truth is the filename). Returns
     * {changed, threads, added, removed, flagged, commit} so callers can
     * skip the DOM entirely when the sweep matched the cache exactly —
     * and so a caller whose result turned stale mid-read (a newer
     * sync()/load() superseded its token) can DISCARD it without having
     * already lost the diff: this call never mutates dirCache itself,
     * commit() is what installs the reconciled rows (and only the read
     * holding the newest token may call it). A folder change, uidvalidity
     * change or a cold cache falls back to the full read (whose rows
     * arrive behind the same commit shape). commit is null when
     * changed:false — nothing to install. The folder defaults to the open
     * dir but is resolved once, up front, and passed explicitly by the
     * view (list.mjs sync()).
     */
    async listThreadsDelta({folder = selected} = {}) {
      const source = folderOrSelected(folder);
      const local = await store.listLocal(source);
      const uidvalidity = Number(await store.readUidValidity(source)) || 0;
      const cache = dirCache;
      const freshSheet = !local || cache?.folder !== source ||
        (uidvalidity && cache?.uidvalidity && uidvalidity !== cache.uidvalidity);
      // installs the reconciled rows this read produced; captured locally so
      // a late call can never overwrite a NEWER read's cache state (the
      // folder is resolved once, up front — a completion never re-reads the
      // mutable open-dir slot)
      const commitInto = rows => {
        dirCache = {
          folder: source,
          uidvalidity,
          rows: new Map(rows.map(row => [row.uid, row])),
        };
      };
      if (freshSheet) {
        // missing mirror: the folder is not a Maildir on disk — the same
        // 'no such mailbox' openDir() raises (err.code 'mirror') so the
        // page shows the tree's replacement flow, never a silent clear
        if (!local) {
          const err = new Error('no such mailbox: ' + source);
          err.code = 'mirror';
          throw err;
        }
        const rows = await deltaRows(local, source, store);
        return {
          changed: true,
          threads: withDir(groupThreads(rows), source),
          added: [],
          removed: [],
          flagged: [],
          commit: () => commitInto(rows),
        };
      }
      // the live uid+flag truth from the filenames; \Deleted rows leave the
      // view (folderRows() keeps them out — interlopers included: a
      // locally deleted routed/moved message must leave the list exactly
      // like a regular one, or every sync's reconcile burst would keep
      // re-serving it), interlopers join by uid as
      // usual. No content reads. All reconciliation lands on a CANDIDATE
      // map — the cache itself only moves on commit().
      const next = new Map(cache.rows);
      const live = new Map();   // uid → flags on disk right now
      for (const [uid, entry] of local.entries) {
        if (!entry.flags.includes('\\Deleted')) {
          live.set(uid, [...(entry.flags ?? [])]);
        }
      }
      for (const interloper of local.interlopers ?? []) {
        if (!(interloper.flags ?? []).includes('\\Deleted')) {
          live.set(interloper.uid, [...(interloper.flags ?? [])]);
        }
      }
      let removedUids = [];
      const added = [];
      const touched = [];
      for (const [uid, flags] of live) {
        const row = cache.rows.get(uid);
        if (!row) {
          added.push(uid);
        }
        else if (!sameSet(flags, row.flags)) {
          next.set(uid, {...row, flags});   // identity kept; subject/from/date hold
          touched.push(uid);
        }
      }
      removedUids = [...cache.rows.keys()].filter(uid => !live.has(uid));
      for (const uid of removedUids) {
        next.delete(uid);
      }
      if (!added.length && !removedUids.length && !touched.length) {
        return {changed: false, threads: null, added: [], removed: [], flagged: [],
          commit: null};
      }
      // new arrivals: build rows, parse their headers only. Interlopers
      // join as folderRows() serves them — \Deleted ones never reach the
      // live map above, so they are neither added nor kept.
      if (added.length) {
        const byUid = new Map([...local.entries, ...local.interlopers]);
        const fresh = [];
        for (const uid of added) {
          const entry = byUid.get(uid);
          if (!entry) {
            continue;   // raced away between sweep and read — next call retruths
          }
          const row = skeletonRow(entry, source);
          row.flags = live.get(uid);   // sameSet-reconciled copy
          fresh.push(row);
        }
        await withMeta(fresh, store);
        for (const row of fresh) {
          next.set(row.uid, row);
        }
      }
      const rows = [...next.values()].sort((a, b) => b.uid - a.uid);
      return {
        changed: true,
        threads: withDir(groupThreads(rows), source),
        added,
        removed: removedUids,
        flagged: touched,
        commit: () => commitInto(rows),
      };
    },

    async readFile(uid, folder = selected) {
      return await readMessage(store, accountId, folderOrSelected(folder), uid);
    },

    /**
     * Flags of one message of the given folder (default: the open dir) —
     * the maildir filename truth, no content read. null when the uid no
     * longer lists (purged, \\Deleted or moved to another folder):
     * folderRows() keeps those rows out. The preview's fs-event refresh
     * runs on this alone — flag truth lives in the filename, so the body
     * never needs a re-read.
     */
    async readFlags(uid, folder = selected) {
      const source = folderOrSelected(folder);
      const {rows} = await folderRows(store, accountId, source);
      const row = rows.find(r => r.uid === Number(uid));
      return row ? [...row.flags] : null;
    },

    async search(options) {
      const {
        dir,
        query,
        allFolders = false,
        onPage = null,
        onProgress = null,   // header-indexing {done, total} per folder read
        signal = null,       // AbortSignal — a superseded search is cancelled
      } = options ?? {};
      return searchFolders(store, accountId, allFolders ? null : (dir ?? selected), query, onPage, onProgress, signal);
    },

    /**
     * Unread/total sweep. `onlyDirs` (server folder names) restricts the
     * scan to the folders a burst of fs-events actually touched — the
     * full-account sweep is the caller's cold start / tree rebuild path.
     */
    async listDirCounts(onProgress, onlyDirs = null) {
      const wanted = Array.isArray(onlyDirs) && onlyDirs.length
        ? new Set(onlyDirs.map(String))
        : null;
      const dirs = (await api.listDirs()).filter(d => !wanted || wanted.has(d.name));
      const out = [];
      for (const d of dirs) {
        const {rows} = await folderRows(store, accountId, d.name);
        const unread = rows.filter(r => !r.flags.includes('\\Seen')).length;
        const page = {name: d.name, unread, total: rows.length};
        out.push(page);
        if (typeof onProgress === 'function') {
          try {
            onProgress(page);
          }
          catch {}
        }
      }
      return out;
    },

    // ---- mutations: pure local file edits (maildir semantics) ----
    // flags   → the maildir info letters rewrite themselves (S R F T D plus
    //           the a..e star-color keywords; unknown IMAP keywords cannot
    //           be filename-encoded and drop)
    // delete  → the T (Deleted) letter; the sync engine replays the server
    //           purge from the filename truth on its own device
    // move    → the file renames into the target folder keeping its uid —
    //           the sync engine reads the FMD5 mismatch as a pending move

    async setFlags(uids, addFlags, removeFlags, folder = selected) {
      const source = folderOrSelected(folder);
      const wanted = new Set((uids ?? []).map(Number));
      const add = (addFlags ?? []).map(String);
      const remove = (removeFlags ?? []).map(String);
      const {rows} = await folderRows(store, accountId, source);
      let touched = false;
      const touchedUids = [];
      for (const row of rows) {
        if (!wanted.has(row.uid)) {
          continue;
        }
        const flags = new Set(row.flags);
        for (const f of add) flags.add(f);
        for (const f of remove) flags.delete(f);
        const next = [...flags];
        if (sameSet(next, row.flags)) {
          continue;
        }
        await store.renameMessage(source, row.entry, {flags: next});
        touched = true;
        touchedUids.push(row.uid);
      }
      if (touched) {
        reportEdit({
          accountId,
          uids: touchedUids,
          srcDir: source,
          addFlags: add,
          removeFlags: remove
        });
      }
      return 0;
    },

    async moveTo(uids, mailbox, folder = selected) {
      const source = folderOrSelected(folder);
      const target = normalizeFolderPath(mailbox, store.delimiter);
      if (!target || target === source) {
        throw new Error('move: a distinct target folder is required');
      }
      const wanted = new Set((uids ?? []).map(Number));
      const {rows} = await folderRows(store, accountId, source);
      const candidates = rows.filter(r => wanted.has(r.uid));
      if (!candidates.length) {
        throw new Error('move: messages are no longer in the local folder');
      }
      for (const row of candidates) {
        // keepFmd5: the renamed file keeps the source folder's FMD5 — the
        // offlineimap "pending move" marker the sync engine reads back as
        // one server MOVE (never a delete + append)
        await store.moveMessage(source, row.entry, target, row.uid, {keepFmd5: true});
      }
      reportEdit({
        accountId,
        uids: candidates.map(r => r.uid),
        srcDir: source,
        destDir: target
      });
      return candidates.length;
    },

    async deleteMessages(uids, folder = selected) {
      const source = folderOrSelected(folder);
      const wanted = new Set((uids ?? []).map(Number));
      const {rows} = await folderRows(store, accountId, source);
      const candidates = rows.filter(r => wanted.has(r.uid));
      if (!candidates.length) {
        throw new Error('delete: messages are no longer in the local folder');
      }
      for (const row of candidates) {
        const flags = [...row.flags.filter(f => f !== '\\Deleted'), '\\Deleted'];
        await store.renameMessage(source, row.entry, {flags});
      }
      reportEdit({
        accountId,
        uids: candidates.map(r => r.uid),
        srcDir: source,
        addFlags: ['\\Deleted']
      });
      return candidates.length;
    },

    async purgeMessages(uids, folder = selected, {approveServerDelete = false} = {}) {
      const source = folderOrSelected(folder);
      const wanted = new Set((uids ?? []).map(Number));
      const {rows} = await folderRows(store, accountId, source);
      const candidates = rows.filter(r => wanted.has(r.uid));
      if (!candidates.length) {
        throw new Error('purge: messages are no longer in the local folder');
      }
      let purged = 0;
      // Tombstones BEFORE the files go. The journal write is the durability
      // boundary: if it fails, no local file is removed. A content-read
      // failure falls back to the last snapshot identity; a tombstone with
      // msgid:null still protects the ordinary folder/uid case.
      const snapshot = await store.loadState().catch(() => null);
      const hasMarkers = candidates.some(row => row.entry.fmd5 &&
        row.entry.fmd5 !== md5hex(source));
      const localFolders = hasMarkers ? await store.listFolders().catch(() => []) : [];
      const tombstones = [];
      for (const row of candidates) {
        let owner = source;
        if (row.entry.fmd5 && row.entry.fmd5 !== md5hex(source)) {
          owner = localFolders.find(folder => md5hex(folder) === row.entry.fmd5) ?? null;
        }
        const ownerState = owner ? snapshot?.folders?.[owner] ?? null : null;
        let msgid = null;
        try {
          msgid = await msgidOf(await store.readFile(row.entry));
        }
        catch {
          msgid = ownerState?.messages?.[row.uid]?.msgid ?? null;
        }
        let uidvalidity = owner ? ownerState?.uidvalidity ?? null : null;
        if (owner && uidvalidity == null) {
          uidvalidity = await store.readUidValidity(owner).catch(() => null);
        }
        tombstones.push({
          // A moved marker carries its SOURCE folder's uid. Journal it there
          // so deleting the marker can never purge an unrelated server row
          // with the same uid in the folder the marker happens to sit in.
          folder: owner ?? source,
          uid: row.uid,
          msgid,
          at: new Date().toISOString(),
          ...(uidvalidity != null ? {uidvalidity} : {}),
          ...(approveServerDelete ? {approved: true} : {}),
          ...(owner ? {} : {foreign: true})
        });
      }
      await store.addTombstones(tombstones);
      for (const row of candidates) {
        // hard removal of the message file; a missing file is not an error
        if (await store.removeMessage(row.entry)) {
          purged++;
        }
      }
      reportEdit({
        accountId,
        uids: candidates.map(r => r.uid),
        srcDir: source
      });
      return purged;
    },

    async createDir(name) {
      if (typeof name !== 'string' || !name.trim()) {
        throw new Error('createDir: folder name required');
      }
      await store.folder(name.trim(), {create: true});
      reportEdit({accountId, srcDir: name.trim()});
    },

    /**
     * Writes the compose dialog's message into one folder's new/ as a
     * fresh unread mail file. The html arrives raw from the editor —
     * sanitizeHtml reduces it to the basic tag set before the bytes are
     * built, and the plain-text alternative derives from the sanitized
     * markup. The sync engine then owns the rest: its next run sees a
     * local-born file, APPENDs the bytes to the server folder, removes
     * the local file and re-pulls the canonical copy under the server's
     * uid — the placeholder uid this write returns is interim by design.
     * @param {string} folder the destination (server-spelled) folder
     *   name; falls back to the open dir
     * @param {object} fields the dialog's {from, fromName, to, cc, bcc,
     *   subject, html[, plain]} — bcc is accepted and never written
     * @returns {Promise<number>} the interim uid
     */
    async composeMessage(folder, fields = {}) {
      const target = normalizeFolderPath(
        String(folder ?? selected ?? ''), store.delimiter);
      if (!target) {
        throw new Error('composeMessage: a folder is required');
      }
      // no silent resurrection: a folder that vanished while the dialog
      // was open (a background sync deleted it) fails like openDir does
      const maildir = await store.folder(target, {create: false});
      if (!maildir) {
        const err = new Error('no such mailbox: ' + target);
        err.code = 'mirror';
        throw err;
      }
      // empty body → no DOM parse at all; otherwise the editor's markup is
      // reduced to the basic tag set and the plain alternative derives
      // from the sanitized result
      const rawHtml = String(fields.html ?? '');
      const html = rawHtml ? sanitizeHtml(rawHtml) : '';
      const plain = typeof fields.plain === 'string' && fields.plain.length
        ? fields.plain
        : (html ? htmlToPlain(html) : '');
      const raw = buildMessage({...fields, html, plain});
      const uid = nextComposeUid();
      // no flags: the file lands in new/ as fresh unread mail
      await writeFile(store.fs, maildir, target, uid, [], raw);
      // the write's fs-event reconciles the views; the report marks the
      // folder so the next scheduled/dir sync uploads the message
      reportEdit({accountId, srcDir: target});
      return uid;
    },

    async deleteDir(name) {
      if (typeof name !== 'string' || !name) {
        throw new Error('deleteDir: folder name required');
      }
      await removeFolderDir(store, name);
      reportEdit({accountId, srcDir: name});
    },

    async idle() {
      return {type: 'interrupt'};
    },

    // local no-op: there is no engine to prompt; the facade keeps the same
    // surface for the UI and answers with the disk state
    async syncNow() {
      return api.lastSynced();
    },

    /** last full-sync stamp of the account's .sync-state.json, ms or null */
    async lastSynced() {
      try {
        const snap = await loadSnapshot(store.fs, store.account);
        const t = Date.parse(snap?.lastSyncAt);
        return Number.isNaN(t) ? null : t;
      }
      catch {
        return null;
      }
    },
  };

  return api;
}

const upper = s => String(s ?? '').toUpperCase();

// strips the fields the list view actually renders
function summarize(rows) {
  return rows.map(r => ({
    uid: r.uid,
    flags: [...r.flags],
    subject: r.subject,
    from: r.from,
    date: r.date,
    size: null,
  }));
}

// Stamp each ThreadSummary with the folder it came from — the row identity
// every view and event carries (search results arrive pre-stamped by
// listThreadsFromRows; folder reads stamp here). A view acting on a row
// then always names an explicit folder, never the mutable open-dir slot.
function withDir(threads, folder) {
  return (Array.isArray(threads) ? threads : []).map(t => ({...t, dir: folder}));
}

function sameSet(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  const s = new Set(b);
  return a.every(f => s.has(f));
}

// One empty folderRows-shaped row built from a listLocal entry; meta fills
// in later (withMeta), flags arrive from the filename.
function skeletonRow(entry, folder) {
  return {
    entry,
    folder,
    uid: entry.uid,
    flags: [...(entry.flags ?? [])],
    subject: null,
    from: null,
    date: null,
    messageId: null,
    references: null,
    inReplyTo: null,
  };
}

// Seed rows for the delta cache from one listLocal() result, same
// shape/semantics as folderRows(): \Deleted gone from the entries AND the
// interlopers (deleted mail leaves every view — a locally deleted
// routed/moved message must not linger on or return with a sync's
// reconcile bursts), meta parsed
// (a FULL-folder read — the index prunes against it), newest first.
async function deltaRows(local, folder, store) {
  const rows = [];
  for (const entry of local.entries.values()) {
    if (entry.flags.includes('\\Deleted')) {
      continue;
    }
    rows.push(skeletonRow(entry, folder));
  }
  for (const interloper of local.interlopers ?? []) {
    if ((interloper.flags ?? []).includes('\\Deleted')) {
      continue;
    }
    rows.push(skeletonRow(interloper, folder));
  }
  rows.sort((a, b) => b.uid - a.uid);
  await withMeta(rows, store, {prune: true});
  return rows;
}

// remove the Maildir triple + .uidvalidity of one folder (leaf deletions only)
async function removeFolderDir(store, folder) {
  // the store's own delimiter: a nested name must spell the flat Maildir
  // dir exactly as the store does ("Parent/Sub" on a '.'-hierarchy account
  // is the flat "Parent.Sub") — the '/' default maps a '.'- or
  // '\'-hierarchy name onto a path that does not exist, the remove
  // silently misses and the folder is back at the next tree read
  const direction = dirNameFor(folder, store.delimiter);
  try {
    await store.fs.writer.remove(joinPath(store.account, direction), {recursive: true});
  }
  catch {
    /* gone already */
  }
}

// ---- folder-scoped local search ------------------------------------------------

// A cancelled search throws this (DOMException-shaped, like fetch does);
// the caller's token guard already discards everything stale.
function searchAborted(signal) {
  if (signal?.aborted) {
    const e = new Error('search aborted');
    e.name = 'AbortError';
    throw e;
  }
}

// Body-field resolution (read + full postal-mime parse per row) is the
// heavy part of a text search: hand the UI thread a slice of it back
// periodically so typing and scrolling stay live mid-scan.
const SEARCH_YIELD_EVERY = 20;
const yieldToUi = () => new Promise(resolve => setTimeout(resolve, 0));

async function searchFolders(store, accountId, onlyDir, query, onPage, onProgress = null, signal = null) {
  const terms = parseQuery(query);
  if (!terms.length) {
    return [];
  }
  searchAborted(signal);
  const dirs = onlyDir
    ? [onlyDir]
    : (await store.listFolders()).filter(n => upper(n) !== 'EXPORTS');
  if (!dirs.length) {
    throw new Error('search: no dir given and none open');
  }
  const out = [];
  for (const folder of dirs) {
    searchAborted(signal);
    const {rows} = await folderRows(store, accountId, folder);
    if (onPage) {
      try {
        onPage({name: folder, done: 0, total: rows.length});
      }
      catch {}
    }
    // full-folder read (the index prunes against it); the first sweep of a
    // cold folder parses every header — progress rides onProgress
    let sinceYield = 0;
    for (const row of await withMeta(rows, store, {prune: true, onProgress})) {
      searchAborted(signal);
      if (row.flags.includes('\\Deleted')) {
        continue;
      }
      if (await matchMessage(row, terms, store, accountId)) {
        out.push(row);
      }
      if (++sinceYield >= SEARCH_YIELD_EVERY) {
        sinceYield = 0;
        await yieldToUi();
      }
    }
  }
  return listThreadsFromRows(store, accountId, out);
}

// ThreadSummary[] of matching rows, tagged with their folder (the views show
// the folder name on all: imports results like the old mirror search did).
// The rows arrive hydrated (searchFolders' per-folder reads indexed them) —
// no re-hydration here: a subset re-run would prune nothing anyway, but it
// would also parse nothing, so this is a pure grouping pass.
async function listThreadsFromRows(store, accountId, rows) {
  const byFolder = new Map();
  for (const row of rows) {
    let list = byFolder.get(row.folder);
    if (!list) {
      list = [];
      byFolder.set(row.folder, list);
    }
    list.push(row);
  }
  const out = [];
  for (const [folder, list] of byFolder) {
    const threads = groupThreads(list);
    for (const t of threads) {
      out.push({...t, dir: folder});
    }
  }
  out.sort((a, b) => (Date.parse(String(b.date ?? '')) || 0) - (Date.parse(String(a.date ?? '')) || 0));
  return out;
}

// ---- query language (same grammar as the old mirror search) ---------------------

const FLAG_KEYWORDS = {
  unseen: 'UNSEEN',
  seen: 'SEEN',
  flagged: 'FLAGGED',
  starred: 'FLAGGED',   // colored-star alias: any \Flagged message matches
  answered: 'ANSWERED',
  deleted: 'DELETED',
};

function parseQuery(query) {
  const raw = String(query ?? '').trim();
  if (!raw) {
    return [];
  }
  const terms = [];
  for (const token of raw.split(/\s+/)) {
    if (!token) {
      continue;
    }
    const m = token.match(/^(not:)?(from|to|subject|body|text|since|before|is):(.*)$/i);
    const neg = !!m?.[1];
    if (!m) {
      terms.push({neg, key: null, value: token, raw: token});
      continue;
    }
    const key = m[2].toLowerCase();
    const value = (m[3] ?? '').replace(/^"(.*)"$/, '$1');
    if (/^(since|before)$/.test(key) && !value) {
      continue;
    }
    if (/^is$/.test(key) && !value) {
      continue;
    }
    terms.push({neg, key, value, raw: token});
  }
  return terms;
}

const textHits = (hay, needle) =>
  String(hay ?? '').toLowerCase().includes(String(needle).toLowerCase());

function hasAnyFlag(flags, keyword) {
  const set = Array.isArray(flags) ? flags.map(String) : [];
  switch (keyword) {
    case 'UNSEEN': return !set.includes('\\Seen');
    case 'SEEN': return set.includes('\\Seen');
    case 'FLAGGED': return set.includes('\\Flagged');
    case 'ANSWERED': return set.includes('\\Answered');
    case 'DELETED': return set.includes('\\Deleted');
    default: return false;
  }
}

function parseImapDate(value) {
  const m = String(value).trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (!m) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : new Date(t);
  }
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const month = months.indexOf(m[2].toLowerCase());
  if (month === -1) {
    return null;
  }
  const d = new Date(Number(m[3]), month, Number(m[1]));
  return Number.isNaN(d.getTime()) ? null : d;
}

function dateMatches(term, message) {
  const t = Date.parse(String(message.date ?? ''));
  if (!t) {
    return false;
  }
  const d = new Date(t);
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dd = new Date(term.date);
  const cmp = new Date(dd.getFullYear(), dd.getMonth(), dd.getDate()).getTime();
  return term.key === 'since' ? day >= cmp : day < cmp;
}

// Lazy per-row body field resolver (full postal-mime): body text + To.
async function matchMessage(row, terms, store, accountId) {
  for (const term of terms) {
    let hit = false;
    if (term.key === null) {
      const needle = term.value.toLowerCase();
      hit = [row.subject, row.from, String(row.date ?? '')]
        .some(v => String(v ?? '').toLowerCase().includes(needle));
      if (!hit) {
        const fields = await bodyFields(store, accountId, row);
        hit = [fields.to, fields.bodyText].some(v => String(v ?? '').toLowerCase().includes(needle));
      }
    }
    else if (term.key === 'subject') {
      hit = textHits(row.subject, term.value);
    }
    else if (term.key === 'from') {
      hit = textHits(row.from, term.value);
    }
    else if (term.key === 'to' || term.key === 'body' || term.key === 'text') {
      const fields = await bodyFields(store, accountId, row);
      if (term.key === 'to') {
        hit = textHits(fields.to, term.value);
      }
      else if (term.key === 'body') {
        hit = textHits(fields.bodyText, term.value);
      }
      else {
        hit = [row.subject, row.from, fields.to, fields.bodyText]
          .some(v => textHits(v, term.value));
      }
    }
    else if (term.key === 'is') {
      hit = hasAnyFlag(row.flags, FLAG_KEYWORDS[term.value.toLowerCase()] ?? term.value.toUpperCase());
    }
    else if (term.key === 'since' || term.key === 'before') {
      term.date = parseImapDate(term.value);
      hit = term.date != null ? dateMatches(term, row) : false;
    }
    if (term.neg ? hit : !hit) {
      return false;
    }
  }
  return true;
}

// fully parsed body fields (body text + to), memoized per uid+folder
const bodyCache = new Map();

async function bodyFields(store, accountId, row) {
  const key = accountId + '\u0000' + row.folder + '\u0000' + row.uid;
  let hit = bodyCache.get(key);
  if (hit) {
    return hit;
  }
  const fields = {bodyText: '', to: ''};
  try {
    const raw = await readMessage(store, accountId, row.folder, row.uid, row.entry ?? null);
    const email = await postalMime().parse(raw);
    const parts = [];
    if (email.text) {
      parts.push(email.text);
    }
    if (email.html) {
      parts.push(String(email.html).replace(/<[^>]+>/g, ' '));
    }
    fields.bodyText = parts.join(' ');
    fields.to = (Array.isArray(email.to) ? email.to : [])
      .map(a => [a?.name, a?.address].filter(Boolean).join(' '))
      .filter(Boolean)
      .join(' ');
  }
  catch {
    /* unreadable body: header-only matching */
  }
  bodyCache.set(key, fields);
  if (bodyCache.size > 400) {
    bodyCache.clear();
  }
  return fields;
}

// ---- exports kept for the UI modules --------------------------------------------


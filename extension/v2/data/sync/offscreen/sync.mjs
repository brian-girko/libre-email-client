// sync.mjs — offlineimap-style two-way sync: one IMAP account <-> a local
// Maildir tree, driven exclusively through client.mjs (never core/).
//
// Pipeline: plan() = survey + classify, with NO writes. describePlan()
// renders it for humans/dry-run. apply(plan) is the only place with side
// effects: it executes the plan, reconciles against a post-apply survey and
// writes the new snapshot (.sync-state.json) as the FINAL step — an
// interrupted run therefore replays identical diffs next time.
//
// Conflict policy: server wins.
//   - flags edited on both sides          → server flags, local edit dropped
//   - deleted locally, edited on server   → kept on server, re-pulled
//   - moved locally, deleted on server    → local copy dropped
//   - moved both sides differently        → server position wins
//
// Classification: per folder we hold three known-good views:
//   K  the snapshot (uid → {msgid, flags})
//   S  the server rows (uid → {flags, size, ...})
//   L  local maildir files (uid → entry; filename carries uid/flags/FMD5)
// plus an identity index for every uid that is new on the server since K
// (downloaded once — the basis of move detection across folders).
//
//   K−S, still local       → server moved/relocated (msgid match) or purged
//   K−L, S still has it    → local deletion pushed to the server (unless
//                             the server edited it: conflict → re-pull);
//                             with no foreign-FMD5 file anywhere in the
//                             handle the delete asks the user first
//                             (confirmPurge gate, sync page)
//                             tombstones (.tombstones.json — locally
//                             deleted mail recorded at purge time) override
//                             the conflict rule and the S−K pull: deleted
//                             locally means never re-added, the server
//                             copy follows
//   L file with foreign FMD5 X → local move out of X, pushed as server move;
//                             the kept copy is PAIRED with the fresh
//                             destination uid in the post-apply survey
//                             (unique byte size) and renamed in place —
//                             no re-download; ambiguity falls back to a
//                             drop + refetch
//   S−K                    → new mail: pull — unless a pending-move file
//                             claims the uid while its snapshot record is
//                             gone (lost-snapshot shape): verified by msgid
//                             and replayed as a server MOVE (self-heal)
//                             with a `route` finder configured, a pulled
//                             INBOX message is WRITTEN straight into its
//                             filter's destination dir (first match wins):
//                             the source FMD5 stamps the file, so the
//                             routed pull is a pending move the next run
//                             replays as a server MOVE — the post-sync
//                             filter pass only re-filters unrouted
//                             leftovers
//   flag deltas vs K       → local edit pushes to server; server edit
//                             rewrites the local name (server wins on both)
//   uidvalidity mismatch   → resync: wipe the folder locally, re-pull all

'use strict';

import {KNOWN_FLAG_NAMES, knownFlags, md5hex, normalizeFolderPath, sameFolder, sameFlags, isIgnoredFolder, STAR_COLOR_KEYWORDS} from '../maildir.mjs';
import {msgidOf, validateMail} from '../snapshot.mjs';

// server flags that never mean anything outside their session — never
// stored, never compared (a "\Recent" would churn the snapshot every run)
const SESSION_FLAGS = new Set(['\\Recent']);
const readableFlags = flags => (flags ?? []).filter(f => !SESSION_FLAGS.has(f));

const UID_WINDOW = 500;                 // floor stride: dense areas page this size
const UID_STRIDE_MAX = UID_WINDOW * 32; // 16000: the cap for skipping gaps
// flag-only sweeps page much wider than envelope sweeps: the response is a
// fraction of the size (no ENVELOPE, no size item per row)
const FLAGS_WINDOW = 5000;                 // floor stride: dense areas page this size
const FLAGS_STRIDE_MAX = FLAGS_WINDOW * 4; // 20000: the cap for skipping gaps
const RAW_BUDGET = 32 * 1024 * 1024;

// hard ceiling on one message FETCH: a wedged bridge stream never resolves
// (and the wasm FIFO chain stays jammed behind it — see core/rust-imap-client/
// api.mjs), so a hung fetch must abort the run and let withSession rebuild
// the whole stack; the timeout line tells the loop to rethrow
const FETCH_TIMEOUT = Number(globalThis.process?.env?.SYNC_FETCH_TIMEOUT_MS) || 2 * 60 * 1000;

/** size of one pull run in messages and bytes: above this the plan warns */
const HEAVY_MESSAGES = 200;
const HEAVY_BYTES = 50 * 1024 * 1024;

function humanBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) {
    return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  }
  if (bytes >= 1024 * 1024) {
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

/** log-line truncation for subjects (same rule as filters/run.mjs) */
const ROUTE_SUBJECT_MAX = 80;
const truncSubject = text => {
  const s = String(text ?? '');
  return s.length > ROUTE_SUBJECT_MAX ? s.slice(0, ROUTE_SUBJECT_MAX - 1) + '…' : s;
};

/**
 * One message fetch under a hard ceiling: a wedged FETCH never resolves and
 * jams the wasm FIFO forever, so the race rejects for both phases (mining,
 * pull) and the run is torn down instead of sitting silent forever.
 */
function guardedFetch(promise, label) {
  let timer;
  const cap = new Promise((_, reject) => {
    timer = setTimeout(() =>
      reject(new Error(`${label}: FETCH timed out after ${FETCH_TIMEOUT / 1000}s`)),
    FETCH_TIMEOUT);
  });
  return Promise.race([promise, cap]).finally(() => clearTimeout(timer));
}

// Engine-abort sniff: a ceiling hit marks a wedge the stack cannot
// recover from — "FETCH timed out after …" (guardedFetch here) as well as
// the facade's own caps ("connect/call/close timed out after …", see
// offscreen/client.mjs, SYNC_CMD_TIMEOUT_MS). ANY such awaited ceiling
// aborts the run and lets withSession rebuild everything; it must never
// degrade into a per-op failedOp spiral (each retry would re-wedge).
const fetchTimedOut = e => String(e?.message || '').includes('timed out after');

/** [1,2,3,4] via 2 → [[1,2],[3,4]] */
function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) {
    out.push(list.slice(i, i + size));
  }
  return out;
}

const KIND2KEY = {
  resync: 'resyncs',
  createServerFolder: 'serverFolderCreates',
  deleteServerFolder: 'serverFolderDeletes',
  purgeLocal: 'removed',
  dropLocal: 'droppedDirs',
  relocate: 'localMoves',
  reflag: 'localFlagChanges',
  adopt: 'adopted',
  append: 'pushed',
  flagsServer: 'serverFlagChanges',
  deleteServer: 'serverDeletes',
  moveServer: 'serverMoves',
  pull: 'added'
};
const TIER = {
  resync: 0, createServerFolder: 0, deleteServerFolder: 0, purgeLocal: 1, dropLocal: 1, relocate: 2,
  reflag: 3, append: 4, flagsServer: 5, deleteServer: 6, moveServer: 7, pull: 8
};

function blankCounts() {
  return {
    added: 0, removed: 0, droppedDirs: 0, pushed: 0,
    localFlagChanges: 0, localMoves: 0,
    serverFlagChanges: 0, serverDeletes: 0, serverFolderDeletes: 0, serverFolderCreates: 0, serverMoves: 0,
    resyncs: 0, adopted: 0
  };
}

function blankSummary() {
  return {
    added: 0, removed: 0, droppedDirs: 0, localFlagChanges: 0, localMoves: 0,
    serverFlagChanges: 0, serverDeletes: 0, serverFolderDeletes: 0, serverFolderCreates: 0, serverMoves: 0,
    keptLocalMoves: 0,
    resyncs: 0, adopted: 0, skipped: 0, failed: 0,
    ops: {}, conflicts: 0, warnings: 0, folders: {}
  };
}

export function describeOp(op) {
  switch (op.kind) {
    case 'resync':
      return `resync ${op.folder} (${op.reason ?? 'uidvalidity changed'})`;
    case 'createServerFolder':
      return `create server folder ${op.folder} (born-local)`;
    case 'deleteServerFolder':
      return `delete server folder ${op.folder} (${op.reason ?? 'local dir deleted'})`;
    case 'pull':
      return `pull  ${op.folder}/${op.uid} to local${op.size != null ? ` (${op.size}B)` : ''}`;
    case 'purgeLocal':
      return `drop  local ${op.folder}/${op.uid}`;
    case 'dropLocal':
      return `drop  local dir ${op.folder} (${op.messages ?? 0} message(s))`;
    case 'relocate':
      return `move  local ${op.folder}/${op.uid} → ${op.toFolder}/${op.toUid}`;
    case 'reflag':
      return `flags local ${op.folder}/${op.uid} [${(op.flags ?? []).join(',')}]`;
    case 'flagsServer':
      return `push  flags ${op.folder}/${op.uid} +[${(op.add ?? []).join(',')}] -[${(op.remove ?? []).join(',')}]`;
    case 'append':
      return `upload ${op.folder}/${op.fileName}${op.size != null ? ` (${op.size}B)` : ''}`;
    case 'deleteServer':
      return `delete on server ${op.folder}/${op.uid}`;
    case 'moveServer':
      return `move  on server ${op.folder}/${op.uid} → ${op.toFolder}` +
        (op.fallback ? ' (no MOVE: append+delete)' : '');
    default:
      return JSON.stringify(op);
  }
}

/** true when op b can ride in one coalesced narration line with op a */
function sameGroup(a, b) {
  if (a.kind !== b.kind || a.folder !== b.folder) {
    return false;
  }
  switch (a.kind) {
    case 'pull':
    case 'purgeLocal':
    case 'deleteServer':
    case 'append':
      return true;
    case 'relocate':
    case 'moveServer':
      return a.toFolder === b.toFolder;
    case 'reflag':
      return (a.flags ?? []).join(',') === (b.flags ?? []).join(',');
    case 'flagsServer':
      return (a.add ?? []).join(',') === (b.add ?? []).join(',') &&
        (a.remove ?? []).join(',') === (b.remove ?? []).join(',');
    default:
      return false;
  }
}

/**
 * One narration line for a run of same-kind ops: a lone op keeps its
 * describeOp shape; a run of ≥2 collapses into a single count/range line
 * (per-message loop narration would otherwise flood the log pane).
 */
export function describeOpGroup(run) {
  if (run.length === 1) {
    return describeOp(run[0]);
  }
  const op = run[0];
  const n = run.length;
  const uids = run.map(o => Number(o.uid) || 0).filter(u => u > 0);
  // no spread: Math.min(...uids) on a huge run (a whole-folder purge,
  // tens of thousands of uids) blows the max-arguments limit and throws
  let min = null;
  let max = null;
  for (const u of uids) {
    if (min === null || u < min) {
      min = u;
    }
    if (max === null || u > max) {
      max = u;
    }
  }
  const span = min == null ? '' : min === max ? `/${min}` : `/${min}…${max}`;
  const bytes = run.reduce((sum, o) => sum + (Number(o.size) || 0), 0);
  const size = bytes > 0 ? `, ~${humanBytes(bytes)}` : '';
  switch (op.kind) {
    case 'pull':
      return `pull  ${op.folder}${span} to local (${n} message(s)${size})`;
    case 'purgeLocal':
      return `drop  local ${op.folder}${span} (${n} message(s))`;
    case 'deleteServer':
      return `delete on server ${op.folder}${span} (${n} message(s))`;
    case 'append':
      return `upload ${op.folder} (${n} file(s)${size})`;
    case 'relocate':
      return `move  local ${op.folder} → ${op.toFolder} (${n} message(s))`;
    case 'moveServer':
      return `move  on server ${op.folder} → ${op.toFolder} (${n} message(s))`;
    case 'reflag':
      return `flags local ${op.folder} (${n} message(s)) [${(op.flags ?? []).join(',')}]`;
    case 'flagsServer':
      return `push  flags ${op.folder} (${n} message(s))` +
        ` +[${(op.add ?? []).join(',')}] -[${(op.remove ?? []).join(',')}]`;
    default:
      return run.map(o => describeOp(o)).join('\n   ');
  }
}

export function describePlan(plan) {
  const lines = [];
  if (!plan.ops.length && !plan.conflicts.length) {
    lines.push({type: 'plan', content: 'no changes — server and local copies agree'});
  }
  const byFolder = new Map();
  for (const op of plan.ops) {
    (byFolder.get(op.folder) ?? byFolder.set(op.folder, []).get(op.folder)).push(op);
  }
  for (const [folder, list] of [...byFolder.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push({type: 'plan', content: folder});
    for (let i = 0; i < list.length;) {
      let j = i + 1;
      while (j < list.length && sameGroup(list[j - 1], list[j])) {
        j++;
      }
      lines.push({type: 'plan', content: '   ' + describeOpGroup(list.slice(i, j))});
      i = j;
    }
  }
  for (const c of plan.conflicts) {
    lines.push({
      type: 'conflict',
      content: `${c.folder}/${c.uid}: ${c.detail} → ${c.resolution}`,
      cls: 'conflict'
    });
  }
  for (const w of plan.warnings) {
    lines.push({type: 'warn', content: w, cls: 'warn'});
  }
  return lines;
}

function summarize(plan) {
  const summary = {
    ops: {},
    folders: {},
    conflicts: plan.conflicts.length,
    warnings: plan.warnings.length,
    skipped: 0,
    failed: 0
  };
  for (const op of plan.ops) {
    summary.ops[op.kind] = (summary.ops[op.kind] ?? 0) + 1;
    const folder = summary.folders[op.folder] ?? (summary.folders[op.folder] = blankCounts());
    const key = KIND2KEY[op.kind];
    if (key) {
      folder[key]++;
    }
  }
  return summary;
}

/** The account's hierarchy delimiter as the survey saw it: INBOX's when
 *  present, else the first surveyed folder's; null when none was seen.
 *  Stamped onto the run summary so the caller can report it — the worker
 *  persists it (sync.delimiter.<id>) and the options page maps '/'-typed
 *  filter paths onto it for '.'-delimiter servers. */
function delimiterOf(survey) {
  const folders = [...(survey?.folders?.values() ?? [])];
  const inbox = folders.find(F => F.name.toUpperCase() === 'INBOX' && F.delimiter);
  return (inbox ?? folders.find(F => F.delimiter))?.delimiter ?? null;
}

/** Resolve a scoped dir name onto the server's own folder spelling. Dir
 *  scopes (dirty marks, badge folders, dir combos) may arrive '/'-typed
 *  ('Zoo/Test') while a '.'-delimiter server lists 'Zoo.Test' — the
 *  mirror's dirs and the engine's snapshot are all server-spelled, so the
 *  scope must canonicalize before ANY of the pipeline's strict
 *  `x.name === only` comparisons run (survey filter, scoped extras, the
 *  apply/snapshot rewrites). Raw server listing in, exact folder name out
 *  (null when nothing matches). */
function resolveOnly(all, wanted) {
  const delim = (all.find(f => (f.name ?? '').toUpperCase() === 'INBOX' && f.delimiter) ??
    all.find(f => f.delimiter))?.delimiter ?? null;
  const norm = delim && delim !== '/' ? String(wanted).replaceAll('/', delim) : wanted;
  return all.find(f => f.name === norm)?.name ?? null;
}

// When `only` names one folder, the whole pipeline (survey, plan, apply,
// snapshot) is scoped to that single dir: the rest of the account keeps its
// snapshot untouched and only that dir's entry is rewritten.
export function createSync(mail, store, {account = null, log = console.log, onProgress = null, only = null, confirmPurge = null, confirmDropDirectory = null, pullBatch = 8, pullQuantum = 10, miningBatch = 100, route = null, ignores = null} = {}) {
  pullQuantum = Math.max(1, Math.floor(Number(pullQuantum) || 10));
  miningBatch = Math.max(1, Math.floor(Number(miningBatch) || 100));
  // the account's folder ignore list (job-carried — the engine has no
  // chrome.storage): ignored folders are NEVER surveyed, planned or applied,
  // and their local mirror copies are kept untouched. The entries are
  // server-spelled names; a folder whose parent is ignored is ignored too
  // (isIgnoredFolder's subtree rule). `isIgn` tests one name against the
  // list — the folder's own delimiter where the caller knows it, the
  // account's discovered delimiter otherwise.
  const ignoreList = (Array.isArray(ignores) ? ignores : [])
    .filter(n => typeof n === 'string' && n);
  const isIgn = (name, delimiter = store.delimiter || '/') =>
    ignoreList.length > 0 && isIgnoredFolder(name, ignoreList, delimiter);
  const emitLog = (type, content, cls = '') =>
    log({type, content, cls});
  let selected = null;
  let last = null;

  // INBOX uids written to disk THIS run — the pull scheduler's commits AND
  // the post-apply arrivals. This is what the offscreen's post-sync filter
  // pass filters (clean run or not): "messages received", not "messages
  // planned" — a pull that never landed has nothing on disk and is
  // correctly absent; a run that died after landing pulls leaves them here
  // for the pass. A copy leaves the engine via landedInboxUids().
  const landedInbox = new Set();
  // INBOX uids whose ROUTING was already decided while landing (a move into
  // the filter's destination dir, a stop anchor or a no-match): the
  // post-sync pass skips them — it is only a fallback for pulls the
  // pull-time router could not place. Exposed via routedInboxUids().
  const routedInbox = new Set();
  // run-level route counters for the end-of-apply summary line
  const routeStats = {moved: 0, kept: 0, unmatched: 0, failed: 0};
  // the run's filter-routing audit: one entry per INBOX routing decision
  // this engine made (moved/stop/self-target/no-match/unparseable/
  // finder-throw/no-filters), collected here and broadcast by the engine
  // host when the run settles (the persistent filter audit — see
  // data/sync/audit.mjs). A killed run loses its entries; the sweep
  // heals the mail and the run-log tail narrates the death.
  const auditLog = [];
  const audit = entry => {
    try {
      auditLog.push({ts: Date.now(), source: 'landing', ...entry});
    }
    catch {}
  };
  // survey cost counters — one line at the end of the survey narrates what
  // the incremental paths actually spent (flag fetches vs envelope windows)
  const surveyCalls = {flags: 0, windows: 0};

  // ---- tombstones: locally deleted mail the snapshot inference must not
  // resurrect --------------------------------------------------------------
  // The client's purgeMessages writes {folder, uid, msgid} at the moment of
  // deletion (data/client/local-api.mjs), and the offscreen's fs-event
  // watcher feeds mid-run deletions straight in via noteTombstones(). The
  // classifier consults the list BEFORE planning a pull, the pull writers
  // re-check it before every write, and apply() prunes at commit time ONLY
  // the entries it resolved — a tombstone whose message is still on the
  // server (purge gate declined, a mid-run skip, a scoped run that never
  // surveyed the folder) stays, so the next run cannot re-add the mail.
  const tombByUid = new Map();   // `${folder}/${uid}` → entry
  const tombByMsgid = new Map(); // msgid → entry (resync fallback)
  const tombLive = new Map();    // `${folder}/${uid}` → entry, fed mid-run
  const tombKey = (folder, uid) => `${folder}/${Number(uid)}`;

  const tombMerge = entry => {
    const normalized = {
      folder: entry.folder,
      uid: Number(entry.uid),
      msgid: entry.msgid || null,
      at: entry.at || null,
      ...(entry.uidvalidity != null ? {uidvalidity: Number(entry.uidvalidity)} : {}),
      ...(typeof entry.approved === 'boolean' ? {approved: entry.approved} : {}),
      ...(entry.foreign === true ? {foreign: true} : {})
    };
    const key = tombKey(normalized.folder, normalized.uid);
    const prev = tombByUid.get(key);
    // A watcher entry often has no msgid/approval because the file is
    // already gone. Merge those missing fields from the durable record
    // instead of overwriting them; a genuinely different identity replaces
    // the old UID's tombstone.
    const identityChanged = !!prev && !!normalized.msgid && !!prev.msgid &&
      normalized.msgid !== prev.msgid;
    const epochChanged = !!prev && normalized.uidvalidity != null && prev.uidvalidity != null &&
      normalized.uidvalidity !== prev.uidvalidity;
    const merged = prev && !identityChanged && !epochChanged ? {
      ...prev,
      ...normalized,
      msgid: normalized.msgid ?? prev.msgid,
      at: normalized.at ?? prev.at,
      ...(normalized.uidvalidity == null && prev.uidvalidity != null
        ? {uidvalidity: prev.uidvalidity} : {}),
      ...(normalized.approved == null && prev.approved != null
        ? {approved: prev.approved} : {})
    } : normalized;
    if (normalized.foreign !== true) {
      delete merged.foreign;
    }
    tombByUid.set(key, merged);
    if (prev?.msgid && prev.msgid !== merged.msgid && tombByMsgid.get(prev.msgid) === prev) {
      tombByMsgid.delete(prev.msgid);
    }
    if (merged.msgid) {
      const indexed = tombByMsgid.get(merged.msgid);
      if (!indexed || indexed === prev) {
        tombByMsgid.set(merged.msgid, merged);
      }
    }
    return merged;
  };

  /** (re)load from the file — merge, never replace: a mid-run watcher feed
   *  (tombLive) is fresher than the file and must survive the refresh.
   *  A damaged journal throws: failing the run is safer than resurrecting
   *  mail whose deletion record could not be read. */
  async function loadTombstones() {
    tombByUid.clear();
    tombByMsgid.clear();
    const entries = await store.loadTombstones();
    for (const e of entries) {
      tombMerge(e);
    }
    for (const entry of tombLive.values()) {
      tombMerge(entry);
    }
  }

  /**
   * The tombstone entry that blocks folder/uid, matched by uid (safe only
   * where uids are trustworthy — never a resync'd folder) or by msgid
   * (folder-agnostic identity: a deleted message must not return anywhere).
   */
  function tombFor(folder, uid, msgid = null, {byUid = true} = {}) {
    if (byUid) {
      const hit = tombByUid.get(tombKey(folder, uid));
      if (hit && hit.foreign !== true) {
        return hit;
      }
    }
    return msgid ? (tombByMsgid.get(msgid) ?? null) : null;
  }

  // ---- pending pulls: this engine's own uncommitted downloads ------------
  // The journal (.pending-pulls.json) is written BEFORE each pull chunk's
  // files land, so a run that dies mid-chunk leaves files whose uids the
  // next run's classifier can recognize as its own leftovers — never as
  // locally-born mail to re-upload. Loaded once per plan (the apply side
  // only appends); the commit prunes entries it resolved. A damaged
  // journal throws: failing the run is safer than losing the re-upload
  // guard (the store falls back to the previous commit's .bak first — see
  // pending-pulls.mjs).
  const pullOrphans = new Map();   // `${folder}/${uid}` → entry
  async function loadPendingPulls() {
    pullOrphans.clear();
    for (const e of await store.loadPendingPulls()) {
      if (e && typeof e.folder === 'string' && e.folder &&
          Number.isInteger(Number(e.uid)) && Number(e.uid) > 0) {
        pullOrphans.set(`${e.folder}/${Number(e.uid)}`, e);
      }
    }
  }

  // ---- pending appends: this engine's own uncommitted uploads ------------
  // The journal (.pending-appends.json) is written BEFORE each APPEND is
  // dispatched, so a run that dies after the upload (before its snapshot
  // commit) leaves the next run a durable record of the content identity
  // it pushed. The in-run facade never replays an ambiguous APPEND, but
  // that guard cannot see across runs: the landed copy is a fresh uid the
  // snapshot does not know, and the local-born classifier would re-plan
  // the upload (append is tier 4, pull is tier 8 — the duplicate would go
  // out BEFORE the canonical copy). Loaded once per plan; folders holding
  // intents force the mining pass so their fresh uids are hash-matched
  // against the intents (the survey's ENVELOPE alone cannot identify
  // headerless mail); the commit prunes entries it resolved. A damaged
  // journal throws: failing the run is safer than re-uploading a
  // duplicate (the store falls back to the previous commit's .bak first —
  // see pending-appends.mjs).
  const appendIntents = new Map();   // `${folder}/${msgid}` → entry
  async function loadPendingAppends() {
    appendIntents.clear();
    for (const e of await store.loadPendingAppends()) {
      if (e && typeof e.folder === 'string' && e.folder &&
          typeof e.msgid === 'string' && e.msgid) {
        appendIntents.set(`${e.folder}/${e.msgid}`, e);
      }
    }
  }

  /**
   * Persist the pending-pull journal records for uids whose files are
   * ABOUT to land or adopt a fresh identity — the pull chunks, the
   * post-apply arrivals, and the kept-copy renames (pairing, relocate)
   * that stamp a file with a uid no snapshot record knows yet. Each
   * entry carries the message's content identity ({uid, msgid}) when the
   * raw is in hand, so the classifier's orphan match can verify a file's
   * identity before purging it.
   *
   * FAILS CLOSED: the journal is what keeps an interrupted run's files
   * from being re-uploaded as locally-born mail, so a record that cannot
   * be persisted — or that could never be recognized later (a null
   * uidvalidity cannot match the classifier's epoch check; a false-comfort
   * record is as bad as a missing one) — must abort the affected ops
   * BEFORE their files land. The failed-op accounting holds the snapshot
   * back and the next run replays the diffs; landing unjournaled files
   * would reopen exactly the re-upload bug the journal exists to prevent.
   * @param {string} folder the folder whose UID space the uids belong to
   *   (the SOURCE folder of a filter-routed landing included)
   * @param {{uid: number, msgid?: string|null}[]} entries
   * @param {number|null} uidvalidity the folder's SELECT epoch at pull time
   */
  async function journalPulls(folder, entries, uidvalidity) {
    if (!entries?.length) {
      return;
    }
    if (uidvalidity == null) {
      throw new Error(`pending-pull journal for ${folder}: no uidvalidity — ` +
        `${entries.length} pull(s) could never be vouched, they must not land`);
    }
    await store.addPendingPulls(entries.map(({uid, msgid = null}) => ({
      folder,
      uid: Number(uid),
      uidvalidity,
      msgid: msgid ?? null,
      at: new Date().toISOString()
    })));
  }

  /**
   * Persist the pending-append journal record for an APPEND about to be
   * dispatched: {folder, uidvalidity, msgid, at} — the message's content
   * identity (parsed Message-ID, or the sha256-of-raw fallback for
   * headerless mail) plus the folder's SELECT epoch at append time. The
   * in-run facade never replays an ambiguous APPEND, but a run that dies
   * AFTER the upload (before its snapshot commit) leaves the landed copy
   * as a fresh uid no committed record vouches for — this record is the
   * next run's cross-run memory: its mining pass hash-matches the folder's
   * fresh uids against it and the local-born classifier drops the
   * duplicate instead of re-uploading.
   *
   * FAILS CLOSED, like journalPulls: a record that cannot be persisted —
   * or that could never be recognized later (a null msgid or uidvalidity
   * cannot match the reconciliation) — must abort the append BEFORE it
   * lands. The failed-op accounting holds the snapshot back and the next
   * run re-plans; landing unjournaled appends would reopen exactly the
   * duplicate-upload bug the journal exists to prevent.
   * @param {string} folder the upload target
   * @param {string|null} msgid the appended message's content identity
   * @param {number|null} uidvalidity the folder's SELECT epoch at append time
   */
  async function journalAppends(folder, msgid, uidvalidity) {
    if (!msgid) {
      throw new Error(`pending-append journal for ${folder}: no msgid — ` +
        `the upload could never be reconciled, it must not land`);
    }
    if (uidvalidity == null) {
      throw new Error(`pending-append journal for ${folder}: no uidvalidity — ` +
        `the upload could never be reconciled, it must not land`);
    }
    await store.addPendingAppends([{
      folder,
      msgid,
      uidvalidity,
      at: new Date().toISOString()
    }]);
  }

  async function select(name, {force = false} = {}) {
    if (selected !== name || force) {
      selected = name;
      return mail.readDir(name);
    }
    return null;
  }

/** uid ≤ uidnext of one folder: uid → {flags, size, subject, ...}
 *  Sweeps the full UID space with an adaptive stride: 500 rows per call in
 *  dense areas; every empty window implies a gap of expunged uids, so the
 *  stride quadruples (up to UID_STRIDE_MAX) until mail shows up again.
 *  Windows always tile [lo, uidnext) without overlap (next lo is always the
 *  previous hi + 1), so changing stride can never skip or double-cover a
 *  range. The stride is learned per folder and reset at the 500 floor for
 *  each folder: dense folders always page small, sparse gaps are skipped
 *  logarithmically, and per-call memory stays bounded for million-mail
 *  folders. Delta sweeps (the post-apply pass's fresh-uid region) start at
 *  `lo` > 1 and pay one window for the small range instead of tiling the
 *  whole space. */
async function rowsFor(name, uidnext, lo = 1) {
  const out = new Map();
  const high = uidnext - 1;
  let stride = UID_WINDOW;
  while (lo <= high) {
    const hi = Math.min(lo + stride - 1, high);
    surveyCalls.windows++;
    const rows = await mail.listMails({fromUid: lo, toUid: hi});
    for (const r of rows) {
      out.set(Number(r.uid), {
        flags: readableFlags(r.flags),
        subject: r.subject ?? null,
        from: r.from ?? null,
        date: r.date ?? null,
        size: r.size ?? null,
        // ENVELOPE message-id from the summaries fetch (null on older cores
        // or headerless mail): lets mining classify a fresh uid with zero
        // extra bytes — the identity already crossed the wire in the survey
        msgid: r.messageId ?? null
      });
    }
    if (rows.length === 0) {
      stride = Math.min(stride * 4, UID_STRIDE_MAX);
    }
    else {
      stride = Math.max(UID_WINDOW, stride >> 1);
    }
    lo = hi + 1;
  }
  return out;
}

/** Flag-only sweep of [lo, uidnext): uid → string[] flags. Same tiling
 *  discipline as rowsFor (windows partition the uid space; an empty window
 *  implies a gap of expunged uids and widens the stride logarithmically),
 *  with a much larger floor — no ENVELOPE and no size ride the response, so
 *  wide windows stay cheap. Returns null when the wasm core predates the
 *  fetch_flags export (the facade's null signals "unsupported"); the caller
 *  falls back to the full envelope sweep. */
async function flagsFor(name, uidnext, lo = 1) {
  const out = new Map();
  const high = uidnext - 1;
  let stride = FLAGS_WINDOW;
  while (lo <= high) {
    const hi = Math.min(lo + stride - 1, high);
    surveyCalls.flags++;
    const rows = await mail.listFlags({fromUid: lo, toUid: hi});
    if (rows === null) {
      return null;   // old core: no flag-only fetch — full sweep instead
    }
    for (const r of rows) {
      out.set(Number(r.uid), r.flags ?? []);
    }
    if (rows.length === 0) {
      stride = Math.min(stride * 4, FLAGS_STRIDE_MAX);
    }
    else {
      stride = Math.max(FLAGS_WINDOW, stride >> 1);
    }
    lo = hi + 1;
  }
  return out;
}

/** Snapshot rows as server rows: uid → {flags, msgid, size, …}. The
 *  CONDSTORE skip's data source — only valid when the skip's invariants
 *  proved the folder is exactly what the snapshot describes. */
function rowsFromSnapshot(last) {
  const rows = new Map();
  for (const [uidTxt, rec] of Object.entries(last ?? {})) {
    rows.set(Number(uidTxt), {
      flags: readableFlags(rec?.flags ?? []),
      msgid: rec?.msgid ?? null,
      size: rec?.size ?? null,
      subject: null,
      from: null,
      date: null
    });
  }
  return rows;
}

/**
 * Server rows for one surveyed folder — three tiers, cheapest first.
 *
 *  1. CONDSTORE skip (RFC 7162): the survey SELECT's HIGHESTMODSEQ equals
 *     the snapshot's, uidvalidity/uidnext agree, EXISTS matches the
 *     snapshot's message count and the entry carries no carried records →
 *     the folder is exactly what the last committed run left it: the rows
 *     come straight from the snapshot and no message call happens at all.
 *     The snapshot persists the PRE-survey modseq (not the post-apply one),
 *     so a folder this run itself writes to re-sweeps next run, and a
 *     third-party change landing mid-run can never hide forever.
 *  2. Flags sweep: a flag-only UID FETCH tiles [1, uidnext) for the live
 *     uid set + flags; identities (msgid) and sizes ride the snapshot for
 *     known uids, and one envelope fetch covers just the fresh uid region
 *     the snapshot does not know yet. Uids the snapshot lost inside the
 *     known region surface without a msgid and are classified through the
 *     normal mining/pull paths. The sweep's row count must equal SELECT's
 *     EXISTS — a short or garbled response falls back to tier 3 before any
 *     classification happens (a silent gap would read as expunged mail).
 *  3. Full envelope sweep (rowsFor) — the pre-incremental behavior: first
 *     survey of a folder, a resync (uidvalidity changed or the local dir
 *     missing), an old wasm core without fetch_flags, or a server whose
 *     SELECT counters disagree with its own listings.
 * @returns {Promise<{rows: Map<number,object>, unchanged: boolean}>}
 */
async function serverRowsFor(f, current, {uidvalidity, uidnext, exists, highestModSeq, resync, localMissing}) {
  const last = current?.messages ?? null;
  const lastCount = last ? Object.keys(last).length : -1;
  if (!resync && !localMissing && exists > 0 && last &&
      !current.carried &&
      highestModSeq && current.highestModSeq === highestModSeq &&
      Number(current.uidnext || 0) === uidnext &&
      exists === lastCount) {
    emitLog('survey', `${f.name}: unchanged (modseq ${highestModSeq}) — rows from the snapshot, no message fetch`);
    return {rows: rowsFromSnapshot(last), unchanged: true};
  }
  if (!exists) {
    return {rows: new Map(), unchanged: false};
  }
  const snapUidnext = Number(current?.uidnext || 0);
  if (!resync && !localMissing && last && snapUidnext > 0 && snapUidnext <= uidnext &&
      typeof mail.listFlags === 'function') {
    const flags = await flagsFor(f.name, uidnext);
    if (flags) {
      // integrity: the sweep tiled [1, uidnext) and a truthful server
      // answers exactly SELECT's EXISTS rows there — a short response (a
      // truncated window, a garbled reply, a lagging counter) would make
      // live snapshot uids look expunged and plan purges/deletes from the
      // gap before the post-apply invariant ever runs. Distrust the
      // sweep and pay the honest full envelope sweep instead.
      if (flags.size !== exists) {
        emitLog('survey', `${f.name}: flag sweep saw ${flags.size} row(s), SELECT says EXISTS ${exists} — full sweep instead`);
        return {rows: await rowsFor(f.name, uidnext), unchanged: false};
      }
      const rows = new Map();
      for (const [uid, fl] of flags) {
        const rec = last[uid] ?? null;
        rows.set(uid, {
          flags: readableFlags(fl),
          msgid: rec?.msgid ?? null,
          size: rec?.size ?? null,
          subject: null,
          from: null,
          date: null
        });
      }
      // uids the snapshot LOST inside the known region (an interrupted or
      // garbled earlier run): their envelope row restores the size (and the
      // identity when the server has one) so the size-adoption path keeps
      // recognizing the local copy — without it a perfectly good file would
      // be purged and re-pulled. One disjoint-set envelope fetch; a folder
      // that lost this many records falls back to the honest full sweep.
      const lost = [...flags.keys()].filter(uid => uid < snapUidnext && !last[uid]);
      if (lost.length > 1000) {
        return {rows: await rowsFor(f.name, uidnext), unchanged: false};
      }
      if (lost.length) {
        surveyCalls.windows++;
        for (const row of await mail.listMails({uids: lost})) {
          rows.set(Number(row.uid), {
            flags: readableFlags(row.flags),
            subject: row.subject ?? null,
            from: row.from ?? null,
            date: row.date ?? null,
            size: row.size ?? null,
            msgid: row.messageId ?? null
          });
        }
      }
      // the fresh region: envelope rows supply the identities and sizes
      // the snapshot cannot know yet (and carry their own flags — the same
      // session moment as the flag sweep, so both agree)
      if (snapUidnext <= uidnext - 1) {
        for (const [uid, row] of await rowsFor(f.name, uidnext, snapUidnext)) {
          rows.set(uid, row);
        }
      }
      return {rows, unchanged: false};
    }
    // flags fetch unsupported by the core build: fall through to the sweep
  }
  return {rows: await rowsFor(f.name, uidnext), unchanged: false};
}

  /**
   * The full server+local picture in one read-only pass.
    * @returns {Promise<{snap, folders: Map<string,Folder>, localOnly: string[]}>}
    *   Folder: {name, uidvalidity, uidnext, exists, highestModSeq, server, last,
    *   resync, resyncMarker, local, localMissing, unchanged}
    */
  async function surveyNow() {
    const snap = await store.loadState();
    const all = (await mail.folders())
      .filter(f => !(f.attrs ?? []).includes('\\Noselect'));
    // canonicalize the scope onto the server's own spelling BEFORE any
    // comparison: a '/'-typed dir scope on a '.'-delimiter server must
    // match its 'Zoo.Test' listing (`f.name === only` is exact everywhere
    // else, so the scope itself has to become an exact server name)
    if (only != null) {
      const resolved = resolveOnly(all, only);
      if (!resolved) {
        throw new Error(`survey: folder "${only}" not found on the server`);
      }
      if (resolved !== only) {
        only = resolved;
      }
      if (isIgn(only)) {
        // a scoped run onto an ignored folder syncs nothing: the folder is
        // on the ignore list (its subtree included) — report and stand down
        emitLog('survey', `folder "${only}" is on the ignore list — nothing to sync`);
        return {snap, folders: new Map(), localOnly: [], allFolders: all};
      }
    }
    const selectable = only
      ? all.filter(f => f.name === only)
      // ignored folders never join the survey — never planned, never
      // applied, the server copy untouched (their local mirrors stay)
      : all.filter(f => !isIgn(f.name, f.delimiter));
    const ignoredCount = only ? 0
      : all.length - selectable.length;
    if (ignoredCount) {
      const names = all.filter(f => isIgn(f.name, f.delimiter)).map(f => f.name);
      emitLog('survey', `ignored: ${ignoredCount} folder(s) on the ignore list (not synced): ${names.join(', ')}`);
    }
    const folders = new Map();
    const localCache = new Map();   // folder → listing (avoids double disk reads)
    async function listLocalCached(name) {
      if (!localCache.has(name)) {
        localCache.set(name, await store.listLocal(name));
      }
      return localCache.get(name);
    }
    let done = 0;
    let total = selectable.length;

    async function surveyFolder(f) {
      const st = await select(f.name);
      const uidvalidity = Number(st?.uidvalidity || 0);
      // A SELECT without UIDVALIDITY never completed (transport died
      // mid-command, or a non-conforming server). The 0 epoch must never
      // become folder state: against any real snapshot epoch it reads as an
      // epoch change and would wipe the local mirror for a bogus resync.
      // Abort the run — the scheduler retries on the next cadence.
      if (!uidvalidity) {
        throw new Error(`${f.name}: SELECT returned no UIDVALIDITY — survey aborted`);
      }
      const uidnext = Number(st?.uidnext || 0);
      // SELECT's EXISTS: the live message count. Drives the empty-folder
      // skip below (no windows at all) and anchors the post-apply pass's
      // derived-rows invariant (postRows checks it against the sweep).
      const exists = Number(st?.exists || 0);
      // RFC 7162 CONDSTORE: the folder's highest mod-sequence as a decimal
      // string (null on servers without the capability). Persisted in the
      // snapshot at commit time; an equal value on the next run proves the
      // folder has not changed since this SELECT — zero message calls.
      const highestModSeq = st?.highestModSeq ?? null;
      const current = snap.folders[f.name] ?? null;
      // An in-flight resync's own marker counts like an epoch change: a
      // previous run was interrupted between its wipe and its snapshot
      // commit, so the mirror on disk is empty or partial while the
      // snapshot still describes the full folder — without the marker the
      // next run would classify every snapshot uid as a local deletion
      // (mass deleteServer). With it, resync semantics hold until the
      // resync's own commit clears the marker. The store's delimiter is
      // set FIRST: the marker path resolves through the folder's own
      // delimiter, not the previous folder's.
      store.delimiter = f.delimiter || '/';
      const resyncMarker = !!(await store.readResyncMarker(f.name));
      const resync = (!!current?.uidvalidity && Number(current.uidvalidity) !== uidvalidity) ||
        resyncMarker;
      const local = resync ? null : (await listLocalCached(f.name));
      // null when the whole Maildir dir is gone (or not a Maildir) — the
      // dir-level form of "vanished locally" (see plan()'s resync branch)
      const localMissing = !local && !resync;
      const {rows: server, unchanged} = await serverRowsFor(f, current,
        {uidvalidity, uidnext, exists, highestModSeq, resync, localMissing});

      /** @type {Folder} */
      const F = {
        name: f.name,
        delimiter: f.delimiter || '/',
        uidvalidity,
        uidnext,
        exists,
        highestModSeq,
        server,
        last: current,
        resync,
        resyncMarker,
        localMissing,
        local,
        unchanged
      };
      folders.set(f.name, F);
      onProgress?.({phase: 'survey', folder: f.name, done: ++done, total});
      emitLog('survey', `${f.name}: server=${server.size} local=${local ? local.entries.size : '?'} foreign=${local ? local.interlopers.length : 0} untracked=${local ? local.untracked.length : 0} ignored=${local ? local.excluded.length : 0} tmp=${local ? local.stranded.length : 0}${resync ? (resyncMarker ? '  ⟳ RESYNC (resync in progress)' : '  ⟳ RESYNC (uidvalidity changed)') : localMissing ? '  ⟳ RESYNC (local dir missing)' : ''}${unchanged ? '  ✓ unchanged' : ''}`);
      // keyword visibility: unencodable IMAP keywords ($Filtered, …) cannot
      // live in Maildir filenames, so they ride the SNAPSHOT only —
      // server-owned state, never encoded, never compared against files.
      // One line per folder, and one extra line when the server-side set
      // changed since the last snapshot (no per-message chatter).
      const encodable = new Set(KNOWN_FLAG_NAMES);
      const kwCounts = new Map();
      for (const [, row] of server) {
        for (const f of row.flags ?? []) {
          if (!encodable.has(f) && !SESSION_FLAGS.has(f)) {
            kwCounts.set(f, (kwCounts.get(f) ?? 0) + 1);
          }
        }
      }
      if (kwCounts.size) {
        const usage = [...kwCounts.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([kw, n]) => `${kw}×${n}`).join(', ');
          emitLog('survey', `${f.name}: keyword usage: ${usage} (server-managed, tracked in the snapshot only)`);
        // a change vs nothing is not a change: compare only against a
        // snapshot that already carries folder state (first sync stays quiet)
        const prevMsgs = F.last?.messages ?? {};
        if (Object.keys(prevMsgs).length) {
          const prevKw = new Set();
          for (const m of Object.values(prevMsgs)) {
            for (const f of m.flags ?? []) {
              if (!encodable.has(f) && !SESSION_FLAGS.has(f)) {
                prevKw.add(f);
              }
            }
          }
          const addedKw = [...kwCounts.keys()].filter(k => !prevKw.has(k));
          const goneKw = [...prevKw].filter(k => !kwCounts.has(k));
          if (addedKw.length || goneKw.length) {
            emitLog('survey', `${f.name}: keyword changes on the server` +
              (addedKw.length ? `: +${addedKw.sort().join(', +')}` : '') +
              (goneKw.length ? `: -${goneKw.sort().join(', -')}` : ''));
          }
        }
      }
    }

    for (const f of selectable) {
      await surveyFolder(f);
    }
    // Scoped run: also survey (read-only) folders involved in local moves,
    // so a move is detected as moveServer on whichever dir the user asked
    // about — never as an unrelated destructive delete. Two directions:
    //   - into the dir: files IN the dir carry another folder's FMD5 →
    //     survey their source folders
    //   - out of the dir: folders elsewhere hold files stamped with THIS
    //     folder's FMD5 for a uid that the snapshot still lists but the
    //     dir no longer has → survey their destination folders
    if (only) {
      const fmd5ToServerFolder = new Map(all.map(f => [md5hex(f.name), f.name]));
      const extras = new Set();
      for (const F of folders.values()) {
        for (const e of F.local?.interlopers ?? []) {
          const src = fmd5ToServerFolder.get(e.fmd5);
          if (src && !folders.has(src)) {
            extras.add(src);
          }
        }
      }
      const scopedF = folders.get(only);
      const kMessages = scopedF?.last?.messages ?? {};
      const goneLocally = scopedF?.local
        ? new Set(Object.keys(kMessages).map(Number).filter(uid => !scopedF.local.entries.has(uid)))
        : null;
      const ownFmd5 = md5hex(only);
      for (const f of all.filter(x => x.name !== only)) {
        const listing = await listLocalCached(f.name);
        for (const e of listing?.interlopers ?? []) {
          if (e.fmd5 !== ownFmd5) {
            continue;
          }
          if (kMessages[e.uid]) {
            // classic shape: the snapshot still tracks the uid, its file
            // moved out of this dir
            if (!goneLocally || goneLocally.has(Number(e.uid))) {
              extras.add(f.name);
              break;
            }
          }
          else if (scopedF && scopedF.server.has(Number(e.uid)) &&
            !scopedF.local?.entries.has(Number(e.uid))) {
            // lost-snapshot shape: the snapshot record is gone but the
            // server still serves the uid and a pending-move file claims
            // it — surveyed so healLostMove can replay the move
            extras.add(f.name);
            break;
          }
        }
      }
      if (extras.size) {
        total += extras.size;
        for (const name of extras) {
          const f = all.find(x => x.name === name);
          if (f && !folders.has(name)) {
            await surveyFolder(f);
          }
        }
      }
    }
    const localOnly = only
      ? []
      // ignored folders' local mirrors are KEPT: they must never join the
      // localOnly set — a kept copy with a snapshot entry would otherwise
      // classify as a dropLocal op (and behind the dir-drop gate actually
      // delete the copy the user chose to keep)
      : (await store.listFolders())
        .filter(name => !folders.has(name) && !isIgn(name));
    // INBOX first, then smallest dirs: their maildir structure lands locally (and the
    // snapshot commits a folder entry per apply) while the big folders are
    // still being surveyed/planned — new mail in them reads sooner.
    const ordered = [...folders.values()]
      .sort((a, b) => (Number(b.name.toUpperCase() === 'INBOX') - Number(a.name.toUpperCase() === 'INBOX')) ||
        (a.server.size - b.server.size) || a.name.localeCompare(b.name));
    if (ordered.length > 1) {
      emitLog('survey', `pull order (INBOX first, then smallest): ${ordered.map(x =>
        `${x.name}(${x.server.size})`).join(' → ')}`);
    }
    folders.clear();
    for (const F of ordered) {
      folders.set(F.name, F);
    }
    return {snap, folders, localOnly, allFolders: all};
  }

  async function plan() {
    selected = null;
    const survey = await surveyNow();
    emitLog('survey', `survey done: ${survey.folders.size} folder(s), ` +
      `${surveyCalls.flags} flag fetch(es), ${surveyCalls.windows} envelope window(s)`);
    // locally deleted mail the classifier must not re-pull (see the
    // tombstone block above): loaded fresh every plan, dry runs included —
    // only apply() ever prunes the file
    await loadTombstones();
    if (tombByUid.size) {
      emitLog('plan',
        `tombstones: ${tombByUid.size} locally deleted message(s) remembered`);
    }
    await loadPendingPulls();
    if (pullOrphans.size) {
      emitLog('plan',
        `uncommitted pulls: ${pullOrphans.size} message(s) from a failed run — their files are never re-uploaded`);
    }
    await loadPendingAppends();
    if (appendIntents.size) {
      emitLog('plan',
        `uncommitted appends: ${appendIntents.size} upload(s) from a failed run — their landed copies are verified before anything re-uploads`);
    }
    const {snap, folders, allFolders = []} = survey;
    // Star-color keywords diff like any standard flag. Once a server proves
    // it rejects keyword STOREs (flagsServer exec records starKeywords:false
    // in the account prefs), colors degrade to local-only filenames: $star-*
    // leaves the comparison on both sides and never gets planned again.
    const prefs = await store.loadPrefs();
    // Star-color keywords diff like any standard flag. Once a server proves
    // it rejects keyword STOREs (flagsServer exec records starKeywords:false
    // in the account prefs), colors degrade to local-only filenames: $star-*
    // leaves the comparison on both sides and never gets planned again.
    const starKeywordsOff = prefs.starKeywords === false;
    const diffFlags = flags => starKeywordsOff
      ? knownFlags(flags).filter(f => !STAR_COLOR_KEYWORDS.includes(f))
      : knownFlags(flags);
    // The same latch for MOVE: once the core build has proven it cannot
    // MOVE at all (moveServer exec pins moveSupported:false in the prefs),
    // every pending move is planned as the capability-free append+delete
    // fallback instead of a doomed MOVE retry — see pushServerMove below.
    const noMoveServer = prefs.moveSupported === false;

    /**
     * The journal hit that vouches "this engine wrote the file in a run
     * that never committed": folder + uid + the folder's CURRENT
     * uidvalidity must all agree — a uidvalidity change retires every old
     * entry (uids are not comparable across the epoch line).
     * `uidvalidity` overrides the lookup when the check runs against a
     * folder the survey knows under another key (the interloper sweep
     * checks the SOURCE folder's epoch).
     *
     * Content-identity check: a journaled msgid must match the file's own
     * — an unrelated message now living under the same folder/UID name (a
     * hand-dropped file, a name collision) is NOT this engine's leftover
     * and must never be purged as an orphan; it falls through to the
     * normal classification instead. A legacy entry without a msgid
     * vouches by folder+uid+epoch alone, and an unreadable file keeps the
     * orphan verdict (it could never be uploaded either way).
     */
    async function pulledOrphan(folder, entry, uidvalidity) {
      const hit = pullOrphans.get(`${folder}/${Number(entry?.uid)}`);
      if (!hit) {
        return null;
      }
      const vv = uidvalidity ?? folders.get(folder)?.uidvalidity ?? null;
      if (vv == null || hit.uidvalidity == null || Number(hit.uidvalidity) !== Number(vv)) {
        return null;
      }
      if (hit.msgid) {
        const fileId = await localMsgid(entry);
        if (fileId && fileId !== hit.msgid) {
          return null;
        }
      }
      return hit;
    }

    const ops = [];
    const conflicts = [];
    const warnings = [];
    const claim = new Set();   // `${folder}/${uid}` consumed by another op
    const claimedInterlopers = new Set();
    // server uids whose size-adopted local file supplied the identity the
    // snapshot lacked (msgid: null would blind every later msgid matcher)
    const adoptedMsgids = new Map();   // `${folder}/${uid}` → msgid

    // local-move candidates indexed by the SOURCE folder's fmd5 — built
    // before mining so the heal-aware mining gate can see pending moves
    const interlopersBy = new Map();
    for (const F of folders.values()) {
      for (const entry of F.local?.interlopers ?? []) {
        if (!interlopersBy.has(entry.fmd5)) {
          interlopersBy.set(entry.fmd5, []);
        }
        interlopersBy.get(entry.fmd5).push({folder: F.name, entry});
      }
    }
    const fmd5ToFolder = new Map(allFolders.map(f => [md5hex(f.name), f.name]));
    const findInterloper = (srcFolder, uid) => {
      for (const item of interlopersBy.get(md5hex(srcFolder)) ?? []) {
        if (!item.entry.claimed && item.entry.uid === uid) {
          item.entry.claimed = true;
          claimedInterlopers.add(item.entry);
          return item;
        }
      }
      return null;
    };
    /** non-claiming variant: "is there a pending local move of src/uid?" */
    const peekInterloper = (srcFolder, uid) => {
      for (const item of interlopersBy.get(md5hex(srcFolder)) ?? []) {
        if (!item.entry.claimed && item.entry.uid === uid) {
          return item;
        }
      }
      return null;
    };

    // Folders holding UNCLAIMED pending-move markers whose stamped source
    // folder still exists on the server: their moves are replayed by the
    // source loop (a server MOVE, the no-MOVE append+delete fallback, or
    // the wasm core's COPY fallback on MOVE-less servers). When such a
    // replay already half-landed in an earlier run (the append/COPY hit
    // the server, the response was lost and the snapshot never committed),
    // the landed copy is a fresh uid neither K nor any committed record
    // vouches for — mining this folder's fresh uids below gives those
    // identities to `newIds`, so pushServerMove's msgid guard can match
    // the marker against the landed copy and downgrade to purge+delete
    // instead of re-appending a duplicate. It costs nothing in the steady
    // case (nothing landed → no fresh uid to mine), and the mined bytes
    // ride the raws cache straight into the arrival pull when something
    // did land.
    const moveHolders = new Set();
    for (const [fmd5, list] of interlopersBy) {
      if (!fmd5ToFolder.has(fmd5)) {
        continue;
      }
      for (const {folder, entry} of list) {
        if (!entry.claimed) {
          moveHolders.add(folder);
        }
      }
    }

    /**
     * Plan a server-side move of folder/uid into toFolder. A server that
     * has proven it cannot MOVE (the prefs latch moveSupported:false — a
     * core build without the export) gets the capability-free equivalent
     * planned as ONE op: the pending-move file's bytes APPENDed into the
     * destination (the upload IS the move payload — the file is the
     * message), then the source uid deleted. The marker file is kept
     * either way, exactly like the MOVE path: the post-apply pairing
     * renames it in place, and the append half never depends on the
     * delete half (a failed delete only leaves a stray server-side copy
     * the next run's own delete path settles; a failed append leaves the
     * marker untouched for the next run to retry). It rides the
     * moveServer kind so no destructive-op gate can strip the delete —
     * a verified pending move deletes its source with the same authority
     * a server MOVE does.
     *
     * Blind-replay guard for BOTH move flavors: a previous run's replay may
     * have half-landed while its response was lost — the fallback's APPEND
     * or the wasm core's internal COPY (servers without the MOVE
     * capability) — leaving the message already served in the destination;
     * replaying the move would DUPLICATE it there (both copies would be
     * committed and tracked forever). The marker's identity is checked
     * against every surveyed folder (the destination included — this run's
     * mining knows the fresh uid; the source row itself is the skip key):
     * a hit means the move is already half-applied, so no move/upload is
     * planned — the stale marker is purged (the canonical destination copy
     * arrives with the ordinary arrival pull) and the source uid is deleted
     * with the same authority a replayed MOVE deletes it (`approved`, so
     * the purge gate cannot strip a verified pending move's delete). A
     * marker whose snapshot record carries no identity gets one read of
     * its own file — the file IS the message — so the guard covers
     * identity-less snapshot rows too.
     *
     * The APPEND flavor carries one more reconciliation duty before it may
     * retry: a half-landed append is only visible through the landed copy's
     * LEARNED identity. When the destination still holds a fresh uid this
     * run could not identify (its mining fetch failed, or an old core
     * serves no ENVELOPE and the raw never arrived), or the marker itself
     * proved identity-less, NOBODY can prove the move did not half-apply —
     * and a blind retry would append another destination copy on every
     * run. The move is therefore DEFERRED: the marker stays claimed but
     * unplanned (the final sweep cannot purge it as stale), the
     * pending-move report keeps the dir dirty, and the next run re-mines
     * the fresh uids — the replay proceeds once every fresh uid is
     * identified (the guard then downgrades a landed copy) or the
     * destination provably holds no fresh uid at all (nothing landed).
     */
    async function pushServerMove(folder, uid, entry, toFolder, msgid,
      {skipServedCheck = false, ...extra} = {}) {
      // a null identity (a snapshot record that never learned one) is
      // recovered from the marker file itself — the file is the message
      const fileId = msgid ?? await localMsgid(entry);
      const served = skipServedCheck
        ? null
        : await msgidServedElsewhere(fileId, `${folder}/${uid}`);
      if (served) {
        entry.claimed = true;
        claimedInterlopers.add(entry);
        ops.push({kind: 'purgeLocal', folder: toFolder, uid: entry.uid, entry});
        ops.push({kind: 'deleteServer', folder, uid, msgid: fileId ?? null, approved: true});
        warnings.push(`${toFolder}: pending move of ${folder}/${uid} was already ` +
          `replayed on the server in "${served.folder}" — stale marker dropped, ` +
          `source uid deleted: ${entry.fileName}`);
        return;
      }
      const dest = folders.get(toFolder);
      if (!noMoveServer) {
        // Local flag edits made on the marker while the move was pending
        // (the interloper is a user-visible row) must reach the fresh
        // destination uid — but a MOVE carries the SOURCE server flags, and
        // the post-apply pairing stamps the fresh server row's flags onto
        // the renamed file, which used to silently erase the delta. Push
        // the reconcile to the source uid BEFORE the move so the server
        // itself propagates it (the APPEND flavor below needs nothing — its
        // upload carries the marker's full local flag set). The adoption
        // path's rule applies: the local file is the freshest evidence this
        // message has, so local flags win. Scoped runs never plan writes in
        // dirs the user did not ask for.
        const restricted = only != null && folder !== only;
        const sFlags = diffFlags(dest?.server.get(Number(uid))?.flags ?? []);
        const lFlags = diffFlags(entry.flags ?? []);
        if (!restricted && !sameFlags(lFlags, sFlags)) {
          ops.push({
            kind: 'flagsServer',
            folder,
            uid: Number(uid),
            add: lFlags.filter(f => !sFlags.includes(f)),
            remove: sFlags.filter(f => !lFlags.includes(f))
          });
          emitLog('plan', `${folder}: uid ${uid} pending move carries local flag edits — pushed to the source before the MOVE`);
        }
        ops.push({kind: 'moveServer', folder, uid, entry, toFolder, msgid: fileId ?? null, ...extra});
        return;
      }
      // fallback reconciliation gate (see the comment above): the retry may
      // only append when nothing could have landed — no fresh uid, or fresh
      // uids that are ALL identified and provably not this message
      const fresh = dest && !dest.resync && !dest.localMissing
        ? [...dest.server.keys()].filter(duid => !dest.last?.messages?.[duid])
        : [];
      const known = new Set(newIds.get(toFolder)?.values() ?? []);
      const unidentified = fresh.filter(duid => !known.has(duid));
      if (fresh.length && (unidentified.length || !fileId)) {
        entry.claimed = true;
        claimedInterlopers.add(entry);
        warnings.push(
          `${folder}: pending move to "${toFolder}" deferred — a previous append may have landed but ` +
          (unidentified.length
            ? `${unidentified.length} fresh destination uid(s) could not be identified this run`
            : 'the marker has no identity to match against the fresh destination uid(s)') +
          ` — retried on the next run: ${entry.fileName}`);
        return;
      }
      ops.push({
        kind: 'moveServer', folder, uid, entry, toFolder, msgid: fileId ?? null,
        flags: diffFlags(entry.flags ?? []),
        fallback: true, ...extra
      });
      emitLog('plan', `${folder}: server move ${uid} → ${toFolder} planned as append+delete (no MOVE)`);
    }

    // ---- mining: every uid that is new on the server gets its msgid
    // identity recorded so classification works across folder changes.
    // A folder whose mirror is FULLY re-pulled this run (uidvalidity changed
    // or the local dir missing — e.g. a first sync of a new account) is
    // skipped: the plan ignores the snapshot there, so msgid classification
    // changes nothing and the pull phase fetches it all anyway — mining
    // would only double every download of the heaviest first runs.
    const newIds = new Map();  // folder → Map(msgid → uid)
    const raws = new Map();    // `${folder}/${uid}` → raw bytes (apply reuses)
    let budget = RAW_BUDGET;
    const mining = [];
    // Identity mining is only needed to distinguish a new UID from a
    // server-side move. If no snapshot message disappeared from its old
    // folder, every fresh UID is genuinely new and can go straight to the
    // pull scheduler.
    const moveCandidates = [...folders.values()].some(F =>
      !F.resync && !F.localMissing &&
      Object.keys(F.last?.messages ?? {}).some(uid => !F.server.has(Number(uid))));
    // uids the snapshot lost while the server kept them AND a pending local
    // move claims them (a lost-snapshot shape — see healLostMove): their raws
    // must be mined even with no other possible server-side move, so the
    // local file's identity can be verified before replaying the MOVE.
    const healUids = new Map();   // folder → Set(uid)
    if (!moveCandidates) {
      for (const F of folders.values()) {
        if (F.resync || F.localMissing) {
          continue;
        }
        for (const uid of F.server.keys()) {
          if (F.last?.messages?.[uid]) {
            continue;
          }
          const hit = peekInterloper(F.name, uid);
          if (hit && fmd5ToFolder.get(md5hex(F.name))) {
            (healUids.get(F.name) ?? healUids.set(F.name, new Set()).get(F.name)).add(uid);
          }
        }
      }
    }
    // folders holding this engine's own UNCOMMITTED APPEND intents (see the
    // pending-appends journal): a run that died after its upload left the
    // landed copy as a fresh uid no committed record vouches for, and the
    // local-born classifier would re-plan the upload. Mining the folder's
    // fresh uids gives their identities to `newIds`, so a mined msgid that
    // matches an intent proves the landed copy — the classifier purges the
    // local file instead of re-appending. It costs nothing in the steady
    // case (no intents → no forced mining).
    const intentMsgids = new Map();   // folder → Set(msgid)
    for (const e of appendIntents.values()) {
      if (folders.has(e.folder)) {
        (intentMsgids.get(e.folder) ?? intentMsgids.set(e.folder, new Set()).get(e.folder)).add(e.msgid);
      }
    }
    let adoptedTotal = 0;
    for (const F of folders.values()) {
      const fresh = !F.resync && !F.localMissing
        ? [...F.server.keys()].filter(uid => !F.last?.messages?.[uid])
        : [];
      const heal = healUids.get(F.name);
      // ENVELOPE adoption: the survey's summaries fetch already carries the
      // ENVELOPE message-id of every row (rowsFor keeps it as `msgid`), so a
      // fresh uid with a survey identity needs NO download at all — the
      // classification identity is adopted straight from the survey row.
      // Only headerless mail (no Message-ID → sha256-of-raw fallback) still
      // requires a raw download: adopt-and-mine replaces the old mine-all.
      const adopted = new Map();
      // the replay-guard mining (moveHolders above): fresh uids of a folder
      // holding replayable markers join the mine when no other server-side
      // move makes mining happen — heal uids always verify against the raw
      // bytes, guard uids adopt the survey's ENVELOPE msgid when it has one
      const healSet = new Set(heal ?? []);
      const guard = !moveCandidates && moveHolders.has(F.name);
      // the append-intent verification (pending-appends journal above):
      // fresh uids of a folder holding uncommitted append intents join the
      // mine the same way — a survey ENVELOPE id is only trusted when it
      // matches a known intent (an unrelated uid's identity proves
      // nothing about OUR upload; the intent's own hash needs the raw)
      const intentGuard = !moveCandidates && intentMsgids.has(F.name);
      const mineSet = new Set(moveCandidates ? fresh : healSet);
      if (guard || intentGuard) {
        for (const uid of fresh) {
          mineSet.add(uid);
        }
      }
      const intents = intentMsgids.get(F.name);
      const mine = [...mineSet]
        .filter(uid => {
          if (healSet.has(uid) || (!moveCandidates && !guard && !intentGuard)) {
            return true;   // the heal path always verifies against the raw bytes
          }
          const surveyId = F.server.get(uid)?.msgid;
          if (surveyId && (!intentGuard || intents.has(surveyId))) {
            adopted.set(surveyId, uid);
            return false;
          }
          return true;
        });
      const state = {F, ids: new Map(), chunks: chunks(mine, miningBatch), total: mine.length, next: 0, done: 0, started: mine.length ? Date.now() : 0};
      for (const [id, uid] of adopted) {
        state.ids.set(id, uid);
      }
      newIds.set(F.name, state.ids);
      adoptedTotal += adopted.size;
      if (adopted.size) {
        emitLog('mining', `${F.name}: ${adopted.size} new message(s) classified from the survey's ENVELOPE message-ids — no download`);
      }
      if (mine.length) {
        emitLog('mining', `${F.name}: ${mine.length} new message(s) to classify — downloading raws in batches of ${miningBatch}`);
        onProgress?.({phase: 'mining', folder: F.name, done: 0, total: mine.length});
        mining.push(state);
      }
    }
    if (adoptedTotal) {
      emitLog('mining', `envelope-adopted ${adoptedTotal} new message(s) in total — raw downloads only for mail without a Message-ID header`);
    }
    if (!moveCandidates && [...folders.values()].some(F =>
      !F.resync && !F.localMissing && !moveHolders.has(F.name) &&
      !intentMsgids.has(F.name) &&
      [...F.server.keys()].some(uid =>
        !F.last?.messages?.[uid] && !healUids.get(F.name)?.has(uid)))) {
      emitLog('mining', 'skipped: no possible server-side moves; new messages go straight to pulls');
    }
    // Mine in the same fair order as pulls: one quantum per folder per round.
    for (let active = mining.length; active; ) {
      active = 0;
      for (const state of mining) {
        if (state.next >= state.chunks.length) {
          continue;
        }
        active++;
        const {F, ids} = state;
        const chunk = state.chunks[state.next++];
        await select(F.name);
        try {
          const mails = await guardedFetch(
            mail.readMails(chunk, {concurrency: pullBatch}),
            `mining fetch ${F.name} [${chunk[0]}…${chunk[chunk.length - 1]}]`);
          for (const m of mails) {
            ids.set(await msgidOf(m.raw), m.uid);
            if (m.raw.byteLength <= budget) {
              raws.set(`${F.name}/${m.uid}`, m.raw);
              budget -= m.raw.byteLength;
            }
          }
        }
        catch (e) {
          if (fetchTimedOut(e)) {
            emitLog('mining', `${F.name}: ${e.message} — run aborted, the bridge will be rebuilt`, 'warn');
            throw e;
          }
          for (const uid of chunk) {
            try {
              const raw = (await guardedFetch(mail.readMail(uid),
                `mining fetch ${F.name}/${uid}`)).raw;
              ids.set(await msgidOf(raw), uid);
              if (raw.byteLength <= budget) {
                raws.set(`${F.name}/${uid}`, raw);
                budget -= raw.byteLength;
              }
            }
            catch (e2) {
              if (fetchTimedOut(e2)) {
                emitLog('mining', `${F.name}/${uid}: ${e2.message} — run aborted, the bridge will be rebuilt`, 'warn');
                throw e2;
              }
              warnings.push(`fetch failed ${F.name}/${uid}: ${e2?.message || e2}`);
            }
          }
        }
        state.done += chunk.length;
        onProgress?.({phase: 'mining', folder: F.name, done: Math.min(state.done, state.total), total: state.total});
        if (state.done % pullQuantum === 0 || state.done >= state.total) {
          emitLog('mining', `${F.name}: ${state.done}/${state.total} fetched in ${Math.round((Date.now() - state.started) / 1000)}s`);
        }
      }
    }

    const findNewByMsgid = (msgid, exclude) => {
      if (!msgid) {
        return null;
      }
      for (const [name, ids] of newIds) {
        if (name !== exclude && ids.has(msgid)) {
          return {folder: name, uid: ids.get(msgid)};
        }
      }
      return null;
    };

    const messagesOf = (F) => F.last?.messages ?? {};

    /** msgids the server currently serves in one folder: snapshot rows
     *  carrying an identity, the survey rows' own ENVELOPE identities, and
     *  the this-run mined identities. The ENVELOPE ids cover the fresh-uid
     *  rows mining never touched (no server-side move possible, no
     *  replayable markers, no append intents): an APPEND that landed in a
     *  crashed earlier run is a fresh uid whose identity the next run must
     *  see HERE, or the local-born classifier re-plans the upload and the
     *  duplicate goes out before the canonical pull (tier 4 vs tier 8).
     *  Covers the same-folder duplicate checks (classifier + final sweep);
     *  cross-folder coverage comes from msgidServedElsewhere inside
     *  classifyLocalBorn. */
    function serverIdsFor(name) {
      const F = folders.get(name);
      const serverIds = new Set();
      if (!F) {
        return serverIds;
      }
      for (const uid of F.server.keys()) {
        const kMsgid = messagesOf(F)[uid]?.msgid;
        if (kMsgid) {
          serverIds.add(kMsgid);
        }
        // the survey row's own identity — the ENVELOPE message-id the
        // summaries fetch already carried across the wire (null on older
        // cores or headerless mail). Mining already adopts it for fresh
        // uids (see the mining gate), so this is the same trust level.
        const sMsgid = F.server.get(uid)?.msgid;
        if (sMsgid) {
          serverIds.add(sMsgid);
        }
      }
      for (const id of newIds.get(name)?.keys() ?? []) {
        serverIds.add(id);
      }
      return serverIds;
    }

    /** does the message with this msgid already sit on the server in some
     *  folder (the destination included)? — guards double-copies of a move
     *  that was already replayed once. `skip` is the `${folder}/${uid}` key
     *  of the row under reconciliation.
     *  Snapshot msgids can be null (a size-adopted message, an interrupted
     *  older run): a server row whose snapshot identity is missing falls
     *  back to the row's survey ENVELOPE identity, then to the identity of
     *  its canonical LOCAL file — the copy on disk is the same message the
     *  server serves, so a pending-move file that matches it must be purged
     *  as stale, not left unmatched forever. */
    const localIdCache = new Map();   // `${folder}/${uid}` → msgid (this plan)
    const fileIdAt = async (name, uid) => {
      const key = `${name}/${uid}`;
      if (!localIdCache.has(key)) {
        const entry = folders.get(name)?.local?.entries.get(uid) ?? null;
        localIdCache.set(key, entry ? await localMsgid(entry) : null);
      }
      return localIdCache.get(key);
    };
    const msgidServedElsewhere = async (msgid, skip) => {
      if (!msgid) {
        return null;
      }
      for (const [name, F] of folders) {
        for (const [uid, row] of F.server) {
          const key = `${name}/${uid}`;
          if (key === skip) {
            continue;
          }
          if (messagesOf(F)[uid]?.msgid === msgid ||
            row?.msgid === msgid ||
            (newIds.get(name)?.get(msgid) === uid && row)) {
            return {folder: name, uid};
          }
        }
      }
      // second pass: rows without a snapshot msgid (K never learned it) get
      // one read of their canonical local file — bounded by the cache above
      for (const [name, F] of folders) {
        for (const uid of F.server.keys()) {
          const key = `${name}/${uid}`;
          if (key === skip || messagesOf(F)[uid]?.msgid || F.server.get(uid)?.msgid) {
            continue;
          }
          if (await fileIdAt(name, uid) === msgid) {
            return {folder: name, uid};
          }
        }
      }
      return null;
    };

    /** the local file's identity (cheap, local-only) */
    const localMsgid = async (entry) => {
      try {
        return await msgidOf(await store.readFile(entry));
      }
      catch {
        return null;
      }
    };

    /**
     * Duplicates of a claimed message file: a second file with the same uid
     * (duplicate-uid excluded) is classified like any local-born file — the
     * SAME message has no future (purged), different content is either
     * served somewhere (purged) or a sole copy (APPENDed), never-mailable
     * bytes are kept with the classifier's warning. No unclaimed path, no
     * permanent warning loop.
     * @returns {Promise<boolean>} true when at least one duplicate is planned away
     */
    async function sweepDuplicates(folder, claimedEntry) {
      let swept = false;
      for (const ex of folders.get(folder)?.local?.excluded ?? []) {
        if (ex.claimed || ex.uid !== claimedEntry.uid) {
          continue;
        }
        ex.claimed = true;
        const exId = await localMsgid(ex);
        const id = await localMsgid(claimedEntry);
        if (exId && id && exId === id) {
          ops.push({kind: 'purgeLocal', folder, uid: ex.uid, entry: ex});
          warnings.push(`${folder}: duplicate copy of the moved message dropped: ${ex.fileName}`);
          swept = true;
        }
        else {
          // different content (or unreadable): the identity matcher inside
          // classifyLocalBorn decides purge vs append vs keep+warn
          await classifyLocalBorn(folder, ex, messagesOf(folders.get(folder)),
            serverIdsFor(folder), `second file claims uid ${ex.uid}`);
        }
      }
      return swept;
    }

    /**
     * A pending local move whose snapshot record is GONE while the server
     * still lists the source uid: the classifier would read the source uid
     * as brand-new mail (revert pull) and leave the moved file unclaimed.
     * Verify the file's IDENTITY against the server copy and, when it
     * matches, replay the move as a server MOVE (the file is removed and
     * the canonical copy arrives with the post-apply pull) — the self-heal
     * for a snapshot that lost a uid to an earlier interrupted/garbled run.
     * Identity proof, in order: the survey's ENVELOPE msgid for the source
     * uid (fetched even for snapshot-lost rows — no raw download needed),
     * else the mined raw's msgid (headerless mail's sha256-of-raw
     * identity). Byte-size equality is deliberately NOT accepted: two
     * different messages of the same size have moved the wrong mail and
     * expunged the source before. Without a comparable identity the heal
     * never fires — the uid takes the ordinary (non-destructive) pull, the
     * marker is claimed so no sweep can plan it away, and a later run
     * retries with fresh evidence. A PROVEN mismatch (the uid was reused
     * by different mail) stays unclaimed for the orphan sweep to converge.
     * @returns {Promise<boolean>} true when the move was replayed (no pull
     *   op wanted for this uid); null lets the normal pull proceed.
     */
    async function healLostMove(name, uid, row) {
      const hit = peekInterloper(name, uid);
      if (!hit || !fmd5ToFolder.has(md5hex(name))) {
        return null;
      }
      const {folder: dst, entry} = hit;
      const raw = raws.get(`${name}/${uid}`) ?? null;
      const fileId = await localMsgid(entry);
      const servedId = row?.msgid ?? null;
      let verified = false;
      if (fileId) {
        if (servedId) {
          verified = servedId === fileId;
          if (verified) {
            emitLog('plan', `${name}: uid ${uid} healed by the survey's ENVELOPE msgid — no raw needed`);
          }
        }
        else if (raw) {
          verified = (await msgidOf(raw)) === fileId;
        }
      }
      if (!verified) {
        // an identity COULD be compared and disagrees: the marker holds
        // different mail than the server uid (uid reuse) — leave it
        // unclaimed so the orphan sweep converges the sole copy
        if (fileId && (servedId || raw)) {
          warnings.push(`${name}: local file in "${dst}" claims uid ${uid} (from "${name}") but its content does not match the server copy — file kept: ${entry.fileName}`);
          return null;
        }
        // no identity was comparable (the marker is unreadable, or neither
        // an ENVELOPE msgid nor the mined raw was available): the move is
        // UNPROVABLE this run. Claim the marker so the orphan sweep cannot
        // upload it behind the source uid's ordinary (non-destructive)
        // pull — a later run retries the heal with fresh evidence, and a
        // restored snapshot lets the stale-copy sweep purge it then.
        entry.claimed = true;
        claimedInterlopers.add(entry);
        warnings.push(`${name}: local file in "${dst}" claims uid ${uid} (from "${name}") but the move cannot be proven by identity — file kept, the source copy is re-pulled: ${entry.fileName}`);
        return null;
      }
      const served = await msgidServedElsewhere(fileId, `${name}/${uid}`);
      if (served) {
        // the move was already replayed once (the message already sits on
        // the server in another folder): the file is a stale stray; the
        // source uid itself is genuine mail and still gets its pull
        entry.claimed = true;
        claimedInterlopers.add(entry);
        ops.push({kind: 'purgeLocal', folder: dst, uid: entry.uid, entry});
        warnings.push(`${dst}: pending move of ${name}/${uid} was already replayed on the server — stale copy dropped: ${entry.fileName}`);
        await sweepDuplicates(dst, entry);
        return null;
      }
      entry.claimed = true;
      claimedInterlopers.add(entry);
      // the served-check already ran above (same skip key) — the planner's
      // own guard inside pushServerMove would only repeat it
      await pushServerMove(name, uid, entry, dst, fileId,
        {healed: true, skipServedCheck: true});
      emitLog('plan', `${name}: uid ${uid} snapshot record lost, pending move to "${dst}" verified by msgid — replayed as a server move`);
      await sweepDuplicates(dst, entry);
      return true;
    }

    // ---- classify (phase order matters: destination uids are claimed
    // before "new on server" pulls are emitted, so a server move and a
    // fresh deliverance cannot produce a double pull).
    // Extra folders pulled into the survey under `only` (interloper source
    // folders) are "restricted": classification is limited to machine B —
    // claiming awaited interlopers and pushing them as moveServer — so a
    // scoped run never plans writes in dirs the user did not ask for.
    for (const [name, F] of folders) {
      const restricted = only != null && name !== only;

      // (A) in K, gone from the server (or the whole folder is stale)
      if (restricted) {
        // skipped for restricted folders: full diffs belong to their own run
      }
      else if (F.resync) {
        ops.push({kind: 'resync', folder: name,
          ...(F.resyncMarker ? {reason: 'resync in progress'} : {})});
      }
      else if (F.localMissing && F.last) {
        // the server folder still exists but its local Maildir dir was
        // deleted: the snapshot decides the heading — engine-managed dirs
        // are real mirror deletions, never accidental wipes.
        //   - the dir held nothing (empty snapshot) → the server folder
        //     follows it (deleteServerFolder), but ONLY when the server
        //     copy is empty too; a server that still holds mail triggers
        //     the re-pull below so nothing server-side can vanish silently
        //   - the dir held mail → server folder kept, warning logged,
        //     the mirror is re-created and re-pulled (previous behavior)
        const count = Object.keys(F.last.messages).length;
        if (count === 0 && F.server.size === 0) {
          ops.push({kind: 'deleteServerFolder', folder: name, reason: 'local dir deleted'});
        }
        else if (count === 0) {
          emitLog('plan', `${name}: dir deleted locally, but the server copy still holds ${F.server.size} message(s) — re-pulled instead of deleted`);
          ops.push({kind: 'resync', folder: name, reason: 'local dir missing'});
        }
        else {
          emitLog('plan', `${name}: dir deleted locally, but the snapshot holds ${count} message(s) — server folder kept, mirror re-pulled`);
          ops.push({kind: 'resync', folder: name, reason: 'local dir missing'});
        }
      }
      else if (F.last?.messages) {
        for (const [uidTxt, k] of Object.entries(F.last.messages)) {
          const uid = Number(uidTxt);
          if (F.server.has(uid)) {
            continue;
          }
          const target = findNewByMsgid(k.msgid, name);
          const entry = F.local?.entries.get(uid) ?? null;
          if (entry && target) {
            ops.push({
              kind: 'relocate',
              folder: name,
              uid,
              entry,
              toFolder: target.folder,
              toUid: target.uid,
              msgid: k.msgid ?? null
            });
            claim.add(`${target.folder}/${target.uid}`);
          }
          else if (entry) {
            ops.push({kind: 'purgeLocal', folder: name, uid, entry});
          }
          else if (target) {
            // deleted locally, moved on the server → server wins
            conflicts.push({
              folder: name,
              uid,
              resolution: 'server-wins',
              detail: `deleted locally, moved on server to ${target.folder}`
            });
            ops.push({
              kind: 'pull',
              folder: target.folder,
              uid: target.uid,
              size: F.server.get(target.uid)?.size ?? null
            });
            claim.add(`${target.folder}/${target.uid}`);
          }
        }
      }

      // (B) uid present on the server — reconcile K, S and L
      if (F.resync || F.localMissing) {
        // full re-pull: a stale uidvalidity or a vanished local dir means
        // the local mirror is untrustworthy; K is ignored for this folder
        for (const [uid, row] of F.server) {
          ops.push({
            kind: 'pull',
            folder: name,
            uid,
            size: row.size ?? null,
            raw: raws.get(`${name}/${uid}`) ?? null,
            initial: true
          });
        }
        continue;
      }
      const messages = F.last?.messages ?? {};
      if (restricted) {
        for (const uidTxt of Object.keys(messages)) {
          const uid = Number(uidTxt);
          const row = F.server.get(uid);
          if (!row || F.local?.entries.has(uid)) {
            continue;
          }
        const moved = findInterloper(name, uid);
        if (moved) {
          await pushServerMove(name, uid, moved.entry, moved.folder,
            messages[uid]?.msgid ?? null);
          await sweepDuplicates(moved.folder, moved.entry);
        }
        }
        continue;
      }
      for (const [uid, row] of F.server) {
        const k = messages[uid] ?? null;
        const entry = F.local?.entries.get(uid) ?? null;
        let localId = null;
        let tomb = tombFor(name, uid, row.msgid ?? k?.msgid ?? null, {byUid: !F.resync});
        if (!tomb && entry && F.resync) {
          localId = await localMsgid(entry);
          if (localId) {
            tomb = tombFor(name, uid, localId, {byUid: false});
          }
        }
        if (tomb) {
          // A pull/purge race can recreate the file after the original
          // deletion. The tombstone remains authoritative until the server
          // copy is gone, so remove any such local copy as well.
          if (entry && (!F.resync || (tomb.msgid &&
            (localId ?? await localMsgid(entry)) === tomb.msgid))) {
            ops.push({kind: 'purgeLocal', folder: name, uid, entry});
          }
          ops.push({
            kind: 'deleteServer',
            folder: name,
            uid,
            msgid: tomb.msgid ?? k?.msgid ?? row.msgid ?? null,
            tombstoned: true
          });
          continue;
        }
        if (!k) {
          if (entry) {
            // uid exists on the server but the snapshot has no record;
            // matching size smuggle-stamps it as pulled
            const size = await store.fileSize(entry);
            if (row.size != null && row.size === size) {
              emitLog('plan', `adopt ${name}/${uid}: local copy matches server size`);
              // the local file is the only snapshot-free evidence of this
              // message, so ITS flags are the freshest state: a local read/
              // un-read/flag edit must push up, never be rewritten back to
              // the server's row (that would unmark local flag changes)
              // A snapshot msgid of null here would blind the identity
              // matchers forever (a pending-move file could never be matched
              // to this message) — record the local file's identity so the
              // post-apply commit carries it into the snapshot.
              const fileId = await localMsgid(entry);
              if (fileId) {
                adoptedMsgids.set(`${name}/${uid}`, fileId);
              }
              const sFlags = diffFlags(row.flags);
              if (!sameFlags(entry.flags, row.flags)) {
                const lFlags = diffFlags(entry.flags);
                ops.push({
                  kind: 'flagsServer',
                  folder: name,
                  uid,
                  add: lFlags.filter(f => !sFlags.includes(f)),
                  remove: sFlags.filter(f => !lFlags.includes(f))
                });
                emitLog('plan', `adopt ${name}/${uid}: local flags win, pushed to the server`);
              }
            }
            else {
              warnings.push(`${name}/${uid}: local file rejected (size differs from server), server copy re-pulled: ${entry.fileName}`);
              ops.push({kind: 'purgeLocal', folder: name, uid, entry});
              ops.push({kind: 'pull', folder: name, uid, size: row.size ?? null});
            }
            continue;
          }
          if (claim.has(`${name}/${uid}`)) {
            continue;
          }
          const tomb = tombFor(name, uid);
          if (tomb) {
            // deleted locally while the snapshot had no record of it (the
            // purge landed mid-run, or the record was lost some other way):
            // never a pull — the server copy follows the local deletion
            // (the confirmPurge gate still asks; a declined gate keeps the
            // tombstone for the next run)
            ops.push({
              kind: 'deleteServer',
              folder: name,
              uid,
              msgid: tomb.msgid ?? null,
              tombstoned: true
            });
            continue;
          }
          // a pending local move whose snapshot record vanished: verify the
          // moved file's identity and replay the move instead of pulling
          // the source copy back (a "revert" the user never asked for)
          const healed = await healLostMove(name, uid, row);
          if (healed) {
            claim.add(`${name}/${uid}`);
            continue;
          }
          ops.push({
            kind: 'pull',
            folder: name,
            uid,
            size: row.size ?? null,
            raw: raws.get(`${name}/${uid}`) ?? null
          });
          claim.add(`${name}/${uid}`);
          continue;
        }
        if (entry) {
          const sFlags = diffFlags(row.flags);
          const kFlags = diffFlags(k.flags);
          const lFlags = diffFlags(entry.flags);
          const sChanged = !sameFlags(sFlags, kFlags);
          const lChanged = !sameFlags(lFlags, kFlags);
          if (sChanged) {
            if (!sameFlags(sFlags, lFlags)) {
              ops.push({kind: 'reflag', folder: name, uid, entry, flags: sFlags});
            }
            if (lChanged) {
              conflicts.push({
                folder: name,
                uid,
                resolution: 'server-wins',
                detail: 'flag edit on both sides; server kept'
              });
            }
            continue;
          }
          if (lChanged) {
            ops.push({
              kind: 'flagsServer',
              folder: name,
              uid,
              add: lFlags.filter(f => !kFlags.includes(f)),
              remove: kFlags.filter(f => !lFlags.includes(f))
            });
          }
          continue;
        }
        // in K, gone locally, still on the server
        const moved = findInterloper(name, uid);
        if (moved) {
          await pushServerMove(name, uid, moved.entry, moved.folder,
            k.msgid ?? null);
          await sweepDuplicates(moved.folder, moved.entry);
          continue;
        }
        if (!sameFlags(diffFlags(row.flags), diffFlags(k.flags))) {
          const tomb = tombFor(name, uid);
          if (tomb) {
            // the classifier's own conflict rule ("deleted locally, edited
            // on server → re-pull") would resurrect exactly the mail the
            // user deleted — the tombstone says the local deletion wins
            ops.push({
              kind: 'deleteServer',
              folder: name,
              uid,
              msgid: k.msgid ?? null,
              tombstoned: true
            });
            continue;
          }
          conflicts.push({
            folder: name,
            uid,
            resolution: 'server-wins',
            detail: 'deleted locally, edited on server; re-pulled'
          });
          ops.push({
            kind: 'pull',
            folder: name,
            uid,
            size: row.size ?? null,
            raw: raws.get(`${name}/${uid}`) ?? null
          });
          continue;
        }
        ops.push({kind: 'deleteServer', folder: name, uid, msgid: k.msgid ?? null});
      }

      // (C) local-only files born outside the sync cycle (duplicate-uid
      // files join the same classification in the final sweep below)
      const serverIds = serverIdsFor(name);
      for (const [uid, entry] of F.local?.entries ?? []) {
        if (!F.server.has(uid) && !messages[uid]) {
          if (restricted) {
            continue;
          }
          await classifyLocalBorn(name, entry, messages, serverIds, `uid ${uid} is neither on the server nor in the snapshot`);
        }
      }
      for (const entry of F.local?.untracked ?? []) {
        if (restricted) {
          continue;
        }
        await classifyLocalBorn(name, entry, messages, serverIds, 'no FMD5 — dropped file');
      }
    }

    function classifyLocalBorn(name, entry, messages, serverIds, whyQuiet) {
      return (async () => {
        // this engine's own uncommitted download: the run that pulled the
        // file never committed, and another client deleted the mail on the
        // server inside the window — the uid is gone from both sides, so
        // the local-born rule below would mistake the orphan for fresh
        // local mail and re-upload the deleted message. The journal wins:
        // the server's deletion stands, the orphan copy drops.
        if (await pulledOrphan(name, entry)) {
          entry.claimed = true;
          ops.push({kind: 'purgeLocal', folder: name, uid: entry.uid ?? 0, entry});
          warnings.push(`${name}: "${entry.fileName}" is an uncommitted engine pull whose message the server deleted elsewhere — local copy dropped, never uploaded`);
          return;
        }
        let raw = null;
        try {
          raw = await store.readFile(entry);
        }
        catch (e) {
          warnings.push(`${name}: unreadable local file left alone: ${entry.fileName}`);
          return;
        }
        // not everything in a Maildir folder is mail — uploads must be
        // RFC822; anything else stays on disk, only surfaced in the log
        const v = await validateMail(raw);
        if (!v.ok) {
          warnings.push(`${name}: "${entry.fileName}" is not an email (${v.reason}) — ignored, file kept: ${whyQuiet}`);
          entry.ignored = v.reason;
          return;
        }
        const id = await msgidOf(raw);
        if (id && tombByMsgid.has(id)) {
          entry.claimed = true;
          ops.push({kind: 'purgeLocal', folder: name, uid: entry.uid ?? 0, entry});
          warnings.push(`${name}: "${entry.fileName}" matches a locally deleted message — copy dropped, never uploaded`);
          return;
        }
        if (id && (serverIds.has(id) ||
            await msgidServedElsewhere(id, null))) {
          warnings.push(`${name}: dropped file "${entry.fileName}" (${whyQuiet}) duplicates a message already on the server; local copy discarded`);
          entry.claimed = true;
          ops.push({kind: 'purgeLocal', folder: name, uid: entry.uid ?? 0, entry});
          return;
        }
        entry.claimed = true;
        ops.push({
          kind: 'append',
          folder: name,
          entry,
          fileName: entry.fileName,
          flags: diffFlags(entry.flags ?? []),
          msgid: id,
          size: await store.fileSize(entry)
        });
        emitLog('plan', `local file ${name}/${entry.fileName} (${whyQuiet}) → append`);
      })();
    }

    /**
     * An unclaimed interloper whose source folder still exists: the move it
     * marks may already BE on the server (replayed by an earlier run whose
     * marker-file removal failed, or by another client), or the source
     * folder still holds its own copy of the same message (a duplicate, not
     * a move). Either way the pending-move marker has no future: verify the
     * file's identity by msgid and purge the stale copy, so the warning
     * cannot loop the resync scheduler forever. A file whose message is
     * served NOWHERE stays untouched (a genuine pending move the server
     * lost — keep it, keep the warning).
     * @returns {Promise<boolean>} true when a purge was planned
     */
    async function sweepStaleInterloper(folder, src, entry) {
      const fileId = await localMsgid(entry);
      if (!fileId) {
        return false;
      }
      const served = await msgidServedElsewhere(fileId, null);
      if (!served) {
        return false;
      }
      entry.claimed = true;
      claimedInterlopers.add(entry);
      ops.push({kind: 'purgeLocal', folder, uid: entry.uid, entry});
      await sweepDuplicates(folder, entry);
      warnings.push(`${folder}: foreign file from "${src}" whose message is already on the server in "${served.folder}" — stale pending-move copy dropped: ${entry.fileName}`);
      return true;
    }

    /**
     * An unclaimed interloper whose message is served NOWHERE and whose
     * source uid is gone from both the server and the snapshot: the move it
     * marks can never be replayed, and the file is the only copy of the
     * message anywhere. Leaving it "left unmatched" would warn — and the
     * post-run pending-move report re-mark the dir dirty — on every run,
     * forever. So the move is completed the only way left: the file is
     * uploaded to the folder it already sits in (APPEND; deduplicate by
     * msgid first), the marker leaves after the upload and the canonical
     * copy arrives with the post-apply pull. A file that is not mail at
     * all stays untouched with its warning.
     * @returns {Promise<boolean>} true when an op was planned
     */
    async function appendOrphanInterloper(folder, src, entry) {
      // this engine's own uncommitted download (a filter-routed landing or
      // an arrival whose run died before the commit): the source uid is
      // gone everywhere because ANOTHER client deleted the mail in the
      // window — never upload the orphan; the server's deletion wins and
      // the stale copy drops
      if (await pulledOrphan(src, entry, folders.get(src)?.uidvalidity)) {
        entry.claimed = true;
        claimedInterlopers.add(entry);
        ops.push({kind: 'purgeLocal', folder, uid: entry.uid, entry});
        await sweepDuplicates(folder, entry);
        warnings.push(`${folder}: foreign file from "${src}" is an uncommitted engine pull the server deleted elsewhere — stale copy dropped: ${entry.fileName}`);
        return true;
      }
      let raw = null;
      try {
        raw = await store.readFile(entry);
      }
      catch (e) {
        warnings.push(`${folder}: foreign file from "${src}" unreadable, left on disk: ${entry.fileName} (${e?.message || e})`);
        return true;   // worth no resync — a run cannot resolve this either
      }
      const v = await validateMail(raw);
      if (!v.ok) {
        warnings.push(`${folder}: foreign file from "${src}" is not an email (${v.reason}) — ignored, file kept: ${entry.fileName}`);
        return true;   // not uploadable; not pending-move work either
      }
      const id = await msgidOf(raw);
      if (id && tombByMsgid.has(id)) {
        entry.claimed = true;
        claimedInterlopers.add(entry);
        ops.push({kind: 'purgeLocal', folder, uid: entry.uid, entry});
        await sweepDuplicates(folder, entry);
        warnings.push(`${folder}: orphan move marker matches a locally deleted message — copy dropped, never uploaded`);
        return true;
      }
      // safety net (the sweep above already checked account-wide): if the
      // message somehow already sits in this folder, drop the copy instead
      const F = folders.get(folder);
      if (id && Object.values(F?.last?.messages ?? {}).some(m => m.msgid === id)) {
        entry.claimed = true;
        claimedInterlopers.add(entry);
        ops.push({kind: 'purgeLocal', folder, uid: entry.uid, entry});
        await sweepDuplicates(folder, entry);
        warnings.push(`${folder}: foreign file from "${src}" duplicates a message already in this folder — stale pending-move copy dropped: ${entry.fileName}`);
        return true;
      }
      entry.claimed = true;
      claimedInterlopers.add(entry);
      ops.push({
        kind: 'append',
        folder,
        entry,
        fileName: entry.fileName,
        flags: diffFlags(entry.flags ?? []),
        msgid: id,
        size: raw.byteLength
      });
      emitLog('plan', `${folder}: orphan pending-move file from "${src}" (source uid gone) → append`);
      return true;
    }

    // interlopers nobody claimed: source folder gone from the server?
    // FMD5s resolve against the FULL server folder list (fmd5ToFolder,
    // built with the interloper index above) — under `only`, the scoped
    // survey alone would misread an existing folder as gone and wrongly
    // drop the file.
    for (const [fmd5, list] of interlopersBy) {
      const src = fmd5ToFolder.get(fmd5) ?? null;
      for (const {folder, entry} of list) {
        if (claimedInterlopers.has(entry)) {
          continue;
        }
        if (!src) {
          warnings.push(`${folder}: file for a folder the server no longer has (${fmd5.slice(0, 8)}…), dropping: ${entry.fileName}`);
          ops.push({kind: 'purgeLocal', folder, uid: entry.uid, entry});
        }
        else if (only != null && !folders.has(src)) {
          warnings.push(`${folder}: foreign file from "${src}" (unverified under --dir), left unmatched: ${entry.fileName}`);
        }
        else if (await sweepStaleInterloper(folder, src, entry)) {
          // resolved by identity — no "left unmatched" warning, nothing
          // re-marks the dir dirty for a move that already happened
        }
        else if (await appendOrphanInterloper(folder, src, entry)) {
          // the move can never be replayed (source uid gone everywhere, the
          // message is served nowhere): the file is uploaded to its folder
          // so the marker leaves and the dir stops re-marking dirty
        }
        else {
          warnings.push(`${folder}: foreign file from "${src}", left unmatched: ${entry.fileName}`);
        }
      }
    }
    for (const F of folders.values()) {
      // scoped run: only the target dir's own run classifies its diffs —
      // never purge or claim files in folders the user did not ask about
      const restricted = only != null && F.name !== only;
      if (restricted) {
        continue;
      }
      for (const entry of F.local?.untracked ?? []) {
        if (entry.claimed) {
          continue;
        }
        warnings.push(`${F.name}: untracked file kept (no FMD5 — another tool's mail?): ${entry.fileName}`);
      }
      for (const stat of F.local?.excluded ?? []) {
        if (stat.claimed) {
          continue;
        }
        // duplicate-uid losers join the very same local-born classification
        // as every other unclaimed file: an identity the server already
        // serves → purge; a sole copy → append (the file leaves with the
        // upload); not mail → kept with a warning. No renames, no invented
        // uids — the state names live nowhere except server-confirmed uid
        // files, so nothing can mis-own the namespace of a future scan.
        const winner = F.local?.entries.get(stat.uid) ?? null;
        await classifyLocalBorn(
          F.name, stat, messagesOf(F), serverIdsFor(F.name),
          winner
            ? `duplicate-uid: uid ${stat.uid} is already tracked by another file`
            : `duplicate-uid: uid ${stat.uid} is not tracked anywhere`);
      }
      for (const stat of F.local?.stranded ?? []) {
        warnings.push(`${F.name}: file in tmp/ ignored (scratched/dropped too early?): ${stat.fileName}`);
      }
    }
    // local dirs whose server folder is gone (never under a scoped `only`
    // run): dirs whose files are ALL engine-tracked mail classify as one
    // `dropLocal` op behind the dir-drop gate; anything never confirmed
    // server-side (untracked drops, foreign-FMD5 pending moves, tmp strays,
    // duplicate-uid files) keeps the dir on disk — the sync never destroys
    // unpushed local copies.
    for (const name of survey.localOnly) {
      // born-local dir: no snapshot entry means the sync never knew this
      // folder — it was created locally and never synced, NOT deleted on
      // the server. It becomes a server CREATE, not a local drop.
      if (!survey.snap.folders?.[name]) {
        ops.push({kind: 'createServerFolder', folder: name});
        continue;
      }
      let listing = null;
      try {
        listing = await store.listLocal(name);
      }
      catch {}
      if (!listing) {
        continue; // dir is already gone — nothing to drop
      }
      const buried = listing.untracked.length +
        listing.interlopers.length + listing.excluded.length + listing.stranded.length;
      if (buried) {
        warnings.push(`${name}: server folder gone, but ${buried} file(s) were never uploaded — dir kept on disk (move them out and re-sync, or Discard the account copy)`);
        continue;
      }
      ops.push({
        kind: 'dropLocal',
        folder: name,
        messages: listing.entries.size
      });
    }

    // A client purge that already passed its permanent-delete confirmation
    // carries explicit approval. Preserve it on every matching server-delete
    // op so a headless sync does not ask again and auto-decline the deletion
    // the user just authorized.
    for (const op of ops) {
      if (op.kind !== 'deleteServer') {
        continue;
      }
      const tomb = tombFor(op.folder, op.uid, op.msgid);
      if (tomb?.approved === true) {
        op.approved = true;
      }
    }

    const plan = {
      account,
      only,
      generatedAt: new Date().toISOString(),
      ops,
      conflicts,
      warnings: [...new Set(warnings)],
      // plan → apply plumbing: the identities size-adoption discovered
      __adoptedMsgids: adoptedMsgids.size ? adoptedMsgids : null
    };
    const summary = summarize(plan);
    emitLog('plan', `${ops.length} op(s), ${conflicts.length} conflict(s), ${plan.warnings.length} warning(s)`);
    return {plan, summary, survey};
  }

  /**
   * Executes the ops — the only mutating phase on local + server state —
   * then reconciles with a fresh post-apply survey and rewrites the
   * snapshot as the final act. Returns the apply summary.
   */
  async function apply(plan) {
    const survey = plan.__survey;
    selected = null;
    const adoptedMsgids = plan.__adoptedMsgids ?? null;
    const summary = summarize(plan);
    // The gates' declines never reach apply (their ops were filtered out
    // before it) — carry the skipped counts they recorded onto this
    // summary, so the returned numbers include what the run did NOT do.
    summary.skipped += plan.__declinedPurges ?? 0;
    summary.skipped += plan.__declinedDrops ?? 0;
    // executed counts start at zero; summarize() only carries intent
    for (const [key, value] of Object.entries(summary.folders)) {
      summary.folders[key] = blankCounts();
    }
    for (const key of Object.keys(KIND2KEY)) {
      summary[key] = 0;
    }
    for (const key of Object.values(KIND2KEY)) {
      summary[key] = 0;
    }
    summary.keptLocalMoves = 0;
    const folderOf = (name) => summary.folders[name] ?? (summary.folders[name] = blankCounts());
    const recMsgid = new Map();   // `${folder}/${uid}` → msgid (this run)
    const deadFolders = new Set(); // folders deleted on the server this run
    // pending-move files SURVIVING a replayed server MOVE (see the
    // moveServer case): the post-apply survey pairs each with the message's
    // fresh destination uid and renames it in place — the copy stays local,
    // no re-download
    const movedKeeps = [];
    // fresh uids this run must NOT re-fetch: the moved copy they belong to
    // was deleted locally mid-run (a purge whose tombstone the per-folder
    // reload below picked up) and the pairing fell back — re-fetching the
    // fresh uid would resurrect the deleted mail before the run ends.
    // Keyed `${folder}/${uid}`; pinned by pairMovedKeeps' fallback, spent
    // by the arrivals branch before its FETCH.
    const tombSkip = new Set();
    // Server-row mutations THIS run made, per folder — the post-apply pass
    // derives most of its state from these instead of re-sweeping the whole
    // UID space (see postRows below). `appends` counts messages this run
    // APPENDed (the server assigns the fresh uid — the delta sweep finds
    // it), `removals` lists uids this run expunged or moved away,
    // `flagDeltas` folds each successful STORE. Only successful ops record:
    // a failed op leaves the snapshot uncommitted and must not shift the
    // counters the derivation checks (a shifted counter would just fall
    // back to the honest full sweep — safe, but pointless).
    const serverAppends = new Map();     // folder → count
    const serverRemovals = new Map();    // folder → Set<uid>
    const serverFlagDeltas = new Map();  // folder → Map<uid, [{add, remove}]>
    // folders THIS run stamped with a resync marker (the resync op below).
    // They join the survey's own marker folders at commit time: the marker
    // is spent only by a committed snapshot, so a failed run leaves every
    // marker down and the next run resumes the resync instead of reading
    // the wiped mirror as mass local deletion.
    const resyncMarked = new Set();
    const serverAppend = name =>
      serverAppends.set(name, (serverAppends.get(name) ?? 0) + 1);
    const serverRemove = (name, uid) => {
      const set = serverRemovals.get(name) ??
        (serverRemovals.set(name, new Set()).get(name));
      set.add(Number(uid));
    };
    const serverFlags = (name, uid, add, remove) => {
      const byUid = serverFlagDeltas.get(name) ??
        (serverFlagDeltas.set(name, new Map()).get(name));
      const list = byUid.get(Number(uid)) ??
        (byUid.set(Number(uid), []).get(Number(uid)));
      list.push({add: add ?? [], remove: remove ?? []});
    };
    // pull order follows the survey's INBOX-first, smallest-first ranking;
    // the round-robin scheduler below gives each folder a fair quantum.
    const folderRank = new Map([...survey.folders.keys()].map((name, i) => [name, i]));
    const rankOf = op => folderRank.get(op.folder) ?? 9999;
    let ops = [...plan.ops].sort((a, b) =>
      ((TIER[a.kind] ?? 9) - (TIER[b.kind] ?? 9)) ||
      (rankOf(a) - rankOf(b)) ||
      ((a.uid ?? 0) - (b.uid ?? 0)));
    // Pulls are scheduled fairly: each folder gets one quantum before the
    // scheduler returns to the highest-priority folder. This keeps INBOX
    // first, then follows the survey's folder ranking, without allowing one
    // large folder to monopolize the session.
    const pullByFolder = new Map();
    const nonPulls = [];
    for (const op of ops) {
      if (op.kind === 'pull') {
        const list = pullByFolder.get(op.folder) ?? (pullByFolder.set(op.folder, []).get(op.folder));
        list.push(op);
      }
      else {
        nonPulls.push(op);
      }
    }
    const scheduledPulls = [];
    const pullFolders = [...pullByFolder.keys()].sort((a, b) => rankOf(a) - rankOf(b));
    let pullsLeft = true;
    while (pullsLeft) {
      pullsLeft = false;
      for (const folder of pullFolders) {
        const list = pullByFolder.get(folder);
        if (!list.length) {
          continue;
        }
        pullsLeft = true;
        scheduledPulls.push(...list.splice(0, pullQuantum));
      }
    }
    ops = [...nonPulls, ...scheduledPulls];
    let done = 0;
    const counted = (op) => {
      const key = KIND2KEY[op.kind];
      summary[key] = (summary[key] ?? 0) + 1;
      folderOf(op.folder)[key] = (folderOf(op.folder)[key] ?? 0) + 1;
      op.__counted = true;
      onProgress?.({phase: 'apply', op: op.kind, folder: op.folder, done: ++done, total: ops.length});
    };
    /** counts one op as failed (tolerated, the snapshot stays uncommitted) */
    const failedOp = (op, message) => {
      summary.skipped++;
      summary.failed++;
      op.__counted = true;
      emitLog('apply', `FAILED ${op.kind} ${op.folder}/${op.fileName ?? op.uid ?? '*'}: ${message}`, 'warn');
      onProgress?.({phase: 'apply', op: op.kind, folder: op.folder, done: ++done, total: ops.length});
    };
    /** a local file's identity (cheap, local-only; null when unreadable) */
    const localMsgidOf = async entry => {
      try {
        return await msgidOf(await store.readFile(entry));
      }
      catch {
        return null;
      }
    };
    /**
     * Filter routing at landing time: the caller's `route` finder decides
     * a pulled INBOX message's destination while its raw bytes are still
     * in hand. Returns the destination folder (a file written there
     * carries the SOURCE folder's FMD5 — the pending-move marker the next
     * run replays as a server MOVE), or null when the message lands in
     * INBOX. An evaluated routing (move, stop anchor, self-target or no
     * match) marks the uid routed so the post-sync pass never re-filters
     * it; a null result from the finder itself, a finder throw or a
     * non-INBOX pull is simply absent — those stay INBOX pulls.
     * Every INBOX decision lands in the audit log too (`mid` rides along
     * when the caller computed it — the persistent audit keys on it).
     */
    const warnMissingDest = new Set();
    const routeLanding = async (raw, folder, uid, mid = null) => {
      const isInbox = String(folder || '').toUpperCase() === 'INBOX';
      if (!isInbox) {
        return null;   // non-INBOX pulls are never routed — no audit noise
      }
      if (!route) {
        // the bare-run marker: this run carries no runnable filter list,
        // so every landed INBOX message stays unrouted by design — the
        // sweep heals it on the next filtered run
        audit({uid, msgid: mid, decision: 'no-filters',
          why: 'the job carried no runnable filter list'});
        return null;
      }
      let res = null;
      try {
        res = await route(raw);
      }
      catch (e) {
        routeStats.failed++;
        audit({uid, msgid: mid, decision: 'finder-throw',
          why: e?.message || String(e)});
        emitLog('filter', `routing ${folder}/${uid} FAILED (${e?.message || e}) — the message lands in INBOX`, 'warn');
        return null;
      }
      if (!res) {
        audit({uid, msgid: mid, decision: 'unrouted',
          why: 'the route finder returned nothing — the message lands in INBOX'});
        return null;
      }
      if (!res.matched) {
        if (res.parsed === false) {
          // a parse failure is NOT "no match": the walk never ran. The uid
          // stays UNROUTED, so the post-sync pass retries it (and logs the
          // warn) instead of silently anchoring the message in INBOX.
          routeStats.failed++;
          audit({uid, msgid: mid, decision: 'unparseable',
            why: res.detail?.reason || 'unparseable'});
          emitLog('filter',
            `routing ${folder}/${uid} FAILED (${res.detail?.reason || 'unparseable'}) — the message lands in INBOX`,
            'warn');
          return null;
        }
        routeStats.unmatched++;
        routedInbox.add(Number(uid));    // the walk ran to its end: nothing
        audit({uid, msgid: mid, decision: 'no-match',
          subject: res.subject ?? null}); // matches — INBOX is the final place
        return null;
      }
      const subj = res.subject ? `"${truncSubject(res.subject)}" ` : '';
      const nums = (res.detail?.lines ?? []).filter(l => l.hit).map(l => l.n).join(', ');
      const lines = res.no != null && Number.isFinite(Number(res.no))
        ? `Line ${nums} of Filter ${Number(res.no)}`
        : `Line ${nums}`;
      if (res.action === 'stop') {
        routeStats.kept++;
        routedInbox.add(Number(uid));
        audit({uid, msgid: mid, decision: 'stop',
          filterNo: res.no ?? null, subject: res.subject ?? null});
        emitLog('filter',
          `${subj}-> ${lines} -> stop filters (message stays in INBOX — later filters skipped)`);
        return null;
      }
      const dest = normalizeFolderPath(res.folder, store.delimiter);
      if (!dest) {
        // not runnable (no destination): defer to the post-sync pass
        audit({uid, msgid: mid, decision: 'no-filters',
          why: 'the winning filter has no destination folder'});
        return null;
      }
      routedInbox.add(Number(uid));
      if (sameFolder(dest, folder, store.delimiter)) {
        routeStats.kept++;
        audit({uid, msgid: mid, decision: 'self-target', dest,
          filterNo: res.no ?? null, subject: res.subject ?? null});
        emitLog('filter',
          `${subj}-> ${lines} -> stays in "${folder}" (destination equals source — later filters skipped)`);
        return null;
      }
      if (!warnMissingDest.has(dest)) {
        warnMissingDest.add(dest);
        if (!survey.folders.has(dest)) {
          emitLog('filter',
            `destination "${dest}" is not a folder of this server — landing locally anyway; ` +
            'the next sync pushes the move once the folder exists', 'warn');
        }
      }
      routeStats.moved++;
      audit({uid, msgid: mid, decision: 'moved', dest,
        filterNo: res.no ?? null, subject: res.subject ?? null});
      emitLog('filter', `${subj}-> ${lines} -> ${dest}`);
      return dest;
    };

    /** write one landed pull op (the narration is per chunk, see pullLine).
     *  `mid` is the chunk's precomputed identity (the journal entry's
     *  msgid and the skip bookkeeping share it); a null recomputes.
     *  Returns true when written, false when a tombstone skipped it (the
     *  skip is accounted here). */
    const pullRow = async (op, raw, mid = null) => {
      const row = survey.folders.get(op.folder)?.server.get(op.uid);
      // tombstone re-check at WRITE time: the plan was built before the
      // user could purge — a deletion landing mid-run (the native
      // "save to disk" override purges originals exactly then) must not be
      // resurrected by this run's own pulls. A resync pull (`initial`)
      // cannot trust uids: identity by msgid only.
      mid = mid ?? await msgidOf(raw);
      const skip = () => {
        summary.skipped++;
        op.__counted = true;
        onProgress?.({phase: 'apply', op: op.kind, folder: op.folder, done: ++done, total: ops.length});
        emitLog('apply',
          `skipped pull ${op.folder}/${op.uid}: deleted locally (tombstone) — left on the server`);
        // The skipped row's snapshot identity: the commit still records the
        // server row, so its deletion replays on the next run instead of
        // degrading to a pull forever.
        recMsgid.set(`${op.folder}/${op.uid}`, mid);
        return false;
      };
      if (tombFor(op.folder, op.uid, mid, {byUid: !op.initial})) {
        return skip();
      }
      // the finder decides the destination on the spot: a routed message
      // is written STRAIGHT into its destination dir with the SOURCE
      // folder's FMD5 (the pending-move marker) — the same end state the
      // old write-into-INBOX-then-rename pass reached, minus the rename
      const dest = (await routeLanding(raw, op.folder, Number(op.uid), mid)) ?? op.folder;
      if (tombFor(op.folder, op.uid, mid, {byUid: !op.initial})) {
        return skip();
      }
      const written = await store.writeMessage(dest, op.uid, knownFlags(row?.flags ?? []), raw,
        dest === op.folder ? {} : {fmd5: md5hex(op.folder)});
      // The purge can land between the final check and the tmp→cur/new move.
      // Re-read after the write and undo this landing if the deletion won.
      await loadTombstones();
      if (tombFor(op.folder, op.uid, mid, {byUid: !op.initial})) {
        if (written?.path) {
          await store.removeMessage({fileName: written.fileName, path: written.path});
        }
        return skip();
      }
      recMsgid.set(`${op.folder}/${op.uid}`, mid);
      if (String(op.folder || '').toUpperCase() === 'INBOX') {
        landedInbox.add(Number(op.uid));
      }
      return true;
    };
    /** one narration line per landed chunk: 1 message keeps the old shape */
    const pullLine = (folder, pulled) => {
      if (pulled.length === 1) {
        return `pulled ${folder}/${pulled[0].uid} (${pulled[0].bytes} bytes)`;
      }
      const uids = pulled.map(p => p.uid);
      const bytes = pulled.reduce((sum, p) => sum + p.bytes, 0);
      return `pulled ${folder}/${Math.min(...uids)}…${Math.max(...uids)} ` +
        `(${pulled.length} message(s), ${humanBytes(bytes)})`;
    };
    /**
     * One folder's contiguous pull ops, in pullBatch-sized chunks: each
     * chunk's uids are fetched OVERLAPPED (mail.readMails) and written
     * right away, so memory stays bounded by the chunk — an interrupted
     * run simply leaves the rest to the next run (no snapshot commit).
     */
    async function pullFolderRun(folder, list) {
      try {
        await select(folder, {force: true});
      }
      catch (e) {
        for (const sop of list) {
          failedOp(sop, e?.message || e);
        }
        if (fetchTimedOut(e)) {
          throw e;
        }
        return;
      }
      for (const chunk of chunks(list, pullBatch)) {
        // the client can purge while we pull: re-read the tombstone file at
        // every chunk boundary so a mid-run deletion is seen before this
        // chunk's writes (the fs-event watcher is the instant path; this is
        // the boundary fallback)
        await loadTombstones();
        const landed = new Map();
        for (const sop of chunk) {
          if (sop.raw) {
            landed.set(Number(sop.uid), sop.raw);
          }
        }
        const need = chunk.filter(sop => !sop.raw);
        if (need.length) {
          try {
            const mails = await guardedFetch(
              mail.readMails(need.map(sop => Number(sop.uid)), {concurrency: pullBatch}),
              `apply pull ${folder} [${chunk[0].uid}…${chunk[chunk.length - 1].uid}]`);
            for (const m of mails) {
              landed.set(m.uid, m.raw);
            }
          }
          catch (e) {
            if (fetchTimedOut(e)) {
              // the wasm FIFO is jammed behind the hung FETCH: the run
              // cannot limp on — abort and let withSession rebuild
              emitLog('apply', `pull ${folder}: ${e.message} — run aborted, the bridge will be rebuilt`, 'warn');
              throw e;
            }
            // the batch shares one failure path (readMails rejects on the
            // first ruined lane) — retry the chunk's uids one by one
            emitLog('apply', `pull ${folder}: batched fetch failed (${e?.message || e}) — retrying per message`);
            for (const sop of need) {
              try {
                const raw = (await guardedFetch(mail.readMail(Number(sop.uid)),
                  `apply pull ${folder}/${sop.uid}`)).raw;
                landed.set(Number(sop.uid), raw);
              }
              catch (e2) {
                if (fetchTimedOut(e2)) {
                  throw e2;
                }
                // fall through to the per-op accounting below
              }
            }
          }
        }
        // journal the chunk BEFORE its files land: a run that dies
        // mid-chunk leaves files whose uids the snapshot does not know —
        // the journal is what keeps the next run from classifying them as
        // locally-born uploads (another client may have deleted the mail
        // on the server inside the window). Entries for uids whose fetch
        // failed are harmless: no file, nothing to protect. FAILS CLOSED:
        // a journal that cannot be persisted aborts the chunk before any
        // file lands (the failed-op accounting holds the snapshot back) —
        // an unjournaled landing is exactly the re-upload bug the journal
        // exists to prevent, and a broken journal is broken for every
        // later chunk too, so the folder's remaining chunks are skipped.
        const ids = new Map();   // uid → msgid, from the raws in hand
        for (const sop of chunk) {
          const raw = sop.raw ?? landed.get(Number(sop.uid)) ?? null;
          if (raw) {
            ids.set(Number(sop.uid), await msgidOf(raw));
          }
        }
        try {
          await journalPulls(folder,
            chunk.map(sop => ({uid: Number(sop.uid), msgid: ids.get(Number(sop.uid)) ?? null})),
            survey.folders.get(folder)?.uidvalidity ?? null);
        }
        catch (e) {
          if (fetchTimedOut(e)) {
            throw e;
          }
          for (const sop of chunk) {
            if (!sop.__counted) {
              failedOp(sop, `pending-pull journal: ${e?.message || e}`);
            }
          }
          return;   // land nothing this folder while the journal cannot vouch
        }
        // the chunk-boundary reload above ran BEFORE this chunk's
        // fetches — a purge landing while the network was busy (the
        // fs-event watcher is the instant path; this is the catch-up)
        // must be honored before the first write resurrects the mail the
        // user deleted
        await loadTombstones();
        const pulled = [];
        for (const sop of chunk) {
          const raw = sop.raw ?? landed.get(Number(sop.uid)) ?? null;
          try {
            if (!raw) {
              throw new Error(`${folder}/${sop.uid}: FETCH failed`);
            }
            if (await pullRow(sop, raw, ids.get(Number(sop.uid)) ?? null)) {
              counted(sop);
              pulled.push({uid: Number(sop.uid), bytes: raw.byteLength});
            }
          }
          catch (e) {
            failedOp(sop, e?.message || e);
            if (fetchTimedOut(e)) {
              throw e;
            }
          }
        }
        if (pulled.length) {
          emitLog('apply', pullLine(folder, pulled));
        }
      }
    }

    for (let i = 0; i < ops.length; ) {
      const op = ops[i];
      if (op.kind === 'pull') {
        let j = i;
        while (j < ops.length && ops[j].kind === 'pull' && ops[j].folder === op.folder) {
          j++;
        }
        const seg = ops.slice(i, j);
        i = j;
        const label = `pull ${op.folder} [${seg.length} message(s)]`;
        try {
          await pullFolderRun(op.folder, seg);
        }
        catch (e) {
          if (fetchTimedOut(e)) {
            emitLog('apply', 'run aborted — the wedged pipe is torn down; the next run re-detects this diff', 'warn');
            throw e;
          }
          emitLog('apply', `pull segment FAILED ${label}: ${e?.message || e}`, 'warn');
          for (const sop of seg) {
            if (!sop.__counted) {
              failedOp(sop, e?.message || e);
            }
          }
        }
        continue;
      }
      if (op.kind === 'deleteServer') {
        let j = i;
        while (j < ops.length && ops[j].kind === 'deleteServer' && ops[j].folder === op.folder) {
          j++;
        }
        const seg = ops.slice(i, j);
        i = j;
        const label = `delete on server ${op.folder} [${seg.length} message(s)]`;
        try {
          await select(op.folder, {force: true});
          await mail.deleteMail(seg.map(sop => Number(sop.uid)));
          emitLog('apply', label);
          for (const sop of seg) {
            counted(sop);
            serverRemove(sop.folder, sop.uid);
          }
        }
        catch (e) {
          if (fetchTimedOut(e)) {
            emitLog('apply', 'run aborted — the wedged pipe is torn down; the next run re-detects this diff', 'warn');
            throw e;
          }
          // the batch shares one failure path — retry the segment's uids
          // one by one so a single bad uid cannot sink the whole folder
          emitLog('apply', `${label}: batched delete failed (${e?.message || e}) — retrying per message`);
          for (const sop of seg) {
            if (sop.__counted) {
              continue;
            }
            try {
              await select(sop.folder, {force: true});
              await mail.deleteMail(Number(sop.uid));
              counted(sop);
              serverRemove(sop.folder, sop.uid);
            }
            catch (e2) {
              if (fetchTimedOut(e2)) {
                emitLog('apply', 'run aborted — the wedged pipe is torn down; the next run re-detects this diff', 'warn');
                throw e2;
              }
              failedOp(sop, e2?.message || e2);
            }
          }
        }
        continue;
      }
      i++;
      const tag = `${op.kind === 'append' ? 'upload' : op.kind} ` +
        `${op.folder}/${op.fileName ?? op.uid ?? '*'}` +
        (op.toFolder ? ` → ${op.toFolder}` : '');
      try {
        switch (op.kind) {
          case 'resync': {
            // The marker goes down BEFORE the first destructive step: a run
            // that dies between this wipe and its snapshot commit must leave
            // the next survey reading resync semantics (full re-pull), never
            // the wiped mirror as mass local deletion. A failed marker write
            // fails the op — nothing is wiped unmarked.
            await store.markResyncStart(op.folder);
            resyncMarked.add(op.folder);
            await store.wipe(op.folder);
            store.clearUidValidity(op.folder).catch(() => {});
            emitLog('apply', `wiped ${op.folder}`);
            break;
          }
          case 'createServerFolder': {
            await mail.createDir(op.folder);
            // snapshot: the post-apply reconcile only sees pre-apply
            // surveyed folders, the new folder picks up its entry next run
            emitLog('apply', `created server folder ${op.folder}`);
            break;
          }
          case 'deleteServerFolder': {
            await select(op.folder, {force: true});
            await mail.deleteDir(op.folder);
            deadFolders.add(op.folder);
            emitLog('apply', `deleted server folder ${op.folder}`);
            break;
          }
          case 'purgeLocal': {
            await store.removeMessage(op.entry);
            emitLog('apply', `dropped local ${op.folder}/${op.uid}`);
            break;
          }
          case 'dropLocal': {
            const out = await store.removeFolder(op.folder);
            if (!out.removed) {
              // FAILS CLOSED: the dir survived every removal attempt. The op
              // must fail so the run skips its snapshot commit — a committed
              // snapshot would drop the folder's entry while the dir lives
              // on, and its files would re-classify as local-born mail (and
              // re-upload) next run. The next run re-detects the diff and
              // re-plans the drop behind the dir-drop gate.
              throw new Error(`${op.folder}: the local dir could not be removed ` +
                `(${out.files} message file(s) still on disk)`);
            }
            emitLog('apply', `dropped local dir ${op.folder} (${out.files} message file(s) freed)`);
            break;
          }
          case 'relocate': {
            // the file adopts the DESTINATION uid another client's server
            // move assigned — no snapshot record knows it until the
            // commit, so journal it before the rename: a run that dies in
            // between leaves the file under an unremembered uid, and a
            // third-party delete of the destination uid in that window
            // must never re-upload the kept copy as locally-born mail.
            // The journal entry carries the message's content identity
            // (the op's known msgid, else the file's own) so the orphan
            // match verifies the file before purging. FAILS CLOSED: a
            // journal write failure fails the op — the file keeps its old
            // identity and the next run re-plans, rather than adopting a
            // fresh uid no record can vouch for.
            await journalPulls(op.toFolder,
              [{uid: Number(op.toUid), msgid: op.msgid ?? await localMsgidOf(op.entry)}],
              survey.folders.get(op.toFolder)?.uidvalidity ?? null);
            await store.moveMessage(op.folder, op.entry, op.toFolder, op.toUid);
            if (op.msgid) {
              recMsgid.set(`${op.toFolder}/${op.toUid}`, op.msgid);
            }
            emitLog('apply', `relocated local ${op.folder}/${op.uid} → ${op.toFolder}/${op.toUid}`);
            break;
          }
          case 'reflag': {
            await store.renameMessage(op.folder, op.entry, {flags: op.flags});
            emitLog('apply', `local flags ${op.folder}/${op.uid} [${(op.flags ?? []).join(',')}]`);
            break;
          }
          case 'append': {
            // The facade never replays an ambiguous APPEND (a post-dispatch
            // failure is rethrown tagged, not retried — see client.mjs's
            // replayDecision), so reaching the upload below means the
            // upload is CONFIRMED in-run. But the cross-run half needs its
            // own memory: a run that dies after the upload (before the
            // snapshot commit) leaves the landed copy as a fresh uid the
            // snapshot does not know, and the next run's local-born
            // classifier would re-plan the upload — append is tier 4, pull
            // is tier 8, so the duplicate would go out BEFORE the
            // canonical copy. The append intent (written BEFORE dispatch,
            // fails closed — see journalAppends) is what the next run
            // hash-matches the fresh uids against; its Message-ID dedup
            // (the survey ENVELOPE) covers the rest.
            await journalAppends(op.folder, op.msgid ?? null,
              survey.folders.get(op.folder)?.uidvalidity ?? null);
            const raw = await store.readFile(op.entry);
            await select(op.folder, {force: true});
            await mail.uploadMail(op.folder, raw, op.flags ?? []);
            serverAppend(op.folder);
            await store.removeMessage(op.entry);
            emitLog('apply', `uploaded ${op.folder}/${op.fileName ?? 'file'} (${raw.byteLength} bytes); canonical copy arrives with the post-pull`);
            break;
          }
          case 'flagsServer': {
            await select(op.folder, {force: true});
            try {
              await mail.markMail(Number(op.uid), op.add, op.remove);
              serverFlags(op.folder, op.uid, op.add, op.remove);
            }
            catch (e) {
              // a server without keyword support rejects keyword STOREs:
              // retry flags-only once so the run still completes, then pin
              // starKeywords:false in the account prefs so the next plan
              // stops diffing $star-* (colors become local-only filenames)
              const star = f => STAR_COLOR_KEYWORDS.includes(f);
              const starAdd = (op.add ?? []).filter(star);
              const starRemove = (op.remove ?? []).filter(star);
              if (!starAdd.length && !starRemove.length) {
                throw e;
              }
              await mail.markMail(
                Number(op.uid),
                (op.add ?? []).filter(f => !star(f)),
                (op.remove ?? []).filter(f => !star(f))
              );
              serverFlags(op.folder, op.uid,
                (op.add ?? []).filter(f => !star(f)),
                (op.remove ?? []).filter(f => !star(f)));
              try {
                const prefs = await store.loadPrefs();
                if (prefs.starKeywords !== false) {
                  await store.savePrefs({...prefs, starKeywords: false});
                  emitLog('apply', 'server rejected star-color keywords; colored stars stay local-only on this account', 'warn');
                }
              }
              catch {}
              emitLog('apply', `server flags ${op.folder}/${op.uid} WITHOUT keywords` +
                ` +[${(op.add ?? []).filter(f => !star(f)).join(',')}]` +
                ` -[${(op.remove ?? []).filter(f => !star(f)).join(',')}]` +
                ` (${e?.message || e})`, 'warn');
            }
            break;
          }
          case 'moveServer': {
            if (op.fallback) {
              // the capability-free equivalent of MOVE: upload the marker's
              // bytes into the destination (the file is the message), then
              // delete the source uid. The marker is KEPT — like the MOVE
              // path — so the post-apply pairing renames it in place; the
              // delete half failing only leaves a stray source copy the
              // next run settles, while a failed append leaves the marker
              // untouched for the next run to retry.
              const raw = await store.readFile(op.entry);
              await select(op.toFolder, {force: true});
              await mail.uploadMail(op.toFolder, raw, op.flags ?? []);
              serverAppend(op.toFolder);
              // the pairing must see the kept marker even when the delete
              // below fails: the message is already served in the destination
              movedKeeps.push({
                from: op.folder,
                to: op.toFolder,
                oldUid: Number(op.uid),
                entry: op.entry
              });
              emitLog('apply', `no-MOVE fallback: appended ${op.folder}/${op.uid} → ${op.toFolder} (${raw.byteLength} bytes)`);
              await select(op.folder, {force: true});
              await mail.deleteMail(Number(op.uid));
              serverRemove(op.folder, op.uid);
              emitLog('apply', `server move ${op.folder}/${op.uid} → ${op.toFolder} (append+delete)`);
              break;
            }
            await select(op.folder, {force: true});
            try {
              await mail.moveMail(Number(op.uid), op.toFolder);
            }
            catch (e) {
              // a core build without the MOVE export fails every
              // pending-move replay the same way: pin moveSupported:false
              // so the next plan routes pending moves through the
              // append+delete fallback instead of retrying the doomed
              // MOVE every dirty delay. Only the definitive build error
              // latches — a transient move failure must not disable MOVE
              // for the account's lifetime.
              if (/does not support MOVE|move_messages/.test(e?.message || String(e))) {
                try {
                  const prefs = await store.loadPrefs();
                  if (prefs.moveSupported !== false) {
                    await store.savePrefs({...prefs, moveSupported: false});
                    emitLog('apply', 'core build cannot MOVE — pending moves will replay as append+delete from now on', 'warn');
                  }
                }
                catch {}
              }
              throw e;
            }
            // the source uid is gone, the server assigned a fresh one in the
            // destination — both feed the post-apply derivation
            serverRemove(op.folder, op.uid);
            serverAppend(op.toFolder);
            // keep the pending-move file: the server assigned the message a
            // NEW uid in the destination, and the post-apply pass below
            // pairs the kept copy with it and renames the file in place —
            // the bytes are already on disk, no re-download. The record
            // only feeds this run; an op that fails here leaves no record,
            // the marker stays a pending move and the next run replays it.
            movedKeeps.push({
              from: op.folder,
              to: op.toFolder,
              oldUid: Number(op.uid),
              entry: op.entry
            });
            emitLog('apply', `server move ${op.folder}/${op.uid} → ${op.toFolder}`);
            break;
          }
          default:
            throw new Error(`unknown op kind "${op.kind}"`);
        }
        counted(op);
      }
      catch (e) {
        summary.skipped++;
        summary.failed++;
        emitLog('apply', `FAILED ${tag}: ${e?.message || e}`, 'warn');
        if (fetchTimedOut(e)) {
          // a wedged FETCH jams the wasm FIFO for good: every later op
          // would fail the same way — abort and let withSession rebuild
          emitLog('apply', 'run aborted — the wedged pipe is torn down; the next run re-detects this diff', 'warn');
          throw e;
        }
      }
    }

    // Local copies kept across replayed server MOVEs (the moveServer case
    // keeps each marker file): pair them with the messages' fresh
    // destination uids and rename them in place — the bytes are already on
    // disk, so a replayed move costs no re-download. Pairing is per file:
    // exactly ONE unclaimed post row of equal byte size. Anything else
    // (no match, ambiguous size, unreadable copy, failed rename) falls
    // back to today's shape — the marker is dropped here and the arrival
    // branch below re-pulls the fresh uid. A kept-but-unremoved marker can
    // never wedge the next run either: the final sweep purges it by msgid
    // (the message is served in its destination once the MOVE landed).
    let pairedMoves = 0;
    async function pairMovedKeeps(F, post) {
      const pend = movedKeeps.filter(m => m.to === F.name);
      if (!pend.length) {
        return;
      }
      // the folder's fresh uids ONCE (post rows the pre-survey did not
      // know, minus any key this run already recored) — each pending copy
      // looks for its unique partner in here
      const fresh = [...post]
        .filter(([uid]) => !F.server.has(uid) && !recMsgid.has(`${F.name}/${uid}`))
        .map(([uid, row]) => ({uid, size: row.size != null ? Number(row.size) : null, used: false}));
      for (const m of pend) {
        const fallback = async why => {
          let line = `moved ${m.from}/${m.oldUid} → ${F.name}: ${why} — ` +
            'copy dropped, the fresh uid is re-fetched';
          // the moved copy was deleted locally while this run applied it
          // (the client's purge, or any removal the fs-event watcher fed
          // in): re-fetching the fresh uid would resurrect the mail the
          // user deleted before the run ends. The tombstone is keyed by
          // the marker's source folder under its OLD uid (older journals may
          // use the holding folder) — the arrival branch's by-uid check
          // cannot match the fresh uid, and its
          // msgid fallback only fires once the raw is in hand. When the
          // folder holds exactly ONE unclaimed fresh uid the veto can pin
          // it before any download; otherwise the msgid check remains the
          // guard.
          if (tombFor(F.name, m.oldUid) || tombFor(m.from, m.oldUid)) {
            const unclaimed = fresh.filter(c => !c.used &&
              !recMsgid.has(`${F.name}/${c.uid}`));
            if (unclaimed.length === 1) {
              tombSkip.add(`${F.name}/${unclaimed[0].uid}`);
              line = `moved ${m.from}/${m.oldUid} → ${F.name}: ${why} — ` +
                'deleted locally (tombstone); the fresh uid is not re-fetched';
            }
          }
          emitLog('apply', line, 'warn');
          if (!await store.removeMessage(m.entry)) {
            // best effort: the stale marker rides to the next run, where
            // the final sweep purges it by msgid (the message is served
            // in its destination once the MOVE landed)
            emitLog('apply',
              `moved ${m.from}/${m.oldUid}: the kept copy could not be removed — ` +
              'the next run resolves it by msgid', 'warn');
          }
        };
        let size = null;
        try {
          size = await store.fileSize(m.entry);
        }
        catch {}
        if (size == null) {
          await fallback('the copy is unreadable (no byte size)');
          continue;
        }
        const matches = fresh.filter(c => !c.used && c.size === size);
        if (matches.length !== 1) {
          await fallback(matches.length > 1
            ? `${matches.length} fresh uid(s) match its byte size`
            : 'no fresh uid matches its byte size');
          continue;
        }
        const hit = matches[0];
        hit.used = true;
        let id = null;
        try {
          // identity from the local copy FIRST — a read failure must not
          // leave a renamed file without a snapshot msgid
          id = await msgidOf(await store.readFile(m.entry));
          // the fresh uid is unremembered the moment the file adopts it
          // (the journal entry that vouches the pull is keyed by the OLD
          // source uid) — journal the DESTINATION uid before the rename: a
          // run that dies between the rename and the commit leaves an
          // orphan the next run must recognize as this engine's own copy
          // (a third party deleting the destination uid in that window
          // must never turn the kept copy into a locally-born re-upload).
          // The entry carries the copy's content identity; a journal
          // failure fails the keep (the fallback below drops the copy and
          // the fresh uid is re-fetched as a journaled-or-failed arrival)
          await journalPulls(F.name, [{uid: Number(hit.uid), msgid: id}],
            F.uidvalidity ?? null);
          await store.moveMessage(F.name, m.entry, F.name, hit.uid,
            {flags: knownFlags(post.get(hit.uid)?.flags ?? [])});
        }
        catch (e) {
          await fallback(`the keep failed (${e?.message || e})`);
          continue;
        }
        // the arrival branch below skips keys already in recMsgid
        recMsgid.set(`${F.name}/${hit.uid}`, id);
        summary.keptLocalMoves++;
        pairedMoves++;
        emitLog('apply',
          `moved copy kept: ${m.from}/${m.oldUid} → ${F.name}/${hit.uid} (no refetch)`);
      }
    }

    /**
     * The post-apply server rows for one folder. In the steady case this is
     * DERIVED, not swept: the pre-survey rows folded with this run's own
     * successful ops, plus one small delta sweep over just the fresh uid
     * region — instead of a second full UID-space sweep per folder (the
     * pre- and post-sweeps dominate large-mailbox runs). The derivation is
     * proven safe by two free SELECT counters: uidnext grows only via
     * APPEND (this run knows its own append count) and exists shrinks only
     * via EXPUNGE — either invariant tripping (another client mutated the
     * folder mid-run, or a failed op shifted the real counts) falls back to
     * the honest full sweep, exactly as before. A third-party FLAG-only
     * STORE mid-run is the one invisible case; the next run's pre-survey
     * diff heals it (the same staleness window the pre-survey itself
     * accepts for the run's duration).
     */
    async function postRows(F, st, uidnext) {
      if (Number(st?.exists || 0) === 0) {
        return new Map();   // nothing lives here — no windows at all
      }
      const nAppends = serverAppends.get(F.name) ?? 0;
      const removed = serverRemovals.get(F.name) ?? new Set();
      // F.exists (the pre-survey SELECT's EXISTS) must equal the swept row
      // count — a drift means the pre-survey itself is incomplete, so only
      // a full sweep can be trusted
      if ((F.exists ?? F.server.size) !== F.server.size ||
          Number(st.exists) !== F.exists - removed.size + nAppends ||
          uidnext !== F.uidnext + nAppends) {
        emitLog('post', `${F.name}: server moved outside this run's ops — post rows re-swept`);
        return rowsFor(F.name, uidnext);
      }
      // fold this run's STOREs onto the pre-survey rows
      const post = new Map();
      const deltas = serverFlagDeltas.get(F.name);
      for (const [uid, row] of F.server) {
        if (removed.has(uid)) {
          continue;
        }
        const folds = deltas?.get(uid);
        if (folds) {
          const set = new Set(row.flags ?? []);
          for (const d of folds) {
            for (const f of d.remove) {
              set.delete(f);
            }
            for (const f of d.add) {
              set.add(f);
            }
          }
          post.set(uid, {...row, flags: [...set]});
        }
        else {
          post.set(uid, row);
        }
      }
      // the delta sweep: just the fresh uid region (this run's own APPENDs
      // land here too — their server-assigned uids, flags and sizes come
      // back exactly the way a full sweep used to deliver them)
      if (uidnext > F.uidnext) {
        for (const [uid, row] of await rowsFor(F.name, uidnext, F.uidnext)) {
          post.set(uid, row);
        }
      }
      emitLog('post', `${F.name}: post rows derived from the survey + this run's ops` +
        (uidnext > F.uidnext ? ' (plus a delta sweep of the fresh uid region)'
          : ' (no sweep needed)'));
      return post;
    }

    // post-apply survey: the truth the snapshot must now describe; anything
    // new also gets pulled right away (e.g. a moved message's fresh uid in
    // its destination folder). readDir() again — uidnext/uidvalidity may
    // have moved because of this run's own ops (APPEND, MOVE, …), and a
    // cached "already open dir" must not show a stale status.
    // Scoped run (only): start from the pre-sync snapshot and rewrite just
    // the synced dir's entry — untouched dirs keep their old state lines.
    // Full runs start empty BUT carry every ignored folder's entry forward:
    // they were never surveyed, so a plain rebuild would drop their state
    // and a later un-ignore would lose the diff baseline (a fresh re-pull
    // instead of the normal three-way reconcile).
    const snapOut = {version: 2, lastSyncAt: null, folders: only ? structuredClone(survey.snap.folders ?? {}) : {}};
    if (only == null) {
      for (const [name, entry] of Object.entries(survey.snap.folders ?? {})) {
        if (isIgn(name)) {
          snapOut.folders[name] = structuredClone(entry ?? {});
        }
      }
    }
    // post-apply server rows per folder — what the tombstone prune checks
    // against at commit time ("is the deleted message still on the server?")
    const postServers = new Map();
    // folders whose snapshot entry THIS run (re)wrote — the only folders
    // whose pending-pull journal entries can be spent at commit (a scoped
    // run's restricted extras and every never-surveyed folder keep theirs)
    const committedFolders = new Set();
    // In a scoped run the destination folder of a NATIVE move (done by
    // another client — e.g. INBOX → Trash) is never surveyed, so no mining
    // matches it and the only folder's phase-(A) diff cannot be relocated.
    // Dropping that uid from the snapshot here would make the next FULL run
    // see "no possible server-side moves", skip mining, and pull the moved
    // copy as brand-new mail — the reported "moved mail returns as new"
    // bug. Such records are therefore CARRIED until a full run can trace
    // them by msgid; see the carry-forward block further below.
    // settledMoves: uids this run itself moved away ON THE SERVER
    // (moveServer) — their source record is settled, dropping it is safe.
    const settledMoves = new Set();
    if (only != null) {
      for (const op of plan.ops) {
        if (op.__counted && op.kind === 'moveServer' && op.folder === only) {
          settledMoves.add(Number(op.uid));
        }
      }
    }
    for (const F of survey.folders.values()) {
      if (deadFolders.has(F.name)) {
        // deleted on the server by this run: a SELECT would fail and the
        // old entry must not re-enter the snapshot
        emitLog('post', `${F.name}: deleted on the server this run — snapshot entry dropped`);
        continue;
      }
      const restricted = only != null && F.name !== only;
      selected = null;
      const st = await select(F.name);
      const uidvalidity = Number(st?.uidvalidity || 0);
      // Same rule as the survey: an epoch-less SELECT never completed, and
      // writing a 0 epoch here would corrupt the snapshot/store for the
      // next run. Abort before anything is persisted.
      if (!uidvalidity) {
        throw new Error(`${F.name}: post-apply SELECT returned no UIDVALIDITY — run aborted`);
      }
      // The epoch must not move under the run: postRows folds the SURVEY
      // epoch's rows (F.server) with this run's ops, and the pairing, the
      // tombstone view and the journal entries all speak the survey epoch
      // too. A changed UIDVALIDITY (mailbox rebuilt mid-run) means the uids
      // being committed name DIFFERENT messages — deriving or saving any row
      // would corrupt the snapshot for the next run. Abort: nothing below
      // has persisted anything yet, and the next run's survey sees the new
      // epoch and resyncs honestly.
      if (F.uidvalidity && uidvalidity !== F.uidvalidity) {
        throw new Error(
          `${F.name}: post-apply UIDVALIDITY changed mid-run (${F.uidvalidity} → ${uidvalidity}) — run aborted`);
      }
      const uidnext = Number(st?.uidnext || 0);
      // post-apply rows: derived from the survey + this run's ops when the
      // SELECT counters prove nobody else touched the folder (the common
      // case — no second full sweep), a full re-sweep otherwise
      const post = await postRows(F, st, uidnext);
      postServers.set(F.name, post);
      if (!restricted) {
        await store.writeUidValidity(F.name, uidvalidity);
      }
      // deletions that landed while this run was applying: the pairing and
      // the arrival re-fetches below must consult a FRESH tombstone view.
      // The pull chunks re-read per chunk, but this pass never did — a
      // pending-move copy purged mid-run fell back to a re-fetch that
      // resurrected exactly the mail the user deleted, "before the sync
      // is over".
      await loadTombstones();
      // pair the run's replayed moves BEFORE the arrival branch: paired
      // uids land in recMsgid, so only UNPAIRED new uids are re-fetched
      await pairMovedKeeps(F, post);
      const messages = restricted ? null : {};
      for (const [uid, row] of post) {
        const key = `${F.name}/${uid}`;
        if (!F.server.has(uid) && !recMsgid.has(key)) {
          try {
            // a by-uid tombstone hit (or a pairing veto pinned above)
            // skips the re-fetch outright — no raw download for mail the
            // user deleted mid-run. A skip must NOT skip the snapshot row
            // below: the server still serves the message, so the next run
            // has to see "in K, gone locally, still on the server" and
            // plan the gated deleteServer (the classifier's tombstone
            // branch) — a skipped row left out of K would re-plan the
            // pull on every run and resurrect the deleted mail.
            if (tombSkip.has(key) ||
                tombFor(F.name, uid, null, {byUid: !F.resync})) {
              summary.skipped++;
              emitLog('apply',
                `skipped ${key} (arrived): deleted locally (tombstone) — left on the server`);
            }
            else {
              await select(F.name);
              const raw = (await guardedFetch(mail.readMail(uid),
                `post-pull ${F.name}/${uid}`)).raw;
              const mid = await msgidOf(raw);
              // an arrival is checked against the tombstones like any pull —
              // a resync'd folder has untrustworthy uids, so identity by
              // msgid only there
              if (tombFor(F.name, uid, mid, {byUid: !F.resync})) {
                summary.skipped++;
                emitLog('apply',
                  `skipped ${key} (arrived): deleted locally (tombstone) — left on the server`);
                recMsgid.set(key, mid);   // the skipped row keeps its identity for the commit
              }
              else {
                recMsgid.set(key, mid);
                // arrivals route like the run's own pulls: the finder picks the
                // destination while the bytes are in hand (the snapshot keeps
                // describing the SERVER row — INBOX/uid — either way)
                const dest = (await routeLanding(raw, F.name, uid, mid)) ?? F.name;
                if (tombFor(F.name, uid, mid, {byUid: !F.resync})) {
                  summary.skipped++;
                  emitLog('apply',
                    `skipped ${key} (arrived): deleted locally (tombstone) — left on the server`);
                }
                else {
                  // journal the arrival before its file lands — a run that dies
                  // right after leaves an orphan the journal must vouch (the
                  // entry carries the identity the orphan match verifies;
                  // a journal failure throws into the catch below, the file
                  // never lands and the commit guard holds the snapshot back)
                  await journalPulls(F.name, [{uid: Number(uid), msgid: mid}],
                    F.uidvalidity ?? null);
                  const written = await store.writeMessage(dest, uid, knownFlags(row.flags), raw,
                    dest === F.name ? {} : {fmd5: md5hex(F.name)});
                  await loadTombstones();
                  if (tombFor(F.name, uid, mid, {byUid: !F.resync})) {
                    if (written?.path) {
                      // a failed landing-undo is an exceptional failure — the
                      // catch below counts it and the commit guard holds the
                      // snapshot back
                      await store.removeMessage({fileName: written.fileName, path: written.path});
                    }
                    summary.skipped++;
                    emitLog('apply',
                      `skipped ${key} (arrived): deleted locally (tombstone) — landing undone`);
                  }
                  else {
                    if (F.name.toUpperCase() === 'INBOX') {
                      landedInbox.add(uid);
                    }
                    folderOf(F.name).added++;
                    emitLog('apply', `pulled ${F.name}/${uid} (arrived during the run)`);
                  }
                }
              }
            }
          }
          catch (e) {
            // EXCEPTIONAL failure, not a tombstone skip: the message never
            // reached disk (failed FETCH or write). Committing its row would
            // make the next run classify it as a local deletion and expunge
            // server mail that was never downloaded — count it as failed so
            // the commit guard below keeps the old snapshot (failedOp's
            // convention: the op is both skipped and failed)
            summary.skipped++;
            summary.failed++;
            emitLog('apply', `FAILED ${key} post-pull: ${e?.message || e}`, 'warn');
            if (fetchTimedOut(e)) {
              throw e;   // wedged FETCH — abort before the snapshot commit
            }
          }
        }
        if (restricted) {
          // scoped extra folder: pulled arrivals land locally, but its
          // snapshot entry keeps the old state — a later full run or its
          // own sync reconciles it (never destructively)
          continue;
        }
        // the identity the snapshot carries: this run's knowledge first,
        // then the old snapshot, then a size-adoption's local read — and a
        // last-resort read of the canonical local file, so a `msgid: null`
        // can never blind the next run's identity matchers (pending-move
        // files would stay "left unmatched" forever)
        let msgid = recMsgid.get(key) ?? adoptedMsgids?.get(key) ??
          F.last?.messages?.[uid]?.msgid ?? null;
        if (!msgid) {
          const lentry = F.local?.entries.get(uid) ?? null;
          if (lentry) {
            try {
              msgid = await msgidOf(await store.readFile(lentry));
            }
            catch {}
          }
        }
        messages[uid] = {
          msgid,
          // full flags: standard letters PLUS server keywords ($Filtered, …)
          // — unencodable in filenames, so the snapshot carries them; the
          // classifier only ever diffs the standard-letter subset
          flags: readableFlags(row.flags),
          // the message size: the next run's incremental survey derives its
          // rows from entries like this one, and the lost-move verifier
          // compares bytes without a raw fetch. Absent on older snapshots —
          // every consumer tolerates a missing field.
          ...(row.size != null ? {size: Number(row.size)} : {})
        };
      }
      if (restricted) {
        emitLog('post', `${F.name}: arrivals pulled, snapshot kept (outside the scoped dir)`);
        continue;
      }
      // scoped run, the `only` dir itself: snapshot records of uids that
      // left this folder on the server WITHOUT a traceable destination stay
      // in place (carried) — see the settledMoves comment above. A later
      // FULL run mines the fresh destination uids, matches the msgid, and
      // either relocates/pulls the copy with its flags intact — instead of
      // pulling it as unread "new" mail. Genuinely gone mail is cleaned
      // naturally: a full run's rewrite drops unmatched records.
      let carried = 0;
      if (only != null && F.name === only && !F.resync) {
        const lastMsgs = F.last?.messages ?? {};
        for (const [uidTxt, rec] of Object.entries(lastMsgs)) {
          const uid = Number(uidTxt);
          if (uid >= uidnext || Object.prototype.hasOwnProperty.call(messages, uid) || settledMoves.has(uid)) {
            continue;
          }
          messages[uid] = {msgid: rec?.msgid ?? null, flags: rec?.flags ?? [],
            ...(rec?.size != null ? {size: rec.size} : {})};
          carried++;
        }
        if (carried) {
          emitLog('post', `${F.name}: ${carried} message(s) left the folder on the server while other tools ran — records kept until a full run can trace the move`);
        }
      }
      const entry = {uidvalidity, uidnext, messages};
      // the PRE-survey modseq (RFC 7162 CONDSTORE): the next run's survey
      // skips this folder without any message fetch when the server still
      // reports this value — nothing has touched it since this SELECT.
      // Persisting the pre-survey value (not the post-apply one) keeps the
      // skip honest: this run's own server writes move the server past it,
      // so the next run re-sweeps the folder once, and a third-party change
      // landing mid-run can never hide forever.
      if (F.highestModSeq) {
        entry.highestModSeq = String(F.highestModSeq);
      }
      if (carried) {
        // carried records make the entry larger than server truth — with
        // one, the survey's CONDSTORE skip must never fire (it would keep
        // re-deriving the carried uid as a live server row forever)
        entry.carried = carried;
      }
      committedFolders.add(F.name);
      snapOut.folders[F.name] = entry;
      emitLog('post', `${F.name}: ${Object.keys(messages).length} message(s), uidvalidity=${uidvalidity}, uidnext=${uidnext}`);
    }
    // the run's pull-time routing, as one line (arrivals included; a run
    // with no `route` finding or nothing landed stays silent)
    if (routeStats.moved || routeStats.kept || routeStats.unmatched || routeStats.failed) {
      emitLog('filter',
        `filter routing: ${routeStats.moved + routeStats.kept + routeStats.unmatched} message(s) evaluated — ` +
        `${routeStats.moved} moved, ${routeStats.kept} kept, ${routeStats.unmatched} unmatched` +
        (routeStats.failed
          ? `, ${routeStats.failed} UNROUTED (landed in INBOX — the post-sync pass retries them)`
          : ''));
    }
    // and the replayed moves whose local copies survived (pairing summary)
    if (pairedMoves) {
      emitLog('sync', `moved copies kept local: ${pairedMoves} (no refetch)`);
    }
    snapOut.lastSyncAt = new Date().toISOString();
    summary.finishedAt = snapOut.lastSyncAt;
    if (summary.failed > 0) {
      // SAFETY: a partially applied run must not rewrite the snapshot as if
      // everything succeeded — uids the engine failed to pull would be
      // classified as *local deletions* next run and pushed to the server.
      // Keeping the old snapshot makes the next run replay the same diffs.
      summary.finishedAt = null;
      emitLog('sync', `SNAPSHOT NOT COMMITTED: ${summary.failed} op(s) failed; the next run will re-detect these diffs`, 'warn');
      return summary;
    }
    await store.saveState(snapOut);
    emitLog('sync', `committed state: ${Object.values(snapOut.folders).reduce((n, f) => n + Object.keys(f.messages).length, 0)} message(s) total`);
    // The resync-in-progress markers are spent ONLY by a committed snapshot:
    // a folder this run resynced (marker from an earlier interrupted run, or
    // stamped by this run's own resync op) keeps resync semantics until this
    // point. A failed clear only costs one extra re-resync — fails safe.
    let markersCleared = 0;
    for (const name of committedFolders) {
      if (survey.folders.get(name)?.resyncMarker || resyncMarked.has(name)) {
        try {
          // the folder's OWN delimiter (the store's current one belongs to
          // the last surveyed folder — dirNameFor must map this folder)
          await store.clearResyncMarker(name, survey.folders.get(name)?.delimiter);
          markersCleared++;
        }
        catch (e) {
          emitLog('sync', `resync marker clear FAILED for ${name} (${e?.message || e}) — the next run re-resyncs it`, 'warn');
        }
      }
    }
    if (markersCleared) {
      emitLog('sync', `resync marker(s) cleared: ${markersCleared}`);
    }
    // pending-pull journal prune, ONLY on a committed run: an entry is spent
    // when its folder's snapshot entry was (re)written this run AND the
    // committed snapshot now tracks its uid (the pull landed in K). A folder
    // this run never rewrote (a scoped run's restricted extras, a
    // never-surveyed dir) keeps every entry — its files are still
    // uncommitted orphans — and so does a uid that left the server MID-run
    // (a third-party expunge between this run's pull and its commit): its
    // file is on disk with no snapshot record, and dropping the entry would
    // let the next run upload the deleted mail back.
    let journalCleared = 0;
    try {
      journalCleared = await store.clearPendingPulls(entry => committedFolders.has(entry.folder) &&
        Object.prototype.hasOwnProperty.call(snapOut.folders[entry.folder]?.messages ?? {}, String(entry.uid)));
    }
    catch (e) {
      emitLog('sync', `pending-pull journal prune FAILED: ${e?.message || e}`, 'warn');
    }
    if (journalCleared) {
      emitLog('sync', `pending-pull journal: ${journalCleared} committed pull(s) cleared`);
    }
    // pending-append journal prune, ONLY on a committed run: an entry is
    // spent when its folder's snapshot entry was (re)written this run on
    // the SAME epoch AND the committed snapshot now tracks its msgid — the
    // appended copy was pulled and recorded (the pull's msgidOf derives the
    // identical sha256 for headerless mail). A folder this run never
    // rewrote keeps every entry — the appended copy is still an
    // uncommitted orphan the next run must reconcile — and so does an
    // identity the snapshot lost mid-run (a third-party expunge between
    // this run's upload and its commit): the intent survives so the next
    // run either proves the landed copy or replays the upload.
    let appendsCleared = 0;
    try {
      appendsCleared = await store.clearPendingAppends(entry =>
        committedFolders.has(entry.folder) &&
        entry.uidvalidity != null &&
        Number(entry.uidvalidity) ===
          Number(snapOut.folders[entry.folder]?.uidvalidity) &&
        Object.values(snapOut.folders[entry.folder]?.messages ?? {})
          .some(m => m?.msgid === entry.msgid));
    }
    catch (e) {
      emitLog('sync', `pending-append journal prune FAILED: ${e?.message || e}`, 'warn');
    }
    if (appendsCleared) {
      emitLog('sync', `pending-append journal: ${appendsCleared} committed append(s) cleared`);
    }
    // tombstone prune, ONLY on a committed run: an entry is spent when its
    // message is no longer on the server (pushed as a confirmed server
    // delete, or gone on its own) or when the snapshot has handed its uid to
    // a DIFFERENT identity (a resync can reuse a uid — a stale entry must go
    // rather than block the new message). Everything still on the server
    // under the same identity (purge gate declined, a mid-run skip, no
    // msgid to compare) stays, and so does every folder a scoped run never
    // surveyed: dropping any of those would let the next run re-pull the
    // deleted mail — the bug this list exists to prevent.
    let tombCleared = 0;
    try {
      // A tombstone follows the message identity, not just its original
      // folder/uid. A server MOVE can remove that uid while the same message
      // remains live under a fresh uid elsewhere; clearing in that case
      // re-opens the resurrection window on the next conflict or resync.
      const postMsgids = new Set();
      const postIdentity = (name, uid) => {
        const snapshotId = snapOut.folders[name]?.messages?.[uid]?.msgid ?? null;
        if (committedFolders.has(name) && snapshotId) {
          return snapshotId;
        }
        return postServers.get(name)?.get(uid)?.msgid ?? snapshotId;
      };
      for (const [name, post] of postServers) {
        for (const uid of post.keys()) {
          const msgid = postIdentity(name, uid);
          if (msgid) {
            postMsgids.add(msgid);
          }
        }
      }
      // A scoped run, or a full run with ignored folders, may not have
      // surveyed every possible destination. In that mode an absent uid is
      // not proof the message vanished; only a confirmed server removal or
      // a proven stale UIDVALIDITY can spend the tombstone.
      const completeSurvey = only == null && ignoreList.length === 0;
      tombCleared = await store.clearTombstones(entry => {
        const uid = Number(entry.uid);
        if (entry.msgid && postMsgids.has(entry.msgid)) {
          return false;
        }
        if (serverRemovals.get(entry.folder)?.has(uid) &&
            (!entry.msgid || completeSurvey)) {
          return true;
        }
        const post = postServers.get(entry.folder);
        if (!post) {
          return completeSurvey;
        }
        const currentEpoch = snapOut.folders[entry.folder]?.uidvalidity ?? null;
        if (entry.uidvalidity != null && currentEpoch != null &&
            entry.uidvalidity !== currentEpoch) {
          return true;   // the old UID space cannot own the current row
        }
        if (!post.has(uid)) {
          return completeSurvey;
        }
        const currentId = postIdentity(entry.folder, uid);
        return !!(entry.msgid && currentId && entry.msgid !== currentId);
      });
    }
    catch (e) {
      emitLog('sync', `tombstone prune FAILED: ${e?.message || e}`, 'warn');
    }
    if (tombCleared) {
      emitLog('sync', `tombstones: ${tombCleared} resolved local deletion(s) cleared`);
    }
    return summary;
  }

  /**
   * One full cycle. With {dry: true} only survey+plan run (read-only) and
   * the plan object is returned so a caller may display or apply it later;
   * otherwise plan.executed. Returns {dry, plan, summary}.
   */
  async function run({dry = false} = {}) {
    const {plan: planned, summary, survey} = await plan();
    const delimiter = delimiterOf(survey);
    summary.delimiter = delimiter;
    for (const entry of describePlan(planned)) {
      emitLog(entry.type, entry.content, entry.cls);
    }
    // volume heads-up: what a first sync (or a long-absent account) pulls
    // from the server — no more silent runs on full re-pull folders
    const pulls = planned.ops.filter(op => op.kind === 'pull');
    if (pulls.length) {
      const perFolder = new Map();    // folder → {count, bytes}
      for (const op of pulls) {
        const row = survey.folders.get(op.folder)?.server.get(op.uid);
        const stat = perFolder.get(op.folder) ?? (perFolder.set(op.folder, {count: 0, bytes: 0, known: 0}).get(op.folder));
        stat.count++;
        if (row?.size != null) {
          stat.bytes += row.size;
          stat.known++;
        }
      }
      for (const [folder, stat] of perFolder) {
        if (stat.count > 50 || stat.bytes > HEAVY_BYTES / 2) {
          emitLog('plan', `${folder}: ${stat.count} message(s), ~${humanBytes(stat.bytes)} will be fetched from the server` +
            (survey.folders.get(folder)?.localMissing ? ' (full re-pull — no local copy yet)' : ''));
        }
      }
      let count = 0;
      let bytes = 0;
      let fullyKnown = true;
      for (const stat of perFolder.values()) {
        count += stat.count;
        bytes += stat.bytes;
        fullyKnown = fullyKnown && stat.known === stat.count;
      }
      if (count > HEAVY_MESSAGES || (fullyKnown && bytes > HEAVY_BYTES)) {
        emitLog('plan', `heavy sync: ${count} message(s), ~${humanBytes(bytes)} total across ` +
          `${perFolder.size} folder(s) — this may take a while`, 'warn');
      }
    }
    if (dry) {
      return {dry: true, plan: planned, summary};
    }
    // pullQuantum controls fairness only. Every planned message is fetched
    // during this run; there is no per-folder initial-pull limit.
    // Purge gate: a uid in the snapshot that is gone locally with no
    // foreign-FMD5 file anywhere in the handle means the file was taken
    // outside the granted directory (or removed by another tool). Nothing
    // on disk vouches for it any more, so the server delete is destructive
    // and ambiguous — the user must confirm it before apply() runs.
    const purges = planned.ops.filter(op => op.kind === 'deleteServer');
    const approvedPurges = purges.filter(op => op.approved === true);
    const gatedPurges = purges.filter(op => op.approved !== true);
    if (approvedPurges.length) {
      emitLog('sync',
        `${approvedPurges.length} local deletion(s) already approved by the client — server purge proceeds`);
    }
    if (gatedPurges.length) {
      if (typeof confirmPurge === 'function') {
        let ok = false;
        try {
          ok = (await confirmPurge({ops: gatedPurges, describe: describeOp, count: gatedPurges.length})) === true;
        }
        catch (e) {
          emitLog('sync', `purge gate FAILED (${e?.message || e}) — server deletes declined`, 'warn');
        }
        if (!ok) {
          planned.ops = planned.ops.filter(op =>
            op.kind !== 'deleteServer' || op.approved === true);
          summary.serverDeletes = planned.ops.filter(op => op.kind === 'deleteServer').length;
          planned.__declinedPurges = (planned.__declinedPurges ?? 0) + gatedPurges.length;
          emitLog('sync', `server purge declined for ${gatedPurges.length} message(s) — kept on the server`);
        }
        else {
          emitLog('sync', `server purge confirmed for ${gatedPurges.length} message(s)`);
        }
      }
      else {
        // Fail closed: a destructive server delete with nobody to ask is
        // dropped exactly like a declined prompt. A run without a purge
        // gate must never mass-delete unattended.
        planned.ops = planned.ops.filter(op =>
          op.kind !== 'deleteServer' || op.approved === true);
        summary.serverDeletes = planned.ops.filter(op => op.kind === 'deleteServer').length;
        planned.__declinedPurges = (planned.__declinedPurges ?? 0) + gatedPurges.length;
        emitLog('sync', `no purge gate available — ${gatedPurges.length} server delete(s) declined`, 'warn');
      }
    }
    // Dir-drop gate: a local Maildir whose server folder is gone is only
    // ever planned when every file in it is confirmed server-side mail —
    // still a destructive op, so the user confirms it before apply() runs.
    const drops = planned.ops.filter(op => op.kind === 'dropLocal');
    if (drops.length && typeof confirmDropDirectory === 'function') {
      let ok = false;
      try {
        ok = (await confirmDropDirectory({ops: drops, describe: describeOp, count: drops.length})) === true;
      }
      catch (e) {
        emitLog('sync', `dir-drop gate FAILED (${e?.message || e}) — local dirs kept`, 'warn');
      }
      if (!ok) {
        planned.ops = planned.ops.filter(op => op.kind !== 'dropLocal');
        summary.droppedDirs = 0;
        planned.__declinedDrops = (planned.__declinedDrops ?? 0) + drops.length;
        emitLog('sync', `local dir drop declined for ${drops.length} dir(s) — kept on disk`);
      }
      else {
        emitLog('sync', `local dir drop confirmed for ${drops.length} dir(s)`);
      }
    }
    planned.__survey = survey;
    planned.__summary = summary;
    const applied = await apply(planned);
    applied.delimiter = delimiter;
    return {dry: false, plan: planned, summary: applied};
  }

  return {
    plan,
    run,
    describePlan,
    /** the INBOX uids written to disk this run (pull commits + post-apply
     *  arrivals) — handed to the caller's post-sync filter pass so the
     *  RECEIVED messages match their filters even when the run failed; a
     *  copy, the caller may mutate freely */
    landedInboxUids: () => new Set(landedInbox),
    /** the subset that is already done: uids whose ROUTING was decided
     *  while the message was written (a move into the filter's destination
     *  dir, a stop anchor, a self-target or a no-match). The post-sync
     *  pass skips them — it only sees the UNROUTED leftovers. A copy. */
    routedInboxUids: () => new Set(routedInbox),
    /** route counters for the run: {moved, kept, unmatched, failed} */
    routeStats: () => ({...routeStats}),
    /** the run's filter-routing audit entries (a copy) — the engine host
     *  broadcasts them when the run settles; see data/sync/audit.mjs */
    auditEntries: () => auditLog.map(e => ({...e})),
    /**
     * Live tombstone feed (the offscreen fs-event watcher): a message
     * deleted locally WHILE this run applies must block its own planned and
     * arriving pulls immediately. The client's purge already wrote the
     * durable entry — this is the in-memory fast path (the next per-chunk
     * loadTombstones() would pick the file up too, but only at a boundary).
     * @param {object[]} entries {folder, uid, msgid?, at?}
     */
    noteTombstones(entries) {
      let n = 0;
      for (const e of entries ?? []) {
        const folder = typeof e?.folder === 'string' && e.folder ? e.folder : null;
        const uid = Number(e?.uid);
        if (!folder || !Number.isInteger(uid) || uid <= 0) {
          continue;
        }
        const key = tombKey(folder, uid);
        if (!tombByUid.has(key) && !tombLive.has(key)) {
          n++;
        }
        const merged = tombMerge({
          folder,
          uid,
          msgid: e.msgid || null,
          at: e.at || new Date().toISOString(),
          ...(e.uidvalidity != null ? {uidvalidity: e.uidvalidity} : {}),
          ...(typeof e.approved === 'boolean' ? {approved: e.approved} : {}),
          ...(e.foreign === true ? {foreign: true} : {})
        });
        tombLive.set(key, merged);
      }
      return n;
    }
  };
}

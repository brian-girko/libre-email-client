// offscreen.mjs — the sync engine, run inside the SHARED offscreen host
// document (/offscreen/index.html, routed by manager.mjs; this module is
// the 'sync-*' loader there). No UI:
// the whole interface is chrome.runtime messages.
//
//   sync-job       {kind:'sync'|'dry'|'sync-dir'|'dry-dir'|'discard'|
//                   'sync-dirs'|'dry-dirs', account, dir?, dirs?, filters?}
//                   → sync-dirs/dry-dirs run one scoped pass per listed dir
//                   {ok, queued} —
//                   the job ENQUEUES and runs after the previous one;
//                   never a 'busy' rejection. Before enqueuing, same-
//                   account jobs FOLD: a folder-based request merges its
//                   folders into the earlier pending job of the same
//                   family (sync/dry kept apart) and is dropped outright
//                   when a queued or running full run of that family
//                   covers the account; a full request folds the queued
//                   folder-based jobs of its account away (every decision
//                   narrated on the queue log). 'sync-dirs'/'dry-dirs'
//                   runs one scoped
//                   sync per dir in its dirs array (one session, per-dir
//                   failures logged and skipped; lastSyncAt stamps only
//                   when every dir finished clean). A full 'sync' job may
//                   carry the options-page filter list: INBOX pulls are
//                   ROUTED while they land — the first matching filter
//                   decides the destination Maildir each message is
//                   written into (routeMessage, passed to the engine as
//                   the `route` finder) — and the post-sync pass
//                   (runPostSyncFilters) stays as the fallback only for
//                   messages the finder could not place — CLEAN OR
//                   FAILED RUN ALIKE (a failed run filters the messages
//                   it received anyway and reports the destination dirs
//                   dirty) — interface jobs never carry filters, their
//                   behavior is unchanged
//   sync-job-drop  {rid} → {ok, dropped} — removes ONE pending job from
//                   the queue (the running one refuses; use sync-stop);
//                   a dropped dir job's marks come back via
//                   'sync-pending-dirs'
//   sync-stop                       → the kill path: drops the queued jobs
//                   (their dir marks come back via 'sync-pending-dirs'
//                   too), says goodbye to the sync-views (a final log
//                   broadcast they all receive) and lets the worker close
//                   this document. The engine then REFUSES every further
//                   job ({started:false, reason:'stopping'} — no
//                   acceptance broadcast, dirty marks survive) until the
//                   document dies: a job accepted inside the Stop window
//                   would be killed unreported while its acceptance had
//                   already cleared the caller's dirty marks. Queue-merge
//                   parity: scoped (folder-based) work and an incoming
//                   full run QUEUE BEHIND an in-flight full run of the
//                   same account+family instead of being dropped — the
//                   in-flight run's survey predates the request, and only
//                   a fresh survey can cover what was edited since.
//   sync-confirm   {requestId, ok, reason} → answers a pending purge/drop
//                  gate (reason:'rejected' = explicit Keep/Cancel; answers
//                  arrive over the 'sync-confirm' port, sendMessage kept as
//                  a legacy fallback)
//   sync-ui-init                    → {ok, logs, running, label, …}
//
// Narration lives in a module-level local var (`logs`, ring buffer). It is
// streamed out with chrome.runtime.sendMessage: every open <sync-view>
// (any number of them at once) receives each batch and appends; a newly
// opened panel pulls the whole array with sync-ui-init. No ports, no
// storage: the log var dies with this document — by design.
//
// Confirm gates (askPurge / askDropDirectory) are answered by whatever page
// has a panel open; the answers travel over long-lived 'sync-confirm' ports
// (chrome.runtime.connect, opened by the panel, see client/sync-panel.mjs) —
// a port death is an interface closing, and if the LAST port goes the pending
// gate declines instantly; with no responder at all the gate waits out a
// generous timeout and auto-declines.
//
// Lifecycle: this document only exists while jobs are going — and it is the
// SHARED offscreen host now (/offscreen, manager.mjs): the manager imports
// this module on its first routed 'sync-*' message and hands the routed
// traffic + the 'sync-confirm' gate ports over; when the job list runs empty
// the module says so (sync-close + the manager's idle hook) and the manager
// closes the document itself once no other module has work either.
//
// Every accepted job is broadcast back as 'sync-request-accepted'
// {rid, kind, account:{id, slug}, dir?, dirs?}: the worker's dirty store
// clears its marks AT ACCEPTANCE — a job the engine never received or
// rejected keeps them, and the account object carries only the id/slug,
// never the job's password.
//
// Every job that actually ran also settles exactly once as
// 'sync-job-settled' {rid, kind, account:{id, slug}, dir, dirs, outcome,
// reason} — the terminal report the enqueue ack cannot carry (the ack
// answers at ENQUEUE, long before the run). outcome is 'ok' | 'failed' |
// 'partial' (a scoped run with some failed member dirs). The scheduler
// counts full-run strikes from it: a failed FULL run strikes the
// account and a clean one wipes them, whoever submitted the run;
// dry/scoped/discard outcomes never touch that bookkeeping. Jobs the
// engine never enqueued (a Stop-window refusal, a bad request) and
// merged-away rids settle nothing — the same rids the acceptance
// broadcast already answers for.
//
// Every settled non-dry job ends with a 'sync-refresh' broadcast
// {accountId, slug}: the writes happened here, so the open mail clients
// refresh their folder tree and open folder on receipt. The same settled
// run reports the store's leftover state as 'sync-pending-dirs': every
// dir left holding interlopers (unclaimed keepFmd5 moves, filter-pass
// dest dirs) — the worker's dirty store marks them and its scheduler
// re-arms the resync alarm from that report. The same message also hands
// back the dirs a run FAILED to sync (gate failure, session death,
// failed member dir) or that a dropped queued job would have synced, so
// their acceptance clears are undone and the dirty cadence retries them.
//
// No session can wedge forever on a network issue: the bridge round-trip
// at session boot rides a 30 s cap, the facade behind the engine caps
// EVERY call (connect included; 2 min, SYNC_CMD_TIMEOUT_MS) and tears
// down under a 10 s close cap — so a dead network or a wedged stream
// ABORTS the job ('no-bridge' or a settled FAILED session) instead of
// hanging the drain loop forever; the log stream stays live, the queue
// keeps draining and the document can go idle again.

'use strict';

import {createClient} from './client.mjs';
import {prepare} from '/core/fs.mjs';
import {MaildirStore, isIgnoredFolder, md5hex, normalizeFolderPath} from '../maildir.mjs';
import {tombstonesFromFsEvent} from '../watcher.mjs';
import {createSync} from './sync.mjs';
import {runAllFilters} from '../filters/run.mjs';
import {routeMessage} from '../filters/route.mjs';
import {findInboxDir, runInboxSweep} from '../filters/sweep.mjs';

/** the job-carried ignore list, normalized (the engine has no chrome.storage:
 *  the worker and the scheduler attach the stored sync.ignore.<id> list) */
const ignoresOf = job =>
  (Array.isArray(job?.ignores) ? job.ignores : [])
    .filter(n => typeof n === 'string' && n);

// Everything that needs restricted chrome.* APIs lives elsewhere:
//   - account configs arrive IN the job (the client page resolves them;
//     the offscreen has no chrome.storage)
//   - the ws->tls endpoint is handed over by the service worker: in the
//     built-in mode it boots the bridge there (core/bridge.mjs,
//     connectNative, refcounted per run); in external mode ('ws.mode' =
//     'external', options page) the stored remote server url comes back
//     as-is — no native client involved. Both arrive as a ws(s):// url
//   - sync.lastSyncAt stamping happens in the worker on 'sync-synced'

// ---------------------------------------------------------------- log var

const LOG_CAP = 1000;
const logs = [];              // {i, ts, type, content, cls} — i = monotonic index
let logSeq = 0;

// every incarnation of this document restarts logSeq at 0, so every entry
// carries a generation stamp too: viewers key their pauses on (gen, seq)
const BOOT_GEN = Date.now();

// ---------------------------------------------------------------- streaming

const PROTO = 1; // protocol stamp so stale listeners of older builds are dropped

let flushQueued = false;
const pending = [];           // not-yet-broadcast entries

let lastBroadcastError = 0;

/**
 * fire-and-forget: delivery must never depend on a responder existing;
 * failures are rate-limited so a broken channel stays visible without
 * spamming the console
 */
function emit(msg) {
  const fail = e => {
    const now = Date.now();
    if (now - lastBroadcastError >= 30000) {
      lastBroadcastError = now;
      console.error('[sync] broadcast failed (' + (msg?.type || '?') + '):',
        e?.message || e);
    }
  };
  try {
    chrome.runtime.sendMessage(msg).catch(fail);
  }
  catch (e) {
    fail(e);
  }
}

function engineLog(type, content, cls = '') {
  // sync.mjs's emitLog calls back as log({type, content, cls}) — accept the
  // single-object form too
  if (type && typeof type === 'object' && !Array.isArray(type)) {
    const entry = type;
    type = entry.type;
    content = entry.content;
    cls = entry.cls || '';
  }
  const entry = {
    i: logSeq++,
    ts: Date.now(),
    type: String(type || 'system'),
    content,
    cls
  };
  logs.push(entry);
  if (logs.length > LOG_CAP) {
    logs.splice(0, logs.length - LOG_CAP);
  }
  pending.push(entry);
  if (!flushQueued) {
    // microtask, not setTimeout: DOM timers are clamped hard in the
    // permanently-hidden offscreen renderer (≥1s, ~1/min after 5 min),
    // which stalls the log stream exactly during long pull runs
    flushQueued = true;
    queueMicrotask(() => {
      flushQueued = false;
      flush();
    });
  }
}

/** broadcast every structured log entry accumulated so far to open views; */
function flush() {
  if (!pending.length) {
    return;
  }
  const lines = pending.splice(0, pending.length)
    .map(({i: seq, ts, type, content, cls}) =>
      ({seq, ts, type, content, cls, gen: BOOT_GEN}));
  emit({type: 'sync-log', proto: PROTO, gen: BOOT_GEN, lines});
}

function broadcast(msg) {
  emit(msg);
}

// ---------------------------------------------------------------- gates

const CONFIRM_TIMEOUT = 90 * 1000;

// ------------------------------------------------- default decisions
// Sync must work with and without a UI. Every destructive/shape question
// goes to an open sync panel first; when there is no interface at all
// (or the user never answers) these defaults stand in — so the engine
// never hangs on a question nobody can answer.
const DECISIONS = {
  /** concurrent message fetches within one scheduling quantum */
  pullBatch: 8,
  /** messages taken from one folder before the next folder gets a turn */
  pullQuantum: 10,
  /** raw-message batches used only for cross-folder move detection */
  miningBatch: 50,
  /** a panel dead across an engine restart gets this long to reconnect
      before the headless default answers on the user's behalf */
  gateGraceMs: 2000,
  /** no UI: deleteServer ops (server purges) */
  noUiPurgeServer: false,
  /** no UI: dropLocal ops (whole local dirs of gone server folders) */
  noUiDropLocalDir: false
};

let pendingConfirm = null;    // {requestId, resolve({ok, value})}
const gatePorts = new Set();  // live 'sync-confirm' ports (one per open panel)
let gateSeq = 0;

/**
 * A gate answered by the page with a panel open; the panel's answer arrives
 * over its port, and when the LAST port dies (every interface closed) any
 * pending gate declines instantly. Every gate broadcast goes out EVEN when
 * nobody is connected: a panel can survive an engine restart (its port died
 * with the old document) — if no port (re)connects within
 * DECISIONS.gateGraceMs, the effective default answers on the user's behalf:
 * the job-carried stored preference ('Purge from server' / 'Drop local dir'
 * set to yes/no in the preferences dialog) when there is one, the DECISIONS
 * headless default otherwise; gates whose panel went silent still time out
 * to a decline.
 */
async function askGate(kind, {ops, describe, count}) {
  const lines = ops.slice(0, 10).map(op => '   ' + describe(op)).join('\n');
  const more = ops.length > 10 ? `\n   … and ${count - 10} more` : '';
  const requestId = 'cfm-' + (++gateSeq);
  const text =
    (kind === 'purge'
      ? `Remove ${count} message${count === 1 ? '' : 's'} from the server?`
      : `Remove ${count} local dir${count === 1 ? '' : 's'}?`) +
    '\n\n' + lines + more + (more ? '' : '\n');
  // the effective headless answer: a stored yes/no preference wins over
  // the built-in default (a 'yes' follows the user's standing approval,
  // a 'no' declines like an aborted confirm)
  const pref = gatePrefs[kind === 'purge' ? 'purge' : 'drop'];
  const grantedDefault = pref !== null
    ? pref === 'yes'
    : DECISIONS[kind === 'purge' ? 'noUiPurgeServer' : 'noUiDropLocalDir'];
  const defaultSource = pref !== null
    ? `stored ${kind === 'purge' ? 'purge from server' : 'drop local dir'} preference (${pref})`
    : 'default decision';
  engineLog('system',
    `waiting for the ${kind} confirmation — answer in the open sync interface` +
    (gatePorts.size ? '' : ` (nobody is connected yet — the ${defaultSource} ` +
      `(${grantedDefault ? 'proceed' : 'decline'}) stands in after ` +
      `${DECISIONS.gateGraceMs / 1000}s)`)
  );
  return new Promise(resolve => {
    let settled = false;
    const settle = (ok, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (pendingConfirm?.requestId === requestId) {
        pendingConfirm = null;
      }
      resolve(value === undefined ? !!ok : {ok: !!ok, value});
    };
    const timer = setTimeout(() => {
      resolveGate(false, `(${kind} gate timed out — declined automatically)`);
    }, CONFIRM_TIMEOUT);
    // a panel may survive an engine restart (its port died with the old
    // document): the request still goes out so the panel reconnects
    // immediately — the effective default only falls through when NO port
    // has (re)connected within the grace window
    const graceTimer = DECISIONS.gateGraceMs
      ? setTimeout(() => {
        if (!gatePorts.size) {
          resolveGate(grantedDefault,
            `(no sync interface connected within the grace window — ${defaultSource}: ${grantedDefault ? 'proceed' : 'decline'})`);
        }
      }, DECISIONS.gateGraceMs)
      : null;
    pendingConfirm = {
      requestId,
      kind,
      resolve: settle
    };
    broadcast({type: 'sync-confirm-req', requestId, kind, text});
  });
}

/** resolves the pending gate exactly once; logs `line` when narrating */
function resolveGate(ok, line, value) {
  if (!pendingConfirm) {
    return;
  }
  const resolve = pendingConfirm.resolve;
  pendingConfirm = null;
  resolve(ok, value);
  if (line) {
    engineLog('warn', line, 'warn');
  }
}

/** every gate port — live or arriving later, via onGatePort('sync-confirm') */
function attachGatePort(port) {
  if (port.name !== 'sync-confirm') {
    return;
  }
  gatePorts.add(port);
  port.onMessage.addListener(msg => {
    if (msg?.type === 'sync-confirm' &&
        pendingConfirm?.requestId === msg.requestId) {
      // first valid reply wins; rejections narrate their own line, plain
      // approvals let sync.mjs's confirmed line ride
      const rejected = msg.reason === 'rejected' && !msg.ok;
       resolveGate(!!msg.ok, rejected
        ? '(confirm rejected by the user — nothing was deleted)'
        : null);
    }
  });
  port.onDisconnect.addListener(() => {
    gatePorts.delete(port);
    // the last interface died: nobody can answer the gate anymore
    if (!gatePorts.size && pendingConfirm) {
      resolveGate(false, '(confirm gate declined — the sync interface closed)');
    }
  });
}

// Called by /offscreen/manager.mjs with every sync-confirm port it accepted
// BEFORE this module loaded (a panel may have opened the channel long
// before the first sync job made the manager import this module — this
// listener cannot be retroactively re-registered against older ports).
function onGatePort(port) {
  attachGatePort(port);
}

const confirmPurge = arg => askGate('purge', arg);
const confirmDropDirectory = arg => askGate('drop', arg);
// Pull settings: an env override may tune them per run.
const pullBatch = Math.max(1,
  Math.floor(Number(globalThis.process?.env?.SYNC_PULL_BATCH) || DECISIONS.pullBatch));
const pullQuantum = Math.max(1,
  Math.floor(Number(globalThis.process?.env?.SYNC_PULL_QUANTUM) || DECISIONS.pullQuantum));
const miningBatch = Math.max(1,
  Math.floor(Number(globalThis.process?.env?.SYNC_MINING_BATCH) || DECISIONS.miningBatch));

// ---- tombstone watcher: deletions that land WHILE a session runs ----------
//
// The client's purgeMessages writes the durable tombstone entry BEFORE it
// removes the file, and the engine re-reads the file at pull-chunk
// boundaries. A deletion that bypasses purgeMessages (another client page
// removing a message file directly) is persisted here as well, then fed to
// the running engines instantly. The event→entry parsing lives in
// ../watcher.mjs (pure, unit-tested); this listener owns identity recovery
// and durable delivery. The engine's own ops emit origin 'offscreen' and
// never match.
//
// The gateway spells removals operation:'delete' (core/fs.mjs fsRemove —
// the vocabulary is 'create' | 'change' | 'delete' | 'move'). An earlier
// filter asked for 'remove' and never matched a single event: the whole
// instant feed was dead code, and mid-run deletions were only caught at
// chunk boundaries (when a durable tombstone existed at all).

const liveEngines = new Set(); // engines created by the current session

// The watcher's delivery binding: one object per session, holding that
// session's store, its engine set and a generation token. A delayed
// fs-event callback captures the object at entry and re-checks it after
// its awaits, so a callback resuming AFTER its session ended — and a new
// one started, possibly for another account — can never feed the old
// account's tombstones into the new session's engines.
let watcherSession = null;    // {store, engines, gen} — the live session
let watcherGen = 0;

/** bind the tombstone watcher to a starting session (withSession) */
function beginWatchSession(store) {
  watcherGen++;
  watcherSession = {store, engines: liveEngines, gen: watcherGen};
  return watcherSession;
}

/** release an ending session's binding (withSession's finally) */
function endWatchSession(session) {
  if (watcherSession === session) {
    watcherSession = null;
  }
}

chrome.runtime.onMessage.addListener(msg => {
  if (!watcherSession || msg?.type !== 'fs-event') {
    return;   // no session running, or not an fs-event — nothing to do
  }
  // the session is captured synchronously here and again inside
  // feedFsEvent: its awaits must never re-point the delivery at a later
  // session (the serial queue may have started the next job's session,
  // for another account, by the time the awaits resolve)
  feedFsEvent(msg).catch(() => {});
});

/**
 * Deliver one fs-event's tombstones to a CAPTURED session: narrate and
 * feed that session's engines only while it is still the live one, then
 * persist durably into the captured store regardless — the deletion is a
 * fact of that account's dir, whatever session is live now.
 */
async function feedFsEvent(msg) {
  const session = watcherSession;
  if (!session) {
    return;
  }
  const store = session.store;
  try {
    const account = store.account ?? store.slug;
    const rawEntries = tombstonesFromFsEvent(msg,
      {account, delimiter: store.delimiter});
    if (!rawEntries.length) {
      return;
    }
    let entries = rawEntries;
    if (rawEntries.some(entry => entry.fmd5 && entry.fmd5 !== md5hex(entry.folder))) {
      const folders = await store.listFolders().catch(() => []);
      entries = rawEntries.map(entry => {
        if (!entry.fmd5 || entry.fmd5 === md5hex(entry.folder)) {
          return entry;
        }
        const owner = folders.find(folder => md5hex(folder) === entry.fmd5) ?? null;
        return owner
          ? {...entry, folder: owner, canonical: true, fmd5: null}
          : {...entry, canonical: false, foreign: true};
      });
    }
    // Feed the live engine first so a slow journal write cannot reopen the
    // mid-sync pull race, then persist for failed runs and future syncs.
    // Session-bound: the CAPTURED session's engines, and only while that
    // session is still the live one — a callback resuming after the
    // session ended must not cross-feed (the next session may be another
    // account's; its own tombstone needs are met by the durable write).
    if (watcherSession === session) {
      for (const entry of entries) {
        for (const engine of session.engines) {
          try {
            engine.noteTombstones([entry]);
          }
          catch {}
        }
        engineLog('sync',
          `tombstoned ${entry.folder}/${entry.uid} (deleted outside the engine while syncing)`);
      }
    }
    // Canonical files can recover their stable identity from the last
    // committed snapshot; unresolved foreign markers remain identity-only
    // and never own the holding folder's uid.
    let snapshot = null;
    let existing = [];
    try { snapshot = await store.loadState(); } catch {}
    try { existing = await store.loadTombstones(); } catch {}
    const known = new Set(existing.map(entry => `${entry.folder}/${Number(entry.uid)}`));
    const durable = entries
      .filter(({canonical, ...entry}) => !known.has(`${entry.folder}/${Number(entry.uid)}`))
      .map(({canonical, fmd5, foreign, ...entry}) => {
        if (!canonical) {
          return {...entry, ...(foreign ? {foreign: true} : {})};
        }
        const state = snapshot?.folders?.[entry.folder] ?? null;
        return {
          ...entry,
          msgid: state?.messages?.[entry.uid]?.msgid ?? null,
          ...(state?.uidvalidity != null ? {uidvalidity: state.uidvalidity} : {})
        };
      });
    if (durable.length) {
      try {
        await store.addTombstones(durable);
      }
      catch (error) {
        engineLog('sync',
          `tombstone persistence FAILED for ${durable.map(e => `${e.folder}/${e.uid}`).join(', ')}: ${error?.message || error}`,
          'warn');
      }
    }
  }
  catch {}
}

// ---------------------------------------------------------------- jobs

const queue = [];             // {rid, kind, account, dir} — rid = caller-
                              // assigned id, traced back to the view whose
                              // button pins while the job is pending
let draining = false;         // one session at a time (serial queue; no job
                              // kind is parallel yet)
let activeLabel = null;
let activeJob = null;         // the RUNNING job (queue[0] while draining):
                              // merges and drops only ever consider the
                              // pending entries, never the live sessions
// the kill path ran (or is running): the document is about to be torn
// down. Jobs are REFUSED while set — a job accepted inside the Stop
// window (between the engine's sync-stop ack and the worker's
// closeNow()) would be killed with the document before it could report
// its scope back, while its acceptance broadcast already cleared the
// caller's dirty marks. Refusing keeps those marks: the dirty cadence
// retries what Stop did not cover.
let stopping = false;

// the job-carried gate preferences (sync-ui.purge / sync-ui.drop, resolved
// by a chrome.storage-owning caller): the headless gate default below
// follows the stored choice instead of the hardcoded decline
let gatePrefs = {purge: null, drop: null};

/** normalize one job's carried prefs to {purge, drop} of 'yes'|'no'|null */
function gatePrefsOf(msg) {
  const raw = msg?.prefs;
  const one = value => (['yes', 'no'].includes(value) ? value : null);
  return {
    purge: one(raw?.purge),
    drop: one(raw?.drop)
  };
}

const DIRS_LABEL_MAX = 3;         // names shown before "+N more"

/** human list of a sync-dirs job's targets (truncated) */
function describeDirs(dirs) {
  const names = (Array.isArray(dirs) ? dirs : []).map(String);
  if (!names.length) {
    return '';
  }
  const head = names.slice(0, DIRS_LABEL_MAX).join(', ');
  return names.length > DIRS_LABEL_MAX
    ? head + ` (+${names.length - DIRS_LABEL_MAX} more)`
    : head;
}

const describeJob = job => {
  const a = job.account || {};
  const name = a.name || a.id || 'account';
  if (job.kind === 'sync-dirs' || job.kind === 'dry-dirs') {
    return `${job.kind} · ${name}` +
      (describeDirs(job.dirs) ? ' · ' + describeDirs(job.dirs) : '');
  }
  return `${job.kind} · ${name}` +
    (job.kind.endsWith('-dir') && job.dir ? ' · ' + job.dir : '');
};

/** the queue-shape every consumer sees: rid included, the RUNNING job
 *  (activeJob) carries running:true — the interface's list renders it
 *  without a drop button (Stop ends a live session, never the ✕) */
const queueShape = () => queue.map(job => ({
  rid: job.rid, kind: job.kind, dir: job.dir, dirs: job.dirs,
  ...accountMetaOf(job),
  label: describeJob(job),
  running: job === activeJob
}));

/** every queue mutation broadcasts the full list, rid included */
function emitJobs() {
  emit({
    type: 'sync-jobs',
    busy: draining || queue.length > 0,
    items: queueShape()
  });
}

/** busy = something going (a session running or jobs queued) */
function updateBusy() {
  const busy = draining || queue.length > 0;
  const label = activeLabel ?? (queue.length ? `${queue.length} queued` : null);
  // the running job's identity travels with the busy state so pages WITHOUT
  // a tracked job of their own (the sync interface, the scheduler, the
  // context menu) can still show WHICH account is syncing — the mail
  // client's logger mirrors it; 'label' stays for the busy status text
  broadcast({type: 'sync-running', busy, label: busy ? label : null,
    ...(busy && activeJob ? scopeOf(activeJob) : {})});
}

/** families the queue cares about: the full-account run of a family covers
 *  every folder of it, and folder-based jobs merge only inside their family
 *  (a queued dry run stays independent of a queued sync) */
const FULL_KINDS = new Set(['sync', 'dry']);
const DIR_KINDS = new Set(['sync-dir', 'dry-dir', 'sync-dirs', 'dry-dirs']);
const familyOf = kind => String(kind ?? '').startsWith('dry') ? 'dry' : 'sync';

/** identity of an account as far as the queue cares */
const accountKey = a =>
  a?.id ?? a?.slug ?? `${a?.host}:${a?.user}`;

/** structured account identity for broadcast consumers: ids, never the
 *  human label — the mail client's logger tracks a run of ANY origin by
 *  these fields (the queue text stays for people, this for code) */
function accountMetaOf(job) {
  const a = job?.account || null;
  return {
    accountId: a?.id ?? a?.slug ?? null,
    accountSlug: a?.slug ?? null,
    accountName: a?.name || a?.id || a?.slug || null
  };
}

/** the (account, scope) identity carried by the busy-state broadcasts and
 *  the init snapshot: null when only queued jobs keep the engine busy */
function scopeOf(job) {
  return {
    rid: job?.rid ?? null,
    ...accountMetaOf(job),
    kind: job?.kind ?? null,
    dir: job?.dir ?? null,
    dirs: (job?.kind === 'sync-dirs' || job?.kind === 'dry-dirs')
      ? (job?.dirs ?? null)
      : null
  };
}

/** A job's (or request's) filter list is "runnable" when it could route
 *  or filter anything at all. */
function hasFilters(jobOrMsg) {
  return Array.isArray(jobOrMsg?.filters) && jobOrMsg.filters.length > 0;
}

/** Filter parity on fold/drop: when the SURVIVING job carries no filter
 *  list but the absorbed request does, adopt it. Every list comes from
 *  the same storage read, so two non-empty lists never conflict — the
 *  distinction is bare (an interface submission, no filters) vs carrying.
 *  Without this, a bare job queued ahead of a filter-carrying one runs
 *  the whole merged request unfiltered and matching mail lands in INBOX.
 *  Returns true when the target gained a list. */
function adoptFilters(target, incoming) {
  if (!target || hasFilters(target) || !hasFilters(incoming)) {
    return false;
  }
  target.filters = incoming.filters.slice();
  return true;
}

/** The sweep watermark rides the same fold/drop paths: a surviving job
 *  without one (0 = "initialize, sweep nothing") adopts the absorbed
 *  request's watermark — without this, a bare survivor would silently
 *  reset the healing window for the run it absorbed into. Older beats
 *  nothing: the wider window only re-evaluates a few more messages. */
function adoptSweep(target, incoming) {
  if (!target || Number(target.sweepAt) > 0) {
    return false;
  }
  const sweepAt = Number(incoming?.sweepAt) || 0;
  if (!sweepAt) {
    return false;
  }
  target.sweepAt = sweepAt;
  return true;
}

/**
 * Queue hygiene before a fresh job joins (never touches the RUNNING job):
 * - a folder-based request is dropped when a full run of the same
 *   account+family is queued or already running (it covers every folder)
 * - folder-based requests merge their folders into the earlier pending
 *   job of the same account+family (a single-dir job spreads into the
 *   -dirs form); the earlier job keeps its rid/filters/prefs, EXCEPT that
 *   a bare survivor adopts the absorbed request's filter list
 *   (adoptFilters — filter parity, see above), the
 *   incoming rid leaves the queue (its view unpins via the broadcast)
 * - a full request folds away every pending folder-based job of the same
 *   account+family ahead of itself, and dedupes against a queued twin
 * - full-on-full parity: an incoming full request carrying a filter list
 *   must never be swallowed by a BARE full run — a bare in-flight job
 *   adopts the list (its post-sync pass reads job.filters when the run
 *   settles, exactly like the dir-on-full case below), and a bare queued
 *   twin adopts it too (its pull-time route finder is built from
 *   job.filters when the run starts). Without this, a bare interface
 *   submission eats the scheduler's or the client's filtered run, the
 *   window's INBOX pulls land unfiltered, and nothing ever re-filters
 *   them — the pass only ever covers a run's own landed pulls
 * - discard jobs ride past untouched
 * Every folding decision is narrated on the queue log.
 * @returns {'queued'|'merged'|'dropped'} what became of the request
 */
function mergeQueue(msg) {
  const kind = msg.kind;
  if (kind === 'discard') {
    return 'queued';
  }
  const family = familyOf(kind);
  const accKey = accountKey(msg.account);
  const sameAcc = j => familyOf(j.kind) === family &&
    accountKey(j.account) === accKey;

  if (DIR_KINDS.has(kind)) {
    // a full run IN FLIGHT has already swept its survey: a folder edited
    // AFTER that survey is not in the running plan, so the scoped pass
    // must not be dropped — it follows the run instead (the old
    // drop-and-wipe cleared the request's dirty marks for work the
    // running plan can never cover). Best-effort filter parity stays:
    // the in-flight run's pull-time route finder is fixed, but its
    // post-sync filter pass reads job.filters when the run settles —
    // attaching now still filters its landed pulls. Falling through: the
    // pending queue may still absorb the request into an earlier dir job
    // or drop it against a QUEUED full run (one that has not surveyed
    // yet) — the lines below narrate the final disposition.
    if (FULL_KINDS.has(activeJob?.kind) && sameAcc(activeJob)) {
      // the sweep watermark rides along either way (a bare in-flight run
      // must not reset the healing window it absorbed a request into)
      adoptSweep(activeJob, msg);
      if (adoptFilters(activeJob, msg)) {
        engineLog('queue',
          `${describeJob(msg)} follows the in-flight full ${family === 'dry' ? 'dry' : 'sync'} run for this account (its filter list adopted)`);
      }
      else {
        engineLog('queue',
          `${describeJob(msg)} follows the in-flight full ${family === 'dry' ? 'dry' : 'sync'} run for this account`);
      }
    }
    const fullIdx = queue.findIndex(j => j !== activeJob && FULL_KINDS.has(j.kind) && sameAcc(j));
    if (fullIdx >= 0) {
      // the covering full job must not run bare when the dropped request
      // carried a filter list
      adoptFilters(queue[fullIdx], msg);
      adoptSweep(queue[fullIdx], msg);
      engineLog('queue',
        `${describeJob(msg)} dropped — covered by the queued ${describeJob(queue[fullIdx])}`);
      return 'dropped';
    }
    const idx = queue.findIndex(j => j !== activeJob && DIR_KINDS.has(j.kind) && sameAcc(j));
    if (idx >= 0) {
      const target = queue[idx];
      const incomingDirs = kind.endsWith('-dirs') ? msg.dirs.slice() : [msg.dir];
      const haveDirs = target.kind.endsWith('-dirs')
        ? (target.dirs ?? []).slice()
        : [target.dir];
      const merged = [...new Set([...haveDirs, ...incomingDirs])]
        .filter(d => typeof d === 'string' && d)
        .sort((a, b) => a.localeCompare(b));
      target.kind = family === 'dry' ? 'dry-dirs' : 'sync-dirs';
      target.dir = null;
      target.dirs = merged;
      // the earlier job keeps its rid — but a bare target (an interface
      // submission) must not swallow a filter-carrying request: adopt the
      // incoming list when the target has none (and its watermark too)
      adoptFilters(target, msg);
      adoptSweep(target, msg);
      engineLog('queue',
        `${describeJob(msg)} merged into the queued ${describeJob(target)}`);
      return 'merged';
    }
  }
  else if (FULL_KINDS.has(kind)) {
    // an identical full run IN FLIGHT has already surveyed: the incoming
    // full request follows it instead of being dropped — its own fresh
    // survey then covers whatever was edited since (the drop here would
    // broadcast the acceptance and WIPE the account's dirty record for
    // edits the in-flight run's plan can never cover). Falling through:
    // a QUEUED full twin still dedupes the request away below (it has
    // not surveyed yet), with full filter parity.
    if (FULL_KINDS.has(activeJob?.kind) && sameAcc(activeJob)) {
      // best-effort filter parity, same as the dir-on-full case above: the
      // in-flight run's pull-time route finder is fixed, but its post-sync
      // pass reads job.filters when the run settles — attaching now still
      // filters its landed pulls (a bare interface run must not swallow a
      // filter-carrying request whole)
      adoptSweep(activeJob, msg);
      if (adoptFilters(activeJob, msg)) {
        engineLog('queue',
          `${describeJob(msg)} follows the identical full run in flight (its filter list adopted)`);
      }
      else {
        engineLog('queue',
          `${describeJob(msg)} follows the identical full run in flight`);
      }
    }
    const dupIdx = queue.findIndex(j => j !== activeJob && FULL_KINDS.has(j.kind) && sameAcc(j));
    if (dupIdx >= 0) {
      // the queued twin must not run bare when the dropped request carried
      // a filter list — unlike the in-flight case, this one is full parity:
      // the adoption lands BEFORE the run starts, so its pull-time route
      // finder routes the new INBOX pulls on the spot
      adoptFilters(queue[dupIdx], msg);
      adoptSweep(queue[dupIdx], msg);
      engineLog('queue',
        `${describeJob(msg)} dropped — already queued (${describeJob(queue[dupIdx])})`);
      return 'dropped';
    }
    const folded = queue.filter(j => j !== activeJob &&
      DIR_KINDS.has(j.kind) && sameAcc(j));
    // a bare incoming full run adopts the filter list of a folded
    // filter-carrying dir job (the lists never conflict — one is empty)
    if (!hasFilters(msg)) {
      const withFilters = folded.find(j => hasFilters(j));
      if (withFilters) {
        msg.filters = withFilters.filters.slice();
        // the folded job's sweep watermark rides along the same way: a
        // bare incoming full must not reset the window the dir job carried
        adoptSweep(msg, withFilters);
      }
    }
    for (const job of folded) {
      queue.splice(queue.indexOf(job), 1);
      engineLog('queue', `${describeJob(job)} dropped — the queued full run covers it`);
    }
    if (folded.length) {
      emitJobs();
    }
  }
  return 'queued';
}

function enqueueJob(msg) {
  const outcome = mergeQueue(msg);
  if (outcome !== 'queued') {
    emitJobs();   // dropped/merged rids leave (or never entered) the queue:
                  // their views unpin right away
    scheduleDrain();
    return;
  }
  queue.push({
    rid: msg.rid, kind: msg.kind, account: msg.account,
    dir: msg.dir, dirs: Array.isArray(msg.dirs) ? msg.dirs.slice() : null,
    // the mail client's syncs carry the stored filter list for the
    // post-sync pass over the NEW INBOX messages (runPostSyncFilters)
    filters: Array.isArray(msg.filters) ? msg.filters.slice() : null,
    // the account's sweep watermark (the self-healing INBOX sweep re-
    // filters everything landed since it — 0 initializes the window)
    sweepAt: Number(msg.sweepAt) || 0,
    // the stored gate preferences (sync-ui.purge / sync-ui.drop): only a
    // saved yes/no counts, null = ask (the DECISIONS default stands in)
    prefs: gatePrefsOf(msg),
    // the account's folder ignore list (sync.ignore.<id>): ignored folders
    // never join the survey — the kept local copies stay untouched
    ignores: ignoresOf(msg)
  });
  engineLog('queue',
    `${describeJob(msg)} requested — ` +
    queue.map(describeJob).join(', ')
  );
  emitJobs();
  scheduleDrain();
}

// one recheck at a time (fresh permission check at session start)
let recheckPromise = null;
let pristineGrantLogged = false; // one 'granted' diagnostic per document

function rechecking() {
  if (!recheckPromise) {
    recheckPromise = recheckHandle().finally(() => {
      recheckPromise = null;
    });
  }
  return recheckPromise;
}

// test-only handle source for recheckHandle (null = the real prepare)
let gateOverride = null;

async function recheckHandle() {
  // fresh per session: the per-origin cache would pin a stale verdict, and
  // the verdict fields (raw/reason) keep feeding the log line below.
  // Test-only override (the no-bridge regression pins a run whose gate
  // passes while the bridge round-trip fails — real handles can't do
  // that under plain node): the run must still re-mark its scoped dirs
  const fs = gateOverride
    ? await gateOverride()
    : await prepare('offscreen', {silent: true, fresh: true});
  const gate = fs.gate;
  // diagnosis channel: failures always log; granted only ever logs once
  if (!gate.ok || !pristineGrantLogged) {
    engineLog('sync',
      `access check (offscreen): queryPermission → "${gate.raw ?? 'none'}"` +
      ` → ${gate.ok ? 'granted' : gate.reason}`
    );
    pristineGrantLogged = gate.ok;
  }
  return fs;
}

// ---------------------------------------------------------------- runs

// {granted, reason, raw, at} — verdict kept only for handleInit's benefit
let access = {granted: false, reason: 'undetermined', raw: null, at: null};

// ---------------------------------------------------------------- keepalive

let pingTimer = null;

// while a run is going, reset the service worker's idle timer so its native
// port (and the bridge behind it) survives to the end of the run; with the
// remote external server there is no port to keep, but the worker still
// needs waking for the end-of-run stamping, so the ping runs in both modes
function keepBridgeAlive() {
  if (!pingTimer) {
    pingTimer = setInterval(() => {
      try {
        chrome.runtime.sendMessage({type: 'sync-bridge-ping'}).catch(() => {});
      }
      catch {}
    }, 20000);
  }
}

function letBridgeSleep() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

/**
 * Fire-and-forget delimiter report: the engine's survey learned the
 * account's hierarchy delimiter; the service worker persists it
 * (sync.delimiter.<id>) so the options page can normalize '/'-typed
 * filter paths onto the server's spelling and the sync panel can seed
 * its stores — the offscreen document has no chrome.storage itself.
 */
function reportDelimiter(account, summary) {
  const delimiter = summary?.delimiter;
  if (account?.id && typeof delimiter === 'string' && delimiter) {
    broadcast({
      type: 'sync-delimiter',
      accountId: account.id,
      delimiter
    });
  }
}

/**
 * The pull-time filter finder for one job: the options-page filter list
 * rides in the job (the offscreen has no chrome.storage), so routeMessage
 * receives it as a parameter. The returned finder is what sync.mjs calls
 * while a pulled INBOX message's raw bytes are still in hand — the FIRST
 * matching filter decides the destination dir the message is written
 * into, so a run with filters never lands in INBOX just to be renamed
 * afterwards. A non-null `no` (the filter's 1-based position in the
 * stored list) rides along for the 'of Filter N' narration line.
 * Null when the job carries no runnable filter list — the engine then
 * writes every pull into INBOX and the post-sync pass filters as before.
 * Dry runs are unaffected naturally: their apply phase never runs.
 * @param {object} job the sync job (job.filters: the stored filter list)
 * @param {object} account the job's account ({id})
 * @returns {((raw: Uint8Array) => Promise<object>) | null} the finder
 */
function pullRouteOf(job, account) {
  const stored = Array.isArray(job.filters) ? job.filters : [];
  const filters = stored.filter(f => f && f.enabled !== false &&
    typeof f.query === 'string' &&
    (f.action === 'stop' || f.folder));
  if (!filters.length) {
    return null;
  }
  // the ignore list applies to routing destinations too: a filter whose
  // target folder is ignored (its subtree included) would land mail in a
  // folder the engine never surveys again — the pending move could never
  // replay. Such a match reads as NO match: the message stays in INBOX,
  // the post-sync pass skips the ignored filter as well (its own guard),
  // so nothing is ever written into the ignored folder.
  const ignores = ignoresOf(job);
  const delim = typeof account?.delimiter === 'string' && account.delimiter
    ? account.delimiter : '/';
  const ignoredDests = new Map();   // dest folder → warned already
  return async raw => {
    const res = await routeMessage(raw, {filters, accountId: account.id});
    if (!res.matched) {
      return res;
    }
    if (res.action !== 'stop' && res.folder) {
      const dest = normalizeFolderPath(res.folder, delim);
      if (isIgnoredFolder(dest, ignores, delim)) {
        if (!ignoredDests.has(dest)) {
          ignoredDests.set(dest, true);
          engineLog('filter',
            `filter destination "${dest}" is on the ignore list — matching messages stay in INBOX (the folder is not synced)`,
            'warn');
        }
        return {...res, matched: false};
      }
    }
    const i = stored.findIndex(g => g && g.id === res.filter?.id);
    return {...res, no: i >= 0 ? i + 1 : null};
  };
}

/**
 * The mail client's syncs carry the options-page filter list in the job
 * (the offscreen has no chrome.storage). A settled run — CLEAN OR FAILED —
 * filters the INBOX messages it RECEIVED on the store the run just wrote;
 * the landed set (engine.landedInboxUids()) is the only source of truth:
 * the pull scheduler's committed rows PLUS the post-apply arrivals,
 * "new" regardless of read state, never the unread heuristic. Plan intent
 * is deliberately NOT consulted — a pull the run failed to land has
 * nothing on disk to filter, and a run that died mid-apply still filters
 * everything it managed to receive before dying ({dirty: true} narrates
 * that). First match wins per message in the filters' stored order
 * ('of Filter N' numbering); every match of a move filter is renamed into
 * its destination Maildir (keepFmd5), the next sync pushes the server
 * move — safe on a failed run too, since the snapshot stays uncommitted
 * and the renames are re-detected as pending moves. A 'stop' match
 * (filter action 'stop') moves nothing: the message stays in the INBOX
 * and the walk ends there. Dir-scoped runs carry filters only
 * when the run is the INBOX itself; other folders sync bare. Interface-
 * submitted jobs carry no filters: the sync interface keeps its own
 * behavior — its filter row stays fully manual.
 *
 * Since pull-time routing this pass is a FALLBACK: the engine's
 * `route` finder already decided INBOX pulls with a runnable filter list
 * while they were written (engine.routedInboxUids()), so only messages
 * the finder could not place — a finder throw, mostly — still show up
 * here, and a healthy run's pass is a no-op narration line.
 * A pass failure logs a warn and never fails the sync itself.
 */
async function runPostSyncFilters(job, store, account, uids, {dirty = false,
  routed = null, auditPush = null} = {}) {
  const stored = Array.isArray(job.filters) ? job.filters : [];
  const note4 = (decision, extra = {}) => {
    try {
      auditPush?.({decision, source: 'pass', ...extra});
    }
    catch {}
  };
  // a move filter whose destination joined the ignore list is skipped: the
  // pull-time router already treats such matches as no-match, so this pass
  // must not write into the ignored folder either (its local mirror is the
  // user's kept copy, not a filter target)
  const ignores = ignoresOf(job);
  const delim = typeof account?.delimiter === 'string' && account.delimiter
    ? account.delimiter : '/';
  let filters = stored.filter(f => f && f.enabled !== false &&
    typeof f.query === 'string' &&
    (f.action === 'stop' || f.folder));
  // full-account runs and INBOX-scoped dir runs filter their new INBOX
  // pulls; any other folder's dir run is bare — no filter pass
  const dirScopedInbox = job.kind === 'sync-dir' &&
    String(job.dir || '').toUpperCase() === 'INBOX';
  if (job.kind !== 'sync' && !dirScopedInbox) {
    note4('pass-skipped', {why: 'non-INBOX dir run'});
    return;
  }
  if (filters.length && ignores.length) {
    const skipped = filters.filter(f => f.action !== 'stop' && f.folder &&
      isIgnoredFolder(normalizeFolderPath(f.folder, delim), ignores, delim));
    if (skipped.length) {
      for (const f of skipped) {
        engineLog('filter',
          `filter destination "${f.folder}" is on the ignore list — filter skipped (matching messages stay in place)`,
          'warn');
      }
      filters = filters.filter(f => !skipped.includes(f));
    }
  }
  if (!filters.length || !(uids instanceof Set)) {
    note4('pass-skipped', {
      why: filters.length ? 'no landed INBOX uids reported' : 'no runnable filters carried'});
    return;
  }
  const all = [...uids].map(Number).filter(Number.isFinite);
  const routedSet = routed instanceof Set ? routed : null;
  const routedCount = routedSet ? all.filter(uid => routedSet.has(uid)).length : 0;
  const newUids = routedSet
    ? all.filter(uid => !routedSet.has(uid))
    : all;
  if (!newUids.length) {
    if (routedCount) {
      if (!dirty) {
        engineLog('filter',
          `no unrouted INBOX messages — filter pass skipped ` +
          `(${routedCount} routed at pull time)`, 'hint');
      }
      note4('pass-clean', {counted: routedCount});
      return;
    }
    if (!dirty) {
      engineLog('filter', 'no new INBOX messages — filter pass skipped', 'hint');
    }
    note4('pass-clean', {counted: 0});
    return;
  }
  const note = (content, cls = '') => engineLog('filter', content, cls);
  const t0 = Date.now();
  if (dirty) {
    engineLog('filter',
      'the run FAILED — filtering the messages that landed anyway', 'warn');
  }
  engineLog('filter',
    `— filters · ${account.name || account.id} · INBOX — ` +
    `${newUids.length} new message(s)` +
    (routedCount ? ` (${routedCount} already routed at pull time)` : ''), 'system');
  // the pass targets the INBOX dir as the MIRROR spells it (the server's
  // own name — 'INBOX' on most servers, 'Inbox' on some); the fallback
  // keeps the old spelling when the mirror cannot be listed
  const inboxDir = store ? await findInboxDir(store).catch(() => null) : null;
  try {
    const res = await runAllFilters(store, {
      dir: inboxDir || 'INBOX',
      filters,
      accountId: account.id,
      onlyUids: new Set(newUids),
      dry: false,
      filterNoOf: f => {
        const i = stored.findIndex(g => g && g.id === f.id);
        return i >= 0 ? i + 1 : null;
      },
      log: note,
      onEvent: e => note4(e?.kind === 'match' ? 'match' : e?.kind,
        {...e, subject: e?.subject ?? null})
    });
    const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
    engineLog('filter',
      `filter pass finished: ${res.candidates} candidate(s), ` +
      `${res.matched} matched` +
      (res.kept ? ` (${res.kept} kept in place)` : '') +
      `, ${res.moved} moved (${secs}s)`, 'system');
    note4('pass-ran', {counted: newUids.length, matched: res.matched,
      moved: res.moved, kept: res.kept});
  }
  catch (e) {
    engineLog('warn', 'filter pass FAILED: ' + (e?.stack || e), 'warn');
    note4('pass-failed', {why: e?.message || String(e)});
  }
}

// the deferred window's cap: seven days of unfiltered mail is the most
// the healing path will hold onto
const SWEEP_MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The self-healing INBOX sweep (filters/sweep.mjs): after every non-dry
 * run, re-filter every INBOX message that LANDED since the account's
 * sweep watermark — regardless of which run landed it or what that run
 * carried. This is the safety net under every stranding hole: a bare
 * sync-panel run, a failed filter-list load, a run killed between
 * landing and the fallback pass — their mail is swept by the NEXT
 * filtered run of the account, one cadence later at worst.
 *
 * Watermark handling (the value rides the job as `sweepAt`, stamped by
 * the worker from its 'sync-sweep' broadcasts):
 *   0 (no watermark yet) — initialize the window on this run, sweep
 *     nothing: an upgrade must never mass-move old INBOX mail.
 *   deferred (no runnable filters on THIS job) — candidates stay in the
 *     window; the watermark does not advance past unfiltered mail —
 *     unless the window is older than SWEEP_MAX_WINDOW_MS, which it may
 *     never outlive (an account with no filters would otherwise hand the
 *     first filter it ever gets a months-old mass-move).
 *   swept — the watermark advances to the sweep's start time; anything
 *     landing after is routed by its own run's landing-time router.
 *
 * Excluded from the sweep: the uids THIS run's landing-time router
 * already decided (a no-match anchor must not be re-decided seconds
 * later by the same run's sweep). Everything else in the window is fair
 * game — including the messages the fallback pass just evaluated to
 * no-match, which the sweep re-evaluates harmlessly (they don't move).
 */
async function runSweep(job, store, account, excludeUids, auditPush) {
  if (!store || !account?.id ||
      job.kind === 'discard' || String(job.kind || '').startsWith('dry')) {
    return;
  }
  const note4 = (decision, extra = {}) => {
    try {
      auditPush?.({decision, source: 'sweep', ...extra});
    }
    catch {}
  };
  const watermark = Number(job.sweepAt) || 0;
  const t0 = Date.now();
  if (!watermark) {
    // first run under the sweep: open the window from now — old INBOX
    // mail predating the feature stays where it is
    broadcast({
      type: 'sync-sweep',
      accountId: account.id,
      slug: account.slug ?? null,
      sweepAt: t0,
      counted: 0,
      moved: 0,
      initialized: true
    });
    engineLog('filter',
      'INBOX sweep window initialized — mail landing from now on is re-filtered by the next run even when a run carried no filters', 'hint');
    note4('sweep-init', {});
    return;
  }
  // the runnable filter list, minus destinations on the ignore list (the
  // same guard the fallback pass applies — an ignored destination would
  // land swept mail in a folder the engine never surveys again)
  const ignores = ignoresOf(job);
  const delim = typeof account.delimiter === 'string' && account.delimiter
    ? account.delimiter : '/';
  const filters = (Array.isArray(job.filters) ? job.filters : [])
    .filter(f => f && f.enabled !== false && typeof f.query === 'string' &&
      (f.action === 'stop' || f.folder));
  const skippable = filters.filter(f => f.action !== 'stop' && f.folder &&
    isIgnoredFolder(normalizeFolderPath(f.folder, delim), ignores, delim));
  const runnable = skippable.length
    ? filters.filter(f => !skippable.includes(f))
    : filters;
  let res = null;
  try {
    res = await runInboxSweep(store, {
      filters: runnable,
      accountId: account.id,
      sinceMs: watermark,
      excludeUids: excludeUids instanceof Set ? excludeUids : null,
      filterNoOf: f => {
        const i = (Array.isArray(job.filters) ? job.filters : [])
          .findIndex(g => g && g.id === f.id);
        return i >= 0 ? i + 1 : null;
      },
      log: (content, cls = '') => engineLog('filter', content, cls),
      onEvent: e => note4(e?.kind === 'match' ? 'match' : e?.kind,
        {...e, subject: e?.subject ?? null})
    });
  }
  catch (e) {
    engineLog('warn', 'INBOX sweep FAILED: ' + (e?.stack || e), 'warn');
    note4('sweep-failed', {why: e?.message || String(e)});
    return;   // the watermark holds: the window re-covers the mail
  }
  if (res.dir == null) {
    note4('sweep-skipped', {why: 'no INBOX dir in the mirror'});
    return;
  }
  if (!res.counted) {
    // nothing inside the window: advance it — each sweep keeps the next
    // one small
    broadcast({
      type: 'sync-sweep',
      accountId: account.id,
      slug: account.slug ?? null,
      sweepAt: t0,
      counted: 0,
      moved: 0
    });
    note4('sweep-clean', {});
    return;
  }
  if (res.deferred) {
    // this run carried no runnable filters (a bare sync-panel job, a
    // failed filter-list load): the candidates stay in the window and
    // the next FILTERED run sweeps them — the healing path. But a window
    // that keeps deferring forever (an account with no filters at all)
    // would one day mass-move everything since its last filtered run the
    // moment the user adds a filter, so the window is capped: past the
    // cap it advances WITHOUT filtering — that mail predates any filter
    // the user cared about, and the manual filter run remains the tool
    // for placing it deliberately.
    if (t0 - watermark > SWEEP_MAX_WINDOW_MS) {
      engineLog('filter',
        `INBOX sweep: ${res.counted} message(s) sat unfiltered for over ` +
        `${Math.round(SWEEP_MAX_WINDOW_MS / 86400000)} days — the window ` +
        'advances without filtering them (run filters on INBOX manually to place them)',
        'hint');
      broadcast({
        type: 'sync-sweep',
        accountId: account.id,
        slug: account.slug ?? null,
        sweepAt: t0,
        counted: res.counted,
        moved: 0,
        expired: true
      });
      note4('sweep-expired', {counted: res.counted, since: watermark});
      return;
    }
    engineLog('filter',
      `INBOX sweep: ${res.counted} message(s) landed since the last sweep — ` +
      'this run carries no filters; the next filtered run will filter them',
      'hint');
    note4('sweep-deferred', {counted: res.counted});
    return;
  }
  engineLog('filter',
    `INBOX sweep: ${res.counted} message(s) since the last sweep — ` +
    `${res.matched} matched, ${res.moved} moved`, 'system');
  broadcast({
    type: 'sync-sweep',
    accountId: account.id,
    slug: account.slug ?? null,
    sweepAt: t0,
    counted: res.counted,
    moved: res.moved
  });
  note4('sweep-ran', {counted: res.counted, matched: res.matched,
    moved: res.moved, since: watermark});
}

/**
 * The ground-truth dirty report: after every non-dry run, each local dir
 * that holds INTERLOPERS — files whose FMD5 names another folder, the
 * keepFmd5 pending-move marker — really needs a resync, whatever moved
 * them there (this run's filter pass, a leftover the run did not claim,
 * anything else that wrote the store). A resync filters on the disk
 * state, not on who touched it: this runs the store over the fresh
 * local layout and reports the dirty dirs — the worker's dirty store
 * marks them, and its scheduler re-arms the alarm. Self-terminating:
 * once a sync claims and pushes the interlopers, the scan finds them
 * gone — including on a server that cannot MOVE: the first doomed
 * replay pins moveSupported:false in the account prefs and the next
 * replay runs as append+delete (and the scheduler backs its re-arm off
 * strike by strike, so even an unresolvable state rides the full
 * cadence instead of the dirty delay). The report rides the regular
 * 'sync-pending-dirs' message.
 *
 * A DIR-scoped job (sync-dir / sync-dirs) restricts the scan to the dirs
 * it touched plus the move-filter destinations its post-sync pass may
 * have written into — the full-account listLocal sweep used to re-list
 * every folder after every dir sync. Full-account jobs ('sync') keep
 * the full scan: they pull into every folder, so nothing is
 * known-touched.
 */
async function reportPendingMoves(store, account, job = null) {
  try {
    let scope = null;
    if (job && (job.kind === 'sync-dir' || job.kind === 'sync-dirs')) {
      const delim = typeof account?.delimiter === 'string' && account.delimiter
        ? account.delimiter : '/';
      const dests = (Array.isArray(job.filters) ? job.filters : [])
        .filter(f => f && f.enabled !== false && f.action !== 'stop' &&
          typeof f.folder === 'string' && f.folder)
        .map(f => normalizeFolderPath(f.folder, delim));
      scope = new Set([...dirsOfJob(job), ...dests]);
    }
    const dirs = [];
    for (const dir of await store.listFolders()) {
      if (scope && !scope.has(dir)) {
        continue;
      }
      const listing = await store.listLocal(dir).catch(() => null);
      if (listing?.interlopers?.length) {
        dirs.push(dir);
      }
    }
    if (!dirs.length) {
      return;
    }
    broadcast({
      type: 'sync-pending-dirs',
      rid: job?.rid ?? null,
      accountId: account.id,
      slug: account.slug,
      dirs
    });
    engineLog('sync',
      'pending-move report handed over: ' + dirs.join(', '));
  }
  catch (e) {
    engineLog('warn',
      'pending-move scan FAILED: ' + (e?.stack || e), 'warn');
  }
}

/**
 * The dirs a DIR-kind job was going to resync — the re-mark feed for
 * runs that never did their job. Full 'sync'/'discard' jobs and dry
 * runs return []: the dirty store is dir-level (a whole account cannot
 * be listed) and dry kinds never cleared marks in the first place.
 */
function dirsOfJob(job) {
  if (job?.kind === 'sync-dirs') {
    return (job.dirs || []).filter(d => typeof d === 'string' && d);
  }
  if (job?.kind === 'sync-dir' && typeof job.dir === 'string' && job.dir) {
    return [job.dir];
  }
  return [];
}

/**
 * Hand dirs BACK to the dirty store: a run that never did its job (the
 * storage gate failed, the session died mid-run, a member dir failed)
 * must not consume the marks its acceptance cleared. The dirs ride the
 * regular 'sync-pending-dirs' report — the worker's dirty store re-marks
 * them (first stamp wins) and the scheduler re-arms the dirty alarm, so
 * the resync retries on the dirty cadence instead of waiting for the
 * full one. While a gate stays broken this resubmits the doomed job
 * every dirty delay: each cycle fails at the pre-network gate check,
 * and the marks survive until the access is re-granted.
 */
function reportUnsynced(job, dirs) {
  if (!Array.isArray(dirs) || !dirs.length) {
    return;
  }
  broadcast({
    type: 'sync-pending-dirs',
    // the rid lets the scheduler count ONE strike per run even when a
    // failing run reaches it as two reports (the handed-back dirs here +
    // the interloper scan's own report below)
    rid: job?.rid ?? null,
    accountId: job?.account?.id,
    slug: job?.account?.slug,
    dirs
  });
  engineLog('sync', 'unsynced dirs handed back to the dirty store: ' +
    dirs.join(', '));
}

// A hanging bridge boot (dead native host, unresponsive worker) is a
// pre-sync network failure like any other: the round-trip rides a hard
// cap and the job aborts as 'no-bridge' instead of stalling the drain
// forever. (Beside it the facade caps itself: 2 min for the boot connect
// and every framed call — SYNC_CMD_TIMEOUT_MS — and 10 s for the teardown
// close; see offscreen/client.mjs.)
const BRIDGE_ENSURE_CAP = 30 * 1000;

/** one capped worker round-trip for a ready ws:// bridge url */
function bridgeEnsure() {
  let timer;
  const cap = new Promise((_, reject) => {
    timer = setTimeout(() =>
      reject(new Error(
        `sync-bridge-ensure timed out after ${BRIDGE_ENSURE_CAP / 1000}s — the job aborts (no bridge)`)),
    BRIDGE_ENSURE_CAP);
  });
  return Promise.race([
    chrome.runtime.sendMessage({type: 'sync-bridge-ensure'}),
    cap
  ]).finally(() => clearTimeout(timer));
}

/** every job boots its own client + engine and tears them down after */
async function withSession(job) {
  let mail = null;
  let store = null;
  let refHeld = false;
  // hoisted above the try: the failing paths (a run that THREW mid-apply)
  // must still reach the engine's landedInboxUids() and the account list —
  // "received messages are filtered, error or not"
  let engine = null;
  let account = null;
  // the filter-routing audit of THIS job: the engines' landing-time
  // decisions plus the fallback pass's and the sweep's rows, broadcast as
  // one 'sync-route-audit' when the session ends (the persistent filter
  // audit — data/sync/audit.mjs). Hoisted so a dying run still reports.
  const auditEntries = [];
  const auditPush = entry => {
    try {
      auditEntries.push({ts: Date.now(), ...(entry && typeof entry === 'object' ? entry : {})});
    }
    catch {}
  };
  // every routed uid across the session's engines (the sync-dirs loop
  // builds one engine per dir): the sweep never re-decides a message
  // whose routing this run already settled
  const routedAll = new Set();
  // the watcher's delivery binding for THIS session (hoisted: the finally
  // releases it on every exit path)
  let watchSession = null;
  // the scoped run's failed member-dir count (hoisted: the terminal
  // 'sync-job-settled' outcome needs it after the sync-dirs branch)
  let failed = 0;
  try {
    // the stored gate preferences ride in the job: the headless defaults
    // follow them until this session ends (the last job's prefs stand)
    gatePrefs = job.prefs || {purge: null, drop: null};
    const fs = await recheckHandle();
    const gate = fs.gate;
    access = {
      granted: gate.ok,
      reason: gate.ok ? null : (gate.reason ?? 'undetermined'),
      raw: gate.raw ?? null,
      at: Date.now()
    };
    if (!gate.ok) {
      engineLog('warn',
        gate.reason === 'need-regrant'
          ? 'directory access needs a re-grant — open the sync panel for the link'
          : gate.reason === 'gate-failure'
            ? `storage gate failed: ${gate.error || 'unknown error'}`
            : 'no granted directory (run the picker)',
        'warn'
      );
      // nothing synced — the acceptance clears come back (the interloper
      // scan below cannot run: the store was never opened). A listed dir
      // that joined the ignore list since it was marked re-marks here and
      // is skipped-with-a-line on the retry, converging in one cycle.
      // Full 'sync'/'discard' jobs are NOT re-marked: the store is
      // dir-level and cannot be enumerated — the full cadence bounds it.
      reportUnsynced(job, dirsOfJob(job));
      return {started: false, reason: gate.reason};
    }
    account = job.account;    const only = job.kind.endsWith('-dir') ? job.dir : undefined;
    const dirsNote = (job.kind === 'sync-dirs' || job.kind === 'dry-dirs')
      ? ` · ${describeDirs(job.dirs)}`
      : '';
    const label = `${account.name || account.id}${only ? ' · ' + only : ''}${dirsNote}`;
    activeLabel = label;
    updateBusy();
    keepBridgeAlive();
    engineLog('system', `Sync starts for ${label}`, 'system');
    // the ws->tls endpoint is resolved by the service worker: the built-in
    // bridge boots there (connectNative is not an offscreen capability) and
    // is refcounted per run, or — external mode ('ws.mode' = 'external') —
    // the configured remote server url is returned as-is (no refs then;
    // the release below is a no-op). This side is mode-agnostic: ask for a
    // ready ws(s):// url, drop the ref in the finally below. The
    // round-trip rides BRIDGE_ENSURE_CAP: a hanging boot or a
    // missing/broken url aborts as 'no-bridge' — the job settles, nothing
    // on the queue wedges.
    const bridgeRes = await bridgeEnsure().catch(() => null);
    if (!bridgeRes?.ok || !bridgeRes.url) {
      engineLog('warn',
        'bridge FAILED: ' + (bridgeRes?.error ||
          'the service worker did not provide a ws->tls bridge (refused or timed out)'),
        'warn'
      );
      // nothing synced — the acceptance clears come back, same as the
      // gate failure above: a run that never opened its store cannot be
      // caught by the pending-move scan, so a scoped job's marks must
      // ride back here. Full 'sync'/'discard' and dry runs are no-ops
      // (dirsOfJob returns [] — the store is dir-level).
      reportUnsynced(job, dirsOfJob(job));
      return {started: true, reason: 'no-bridge'};
    }
    refHeld = true;
    mail = createClient({
      host: account.host,
      port: account.port,
      secure: account.secure,
      allowSelfSigned: account.allowSelfSigned,
      user: account.user,
      pass: account.pass,
      slug: account.slug,
      bridgeUrl: bridgeRes.url
    });
    // The account's stored hierarchy delimiter rides the job (the worker
    // and the scheduler tag it): the offscreen has no chrome.storage, and
    // without a seeded delimiter a run that dies before its survey
    // completes (survey's folder-not-found, a dead connection…) would
    // report its leftover dirs through the '/' default — "Zoo.Test"
    // spelled "Zoo/Test" to the worker's dirty store, a mark the next run
    // can never match. The engine's own survey refreshes per folder later.
    store = new MaildirStore(fs, account.slug,
      {delimiter: typeof account.delimiter === 'string' && account.delimiter
        ? account.delimiter
        : '/'});
    await store.open();
    // the tombstone watcher watches THIS account's dir while the session
    // runs (see the watcher block at the module top): the session object
    // is what delayed fs-event callbacks bind to
    liveEngines.clear();
    watchSession = beginWatchSession(store);
    if (job.kind === 'discard') {
      engineLog('discard', 'wiping the local copy…');
      const freed = await store.reset();
      engineLog('discard', `account dir removed (${freed} top-level entr${freed === 1 ? 'y' : 'ies'} freed)`);
      // the service worker stamps sync.lastSyncAt away (no chrome.storage here)
      broadcast({type: 'sync-synced', accountId: account.id, finishedAt: null});
      engineLog('discard', 'lastSyncAt handed to the service worker — press Sync for the full re-pull');
    }
    else if (job.kind === 'sync-dirs' || job.kind === 'dry-dirs') {
      // one session, one scoped sync per dir: each run reuses the
      // single-dir scoping (only: dir) and its own snapshot read — a
      // per-dir failure logs and moves on, the rest still sync. dry-dirs
      // is the merge-fused form of queued dry-dir jobs: survey-only.
      const dry = job.kind.startsWith('dry');
      // the ignore list applies here too: a queued job's dir that joined
      // the ignore list since it was marked dirty is skipped with its own
      // line, the rest still run
      const ignores = ignoresOf(job);
      const delim = typeof account.delimiter === 'string' && account.delimiter
        ? account.delimiter : '/';
      const dirs = [];
      for (const d of (job.dirs || []).filter(d =>
        typeof d === 'string' && d)) {
        if (isIgnoredFolder(d, ignores, delim)) {
          engineLog(dry ? 'dry' : 'sync',
            `dir "${d}" is on the ignore list — skipped`);
        }
        else {
          dirs.push(d);
        }
      }
      if (!dirs.length) {
        engineLog(dry ? 'dry' : 'sync', '(no dirs listed — nothing to sync)');
        return {started: true};
      }
      const failedDirs = [];   // member dirs to hand back to the dirty store
      for (const dir of dirs) {
        engineLog('system', `— ${label} · ${dir} —`, 'system');
        try {
          // an INBOX member dir filters like a full run (either INBOX
          // spelling); any other dir syncs bare. A dry run never calls
          // the finder — its apply phase does not run.
          const dirInbox = String(dir || '').toUpperCase() === 'INBOX';
          engine = createSync(mail, store, {
            account: `${account.user}@${account.host}`,
            log: engineLog,
            confirmPurge,
            confirmDropDirectory,
            pullBatch,
            pullQuantum,
            miningBatch,
            only: dir,
            ignores,
            route: dirInbox ? pullRouteOf(job, account) : null
          });
          liveEngines.add(engine);
          const {plan, summary} = await engine.run({dry});
          // collect this dir engine's routing audit + routed anchors for
          // the session-level audit broadcast and the sweep's exclusions
          try {
            auditEntries.push(...engine.auditEntries());
            for (const u of engine.routedInboxUids()) {
              routedAll.add(u);
            }
          }
          catch {}
          reportDelimiter(account, summary);
          engineLog('summary', summary);
          if (dry) {
            if (!plan.ops.length && !plan.conflicts.length) {
              engineLog('summary', '(nothing to do)');
            }
          }
          else if (summary.finishedAt && !summary.failed) {
            // clean member dir — the plain filter pass below handles it
          }
          else {
            failed++;
            failedDirs.push(dir);
          }
          // an INBOX member dir filters like every other non-interface
          // sync — kind-shimmed to the full-run filter pass over this
          // run's LANDED pulls (pull-time routing already placed the
          // routed ones: the pass sees only the unrouted leftovers);
          // a failed dir is filtered too ({dirty}): the received
          // messages match their filters even then (failure logs, never
          // fails the sync — see runPostSyncFilters)
          if (!dry) {
            await runPostSyncFilters({...job, kind: 'sync-dir', dir},
              store, account, engine.landedInboxUids(),
              {dirty: !(summary.finishedAt && !summary.failed),
                routed: engine.routedInboxUids(), auditPush});
          }
        }
        catch (e) {
          failed++;
          failedDirs.push(dir);
          engineLog('warn', `FAILED ${dir}: ` + (e?.stack || e), 'warn');
          // the dir's landed pulls are filtered nonetheless: a run that
          // threw mid-apply may have received several — and they must
          // match the filters anyway. Best-effort here: the pass can
          // never re-fail this catch.
          try {
            auditEntries.push(...(engine?.auditEntries?.() ?? []));
          }
          catch {}
          try {
            await runPostSyncFilters({...job, kind: 'sync-dir', dir},
              store, account, engine?.landedInboxUids?.() ?? null,
              {dirty: true, routed: engine?.routedInboxUids?.() ?? null,
                auditPush});
          }
          catch (e2) {
            engineLog('warn',
              'filter pass FAILED: ' + (e2?.stack || e2), 'warn');
          }
        }
      }
      // lastSyncAt is account-level: stamp it only when EVERY dir ran
      // clean, so a partial pass never looks like a completed account sync
      // (dry runs never stamp, and dry failures never count as real)
      if (dry) {
        if (failed) {
          engineLog('sync',
            `${failed} of ${dirs.length} dir(s) failed (dry run)`);
        }
      }
      else if (failed) {
        engineLog('sync',
          `${failed} of ${dirs.length} dir(s) failed — lastSyncAt left untouched`);
      }
      else {
        broadcast({
          type: 'sync-synced',
          accountId: account.id,
          finishedAt: Date.now()
        });
        engineLog('sync', 'lastSyncAt handed to the service worker');
      }
      if (!dry && failedDirs.length) {
        // the failed member dirs' acceptance clears are undone — they
        // resync on the dirty cadence (the pending-move scan below only
        // covers interlopers, not a dir whose run failed). Dry runs
        // never cleared marks, so they never re-mark either.
        reportUnsynced(job, failedDirs);
      }
    }
    else {
      const ignores = ignoresOf(job);
      const delim = typeof account.delimiter === 'string' && account.delimiter
        ? account.delimiter : '/';
      // a dir-scoped job whose target joined the ignore list since it was
      // submitted: no session at all (the survey guard inside the engine
      // is the second line of defence)
      if (only != null && isIgnoredFolder(only, ignores, delim)) {
        engineLog(job.kind.startsWith('dry') ? 'dry' : 'sync',
          `dir "${only}" is on the ignore list — nothing to sync`);
        return {started: true};
      }
      engine = createSync(mail, store, {
        account: `${account.user}@${account.host}`,
        log: engineLog,
        confirmPurge,
        confirmDropDirectory,
        pullBatch,
        pullQuantum,
        miningBatch,
        only,
        ignores,
        // the job's filter list routes INBOX pulls into their destination
        // Maildir WHILE they land (null for interface jobs: no filters ride
        // the sync interface's own buttons — see pullRouteOf)
        route: pullRouteOf(job, account)
      });
      liveEngines.add(engine);
      const dry = job.kind.startsWith('dry');
      const {plan, summary} = await engine.run({dry});
      // this engine's routing audit + routed anchors: the session-level
      // audit broadcast and the sweep's exclusions draw from both
      try {
        auditEntries.push(...engine.auditEntries());
        for (const u of engine.routedInboxUids()) {
          routedAll.add(u);
        }
      }
      catch {}
      reportDelimiter(account, summary);   // dry runs survey too — always fresh
      engineLog('summary', summary);
      if (dry) {
        if (!plan.ops.length && !plan.conflicts.length) {
          engineLog('summary', '(nothing to do)');
        }
      }
      else {
        if (summary.finishedAt && !summary.failed) {
          // the summary carries the snapshot's ISO lastSyncAt; broadcast
          // epoch ms like the sync-dirs path does, so the worker's
          // sync.lastSyncAt.<id> stamp has one format everywhere
          broadcast({
            type: 'sync-synced',
            accountId: account.id,
            finishedAt: Date.parse(summary.finishedAt) || Date.now()
          });
          engineLog('sync', 'lastSyncAt handed to the service worker');
        }
        // the mail client's syncs carry the filter list: pull-time routing
        // has already placed the new INBOX messages whose filters matched,
        // so this pass sees only the UNROUTED leftovers (a finder throw,
        // mostly) — on a failed run too ({dirty} narrates): it matches
        // exactly the pulls the run LANDED (post-apply arrivals included),
        // never the plan's leftovers — "received messages are filtered,
        // error or not"
        await runPostSyncFilters(job, store, account,
          engine.landedInboxUids(),
          {dirty: !(summary.finishedAt && !summary.failed),
            routed: engine.routedInboxUids(), auditPush});
        if (!(summary.finishedAt && !summary.failed)) {
          // the run failed: the dir's acceptance clear is undone — it
          // resyncs on the dirty cadence (a full 'sync' job re-marks
          // nothing: dirsOfJob returns [] for it). The failure rides the
          // terminal settled report too: a failed FULL run must not
          // settle 'ok' and wipe its own strikes.
          failed = 1;
          reportUnsynced(job, dirsOfJob(job));
        }
      }
    }
    // the self-healing sweep (non-dry, non-discard runs with a store):
    // re-filters every INBOX message that landed since the account's
    // sweep watermark — the safety net under every run that stranded
    // mail (bare jobs, a failed filter load, a killed run)
    await runSweep(job, store, account, routedAll, auditPush);
    // the state the store is left in decides the next resync: whatever
    // dirs still hold pending moves are reported dirty now (dry runs
    // include the survey's honest view, discard wipes the whole account)
    if (store && job.kind !== 'discard') {
      await reportPendingMoves(store, account, job);
    }
    // a scoped run with failed member dirs settles 'partial' (a full
    // run that failed settles plain 'failed' — no per-dir partials
    // there): the clean members count as done either way, the failed
    // ones ride back through reportUnsynced above
    return failed
      ? {started: true,
         reason: job.kind === 'sync-dirs' ? 'partial' : 'failed',
         failed}
      : {started: true};
  }
  catch (e) {
    engineLog('warn',
      'FAILED [' + (activeLabel || 'sync') + ']: ' + (e?.stack || e),
      'warn');
    // The job still settles — always. Best-effort last duties before the
    // teardown: the INBOX messages the dying run LANDED are filtered too
    // ("received messages are filtered, error or not" — engine may be
    // null before the run even started, and the pass's own gates keep a
    // dry/readless/interface job out), and whatever the pass renamed (or
    // the run otherwise left behind) is reported dirty so the worker's
    // scheduler re-arms the resync alarm. Nothing here may fail the
    // settle: both steps are guarded.
    try {
      auditEntries.push(...(engine?.auditEntries?.() ?? []));
      await runPostSyncFilters(job, store, account,
        engine?.landedInboxUids?.() ?? null,
        {dirty: true, routed: engine?.routedInboxUids?.() ?? null, auditPush});
      // the sweep rides the failure path too: whatever landed before the
      // death is swept exactly like a clean run's (a run with no store —
      // the gate or the bridge died first — sweeps nothing and leaves
      // the window untouched, so the next filtered run re-covers it)
      await runSweep(job, store, account, routedAll, auditPush);
      if (store && job.kind !== 'discard') {
        await reportPendingMoves(store, account, job);
      }
    }
    catch (e2) {
      engineLog('warn',
        'failure cleanup FAILED: ' + (e2?.stack || e2), 'warn');
    }
    // a session-level death: the dir job's acceptance clears come back
    // whole — over-marking a dir that did sync clean is safe (first
    // stamp wins, and a clean resync is self-terminating)
    reportUnsynced(job, dirsOfJob(job));
    return {started: true, reason: 'failed'};
  }
  finally {
    // the persistent filter audit + the run's log tail: the engine
    // document dies with its in-memory log, so the tail rides out here —
    // a run with no open panel is still reconstructable (see
    // data/sync/audit.mjs). Both are fire-and-forget: a delivery
    // failure must never disturb the teardown.
    try {
      if (auditEntries.length) {
        chrome.runtime.sendMessage({
          type: 'sync-route-audit',
          rid: job?.rid ?? null,
          accountId: job?.account?.id ?? null,
          slug: job?.account?.slug ?? null,
          kind: job?.kind ?? null,
          entries: auditEntries.slice(-200)
        }).catch(() => {});
      }
    }
    catch {}
    try {
      chrome.runtime.sendMessage({
        type: 'sync-run-log',
        rid: job?.rid ?? null,
        accountId: job?.account?.id ?? null,
        slug: job?.account?.slug ?? null,
        kind: job?.kind ?? null,
        lines: logs.slice(-120).map(l => ({ts: l?.ts, type: l?.type,
          cls: l?.cls, content: l?.content}))
      }).catch(() => {});
    }
    catch {}
    if (mail) {
      try {
        await mail.close();
      }
      catch {}
    }
    store = null;
    // the session is over: no watcher feed, no live engines
    endWatchSession(watchSession);
    liveEngines.clear();
    letBridgeSleep();
    // our ref is due back: the bridge drops after this (or stays for a
    // waitlist of other jobs still holding refs)
    if (refHeld) {
      chrome.runtime.sendMessage({
        type: 'bridge-release',
        key: 'sync'
      }).catch(() => {});
    }
    activeLabel = null;
  }
}

/**
 * The terminal per-job report: every job that actually ran settles
 * exactly once, with its rid, scope and outcome. The enqueue ack predates
 * the run, so this is the only message carrying HOW the job ended — the
 * scheduler counts full-run strikes/wipes from it (kind 'sync' only),
 * page trackers match their rid to unpin. Jobs never enqueued (a
 * Stop-window refusal, a bad request) and merged-away rids settle
 * nothing.
 */
function emitSettled(job, res) {
  const started = !!(res && res.started !== false);
  const reason = (res && res.reason) || null;
  const outcome = !started
    ? 'failed'                  // refused before it began (gate failure)
    : reason === 'partial'
      ? 'partial'               // scoped run: some member dirs failed
      : reason
        ? 'failed'              // no-bridge, session death, run failure
        : 'ok';
  broadcast({
    type: 'sync-job-settled',
    rid: job?.rid ?? null,
    kind: job?.kind ?? null,
    // the account rides as id/slug only — the password never broadcasts
    account: {id: job?.account?.id ?? null, slug: job?.account?.slug ?? null},
    dir: job?.dir ?? null,
    dirs: job?.dirs ?? null,
    outcome,
    reason
  });
}

/** the serial runner: one session at a time until the queue is empty */
async function scheduleDrain() {
  if (draining) {
    return;
  }
  draining = true;
  try {
    while (queue.length) {
      const job = queue[0];
      const left = queue.length;
      activeJob = job;
      engineLog('queue', `starting ${describeJob(job)} (1 of ${left})`);
      const res = await withSession(job);
      queue.shift();
      activeJob = null;
      emitJobs();
      // the run (and its filter pass) wrote into the account dir from
      // this invisible document — every open mail client needs the
      // heads-up to refresh its tree and reconcile its open folder
      if (!job.kind.startsWith('dry')) {
        broadcast({
          type: 'sync-refresh',
          accountId: job.account?.id ?? null,
          slug: job.account?.slug ?? null
        });
      }
      // the terminal report: the run is over, the outcome is known —
      // rid, kind, scope and how it ended (see emitSettled)
      emitSettled(job, res);
    }
  }
  catch (e) {
    engineLog('warn', 'queue drain FAILED: ' + (e?.stack || e), 'warn');
    queue.length = 0;
    emitJobs();
  }
  finally {
    activeJob = null;
    draining = false;
    updateBusy();
  }
  // idle → the shared document's close decision (/offscreen/manager.mjs
  // re-evaluates once no other module has work either)
  engineLog('queue', 'empty — sync is idle');
  broadcast({type: 'sync-close'});
  idleSync();
}

// ---------------------------------------------------------------- requests

function handleInit() {
  const isRunning = !!(draining || queue.length);
  return {
    ok: true,
    proto: PROTO,
    gen: BOOT_GEN,
    logs: logs.map(({i: seq, ts, type, content, cls}) =>
      ({seq, ts, type, content, cls, gen: BOOT_GEN})),
    running: isRunning,
    label: activeLabel,
    // the live run's structured identity (rid/account/kind/dir), so a
    // freshly opened panel (or a reloaded mail client reconstructing its
    // tracker) knows WHAT is syncing without parsing 'label'
    ...(isRunning ? scopeOf(activeJob) : {}),
    // the pending queue, rid included: pages that track a submitted run
    // (e.g. the mail client's background sync, whose state survives its
    // own reloads in chrome.storage.session) ask whether THEIR rid is
    // still queued — same shape as the sync-jobs broadcast
    items: queueShape(),
    granted: access.granted,
    reason: access.reason,
    raw: access.raw,
    checkedAt: access.at
  };
}

const acceptsJob = msg =>
  ['sync', 'dry', 'sync-dir', 'dry-dir', 'sync-dirs', 'dry-dirs',
    'discard'].includes(msg.kind) &&
  !!(msg.account && typeof msg.account === 'object' &&
     msg.account.host && msg.account.port && msg.account.user) &&
  (msg.kind !== 'sync-dirs' && msg.kind !== 'dry-dirs' || (
    Array.isArray(msg.dirs) && msg.dirs.length &&
    msg.dirs.every(d => typeof d === 'string' && d)));

/**
 * The engine has own-message dispatch replaced by the manager contract:
 * handle(msg) returns what the old listener used to respond() with
 * (synchronously, or a Promise), and the manager owns both chrome.* sides
 * (onMessage registration, 'sync-confirm' port registration via
 * onGatePort). Returning `undefined` means no ack was intended.
 *
 * @param {object} msg routed runtime message
 * @returns {object|undefined} the responder's payload where one existed
 */
function handle(msg) {
  switch (msg?.type) {
    case 'sync-ui-init':        // a panel opened: hand over the whole log var
      return handleInit();
    case 'sync-job': {          // routed here by the manager (worker → doc)
      if (stopping) {
        // Stop ran (or is running): the document is about to be torn down
        // and a job accepted now would die with it — unreported, while its
        // acceptance broadcast already cleared the caller's dirty marks.
        // No enqueue, NO acceptance broadcast: the marks survive and the
        // dirty cadence retries what Stop did not cover.
        engineLog('queue',
          `${describeJob(msg)} rejected — the engine is stopping`, 'warn');
        return {ok: true, started: false, reason: 'stopping'};
      }
      if (!acceptsJob(msg)) {
        engineLog('request',
          `rejected bad request: ${JSON.stringify(msg?.kind)} · ` +
          JSON.stringify(msg?.account), 'warn'
        );
        return {ok: true, started: false, reason: 'bad-request'};
      }
      enqueueJob(msg);
      // acceptance broadcast: the worker's dirty store clears AT
      // ACCEPTANCE, not at enqueue — a job the engine never received
      // (the offscreen document would not come up) or rejected above
      // keeps its marks, and the next dirty alarm retries it. Merged/
      // folded outcomes count as accepted too: a survivor or a covering
      // full run takes responsibility for the dirs either way. Sent from
      // HERE: a service worker never hears its own runtime messages, so
      // a worker-side broadcast could not reach its own dirty.mjs
      // listener. The account rides as id/slug only — the job's
      // password is never re-broadcast.
      broadcast({
        type: 'sync-request-accepted',
        rid: msg.rid ?? null,
        kind: msg.kind,
        account: {id: msg.account?.id, slug: msg.account?.slug},
        dir: msg.dir,
        dirs: msg.dirs
      });
      return {ok: true, started: true, queued: queue.length};
    }
    case 'sync-stop': {
      // the kill path: the current job is torn down WITH this document
      // (the worker closes it right after our ack); the queued ones are
      // dropped here. Every <sync-view> hears the goodbye. From here on
      // the engine refuses every further job (the Stop window guard).
      stopping = true;
      engineLog('kill',
        `sync stopped by the interface — ${queue.length} queued job(s) dropped`, 'warn'
      );
      // the queued dir jobs' acceptance clears are undone: their marks
      // come back so the dirty cadence re-picks them (a queued FULL job
      // cannot be re-marked — the store is dir-level; the full cadence
      // bounds that loss)
      for (const job of queue) {
        reportUnsynced(job, dirsOfJob(job));
      }
      queue.length = 0;
      if (pendingConfirm) {
        pendingConfirm.resolve(false);
      }
      // views re-enable their pinned buttons, and the goodbye line reaches
      // every panel before the doc dies (flush emits synchronously)
      emitJobs();
      flush();
      return {ok: true};
    }
    case 'sync-job-drop': {
      // drop ONE pending job by rid (the interface's queue list button);
      // the running job refuses — killing a live session is Stop's job
      const idx = queue.findIndex(job => job.rid === msg.rid && job !== activeJob);
      if (idx < 0) {
        const running = activeJob?.rid === msg.rid;
        return {ok: true, dropped: false,
          reason: running ? 'running' : 'not-queued'};
      }
      engineLog('queue',
        `${describeJob(queue[idx])} dropped from the queue by the interface`);
      // the dropped dir job's acceptance clear is undone: its marks come
      // back (a merged job's absorbed dirs included — they were cleared
      // when the job that absorbed them was accepted)
      const droppedJob = queue[idx];
      reportUnsynced(droppedJob, dirsOfJob(droppedJob));
      queue.splice(idx, 1);
      emitJobs();
      scheduleDrain();   // re-evaluates the close/idle decision on an
                         // emptied queue
      return {ok: true, dropped: true};
    }
    case 'sync-confirm': {      // legacy answer path (sendMessage; the live
      // path is the 'sync-confirm' port routed by the manager)
      if (pendingConfirm?.requestId === msg.requestId) {
        pendingConfirm.resolve(!!msg.ok, msg.value);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** idles the shared document's manager (/offscreen/manager.mjs) */
function idleSync() {
  globalThis.__offscreen?.idle?.('sync');
}

export {handle, onGatePort};

// Test surface: the queue-merge rules and the watcher's session-bound
// delivery are unit-testable under plain node (this module registers no
// chrome side effects beyond the import-time fs-event listener; nothing
// here runs without the manager routing traffic).
export const _test = {
  mergeQueue,
  /** replace the pending queue wholesale (the running job is untouched) */
  seedQueue(items) {
    queue.length = 0;
    queue.push(...items);
  },
  /** point the "in-flight run" the merge rules reason about */
  setActiveJob(job) {
    activeJob = job;
  },
  /** read-only view of the pending queue */
  peekQueue: () => queue.slice(),
  feedFsEvent,
  beginWatchSession,
  endWatchSession,
  /** run one job's session directly (the drain loop's own call) */
  withSession,
  /** the self-healing INBOX sweep driver (watermark semantics live here) */
  runSweep,
  /** test-only: replace the handle re-check (null restores the real one) */
  setGateOverride(fn) {
    gateOverride = fn;
  }
};

// prime the access state so a panel opening mid-queue sees a real verdict
rechecking().catch(() => {});

// audit.mjs — the persistent filter-routing audit (service-worker context).
//
// The engine document has no chrome.storage and its log dies with the
// document, so a run that misrouted (or failed to route) new INBOX mail
// used to leave NO trace behind. This module is the worker-side memory:
// the engine broadcasts its per-message routing decisions and log tail,
// the submitters record what each job actually carried, and everything
// lands in small ring buffers in chrome.storage.local that the options
// page's Filters tab renders.
//
// Three records:
//
//   run header  — what ONE submitted job carried: rid, kind, filter
//                 count (0 = the run runs unfiltered — the smoking gun
//                 behind "filters are not applied sometimes"), bare
//                 (the sync panel's own unfiltered submissions),
//                 the sweep watermark that rode along, and a note when
//                 the filter list itself failed to load. Recorded at
//                 submission time by the worker's forward and the
//                 scheduler's submitJob.
//
//   entries     — per-message decisions from one run: the landing-time
//                 router (moved/stop/self-target/no-match/unparseable/
//                 finder-throw/no-filters), the post-sync fallback pass
//                 and the INBOX sweep (their per-message events and
//                 summaries). Broadcast by the engine as
//                 'sync-route-audit' when the run settles.
//
//   run log     — the engine's last log lines per run ('sync-run-log'),
//                 so a run with no open panel is still reconstructable.
//
// Key layout in chrome.storage.local:
//   sync.filterAudit      → ring of the newest AUDIT_CAP records
//   sync.runLogs          → ring of the newest RUNLOGS_CAP run tails
//                           (RECORDED ONLY WHILE OPTED IN — the options
//                           page's 'Include run logs' switch,
//                           sync.runLogs.enabled, default off; a
//                           disabled gate DROPS the broadcast and
//                           touches nothing stored — deleting the tails
//                           is the options page's Clear logs button,
//                           the same explicit path the records use)
//   filter.sweepAt.<id>   → the account's sweep watermark (epoch ms),
//                           stamped from the engine's 'sync-sweep'
//                           broadcast and read back into every job
//
// Every call is fire-and-forget safe: a storage failure degrades to a
// dropped record, never a thrown error into the sync path.

'use strict';

const AUDIT_KEY = 'sync.filterAudit';
const AUDIT_CAP = 500;          // newest records kept
const RUNLOGS_KEY = 'sync.runLogs';
const RUNLOGS_ENABLED_KEY = 'sync.runLogs.enabled';
const RUNLOGS_CAP = 5;          // newest run tails kept
const RUNLOG_LINES = 120;       // log lines kept per run
const ENTRIES_CAP = 200;        // per-message entries kept per run

const sweepKey = id => 'filter.sweepAt.' + id;

async function readRing(key) {
  try {
    const res = await chrome.storage.local.get(key);
    const value = res?.[key];
    return Array.isArray(value) ? value : [];
  }
  catch {
    return [];
  }
}

async function writeRing(key, records, cap) {
  try {
    const trimmed = records.length > cap ? records.slice(records.length - cap) : records;
    await chrome.storage.local.set({[key]: trimmed});
  }
  catch {}
}

/** one run-level record: what a submitted job actually carried */
async function recordRun({rid = null, accountId = null, slug = null,
  kind = null, filterCount = 0, bare = false, sweepAt = 0,
  source = null, note = null} = {}) {
  const records = await readRing(AUDIT_KEY);
  records.push({
    ts: Date.now(),
    level: 'run',
    rid: rid ?? null,
    accountId: accountId ?? null,
    slug: slug ?? null,
    kind: kind ?? null,
    filterCount: Number(filterCount) || 0,
    bare: bare === true,
    sweepAt: Number(sweepAt) || 0,
    ...(source ? {source} : {}),
    ...(note ? {note} : {})
  });
  await writeRing(AUDIT_KEY, records, AUDIT_CAP);
}

/** the per-message decisions of one run (engine broadcast → storage) */
async function recordEntries({rid = null, accountId = null, slug = null,
  kind = null, entries = null} = {}) {
  if (!Array.isArray(entries) || !entries.length) {
    return;
  }
  const records = await readRing(AUDIT_KEY);
  for (const entry of entries.slice(-ENTRIES_CAP)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    records.push({
      ts: Number(entry.ts) || Date.now(),
      level: 'message',
      rid: rid ?? entry.rid ?? null,
      accountId: accountId ?? entry.accountId ?? null,
      slug: slug ?? entry.slug ?? null,
      kind: kind ?? entry.kind ?? null,
      uid: Number.isFinite(Number(entry.uid)) ? Number(entry.uid) : null,
      ...(entry.msgid ? {msgid: String(entry.msgid)} : {}),
      decision: String(entry.decision ?? entry.kind ?? 'unknown'),
      ...(entry.dest ? {dest: String(entry.dest)} : {}),
      ...(entry.filterNo != null ? {filterNo: Number(entry.filterNo)} : {}),
      ...(entry.subject ? {subject: String(entry.subject).slice(0, 80)} : {}),
      ...(entry.why ? {why: String(entry.why).slice(0, 200)} : {}),
      ...(entry.counted != null ? {counted: Number(entry.counted) || 0} : {}),
      ...(entry.source ? {source: String(entry.source)} : {})
    });
  }
  await writeRing(AUDIT_KEY, records, AUDIT_CAP);
}

/** the engine's log tail for one run (engine broadcast → storage).
 *  Recording is OPT-IN: the options page's 'Include run logs' switch
 *  (sync.runLogs.enabled, default off) gates it — tails are debug data,
 *  not bookkeeping. A closed gate DROPS the broadcast and leaves the
 *  stored ring alone: what a switch-off does NOT do is delete — the
 *  tails (like the records) leave only through the options page's Clear
 *  logs button, the user's explicit call. The read is fresh per call,
 *  like every other preference this extension consults. */
async function recordRunLog({rid = null, accountId = null, slug = null,
  kind = null, lines = null} = {}) {
  if (!Array.isArray(lines) || !lines.length) {
    return;
  }
  try {
    const res = await chrome.storage.local.get(RUNLOGS_ENABLED_KEY);
    if (res?.[RUNLOGS_ENABLED_KEY] !== true) {
      return;
    }
  }
  catch {}
  const runs = await readRing(RUNLOGS_KEY);
  // one tail per rid: a re-broadcast (a retry path) replaces the old one
  const index = runs.findIndex(r => r?.rid && r.rid === rid);
  const tail = {
    ts: Date.now(),
    rid: rid ?? null,
    accountId: accountId ?? null,
    slug: slug ?? null,
    kind: kind ?? null,
    lines: lines.slice(-RUNLOG_LINES).map(l => ({
      ts: Number(l?.ts) || Date.now(),
      type: String(l?.type ?? ''),
      cls: String(l?.cls ?? ''),
      content: String(l?.content ?? '').slice(0, 500)
    }))
  };
  if (index >= 0) {
    runs[index] = tail;
  }
  else {
    runs.push(tail);
  }
  await writeRing(RUNLOGS_KEY, runs, RUNLOGS_CAP);
}

/**
 * The account's sweep watermark (epoch ms), 0 when none is stored —
 * the engine treats 0 as "initialize the window on this run, sweep
 * nothing yet" so an upgrade never mass-moves old INBOX mail. Both id
 * spellings are accepted (the stamp is written under the registry id;
 * the slug fallback covers callers that only hold a slug).
 */
async function sweepWatermark(idOrSlug) {
  const key = String(idOrSlug ?? '').trim();
  if (!key) {
    return 0;
  }
  try {
    const res = await chrome.storage.local.get([sweepKey(key)]);
    const value = Number(res?.[sweepKey(key)]);
    if (Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  catch {}
  return 0;
}

/**
 * Deletes everything the audit box renders: the records ring (run
 * headers + per-message decisions) AND the run-log tails ring. The
 * sweep watermark (filter.sweepAt.<id>) is functional sync state, not a
 * log — untouched; so is the sync.runLogs.enabled switch. Returns the
 * deleted counts for the caller's status line (a failed read answers
 * zeros — the removal is what matters).
 */
async function clearLogs() {
  let records = 0;
  let tails = 0;
  try {
    const res = await chrome.storage.local.get([AUDIT_KEY, RUNLOGS_KEY]);
    records = Array.isArray(res?.[AUDIT_KEY]) ? res[AUDIT_KEY].length : 0;
    tails = Array.isArray(res?.[RUNLOGS_KEY]) ? res[RUNLOGS_KEY].length : 0;
  }
  catch {}
  await chrome.storage.local.remove([AUDIT_KEY, RUNLOGS_KEY]).catch(() => {});
  return {records, tails};
}

export {clearLogs, recordRun, recordEntries, recordRunLog, sweepWatermark};

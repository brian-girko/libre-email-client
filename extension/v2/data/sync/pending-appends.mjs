// pending-appends.mjs — ".pending-appends.json": messages THIS ENGINE
// APPENDed to the server during a run that never committed its snapshot.
//
// Why the list exists: an APPEND is dispatched before its canonical server
// copy is pulled, and a run that dies between the upload and the commit
// leaves the original local file on disk while the snapshot stays
// untouched. On the next run the landed copy is a fresh uid the snapshot
// does not know, so the classifier's local-born rule re-plans the upload —
// and apply's op order (append is tier 4, pull is tier 8) uploads the
// duplicate before the canonical copy arrives. The in-run facade never
// replays an ambiguous APPEND (client.mjs's replayDecision), but that guard
// cannot see across runs. The journal is the cross-run memory: written
// BEFORE the upload is dispatched (an interrupted run can never lose the
// record), it carries the message's content identity so the next run can
// verify which fresh server uid the append became and drop the local
// duplicate instead of re-uploading it.
//
// Identity works in two tiers. A message with a Message-ID header needs no
// journal entry for the common case — the survey's ENVELOPE carries the
// fresh uid's message-id, and the plan's identity matchers read it. But
// headerless mail has no ENVELOPE identity at all: the only way to prove a
// fresh uid is the landed copy is to download its raw and hash it
// (msgidOf's sha256-of-first-64KB fallback). So EVERY append is journaled,
// not just headerless ones: the entry is what authorizes forcing the
// mining pass on the next run, and it keeps the reconciliation uniform for
// the rare server whose ENVELOPE message-id does not round-trip through
// the local parser.
//
// Durability mirrors pending-pulls.mjs: the protection is only ever needed
// when something already went wrong (the run died mid-append), so a
// silently empty journal would drop the guard at exactly the wrong moment.
// Updates are serialized per account (Web Locks, with an in-process
// fallback) and committed through a same-directory temporary file plus
// rename, so readers never observe a partially written JSON document and
// concurrent writers cannot lose one another's entries. A missing file is
// an empty journal; an unreadable or malformed file is an error so a sync
// fails closed instead of re-uploading — the previous commit is retained
// as a known-good backup (.pending-appends.json.bak) and consulted before
// failing, so a damaged live file self-heals from the last good view.
//
// Entry shape: {folder, uidvalidity, msgid, at} — folder is the upload
// target; uidvalidity is that folder's SELECT value at append time, so a
// folder rebuild (uidvalidity change) retires the entry (uids are not
// comparable across the epoch line, and a resync may have wiped the copy);
// `msgid` is the appended message's content identity (parsed Message-ID,
// or "sha256:<hex>" for headerless mail — the same string msgidOf derives
// from the landed copy's raw, so the mined match is exact); `at` is the
// append timestamp (ISO). Entries are pruned by the engine at commit time:
// an entry is spent when its folder's snapshot was (re)written this run on
// the same epoch AND the committed snapshot now tracks its msgid (the
// appended copy was pulled and recorded). Everything else survives until a
// later run resolves it — a failed run's appends, a scoped run's appends
// in unsurveyed dirs, a landed copy a third party expunged mid-run.

'use strict';

export const FILE = '.pending-appends.json';
const BACKUP_FILE = '.pending-appends.json.bak';

const PENDING_APPENDS_VERSION = 1;
const localQueues = new Map();

/** normalize one raw entry; invalid shapes are dropped, never thrown */
export function pendingAppendEntry(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const folder = typeof raw.folder === 'string' && raw.folder ? raw.folder : null;
  const msgid = typeof raw.msgid === 'string' && raw.msgid ? raw.msgid : null;
  if (!folder || !msgid) {
    return null;   // an entry without an identity could never be reconciled
  }
  const uidvalidity = Number(raw.uidvalidity);
  return {
    folder,
    uidvalidity: Number.isFinite(uidvalidity) && uidvalidity > 0 ? uidvalidity : null,
    msgid,
    at: typeof raw.at === 'string' && raw.at ? raw.at : null
  };
}

/** the dedupe/lookup key of an entry */
export const appendKey = (folder, msgid) => `${folder}/${msgid}`;

function isMissing(error) {
  return error?.name === 'NotFoundError' ||
    /not found|no such file|\bENOENT\b/i.test(String(error?.message ?? error));
}

/** Web Locks are shared by extension pages; the promise queue is the
 *  fallback for tests and hosts without the API. */
function withJournalLock(accountPath, fn) {
  const name = `libre-email-v2:pending-appends:${accountPath}`;
  if (globalThis.navigator?.locks?.request) {
    return globalThis.navigator.locks.request(name, fn);
  }
  const previous = localQueues.get(accountPath) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  localQueues.set(accountPath, tail);
  return run.finally(() => {
    if (localQueues.get(accountPath) === tail) {
      localQueues.delete(accountPath);
    }
  });
}

/** parse + validate one journal file; null when the file is absent */
async function readJournalFile(fs, path) {
  let text;
  try {
    text = await fs.reader.readText(path);
  }
  catch (error) {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  }
  catch (error) {
    throw new Error(`invalid pending-append journal ${path}: ${error?.message || error}`);
  }
  if (!parsed || parsed.version !== PENDING_APPENDS_VERSION || !Array.isArray(parsed.entries)) {
    throw new Error(`invalid pending-append journal ${path}`);
  }
  return parsed.entries.map(pendingAppendEntry).filter(Boolean);
}

/**
 * Read the journal, recovering from the previous commit's backup when the
 * live file is absent or damaged (a crash between the backup rotation and
 * the rename leaves the live file missing with a good backup). Both views
 * damaged → throw: the sync fails closed rather than losing the guard.
 */
async function readPendingAppends(fs, accountPath) {
  let primary = null;
  let primaryError = null;
  try {
    primary = await readJournalFile(fs, accountPath + '/' + FILE);
  }
  catch (error) {
    primaryError = error;
  }
  if (primary) {
    return primary;
  }
  try {
    const recovered = await readJournalFile(fs, accountPath + '/' + BACKUP_FILE);
    if (recovered) {
      return recovered;
    }
  }
  catch {}
  if (primaryError) {
    throw primaryError;
  }
  return [];
}

/**
 * Atomic full rewrite: write a same-directory temporary file, rotate the
 * previous commit to the backup, rename the temp over the live file. If
 * the final rename fails the backup still holds the last-known-good view,
 * which the reader above recovers from.
 */
async function writePendingAppends(fs, accountPath, entries) {
  const target = accountPath + '/' + FILE;
  const backup = accountPath + '/' + BACKUP_FILE;
  const temp = `${target}.tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const text = JSON.stringify({version: PENDING_APPENDS_VERSION, entries}, null, 1);
  try {
    await fs.writer.write(temp, text, {quiet: true});
    try {
      await fs.writer.move(target, backup, {quiet: true});
    }
    catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
    await fs.writer.move(temp, target, {quiet: true});
  }
  catch (error) {
    try { await fs.writer.remove(temp, {quiet: true}); } catch {}
    throw error;
  }
}

/**
 * Reads the account's pending-append journal (<slug>/.pending-appends.json).
 * Missing → []; unreadable or malformed → throws (after the previous
 * commit's .bak failed to recover it) so callers cannot mistake a damaged
 * journal for no pending appends.
 * @param {object} fs an fs gateway facade ({reader, writer})
 * @param {string} accountPath the account dir, root-relative
 * @returns {Promise<object[]>} normalized entries
 */
export async function loadPendingAppends(fs, accountPath) {
  return withJournalLock(accountPath, () => readPendingAppends(fs, accountPath));
}

/**
 * Merges entries into the pending-append journal in one serialized
 * transaction (keyed by folder/msgid — a re-append of the same content
 * replaces the earlier entry: the fresh attempt's epoch and timestamp are
 * the truth).
 * @param {object[]} entries {folder, msgid, uidvalidity?, at?}
 * @returns {Promise<number>} entries merged
 */
export async function addPendingAppends(fs, accountPath, entries) {
  let merged = 0;
  await updateJournal(fs, accountPath, existing => {
    const byKey = new Map(existing.map(e => [appendKey(e.folder, e.msgid), e]));
    for (const raw of entries ?? []) {
      const entry = pendingAppendEntry(raw);
      if (!entry) {
        continue;
      }
      byKey.set(appendKey(entry.folder, entry.msgid), entry);
      merged++;
    }
    return {entries: [...byKey.values()], changed: true};
  });
  return merged;
}

/**
 * Removes journal entries in one serialized transaction. With no
 * predicate the whole list is cleared; with one, an entry the predicate
 * accepts is removed (the sync engine's commit-time prune keeps
 * everything it could not resolve).
 * @param {(entry: object) => boolean} [removeFn]
 * @returns {Promise<number>} entries removed
 */
export async function clearPendingAppends(fs, accountPath, removeFn = null) {
  let removed = 0;
  await updateJournal(fs, accountPath, existing => {
    const kept = removeFn ? existing.filter(e => !removeFn(e)) : [];
    removed = existing.length - kept.length;
    return {entries: kept, changed: removed > 0};
  });
  return removed;
}

/** Serialized read-modify-write. `update` returns {entries, changed}. */
async function updateJournal(fs, accountPath, update) {
  return withJournalLock(accountPath, async () => {
    const existing = await readPendingAppends(fs, accountPath);
    const result = await update(existing);
    const entries = (result?.entries ?? existing).map(pendingAppendEntry).filter(Boolean);
    if (result?.changed !== false) {
      await writePendingAppends(fs, accountPath, entries);
    }
    return entries;
  });
}

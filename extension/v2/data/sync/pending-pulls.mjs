// pending-pulls.mjs — ".pending-pulls.json": messages THIS ENGINE pulled
// from the server during a run that never committed its snapshot.
//
// Why the list exists: a half-done run leaves its pulled files on disk
// while the snapshot stays untouched (apply commits only on full success),
// so on the next run those files' uids are neither in the snapshot nor —
// after ANOTHER client deleted the mail on the server in the window — in
// the survey. The classifier's local-born rule ("uid neither on the server
// nor in the snapshot → APPEND") then mistakes the engine's own leftovers
// for mail born outside the sync cycle and re-uploads the deleted mail:
// the reported "the offline client pushed deleted emails back to the
// server" bug. The journal is the missing memory: written BEFORE each pull
// chunk's files land (an interrupted run can never lose the record), it
// lets the classifier drop the orphan copy instead — the server's
// deletion wins, exactly like the committed-record path.
//
// The file is a re-upload-prevention journal, not an optional cache: its
// protection is only ever needed when something already went wrong (the
// run died, the mail was deleted elsewhere), so a silently empty journal
// would drop the guard at exactly the wrong moment. Updates are serialized
// per account (Web Locks, with an in-process fallback) and committed
// through a same-directory temporary file plus rename, so readers never
// observe a partially written JSON document and concurrent writers cannot
// lose one another's entries. A missing file is an empty journal; an
// unreadable or malformed file is an error so a sync fails closed instead
// of re-uploading deleted mail — the previous commit is retained as a
// known-good backup (.pending-pulls.json.bak) and consulted before
// failing, so a damaged live file self-heals from the last good view.
//
// Entry shape: {folder, uid, uidvalidity, msgid?, at} — folder+uid is the
// primary identity, keyed by the folder whose UID space the uid belongs to
// (the SOURCE folder of a filter-routed landing included); uidvalidity is
// that folder's SELECT value at pull time, so a folder rebuild
// (uidvalidity change) retires every old entry — uids are not comparable
// across the epoch line; `at` is the pull timestamp (ISO). `msgid` (when
// known) is the pulled message's content identity: the classifier's
// orphan match verifies it against the file on disk before purging, so an
// unrelated replacement under the same folder/UID is never deleted as an
// orphan; entries from older journals without it vouch by
// folder+uid+uidvalidity alone. Entries are pruned by the engine at commit
// time — only the folders whose snapshot entry a run actually (re)wrote
// clear their records, and within those only the uids the committed
// snapshot now tracks; everything else (a failed run's pulls, a scoped
// run's arrivals in unsurveyed dirs, a uid a third party expunged mid-run)
// survives until a later run resolves it.

'use strict';

export const FILE = '.pending-pulls.json';
const BACKUP_FILE = '.pending-pulls.json.bak';

const PENDING_PULLS_VERSION = 1;
const localQueues = new Map();

/** normalize one raw entry; invalid shapes are dropped, never thrown */
export function pendingPullEntry(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const folder = typeof raw.folder === 'string' && raw.folder ? raw.folder : null;
  const uid = Number(raw.uid);
  if (!folder || !Number.isInteger(uid) || uid <= 0) {
    return null;
  }
  const uidvalidity = Number(raw.uidvalidity);
  return {
    folder,
    uid,
    uidvalidity: Number.isFinite(uidvalidity) && uidvalidity > 0 ? uidvalidity : null,
    msgid: typeof raw.msgid === 'string' && raw.msgid ? raw.msgid : null,
    at: typeof raw.at === 'string' && raw.at ? raw.at : null
  };
}

/** the dedupe/lookup key of an entry */
export const pullKey = (folder, uid) => `${folder}/${Number(uid)}`;

function isMissing(error) {
  return error?.name === 'NotFoundError' ||
    /not found|no such file|\bENOENT\b/i.test(String(error?.message ?? error));
}

/** Web Locks are shared by extension pages; the promise queue is the
 *  fallback for tests and hosts without the API. */
function withJournalLock(accountPath, fn) {
  const name = `libre-email-v2:pending-pulls:${accountPath}`;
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
    throw new Error(`invalid pending-pull journal ${path}: ${error?.message || error}`);
  }
  if (!parsed || parsed.version !== PENDING_PULLS_VERSION || !Array.isArray(parsed.entries)) {
    throw new Error(`invalid pending-pull journal ${path}`);
  }
  return parsed.entries.map(pendingPullEntry).filter(Boolean);
}

/**
 * Read the journal, recovering from the previous commit's backup when the
 * live file is absent or damaged (a crash between the backup rotation and
 * the rename leaves the live file missing with a good backup). Both views
 * damaged → throw: the sync fails closed rather than losing the guard.
 */
async function readPendingPulls(fs, accountPath) {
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
async function writePendingPulls(fs, accountPath, entries) {
  const target = accountPath + '/' + FILE;
  const backup = accountPath + '/' + BACKUP_FILE;
  const temp = `${target}.tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const text = JSON.stringify({version: PENDING_PULLS_VERSION, entries}, null, 1);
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
 * Reads the account's pending-pull journal (<slug>/.pending-pulls.json).
 * Missing → []; unreadable or malformed → throws (after the previous
 * commit's .bak failed to recover it) so callers cannot mistake a damaged
 * journal for no pending pulls.
 * @param {object} fs an fs gateway facade ({reader, writer})
 * @param {string} accountPath the account dir, root-relative
 * @returns {Promise<object[]>} normalized entries
 */
export async function loadPendingPulls(fs, accountPath) {
  return withJournalLock(accountPath, () => readPendingPulls(fs, accountPath));
}

/** Atomic full rewrite of .pending-pulls.json (previous commit kept as .bak). */
export async function savePendingPulls(fs, accountPath, entries) {
  const normalized = (entries ?? []).map(pendingPullEntry).filter(Boolean);
  return withJournalLock(accountPath, () => writePendingPulls(fs, accountPath, normalized));
}

/** Serialized read-modify-write. `update` returns {entries, changed}. */
export async function updatePendingPulls(fs, accountPath, update) {
  return withJournalLock(accountPath, async () => {
    const existing = await readPendingPulls(fs, accountPath);
    const result = await update(existing);
    const entries = (result?.entries ?? existing).map(pendingPullEntry).filter(Boolean);
    if (result?.changed !== false) {
      await writePendingPulls(fs, accountPath, entries);
    }
    return entries;
  });
}

// tombstones.mjs — ".tombstones.json": messages deleted LOCALLY that the
// sync engine must never re-add. Written at the moment of deletion (the
// client's purgeMessages records folder+uid+msgid before the file goes; the
// offscreen fs-event watcher persists removals it observes), consulted by
// the classifier before any pull is planned and by the pull writers before
// every write, and pruned by the engine at commit time.
//
// The file is a deletion journal, not an optional cache. A missing file is
// an empty journal; an unreadable or malformed file is an error so a sync
// fails closed instead of silently pulling mail the user deleted. Updates
// are serialized per account and written through a temporary file + rename,
// so concurrent client purges and sync cleanup cannot lose one another's
// entries and readers never observe a partially written JSON document.
//
// Entry shape: {folder, uid, msgid, at, uidvalidity?, approved?, foreign?}.
// folder+uid is the primary identity; msgid (the parsed Message-ID or the synthetic
// sha256 the snapshot itself uses) is the resync/move fallback. uidvalidity
// distinguishes a reused UID after a folder rebuild. approved records that
// the client already obtained an explicit permanent-delete confirmation,
// so the sync does not ask again and auto-decline a headless server purge.

'use strict';

export const FILE = '.tombstones.json';

const TOMBSTONES_VERSION = 1;
const localQueues = new Map();

/** normalize one raw entry; invalid shapes are dropped, never thrown */
export function tombstoneEntry(raw) {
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
    msgid: typeof raw.msgid === 'string' && raw.msgid ? raw.msgid : null,
    at: typeof raw.at === 'string' && raw.at ? raw.at : null,
    ...(Number.isInteger(uidvalidity) && uidvalidity > 0 ? {uidvalidity} : {}),
    ...(typeof raw.approved === 'boolean' ? {approved: raw.approved} : {}),
    ...(raw.foreign === true ? {foreign: true} : {})
  };
}

/** the dedupe/lookup key of an entry */
export const tombKey = (folder, uid) => `${folder}/${Number(uid)}`;

function isMissing(error) {
  return error?.name === 'NotFoundError' ||
    /not found|no such file|\bENOENT\b/i.test(String(error?.message ?? error));
}

/** Web Locks are shared by extension pages; the promise queue is the
 *  fallback for tests and hosts without the API. */
function withTombstoneLock(accountPath, fn) {
  const name = `libre-email-v2:tombstones:${accountPath}`;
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

async function readTombstones(fs, accountPath) {
  const target = accountPath + '/' + FILE;
  let text;
  try {
    text = await fs.reader.readText(target);
  }
  catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  }
  catch (error) {
    throw new Error(`invalid tombstone file ${target}: ${error?.message || error}`);
  }
  if (!parsed || parsed.version !== TOMBSTONES_VERSION || !Array.isArray(parsed.entries)) {
    throw new Error(`invalid tombstone file ${target}`);
  }
  return parsed.entries.map(tombstoneEntry).filter(Boolean);
}

async function writeTombstones(fs, accountPath, entries) {
  const target = accountPath + '/' + FILE;
  const temp = `${target}.tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const text = JSON.stringify({version: TOMBSTONES_VERSION, entries}, null, 1);
  try {
    await fs.writer.write(temp, text, {quiet: true});
    await fs.writer.move(temp, target, {quiet: true});
  }
  catch (error) {
    try { await fs.writer.remove(temp, {quiet: true}); } catch {}
    throw error;
  }
}

/**
 * Reads the account's tombstone list. Missing → []; unreadable/malformed →
 * throws so callers cannot mistake a damaged deletion journal for no
 * deletions.
 */
export async function loadTombstones(fs, accountPath) {
  return withTombstoneLock(accountPath, () => readTombstones(fs, accountPath));
}

/** Atomic full rewrite of .tombstones.json. */
export async function saveTombstones(fs, accountPath, entries) {
  const normalized = (entries ?? []).map(tombstoneEntry).filter(Boolean);
  return withTombstoneLock(accountPath, () => writeTombstones(fs, accountPath, normalized));
}

/** Serialized read-modify-write. `update` returns {entries, changed}. */
export async function updateTombstones(fs, accountPath, update) {
  return withTombstoneLock(accountPath, async () => {
    const existing = await readTombstones(fs, accountPath);
    const result = await update(existing);
    const entries = (result?.entries ?? existing).map(tombstoneEntry).filter(Boolean);
    if (result?.changed !== false) {
      await writeTombstones(fs, accountPath, entries);
    }
    return entries;
  });
}

// snapshot.mjs — ".sync-state.json": the last-known-good view of the server
// per account. This is the "K" the classifier diffs against; it stores, per
// folder, uidvalidity/uidnext and uid → {msgid, flags, size}. The msgid is
// the parsed Message-ID header, or a synthetic "sha256:<hex>" of the first
// 64KB of raw bytes when the header is missing/broken — either way it is a
// stable identity that survives a UID change caused by a server-side move.
//
// The file is rewritten ONLY at the end of a fully successful apply, so a
// crashed or interrupted run simply re-detects the same diffs next time.
//
// Durability: an empty snapshot is dangerous — with K = {} the classifier
// reads every locally-stored mail the server no longer lists as local-born
// and re-uploads it (the "deleted mail returns" bug), so a damaged file
// must never degrade to empty. Writes commit through a same-directory
// temporary file plus rename (readers never see a partial document), the
// previous commit is retained as a known-good backup
// (.sync-state.json.bak) and consulted when the live file is damaged, and
// updates are serialized per account (Web Locks, with an in-process
// fallback). A missing file is the clean start of a first sync; a file
// that is neither readable nor recoverable from the backup fails the sync
// closed. A WELL-FORMED snapshot of another schema version stays the
// documented fresh start (see the version 2 note below).
//
// version 2: flat maildir layout ("Archive.Test" instead of the nested
// "Archive/Test" tree). A version-1 snapshot is treated as unreadable — the
// next sync starts from empty "K" and re-pulls; the stale nested directory
// tree of a pre-flat account is not served by the flat layout (use the
// Discard local copy button to free it).

'use strict';

import PostalMime from '/core/parser/postal-mime.mjs';

const STATE_FILE = '.sync-state.json';
const BACKUP_FILE = '.sync-state.json.bak';
const SNAPSHOT_VERSION = 2;
const localQueues = new Map();

export function emptySnapshot() {
  return {
    version: SNAPSHOT_VERSION,
    lastSyncAt: null,
    folders: {} // folder name → {uidvalidity, uidnext, messages: {uid → entry}}
  };
}

function isMissing(error) {
  return error?.name === 'NotFoundError' ||
    /not found|no such file|\bENOENT\b/i.test(String(error?.message ?? error));
}

/** Web Locks are shared by extension pages; the promise queue is the
 *  fallback for tests and hosts without the API. */
function withSnapshotLock(accountPath, fn) {
  const name = `libre-email-v2:snapshot:${accountPath}`;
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

/**
 * Parse + validate one snapshot file's text.
 * @returns {object|null} the snapshot, or null for a WELL-FORMED file of
 *   another schema version (the documented fresh-start migration)
 * @throws when the text is not JSON or the document is malformed
 */
function parseSnapshot(text, path) {
  let snap;
  try {
    snap = JSON.parse(text);
  }
  catch (error) {
    throw new Error(`invalid snapshot file ${path}: ${error?.message || error}`);
  }
  if (snap && typeof snap === 'object' && !Array.isArray(snap) &&
      typeof snap.version === 'number' && snap.version !== SNAPSHOT_VERSION) {
    return null;   // e.g. the v1 → v2 flat-layout migration: fresh start
  }
  if (!snap || typeof snap !== 'object' || Array.isArray(snap) ||
      !snap.folders || typeof snap.folders !== 'object' || Array.isArray(snap.folders)) {
    throw new Error(`invalid snapshot file ${path}`);
  }
  return snap;
}

/**
 * The account's last-known-good server view, read through the fs gateway
 * (core/fs.mjs). A damaged or absent live file is recovered from the
 * previous commit's backup — an absent live file is either a first sync's
 * clean start or a crash between the backup rotation and the rename (the
 * backup decides); a stale snapshot is always safe (the next run
 * re-detects the diffs it spans), a silently empty one is not (K = {}
 * re-uploads mail the server deleted). A live file that is neither
 * readable nor recoverable from the backup throws, so a sync fails closed
 * instead of mistaking the loss of K for "no mail known". A WELL-FORMED
 * snapshot of another schema version stays the documented fresh start
 * (see the version 2 note above).
 * @param {object} fs an fs gateway facade (prepare()'s {reader, writer})
 * @param {string} accountPath the account dir, root-relative
 */
export async function loadSnapshot(fs, accountPath) {
  return withSnapshotLock(accountPath, async () => {
    let snap = null;        // a parsed, valid snapshot
    let freshStart = false; // well-formed, wrong version → documented reset
    let damaged = null;     // the live file's read/parse error
    try {
      snap = parseSnapshot(
        await fs.reader.readText(accountPath + '/' + STATE_FILE),
        accountPath + '/' + STATE_FILE);
      if (snap === null) {
        freshStart = true;
      }
    }
    catch (error) {
      if (!isMissing(error)) {
        damaged = error;
      }
    }
    if (snap !== null) {
      return snap;
    }
    if (freshStart) {
      return emptySnapshot();
    }
    try {
      const backup = parseSnapshot(
        await fs.reader.readText(accountPath + '/' + BACKUP_FILE),
        accountPath + '/' + BACKUP_FILE);
      if (backup !== null) {
        return backup;   // the next successful save heals the live file
      }
    }
    catch {}
    if (damaged) {
      throw damaged;
    }
    return emptySnapshot();   // neither file exists — a first sync
  });
}

/**
 * Atomic full rewrite of the account's .sync-state.json ('change' event):
 * the new content is written to a same-directory temporary file, the
 * previous commit is rotated to .sync-state.json.bak (the known-good
 * fallback of a later damaged load), then the temp is renamed over the
 * live file — if that rename fails, the backup holds the last-known-good
 * view. Serialized per account.
 */
export async function saveSnapshot(fs, accountPath, snap) {
  snap.lastSyncAt = new Date().toISOString();
  snap.version = SNAPSHOT_VERSION;
  return withSnapshotLock(accountPath, () => writeSnapshotFile(fs, accountPath, snap));
}

async function writeSnapshotFile(fs, accountPath, snap) {
  const target = accountPath + '/' + STATE_FILE;
  const temp = `${target}.tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writer.write(temp, JSON.stringify(snap, null, 1), {quiet: true});
    try {
      await fs.writer.move(target, accountPath + '/' + BACKUP_FILE, {quiet: true});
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

export function folderState(snap, folder) {
  return snap.folders[folder] ?? null;
}

export function setFolderState(snap, folder, {uidvalidity, uidnext}) {
  snap.folders[folder] = {
    uidvalidity: uidvalidity ?? null,
    uidnext: uidnext ?? null,
    messages: snap.folders[folder]?.messages ?? {}
  };
  return snap.folders[folder];
}

export function dropFolderState(snap, folder) {
  delete snap.folders[folder];
}

/** uid → entry map for a folder ({msgid, flags}) */
export function messagesOf(folderState) {
  return folderState?.messages ?? {};
}

/** msgid → uid index built from a folder's snapshot messages */
export function msgidIndex(folderState) {
  const idx = new Map();
  for (const [uid, entry] of Object.entries(messagesOf(folderState))) {
    if (entry?.msgid) {
      idx.set(entry.msgid, Number(uid));
    }
  }
  return idx;
}

// ------------------------------------------------------------ msgid helpers

/**
 * Stable identity of a raw RFC822 message, via the bundled raw mail parser.
 * Prefers the parsed Message-ID header; a synthetic "sha256:<hex>" over the
 * first 64KB only catches messages with a missing/broken header.
 * @param {Uint8Array} raw
 * @returns {Promise<string>}
 */
export async function msgidOf(raw) {
  try {
    const parsed = await PostalMime.parse(raw);
    if (parsed.messageId) {
      return parsed.messageId.trim();
    }
  }
  catch {}
  return 'sha256:' + await sha256hex(raw.subarray(0, Math.min(raw.length, 65536)));
}

const HEADER_LINE_RE = /^[A-Za-z0-9-]+:\s/;
const HEADER_SCAN_BYTES = 65536; // header stacks can exceed 8KB on real mail
const MBOX_SENTINEL_RE = /^From \S+( .*)?\n/;   // mbox wrapper line

/**
 * Is this raw bytes an email at all? Locally dropped files can be anything
 * (a .DS_Store lands straight in a Maildir's new/), so local-born mail is
 * validated BEFORE it is classified or uploaded. Deliberately cheap and
 * strict:
 *   1. structural: the payload must start with RFC822-style "Name: value"
 *      header lines and contain a blank line separating them from the body
 *      — binary junk and plain prose don't look like that. The separator is
 *      searched within the first 64KB (Google-routed mail routinely ships
 *      >8KB of Received/DKIM headers), capped so a headerless binary file
 *      can never force a full scan;
 *   2. parsed: postal-mime must parse it AND find a From address or a Date
 *      header — a file that only survives via msgidOf's sha256 fallback
 *      is not a message worth uploading.
 * @param {Uint8Array} raw
 * @returns {Promise<{ok: true, parsed: object} | {ok: false, reason: string}>}
 */
export async function validateMail(raw) {
  if (!raw?.length) {
    return {ok: false, reason: 'empty'};
  }
  const text = new TextDecoder('utf-8', {fatal: false})
    .decode(raw.subarray(0, Math.min(raw.length, HEADER_SCAN_BYTES)))
    .replace(/\r\n/g, '\n');
  let head = text;
  const mbox = MBOX_SENTINEL_RE.exec(head);
  if (mbox) {
    head = head.slice(mbox[0].length);
  }
  const blank = head.indexOf('\n\n');
  if (blank < 0 || !head.slice(0, blank).split('\n').some(l => HEADER_LINE_RE.test(l))) {
    return {ok: false, reason: 'no RFC822 header block at the start'};
  }
  let parsed;
  try {
    parsed = await PostalMime.parse(raw);
  }
  catch (e) {
    return {ok: false, reason: 'unparseable: ' + (e?.message || e)};
  }
  const hasDate = (parsed?.headers ?? []).some(h => (h.key ?? h.name ?? '') === 'date');
  if (!(parsed?.from?.address || hasDate)) {
    return {ok: false, reason: 'no From address and no Date header — not a message'};
  }
  return {ok: true, parsed};
}

async function sha256hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

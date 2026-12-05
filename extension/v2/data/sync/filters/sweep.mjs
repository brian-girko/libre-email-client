// sweep.mjs — the self-healing INBOX sweep.
//
// The automatic filter path used to evaluate each new email exactly ONCE:
// at the moment the sync run that pulled it landed it, with whatever
// filter list that one job carried. Any run that pulled mail without a
// working filter list (the sync panel's bare submissions, a failed
// chrome.storage read, a run killed between landing and the fallback
// pass) stranded matching mail in INBOX forever — no later run ever
// looked at it again, because it was no longer a "new pull". The manual
// filter run always worked, since it re-walks the whole dir.
//
// The sweep closes that hole structurally: it re-filters every INBOX
// message that landed since the account's sweep watermark (the local
// file's landing time — mtime — stands in for "when the engine saw it"),
// regardless of WHICH run landed it or what that run carried. Store-only
// by design like run.mjs: no chrome.*, the caller hands in the store.
//
// Watermark semantics (the engine drives them, see offscreen.mjs):
//
//   sinceMs === 0  — no watermark yet (first run after this feature
//                    ships, or the account is new): the engine
//                    INITIALIZES the window on that run and sweeps
//                    nothing — an upgrade must never mass-move old
//                    INBOX mail. From then on every landed message is
//                    inside the window until a successful filtered
//                    sweep advances the watermark.
//
//   no runnable filters carried (a bare job) — the candidates are
//                    counted and LEFT in the window (deferred): the
//                    next filtered run re-evaluates them. The watermark
//                    does not advance past unfiltered mail.
//
//   sweep ran      — the watermark advances to the sweep's start time
//                    (engine-side): anything landing after is routed by
//                    its own run's landing-time router, so the window
//                    stays small and each message is re-evaluated only
//                    while it is inside it.
//
// Recency is deliberately the FILE's mtime, not the message's Date
// header: the sweep is about "landed on this machine since", not "was
// sent since" — a delayed mailing-list delivery must still be swept.

'use strict';

import {runAllFilters} from './run.mjs';

/**
 * The account's INBOX dir as the mirror spells it (the server's own
 * spelling — most servers say INBOX, some say Inbox). null when the
 * mirror has no INBOX dir (never synced, or the account dir is gone).
 */
export async function findInboxDir(store) {
  try {
    const folders = await store.listFolders();
    return folders.find(n => String(n || '').toUpperCase() === 'INBOX') ?? null;
  }
  catch {
    return null;
  }
}

/**
 * One sweep pass over the account's INBOX mirror dir.
 * @param {MaildirStore} store the account's open local mirror
 * @param {object} opts
 * @param {string|null} [opts.dir] the INBOX dir's server spelling;
 *   found via findInboxDir when absent
 * @param {Array<object>} [opts.filters] the runnable filter list (the
 *   caller pre-filters disabled/legacy/ignored rows); empty = defer
 * @param {string|null} [opts.accountId] the mail's own account id
 * @param {number} [opts.sinceMs] the sweep watermark (epoch ms); 0 =
 *   nothing is a candidate (the engine initializes instead)
 * @param {Set<number>|null} [opts.excludeUids] uids whose routing THIS
 *   run already decided (the landing-time router's anchors) — the sweep
 *   never re-decides a decided message
 * @param {Function} [opts.filterNoOf] filterNoOf(filter) → 1-based
 *   position in the stored list ('of Filter N' lines)
 * @param {Function} [opts.log] log(content, cls)
 * @param {Function} [opts.onEvent] structured per-message hook (see
 *   runAllFilters) — the caller's audit feed
 * @returns {Promise<{dir: string|null, counted: number, candidates: number,
 *            matched: number, moved: number, kept: number,
 *            deferred: boolean}>} counted = messages inside the window
 *   (landed since the watermark, not excluded); deferred = true when
 *   counted > 0 but no runnable filters rode the job — the candidates
 *   stay in the window for the next filtered run
 */
export async function runInboxSweep(store, {
  dir = null, filters = [], accountId = null, sinceMs = 0,
  excludeUids = null, filterNoOf = null, log = () => {}, onEvent = null
} = {}) {
  const res = {dir: null, counted: 0, candidates: 0, matched: 0, moved: 0,
    kept: 0, deferred: false};
  const inbox = dir ?? await findInboxDir(store);
  if (!inbox) {
    return res;
  }
  res.dir = inbox;
  const listing = await store.listLocal(inbox).catch(() => null);
  if (!listing) {
    return res;
  }
  // candidates: the INBOX files that landed since the watermark — the
  // file's mtime is the landing time (a resync rewrite refreshes it,
  // which costs one harmless re-evaluation). Routing-excluded uids
  // (this run's landing-time anchors) are never re-decided.
  // A missing watermark (0) sweeps NOTHING: the engine initializes the
  // window on that run instead — an upgrade must never mass-move old
  // INBOX mail, and a standalone caller with no watermark gets the same
  // guarantee.
  const exclude = excludeUids instanceof Set ? excludeUids : null;
  const window = Number(sinceMs) > 0 ? Number(sinceMs) : null;
  if (window == null) {
    return res;
  }
  const uids = new Set();
  for (const [uid, entry] of listing.entries) {
    if (!Number.isFinite(uid) || (exclude && exclude.has(uid))) {
      continue;
    }
    let landedAt = null;
    try {
      const st = await store.fs.reader.stat(entry.path);
      landedAt = st?.exists && st.kind === 'file' ? st.lastModified : null;
    }
    catch {}
    if (window != null && (landedAt == null || landedAt < window)) {
      continue;
    }
    uids.add(uid);
  }
  res.counted = uids.size;
  if (!uids.size) {
    return res;
  }
  const list = (Array.isArray(filters) ? filters : []).filter(f => f &&
    f.enabled !== false && typeof f.query === 'string' &&
    (f.action === 'stop' || f.folder));
  if (!list.length) {
    // unfiltered run (or nothing runnable): the window stays open —
    // the next filtered run re-evaluates everything in it
    res.deferred = true;
    return res;
  }
  const out = await runAllFilters(store, {
    dir: inbox,
    filters: list,
    accountId,
    onlyUids: uids,
    dry: false,
    filterNoOf,
    log,
    onEvent
  });
  res.candidates = out.candidates;
  res.matched = out.matched;
  res.moved = out.moved;
  res.kept = out.kept;
  return res;
}

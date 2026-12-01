import './components/list-view.js';
import {getMailApi} from './mail.mjs';
import {getPref, setPref} from './prefs.mjs';
import {enqueue, uidBusy} from './jobs.mjs';
import {currentDirs} from './dirs.mjs';
import {writeFiles} from '/core/native/native-client.mjs';
import {STAR_COLORS, starFlagOps} from './star-colors.mjs';
import {SORT_MODES, flattenThreads, orderRows, rowKey} from './list-order.mjs';
import * as counters from './counters.mjs';
import * as logger from './logger.mjs';

let el = null;
let accountId = null;
let dirName = null;
let loadToken = 0;
// AbortController of the local search currently scanning the maildir. A
// newer view action (another search, a folder load, a background sync)
// supersedes it: cancel the scan instead of letting it keep burning disk
// reads and postal-mime parses in the background.
let searchAbort = null;

function stopSupersededSearch() {
  searchAbort?.abort();
  searchAbort = null;
}
let page = 0;
let pageSize = 50;
let totalPages = 1;

const TRASH_NAMES = ['Trash', 'Deleted Messages', 'Deleted Items'];
const ARCHIVE_NAMES = ['Archive', 'Archives'];
const SPAM_NAMES = ['Junk', 'Spam', 'Junk E-mail', 'Junk Mail', 'Suspicious'];

// bulk-move targets: common names (no server special-use attributes exist)
const MOVE_TARGETS = {
  trash: {names: TRASH_NAMES, label: 'trash'},
  archive: {names: ARCHIVE_NAMES, label: 'archive'},
  spam: {names: SPAM_NAMES, label: 'spam/junk'}
};

function findSpecialDir(dirs, spec) {
  const byName = dirs.find(d => spec.names.some(n => String(d.name).toLowerCase() === n.toLowerCase()));
  return byName ? byName.name : null;
}

function messageCountLabel(count) {
  return count + ' message' + (count === 1 ? '' : 's');
}

// ---- background actions (jobs) ----

function folderTotals(threads) {
  let unread = 0;
  let total = 0;
  for (const t of Array.isArray(threads) ? threads : []) {
    unread += Number(t.unread) || 0;
    total += Number(t.count) || 0;
  }
  return {unread, total};
}

// Forced move (trash/archive/spam/move). Nothing is hidden up front: the
// rows stay visible while the move runs for real through the jobs queue, and
// the folder re-renders from the local copy once the file renames land.
// Failures surface as a job error — no rollback to undo. `force` skips the
// uidBusy guard: follow-ups enqueued from inside a running save job target
// uids the save already owns (they were busy-filtered when it was created).
async function queueMove(id, name, uids, target, label, doneLabel, {force = false} = {}) {
  if (target === name) {
    el.status('Messages are already in ' + target);
    return;
  }
  const picked = uids.map(Number);
  const candidates = force ? picked : picked.filter(uid => !uidBusy(id, uid));
  if (!candidates.length) {
    return;
  }
  enqueue({
    accountId: id,
    kind: 'move',
    label,
    doneLabel,
    uids: candidates,
    run: api => api.moveTo(candidates, target, name)
  });
}

// ---- native "Actions" override (options > Actions) ----

// The override keys live in their own namespace (written by
// options/index.mjs) — no ui.* prefix like prefs.mjs keys.
async function actionOverride(action) {
  const key = name => 'override.' + action + '.' + name;
  const res = await chrome.storage.local.get({
    [key('enabled')]: false,
    [key('path')]: '',
    [key('delete')]: false
  });
  return res[key('enabled')] && res[key('path')]
    ? {path: String(res[key('path')]), remove: !!res[key('delete')]}
    : null;
}

// Permanent local delete of already-trashed mail: one warning, then the
// files go. The sync engine replays the removals as server purges at the
// next sync (gated by sync's own purge confirm). When `warned` is set the
// dialog has already been answered (post-save purge paths) — this is also
// the "remove originals" step of the native save override, inside the trash
// folder and out (outside it the save is the only copy that matters).
// `force` skips the uidBusy guard for those in-job follow-ups.
function queuePurge(id, folder, uids, label, warned = false, force = false) {
  const picked = uids.map(Number);
  const candidates = force ? picked : picked.filter(uid => !uidBusy(id, uid));
  if (!candidates.length) {
    return;
  }
  if (!warned) {
    el.confirmPurge(candidates.length, label).then(ok => {
      if (ok) {
        queuePurge(id, folder, uids, label, true);
      }
    });
    return;
  }
  enqueue({
    accountId: id,
    kind: 'purge',
    label: 'Deleting ' + messageCountLabel(candidates.length) + ' permanently',
    doneLabel: 'Deleted ' + messageCountLabel(candidates.length) + ' permanently',
    uids: candidates,
    run: api => api.purgeMessages(candidates, folder, {approveServerDelete: true})
  });
}

// Native save job: the raw RFC822 of every uid is written through the
// native host into the configured directory (the sandbox picks
// collision-free names). Row-level failures are tagged onto their rows;
// `finalize` decides what happens to the originals once the writes land.
// The selection is processed in bounded count/byte chunks: reading AND
// base64-encoding the whole selection into one IPC message pinned every
// byte in memory at once and sent one oversized postMessage — each batch
// here is released before the next is read.
const SAVE_CHUNK_MESSAGES = 8;
const SAVE_CHUNK_BYTES = 8 * 1024 * 1024;

function queueNativeSave(id, sourceFolder, dir, uids, finalize) {
  const candidates = uids.map(Number).filter(uid => !uidBusy(id, uid));
  if (!candidates.length) {
    return;
  }
  enqueue({
    accountId: id,
    kind: 'save',
    label: 'Saving ' + messageCountLabel(candidates.length) + ' to disk',
    doneLabel: 'Saved ' + messageCountLabel(candidates.length) + ' to disk',
    uids: candidates,
    run: async api => {
      const savedUids = [];
      for (let i = 0; i < candidates.length;) {
        const batch = [];
        let bytes = 0;
        while (i < candidates.length && batch.length < SAVE_CHUNK_MESSAGES) {
          const uid = candidates[i++];
          batch.push({uid, dir, name: uid + '.eml', data: await api.readFile(uid, sourceFolder)});
          bytes += batch[batch.length - 1].data.byteLength;
          if (bytes >= SAVE_CHUNK_BYTES) {
            break;
          }
        }
        const {results} = await writeFiles(batch);
        results.forEach((result, j) => {
          if (result?.ok) {
            savedUids.push(batch[j].uid);
          }
          else {
            el.markRowError(sourceFolder, [batch[j].uid], result?.error || 'write failed');
          }
        });
      }
      if (savedUids.length && finalize) {
        await finalize(savedUids, api);
      }
      if (savedUids.length < candidates.length) {
        el.status('Saved ' + messageCountLabel(savedUids.length) + ' — the rest failed', true);
      }
    }
  });
}

// The override truth for one press of trash/archive/spam: save the raw
// messages to the configured directory, then remove the originals. Inside
// the matching folder the originals are already "done" for this action, so
// the ask only offers the purge (the 'move' choice is meaningless there —
// the rows already sit in the target). Outside it the "remove originals"
// step is a purge in both forms (delete checkbox, or the post-save ask's
// Delete): the copies on disk are the keepsake, so the maildir files go now
// and the sync engine replays the removals as server purges at the next
// sync. force is required — the save job still owns these uids while its
// finalize runs inside it.
async function runOverrideAction(id, name, uids, token, override, spec) {
  const target = findSpecialDir(currentDirs(id), spec);
  const inTarget = target === name;
  if (inTarget) {
    queueNativeSave(id, name, override.path, uids, async savedUids => {
      if (override.remove) {
        queuePurge(id, name, savedUids, name, true, true);
      }
      else {
        const choice = await el.askAfterSave(savedUids.length, name, {move: false});
        if (choice === 'deleted') {
          queuePurge(id, name, savedUids, name, true, true);
        }
      }
    });
    return;
  }
  queueNativeSave(id, name, override.path, uids, async savedUids => {
    if (override.remove) {
      queuePurge(id, name, savedUids, name, true, true);
    }
    else {
      const choice = await el.askAfterSave(savedUids.length, spec.label, {move: !!target});
      if (choice === 'deleted') {
        queuePurge(id, name, savedUids, name, true, true);
      }
      else if (choice === 'move' && target) {
        queueMove(
          id, name, savedUids, target,
          `Moving ${messageCountLabel(savedUids.length)} to ${target}`,
          `Moved ${messageCountLabel(savedUids.length)} to ${target}`,
          {force: true}
        );
      }
    }
  });
}

// The no-override press. Outside the trash folder the action moves to it
// (default); inside it the originals are already trash, so the action
// degenerates to a purge.
async function runTrashAction(id, name, uids, token, trashDir) {
  const count = uids.length;
  if (trashDir === name) {
    await queuePurge(id, trashDir, uids, trashDir);
    return;
  }
  await queueMove(
    id, name, uids, trashDir,
    `Moving ${messageCountLabel(count)} to ${trashDir}`,
    `Moved ${messageCountLabel(count)} to ${trashDir}`,
  );
}

// Flag change (mark-read/unread, star): the style toggles immediately and is
// reconciled by the folder re-render that follows the op's fs-event (the
// router's debounced mails-view delta). No counter prediction: the tree
// badges + title update when the reconcile runs. Quiet jobs render no bar
// line (auto mark-read on open). `folder` is the messages' OWN folder —
// search results (and every row) carry it, so the op never falls back to
// the mutable "currently open folder" slot.
function queueFlag(id, folder, uids, addFlags, removeFlags, label, doneLabel = label, quiet = false) {
  if (!id || !folder || !Array.isArray(uids) || !uids.length) {
    return;
  }
  const list = uids.map(Number);
  el.applyFlags(folder, list, addFlags, removeFlags);
  enqueue({
    accountId: id,
    kind: 'flags',
    label,
    doneLabel,
    quiet,
    uids: list,
    run: api => api.setFlags(list, addFlags, removeFlags, folder),
    // only the instant style revert on failure/cancel; no counter ops
    rollback: () => el.applyFlags(folder, list, removeFlags, addFlags)
  });
}

async function runMoveDirAction(action, id, name, uids, token) {
  const count = uids.length;
  const spec = MOVE_TARGETS[action];
  if (!spec) {
    return;
  }
  const override = await actionOverride(action);
  if (stale(token)) {
    return;
  }
  if (override) {
    // the override replaces the whole action: save locally, then drop the
    // originals — no local target folder is required at all
    await runOverrideAction(id, name, uids, token, override, spec);
    return;
  }
  let target = findSpecialDir(currentDirs(id), spec);
  if (!target) {
    const api = await getMailApi(id);
    if (stale(token)) {
      return;
    }
    const dirs = await api.listDirs();
    if (stale(token)) {
      return;
    }
    target = findSpecialDir(dirs, spec);
  }
  if (!target) {
    throw new Error('No ' + spec.label + ' folder found locally');
  }
  if (action === 'trash') {
    await runTrashAction(id, name, uids, token, target);
    return;
  }
  await queueMove(
    id, name, uids, target,
    `Moving ${messageCountLabel(count)} to ${target}`,
    `Moved ${messageCountLabel(count)} to ${target}`,
  );
}

async function runMovePickerAction(id, name, uids, token) {
  const api = await getMailApi(id);
  if (stale(token)) {
    return;
  }
  const dirs = await api.listDirs();
  if (stale(token)) {
    return;
  }
  // modal folder picker; null = cancelled
  const target = await el.askDestination(dirs, {current: name, count: uids.length});
  if (!target || stale(token)) {
    return;
  }
  const count = uids.length;
  await queueMove(
    id, name, uids, target,
    `Moving ${messageCountLabel(count)} to ${target}`,
    `Moved ${messageCountLabel(count)} to ${target}`,
  );
}

async function readPageSize() {
  const res = await chrome.storage.local.get({'ui.mailPageSize': 50});
  const n = Number(res['ui.mailPageSize']);
  return Number.isInteger(n) && n >= 1 && n <= 500 ? n : 50;
}

// apply persisted view prefs (sort order, flagged-on-top, unread-only,
// conversations vs single messages) to the host state and the component.
// The host owns ordering and pagination (orderRows/flattenThreads below);
// the component renders the page it is given. `syncingPrefs` mutes the
// change-event listeners while the values are being restored (a change
// event fired during restore must not render stale rows mid-load).
let view = {sortMode: '', flaggedOnTop: false, unreadOnly: false, threadMode: true};
let syncingPrefs = false;

async function applyViewPrefs() {
  const [sort, flaggedTop, unreadOnly, threadMode] = await Promise.all([
    getPref('mailSort', ''),
    getPref('mailFlaggedTop', false),
    getPref('mailUnreadOnly', false),
    getPref('mailThreadMode', true)
  ]);
  view = {
    sortMode: SORT_MODES.includes(sort) ? sort : '',
    flaggedOnTop: !!flaggedTop,
    unreadOnly: !!unreadOnly,
    threadMode: threadMode !== false
  };
  syncingPrefs = true;
  try {
    el.sortMode = view.sortMode;
    el.unreadOnly = view.unreadOnly;
  }
  finally {
    syncingPrefs = false;
  }
}

// active search state; null = normal folder view. Latched at the START of
// runSearch — not after the results land: while the first scan is still
// running, isSearching() must already be true (a background sync must not
// supersede the scan) and clearSearch()/Escape must see it (and cancel it).
let search = null; // {query, scope, dir}

// True while search results (not the folder) are shown.
function isSearching() {
  return search !== null;
}

// Leave search mode and redraw the normal folder view. Since the state is
// latched at search start, this also cancels a still-running scan: load()
// bumps the token and aborts the scan's controller.
async function clearSearch() {
  if (!search || !accountId || !dirName) {
    return;
  }
  await load(accountId, dirName);
}

// The rows the current page shows, taken from the ordered folder.
let lastRows = [];

// The full folder (or search results): every conversation of the last read,
// unordered here — ordering applies per render so pref changes are instant.
let lastThreads = [];

// True only while the view holds rows of the CURRENT folder/search: set at
// the start of a load/search (so a mid-read pref toggle cannot repaint the
// previous folder's rows over a loading or error state) and on every
// successful render.
let listReady = false;

// Folder-wide view ordering: flat mode reshapes conversations into
// per-message rows first, then the unread-only filter, the flagged-on-top
// partition and the active sort apply (list-order.mjs).
function orderedRows() {
  const rows = view.threadMode ? lastThreads : flattenThreads(lastThreads);
  return orderRows(rows, view);
}

// Order first, paginate second: the whole folder (or search result set) is
// sorted, then the page slices out of the ordered list. Threaded mode pages
// by conversations, flat mode by messages; unread-only shrinks the pool
// before both. A sort/filter change keeps the page number (clamped to the
// last page); only its contents move with the new order.
function render({sync = false, anchor = null} = {}) {
  const rows = orderedRows();
  // Order first, paginate second — folders AND search results alike: a
  // broad search used to build one DOM node per result, which froze the
  // page on big result sets. The pager now slices search results too
  // (gotoPage re-renders from memory — no re-query, no re-order).
  const total = rows.length;
  totalPages = Math.max(1, Math.ceil(total / pageSize));
  // anchor: after a background reconcile, deeper pages stay pinned to the
  // row that headed the view before (wherever the reorder ranked it) — no
  // rows re-derived underneath a reading user. The live first page just
  // slides with the order: new mail lands where the sort ranks it.
  if (anchor && anchor.page > 0 && anchor.key > 0) {
    const index = rows.findIndex(row => rowKey(row) === anchor.key);
    if (index >= 0) {
      page = Math.min(Math.floor(index / pageSize), totalPages - 1);
    }
  }
  if (page >= totalPages) {
    page = totalPages - 1;
  }
  if (page < 0) {
    page = 0;
  }
  lastRows = rows.slice(page * pageSize, (page + 1) * pageSize);
  if (sync) {
    el.sync(lastRows);
  }
  else {
    el.build(lastRows);
  }
  el.setPager({page, pageSize, total});
  listReady = true;
}

// Re-order + re-page from memory after a pref change. A no-op while the
// view does not hold current rows (loading, error, nothing loaded) so a
// toolbar/dialog toggle can never repaint stale rows or clobber an error.
function rerender() {
  if (!listReady) {
    return;
  }
  render();
}

// Threads grouped locally per folder read (threads.mjs). refresh: re-reads
// the folder from the disk truth (no caching anywhere).
async function load(id, name, {refresh = false} = {}) {
  const token = ++loadToken;
  stopSupersededSearch();
  const folderChanged = id !== accountId || name !== dirName;
  if (folderChanged) {
    page = 0;
    // a new folder starts without the previous folder's selection filter
    el.clearFilter();
  }
  accountId = id;
  dirName = name;
  // a folder/account change invalidates the running search; the view no
  // longer holds current rows until this read renders
  search = null;
  listReady = false;
  el.loading();
  if (!accountId || !name) {
    el.error('No directory selected');
    return;
  }
  try {
    const api = await getMailApi(accountId);
    if (token !== loadToken) {
      return;
    }
    const pageSizePref = await readPageSize();
    if (token !== loadToken) {
      return;
    }
    pageSize = pageSizePref;
    await applyViewPrefs();
    if (token !== loadToken) {
      return;
    }
    const status = await api.openDir(name);
    if (token !== loadToken) {
      return;
    }
    let threads;
    try {
      // the first read of a big folder parses every header slice — the view
      // shows a progress dialog once the parse count is worth waiting for.
      // A superseded read (a newer load raced it) neither paints progress
      // nor closes the winner's dialog. The folder rides along explicitly —
      // the read binds to `name`, never to the api's mutable open slot.
      threads = await api.listThreads({folder: name, refresh, onProgress: p => {
        if (token === loadToken) {
          el.progress(p);
        }
      }});
    }
    finally {
      if (token === loadToken) {
        el.progressDone();
      }
    }
    if (token !== loadToken) {
      return;
    }
    lastThreads = threads;
    counters.reconcile(accountId, name, folderTotals(threads));
    render();
  }
  catch (e) {
    if (token !== loadToken) {
      return;
    }
    el.error(e?.message || String(e));
  }
}

// Background sync: reconcile the open folder with the maildir IN PLACE —
// remove the rows of deleted mail, add the new ones, patch read/unread and
// other flag state on the surviving rows — instead of reloading the view.
// The read itself is a delta (`api.listThreadsDelta()`): a filenename sweep
// diffed against the folder's cached rows, so a run that moved nothing
// costs nothing — no re-read of headers, no render, no counter churn.
// The delta read is a proposal: its reconciled rows install on commit()
// only, called here after the token check — a sync superseded mid-read
// discards its result and leaves the cache for the winner to re-diff.
// The read keeps the same validation the old openDir() call served:
// a folder whose mirror is gone raises 'no such mailbox' (err.code 'mirror'),
// so a deleted folder shows the status note instead of a silently empty list.
async function sync(id, name) {
  if (!id || !name || id !== accountId || name !== dirName || search) {
    return;
  }
  const token = ++loadToken;
  stopSupersededSearch();
  try {
    const api = await getMailApi(id);
    if (token !== loadToken) {
      return;
    }
    const {threads, changed, commit} = await api.listThreadsDelta({folder: name});
    if (token !== loadToken || !changed) {
      // A superseded token must NOT commit: the newer sync/load re-diffs the
      // same disk truth (the cache was left untouched) and renders it —
      // committing here would advance the cache past the diff and leave
      // nothing for the winner to reconcile (the stale-row-until-refresh
      // race). The !changed case has nothing to install anyway (commit null).
      if (changed) {
        console.log('[list] folder sync superseded mid-read — left uncommitted ' +
          'for the newer read');
      }
      return;   // the winning read re-diffs the same disk truth and renders it
    }
    commit();   // only the read holding the newest token installs its rows
    lastThreads = threads;
    counters.reconcile(accountId, name, folderTotals(threads));
    // anchor the page on the row that heads the view now (page>0 only —
    // see render()); the in-place reconcile keeps selection and scroll
    const anchor = lastRows.length ? {page, key: rowKey(lastRows[0])} : null;
    render({sync: true, anchor});
  }
  catch (e) {
    if (token !== loadToken) {
      return;
    }
    // A sync failure must not wipe the current view; surface it in the status
    // note and let the next action retry.
    console.warn('folder sync failed', e);
    el.status('Sync failed: ' + (e?.message || String(e)), true);
  }
}

// Light refresh of the currently open folder, without a folder change: the
// list is reconciled in place (see sync). A no-op when search results are
// shown or nothing is selected.
function syncCurrent() {
  return sync(accountId, dirName);
}

// Run a local search over the maildir and render the (threaded) results in
// place of the folder list. scope 'all' searches every folder of the account.
async function runSearch(id, name, query, scope) {
  const token = ++loadToken;
  stopSupersededSearch();
  const controller = new AbortController();
  searchAbort = controller;
  accountId = id;
  dirName = name;
  page = 0;   // a new query starts on its first page
  // latch the search state BEFORE the scan runs (see the declaration): a
  // failed scan keeps it latched, so the error screen's Retry re-runs the
  // search and Escape/clearSearch can still leave it for the folder view
  search = {query, scope};
  el.loading();
  try {
    const api = await getMailApi(id);
    if (token !== loadToken) {
      return;
    }
    // make sure the folder is open so reads/actions stay bound to it
    await api.openDir(name);
    if (token !== loadToken) {
      return;
    }
    const all = scope === 'all';
    listReady = false;
    let results;
    try {
      // an all-folders search hydrates every folder (first run indexes the
      // whole account) — same progress dialog as the folder load
      results = await api.search({dir: name, query, allFolders: all,
        signal: controller.signal,
        onProgress: p => {
          if (token === loadToken) {
            el.progress(p);
          }
        }});
    }
    finally {
      if (token === loadToken) {
        el.progressDone();
      }
    }
    if (token !== loadToken) {
      return;
    }
    searchAbort = null;   // completed — nothing left to cancel
    search = {query, scope};
    await applyViewPrefs();
    lastThreads = results;
    render();
    el.status(
      results.length
        ? `Search "${query}" — ${results.length} ${all ? 'threads in all folders' : 'conversations in ' + name}`
        : `No results for "${query}"`,
    );
  }
  catch (e) {
    if (token !== loadToken) {
      return;
    }
    el.error(e?.message || String(e));
  }
}

// Page changes slice out of the already-ordered folder (render()) — no disk
// re-read, no token bump; the load path owns the folder truth.
function gotoPage(next) {
  if (!accountId || !dirName || next < 0 || next >= totalPages || next === page) {
    return;
  }
  page = next;
  render();
}

function changePage(delta) {
  gotoPage(page + delta);
}

function stale(token) {
  return token !== loadToken;
}

async function runAction(action, dir, uids) {
  const id = accountId;
  // the messages' own folder (every row carries it) — a search result from
  // another folder acts there, never in the folder the view happens to
  // show; the open folder is only the fallback
  const name = dir || dirName;
  if (!id || !name || !Array.isArray(uids) || uids.length === 0) {
    return;
  }
  const token = loadToken;
  try {
    if (action === 'mark-read' || action === 'mark-unread') {
      const read = action === 'mark-read';
      const count = uids.length;
      const what = read ? 'read' : 'unread';
      queueFlag(
        id, name, uids,
        read ? ['\\Seen'] : [],
        read ? [] : ['\\Seen'],
        `Marking ${messageCountLabel(count)} as ${what}`,
        `Marked ${messageCountLabel(count)} as ${what}`,
      );
    }
    else if (MOVE_TARGETS[action]) {
      await runMoveDirAction(action, id, name, uids, token);
    }
    else if (action === 'move') {
      await runMovePickerAction(id, name, uids, token);
    }
  }
  catch (e) {
    if (!stale(token)) {
      el.status(e?.message || String(e), true);
    }
  }
}

// Star clicks cycle through the Gmail palette and back to none (the views
// hand us the color; starFlagOps turns it into flag add/remove lists —
// \Flagged always rides along, at most one $star-* keyword at a time).
// `dir` is the rows' own folder (list-view sends it with every star event).
function runStar(dir, uids, color) {
  const count = Array.isArray(uids) ? uids.length : 0;
  if (!dir || !count || !(Number.isInteger(color) && color >= 0 && color < STAR_COLORS.length)) {
    return;
  }
  const {add, remove} = starFlagOps(color);
  const name = STAR_COLORS[color].name;
  queueFlag(
    accountId, dir, uids, add, remove,
    color
      ? `Flagging ${messageCountLabel(count)} (${name})`
      : `Unflagging ${messageCountLabel(count)}`,
    color
      ? `Flagged ${messageCountLabel(count)} (${name})`
      : `Unflagged ${messageCountLabel(count)}`,
  );
}

// Auto mark-read when a conversation is previewed or opened. Optimistic and
// queued like the toolbar actions, but quiet: no bar line for the constant
// stream of reads that opening mail produces. `targets` is the preview
// payload — one {dir, uids} group per folder the rows came from (all-folder
// search spans folders); each group acts in its own folder.
function markRead(targets) {
  const id = accountId;
  if (!id || !Array.isArray(targets)) {
    return;
  }
  for (const {dir, uids} of targets) {
    if (!dir || !Array.isArray(uids) || !uids.length) {
      continue;
    }
    const unread = uids.map(Number).filter(uid => !el.isRead(dir, uid));
    if (!unread.length) {
      continue;
    }
    queueFlag(
      id, dir, unread, ['\\Seen'], [],
      `Marking ${messageCountLabel(unread.length)} as read`,
      `Marked ${messageCountLabel(unread.length)} as read`,
      true,
    );
  }
}

function init(element) {
  el = element;
  el.addEventListener('page-first', () => gotoPage(0));
  el.addEventListener('page-prev', () => changePage(-1));
  el.addEventListener('page-next', () => changePage(1));
  el.addEventListener('page-last', () => gotoPage(totalPages - 1));
  el.addEventListener('sort-changed', e => {
    if (syncingPrefs) {
      return;
    }
    const mode = SORT_MODES.includes(e.detail?.mode) ? e.detail.mode : '';
    setPref('mailSort', mode);
    view.sortMode = mode;
    rerender();   // folder-wide reorder; the page number stays, contents move
  });
  el.addEventListener('unread-changed', e => {
    if (syncingPrefs) {
      return;
    }
    const on = !!e.detail?.on;
    setPref('mailUnreadOnly', on);
    view.unreadOnly = on;
    rerender();   // folder-wide filter; the page number stays, contents move
  });
  el.addEventListener('refresh', async () => {
    // toolbar refresh = re-render the mails view from the disk truth only
    if (accountId && dirName) {
      load(accountId, dirName);
    }
  });
  // the error screen's Retry button (list-view dispatches 'retry'): re-run
  // whatever failed — the folder load, or the search whose scan errored
  // (its state stays latched while the error screen shows)
  el.addEventListener('retry', () => {
    if (!accountId || !dirName) {
      return;
    }
    if (search) {
      runSearch(accountId, dirName, search.query, search.scope);
    }
    else {
      load(accountId, dirName);
    }
  });
  // local mutations (moves, deletes, flag changes) reconcile the open
  // folder in place through the fs-event router (data/client/fs-events.mjs
  // → filters.mjs reconcileOpenFolder) — no full reload, selection and
  // scroll position survive
  el.addEventListener('star', e => {
    const detail = e.detail;
    if (!detail) {
      return;
    }
    // view rows send {dir, uids, color}; the preview card forwards
    // {dir, uids, color} for its one message
    runStar(detail.dir, detail.uids ?? (detail.uid != null ? [detail.uid] : null), detail.color);
  });
  el.addEventListener('spam', e => runAction('spam', e.detail?.dir, e.detail?.uids));
  el.addEventListener('move', e => runAction('move', e.detail?.dir, e.detail?.uids));
  el.addEventListener('mark-read', e => runAction('mark-read', e.detail?.dir, e.detail?.uids));
  el.addEventListener('mark-unread', e => runAction('mark-unread', e.detail?.dir, e.detail?.uids));
  el.addEventListener('trash', e => runAction('trash', e.detail?.dir, e.detail?.uids));
  el.addEventListener('archive', e => runAction('archive', e.detail?.dir, e.detail?.uids));
  el.addEventListener('preview', e => {
    const detail = e.detail;
    // one {dir, uids} group per folder the previewed rows came from
    if (!accountId || !detail || !Array.isArray(detail.targets)) {
      return;
    }
    markRead(detail.targets);
    el.dispatchEvent(new CustomEvent('email-preview', {
      detail: {
        accountId,
        targets: detail.targets
      },
      bubbles: true,
      composed: true
    }));
  });
}

// Settings-dialog toggle (index.mjs's client prefs): conversations vs
// single messages. The unit of pagination changes with it, so the page
// re-slices from memory — no folder re-read. Without loaded rows the pref
// is only persisted (the next load() picks it up); a load/search in flight
// is left alone (rerender()'s listReady guard).
async function setThreadMode(on) {
  view.threadMode = on !== false;
  await setPref('mailThreadMode', view.threadMode);
  if (listReady) {
    rerender();
  }
  else if (accountId && dirName && !search) {
    await load(accountId, dirName);
  }
}

export {init, load, sync, syncCurrent, runSearch, clearSearch, isSearching, setThreadMode};
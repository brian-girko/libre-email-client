import '../components/prompt-view.js';
import '../components/combo-view.js';
import './components/logger-view.js';
import './components/compose-view.js';
import {initTheme} from './theme.mjs';
import {initFontScale} from './font-scale.mjs';
import {init as initDirs, load as loadDirs, refresh as refreshDirs,
  refreshCounts, currentAccount as treeAccount, currentDelimiter as treeDelimiter} from './dirs.mjs';
import {loadAccounts} from '../sync/client/accounts.mjs';
import {init as initList, load as loadList, runSearch, clearSearch, isSearching,
  setThreadMode} from './list.mjs';
import {init as initPreview, refresh as refreshPreview} from './preview.mjs';
import {init as initAccounts, refreshAccounts} from './accounts.mjs';
import {init as initResize} from './resize.mjs';
import {init as initShortcuts} from './shortcuts.mjs';
import {initFilters, reconcileOpenFolder} from './filters.mjs';
import {init as initSyncEvents} from './sync-events.mjs';
import {subscribe as subscribeLog, setStatus as setLogStatus} from './logger.mjs';
import {init as initSyncRun, requestSync} from './sync-run.mjs';
import {enqueue, cancel as cancelJob, dismiss as dismissJob} from './jobs.mjs';
import {getPref, setPref} from './prefs.mjs';
import {init as initFsEvents} from './fs-events.mjs';
import * as counters from './counters.mjs';

initTheme();
initFontScale();

// The bottom logger renders the panels' activity (toolbar action queue,
// worker filter passes). The ✕ cancels a running action or
// dismisses a failed line; worker-owned lines are read-only.
const loggerView = document.getElementById('logger');
subscribeLog((entries, status) => loggerView.setEntries(entries, status));
loggerView.addEventListener('logger-cancel', e => {
  cancelJob(e.detail?.id);
});
loggerView.addEventListener('logger-dismiss', e => {
  dismissJob(e.detail?.id);
});

function applyPopupSize() {
  const params = new URLSearchParams(location.search);
  const width = Number(params.get('width'));
  const height = Number(params.get('height'));
  if (width > 0) document.body.style.width = Math.round(width) + 'px';
  if (height > 0) document.body.style.height = Math.round(height) + 'px';
}

const dirsView = document.getElementById('dirs');
initDirs(dirsView);
dirsView.addEventListener('dir-selected', e => {
  loadList(e.detail.accountId, e.detail.name);
});

initList(document.getElementById('emails'));
document.getElementById('emails').addEventListener('open-setup', () => {
  // the list's "Run Setup" offer reuses the folder pane's handler, which
  // accepts the no-account close-the-page behavior added there
  dirsView.dispatchEvent(new CustomEvent('open-setup', {bubbles: true, composed: true}));
});
initPreview(document.getElementById('preview'), document.getElementById('emails'), dirsView);
initAccounts(document.getElementById('account-select'));
initResize();

initFilters();
initSyncEvents();
applyPopupSize();

// ---- sync: combo button → background run / sync tab --------------------------
//
// The client is a local Maildir viewer only — it carries no sync interface.
// A plain click on a combo segment submits a background sync (sync-run.mjs —
// one pinned logger line, no interface): "Dir" scopes the run to the selected
// folder of the selected account, "Account" syncs the whole account, and
// "Open" just opens the sync client (data/sync/client/index.html) on a new
// tab without syncing. The selected-account mirror lives further down
// (the sync/search buttons read it from their getters, long after this
// module finished evaluating — the fs-event router reads the tree's own
// account instead, see the initFsEvents wiring below).

const syncDirBtn = document.getElementById('sync-dir');
const syncAccountBtn = document.getElementById('sync-account');
const syncOpenBtn = document.getElementById('sync-open');

initSyncRun({
  prompt: document.getElementById('prompt')
  // no 'synced' callback: the run's writes land as fs-events and the
  // router below reconciles the views — one change feed for everything
});

// first open of the client: if any stored password is encrypted and the
// master password is not confirmed for this session, ask for it NOW —
// even without a sync request — so scheduled runs finish waiting for a
// page that is already open. Success caches master.pass into
// chrome.storage.session (verified against master.hash); a cancel leaves
// the warn status and the next open (or the next sync click) asks again.
// Plain and empty passwords never reach the prompt path.
loadAccounts(document.getElementById('prompt')).catch(e => {
  setLogStatus('master password not confirmed — scheduled runs will skip ' +
    'encrypted accounts (' + (e?.message || e) + ')',
    {tone: 'warn', time: Date.now()});
});

// the third segment: open the sync interface, sync nothing
syncOpenBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({cmd: 'iface-open', type: 'sync'});
});

syncDirBtn.addEventListener('click', () => {
  const id = currentAccountId();
  const dir = currentDirName();
  if (id && dir) {
    requestSync(id, {dir});
  }
  else {
    setLogStatus(!id ? 'no account selected' : 'no folder selected',
      {tone: 'warn', time: Date.now()});
  }
});

syncAccountBtn.addEventListener('click', () => {
  const id = currentAccountId();
  if (id) {
    requestSync(id);
  }
  else {
    setLogStatus('no account selected', {tone: 'warn', time: Date.now()});
  }
});

// ---- explorer: button → /data/explorer/index.html ----------------------------

const explorerOpen = document.getElementById('explorer-open');
explorerOpen.addEventListener('click', () => {
  chrome.tabs.create({url: chrome.runtime.getURL('/data/explorer/index.html')});
});

// ---- compose: toolbar button → floating pane → one local message ------------
//
// "Compose" shows the <compose-view> pane: a non-modal, top-layer window
// anchored bottom-right (Gmail-style) — the page keeps working while a
// message is written (emails preview, folders switch), and the pane
// never closes on an outside click. The destination is FROZEN at open
// time: switching folders (or accounts) while writing does not redirect
// the message — it lands where the pane's header says it will. The From
// identity is the options-page registry's user@host — a metadata read
// (decrypt:false) that never touches a password and never prompts; a
// directory no configured account claims falls back to the bare slug.
// Save emits 'compose-save' with the pane's fields and the write runs
// as a queued job (local-api composeMessage): the file lands in the
// folder's new/, its fs-event reconciles the views in place, and the
// dirty report guarantees the next sync's local-born classification
// APPENDs the message to the server folder.

const composeView = document.getElementById('compose');
const composeOpenBtn = document.getElementById('compose-open');

// the target the pane's header promised, captured when the pane opened —
// NOT re-read at save. The user may switch folders or accounts mid-write;
// the message still goes where the header says (a folder deleted in the
// meantime fails the job line with the familiar mirror error instead)
let composeTarget = null;   // {id, dir} or null before the first open

async function composeIdentity(id) {
  try {
    const accounts = await loadAccounts(null, {decrypt: false});
    const acct = accounts.find(a => a.slug === id);
    if (acct?.user && acct?.host) {
      // the registry's placeholder label is not a display name worth
      // putting in a message header — only a real configured one rides
      const fromName = acct.name && acct.name !== 'Unnamed account'
        ? acct.name
        : '';
      return {from: acct.user + '@' + acct.host, fromName};
    }
  }
  catch {
    /* no readable registry — the slug stands in as the From address */
  }
  return {from: id, fromName: ''};
}

async function openCompose() {
  const id = currentAccountId();
  const dir = currentDirName();
  if (!id || !dir) {
    setLogStatus(!id ? 'no account selected' : 'no folder selected',
      {tone: 'warn', time: Date.now()});
    return;
  }
  const {from, fromName} = await composeIdentity(id);
  // only a FRESH open re-targets: an already-open pane was merely focused
  // (typed work kept, header unchanged), so its save destination stays
  // exactly what its header still promises — re-capturing the current
  // id/dir here would silently move the destination under the open pane
  if (composeView.open({from, fromName, folder: dir})) {
    composeTarget = {id, dir};
  }
}

composeOpenBtn.addEventListener('click', () => {
  openCompose().catch(e => console.error('[client] compose open failed:', e));
});

composeView.addEventListener('compose-save', e => {
  const {id, dir} = composeTarget ?? {};
  if (!id || !dir) {
    setLogStatus('no folder selected for the compose pane',
      {tone: 'warn', time: Date.now()});
    return;
  }
  const fields = e.detail;
  enqueue({
    accountId: id,
    kind: 'mail-compose',
    label: `Saving message to "${dir}"`,
    doneLabel: `Saved message to "${dir}" — the next sync uploads it`,
    run: async api => {
      await api.composeMessage(dir, fields);
    }
  });
});

// ---- client settings: status bar gear → checkbox dialog ----------------------
//
// The same style of preferences dialog the sync client carries: one gear
// button on the status bar (the footer) opens a Cancel/Save dialog whose
// checkboxes drive the list view's view toggles (unreadOnly — its change
// event persists and re-renders through list.mjs; threadMode via
// setThreadMode) and the folder tree's auto-expansion (ui.dirsExpandSub).

const emailsView = document.getElementById('emails');
const prefsDialog = document.getElementById('client-prefs');
const prefsInputs = new Map(
  [...prefsDialog.querySelectorAll('input[data-pref]')]
    .map(input => [input.dataset.pref, input])
);

async function openClientPrefs() {
  const [unread, thread, expand] = await Promise.all([
    getPref('mailUnreadOnly', false),
    getPref('mailThreadMode', true),
    getPref('dirsExpandSub', false)
  ]);
  prefsInputs.get('unread').checked = !!unread;
  prefsInputs.get('single').checked = !thread;
  prefsInputs.get('expand').checked = !!expand;
  prefsDialog.showModal();
}

function saveClientPrefs() {
  const unread = prefsInputs.get('unread').checked;
  const single = prefsInputs.get('single').checked;
  // one write per pref; the unread toggle re-renders through the list view's
  // own change event, the message/thread mode through setThreadMode
  emailsView.unreadOnly = unread;
  setThreadMode(!single);
  const expand = prefsInputs.get('expand').checked;
  setPref('dirsExpandSub', expand).catch(e =>
    console.error('[client] settings save failed:', e));
  // moving on only adds parents to the current tree (the setter is
  // self-sufficient); switching off keeps the user-opened folders open
  dirsView.expandSubs = expand;
  prefsDialog.close();
}

document.getElementById('settings-open').addEventListener('click',
  () => openClientPrefs().catch(e => console.error(e)));
document.getElementById('client-prefs-cancel').addEventListener('click', () => {
  prefsDialog.close();
});
document.getElementById('client-prefs-save').addEventListener('click', saveClientPrefs);

// server-side search: Enter runs it, Esc clears; the ✕ button mirrors Esc.
// Scope "this folder" vs "all folders" comes from an all: prefix.
const searchInput = document.getElementById('mail-search');
const searchClear = document.getElementById('search-clear');
function searchScope(query) {
  return /^\s*all:/i.test(query) ? 'all' : 'dir';
}
function stripScope(query) {
  return query.replace(/^\s*all:\s*/i, '');
}
searchInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const query = stripAll(searchInput.value);
    if (query) {
      const id = currentAccountId();
      const dir = currentDirName();
      if (id && dir) {
        runSearch(id, dir, query, searchScope(searchInput.value));
      }
    }
  }
  else if (e.key === 'Escape') {
    e.stopPropagation();
    resetSearchBox();
    clearSearch();
  }
});
searchInput.addEventListener('input', () => {
  searchClear.hidden = !searchInput.value;
});
searchClear.addEventListener('click', () => {
  resetSearchBox();
  clearSearch();
});
function stripAll(value) {
  return value.replace(/^\s*all:\s*/i, '');
}
function resetSearchBox() {
  searchInput.value = '';
  searchClear.hidden = true;
}
// the currently selected account/dir live in dirs.mjs/list.mjs state; the
// dir-selected listener mirrors them here for the title/favicon and the
// sync/search buttons — a dir must genuinely be open for those. The fs-event
// router below does NOT read this mirror: its account comes from the tree
// itself (dirs.currentAccount()), so the change feed already flows while no
// folder is selected yet (the just-opened client of a first sync).
let selectedAccount = null;
let selectedDir = null;
dirsView.addEventListener('dir-selected', e => {
  selectedAccount = e.detail.accountId;
  selectedDir = e.detail.name;
  updateTitle();
  updateFavicon();
});
function currentAccountId() {
  return selectedAccount;
}
function currentDirName() {
  return selectedDir;
}

// the fs-event stream (core/fs.mjs) is THE change feed: every mutation —
// the client's own edits via the same-context echo, every other context's
// via the runtime bus — is classified against the current account and open
// dir, then routed (coalesced) onto the views:
//   dir-view            → dirs.refresh        (folder set changed)
//   dir-view(counts)    → dirs.refreshCounts  (unread/total moved)
//   mails-view(delta)   → filters.reconcileOpenFolder (guarded in-place sync)
//   mail-view(uid N)    → preview.refresh     (open message's file changed)
//                         — filename-flag toolbar touch-up only, or closes
//                         the card when the message is gone; no re-parse.
//                         The card is matched by (dir, uid): the op only
//                         fires for the open dir, passed explicitly so the
//                         flag read never touches the api's open slot.
//   accounts-view       → accounts.refreshAccounts (an account dir appeared
//                         under / was removed from the granted root — the
//                         picker re-enumerates even when nothing is open)
// account: the tree's own account (dirs.currentAccount) — set as soon as
// loadDirs() runs, so a first sync's events are 'mine' before any folder
// exists; dir: the dir-selected mirror (an open folder genuinely needed);
// delimiter: the tree's hierarchy stamp (dirs.currentDelimiter) — the flat
// Maildir dir segment maps back to the server folder name with it, so the
// classifier's open-dir check agrees with the tree's spelling on sub
// folders ('/' until the first listDirs lands).
initFsEvents({
  account: treeAccount,
  dir: currentDirName,
  delimiter: treeDelimiter,
  calls: {
    dirView: refreshDirs,
    dirCounts: refreshCounts,
    mailsDelta: reconcileOpenFolder,
    mailView: uid => refreshPreview(currentAccountId(), currentDirName(), uid),
    accountsView: refreshAccounts
  }
});

// The old 'sync-refresh' handler is retired: sync and filter runs write
// through the fs gateway, whose fs-event stream is routed below — deltas
// per changed dir, not per completed run.
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.cmd === 'exists' && msg.type === 'client') {
    respond({ok: true});
    chrome.runtime.sendMessage({cmd: 'focus', type: 'client'});
  }
  return false;
});

// document.title: "<dir> [<n> unread] :: <extension name>". Unread comes
// from the counter store's mirror-confirmed base, re-rendered on every
// counter reconcile (the fs-event router's dir-view(counts) sweep feeds
// it), so actions land in the title once their reconcile runs; with no
// folder (or unknown counters) the title falls back to the base.
// Same subscription drives the tab badge: the favicon is red when the
// selected account's INBOX has unread mail and gray otherwise.
const BASE_TITLE = document.title;
const FAVICON_GRAY = '/data/icons/gray/32.png';
const FAVICON_RED = '/data/icons/red/32.png';

function updateFavicon() {
  const el = document.getElementById('favicon');
  if (!el) {
    return;
  }
  const unread = counters.predicted(selectedAccount, 'INBOX')?.unread ?? 0;
  el.href = unread > 0 ? FAVICON_RED : FAVICON_GRAY;
}

function updateTitle() {
  if (!selectedAccount || !selectedDir) {
    document.title = BASE_TITLE;
    return;
  }
  const unread = counters.predicted(selectedAccount, selectedDir)?.unread ?? 0;
  const unreadSuffix = unread > 0 ? ' (' + unread + ')' : '';
  document.title = selectedDir + unreadSuffix + ' :: ' + BASE_TITLE;
}
counters.subscribe(({accountId}) => {
  if (accountId === selectedAccount) {
    updateTitle();
    updateFavicon();
  }
});

initShortcuts({
  dirs: dirsView,
  list: document.getElementById('emails'),
  preview: document.getElementById('preview'),
  prompt: document.getElementById('prompt'),
  overlays: [document.getElementById('compose')]
});

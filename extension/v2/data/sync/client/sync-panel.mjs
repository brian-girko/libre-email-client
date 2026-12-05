'use strict';

// sync-panel.mjs — the wiring behind the <sync-view> surface of the sync
// client (data/sync/client/index.html), hosted on its own tab: opened plain,
// the
// Account select is shown; opened with ?account=<id> (e.g. from the picker)
// that account is locked. The mail client (data/client/index.mjs) carries
// no sync interface anymore — its sync button just opens this page.
//
// Gate confirmations (purge / dir drop) answer over a long-lived
// 'sync-confirm' port (chrome.runtime.connect): the engine resolves a
// pending gate on the port's answer OR the port's onDisconnect (the last
// interface closed = instant decline), and an explicit Keep/Cancel answer
// carries reason:'rejected' so its decline is narrated distinctly.
//
// The sync engine itself lives in the shared offscreen host document
// (/offscreen/index.html, manager.mjs): the host page only configures it,
// requests runs
// and shows its logs. Logs travel chrome.runtime.sendMessage both ways:
// opening the panel pulls the engine's current log array (sync-ui-init)
// and then appends the broadcast batches ('sync-log'). Several panels —
// on several pages, at once — all receive the same stream. Opening a
// panel does NOT boot the engine: the offscreen document only exists
// while the job queue has work; when its list is empty the panel says
// so instead ('sync engine not running'). Closing the panel only drops
// the view's local history; the offscreen stream carries on for the
// panels that are still open.
//
// Filter runs (the filter row) are the one job that never reaches the
// offscreen: they execute right here — the page owns the granted handle,
// a MaildirStore and chrome.storage (the options-page filter list) — and
// narrate through the same log pane.
//
// The suggested-dirs row reads the worker's dirty report (dirty.mjs,
// sync-dirty-query): every dir a client edit marked as needing a server
// resync. Its Sync suggested dirs button submits ONE 'sync-dirs' job —
// the engine runs one scoped sync per listed dir in a single session;
// the report self-clears the picked dirs at enqueue, and the button
// stays disabled whenever the report is empty.

import '../../components/prompt-view.js';
import './components/sync-view.js';
import {loadAccounts, decryptPassword, accountLabel} from './accounts.mjs';
import {MaildirStore, sameFolder} from '../maildir.mjs';
import {bootSilent} from '../disk.mjs';
import {getRootHandle} from '../../client/local-api.mjs';
import {loadFilters} from '../filters/route.mjs';
import {runAllFilters, runFilter} from '../filters/run.mjs';
import {delimiterFor} from './delimiter.mjs';
import {loadIgnoresById, saveIgnores} from '../ignore.mjs';

/**
 * Wires one <sync-view> element to the offscreen sync engine.
 * @param {SyncView} syncView the panel element
 * @param {PromptView} promptEl a prompt host for passwords / confirms
 * @param {object} [opts]
 * @param {string} [opts.account] fixed account id to dictate at boot
 * @return {{open, close, isOpen, setAccount}}
 */
export function initSyncPanel(syncView, promptEl, opts = {}) {
  const {account = ''} = opts;
  const PROTO = 1;                    // log protocol stamp (see offscreen.mjs)
  let syncOpen = false;
  let forcedAccount = account;        // client-fashioned account lock
  let accounts = [];                  // last loadAccounts() result
  let announced = '';                 // last announced sync target (dedupes)
  // this view's own submitted jobs: rid → request-button id. The matching
  // button stays disabled until the engine's sync-jobs broadcast drops the
  // rid (done/rejected/killed) — other views' requests are other views' pins
  const BTN_OF_KIND = new Map([
    ['sync', 'sync'],
    ['dry', 'dry'],
    ['sync-dir', 'syncdir'],
    ['dry-dir', 'drydir'],
    ['sync-dirs', 'syncdirs'],
    ['discard', 'discard'],
    ['filter-dir', 'filterrun'],
    ['dry-filter-dir', 'filterdry']
  ]);
  const FILTER_KINDS = new Set(['filter-dir', 'dry-filter-dir']);
  const FILTER_SCOPES = ['unread', '10m', '30m', '1h', '5h'];
  const pendingRids = new Map();
  let ridSeq = 0;
  // panel-side filter runs pin both filter buttons while in flight (no
  // offscreen rid exists for them — the run executes right here)
  let filterRunning = false;
  // user preferences over the confirm gates (chrome.storage.local, the
  // 'sync-ui.' prefix): 'ask' prompts, 'yes' approves silently, 'no'
  // declines like an aborted confirm
  const PREF_KEYS = ['purge', 'drop', 'discard'];
  const prefs = {purge: 'ask', drop: 'ask', discard: 'ask'};
  // the gate channel: one long-lived port while the panel is open ('sync-
  // confirm'); dead when the engine document is gone — the engine restarts
  // per job, so the port is re-established on first contact with a new one
  let gatePort = null;
  let deadPort = false;
  let lastGen = null;                 // log generation stamp (engine restarts)
  // selector generation: bumped on every open and every account change —
  // the async refreshes capture it at entry and drop their results when a
  // newer pick superseded them (a slow account-A enumeration must never
  // repaint the view of a later account-B pick)
  let selGen = 0;

  /** drops the old gate port and connects a fresh one (idempotent) */
  function ensureGatePort() {
    if (!gatePort || deadPort) {
      gatePort = connectGate();
    }
  }

  function applyPending() {
    const ids = [...pendingRids.values()];
    if (filterRunning) {
      ids.push('filterrun', 'filterdry');
    }
    syncView.setPendingButtons(ids);
  }

  /**
   * Lookup by storage id OR local slug id: the client's folder pane
   * dictates accounts by the granted-directory tree (what the client's
   * listAccounts() walks), while the sync registry keys them by the
   * options-page id — both spell the same account.
   */
  function findAccount(id) {
    return accounts.find(a => a.id === id) ??
      accounts.find(a => a.slug === id) ?? null;
  }

  function labelOf(engine) {
    return engine?.label ? 'syncing · ' + engine.label : 'syncing…';
  }

  /** loads the stored sync-ui.* preferences ('ask' when absent) */
  async function loadPrefs() {
    const stored = await chrome.storage.local
      .get(PREF_KEYS.map(key => 'sync-ui.' + key)).catch(() => ({}));
    for (const key of PREF_KEYS) {
      const value = stored['sync-ui.' + key];
      prefs[key] = ['yes', 'no'].includes(value) ? value : 'ask';
    }
    syncView.setPrefs(prefs);
  }

  /** reads one remembered sync-ui.* selection ('' when absent) */
  async function getLastPref(key) {
    const stored = await chrome.storage.local
      .get('sync-ui.' + key).catch(() => ({}));
    return stored['sync-ui.' + key] || '';
  }

  /** remembers one sync-ui.* selection (silently best-effort) */
  function setLastPref(key, value) {
    chrome.storage.local
      .set({['sync-ui.' + key]: value})
      .catch(e => console.error('[sync] preference save failed:', e));
  }

  /** persists the dialog's edit (one flat 'sync-ui.<key>' per preference) */
  function savePrefs(next) {
    for (const key of PREF_KEYS) {
      prefs[key] = ['yes', 'no'].includes(next?.[key]) ? next[key] : 'ask';
    }
    syncView.setPrefs(prefs);
    chrome.storage.local
      .set(Object.fromEntries(PREF_KEYS.map(key => ['sync-ui.' + key, prefs[key]])))
      .catch(e => syncView.localNote(
        'saving preferences failed: ' + (e?.message || e), 'conflict'));
    syncView.localNote(
      '(preferences saved: purge=' + prefs.purge + ', drop=' + prefs.drop +
      ', discard=' + prefs.discard + ')');
  }

  /** the gate's preference for a confirm kind ('ask' when unknown) */
  function prefOf(kind) {
    return ['yes', 'no'].includes(prefs[kind]) ? prefs[kind] : 'ask';
  }

  /** a readable preference kind for the log pane */
  function kindLabel(kind) {
    return kind === 'purge' ? 'purge from server'
      : kind === 'drop' ? 'drop local dir' : kind;
  }

  chrome.runtime.onMessage.addListener(msg => {
    // log stream: the offscreen tags every batch; panels filter by protocol
    // stamp and de-dupe by (gen, seq) — a late init snapshot may overlap
    // the stream, and a new engine document (new gen) resets everything
    if (msg?.type === 'sync-log') {
      if (msg.proto !== PROTO) {
        return;
      }
      // a new generation = a fresh engine document: our gate port points at
      // the dead one, so re-connect before anything answers over the old one
      if (msg.gen && msg.gen !== lastGen) {
        lastGen = msg.gen;
        ensureGatePort();
      }
      syncView.appendLogs(msg.lines || []);
      return;
    }
    // queue state: render the pending list, unpin this view's rids that
    // are no longer pending; the broadcast carries every pending job, but
    // only OUR rids were pinned
    if (msg?.type === 'sync-jobs') {
      syncView.setQueue(msg.items || []);
      const live = new Set((msg.items || []).map(j => j.rid));
      let dirty = false;
      for (const rid of [...pendingRids.keys()]) {
        if (!live.has(rid)) {
          pendingRids.delete(rid);
          dirty = true;
        }
      }
      if (dirty) {
        applyPending();
        // one of our jobs settled: the dirty report may have changed (the
        // store self-clears at enqueue — the suggested line re-reads it)
        refreshDirty().catch(() => {});
      }
      return;
    }
    if (msg?.type === 'sync-running') {
      if (syncOpen) {
        syncView.setBusy(!!msg.busy, msg.busy ? labelOf(msg) : null);
        if (!msg.busy) {
          syncView.setStatus('run finished');
          // a run (here or from another view) settled: the store may have
          // self-cleared at its enqueue — re-read the suggested line
          refreshDirty().catch(() => {});
        }
      }
      return;
    }
    // destructive-delete gates: the host page answers over its long-lived
    // 'sync-confirm' port (the engine resolves the gate on the port's message
    // or its onDisconnect — every interface closed = instant decline, and a
    // declined-by-user answer carries reason:'rejected' for its own log line)
    if (msg?.type === 'sync-confirm-req') {
      // answering happens over the 'sync-confirm' port: a request may arrive
      // while our port still points at a dead engine document — re-connect
      // NOW (the engine is listening again) so the answer finds a live gate
      if (syncOpen && promptEl) {
        ensureGatePort();
      }
      if (!syncOpen || !promptEl) {
        // no live interface to prompt in: a stored yes/no preference still
        // answers on the user's behalf; 'ask' (or anything unset) declines
        // like an aborted confirm
        replyConfirmStored(msg);
        return;
      }
      const GATES = new Map([
        ['purge', ['Purge']],
        ['drop', ['Drop']]
      ]);
      const verbs = GATES.get(msg.kind) || ['Remove'];
      const verb = verbs[0];
      const pref = prefOf(msg.kind);
      // 'yes' approves silently, 'no' declines like an aborted confirm;
      // 'ask' shows the user the choice prompt as always
      if (pref === 'yes') {
        syncView.localNote(
          '(' + kindLabel(msg.kind) + ' approved automatically by preference)',
          'hint'
        );
        replyConfirm(msg.requestId, true);
        return;
      }
      if (pref === 'no') {
        syncView.localNote(
          '(' + kindLabel(msg.kind) + ' declined automatically by ' +
          'preference — nothing was deleted)', 'hint'
        );
        replyConfirm(msg.requestId, false, 'rejected');
        return;
      }
      promptEl.askChoice(msg.text, [verb, 'Keep'])
        .then(choice =>
          replyConfirm(msg.requestId, choice === verb,
            choice === verb ? undefined : 'rejected'))
        .catch(() => replyConfirm(msg.requestId, false, 'rejected'));
      return;
    }
  });

  /**
   * A gate request reaching a panel that is not open (or has no prompt
   * host): no live interface to show the choice in, so the STORED
   * preference answers on the user's behalf — 'yes' approves, 'no' (and
   * 'ask' / anything unset) declines like an aborted confirm. Read fresh
   * from storage: the panel's in-memory prefs only load on open().
   */
  function replyConfirmStored(msg) {
    const kind = msg?.kind === 'drop' ? 'drop' : 'purge';
    chrome.storage.local
      .get('sync-ui.' + kind)
      .catch(() => ({}))
      .then(stored => {
        const value = stored['sync-ui.' + kind];
        if (value === 'yes') {
          replyConfirm(msg.requestId, true);
        }
        else {
          replyConfirm(msg.requestId, false, 'rejected');
        }
      });
  }

  /**
   * Gate answers travel over the 'sync-confirm' port (runtime.sendMessage
   * turned out not to reach the offscreen document reliably); a dead port
   * is reconnected once — the fresh connection will be dead too when the
   * engine is gone, and the failure is narrated without throwing.
   */
  function replyConfirm(requestId, ok, reason, value) {
    const post = port => {
      const message = {type: 'sync-confirm', requestId, ok, reason};
      if (value !== undefined) {
        message.value = value;
      }
      port.postMessage(message);
      return true;
    };
    try {
      if (gatePort && !deadPort) {
        post(gatePort);
        return;
      }
      gatePort = connectGate();
      if (gatePort) {
        post(gatePort);
      }
      else {
        syncView.localNote(
          'confirm lost — the sync engine is gone; the run treats it as declined',
          'conflict'
        );
      }
    }
    catch (e) {
      console.error('[sync] confirm answer failed:', e?.message || e);
    }
  }

  /** one port per panel open; the offscreen resolves gates on its death too */
  function connectGate() {
    const port = chrome.runtime.connect({name: 'sync-confirm'});
    deadPort = false;
    port.onDisconnect.addListener(() => {
      deadPort = true;
    });
    return port;
  }

  /** account/dir dropdowns: accounts from storage, dirs from the Maildir tree */
  async function populateSelects() {
    // this open owns the selectors from here on: a later account change
    // bumps the generation and drops whatever this round still returns
    const gen = ++selGen;
    // metadata only: no passwords decrypted here, no master-password prompt —
    // decryption happens just-in-time when a run is dispatched
    accounts = await loadAccounts(promptEl, {decrypt: false}).catch(() => []);
    syncView.setAccounts(accounts.map(a => ({
      id: a.id,
      label: accountLabel(a)
    })));
    if (forcedAccount) {
      syncView.setLockedAccount(forcedAccount);
    }
    else {
      // recall the last picked account (sync-ui.lastAccount) — only in the
      // standalone panel: a forced account dictates its own selection
      const last = await getLastPref('lastAccount');
      if (last && findAccount(last)) {
        syncView.pickAccount(last);
      }
    }
    await refreshDirs(gen);
    return Promise.all([refreshFilters(gen), refreshDirty(gen),
      refreshIgnores(gen)]);
  }

  /**
   * The picked account's ignored folders (sync.ignore.<id>) into the
   * Restore row — the management surface for what the client's folder
   * pane checkbox mode created. Re-queried on open, on account changes
   * and after every restore.
   */
  async function refreshIgnores(gen = selGen) {
    const acc = findAccount(syncView.pickedAccount());
    const names = acc ? await loadIgnoresById(acc.id).catch(() => []) : [];
    if (gen !== selGen) {
      return;   // superseded mid-flight: a newer pick owns the Restore row
    }
    syncView.setIgnored(names);
  }

  /**
   * Opens the account's MaildirStore with the engine-discovered hierarchy
   * delimiter stamped in (sync.delimiter.<id>, persisted by the service
   * worker after every engine survey) — read through delimiterFor() (the
   * shared resolver), the same single stamp the options page's filter
   * editor normalizes typed paths with. Folder names must be spelled
   * exactly like the engine does: listFolders() maps local Maildir names
   * back to server names and filter-run moves must land in
   * engine-compatible Maildirs — the constructor's '/' default is only
   * right for '/'-delimiter servers.
   */
  async function openStore(fs, slug, accountId) {
    const store = new MaildirStore(fs, slug);
    await store.open();
    const delimiter = await delimiterFor(accountId);
    if (delimiter) {
      store.delimiter = delimiter;
    }
    return store;
  }

  async function refreshDirs(gen = selGen) {
    const acc = findAccount(syncView.pickedAccount());
    const fs = await getRootHandle().catch(() => null);
    let names = [];
    if (acc && fs) {
      try {
        const store = await openStore(fs, acc.slug, acc.id);
        // ignored folders are not scoppable (they never sync): the dir
        // select hides them — the Restore row is their only surface here
        const ignored = new Set(
          await loadIgnoresById(acc.id).catch(() => []));
        names = (await store.listFolders())
          .filter(name => !ignored.has(name))
          .sort((a, b) => a.localeCompare(b));
      }
      catch (e) {
        names = [];
      }
    }
    if (gen !== selGen) {
      return;   // superseded mid-flight: a newer account pick owns the row
    }
    // the dir list is ready: re-select the account's remembered pick
    // (sync-ui.lastDir.<id>) when it still exists in the fresh list —
    // the forced-account mode dictates its own target, no recall there
    const preferred = acc && !forcedAccount
      ? await getLastPref('lastDir.' + acc.id)
      : '';
    if (gen !== selGen) {
      return;   // re-checked after the pref read too
    }
    syncView.setDirs(names, preferred || null);
  }

  /**
   * The filter row's select: every ENABLED filter of the options page
   * that applies to the picked account (accountId '' = all accounts),
   * labeled with the filter's destination folder — the query itself is
   * the user's own, so the select just says where matching moves land.
   * The last pick (sync-ui.lastFilter.<id>) is re-selected when still
   * offered; the scope choice is global.
   */
  async function refreshFilters(gen = selGen) {
    const acc = findAccount(syncView.pickedAccount());
    let stored = [];
    try {
      stored = await loadFilters();
    }
    catch {
      stored = [];
    }
    if (gen !== selGen) {
      return;   // superseded mid-flight: a newer account pick owns the row
    }
    const list = stored
      .filter(f => f && f.enabled !== false &&
        typeof f.query === 'string' &&
        (f.action === 'stop' || f.folder) &&
        (!f.accountId || (acc && f.accountId === acc.id)))
      .map(f => ({
        id: f.id,
        label: f.action === 'stop'
          ? `Your query stops filters (no move)`
          : `Your query moves to '${f.folder}' (remote folder)`
      }));
    const preferred = acc ? await getLastPref('lastFilter.' + acc.id) : '';
    if (gen !== selGen) {
      return;   // re-checked after the pref read too
    }
    syncView.setFilters(list, preferred || null);
    const scope = await getLastPref('lastFilterScope');
    if (gen !== selGen) {
      return;   // the scope read raced a pick change: drop both halves
    }
    syncView.setScope(scope);
  }

  /**
   * The dirty report (dirty.mjs) for the picked account, rendered as the
   * suggested-dirs line: every dir a client edit marked as needing a
   * server resync. The store keys accounts by the client's slug; the
   * locked mode may dictate the options-page id — both spell the same
   * account (findAccount resolves either), so the whole report is read
   * and matched on both. Re-queried on open, on account changes, and
   * whenever our submitted jobs settle: the store self-clears at enqueue,
   * so the suggested list empties the moment a sync picks its dirs up.
   */
  async function refreshDirty(gen = selGen) {
    const acc = findAccount(syncView.pickedAccount());
    let dirs = [];
    if (acc) {
      const res = await chrome.runtime.sendMessage({type: 'sync-dirty-query'})
        .catch(() => null);
      if (res?.ok) {
        const marks = res.dirs?.[acc.slug] ?? res.dirs?.[acc.id] ?? {};
        dirs = Object.keys(marks).filter(d => typeof d === 'string' && d);
      }
    }
    if (gen !== selGen) {
      return;   // superseded mid-flight: a newer pick owns the suggested row
    }
    syncView.setSuggested(dirs);
  }

  async function open() {
    if (syncOpen) {
      return;
    }
    // the gate channel: a fresh port per open (a closed interface declines
    // pending gates — the engine's port onDisconnect is the live signal)
    gatePort = connectGate();
    // the engine array is the only log store: when the offscreen document
    // is not up (no jobs since the last one closed), this send fails and
    // the panel starts empty — it never boots the engine itself
    const data = await chrome.runtime.sendMessage({type: 'sync-ui-init'})
      .catch(() => null);
    syncView.replaceLogs(data?.logs || []);
    syncView.setQueue(data?.items || []);
    if (!data?.ok) {
      // a dead engine holds no jobs: this view's old pins can't complete
      pendingRids.clear();
      applyPending();
    }
    syncView.setBusy(!!data?.running, data?.running ? labelOf(data) : null);
    await loadPrefs();
    await applyAccessVerdict(data);
    await populateSelects();
    syncOpen = true;
    syncView.hidden = false;
    if (forcedAccount) {
      syncView.setLockedAccount(forcedAccount);
      announceAccount();       // label now known (populateSelects resolved)
    }
  }

  function close() {
    // closing the interface only drops its view: the engine log var is
    // untouched — the next open pulls the accumulated logs if the engine
    // is still alive (kill and the empty-queue close clear it for good);
    // per-view job pins reset too (a re-open starts pin-free)
    pendingRids.clear();
    applyPending();
    // drop the gate channel: the engine hears the disconnect and, when the
    // LAST interface closed, declines any pending confirm instantly
    if (gatePort) {
      try {
        gatePort.disconnect();
      }
      catch {}
      gatePort = null;
      deadPort = true;
    }
    syncView.hidden = true;
    syncOpen = false;
    announced = '';              // the next open re-announces the target
    syncView.clearLogs();
    syncView.setBusy(false);
  }

  function isOpen() {
    return syncOpen;
  }

  /**
   * Announces the dictated sync target in the log pane — the embedded panel
   * shows no account UI, so this line is how the user sees what will sync.
   * The label resolves from the loaded account metadata (empty accounts
   * before open() would be premature); re-announces when it changes.
   */
  function announceAccount() {
    if (!syncOpen || !forcedAccount) {
      return;
    }
    const acc = findAccount(forcedAccount);
    const label = acc
      ? accountLabel(acc)
      : '"' + forcedAccount + '" is not configured (options page)';
    if (label === announced) {
      return;
    }
    announced = label;
    syncView.localNote(
      'sync target: ' + label + ' (this page\'s selection)',
      acc ? 'hint' : 'conflict'
    );
  }

  /**
   * Dictates the panel's account (the client selection) — an empty id
   * re-shows the selectors. The generation bumps so any refresh still in
   * flight for the previous account drops its results instead of painting
   * them under the newly locked pick (the caller triggers fresh refreshes).
   */
  function setAccount(id) {
    forcedAccount = id || '';
    selGen++;
    syncView.setLockedAccount(forcedAccount);
    announceAccount();
  }

  /**
   * Renders the access verdict, WITHOUT phishing the user into a re-grant:
   * the picker's probe-backed grant is the real check, and an extension
   * page's own queryPermission can read 'prompt'/'denied' with no real
   * lapse. A 'denied' verdict is never trusted on its own — it is backed by
   * a picker-style write probe first (a page-context misread of a live
   * grant is the common false alarm); only a probe that actually fails
   * trips the re-grant row. 'no-handle' (nothing ever picked) goes straight
   * to the row; 'prompt' and other odd verdicts render as granted with a
   * soft note (the engine still re-checks for real at every job start). A
   * granted verdict reported by a live engine init (data.granted) is
   * trusted outright.
   */
  async function applyAccessVerdict(data) {
    if (data?.granted) {
      syncView.setGranted(true);
      syncView.setStatus(null);
      return;
    }
    const gate = await bootSilent().catch(e =>
      ({ok: false, raw: null, error: e?.message || String(e)}));
    if (gate.ok) {
      syncView.setGranted(true);
      syncView.setStatus(null);
      return;
    }
    if (gate.reason === 'no-handle') {
      syncView.setGranted(false);
      syncView.setStatus('access: no stored handle — run the picker');
      return;
    }
    if (gate.reason === 'gate-failure') {
      // the root decision itself failed (mode read / opfs branch) — not a
      // lapsed external grant, so the picker is not the answer
      syncView.setGranted(false);
      syncView.setStatus('access: gate failed (' + (gate.error || 'unknown') + ')');
      return;
    }
    if (gate.raw === 'denied') {
      // the query says revoked, but page-context checks misread live grants:
      // a successful write proves the access, so the row stays down
      if (await probeAccess(gate.handle)) {
        syncView.setGranted(true);
        syncView.setStatus(
          'access: queryPermission → "denied" (probe wrote fine — re-checked at run start)'
        );
        return;
      }
      syncView.setGranted(false);
      syncView.setStatus('access: revoked — run the picker to grant the folder again');
      return;
    }
    // 'prompt' / unroutable checks: not a revoked grant — never scare the user
    syncView.setGranted(true);
    syncView.setStatus(
      'access: ' + (gate.raw
        ? `queryPermission → "${gate.raw}" — re-checked at run start`
        : `checking failed (${gate.error}) — re-checked at run start`)
    );
  }

  /**
   * Picker-style write probe (data/picker/index.js): one '.panel-probe'
   * file create + overwrite; dot-names are ignored by the maildir walkers
   * and the sync engine. Success proves real readwrite access no matter
   * what queryPermission claimed.
   */
  async function probeAccess(handle) {
    try {
      const file = await handle.getFileHandle('.panel-probe', {create: true});
      const writable = await file.createWritable();
      await writable.close();
      return true;
    }
    catch {
      return false;
    }
  }

  // remembering the selection (same sync-ui.* prefix as the gate prefs):
  // the account pick and each account's last dir — the forced-account
  // mode dictates its own target and never touches these keys
  syncView.addEventListener('sync-account-changed', e => {
    const id = e?.detail?.account;
    if (!forcedAccount && id) {
      setLastPref('lastAccount', id);
    }
    // a new pick invalidates the old account's data at once: the dir
    // select and the suggested-dirs line drop to their empty states so no
    // stale list of the previous account stays actionable while the fresh
    // refreshes run (a sync submitted in that window cannot carry the old
    // account's folders). Filters keep their list meanwhile — a stale
    // filter pick is rejected by the run's own account check.
    syncView.setDirs([], null);
    syncView.setSuggested([]);
    // generation bump: whatever the previous pick's refreshes return is
    // now stale — each one drops its results against this gen
    const gen = ++selGen;
    return Promise.all([refreshDirs(gen), refreshFilters(gen),
      refreshDirty(gen), refreshIgnores(gen)]);
  });
  syncView.addEventListener('sync-dir-changed', e => {
    const acc = findAccount(syncView.pickedAccount());
    const dir = e?.detail?.dir;
    if (acc && dir) {
      setLastPref('lastDir.' + acc.id, dir);
    }
  });
  // remembering the filter row's picks: the filter per account, the scope
  // globally (same sync-ui.* namespace as the other selections)
  syncView.addEventListener('sync-filter-changed', e => {
    const acc = findAccount(syncView.pickedAccount());
    const {filterId, scope} = e?.detail ?? {};
    if (acc && filterId) {
      setLastPref('lastFilter.' + acc.id, filterId);
    }
    if (FILTER_SCOPES.includes(scope)) {
      setLastPref('lastFilterScope', scope);
    }
  });
  syncView.addEventListener('sync-prefs', e => savePrefs(e.detail));

  // the Stop button: red button for an urgent stop — the worker asks the
  // engine goodbye, closes the document (current job included) and drops
  // its bridge ref; every open panel hears the goodbye log line
  syncView.addEventListener('sync-kill', () => {
    syncView.setStatus('stopping the sync…');
    chrome.runtime.sendMessage({type: 'sync-kill'})
      .then(res => {
        if (!res?.ok) {
          syncView.setStatus('stop failed: ' + (res?.error || 'unknown'));
          return;
        }
        // nothing of ours survives the kill: unpin everything at once
        // (the goodbye broadcast would too, but the engine doc is gone)
        pendingRids.clear();
        applyPending();
        syncView.setBusy(false, null);
        syncView.setStatus('sync stopped');
        // the killed run's dirs left the store at enqueue already: the
        // suggested line re-reads what actually remains
        refreshDirty().catch(() => {});
      })
      .catch(e => syncView.setStatus('stop failed: ' + (e?.message || String(e))));
  });

  // un-ignore (the Restore row): the folder leaves the account's ignore
  // list — pure storage edit, no engine involvement. The next full sync
  // surveys it again and the normal three-way diff reconciles the kept
  // local copy against the server.
  syncView.addEventListener('sync-ignore-restore', e => {
    const dir = e?.detail?.dir;
    const acc = findAccount(syncView.pickedAccount());
    if (!acc || typeof dir !== 'string' || !dir) {
      return;
    }
    (async () => {
      const list = await loadIgnoresById(acc.id);
      await saveIgnores(acc.id, list.filter(name => name !== dir));
      syncView.localNote(
        `"${dir}" restored to the sync — the next run surveys it again and ` +
        'diff-reconciles the kept local copy (nothing is re-pulled from scratch)', 'hint');
      await refreshIgnores();
      await refreshDirs();
    })().catch(err =>
      syncView.setStatus('restore failed: ' + (err?.message || String(err))));
  });

  syncView.addEventListener('sync-job-drop', e => {
    const rid = e?.detail?.rid;
    if (typeof rid !== 'string' || !rid) {
      return;
    }
    syncView.setStatus('dropping queued job…');
    chrome.runtime.sendMessage({type: 'sync-job-drop', rid})
      .then(res => {
        if (!res?.ok) {
          syncView.setStatus('drop failed: ' +
            (res?.error || res?.reason ||
              'the engine did not answer — the running engine document' +
              ' may still be the old code (press Stop to reload it)'));
          return;
        }
        if (!res.dropped) {
          syncView.setStatus('not queued anymore — ' +
            (res?.reason === 'running'
              ? 'the job is running (use Stop to end it)'
              : 'the job already left the queue'));
          return;
        }
        syncView.setStatus(null);
        // the rid left the queue (the broadcast would unpin too, but the
        // dropped job's button releases at once) — the dirty report may
        // have picked the dropped job's dirs back up: re-read it
        pendingRids.delete(rid);
        applyPending();
        refreshDirty().catch(() => {});
      })
      .catch(err => syncView.setStatus(
        'drop failed: ' + (err?.message || String(err))));
  });

  /**
   * The offscreen engine has no chrome.storage: the resolved IMAP config —
   * including the password — travels IN the request message. The stored
   * password is read here, just-in-time, only for the account that is
   * actually being synced: plain values pass through untouched, encrypted
   * ones are decrypted (prompting for the master password via prompt-view
   * only ever happens when a run needs a password).
   * @returns the sendable account config or null (with a status line set)
   */
  async function resolveSyncAccount(account) {
    const storage = await chrome.storage.local.get('user.pass.' + account.id)
      .catch(() => ({}));
    const stored = storage['user.pass.' + account.id];
    let pass;
    try {
      pass = await decryptPassword(stored, promptEl, account.name || account.id);
    }
    catch (e) {
      syncView.setStatus(
        (e?.message || String(e)) + ' — confirm it, then press again'
      );
      return null;
    }
    return {...account, pass};
  }

  /**
   * Panel-side filter run/dry run: no offscreen job — the granted handle
   * and the Maildir store live here too. The filter object is re-read
   * from storage (never a stale copy), candidates come from the local
   * mirror and every output line lands in the log pane. The '__all__'
   * pick resolves to every runnable filter of the picked account and
   * runs FIRST MATCH WINS per message (the options page's rule): the
   * stored order is the precedence, and a match whose destination IS
   * the source dir anchors the message in place — later filters never
   * move it elsewhere. One failing candidate or move never stops the
   * rest. A run in flight pins both filter buttons (applyPending) until
   * it settles; closing the panel mid-run lets it finish — every
   * moveMessage is an independent atomic rename, so partial runs are
   * always safe.
   */
  async function runFilterJob(kind, accountId, dir, detail) {
    // one walk at a time — claimed BEFORE the first await: the button pin
    // (applyPending) only lands later, and a double click would otherwise
    // start two walks through the loadFilters/openStore window
    if (filterRunning) {
      return;
    }
    filterRunning = true;
    try {
      await runFilterJobBody(kind, accountId, dir, detail);
    }
    finally {
      filterRunning = false;
      applyPending();
    }
  }

  async function runFilterJobBody(kind, accountId, dir, detail) {
    const picked = findAccount(accountId);
    if (!picked) {
      syncView.setStatus('account "' + accountId + '" is not configured (options page)');
      return;
    }
    if (!dir) {
      return;   // the view keeps the buttons disabled without a dir anyway
    }
    const filters = await loadFilters().catch(() => []);
    const runnable = f => f && f.enabled !== false &&
      typeof f.query === 'string' &&
      (f.action === 'stop' || f.folder) &&
      (!f.accountId || f.accountId === picked.id);
    let chosen;
    if (detail?.filterId === '__all__') {
      // every runnable filter joins the walk — including ones whose
      // destination IS the source dir: first match wins per message and
      // a self-targeted winner anchors its messages in place instead of
      // letting later filters move them elsewhere (runAllFilters)
      chosen = filters.filter(runnable);
      if (!chosen.length) {
        syncView.setStatus('no runnable filters — re-check the options page');
        return;
      }
    }
    else {
      const filter = filters.find(f => f && f.id === detail?.filterId);
      if (!filter || !runnable(filter)) {
        syncView.setStatus('the selected filter is gone or not runnable — re-check the options page');
        return;
      }
      chosen = [filter];
    }
    const fs = await getRootHandle().catch(() => null);
    if (!fs) {
      syncView.setStatus('no granted directory — run the picker first');
      return;
    }
    let store = null;
    try {
      store = await openStore(fs, picked.slug, picked.id);
    }
    catch (e) {
      syncView.setStatus('cannot open the local mirror: ' + (e?.message || e));
      return;
    }
    // a single pick whose destination IS the source dir never starts:
    // compared through the account's delimiter spelling ('/'-typed
    // filter paths vs the canonical listFolders names); the run.mjs
    // guard repeats the check as the last line of defence. A stop
    // filter names no destination — the guard does not apply.
    if (detail?.filterId !== '__all__' &&
        chosen[0].action !== 'stop' &&
        sameFolder(chosen[0].folder, dir, store.delimiter)) {
      syncView.setStatus(`source and destination are both "${dir}" — filter not run`);
      return;
    }
    const dry = kind === 'dry-filter-dir';
    const scope = FILTER_SCOPES.includes(detail?.scope) ? detail.scope : 'unread';
    // log(content, cls) → the pane's 'filter' type ('' plain, 'hint',
    // 'warn', 'system' bordered — the run.mjs output contract)
    const note = (content, cls = '') => syncView.localNote(content, cls, 'filter');
    applyPending();
    const t0 = Date.now();
    try {
      syncView.setStatus((dry ? 'dry-running' : 'running') + ' filter' +
        (chosen.length > 1 ? 's' : '') + ' on ' + dir + '…');
      const totals = {candidates: 0, matched: 0, moved: 0, kept: 0};
      if (detail?.filterId === '__all__') {
        // first match wins across the stored order: one walk decides
        // every message's destination (a self-targeted winner anchors
        // its messages in place); match lines name the filter's 1-based
        // position in the STORED list (stable options-page order)
        const res = await runAllFilters(store, {
          dir,
          filters: chosen,
          accountId: picked.id,
          scope,
          dry,
          filterNoOf: f => {
            const i = filters.findIndex(g => g && g.id === f.id);
            return i >= 0 ? i + 1 : null;
          },
          log: note
        });
        Object.assign(totals, res);
      }
      else {
        const res = await runFilter(store, {
          dir,
          filter: chosen[0],
          accountId: picked.id,
          scope,
          dry,
          filterNo: null,
          log: note
        });
        totals.candidates = res.candidates;
        totals.matched = res.matched;
        totals.moved = res.moved;
        totals.kept = res.kept;
      }
      const secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
      note(`filter ${dry ? 'dry run' : 'run'} finished` +
        (chosen.length > 1 ? ` (${chosen.length} filter(s))` : '') + ': ' +
        `${totals.candidates} candidate(s), ${totals.matched} matched` +
        (totals.kept ? ` (${totals.kept} kept in place)` : '') +
        (dry ? '' : `, ${totals.moved} moved`) + ` (${secs}s)`, 'system');
      // the renames were page-local file operations no other page can
      // see: every open mail client gets the heads-up to refresh its
      // tree and reconcile its open folder
      if (!dry && totals.moved > 0) {
        chrome.runtime.sendMessage({
          type: 'sync-refresh',
          accountId: picked.id,
          slug: picked.slug
        }).catch(() => {});
      }
      syncView.setStatus(null);
    }
    catch (e) {
      syncView.setStatus('filter run failed: ' + (e?.message || e));
      note('filter run FAILED: ' + (e?.stack || e), 'warn');
    }
    finally {
      applyPending();
    }
  }

  syncView.addEventListener('sync-request', async e => {
    const {kind, account: accountId, dir, dirs} = e.detail;
    if (FILTER_KINDS.has(kind)) {
      await runFilterJob(kind, accountId, dir, e.detail);
      return;
    }
    // pin NOW, before any await: for the destructive discard this pin is
    // the dedupe (the button disables while its job is pending), and
    // resolveSyncAccount / confirmDiscard below are awaits — a double
    // click would otherwise pass through that window and submit twice.
    // Queued sync kinds fold in the engine's queue, so their pin is
    // bookkeeping only (setPendingButtons never disables those buttons).
    const rid = 'job-' + Date.now().toString(36) + '-' + (++ridSeq);
    pendingRids.set(rid, BTN_OF_KIND.get(kind));
    applyPending();
    const unpin = () => {
      pendingRids.delete(rid);
      applyPending();
    };
    const picked = findAccount(accountId);
    if (!picked) {
      unpin();
      syncView.setStatus('account "' + accountId + '" is not configured (options page)');
      return;
    }
    // the suggested-dirs job carries the view's dirty-report list — never
    // submit an empty one (the view keeps the button disabled anyway)
    const dirtyDirs = kind === 'sync-dirs'
      ? (Array.isArray(dirs) ? dirs : []).filter(d => typeof d === 'string' && d)
      : null;
    if (kind === 'sync-dirs' && !dirtyDirs.length) {
      unpin();
      return;
    }
    const account = await resolveSyncAccount(picked);
    if (!account) {
      unpin();
      return;
    }
    if (kind === 'discard' && !(await confirmDiscard(account))) {
      unpin();
      return;
    }
    // bare:true — this is the ONE unfiltered submitter: the sync
    // interface's filter row stays manual (the worker's default-on
    // filter attach applies to every other 'sync-request' source)
    const payload = {type: 'sync-request', rid, kind, account, dir, bare: true};
    if (kind === 'sync-dirs') {
      payload.dirs = dirtyDirs;
    }
    const res = await chrome.runtime.sendMessage(payload)
      .catch(err => ({ok: false, error: err?.message || String(err)}));
    if (!res?.ok || res?.started === false) {
      // never enqueued: unpin and explain
      unpin();
      syncView.setStatus(
        'request rejected: ' + (res?.reason || res?.error || 'unknown')
      );
    }
    else {
      syncView.setStatus(null);
      if (kind !== 'discard') {
        // the unfiltered-run notice: this panel's own submissions are the
        // ONE bare submitter (its filter row stays manual) — new INBOX
        // mail this run pulls is routed by no filter here, and the
        // engine's sweep filters it on the next filtered run instead
        syncView.localNote(
          'this run runs unfiltered (the panel keeps filters manual) — ' +
          'new INBOX mail it pulls is filtered by the next filtered run',
          'hint');
      }
      if (kind === 'sync-dirs') {
        // the store self-clears the picked dirs at enqueue: re-read now
        // so the suggested line empties (and the button disables) at once
        refreshDirty().catch(() => {});
      }
    }
  });

  async function confirmDiscard(account) {
    const pref = prefOf('discard');
    if (pref === 'yes') {
      syncView.localNote('discard approved automatically by preference', 'hint');
      return true;
    }
    if (pref === 'no') {
      syncView.localNote('discard declined automatically by preference', 'hint');
      return false;
    }
    try {
      const choice = await promptEl.askChoice(
        'Discard the local copy of "' + (account?.name || account?.id) + '"?\n\n' +
        'Every message is wiped from the granted directory and lastSyncAt ' +
        'resets. The server copy is NOT touched; press Sync for the full ' +
        're-pull.',
        ['Discard', 'Keep'],
        {label: 'Cancel'}
      );
      return choice === 'Discard';
    }
    catch {
      return false;
    }
  }

  return {open, close, isOpen, setAccount};
}

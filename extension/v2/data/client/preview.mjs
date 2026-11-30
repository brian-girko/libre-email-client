import './components/email-view.js';
import './components/emails-view.js';
import {getMailApi} from './mail.mjs';
import {FONT_SCALE_DEFAULTS, normalizeFontScale} from './font-scale.mjs';
import {starColorOf} from './star-colors.mjs';

let el = null;
let list = null;

const MODES = ['remote', 'block', 'text'];

async function displayMode(accountId) {
  const res = await chrome.storage.local.get({
    ['email.displayMode.' + accountId]: null,
    ['email.showRemoteContent.' + accountId]: false
  });
  if (MODES.includes(res['email.displayMode.' + accountId])) {
    return res['email.displayMode.' + accountId];
  }
  return res['email.showRemoteContent.' + accountId] ? 'remote' : 'block';
}

async function fontScale() {
  const res = await chrome.storage.local.get(FONT_SCALE_DEFAULTS);
  return normalizeFontScale(res['ui.font.scale']);
}

// Cards are identified by (folder, uid): all-folder search results can
// carry the same numeric uid in two folders, and a body must always be
// read from the message's OWN folder — the api's open-dir slot is never
// trusted. `folder` (not `dir`) is the expando property on the card
// element: `dir` is a reflected HTMLElement property (the HTML dir
// attribute) and must not be clobbered.
function cardFor(dir, uid) {
  return [...el.children].find(node =>
    (node.folder ?? null) === (dir ?? null) && Number(node.uid) === Number(uid)) ?? null;
}

// Account-wide card settings, memoized per opened batch: a broad "open
// all" used to issue two chrome.storage reads PER CARD up front.
let prefsCache = null;   // {accountId, displayMode, fontScale}

async function batchPrefs(accountId) {
  if (prefsCache?.accountId === accountId) {
    return prefsCache;
  }
  const [display, scale] = await Promise.all([displayMode(accountId), fontScale()]);
  prefsCache = {accountId, displayMode: display, fontScale: scale};
  return prefsCache;
}

// Body reads are capped: one FETCH per card all fired at once used to pin
// every opened message's bytes in memory at the same time (and one slow
// read held the whole batch back).
const READ_LANES = 3;
let readsActive = 0;
const readsQueue = [];

function pumpReads() {
  while (readsActive < READ_LANES && readsQueue.length) {
    const job = readsQueue.shift();
    readsActive++;
    job().catch(() => {}).finally(() => {
      readsActive--;
      pumpReads();
    });
  }
}

function add(accountId, dir, uid, {skipPrefs = false} = {}) {
  if (cardFor(dir, uid)) {
    return;
  }
  const card = document.createElement('email-view');
  card.uid = uid;
  card.folder = dir ?? null;
  card.color = list.starColor(dir, uid);
  el.append(card);
  if (!skipPrefs) {
    // single-card path: resolve the account-wide settings and apply
    (async () => {
      try {
        const p = await batchPrefs(accountId);
        card.displayMode = p.displayMode;
        card.fontScale = p.fontScale;
      }
      catch {}
    })();
  }
  const load = async () => {
    // cleared before its lane ran — nobody is going to display the bytes
    if (!card.isConnected) {
      return;
    }
    try {
      const api = await getMailApi(accountId);
      const raw = await api.readFile(uid, dir);
      if (cardFor(dir, uid) !== card) {
        return;
      }
      card.raw = raw;
    }
    catch (e) {
      if (cardFor(dir, uid) !== card) {
        return;
      }
      card.fail(e?.message || String(e));
    }
  };
  readsQueue.push(load);
  pumpReads();
}

function remove(dir, uid) {
  cardFor(dir, uid)?.remove();
}

function clear() {
  for (const card of [...el.children]) {
    card.remove();
  }
}

function showAll(accountId, targets) {
  clear();
  prefsCache = null;   // one fresh settings read per opened batch, not per card
  // one {dir, uids} group per folder the previewed rows came from
  const flat = [];
  for (const {dir, uids} of Array.isArray(targets) ? targets : []) {
    for (const uid of uids ?? []) {
      if (uid != null) {
        flat.push({dir, uid});
      }
    }
  }
  const skipPrefs = flat.length > 1;
  for (const {dir, uid} of flat) {
    add(accountId, dir, uid, {skipPrefs});
  }
  if (skipPrefs) {
    // apply the batch's settings once, to every card it opened
    batchPrefs(accountId).then(p => {
      for (const {dir, uid} of flat) {
        const card = cardFor(dir, uid);
        if (card) {
          card.displayMode = p.displayMode;
          card.fontScale = p.fontScale;
        }
      }
    }).catch(() => {});
  }
}

function init(element, listView, dirsView) {
  el = element;
  list = listView;
  el.addEventListener('close', e => {
    const uid = e.detail?.uid;
    if (uid == null) {
      return;
    }
    // the card that emitted the event is the target — its folder scopes
    // the removal
    remove(e.target?.folder ?? null, uid);
  });
  el.addEventListener('clear', () => {
    clear();
  });
  list.addEventListener('email-preview', e => {
    const {accountId, targets} = e.detail ?? {};
    if (accountId == null || !Array.isArray(targets)) {
      return;
    }
    showAll(accountId, targets);
  });
  list.addEventListener('email-gone', e => {
    const {dir, uids} = e.detail ?? {};
    for (const uid of uids ?? []) {
      remove(dir, uid);
    }
  });
  el.addEventListener('star', e => {
    const detail = e.detail;
    if (!detail || detail.uid == null) {
      return;
    }
    list.dispatchEvent(new CustomEvent('star', {
      detail: {dir: e.target?.folder ?? null, uids: [detail.uid], color: detail.color},
      bubbles: true,
      composed: true
    }));
  });
  const forwardMove = type => e => {
    const uid = e.detail?.uid;
    if (uid == null) {
      return;
    }
    list.dispatchEvent(new CustomEvent(type, {
      detail: {dir: e.target?.folder ?? null, uids: [uid]},
      bubbles: true,
      composed: true
    }));
  };
  el.addEventListener('trash', forwardMove('trash'));
  el.addEventListener('archive', forwardMove('archive'));
  list.addEventListener('flags-applied', e => {
    const {dir, uids} = e.detail ?? {};
    for (const uid of uids ?? []) {
      const card = cardFor(dir, uid);
      if (card) {
        card.color = list.starColor(dir, uid);
      }
    }
  });
  dirsView.addEventListener('dir-selected', () => {
    clear();
  });
}

// Reconcile one open card with the filename truth — the fs-event router's
// mail-view call. The message's file was renamed away (a flag rewrite or
// folder move from another context) or deleted under the open preview, and
// NO fs-event ever changes email content (flag truth lives in the maildir
// filename; 'change' events are never routed here), so the body/iframe is
// never re-parsed: readFlags() touches only the toolbar; a gone message
// closes the card. A closed card is a no-op; a transient read failure
// leaves the card as it is. The flags are read from the card's OWN folder.
async function refresh(accountId, dir, uid) {
  if (accountId == null || dir == null || uid == null) {
    return;
  }
  const card = cardFor(dir, uid);
  if (!card) {
    return;
  }
  let flags;
  try {
    const api = await getMailApi(accountId);
    flags = await api.readFlags(uid, dir);
  }
  catch {
    return;   // no dir open / transient read failure: keep what we have
  }
  if (cardFor(dir, uid) !== card) {
    return;   // the card closed while the read ran
  }
  if (flags == null) {
    card.remove();   // the message is gone from the folder
    return;
  }
  card.color = starColorOf(flags);
}

export {init, refresh};

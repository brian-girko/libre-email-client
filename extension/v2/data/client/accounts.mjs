'use strict';

// accounts.mjs — account enumeration from the granted directory handle.
//
// Every top-level directory of the root handle is an offlineimap-style
// account tree (its name is the sync slug). Accounts are what the
// filesystem shows; the picker's LABEL is the sync interface's format
// ("Name — user@host", the accountLabel helper of the sync registry),
// read from the options-page registry as plain metadata. Ids and every
// behavior stay filesystem-keyed.

import {getPref, setPref} from './prefs.mjs';
import {getRootHandle} from './local-api.mjs';
import {load as loadDirs} from './dirs.mjs';
import {loadAccounts as loadRegistry, accountLabel} from '../sync/client/accounts.mjs';

/**
 * Account directories directly under the granted root, alphabetical.
 * Labels follow the sync interface's format ("Name — user@host",
 * accountLabel in ../sync/client/accounts.mjs): a directory matching a
 * configured account's slug shows the registry name and address instead
 * of the raw slug. Pure metadata read — decrypt:false, so no password is
 * ever touched and no master-password prompt can fire; an unreadable
 * registry, or a dir with no configured account, keeps the plain slug.
 * @returns {Promise<Array<{id, label}>>|null} the account list, or null
 *   when the root enumeration itself failed (no handle, unreadable
 *   listing) — null is how a FAILED read is told apart from a genuinely
 *   EMPTY granted root, which callers treat differently (a failed
 *   enumeration must never wipe or rebuild an already-built picker)
 */
export async function listAccounts() {
  let fs;
  try {
    fs = await getRootHandle();
  }
  catch (e) {
    console.warn('[accounts] root enumeration failed:', e?.message || e);
    return null;
  }
  const out = [];
  try {
    for (const entry of await fs.reader.list('')) {
      if (entry.kind !== 'directory' || entry.name.startsWith('.')) {
        continue;
      }
      out.push({id: entry.name, label: entry.name});
    }
  }
  catch (e) {
    console.warn('[accounts] root enumeration failed:', e?.message || e);
    return null;
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  let registry = [];
  try {
    registry = await loadRegistry(null, {decrypt: false});
  }
  catch {
    /* no readable registry — the plain slug labels stay */
  }
  const bySlug = new Map();
  for (const a of registry) {
    if (a?.slug && !bySlug.has(a.slug)) {
      bySlug.set(a.slug, a);   // first registry match wins on a slug clash
    }
  }
  for (const a of out) {
    const match = bySlug.get(a.id);
    if (match) {
      a.label = accountLabel(match);
    }
  }
  return out;
}

let select = null;

// the sync-events status line keys on the currently selected account
const changeListeners = new Set();

// The <option> ids the picker was last built from — the diff guard of
// refreshAccounts(): an fs-event burst that lists the same tree must not
// churn the select.
let knownIds = '';

/** @returns {string|null} the account picker's current value, if any */
function selected() {
  return select?.value || null;
}

function onSelectionChange(fn) {
  if (typeof fn === 'function') {
    changeListeners.add(fn);
  }
}

function buildOptions(accounts) {
  knownIds = accounts.map(a => a.id).join('\n');
  select.replaceChildren(...accounts.map(account => {
    const opt = document.createElement('option');
    opt.value = account.id;
    opt.textContent = account.label || account.id;
    return opt;
  }));
}

// the empty-root placeholder (the loader's no-accounts state, reused by
// refreshAccounts when the last account dir vanishes): a single disabled
// option whose value must be '' — an <option> without a value attribute
// reads as its text content, so select.value would be the string "No
// accounts" and loadDirs() would treat it as a real id, mkdir'ing a bogus
// account dir on the granted root
function buildEmptyPlaceholder() {
  const opt = document.createElement('option');
  opt.value = '';
  opt.textContent = 'No accounts';
  opt.disabled = true;
  opt.selected = true;
  knownIds = '';
  select.replaceChildren(opt);
}

async function loadAccounts() {
  const accounts = await listAccounts();
  if (accounts === null) {
    // the enumeration FAILED (no handle, unreadable listing) — accounts
    // may well exist: showing "No accounts" would be a lie, so the
    // placeholder says the read failed; the next fs-event re-enumerates
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'Accounts unavailable';
    opt.disabled = true;
    opt.selected = true;
    // knownIds becomes an impossible key: even a later identical-looking
    // empty enumeration must rebuild (the sentinel means "the last
    // enumeration never succeeded", so no diff guard may match it)
    knownIds = '\u0000';
    select.replaceChildren(opt);
    loadDirs(select.value);
    return;
  }
  if (!accounts.length) {
    buildEmptyPlaceholder();
    loadDirs(select.value);
    return;
  }
  buildOptions(accounts);
  const saved = await getPref('account', null);
  const match = saved && accounts.find(a => a.id === saved);
  select.value = match ? match.id : accounts[0].id;
  loadDirs(select.value);
}

/**
 * The fs-event router's accounts-view callable: an account directory
 * appeared under, or was removed from, the granted root while this page is
 * open (root-level single-segment events, data/client/fs-events.mjs).
 * Re-enumerates and reconciles the picker in place — a repeat enumeration
 * rebuilds nothing, a FAILED one (null) leaves the picker untouched, the
 * open account surviving keeps both its value and its loaded tree, a
 * vanished (or first-ever) account falls back exactly like the loader --
 * pref match, else first -- and loads that fallback's tree, and a genuine
 * EMPTY root (the last account dir removed) takes the loader's "No
 * accounts" placeholder instead of silently keeping the stale options.
 */
async function refreshAccounts() {
  if (!select) {
    return;
  }
  const accounts = await listAccounts();
  if (accounts === null) {
    return;   // a failed/unreadable enumeration must not wipe the picker
  }
  const key = accounts.map(a => a.id).join('\n');
  if (key === knownIds) {
    return;   // unchanged since the last build: skip the churn
  }
  if (!accounts.length) {
    // genuinely empty (the last account dir is gone): mirror the loader's
    // empty state and announce it — the old options must not survive
    buildEmptyPlaceholder();
    loadDirs(select.value);
    for (const fn of changeListeners) {
      fn(selected());
    }
    return;
  }
  const ids = new Set(accounts.map(a => a.id));
  const prev = select.value;
  buildOptions(accounts);
  if (prev && ids.has(prev)) {
    select.value = prev;   // the open account survived: keep it, no reload
    return;
  }
  const saved = await getPref('account', null);
  const match = saved && accounts.find(a => a.id === saved);
  select.value = match ? match.id : accounts[0].id;
  setPref('account', select.value).catch(() => {});
  loadDirs(select.value);
  for (const fn of changeListeners) {
    fn(selected());
  }
}

function init(element) {
  select = element;
  select.addEventListener('change', () => {
    setPref('account', select.value);
    loadDirs(select.value);
    for (const fn of changeListeners) {
      fn(selected());
    }
  });
  loadAccounts();
}

export {init, selected, onSelectionChange, refreshAccounts};

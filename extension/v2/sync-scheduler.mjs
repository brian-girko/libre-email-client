// sync-scheduler.mjs — automated sync scheduling on chrome.alarms.
//
// A fully independent worker-level module: side-effect imported by the
// worker, it registers its own chrome.runtime.onMessage and
// chrome.alarms.onAlarm listeners and shares nothing with the worker's
// own switch. It performs no syncs of its own — it feeds the regular
// chain: ensure('sync') boots the shared offscreen engine on demand and
// the job travels over as {type:'sync-job'}, exactly like the worker's
// own 'sync-request' forward.
//
// Two timers per account, both one-shot alarms that re-arm as they go
// (all timers configurable via chrome.storage.local, read fresh on
// every arm/fire):
//
//   dirty  — a client edit ('sync-dirty-report') re-arms
//            'sync.auto.dirty.<accountId>' to fire
//            <sync.auto.dirtyDelay> seconds out (default 60; Chrome
//            delays alarm delivery below 30s, and a burst of edits
//            coalesces into the last report), then a fired alarm
//            submits ONE 'sync-dirs' job carrying exactly the dirs the
//            dirty store lists for that account. A full run is
//            deliberately avoided here: 'sync' resets the account's
//            full timer, and a full op would wipe dir marks that landed
//            after the job was read — wrong for an early alarm. An
//            offline fire postpones the same way the full cadence does:
//            the alarm re-arms 30s out and re-checks until the network
//            is back — marks survive untouched either way.
//
//   full   — every configured account gets its own
//            'sync.auto.full.<id>' alarm, keyed on the registry id
//            (slugs change with user/host/port; the options-page id
//            does not). It is one-shot: the fire re-arms the next one
//            before submitting, so the result is a self-continuing
//            cadence — one skipped run (an unresolvable password, the
//            browser offline) is retried by the NEXT alarm
//            <sync.auto.fullInterval> seconds later (default 900),
//            never remembered here. A FAILED run counts one strike
//            against the account, and the next alarm is pulled
//            forward to a short retry delay that doubles per
//            consecutive failure, capped at the full cadence — a clean
//            FULL run (the engine's terminal 'sync-job-settled'
//            broadcast) wipes the strikes. Connectivity is part of the
//            loop: before every submit navigator.onLine is read
//            (fail-open — an environment without it, tests, runs as
//            online); an offline browser does not submit (a doomed job
//            would only burn the engine's connect timeout) — the cycle
//            is POSTPONED onto the alarm floor instead (this alarm
//            re-armed 30s out), and every re-fire re-checks until the
//            network is back, then submits and resumes the normal
//            cadence: no strike, no page-side event, no keep-alive —
//            just a warning line per postpone. A return from
//            idle/locked (a real worker wake; service workers never
//            receive the web's 'online' event) still pulls every armed
//            full alarm forward to the retry delay, strike-informed, so
//            a flapping network backs off too — a postpone alarm is
//            already due inside that floor and is left alone. A
//            manual full sync
//            (client combo or sync interface — both arrive as a
//            'sync-request', which this module eavesdrops on) resets
//            THAT account's timer alone: the next automated run lands
//            one interval after the manual one, every other account's
//            cadence is untouched. A 'discard' counts as one too — the
//            local copy is gone, the next full run re-pulls it.
//
// The full account config — password included, decrypted just-in-time
// WITHOUT a prompt element — travels IN the job (the engine document
// has no chrome.storage): plain stored passwords always run; encrypted
// ones need master.pass in chrome.storage.session (cached by whoever
// last confirmed it in a page). A missing master = one logged skip:
// dirty marks stay, the full timer keeps its cadence and retries.
// Scheduled full runs carry the stored filter list, so the engine routes
// the run's new INBOX pulls straight into their filter destinations while
// they land — like the mail client's own full syncs.
//
// Bookkeeping: the scheduler's submissions reach the engine directly,
// and the engine's 'sync-request-accepted' broadcast clears their marks
// through dirty.mjs at acceptance — the same path every other submitter
// uses, and the ONLY clear the scheduler's jobs get: no second wipe of
// its own after the ack (a clear fired then would erase marks re-stamped
// by edits submitted after acceptance — edits the in-flight job may
// never cover). That ack only says the job was ENQUEUED; how it ENDED
// arrives later, on the engine's terminal 'sync-job-settled' broadcast
// (one per run, rid included). A run that failed has its marks handed
// back by the engine's 'sync-pending-dirs' reports, which re-arm the
// dirty alarm here — each report counts one strike against the account,
// and a single failing run's double report (the handed-back dirs + the
// interloper scan) is deduped by rid, so one run counts once. A dir
// whose pending state KEEPS failing (a core build without the MOVE
// export, a wedged gate) would otherwise resubmit the same doomed job
// every base delay forever, so consecutive strikes double the delay up
// to the full cadence. Full-run strikes move ONLY on the settled
// report: a failed FULL run (whoever submitted it) strikes the account,
// a clean FULL run wipes them — a scoped sync-dirs run or a discard
// says nothing about the full cadence's health and touches neither. Any
// clean run's 'sync-synced' broadcast still wipes the PENDING strikes —
// recovery is instant and one-off failures never back off.
//
// Alarms persist beyond the worker's lifetime; the registry does not.
// On every boot the alarm set is reconciled against the registry and
// the settings: stale names are dropped, missing full cadences are
// (re)started, and a disabled switch clears the whole set. A FAILED
// registry read aborts the reconcile before any alarm is touched — an
// unreadable registry is not an empty one (an empty answer would drop
// every armed alarm as stale), so the next boot/event retries instead.
//
// Out-of-cycle triggers: a master.pass write into chrome.storage.session
// (any page, any write with a value) runs the full-boot sweep — accounts
// that skipped for an unconfirmed master sync right away. A new account in
// chrome.storage.local (options page or welcome wizard) gets its full
// cadence armed the moment it exists — boot reconcile only saw the old
// registry. The engine's post-run 'sync-pending-dirs' state report re-arms
// the account's dirty alarm, so dirs left holding pending moves resync on
// the dirty cadence. A return from idle/locked pulls every armed full
// alarm forward to the strike-backed retry delay — the accounts that
// FAILED while offline stop waiting out their cadence (an offline skip
// no longer waits at all: it postpones itself to the 30s alarm floor,
// so only a run that failed ON the network needs the pull-forward; a
// worker wake: the web's 'online' event never reaches a service
// worker, and cannot wake one).
// The context menu adds two more: a full sweep ('Sync Now') and a badge
// sweep ('Update Badge Now' — syncBadgeDirs, one 'sync-dirs' job per
// badge-enabled account over its badge-defined folder, or over the
// account's dirty-store dirs for query-mode badges, submitted at once
// with no alarm). Two more triggers use that same badge sweep: the
// options page's badge 'Check now' and the wake from idle/locked
// ('sync.auto.idleEnabled') — a return from idle counts the badge
// folders instead of running a full account sweep. Offline, the badge
// sweep postpones too — onto its own fixed 'sync.auto.badge.postpone'
// alarm (one for the whole sweep, no account id): every 30s re-fire
// re-checks navigator.onLine, and the first online fire drops the
// alarm and runs the sweep; any ONLINE sweep run (idle end, menu,
// 'Check now') consumes a leftover postpone alarm as its first chained
// step, so a stale timer can never fire a duplicate sweep.

'use strict';

import {ensure} from '/core/offscreen.mjs';
import {dlog} from '/core/debug-log.mjs';
import {loadAccounts, decryptPassword, loadGatePrefs} from '/data/sync/client/accounts.mjs';
import {delimiterFor} from '/data/sync/client/delimiter.mjs';
import {loadIgnores} from '/data/sync/ignore.mjs';
import {loadFilters} from '/data/sync/filters/route.mjs';
import {recordRun, sweepWatermark} from '/data/sync/audit.mjs';
import {getNeeded} from '/dirty.mjs';

const ENABLED = 'sync.auto.enabled';
const FULL_ENABLED = 'sync.auto.fullEnabled';
const DIRTY_ENABLED = 'sync.auto.dirtyEnabled';
const DIRTY_DELAY = 'sync.auto.dirtyDelay';
const IDLE_ENABLED = 'sync.auto.idleEnabled';
const FULL_INTERVAL = 'sync.auto.fullInterval';

const DIRTY_PREFIX = 'sync.auto.dirty.';   // keyed by the report's id
const FULL_PREFIX = 'sync.auto.full.';     // keyed by the registry id

// the documented defaults: a 15-min full cadence, edits coalescing into
// a 60s dirty alarm — Chrome delays alarm delivery below 30s, so the
// dirty alarm never sits under that floor
const DEFAULT_DIRTY_S = 60;
const DEFAULT_FULL_S = 900;

// the hard floors: Chrome's alarm delivery granularity for the dirty
// delay, and a 5-minute minimum cadence for the full run
const MIN_DIRTY_S = 30;
const MIN_FULL_S = 300;

// the failure-retry floor: a FIRST failed full run retries a minute out
// instead of a full cadence later (Chrome delays alarm delivery below
// 30s, so the pull-forward and every retry re-arm never sit under an
// undeliverable delay)
const RETRY_S = 60;

// the offline-postpone interval: before every submit navigator.onLine
// is read, and an offline browser postpones its cycle onto this floor —
// the smallest alarm delay Chrome delivers without pushing it out to
// 30s anyway. Each postponed fire re-checks and re-arms until the
// network is back; no page-side 'online' event (a service worker never
// receives it) and no keep-alive — just a warning line per postpone.
const NETWAIT_S = 30;

// the badge sweep's postpone alarm: one fixed name for the whole sweep
// (no account id — the sweep is account-multiplexed by the trigger).
// It exists ONLY while offline: the first online fire — or any online
// sweep run — consumes it, so a stale timer can never double-fire the
// sweep behind a trigger that already ran.
const BADGE_POSTPONE = 'sync.auto.badge.postpone';

// return-from-idle trigger threshold: 10 minutes of inactivity — the
// onStateChanged detection interval (seconds; re-asserted per wake)
const IDLE_SECONDS = 600;
try {
  chrome.idle.setDetectionInterval(IDLE_SECONDS);
}
catch (e) {
  dlog('scheduler', '[scheduler] idle threshold not set:',
    e?.message || e);
}

let chain = Promise.resolve();   // scheduled submissions never run concurrently

// --------------------------------------------------------- connectivity

/**
 * The connectivity read every submit gate rides on. navigator is read
 * fail-open — anything but an explicit `false` runs as online: an
 * environment without navigator at all (older tests), and hosts that
 * expose a navigator without an onLine read (node) too. A captive
 * portal answers 'true' just like any OS-level lie: the engine's own
 * connect timeout is the next line of defense, and a failed run
 * strikes like any other.
 */
function online() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

// ------------------------------------------------------------- settings

async function settings() {
  const res = await chrome.storage.local
    .get([ENABLED, FULL_ENABLED, DIRTY_ENABLED, DIRTY_DELAY, IDLE_ENABLED,
      FULL_INTERVAL])
    .catch(() => ({}));
  const delay = Math.round(Number(res[DIRTY_DELAY]) || DEFAULT_DIRTY_S);
  const full = Math.round(Number(res[FULL_INTERVAL]) || DEFAULT_FULL_S);
  return {
    enabled: res[ENABLED] !== false,
    fullEnabled: res[FULL_ENABLED] !== false,
    dirtyEnabled: res[DIRTY_ENABLED] !== false,
    idleEnabled: res[IDLE_ENABLED] !== false,
    // Chrome delays alarm delivery below 30s — keep the floor honest
    delayMs: Math.max(MIN_DIRTY_S, delay) * 1000,
    fullMs: Math.max(MIN_FULL_S, full) * 1000
  };
}

// -------------------------------------------------------------- alarms

/**
 * Debug trace: one line per account with its next scheduled run — when
 * it goes off and WHY (dirty resync vs full cadence). Re-armed alarms
 * replace one-shot names, so this is always the true picture.
 */
async function logNextRuns(tag) {
  try {
    const [accounts, all] = await Promise.all([
      registry(),
      chrome.alarms.getAll()
    ]);
    const rows = [];
    for (const alarm of all.filter(a => isOurs(a.name))) {
      // the badge postpone carries no account id — nothing to resolve
      const kind = alarm.name === BADGE_POSTPONE
        ? 'badge-wait'
        : alarm.name.startsWith(DIRTY_PREFIX) ? 'dirty' : 'full';
      const acc = kind === 'badge-wait' ? null : findAccount(accounts,
        alarm.name.slice(kind === 'dirty' ? DIRTY_PREFIX.length
                                          : FULL_PREFIX.length));
      const when = alarm.scheduledTime
        ? new Date(alarm.scheduledTime).toISOString()
        : 'no scheduledTime';
      const inMs = alarm.scheduledTime
        ? ' (in ' + Math.max(0, alarm.scheduledTime - Date.now()) + ' ms)'
        : '';
      rows.push((acc ? (acc.name || acc.id) : alarm.name) +
        ' → ' + when + inMs + ' [' + kind + ']');
    }
    rows.sort();
    dlog('scheduler', '[scheduler] next runs' +
      (tag ? ' (after ' + tag + ')' : '') + ':',
      rows.length ? '\n  ' + rows.join('\n  ') : 'none');
  }
  catch (e) {
    dlog('scheduler', '[scheduler] next-run trace failed:', e?.message || e);
  }
}

function rearm(name, ms, tag) {
  return chrome.alarms.create(name, {when: Date.now() + ms})
    .then(() => logNextRuns(tag));
}

function armFull(id, fullMs, tag) {
  return rearm(FULL_PREFIX + id, fullMs, tag || 'full rearm ' + id);
}

function armDirty(id, delayMs, tag) {
  return rearm(DIRTY_PREFIX + id, delayMs, tag || 'dirty rearm ' + id);
}

// ------------------------------------------------------------ strikes

// Consecutive-failure strikes, persisted in session storage (a worker
// restart between cycles must not forget them). Strike N arms the retry
// alarm at baseMs × 2^(N−1), capped at the full cadence: a permanently
// failing state settles into the full-sync rhythm instead of hammering
// every base delay, while the first failure still retries at the base.
// Two stores, one shape:
//
//   PENDING_STREAK_KEY — the dirty path's pending-dirs reports, base =
//                        the dirty delay
//   FULL_STREAK_KEY    — failed full runs, base = the RETRY_S floor
//
// Every key spelling an account may be armed under (id and slug) shares
// one count.
const PENDING_STREAK_KEY = 'sync.auto.pendingStreaks';
const FULL_STREAK_KEY = 'sync.auto.fullStreaks';

/** the store's streak map; storage failure degrades to an empty one */
async function readStreaks(storeKey) {
  try {
    return (await chrome.storage.session.get(storeKey))?.[storeKey] || {};
  }
  catch {
    return {};
  }
}

/** one more strike for the keys (one shared count); storage failure
 *  degrades to strike 1 */
async function bumpStreak(keys, storeKey) {
  try {
    const streaks = await readStreaks(storeKey);
    const n = (Number(streaks[keys[0]]) || 0) + 1;
    const patch = {...streaks};
    for (const key of keys) {
      patch[key] = n;
    }
    await chrome.storage.session.set({[storeKey]: patch});
    return n;
  }
  catch {
    return 1;
  }
}

/** wipe the strikes of every key spelling the account may be armed under */
async function resetStreaks(keys, storeKey) {
  try {
    const streaks = await readStreaks(storeKey);
    let changed = false;
    for (const key of keys) {
      if (key in streaks) {
        delete streaks[key];
        changed = true;
      }
    }
    if (changed) {
      await chrome.storage.session.set({[storeKey]: streaks});
    }
  }
  catch {}
}

/** the strike-backed retry delay: N strikes double the base from the
 *  first failure on, capped at the full cadence */
function retryMs(baseMs, capMs, strikes) {
  return Math.min(baseMs * 2 ** Math.max(0, strikes - 1), capMs);
}

// One failing run can reach this module as TWO 'sync-pending-dirs'
// broadcasts (the failed dirs reportUnsynced hands back, then the
// post-run interloper scan's own report). The worker's marks are
// idempotent (first stamp wins), but every report would bump the
// pending strikes — one run doubling the backoff twice over. Reports
// tagged with the job's rid count once; untagged ones (interface jobs
// that ride no rid) count every time, as before.
const PENDING_RIDS = new Map();   // rid → counted (insertion-ordered ring)
const PENDING_RIDS_MAX = 64;

/** records a report's rid; true when that rid already counted one */
function pendingRidSeen(rid) {
  if (typeof rid !== 'string' || !rid) {
    return false;   // untagged report: never deduped
  }
  if (PENDING_RIDS.has(rid)) {
    return true;
  }
  PENDING_RIDS.set(rid, true);
  if (PENDING_RIDS.size > PENDING_RIDS_MAX) {
    PENDING_RIDS.delete(PENDING_RIDS.keys().next().value);
  }
  return false;
}

/** whether an alarm name is one of ours (other modules' are untouched) */
function isOurs(name) {
  return name.startsWith(DIRTY_PREFIX) || name.startsWith(FULL_PREFIX) ||
    name === BADGE_POSTPONE;
}

/** whether one of ours belongs to a kind whose periodic sync is disabled.
 * The badge postpone is NOT a periodic kind: it exists only while an
 * offline sweep waits for the network, and its gates (the master switch,
 * the badge switches) are checked at its own fire — so the kind loop
 * leaves it alone and a dirty/full toggle cannot erase a pending
 * connectivity wait. The wholesale disabled-clear (boot, !cfg.enabled)
 * still reaches it, and clearSchedules sweeps it with the rest. */
function isOursDisabledKind(alarm, cfg) {
  if (alarm.name === BADGE_POSTPONE) {
    return false;
  }
  return alarm.name.startsWith(FULL_PREFIX)
    ? !cfg.fullEnabled
    : !cfg.dirtyEnabled;
}

function dropAlarm(name) {
  return chrome.alarms.clear(name).catch(() => {});
}

// -------------------------------------------------------------- accounts

/** the registry accounts — a FAILED read THROWS: an unreadable registry
 *  is not an empty one, and the callers' answers to an empty one are
 *  destructive (boot reconcile and the fire handlers drop what the
 *  registry does not list) */
async function registry() {
  return loadAccounts(null, {decrypt: false});
}

/** the registry account behind either id spelling */
function findAccount(accounts, id) {
  return accounts.find(a => a.id === id) ??
    accounts.find(a => a.slug === id) ?? null;
}

/** both spellings an account's records may be keyed under */
function accountKeys(acc) {
  return [...new Set([acc.id, acc.slug].filter(Boolean))];
}

/** the dirty dir stamps of one account, under either key spelling — a
 *  failed read THROWS (an unreadable store is not an empty one) */
async function dirtyDirs(id, slug) {
  const needed = await getNeeded();
  return needed[id] || needed[slug] || null;
}

/** the stored filter list for full runs — the engine applies it to the
 *  run's new INBOX pulls in stored order, like the client's own syncs */
async function filters() {
  // one silent retry, then a logged warn: a transient storage failure
  // must not silently strip the filters off this run (matching mail
  // would land in INBOX with no filter pass to catch it)
  const load = () => loadFilters().catch(e => {
    dlog('scheduler', '[scheduler] loading the filter list FAILED — this run runs unfiltered:',
      e?.message || e);
    return [];
  });
  const list = await loadFilters().catch(() => load());
  return Array.isArray(list) ? list : [];
}

// -------------------------------------------------------------- submit

/** rid for a scheduled job: 'auto-' tags it apart from page trackers */
function rid(kind) {
  return 'auto-' + kind + '-' + Date.now().toString(36) + '-' +
    Math.floor(Math.random() * 1e6).toString(36);
}

/**
 * Submits one job straight to the engine over the worker's regular
 * ensure('sync') + 'sync-job' handoff. A service worker never hears its
 * own runtime messages, so the pass-through the worker performs for
 * pages is unrolled here.
 */
async function submitJob(msg) {
  if (!await ensure('sync')) {
    throw new Error('the shared offscreen document would not come up');
  }
  // the run header lands in the persistent audit before the engine
  // answers: what this automated submission actually carried (see
  // data/sync/audit.mjs — 0 filters here is a storage failure, and the
  // audit says so)
  recordRun({
    rid: msg?.rid ?? null,
    accountId: msg?.account?.id ?? null,
    slug: msg?.account?.slug ?? null,
    kind: msg?.kind ?? null,
    filterCount: Array.isArray(msg?.filters) ? msg.filters.length : 0,
    bare: false,
    sweepAt: Number(msg?.sweepAt) || 0,
    source: 'scheduler'
  }).catch(() => {});
  const res = await chrome.runtime.sendMessage(msg)
    .catch(e => { throw new Error(e?.message || String(e)); });
  if (!res) {
    throw new Error('the engine answered nothing');
  }
  if (!res.ok) {
    throw new Error(res.error || res.reason || 'request rejected');
  }
  return res;
}

/**
 * The account's password for a scheduled run: plain stored values (and
 * accounts without one) resolve without a prompt; an encrypted value
 * resolves only when master.pass sits in chrome.storage.session. A
 * thrown error = skip this run (logged by the caller).
 */
async function pass(acc) {
  const stored = (await chrome.storage.local
    .get('user.pass.' + acc.id)
    .catch(() => ({})))['user.pass.' + acc.id] ?? '';
  return decryptPassword(stored, null, acc.name || acc.id);
}

// -------------------------------------------------------------- jobs

/**
 * The dirty alarm fired: submit ONE 'sync-dirs' job carrying exactly
 * the dirty store's dir list for the account. An empty list = the marks
 * were cleared meanwhile (a manual run beat the alarm) — nothing to do.
 * After the engine accepts, the submitted dirs leave the dirty store
 * through its 'sync-request-accepted' broadcast — no scheduler-side
 * clear of its own: a clear fired after this ack would erase marks
 * re-stamped by edits submitted after acceptance, which the in-flight
 * job may never cover. A failed registry or dirty-store read is not an
 * empty one either: the alarm re-arms one delay out and retries, marks
 * stay.
 */
function jobDirty(alarm) {
  const task = chain.then(async () => {
    const cfg = await settings();
    if (!cfg.enabled || !cfg.dirtyEnabled) {
      return;   // disabled since the arm: marks stay, nothing runs
    }
    const id = alarm.name.slice(DIRTY_PREFIX.length);
    // offline: submitting would burn the engine's connect timeout and
    // hand the dirs back as one strike each — postpone instead: this
    // alarm re-arms to the postpone floor and every re-fire re-checks
    // navigator.onLine until the network is back, then the resync
    // submits. Marks stay the whole time (only the engine's acceptance
    // broadcast clears them), so nothing is lost by waiting.
    if (!online()) {
      await armDirty(id, NETWAIT_S * 1000,
        'dirty postponed (offline) ' + id).catch(() => {});
      dlog('scheduler', '[scheduler] dirty:', id,
        '— offline, resync postponed', NETWAIT_S + 's');
      return;
    }
    let acc;
    try {
      acc = findAccount(await registry(), id);
    }
    catch (e) {
      // an unreadable registry is not an empty one: retry next delay
      // instead of dropping the alarm (and the marks' resync) with it
      dlog('scheduler', '[scheduler] dirty: registry read failed —',
        e?.message || e, '— re-arming', id, 'to retry');
      await armDirty(id, cfg.delayMs, 'dirty retry ' + id).catch(() => {});
      return;
    }
    if (!acc) {
      dlog('scheduler', '[scheduler] dirty: no registry account for', id,
        '— alarm dropped');
      await dropAlarm(alarm.name);
      return;
    }
    let marks;
    try {
      marks = await dirtyDirs(acc.id, acc.slug);
    }
    catch (e) {
      // an unreadable dirty store is not an empty one: retry next delay
      dlog('scheduler', '[scheduler] dirty: store read failed —',
        e?.message || e, '— re-arming', id, 'to retry');
      await armDirty(id, cfg.delayMs, 'dirty retry ' + id).catch(() => {});
      return;
    }
    const dirs = marks ? Object.keys(marks).sort() : [];
    if (!dirs.length) {
      return;
    }
    let passValue;
    try {
      passValue = await pass(acc);
    }
    catch (e) {
      setKeyBadge();
      dlog('scheduler', '[scheduler] dirty: skipping', acc.name || acc.id,
        '—', e?.message || e);
      return;   // marks stay: a full cycle (or the next page) picks them up
    }
    const list = await filters();
    const prefs = await loadGatePrefs().catch(() => null);
    // the ignore list rides along like the filters/prefs do (the engine
    // has no chrome.storage): ignored folders are never synced
    const ignores = await loadIgnores(acc).catch(() => []);
    // the delimiter rides along too (no chrome.storage offscreen-side):
    // the engine seeds its store with the server's hierarchy spelling
    const delimiter = await delimiterFor(acc).catch(() => null);
    // the sweep watermark rides along (no chrome.storage offscreen-side):
    // the engine re-filters every INBOX message landed since it
    const sweepAt = await sweepWatermark(acc.id).catch(() => 0);
    // no scheduler-side clear after the ack: the engine's acceptance
    // broadcast is the one clear path — a second wipe here would erase
    // marks re-stamped after acceptance
    const res = await submitJob({
      type: 'sync-job',
      rid: rid('dirs'),
      kind: 'sync-dirs',
      account: {...acc, pass: passValue, ...(delimiter ? {delimiter} : {})},
      dirs,
      // filter parity: the stored list rides along like every other
      // non-interface run — the engine's dirty branch runs the pass over
      // a landed INBOX dir's new pulls
      ...(list.length ? {filters: list} : {}),
      // the stored gate preferences ride along the same way (the engine
      // has no chrome.storage): a headless answer follows the saved
      // 'Purge from server' / 'Drop local dir' choice
      ...(prefs ? {prefs} : {}),
      ...(ignores.length ? {ignores} : {}),
      ...(sweepAt ? {sweepAt} : {})
    });
    if (res.started === false) {
      if (res.reason === 'stopping') {
        // refused inside the Stop window: no acceptance broadcast, the
        // marks keep their stamps — but THIS one-shot alarm is consumed.
        // Re-arm one delay out so the marks' resync retries once the
        // engine document is back (a fresh doc clears its stop flag).
        await armDirty(acc.id, cfg.delayMs,
          'dirty retry (stop window) ' + acc.id).catch(() => {});
        return;
      }
      // any other refusal (bad-request) is permanent for this message —
      // re-arming would loop: logged, marks stay, the next dirty report
      // or the full cycle picks them up
      dlog('scheduler', '[scheduler] dirty: job refused —',
        res.reason || 'unknown reason', '— marks stay for',
        acc.name || acc.id);
    }
  });
  chain = task.catch(() => {});
  return task.catch(e =>
    dlog('scheduler', '[scheduler] dirty run failed:', e?.message || e));
}

/**
 * The raw full-account run body, shared by every trigger — NEVER enqueues
 * itself: re-arm the next alarm FIRST (a manual/triggered run resets
 * THAT account's timer like a manual sync always has), then submit. The
 * re-arm is connectivity-aware: an offline browser re-arms to the
 * POSTPONE floor (NETWAIT_S) instead of the cadence and retires the
 * cycle — every re-fire re-checks navigator.onLine until the network is
 * back, then the run submits and the cadence re-arms from that run. A
 * skipped password retires the cycle right after the (cadence) re-arm;
 * a run that fails BEFORE it can be enqueued (the submit
 * throws, or the engine refuses it inside the Stop window) counts one
 * strike HERE and pulls the just-armed alarm forward to the
 * strike-backed retry delay (see fullRunFailed). A run that fails
 * LATER (a dead bridge, an IMAP connect failure, a session death)
 * strikes through the engine's terminal 'sync-job-settled' broadcast
 * instead — see the message listener — so the retry is minutes out,
 * not a full cadence later, either way. After an accepted run
 * the account's whole dirty record leaves the store through the engine's
 * 'sync-request-accepted' broadcast ('sync' clears the whole account —
 * the full sync covers every dir); a clean FULL run's settled report
 * wipes the strikes.
 * @param {string|{type:string}} tag the logNextRuns cause tag for the re-arm
 * @param {string} passValue the ALREADY-RESOLVED password — unresolved
 *   (null) retires the cycle after the re-arm; the caller decides skip
 *   semantics and badge state BEFORE arming
 */
async function submitFull(acc, cfg, tag, passValue) {
  // offline BEFORE the cadence re-arm: the engine would accept the job
  // and die on the IMAP connect, so the cycle is POSTPONED instead of
  // skipped-and-waited-out — this alarm re-arms to the postpone floor
  // and every re-fire re-checks navigator.onLine until the network is
  // back, then the run submits and re-arms the normal cadence from
  // there. No strike (no doomed job was sent — the loop IS the retry);
  // an idle/locked-return catch-up leaves a postpone alarm alone: it is
  // already due inside the retry floor, and a pull-forward would only
  // push it back.
  if (!online()) {
    await armFull(acc.id, NETWAIT_S * 1000, tag + ' postponed (offline)');
    dlog('scheduler', '[scheduler]', tag, acc.name || acc.id,
      '— offline, cycle postponed', NETWAIT_S + 's');
    return;
  }
  await armFull(acc.id, cfg.fullMs, tag);
  if (passValue == null) {
    return;   // unresolvable password: skipped, retried next cycle
  }
  let res;
  try {
    res = await buildFullJob(acc, passValue).then(submitJob);
  }
  catch (e) {
    await fullRunFailed(acc, cfg, tag, e?.message || e);
    return;
  }
  // no scheduler-side clearAccount after the ack: the engine's
  // acceptance broadcast already wipes the account's whole dirty record
  // ('sync' clears every key spelling) — a second wipe here would erase
  // marks re-stamped after acceptance
  // the ack only carries a reason when the engine REFUSED the job
  // (the Stop window, a bad request): nothing was enqueued, so no
  // settled report will ever arrive for this rid — the strike happens
  // HERE. A job that WAS enqueued reports its end on the terminal
  // 'sync-job-settled' broadcast instead (see the message listener).
  if (res.started === false && res.reason) {
    await fullRunFailed(acc, cfg, tag, 'refused (' + res.reason + ')');
  }
}

/** the payload of one full run — the account with its resolved password,
 *  the delimiter and the stored filters/prefs/ignores riding along (the
 *  engine document has no chrome.storage) */
async function buildFullJob(acc, passValue) {
  const payload = {
    type: 'sync-job',
    rid: rid('full'),
    kind: 'sync',
    account: {...acc, pass: passValue},
  };
  // the delimiter rides along (no chrome.storage offscreen-side)
  const delimiter = await delimiterFor(acc).catch(() => null);
  if (delimiter) {
    payload.account.delimiter = delimiter;
  }
  const [list, prefs, ignores] = await Promise.all([
    filters(),
    loadGatePrefs().catch(() => null),
    loadIgnores(acc).catch(() => [])
  ]);
  // the sweep watermark rides along like the filters do: the engine
  // re-filters every INBOX message that landed since it
  const sweepAt = await sweepWatermark(acc.id).catch(() => 0);
  if (list.length) {
    payload.filters = list;
  }
  if (prefs) {
    payload.prefs = prefs;
  }
  if (ignores.length) {
    payload.ignores = ignores;
  }
  if (sweepAt) {
    payload.sweepAt = sweepAt;
  }
  return payload;
}

/**
 * One failed full run: one more strike against the account, and the
 * just-armed full-cadence alarm replaced by the strike-backed retry
 * delay (RETRY_S doubled per consecutive strike, capped at the full
 * cadence) — a first failure retries in about a minute, a persistently
 * failing account settles back into the full-sync rhythm. The strikes
 * live in the FULL_STREAK_KEY store; a clean full run's 'sync-job-settled'
 * broadcast wipes them (see the message listener).
 */
async function fullRunFailed(acc, cfg, tag, why) {
  const strikes = await bumpStreak(accountKeys(acc), FULL_STREAK_KEY);
  const delay = retryMs(RETRY_S * 1000, cfg.fullMs, strikes);
  dlog('scheduler', '[scheduler]', tag, 'run failed for',
    acc.name || acc.id, '—', why, '— retrying in about ' +
    Math.round(delay / 1000) + 's' +
    (strikes > 1 ? ` (strike ${strikes})` : ''));
  await armFull(acc.id, delay,
    tag + ' failed (strike ' + strikes + ')').catch(() => {});
}

/** writes the action badge: a "…" while a sweep's runs are underway —
 *  every settled run broadcasts 'sync-refresh', the badge recount over it */
function badgeBusy() {
  chrome.action.setBadgeBackgroundColor({color: '#1a73e8'}).catch(() => {});
  return chrome.action.setBadgeText({text: '...'}).catch(() => {});
}

/** swaps the "..." for a key: the account needs the master password (its
 *  stored password is encrypted and none is confirmed in the session) */
function setKeyBadge() {
  chrome.action.setBadgeBackgroundColor({color: '#d93025'}).catch(() => {});
  return chrome.action.setBadgeText({text: '🔑'}).catch(() => {});
}

/**
 * The full alarm fired: resolve the account behind the alarm name and
 * hand the run to the sweep entry (a password failure marks the key
 * badge and retires this cycle — re-armed, retried next alarm). The
 * tail goes back on the shared chain like every other submission: the
 * next alarm's task must wait for THIS run to settle, not for the old
 * tail it chained onto.
 */
function jobFull(alarm) {
  const task = chain.then(async () => {
    const cfg = await settings();
    if (cfg.enabled && cfg.fullEnabled) {
      const id = alarm.name.slice(FULL_PREFIX.length);
      let acc;
      try {
        acc = findAccount(await registry(), id);
      }
      catch (e) {
        // an unreadable registry is not an empty one: retry at the
        // failure floor instead of dropping the cadence's alarm as stale
        dlog('scheduler', '[scheduler] full: registry read failed —',
          e?.message || e, '— re-arming', id, 'to retry');
        await armFull(id, RETRY_S * 1000, 'full retry ' + id)
          .catch(() => {});
        return;
      }
      if (!acc) {
        dlog('scheduler', '[scheduler] full: no registry account for', id,
          '— alarm dropped');
        await dropAlarm(alarm.name);
        return;
      }
      await runFullAccountForSweep(acc, cfg, 'full fired — next ' + acc.id);
    }
    else {
      // disabled since the arm: the cadence is over, nothing to re-arm
      await dropAlarm(alarm.name);
    }
  });
  chain = task.catch(() => {});
  return task.catch(e =>
    dlog('scheduler', '[scheduler] full alarm task failed:',
      e?.message || e));
}

/**
 * The badge sweep's offline-postpone alarm fired — the sweep armed it
 * instead of submitting doomed jobs while the browser was offline. The
 * alarm exists ONLY while the sweep waits for the network: on the first
 * online fire it is consumed (dropped) and the sweep runs under its own
 * cause; still offline, the postpone continues (re-arm to the floor).
 * Gates are re-checked per fire so toggles never need a restart: the
 * master switch or the badge switch off drops the alarm instead of
 * re-arming (the wholesale boot clear covers the rest). A sweep that
 * ran ONLINE in the meantime has already cleared this name — the drop
 * here is a harmless no-op on an alarm that no longer exists.
 */
function jobBadgePostpone(alarm) {
  const task = chain.then(async () => {
    const cfg = await settings();
    const storage = await chrome.storage.local
      .get('badge.enabled')
      .catch(() => ({}));
    if (!cfg.enabled || storage['badge.enabled'] === false) {
      await dropAlarm(alarm.name);   // gated off since the arm: wait over
      return;
    }
    if (!online()) {
      await chrome.alarms.create(alarm.name,
        {when: Date.now() + NETWAIT_S * 1000}).catch(() => {});
      dlog('scheduler', '[scheduler] badge postpone: still offline —',
        're-armed', NETWAIT_S + 's');
      return;
    }
    await dropAlarm(alarm.name);   // consume: the sweep runs from here
    // fire-and-forget ON PURPOSE: syncBadgeDirs queues its own task on
    // the chain this task is already running inside — awaiting it here
    // would deadlock the chain (the sweep would wait for a tail that
    // waits for THIS task). Its own error handling logs any failure.
    syncBadgeDirs('badge postpone end');
  });
  chain = task.catch(() => {});
  return task.catch(e =>
    dlog('scheduler', '[scheduler] badge postpone task failed:',
      e?.message || e));
}

/**
 * One sweep entry: resolve the password BEFORE arming, so the badge
 * shows the key the moment an unresolvable account is hit. A null
 * password still re-arms the cadence (retried next cycle) but submits
 * nothing.
 */
async function runFullAccountForSweep(acc, cfg, tag) {
  let passValue = null;
  try {
    passValue = await pass(acc);
  }
  catch (e) {
    setKeyBadge();
    dlog('scheduler', '[scheduler]', tag, '— skipping', acc.name || acc.id,
      '—', e?.message || e);
    passValue = null;
  }
  await submitFull(acc, cfg, tag, passValue)
    .catch(e => dlog('scheduler', '[scheduler]', tag, 'run failed for',
      acc.name || acc.id, '—', e?.message || e));
}

/**
 * One full run per account — the trigger-driven path shared by the
 * startup sweep, the master-password sweep and the context menu's
 * 'Sync Now'. Already serialized inside the chain, so the raw bodies run
 * directly (chaining from INSIDE a chain task would deadlock: the sweep
 * would await tasks that only resolve once the sweep itself does). One
 * skipped account does not stop the sweep — a retry-next-alarm schedule
 * stays honest for it; the armed cadences land one interval after their
 * run, so the full rhythm recovers by itself.
 * @param {string} cause what asked for the runs ('startup',
 *   'master pass confirmed', 'menu')
 */
function runAllAccounts(cause) {
  const task = chain.then(async () => {
    const cfg = await settings();
    if (!cfg.enabled || !cfg.fullEnabled) {
      return;
    }
    const list = await registry();
    if (!list.length) {
      return;
    }
    dlog('scheduler', '[scheduler]', cause, '— full runs for', list.length,
      'account(s)');
    await badgeBusy();
    for (const acc of list) {
      await runFullAccountForSweep(acc, cfg, cause + ' — next ' + acc.id);
    }
    await logNextRuns(cause);
  });
  chain = task.catch(() => {});
  return task.catch(e =>
    dlog('scheduler', '[scheduler]', cause, 'sweep failed:', e?.message || e));
}

/**
 * A sync pass over exactly the folders the badge counter counts — one
 * 'sync-dirs' job per badge-enabled account, submitted to the engine
 * directly and fired immediately (no alarm, no delay). Like runAllAccounts
 * it never touches the full cadence. Three triggers share it: the context
 * menu's 'Update Badge Now', the options page's badge 'Check now' and a
 * wake from idle/locked ('sync.auto.idleEnabled').
 *
 * What each account contributes follows its badge preference:
 *
 *   folder mode — the defined badge folder, or the engine-side INBOX
 *                 default when none is set; synced unconditionally (a
 *                 server update always shows up in the badge count after
 *                 this run's settled writes)
 *   query mode  — the account's dirty-store marks: the query scans every
 *                 local folder, so the dirs a server update could have
 *                 landed in are exactly the dirs on record; with no marks
 *                 the all-folder scan is already server truth
 *
 * Gates: 'sync.auto.enabled' and the badge switches only — the dirty
 * switch governs the dirty alarm (jobDirty), not an explicit badge pass.
 *
 * The badge recounts by itself: every settled run broadcasts
 * 'sync-refresh', which /badge.mjs consumes.
 * @param {string} cause what asked for the runs ('menu', 'badge check',
 *   'idle end', 'badge postpone end' — the offline-postpone alarm's first
 *   online fire)
 * @returns {Promise<number>} how many jobs the engine accepted (0 when
 *   nothing was worth syncing or something failed before any job went out)
 */
function syncBadgeDirs(cause) {
  const task = chain.then(async () => {
    const cfg = await settings();
    if (!cfg.enabled) {
      return 0;
    }
    const storage = await chrome.storage.local.get(null);
    if (storage['badge.enabled'] === false) {
      return 0;   // badge off: its folders are not a scope worth syncing
    }
    // offline: no doomed submits (they would each burn the engine's
    // connect timeout) — postpone the whole sweep onto the fixed
    // badge-postpone alarm; its re-fires re-check navigator.onLine and
    // the first online fire drops the alarm and runs the sweep. ONLINE,
    // consume any leftover postpone alarm first: a sweep that is about
    // to run must not leave a stale timer behind that would fire a
    // duplicate sweep within the next postpone interval.
    if (!online()) {
      await chrome.alarms.create(BADGE_POSTPONE,
        {when: Date.now() + NETWAIT_S * 1000}).catch(() => {});
      dlog('scheduler', '[scheduler]', cause,
        '— offline, badge sweep postponed', NETWAIT_S + 's');
      return 0;
    }
    await dropAlarm(BADGE_POSTPONE);
    const registryAccounts = await registry();
    const jobs = [];
    const needed = await getNeeded().catch(e => {
      // an unreadable dirty store is not an empty one: degrade to
      // folder-mode-only jobs (query mode needs the marks) — logged
      dlog('scheduler', '[scheduler]', cause,
        ': dirty store read failed — query-mode badge jobs skipped:',
        e?.message || e);
      return {};
    });
    for (const acc of registryAccounts) {
      if (storage['email.badge.' + acc.id] === false) {
        continue;   // per-account opt-out, the same truth buildJob reads
      }
      const mode = storage['email.badgeMode.' + acc.id] === 'query'
        ? 'query'
        : 'folder';
      if (mode === 'folder') {
        const folder = String(storage['email.badgeFolder.' + acc.id] ?? '')
          .trim();
        // the engine-side INBOX default when the badge counts its INBOX
        jobs.push({acc, dirs: [folder || 'INBOX']});
        continue;
      }
      // query mode: every dir the all-folder scan would read server truth
      const marks = needed[acc.id] || needed[acc.slug] || null;
      const dirs = marks ? Object.keys(marks).sort() : [];
      if (dirs.length) {
        jobs.push({acc, dirs});
      }
    }
    if (!jobs.length) {
      dlog('scheduler', '[scheduler]', cause,
        '— no badge folders / dirty marks to sync');
      return 0;
    }
    dlog('scheduler', '[scheduler]', cause, '— dirty badge runs for',
      jobs.length, 'account(s)');
    await badgeBusy();
    let accepted = 0;
    for (const {acc, dirs} of jobs) {
      let passValue;
      try {
        passValue = await pass(acc);
      }
      catch (e) {
        setKeyBadge();
        dlog('scheduler', '[scheduler]', cause, ': skipping',
          acc.name || acc.id, '—', e?.message || e);
        continue;   // marks stay: a full cycle (or the next page) picks them up
      }
      try {
        const list = await filters();
        const prefs = await loadGatePrefs().catch(() => null);
        // the ignore list rides along like the filters/prefs do (the
        // engine has no chrome.storage): ignored folders are never synced
        const ignores = await loadIgnores(acc).catch(() => []);
        // the delimiter rides along (no chrome.storage offscreen-side)
        const delimiter = await delimiterFor(acc).catch(() => null);
        // the sweep watermark rides along (no chrome.storage offscreen-side)
        const sweepAt = await sweepWatermark(acc.id).catch(() => 0);
        const res = await submitJob({
          type: 'sync-job',
          rid: rid('badge-dirs'),
          kind: 'sync-dirs',
          account: {...acc, pass: passValue, ...(delimiter ? {delimiter} : {})},
          dirs,
          ...(list.length ? {filters: list} : {}),
          ...(prefs ? {prefs} : {}),
          ...(ignores.length ? {ignores} : {}),
          ...(sweepAt ? {sweepAt} : {})
        });
        // no scheduler-side clear after the ack: the engine's acceptance
        // broadcast is the one clear path (see jobDirty) — a second wipe
        // here would erase marks re-stamped after acceptance
        if (res.started !== false) {
          accepted++;
        }
      }
      catch (e) {
        dlog('scheduler', '[scheduler]', cause, ': dirty badge run failed for',
          acc.name || acc.id, '—', e?.message || e);
      }
    }
    await logNextRuns(cause);
    return accepted;
  });
  chain = task.catch(() => {});
  return task.catch(e => {
    dlog('scheduler', '[scheduler]', cause, 'badge sweep failed:',
      e?.message || e);
    return 0;
  });
}

// -------------------------------------------------------------- reconcile

/**
 * The worker (re)booted: reconcile the alarm set against the registry
 * and the settings — alarms persist beyond the worker's lifetime, the
 * registry does not, so both directions need sweeping.
 */
const booting = (async () => {
  try {
    const cfg = await settings();
    let existing = (await chrome.alarms.getAll()
      .catch(() => []))
      .filter(a => isOurs(a.name));
    if (!cfg.enabled) {
      const names = existing.map(a => a.name);
      for (const name of names) {
        await dropAlarm(name);
      }
      if (names.length) {
        dlog('scheduler', '[scheduler] disabled — cleared', names.length,
          'alarm(s)');
      }
      return;
    }
    // a failed read THROWS and aborts the reconcile before any alarm is
    // touched — an empty answer would drop every armed alarm as stale
    // (the disabled-switch clear above needs no registry, so it stays
    // reachable even while the registry read is failing)
    const accounts = await registry();
    // a disabled kind clears its whole alarm set (the fire handlers apply
    // the same switch mid-flight, so toggles never need a worker restart)
    let droppedDisabled = 0;
    for (const alarm of existing) {
      const kindDisabled = alarm.name.startsWith(FULL_PREFIX)
        ? !cfg.fullEnabled
        : !cfg.dirtyEnabled;
      if (kindDisabled) {
        await dropAlarm(alarm.name);
        droppedDisabled++;
      }
    }
    existing = existing.filter(a => !isOursDisabledKind(a, cfg));
    if (droppedDisabled) {
      dlog('scheduler', '[scheduler] disabled kind(s) — cleared',
        droppedDisabled, 'alarm(s)');
    }
    for (const alarm of existing) {
      // the badge postpone carries no account id and survives boots —
      // it self-gates on fire (re-armed while the sweep waits for the
      // network, consumed by the first online fire or sweep), so the
      // per-account stale checks below must not see it as a full alarm
      // whose 'badge.postpone' suffix resolves to no account
      if (alarm.name === BADGE_POSTPONE) {
        continue;
      }
      const key = alarm.name.startsWith(DIRTY_PREFIX)
        ? alarm.name.slice(DIRTY_PREFIX.length)
        : alarm.name.slice(FULL_PREFIX.length);
      const acc = findAccount(accounts, key);
      if (!acc) {
        await dropAlarm(alarm.name);
        dlog('scheduler', '[scheduler] dropped stale alarm', alarm.name);
      }
      else if (alarm.name.startsWith(FULL_PREFIX) &&
               alarm.name !== FULL_PREFIX + acc.id) {
        // defensively re-home a non-id-keyed full alarm (e.g. one armed
        // by a slug before the registry id was known), keeping its
        // scheduled time
        await dropAlarm(alarm.name);
        await chrome.alarms.create(FULL_PREFIX + acc.id, {
          when: alarm.scheduledTime || Date.now() + cfg.fullMs
        }).catch(() => {});
      }
      else if (alarm.name.startsWith(FULL_PREFIX) &&
               !alarm.scheduledTime) {
        await armFull(acc.id, cfg.fullMs, 'boot rearm ' + acc.id)
          .catch(() => {});
      }
    }
    for (const acc of accounts) {
      // fresh cadence for accounts without one (only when full syncs are on)
      if (cfg.fullEnabled &&
          !existing.some(a => a.name === FULL_PREFIX + acc.id)) {
        await armFull(acc.id, cfg.fullMs, 'boot fresh ' + acc.id)
          .catch(() => {});
      }
      // a dirty alarm only when the store actually holds marks
      // (and dirty syncs are on)
      const dirtyName = DIRTY_PREFIX + acc.id;
      const dirtySlug = DIRTY_PREFIX + acc.slug;
      if (cfg.dirtyEnabled &&
          !existing.some(a => a.name === dirtyName ||
                             a.name === dirtySlug)) {
        let marks = null;
        let unreadable = false;
        try {
          marks = await dirtyDirs(acc.id, acc.slug);
        }
        catch (e) {
          // an unreadable dirty store is not an empty one: arm anyway —
          // the fire re-reads the store (and re-arms if it fails again),
          // a truly empty store just no-ops on fire
          unreadable = true;
          dlog('scheduler', '[scheduler] boot: dirty store read failed:',
            e?.message || e);
        }
        if (unreadable || (marks && Object.keys(marks).length)) {
          await armDirty(acc.slug, cfg.delayMs, 'boot dirty ' + acc.slug)
            .catch(() => {});
        }
      }
    }
    await logNextRuns('boot');
  }
  catch (e) {
    dlog('scheduler', '[scheduler] boot reconcile failed:', e?.message || e);
  }
})();

// seed the new-account watch's known-id cache once boot has settled: a
// registry read in the listener itself could race the very write that
// fired it, while this snapshot is guaranteed older than any change
// reported afterwards — unless a change event fires while THIS read is
// still in flight. Then the listener diffed and stored its own (fresher)
// snapshot, and a late seed overwriting it could re-report a just-added
// account as new on the next edit: the guard keeps the listener's value.
let knownAccounts = null;
let accountsDiffed = false;   // a change listener already diffed a snapshot
booting.then(async () => {
  const ids = (await registry()).map(a => a.id);
  if (!accountsDiffed) {
    knownAccounts = ids;
  }
}).catch(() => {});

// A full cycle that FAILED on the network waits out its strike-backed
// retry delay; this pulls the wait short when the worker is awake and
// online. (An offline SKIP no longer waits at all — it postpones its
// alarm to the NETWAIT_S floor and re-checks on every fire, so there is
// nothing here to pull for it; a postpone alarm is already due inside
// the retry floor and would only be pushed back by a re-arm, so the
// loop below leaves it alone with the other too-soon alarms.) Service
// workers never see the web's 'online' event (it is not
// in the ServiceWorkerGlobalScope event list, and a terminated worker
// has no event loop for the spec's global task to fire into), so the
// catch-up rides the wake reasons the worker DOES get: the idle/locked
// return below and the startup sweep. When the worker is awake and
// online, every armed full alarm whose wait outlasts the
// strike-informed retry delay is pulled forward — an account that
// failed (on the network or otherwise) retries within the minute once
// someone is back, without touching the "re-arm first" semantics of
// the runs (no immediate sweep: the pulled alarm fires into the
// regular chain). Strike-informed, so a flapping network cannot defeat
// the failure backoff: an account with strikes pulls forward only to
// the SAME delay its failures already backed off to. Only forward: an
// alarm due sooner than the retry delay — or already overdue (a slept
// machine's alarms deliver on resume) — is left alone.
async function catchUpOverdueFulls(cause) {
  await booting;
  if (!online()) {
    return;   // still offline: nothing to pull — postpone alarms
              // re-check on their own fires
  }
  const cfg = await settings();
  if (!cfg.enabled || !cfg.fullEnabled) {
    return;   // periodic full syncs disabled: the cadence is not ours
  }
  const accounts = await registry();
  const fullAlarms = (await chrome.alarms.getAll().catch(() => []))
    .filter(a => a.name.startsWith(FULL_PREFIX));
  if (!fullAlarms.length) {
    return;
  }
  const streaks = await readStreaks(FULL_STREAK_KEY);
  let pulled = 0;
  for (const alarm of fullAlarms) {
    const id = alarm.name.slice(FULL_PREFIX.length);
    const acc = findAccount(accounts, id);
    if (!acc) {
      continue;   // stale: jobFull drops it when it fires
    }
    const delay = retryMs(RETRY_S * 1000, cfg.fullMs,
      Number(streaks[id]) || 0);
    // only pull FORWARD: an alarm due sooner than the retry delay
    // would be pushed back by a re-arm — leave that one alone
    if (alarm.scheduledTime &&
        alarm.scheduledTime - Date.now() <= delay) {
      continue;
    }
    await armFull(acc.id, delay, cause + ' ' + acc.id).catch(() => {});
    pulled++;
  }
  if (pulled) {
    dlog('scheduler', '[scheduler]', cause, '— pulled', pulled,
      'overdue full alarm(s) forward');
  }
}

// -------------------------------------------------------------- listeners

chrome.alarms.onAlarm.addListener(alarm => {
  if (!isOurs(alarm?.name)) {
    return;
  }
  if (alarm.name === BADGE_POSTPONE) {
    jobBadgePostpone(alarm);
  }
  else if (alarm.name.startsWith(DIRTY_PREFIX)) {
    jobDirty(alarm);
  }
  else {
    jobFull(alarm);
  }
});

// the browser started: a full sweep straight away, then the regular
// cadence takes over (runFullAccountForSweep re-arms each alarm)
chrome.runtime.onStartup.addListener(() => {
  booting
    .then(() => runAllAccounts('startup'))
    .catch(e =>
      dlog('scheduler', '[scheduler] startup sync failed:', e?.message || e));
});

// the computer came back from idle/locked: the failed-run catch-up
// (catchUpOverdueFulls — a real worker wake, so accounts whose runs
// FAILED on the network stop waiting out their retry delay) and a badge
// sweep ('Update Badge Now'), on the transition only. Offline, both
// paths are self-sufficient: the catch-up returns early and the sweep
// postpones itself onto its own alarm — every postponed cycle starts
// fetching within one postpone interval of the network coming back.
// The full cadence keeps its own rhythm beyond the catch-up (no extra
// re-arm here). The previous idle state lives in chrome.storage.session
// (a service worker restarts lose memory); with no recorded state the
// event is just noted — a fresh worker must not guess a transition.
const IDLE_STATE = 'sync.auto.idleState';

chrome.idle.onStateChanged.addListener(state => {
  (async () => {
    const stored = await chrome.storage.session.get(IDLE_STATE);
    const previous = stored?.[IDLE_STATE] || null;
    await chrome.storage.session.set({[IDLE_STATE]: state});
    if (state !== 'active' ||
        (previous !== 'idle' && previous !== 'locked')) {
      return;
    }
    // the transition itself is a real worker wake: run the offline
    // catch-up even when the badge sweep is disabled — its gate is the
    // full cadence's (enabled + fullEnabled), not idleEnabled's
    await catchUpOverdueFulls('idle end').catch(e =>
      dlog('scheduler', '[scheduler] idle catch-up failed:',
        e?.message || e));
    const cfg = await settings();
    if (!cfg.enabled || !cfg.idleEnabled) {
      return;   // idle syncs disabled since the wake: no sweep
    }
    await booting;
    await syncBadgeDirs('idle end');
  })().catch(e =>
    dlog('scheduler', '[scheduler] idle transition failed:', e?.message || e));
});

// the master password was written to chrome.storage.session (set or
// confirmed in any page: the options page, the client's first-open
// prompt): encrypted accounts resolve instantly from now on, so run the
// same full sweep the boot performs — the accounts that skipped for an
// unconfirmed master stop waiting for their next alarm. Only a present
// value triggers; a removal changes no account's resolution.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !(changes['master.pass']?.newValue)) {
    return;
  }
  (async () => {
    await booting;
    await runAllAccounts('master pass confirmed');
  })().catch(e =>
    dlog('scheduler', '[scheduler] master-pass sweep failed:',
      e?.message || e));
});

// a new account appeared (the options page writes plain 'accounts'; the
// welcome wizard too, right after Finish): its full cadence needs arming
// the moment it exists — boot reconcile only saw the OLD registry. The
// diff is id-based (ids are stable, slugs are not), and the arming mirrors
// the boot's 'fresh cadence' arm: only accounts with NO existing full
// alarm get one, so a re-fired edit can never shift another account's
// timer. Removals are intentionally NOT handled here: a shrinking
// accounts array can be an in-flight edit, and jobFull already drops
// alarms whose account vanished from the registry.

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !('accounts' in changes)) {
    return;
  }
  try {
    const next = Array.isArray(changes.accounts.newValue)
      ? changes.accounts.newValue : [];
    await booting;
    const known = knownAccounts ?? (await registry()).map(a => a.id);
    accountsDiffed = true;   // fresher than the boot seed: it must not overwrite
    knownAccounts = next.map(a => a.id);
    const added = next.filter(a => a?.id && !known.includes(a.id));
    if (!added.length) {
      return;   // edits, reorders, removals: nothing new to schedule
    }
    await booting;
    dlog('scheduler', '[scheduler] account (id) added:',
      added.map(a => a.label || a.id).join(', '));
    const cfg = await settings();
    const armed = (await chrome.alarms.getAll()
      .catch(() => [])).filter(isOurs).map(a => a.name);
    for (const acc of added) {
      // fresh cadence only when none is armed (and full syncs are on):
      // mirrors the boot's 'boot fresh' arm, never re-times old accounts
      if (cfg.enabled && cfg.fullEnabled &&
          !armed.includes(FULL_PREFIX + acc.id)) {
        await armFull(acc.id, cfg.fullMs, 'new account ' + acc.id)
          .catch(() => {});
      }
    }
    await logNextRuns('new account');
  }
  catch (e) {
    dlog('scheduler', '[scheduler] new-account watch failed:',
      e?.message || e);
  }
});

chrome.runtime.onMessage.addListener(msg => {
  switch (msg?.type) {
    // a client edit: (re)arm the account's dirty alarm one delay out —
    // a burst of reports keeps updating the ONE alarm instead of
    // stacking runs. The report's id is the client's slug; the job
    // resolver accepts either spelling.
    case 'sync-dirty-report':
      if (typeof msg.accountId === 'string' && msg.accountId) {
        const id = msg.accountId;
        (async () => {
          await booting;
          const cfg = await settings();
          if (!cfg.enabled || !cfg.dirtyEnabled) {
            return;
          }
          await armDirty(id, cfg.delayMs, 'dirty report ' + id);
        })().catch(e =>
          dlog('scheduler', '[scheduler] dirty arm failed:', e?.message || e));
      }
      return false;   // no response: dirty.mjs owns this message
    case 'sync-pending-dirs': {
      // the engine's post-run state report: dirs left holding pending
      // moves were marked by dirty.mjs — re-arm that account's dirty
      // alarm one delay out, so the store's leftovers resync soon. The
      // report is also a strike: consecutive reports of the SAME failing
      // state back the delay off exponentially (see bumpStreak) instead
      // of resubmitting a doomed job every base delay.
      if (Array.isArray(msg.dirs) && msg.dirs.length) {
        const key = typeof msg.slug === 'string' && msg.slug
          ? msg.slug
          : (typeof msg.accountId === 'string' ? msg.accountId : null);
        if (key && !pendingRidSeen(msg.rid)) {
          (async () => {
            await booting;
            const cfg = await settings();
            if (!cfg.enabled || !cfg.dirtyEnabled) {
              return;
            }
            const strikes = await bumpStreak([key], PENDING_STREAK_KEY);
            const delay = retryMs(cfg.delayMs, cfg.fullMs, strikes);
            await armDirty(key, delay, 'pending dirs ' + key +
              (strikes > 1 ? ` (strike ${strikes})` : ''));
          })().catch(e =>
            dlog('scheduler', '[scheduler] pending-dirs arm failed:',
              e?.message || e));
        }
      }
      return false;   // no response: dirty.mjs owns this message
    }
    // a clean run anywhere in the extension: that account's PENDING-dirs
    // strikes are wiped, so the next failing state starts from the base
    // delay again — one-off failures never back off. The FULL-run
    // strikes are NOT touched here: a scoped sync-dirs run (one folder)
    // and a discard broadcast this too, and neither says anything about
    // the full cadence's health — full strikes move only on the
    // engine's terminal 'sync-job-settled' report (see below).
    case 'sync-synced': {
      const id = typeof msg.accountId === 'string' && msg.accountId
        ? msg.accountId
        : null;
      if (id) {
        (async () => {
          await booting;
          // the report keys under either spelling; resolve the account
          // once so both spellings clear together
          const acc = findAccount(await registry(), id);
          const keys = acc ? accountKeys(acc) : [id];
          await resetStreaks(keys, PENDING_STREAK_KEY);
        })().catch(() => {});
      }
      return false;
    }
    // the engine's terminal per-job report — one per job that actually
    // ran (the enqueue ack predates the run, so this is the ONLY place a
    // later failure surfaces). FULL runs move the full-run strikes,
    // whoever submitted them: a failed full run is one strike against
    // the account and pulls its next alarm forward to the strike-backed
    // retry delay; a clean full run wipes them. Scoped, dry and discard
    // outcomes never touch this bookkeeping — a discard's 'sync-synced'
    // (finishedAt: null, the local copy is GONE) is not a clean full
    // run either.
    case 'sync-job-settled': {
      if (msg.kind !== 'sync') {
        return false;
      }
      const key = typeof msg.account?.id === 'string' && msg.account.id
        ? msg.account.id
        : (typeof msg.account?.slug === 'string' ? msg.account.slug : null);
      if (!key) {
        return false;
      }
      (async () => {
        await booting;
        const acc = findAccount(await registry(), key);
        if (msg.outcome === 'ok') {
          // clean full run: the strikes leave under both key spellings
          await resetStreaks(acc ? accountKeys(acc) : [key],
            FULL_STREAK_KEY);
          return;
        }
        // a failed full run: one strike, and the account's next alarm
        // pulled forward to the strike-backed retry delay. An account
        // no longer in the registry has no alarm to pull (jobFull drops
        // it when it fires) — skip.
        if (!acc) {
          return;
        }
        const cfg = await settings();
        if (!cfg.enabled || !cfg.fullEnabled) {
          return;   // the cadence is not ours anymore
        }
        await fullRunFailed(acc, cfg, 'settled ' + (msg.rid || 'full'),
          'run ' + (msg.reason || 'failed'));
      })().catch(e =>
        dlog('scheduler', '[scheduler] settled run handling failed:',
          e?.message || e));
      return false;
    }
    // a full-account run anywhere in the extension (a manual one from
    // the client combo or the sync interface) resets THAT account's
    // timer — the next automated run lands one interval after it
    case 'sync-request':
      if (msg.kind === 'sync' || msg.kind === 'discard') {
        (async () => {
          await booting;
          const cfg = await settings();
          if (!cfg.enabled || !cfg.fullEnabled) {
            return;
          }
          const key = msg.account?.id || msg.account?.slug;
          if (typeof key === 'string' && key) {
            await armFull(key, cfg.fullMs, 'manual reset ' + key);
          }
        })().catch(e =>
          dlog('scheduler', '[scheduler] full reset failed:', e?.message || e));
      }
      return false;   // no response: the worker's listener owns this
    default:
      return false;
  }
});

/** wipe every alarm this module created (other modules' are untouched) */
function clearSchedules() {
  return chrome.alarms.getAll()
    .then(all => Promise.all(
      all.filter(a => isOurs(a.name)).map(a => chrome.alarms.clear(a.name))))
    .then(() => undefined);
}

export {clearSchedules, runAllAccounts, syncBadgeDirs};

// Test surface: the postpone loop is unit-testable under plain node
// (chrome and navigator are stubbed by the test). chainTail() returns
// the CURRENT serialization tail — awaiting it drains every task queued
// so far, with no side effect of its own.
export const _test = {
  chainTail: () => chain
};

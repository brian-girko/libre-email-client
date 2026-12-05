# data/sync — standalone IMAP sync workspace

Everything an offlineimap-style sync engine needs lives in this directory.
A separate project (or a new tab page inside this extension) that imports
the offscreen engine's `client.mjs` works in complete isolation: it never
imports from `../..` and never has to know how the connection is actually
built.

```
data/sync/
  client/        ← the sync interface surface: <sync-view>, the sync
                   button of the client footer, the account registry
                   (accounts.mjs) and the initSyncPanel(...) wiring
                   (components/)
  disk.mjs       ← storage-root gate, shared by both sides (bootSilent for
                   the offscreen, boot() stays the visible-page gate); root
                   handle plumbing lives in root-handle.mjs (opfs default or
                   the picker-persisted external directory)
  maildir.mjs    ← Maildir store on the fs gateway (shared layer; the
                   facade comes from /core/fs.mjs — THE module that touches
                   handles; every mutation emits an fs-event tagged with the
                   caller's prepare() origin)
  snapshot.mjs   ← .sync-state.json (uid → {msgid, flags, size} last-good view)
  tombstones.mjs ← .tombstones.json: locally deleted mail the sync must
                   never re-add (written at deletion time, pruned at commit)
  watcher.mjs    ← the fs-event → tombstone parser for message-file
                   deletions during a session (the offscreen persists and
                   feeds them to the running engines; the gateway spells
                   removals 'delete')
  pending-pulls.mjs ← .pending-pulls.json: this engine's own uncommitted
                   downloads — the memory that keeps an interrupted run's
                   files from being re-uploaded when another client deletes
                   the mail on the server in the window (see the
                   partially-applied-runs section below)
  offscreen/     ← the sync engine, running inside the SHARED offscreen
                    host document (/offscreen/index.html, manager.mjs);
                    the module here is loaded on its first routed message
   README.md      ← this file
```
The one offscreen document lives at /offscreen → it lazily imports the
sync engine (data/sync/offscreen/offscreen.mjs) and the local badge
counter (data/badge/offscreen.mjs) and closes itself once every module
is idle — see /offscreen/manager.mjs for that lifecycle.

The sync interface is `<sync-view>`
(data/sync/client/components/sync-view.js), hosted by the sync client at
data/sync/client/index.html and wired by `initSyncPanel(...)`
(data/sync/client/sync-panel.mjs):

- The mail client (data/client/index.mjs) carries no sync interface: its
  Sync combo in the footer runs the account (accesskey Y), the picked
  folder (D) or just opens this page (N) on a new tab.
- Without parameters the Account/Dir selectors are shown; with
  `?account=<id>` the account is dictated and its selector hides.

In every case the panel talks chrome.runtime only: opening pulls the
engine's current logs (sync-ui-init) and then appends the 'sync-log'
broadcast batches; several panels, on several pages, receive the same
stream at once (dedupe keys on (gen, seq): the engine's seq restarts at 0
in every document, so each incarnation carries a generation stamp).
When the engine document is not up (no jobs since the last close), the
panel opens with an empty log pane and a "sync engine not running" note —
opening a panel never boots the engine; only a job request does (and
closing the panel merely drops the view). The offscreen document exists
only while the job queue has work: an empty queue closes it, the Stop
button closes it now. Stop also flips the engine into its stopping state:
every job request arriving during (or after) the teardown is refused
without the acceptance broadcast, so the dirty store keeps the marks of
anything Stop did not run — page-side requests defer until the teardown
is over and then run in the fresh document; the dirty cadence retries
what remains. The log var itself is the only log store — it dies with
the document, by design.

Jobs are deduped per view, not in the queue: a submitted request carries a
rid, its own button stays pinned until the engine's 'sync-jobs' broadcast
drops the rid — other views (and other job kinds in the same view) can
still submit anything while jobs are pending. The 'sync-jobs' rows and
the 'sync-running' busy flips carry the RUNNING job's structured identity
(rid, accountId/slug/name, kind, dir/dirs — `scopeOf` in offscreen.mjs):
the mail client's logger mirrors it as a pinned `sync · <account>` line,
so a run of any origin (combo, interface, context menu, scheduler) shows
the same account + last-log feedback there.

**Queue folding.** Before a request joins the queue it folds into the
same account's jobs (identity: account id, else slug; dry runs and sync
runs are separate families never merged into each other):

- a folder-based request (`sync-dir` / `dry-dir` / `sync-dirs`) merges its
  folders into the earlier pending folder-based job of the same
  account+family (a single-dir job spreads into the `-dirs` form — the
  earlier job keeps its rid, filters and prefs; the incoming rid leaves
  the queue and its view's button unpins via the broadcast);
- a folder-based request is dropped outright ("already covered", logged
  on the queue) when a full-account run of the same family for that
  account is QUEUED, and it FOLLOWS an already-RUNNING one instead
  (queued behind it — the running run's survey predates the request, so
  only its own fresh survey can cover what was edited since; filter
  parity still hands the list to the in-flight run for its post-sync
  pass);
- a full request folds every queued folder-based job of the same
  account+family, and dedupes against a queued twin of its own; an
  identical request arriving while a full run is RUNNING follows it the
  same way (and still dedupes against a queued twin);
- filter parity on every fold/drop that absorbs one job into another:
  a surviving bare job (an interface submission) adopts the absorbed
  request's filter list — in-flight full runs get it for their post-sync
  pass (their pull-time router is already fixed), queued survivors get
  the full effect (pull-time routing + the pass). A filter-carrying
  request must never be swallowed by a bare run: the window's INBOX
  pulls would land unfiltered, and no later run re-filters them — the
  pass only ever covers a run's own landed pulls;
- `discard` jobs are never merged and never folded away; the running job
  is never merged into (Stop is its only end).

Every folding decision is narrated in the log; the dropped/merged job's
panel sees its button release as usual. Because the pending list (below)
shows every queued job, the queued sync kinds (Sync / Dry run, their
per-Dir twins and Sync suggested dirs) never pin their buttons — only the
destructive Discard and the panel-side filter runs stay pinned until they
settle.

**Pending jobs list.** Every panel shows the pending queue (one row per
queued job, label + drop button) above the log pane, fed from the
`sync-jobs` broadcast and seeded from `sync-ui-init`. A drop button sends
`sync-job-drop {rid}` (worker forwards to the engine, which removes that
one pending entry and re-broadcasts); the running job refuses a drop —
only the Stop button ends a live session.

## Accounts (accounts.mjs)

Accounts are the ones configured in the options page, read straight from
`chrome.storage.local` — no worker round-trip:

- the options page stores the account list in the `accounts` key as an
  array of metadata `{id, label, primary, order}`, and every per-account
  field flat under `<field>.<id>` (`imap.host.<id>`, `imap.port.<id>`,
  `imap.secure.<id>`, `imap.allowSelfSigned.<id>`, `user.name.<id>`,
  `user.pass.<id>`).
- **Passwords** are plain strings unless a master password is configured
  (`master.hash` in storage.local); encrypted values have the
  `enc1.<salt>.<iv>.<ct>` form from `/tools/crypto.mjs`. To decrypt them the
  sync takes the master password from `chrome.storage.session`
  (`master.pass`, cached there by whoever confirmed it during this browser
  session); when it is not cached yet, a `<prompt-view>` in the client's
  sync panel asks for it, verifies it against `master.hash` and caches it
  into session storage. No configured master password → no prompt ever.
- `lastSyncAt` lives under `sync.lastSyncAt.<id>` (written by `markSynced`,
  also kept in the account's `.sync-state.json` by the snapshot).

## Preferences (the status-bar gear)

The sync panel's footer status row carries a gear button (an inline,
theme-following icon) opening a preferences dialog: every confirm
the interface can be asked (Purge from server, Drop local dir, Discard
local copy) becomes a preference with three values — **Ask** (the default:
the confirmation prompt shows as always), **Yes** (the confirm is approved
silently, no prompt) and **No** (the confirm is declined as if the user
had aborted it). Preferences live in `chrome.storage.local` under flat
`sync-ui.`-prefixed keys — `sync-ui.purge`, `sync-ui.drop`,
`sync-ui.discard` — one value (`ask|yes|no`) per key; without an open panel
the job-carried stored choice stands in (see below), falling back to the
engine's headless `DECISIONS` defaults when nothing is stored (both
destructive gates decline), which the dialog states in each row's hint. The
gate answering happens panel-side (the offscreen engine has no
`chrome.storage`): a `sync-confirm-req` whose kind matches a non-`ask`
preference is answered over the normal `sync-confirm` port without ever
showing the prompt, so the port protocol, grace window and timeouts stay
untouched.

**Headless gates follow the stored preference.** The offscreen engine cannot
read `chrome.storage`, so the stored `sync-ui.purge` / `sync-ui.drop`
choices travel IN the job: the service worker attaches them to every
forwarded `sync-job` (manual client runs and the sync interface alike) and
the scheduler attaches them to its alarm-driven runs. When a run's gate is
answered headless (no panel connected within `DECISIONS.gateGraceMs`), a
stored `yes` approves and a stored `no` declines — only `ask` (or nothing
stored) falls back to the built-in `DECISIONS.noUiPurgeServer` /
`noUiDropLocalDir` defaults. An open panel answering over its port still
wins; the pref only decides when no interface responds. A closed panel that
still receives a `sync-confirm-req` broadcast answers from the stored value
the same way instead of declining unconditionally.

## Ignored folders (the folder-pane checkboxes)

Every account carries an ignore list — `chrome.storage.local`, flat key
`sync.ignore.<id>` (one array of **server-spelled** folder names; the
writers resolve slug/id references alike, see `data/sync/ignore.mjs`).
The mail client's folder pane owns the surface: its **Ignore** button
turns the tree into a checkbox edit mode — one checkbox per folder
(INBOX and pure hierarchy parents get none), each change saved live, and
the same checkboxes are the un-ignore path. Ignored folders render
**line-through** on the tree. The sync panel keeps a secondary
management surface: an ignored-folders row with a per-folder **Restore
sync** button (and its Dir select hides ignored folders — they are never
scoppable).

**Configuring before the first sync.** The folder pane can only list
folders that exist locally, so two page-side surfaces cover the "big
folder, fast everything else" case before any pull happens — both fetch
the folder list from the SERVER with a one-off IMAP session
(`data/sync/client/folders-probe.mjs`): the page imports the facade
`createClient` directly (the documented page-side path), acquires the
bridge under its own `folders-probe` ref key (`bridge-acquire` /
`bridge-release` — refs are counted per key, a probe can never collide
with a run's `sync` ref and concurrent probes each hold their own
count), lists the mailboxes and tears everything down.
The offscreen document is deliberately NOT involved — it works exactly
like before. The derived hierarchy delimiter is broadcast like a run's
summary (`sync-delimiter`), stamping `sync.delimiter.<id>` before the
first sync.

- **Welcome wizard, step 4** ("Ignored folders"): step 3's Next only
  validates the form — the whole save is postponed to step 4's Finish,
  AFTER the folder list was fetched straight off the form fields. Finish
  saves the account + the ignore selection and starts the first sync. A
  failed fetch never blocks setup: "Continue — sync everything" finishes
  without touching the list.
- **Options page, account editor**: an "Edit ignored folders…" button
  before "Save This Account", enabled once the required fields are
  valid; it probes with the FORM's connection values (typed password, or
  the stored one via the master-password prompt) and renders the same
  checkbox tree inline. The selection is held in memory and persisted
  together with "Save This Account" — before the new-account auto-sync
  submits, so the very first run already carries it.
- **`<folder-tree>`** (`data/sync/client/components/folder-tree.js`) is
  the shared checkbox tree of both surfaces, with the pane's semantics
  (subtree rule, disabled descendants under an ignored parent,
  line-through).

What ignoring means:

- **The folder is never synced.** The engine's survey drops ignored
  folders (and, by the subtree rule, everything under them: ignoring
  `Work` covers `Work/Sub`) — never surveyed, never planned, never
  applied. A scoped (`--dir`) run onto an ignored folder stands down
  with its own log line; `sync-dirs` jobs skip ignored dirs the same way.
- **The local copy is kept.** Ignored folders' local Maildirs are
  excluded from the `localOnly` computation — a kept mirror with a
  snapshot entry must never misclassify as a `dropLocal` op and get
  deleted behind the dir-drop gate. Ignored folders stay browsable in
  the client; their mirror simply stops tracking the server.
- **The server copy is untouched.** Ignoring is a local scheduling
  decision, not a server delete.
- **The snapshot entry carries forward.** Full-run commits copy every
  ignored folder's `.sync-state.json` entry over the rewrite, so
  un-ignoring later diff-reconciles the folder (the normal three-way
  K/S/L diff) instead of re-pulling it from scratch.
- **Filter routing respects the list.** A filter whose destination is
  ignored reads as a no-match at pull time (the message stays in INBOX),
  and the post-sync filter pass skips ignored-destination filters —
  nothing is ever written into a folder the engine will never survey
  again.

Like the filter list and the gate preferences, the offscreen engine
cannot read `chrome.storage`: the worker (`sync-request`) and the
scheduler (every alarm-driven run) attach the stored list to each
forwarded `sync-job` as `ignores`. The matching helper
(`isIgnoredFolder` in `maildir.mjs`) is exact-name OR
`entry + delimiter` prefix.

## Why this exists

The extension wires an IMAP session through three layers, all hidden behind
`client.mjs`:

```
         caller (sync engine / UI / service worker)
                        │  import {createClient} from '.../client.mjs'
                        ▼
        ┌───────── data/sync/offscreen/client.mjs ─────────┐
        │  lifecycle, retries, logging, facade   │
        └────────────────────────────────────────┘
                        │  internal only — never import these yourself
                        ▼
  core/native/ws-bridge-client.mjs   boot ws->tls bridge in com.add0n.node
                                     sandbox → ws://127.0.0.1:<port>/<token>
  core/rust-imap-client/api.mjs      wasm IMAP core (TLS inside wasm),
                                     exposes createMailApi({bridgeUrl,...})
  core/bridge.mjs                    refcounted worker-side host of the
                                     ws->tls bridge (the only connectNative
                                     user; any module acquires a named ref,
                                     the bridge drops after the last ref)
  core/ws-to-tls/ws-to-tls.js        the bridge script itself (mode 3:
                                     self-boots when pushed to the sandbox)
```

## Quick start

```js
import {createClient} from './client.mjs'; // offscreen/client.mjs — the engine's facade

// the ws->tls bridge endpoint comes from the service worker (chrome.runtime
// connectNative is not available everywhere; core/bridge.mjs owns that boot,
// refcounted: the run's ref is released when the run is over):
const {url: bridgeUrl} = await chrome.runtime.sendMessage({type: 'sync-bridge-ensure'});
...
await mail.close();
chrome.runtime.sendMessage({type: 'bridge-release', key: 'sync'});

const mail = createClient({
  host: '127.0.0.1',   // IMAP dial target (brokered through the bridge)
  port: 1143,
  secure: false,       // false => plaintext IMAP; TLS is wasm's job otherwise
  user: 'user',
  pass: 'pass',
  bridgeUrl            // required: the ready ws://127.0.0.1:<port>/<token>
});

await mail.connect();            // loads wasm + session lazily anyway
const info = await mail.info();  // {account, secure, dirs, status, selected}
```

## API

| call | meaning |
|---|---|
| `connect()` | idempotent bootstrap (bridge, wasm, login) |
| `info()` | snapshot: `{account, secure, connected, selected, dirs, status}` |
| `folders()` | every mailbox: `{name, delimiter, attrs}` |
| `readDir(name)` | SELECT a dir for the calls below; returns `{folder, exists, uidvalidity, uidnext, highestModSeq}` (`highestModSeq`: the CONDSTORE mod-sequence as a decimal string, `null` on servers without it) |
| `listMails({page, pageSize, fromUid, toUid, uids})` | summaries of the open dir, newest first — each row carries `messageId` (the ENVELOPE message-id; `null` on older core builds or headerless mail). `uids` (an array) fetches one disjoint uid set in a single call |
| `listFlags({fromUid, toUid})` | flag-only rows of the open dir: `{uid, folder, flags}` — no ENVELOPE, no size; the incremental survey's sweep. Returns `null` on core builds without the `fetch_flags` export |
| `listThreads()` | JWZ conversations of the open dir |
| `readMail(uid)` | raw RFC822: `{uid, folder, size, raw: Uint8Array}` |
| `markMail(uids, add, remove)` | UID STORE flags |
| `seeMail(uid)` | mark `\Seen` |
| `deleteMail(uids)` | STORE `\Deleted` + purge (when the core build exports expunge) |
| `moveMail(uids, mailbox)` | MOVE/COPY+delete into another maildir |
| `search(query, {dir, allFolders})` | server-side SEARCH, threaded output |
| `currentDir()` | the SELECTed dir or `null` |
| `close()` | LOGOUT + bridge teardown; the client is spent afterwards |

### Retry contract (mutation duplication guard)

Reads rebuild-and-retry once on any failure — a restarted server or a
dropped bridge must degrade into a slow page load, not an error. Mutations
(`uploadMail`, `moveMail`, `deleteMail`, `markMail`/`seeMail`,
`createDir`, `deleteDir`) follow the opposite rule: a dispatched command
whose outcome is unknown is **never replayed**. A transport drop after the
server applied an APPEND (or the call ceiling firing while the command is
still in flight) used to re-send the bytes on the rebuilt stack — the
fault-injection harness observed two identical APPENDs for one upload, and
both copies then persist on the server forever. The facade now classifies
every mutation failure (`replayDecision` in `client.mjs`): only provable
pre-dispatch rejections are retried — the stack boot itself, and the
queue-time rejections core `api.mjs` tags with `preDispatch` (the command
was never handed to the session). Everything else is rethrown **tagged
`ambiguous`** with an explicit "outcome unknown" message; the sync engine's
failed-op path keeps the local file, and the next run's survey reconciles
under server truth — its Message-ID dedup drops the re-plan when the first
append already landed. The engine's own cross-run replay was already
guarded this way; the in-run facade retry was the one unguarded window.

## How it works (for the sync engine author)

1. **Bridge** — the first command with no live session boots a persistent
   native-host port (`chrome.runtime.connectNative('com.add0n.node')`), pushes
   the bridge script text into the sandbox; the sandbox opens a localhost
   WebSocket server and reports its URL. No user-visible process is spawned.
2. **Wasm core** — `mail_core_bg.wasm` bytes are fetched from the extension
   and initialized; the IMAP client runs entirely inside wasm, doing its own
   TLS. The bridge only tunnels plaintext TCP to the dialed host:port.
3. **Session** — the client's job is to make every call look synchronous and
   stateful: first failure tears the stack down and retries once on a fresh
   stack; the second failure surfaces as a normal exception.
   `readDir()` state ("the open dir") is tracked by the facade and
   re-established after rebuilds — the caller just keeps calling.

## Rules for future code in data/sync

- The offscreen engine imports **only** `client.mjs` (offscreen/client.mjs).
  If the layer under it changes (different native host, no bridge, another
  transport), nothing here changes. `accounts.mjs` is the intentional
  exception (interface-side; storage, crypto and the shared `prompt-view`
  component), not a license to layer imports.
- Config (host/user/pass) comes from the caller; the facade does not persist
  anything. The sync engine will store it in the granted directory or
  `chrome.storage`.
- UID stability is guaranteed per `uidvalidity`; any caching switch must
  invalidate on a UIDVALIDITY change, not on folder names.
- `listMails`/`readMail`/`deleteMail` require `readDir()` first; nothing else
  is implicit for the sync engine's multi-folder passes.

## The sync engine (sync.mjs)

One-way-looking two-way sync, offlineimap-style. Layout on disk is flat
(offlineimap's MaildirPlusPlus naming), rooted at `<root>/<account-slug>/`:

```
<account>/INBOX/{tmp,new,cur}                     ← server INBOX
<account>/Work/{tmp,new,cur}                      ← server "Work"
<account>/Archive.Test/{tmp,new,cur}              ← server "Archive/Test" (flat!)
```

The mapping is injective: server folders are flat dir names with '%' →
'%25', a literal '.' → '%2e', and the hierarchy delimiter → '.' — no
casual collision between "Work" and "Work.Test" even on '.'-delimiter
servers. Maildirs are exactly one directory level deep; anything else in
the account dir (`.sync-state.json`, dot-files, stray dirs — including a
stale nested tree of a pre-flat version) is ignored by the layout code.

Everything metadata-ish lives in the filename (no message database):

    <ts>.M<n>P<pid>Q<seq>.sync,U=<uid>,FMD5=<md5-of-folder>,I=2,<letters>

- `U` server UID, `FMD5` md5 of the source folder name (a foreign FMD5 in a
  folder = a local move nobody has confirmed server-side yet).
- `I=2,S` is the Maildir info section spelled *browser-safe*: the FS Access
  API rejects ':' in filenames, so the classic ":2,S" is written as
  ",I=2,S" (parseFilename accepts both). Letters: S=Seen R=Answered
  F=Flagged T=Deleted D=Draft; other IMAP keywords can't be encoded and
  are ignored by diffs.
  **Importing mail from offlineimap / another Maildir:** before dropping
  files into `new/` or `cur/`, rewrite the classic info suffix
  `:2,<FLAGS>` to the browser-safe `,I=2,<FLAGS>`. Files whose names
  contain ':' are not surfaced by the File System Access API's directory
  enumeration, so the scanner never sees them — they appear neither in
  `local=` counts nor in any warning bucket, and silently stay unsynced
  (e.g. `1727778354_0.55641.host,U=18768,FMD5=…:2,S` must become
  `…,I=2,S`).

The snapshot is the classifier's baseline ("K"): uid → {msgid, flags, size},
where msgid comes from the bundled postal-mime parser (sha-256 fallback for
broken headers) and size (optional; older snapshots lack it) is the message's
RFC822 byte length. Three-way diff K/S/L produces an explicit op list first
(`planSync`), rendered by `describePlan` for the dry-run button; `apply` is
the only mutating step and rewrites the snapshot at the very end, so a
half-done run simply replays the same diffs. Files dropped into a folder's
`cur/`/`new/` are visible no matter how they are named: a `1.eml` and a
full offlineimap-style name (`…,U=<uid>,FMD5=<md5>,I=2,<flags>` / classic
`…:2,S`) are treated identically — locally inserted mail whose UID is
neither on the server nor in the snapshot is deduped against the server by
Message-ID and pushed via APPEND (duplicate drops are discarded locally,
with a warning); the next server survey materializes them under the
canonical offlineimap filename with the server-assigned UID. Local-born
mail is validated before anything happens: the raw payload must lead with
RFC822 header lines (From or Date present, `validateMail` — the
header/body separator is searched within the first 64KB, so mail carrying
an >8KB Received/DKIM header stack survives; a leading mbox `From `
sentinel line is tolerated) and parse as a
message — a stray `.DS_Store` from a macOS drop therefore never reaches
the server; it is left on disk and reported `[warn] … is not an email`,
visible in the plan/dry-run like every other ignored file. `cur/`, `new/` or `tmp/` shows up in exactly one accounted bucket
(`entries`/`untracked`/`interlopers`/`excluded`/`stranded`) — a file in
`tmp/` is never live mail, but it is reported in the plan's warnings so
nothing can be ignored silently.

**Duplicate-uid files converge in one sync.** A file whose parsed UID is
already claimed by another file in the same dir (a leftover of a crashed
upload, an old canonical copy, a second tool writing offlineimap names) is
never just warned about: the final sweep classifies it exactly like any
local-born file — the Message-ID decides. An identity the server already
serves anywhere is purged locally (`duplicate dropped`); a sole copy is
APPENDed in the same run, and the file leaves with the upload; unreadable
non-mail is kept with its warning. Every run, the plan either claims the
file into an op list or declares it unclaimable — there is no
"renamed and hoped the next scan gets it" state, no invented surrogate
UIDs, and scoped (`--dir`) runs never classify or purge other folders'
files. The dedup runs per UID SPACE, not per bare number: canonical files
are keyed by their own folder's numeric uid, foreign-FMD5 pending-move
markers by `<source-fmd5>/<uid>`. A pending move of INBOX/5 into a folder
that already holds its own Work/5 therefore keeps both files fully
tracked — the marker is an interloper, the canonical mail an entry —
where a shared numeric namespace used to exile one of the two as a
`duplicate-uid` loser (losing the move to a purge while the source read
as a local deletion, or shadowing real mail with the marker).

Server surveys are **incremental — three tiers, cheapest first**. Every
folder's SELECT already returns the counters the tiers key on: `EXISTS`,
`UIDVALIDITY`, `UIDNEXT` and — on servers advertising `CONDSTORE` (RFC
7162, the wasm core probes the capability once per session and selects with
the parameter) — `HIGHESTMODSEQ` as a decimal string.

1. **CONDSTORE skip.** The snapshot persists the folder's *pre-survey*
   `highestModSeq` (plus `uidnext`, plus a `carried` count when a scoped run
   carried lost-uid records). When the next run's SELECT reports the same
   modseq, `uidvalidity`/`uidnext` agree, `EXISTS` equals the snapshot's
   message count and nothing was carried, the folder is *exactly* what the
   last committed run left it: the survey derives its server rows straight
   from the snapshot — **zero message calls**, logged as `unchanged (modseq
   …)`. Persisting the *pre-survey* value (not the post-apply one) keeps the
   skip honest: this run's own server writes move the server past it, so the
   next run re-sweeps the folder once, and a third-party change landing
   mid-run can never hide forever. Carried records make an entry larger than
   server truth and always block the skip (the `EXISTS` equality alone would
   too — the `carried` stamp documents it).
2. **Flag-only sweep.** No modseq match (a non-CONDSTORE server, a change
   since the last commit, or an entry without a modseq): a flag-only `UID
   FETCH (UID FLAGS)` tiles `[1, uidnext)` for the live uid set and flags
   (windows of 5000, widening logarithmically over expunged gaps), identities
   (`msgid`) and sizes ride the snapshot for known uids, and ONE envelope
   fetch covers just the fresh uid region the snapshot does not know yet.
   Uids the snapshot lost inside the known region (an interrupted or garbled
   earlier run) get one disjoint-set envelope fetch (`listMails {uids}`) so
   the size-adoption path keeps recognizing their local copies; more than
   1000 of them falls back to the honest full sweep. The sweep must also
   account for exactly SELECT's `EXISTS` rows: a short or garbled response
   would make live snapshot uids look expunged and plan destructive ops from
   the gap, so a count mismatch falls back to tier 3 before classification.
3. **Full envelope sweep** — the pre-incremental behavior: first survey of a
   folder, a resync (uidvalidity changed, the local dir missing, or the
   folder's `.resyncing` marker from an interrupted resync), an old
   wasm core without the `fetch_flags` export (the facade reports it and the
   tier is skipped), or a server whose counters disagree with its listings.
   The sweep pages 500 uids per call with the same adaptive stride: an empty
   window means a gap of expunged uids and the stride quadruples (up to 16k)
   — windows always tile `[lo, uidnext)` as a partition, so nothing can be
   skipped regardless of stride changes. Empty folders (SELECT's `EXISTS` =
   0) skip the sweep entirely.

A run's survey cost is narrated at the end (`survey done: N folder(s), X
flag fetch(es), Y envelope window(s)`), and each skipped folder's survey
line carries `✓ unchanged`.

The **post-apply pass no longer re-sweeps the whole UID space**. In the
steady case its rows are *derived*: the pre-survey rows folded with this
run's own successful ops (appends, deletions, flag STOREs), plus at most one
small delta sweep over the fresh-uid region — where the server assigned uids
to this run's APPENDs. The derivation is guarded by two free SELECT
counters: `uidnext` grows only via APPEND (the engine knows its own append
count per folder) and `EXISTS` only shrinks via EXPUNGE. Either invariant
tripping — another client appended, expunged or moved mail mid-run — falls
back to an honest full re-sweep, the pre-derivation behavior. The one
invisible case is a third-party *flag-only* STORE during the run window; the
next run's pre-survey diff heals it, the same staleness window the
pre-survey itself accepts for the run's duration.

**Keyword handling:** unencodable IMAP keywords (`$Filtered`, …) never hit
filenames and are never "ignored": `\Recent` (a session pseudo-flag) is
dropped at intake, everything else rides the SNAPSHOT verbatim (message
entries' `flags` array gains members; the classifier only ever diffs the
standard-letter subset, so filenames, FMD5 markers and offlineimap interop
stay untouched). Keyword changes carry exactly two narrations per sync: one
usage line per folder (`keyword usage: $Filtered×120 …`) and one line when
the folder's server-side keyword set changed.

**Default decisions (headless mode):** sync must work with and without a
UI. The offscreen document's `DECISIONS` block answers every
destructive/shape question when no sync panel is open —
`pullQuantum`/`pullBatch` (see below) and `noUiPurgeServer` /
`noUiDropLocalDir` (destructive `deleteServer`/`dropLocal` ops are
declined by default without a UI, instead of hanging on the 90 s gate
timeout). The stored preferences override these when the job carries them
(the user set *Purge from server* / *Drop local dir* to yes/no — see the
Preferences section above). Gate transport is port-only: every
`sync-confirm-req` broadcast goes out even when nobody is connected — a
panel that survived an engine restart re-establishes its
`chrome.runtime.connect` port when it sees the request (or the first log of
a new generation), and if no port has (re)connected within
`DECISIONS.gateGraceMs` the effective default (stored preference first,
`DECISIONS` fallback) answers on the user's behalf.

**Batched pulls & dir priority:** message fetches ride one batched UID
FETCH per chunk (`mail.readMails(uids, {concurrency})` in offscreen/
client.mjs → the core's `fetch_messages` export) — a whole uid set in a
single round trip instead of `pullBatch` FIFO-serialized single fetches;
cores predating the batched export fall back to the per-message lanes,
and chunk failures fall back per message. Surveys, mining, and applies
prioritize `INBOX`, then
walk folders by ascending `server.size`. Each folder gets one
`DECISIONS.pullQuantum` batch (default 10) before the next folder gets a
turn. This is a fairness quantum, not a cap: large folders are fetched in
full during the same sync run. The default quantum can be changed in
`DECISIONS.pullQuantum` (or with `SYNC_PULL_QUANTUM`); `pullBatch` remains the
within-chunk size setting. Cross-folder move detection is mined only
when a previously-synced message disappeared from a folder, and uses larger
raw batches controlled by `DECISIONS.miningBatch` (default 100, or
`SYNC_MINING_BATCH`) — but only for fresh uids without an ENVELOPE
message-id (adopted straight from the survey rows; see *Mining & volume*
below). Otherwise new messages skip mining and go straight to the pull
scheduler.

Conflict policy: **server wins**. Local deletions/moves/flag edits
propagate (real `DELETE`+expunge, `MOVE`, flag STORE); when the server also
touched the same message since the last sync, the server state wins and the
local edit is dropped (and logged as a conflict). Moves are recognized by
md5-of-folder name comparison on the local side (FMD5) and by msgid
matching between "vanished from server" and "new in another server folder".
Flag edits on a message that is missing from the snapshot (adoption path)
are the exception: the local file is the only evidence that message has, so
its flags push to the server (local flag edits never get rewritten back to
the server's rows). Pending-move markers follow the same exception: a
flag edit on the marker is STOREd to the source uid before the MOVE so
the fresh destination uid inherits it (see the pairing below).

**Lost-move self-heal:** a pending local move whose snapshot record is gone
while the server still serves the source uid used to misfire twice at once —
the source uid classified as brand-new mail (a re-pull that *reverted* the
user's move) and the moved file was left unmatched forever. The classifier
now reconciles that shape: a foreign-FMD5 file claiming a `S−K` uid of its
stamped source folder is verified against the server by IDENTITY ONLY —
the survey's ENVELOPE msgid for the source uid first (fetched even for
snapshot-lost rows, no raw download needed), else the mined raw's msgid
(the mining gate fetches it even when no other server-side move is
possible). Byte-size equality is deliberately never accepted: two
different messages of the same size have authorized moving the wrong mail
and expunging the source. A match replays the move as one server MOVE
(plus removal of same-content duplicate-uid files shadowing it); a match
whose message already sits in the destination on the server drops only the
stale local file; a mismatch — or an identity the run could not learn (no
ENVELOPE msgid and the raw fetch failed) — keeps the file, warns, and
takes the normal re-pull. Scoped (`--dir`) runs survey the folder holding
the pending-move file as a restricted extra, so a sync of the *source* dir
replays the move too. A server that cannot MOVE at all (a core build
without the `move_messages` export — the wasm core itself already falls
back to COPY+`\Deleted`+EXPUNGE for servers that merely lack the MOVE
capability) fails every replay the same way, which used to re-mark the
holding dir dirty forever. The first failed replay with the definitive
build error pins `moveSupported: false` in the account prefs, and the
planner routes every pending move through the capability-free equivalent
thereafter: ONE op that APPENDs the marker file's bytes into the
destination (the upload IS the move payload), deletes the source uid, and
keeps the marker for the post-apply pairing to rename in place — the same
end state a server MOVE produces, no re-download, and the dir stops
re-marking dirty. Orphans nobody claimed (their source uid is gone from
both the server and the snapshot — a replay whose marker-file removal
failed, or a duplicate of a message the source still holds) are resolved by
msgid in the final sweep: a copy whose message is already served somewhere
on the server is purged as stale (this ended an endless warn-and-resync
loop); a message served NOWHERE is the sole copy, so its move is completed
the only way left — the file is APPENDed to the folder it already sits in
and the marker leaves with the upload (leaving it on disk re-marked the
dir dirty on every run and looped the resync scheduler forever). Identity
matching no longer misses size-adopted messages either: a snapshot row
that carried `msgid: null` (adopted by size, or committed by an older
build) is matched through its canonical local file's identity, and the
post-apply commit computes the msgid from the local file instead of
writing null. Non-mail in a pending-move name stays on disk, warned.

**The fallback never re-appends a half-applied move.** A previous run's
append may have landed while its tagged response was lost (the facade does
not replay ambiguous mutations in-run — see the retry contract above — but
the NEXT run re-plans the op from scratch): the server then already serves
the message in the destination, and a second APPEND would duplicate it
permanently (both copies would be committed and tracked). Before planning
the fallback — the real MOVE replay too, for the wasm core's COPY fallback
on MOVE-less servers — `pushServerMove` matches the marker's msgid against
every surveyed folder (the destination included; folders holding
replayable markers get their fresh uids mined so an uncommitted earlier
replay is visible). A hit means the move is already half-applied: the
stale marker is purged (the canonical destination copy arrives with the
ordinary arrival pull, using the bytes mining already downloaded) and the
source uid is deleted with `approved: true` — the same authority a
replayed MOVE deletes its source, so the purge gate cannot strip a
verified pending move's delete. A marker whose snapshot record carries no
msgid gets one read of its own file (the file is the message) before the
guard gives up on identity. And when a replay CANNOT be proven either way
— the destination holds a fresh uid this run could not identify (a failed
mining fetch, or an old core with no ENVELOPE whose raw never arrived), or
the marker itself proved unreadable — the fallback is DEFERRED, never
retried blind: the marker stays claimed but unplanned (the final sweep
cannot purge it as stale), the warning names the unidentifiable fresh
uid(s), and the pending-move report keeps the dir dirty so the next run
re-mines and replays. A move that stalls this way recovers the moment the
identity is learnable; a duplicated message never un-happens.

- Facade: `createClient(...).uploadMail(mailbox, raw)` → calls `api.appendMail`.
  Mutating facades ride `run.mutation` — the never-replay-after-dispatch
  contract (see "Retry contract" above): `uploadMail`, `moveMail`,
  `deleteMail`, `markMail`/`seeMail`, `createDir`, `deleteDir`. Reads keep
  the rebuild-once retry. An ambiguous failure rejects tagged
  (`e.ambiguous === true`) with an "outcome unknown" message — the engine's
  failed-op narration shows it as-is, and the still-local file is reconciled
  by the next run's survey.
- Layered below it in `core/rust-imap-client/api.mjs` (shared MailApi): the
  wasm core exports APPEND (`upload_mail`) in all current builds; the
  guards below are legacy fallbacks for very old cores. When a build
  genuinely lacks it, uploadMail fails with a descriptive error and the
  sync engine keeps the local file (snapshot stays uncommitted, no server
  deletes):

    ```js
    async appendMail(mailbox, { content, flags = [], internaldate = null } = {}) {
        assertConnected();
        const dir = typeof mailbox === 'string' && mailbox.trim() ? mailbox : selected;
        if (!dir) throw new Error('appendMail: folder name required (or openDir() first)');
        if (typeof client.upload_mail !== 'function') {
            throw new Error('appendMail: mail core build does not support APPEND; rebuild rust-client with upload_mail export');
        }
        ...
        await clientCall('upload_mail', dir, body, flagList, date);
        ...
    },
    ```

  and extend the `MailApi` typedef with
  `@property {(mailbox: string|null, opts: {content, flags?, internaldate?}) => Promise<boolean>} appendMail`.

Partially applied runs behave sanely: whenever any op failed, the snapshot
is NOT rewritten, so the next sync only re-detects the missing pulls — no
failed pull can ever look like a local deletion and delete mail on the
server. UIDVALIDITY mismatch (`uidvalidity changed` line) triggers a full
folder resync: local files are wiped, everything re-pulled. The **Discard
local copy** button does the same on demand (plus a `lastSyncAt = null`
stamp in storage.local) — use it once if a pull was cut off by the older
message-grammar bug or the folder layout changes.

**Resync-in-progress marker (`.resyncing`):** the resync's wipe runs BEFORE
its new snapshot can commit, so a run that dies inside that window leaves an
existing empty (or partial) dir under a full old snapshot — the exact shape
the "in K, gone locally, still on the server" rule reads as mass local
deletion. The engine therefore stamps `<dir>/.resyncing` BEFORE the wipe:
the survey reads the marker like an epoch change (full sweep, resync op,
`initial` pulls for every server uid, and the per-uid deletion inference is
skipped entirely — genuine user deletions still apply through their
msgid-keyed tombstones), and only the resync's own snapshot commit clears
the marker (a failed clear costs one extra re-resync — fails safe). A
torn marker write can only mean the wipe never started: the marker write
completes before any destructive step, and a store that cannot stamp it
fails the resync op closed — nothing is wiped unmarked. The wipe itself
fails closed too: `wipeFolder` throws on any remove that errors (a `false`
— "gone already" — is success), so a half-wiped mirror fails the op, the
snapshot stays uncommitted and the marker carries the resync into the next
run instead of committing over stale files. The marker lives in
the Maildir dir itself: `wipeFolder` preserves it, `removeFolder`/`reset`
remove it with the folder it belongs to.

**Pending-pull journal (`.pending-pulls.json`):** an interrupted run's
pulled files are on disk while the snapshot stays untouched, so their
uids are known to neither K nor (after ANOTHER client deleted the mail on
the server in the window) the survey — exactly the shape the local-born
rule mistakes for mail that originated here, re-uploading the deleted
message (the reported "the offline client pushed deleted emails back to
the server" bug). The journal closes that window: BEFORE each pull chunk's
files land (and before every post-apply arrival write) the engine records
`{folder, uid, uidvalidity, msgid}` — the folder keyed is the one whose
UID space
the uid belongs to, a filter-routed landing included — so a crashed run can
never leave an unremembered file behind. `msgid` is the pulled message's
content identity: the classifier's orphan match verifies a file's identity
against it before purging, so an unrelated replacement under the same
folder/UID name is never deleted as an orphan (legacy entries without one
vouch by folder+uid+uidvalidity alone). Kept-copy renames journal too:
the post-apply pairing of a replayed server MOVE and the `relocate` op
(a move another client did server-side) both stamp a local file with the
destination's FRESH uid, which no snapshot record knows until the commit —
the fresh uid is journaled BEFORE the file adopts it, so a run that dies
between the rename and the commit leaves an orphan the next run still
recognizes as its own (a third party deleting the destination uid inside
that window must never turn the kept copy into a locally-born re-upload).
The journal write is the durability boundary and FAILS CLOSED: a record
that cannot be persisted aborts the affected ops before their files land
(the failed-op accounting holds the snapshot back, and the next run
replays the diffs), and a record without an epoch — which the orphan
match could never recognize — fails the same way instead of being written
inert. The classifier consults it before
any local-born APPEND: a journaled file whose uid left both the server and
the snapshot is an uncommitted engine pull the server deleted elsewhere —
the orphan copy drops with a warning (`uncommitted engine pull`), never
re-uploaded; the same veto covers the interloper sweep's orphan marker
(a routed pull that never committed). Matching requires the folder's
CURRENT uidvalidity to agree, so a folder rebuild retires every old entry
— uids are not comparable across the epoch line. At commit time the
journal prunes ONLY entries it resolved: the folder's snapshot entry must
have been (re)written this run AND the committed snapshot must now track
the uid; a scoped run's unsurveyed dirs keep their entries, and so does a
uid a third party expunged mid-run (its file is on disk with no snapshot
record — dropping the entry would let the next run resurrect the mail).

Journal updates are serialized per account (Web Locks, with an in-process
fallback) and committed through a same-directory temporary file plus
rename; the previous commit is retained as a known-good backup
(`.pending-pulls.json.bak`). A missing file is an empty journal; a
damaged live file is recovered from the backup, and a journal that is
neither readable nor recoverable fails the sync closed — an empty journal
at exactly the wrong moment is how deleted mail gets re-uploaded.

**Snapshot durability (`.sync-state.json`):** the snapshot is the last
KNOWN-GOOD view, and empty K is the most dangerous reading of it — with K
= {} the classifier reads every locally stored mail the server no longer
lists as local-born and re-uploads it. So: commits go through a
same-directory temporary file plus rename (readers never see a partial
document), the previous commit is retained as `.sync-state.json.bak`,
loads are serialized per account (Web Locks, with an in-process
fallback), and a damaged or lost live file is recovered from the backup —
a stale snapshot is always safe (the next run re-detects the diffs it
spans), a silently empty one is not. A file that is neither readable nor
recoverable fails the sync closed. A missing pair of files is a first
sync's clean start, and a well-formed snapshot of another schema version
(the v1 → v2 flat-layout migration) stays the documented fresh start.

**Mining & volume, visibly:** after the survey, the plan records the
identity of every uid the snapshot does not know — for cross-folder move
detection. Since the wasm core's summaries fetch carries the ENVELOPE
message-id of every row (surfaced as `messageId` by `listFiles`), a fresh
uid whose survey row already has that identity is classified with NO
download at all (envelope adoption); only headerless mail — whose
identity is the sha256-of-raw fallback — still costs one raw download,
and only when a previously-synced message actually disappeared from a
folder (a possible server-side move). Full re-pull folders (uidvalidity
changed or the local dir missing; a first sync of a new account) are
SKIPPED entirely: the plan ignores the snapshot for them, so mining
would only double the heaviest downloads. The mining pass narrates
itself in the log (`(mining INBOX: N new message(s) to classify …)`
plus a progress line every 10 fetches with elapsed time, and one
`envelope-adopted N new message(s) in total` line when adoption skipped
downloads); heavy pulls get a heads-up BEFORE apply (`[plan] INBOX: N
message(s), ~size will be fetched from the server` and a run-level
`heavy sync` warning above ~200 messages / ~50 MB), so a first sync of a
mailbox full of mail is announced instead of silent. Loop narration is
coalesced: describePlan renders a contiguous run of same-kind ops (same
folder, same flags/toFolder where the op carries them) as ONE
count/range line (`pull  INBOX/99…108 to local (10 message(s), ~10 KB)`),
and apply narrates one `pulled` line per landed fetch chunk instead of
per message — lone ops keep the old per-item shape. The engine's log
batches flush via microtask (never DOM timers — the offscreen document is
a permanently hidden renderer whose timers Chrome throttles), and a
rate-limited console diagnostic reports broadcast delivery failures.
Every message FETCH rides a 2-minute ceiling (`SYNC_FETCH_TIMEOUT_MS`
overrides it in tests): a wedged bridge stream never resolves and jams
the wasm FIFO behind it, so a hung fetch aborts the run — the offscreen
tears the stack down and the next run re-detects the diff (the snapshot
is only committed after a fully successful apply).

**Aborts on network issues, everywhere.** A wedged stream must always
END the job, not hang it. Three ceilings guarantee that:

- `sync-bridge-ensure` (the worker round-trip that boots the ws->tls
  bridge before a run) rides a 30 s cap — a hanging boot settles the job
  as `no-bridge` instead of stalling the drain loop;
- every facade call in offscreen/client.mjs — the boot connect AND every
  framed command (listings, reads, flags, moves, appends, folder
  creates/deletes) — rides a 2-minute ceiling (`SYNC_CMD_TIMEOUT_MS`
  overrides; `0` disables), because any of them can hang on the same
  wedged stream a FETCH can;
- the teardown close is capped at 10 s — after a wedge the wasm FIFO is
  jammed for good and `api.close()` would never resolve, so the run's
  `finally` must not wait on it; when that cap fires, `discard()` in
  offscreen/client.mjs escalates to the api's `forceClose()`, which
  closes the WebSocket WITHOUT the FIFO (rejecting the queued commands),
  so the wedged stack's socket and logged-in session die with the run
  instead of leaking until an external reaper acts — in native mode the
  worker's bridge refcount (30 s grace after the last release) would
  eventually drop the sandbox, and in external `ws.mode` there is no
  reaper at all, so the socket close has to happen here.

The engine aborts on any ceiling hit (the `timed out after …` message
text is the shared signature, `fetchTimedOut`): one abort tears the
stack down once, the snapshot stays uncommitted, and the next run
re-detects whatever the dead run already landed. A settled failure never
holds the queue: the drain loop moves on, `sync-close` goes out and the
offscreen document can go idle again.

**Routing happens while the message lands.** A run whose job carries
the options-page filter list routes INBOX pulls on the spot: the engine's
`route` finder (the offscreen builds it around `routeMessage` — the bundled
postal-mime parse + first-match-wins walk in the filters' stored order)
decides each new message's destination while its raw bytes are still in
hand, and the message is written STRAIGHT into the destination Maildir
carrying the SOURCE folder's FMD5 (`{fmd5}` on `store.writeMessage`). That
file is the pending-move interloper exactly like the old
write-into-INBOX-then-rename pass produced, so nothing about the
classifier, the snapshot or the next run changes — the destination folder
still receives its server MOVE on the next sync, the dirty report still
re-arms the scheduler. Also routed: a message arriving mid-run ("arrived
during the run"). Dry runs route nothing (their apply phase never runs),
and destinations missing on the server warn once and land locally anyway
(the existing local-only-dir machinery creates the folder later).

**Filter fallback pass runs on failed runs too.** The post-sync filter
pass (`runPostSyncFilters` in offscreen.mjs) is now a FALLBACK: it sees
only the landed messages the pull-time router could NOT place (a finder
throw, mostly — `landedInboxUids()` minus `routedInboxUids()`), so a
healthy run's pass is a single narration line, and it fires on CLEAN
**and** FAILED runs alike: the messages the run actually received —
post-apply arrivals included — are matched against the job's filters even
when the sync aborted mid-apply, and every match's keepFmd5 rename is
reported via the `sync-pending-dirs` dirty report so the scheduler re-arms
the resync alarm for the server move. A pull the run never landed has
nothing on disk to filter (correctly absent from the pass), and the pass
touches the local mirror only — a wedged bridge never takes part in it.

**Stop filters.** Each stored filter carries an optional `action` field:
`move` (the default, absent on every pre-existing row) renames the match
into the filter's folder as before, while `stop` moves nothing — the
message stays where it is and the walk ENDS there: later filters are
never consulted for it. A stop filter is the per-message guard: place it
above the move filters it must shield, and their queries can stay
simple (no `not` chains). Stop filters are runnable everywhere the move
filters are — the sync panel's filter row (a single pick reports its
matches, renames nothing), "use all filters" walks and the post-sync
pass; the executor treats a missing folder as fine exactly when the
action is `stop`.

**The self-healing INBOX sweep.** Every automatic path above evaluates a
new message exactly once — the run that pulled it, with whatever filter
list that job carried — so a run that stranded mail (the sync panel's
bare submissions, a failed filter-list read, a run killed between landing
and the fallback pass) left matching mail in INBOX forever: no later run
re-examined it, because it was no longer a "new pull". The sweep closes
that hole structurally (`filters/sweep.mjs`, driven by `runSweep` in
offscreen.mjs after every non-dry, non-discard run): it re-filters every
INBOX message whose LOCAL FILE landed since the account's sweep
watermark — the file's mtime, not the message's Date header — regardless
of which run landed it or what that run carried. The watermark rides the
job (`sweepAt`, read by the worker and the scheduler from
`filter.sweepAt.<id>`), adopts along the queue's fold/drop paths next to
filter parity, and its semantics are:

- **0 (no watermark yet)** — the run INITIALIZES the window and sweeps
  nothing: an upgrade never mass-moves old INBOX mail.
- **no runnable filters on the job** — the candidates stay in the window
  (`sweep-deferred`), and the next filtered run re-evaluates them: the
  healing path. The watermark never advances past unfiltered mail — with
  one cap: a window older than seven days expires WITHOUT filtering
  (`sweep-expired`), so an account with no filters at all can never hand
  the first filter it ever gets a months-old mass-move.
- **swept** — the watermark advances to the sweep's start time and the
  engine reports it in a `sync-sweep` broadcast the worker stamps; the
  window stays small, and each message is re-evaluated only while it is
  inside it.

The sweep excludes the uids the run's landing-time router already decided
(a no-match anchor is not re-decided seconds later) and skips filters
whose destination joined the ignore list, exactly like the fallback pass.

**The filter audit (`filter.sweepAt`'s sibling, data/sync/audit.mjs).**
The engine document's log died with the document, so a run with no open
panel left no trace behind. Now every session ends with two broadcasts
the service worker persists into `chrome.storage.local` ring buffers:
`sync-route-audit` (one record per routing decision — moved/stop/
self-target/no-match/unparseable/finder-throw, plus the `no-filters`
marker that names an unfiltered run, plus the fallback pass's and the
sweep's summaries) and `sync-run-log` (the run's last log lines, last 5
runs kept). The submitters record what each job actually carried at
submission time — 0 filters on a non-bare request is the smoking gun,
and a failed filter-list load is named as such. The options page's
Filters tab renders the trail (newest first, ~500 records) with a
copy-to-clipboard button, so "filters were not applied sometimes" comes
with the run, the reason and the message every time it happens.

**Purge gate:** a message that is in the snapshot but gone from the
Maildir with *no* foreign-FMD5 file anywhere in the handle (the user took
the file outside the granted directory) classifies as `deleteServer` — a
destructive, ambiguous op. `createSync(mail, store, {confirmPurge})`
receives a callback (the offscreen engine asks the open sync panel; the
answers travel over a long-lived `sync-confirm` port — `runtime.sendMessage`
stays as a legacy fallback. The engine resolves the gate on the port's
answer or its `onDisconnect`: when the last interface closed, the gate
declines instantly, and with no responder at all it waits out a generous
timeout and auto-declines. An explicit Keep/Cancel arrives as
`reason:'rejected'` and gets its own log line); declining it strips the `deleteServer` ops from the
plan for that run, so the server copy is kept and the questions re-ask
on the next sync. The gate FAILS CLOSED: an engine built without a
`confirmPurge` callback at all declines its gated purges too (logged as
`no purge gate available`) — a headless run must never mass-delete
unattended. Local Trash moves stay unaffected: a rename inside the
handle keeps the SOURCE folder's FMD5 in the filename
(`moveMessage(..., {keepFmd5: true})`), producing the foreign-FMD5
interloper the engine replays as a single server MOVE (filter moves are
identical — pull-time routing writes that same marker file directly).

**Tombstones (`.tombstones.json`):** local deletion is otherwise inferred
purely as "in the snapshot K, missing locally", so whenever the snapshot
loses or never had the record the deleted mail can return like fresh mail.
Every client purge records `{folder, uid, msgid, uidvalidity, approved}`
(and `foreign` for an unresolved move marker) BEFORE removing the message
file. The journal write is the durability
boundary: a failed content read falls back to the snapshot identity, and a
failed journal write aborts the purge with every local file left in place.
A foreign-FMD5 move marker is journaled under its SOURCE folder's UID
space, never under the holding folder, so deleting it cannot purge an
unrelated server row with the same numeric UID.

Tombstone updates are serialized per account (Web Locks, with an
in-process fallback) and written through a temporary file plus rename. A
missing file is an empty journal; an unreadable or malformed journal fails
the sync closed. The offscreen fs-event watcher also persists removals
that bypass `purgeMessages()` and feeds them to the running engine
immediately — the delivery is bound to the session that was live when the
event arrived: a callback resuming after that session ended never
cross-feeds the next session's engines (the next job may be another
account's), while the durable write still reaches the captured store. Its
parser keys on the gateway's real operation name — removals are
`'delete'`, not `'remove'`.

The engine consults the list at three levels: the classifier turns a
tombstoned UID into `deleteServer` instead of a pull; the pull writers
re-check before and after every write (a landing that loses a purge race
is removed again); and the post-apply pass reloads before pairing moved
copies or fetching arrivals. Resync pulls match by msgid only because a UIDVALIDITY change
invalidates numeric UIDs. A skipped pull still commits the server row's
identity, so the next run plans the deletion instead of pulling forever.
Client-approved purges bypass the generic purge gate; ambiguous external
removals still require confirmation.

Cleanup follows message identity across the whole post-sync survey. A
tombstone survives while the same msgid remains under any folder/UID,
while a scoped or partially ignored survey cannot prove it vanished, and
after any failed run. Only a confirmed server removal, a proven stale
UIDVALIDITY, or a complete survey showing the identity gone spends it.

A deletion made entirely outside the fs gateway (for example an OS file
manager removing a file from a picked external directory) emits no event
and writes no tombstone. It can only be inferred from the last snapshot;
without that record, the engine cannot distinguish it from new server
mail.

**A replayed MOVE keeps the bytes.** A server MOVE assigns a fresh UID, so
the pending-move file can't simply be re-used — but the bytes are already
on disk. After the MOVE lands, the post-apply survey pairs every kept copy
with its fresh destination UID — the pairing is valid only when exactly
ONE new row matches the copy's byte size — and renames the file in place
(`store.moveMessage(dest, entry, dest, newUid, {flags})`: dest FMD5, new
UID, the fresh server row's flags), the snapshot msgid coming from the
local copy. No re-download — the standard two-way-mirror behavior
(isync/mbsync rewrite their filename the same way). The fresh row's flags
carry the marker's local edits: flag changes made on a pending move are
STOREd to the source uid BEFORE the MOVE (`pushServerMove` plans a
`flagsServer` op first), so the server itself propagates them and the
rename cannot erase a local read/flag/star made while the move was
pending (the APPEND flavor needs no such op — its upload already carries
the marker's full local flag set). A pairing that is
ambiguous (equal sizes, no row, unreadable copy, failed rename) falls back
to the old shape — the marker is dropped and the fresh UID pulled — and a
kept-but-unremoved marker can never wedge the next run either: the final
sweep purges it by msgid once the message is served in its destination.
Flag renames preserve a filename's own FMD5 too (`renameFile` no longer
recomputes it), so marking a moved-but-unsynced message read cannot
erase the pending-move marker. Server-directed relocations (`relocate`
op) still stamp the destination FMD5 — server wins, the file adopts its
new home.

**Missing local dir:** the survey distinguishes an *empty* Maildir from a
*vanished* one (`listLocal()` returning `null` while the server folder is
still selectable). The heading of a dir the engine managed before (snapshot
entry) whose dir was deleted locally follows the snapshot **and** the server:
an empty folder classifies as a `deleteServerFolder` op (`reason: local dir
deleted`) — the server mailbox is deleted too, and only ever when the server
copy is empty as well (a server that still holds messages re-pulls instead,
so nothing server-side can vanish silently). A dir that held mail keeps the
server folder with a `[plan]` warning and re-creates + re-pulls the mirror
(the whole-folder mirror is never allowed to cascade into mass server
purges). The survey flags the re-pull form in the log (`⟳ RESYNC (local dir
missing)`). Folders with no snapshot state stay silent (nothing to heal).
The `deleteDir(name)` facade (`client.mjs`) issues the IMAP `DELETE`; like
`appendMail`, it needs the wasm core build to export a folder-delete
passthrough (`core/rust-imap-client/api.mjs`).

**Dir-drop gate:** when a server folder is deleted (from the mail client or
anywhere else), the local Maildir it mirrored becomes a `dropLocal` op —
planned only when every file in that dir is engine-tracked mail already
confirmed server-side (no untracked drops, foreign-FMD5 pending moves, tmp
strays or duplicate-uid files; such dirs stay on disk with a warning since
they contain mail the server never acknowledged). `createSync(mail, store,
{confirmDropDirectory})` receives a callback (the offscreen engine asks
the open sync panel; as with the purge gate the answers travel over the
`sync-confirm` port, a disconnect of the last port or an explicit
Keep/Cancel declines instantly — see the purge gate above); declining
strips the `dropLocal` ops so the local dir survives and the question
re-asks on the next sync. The op removes the whole local dir (files, the
`.uidvalidity` marker, `tmp/new/cur` — `removeEntry({recursive})` on the
account dir with a manual-sweep fallback), the snapshot's folder entry
disappears with the post-apply rebuild, and scoped (`--dir`) runs are
never affected since local-only dirs are only computed in full runs. The
drop fails closed: a dir that survives every removal attempt fails the op,
the snapshot is not committed (the surviving files keep their snapshot
record instead of re-classifying as local-born mail), and the question
re-asks next run. A dir that vanished between plan and apply is an
idempotent success — the drop's goal is already met.

Known v1 limitations: IMAP keywords beyond the five letters give warnings
(local-born mail is uploaded: the APPEND uplink routes locally inserted
messages through the same msgid-dedupe as dropped files); server folder
renames leave a resync footprint via `purgeLocal` + re-pull.

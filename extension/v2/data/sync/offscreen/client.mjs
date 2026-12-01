// client.mjs — top-level IMAP facade for the sync engine. Only this file in
// the whole extension knows what lives in core/: it connects the wasm MailApi
// to the ws->tls bridge endpoint and exposes small account-level operations
// (folders, listings, reads, flags, deletes, moves, search). Everything
// above — the offlineimap-style sync engine, UI code — imports only this
// file and never reaches into core/.
//
// No connectNative lives here: the bridge endpoint is handed over by the
// service worker as a ready url (the built-in connectNative boot, or the
// stored external server url in 'ws.mode' = 'external') — the
// offscreen engine passes it in with every run.
//
// Every await this facade makes rides a hard ceiling (SYNC_CMD_TIMEOUT_MS,
// default 2 min, 0 disables): a wedged bridge stream never resolves and
// jams the wasm FIFO for the whole stack, so an uncapped call/connect would
// hang the caller's session — and the sync queue with it — forever. The
// ceiling turns the hang into error text the sync engine recognizes
// ("timed out after …") and aborts on; the teardown close is capped at
// 10 s so a jammed stack can never hold the session's finally — and when
// that cap fires, the api's forceClose() (socket-first, FIFO-bypassing)
// drops the WebSocket, so the wedged stack's socket and logged-in session
// cannot leak until an external reaper acts.
//
// Retry contract: reads rebuild-and-retry once on any failure. Mutations
// (upload/move/delete/flags/create/deleteDir — run.mutation) are NEVER
// blindly replayed after dispatch: an ambiguous failure (the server may
// have applied the command) is rethrown tagged, and the engine's next run
// reconciles the still-local file under server truth instead of this
// facade re-sending the bytes. See replayDecision.
//
// Usage:
//   const bridgeUrl = await chrome.runtime.sendMessage({type:'sync-bridge-ensure'});
//   const mail = createClient({host, port, secure, user, pass, bridgeUrl});
//   await mail.connect();          // optional: first call bootstraps anyway
//   mail.info();                   // connection/folder snapshot
//   const dirs = await mail.folders();
//   await mail.readDir('INBOX');   // select(s) the dir
//   const rows = await mail.listMails({page: 0, pageSize: 20});
//   const raw  = await mail.readMail(uid);
//   await mail.seeMail(uid);       // \\Seen
//   await mail.deleteMail(uid);    // STORE +\\Deleted and purge
//   await mail.moveMail(uid, 'Archive');
//   await mail.close();

'use strict';

import {createMailApi} from '/core/rust-imap-client/api.mjs';

const WASM_URL = '/core/rust-imap-client/mail_core_bg.wasm';

/**
 * The replay decision for one failed facade call — pure, exported for
 * tests. Reads are replayable on any failure (a re-fetch cannot change
 * server state). Mutations (APPEND/MOVE/COPY/STORE/EXPUNGE/CREATE/DELETE)
 * are replayed only when the command provably never reached the session:
 * the error is preDispatch-tagged by core api.mjs (a queue-time rejection
 * before the wasm command was handed over). Everything else — a transport
 * drop after the command went out (the server may have applied it), or a
 * ceiling timeout while the command may still be in flight — is AMBIGUOUS:
 * replaying would duplicate uploaded mail. The caller gets the error back
 * tagged instead, and the sync engine's next run reconciles the pending
 * local file under server truth (its Message-ID dedup drops the re-plan
 * when the first append already landed).
 * @param {boolean} mutation true when fn mutates server state
 * @param {Error} e the failure
 * @returns {'replay'|'ambiguous'}
 */
export function replayDecision(mutation, e) {
  if (!mutation || e?.preDispatch === true) {
    return 'replay';
  }
  return 'ambiguous';
}

/** Tag a mutation failure as outcome-unknown so no caller can mistake it
 *  for a plain error ("nothing happened") — the message says what to do. */
function ambiguous(e) {
  const err = e instanceof Error ? e : new Error(String(e?.message ?? e));
  err.ambiguous = true;
  err.message = `${err.message} (mutation outcome unknown — the server may ` +
    'have applied it; not replayed, the next sync reconciles)';
  return err;
}

export function createClient(settings, deps = {}) {
  const cfg = {
    secure: true,
    ...settings
  };
  // Injectable for tests — the production wiring always uses the core api.
  const mailApiFactory = deps.createMailApi ?? createMailApi;

  // The live stack {api} — or null. Any command on a null pipe
  // rebuilds it; any failure tears it down so the next command starts clean.
  // (The ws->tls bridge itself is never owned here: the worker hosts and
  // refcounts it, the facade only holds the ready url.)
  let pipe = null;
  let selected = null;
  let status = null;
  let shuttingDown = false;

  const base = () => `mail ${cfg.user}@${cfg.host}:${cfg.port}${cfg.secure ? ' (TLS)' : ' (plaintext)'}`;

  const say = msg => {
    console.log(`/topapi/ [client] ${msg}`);
  };

  const fail = (what, e) => {
    console.log(`/topapi/ [client] ${what} FAILED: ${e?.stack || e}`);
  };

  /**
   * Hard ceiling for one facade await — boot and every framed command. A
   * wedged bridge stream never resolves (and jams the wasm FIFO behind
   * it), so the cap converts a permanent hang into error text the sync
   * engine aborts on ("timed out after …"). SYNC_CMD_TIMEOUT_MS overrides
   * the default; 0 disables the call and close caps both.
   */
  const CEILING = Math.max(0,
    Number(globalThis.process?.env?.SYNC_CMD_TIMEOUT_MS) || 2 * 60 * 1000);
  const CLOSE_CAP = CEILING ? Math.min(10 * 1000, CEILING) : 0;

  function withCeiling(label, promise, ms = CEILING) {
    if (!ms || ms <= 0) {
      return promise;
    }
    let timer;
    const cap = new Promise((_, reject) => {
      timer = setTimeout(() =>
        reject(new Error(`${label} timed out after ${ms / 1000}s`)),
      ms);
    });
    return Promise.race([promise, cap]).finally(() => clearTimeout(timer));
  }

  /**
   * Boot sequence for one stack: wasm, MailApi, login — over the bridge
   * endpoint given in settings (there is no connectNative here; the
   * service worker boots and keeps the bridge alive for the run).
   * @param {{api: null}} ts stack under construction
   */
  async function buildStack(ts) {
    if (!cfg.bridgeUrl) {
      throw new Error('createClient: settings.bridgeUrl is required — ask the service worker for one ({type:"sync-bridge-ensure"}) before booting');
    }
    say('connecting ' + base() + ' via ' + cfg.bridgeUrl);
    const res = await fetch(chrome.runtime.getURL(WASM_URL));
    if (!res.ok) {
      throw new Error(`failed to load ${WASM_URL}: ${res.status}`);
    }
    const wasmBytes = new Uint8Array(await res.arrayBuffer());
    ts.api = await mailApiFactory({
      bridgeUrl: cfg.bridgeUrl,
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      allowSelfSigned: cfg.allowSelfSigned,
      user: cfg.user,
      pass: cfg.pass,
      wasmBytes,
      debug: msg => console.log(`/topapi/ [rust-client] ${msg}`)
    });
    await ts.api.connect();
    say(`connect: OK (${base()})`);
    // This boot raced a ceiling timeout (or a concurrent rebuild) and
    // lost: nobody will ever call on the stack — close it right here
    // instead of leaking the open WebSocket and the logged-in session.
    if (ts.abandoned) {
      await discard(ts);
    }
  }

  // Closes one stack's members unconditionally — no pipe-identity gating.
  // Used by the boot-failure path (where the failed stack is never the
  // live pipe by the time teardown runs) and by the late-abandoned boot.
  // The graceful close rides the close cap; when the cap fires (jammed
  // wasm FIFO — api.close()'s LOGOUT can never dispatch and its
  // ws.close() is never reached) the api's forceClose() drops the
  // WebSocket on the spot, FIFO-bypassing, so the socket and the
  // logged-in session cannot leak behind the wedge. There is no
  // bridge-side reaper to fall back on: the ws->tls endpoint is hosted
  // and refcounted by the service worker (core/bridge.mjs, released in
  // the run's finally), and in external ws.mode no bridge exists at all.
  async function discard(ts) {
    const {api} = ts;
    ts.abandoned = true;
    if (api) {
      try {
        await withCeiling('close', api.close(), CLOSE_CAP);
      }
      catch (e) {
        // the close cap elapsed (jammed FIFO) or the server was already
        // gone — forceClose() makes sure the transport dies either way
        say(`close: ${e?.message || e}`);
        try {
          await api.forceClose?.();
        }
        catch {}
      }
    }
    ts.api = null;
  }

  // Tears the stack down; only acts when ts is still the live stack.
  // api.close() rides the close cap: after a wedge the wasm FIFO is jammed
  // for good (a hung close would hold the session's finally forever), so
  // the graceful close is abandoned after 10 s — and discard() then calls
  // the api's forceClose(), which drops the WebSocket without the FIFO, so
  // the socket and the logged-in session never outlive the teardown.
  async function bringDown(ts) {
    if (pipe !== ts) {
      return;
    }
    pipe = null;
    selected = null;
    status = null;
    await discard(ts);
  }

  // Runs fn against the live MailApi. First failure on a healthy stack is
  // retried exactly once after a rebuild: a restarted server, or a bridge the
  // sandbox dropped, must degrade into a slow page load, not an error.
  // Mutating calls (run.mutation below) are the exception: a dispatched
  // command whose outcome is unknown — the transport died after the server
  // applied it, or the call ceiling fired while it was still in flight — is
  // NEVER replayed (that would duplicate uploaded mail); the failure is
  // rethrown tagged as ambiguous and the sync engine's next run reconciles
  // under server truth. Only provable pre-dispatch failures (the stack was
  // never built, or core api.mjs rejected the call at queue time) and read
  // calls get the rebuild-once retry.
  // The build (wasm session + login — the IMAP dial) and the call itself
  // both ride the call ceiling, so a dead network or a wedged stream
  // settles instead of hanging the session. The boot is ONE shared promise:
  // concurrent callers (the readMails lanes) join it instead of each
  // dialing the not-yet-built api or stacking up parallel dials.
  async function run(fn, {mutation = false} = {}) {
    // The dir the caller relies on ("readDir(name) first"). A rebuild
    // drops the core's SELECT state (api.close() resets it), so the retry
    // re-selects this one first — captured before any failure can null
    // the slot (bringDown resets it).
    const keepDir = selected;
    for (let attempt = 0; ; attempt++) {
      if (!pipe) {
        if (shuttingDown) {
          throw new Error('client is shutting down');
        }
        const ts = {api: null, ready: null};
        ts.ready = withCeiling('connect', buildStack(ts));
        ts.ready.catch(() => {});   // rejection is handled by every joiner below
        pipe = ts;
      }
      const ts = pipe;
      // join an in-flight boot (ours or a concurrent caller's)
      if (ts.ready) {
        try {
          await ts.ready;
        }
        catch (e) {
          // the boot failed (or its ceiling fired): the stack never served
          // a command, so tearing it down and retrying is always safe —
          // and it must actually happen: the abandoned dial holds an open
          // WebSocket (and, once the late buildStack completes, a logged-in
          // session) that only this path closes.
          if (pipe === ts) {
            pipe = null;
            selected = null;
            status = null;
          }
          await discard(ts).catch(() => {});
          fail('boot', e);
          if (attempt > 0) {
            throw e;
          }
          continue;
        }
        ts.ready = null;   // settled — later callers go straight to the call
      }
      try {
        // After a rebuild the fresh core knows no dir: re-select the
        // remembered one so the retried call cannot die with
        // 'openDir() first'. SELECT is read-only — safe before a retrying
        // mutation too, which by definition never dispatched. Failures
        // here surface plainly (nothing was dispatched either way).
        if (attempt > 0 && keepDir) {
          const st = await withCeiling('call', ts.api.openDir(keepDir));
          selected = keepDir;
          status = st;
        }
        return await withCeiling('call', fn(ts.api));
      }
      catch (e) {
        await bringDown(ts).catch(() => {});
        const replay = replayDecision(mutation, e);
        if (replay === 'replay' && attempt === 0 && !shuttingDown) {
          say(`request failed; rebuilding once: ${e?.message || e}`);
          continue;
        }
        if (replay === 'ambiguous') {
          say(`request failed; outcome UNKNOWN — not replayed: ${e?.message || e}`);
          throw ambiguous(e);
        }
        say(`request failed: ${e?.message || e}`);
        throw e;
      }
    }
  }
  // The mutating variant: every server-state changer below routes through
  // this — see run() and replayDecision for the never-replay-after-dispatch
  // contract.
  run.mutation = fn => run(fn, {mutation: true});

  async function needOpenDir(name) {
    if (selected === name) {
      return status;
    }
    const st = await run(api => api.openDir(name));
    selected = name;
    status = st;
    return st;
  }

  return {
    /** boots bridge+wasm+session if needed; idempotent */
    connect() {
      return run(() => {});
    },

    /** connection snapshot: account, folders, open dir and its status */
    async info() {
      const dirs = (await run(api => api.listDirs())).map(d => d.name);
      return {
        account: `${cfg.user}@${cfg.host}`,
        secure: cfg.secure,
        connected: true,
        selected,
        dirs,
        status: selected
          ? {exists: status?.exists, uidvalidity: status?.uidvalidity, uidnext: status?.uidnext}
          : null
      };
    },

    /** every mailbox ({name, delimiter, attrs}) */
    async folders() {
      return run(api => api.listDirs());
    },

    /** selects a folder (SELECT) for the listing/reading calls below */
    async readDir(name) {
      if (!name || typeof name !== 'string') {
        throw new Error('readDir: folder name required');
      }
      const st = await run(api => api.openDir(name));
      selected = name;
      status = st;
      return {folder: name, exists: st.exists, uidvalidity: st.uidvalidity,
        uidnext: st.uidnext, highestModSeq: st.highestModSeq ?? null};
    },

    /**
     * Flag-only summaries of the selected dir: uid + flags per message, no
     * ENVELOPE and no size — the cheap sweep for the sync engine's
     * incremental survey (identities and sizes ride the snapshot).
     * @param {{fromUid: number, toUid?: number}} opts uid range of the open dir
     * @returns {Promise<Array<{uid: number, folder: string, flags: string[]}>>|null}
     *   null when the wasm core predates the fetch_flags export — the caller
     *   falls back to the full summaries sweep (the guard error never leaves
     *   this facade: it is detected before any network round trip).
     */
    async listFlags(opts = {}) {
      if (!selected) {
        throw new Error('readDir(name) first');
      }
      try {
        const rows = await run(api => api.listFlags(opts ?? {}));
        return rows.map(m => ({
          uid: Number(m.uid),
          folder: selected,
          flags: m.flags ?? []
        }));
      }
      catch (e) {
        if (String(e?.message || e).includes('does not support flag-only fetch')) {
          return null;
        }
        throw e;
      }
    },

    /**
     * Summaries of the selected dir, newest first.
     * @param {{page?: number, pageSize?: number, fromUid?: number, toUid?: number}} [opts]
     */
    async listMails(opts = {}) {
      if (!selected) {
        throw new Error('readDir(name) first');
      }
      const rows = await run(api => api.listFiles(opts ?? {}));
      return rows.map(m => ({
        uid: Number(m.uid),
        folder: selected,
        flags: m.flags ?? [],
        subject: m.subject,
        from: m.from,
        date: m.date ?? null,
        size: m.size ?? null,
        messageId: m.messageId ?? null   // ENVELOPE message-id (null on older cores)
      }));
    },

    /** grouped conversations of the selected dir (JWZ), newest thread first */
    async listThreads() {
      if (!selected) {
        throw new Error('readDir(name) first');
      }
      return run(api => api.listThreads());
    },

    /**
     * Raw RFC822 bytes of one message, fetched on demand (offlineimap input)
     */
    async readMail(uid) {
      if (!selected) {
        throw new Error('readDir(name) first');
      }
      const raw = await run(api => api.readFile(Number(uid)));
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      return {uid: Number(uid), folder: selected, size: bytes.length, raw: bytes};
    },

    /**
     * Batched pulls: several uids of the open dir. When the wasm core
     * provides the batched fetch export, the whole set rides ONE UID FETCH
     * (BODY.PEEK[]) — a single round trip instead of N FIFO-serialized
     * per-message fetches (the wasm MailClient is single-owned, so the old
     * bounded worker pool was overlap in name only). Older cores fall back
     * to `concurrency` lanes each streaming readMail(uid) sequentially.
     * Results come back in input order; every requested uid is validated
     * (finite numbers, deduped). Uids the server no longer holds are
     * absent from the result (a UID FETCH never errors on them), and on
     * the fallback path the FIRST per-message failure throws after all
     * lanes settle — callers wanting partial results retry the survivors
     * via readMail().
     * @param {number[]} uids
     * @param {{concurrency?: number}} [opts]
     * @returns {Promise<Array<{uid:number, folder:string, size:number, raw:Uint8Array}>>}
     */
    async readMails(uids, {concurrency = 8} = {}) {
      if (!selected) {
        throw new Error('readDir(name) first');
      }
      // validate every requested uid up front: finite numbers only,
      // deduped (a repeated uid must not be fetched or reported twice)
      const list = [...new Set([...(Array.isArray(uids) ? uids : [])]
        .map(Number).filter(Number.isFinite))];
      if (!list.length) {
        return [];
      }
      // one batched UID FETCH when the core provides it (it rides the
      // normal call ceiling and the rebuild-once retry of run()); null =
      // core predates the export — detected before any network round trip
      const batched = await run(async api => (
        typeof api.readFiles === 'function' ? api.readFiles(list) : null
      ));
      if (batched) {
        const byUid = new Map(batched.map(r => [Number(r.uid), r.raw]));
        return list.map(uid => {
          const raw = byUid.get(uid);
          return raw ? {uid, folder: selected, size: raw.length, raw} : null;
        }).filter(Boolean);
      }
      // fallback: the bounded worker pool (older cores)
      const lanes = Math.max(1, Math.min(Math.floor(concurrency) || 1, list.length));
      const byUid = new Map();
      let firstErr = null;
      let cursor = 0;
      const worker = async () => {
        while (cursor < list.length) {
          const uid = list[cursor++];
          try {
            byUid.set(uid, await this.readMail(uid));
          }
          catch (e) {
            firstErr ??= e;
          }
        }
      };
      await Promise.all(Array.from({length: lanes}, worker));
      // all-or-nothing on the fallback path: partial success used to be
      // returned silently — the caller could not tell a missing uid from
      // a fetched one. sync.mjs retries the survivors per-message on a
      // rejection; matching this method's own documented contract.
      if (firstErr) {
        throw firstErr;
      }
      return list.map(uid => byUid.get(uid));
    },

    /** APPEND of raw RFC822 bytes into one mailbox (local .eml uplink) */
    async uploadMail(mailbox, raw, flags = []) {
      if (!mailbox || typeof mailbox !== 'string') {
        throw new Error('uploadMail: mailbox name required');
      }
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      return run.mutation(async api => {
        if (typeof api.appendMail !== 'function') {
          throw new Error('uploadMail: core MailApi build has no appendMail; wire the append_message passthrough into core/rust-imap-client/api.mjs');
        }
        const opts = {content: bytes};
        const fl = [...(flags ?? [])];
        if (fl.length) {
          opts.flags = fl;
        }
        await api.appendMail(mailbox, opts);
      });
    },

    /** UID STORE add/remove flags on the selected dir */
    async markMail(uids, addFlags = [], removeFlags = []) {
      const list = Array.isArray(uids) ? uids : [uids];
      await run.mutation(api => api.setFlags(list, addFlags, removeFlags));
    },

    /** mark one message as seen (read) */
    async seeMail(uid) {
      await this.markMail(uid, ['\\Seen']);
    },

    /** marks \\Deleted and purges from the server (deleteMessages runs expunge when available) */
    async deleteMail(uids) {
      const list = Array.isArray(uids) ? uids : [uids];
      await run.mutation(api => api.deleteMessages(list));
    },

    /** MOVE of uids into another mailbox (trash/archive) */
    async moveMail(uids, mailbox) {
      const list = Array.isArray(uids) ? uids : [uids];
      await run.mutation(api => api.moveTo(list, mailbox));
    },

    /** CREATE of one mailbox on the server (locally-born dirs) */
    async createDir(name) {
      if (!name || typeof name !== 'string') {
        throw new Error('createDir: folder name required');
      }
      await run.mutation(async api => {
        if (typeof api.createDir !== 'function') {
          throw new Error('createDir: core MailApi build has no createDir; wire a create passthrough next to the other mutation wrappers in core/rust-imap-client/api.mjs');
        }
        await api.createDir(name);
      });
    },

    /** DELETE of one mailbox from the server (empty-dir mirror deletions) */
    async deleteDir(name) {
      if (!name || typeof name !== 'string') {
        throw new Error('deleteDir: folder name required');
      }
      await run.mutation(async api => {
        if (typeof api.deleteDir !== 'function') {
          throw new Error('deleteDir: core MailApi build has no deleteDir; wire a delete passthrough next to the other mutation wrappers in core/rust-imap-client/api.mjs');
        }
        await api.deleteDir(name);
      });
    },

    /** IMAP search rendered as conversations (ThreadSummary[] with dir tags) */
    async search(query, {dir, allFolders} = {}) {
      return run(api => api.search({dir, query, allFolders}));
    },

    /** unread/total sweep across folders; after it the open dir is restored */
    async folderCounts(onProgress) {
      const keep = selected;
      const out = await run(api => api.listDirCounts(onProgress));
      if (keep) {
        await needOpenDir(keep);
      }
      return out;
    },

    /** LOGOUT on the server, then drops the stack (the ws->tls endpoint is
     *  refcounted by the worker, not owned here). This client is spent. */
    async close() {
      say('close: logging out and dropping the stack');
      shuttingDown = true;
      try {
        if (pipe) {
          await bringDown(pipe);
        }
      }
      finally {
        shuttingDown = false;
        pipe = null;
      }
    },

    /** the currently SELECTed dir or null */
    currentDir() {
      return selected;
    }
  };
}

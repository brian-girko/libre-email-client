#!/usr/bin/env node
// Regression tests for the sync facade's retry contract (client.mjs):
//
// Reads rebuild-and-retry once — a restarted server or a dropped bridge
// must degrade into a slow page load, not an error. Mutations are the
// opposite: a dispatched command whose outcome is unknown (the transport
// died after the server applied the APPEND, or the call ceiling fired
// while it was still in flight) is NEVER replayed — replaying is what
// duplicated uploaded mail (the fault-injection report observed two
// identical APPENDs for one uploadMail). Only provable pre-dispatch
// failures (the queue-time rejections core api.mjs tags with
// `preDispatch`, and the stack boot itself) get the rebuild-once retry.
//
// Run: node data/sync/offscreen/client.test.mjs

import {register} from 'node:module';
register('./root-loader.mjs', import.meta.url);

import assert from 'node:assert/strict';

const {createClient, replayDecision} = await import('./client.mjs');

const settings = {
  host: 'imap.example.com', port: 993, secure: true,
  user: 'u', pass: 'p', bridgeUrl: 'ws://mock-bridge'
};

// the wasm fetch buildStack performs before the (mocked) factory call
globalThis.chrome = {runtime: {getURL: p => p}};
globalThis.fetch = async () => ({ok: true, arrayBuffer: async () => new Uint8Array(8)});

const plainErr = () => new Error('io: connection reset mid-command');
const preErr = () => Object.assign(new Error('io: transport closed'), {preDispatch: true});

/**
 * A controllable MailApi: each method pops a queued script entry first —
 * an Error throws it (post-dispatch ambiguity), a preDispatch-tagged
 * Error throws the tagged one (queue-time rejection), a function's result
 * is returned (a never-resolving promise simulates a wedged call) — then
 * resolves normally. `calls` counts every invocation so the tests can pin
 * exactly how often a command was SENT.
 */
function mockApi(script = {}) {
  const calls = {};
  const queues = new Map(Object.entries(script));
  const step = name => {
    calls[name] = (calls[name] ?? 0) + 1;
    const q = queues.get(name);
    if (q && q.length) {
      const v = q.shift();
      if (typeof v === 'function') {
        return v();
      }
      throw v;
    }
  };
  const api = {
    calls,
    async connect() {
      step('connect');
    },
    async close() {
      step('close');
    },
    async openDir() {
      return step('openDir') ?? {exists: 1, uidvalidity: 11, uidnext: 100};
    },
    async readFile() {
      return step('readFile') ?? new Uint8Array([1, 2, 3]);
    },
    async appendMail() {
      return step('appendMail');
    },
    async setFlags() {
      return step('setFlags');
    },
    async deleteMessages() {
      return step('deleteMessages');
    },
    async moveTo() {
      return step('moveTo');
    },
    async listDirs() {
      return step('listDirs') ?? [];
    }
  };
  const factory = async () => api;
  factory.api = api;
  return factory;
}

// ---- replayDecision: the pure decision table --------------------------------
{
  assert.equal(replayDecision(false, plainErr()), 'replay',
    'reads replay on any failure');
  assert.equal(replayDecision(false, preErr()), 'replay',
    'reads replay on pre-dispatch failures too');
  assert.equal(replayDecision(true, preErr()), 'replay',
    'mutations replay a provable pre-dispatch rejection');
  assert.equal(replayDecision(true, plainErr()), 'ambiguous',
    'mutations never replay a post-dispatch failure');
  assert.equal(replayDecision(true, null), 'ambiguous',
    'mutations never replay an unclassifiable failure');
  assert.equal(replayDecision(true, undefined), 'ambiguous',
    'mutations never replay a missing error');
}

// ---- reads: rebuild-and-retry once on any failure ---------------------------
{
  const factory = mockApi({readFile: [plainErr()]});
  const client = createClient(settings, {createMailApi: factory});
  await client.readDir('INBOX');
  const mail = await client.readMail(42);
  assert.equal(mail.uid, 42, 'the read resolved after the retry');
  assert.equal(factory.api.calls.readFile, 2,
    'the read was sent exactly twice (one retry)');
  assert.equal(factory.api.calls.connect, 2,
    'the stack was rebuilt exactly once');
  assert.ok(factory.api.calls.close >= 1,
    'the failed stack was torn down before the rebuild');
}

// ---- P0: an ambiguous APPEND failure is never replayed ----------------------
{
  const factory = mockApi({appendMail: [plainErr()]});
  const client = createClient(settings, {createMailApi: factory});
  await assert.rejects(
    () => client.uploadMail('Drafts', new Uint8Array([9])),
    e => e.ambiguous === true && /outcome unknown/i.test(e.message),
    'the ambiguous failure is surfaced as outcome-unknown');
  assert.equal(factory.api.calls.appendMail, 1,
    'the APPEND was sent exactly ONCE — no blind replay');
  assert.equal(factory.api.calls.connect, 1,
    'no second stack was even booted for the aborted replay');
  assert.ok(factory.api.calls.close >= 1,
    'the failed stack was still torn down');
}

// ---- P0: a ceiling timeout on a mutation is ambiguous, never replayed ------
{
  process.env.SYNC_CMD_TIMEOUT_MS = '80';
  try {
    // never resolves — the call ceiling must convert the wedge into an
    // ambiguous failure (the server may still apply the command later)
    const factory = mockApi({appendMail: [() => new Promise(() => {})]});
    const client = createClient(settings, {createMailApi: factory});
    await assert.rejects(
      () => client.uploadMail('Drafts', new Uint8Array([9])),
      e => e.ambiguous === true && /timed out/i.test(e.message),
      'the ceiling hit surfaces as outcome-unknown');
    assert.equal(factory.api.calls.appendMail, 1,
      'the wedged APPEND was not re-sent');
  }
  finally {
    delete process.env.SYNC_CMD_TIMEOUT_MS;
  }
}

// ---- mutations: a queue-time (pre-dispatch) rejection IS retried once ------
{
  const factory = mockApi({appendMail: [preErr()]});
  const client = createClient(settings, {createMailApi: factory});
  await client.uploadMail('Drafts', new Uint8Array([9]));
  assert.equal(factory.api.calls.appendMail, 2,
    'the command was never dispatched — the retry is safe and taken');
  assert.equal(factory.api.calls.connect, 2, 'the stack was rebuilt once');
}

// ---- mutations: the retry of a pre-dispatch failure is itself guarded ------
{
  const factory = mockApi({appendMail: [preErr(), plainErr()]});
  const client = createClient(settings, {createMailApi: factory});
  await assert.rejects(
    () => client.uploadMail('Drafts', new Uint8Array([9])),
    e => e.ambiguous === true,
    'the FIRST failure provably never dispatched (retry taken); the retry ' +
    'attempt itself was dispatched, so its failure is ambiguous — never a ' +
    'third attempt');
  assert.equal(factory.api.calls.appendMail, 2,
    'replay-once only: no third attempt');
}

// ---- the same contract for the other mutating facades ----------------------
for (const [label, drive, send] of [
  ['moveMail', c => c.moveMail(5, 'Trash'), 'moveTo'],
  ['deleteMail', c => c.deleteMail(5), 'deleteMessages'],
  ['markMail', c => c.markMail(5, ['\\Seen'], []), 'setFlags']
]) {
  {
    const factory = mockApi({[send]: [plainErr()]});
    const client = createClient(settings, {createMailApi: factory});
    await client.readDir('INBOX');
    await assert.rejects(drive(client),
      e => e.ambiguous === true, `${label}: ambiguous, never replayed`);
    assert.equal(factory.api.calls[send], 1,
      `${label}: the mutation was sent exactly once`);
  }
  {
    const factory = mockApi({[send]: [preErr()]});
    const client = createClient(settings, {createMailApi: factory});
    await client.readDir('INBOX');
    await drive(client);
    assert.equal(factory.api.calls[send], 2,
      `${label}: the queue-time rejection was retried once`);
  }
}

// ---- boot failures retry for mutations too (nothing was dispatched) --------
{
  const factory = mockApi({connect: [plainErr()]});
  const client = createClient(settings, {createMailApi: factory});
  await client.uploadMail('Drafts', new Uint8Array([9]));
  assert.equal(factory.api.calls.connect, 2,
    'the boot failure was retried once, then the upload went out');
  assert.equal(factory.api.calls.appendMail, 1,
    'the APPEND itself was sent once, on the healthy stack');
}

// ---- reads keep the plain-error rethrow on the second failure --------------
{
  const factory = mockApi({readFile: [plainErr(), plainErr()]});
  const client = createClient(settings, {createMailApi: factory});
  await client.readDir('INBOX');
  await assert.rejects(() => client.readMail(42),
    e => !e.ambiguous && /connection reset/.test(e.message),
    'reads rethrow plainly after the retry is spent');
  assert.equal(factory.api.calls.readFile, 2, 'replay-once only');
}

// ---- rebuilds preserve the selected folder (openDir is re-sent) ------------
{
  const factory = mockApi({readFile: [plainErr()]});
  const client = createClient(settings, {createMailApi: factory});
  await client.readDir('INBOX');
  const openDirsAfterSelect = factory.api.calls.openDir;
  const mail = await client.readMail(42);
  assert.equal(mail.uid, 42, 'the read resolved after the retry');
  assert.equal(factory.api.calls.openDir, openDirsAfterSelect + 1,
    'the rebuilt stack re-SELECTed the remembered folder before the retry');
  assert.equal(client.currentDir(), 'INBOX',
    'the facade still reports the selected folder after the rebuild');
  assert.equal(factory.api.calls.readFile, 2, 'the retry happened');
}

// ---- readMails: the batched core export rides ONE UID FETCH ----------------
{
  const factory = mockApi({});
  factory.api.readFiles = async uids => uids.map(uid => ({
    uid, raw: new Uint8Array([uid])
  }));
  const client = createClient(settings, {createMailApi: factory});
  await client.readDir('INBOX');
  const mails = await client.readMails([7, '42', 7, 'x', NaN, 3]);
  assert.deepEqual(mails.map(m => m.uid), [7, 42, 3],
    'results come back in input order, validated (finite, deduped)');
  assert.equal(factory.api.calls.readFile ?? 0, 0,
    'no per-message fetch ran when the batched export exists');
}

// ---- readMails: older cores fall back to lanes -----------------------------
{
  const factory = mockApi({});
  const client = createClient(settings, {createMailApi: factory});
  await client.readDir('INBOX');
  const mails = await client.readMails([1, 2, 3]);
  assert.deepEqual(mails.map(m => m.uid), [1, 2, 3],
    'the lane fallback returns every requested uid in input order');
}

// ---- readMails: readFiles answering null (old core) falls back, no rebuild -
{
  // The core contract: readFiles() always exists but resolves null on a
  // build without the fetch_messages export. The old code threw there,
  // which run() answered with a full teardown + rebuild + re-SELECT before
  // rethrowing — the per-message fallback never ran.
  const factory = mockApi({});
  factory.api.readFiles = async () => null;
  const client = createClient(settings, {createMailApi: factory});
  await client.readDir('INBOX');
  const mails = await client.readMails([1, 2, 3]);
  assert.deepEqual(mails.map(m => m.uid), [1, 2, 3],
    'a null readFiles (unsupported core) falls back to the lanes');
  assert.equal(factory.api.calls.connect ?? 0, 1,
    'the fallback must not burn a stack rebuild (the old throw did)');
}

// ---- readMails: a partial failure is never silently returned ---------------
{
  // per-uid determinism: a shared script queue would be racy across lanes
  let attempts = 0;
  const factory = async () => ({
    async connect() {},
    async close() {},
    async openDir() {
      return {exists: 1, uidvalidity: 11, uidnext: 100};
    },
    async readFile(uid) {
      if (Number(uid) === 1 && attempts++ < 2) {
        throw plainErr();   // readMail's rebuild-once retry is spent
      }
      return new Uint8Array([Number(uid)]);
    }
  });
  const client = createClient(settings, {createMailApi: factory});
  await client.readDir('INBOX');
  await assert.rejects(() => client.readMails([1, 2, 3]),
    e => /connection reset/.test(e.message),
    'the first per-message failure throws after the lanes settle');
}

// ---- concurrent callers share one boot (no parallel dials) -----------------
{
  const factory = mockApi({});
  const client = createClient(settings, {createMailApi: factory});
  const [a, b] = await Promise.all([
    client.readDir('INBOX'), client.readDir('INBOX')
  ]);
  assert.equal(factory.api.calls.connect, 1,
    'both callers joined the same boot promise');
  assert.equal(a.folder, 'INBOX');
  assert.equal(b.folder, 'INBOX');
}

// ---- an abandoned (ceiling-timed-out) boot is torn down --------------------
{
  process.env.SYNC_CMD_TIMEOUT_MS = '80';
  try {
    // the dial itself never resolves — every boot wedges and the ceiling fires
    let dials = 0;
    let closes = 0;
    const factory = async () => ({
      async connect() {
        dials++;
        return new Promise(() => {});
      },
      async close() {
        closes++;
      },
      async openDir() {
        return {exists: 1, uidvalidity: 11, uidnext: 100};
      },
      async readFile() {
        return new Uint8Array([1]);
      }
    });
    const client = createClient(settings, {createMailApi: factory});
    await assert.rejects(() => client.connect(),
      e => /timed out/i.test(e.message),
      'the boot ceiling surfaces as a plain failure');
    assert.equal(dials, 2,
      'the boot was retried exactly once');
    assert.ok(closes >= 2,
      'every abandoned stack was closed, not leaked');
  }
  finally {
    delete process.env.SYNC_CMD_TIMEOUT_MS;
  }
}

console.log('client.test.mjs: all retry-contract assertions passed');

#!/usr/bin/env node
// test-force-close.mjs — forceClose() on a wedged transport (P1 leak fix).
//
// A wasm command whose transport never answers suspends its future forever
// and jams the api.mjs FIFO: the FIFO-routed close() then hangs behind it
// (LOGOUT can never dispatch, ws.close() is never reached) and the
// WebSocket + logged-in session would leak until an external reaper acts.
// forceClose() bypasses the FIFO — it closes the WebSocket on the spot.
//
// The wedge: imap-test-server.mjs's wedgeConnections(true) makes the server
// swallow every incoming line, so in-flight and queued commands hang the
// same way a dead bridge stream does.
//
//   node tests/test-force-close.mjs

import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {startImapTestServer} from '../server/imap-test-server.mjs';
import {createMailApi} from '../extension/v2/core/rust-imap-client/api.mjs';
import {register} from 'node:module';

// the sync facade imports by extension-absolute path ('/core/…') — the same
// hook the other offscreen tests register
register(new URL('../extension/v2/data/sync/offscreen/root-loader.mjs', import.meta.url));

const require = createRequire(import.meta.url);
const {startWsBridge} = require('../server/ws-to-tls.js');

const imap = await startImapTestServer({
  port: 0,
  noDelivery: true,
  stateFile: null,
  quiet: true,
});
const bridge = await startWsBridge({wsPort: 0});
console.log(`imap on 127.0.0.1:${imap.port}, bridge on ${bridge.url}`);

const wasmBytes = new Uint8Array(
  await readFile(new URL('../extension/v2/core/rust-imap-client/mail_core_bg.wasm', import.meta.url))
);

let n = 0;
const ok = (msg) => console.log(`  ✓ ${msg} (${++n})`);

/** resolves {rejected, error} when p settles, or {timeout: true} after ms */
function settleWithin(p, ms) {
  return Promise.race([
    p.then(
      (v) => ({rejected: false, value: v}),
      (e) => ({rejected: true, error: e})
    ),
    new Promise((r) => setTimeout(() => r({timeout: true}), ms)),
  ]);
}

/** waits until fn() is truthy, bounded by ms */
async function until(fn, ms, what) {
  const t0 = Date.now();
  for (;;) {
    if (fn()) {
      return Date.now() - t0;
    }
    if (Date.now() - t0 > ms) {
      throw new Error(`${what} never happened within ${ms}ms`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

try {
  // ---- core level: forceClose drops the socket behind a jammed FIFO -------
  const api = await createMailApi({
    bridgeUrl: bridge.url,
    host: '127.0.0.1',
    port: imap.port,
    secure: false,
    user: 'testuser',
    pass: 'testpass',
    wasmBytes,
  });
  await api.connect();
  await api.openDir('INBOX');
  assert.equal(imap.openSockets(), 1, 'exactly one dialed IMAP connection');
  ok('connect + openDir, one live server socket');

  // wedge: the server stops answering — the FETCH below hangs forever and
  // jams the wasm FIFO the way a dead bridge stream would
  imap.wedgeConnections(true);
  const wedged = api.readFile(101);
  wedged.catch(() => {});      // settled (and asserted) via settleWithin below
  // give the FIFO head a real tick to actually DISPATCH the wasm FETCH:
  // calls made back-to-back (same tick) would all queue, and forceClose()
  // would race the head — the FETCH would never reach the wire and the
  // wedge would never exist
  await new Promise((r) => setTimeout(r, 100));
  const queuedA = api.listDirs();
  const queuedB = api.openDir('INBOX');

  const t0 = Date.now();
  await api.forceClose();
  const forceMs = Date.now() - t0;
  assert.ok(forceMs < 2000,
    `forceClose() resolves immediately, not FIFO-routed (${forceMs}ms)`);
  ok(`forceClose() bypasses the jammed FIFO (${forceMs}ms)`);

  // the wedged FETCH holds the head, so the queued commands stay blocked
  // even after forceClose() — proof they really queued behind a live jam
  // (and not behind an api that merely refused them at queue time).
  // Synchronous pending check (race-free): microtasks cannot preempt the
  // sync code below, and the head cannot advance while the FETCH pends.
  let settledEarly = false;
  queuedA.then(() => { settledEarly = true; }, () => { settledEarly = true; });
  assert.ok(!settledEarly,
    'queued listDirs() stays blocked behind the jammed FIFO after forceClose()');
  ok('queued commands stay blocked while the wedged FETCH holds the head');

  // settle handlers for ALL three promises NOW, before anything can
  // reject: the queued rejections land in the very tick the socket-close
  // EOF unjams the FIFO (before the socket-count poll below can notice)
  const wP = settleWithin(wedged, 10000);
  const aP = settleWithin(queuedA, 10000);
  const bP = settleWithin(queuedB, 10000);

  // the socket close propagates (ws close frame → bridge → upstream TCP)
  const socketMs = await until(() => imap.openSockets() === 0, 10000,
    'the wedged server socket dying');
  ok(`the wedged server socket actually closed (${socketMs}ms)`);

  // the wedged wasm command settles on the transport-closed EOF, which
  // unjams the FIFO: the queued commands then reject at the head
  const w = await wP;
  const a = await aP;
  const b = await bP;
  assert.ok(w.rejected && !w.timeout,
    `the wedged FETCH settles on the EOF (${w.error?.message})`);
  // a REAL dispatch rode the transport: its rejection is the transport
  // EOF, not the api refusing a queued call ('not connected')
  assert.ok(!/not connected/.test(String(w.error?.message)),
    `the wedged FETCH actually reached the wire (${w.error?.message})`);
  assert.ok(a.rejected && !a.timeout, `queued listDirs() rejects (${a.error?.message})`);
  assert.ok(b.rejected && !b.timeout, `queued openDir() rejects (${b.error?.message})`);
  ok('wedged FETCH settled; queued commands rejected once the EOF unjammed the FIFO');

  // forceClose is terminal: graceful close afterwards is a no-op, and new
  // calls refuse instead of resurrecting a half-closed stack
  await api.close();          // must not hang
  await assert.rejects(api.listDirs(), /not connected|transport closed/,
    'post-forceClose calls refuse');
  ok('forceClose is terminal: close() is a no-op, calls refuse');

  // ---- facade level: the close-cap escalation actually fires --------------
  // a small ceiling keeps the whole wedge dance inside ~5s: the call
  // ceiling fires at 1s, the close cap (min(10s, 1s)) at 1s more, then
  // discard() escalates to forceClose() and the rebuild-retry boot wedges
  // the same way before its own ceiling aborts the call
  globalThis.process.env.SYNC_CMD_TIMEOUT_MS = '1000';
  globalThis.chrome = {runtime: {getURL: (p) => p}};
  globalThis.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => wasmBytes.buffer.slice(0, wasmBytes.byteLength)
  });
  const {createClient} = await import('../extension/v2/data/sync/offscreen/client.mjs');
  const mail = createClient({
    host: '127.0.0.1', port: imap.port, secure: false,
    user: 'testuser', pass: 'testpass', bridgeUrl: bridge.url,
  });
  // the core phase left the server wedged — the facade boot needs answers
  imap.wedgeConnections(false);
  await mail.connect();
  await mail.readDir('INBOX');

  imap.wedgeConnections(true);
  await assert.rejects(mail.readMail(101), /timed out after/,
    'the wedged call hits the ceiling');
  // the ceiling abort brings the stack down: graceful close wedges behind
  // the jammed FIFO, the 1s close cap fires, discard() escalates to
  // forceClose() — the socket MUST be gone by the time the call settles
  const deadMs = await until(() => imap.openSockets() === 0, 15000,
    'the forceClose escalation closing the wedged socket');
  ok(`close-cap escalation force-closed the stack socket (${deadMs}ms)`);

  // and the facade's close() must not hang on the wrecked stack either
  await mail.close();
  ok('facade close() settles on the wrecked stack');

  assert.equal(imap.openSockets(), 0, 'no socket survived the whole dance');
  ok('no leaked server sockets');
}
finally {
  imap.wedgeConnections(false);
  await imap.close();
  await bridge.close();
}

console.log(`test-force-close.mjs: all ${n} checks pass`);

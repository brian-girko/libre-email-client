#!/usr/bin/env node
// test-batch-fetch.mjs — end-to-end test for the batched raw fetch: the wasm
// core's fetch_messages export (one UID FETCH for a whole uid set) and the
// sync facade's readMails riding it (plus its uid validation and the
// rebuild-driven re-SELECT).
//
//   node tests/test-batch-fetch.mjs

import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
import {register} from 'node:module';
import {startImapTestServer} from '../server/imap-test-server.mjs';
import {createMailApi} from '../extension/v2/core/rust-imap-client/api.mjs';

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

const api = await createMailApi({
  bridgeUrl: bridge.url,
  host: '127.0.0.1',
  port: imap.port,
  secure: false,
  user: 'testuser',
  pass: 'testpass',
  wasmBytes,
});

let n = 0;
const ok = (msg) => console.log(`  ✓ ${msg} (${++n})`);

let mail = null;
try {
  await api.connect();
  await api.openDir('INBOX');

  // ---- one batched FETCH serves a disjoint uid set -------------------------
  const rows = await api.readFiles([107, 103, 101]);
  assert.deepEqual(rows.map(r => r.uid).sort((a, b) => a - b), [101, 103, 107],
    'the uid set fetches exactly the asked uids');
  for (const row of rows) {
    assert.ok(row.raw instanceof Uint8Array, `uid ${row.uid} carries raw bytes`);
    assert.ok(row.raw.length > 0, `uid ${row.uid} carries a non-empty message`);
    // byte-equality with the per-message path: same wire fetch, same bytes
    const single = await api.readFile(row.uid);
    assert.deepEqual([...row.raw], [...single],
      `uid ${row.uid} batched bytes == readFile bytes`);
  }
  ok('readFiles fetches a disjoint set in one call, byte-identical to readFile');

  // ---- duplicates collapse; vanished uids are absent; empty set is empty --
  const dupes = await api.readFiles([102, 102, 102]);
  assert.deepEqual(dupes.map(r => r.uid), [102], 'duplicate uids collapse to one row');
  const partial = await api.readFiles([104, 99999]);
  assert.deepEqual(partial.map(r => r.uid), [104],
    'a uid the server does not hold is absent, not an error');
  assert.deepEqual(await api.readFiles([]), [], 'an empty uid set returns nothing');
  ok('readFiles dedupe / vanished-uid / empty-set guards');

  // ---- the facade: readMails rides the batched export ----------------------
  globalThis.chrome = {runtime: {getURL: p => p}};
  globalThis.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => wasmBytes.buffer.slice(0, wasmBytes.byteLength)
  });
  const {createClient} = await import('../extension/v2/data/sync/offscreen/client.mjs');
  mail = createClient({
    host: '127.0.0.1', port: imap.port, secure: false,
    user: 'testuser', pass: 'testpass', bridgeUrl: bridge.url,
  });
  await mail.connect();
  await mail.readDir('INBOX');

  // input order, validated (duplicate + non-finite uids dropped)
  const mails = await mail.readMails([106, '103', 106, 'not-a-uid', 101]);
  assert.deepEqual(mails.map(m => m.uid), [106, 103, 101],
    'readMails returns every requested uid in input order');
  for (const m of mails) {
    assert.equal(m.folder, 'INBOX', 'each row names its folder');
    assert.equal(m.size, m.raw.length, 'size matches the raw bytes');
  }
  // byte-equality with the single-message path, through the facade too
  const single = await mail.readMail(106);
  assert.deepEqual([...mails[0].raw], [...single.raw],
    'readMails bytes == readMail bytes');
  ok('facade readMails rides the batched export, validated and ordered');

  await mail.close();
}
finally {
  await api.close().catch(() => {});
  // the facade holds a live ws to the bridge: on a failed assertion the
  // try-block close never ran, and an open socket would hang the process
  // after the failure instead of letting it exit with the error
  if (mail) {
    await mail.close().catch(() => {});
  }
  await bridge.close();
  imap.close();
}

console.log(`test-batch-fetch.mjs: all ${n} checks pass`);

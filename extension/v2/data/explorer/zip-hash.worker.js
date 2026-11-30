// zip-hash.worker.js — the ZIP entry hasher/compressor, off the UI thread.
//
// Every ZIP entry needs its IEEE CRC-32 and (when it shrinks) its raw-
// deflate stream. Both are pure CPU over the file's bytes; on a large
// Maildir the table-walk + compression stall the page between every read.
// This worker owns both: the main thread posts a copy of the bytes and
// gets back {id, crc, method, payload} — payload carries the DEFLATED
// bytes (method 8) and is null when the entry stays STORED (method 0;
// the main thread keeps its own bytes for the archive in that case).
//
// Spawned by data/explorer/zip.mjs (extension pages spawn it through
// chrome.runtime.getURL — same-origin, inside the manifest's
// worker-src 'self'); zip.mjs falls back to the identical inline math
// whenever a Worker cannot be created or the script fails to load.

'use strict';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    CRC_TABLE[n] = c >>> 0;
  }
}

/** IEEE CRC-32 (polynomial 0xEDB88320, reflected) */
function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

self.onmessage = async e => {
  const {id, bytes, compress} = e.data ?? {};
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []);
  const out = {id, crc: crc32(input), method: 0, payload: null};
  if (compress && input.length && typeof CompressionStream === 'function') {
    try {
      const stream = new Blob([input]).stream()
        .pipeThrough(new CompressionStream('deflate-raw'));
      const deflated = new Uint8Array(await new Response(stream).arrayBuffer());
      // kept only when it actually shrinks — same rule as the inline path
      if (deflated.length < input.length) {
        out.method = 8;
        out.payload = deflated;
      }
    }
    catch {
      /* unavailable in this worker: the entry stays STORED */
    }
  }
  self.postMessage(out, out.payload ? [out.payload.buffer] : []);
};

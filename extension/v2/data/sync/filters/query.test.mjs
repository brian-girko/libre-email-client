#!/usr/bin/env node
// query.test.mjs — regression tests for the filter query language's
// header: term (data/sync/filters/query.mjs). Run:
//   node data/sync/filters/query.test.mjs
//
// Pinned behavior:
// 1. header:NAME: value — the NAME matches the header name exactly
//    (case-insensitive), the VALUE the usual case-insensitive contains;
//    any occurrence of a repeated header counts;
// 2. names are NOT contains-matched: header:from: never matches
//    X-Original-From;
// 3. a bare word searches only subject/from/to/body — headers are only
//    reachable through header: terms;
// 4. quoted name and quoted value spellings parse; a message without a
//    headers field (legacy caller shape) never matches a header term;
// 5. malformed header terms (no separating ':', no value, no name) fall
//    through to bare words instead of crashing;
// 6. combinators: not/and/or around header terms; per-line OR reporting.

import assert from 'node:assert/strict';
import {filterMatches} from './query.mjs';

const H = (key, value) => ({key, value});

const MSG = {
  subject: 'Hello there',
  from: 'News <news@example.com>',
  to: 'me@example.org',
  bodyText: 'Buy things',
  headers: [
    H('x-spam-flag', 'YES'),
    H('received', 'from a.example by b.example'),
    H('received', 'from c.example by d.example')
  ]
};

// 1. the NAME matches exactly (case-insensitive), the VALUE contains
{
  assert.equal(filterMatches('header:X-Spam-Flag: yes', MSG).matched, true);
  assert.equal(filterMatches('header:x-spam-flag: YES', MSG).matched, true);
  assert.equal(filterMatches('header:X-Spam-Flag: ye', MSG).matched, true,
    'the value is a contains-match');
  assert.equal(filterMatches('header:X-Spam-Flag: no', MSG).matched, false);
  assert.equal(filterMatches('header:X-Not-There: yes', MSG).matched, false);
}

// 2. exact names: header:from: is the From header, never X-Original-From
{
  const spoofed = {...MSG, headers: [H('X-Original-From', 'news@example.com')]};
  assert.equal(filterMatches('header:from: news@example.com', spoofed).matched, false,
    'header names are not contains-matched');
  assert.equal(filterMatches('header:X-Original-From: news@example.com', spoofed).matched, true);
}

// 3. repeated headers: any occurrence counts
{
  assert.equal(filterMatches('header:Received: a.example', MSG).matched, true);
  assert.equal(filterMatches('header:Received: d.example', MSG).matched, true,
    'the second occurrence is seen too');
  assert.equal(filterMatches('header:Received: z.example', MSG).matched, false);
}

// 4. bare words never see headers
{
  assert.equal(filterMatches('b.example', MSG).matched, false,
    'a Received value is not a bare-word haystack');
  assert.equal(filterMatches('YES', MSG).matched, false,
    'a header value is not a bare-word haystack');
  assert.equal(filterMatches('news@example.com', MSG).matched, true,
    'from is still searched');
}

// 5. quoted spellings parse; a legacy msg shape without headers never matches
{
  assert.equal(filterMatches('header:"X-Spam-Flag": YES', MSG).matched, true);
  assert.equal(filterMatches('header:X-Spam-Flag:"YES"', MSG).matched, true);
  assert.equal(filterMatches('header:Received: "by b.example"', MSG).matched, true);
  assert.equal(filterMatches('header:X-Spam-Flag: yes',
    {subject: 'x', from: 'y', to: 'z', bodyText: 'w'}).matched, false,
    'no headers field on the message: the term can never match');
}

// 6. malformed header terms fall through to bare words (no crash)
{
  assert.equal(filterMatches('header:X-Spam-Flag', MSG).matched, false,
    'no second colon: bare words, nothing sensible matches');
  assert.equal(filterMatches('header:X-Spam-Flag:', MSG).matched, false,
    'no value after the colon: bare words');
  assert.equal(filterMatches('header:: yes', MSG).matched, false,
    'no name: bare words');
}

// 7. combinators around header terms
{
  assert.equal(filterMatches('not header:X-Spam-Flag: yes', MSG).matched, false);
  const clean = {...MSG, headers: [H('x-spam-flag', 'NO')]};
  assert.equal(filterMatches('not header:X-Spam-Flag: yes', clean).matched, true);
  assert.equal(filterMatches('header:X-Spam-Flag: yes and from:example.com', MSG).matched, true);
  assert.equal(filterMatches('header:X-Spam-Flag: yes and from:other.com', MSG).matched, false);
  assert.equal(filterMatches('header:X-Not-There: x or header:X-Spam-Flag: yes', MSG).matched, true);
}

// 8. per-line OR: only the matching lines are reported as hits
{
  const detail = filterMatches('header:X-Not-There: x\nheader:X-Spam-Flag: yes', MSG);
  assert.equal(detail.matched, true);
  assert.deepEqual(detail.lines.map(l => l.hit), [false, true]);
  assert.deepEqual(detail.lines.filter(l => l.hit).map(l => l.n), [2]);
}

console.log('query.test.mjs: all header-term tests passed');

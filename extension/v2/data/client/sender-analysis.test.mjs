#!/usr/bin/env node
// Regression tests for sender-analysis.mjs — offline real-sender forensics
// (envelope vs From, Reply-To, SPF/DKIM/DMARC verdicts, Received origin).
// No chrome/DOM: a postal-mime-shaped object in, a report out.
// Run: node data/client/sender-analysis.test.mjs

import assert from 'node:assert/strict';
import {analyzeSender, decodeEnvelope, decodeSRS, domainOf, parseAuthResults, parseReceivedHop} from './sender-analysis.mjs';

const H = (key, value) => ({key, originalKey: key, value});
const iso = ms => new Date(ms).toISOString();
const now = Date.now();

// ---- domainOf -------------------------------------------------------------
{
  assert.equal(domainOf('Name <user@Sub.Example.COM>'), 'sub.example.com');
  assert.equal(domainOf('bare@example.com'), 'example.com');
  assert.equal(domainOf('<x@a.b>'), 'a.b');
  assert.equal(domainOf('junk'), null);
  assert.equal(domainOf(null), null);
  assert.equal(domainOf('<20261208.1200@example.com>'), 'example.com', 'Message-ID domains parse too');
}

// ---- parseAuthResults -----------------------------------------------------
{
  const rows = parseAuthResults(
    'mx.example.com; spf=pass smtp.mailfrom=example.com; dkim=pass header.d="example.com"; dmarc=fail header.from=yourbank.com');
  assert.deepEqual(rows.map(r => r.protocol), ['spf', 'dkim', 'dmarc']);
  assert.equal(rows[0].verdict, 'pass');
  assert.equal(rows[0].detail, 'example.com');
  assert.equal(rows[1].verdict, 'pass');
  assert.equal(rows[1].detail, 'example.com', 'quotes are stripped');
  assert.equal(rows[2].verdict, 'fail');
  assert.deepEqual(parseAuthResults('mx.example.com; none of your business'), []);
  assert.deepEqual(parseAuthResults(null), []);
}

// ---- parseReceivedHop -----------------------------------------------------
{
  const hop = parseReceivedHop(
    'from mail.example.com (mail.example.com [203.0.113.9]) by mx.gmail.com with ESMTPS id xyz; Tue, 08 Dec 2026 11:58:00 +0000');
  assert.equal(hop.host, 'mail.example.com');
  assert.equal(hop.ip, '203.0.113.9');
  assert.equal(hop.when, 'Tue, 08 Dec 2026 11:58:00 +0000');
  assert.equal(parseReceivedHop('from unknown (HELO mailer.attacker.example) (185.203.116.42) by mx.gmail.com with SMTP').ip,
    '185.203.116.42', 'bare IPv4 is found anywhere on the line');
  assert.equal(parseReceivedHop('by mx.example.com (Postfix)'), null, 'no from clause → no hop');
  assert.equal(parseReceivedHop(null), null);
}

// ---- decodeSRS -------------------------------------------------------------
{
  assert.deepEqual(decodeSRS('SRS0=Dg5D=2j=hgfryn.top=handra@mysite.org'),
    {original: 'handra@hgfryn.top', via: 'mysite.org'}, 'the guarded SRS0 form');
  assert.deepEqual(decodeSRS('SRS0==AA=hgfryn.top=handra@mysite.org'),
    {original: 'handra@hgfryn.top', via: 'mysite.org'}, 'hash-less variant');
  assert.deepEqual(decodeSRS('SRS0=AB12@mta.example.net:hgfryn.top:handra'),
    {original: 'handra@hgfryn.top', via: 'mta.example.net'}, 'legacy colon form');
  assert.deepEqual(decodeSRS('SRS0=H=T=dev.example.org=li=brary@fwd.example.net'),
    {original: 'li=brary@dev.example.org', via: 'fwd.example.net'}, 'local parts may carry =');
  assert.equal(decodeSRS('dev@mysite.org'), null, 'plain addresses stay untouched');
  assert.equal(decodeSRS('SRS1=Dg5D=2j=hgfryn.top==abc=2j=hgfryn.top=handra@mysite.org'), null, 'SRS1 chains are not decoded');
  assert.equal(decodeSRS(null), null);
}

// ---- decodeEnvelope --------------------------------------------------------
{
  assert.deepEqual(decodeEnvelope('SRS0=Dg5D=2j=hgfryn.top=handra@mysite.org'),
    {scheme: 'srs', original: 'handra@hgfryn.top', via: 'mysite.org'}, 'SRS keeps its sender-recovery reading');
  assert.deepEqual(decodeEnvelope('myname+caf_=myname=zohomail.com@gmail.com'),
    {scheme: 'caf', forwardedFor: 'myname@zohomail.com', via: 'gmail.com'},
    'the GitHub-via-Gmail forward: relay + rule target, NOT a sender');
  assert.deepEqual(decodeEnvelope('user+caf_=a=b@fwd.example.net'),
    {scheme: 'caf', forwardedFor: 'a@b', via: 'fwd.example.net'});
  assert.equal(decodeEnvelope('user+tag@gmail.com'), null, 'plain plus-aliases are not forwarders');
  assert.equal(decodeEnvelope('dev@mysite.org'), null);
  assert.equal(decodeEnvelope(null), null);
}

// ---- clean message: everything aligned -------------------------------------
{
  const report = analyzeSender({
    from: {name: 'Example Team', address: 'team@example.com'},
    returnPath: 'team@example.com',
    replyTo: [],
    messageId: '<20261208@example.com>',
    date: iso(now - 2 * 3600e3),
    headers: [
      H('received', `from local.example.net (localhost [127.0.0.1]) by user.example.net with ESMTPS id abc; ${iso(now - 3600e3)}`),
      H('received', `from mail.example.com (mail.example.com [203.0.113.9]) by mx.gmail.com with ESMTPS id xyz; ${iso(now - 3 * 3600e3)}`),
      H('authentication-results', 'mx.gmail.com; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com')
    ]
  });
  assert.equal(report.level, 'info', 'no red flags: ' + JSON.stringify(report.checks));
  assert.equal(report.summary, 'No red flags found — sender evidence below');
  assert.equal(report.origin.host, 'mail.example.com', 'origin is the LAST (oldest) hop');
  assert.equal(report.origin.ip, '203.0.113.9');
  const levels = Object.fromEntries(report.checks.map(c => [c.label, c.level]));
  assert.equal(levels.From, 'info');
  assert.equal(levels['Return-Path'], 'ok');
  assert.equal(levels['Reply-To'], 'ok');
  assert.equal(levels.SPF, 'ok');
  assert.equal(levels.DKIM, 'ok');
  assert.equal(levels.DMARC, 'ok');
  assert.equal(levels['Message-ID'], 'ok');
  assert.equal(levels.Date, 'ok');
  assert.equal(report.received.length, 2, 'verbatim chain newest first');
}

// ---- phishing: failed auth + rogue Reply-To + future date ------------------
{
  const report = analyzeSender({
    from: {address: 'security@yourbank.com'},
    returnPath: 'bounce@mailer.attacker.example',
    replyTo: [{address: 'helpdesk@attacker-support.example'}],
    messageId: '<20261208@mailer.attacker.example>',
    date: iso(now + 3 * 3600e3),
    headers: [
      H('received', `from unknown (HELO mailer.attacker.example) (185.203.116.42) by mx.gmail.com with SMTP; ${iso(now - 3600e3)}`),
      H('authentication-results', 'mx.gmail.com; spf=fail (sender IP is 185.203.116.42) smtp.mailfrom=attacker.example; dmarc=fail (p=none disallow) header.from=yourbank.com')
    ]
  });
  assert.equal(report.level, 'fail');
  assert.match(report.summary, /spoofed or spam/);
  const rogue = report.checks.find(c => c.label === 'Reply-To');
  assert.equal(rogue.level, 'fail', 'Reply-To from another domain is the classic tell');
  assert.match(rogue.note, /phishing/);
  assert.ok(report.checks.some(c => c.label === 'SPF' && c.level === 'fail'), 'SPF fail grades as fail');
  assert.ok(report.checks.some(c => c.label === 'DMARC' && c.level === 'fail'), 'DMARC fail grades as fail');
  assert.ok(report.checks.some(c => c.label === 'Date' && c.level === 'warn'), 'future-dated message flags');
  assert.ok(report.checks.some(c => c.label === 'Return-Path' && c.level === 'info'), 'envelope mismatch is informational on its own');
  assert.equal(report.origin.ip, '185.203.116.42');
}

// ---- forwarded/softfail: inconclusive auth, missing Message-ID --------------
{
  const report = analyzeSender({
    from: {address: 'updates@newsletter.source.example'},
    returnPath: 'newsletter.source.example@forward.example.net',
    replyTo: [{address: 'updates@newsletter.source.example'}],
    messageId: null,
    date: iso(now - 3600e3),
    headers: [
      H('received-spf', 'softfail (domain owner discourages use of this host) ip=203.0.113.9;'),
      H('received', `from fw.example.net (fw.example.net [198.51.100.7]) by inbox.example.net; ${iso(now - 1800e3)}`)
    ]
  });
  assert.equal(report.level, 'warn');
  assert.ok(report.checks.some(c => c.label === 'SPF' && c.level === 'warn' && /Received-SPF/.test(c.value) === false),
    'Received-SPF is the fallback verdict source');
  assert.ok(report.checks.some(c => c.label === 'Message-ID' && c.level === 'warn'), 'missing Message-ID warns');
  assert.ok(report.checks.some(c => c.label === 'Reply-To' && c.level === 'ok'), 'Reply-To on the From domain is fine');
}

// ---- bulk sender: DKIM signed by the ESP, not the From domain --------------
{
  const report = analyzeSender({
    from: {address: 'promo@shop.example'},
    returnPath: 'bounce@esp.bulkmailer.example',
    replyTo: [],
    messageId: '<promo.123@esp.bulkmailer.example>',
    date: iso(now - 3600e3),
    headers: [
      H('authentication-results', 'mx.example.net; dkim=pass header.d=esp.bulkmailer.example; spf=pass smtp.mailfrom=esp.bulkmailer.example; dmarc=pass header.from=shop.example')
    ]
  });
  assert.equal(report.level, 'info', 'DMARC pass is the arbiter — no red flags');
  const dkim = report.checks.find(c => c.label === 'DKIM');
  assert.equal(dkim.level, 'info');
  assert.match(dkim.note, /no DKIM signature aligns/);
  assert.equal(dkim.value, 'pass — esp.bulkmailer.example', 'the detail-bearing verdict is shown');
}

// ---- no authentication results at all ---------------------------------------
{
  const report = analyzeSender({
    from: {address: 'friend@personal.example'},
    returnPath: 'friend@personal.example',
    replyTo: [],
    messageId: '<abc@personal.example>',
    date: iso(now - 3600e3),
    headers: [H('received', `from mail.personal.example (mail.personal.example [203.0.113.77]) by mx.example.net; ${iso(now)}`)]
  });
  assert.equal(report.level, 'info');
  const spf = report.checks.find(c => c.label === 'SPF');
  assert.equal(spf.value, '(no results)');
  assert.match(spf.note, /no authentication results/);
}

// ---- X-Spam-Flag is honored when present ------------------------------------
{
  const report = analyzeSender({
    from: {address: 'a@b.example'},
    returnPath: 'a@b.example',
    replyTo: [],
    messageId: '<x@b.example>',
    date: iso(now - 3600e3),
    headers: [
      H('x-spam-flag', 'YES'),
      H('authentication-results', 'mx.example.net; spf=pass')
    ]
  });
  assert.equal(report.level, 'fail', 'the receiving filter said yes — that trumps everything');
  assert.ok(report.checks.some(c => c.label === 'Spam flag' && c.level === 'fail'));
}

// ---- date predating the origin hop ------------------------------------------
{
  const report = analyzeSender({
    from: {address: 'a@b.example'},
    returnPath: 'a@b.example',
    replyTo: [],
    messageId: '<x@b.example>',
    date: iso(now - 10 * 3600e3),
    headers: [H('received', `from mail.b.example (mail.b.example [203.0.113.9]) by mx.example.net; ${iso(now - 2 * 3600e3)}`)]
  });
  assert.ok(report.checks.some(c => c.label === 'Date' && c.level === 'warn' && /predates/.test(c.note)),
    'a message older than its first hop is a replay/forgery tell');
}

// ---- cloudflare-style forwarded spam: the real-world "unclear" case --------
// (DMARC fail lives ONLY in ARC-Authentication-Results; the envelope is an
// SRS rewrite whose host COINCIDES with the From domain)
{
  const report = analyzeSender({
    from: {name: 'mysite.org', address: 'dev@mysite.org'},
    returnPath: 'SRS0=Dg5D=2j=hgfryn.top=handra@mysite.org',
    replyTo: [],
    messageId: '<BAE4B985F8@hgfryn.top>',
    date: iso(now - 3600e3),
    headers: [
      H('received', `from localhost (localhost [127.0.0.1]) by hgfryn.top (Postfix) with ESMTP id BAE4B985F8 for <dev@mysite.org>; ${iso(now - 3600e3)}`),
      H('received', `from hgfryn.top ([127.0.0.1]) by localhost (hgfryn.top [127.0.0.1]) (amavis, port 10032) with ESMTP id 0FprRIqjGj8G for <dev@mysite.org>; ${iso(now - 2 * 3600e3)}`),
      H('received', `from [45.62.170.84] (unknown [45.62.170.84]) by hgfryn.top (Postfix) with ESMTPSA id 700BB82258 for <dev@mysite.org>; ${iso(now - 5 * 3600e3)}`),
      H('arc-authentication-results', 'i=1; mx.cloudflare.net; dmarc=fail (policy not aligned) header.from=mysite.org policy.dmarc=none; spf=pass (mx.cloudflare.net: domain of postmaster@hgfryn.top designates 2.59.216.125 as permitted sender) smtp.helo=hgfryn.top; spf=pass (mx.cloudflare.net: domain of handra@hgfryn.top designates 2.59.216.125 as permitted sender) smtp.mailfrom=handra@hgfryn.top; arc=none smtp.remote-ip=2.59.216.125'),
      H('received-spf', 'pass (mx.cloudflare.net: domain of handra@hgfryn.top designates 2.59.216.125 as permitted sender) receiver=mx.cloudflare.net; client-ip=2.59.216.125; envelope-from="handra@hgfryn.top"; helo=hgfryn.top;')
    ]
  });
  assert.equal(report.level, 'fail', 'the ARC-only DMARC fail must surface');
  assert.equal(report.envelope.original, 'handra@hgfryn.top', 'SRS decoded to the real sender');
  assert.equal(report.envelope.via, 'mysite.org');
  assert.equal(report.envelope.effectiveDomain, 'hgfryn.top', 'the true origin domain, not the SRS host');
  const rp = report.checks.find(c => c.label === 'Return-Path');
  assert.equal(rp.value, 'handra@hgfryn.top (SRS via mysite.org)');
  assert.equal(rp.level, 'info');
  const dmarc = report.checks.find(c => c.label === 'DMARC (ARC)');
  assert.equal(dmarc.level, 'fail');
  assert.equal(dmarc.value, 'fail — mysite.org');
  const spf = report.checks.find(c => c.label === 'SPF (ARC)');
  assert.equal(spf.level, 'ok');
  assert.equal(spf.value, 'pass — handra@hgfryn.top', 'the mailfrom verdict wins over the helo one');
  const arcRow = report.checks.find(c => c.label === 'ARC');
  assert.equal(arcRow.value, 'none');
  assert.equal(report.origin.ip, '45.62.170.84', 'origin behind the amavis 127.0.0.1 loop');
  assert.equal(report.origin.host, '[45.62.170.84]');
}

// ---- plain A-R wins; ARC only fills the gaps (no duplicate rows) ------------
{
  const report = analyzeSender({
    from: {address: 'a@list.example'},
    returnPath: 'a@list.example',
    replyTo: [],
    messageId: '<x@list.example>',
    date: iso(now - 3600e3),
    headers: [
      H('authentication-results', 'mx.example.net; spf=pass smtp.mailfrom=list.example'),
      H('arc-authentication-results', 'i=1; mx2.example.net; spf=pass smtp.mailfrom=list.example; dmarc=pass header.from=list.example')
    ]
  });
  assert.equal(report.checks.filter(c => /^SPF/.test(c.label)).length, 1, 'no duplicated SPF row');
  assert.ok(report.checks.some(c => c.label === 'SPF' && c.level === 'ok'), 'the plain verdict keeps its bare label');
  assert.ok(report.checks.some(c => c.label === 'DMARC (ARC)' && c.level === 'ok'), 'the missing protocol is ARC-sourced');
}

// ---- github notification through the user's own Gmail forward --------------
{
  const report = analyzeSender({
    from: {name: 'Bodyabb', address: 'notifications@github.com'},
    returnPath: 'myname+caf_=myname=zohomail.com@gmail.com',
    replyTo: [],
    messageId: '<Bodyabb/pulls/42@github.com>',
    date: iso(now - 2 * 3600e3),
    headers: [
      H('received', `from mail-oi1-f181.google.com (mail-oi1-f181.google.com [209.85.218.181]) by mx.zoho.com with SMTPS id xyz; ${iso(now - 3600e3)}`),
      H('received', `from o10.pl.email.github.com (mail-sor10.mailgun.info [167.89.89.10]) by mx.google.com with ESMTPS id abc; ${iso(now - 3 * 3600e3)}`)
    ]
  });
  assert.equal(report.level, 'info', 'forwarded but clean — no fabricated verdicts');
  assert.equal(report.envelope.scheme, 'caf');
  assert.equal(report.envelope.display, 'relayed via gmail.com');
  assert.equal(report.envelope.effectiveDomain, 'gmail.com');
  const rp = report.checks.find(c => c.label === 'Return-Path');
  assert.equal(rp.value, 'relayed via gmail.com');
  assert.equal(rp.level, 'info', 'relay mismatch stays informational');
  assert.equal(report.origin.ip, '167.89.89.10', 'the true origin is github, upstream of the relay');
}

// ---- degenerate inputs never throw ------------------------------------------
{
  const empty = analyzeSender({});
  assert.equal(empty.level, 'warn', 'empty object: missing From (info) + missing Message-ID (warn)');
  assert.equal(empty.received.length, 0);
  assert.equal(analyzeSender(null).level, 'warn');
  assert.equal(analyzeSender(undefined).checks.length, empty.checks.length);
}

console.log('sender-analysis.test.mjs — all assertions passed');

/**
 * sender-analysis.mjs — offline "real sender" forensics for one message.
 *
 * The From: header is free-form display data; provenance lives elsewhere:
 * Return-Path (the envelope MAIL FROM the sender's server actually used),
 * the Received chain (back to the originating hop), Authentication-Results
 * (the receiving MTA's SPF/DKIM/DMARC verdicts), Reply-To and Message-ID.
 * analyzeSender() reads those fields from an ALREADY-PARSED postal-mime
 * result and grades them — purely locally, nothing goes near the network.
 *
 * Plain string logic only, so it stays unit-testable without a DOM.
 */

const OK = 'ok';
const INFO = 'info';
const WARN = 'warn';
const FAIL = 'fail';

const AUTH_LABEL = {spf: 'SPF', dkim: 'DKIM', dmarc: 'DMARC', arc: 'ARC'};
const AUTH_UNDECIDED = new Set(['softfail', 'neutral', 'temperror', 'permerror']);

/** A-R prop values are bare domains ("example.com") or addresses; both → domain. */
const authDomain = v => {
  const s = String(v ?? '').replace(/^@/, '').trim();
  return s ? (s.includes('@') ? domainOf(s) : s.toLowerCase()) : null;
};

/** Address → lowercased domain part; display names and angle brackets stripped. */
export function domainOf(address) {
  const m = String(address ?? '').match(/@([^@<>]+?)(?:>|\s|$)/);
  return m ? m[1].trim().toLowerCase() : null;
}

/**
 * Decode an SRS0 address ("Sender Rewriting Scheme"): the forwarding host
 * encodes the ORIGINAL envelope sender into a bounce-safe local part.
 *   SRS0=hash=tag=orig-domain=orig-local@rewrite-host
 * → {original: 'orig-local@orig-domain', via: 'rewrite-host'}
 * The hash-less variant (SRS0==tag=domain=local@host) and the legacy colon
 * form (SRS0=hash@rewrite-host:orig-domain:orig-local) decode too; anything
 * else (SRS1 chains, ordinary addresses, garbage) returns null.
 */
export function decodeSRS(address) {
  const m = /^srs0=(.+)$/i.exec(String(address ?? '').trim());
  if (!m) {
    return null;
  }
  const body = m[1];
  const domainish = s => /^[a-z0-9][a-z0-9.-]*$/i.test(String(s || ''));
  // guarded '=' form: [hash=]tag=orig-domain=orig-local@rewrite-host —
  // hash and tag are simple tokens, but the local part may itself carry '='
  const at = body.lastIndexOf('@');
  if (at > 0) {
    const rest = body.slice(0, at);
    const via = body.slice(at + 1).toLowerCase();
    if (domainish(via)) {
      const tokens = rest.split('=');
      if (tokens.length >= 4 && domainish(tokens[2])) {
        return {original: tokens.slice(3).join('=') + '@' + tokens[2].toLowerCase(), via};
      }
      if (tokens.length >= 3 && domainish(tokens[1])) {
        return {original: tokens.slice(2).join('=') + '@' + tokens[1].toLowerCase(), via};
      }
    }
  }
  // legacy colon form: hash@rewrite-host:orig-domain:orig-local
  const colon = /^([^:@]+)@([^:]+):([^:]+):(.+)$/.exec(body);
  if (colon && domainish(colon[2])) {
    return {original: colon[4] + '@' + colon[3].toLowerCase(), via: colon[2].toLowerCase()};
  }
  return null;
}

/**
 * Recognize a rewritten envelope address. SRS0 is decoded by decodeSRS —
 * it recovers the ORIGINAL sender. The Google forwarding alias
 * (local+caf_=rule-local=rule-domain@relay) carries the FORWARDING RULE's
 * target instead, so it is recognized only to keep forwarded mail from
 * reading like a spoof — the original envelope is unrecoverable there.
 * Returns {scheme: 'srs'|'caf', original?, forwardedFor?, via} or null.
 */
export function decodeEnvelope(address) {
  const srs = decodeSRS(address);
  if (srs) {
    return {scheme: 'srs', original: srs.original, via: srs.via};
  }
  const m = /^(.+\+caf_=)([^=]+)=([a-z0-9][a-z0-9.-]*)@([^@]+)$/i.exec(String(address ?? '').trim());
  if (m) {
    return {scheme: 'caf', forwardedFor: m[2] + '@' + m[3].toLowerCase(), via: m[4].toLowerCase()};
  }
  return null;
}

/**
 * One Authentication-Results value (RFC 8601 "method = result [props]")
 * → verdict rows [{protocol, verdict, detail}]. Only the props the report
 * shows are kept: smtp.mailfrom for SPF, header.d for DKIM, header.from
 * for DMARC — plus the bare arc method. One value may carry SEVERAL
 * verdicts of the same protocol (helo vs mailfrom, multiple signatures):
 * the entry WITH its detail prop wins, since that one names the
 * responsible domain.
 */
export function parseAuthResults(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ');
  const unquote = s => String(s || '').replace(/^"|"$/g, '').trim();
  const grab = (protocol, prop) => {
    const wanted = prop && new RegExp('(?:^|[;\\s])' + protocol + '\\s*=\\s*([\\w-]+)[^;]*?' + prop + '\\s*=\\s*([^\\s;]+)', 'i');
    const m = (wanted && wanted.exec(text))
      || new RegExp('(?:^|[;\\s])' + protocol + '\\s*=\\s*([\\w-]+)', 'i').exec(text);
    return m && {protocol, verdict: m[1].toLowerCase(), detail: unquote(m[2])};
  };
  return [
    grab('spf', 'mailfrom'),
    grab('dkim', 'header\\.d'),
    grab('dmarc', 'header\\.from'),
    grab('arc', null)
  ].filter(Boolean);
}

/**
 * One Received: value → the hop that handed the message to this server:
 *   {host, ip, when} — when is the date tail after the ';'.
 * Returns null when the line carries no recognizable "from" clause (the
 * local-delivery hop sometimes doesn't).
 */
export function parseReceivedHop(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const from = /^from\s+(\S+)\s*(?:\(([^)]*)\))?/i.exec(text);
  if (!from) {
    return null;
  }
  // IPs are bracketed or bare IPv4 somewhere on the line; IPv6 literals
  // are always bracketed (bare colons would read like "by host:port" junk)
  const ip = (/\[([0-9a-f.:]+)\]/i.exec(text) || /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(text))?.[1] || null;
  return {
    host: from[1].replace(/;$/, ''),
    ip,
    when: (text.match(/;\s*(.*)$/) || [])[1] || null
  };
}

/**
 * Build the sender report for one postal-mime parse result:
 *   {level, summary, checks, received}
 * checks is the ordered display list: [{label, value, note, level}] with
 * level one of 'ok' | 'info' | 'warn' | 'fail'; `level`/`summary` grade the
 * whole message (worst check wins). received is the verbatim Received chain,
 * newest first.
 */
export function analyzeSender(email) {
  const headers = Array.isArray(email?.headers) ? email.headers : [];
  const values = name => headers
    .filter(h => String(h?.key ?? '').toLowerCase() === name)
    .map(h => String(h?.value ?? '').replace(/\s+/g, ' ').trim());
  const first = name => values(name)[0] ?? null;

  const from = email?.from?.address
    ? {address: email.from.address, domain: domainOf(email.from.address)} : null;
  let envelope = null;
  if (email?.returnPath) {
    const dec = decodeEnvelope(email.returnPath);
    const domain = domainOf(email.returnPath);
    const scheme = dec?.scheme ?? null;
    const original = dec?.original ?? null;
    const via = dec?.via ?? null;
    envelope = {
      address: email.returnPath,
      domain,
      scheme,
      original,
      forwardedFor: dec?.forwardedFor ?? null,
      via: dec?.via ?? null,
      // one human-readable reading, shared by the header whisper and the panel
      display: scheme === 'srs' ? original + ' (SRS via ' + via + ')'
        : scheme === 'caf' ? 'relayed via ' + via
        : email.returnPath,
      // the domain the mail REALLY came from: what SRS encoded, the relay
      // behind a Google forwarder, else itself
      effectiveDomain: scheme === 'srs' ? domainOf(original)
        : scheme === 'caf' ? via : domain
    };
  }
  const sender = email?.sender?.address
    ? {address: email.sender.address, domain: domainOf(email.sender.address)} : null;
  const replyTo = (Array.isArray(email?.replyTo) ? email.replyTo : [])
    .filter(r => r?.address)
    .map(r => ({address: r.address, domain: domainOf(r.address)}));
  const messageId = email?.messageId ? String(email.messageId).trim() : null;
  const fromDomain = from?.domain || null;

  // every Authentication-Results header; plain verdicts win over the ARC
  // report, which only fills protocols the plain one left out (Gmail and
  // friends double-report — the rows would otherwise duplicate)
  const plain = values('authentication-results').flatMap(parseAuthResults);
  const arcRows = values('arc-authentication-results').flatMap(parseAuthResults);
  const covered = new Set(plain.map(r => r.protocol));
  const auth = [...plain, ...arcRows.filter(r => !covered.has(r.protocol)).map(r => ({...r, viaArc: true}))];
  if (!auth.some(a => a.protocol === 'spf')) {
    const m = /(?:^|\s)(pass|fail|softfail|neutral|none|temperror|permerror)\b/i.exec(first('received-spf') ?? '');
    if (m) {
      auth.push({protocol: 'spf', verdict: m[1].toLowerCase(), detail: ''});
    }
  }

  // document order is newest → oldest, so the origin is the LAST hop
  const received = values('received');
  const origin = received.map(parseReceivedHop).filter(Boolean).pop() ?? null;

  const checks = [];
  const check = (label, value, level, note) => checks.push({label, value, note: note || '', level});

  // the claim being verified — always informational
  check('From', from ? from.address : '(none)', INFO, from ? null : 'header missing');

  if (!envelope) {
    check('Return-Path', '(none)', INFO, 'envelope sender not recorded');
  }
  else {
    const effective = envelope.effectiveDomain;
    if (fromDomain && effective && effective !== fromDomain) {
      check('Return-Path', envelope.display, INFO, 'differs from From — normal for mailing lists and forwarders');
    }
    else {
      check('Return-Path', envelope.display, OK);
    }
  }

  if (!replyTo.length) {
    check('Reply-To', '(none)', OK);
  }
  else {
    const rogue = replyTo.find(r => r.domain && fromDomain && r.domain !== fromDomain);
    check('Reply-To', replyTo.map(r => r.address).join(', '), rogue ? FAIL : OK,
      rogue ? 'answers would go to a different domain than From — a common phishing tell' : null);
  }

  if (sender) {
    check('Sender', sender.address, INFO, 'actual sending mailbox per the Sender: header');
  }

  if (!auth.length) {
    check('SPF', '(no results)', INFO, 'the receiving server recorded no authentication results');
  }
  // one row per protocol: when sources disagree (plain vs ARC, several
  // signatures) the WORST verdict shows, preferring the entry that carries
  // its detail prop — that one names the responsible domain
  const WORST = {pass: 0, none: 1, softfail: 2, neutral: 2, temperror: 2, permerror: 2, fail: 3};
  const groups = new Map();
  for (const row of auth) {
    if (!groups.has(row.protocol)) {
      groups.set(row.protocol, []);
    }
    groups.get(row.protocol).push(row);
  }
  if (!auth.length) {
    check('SPF', '(no results)', INFO, 'the receiving server recorded no authentication results');
  }
  for (const [protocol, list] of groups) {
    const name = AUTH_LABEL[protocol] || protocol.toUpperCase();
    const label = protocol !== 'arc' && list[0].viaArc ? name + ' (ARC)' : name;
    const worst = list.reduce((a, b) => (WORST[b.verdict] ?? 0) > (WORST[a.verdict] ?? 0) ? b : a);
    const shown = list.find(r => r.detail) || worst;
    const v = worst.verdict;
    const detail = shown.detail ? ' — ' + shown.detail : '';
    if (v === 'pass') {
      let level = OK;
      let note = null;
      if (protocol === 'dkim') {
        const signatures = list.filter(r => r.detail).map(r => r.detail);
        // one aligning signature among several is enough (DMARC alignment)
        if (fromDomain && signatures.length && !signatures.some(d => authDomain(d) === fromDomain)) {
          level = INFO;
          note = 'no DKIM signature aligns with the From domain — commonly a bulk sender';
        }
      }
      check(label, 'pass' + detail, level, note);
    }
    else if (v === 'none') {
      check(label, 'none', INFO, protocol === 'arc' ? 'no ARC chain to evaluate' : 'no signature/policy to evaluate');
    }
    else if (AUTH_UNDECIDED.has(v)) {
      check(label, v, WARN, 'inconclusive — not proof of forgery');
    }
    else {
      check(label, v + detail, FAIL, 'the sending infrastructure is not authorized');
    }
  }

  const midDomain = messageId ? domainOf(messageId) : null;
  if (!messageId) {
    check('Message-ID', '(none)', WARN, 'genuine mail always carries one');
  }
  else if (midDomain && fromDomain && midDomain !== fromDomain) {
    check('Message-ID', messageId, INFO, 'domain differs from From — weak indicator');
  }
  else {
    check('Message-ID', messageId, OK);
  }

  // X-Spam-Flag/X-Spam-Status from the receiving filter, when present
  if (values('x-spam-flag').some(v => /^yes/i.test(v)) || values('x-spam-status').some(v => /^yes/i.test(v))) {
    check('Spam flag', 'yes', FAIL, 'the receiving server marked this message as spam');
  }

  const date = email?.date ? new Date(email.date) : null;
  const dateValid = date && !isNaN(date.getTime());
  const originDate = origin?.when ? new Date(origin.when) : null;
  const originValid = originDate && !isNaN(originDate.getTime());
  if (!dateValid) {
    check('Date', first('date') || '(none)', INFO, dateValid === false && email?.date ? 'unparseable' : null);
  }
  else if (date.getTime() > Date.now() + 10 * 60 * 1000) {
    check('Date', date.toISOString(), WARN, 'dated in the future');
  }
  else if (originValid && date.getTime() < originDate.getTime() - 60 * 60 * 1000) {
    check('Date', date.toISOString(), WARN, 'predates the first Received hop');
  }
  else {
    check('Date', date.toISOString(), OK);
  }

  const level = checks.some(c => c.level === FAIL) ? FAIL
    : checks.some(c => c.level === WARN) ? WARN : INFO;
  const summary = level === FAIL
    ? 'Likely spoofed or spam-sourced — see the failing checks'
    : level === WARN
      ? 'Suspicious indicators found — see the flagged checks'
      : 'No red flags found — sender evidence below';

  return {level, summary, checks, received, from, envelope, replyTo, sender, messageId, origin, auth};
}

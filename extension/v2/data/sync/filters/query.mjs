// query.mjs — the options-page filter query language, parser + matcher.
//
// The grammar (documented in data/options/index.html, filter editor hint):
//   terms      subject: from: sender: to: body:
//              header:NAME: value — NAME is the header name, matched
//              exactly (case-insensitive; any occurrence of a repeated
//              header counts), value the usual case-insensitive contains
//              a bare word matches anywhere (subject, from, to and body)
//              values are case-insensitive "contains"; a quoted phrase
//              ("two words") is one term
//   combinators and (implied between adjacent terms), or, not, parentheses
//   lines      one line per rule — a message matches when ANY line matches
//
// This module is deliberately dependency-free and UI-free: it is one of two
// pieces of data/sync/filters/ (see index.mjs for the store proxy), importable
// from anywhere without dragging the sync engine along.
//
// Precedence (loosest to tightest): or < and < not < atoms. "and" binds
// tighter than "or", so  a or b c  reads  a or (b and c) — same shape the
// mail client's old mirror search used.

'use strict';

// token kinds: WORD (bare, after a field prefix or a header term),
// LPAREN, RPAREN, AND, OR, NOT, EOF
const FIELD_RE = /^(subject|from|sender|to|body):(.*)$/i;

// the one two-part field: header:NAME: value — parsed by its own branch
// in tokenize below, because the generic field branch reads everything
// after "field:" as ONE value and a header term has two parts
const HEADER_RE = /^header:(.*)$/i;

const FIELDS = new Set(['subject', 'from', 'sender', 'to', 'body', 'header']);

/**
 * Tokenizes one rule line.
 * @param {string} line
 * @returns {Array<{kind: string, field: string|null, value: string,
 *                  raw: string}>}
 */
function tokenize(line) {
  const tokens = [];
  const n = line.length;
  let i = 0;
  /** line[i] === '"' → one quoted phrase (unterminated tolerantly ends the line) */
  function readQuoted() {
    const end = line.indexOf('"', i + 1);
    const value = end < 0 ? line.slice(i + 1) : line.slice(i + 1, end);
    const raw = line.slice(i, end < 0 ? n : end + 1);
    i = end < 0 ? n : end + 1;
    return {value, raw};
  }
  /** bare word up to whitespace or a paren */
  function readWord() {
    const start = i;
    while (i < n && !/[\s()]/.test(line[i])) {
      i++;
    }
    return {value: line.slice(start, i), raw: line.slice(start, i)};
  }
  while (i < n) {
    const ch = line[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({kind: 'LPAREN', field: null, value: '', raw: '('});
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({kind: 'RPAREN', field: null, value: '', raw: ')'});
      i++;
      continue;
    }
    if (ch === '"') {
      const {value, raw} = readQuoted();
      tokens.push({kind: 'WORD', field: null, value, raw});
      continue;
    }
    // header:NAME: value — the two-part field. The NAME is a word up to
    // the next ':' (or a quoted phrase: header:"X-Spam-Flag": yes), the
    // VALUE a word or quoted phrase; spaces around each ':' are tolerated.
    // Anything malformed ("header:" alone, no second ':', no value after
    // it) falls through and reads as bare words, like the other fields do.
    const hm = HEADER_RE.exec(line.slice(i));
    if (hm) {
      let k = i + 'header:'.length;   // past "header:"
      while (k < n && /\s/.test(line[k])) {
        k++;
      }
      let name = '';
      let nameEnd = k;
      if (k < n && line[k] === '"') {
        const end = line.indexOf('"', k + 1);
        name = line.slice(k + 1, end < 0 ? n : end);
        nameEnd = end < 0 ? n : end + 1;
      }
      else {
        const start = k;
        while (k < n && !/[\s():]/.test(line[k])) {
          k++;
        }
        name = line.slice(start, k);
        nameEnd = k;
      }
      // the separating ':' — spaces allowed around it — then the VALUE
      let j = nameEnd;
      while (j < n && /\s/.test(line[j])) {
        j++;
      }
      if (j < n && line[j] === ':') {
        j++;
        while (j < n && /\s/.test(line[j])) {
          j++;
        }
        let value = '';
        let end = j;
        if (j < n && line[j] === '"') {
          const q = line.indexOf('"', j + 1);
          value = line.slice(j + 1, q < 0 ? n : q);
          end = q < 0 ? n : q + 1;
        }
        else if (j < n && !/[\s()]/.test(line[j])) {
          const start = j;
          while (j < n && !/[\s()]/.test(line[j])) {
            j++;
          }
          value = line.slice(start, j);
          end = j;
        }
        if (name && value) {
          tokens.push({kind: 'WORD', field: 'header', name: name.toLowerCase(), value, raw: line.slice(i, end)});
          i = end;
          continue;
        }
        // no value after "header:NAME:": fall through to bare words
      }
      // no separating ':': fall through to bare words
    }
    // field prefix — "from:x@y", `from: "DDD"` (the options examples spell
    // a space after the colon) and from:"DDD" all read as one term
    const m = FIELD_RE.exec(line.slice(i));
    if (m) {
      let k = i + m[1].length + 1;   // past "field:"
      while (k < n && /\s/.test(line[k])) {
        k++;
      }
      if (k < n && line[k] === '"') {
        i = k;
        const {value, raw} = readQuoted();
        tokens.push({kind: 'WORD', field: m[1].toLowerCase(), value, raw});
        continue;
      }
      if (k < n && !/[\s()]/.test(line[k])) {
        const start = k;
        while (k < n && !/[\s()]/.test(line[k])) {
          k++;
        }
        const value = line.slice(start, k);
        tokens.push({kind: 'WORD', field: m[1].toLowerCase(), value, raw: value});
        i = k;
        continue;
      }
      // no value after the prefix ("from:" at end of line): fall through
      // and treat the whole "from:" as a bare word
    }
    const {value, raw} = readWord();
    const lower = value.toLowerCase();
    if (lower === 'and') {
      tokens.push({kind: 'AND', field: null, value: '', raw});
    }
    else if (lower === 'or') {
      tokens.push({kind: 'OR', field: null, value: '', raw});
    }
    else if (lower === 'not') {
      tokens.push({kind: 'NOT', field: null, value: '', raw});
    }
    else {
      tokens.push({kind: 'WORD', field: null, value, raw});
    }
  }
  return tokens;
}

/** does the term's needle occur in the haystack (case-insensitive contains) */
function contains(hay, needle) {
  return String(hay ?? '').toLowerCase().includes(String(needle).toLowerCase());
}

/**
 * Evaluates one atom against the parsed message fields.
 * @param {{field: string|null, name?: string, value: string}} token
 * @param {{subject?: string, from?: string, to?: string, bodyText?: string,
 *          headers?: Array<{key: string, value: string}>}} msg
 */
function atomMatches(token, msg) {
  if (token.field === null) {
    // bare word: anywhere — subject, from, to and body (headers are only
    // reachable through header: terms; a bare "not X" must not trip over
    // every header a message carries)
    return [msg.subject, msg.from, msg.to, msg.bodyText].some(v => contains(v, token.value));
  }
  switch (token.field) {
    case 'subject':
      return contains(msg.subject, token.value);
    case 'from':
    case 'sender':
      return contains(msg.from, token.value);
    case 'to':
      return contains(msg.to, token.value);
    case 'body':
      return contains(msg.bodyText, token.value);
    case 'header':
      // token.name is lowercased at tokenize time and parseMessage
      // lowercases the keys: EXACT, case-insensitive name equality —
      // header:from: must never match X-Original-From. Any occurrence of
      // a repeated header counts; the value is the usual contains.
      return (msg.headers ?? []).some(h =>
        String(h?.key ?? '').trim().toLowerCase() === token.name &&
        contains(h.value, token.value));
    default:
      return false;
  }
}

/**
 * Recursive-descent evaluator over the token stream.
 * orExpr  := andExpr ('or' andExpr)*
 * andExpr := notExpr (('and')? notExpr)*     — 'and' implied between
 *                                            — adjacent atoms
 * notExpr := 'not' notExpr | atom
 * atom    := WORD | '(' orExpr ')'
 */
function makeParser(tokens) {
  let pos = 0;
  const peek = () => tokens[pos] ?? {kind: 'EOF'};
  const next = () => tokens[pos++] ?? {kind: 'EOF'};

  function orExpr() {
    let left = andExpr();
    while (peek().kind === 'OR') {
      next();
      const right = andExpr();
      const l = left, r = right;
      left = msg => l(msg) || r(msg);
    }
    return left;
  }

  function andExpr() {
    let left = notExpr();
    for (;;) {
      const t = peek();
      if (t.kind === 'AND') {
        next();
        const right = notExpr();
        const l = left, r = right;
        left = msg => l(msg) && r(msg);
      }
      else if (t.kind === 'WORD' || t.kind === 'LPAREN' || t.kind === 'NOT') {
        // implied and
        const right = notExpr();
        const l = left, r = right;
        left = msg => l(msg) && r(msg);
      }
      else {
        break;
      }
    }
    return left;
  }

  function notExpr() {
    if (peek().kind === 'NOT') {
      next();
      const inner = notExpr();
      return msg => !inner(msg);
    }
    return atom();
  }

  function atom() {
    const t = next();
    if (t.kind === 'LPAREN') {
      const inner = orExpr();
      if (peek().kind === 'RPAREN') {
        next();
      }
      return inner;
    }
    if (t.kind === 'WORD') {
      return msg => atomMatches(t, msg);
    }
    // stray operator / unmatched paren: an atom that never matches keeps
    // the line well-formed (the whole term is simply dead weight)
    return () => false;
  }

  return orExpr;
}

/** an empty parsed line matches nothing (the options page says so too) */
const FALSE = () => false;

// distinct lines come from the (small, stable) options-page config, so a
// plain memo keeps repeat matches allocation-free
const LINE_CACHE = new Map();

/**
 * Parses one rule line into a reusable matcher (memoized).
 * @param {string} line
 * @returns {(msg: {subject?, from?, to?, bodyText?,
 *            headers?: Array<{key: string, value: string}>}) => boolean}
 */
export function compileLine(line) {
  const key = String(line ?? '');
  let fn = LINE_CACHE.get(key);
  if (!fn) {
    const tokens = tokenize(key);
    // makeParser(tokens)() builds the closure tree in one pass (consuming
    // the token stream) and returns the ROOT matcher — a closure binding
    // only the message argument, reusable across messages
    fn = tokens.length ? makeParser(tokens)() : FALSE;
    LINE_CACHE.set(key, fn);
  }
  return fn;
}

/**
 * Splits a filter's query into its per-line rules (lines act as OR).
 * Blank lines and pure-whitespace lines are dropped.
 * @param {string} query
 * @returns {string[]}
 */
export function queryLines(query) {
  return String(query ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
}

/**
 * Matches a message against one filter's full query (any line wins) and
 * reports the per-line verdicts — the debugging output the sync panel
 * prints for every candidate message.
 * @param {string} query
 * @param {{subject?, from?, to?, bodyText?,
 *          headers?: Array<{key: string, value: string}>}} msg parsed
 *          message fields
 * @returns {{matched: boolean, lines: Array<{n: number, rule: string,
 *            hit: boolean}>}}
 */
export function filterMatches(query, msg) {
  const lines = queryLines(query).map((rule, i) => ({n: i + 1, rule, hit: false}));
  let matched = false;
  for (const entry of lines) {
    try {
      entry.hit = compileLine(entry.rule)(msg);
    }
    catch {
      entry.hit = false;   // a broken line can never match
    }
    if (entry.hit) {
      matched = true;
    }
  }
  return {matched, lines};
}

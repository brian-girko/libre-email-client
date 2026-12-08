import postalMime from '/core/parser/postal-mime.mjs';
import {analyzeSender} from '../sender-analysis.mjs';
import './star-toggle.js';

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});

const BLOCK_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:;";

function formatAddress(a) {
  if (!a) {
    return '';
  }
  const name = a.name || '';
  const address = a.address || '';
  if (name && address) {
    return name + ' <' + address + '>';
  }
  return name || address;
}

function formatAddressList(list) {
  if (Array.isArray(list)) {
    return list.map(formatAddress).filter(Boolean).join(', ');
  }
  return formatAddress(list);
}

function injectCsp(html, csp) {
  const meta = '<meta http-equiv="Content-Security-Policy" content="' + csp.replace(/"/g, '&quot;') + '">';
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, m => m + meta);
  }
  return meta + html;
}

// opt in to responsively-sized iframes (frame-sizing: content-height); the
// meta tag must ship with the document — adding it after load has no effect
function injectResponsiveSizing(html) {
  const meta = '<meta name="responsive-embedded-sizing" content="allow-origins=*">';
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, m => m + meta);
  }
  return meta + html;
}

// the sandbox/CSP do not stop the iframe from navigating itself to a remote
// url via meta refresh; once navigated, our CSP is gone and remote content loads
function stripMetaRefresh(html) {
  return html.replace(/<meta[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '');
}

function injectZoom(html, scale) {
  if (!(scale > 0) || scale === 1) {
    return html;
  }
  return '<style>body{zoom:' + scale + ';}</style>' + html;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}

function replaceCids(html, map) {
  let out = html;
  for (const [cid, url] of map) {
    out = out.replace(new RegExp('cid:\\s*' + escapeRegex(cid), 'gi'), url);
  }
  return out;
}

function formatSize(bytes) {
  if (bytes == null) {
    return '';
  }
  if (bytes < 1024) {
    return bytes + ' B';
  }
  if (bytes < 1024 * 1024) {
    return (bytes / 1024).toFixed(1) + ' KB';
  }
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// True when a part carries no visible content: whitespace only, or HTML made
// of empty elements only (e.g. the `<div dir="auto"></div>` that Gmail emits
// for a message composed and sent with no body). Anything else renders.
function isBlankContent(value) {
  if (typeof value !== 'string') {
    return true;
  }
  const stripped = value
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ');
  return !/\S/.test(stripped);
}

class EmailView extends HTMLElement {
  #uid = null;
  #displayMode = 'block';
  #fontScale = 1;
  #color = 0;
  #state = 'loading';
  #error = '';
  #urls = [];
  #observer = null;
  #parseToken = 0;
  #raw = null;
  #status;
  #statusText;
  #chips;
  #body;
  #star;
  #trash;
  #archive;
  #eml;
  #investigate;
  #probe;
  #envelope;
  #report = null;

  constructor() {
    super();
    const root = this.attachShadow({mode: 'open'});
    root.innerHTML = `
      <style>
        :host {
          display: flex;
          flex-direction: column;
          min-width: 0;
          background: var(--pane-bg, #ffffff);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          overflow: hidden;
          color: var(--fg, #1b1d21);
          font: calc(15px * var(--font-scale, 1))/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        }
        :host([hidden]) {
          display: none;
        }
        :host(:focus) {
          outline: 2px solid color-mix(in srgb, var(--accent, AccentColor) 55%, transparent);
          outline-offset: 2px;
        }
        * {
          box-sizing: border-box;
          margin: 0;
          padding: 0;
        }
        [hidden] {
          display: none !important;
        }
        header {
          display: flex;
          align-items: flex-start;
          flex: none;
          gap: calc(8px * var(--font-scale, 1));
          padding: calc(10px * var(--font-scale, 1)) calc(12px * var(--font-scale, 1));
          border-bottom: 1px solid var(--line, #d9dce1);
          background: var(--pane-bg, #ffffff);
        }
        .meta {
          flex: 1;
          min-width: 0;
        }
        .subject {
          font-size: calc(16px * var(--font-scale, 1));
          line-height: 1.35;
          font-weight: 600;
          letter-spacing: -0.01em;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .line {
          display: flex;
          align-items: baseline;
          gap: calc(8px * var(--font-scale, 1));
          color: var(--dim, #8a8f98);
          font-size: calc(13px * var(--font-scale, 1));
          line-height: 1.4;
        }
        .from {
          flex: none;
          min-width: 0;
          max-width: min-content;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .envelope {
          display: block;
          font-size: calc(13px * var(--font-scale, 1));
          line-height: 1.4;
          color: var(--dim, #8a8f98);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          cursor: pointer;
        }
        .envelope:hover {
          text-decoration: underline;
        }
        .envelope.mismatch {
          color: light-dark(#9a6700, #d9a62e);
        }
        .date {
          flex: none;
        }
        .to {
          display: block;
          font-size: calc(13px * var(--font-scale, 1));
          line-height: 1.4;
          color: var(--dim, #8a8f98);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .close {
          flex: none;
          width: calc(24px * var(--font-scale, 1));
          height: calc(24px * var(--font-scale, 1));
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border: 0;
          background: none;
          color: var(--dim, #8a8f98);
          font-size: calc(16px * var(--font-scale, 1));
          border-radius: var(--radius, 10px);
          cursor: pointer;
        }
        .close:hover {
          color: var(--fg, #1b1d21);
          background: var(--bg, #f5f6f8);
        }
        .actions {
          flex: none;
          display: flex;
          align-items: center;
          gap: calc(4px * var(--font-scale, 1));
        }
        .eml,
        .investigate,
        .trash,
        .archive {
          flex: none;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: calc(24px * var(--font-scale, 1));
          height: calc(24px * var(--font-scale, 1));
          padding: 0;
          font: inherit;
          color: var(--fg, #1b1d21);
          background: none;
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          cursor: pointer;
        }
        .eml:hover,
        .investigate:hover,
        .trash:hover,
        .archive:hover {
          border-color: var(--dim, #8a8f98);
        }
        .eml svg,
        .investigate svg,
        .trash svg {
          width: calc(16px * var(--font-scale, 1));
          height: calc(16px * var(--font-scale, 1));
          fill: currentColor;
          stroke: none;
        }
        .archive svg {
          width: calc(16px * var(--font-scale, 1));
          height: calc(16px * var(--font-scale, 1));
          fill: currentColor;
          stroke: none;
        }
        .probe {
          flex: none;
          padding: calc(10px * var(--font-scale, 1)) calc(12px * var(--font-scale, 1));
          border-bottom: 1px solid var(--line, #d9dce1);
          font-size: calc(13px * var(--font-scale, 1));
          line-height: 1.5;
        }
        .probe .summary {
          margin: 0 0 8px;
          font-weight: 600;
        }
        .probe .summary.fail {
          color: light-dark(#b3261e, #f2b8b5);
        }
        .probe .summary.warn {
          color: light-dark(#9a6700, #d9a62e);
        }
        .probe .rows {
          margin: 0;
          padding: 0;
          list-style: none;
          display: grid;
          gap: 2px;
        }
        .probe .rows li {
          display: flex;
          align-items: baseline;
          gap: calc(8px * var(--font-scale, 1));
          min-width: 0;
        }
        .probe .dot {
          flex: none;
          align-self: flex-start;
          margin-top: calc(5px * var(--font-scale, 1));
          width: 8px;
          height: 8px;
          border-radius: 50%;
        }
        .probe .dot.ok {
          background: light-dark(#1a7f37, #3fb950);
        }
        .probe .dot.info {
          background: var(--dim, #8a8f98);
        }
        .probe .dot.warn {
          background: light-dark(#9a6700, #d9a62e);
        }
        .probe .dot.fail {
          background: light-dark(#b3261e, #f2b8b5);
        }
        .probe .label {
          flex: none;
          width: 13ch;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          color: var(--dim, #8a8f98);
        }
        .probe .cell {
          min-width: 0;
          display: flex;
          flex-direction: column;
        }
        .probe .value {
          min-width: 0;
          overflow-wrap: anywhere;
        }
        .probe .note {
          color: var(--dim, #8a8f98);
        }
        .probe .chain {
          margin-top: 8px;
        }
        .probe .chain summary {
          cursor: pointer;
          color: var(--dim, #8a8f98);
          user-select: none;
        }
        .probe .chain pre {
          margin: 6px 0 0;
          padding: 8px;
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          background: var(--bg, #f5f6f8);
          font: calc(11px * var(--font-scale, 1))/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          max-height: 160px;
          overflow: auto;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
        }
        .chips {
          display: flex;
          flex: none;
          flex-wrap: wrap;
          gap: calc(6px * var(--font-scale, 1));
          padding: calc(8px * var(--font-scale, 1)) calc(12px * var(--font-scale, 1)) 0;
        }
        .chip {
          font-size: calc(13px * var(--font-scale, 1));
          line-height: 1.4;
          color: var(--dim, #8a8f98);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          padding: calc(2px * var(--font-scale, 1)) calc(10px * var(--font-scale, 1));
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          max-width: 100%;
        }
        .status {
          flex: none;
          padding: calc(20px * var(--font-scale, 1)) calc(12px * var(--font-scale, 1));
          text-align: center;
          color: var(--dim, #8a8f98);
          font-size: calc(14px * var(--font-scale, 1));
          line-height: 1.45;
          user-select: none;
        }
        .status.error p {
          color: light-dark(#b3261e, #f2b8b5);
        }
        .status p {
          overflow-wrap: anywhere;
        }
        .body {
          flex: none;
          min-height: 0;
        }
        iframe {
          display: block;
          width: 100%;
          border: 0;
          background: #ffffff;
        }
        /* responsively-sized iframe: the browser derives the height from the
           embedded document's content; where frame-sizing is unsupported the
           JS measuring fallback below keeps applying an inline height */
        @supports (frame-sizing: content-height) {
          iframe {
            height: auto;
            min-height: 120px;
            frame-sizing: content-height;
          }
        }
      </style>
      <header>
        <div class="meta">
          <div class="subject"></div>
          <div class="line"><span class="from"></span><span class="date"></span></div>
          <span class="to"></span>
          <span class="envelope" hidden></span>
        </div>
        <div class="actions">
          <star-toggle class="star" accesskey="f" title="Flag (F)" aria-label="Flag message"></star-toggle>
          <button class="eml" type="button" accesskey="v" title="Download message (V)" aria-label="Download message (.eml)" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg></button>
          <button class="investigate" type="button" accesskey="i" title="Investigate sender (I)" aria-label="Investigate real sender" aria-expanded="false" aria-controls="sender-probe" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7 14 5 12 5 9.5S7 5 9.5 5 14 7 14 9.5 12 14 9.5 14z"/></svg></button>
          <button class="trash" type="button" accesskey="h" title="Trash (H)" aria-label="Trash"><svg viewBox="0 0 1024 1024" aria-hidden="true"><path d="M 160,256 H 96 C 78.326876,256 64.000014,241.67311 64.000014,224 64.000014,206.32689 78.326876,192 96,192 H 352 V 95.936 c 0,-17.673112 14.32689,-32 32,-32 h 256 c 17.67311,0 32,14.326888 32,32 V 192 h 256 c 17.67312,0 31.99999,14.32689 31.99999,32 0,17.67311 -14.32687,32 -31.99999,32 h -64 v 672 c 0,17.67311 -14.32689,32 -32,32 H 192 c -17.67311,0 -32,-14.32689 -32,-32 z M 608,192 V 128 H 416 v 64 z M 239.36,880.64 H 784.64 V 271.36 H 239.36 Z M 416,768 c -17.67311,0 -32,-14.32689 -32,-32 V 416 c 0,-17.67312 14.32689,-31.99999 32,-31.99999 17.67311,0 32,14.32687 32,31.99999 v 320 c 0,17.67311 -14.32689,32 -32,32 z m 192,0 c -17.67311,0 -32,-14.32689 -32,-32 V 416 c 0,-17.67312 14.32689,-31.99999 32,-31.99999 17.67311,0 32,14.32687 32,31.99999 v 320 c 0,17.67311 -14.32689,32 -32,32 z"/></svg></button>
          <button class="archive" type="button" accesskey="c" title="Archive (C)" aria-label="Archive"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 10C7.44772 10 7 10.4477 7 11C7 11.5523 7.44772 12 8 12H16C16.5523 12 17 11.5523 17 11C17 10.4477 16.5523 10 16 10H8Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M23 4C23 2.34315 21.6569 1 20 1H4C2.34315 1 1 2.34315 1 4V5C1 6.30622 1.83481 7.41746 3 7.82929V20C3 21.6569 4.34315 23 6 23H18C19.6569 23 21 21.6569 21 20V7.82929C22.1652 7.41746 23 6.30622 23 5V4ZM20 6H4C3.44772 6 3 5.55228 3 5V4C3 3.44772 3.44772 3 4 3H20C20.5523 3 21 3.44772 21 4V5C21 5.55228 20.5523 6 20 6ZM5 20V8H19V20C19 20.5523 18.5523 21 18 21H6C5.44772 21 5 20.5523 5 20Z"/></svg></button>
        </div>
        <button class="close" type="button" accesskey="o" title="Close (O)" aria-label="Close">×</button>
      </header>
      <section class="probe" id="sender-probe" hidden>
        <p class="summary"></p>
        <ul class="rows"></ul>
        <details class="chain">
          <summary>Received chain</summary>
          <pre></pre>
        </details>
      </section>
      <div class="chips" hidden></div>
      <div class="status"><p></p></div>
      <div class="body"></div>`;
    this.#status = root.querySelector('.status');
    this.#statusText = root.querySelector('.status p');
    this.#chips = root.querySelector('.chips');
    this.#body = root.querySelector('.body');
    this.#star = root.querySelector('.star');
    this.#trash = root.querySelector('.trash');
    this.#archive = root.querySelector('.archive');
    this.#eml = root.querySelector('.eml');
    this.#investigate = root.querySelector('.investigate');
    this.#probe = root.querySelector('.probe');
    this.#envelope = root.querySelector('.envelope');
    this.#star.addEventListener('star', e => {
      e.stopPropagation();
      this.dispatchEvent(new CustomEvent('star', {
        detail: {uid: this.#uid, color: e.detail.color},
        bubbles: true,
        composed: true
      }));
    });
    this.#trash.addEventListener('click', () => {
      this.dispatchEvent(new CustomEvent('trash', {
        detail: {uid: this.#uid},
        bubbles: true,
        composed: true
      }));
    });
    this.#archive.addEventListener('click', () => {
      this.dispatchEvent(new CustomEvent('archive', {
        detail: {uid: this.#uid},
        bubbles: true,
        composed: true
      }));
    });
    this.#eml.addEventListener('click', () => {
      if (this.#raw) {
        this.#saveFile(this.#raw, this.#uid + '.eml', 'message/rfc822');
      }
    });
    this.#investigate.addEventListener('click', () => {
      if (this.#probe.hidden) {
        this.#showProbe();
      }
      else {
        this.#probe.hidden = true;
        this.#investigate.setAttribute('aria-expanded', 'false');
      }
    });
    this.#envelope.addEventListener('click', () => {
      // the mismatch whisper is a shortcut INTO the evidence; closing
      // stays the investigate button's job
      this.#showProbe();
    });
    root.querySelector('.subject').textContent = 'Loading...';
    this.#statusText.textContent = 'Loading...';
    root.querySelector('.close').addEventListener('click', () => {
      this.dispatchEvent(new CustomEvent('close', {
        detail: {uid: this.#uid},
        bubbles: true,
        composed: true
      }));
    });
  }

  connectedCallback() {
    this.tabIndex = -1;
  }

  disconnectedCallback() {
    // removal must also kill a parse in flight: #parseToken only bumps
    // when a NEW raw arrives, so a MIME parse finishing after the card
    // left the DOM would otherwise still allocate the iframe, the blob
    // URLs (pushed after #cleanup emptied the list — never revoked) and
    // a ResizeObserver observing the detached document
    ++this.#parseToken;
    this.#cleanup();
  }

  get uid() {
    return this.#uid;
  }

  set uid(value) {
    this.#uid = value;
  }

  set displayMode(value) {
    this.#displayMode = ['remote', 'block', 'text'].includes(value) ? value : 'block';
  }

  set fontScale(value) {
    const scale = Number(value);
    this.#fontScale = scale > 0 ? scale : 1;
  }

  set color(value) {
    this.#color = Number(value) || 0;
    this.#star.color = this.#color;
    const on = !!this.#color;
    this.#star.title = on ? 'Unflag (F)' : 'Flag (F)';
    this.#star.setAttribute('aria-label', on ? 'Unflag message' : 'Flag message');
  }

  set raw(bytes) {
    this.#raw = bytes;
    this.#eml.hidden = false;
    // a fresh parse may flip the verdict: fold the panel and take the
    // button away until #renderEmail succeeds again
    this.#probe.hidden = true;
    this.#investigate.hidden = true;
    this.#investigate.setAttribute('aria-expanded', 'false');
    this.#envelope.hidden = true;
    const token = ++this.#parseToken;
    (async () => {
      try {
        const email = await postalMime.parse(bytes);
        if (token !== this.#parseToken) {
          return;
        }
        this.#renderEmail(email);
      }
      catch (e) {
        if (token !== this.#parseToken) {
          return;
        }
        this.fail(e?.message || String(e));
      }
    })();
  }

  fail(message) {
    this.#state = 'error';
    this.#error = String(message ?? 'Something went wrong');
    this.#render();
  }

  #cleanup() {
    if (this.#observer) {
      this.#observer.disconnect();
      this.#observer = null;
    }
    for (const url of this.#urls) {
      URL.revokeObjectURL(url);
    }
    this.#urls = [];
    this.#raw = null;
    this.#report = null;
    this.#probe.hidden = true;
    this.#investigate.setAttribute('aria-expanded', 'false');
  }

  #renderEmail(email) {
    const root = this.shadowRoot;
    this.#report = analyzeSender(email);
    this.#investigate.hidden = false;
    root.querySelector('.subject').textContent = (email.subject || '').trim() || '(no subject)';
    root.querySelector('.from').textContent = 'From: ' + formatAddress(email.from);
    // the envelope sender is the truth; surface it when it walks away
    // from the claimed From (the probe panel grades how damning that is)
    const env = this.#report.envelope;
    const claimed = this.#report.from;
    const differs = env && claimed && env.address.trim().toLowerCase() !== claimed.address.trim().toLowerCase();
    this.#envelope.hidden = !differs;
    if (differs) {
      this.#envelope.textContent = 'Envelope: ' + env.display;
      this.#envelope.title = 'Actual envelope sender (Return-Path) — claimed From: ' + claimed.address
        + (env.scheme === 'srs' ? '; envelope rewritten by SRS via ' + env.via
          : env.scheme === 'caf' ? '; envelope rewritten by Google forwarding' : '');
      // recognized forwarder aliases are routine and stay grey; a foreign
      // envelope origin with no innocent explanation is the amber case —
      // the SRS decode keeps the real-sender mismatch (hgfryn.top-style
      // relays) loud while Gmail-style forwarding reads as plain info
      this.#envelope.classList.toggle('mismatch',
        env.scheme !== 'caf' && !!claimed.domain && !!env.effectiveDomain && env.effectiveDomain !== claimed.domain);
    }
    const to = formatAddressList(email.to);
    root.querySelector('.to').textContent = to ? 'To: ' + to : '';
    const d = email.date;
    root.querySelector('.date').textContent = d
      ? dateTimeFormat.format(d instanceof Date ? d : new Date(d))
      : '';

    const attachments = Array.isArray(email.attachments) ? email.attachments : [];
    const cids = new Map();
    const chips = [];
    for (const a of attachments) {
      const contentId = a.contentId ? String(a.contentId).replace(/^<|>$/g, '') : '';
      if (contentId && a.content) {
        const url = URL.createObjectURL(new Blob([a.content], {type: a.mimeType || 'application/octet-stream'}));
        this.#urls.push(url);
        cids.set(contentId, url);
      }
      else {
        chips.push(a);
      }
    }
    this.#chips.replaceChildren(...chips.map(a => {
      const chip = document.createElement('span');
      chip.className = 'chip';
      const size = formatSize(a.size);
      chip.textContent = (a.filename || 'attachment') + (size ? ' - ' + size : '');
      if (a.content) {
        chip.title = chip.textContent + ' - double-click to download';
        chip.style.cursor = 'pointer';
        chip.addEventListener('dblclick', () => this.#saveFile(a.content, a.filename || 'attachment', a.mimeType));
      }
      else {
        chip.title = chip.textContent;
      }
      return chip;
    }));
    this.#chips.hidden = !chips.length;

    this.#body.replaceChildren();
    // Prefer HTML, but not when it is visually empty (whitespace or empty
    // elements only — e.g. the `<div dir="auto"></div>` Gmail emits for an
    // email sent with no body): fall to the text path, and when that is
    // blank too, show an explicit "(empty message)" instead of a silent
    // blank iframe.
    let html = typeof email.html === 'string' && !isBlankContent(email.html) ? email.html : '';
    const blankText = isBlankContent(email.text);
    if (html && this.#displayMode !== 'text') {
      let content = replaceCids(html, cids);
      if (this.#displayMode !== 'remote') {
        content = injectCsp(stripMetaRefresh(content), BLOCK_CSP);
      }
      this.#renderInIframe(injectZoom(content, this.#fontScale));
    }
    else {
      const text = (!blankText && email.text) || (html ? '(no plain text version)' : '(empty message)');
      const content = '<style>pre{font:inherit;margin:0;padding:12px;white-space:pre-wrap;overflow-wrap:anywhere}</style>'
        + '<pre>' + escapeHtml(text) + '</pre>';
      this.#renderInIframe(injectZoom(injectCsp(content, BLOCK_CSP), this.#fontScale));
    }
    this.#state = 'ready';
    this.#render();
  }

  #renderInIframe(content) {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('sandbox', 'allow-same-origin allow-popups');
    iframe.setAttribute('title', 'Email body');
    iframe.addEventListener('load', () => {
      let doc = null;
      try {
        doc = iframe.contentDocument;
      }
      catch {}
      if (!doc) {
        iframe.style.height = '420px';
        return;
      }
      // open links in new tab
      const base = doc.createElement('base');
      base.target = '_blank';
      doc.head.prepend(base);
      // apply the card's typography/color to unstyled email bodies
      const cs = getComputedStyle(this);
      const style = doc.createElement('style');
      style.textContent =
        ':where(body){font-family:' + cs.fontFamily + ';font-size:15px;line-height:1.5;}';
      doc.head.append(style);
      // resize: with frame-sizing support the browser owns the height and
      // only needs a nudge after layout changes (images, fonts, dynamic
      // content); otherwise fall back to measuring by hand
      const win = iframe.contentWindow;
      const measure = win && 'requestResize' in win
        ? () => win.requestResize()
        : () => {
          // hide the scrollbar while measuring so the height doesn't feed
          // back into the content's width/layout and oscillate
          doc.documentElement.style.overflow = 'hidden';
          const h = Math.max(120, doc.scrollingElement?.scrollHeight ?? doc.documentElement.scrollHeight);
          iframe.style.height = h + 'px';
          doc.documentElement.style.overflow = '';
        };
      measure();
      doc.fonts?.ready?.then(measure);
      if (this.#observer) {
        this.#observer.disconnect();
      }
      this.#observer = new ResizeObserver(measure);
      this.#observer.observe(doc.documentElement);
      if (doc.body) {
        this.#observer.observe(doc.body);
      }
    });
    iframe.srcdoc = injectResponsiveSizing(content);
    this.#body.append(iframe);
  }

  #saveFile(content, filename, mime) {
    const url = URL.createObjectURL(new Blob([content], {type: mime || 'application/octet-stream'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    this.shadowRoot.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  #showProbe() {
    if (this.#probe.hidden) {
      this.#renderProbe();
      this.#probe.hidden = false;
      this.#investigate.setAttribute('aria-expanded', 'true');
    }
  }

  #renderProbe() {
    const panel = this.#probe;
    panel.querySelector('.summary').textContent = this.#report.summary;
    panel.querySelector('.summary').className = 'summary ' + this.#report.level;
    panel.querySelector('.rows').replaceChildren(...this.#report.checks.map(c => {
      const li = document.createElement('li');
      const dot = document.createElement('span');
      dot.className = 'dot ' + c.level;
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = c.label;
      const cell = document.createElement('span');
      cell.className = 'cell';
      const value = document.createElement('span');
      value.className = 'value';
      value.textContent = c.value;
      cell.append(value);
      if (c.note) {
        const note = document.createElement('span');
        note.className = 'note';
        note.textContent = c.note;
        cell.append(note);
      }
      li.append(dot, label, cell);
      return li;
    }));
    panel.querySelector('.chain pre').textContent =
      this.#report.received.join('\n\n') || '(no Received headers)';
  }

  #render() {
    const ready = this.#state === 'ready';
    this.#status.hidden = ready;
    this.#status.classList.toggle('error', this.#state === 'error');
    this.#statusText.textContent = ready ? '' : (this.#state === 'error' ? this.#error : 'Loading...');
  }
}

customElements.define('email-view', EmailView);

export {formatAddress, formatAddressList, injectCsp, replaceCids, formatSize};

import {starColorOf, threadStarColor} from '../star-colors.mjs';
import {SORT_MODES, senderName} from '../list-order.mjs';
import './star-toggle.js';

const timeFormat = new Intl.DateTimeFormat(undefined, {hour: '2-digit', minute: '2-digit'});
const dayFormat = new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric'});
const fullFormat = new Intl.DateTimeFormat(undefined, {year: 'numeric', month: 'short', day: 'numeric'});

// the header-indexing progress dialog only opens for parses big enough to
// be worth waiting for (smaller folders index in well under a second)
const PROGRESS_MIN = 400;

function formatDate(value) {
  if (!value) {
    return '';
  }
  const d = new Date(value);
  if (isNaN(d.getTime())) {
    return '';
  }
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (d >= startOfDay) {
    return timeFormat.format(d);
  }
  if (d.getFullYear() === now.getFullYear()) {
    return dayFormat.format(d);
  }
  return fullFormat.format(d);
}

function hasFlag(flags, name) {
  return Array.isArray(flags) && flags.some(f => String(f).toLowerCase() === name.toLowerCase());
}

// Composite identity of one message: folder + uid. Every row carries the
// folder it came from (`dir`, stamped by the data layer — search results
// span folders), and two folders can hold the same numeric uid, so a uid
// alone is not an identity.
const keyOf = (dir, uid) => (dir == null ? '' : String(dir)) + '\u0000' + Number(uid);

// DOM-node key matching the builder keys: thread rows by folder+data-key,
// message rows by folder+data-uid.
const domKeyOf = node => (node.classList.contains('thread') ? 't' : 'm') +
  (node.dataset.dir ?? '') + '\u0000' +
  (node.classList.contains('thread') ? node.dataset.key : node.dataset.uid);

// Display path for folder pickers: the raw server-spelled name, no
// translation. Folder names spell hierarchy with the account's own
// delimiter everywhere (the sync combo, the engine logs, the dirty
// report list) — showing 'Silent.Broken Links' rather than a prettified
// "Silent/Broken Links" keeps one spelling on screen, and a literal '.'
// inside a name on a '/'-delimiter server ("Notes 1.2") never displays a
// wrong path ("Notes 1/2").

class ListView extends HTMLElement {
  #rows = [];
  #selected = new Set();
  #expanded = new Set();
  #mode = 'loading';
  #message = '';
  #status;
  #statusText;
  #retryButton;
  #setupButton;
  #grid;
  #count;
  #note;
  #buttons;
  #filter;
  #clearFilter;
  #sort;
  #sortMode = '';
  #filterQuery = '';
  #moveDialog;
  #moveForm;
  #moveMessage;
  #moveTarget;
  #movePending = null;
  #moveQueue = Promise.resolve();
  #afterSaveDialog;
  #afterSaveMessage;
  #afterSaveSub;
  #afterSaveMove;
  #afterSavePending = null;
  #afterSaveQueue = Promise.resolve();
  #purgeDialog;
  #purgeMessage;
  #purgePending = null;
  #purgeQueue = Promise.resolve();
  #indexDialog;
  #progressBar;
  #progressCount;
  #progressShown = false;
  #progressAt = 0;
  // per-message save errors (uid -> message) from a native save job; rows
  // carrying one get a visible failure marker until the folder reloads
  #failures = new Map();
  #busy = false;
  #pager = null;
  #pagerEl;
  #pageInfo;
  #pageFirst;
  #pagePrev;
  #pageNext;
  #pageLast;
  #refreshBtn;
  #unreadOnly = false;
  #actions;
  #btnsWrap;
  #searchWrap;
  #stacked = false;
  #ro;
  #selectAll;
  // uids of the row last toggled by a plain click; anchor for shift-click
  // range selection
  #lastChecked = null;
  // shiftKey captured from the click that precedes a checkbox change event
  #lastShift = false;

  constructor() {
    super();
    this.tabIndex = -1;
    const root = this.attachShadow({mode: 'open'});
    root.innerHTML = `
      <style>
        :host {
          display: flex;
          flex-direction: column;
          min-width: 0;
          overflow: auto;
          background: var(--pane-bg, #ffffff);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          color: var(--fg, #1b1d21);
          font: calc(14px * var(--font-scale, 1))/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        }
        :host([hidden]) {
          display: none;
        }
        :host(:focus) {
          outline: 2px solid color-mix(in srgb, var(--accent, AccentColor) 55%, transparent);
          outline-offset: -2px;
        }
        * {
          box-sizing: border-box;
          margin: 0;
          padding: 0;
        }
        [hidden] {
          display: none !important;
        }
        .status {
          flex: 1 0 auto;
          min-height: calc(120px * var(--font-scale, 1));
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: calc(12px * var(--font-scale, 1));
          padding: calc(24px * var(--font-scale, 1)) calc(16px * var(--font-scale, 1));
          text-align: center;
          color: var(--dim, #8a8f98);
          font-size: calc(14px * var(--font-scale, 1));
          letter-spacing: 0.02em;
          user-select: none;
        }
        .status p {
          overflow-wrap: anywhere;
        }
        .status.error p {
          color: light-dark(#b3261e, #f2b8b5);
        }
        .retry,
        .setup {
          min-height: calc(30px * var(--font-scale, 1));
          padding: calc(4px * var(--font-scale, 1)) calc(14px * var(--font-scale, 1));
          font: inherit;
          font-size: calc(13px * var(--font-scale, 1));
          color: var(--fg, #1b1d21);
          background: var(--pane-bg, #ffffff);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          cursor: pointer;
        }
        .retry:hover,
        .setup:hover {
          border-color: var(--dim, #8a8f98);
        }
        .actions {
          flex: none;
          position: sticky;
          margin-inline: 7px;
          top: 1px;
          z-index: 1;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: calc(6px * var(--font-scale, 1));
          padding: calc(6px * var(--font-scale, 1)) calc(8px * var(--font-scale, 1));
          background: var(--pane-bg, #ffffff);
          border-bottom: 1px solid var(--line, #d9dce1);
          user-select: none;
        }
        .count {
          flex: none;
          align-self: center;
          color: var(--dim, #8a8f98);
          font-size: calc(12px * var(--font-scale, 1));
          min-width: calc(72px * var(--font-scale, 1));
        }
        .all {
          flex: none;
          display: inline-flex;
          align-items: center;
        }
        .all input {
          margin: 0;
          cursor: pointer;
        }
        .btns {
          flex: 1 1 0;
          min-width: 0;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: calc(6px * var(--font-scale, 1));
        }
        .search {
          flex: none;
          display: flex;
          align-items: center;
          gap: calc(4px * var(--font-scale, 1));
        }
        .action {
          min-height: calc(26px * var(--font-scale, 1));
          padding: calc(2px * var(--font-scale, 1)) calc(12px * var(--font-scale, 1));
          font: inherit;
          font-size: calc(12px * var(--font-scale, 1));
          color: var(--fg, #1b1d21);
          background: none;
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          cursor: pointer;
          white-space: nowrap;
        }
        .action:hover:not(:disabled) {
          border-color: var(--dim, #8a8f98);
        }
        .action:disabled {
          opacity: 0.5;
          cursor: default;
        }
        .action u {
          text-underline-offset: 2px;
        }
        .btns combo-view button {
          border: none;
          border-radius: 0;
          background: none;
        }
        .action.icon {
          flex: none;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: calc(26px * var(--font-scale, 1));
          min-height: calc(26px * var(--font-scale, 1));
          padding: 0;
        }
        .action.icon svg {
          width: calc(16px * var(--font-scale, 1));
          height: calc(16px * var(--font-scale, 1));
          fill: currentColor;
          stroke: none;
        }
        .action.icon[data-action="spam"] svg {
          fill: none;
          stroke: currentColor;
          stroke-width: 2;
          stroke-linecap: round;
          stroke-linejoin: round;
        }
        .action.icon[data-action="refresh"] svg {
          fill: none;
          stroke: currentColor;
          stroke-width: 2;
          stroke-linecap: round;
          stroke-linejoin: round;
        }
        .pager {
          display: flex;
          align-items: center;
          gap: 4px;
        }
        .page {
          min-height: 26px;
          min-width: 26px;
          padding: 2px 8px;
          font: inherit;
          font-size: 12px;
          color: var(--fg, #1b1d21);
          background: none;
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          cursor: pointer;
        }
        .page:hover:not(:disabled) {
          border-color: var(--dim, #8a8f98);
        }
        .page:disabled {
          opacity: 0.5;
          cursor: default;
        }
        .page-info {
          color: var(--dim, #8a8f98);
          font-size: 12px;
          white-space: nowrap;
        }
        .note {
          flex-basis: 100%;
          color: var(--dim, #8a8f98);
          font-size: calc(12px * var(--font-scale, 1));
          overflow-wrap: anywhere;
        }
        .note.error {
          color: light-dark(#b3261e, #f2b8b5);
        }
        .grid {
          flex: 1 0 auto;
          display: grid;
          grid-template-columns: auto auto auto auto clamp(calc(88px * var(--font-scale, 1)), 20%, calc(180px * var(--font-scale, 1))) minmax(0, 1fr) max-content;
          align-content: start;
          align-items: center;
          padding: calc(4px * var(--font-scale, 1));
          user-select: none;
        }
        .row {
          grid-column: 1 / -1;
          display: grid;
          grid-template-columns: subgrid;
          align-items: center;
          min-height: calc(36px * var(--font-scale, 1));
          padding: 0 calc(8px * var(--font-scale, 1)) 0 calc(6px * var(--font-scale, 1));
          border-radius: var(--radius, 10px);
          cursor: default;
        }
        .row.sub {
          min-height: calc(32px * var(--font-scale, 1));
        }
        .row.sub.failed {
          outline: 1px solid light-dark(#b3261e, #f2b8b5);
          outline-offset: -1px;
        }
        .row:focus {
          outline: none;
        }
        .row:focus-visible {
          outline: 1px solid var(--dim, #8a8f98);
          outline-offset: -1px;
        }
        .row:hover {
          background: color-mix(in srgb, var(--fg, #1b1d21) 8%, var(--pane-bg, #ffffff));
        }
        .row.checked {
          background: var(--bg, #f5f6f8);
        }
        .check {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: calc(22px * var(--font-scale, 1));
          height: calc(26px * var(--font-scale, 1));
        }
        .check input {
          margin: 0;
          cursor: pointer;
        }
        .chev {
          flex: none;
          width: calc(24px * var(--font-scale, 1));
          height: calc(26px * var(--font-scale, 1));
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border: 0;
          padding: 0;
          background: none;
          cursor: pointer;
          color: var(--line, #d9dce1);
        }
        .chev:hover {
          color: var(--dim, #8a8f98);
        }
        .chev svg {
          width: calc(16px * var(--font-scale, 1));
          height: calc(16px * var(--font-scale, 1));
          fill: none;
          stroke: currentColor;
          stroke-width: 1.5;
          stroke-linejoin: round;
        }
        .chev svg {
          transition: transform 0.12s ease;
        }
        .row.expanded .chev svg {
          transform: rotate(90deg);
        }
        .chev-slot {
          width: calc(24px * var(--font-scale, 1));
          flex: none;
        }
        .sender {
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          padding-right: calc(12px * var(--font-scale, 1));
          color: var(--dim, #8a8f98);
        }
        .title {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          padding-right: calc(8px * var(--font-scale, 1));
          color: var(--dim, #8a8f98);
        }
        .tcount {
          color: var(--dim, #6f747d);
          white-space: nowrap;
        }
        .date {
          padding-left: calc(8px * var(--font-scale, 1));
          white-space: nowrap;
          color: var(--dim, #8a8f98);
        }
        .row.unread .sender,
        .row.unread .title,
        .row.unread .date {
          color: var(--fg, #1b1d21);
          font-weight: 600;
        }
        .row.unread .tcount {
          color: var(--fg, #1b1d21);
        }
        .filter {
          width: calc(100px * var(--font-scale, 1));
          min-height: calc(26px * var(--font-scale, 1));
          padding: calc(2px * var(--font-scale, 1)) calc(8px * var(--font-scale, 1));
          font: inherit;
          font-size: calc(12px * var(--font-scale, 1));
          color: var(--fg, #1b1d21);
          background: var(--pane-bg, #ffffff);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
        }
        .filter::placeholder {
          color: var(--dim, #8a8f98);
        }
        .filter:focus {
          outline: none;
          border-color: var(--dim, #8a8f98);
          field-sizing: content;
          width: auto;
          min-width: calc(100px * var(--font-scale, 1));
          max-width: calc(240px * var(--font-scale, 1));
        }
        .clear-filter {
          flex: none;
          width: calc(22px * var(--font-scale, 1));
          min-height: calc(26px * var(--font-scale, 1));
          margin-left: calc(-4px * var(--font-scale, 1));
          font: inherit;
          font-size: calc(12px * var(--font-scale, 1));
          color: var(--dim, #8a8f98);
          background: none;
          border: 0;
          cursor: pointer;
        }
        .clear-filter:hover {
          color: var(--fg, #1b1d21);
        }
        .sort {
          flex: none;
          min-height: calc(26px * var(--font-scale, 1));
          padding: calc(2px * var(--font-scale, 1)) calc(4px * var(--font-scale, 1));
          font: inherit;
          font-size: calc(12px * var(--font-scale, 1));
          color: var(--fg, #1b1d21);
          background: var(--pane-bg, #ffffff);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          cursor: pointer;
        }
        .sort:focus {
          outline: none;
          border-color: var(--dim, #8a8f98);
        }
        .actions.stacked .search {
          display: grid;
          grid-template-columns: minmax(0, 1fr) auto;
          gap: calc(4px * var(--font-scale, 1));
        }
        .actions.stacked .sort {
          grid-area: 1 / 1 / 2 / 3;
          width: 100%;
        }
        .actions.stacked .filter {
          width: 100%;
          min-width: 0;
        }
        .actions.stacked .filter:focus {
          field-sizing: fixed;
          width: 100%;
          min-width: 0;
          max-width: none;
        }
        .move-dialog {
          width: min(90vw, 380px);
          padding: calc(18px * var(--font-scale, 1));
          color: var(--fg, #1b1d21);
          background: var(--pane-bg, #ffffff);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25);
          margin: auto;
        }
        .move-dialog::backdrop {
          background: rgba(0, 0, 0, 0.4);
        }
        .move-dialog form {
          display: flex;
          flex-direction: column;
          gap: calc(12px * var(--font-scale, 1));
          margin: 0;
        }
        .move-dialog .message {
          margin: 0;
          font-size: calc(14px * var(--font-scale, 1));
          overflow-wrap: anywhere;
        }
        .move-dialog select {
          width: 100%;
          min-width: 0;
          min-height: calc(32px * var(--font-scale, 1));
          padding: calc(6px * var(--font-scale, 1)) calc(10px * var(--font-scale, 1));
          font: inherit;
          font-size: calc(13px * var(--font-scale, 1));
          color: var(--fg, #1b1d21);
          background: var(--bg, #f5f6f8);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
        }
        .move-dialog select:focus {
          outline: none;
          border-color: var(--dim, #8a8f98);
        }
        .move-dialog .row {
          display: flex;
          justify-content: flex-end;
          gap: calc(8px * var(--font-scale, 1));
        }
        .move-dialog button {
          min-height: calc(30px * var(--font-scale, 1));
          padding: calc(4px * var(--font-scale, 1)) calc(14px * var(--font-scale, 1));
          font: inherit;
          font-size: calc(13px * var(--font-scale, 1));
          color: var(--fg, #1b1d21);
          background: var(--pane-bg, #ffffff);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          cursor: pointer;
        }
        .move-dialog button:hover {
          border-color: var(--dim, #8a8f98);
        }
        .move-dialog .cancel {
          color: var(--dim, #7d828a);
        }
        .move-dialog .submessage {
          margin: 0;
          font-size: calc(12px * var(--font-scale, 1));
          color: var(--dim, #8a8f98);
        }
        .after-save-dialog .delete {
          color: light-dark(#b3261e, #f2b8b5);
        }
        .purge-dialog .danger {
          color: light-dark(#b3261e, #f2b8b5);
        }
        .index-dialog {
          width: min(90vw, 380px);
          padding: calc(18px * var(--font-scale, 1));
          color: var(--fg, #1b1d21);
          background: var(--pane-bg, #ffffff);
          border: 1px solid var(--line, #d9dce1);
          border-radius: var(--radius, 10px);
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25);
          margin: auto;
        }
        .index-dialog::backdrop {
          background: rgba(0, 0, 0, 0.4);
        }
        .index-dialog form {
          display: flex;
          flex-direction: column;
          gap: calc(12px * var(--font-scale, 1));
          margin: 0;
        }
        .index-dialog .message {
          margin: 0;
          font-size: calc(14px * var(--font-scale, 1));
        }
        .index-dialog .bar {
          width: 100%;
          height: calc(8px * var(--font-scale, 1));
          accent-color: var(--accent, AccentColor);
        }
        .index-dialog .count {
          margin: 0;
          font-size: calc(12px * var(--font-scale, 1));
          color: var(--dim, #8a8f98);
          font-variant-numeric: tabular-nums;
        }
        .index-dialog .submessage {
          margin: 0;
          font-size: calc(12px * var(--font-scale, 1));
          color: var(--dim, #8a8f98);
        }
      </style>
      <div class="actions" title="Message list — Alt+2 focus · ↑/↓ move · Space check · Enter/double-click preview · Ctrl+A select all">
        <label class="all">
          <input id="selection" type="checkbox" aria-label="Select all messages" title="Check all; unchecked clears all. Shift-click rows to check a range." hidden>
        </label>
        <label class="count" for="selection"></label>
        <span class="btns">
          <button class="action icon" type="button" data-action="archive" accesskey="a" title="Archive (A)" aria-label="Archive"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 10C7.44772 10 7 10.4477 7 11C7 11.5523 7.44772 12 8 12H16C16.5523 12 17 11.5523 17 11C17 10.4477 16.5523 10 16 10H8Z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M23 4C23 2.34315 21.6569 1 20 1H4C2.34315 1 1 2.34315 1 4V5C1 6.30622 1.83481 7.41746 3 7.82929V20C3 21.6569 4.34315 23 6 23H18C19.6569 23 21 21.6569 21 20V7.82929C22.1652 7.41746 23 6.30622 23 5V4ZM20 6H4C3.44772 6 3 5.55228 3 5V4C3 3.44772 3.44772 3 4 3H20C20.5523 3 21 3.44772 21 4V5C21 5.55228 20.5523 6 20 6ZM5 20V8H19V20C19 20.5523 18.5523 21 18 21H6C5.44772 21 5 20.5523 5 20Z"/></svg></button>
          <button class="action icon" type="button" data-action="trash" accesskey="t" title="Trash (T)" aria-label="Trash"><svg viewBox="0 0 1024 1024" aria-hidden="true"><path d="M 160,256 H 96 C 78.326876,256 64.000014,241.67311 64.000014,224 64.000014,206.32689 78.326876,192 96,192 H 352 V 95.936 c 0,-17.673112 14.32689,-32 32,-32 h 256 c 17.67311,0 32,14.326888 32,32 V 192 h 256 c 17.67312,0 31.99999,14.32689 31.99999,32 0,17.67311 -14.32687,32 -31.99999,32 h -64 v 672 c 0,17.67311 -14.32689,32 -32,32 H 192 c -17.67311,0 -32,-14.32689 -32,-32 z M 608,192 V 128 H 416 v 64 z M 239.36,880.64 H 784.64 V 271.36 H 239.36 Z M 416,768 c -17.67311,0 -32,-14.32689 -32,-32 V 416 c 0,-17.67312 14.32689,-31.99999 32,-31.99999 17.67311,0 32,14.32687 32,31.99999 v 320 c 0,17.67311 -14.32689,32 -32,32 z m 192,0 c -17.67311,0 -32,-14.32689 -32,-32 V 416 c 0,-17.67312 14.32689,-31.99999 32,-31.99999 17.67311,0 32,14.32687 32,31.99999 v 320 c 0,17.67311 -14.32689,32 -32,32 z"/></svg></button>
          <button class="action icon" type="button" data-action="spam" accesskey="s" title="Spam (S)" aria-label="Spam"><svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="16 3 21 8 21 16 16 21 8 21 3 16 3 8 8 3"/><path d="M12 8v5"/><line x1="12" y1="16" x2="12" y2="16"/></svg></button>
          <button class="action icon" type="button" data-action="move" accesskey="m" title="Move (M)" aria-label="Move"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="M 4.1139706,4.8308824 C 3.9819908,4.8308824 3.875,4.9378731 3.875,5.0698529 V 18.930147 c 0,0.131912 0.1070588,0.238971 0.2389706,0.238971 H 19.886029 c 0.13198,0 0.238971,-0.106991 0.238971,-0.238971 V 7.8772794 c 0,-0.1319798 -0.106991,-0.2389706 -0.238971,-0.2389706 H 11.78875 c -0.553658,1.677e-4 -1.071532,-0.2736219 -1.383162,-0.73125 L 9.0635294,4.9360294 C 9.0189217,4.8700335 8.9443628,4.8306033 8.8647059,4.8308824 Z M 2,4.75 C 2,3.784 2.784,3 3.75,3 h 4.971 c 0.58,0 1.12,0.286 1.447,0.765 l 1.404,2.063 c 0.04647,0.068748 0.12402,0.1099591 0.207,0.11 h 8.471 c 0.966,0 1.75,0.783 1.75,1.75 V 19.25 C 22,20.216498 21.216498,21 20.25,21 H 3.75 C 2.7835017,21 2,20.216498 2,19.25 Z"/></svg></button>
          <button class="action icon" type="button" data-action="preview" accesskey="p" title="Preview (P)" aria-label="Preview"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M 4,3 C 2.9,3 2,3.9 2,5 v 14 c 0,1.1 0.9,2 2,2 h 16 c 1.1,0 2,-0.9 2,-2 V 5 C 22,3.9 21.1,3 20,3 Z M 4,5 H 20 V 19 H 4 Z m 8,3 c -3.3,0 -6,3.3 -6,4 0,0.7 2.7,4 6,4 3.3,0 6,-3.5 6,-4 0,-0.5 -2.7,-4 -6,-4 z m 0,1.5 V 11 c 0,0.6 0.4,1 1,1 h 1.5 c 0,1.6 -1.5,2.8 -3.2,2.4 C 10.5,14.2 9.8,13.5 9.5,12.6 9.2,11 10.4,9.5 12,9.5 Z"/></svg></button>
          <button class="action icon" type="button" data-action="refresh" title="Refresh (re-read from local copy)" aria-label="Refresh list from the local copy"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M3 21v-5h5"/></svg></button>
          <combo-view label="Mark as" type="button">
            <button data-action="mark-read" accesskey="r"><u>r</u>ead</button>
            <button data-action="mark-unread" accesskey="u"><u>u</u>nread</button>
          </combo-view>
          <span class="pager" hidden>
            <button class="page" type="button" data-page="first" title="First page" aria-label="First page">«</button>
            <button class="page" type="button" data-page="-1" title="Previous page" aria-label="Previous page">‹</button>
            <span class="page-info"></span>
            <button class="page" type="button" data-page="1" title="Next page" aria-label="Next page">›</button>
            <button class="page" type="button" data-page="last" title="Last page" aria-label="Last page">»</button>
          </span>
        </span>
        <span class="search">
          <input class="filter" type="text" role="searchbox" placeholder="Match…"
                 aria-label="Select matching messages" spellcheck="false" autocomplete="off">
          <button class="clear-filter" type="button" hidden title="Clear filter"
                  aria-label="Clear selection filter">✕</button>
          <select class="sort" aria-label="Sort order" title="Sort order">
            <option value="">Conversation order</option>
            <option value="date-desc">Date newest first</option>
            <option value="date-asc">Date oldest first</option>
            <option value="subject-asc">Subject A→Z</option>
            <option value="subject-desc">Subject Z→A</option>
            <option value="sender-asc">Sender A→Z</option>
            <option value="sender-desc">Sender Z→A</option>
          </select>
        </span>
        <span class="note" hidden></span>
      </div>
      <div class="status" title="Message list — Alt+2 focus · ↑/↓ move · Space check · Enter/double-click preview · Ctrl+A select all">
        <p></p>
        <button class="retry" type="button" hidden>Retry</button>
        <button class="setup" type="button" hidden>Run Setup</button>
      </div>
      <div class="grid" title="Message list — Alt+2 focus · ↑/↓ move · Space check · Enter/double-click preview · Ctrl+A select all" hidden></div>
      <dialog class="move-dialog">
        <form>
          <p class="message"></p>
          <select class="move-target"></select>
          <div class="row">
            <button type="button" class="cancel">Cancel</button>
            <button class="ok">Move</button>
          </div>
        </form>
      </dialog>
      <dialog class="move-dialog after-save-dialog">
        <form>
          <p class="message"></p>
          <p class="submessage"></p>
          <div class="row">
            <button type="button" class="cancel">Do nothing</button>
            <button type="button" class="delete">Delete locally</button>
            <button class="ok">Move</button>
          </div>
        </form>
      </dialog>
      <dialog class="move-dialog purge-dialog">
        <form>
          <p class="message"></p>
          <p class="submessage">The files are removed from disk — the server
            copies are purged at the next sync.</p>
          <div class="row">
            <button type="button" class="cancel">Cancel</button>
            <button type="submit" class="danger">Delete permanently</button>
          </div>
        </form>
      </dialog>
      <dialog class="index-dialog">
        <form>
          <p class="message">Indexing message headers…</p>
          <progress class="bar"></progress>
          <p class="count"></p>
          <p class="submessage">One-time per folder — later opens reuse this.</p>
        </form>
      </dialog>`;
    this.#status = root.querySelector('.status');
    this.#statusText = root.querySelector('.status p');
    this.#retryButton = root.querySelector('.retry');
    this.#setupButton = root.querySelector('.setup');
    this.#grid = root.querySelector('.grid');
    this.#count = root.querySelector('.count');
    this.#selectAll = root.querySelector('.all input');
    this.#note = root.querySelector('.note');
    this.#buttons = [...root.querySelectorAll('[data-action]')].filter(button => button.dataset.action !== 'refresh');
    this.#refreshBtn = root.querySelector('[data-action="refresh"]');
    this.#filter = root.querySelector('.filter');
    this.#clearFilter = root.querySelector('.clear-filter');
    this.#sort = root.querySelector('.sort');
    this.#actions = root.querySelector('.actions');
    this.#btnsWrap = root.querySelector('.btns');
    this.#searchWrap = root.querySelector('.search');
    this.#ro = new ResizeObserver(() => this.#syncStacked());
    this.#moveDialog = root.querySelector('.move-dialog');
    this.#moveForm = this.#moveDialog.querySelector('form');
    this.#moveMessage = this.#moveDialog.querySelector('.message');
    this.#moveTarget = this.#moveDialog.querySelector('.move-target');
    this.#afterSaveDialog = root.querySelector('.after-save-dialog');
    this.#afterSaveMessage = this.#afterSaveDialog.querySelector('.message');
    this.#afterSaveSub = this.#afterSaveDialog.querySelector('.submessage');
    this.#afterSaveMove = this.#afterSaveDialog.querySelector('.ok');
    this.#purgeDialog = root.querySelector('.purge-dialog');
    this.#purgeMessage = this.#purgeDialog.querySelector('.message');
    this.#indexDialog = root.querySelector('.index-dialog');
    this.#progressBar = this.#indexDialog.querySelector('.bar');
    this.#progressCount = this.#indexDialog.querySelector('.count');
    // wait-for-it dialog: Esc and every other cancel path are refused; it
    // closes when the host's progressDone() lands
    this.#indexDialog.addEventListener('cancel', e => e.preventDefault());
    this.#pagerEl = root.querySelector('.pager');
    this.#pageInfo = root.querySelector('.page-info');
    this.#pageFirst = root.querySelector('.page[data-page="first"]');
    this.#pagePrev = root.querySelector('.page[data-page="-1"]');
    this.#pageNext = root.querySelector('.page[data-page="1"]');
    this.#pageLast = root.querySelector('.page[data-page="last"]');
    for (const [button, type] of [
      [this.#pageFirst, 'page-first'],
      [this.#pagePrev, 'page-prev'],
      [this.#pageNext, 'page-next'],
      [this.#pageLast, 'page-last']
    ]) {
      button.addEventListener('click', () => {
        if (button.disabled) {
          return;
        }
        this.dispatchEvent(new CustomEvent(type, {
          bubbles: true,
          composed: true
        }));
      });
    }
    this.#retryButton.addEventListener('click', () => {
      this.dispatchEvent(new CustomEvent('retry', {bubbles: true, composed: true}));
    });
    this.#setupButton.addEventListener('click', () => {
      this.dispatchEvent(new CustomEvent('open-setup', {bubbles: true, composed: true}));
    });
    for (const button of this.#buttons) {
      button.addEventListener('click', () => {
        if (!this.#selected.size || this.#busy) {
          return;
        }
        this.#dispatchAction(button.dataset.action);
      });
    }
    // refresh: independent of the selection, always clickable
    this.#refreshBtn.addEventListener('click', () => {
      this.dispatchEvent(new CustomEvent('refresh', {
        bubbles: true,
        composed: true
      }));
    });
    this.#filter.addEventListener('input', () => this.#applyFilter(this.#filter.value));
    this.#clearFilter.addEventListener('click', () => {
      this.clearFilter();
      this.#filter.focus();
    });
    this.#filter.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        this.clearFilter();
        this.#grid?.focus();
      }
      else if (e.key === 'Enter' && this.#selected.size) {
        e.preventDefault();
        this.dispatchEvent(new CustomEvent('preview', {
          detail: {targets: this.#selectedTargets()},
          bubbles: true,
          composed: true
        }));
      }
    });
    this.#sort.addEventListener('change', () => {
      this.sortMode = this.#sort.value;
      this.dispatchEvent(new CustomEvent('sort-changed', {
        detail: {mode: this.#sortMode},
        bubbles: true,
        composed: true
      }));
    });
    // destination picker dialog: one request at a time; native cancel (Esc)
    // and any other close path resolve as cancelled
    this.#moveForm.addEventListener('submit', e => {
      e.preventDefault();
      if (this.#movePending) {
        const target = this.#moveTarget.value;
        this.#settleMove(target || null);
      }
    });
    this.#moveDialog.addEventListener('cancel', e => {
      e.preventDefault();
      this.#settleMove(null);
    });
    this.#moveDialog.addEventListener('close', () => {
      if (this.#movePending) {
        this.#settleMove(null);
      }
    });
    this.#moveDialog.querySelector('.cancel').addEventListener('click', () => {
      this.#settleMove(null);
    });
    // after-save choice dialog: same one-request-at-a-time pattern; Esc and
    // every other close path resolve as "do nothing"
    this.#afterSaveDialog.querySelector('.cancel').addEventListener('click', () => {
      this.#settleAfterSave(null);
    });
    this.#afterSaveDialog.querySelector('.delete').addEventListener('click', () => {
      this.#settleAfterSave('deleted');
    });
    this.#afterSaveDialog.querySelector('form').addEventListener('submit', e => {
      e.preventDefault();
      this.#settleAfterSave('move');
    });
    this.#afterSaveDialog.addEventListener('cancel', e => {
      e.preventDefault();
      this.#settleAfterSave(null);
    });
    this.#afterSaveDialog.addEventListener('close', () => {
      if (this.#afterSavePending) {
        this.#settleAfterSave(null);
      }
    });
    // permanent-delete confirm (Trash pressed inside the trash folder):
    // same one-request-at-a-time pattern; Esc and every other close path
    // resolve as "cancel"
    this.#purgeDialog.querySelector('.cancel').addEventListener('click', () => {
      this.#settlePurge(false);
    });
    this.#purgeDialog.querySelector('form').addEventListener('submit', e => {
      e.preventDefault();
      this.#settlePurge(true);
    });
    this.#purgeDialog.addEventListener('cancel', e => {
      e.preventDefault();
      this.#settlePurge(false);
    });
    this.#purgeDialog.addEventListener('close', () => {
      if (this.#purgePending) {
        this.#settlePurge(false);
      }
    });
    // global select-all: on when anything is checked and not everything is,
    // on-click clears; when nothing is checked, on-click checks all visible
    this.#selectAll.addEventListener('change', () => {
      this.#toggleAll();
    });
    this.addEventListener('keydown', e => {
      // typing in the filter box is text editing, not list navigation; the
      // native select owns its own arrow/type-ahead keys
      const target = e.composedPath()[0];
      if (target === this.#filter || target === this.#sort) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 'a') {
        if (this.#mode === 'ready' && this.#rows.length) {
          e.preventDefault();
          this.selectAll();
        }
      }
      else if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        this.#filter.focus();
      }
      else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.defaultPrevented) {
        if (this.#mode !== 'ready' || !this.#rows.length) {
          return;
        }
        e.preventDefault();
        const rows = [...this.#grid.querySelectorAll('.row')];
        const anchor = this.shadowRoot.activeElement?.closest('.row');
        const idx = rows.indexOf(anchor);
        const step = e.key === 'ArrowDown' ? 1 : -1;
        const start = idx === -1 ? (e.key === 'ArrowDown' ? -1 : rows.length) : idx;
        rows[start + step]?.focus();
      }
    });
  }

  connectedCallback() {
    this.#ro.observe(this.#btnsWrap);
    this.#ro.observe(this.#searchWrap);
  }

  disconnectedCallback() {
    this.#ro.disconnect();
  }

  // Full build: initial folder load, page change, folder switch, the
  // toolbar refresh. The post-sync path (sync below) reconciles instead of
  // rebuilding. The rows arrive ordered and paginated from the host
  // (list.mjs — list-order.mjs orders the folder before the page slices);
  // flat mode arrives pre-flattened (one pseudo-row per message).
  build(rows) {
    this.#rows = Array.isArray(rows) ? rows : [];
    this.#selected = new Set();
    this.#expanded = new Set();
    this.#lastChecked = null;
    this.#mode = 'ready';
    this.#message = '';
    this.busy(false);
    this.status('');
    // the filter query survives page changes and folder reloads; the checked
    // set is re-derived from it so selection == matches stays true. A folder
    // change clears it instead — the host calls clearFilter() from load().
    this.#applyFilter(this.#filter.value);
  }

  // Drop the selection filter without moving focus: the textbox, the one-shot
  // matching state and any matching selection all reset. Used by the toolbar
  // clear button, Esc, and the host when a different folder is opened.
  clearFilter() {
    this.#filter.value = '';
    this.#applyFilter('');
  }

  // Reconcile the list in place with a fresh folder snapshot — the sync /
  // delta path never rebuilds the view: rows whose data did not change keep
  // their DOM nodes (untouched threads are not even visited), flag updates
  // patch the affected row nodes, new rows are inserted at their visible
  // position, vanished ones leave the grid node by node. Selection/paging
  // (the user's, when no filter query is active), expansion and the scroll
  // position survive; no loading state is shown.
  sync(rows) {
    const next = Array.isArray(rows) ? rows : [];
    // composite presence keys (dir + uid): a folder view is single-dir, but
    // the identity stays folder-scoped end to end
    const present = new Set();
    for (const thread of next) {
      const dir = thread.dir ?? null;
      for (const uid of thread.uids) {
        present.add(keyOf(dir, uid));
      }
    }
    const gone = new Set();
    let goneDir = null;
    for (const thread of this.#rows) {
      const dir = thread.dir ?? null;
      goneDir ??= dir;
      for (const uid of thread.uids) {
        if (!present.has(keyOf(dir, uid))) {
          gone.add(Number(uid));
        }
      }
    }
    this.#selected = new Set([...this.#selected].filter(key => present.has(key)));
    const keys = new Set(next.map(thread => keyOf(thread.dir, thread.uids[0])));
    this.#expanded = new Set([...this.#expanded].filter(key => keys.has(key)));
    this.#rows = next;
    this.#mode = 'ready';
    this.#message = '';
    const scrollTop = this.scrollTop;
    // The checked set is the user's; it was already intersected with the
    // rows still present above. A sync must never re-derive it from the
    // filter query: doing so wiped the whole selection on every delta that
    // touched the folder (new mail, flags, moves) and unchecked the row
    // just opened via double-click, right after #selectOnly had checked it.
    // Filtering stays a one-shot "check the matches" action at typing time
    // (#applyFilter); the user's subsequent toggles remain authoritative.
    this.#syncDom();
    this.scrollTop = scrollTop;
    if (gone.size) {
      // the gone rows' folder rides along (folder mode only — sync is
      // search-guarded) so the preview pane closes the right cards
      this.dispatchEvent(new CustomEvent('email-gone', {
        detail: {dir: goneDir, uids: [...gone]},
        bubbles: true,
        composed: true
      }));
    }
  }

  // Keyed DOM reconciliation for the sync path: bring the grid's children
  // in line with #rows (+ expanded sub rows). Untouched rows keep
  // their DOM nodes (and the star pickers they host) — no recreation when
  // nothing changed, moves are plain insertBefore of existing nodes, and
  // only genuinely changed rows rebuild. #render() keeps the degenerate
  // outcomes: empty set, unread-only with no unread, or a non-ready grid.
  #syncDom() {
    if (this.#mode !== 'ready') {
      this.#render();
      return;
    }
    if (!this.#rows.length) {
      this.#render();
      return;
    }
    // ready with rows: the grid paints itself (sync may land right after
    // #render's empty state hid nothing but showed the status text)
    this.#status.hidden = true;
    const desired = [];
    for (const thread of this.#rows) {
      desired.push({thread, item: null});
      if (this.#expanded.has(keyOf(thread.dir, thread.uids[0]))) {
        const messages = this.#unreadOnly
          ? thread.messages.filter(item => !hasFlag(item.flags, '\\Seen'))
          : thread.messages;
        for (const item of messages) {
          desired.push({thread, item});
        }
      }
    }
    this.#syncDomRows(desired);
  }

  #syncDomRows(desired) {
    // the currently rendered rows, keyed the way the builders key them:
    // thread rows by data-key (uids[0]), message rows by data-uid — both
    // folder-scoped (search results can repeat a uid across folders)
    const have = new Map();
    for (const node of this.#grid.children) {
      have.set(domKeyOf(node), node);
    }
    const active = this.shadowRoot.activeElement?.closest?.('.row');
    const activeDir = active?.dataset.dir || null;
    const activeKey = active?.classList.contains('thread')
      ? active?.dataset.key ?? null
      : null;
    const activeUid = active && !active.classList.contains('thread')
      ? active?.dataset.uid ?? null
      : null;
    // leftover nodes that no desired row claims
    const spare = new Map(have);
    let cursor = this.#grid.firstChild;
    for (const d of desired) {
      const key = d.item
        ? 'm' + (d.thread.dir ?? '') + '\u0000' + d.item.uid
        : 't' + (d.thread.dir ?? '') + '\u0000' + d.thread.uids[0];
      let node = spare.get(key) ?? null;
      if (node) {
        spare.delete(key);
      }
      let consumed = false;
      if (!node) {
        node = d.item ? this.#msgRow(d.thread, d.item) : this.#threadRow(d.thread);
      }
      else if (!this.#rowIsCurrent(d, node)) {
        // visible content changed: rebuild just this row. When the row sits
        // on the insertion cursor itself, replaceWith already put the new
        // node at the walked position — consume it and move on.
        const rebuilt = d.item ? this.#msgRow(d.thread, d.item) : this.#threadRow(d.thread);
        const wasCursor = node === cursor;
        node.replaceWith(rebuilt);
        node = rebuilt;
        if (wasCursor) {
          consumed = true;
        }
      }
      if (consumed || node === cursor) {
        cursor = node ? node.nextSibling : null;
      }
      else {
        this.#grid.insertBefore(node, cursor);
      }
    }
    for (const node of spare.values()) {
      node.remove();
    }
    // focus restore: the #rerenderKeepingFocus contract without the rerender
    if (activeKey != null) {
      this.#findThreadRow(activeDir, activeKey)?.focus({preventScroll: true});
    }
    else if (activeUid != null) {
      this.#findSubRow(activeDir, activeUid)?.focus({preventScroll: true});
    }
    this.#updateActions();
  }

  // True when the node already renders exactly the row data: text, state
  // classes, star color, selection bits — everything #threadRow/#msgRow
  // would rebuild.
  #rowIsCurrent(d, node) {
    return d.item
      ? this.#msgRowCurrent(d.thread, d.item, node)
      : this.#threadRowCurrent(d.thread, node);
  }

  #threadRowCurrent(thread, node) {
    const unread = thread.unread > 0;
    const checked = this.#threadChecked(thread);
    const expanded = this.#expanded.has(keyOf(thread.dir, thread.uids[0]));
    const star = node.querySelector('.star');
    const tcount = node.querySelector('.tcount');
    return String(node.dataset.uids ?? '') === thread.uids.join(',')
      && node.classList.contains('unread') === unread
      && node.classList.contains('checked') === checked
      && node.classList.contains('expanded') === expanded
      && (star ? star.color === threadStarColor(thread.messages) : true)
      && (!tcount || tcount.textContent === thread.unread + '/' + thread.count)
      && node.querySelector('.sender')?.textContent === senderName(thread.from)
      && node.querySelector('.title')?.textContent === (thread.subject || '(no subject)')
      && node.querySelector('.date')?.textContent === formatDate(thread.date)
      && node.getAttribute('aria-selected') === String(checked);
  }

  #msgRowCurrent(thread, item, node) {
    const unread = !hasFlag(item.flags, '\\Seen');
    const checked = this.#selected.has(keyOf(thread.dir, item.uid));
    const failed = this.#failures.has(keyOf(thread.dir, item.uid));
    const star = node.querySelector('.star');
    return node.classList.contains('unread') === unread
      && node.classList.contains('checked') === checked
      && node.classList.contains('failed') === failed
      && (star ? star.color === starColorOf(item.flags) : true)
      && node.querySelector('.sender')?.textContent === senderName(item.from)
      && node.querySelector('.title')?.textContent === (item.subject || '(no subject)')
      && node.querySelector('.date')?.textContent === formatDate(item.date)
      && node.getAttribute('aria-selected') === String(checked);
  }

  // Active sort mode as shown in the toolbar select ("" = the folder's
  // natural conversation order). Ordering itself lives in the host
  // (list.mjs → list-order.mjs, folder-wide, before pagination) — the
  // component only mirrors the value and re-renders the page it is given;
  // persistence is the host's job via the "sort-changed" event.
  get sortMode() {
    return this.#sortMode;
  }

  set sortMode(mode) {
    this.#sortMode = SORT_MODES.includes(mode) ? mode : '';
    this.#sort.value = this.#sortMode;
    // no local re-render: the change event below reaches the host, which
    // re-orders folder-wide and rebuilds the page synchronously
  }

  // When on, the page arrives pre-filtered from the host (conversations
  // without unread mail are already gone); the view additionally shows only
  // the unread messages inside an expanded conversation. The toggle event
  // persists and re-renders through the host.
  get unreadOnly() {
    return this.#unreadOnly;
  }

  set unreadOnly(on) {
    const next = !!on;
    if (this.#unreadOnly === next) {
      return;
    }
    this.#unreadOnly = next;
    // no local re-render: the host re-filters the folder and rebuilds the
    // page synchronously when the event below lands
    this.dispatchEvent(new CustomEvent('unread-changed', {
      detail: {on: next},
      bubbles: true,
      composed: true
    }));
  }

  // Ask for a move destination with a modal folder picker.
  // dirs: [{name, delimiter, attrs}] as delivered by api.listDirs();
  // resolves the picked folder name, or null when cancelled. Mailboxes with
  // \NoSelect cannot receive mail and are omitted; the current folder is
  // disabled (moving onto itself would lose mail).
  askDestination(dirs, {current = null, count = 0} = {}) {
    // prompts from concurrent jobs queue up instead of resolving null
    const turn = this.#moveQueue.then(() => new Promise(resolve => {
      let list;
      if (this.#movePending) {
        resolve(null);
        return;
      }
      list = (Array.isArray(dirs) ? dirs : [])
        .filter(d => d && d.name && !hasFlag(d.attrs, '\\NoSelect'))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
      if (!list.length) {
        resolve(null);
        return;
      }
      this.#moveMessage.textContent = count
        ? 'Move ' + count + (count === 1 ? ' message' : ' messages') + ' to:'
        : 'Move messages to:';
      this.#moveTarget.replaceChildren(...list.map(dir => {
        const opt = document.createElement('option');
        opt.value = dir.name;
        opt.textContent = dir.name;
        if (dir.name === current) {
          opt.disabled = true;
          opt.textContent += ' (current)';
        }
        return opt;
      }));
      this.#moveTarget.value = list.find(d => d.name !== current)?.name ?? '';
      this.#movePending = resolve;
      this.#moveDialog.showModal();
      this.#moveTarget.focus();
    }));
    this.#moveQueue = turn.then(() => {}, () => {});
    return turn;
  }

  #settleMove(result) {
    const resolve = this.#movePending;
    if (!resolve) {
      return;
    }
    this.#movePending = null;
    if (this.#moveDialog.open) {
      this.#moveDialog.close();
    }
    resolve(typeof result === 'string' && result ? result : null);
    this.#grid?.focus({preventScroll: true});
  }

  // Ask what to do with the originals after a native save (the "Actions"
  // override ran without its delete checkbox). Resolves 'deleted' (the local
  // copies are purged from the maildir now — the sync engine replays the
  // removals as server purges at the next sync, behind sync's purge confirm),
  // 'move' (local move into the server's special folder, same replay) or
  // null when dismissed; the copies on disk stay untouched either way.
  // {move: false} hides the move choice (originals already sit in the
  // target folder, e.g. Trash pressed inside the trash).
  askAfterSave(count, label, {move = true} = {}) {
    // prompts from concurrent save jobs queue up instead of resolving null
    const turn = this.#afterSaveQueue.then(() => new Promise(resolve => {
      if (this.#afterSavePending) {
        resolve(null);
        return;
      }
      this.#afterSaveMessage.textContent =
        'Saved ' + count + (count === 1 ? ' message' : ' messages') + ' to disk.';
      this.#afterSaveSub.textContent =
        'What should happen to the original copies? "Delete" removes them from the maildir now ' +
        '(the server purge replays at the next sync); "Move" stages them into this server\u2019s ' +
        label + ' folder instead.';
      this.#afterSaveMove.textContent = 'Move to ' + label;
      this.#afterSaveMove.hidden = !move;
      this.#afterSavePending = resolve;
      this.#afterSaveDialog.showModal();
      (move ? this.#afterSaveMove : this.#afterSaveDialog.querySelector('.delete')).focus();
    }));
    this.#afterSaveQueue = turn.then(() => {}, () => {});
    return turn;
  }

  #settleAfterSave(result) {
    const resolve = this.#afterSavePending;
    if (!resolve) {
      return;
    }
    this.#afterSavePending = null;
    if (this.#afterSaveDialog.open) {
      this.#afterSaveDialog.close();
    }
    resolve(result === 'deleted' || result === 'move' ? result : null);
    this.#grid?.focus({preventScroll: true});
  }

  // Permanent-delete warning for Trash pressed inside the trash folder.
  // Resolves true (delete the local files) or false (cancelled).
  confirmPurge(count, label) {
    // prompts from concurrent purge jobs queue up instead of resolving false
    const turn = this.#purgeQueue.then(() => new Promise(resolve => {
      this.#purgeMessage.textContent =
        'Permanently delete ' + count + (count === 1 ? ' message' : ' messages') +
        ' from the ' + label + ' folder?';
      this.#purgePending = resolve;
      this.#purgeDialog.showModal();
      this.#purgeDialog.querySelector('.danger').focus();
    }));
    this.#purgeQueue = turn.then(() => {}, () => {});
    return turn;
  }

  #settlePurge(result) {
    const resolve = this.#purgePending;
    if (!resolve) {
      return;
    }
    this.#purgePending = null;
    if (this.#purgeDialog.open) {
      this.#purgeDialog.close();
    }
    this.#grid?.focus({preventScroll: true});
    resolve(result === true);
  }

  loading(message = 'Loading emails...') {
    this.#mode = 'loading';
    this.#message = String(message);
    this.#failures.clear();
    this.#render();
    this.#clearFilter.hidden = !this.#filter.value;
  }

  error(message) {
    this.#mode = 'error';
    this.#message = String(message ?? 'Something went wrong');
    this.#render();
    this.#clearFilter.hidden = !this.#filter.value;
  }

  // Error screen with a "Run Setup" offer instead of Retry: shown when the
  // folder load failed because there is no usable bridge (no remote ws
  // server configured and no native client) and the account list is empty,
  // so no account can be fixed either — exactly the condition the setup
  // popup fixes.
  setupNeeded(message) {
    this.#mode = 'setup';
    this.#message = String(message ?? 'Setup is not finished');
    this.#render();
    this.#clearFilter.hidden = !this.#filter.value;
  }

  busy(on) {
    const next = !!on;
    if (this.#busy === next) {
      return;
    }
    this.#busy = next;
    if (next) {
      this.#note.hidden = true;
    }
    this.#updateActions();
  }

  status(message, isError = false) {
    this.#note.textContent = message ? String(message) : '';
    this.#note.hidden = !message;
    this.#note.classList.toggle('error', !!isError);
  }

  setPager(pager) {
    this.#pager = pager && Number.isInteger(pager.page) && pager.pageSize > 0
      ? {page: pager.page, pageSize: pager.pageSize, total: Number(pager.total) || 0}
      : null;
    this.#updatePager();
  }

  // Header-indexing progress (header-index.mjs, via the host): a folder's
  // first read parses every message's header slice — on big folders that is
  // worth waiting for, so a non-dismissable dialog rides the parse. Small
  // totals stay invisible (the parse is over before it would matter); the
  // dialog opens at the first report that crosses PROGRESS_MIN and stays
  // until progressDone(). DOM writes are throttled — the final update
  // always lands.
  progress({done = 0, total = 0} = {}) {
    if (!(total >= PROGRESS_MIN)) {
      return;
    }
    const now = performance.now();
    if (!this.#progressShown) {
      this.#progressShown = true;
      this.#indexDialog.showModal();
    }
    else if (done < total && now - this.#progressAt < 50) {
      return;
    }
    this.#progressAt = now;
    this.#progressBar.max = total;
    this.#progressBar.value = Math.min(done, total);
    this.#progressCount.textContent = done + ' / ' + total;
  }

  progressDone() {
    if (this.#progressShown) {
      this.#progressShown = false;
      this.#indexDialog.close();
    }
  }

  #updatePager() {
    const info = this.#mode === 'ready' && this.#pager ? this.#pager : null;
    const pages = info ? Math.max(1, Math.ceil(info.total / info.pageSize)) : 1;
    this.#pagerEl.hidden = !info || info.total <= info.pageSize;
    this.#pageInfo.textContent = info ? (info.page + 1) + '/' + pages : '';
    this.#pageFirst.disabled = !info || info.page <= 0 || this.#busy;
    this.#pagePrev.disabled = !info || info.page <= 0 || this.#busy;
    this.#pageNext.disabled = !info || info.page + 1 >= pages || this.#busy;
    this.#pageLast.disabled = !info || info.page + 1 >= pages || this.#busy;
  }

  // When the action buttons need more than one row the toolbar is too narrow
  // for the horizontal search group, so it switches to a vertical layout
  // (sort select on top, match input below). Leaving stacked mode is checked
  // with the search back at its horizontal width, so the toggle cannot
  // oscillate at the width where the buttons just barely fit.
  #syncStacked() {
    const kids = [...this.#btnsWrap.children].filter(el => !el.hidden);
    const wrapped = kids.length > 1 && kids.some(el => el.offsetTop > kids[0].offsetTop + 1);
    if (wrapped) {
      if (!this.#stacked) {
        this.#stacked = true;
        this.#actions.classList.add('stacked');
      }
      return;
    }
    if (!this.#stacked) {
      return;
    }
    // buttons fit on one row while stacked; keep stacking only if they would
    // wrap again with the search back at its horizontal width
    this.#actions.classList.remove('stacked');
    if (kids.some(el => el.offsetTop > kids[0].offsetTop + 1)) {
      this.#actions.classList.add('stacked');
    }
    else {
      this.#stacked = false;
    }
  }

  applyFlags(dir, uids, addFlags, removeFlags) {
    const add = Array.isArray(addFlags) ? addFlags.map(String) : [];
    const remove = Array.isArray(removeFlags) ? removeFlags.map(String) : [];
    const wanted = new Set((Array.isArray(uids) ? uids : []).map(Number));
    const touchedByDir = new Map();
    for (const thread of this.#rows) {
      if ((thread.dir ?? null) !== (dir ?? null)) {
        continue;
      }
      let hit = false;
      for (const item of thread.messages) {
        if (!wanted.has(Number(item.uid))) {
          continue;
        }
        hit = true;
        const flags = new Set((Array.isArray(item.flags) ? item.flags : []).map(String));
        for (const flag of add) {
          flags.add(flag);
        }
        for (const flag of remove) {
          flags.delete(flag);
        }
        item.flags = [...flags];
      }
      if (!hit) {
        continue;
      }
      const touched = thread.messages.filter(m => wanted.has(Number(m.uid))).map(m => Number(m.uid));
      let list = touchedByDir.get(thread.dir ?? null);
      if (!list) {
        touchedByDir.set(thread.dir ?? null, list = []);
      }
      list.push(...touched);
      thread.unread = thread.messages.filter(m => !hasFlag(m.flags, '\\Seen')).length;
      thread.flagged = thread.messages.some(m => hasFlag(m.flags, '\\Flagged'));
      this.#syncThreadDom(thread);
    }
    if (touchedByDir.size && this.#unreadOnly) {
      // messages just marked read must drop out of the unread-only view at
      // once (and come back on rollback); #rows keeps them either way
      this.#rerenderKeepingFocus();
    }
    // one event per folder: the preview pane matches its cards by
    // (dir, uid), and a search selection can span folders
    for (const [touchedDir, uids] of touchedByDir) {
      this.dispatchEvent(new CustomEvent('flags-applied', {
        detail: {dir: touchedDir, uids},
        bubbles: true,
        composed: true
      }));
    }
  }

  #syncThreadDom(thread) {
    const dir = thread.dir ?? null;
    const key = thread.uids[0];
    const row = this.#findThreadRow(dir, key);
    if (row) {
      row.classList.toggle('unread', thread.unread > 0);
      const star = row.querySelector('.star');
      if (star) {
        star.color = threadStarColor(thread.messages);
      }
      const tcount = row.querySelector('.tcount');
      if (tcount && thread.count > 1) {
        tcount.textContent = thread.unread + '/' + thread.count;
        tcount.setAttribute('aria-label', thread.unread + ' unread of ' + thread.count + ' messages in conversation');
      }
    }
    for (const item of thread.messages) {
      const sub = this.#findSubRow(dir, item.uid);
      if (sub) {
        sub.classList.toggle('unread', !hasFlag(item.flags, '\\Seen'));
        const star = sub.querySelector('.star');
        if (star) {
          star.color = starColorOf(item.flags);
        }
      }
    }
  }

  // Row lookups by composite identity (folder + uid/key): search results
  // can render the same numeric uid for two different folders, so a
  // data-uid-only query could patch (or focus) the wrong folder's row.
  #findThreadRow(dir, key) {
    const wanted = String(key);
    for (const node of this.#grid.children) {
      if (node.classList.contains('thread') && node.dataset.key === wanted &&
          (node.dataset.dir ?? '') === (dir ?? '')) {
        return node;
      }
    }
    return null;
  }

  #findSubRow(dir, uid) {
    const wanted = String(Number(uid));
    for (const node of this.#grid.children) {
      if (node.classList.contains('sub') && node.dataset.uid === wanted &&
          (node.dataset.dir ?? '') === (dir ?? '')) {
        return node;
      }
    }
    return null;
  }

  isFlagged(dir, uid) {
    const item = this.#findMsg(dir, uid);
    return !!item && hasFlag(item.flags, '\\Flagged');
  }

  starColor(dir, uid) {
    const item = this.#findMsg(dir, uid);
    return item ? starColorOf(item.flags) : 0;
  }

  isRead(dir, uid) {
    const item = this.#findMsg(dir, uid);
    return !!item && hasFlag(item.flags, '\\Seen');
  }

  #findMsg(dir, uid) {
    const wanted = Number(uid);
    for (const thread of this.#rows) {
      if ((thread.dir ?? null) !== (dir ?? null)) {
        continue;
      }
      for (const item of thread.messages) {
        if (Number(item.uid) === wanted) {
          return item;
        }
      }
    }
    return null;
  }

  // Mark rows whose native save failed: the message stays visible (it is
  // still on the server) and gets tagged with the reason. `dir` scopes the
  // marker to the rows' own folder (search results can share uids).
  markRowError(dir, uids, message) {
    const wanted = (Array.isArray(uids) ? uids : []).map(Number);
    for (const uid of wanted) {
      this.#failures.set(keyOf(dir, uid), String(message ?? 'save failed'));
      const row = this.#findSubRow(dir, uid);
      if (row) {
        this.#applyFailure(row, dir, uid, false);
      }
    }
    // rows may be hidden (collapsed thread, unseen-only view): rebuild and
    // #msgRow re-applies the stored marker
    if (this.#mode === 'ready' && wanted.some(uid => !this.#findSubRow(dir, uid))) {
      this.#rerenderKeepingFocus();
    }
  }

  #applyFailure(row, dir, uid, fromRender) {
    const message = this.#failures.get(keyOf(dir, uid));
    if (message == null) {
      return;
    }
    row.classList.add('failed');
    if (!fromRender) {
      // rerender-safe: #msgRow also sets it for rows built later
      row.title = (row.title ? row.title + ' — ' : '') + 'Save failed: ' + message;
    }
    else {
      row.title = 'Save failed: ' + message;
    }
  }

  // The selected uids grouped by the folder their rows came from — one
  // {dir, uids} target per folder (all-folder search spans folders; a
  // folder view is trivially one group). Action and preview events carry
  // these targets so the host acts on every message in ITS OWN folder,
  // never in whichever folder the view happens to show.
  #selectedTargets() {
    const byDir = new Map();
    for (const thread of this.#rows) {
      const dir = thread.dir ?? null;
      const hit = thread.messages
        .filter(item => this.#selected.has(keyOf(dir, item.uid)))
        .map(item => Number(item.uid));
      if (!hit.length) {
        continue;
      }
      let list = byDir.get(dir);
      if (!list) {
        byDir.set(dir, list = []);
      }
      list.push(...hit);
    }
    return [...byDir].map(([dir, uids]) => ({dir, uids}));
  }

  #dispatchAction(action) {
    for (const {dir, uids} of this.#selectedTargets()) {
      this.dispatchEvent(new CustomEvent(action, {
        detail: {dir, uids},
        bubbles: true,
        composed: true
      }));
    }
  }

  // Replace the whole selection with exactly the given uids (of ONE folder —
  // #open previews a single thread): everything previously checked is
  // unchecked, the given uids are checked. Used by double-click/Enter so
  // the open/previewed email is also the only one selected.
  #selectOnly(thread, uids) {
    const dir = thread.dir ?? null;
    this.#selected = new Set((Array.isArray(uids) ? uids : []).map(uid => keyOf(dir, uid)));
    for (const row of this.#grid.querySelectorAll('.row')) {
      const rowDir = row.dataset.dir || null;
      const rowUids = row.classList.contains('thread')
        ? String(row.dataset.uids || '').split(',').filter(Boolean).map(Number)
        : (row.dataset.uid != null ? [Number(row.dataset.uid)] : []);
      const checked = rowUids.length > 0 && rowUids.every(uid => this.#selected.has(keyOf(rowDir, uid)));
      row.classList.toggle('checked', checked);
      row.setAttribute('aria-selected', String(checked));
      const input = row.querySelector('input');
      if (input) {
        input.checked = checked;
      }
    }
    this.status('');
    this.#updateActions();
  }

  // Open/preview: one or several messages (a whole conversation) as cards in
  // the preview pane. First the selection collapses to exactly these uids
  // (everything previously checked is unchecked), then the host marks them
  // read and shows them. The event carries the rows' own folder so the
  // bodies are read from the right place.
  #open(thread, uids) {
    this.#selectOnly(thread, uids);
    this.dispatchEvent(new CustomEvent('preview', {
      detail: {targets: [{dir: thread.dir ?? null, uids: uids.map(Number)}]},
      bubbles: true,
      composed: true
    }));
  }

  #toggleExpand(thread, row) {
    if (thread.count < 2) {
      return;
    }
    const key = keyOf(thread.dir, thread.uids[0]);
    if (this.#expanded.has(key)) {
      this.#expanded.delete(key);
    }
    else {
      this.#expanded.add(key);
    }
    row.classList.toggle('expanded', this.#expanded.has(key));
    row.setAttribute('aria-expanded', String(this.#expanded.has(key)));
    this.#render();
    const again = this.#findThreadRow(thread.dir ?? null, thread.uids[0]);
    again?.focus({preventScroll: true});
  }

  // Selection filter: one-shot "check the matches" — running it (at typing
  // time and from build()) replaces the selection with the rows matching the
  // query. It is NOT re-run by sync(): after the first derivation the checked
  // set is the user's, and a background reconcile must never re-derive it
  // (that deselected everything not matching, including the row just opened
  // by double-click). New rows arriving via sync render unchecked.
  // Terms are space-separated and all must match (AND), against the
  // decoded sender/subject of the thread or of any of its messages. A
  // matching thread selects the whole conversation; an empty query clears
  // the selection.
  #applyFilter(query) {
    this.#filterQuery = String(query ?? '');
    this.#clearFilter.hidden = !this.#filterQuery;
    if (this.#mode !== 'ready') {
      return;
    }
    const terms = this.#filterQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    this.#selected = new Set();
    if (terms.length) {
      for (const thread of this.#rows) {
        if (this.#threadMatches(thread, terms)) {
          const dir = thread.dir ?? null;
          for (const uid of thread.uids) {
            this.#selected.add(keyOf(dir, uid));
          }
        }
      }
    }
    this.#render();
  }

  #threadMatches(thread, terms) {
    const level = [thread.subject, thread.from];
    return terms.every(term => {
      if (level.some(t => this.#contains(t, term))) {
        return true;
      }
      // a message-level hit pulls in the whole conversation
      return thread.messages.some(m => this.#contains(m.subject, term) || this.#contains(m.from, term));
    });
  }

  #contains(text, term) {
    return !!text && String(text).toLowerCase().includes(term);
  }

  selectAll() {
    if (this.#mode !== 'ready') {
      return;
    }
    for (const thread of this.#rows) {
      const dir = thread.dir ?? null;
      for (const item of thread.messages) {
        this.#selected.add(keyOf(dir, item.uid));
      }
    }
    this.#lastChecked = null;
    this.#render();
    this.#updateActions();
  }

  // Toolbar select-all: acts on the rows currently visible (the whole page —
  // unread-only and flagged-on-top filtering happened host-side already).
  // Checking checks every visible message; unchecking (any click while some
  // are checked) clears the whole selection.
  #toggleAll() {
    if (this.#mode !== 'ready') {
      return;
    }
    const visible = this.#rows;
    const anyChecked = visible.some(thread =>
      thread.messages.some(item => this.#selected.has(keyOf(thread.dir, item.uid))));
    if (anyChecked) {
      this.#selected = new Set();
    }
    else {
      for (const thread of visible) {
        const dir = thread.dir ?? null;
        for (const item of thread.messages) {
          this.#selected.add(keyOf(dir, item.uid));
        }
      }
    }
    this.#lastChecked = null;
    this.#rerenderKeepingFocus();
    this.status('');
    this.#updateActions();
  }

  // Selected count over the visible rows; drives the toolbar checkbox.
  #visibleCheckedCount() {
    let n = 0;
    for (const thread of this.#rows) {
      const dir = thread.dir ?? null;
      for (const item of thread.messages) {
        if (this.#selected.has(keyOf(dir, item.uid))) {
          n++;
        }
      }
    }
    return n;
  }

  #updateActions() {
    const ready = this.#mode === 'ready';
    const count = this.#selected.size;
    // Action buttons stay enabled while background jobs run so the user can
    // chain more actions; only a not-ready list disables them now. `#busy`
    // still gates the pager during a folder load.
    const enabled = ready && count > 0;
    for (const button of this.#buttons) {
      button.disabled = !enabled;
    }
    this.#selectAll.hidden = !ready;
    if (ready) {
      const total = this.#rows.reduce((n, thread) => n + thread.messages.length, 0);
      const checkedCount = this.#visibleCheckedCount();
      this.#selectAll.checked = total > 0 && checkedCount === total;
      this.#selectAll.indeterminate = checkedCount > 0 && checkedCount < total;
    }
    else {
      this.#selectAll.checked = false;
      this.#selectAll.indeterminate = false;
    }
    this.#count.textContent = count
      ? count + ' selected'
      : 'No selection';
    this.#updatePager();
  }

  #render() {
    const ready = this.#mode === 'ready';
    this.#status.hidden = ready;
    this.#grid.hidden = !ready;
    if (!ready) {
      this.#status.classList.toggle('error', this.#mode === 'error');
      this.#retryButton.hidden = this.#mode !== 'error';
      this.#setupButton.hidden = this.#mode !== 'setup';
      this.#statusText.textContent = this.#message;
      this.#grid.replaceChildren();
      this.#updateActions();
      return;
    }
    if (!this.#rows.length) {
      this.#status.hidden = false;
      this.#status.classList.remove('error');
      this.#retryButton.hidden = true;
      this.#statusText.textContent = this.#unreadOnly ? 'No unread messages' : 'No messages';
      this.#grid.replaceChildren();
      this.#updateActions();
      return;
    }
    const nodes = [];
    for (const thread of this.#rows) {
      nodes.push(this.#threadRow(thread));
      if (this.#expanded.has(keyOf(thread.dir, thread.uids[0]))) {
        const messages = this.#unreadOnly
          ? thread.messages.filter(item => !hasFlag(item.flags, '\\Seen'))
          : thread.messages;
        for (const item of messages) {
          nodes.push(this.#msgRow(thread, item));
        }
      }
    }
    this.#grid.replaceChildren(...nodes);
    this.#updateActions();
  }

  // Re-render without losing keyboard focus: the row that had focus (thread
  // row by data-key, message row by data-uid) is focused again if it is
  // still part of the new rendering.
  #rerenderKeepingFocus() {
    const active = this.shadowRoot.activeElement?.closest?.('.row');
    const dir = active?.dataset.dir || null;
    const key = active?.dataset.key;
    const uid = active?.dataset.uid;
    this.#render();
    const again = key != null
      ? this.#findThreadRow(dir, key)
      : (uid != null ? this.#findSubRow(dir, uid) : null);
    again?.focus({preventScroll: true});
  }

  // Shift-click range: rows are in visible render order, so the range walks
  // the DOM between the anchor row (#lastChecked from the last plain click)
  // and the clicked row, applying the clicked row's resulting checked state
  // to every row in between (inclusive). Thread rows participate with their
  // whole conversation. Rows are matched by (folder, uid) — the anchor and
  // the clicked row may sit in different folders (all-folder search).
  #applyRange(anchorDir, uids, checked) {
    const anchor = this.#lastChecked;
    if (!anchor || !anchor.uids?.length) {
      return;
    }
    const rows = [...this.#grid.querySelectorAll('.row')];
    const rowUids = row => row.classList.contains('thread')
      ? String(row.dataset.uids || '').split(',').filter(Boolean).map(Number)
      : (row.dataset.uid != null ? [Number(row.dataset.uid)] : []);
    const has = (row, dir, uid) =>
      (row.dataset.dir || null) === (dir ?? null) && rowUids(row).includes(Number(uid));
    const a = rows.find(row => has(row, anchor.dir, anchor.uids[0]));
    const t = rows.find(row => has(row, anchorDir, uids[0]));
    if (!a || !t) {
      return;
    }
    let lo = rows.indexOf(a);
    let hi = rows.indexOf(t);
    if (lo > hi) {
      [lo, hi] = [hi, lo];
    }
    for (const row of rows.slice(lo, hi + 1)) {
      const rowDir = row.dataset.dir || null;
      const span = rowUids(row);
      if (checked) {
        for (const uid of span) {
          this.#selected.add(keyOf(rowDir, uid));
        }
      }
      else {
        for (const uid of span) {
          this.#selected.delete(keyOf(rowDir, uid));
        }
      }
    }
  }

  // Shared shift-click path for row and message toggles: applies the range,
  // re-renders so thread/sub checkboxes stay consistent, and moves the
  // anchor to the clicked row. Returns false when there is nothing to range
  // against (no anchor, or shift-clicking the anchor itself).
  #shiftToggle(dir, uids, checked) {
    const anchor = this.#lastChecked;
    if (!anchor || !anchor.uids?.length ||
        anchor.uids.length === uids.length &&
        anchor.uids.every((uid, i) => Number(uid) === Number(uids[i]))) {
      return false;
    }
    this.#applyRange(dir, uids, checked);
    this.#rerenderKeepingFocus();
    this.status('');
    this.#updateActions();
    return true;
  }

  #toggleUids(uids, input, row, shift = false) {
    const dir = row.dataset.dir || null;
    const checked = !uids.every(uid => this.#selected.has(keyOf(dir, uid)));
    if (shift && this.#shiftToggle(dir, uids, checked)) {
      return;
    }
    this.#lastChecked = {dir, uids: [...uids]};
    if (checked) {
      for (const uid of uids) {
        this.#selected.add(keyOf(dir, uid));
      }
    }
    else {
      for (const uid of uids) {
        this.#selected.delete(keyOf(dir, uid));
      }
    }
    input.checked = checked;
    row.classList.toggle('checked', checked);
    row.setAttribute('aria-selected', String(checked));
    this.#syncRowUids(dir, uids, checked);
    this.status('');
    this.#updateActions();
  }

  #syncRowUids(dir, uids, checked) {
    // check the sub-rows belonging to a thread toggle
    for (const uid of uids) {
      const row = this.#findSubRow(dir, uid);
      if (row) {
        row.classList.toggle('checked', checked);
        row.setAttribute('aria-selected', String(checked));
        row.querySelector('input').checked = checked;
      }
    }
  }

  #threadChecked(thread) {
    const dir = thread.dir ?? null;
    return thread.messages.length > 0 &&
      thread.messages.every(item => this.#selected.has(keyOf(dir, item.uid)));
  }

   #chevSvg() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5.5l7 6.5-7 6.5"/></svg>';
  }

  #threadRow(thread) {
    const expanded = this.#expanded.has(keyOf(thread.dir, thread.uids[0]));
    const unread = thread.unread > 0;
    const checked = this.#threadChecked(thread);
    const row = document.createElement('div');
    row.className = 'row thread' + (unread ? ' unread' : '') + (checked ? ' checked' : '') + (expanded ? ' expanded' : '');
    row.dataset.key = thread.uids[0];
    row.dataset.uids = thread.uids.join(',');
    row.dataset.dir = thread.dir ?? '';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-selected', String(checked));
    row.setAttribute('aria-label', senderName(thread.from) + ' - ' + (thread.subject || 'no subject'));

    const uids = thread.uids;
    const multi = thread.count > 1;
    if (multi) {
      row.setAttribute('aria-expanded', String(expanded));
    }

    const check = document.createElement('span');
    check.className = 'check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.setAttribute('aria-label', 'Select conversation');
    check.append(input);
    check.addEventListener('click', e => {
      e.stopPropagation();
      this.#lastShift = e.shiftKey;
    });
    input.addEventListener('change', () => this.#toggleUids(uids, input, row, this.#lastShift));

    const star = document.createElement('star-toggle');
    star.className = 'star';
    star.color = threadStarColor(thread.messages);
    star.addEventListener('star', e => {
      e.stopPropagation();
      this.dispatchEvent(new CustomEvent('star', {
        detail: {dir: thread.dir ?? null, uids: [...uids], color: e.detail.color},
        bubbles: true,
        composed: true
      }));
    });

    const tcount = document.createElement('span');
    if (multi) {
      tcount.className = 'tcount';
      tcount.textContent = thread.unread + '/' + thread.count;
      tcount.setAttribute('aria-label', thread.unread + ' unread of ' + thread.count + ' messages in conversation');
    }

    const chevSlot = document.createElement('span');
    chevSlot.className = 'chev-slot';
    let chev = null;
    if (multi) {
      chev = document.createElement('button');
      chev.type = 'button';
      chev.className = 'chev';
      chev.setAttribute('aria-label', expanded ? 'Collapse conversation' : 'Expand conversation');
      chev.innerHTML = this.#chevSvg();
      chev.addEventListener('click', e => {
        e.stopPropagation();
        this.#toggleExpand(thread, row);
      });
    }

    const sender = document.createElement('span');
    sender.className = 'sender';
    sender.textContent = senderName(thread.from);
    sender.title = sender.textContent;

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = thread.subject || '(no subject)';
    title.title = title.textContent;

    const date = document.createElement('span');
    date.className = 'date';
    date.textContent = formatDate(thread.date);

    row.append(check, star, tcount, chevSlot, sender, title, date);
    if (chev) {
      chevSlot.append(chev);
    }
    row.addEventListener('click', e => {
      this.#lastShift = e.shiftKey;
      this.#toggleUids(uids, input, row, this.#lastShift);
    });
    row.addEventListener('dblclick', e => {
      if (e.target.closest('.check, .star, .chev')) {
        return;
      }
      e.preventDefault();
      this.#open(thread, uids);
    });
    row.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.#open(thread, uids);
      }
      else if (e.key === ' ') {
        e.preventDefault();
        this.#lastShift = false;
        this.#toggleUids(uids, input, row, false);
      }
      else if (multi && e.key === 'ArrowRight' && !expanded) {
        e.preventDefault();
        this.#toggleExpand(thread, row);
      }
      else if (multi && e.key === 'ArrowLeft' && expanded) {
        e.preventDefault();
        this.#toggleExpand(thread, row);
      }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const rows = [...this.#grid.querySelectorAll('.row')];
        const next = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)];
        if (next) {
          next.focus();
        }
      }
    });
    return row;
  }

  #msgRow(thread, item) {
    const unread = !hasFlag(item.flags, '\\Seen');
    const checked = this.#selected.has(keyOf(thread.dir, item.uid));
    const failed = this.#failures.has(keyOf(thread.dir, item.uid));
    const row = document.createElement('div');
    row.className = 'row sub' + (unread ? ' unread' : '') + (checked ? ' checked' : '') + (failed ? ' failed' : '');
    row.dataset.uid = item.uid;
    row.dataset.dir = thread.dir ?? '';
    if (failed) {
      this.#applyFailure(row, thread.dir, item.uid, true);
    }
    row.tabIndex = 0;
    row.setAttribute('aria-selected', String(checked));
    row.setAttribute('aria-label', senderName(item.from) + ' - ' + (item.subject || 'no subject'));

    const check = document.createElement('span');
    check.className = 'check';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.setAttribute('aria-label', 'Select message');
    check.append(input);
    check.addEventListener('click', e => {
      e.stopPropagation();
      this.#lastShift = e.shiftKey;
    });
    input.addEventListener('change', () => this.#toggleMsg(thread, item, input, row, this.#lastShift));

    const star = document.createElement('star-toggle');
    star.className = 'star';
    star.color = starColorOf(item.flags);
    star.addEventListener('star', e => {
      e.stopPropagation();
      this.dispatchEvent(new CustomEvent('star', {
        detail: {dir: thread.dir ?? null, uids: [item.uid], color: e.detail.color},
        bubbles: true,
        composed: true
      }));
    });

    const tcountSlot = document.createElement('span');
    tcountSlot.className = 'tcount-slot';

    const indent = document.createElement('span');
    indent.className = 'chev-slot';

    const sender = document.createElement('span');
    sender.className = 'sender';
    sender.textContent = senderName(item.from);
    sender.title = sender.textContent;

    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = item.subject || '(no subject)';
    title.title = title.textContent;

    const date = document.createElement('span');
    date.className = 'date';
    date.textContent = formatDate(item.date);

    row.append(check, star, tcountSlot, indent, sender, title, date);
    row.addEventListener('click', e => {
      this.#lastShift = e.shiftKey;
      this.#toggleMsg(thread, item, input, row, this.#lastShift);
    });
    row.addEventListener('dblclick', e => {
      if (e.target.closest('.check, .star')) {
        return;
      }
      e.preventDefault();
      this.#open(thread, [item.uid]);
    });
    row.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.#open(thread, [item.uid]);
      }
      else if (e.key === ' ') {
        e.preventDefault();
        this.#lastShift = false;
        this.#toggleMsg(item, input, row, false);
      }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const rows = [...this.#grid.querySelectorAll('.row')];
        const next = rows[rows.indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1)];
        if (next) {
          next.focus();
        }
      }
    });
    return row;
  }

  #toggleMsg(thread, item, input, row, shift = false) {
    const dir = thread.dir ?? null;
    const key = keyOf(dir, item.uid);
    const checked = !this.#selected.has(key);
    if (shift && this.#shiftToggle(dir, [item.uid], checked)) {
      return;
    }
    this.#lastChecked = {dir, uids: [item.uid]};
    if (checked) {
      this.#selected.add(key);
    }
    else {
      this.#selected.delete(key);
    }
    input.checked = checked;
    row.classList.toggle('checked', checked);
    row.setAttribute('aria-selected', String(checked));
    // keep the parent thread's checkbox/checked state in sync
    const trow = this.#findThreadRow(dir, thread.uids[0]);
    if (trow) {
      const all = this.#threadChecked(thread);
      trow.classList.toggle('checked', all);
      trow.setAttribute('aria-selected', String(all));
      const tinput = trow.querySelector('input');
      if (tinput) {
        tinput.checked = all;
      }
    }
    this.status('');
    this.#updateActions();
  }
}

customElements.define('list-view', ListView);

export {senderName, formatDate, hasFlag};

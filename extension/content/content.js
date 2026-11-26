/* Cippi: content script.
   Owns the selection, the page-translation flow and the floating compose window.
   All network access is done in the background service worker. The UI lives in
   a shadow DOM so page styles never leak in. */
'use strict';

/* ------------------------------------------------------------------ */
/* Languages (plain names; the endpoint infers the target language).   */
/* ------------------------------------------------------------------ */
/* LANGUAGE_LIST is shared with the popup via content/languages.js */

const MAX_QUICK = 24;
const OVERLAY_WIDTH = 360;

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */
let lastSelection = null;   /* { text, editableRoot, range, start, end, kind } */
let lastSelectionAt = 0;
const SELECTION_TTL = 60000;
let overlayOpen = false;
let host = null;            /* fixed host element */
let root = null;            /* shadow root */
let ui = {};                /* element references while the overlay is open */
let draft = null;           /* the compose window's mutable state */
let cssCache = null;
let toastElRef = null;
let toastTimer = null;
let dropdownOpen = false;
let activeLang = null;

/* ------------------------------------------------------------------ */
/* Style injection (shadow DOM). Fonts load from the extension.        */
/* ------------------------------------------------------------------ */
async function getOverlayCSS() {
  if (cssCache) return cssCache;
  const base = chrome.runtime.getURL('styles/');
  const files = [
    base + 'tokens.css',
    base + 'components.css',
    chrome.runtime.getURL('content/overlay.css')
  ];
  let css = '';
  for (const url of files) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('Could not load style ' + url + '.');
    css += await res.text() + '\n';
  }
  /* The tokens are declared on :root, which matches nothing inside a shadow
     root. Re-point them at the host so var() resolves in the overlay. */
  css = css.replace(/:root\b/g, ':host');
  cssCache = css;
  return css;
}

/* @font-face is document-scoped, so the typefaces are linked into the page
   head once; the shadow CSS then uses the family names. */
function ensureFontStylesheet() {
  if (document.getElementById('cipy-fonts')) return;
  const link = document.createElement('link');
  link.id = 'cipy-fonts';
  link.rel = 'stylesheet';
  link.href = chrome.runtime.getURL('styles/fonts.css');
  (document.head || document.documentElement).appendChild(link);
}

async function ensureHost() {
  if (host && host.isConnected) return root;
  ensureFontStylesheet();
  host = document.createElement('div');
  host.id = 'cipy-host';
  host.style.cssText = 'position: fixed; left: 0; top: 0; z-index: 2147483647; pointer-events: none; font-family: Inter, "Segoe UI", system-ui, sans-serif; color: #e6e3de;';
  root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  try {
    style.textContent = await getOverlayCSS();
  } catch (e) {
    console.warn('[Cippi] overlay styles could not load:', e);
    style.textContent = ':host { font-family: Inter, "Segoe UI", system-ui, sans-serif; color: #e6e3de; }';
  }
  root.appendChild(style);
  document.body.appendChild(host);
  return root;
}

/* ------------------------------------------------------------------ */
/* Toast                                                               */
/* ------------------------------------------------------------------ */
function ensureToast() {
  if (toastElRef && toastElRef.isConnected) return toastElRef;
  toastElRef = document.createElement('div');
  toastElRef.className = 'tm-toast cipy-toast';
  toastElRef.setAttribute('role', 'status');
  root.appendChild(toastElRef);
  return toastElRef;
}

function hideToast() {
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  if (toastElRef) toastElRef.classList.remove('is-on', 'is-ok', 'is-error', 'has-action');
}

function showToast(msg, opts) {
  opts = opts || {};
  try {
    if (!root) { ensureHost().then(() => showToast(msg, opts)).catch(() => {}); return; }
    const el = ensureToast();
    hideToast();
    el.innerHTML = '';
    el.appendChild(document.createTextNode(msg));
    if (opts.undo) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cipy-toast-undo';
      btn.textContent = 'Undo';
      btn.addEventListener('click', () => {
        try { opts.undo(); } catch (e) {}
        hideToast();
      });
      el.appendChild(btn);
      el.classList.add('has-action');
    }
    if (opts.kind === 'ok') el.classList.add('is-ok');
    if (opts.kind === 'error') el.classList.add('is-error');
    el.classList.add('is-on');
    const timeout = opts.timeout == null ? 4500 : opts.timeout;
    if (timeout > 0) toastTimer = setTimeout(hideToast, timeout);
  } catch (e) { /* toasts are never fatal */ }
}

/* ------------------------------------------------------------------ */
/* Selection tracking                                                  */
/* ------------------------------------------------------------------ */
function findEditableRoot(range) {
  let node = range ? range.startContainer : null;
  if (!node) return null;
  let el = node.nodeType === 1 ? node : node.parentElement;
  while (el) {
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return el;
    if (tag === 'INPUT') {
      if (isTextField(el)) return el;
    }
    if (el.matches('[contenteditable]')) {
      const v = el.getAttribute('contenteditable');
      if (v !== 'false') return el;
    }
    el = el.parentElement;
  }
  return null;
}

function isTextField(el) {
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  return !/^(checkbox|radio|button|file|color|range|image|reset|submit|hidden)$/.test(type);
}

/* Chrome keeps the selection of an input or textarea out of the document
   selection, so window.getSelection() says nothing about it. Read it from the
   focused field instead. */
function fieldSelectionFor(el) {
  if (!el || (el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT')) return null;
  if (el.tagName === 'INPUT' && !isTextField(el)) return null;
  const start = el.selectionStart;
  const end = el.selectionEnd;
  if (start == null || end == null || end <= start) return null;
  const text = (el.value || '').slice(start, end);
  if (!text.trim()) return null;
  return { text: text, editableRoot: el, range: null, start: start, end: end, kind: 'field' };
}

function normalizeSelectionText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function selectionFresh() {
  return Boolean(lastSelection) && Date.now() - lastSelectionAt < SELECTION_TTL;
}

/* The live selection's range, but only when it still holds the expected text.
   Used to recover when the saved range went stale (page re-render) and to
   replace a range the page detached while its context menu was open. */
function liveRangeFor(text) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount < 1 || sel.isCollapsed) return null;
  const liveText = normalizeSelectionText(sel.toString());
  if (liveText !== normalizeSelectionText(text)) return null;
  return sel.getRangeAt(0).cloneRange();
}

/* Reads the selection as it is right now. Returns null when there is none. */
function readSelection() {
  const field = fieldSelectionFor(document.activeElement);
  if (field) return field;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount < 1 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const editableRoot = findEditableRoot(range);
  let text = '', start = null, end = null, kind;
  if (editableRoot) {
    const tag = editableRoot.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      start = editableRoot.selectionStart == null ? 0 : editableRoot.selectionStart;
      end = editableRoot.selectionEnd == null ? start : editableRoot.selectionEnd;
      text = editableRoot.value ? editableRoot.value.slice(start, end) : '';
      kind = 'field';
    } else {
      text = range.toString();
      kind = 'contenteditable';
    }
  } else {
    text = range.toString();
    kind = 'page';
  }
  if (!text || !text.trim()) return null;
  return {
    text: text,
    editableRoot: editableRoot,
    range: kind === 'field' ? null : range.cloneRange(),
    start: start,
    end: end,
    kind: kind
  };
}

function rememberSelection(rec) {
  lastSelection = rec;
  lastSelectionAt = Date.now();
}

function snapshotSelection() {
  if (overlayOpen) return;
  /* A collapsed selection does not clear the snapshot: opening the browser's
     context menu, or clicking one of its items, can collapse the page
     selection before our message arrives. A new selection replaces it, and
     the context menu's own selectionText is checked against it. */
  const rec = readSelection();
  if (rec) rememberSelection(rec);
}

document.addEventListener('selectionchange', snapshotSelection, true);
document.addEventListener('mouseup', snapshotSelection, true);
document.addEventListener('contextmenu', snapshotSelection, true);

/* Ctrl+Alt+Shift+C. Chrome refuses that chord as a manifest command: any
   suggested key mixing Ctrl and Alt is invalid (Ctrl+Alt is AltGr on
   Windows). It is read from the page instead, and only when text is
   selected, so a key that produces a character still works. */
function hotkeyHandler(e) {
  if (overlayOpen || e.repeat) return;
  if (!e.ctrlKey || !e.altKey || !e.shiftKey) return;
  if (e.code !== 'KeyC' && String(e.key || '').toLowerCase() !== 'c') return;
  const rec = readSelection();
  if (!rec) return;
  e.preventDefault();
  e.stopPropagation();
  rememberSelection(rec);
  if (rec.kind === 'page') translatePageSelection();
  else openOverlay();
}
document.addEventListener('keydown', hotkeyHandler, true);

/* Which selection does this click (or keypress) mean? Our own snapshot from
   the last selection event wins; the menu's selectionText is used to pick
   between candidates when it agrees, never to throw a good snapshot away.
   A keyboard shortcut arrives without selectionText, so it only counts when
   the page holds a selection at that moment. */
function resolveContextSelection(selectionText) {
  const expected = normalizeSelectionText(selectionText);
  if (!expected) {
    const live = readSelection();
    if (live) rememberSelection(live);
    return live;
  }
  const matches = (s) => Boolean(s) && normalizeSelectionText(s.text) === expected;
  if (matches(lastSelection)) return lastSelection;
  snapshotSelection();
  if (matches(lastSelection)) return lastSelection;
  if (selectionFresh() && lastSelection) {
    try {
      console.info('[Cippi] menu selection text did not match; using the captured selection.',
        { menu: expected.slice(0, 80), captured: normalizeSelectionText(lastSelection.text).slice(0, 80) });
    } catch (e) {}
    return lastSelection;
  }
  try {
    console.info('[Cippi] no selection found for the context menu.', {
      menu: expected.slice(0, 80),
      stored: lastSelection ? normalizeSelectionText(lastSelection.text).slice(0, 80) : null,
      fresh: selectionFresh()
    });
  } catch (e) {}
  return null;
}

/* ------------------------------------------------------------------ */
/* Page translation (replaces the selected text in place)               */
/* ------------------------------------------------------------------ */
async function translatePageSelection() {
  const sel = lastSelection;
  const range = sel ? (liveRangeFor(sel.text) || sel.range) : null;
  if (!sel || !range) { showToast('Select some text first.', { kind: 'error', timeout: 4500 }); return; }
  const saved = await chrome.storage.local.get(['settings']).catch(() => ({}));
  const lang = (saved.settings && saved.settings.defaultLanguage || '').trim();
  if (!lang) { showToast('Set a default target language in the Cippi popup first.', { kind: 'error', timeout: 6000 }); return; }

  showToast('Translating to ' + lang + '...', { timeout: 0 });
  const result = await chrome.runtime.sendMessage({
    type: 'cipy:request_translate',
    mode: 'page',
    text: sel.text,
    targetLanguage: lang,
    tone: null,
    soundNative: false
  }).catch(() => null);

  if (!result || !result.ok) {
    const err = result && result.error ? result.error : 'Could not translate.';
    showToast(err, { kind: 'error', timeout: 7000 });
    return;
  }
  try {
    const original = range.cloneContents();
    const node = document.createTextNode(result.text);
    range.deleteContents();
    range.insertNode(node);
    lastSelection = null;
    showToast('Translated to ' + lang + '.', { kind: 'ok', timeout: 0, undo: () => {
      try { node.parentNode && node.parentNode.replaceChild(original, node); } catch (e) {}
    } });
  } catch (e) {
    showToast('Could not place the translation on the page.', { kind: 'error', timeout: 6000 });
  }
}

/* ------------------------------------------------------------------ */
/* Compose window geometry                                              */
/* ------------------------------------------------------------------ */
function draftRect() {
  if (!draft) return null;
  if (draft.kind === 'field' && draft.editableRoot) {
    const rect = draft.editableRoot.getBoundingClientRect();
    return rect && (rect.width || rect.height) ? rect : null;
  }
  if (draft.kind === 'contenteditable' && draft.range) {
    const rects = Array.prototype.slice.call(draft.range.getClientRects());
    if (rects.length) return rects[rects.length - 1];
    const rect = draft.range.getBoundingClientRect();
    return rect && (rect.width || rect.height) ? rect : null;
  }
  return null;
}

function positionOverlay() {
  if (!overlayOpen || !ui.overlayEl) return;
  const r = draftRect();
  if (!r) return;
  const W = ui.overlayEl.offsetWidth || OVERLAY_WIDTH;
  const H = ui.overlayEl.offsetHeight || 240;
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  let top = r.top - H - 10;
  if (top < 8) top = r.bottom + 10;
  if (top + H > viewportH - 8) top = Math.max(8, viewportH - H - 8);
  const left = Math.min(Math.max(r.left, 8), Math.max(8, viewportW - W - 8));
  ui.overlayEl.style.left = left + 'px';
  ui.overlayEl.style.top = top + 'px';
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* ------------------------------------------------------------------ */
/* Compose window lifecycle                                            */
/* ------------------------------------------------------------------ */
async function openOverlay() {
  if (overlayOpen) return;
  if (!lastSelection || !lastSelection.editableRoot) { showToast('Select text in a text field first.', { kind: 'error', timeout: 4500 }); return; }

  try {
    await ensureHost();
  } catch (e) {
    showToast('Could not open the translation window.', { kind: 'error', timeout: 4500 });
    return;
  }

  const saved = await chrome.storage.local.get(['settings', 'quickLanguages']).catch(() => ({}));
  const defaultLang = (saved.settings && saved.settings.defaultLanguage || '').trim();

  draft = {
    text: lastSelection.text,
    editableRoot: lastSelection.editableRoot,
    range: lastSelection.kind === 'contenteditable'
      ? (liveRangeFor(lastSelection.text) || lastSelection.range)
      : lastSelection.range,
    start: lastSelection.start,
    end: lastSelection.end,
    kind: lastSelection.kind,
    language: defaultLang,
    tone: null,
    soundNative: false,
    quickLanguages: Array.isArray(saved.quickLanguages) ? saved.quickLanguages.slice() : [],
    translation: null,
    backTranslation: null,
    backStatus: 'idle',
    attempt: 0,
    runId: 0,
    status: 'idle'
  };

  buildOverlay();
  overlayOpen = true;
  closeDropdown();
  syncQuickRow();
  syncNative();
  syncToneRow();
  setStatus(null);
  document.addEventListener('mousedown', outsideClickHandler, true);
  document.addEventListener('keydown', globalEscHandler, true);
  window.addEventListener('scroll', positionOverlay, true);
  window.addEventListener('resize', positionOverlay, true);
  positionOverlay();
  ui.langInput.focus();
  if (draft.language) ui.langInput.setSelectionRange(draft.language.length, draft.language.length);
}

function closeOverlay() {
  overlayOpen = false;
  document.removeEventListener('mousedown', outsideClickHandler, true);
  document.removeEventListener('keydown', globalEscHandler, true);
  window.removeEventListener('scroll', positionOverlay, true);
  window.removeEventListener('resize', positionOverlay, true);
  if (ui.overlayEl) ui.overlayEl.remove();
  ui = {};
  draft = null;
  dropdownOpen = false;
  activeLang = null;
}

function outsideClickHandler(e) {
  if (!overlayOpen) return;
  const path = e.composedPath ? e.composedPath() : [];
  if (path.indexOf(root) !== -1) return;
  closeOverlay();
}

function globalEscHandler(e) {
  if (e.key !== 'Escape') return;
  if (dropdownOpen) { closeDropdown(); return; }
  closeOverlay();
}

function buildOverlay() {
  if (ui.overlayEl) ui.overlayEl.remove();
  const overlay = document.createElement('div');
  overlay.className = 'cipy-overlay is-open';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', 'Cippi translate');
  overlay.innerHTML = [
    '<div class="cipy-overlay-head">',
    '  <span class="cipy-eyebrow">Cippi · Translate</span>',
    '  <button class="cipy-close" type="button" data-action="close" aria-label="Close">×</button>',
    '</div>',
    '<div class="cipy-quick-row" role="list" aria-label="Quick languages"></div>',
    '<div class="cipy-lang-field">',
    '  <label class="tm-label" for="cipy-lang-input">Language</label>',
    '  <div class="cipy-combo">',
    '    <input class="tm-input cipy-combo-input" id="cipy-lang-input" type="text" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="cipy-lang-list" autocomplete="off" spellcheck="false" placeholder="Start typing a language">',
    '    <span class="cipy-combo-chev" aria-hidden="true">▾</span>',
    '    <div class="cipy-combo-list" id="cipy-lang-list" role="listbox" aria-label="Language suggestions" hidden></div>',
    '  </div>',
    '</div>',
    '<div class="cipy-tone-row" role="group" aria-label="Tone">',
    '  <button class="cipy-tone-btn" type="button" data-action="tone" data-tone="formal" aria-pressed="false">Formal</button>',
    '  <button class="cipy-tone-btn" type="button" data-action="tone" data-tone="technical" aria-pressed="false">Technical</button>',
    '  <button class="cipy-tone-btn" type="button" data-action="tone" data-tone="casual" aria-pressed="false">Casual</button>',
    '  <span class="cipy-native-wrap">',
    '    <button class="tm-switch cipy-native-switch" type="button" role="switch" aria-checked="false" data-action="native">',
    '      <span class="tm-switch-track"><span class="tm-switch-knob"></span></span>',
    '      <span class="tm-switch-label">Sound Native</span>',
    '    </button>',
    '  </span>',
    '</div>',
    '<div class="cipy-translate-wrap">',
    '  <button class="tm-btn tm-btn--primary cipy-translate" type="button" data-action="translate">Translate</button>',
    '</div>',
    '<div class="cipy-status" hidden></div>',
    '<div class="cipy-result" hidden>',
    '  <div class="cipy-result-head"><span class="cipy-eyebrow">Translation</span></div>',
    '  <div class="cipy-result-body"></div>',
    '  <div class="cipy-back">',
    '    <div class="cipy-back-head"><span class="cipy-eyebrow">Back translation</span></div>',
    '    <div class="cipy-back-body" hidden></div>',
    '    <div class="cipy-back-status" hidden></div>',
    '  </div>',
    '  <div class="cipy-result-actions">',
    '    <button class="tm-btn tm-btn--primary" type="button" data-action="insert">Insert</button>',
    '    <button class="tm-btn" type="button" data-action="copy">Copy</button>',
    '    <button class="tm-btn" type="button" data-action="regenerate">Regenerate</button>',
    '  </div>',
    '</div>'
  ].join('');
  root.appendChild(overlay);

  ui.overlayEl = overlay;
  ui.quickRow = overlay.querySelector('.cipy-quick-row');
  ui.langInput = overlay.querySelector('.cipy-combo-input');
  ui.langList = overlay.querySelector('.cipy-combo-list');
  ui.toneBtns = Array.prototype.slice.call(overlay.querySelectorAll('.cipy-tone-btn'));
  ui.native = overlay.querySelector('.cipy-native-switch');
  ui.translateBtn = overlay.querySelector('.cipy-translate');
  ui.status = overlay.querySelector('.cipy-status');
  ui.result = overlay.querySelector('.cipy-result');
  ui.resultBody = overlay.querySelector('.cipy-result-body');
  ui.backBody = overlay.querySelector('.cipy-back-body');
  ui.backStatus = overlay.querySelector('.cipy-back-status');
  ui.langInput.value = draft.language || '';

  overlay.addEventListener('click', handleOverlayClick);
  overlay.addEventListener('mousedown', handleOverlayMousedown);
  ui.langInput.addEventListener('input', handleLangInput);
  ui.langInput.addEventListener('focus', handleLangFocus);
  ui.langInput.addEventListener('blur', handleLangBlur);
  ui.langInput.addEventListener('keydown', handleLangKeydown);
  ui.quickRow.addEventListener('wheel', handleQuickRowWheel, { passive: false });
}

/* ------------------------------------------------------------------ */
/* Overlay interactions                                                */
/* ------------------------------------------------------------------ */
function handleOverlayMousedown(e) {
  /* Nothing is prevented inside the combo: the language input must be able
     to take focus from a plain click. Anywhere else, the dropdown closes. */
  if (e.target.closest('.cipy-combo')) return;
  if (dropdownOpen) closeDropdown();
}

function handleOverlayClick(e) {
  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;
  const action = actionEl.getAttribute('data-action');

  if (action === 'close') { closeOverlay(); return; }
  if (action === 'tone') {
    draft.tone = actionEl.getAttribute('data-tone');
    syncToneRow();
    if (draft.status === 'done') resetResult();
    return;
  }
  if (action === 'native') {
    draft.soundNative = !draft.soundNative;
    syncNative();
    if (draft.status === 'done') resetResult();
    return;
  }
  if (action === 'translate') { doTranslate(); return; }
  if (action === 'regenerate') { regenerateTranslation(); return; }
  if (action === 'insert') { insertTranslation(); return; }
  if (action === 'copy') { copyTranslation(actionEl); return; }
  if (action === 'quick') { setLanguage(actionEl.getAttribute('data-lang')); return; }
  if (action === 'quick-remove') { removeQuickLanguage(actionEl.getAttribute('data-lang')); return; }
  if (action === 'quick-add') { ui.langInput.focus(); openDropdown(); syncDropdown(); return; }
  if (action === 'pick') { setLanguage(actionEl.getAttribute('data-lang')); return; }
  if (action === 'save-quick') { saveQuickLanguage(actionEl.getAttribute('data-lang')); return; }
}

function handleLangInput() {
  draft.language = ui.langInput.value;
  activeLang = null;
  syncDropdown();
  if (draft.status === 'done') resetResult();
}

function handleLangFocus() {
  syncDropdown();
}

function handleLangBlur(e) {
  /* Focus moving within the overlay (to Add, a suggestion or a tone pill)
     must not close the dropdown: the click handler reopens it or acts. */
  if (e.relatedTarget && root.contains(e.relatedTarget)) return;
  setTimeout(() => {
    if (!ui.langInput || !ui.langInput.isConnected) return;
    if (root.activeElement === ui.langInput) return;
    closeDropdown();
  }, 120);
}

function handleLangKeydown(e) {
  if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); return; }
  if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); return; }
  if (e.key === 'Enter') {
    e.preventDefault();
    const q = (ui.langInput.value || '').trim();
    if (activeLang) setLanguage(activeLang);
    else if (q) setLanguage(q);
    return;
  }
  if (e.key === 'Tab') { closeDropdown(); return; }
}

function moveActive(delta) {
  const rows = Array.prototype.slice.call(ui.langList.querySelectorAll('.cipy-combo-row'));
  if (!rows.length) return;
  let idx = rows.findIndex(r => r.classList.contains('is-active'));
  idx = idx < 0 ? (delta > 0 ? 0 : rows.length - 1) : (idx + delta + rows.length) % rows.length;
  rows.forEach((r, i) => r.classList.toggle('is-active', i === idx));
  activeLang = rows[idx].getAttribute('data-lang');
  rows[idx].scrollIntoView({ block: 'nearest' });
}

function openDropdown() {
  dropdownOpen = true;
  ui.langList.hidden = false;
  ui.langList.classList.add('is-open');
  ui.langInput.setAttribute('aria-expanded', 'true');
}

function closeDropdown() {
  if (!ui.langList) return;
  dropdownOpen = false;
  ui.langList.hidden = true;
  ui.langList.classList.remove('is-open');
  ui.langInput.setAttribute('aria-expanded', 'false');
}

function syncDropdown() {
  const q = (ui.langInput.value || '').trim();
  const ql = q.toLowerCase();
  const rows = [];
  if (q) {
    const matches = LANGUAGE_LIST.filter(l => l.toLowerCase().indexOf(ql) !== -1).slice(0, 7);
    const isExact = LANGUAGE_LIST.some(l => l.toLowerCase() === ql);
    matches.forEach(l => rows.push({ lang: l }));
    if (!isExact) rows.push({ lang: q, custom: true });
  } else {
    LANGUAGE_LIST.slice(0, 7).forEach(l => rows.push({ lang: l }));
  }
  ui.langList.innerHTML = '';
  if (!rows.length) { closeDropdown(); return; }
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'cipy-combo-row';
    row.setAttribute('data-lang', r.lang);
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(r.lang === (draft.language || '')));
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'cipy-combo-pick';
    pick.dataset.action = 'pick';
    pick.dataset.lang = r.lang;
    pick.innerHTML = '<span class="cipy-combo-name">' + escapeHtml(r.custom ? 'Use "' + r.lang + '"' : r.lang) + '</span>';
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'cipy-combo-add';
    add.dataset.action = 'save-quick';
    add.dataset.lang = r.lang;
    add.title = 'Add to quick languages';
    add.setAttribute('aria-label', 'Add ' + r.lang + ' to quick languages');
    add.textContent = '+';
    row.appendChild(pick);
    row.appendChild(add);
    ui.langList.appendChild(row);
  }
  openDropdown();
}

function setLanguage(lang) {
  lang = (lang || '').trim();
  if (!lang) return;
  draft.language = lang;
  ui.langInput.value = lang;
  activeLang = null;
  closeDropdown();
  /* Picking a language ends the search: the field gives up focus so the
     suggestion list does not reopen (focus would call syncDropdown again). */
  if (root.activeElement === ui.langInput) ui.langInput.blur();
  syncQuickRow();
  if (draft.status === 'done') resetResult();
}

function saveQuickLanguage(lang) {
  lang = (lang || '').trim();
  if (!lang) return;
  if (draft.quickLanguages.indexOf(lang) === -1) {
    draft.quickLanguages = [lang].concat(draft.quickLanguages).slice(0, MAX_QUICK);
    try { chrome.storage.local.set({ quickLanguages: draft.quickLanguages }); } catch (e) {}
  }
  syncQuickRow();
  syncDropdown();
  ui.langInput.focus();
}

function removeQuickLanguage(lang) {
  draft.quickLanguages = draft.quickLanguages.filter(l => l !== lang);
  try { chrome.storage.local.set({ quickLanguages: draft.quickLanguages }); } catch (e) {}
  syncQuickRow();
  syncDropdown();
  ui.langInput.focus();
}

/* ------------------------------------------------------------------ */
/* Quick languages / tones / native toggle                              */
/* ------------------------------------------------------------------ */
function syncQuickRow() {
  ui.quickRow.innerHTML = '';
  for (const lang of draft.quickLanguages) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'cipy-quick-chip';
    chip.dataset.action = 'quick';
    chip.dataset.lang = lang;
    chip.setAttribute('aria-pressed', String((draft.language || '') === lang));
    chip.title = 'Set as the target language';
    const name = document.createElement('span');
    name.className = 'cipy-quick-name';
    name.textContent = lang;
    const x = document.createElement('span');
    x.className = 'cipy-quick-x';
    x.dataset.action = 'quick-remove';
    x.dataset.lang = lang;
    x.setAttribute('aria-label', 'Remove ' + lang + ' from quick languages');
    x.textContent = '×';
    chip.appendChild(name);
    chip.appendChild(x);
    ui.quickRow.appendChild(chip);
  }
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'cipy-quick-add';
  add.dataset.action = 'quick-add';
  add.textContent = '+ Add';
  add.title = 'Add a language to your quick list';
  ui.quickRow.appendChild(add);
}

function handleQuickRowWheel(e) {
  if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
    e.preventDefault();
    ui.quickRow.scrollLeft += e.deltaY;
  }
}

function syncToneRow() {
  ui.toneBtns.forEach(b => {
    const pressed = draft.tone && b.getAttribute('data-tone') === draft.tone ? 'true' : 'false';
    b.setAttribute('aria-pressed', pressed);
  });
  const ready = Boolean(draft.tone);
  ui.translateBtn.disabled = !ready;
  ui.translateBtn.setAttribute('aria-disabled', String(!ready));
}

function syncNative() {
  ui.native.setAttribute('aria-checked', String(Boolean(draft.soundNative)));
}

function setStatus(msg, isError) {
  if (!ui.status) return;
  if (!msg) { ui.status.hidden = true; ui.status.textContent = ''; ui.status.className = 'cipy-status'; return; }
  ui.status.hidden = false;
  ui.status.textContent = msg;
  ui.status.className = 'cipy-status ' + (isError ? 'is-error' : 'is-info');
}

function resetResult() {
  if (ui.result) { ui.result.classList.remove('is-open'); ui.result.hidden = true; }
  if (ui.resultBody) ui.resultBody.textContent = '';
  clearBack();
  draft.translation = null;
  draft.attempt = 0;
  draft.status = 'idle';
  if (ui.translateBtn) { ui.translateBtn.textContent = 'Translate'; ui.translateBtn.disabled = !draft.tone; }
  setStatus(null);
}

function setBackStatus(msg, isError) {
  if (!ui.backStatus) return;
  if (!msg) { ui.backStatus.hidden = true; ui.backStatus.textContent = ''; ui.backStatus.className = 'cipy-back-status'; return; }
  ui.backStatus.hidden = false;
  ui.backStatus.textContent = msg;
  ui.backStatus.className = 'cipy-back-status ' + (isError ? 'is-error' : 'is-info');
}

function clearBack() {
  if (ui.backBody) { ui.backBody.textContent = ''; ui.backBody.hidden = true; }
  setBackStatus(null, false);
  if (draft) { draft.backTranslation = null; draft.backStatus = 'idle'; }
}

/* ------------------------------------------------------------------ */
/* Translation (compose flow)                                         */
/* ------------------------------------------------------------------ */
function regenerateTranslation() {
  if (!draft || draft.status === 'loading') return;
  draft.attempt += 1;
  doTranslate();
}

async function doTranslate() {
  if (!draft.tone) { setStatus('Pick a tone first.', true); return; }
  const lang = (ui.langInput.value || '').trim();
  if (!lang) { setStatus('Set a target language first.', true); ui.langInput.focus(); return; }
  draft.language = lang;
  draft.status = 'loading';
  const runId = ++draft.runId;
  setStatus('Translating...', false);
  if (ui.result) { ui.result.classList.remove('is-open'); ui.result.hidden = true; }
  if (ui.resultBody) ui.resultBody.textContent = '';
  clearBack();
  ui.translateBtn.disabled = true;
  ui.translateBtn.textContent = 'Translating...';
  try {
    const result = await chrome.runtime.sendMessage({
      type: 'cipy:request_translate',
      mode: 'compose',
      text: draft.text,
      targetLanguage: lang,
      tone: draft.tone,
      soundNative: draft.soundNative === true,
      attempt: draft.attempt
    });
    if (!draft || draft.runId !== runId) return;
    if (!result || !result.ok) {
      const err = (result && result.error) || 'Could not translate.';
      draft.status = 'error';
      setStatus(err, true);
      ui.translateBtn.textContent = 'Translate';
      ui.translateBtn.disabled = !draft.tone;
      return;
    }
    draft.translation = result.text;
    draft.status = 'done';
    ui.resultBody.textContent = result.text;
    ui.result.hidden = false;
    ui.result.classList.add('is-open');
    setStatus(null);
    ui.translateBtn.textContent = 'Translate';
    ui.translateBtn.disabled = false;
    positionOverlay();
    requestBackTranslation(runId, result.text);
  } catch (e) {
    if (!draft || draft.runId !== runId) return;
    draft.status = 'error';
    setStatus(String(e && e.message ? e.message : e), true);
    ui.translateBtn.textContent = 'Translate';
    ui.translateBtn.disabled = !draft.tone;
  }
}

/* A second, non-blocking request: the translation read back in the
   original language, so the reader can check nothing shifted. */
async function requestBackTranslation(runId, translation) {
  if (!draft || draft.runId !== runId) return;
  draft.backStatus = 'loading';
  setBackStatus('Translating back to check the meaning...', false);
  let result = null;
  try {
    result = await chrome.runtime.sendMessage({
      type: 'cipy:request_translate',
      mode: 'back',
      text: translation,
      original: draft.text
    });
  } catch (e) {
    result = null;
  }
  if (!draft || draft.runId !== runId) return;
  if (!result || !result.ok) {
    draft.backStatus = 'error';
    setBackStatus('Could not translate back. The translation above is still ready to insert.', true);
    positionOverlay();
    return;
  }
  draft.backStatus = 'done';
  draft.backTranslation = result.text;
  ui.backBody.textContent = result.text;
  ui.backBody.hidden = false;
  setBackStatus(null, false);
  positionOverlay();
}

function dispatchInput(el) {
  if (!el) return;
  try {
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: 'x' }));
  } catch (e) {
    try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e2) {}
  }
}

function insertTranslation() {
  if (!draft || !draft.translation) return;
  let applied = false;
  try {
    if (draft.kind === 'field' && draft.editableRoot) {
      const el = draft.editableRoot;
      const before = el.value.slice(0, draft.start);
      const after = el.value.slice(draft.end);
      el.value = before + draft.translation + after;
      const pos = draft.start + draft.translation.length;
      try { el.setSelectionRange(pos, pos); } catch (e) {}
      el.focus();
      dispatchInput(el);
      applied = true;
    } else if (draft.kind === 'contenteditable' && draft.range) {
      const range = draft.range;
      range.deleteContents();
      const node = document.createTextNode(draft.translation);
      range.insertNode(node);
      range.setStartAfter(node);
      range.setEndAfter(node);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      if (draft.editableRoot) draft.editableRoot.focus();
      dispatchInput(draft.editableRoot);
      applied = true;
    }
  } catch (e) { applied = false; }

  closeOverlay();
  lastSelection = null;
  if (!applied) {
    showToast('Could not place the translation. Select your text again and try once more.', { kind: 'error', timeout: 6000 });
  }
}

function copyTranslation(btn) {
  if (!draft || !draft.translation) return;
  navigator.clipboard.writeText(draft.translation).then(() => {
    const label = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => { if (btn.isConnected) btn.textContent = label; }, 1500);
  }).catch(() => {
    showToast('Copy failed. You can select and copy the translation text instead.', { kind: 'error', timeout: 5000 });
  });
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'cipy:contextmenu') return false;
  if (overlayOpen) return false;
  const sel = resolveContextSelection(msg.selectionText);
  if (!sel) {
    /* Every frame gets the message; only the one holding the selection can
       act. A frame without it stays quiet instead of toasting over the page. */
    if (window === window.top) showToast('Select some text first.', { kind: 'error', timeout: 4500 });
    return false;
  }
  lastSelection = sel;
  if (sel.kind === 'page') { translatePageSelection(); return false; }
  openOverlay();
  return false;
});

try {
  console.info('[Cippi] content script ' + chrome.runtime.getManifest().version + ' ready');
} catch (e) {}

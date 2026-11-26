/* End-to-end check of the extension in a real Chromium, driven by CDP.
   It loads extension/ unpacked, serves a test page and a fake chat
   completions endpoint, then drives the content script's own functions:
   selection capture, the page flow with undo, the compose window, back
   translation, Regenerate and Insert. Screenshots land in the temp folder.

   Usage: node scripts/test_in_browser.js
   Needs Node 22 or newer (global WebSocket) and a Chromium build that still
   honours --load-extension. Google Chrome branded builds ignore it and
   --disable-extensions-except, so the script looks for Playwright's Chromium
   first. Override with CHROME_PATH=/path/to/chrome(.exe). */
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const OUT = path.join(os.tmpdir(), 'cippi-browser-test');
const PROFILE = path.join(OUT, 'profile');
const PAGE_PORT = 8788;
const API_PORT = 8899;
const DBG_PORT = 9333;

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [];
  const pw = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
  if (fs.existsSync(pw)) {
    for (const dir of fs.readdirSync(pw).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
      for (const sub of ['chrome-win64', 'chrome-win', 'chrome-linux', 'chrome-mac']) {
        const exe = path.join(pw, dir, sub, sub.startsWith('chrome-mac') ? 'Chromium.app/Contents/MacOS/Chromium' : 'chrome.exe');
        if (fs.existsSync(exe)) candidates.push(exe);
      }
    }
  }
  candidates.push('C:/Program Files/Google/Chrome/Application/chrome.exe');
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) throw new Error('No Chromium build found. Set CHROME_PATH.');
  if (/Google\/Chrome/i.test(found)) {
    console.warn('Warning: branded Chrome ignores --load-extension; set CHROME_PATH to a Chromium build.');
  }
  return found;
}

const pageHtml = `<!doctype html><meta charset="utf-8"><title>Cippi test</title>
<body style="margin:0;padding:40px;font:16px/1.6 sans-serif;background:#0b0b0b;color:#ddd">
<p id="p" style="max-width:560px">the quick brown fox jumps over the lazy dog</p>
<textarea id="ta" style="display:block;width:520px;height:80px;margin-top:24px">Hello there, this is a test sentence.</textarea>
<input id="inp" value="Translate this sentence please." style="display:block;width:520px;margin-top:12px">
</body>`;

const results = [];
const prompts = [];
function check(name, cond, detail) {
  results.push({ name, ok: Boolean(cond) });
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (cond ? '' : '  :: ' + String(detail).slice(0, 400)));
}

const pageServer = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pageHtml);
});

let servedModels = ['fake-model-a', 'fake-model-b'];

const apiServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.method === 'GET' && /\/models$/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: servedModels.map((id) => ({ id })) }));
      return;
    }
    let data = {};
    try { data = JSON.parse(body); } catch (e) {}
    const messages = data.messages || [];
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    prompts.push({ system, user });
    const back = /back into the language/i.test(system);
    const reply = back ? 'Hello there, this is a test sentence.' : 'Hallo, dies ist ein Test-Satz.';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  });
});

const listen = (server, port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

async function main() {
  if (typeof WebSocket !== 'function') throw new Error('Node 22 or newer is needed (global WebSocket).');
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  await listen(pageServer, PAGE_PORT);
  await listen(apiServer, API_PORT);

  const chrome = spawn(findChrome(), [
    '--headless=new',
    '--remote-debugging-port=' + DBG_PORT,
    '--user-data-dir=' + PROFILE,
    '--load-extension=' + EXT,
    '--disable-extensions-except=' + EXT,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,900',
    'about:blank'
  ], { stdio: 'ignore' });

  const cleanup = () => {
    try { chrome.kill(); } catch (e) {}
    pageServer.close();
    apiServer.close();
  };

  try {
    let targets = null;
    for (let i = 0; i < 60; i += 1) {
      try { targets = await getJson('http://127.0.0.1:' + DBG_PORT + '/json/list'); } catch (e) { targets = null; }
      if (targets && targets.length) break;
      await sleep(250);
    }
    if (!targets || !targets.length) throw new Error('Chrome debugging endpoint never came up');
    const pageTarget = targets.find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('no page target');

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let nextId = 1;
    const pending = new Map();
    const contexts = new Map();
    const listeners = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.executionContextCreated') contexts.set(msg.params.context.id, msg.params.context);
      if (msg.method === 'Runtime.executionContextDestroyed') contexts.delete(msg.params.executionContextId);
      listeners.forEach((fn) => fn(msg));
    };
    const send = (method, params) => {
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params: params || {} }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    };
    const evaluate = async (contextId, expression) => {
      const r = await send('Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error(d.text + ' ' + JSON.stringify(d.exception && d.exception.description));
      }
      return r.result.value;
    };
    const waitFor = async (expr, pattern, tries = 25) => {
      let st = '';
      for (let i = 0; i < tries; i += 1) {
        st = await evaluate(extCtx, expr);
        if (new RegExp(pattern).test(st)) return st;
        await sleep(200);
      }
      return st;
    };

    await send('Runtime.enable');
    await send('Page.enable');

    const loaded = new Promise((resolve) => listeners.push((m) => { if (m.method === 'Page.loadEventFired') resolve(); }));
    await send('Page.navigate', { url: 'http://127.0.0.1:' + PAGE_PORT + '/test.html' });
    await loaded;
    await sleep(1500);

    let pageCtx = null;
    let extCtx = null;
    for (let i = 0; i < 20 && !extCtx; i += 1) {
      for (const c of contexts.values()) if (c.auxData && c.auxData.type === 'isolated') extCtx = c.id;
      if (!extCtx) await sleep(250);
    }
    for (const c of contexts.values()) {
      if (c.auxData && c.auxData.isDefault && c.auxData.type === 'default') pageCtx = c.id;
    }
    if (!pageCtx) throw new Error('no page context');
    if (!extCtx) throw new Error('content script did not run: ' + JSON.stringify([...contexts.values()].map((c) => c.name)));
    await sleep(300);

    // Overlay CSS (it needs web_accessible_resources and the :host token rewrite).
    const cssLen = await evaluate(extCtx, 'getOverlayCSS().then(function (s) { return s.length; })').catch((e) => 'ERR ' + e.message);
    check('overlay CSS loads in the page', typeof cssLen === 'number' && cssLen > 10000, cssLen);

    await evaluate(extCtx, `chrome.storage.local.set({ settings: { endpoint: 'http://127.0.0.1:${API_PORT}/v1/chat/completions', model: 'fake', apiKey: '', defaultLanguage: 'German' }, quickLanguages: ['German'] }).then(function () { return 'ok'; })`);

    // Page text selection and the context-menu hand-off.
    await evaluate(pageCtx, `(function () { var p = document.getElementById('p'); var r = document.createRange(); r.selectNodeContents(p); var s = window.getSelection(); s.removeAllRanges(); s.addRange(r); return s.toString().length; })()`);
    await sleep(200);
    const pageSel = await evaluate(extCtx, 'snapshotSelection(); JSON.stringify(lastSelection && { kind: lastSelection.kind, text: lastSelection.text, range: Boolean(lastSelection.range) })');
    check('page text selection is captured with a range', /"kind":"page"/.test(pageSel) && /quick brown fox/.test(pageSel) && /"range":true/.test(pageSel), pageSel);
    check('differing menu text falls back to the captured selection', (await evaluate(extCtx, `Boolean(resolveContextSelection('completely different text'))`)) === true);
    check('matching context-menu text resolves the selection', (await evaluate(extCtx, `resolveContextSelection('the quick brown fox jumps over the lazy dog').kind`)) === 'page');

    // Keyboard shortcut: no selectionText, so the live selection decides.
    const hot = await evaluate(extCtx, `resolveContextSelection('').kind`);
    check('the shortcut acts on the live page selection', hot === 'page', hot);
    await evaluate(pageCtx, `window.getSelection().removeAllRanges(); ''`);
    const hotNone = await evaluate(extCtx, `Boolean(resolveContextSelection(''))`);
    check('the shortcut with nothing selected resolves nothing', hotNone === false, hotNone);

    // The real chord, typed at the page: ctrl(2) + alt(1) + shift(8) = 11.
    const pressHotkey = async () => {
      const key = { modifiers: 11, key: 'C', code: 'KeyC', windowsVirtualKeyCode: 67, nativeVirtualKeyCode: 67 };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    };
    const selectP = `(function () { var p = document.getElementById('p'); var r = document.createRange(); r.selectNodeContents(p); var s = window.getSelection(); s.removeAllRanges(); s.addRange(r); return ''; })()`;
    await evaluate(pageCtx, selectP);
    await sleep(150);
    await pressHotkey();
    let byKey = '';
    for (let i = 0; i < 20; i += 1) {
      byKey = await evaluate(pageCtx, `document.getElementById('p').textContent`);
      if (/Hallo/.test(byKey)) break;
      await sleep(150);
    }
    check('Ctrl+Alt+Shift+C translates the page selection', /Hallo/.test(byKey), byKey);
    await evaluate(extCtx, `(function () { var b = toastElRef && toastElRef.querySelector('.cipy-toast-undo'); if (b) b.click(); hideToast(); return ''; })()`);
    await sleep(200);
    await evaluate(pageCtx, `window.getSelection().removeAllRanges(); ''`);
    await pressHotkey();
    await sleep(300);
    const untouched = await evaluate(pageCtx, `document.getElementById('p').textContent`);
    const closed = await evaluate(extCtx, `JSON.stringify({ open: overlayOpen })`);
    check('the chord leaves the page alone without a selection', /quick brown fox/.test(untouched) && /"open":false/.test(closed), untouched + ' ' + closed);
    await evaluate(pageCtx, selectP);
    await sleep(150);

    // The page flow, then Undo from the toast.
    await evaluate(extCtx, `translatePageSelection().then(function () { return 'ok'; })`);
    const replaced = await evaluate(pageCtx, `document.getElementById('p').textContent`);
    check('page text is replaced in place', /Hallo/.test(replaced), replaced);
    const toastStyle = await evaluate(extCtx, `(function () { var t = toastElRef; if (!t) return 'no toast'; var st = getComputedStyle(t); return st.backgroundColor + ' / ' + st.borderTopColor; })()`);
    check('toast is styled by the overlay CSS', !/rgba\(0, 0, 0, 0\)/.test(toastStyle), toastStyle);
    const undoClick = await evaluate(extCtx, `(function () { var b = toastElRef && toastElRef.querySelector('.cipy-toast-undo'); if (!b) return 'no button'; b.click(); return 'clicked'; })()`);
    await sleep(300);
    const restored = await evaluate(pageCtx, `document.getElementById('p').textContent`);
    check('undo restores the original page text', undoClick === 'clicked' && /quick brown fox/.test(restored), undoClick + ' / ' + restored);

    // A selection inside an input (Chrome keeps it out of the document selection).
    await evaluate(pageCtx, `(function () { var el = document.getElementById('ta'); el.focus(); el.setSelectionRange(0, 5); return ''; })()`);
    await sleep(150);
    const fieldSnap = await evaluate(extCtx, 'snapshotSelection(); JSON.stringify(lastSelection && { kind: lastSelection.kind, text: lastSelection.text })');
    check('input selection is captured from the focused field', /"kind":"field"/.test(fieldSnap) && /"text":"Hello"/.test(fieldSnap), fieldSnap);
    check('the shortcut works on a field selection too', (await evaluate(extCtx, `resolveContextSelection('').kind`)) === 'field');
    await pressHotkey();
    await sleep(500);
    const keyField = await evaluate(extCtx, `JSON.stringify({ open: overlayOpen, kind: draft && draft.kind })`);
    check('Ctrl+Alt+Shift+C opens the window for a field selection', /"open":true/.test(keyField) && /"kind":"field"/.test(keyField), keyField);
    await evaluate(extCtx, `closeOverlay(); 'ok'`);

    // Compose window.
    const opened = await evaluate(extCtx, `openOverlay().then(function () {
      var o = root.querySelector('.cipy-overlay');
      var st = getComputedStyle(o);
      return JSON.stringify({ present: Boolean(o), width: st.width, maxHeight: st.maxHeight, regenerate: Boolean(root.querySelector('[data-action="regenerate"]')), back: Boolean(root.querySelector('.cipy-back-body')) });
    })`);
    check('compose window opens styled', /"present":true/.test(opened) && /"width":"360px"/.test(opened) && !/"maxHeight":"none"/.test(opened), opened);
    check('result card has Regenerate and a back-translation slot', /"regenerate":true/.test(opened) && /"back":true/.test(opened), opened);

    // Real mouse clicks on the language field and the Add button.
    const clickOn = async (refExpr) => {
      const box = await evaluate(extCtx, `(function () { var el = ${refExpr}; if (!el) return null; var r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 }); })()`);
      if (!box) throw new Error('no element for ' + refExpr);
      const pt = JSON.parse(box);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      await sleep(120);
    };
    await evaluate(extCtx, `root.activeElement && root.activeElement.blur(); closeDropdown(); 'ok'`);
    await clickOn('root.querySelector(".cipy-combo-input")');
    const inputFocus = await evaluate(extCtx, `JSON.stringify({ focused: root.activeElement === ui.langInput, open: dropdownOpen })`);
    check('a click on the language field focuses it and opens the list', /"focused":true/.test(inputFocus) && /"open":true/.test(inputFocus), inputFocus);

    await evaluate(extCtx, `closeDropdown(); root.activeElement && root.activeElement.blur(); 'ok'`);
    await clickOn("root.querySelector('.cipy-quick-add')");
    const addState = await evaluate(extCtx, `JSON.stringify({ focused: root.activeElement === ui.langInput, open: dropdownOpen, rows: root.querySelectorAll('.cipy-combo-row').length })`);
    check('Add focuses the field and opens the list', /"focused":true/.test(addState) && /"open":true/.test(addState) && /"rows":[1-9]/.test(addState), addState);

    // Click the "+" on the first suggestion: it becomes a quick language.
    await evaluate(extCtx, `chrome.storage.local.set({ quickLanguages: [] }); draft.quickLanguages = []; syncQuickRow(); 'ok'`);
    await clickOn('root.querySelector(".cipy-combo-add")');
    await sleep(150);
    const saved = await evaluate(extCtx, `chrome.storage.local.get(['quickLanguages']).then(function (s) { return JSON.stringify({ stored: s.quickLanguages, chips: root.querySelectorAll('.cipy-quick-chip').length }); })`);
    check('the suggestion + saves a quick language', /"stored":\[".+"/.test(saved) && !/"chips":0/.test(saved), saved);

    // Clicking a saved language fills the field and leaves the list closed.
    const chipLang = await evaluate(extCtx, `root.querySelector('.cipy-quick-chip').getAttribute('data-lang')`);
    await clickOn("root.querySelector('.cipy-quick-chip')");
    const afterChip = await evaluate(extCtx, `JSON.stringify({ open: dropdownOpen, focused: root.activeElement === ui.langInput, value: ui.langInput.value })`);
    check('a quick language closes the list and leaves the field', /"open":false/.test(afterChip) && /"focused":false/.test(afterChip) && afterChip.indexOf('"value":"' + chipLang + '"') !== -1, afterChip + ' expected ' + chipLang);

    // Translate and the back translation.
    await evaluate(extCtx, `draft.tone = 'formal'; syncToneRow(); doTranslate().then(function () { return 'ok'; })`);
    await waitFor('JSON.stringify({ s: draft.status, b: draft.backStatus })', '"s":"done".*"b":"done"');
    const card = await evaluate(extCtx, `JSON.stringify({ shown: !ui.result.hidden, body: ui.resultBody.textContent, backShown: !ui.backBody.hidden, backText: ui.backBody.textContent })`);
    check('translation card shows the translation', /"shown":true/.test(card) && /Hallo/.test(card), card);
    check('back translation is shown under it', /"backShown":true/.test(card) && /Hello there/.test(card), card);
    check('back request carried original and translation', prompts.some((p) => /Original:/.test(p.user) && /Translation:/.test(p.user)));

    // Regenerate.
    const before = prompts.length;
    await evaluate(extCtx, `regenerateTranslation(); 'ok'`);
    await waitFor('JSON.stringify({ s: draft.status, b: draft.backStatus, a: draft.attempt })', '"s":"done".*"b":"done"');
    const regen = await evaluate(extCtx, 'JSON.stringify({ attempt: draft.attempt, status: draft.status, back: draft.backStatus })');
    check('regenerate re-runs the same translation', /"attempt":1/.test(regen) && /"status":"done"/.test(regen) && /"back":"done"/.test(regen), regen);
    check('regenerate sends the fresh-wording rule', prompts.slice(before, before + 1).some((p) => /This is a retry/.test(p.system)));

    // Insert.
    const inserted = await evaluate(extCtx, `insertTranslation(); JSON.stringify({ value: document.getElementById('ta').value, open: overlayOpen })`);
    check('insert replaces the selection in the field', /Hallo, dies ist ein Test-Satz\./.test(inserted) && /"open":false/.test(inserted), inserted);

    // Screenshot of the card for a visual check.
    await evaluate(pageCtx, `(function () { var el = document.getElementById('inp'); el.focus(); el.setSelectionRange(0, 9); return ''; })()`);
    await evaluate(extCtx, `snapshotSelection(); openOverlay().then(function () { draft.tone = 'formal'; syncToneRow(); return doTranslate(); }).then(function () { return 'ok'; })`);
    await waitFor('JSON.stringify({ s: draft.status, b: draft.backStatus })', '"s":"done".*"b":"done"');
    await sleep(400);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(OUT, 'card.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    console.log('Screenshot: ' + shotPath);

    // Popup: model discovery lists served ids, a single one is assigned.
    const extId = await evaluate(extCtx, 'chrome.runtime.id');
    const popupLoaded = new Promise((resolve) => listeners.push((m) => { if (m.method === 'Page.loadEventFired') resolve(); }));
    await send('Page.navigate', { url: 'chrome-extension://' + extId + '/popup/popup.html' });
    await popupLoaded;
    await sleep(600);
    let popupCtx = null;
    for (const c of contexts.values()) {
      if (c.origin && /^chrome-extension:\/\//.test(c.origin) && c.auxData && c.auxData.type === 'default') popupCtx = c.id;
    }
    if (!popupCtx) throw new Error('popup context not found');
    const multi = await evaluate(popupCtx, `(async function () {
      endpointInput.value = 'http://127.0.0.1:${API_PORT}/v1/chat/completions';
      modelInput.value = '';
      const models = await detectModels({ quiet: true });
      return JSON.stringify({ models: models, selectHidden: modelSelect.hidden, options: modelSelect.options.length, hint: modelHint.textContent });
    })()`);
    check('the popup lists the models an endpoint serves', /"models":\["fake-model-a","fake-model-b"\]/.test(multi) && /"selectHidden":false/.test(multi), multi);
    const popupShot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'popup.png'), Buffer.from(popupShot.data, 'base64'));

    servedModels = ['solo-model'];
    await sleep(100);
    const single = await evaluate(popupCtx, `(async function () {
      const models = await detectModels({ quiet: true });
      return JSON.stringify({ models: models, model: modelInput.value, selectHidden: modelSelect.hidden });
    })()`);
    check('a single served model is filled in automatically', /"model":"solo-model"/.test(single) && /"selectHidden":true/.test(single), single);

    ws.close();
  } finally {
    cleanup();
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? failed + ' check(s) failed' : 'All ' + results.length + ' checks passed.');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  try { pageServer.close(); } catch (e) {}
  try { apiServer.close(); } catch (e) {}
  process.exit(1);
});

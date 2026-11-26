/* Smoke test for the background service worker's prompt construction and
   error handling. No dependencies; run it with Node:

   node scripts/test_background.js

   It loads extension/background.js in a vm with a stubbed chrome API and
   a stubbed fetch, then drives the message handler. */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const CODE = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');

const calls = [];
const tests = [];
let failures = 0;

function check(name, cond, detail) {
  tests.push({ name, ok: Boolean(cond), detail });
  if (!cond) failures += 1;
}

function makeSandbox(storeOverrides) {
  const store = Object.assign({
    settings: { endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'test-model', apiKey: '', defaultLanguage: 'German' }
  }, storeOverrides || {});
  const sandbox = {
    chrome: {
      runtime: {
        onInstalled: { addListener: () => {} },
        onMessage: {
          addListener: (fn) => { sandbox._handler = fn; }
        }
      },
      contextMenus: { removeAll: () => Promise.resolve(), create: () => {}, onClicked: { addListener: () => {} } },
      storage: {
        local: {
          get: async () => store,
          set: async () => {}
        }
      }
    },
    calls: calls,
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      if (sandbox._fail) return new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'translated reply.' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    Response: globalThis.Response,
    URL: globalThis.URL,
    console: console
  };
  sandbox._store = store;
  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox);
  return sandbox;
}

function send(sandbox, msg) {
  return new Promise((resolve, reject) => {
    sandbox._handler(msg, {}, (r) => resolve(r));
  });
}

function lastRequestBody(sandbox) {
  const call = calls[calls.length - 1];
  return JSON.parse(call.opts.body);
}

function lastPrompt(sandbox) {
  const body = lastRequestBody(sandbox);
  return body.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
}

async function main() {
  // 1. Compose mode: formal + sound native -> rules present
  let s = makeSandbox();
  const r1 = await send(s, { type: 'cipy:request_translate', mode: 'compose', text: 'Hello there.', targetLanguage: 'German', tone: 'formal', soundNative: true });
  check('compose formal+native replies ok', r1.ok, JSON.stringify(r1));
  const p1 = lastPrompt(s);
  check('target language in prompt', p1.includes('German'), p1);
  check('tone rule present (formal)', p1.includes('formal tone'), p1);
  check('sound-native rule present', /native speaker/.test(p1) && /sounds/.test(p1) || /Sound native/.test(p1), p1);
  check('humanize rule present', /humanize/i.test(p1), p1);
  check('no-symbol rule present', /em dashes/.test(p1), p1);

  // 2. Compose mode: casual, soundNative off -> tone rule present, sound native absent
  s = makeSandbox();
  const r2 = await send(s, { type: 'cipy:request_translate', mode: 'compose', text: 'Hello there.', targetLanguage: 'Spanish', tone: 'casual', soundNative: false });
  const p2 = lastPrompt(s);
  check('casual tone rule present', p2.includes('casual tone'), p2);
  check('sound-native rule absent', !/Sound native/i.test(p2) && !/native speaker/i.test(p2), p2);

  // 3. Compose mode: technical
  s = makeSandbox();
  const r3 = await send(s, { type: 'cipy:request_translate', mode: 'compose', text: 'Hello there.', targetLanguage: 'French', tone: 'technical', soundNative: false });
  const p3 = lastPrompt(s);
  check('technical tone rule present', p3.includes('technical tone'), p3);

  // 4. Page mode: no tone rule, no native rule
  s = makeSandbox();
  const r4 = await send(s, { type: 'cipy:request_translate', mode: 'page', text: 'Hello there.', targetLanguage: 'Italian', tone: null, soundNative: false });
  const p4 = lastPrompt(s);
  check('page mode has target language', p4.includes('Italian'), p4);
  check('page mode has no tone rule', !/Write in a/.test(p4), p4);
  check('page mode has no native rule', !/native speaker/i.test(p4), p4);

  // 5. Humanize must be present regardless of sound native
  check('humanize rule present without sound native', /humanize/i.test(p2), p2);

  // 5b. Retry: the fresh-wording rule appears only when attempt > 0
  s = makeSandbox();
  await send(s, { type: 'cipy:request_translate', mode: 'compose', text: 'Hello there.', targetLanguage: 'German', tone: 'casual', soundNative: false, attempt: 0 });
  check('no retry rule on the first attempt', !/This is a retry/.test(lastPrompt(s)), lastPrompt(s));
  await send(s, { type: 'cipy:request_translate', mode: 'compose', text: 'Hello there.', targetLanguage: 'German', tone: 'casual', soundNative: false, attempt: 2 });
  check('retry rule present on a later attempt', /This is a retry/.test(lastPrompt(s)), lastPrompt(s));

  // 5c. Back translation: no target language needed, original and translation both sent
  s = makeSandbox();
  const r5 = await send(s, { type: 'cipy:request_translate', mode: 'back', text: 'Hallo Welt.', original: 'Hello world.' });
  check('back mode replies ok without a target language', r5.ok, JSON.stringify(r5));
  const p5 = lastPrompt(s);
  const user5 = lastRequestBody(s).messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  check('back mode detects the original language', /Detect the language of the original/.test(p5), p5);
  check('back mode has no target-language rule', !/This is the target language/.test(p5), p5);
  check('back mode user message holds original and translation', user5.includes('Hello world.') && user5.includes('Hallo Welt.'), user5);

  // 5d. Back translation without an original text is an error
  s = makeSandbox();
  const r5b = await send(s, { type: 'cipy:request_translate', mode: 'back', text: 'Hallo Welt.' });
  check('back mode without original text returns error', r5b.ok === false && /original/i.test(r5b.error), JSON.stringify(r5b));

  // 6. Error paths: missing model
  s = makeSandbox({ settings: { endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: '', apiKey: '', defaultLanguage: 'German' } });
  const r6 = await send(s, { type: 'cipy:request_translate', mode: 'page', text: 'Hello there.', targetLanguage: 'German', tone: null, soundNative: false });
  check('missing model returns error', r6.ok === false && /model/i.test(r6.error), JSON.stringify(r6));

  // 7. Error paths: non-JSON reply
  s = makeSandbox();
  s._fail = true;
  const r7 = await send(s, { type: 'cipy:request_translate', mode: 'page', text: 'Hello there.', targetLanguage: 'German', tone: null, soundNative: false });
  check('non-JSON reply returns error', r7.ok === false && /not JSON/i.test(r7.error), JSON.stringify(r7));

  for (const t of tests) console.log((t.ok ? 'PASS' : 'FAIL') + ' - ' + t.name);
  if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
  console.log('All ' + tests.length + ' checks passed.');
}

main().catch((err) => { console.error(err); process.exit(1); });

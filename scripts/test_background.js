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
          addListener: (fn) => { sandbox._handlers.push(fn); }
        }
      },
      contextMenus: { removeAll: () => Promise.resolve(), create: () => {}, onClicked: { addListener: () => {} } },
      storage: {
        local: {
          get: async () => store,
          set: async (obj) => { sandbox._sets.push(obj); Object.assign(store, obj); }
        }
      }
    },
    calls: calls,
    fetch: async (url, opts) => {
      const target = String(url);
      calls.push({ url: target, opts });
      const isModelList = /\/models$/.test(target) && (!opts || !opts.method || opts.method === 'GET');
      if (isModelList) {
        const ids = sandbox._models || ['test-model'];
        return new Response(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id })) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (sandbox._fail) return new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } });
      let model = '';
      try { model = JSON.parse(opts.body).model; } catch (e) {}
      if ((sandbox._rejectModels || []).indexOf(model) !== -1) {
        return new Response(JSON.stringify({ error: 'model "' + model + '" not found, try pulling it first' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'translated reply.' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    Response: globalThis.Response,
    URL: globalThis.URL,
    console: console
  };
  sandbox._sets = [];
  sandbox._handlers = [];
  sandbox._store = store;
  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox);
  return sandbox;
}

function send(sandbox, msg) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    let claimed = false;
    for (const handler of sandbox._handlers) {
      try {
        if (handler(msg, {}, done)) claimed = true;
      } catch (e) {
        reject(e);
        return;
      }
    }
    if (!claimed) done(undefined);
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

  // 6. Error paths: no model set, several served
  s = makeSandbox({ settings: { endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: '', apiKey: '', defaultLanguage: 'German' } });
  s._models = ['model-a', 'model-b'];
  const r6 = await send(s, { type: 'cipy:request_translate', mode: 'page', text: 'Hello there.', targetLanguage: 'German', tone: null, soundNative: false });
  check('no model set and several served returns error', r6.ok === false && /model/i.test(r6.error), JSON.stringify(r6));

  // 7. Error paths: non-JSON reply
  s = makeSandbox();
  s._fail = true;
  const r7 = await send(s, { type: 'cipy:request_translate', mode: 'page', text: 'Hello there.', targetLanguage: 'German', tone: null, soundNative: false });
  check('non-JSON reply returns error', r7.ok === false && /not JSON/i.test(r7.error), JSON.stringify(r7));

  // 8. Model discovery: GET <base>/models, ids from data[].id
  s = makeSandbox();
  const r8 = await send(s, { type: 'cipy:list_models', endpoint: 'http://127.0.0.1:11434/v1/chat/completions', apiKey: '' });
  check('served models are listed', r8.ok && r8.models.length === 1 && r8.models[0] === 'test-model', JSON.stringify(r8));
  check('model list is read from the endpoint base', /\/v1\/models$/.test(String(calls[calls.length - 1].url)), String(calls[calls.length - 1].url));

  // 9. A model id the endpoint no longer serves: probe, retry, remember
  s = makeSandbox();
  s._models = ['qwen2.5:7b', 'qwen2.5-coder:7b'];
  s._rejectModels = ['test-model'];
  const r9 = await send(s, { type: 'cipy:request_translate', mode: 'page', text: 'Hello there.', targetLanguage: 'German', tone: null, soundNative: false });
  const chatBodies = calls.filter((c) => c.opts && c.opts.method === 'POST').map((c) => JSON.parse(c.opts.body));
  const retried = chatBodies[chatBodies.length - 1];
  check('a stale model id falls back to a served one', r9.ok, JSON.stringify(r9));
  check('the retry uses a served model id', s._models.indexOf(retried.model) !== -1, retried.model);
  check('the new model id is saved', s._sets.some((x) => x.settings && x.settings.model === retried.model), JSON.stringify(s._sets));

  // 10. No model set and exactly one served: assign it
  s = makeSandbox({ settings: { endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: '', apiKey: '', defaultLanguage: 'German' } });
  s._models = ['only-model'];
  const r10 = await send(s, { type: 'cipy:request_translate', mode: 'page', text: 'Hello there.', targetLanguage: 'German', tone: null, soundNative: false });
  check('a single served model is assigned automatically', r10.ok && s._sets.some((x) => x.settings && x.settings.model === 'only-model'), JSON.stringify(r10));

  for (const t of tests) console.log((t.ok ? 'PASS' : 'FAIL') + ' - ' + t.name);
  if (failures) { console.error(failures + ' check(s) failed'); process.exit(1); }
  console.log('All ' + tests.length + ' checks passed.');
}

main().catch((err) => { console.error(err); process.exit(1); });

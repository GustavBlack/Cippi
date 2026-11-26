/* Cippi popup: settings for the local endpoint and default target language. */
'use strict';

const DEFAULTS = {
  endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
  model: '',
  apiKey: '',
  defaultLanguage: ''
};

const form = document.getElementById('settings-form');
const endpointInput = document.getElementById('endpoint');
const modelInput = document.getElementById('model');
const modelSelect = document.getElementById('model-select');
const modelHint = document.getElementById('model-hint');
const detectBtn = document.getElementById('detect-btn');
const apiKeyInput = document.getElementById('apiKey');
const langInput = document.getElementById('defaultLanguage');
const statusEl = document.getElementById('status');
const testBtn = document.getElementById('test-btn');
const quickChipsEl = document.getElementById('quick-chips');
const quickCountEl = document.getElementById('quick-count');

let current = { settings: { ...DEFAULTS }, quickLanguages: [] };
let probedEndpoint = '';

function showStatus(msg, kind) {
  if (!msg) { statusEl.hidden = true; statusEl.textContent = ''; statusEl.className = 'tm-hint cipy-status'; return; }
  statusEl.hidden = false;
  statusEl.textContent = msg;
  statusEl.className = 'tm-hint cipy-status ' + (kind === 'ok' ? 'is-ok' : kind === 'error' ? 'is-error' : '');
}

function currentSettings() {
  return {
    endpoint: endpointInput.value.trim(),
    model: modelInput.value.trim(),
    apiKey: apiKeyInput.value.trim(),
    defaultLanguage: langInput.value.trim()
  };
}

function renderQuickLanguages() {
  quickChipsEl.innerHTML = '';
  const list = current.quickLanguages || [];
  quickCountEl.textContent = list.length + (list.length === 1 ? ' saved' : ' saved');
  for (const lang of list) {
    const row = document.createElement('span');
    row.className = 'cipy-quick-chip-row';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = lang;
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'cipy-quick-x';
    x.setAttribute('aria-label', 'Remove ' + lang + ' from quick languages');
    x.textContent = '×';
    x.addEventListener('click', () => removeQuickLanguage(lang));
    row.appendChild(name);
    row.appendChild(x);
    quickChipsEl.appendChild(row);
  }
  if (!list.length) {
    const empty = document.createElement('span');
    empty.className = 'cipy-hint';
    empty.textContent = 'No quick languages saved yet. Add them from the compose window.';
    quickChipsEl.appendChild(empty);
  }
}

function fillModelSelect(models, currentModel) {
  modelSelect.innerHTML = '';
  if (!models.length) { modelSelect.hidden = true; return; }
  const head = document.createElement('option');
  head.value = '';
  head.textContent = models.length + ' models served';
  modelSelect.appendChild(head);
  for (const id of models) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = id;
    modelSelect.appendChild(opt);
  }
  modelSelect.value = models.indexOf(currentModel) !== -1 ? currentModel : '';
  modelSelect.hidden = false;
}

/* Ask the endpoint which models it serves and offer them by name. */
async function detectModels(options) {
  const opts = options || {};
  const endpoint = endpointInput.value.trim();
  const apiKey = apiKeyInput.value.trim();
  if (!endpoint) {
    if (!opts.quiet) showStatus('Set an endpoint URL first.', 'error');
    return null;
  }
  try { new URL(endpoint); } catch (e) {
    if (!opts.quiet) showStatus('The endpoint URL is not valid.', 'error');
    return null;
  }
  if (!opts.quiet) showStatus('Looking for models...', 'info');
  detectBtn.disabled = true;
  const result = await chrome.runtime.sendMessage({ type: 'cipy:list_models', endpoint: endpoint, apiKey: apiKey }).catch(() => null);
  detectBtn.disabled = false;
  if (!result || !result.ok) {
    modelSelect.hidden = true;
    modelHint.textContent = '';
    if (!opts.quiet) showStatus(result && result.error ? result.error : 'Could not list models.', 'error');
    return null;
  }
  probedEndpoint = endpoint;
  const models = result.models;
  fillModelSelect(models, modelInput.value.trim());
  if (models.length === 1) {
    modelInput.value = models[0];
    modelSelect.hidden = true;
    modelHint.textContent = 'One model served.';
    if (!opts.quiet) showStatus('Found one model, ' + models[0] + '. Save to use it.', 'ok');
  } else if (models.indexOf(modelInput.value.trim()) !== -1) {
    modelHint.textContent = models.length + ' models served, yours is among them.';
    if (!opts.quiet) showStatus('Found ' + models.length + ' models. Your model is served.', 'ok');
  } else {
    modelHint.textContent = models.length + ' models served. Pick one below.';
    if (!opts.quiet) showStatus('Found ' + models.length + ' models. Pick one under Model.', 'ok');
  }
  return models;
}

endpointInput.addEventListener('change', () => {
  const endpoint = endpointInput.value.trim();
  if (!endpoint || endpoint === probedEndpoint) return;
  detectModels({ quiet: true });
});

modelSelect.addEventListener('change', () => {
  if (modelSelect.value) modelInput.value = modelSelect.value;
});

detectBtn.addEventListener('click', () => detectModels());

async function loadState() {
  const saved = await chrome.storage.local.get(['settings', 'quickLanguages']).catch(() => ({}));
  const settings = Object.assign({}, DEFAULTS, saved.settings || {});
  current = {
    settings: settings,
    quickLanguages: Array.isArray(saved.quickLanguages) ? saved.quickLanguages.slice() : []
  };
  endpointInput.value = settings.endpoint;
  modelInput.value = settings.model;
  apiKeyInput.value = settings.apiKey;
  langInput.value = settings.defaultLanguage;
  probedEndpoint = settings.endpoint;
  renderQuickLanguages();
}

async function removeQuickLanguage(lang) {
  current.quickLanguages = current.quickLanguages.filter(l => l !== lang);
  try {
    await chrome.storage.local.set({ quickLanguages: current.quickLanguages });
  } catch (e) {}
  renderQuickLanguages();
}

function fillDatalist() {
  const datalist = document.getElementById('lang-datalist');
  const list = Array.isArray(window.LANGUAGE_LIST) ? window.LANGUAGE_LIST : [];
  datalist.innerHTML = '';
  for (const lang of list) {
    const opt = document.createElement('option');
    opt.value = lang;
    datalist.appendChild(opt);
  }
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const settings = currentSettings();
  if (!settings.endpoint) { showStatus('Set an endpoint URL.', 'error'); return; }
  try { new URL(settings.endpoint); } catch (err) { showStatus('The endpoint URL is not valid.', 'error'); return; }
  try {
    await chrome.storage.local.set({ settings: settings });
  } catch (err) { showStatus('Could not save settings.', 'error'); return; }
  current.settings = settings;
  showStatus('Saved.', 'ok');
});

testBtn.addEventListener('click', async () => {
  const settings = currentSettings();
  showStatus('Testing...', 'info');
  testBtn.disabled = true;
  try {
    await chrome.storage.local.set({ settings: settings });
    current.settings = settings;
  } catch (e) {}
  const result = await chrome.runtime.sendMessage({
    type: 'cipy:request_translate',
    mode: 'page',
    text: 'The quick brown fox jumps over the lazy dog.',
    targetLanguage: settings.defaultLanguage || 'English',
    tone: null,
    soundNative: false
  }).catch(() => null);
  testBtn.disabled = false;
  if (result && result.ok) {
    showStatus('Connection ok. Reply: ' + result.text.slice(0, 140), 'ok');
  } else {
    showStatus(result && result.error ? result.error : 'Could not reach the endpoint.', 'error');
  }
});

loadState().then(() => {
  fillDatalist();
  renderQuickLanguages();
});

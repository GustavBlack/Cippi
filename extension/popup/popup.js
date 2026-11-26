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
const apiKeyInput = document.getElementById('apiKey');
const langInput = document.getElementById('defaultLanguage');
const statusEl = document.getElementById('status');
const testBtn = document.getElementById('test-btn');
const quickChipsEl = document.getElementById('quick-chips');
const quickCountEl = document.getElementById('quick-count');

let current = { settings: { ...DEFAULTS }, quickLanguages: [] };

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

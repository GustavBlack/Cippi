/* Cippi: context menus and the endpoint call.
   All network access happens here, in the service worker, so content
   scripts never touch the network. The endpoint is a local chat
   completions service (Ollama, LM Studio, vLLM, ...). */

const MENU_ID = "cipy-translate";
const DEFAULT_ENDPOINT = "http://127.0.0.1:11434/v1/chat/completions";

async function getSettings() {
  const saved = await chrome.storage.local.get(["settings", "quickLanguages"]);
  const settings = saved.settings || {};
  return {
    endpoint: (settings.endpoint || DEFAULT_ENDPOINT).trim(),
    model: (settings.model || "").trim(),
    apiKey: (settings.apiKey || "").trim(),
    defaultLanguage: (settings.defaultLanguage || "").trim()
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: MENU_ID,
    title: "Cippi Translate",
    contexts: ["selection"]
  });
  const saved = await chrome.storage.local.get(["settings", "quickLanguages"]);
  if (!saved.settings) {
    await chrome.storage.local.set({
      settings: { endpoint: DEFAULT_ENDPOINT, model: "", apiKey: "", defaultLanguage: "" }
    });
  }
  if (!Array.isArray(saved.quickLanguages)) {
    await chrome.storage.local.set({ quickLanguages: [] });
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  if (!tab || tab.id == null) return;
  chrome.tabs.sendMessage(tab.id, {
    type: "cipy:contextmenu",
    selectionText: info.selectionText || ""
  }).catch(() => {});
});

/* ---- model discovery --------------------------------------------------- */

/* The chat endpoint is .../v1/chat/completions; the list of served models is
   the same base with /models. */
function modelsUrlFor(endpoint) {
  const url = new URL(endpoint);
  let path = url.pathname.replace(/\/+$/, '');
  path = path.replace(/\/chat\/completions$/, '');
  if (!path) path = '/v1';
  url.pathname = path + '/models';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function modelIdsFrom(data) {
  const list = Array.isArray(data) ? data : (data && (data.data || data.models)) || [];
  const ids = [];
  for (const item of list) {
    if (typeof item === "string") ids.push(item);
    else if (item && typeof item.id === "string") ids.push(item.id);
    else if (item && typeof item.name === "string") ids.push(item.name);
    else if (item && typeof item.model === "string") ids.push(item.model);
  }
  return ids.filter(Boolean).sort();
}

async function probeModels(endpoint, apiKey) {
  const base = (endpoint || "").trim();
  if (!base) return { ok: false, error: "Set an endpoint URL." };
  let modelsUrl;
  try {
    modelsUrl = modelsUrlFor(base);
  } catch (e) {
    return { ok: false, error: "The endpoint URL is not valid." };
  }
  const headers = {};
  if (apiKey) headers["Authorization"] = "Bearer " + apiKey;
  let res;
  try {
    res = await fetch(modelsUrl, { headers });
  } catch (e) {
    return { ok: false, error: "Could not reach the endpoint to list models." };
  }
  const raw = await res.text();
  if (!res.ok) {
    return { ok: false, error: "Listing models returned " + res.status + ": " + raw.slice(0, 200) };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: "The endpoint returned a model list that is not JSON." };
  }
  const models = modelIdsFrom(data);
  if (!models.length) return { ok: false, error: "The endpoint listed no models." };
  return { ok: true, models: models, modelsUrl: modelsUrl };
}

/* A retry needs a different id than the one that just failed; among the
   served ids, the closest name wins, then the first one. */
function chooseModel(models, wanted) {
  if (!Array.isArray(models) || !models.length) return null;
  const w = String(wanted || "").trim().toLowerCase();
  const others = w ? models.filter((m) => m.toLowerCase() !== w) : models.slice();
  if (!others.length) return models[0];
  let best = null;
  let bestScore = 0;
  for (const m of others) {
    const lm = m.toLowerCase();
    const score = w ? (lm.indexOf(w) === 0 ? w.length : (w.indexOf(lm) === 0 ? lm.length : 0)) : 0;
    if (score > bestScore) { best = m; bestScore = score; }
  }
  return best || others[0];
}

function looksLikeModelError(status, body) {
  if (status !== 400 && status !== 404 && status !== 422) return false;
  const text = String(body || "");
  return /model/i.test(text) && /not found|does not exist|unknown|no such|try pulling|not loaded|invalid/i.test(text);
}

async function persistModel(model) {
  try {
    const saved = await chrome.storage.local.get(["settings"]);
    const settings = Object.assign({}, saved.settings || {}, { model: model });
    await chrome.storage.local.set({ settings: settings });
  } catch (e) { /* a stale model id is not fatal for this request */ }
}

async function postChat(settings, model, system, userContent) {
  const headers = { "Content-Type": "application/json" };
  if (settings.apiKey) headers["Authorization"] = "Bearer " + settings.apiKey;
  let res;
  try {
    res = await fetch(settings.endpoint, {
      method: "POST",
      headers: headers,
      body: JSON.stringify({
        model: model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: userContent }
        ],
        temperature: 0.6
      })
    });
  } catch (e) {
    return { networkError: true };
  }
  return { res: res, raw: await res.text() };
}

/* ---- prompt construction ---------------------------------------------- */

function buildSystemPrompt({ mode, targetLanguage, tone, soundNative, attempt }) {
  const lang = (targetLanguage || "").trim();

  if (mode === "back") {
    return [
      "You translate a translation back into the language of the original text, so the reader can check that the meaning was kept.",
      "You output only the back translation: no preamble, no commentary, no quotation marks, no labels.",
      "Rules:",
      "1. The user message holds an original text and a translation of it. Detect the language of the original text, then translate the translation back into that language.",
      "2. Keep the meaning faithful and the wording plain. This is a meaning check, not a rewrite.",
      '3. No symbol decoration. Never use em dashes, en dashes, asterisks, hashtags, ellipses or any decorative punctuation. Use plain commas, periods, colons and parentheses.'
    ].join("\n");
  }

  const lines = [
    "You translate text. You output only the translation: no preamble, no commentary, no quotation marks, no labels.",
    "Rules:",
    '1. No symbol decoration. Never use em dashes, en dashes, asterisks, hashtags, ellipses or any decorative punctuation. Use plain commas, periods, colons and parentheses.',
    "2. Humanize: make the writing feel written by a person, not by a machine. Natural word choices, natural sentence flow, nothing robotic or templated."
  ];
  if (mode === "compose") {
    if (lang) lines.push("3. Translate into " + lang + ". This is the target language.");
    if (tone === "formal") lines.push("4. Write in a formal tone: precise, respectful, polished.");
    else if (tone === "technical") lines.push("4. Write in a technical tone: precise terminology, minimal decoration.");
    else if (tone === "casual") lines.push("4. Write in a casual tone: relaxed, natural, conversational.");
    if (soundNative) {
      lines.push("5. Sound native: make the translation sound like it was written by a native speaker of " + (lang || "the target language") + ". Take the target language as the main consideration: natural grammar, natural rhythm, natural word and phrase choices.");
    }
    if (Number(attempt) > 0) {
      lines.push("6. This is a retry. Write a fresh wording that differs from earlier attempts, while keeping the same meaning, the same tone and the same target language.");
    }
  } else {
    if (lang) lines.push("3. Translate into " + lang + ". This is the target language.");
  }
  return lines.join("\n");
}

async function handleTranslate(msg) {
  const { mode, text, targetLanguage, tone, soundNative, original, attempt } = msg;
  const settings = await getSettings();
  const lang = (targetLanguage || "").trim();

  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, error: "There is no text to translate." };
  }
  if (mode !== "back" && !lang) {
    return { ok: false, error: "Set a target language first." };
  }
  let userContent = text;
  if (mode === "back") {
    if (typeof original !== "string" || !original.trim()) {
      return { ok: false, error: "There is no original text to compare against." };
    }
    userContent = "Original:\n" + original.trim() + "\n\nTranslation:\n" + text.trim();
  }
  let url;
  try {
    url = new URL(settings.endpoint);
  } catch (e) {
    return { ok: false, error: "The endpoint URL in the Cippi popup is not valid." };
  }

  const system = buildSystemPrompt({
    mode,
    targetLanguage: lang,
    tone: tone || null,
    soundNative: soundNative === true,
    attempt: Number(attempt) || 0
  });

  let model = settings.model;
  if (!model) {
    const probe = await probeModels(settings.endpoint, settings.apiKey);
    if (probe.ok && probe.models.length === 1) {
      model = probe.models[0];
      await persistModel(model);
    }
  }
  if (!model) {
    return { ok: false, error: "Set a model in the Cippi popup first. Press Detect models there to list what the endpoint serves." };
  }

  let result = await postChat(settings, model, system, userContent);
  if (result.networkError) {
    return { ok: false, error: "Could not reach the endpoint. Check the URL in the Cippi popup and that the service is running." };
  }

  /* A model id that the endpoint no longer serves: ask what it serves now and
     retry once with the closest id, then remember it. */
  if (!result.res.ok && looksLikeModelError(result.res.status, result.raw)) {
    const probe = await probeModels(settings.endpoint, settings.apiKey);
    if (probe.ok) {
      const replacement = chooseModel(probe.models, model);
      if (replacement && replacement !== model) {
        const retry = await postChat(settings, replacement, system, userContent);
        if (!retry.networkError && retry.res.ok) {
          result = retry;
          await persistModel(replacement);
        }
      }
    }
  }

  if (!result.res.ok) {
    return { ok: false, error: "The endpoint returned " + result.res.status + ": " + result.raw.slice(0, 300) };
  }
  let data;
  try {
    data = JSON.parse(result.raw);
  } catch (e) {
    return { ok: false, error: "The endpoint returned a reply that is not JSON." };
  }
  const reply = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (typeof reply !== "string" || !reply.trim()) {
    return { ok: false, error: "The endpoint returned an empty reply." };
  }
  return { ok: true, text: reply.trim() };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== "cipy:list_models") return false;
  probeModels(String(msg.endpoint || "").trim(), String(msg.apiKey || "").trim()).then(
    (r) => sendResponse(r),
    (err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
  );
  return true;
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== "cipy:request_translate") return false;
  handleTranslate(msg).then(
    (r) => sendResponse(r),
    (err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
  );
  return true;
});

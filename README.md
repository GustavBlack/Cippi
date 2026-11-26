# Cippi

Cippi is a Chrome extension that translates text with a locally served chat completions endpoint. Select text on a page and it is translated in place; select text in a text field and a small window opens where you choose the language, the tone and how natural it should sound. Nothing leaves your machine except the text you choose to translate.

Cippi is a homage to the Cippi of Melqart. The story behind the name, and why it fits a translation tool, is in [CIPPI-name.md](CIPPI-name.md).

## What it does

**Reading something on the web.** Select any text, right-click and choose "Cippi Translate" (or press Ctrl+Alt+Shift+C). The selected text is sent to your endpoint as an ordinary chat completion request and replaced in the page with the translation. A toast appears with the result and an Undo button.

**Writing something.** Select the text you just typed in a text field (on social media, in any composer, in any content editable area), right-click and choose "Cippi Translate" (or press Ctrl+Alt+Shift+C). A small window appears above the text with:

- **Quick languages**: your most used languages. Add them with the "+" on any suggestion. Up to four are visible at a time; when you have more, scroll to the right with the mouse wheel to reveal them. Click a chip to select that language; its small "x" removes it.
- **A language field** with semi-autocomplete as you type, plus a "+" on every suggestion to add it to the quick languages.
- **Tone pills**: Formal, Technical and Casual.
- **A Sound Native toggle** at the right end of the tone row.
- **Translate**: the translation appears in the window. Below it, a **Back translation** shows the result read back into the language you wrote in, so you can check that the meaning held. **Insert** replaces the selection in the text field (the text is applied and the window closes), **Copy** copies the text to the clipboard, and **Regenerate** asks for a fresh wording with the same language, tone and Sound Native setting.

Every translation, in both modes, is written with the same rules: no em dashes or other LLM-style symbols (asterisks, ellipses, decorative punctuation), humanized writing, and when Sound Native is on in the compose window, the target language is treated as the main consideration so the text sounds native to it.

### The keyboard shortcut

With text selected, Ctrl+Alt+Shift+C runs the same flow as the menu item. The extension reads the key from the page rather than registering a Chrome command, because Chrome rejects any manifest shortcut that mixes Ctrl and Alt (on Windows that chord is AltGr). Two consequences: it does not appear in `chrome://extensions/shortcuts`, and it does nothing on browser pages such as `chrome://` or the Web Store, where content scripts cannot run. With nothing selected the chord is left alone.

## How it works

- Right-click a selection and choose "Cippi Translate".
- Plain page text: sent to the endpoint and replaced on the page, with an Undo button in the toast.
- Text in a text field (contenteditable, input, textarea): the floating window opens.
- All network access happens in the background service worker, which holds the endpoint URL, model, optional API key and the default target language from the popup.

## Requirements

- Chrome or a Chromium browser.
- A local chat completions service exposing an OpenAI-style `POST /v1/chat/completions` endpoint. Examples: Ollama, LM Studio, vLLM. The default endpoint is `http://127.0.0.1:11434/v1/chat/completions` (Ollama's default port).

## Installation

### Load unpacked (recommended for development)

1. Clone this repository.
2. In Chrome, open `chrome://extensions/`.
3. Turn on Developer mode in the top right.
4. Click "Load unpacked" and select the `extension/` folder.
5. Click the Cippi icon in the toolbar, set the endpoint URL, the model and the default target language, then save.

### Packaged zip

```sh
python scripts/package.py
```

This writes `dist/cippi-<version>.zip`. Unpack the zip into a folder, then load that folder unpacked (Chrome loads the extension folder, not the zip itself).

## Usage

### Translating page text

Select text, right-click, choose "Cippi Translate". The selected text is replaced in the page with the translation into your configured target language. The toast shows "Translated to <language>." with an Undo button.

### Adjusting your message

Select the text you typed in a text field, right-click, choose "Cippi Translate". The window appears with your quick languages on top, the language field, the tone pills and the Sound Native toggle. Set the language, pick a tone, toggle Sound Native if you want the text to sound like a native speaker, then press Translate. The translation appears in the window, and under it a back translation in your own language; if the meaning drifted, press Regenerate for another wording with the same settings. Insert places the translation in the text field, replacing the selection. Copy copies it to the clipboard.

### Settings (the Cippi popup)

- **Endpoint URL**: the chat completions endpoint, e.g. `http://127.0.0.1:11434/v1/chat/completions`.
- **Model**: the model name as your service serves it, e.g. `qwen2.5`. **Detect models** asks the endpoint (its `/models` list) what it serves: one model is filled in automatically, several are offered in a list under the field. Changing the endpoint probes it in the background. If the saved model is no longer served, the next translation fetches the list once, retries with the closest id and remembers it.
- **API key (optional)**: leave empty for local endpoints.
- **Default target language**: used for page translations and prefilled in the compose window.
- **Quick languages**: view and remove them here; they are added from the compose window.
- **Test connection**: sends a short text through the endpoint and shows the reply or the error.

## Privacy

Cippi sends text to the endpoint you configure, and to no other service. There is no analytics, no telemetry and no Cippi-owned server. If you run your endpoint locally, no text leaves your machine.

## Development

```
assets/              source artwork for the extension icons
extension/           the extension (load this folder unpacked)
  manifest.json      MV3 manifest
  background.js      context menu creation and the endpoint call
  content/           content script: selection tracking, page replace, compose window
  popup/             settings popup
  styles/            graphite console tokens and components
  fonts/             self-hosted fonts (SIL OFL 1.1) and license texts
scripts/
  package.py         build the release zip
  validate.py        static checks on the extension; run before releasing
  make_icons.py      regenerate the icons from assets/cippi-icon.png
  test_background.js prompt and error-path smoke test (requires Node)
  test_in_browser.js end-to-end check in a real Chromium (requires Node 22+)
```

No build tooling, no npm, no Node required to use the extension.

Checks:

```sh
python scripts/validate.py
python scripts/package.py
node scripts/test_background.js
node scripts/test_in_browser.js
```

`test_in_browser.js` loads `extension/` unpacked, serves a test page and a fake endpoint, and drives both flows, the translation card, back translation, Regenerate and undo. It looks for Playwright's Chromium first, because branded Google Chrome ignores `--load-extension`; set `CHROME_PATH` to choose a build.

## Releases

`python scripts/package.py` writes a zip under `dist/` with the manifest at the zip root. To publish, tag the commit with the version from `extension/manifest.json`, upload the zip to a GitHub release for the repository, and attach the zip as the release asset.

## Contributing

Contributions are not accepted at this time. If you find a problem or have a suggestion, contact the author directly instead of opening a pull request. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Released under the MIT License. See [LICENSE](LICENSE).

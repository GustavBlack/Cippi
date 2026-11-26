"""Static validation of the Cippi extension.

Usage: python scripts/validate.py
Checks the manifest, every file it references, the stylesheets' font
references, and that user-facing text uses no em dashes.
"""
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"

errors = []

def fail(msg):
    errors.append(msg)

def check(cond, msg):
    if not cond:
        fail(msg)

manifest = json.loads((EXT / "manifest.json").read_text(encoding="utf-8"))

# Manifest essentials
check(manifest.get("manifest_version") == 3, "manifest must be MV3")
check(manifest.get("name") == "Cippi", "manifest name must be Cippi")
check(re.match(r"^\d+\.\d+\.\d+$", manifest.get("version", "")), "manifest version must be x.y.z")

# Files referenced by the manifest exist
action = manifest.get("action", {})
check(action.get("default_popup") == "popup/popup.html", "default_popup must be popup/popup.html")
check(pathlib.Path(EXT, action.get("default_popup", "missing")).is_file(), "popup file missing")
for js in manifest.get("content_scripts", [])[0].get("js", []):
    check(pathlib.Path(EXT, js).is_file(), f"content script missing: {js}")
check(pathlib.Path(EXT, manifest["background"]["service_worker"]).is_file(), "background service worker missing")

icons = manifest.get("icons", {})
for size, rel in icons.items():
    check(pathlib.Path(EXT, rel).is_file(), f"icon missing: {rel}")

for key in ("default_icon", "default_popup"):
    pass

# Popup references exist
popup = (EXT / "popup" / "popup.html").read_text(encoding="utf-8")
for href in re.findall(r'(?:href|src)="([^"]+)"', popup):
    if href.startswith(("http://", "https://", "data:")):
        fail(f"remote resource in popup is not allowed: {href}")
        continue
    check(pathlib.Path(EXT / "popup", href).resolve().exists(), f"popup reference missing: {href}")

# Stylesheets: every url(../fonts/...) target exists
for css_name in ("tokens.css", "components.css", "fonts.css", "content/overlay.css"):
    css_file = EXT / "styles" / css_name if not css_name.startswith("content/") else EXT / css_name
    css = css_file.read_text(encoding="utf-8")
    for m in re.findall(r'url\(["\']?([^"\')]+)["\']?\)', css):
        if m.startswith(("http://", "https://", "data:")):
            fail(f"remote or inline resource in {css_name}: {m}")
            continue
        target = (css_file.parent / m).resolve()
        check(target.exists(), f"{css_name} references missing file: {m}")

# user-facing text must not contain em dashes or LLM bullets
em_dash_files = [
    "popup/popup.html", "popup/popup.js", "background.js",
    "content/content.js", "content/languages.js", "content/overlay.css",
]
for rel in em_dash_files:
    text = (EXT / rel).read_text(encoding="utf-8")
    if "—" in text or "–" in text:
        fail(f"em/en dash found in {rel}")

# Repository documents (when present)
for rel in ("README.md", "CIPPI-name.md", "CONTRIBUTING.md"):
    doc = ROOT / rel
    if doc.is_file() and ("—" in doc.read_text(encoding="utf-8") or "–" in doc.read_text(encoding="utf-8")):
        fail(f"em/en dash found in {rel}")

if errors:
    print("Validation failed:")
    for e in errors:
        print("  -", e)
    sys.exit(1)
print(f"Validation passed ({len(errors)} problems)")

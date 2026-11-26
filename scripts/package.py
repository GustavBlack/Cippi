"""Build the release zip from extension/.

Usage: python scripts/package.py
Reads the version from extension/manifest.json and writes
dist/<slug>-<version>.zip with the manifest at the zip root.
"""
import hashlib
import json
import pathlib
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
DIST = ROOT / "dist"

def main() -> int:
    manifest = json.loads((EXT / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    slug = manifest["name"].lower().replace(" ", "-")

    DIST.mkdir(exist_ok=True)
    zip_path = DIST / f"{slug}-{version}.zip"
    if zip_path.exists():
        zip_path.unlink()

    count = 0
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for item in sorted(EXT.rglob("*")):
            if not item.is_file():
                continue
            if item.name.startswith("."):
                continue
            zf.write(item, item.relative_to(EXT))
            count += 1

    sha = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    size = zip_path.stat().st_size
    print(f"Wrote {zip_path.relative_to(ROOT)} ({count} files, {size} bytes)")
    print(f"SHA256: {sha}")
    return 0

if __name__ == "__main__":
    sys.exit(main())

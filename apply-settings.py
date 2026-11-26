#!/usr/bin/env python3
import json, sys
from pathlib import Path
from urllib.parse import urlsplit
root = Path(__file__).resolve().parent
config = json.loads(Path(sys.argv[1]).read_text())
url = config["webui_url"].rstrip("/")
u = urlsplit(url)
if u.scheme not in ("http", "https") or not u.hostname or u.username or u.password or u.query or u.fragment or u.path:
    raise ValueError("Expected plain WebUI origin without credentials")
(root / "config.js").write_text("export const WEBUI_URL = " + json.dumps(url) + ";\n")
(root / "native-config.json").write_text(json.dumps(config["native"], indent=2) + "\n")
manifest = json.loads((root / "manifest.json").read_text())
manifest["host_permissions"] = [url + "/*"]
(root / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
print("Settings applied. Reload the extension and enter WebUI credentials in its popup.")

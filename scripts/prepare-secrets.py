"""Export only connection credentials from the existing authorized local bot.

No network calls, new login, or Telegram actions. Output files are ignored by Git.
"""
import argparse
import base64
import ipaddress
import json
import os
from pathlib import Path
import secrets
import sqlite3
import struct

parser = argparse.ArgumentParser()
parser.add_argument("source", type=Path, help="Existing birthday-bot-yandex-books directory")
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent
private = root / "private"
private.mkdir(mode=0o700, exist_ok=True)

# dotenv in the existing project writes quoted values on single lines.
cfg = {}
for line in (args.source / ".env").read_text().splitlines():
    if line.strip() and not line.lstrip().startswith("#") and "=" in line:
        key, value = line.split("=", 1)
        cfg[key.strip()] = value.strip().strip("\"'")
session_file = (args.source / "data/birthday-creator.session").resolve()
db = sqlite3.connect(session_file.as_uri() + "?mode=ro", uri=True)
try:
    dc, host, port, auth_key = db.execute("select dc_id, server_address, port, auth_key from sessions").fetchone()
finally:
    db.close()
if not auth_key or len(auth_key) != 256:
    raise SystemExit("Missing authorized Telegram session")
if ipaddress.ip_address(host).version != 4:
    raise SystemExit("This test exporter supports IPv4 sessions only")
session = "1" + base64.urlsafe_b64encode(struct.pack(">B4sH256s", dc, ipaddress.ip_address(host).packed, port, auth_key)).decode()
target = private / "cloudflare-secrets.json"
previous = json.loads(target.read_text()) if target.exists() else {}
values = {key: cfg[key] for key in ("TELEGRAM_API_ID", "TELEGRAM_API_HASH", "OWNER_TELEGRAM_ID")}
values.update(TELEGRAM_SESSION=session, TEST_ADMIN_TOKEN=previous.get("TEST_ADMIN_TOKEN", secrets.token_urlsafe(48)))
for file, content in [(target, json.dumps(values)), (root / ".dev.vars", "\n".join(k + "=" + json.dumps(v) for k, v in values.items()) + "\n")]:
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as output:
        output.write(content)
    file.chmod(0o600)
print("Prepared five secrets in ignored files; values not displayed.")

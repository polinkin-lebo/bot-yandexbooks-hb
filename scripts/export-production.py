"""Prepare private migration payload; never write team data into tracked files."""
import argparse
from datetime import date
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys

parser = argparse.ArgumentParser()
parser.add_argument("source", type=Path)
args = parser.parse_args()
source = args.source.resolve()
root = Path(__file__).resolve().parent.parent
private = root / "private"
private.mkdir(mode=0o700, exist_ok=True)
spec = importlib.util.spec_from_file_location("birthday_domain", source / "birthday_bot/domain.py")
domain = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = domain
spec.loader.exec_module(domain)
members = domain.load_members(source / "birthdays.json")
raw_members = {m["login"]: m for m in json.loads((source / "birthdays.json").read_text())["members"]}
by_login = {m.login: m for m in members}
db = sqlite3.connect((source / "data/bot.sqlite3").as_uri() + "?mode=ro", uri=True)
db.row_factory = sqlite3.Row
events = []
for row in db.execute("select * from events"):
    event = domain.Event(by_login[row["login"]], date.fromisoformat(row["birthday"]))
    events.append({"key": row["key"], "login": row["login"], "birthday": row["birthday"], "title": event.title,
                   "text": event.text, "chatId": str(row["chat_id"]) if row["chat_id"] else None,
                   "accessHash": row["access_hash"], "inviteUrl": row["invite_url"],
                   "createStarted": bool(row["create_started"]), "avatarSet": bool(row["avatar_set"])})
offset = db.execute("select value from settings where key='offset'").fetchone()
payload = {
    "members": [{"login": m.login, "displayName": m.display_name, "birthday": m.birthday, "telegramUsername": raw_members[m.login].get("telegram_username")} for m in members],
    "events": events,
    "subscribers": [{"userId": r["user_id"], "active": bool(r["active"])} for r in db.execute("select * from subscribers")],
    "deliveries": [{"eventKey": r["event_key"], "userId": r["user_id"], "status": r["status"], "messageId": r["message_id"]} for r in db.execute("select * from deliveries")],
    "processedUpdates": [r[0] for r in db.execute("select id from processed_updates")],
    "offset": int(offset[0]) if offset else 0,
}
db.close()
cfg = {}
for line in (source / ".env").read_text().splitlines():
    if line.strip() and not line.lstrip().startswith("#") and "=" in line:
        k, v = line.split("=", 1)
        cfg[k.strip()] = v.strip().strip("\"'")
values = json.loads((private / "cloudflare-secrets.json").read_text())
old_file = private / "production-secrets.json"
old = json.loads(old_file.read_text()) if old_file.exists() else {}
values["BOT_TOKEN"] = cfg["BOT_TOKEN"]
values["WEBHOOK_SECRET"] = old.get("WEBHOOK_SECRET", secrets.token_hex(32))
for file, data in [(private / "production-import.json", payload), (old_file, values)]:
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as output:
        json.dump(data, output, ensure_ascii=False)
    file.chmod(0o600)
print(json.dumps({"members": len(members), "events": len(events), "subscribers": len(payload["subscribers"]), "deliveries": len(payload["deliveries"]), "privateFilesPrepared": True}))

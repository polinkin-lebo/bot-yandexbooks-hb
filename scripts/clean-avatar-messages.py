"""Delete only photo-change service messages in the recorded birthday groups."""
import asyncio
import json
from pathlib import Path

from telethon import TelegramClient, types
from telethon.sessions import StringSession

private = Path(__file__).resolve().parent.parent / "private"
cfg = json.loads((private / "production-secrets.json").read_text())
status = json.loads((private / "production-status.json").read_text())
snapshot = json.loads((private / "production-backup.json").read_text())
assert not status["enabled"] and not status["running"], "Pause the cloud scheduler first"
PHOTO_ACTIONS = (types.MessageActionChatEditPhoto, types.MessageActionChatDeletePhoto)


async def main():
    client = TelegramClient(StringSession(cfg["TELEGRAM_SESSION"]), int(cfg["TELEGRAM_API_ID"]), cfg["TELEGRAM_API_HASH"], request_retries=0, connection_retries=1, auto_reconnect=False, timeout=15)
    report = []
    try:
        await client.connect()
        assert str((await client.get_me()).id) == cfg["OWNER_TELEGRAM_ID"]
        for event in snapshot["data"]["event:"].values():
            if not event.get("chatId"):
                continue
            peer = types.InputPeerChannel(int(event["chatId"]), int(event["accessHash"]))
            ids, kept = [], []
            async for message in client.iter_messages(peer):
                (ids if isinstance(message.action, PHOTO_ACTIONS) else kept).append(message.id)
            for offset in range(0, len(ids), 100):
                await client.delete_messages(peer, ids[offset:offset + 100], revoke=True)
            remaining, after = [], []
            async for message in client.iter_messages(peer):
                if isinstance(message.action, PHOTO_ACTIONS):
                    remaining.append(message.id)
                else:
                    after.append(message.id)
            assert not remaining, event["key"]
            assert set(kept).issubset(after), "Non-photo messages must remain intact"
            report.append({"event": event["key"], "deleted": ids, "remainingPhotoMessages": 0, "otherMessagesPreserved": True})
    finally:
        await client.disconnect()
    (private / "avatar-message-cleanup.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({"groups": len(report), "deleted": sum(len(r["deleted"]) for r in report), "remainingPhotoMessages": 0, "otherMessagesPreserved": True}))


asyncio.run(main())

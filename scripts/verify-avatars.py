"""Read back installed Telegram photos while the cloud scheduler is paused."""
import asyncio
import argparse
import json
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageStat
from telethon import TelegramClient, functions, types
from telethon.sessions import StringSession

root = Path(__file__).resolve().parent.parent
private = root / "private"
cfg = json.loads((private / "production-secrets.json").read_text())
status = json.loads((private / "production-status.json").read_text())
snapshot = json.loads((private / "production-backup.json").read_text())
parser = argparse.ArgumentParser()
parser.add_argument("--source", default="figma-background-avatars")
args = parser.parse_args()
assert not status["enabled"] and not status["running"], "Pause the cloud before using its session locally"
assert status["avatarSync"]["pending"] == 0, "Wait for cloud avatar updates to finish"


async def main():
    output = private / "balloon-live-avatars"
    output.mkdir(mode=0o700, exist_ok=True)
    client = TelegramClient(StringSession(cfg["TELEGRAM_SESSION"]), int(cfg["TELEGRAM_API_ID"]), cfg["TELEGRAM_API_HASH"], request_retries=0, connection_retries=1, auto_reconnect=False, timeout=15)
    report = []
    try:
        await client.connect()
        assert str((await client.get_me()).id) == cfg["OWNER_TELEGRAM_ID"]
        for event in snapshot["data"]["event:"].values():
            if not event.get("avatarRevision") or not event.get("chatId"):
                continue
            peer = types.InputChannel(int(event["chatId"]), int(event["accessHash"]))
            full = await client(functions.channels.GetFullChannelRequest(peer))
            chat = next(c for c in full.chats if str(c.id) == event["chatId"])
            assert str(chat.photo.photo_id) == event["avatarPhotoId"]
            file = await client.download_profile_photo(chat, file=str(output / (event["login"] + ".jpg")))
            assert file
            actual = Image.open(file).convert("RGB")
            source = Image.open(private / args.source / (event["login"] + ".png")).convert("RGB").resize(actual.size, Image.Resampling.LANCZOS)
            mask = Image.new("L", actual.size)
            ImageDraw.Draw(mask).ellipse((actual.width * .04, actual.height * .04, actual.width * .96, actual.height * .96), fill=255)
            error = sum(ImageStat.Stat(ImageChops.difference(source, actual), mask).mean) / 3
            full_error = sum(ImageStat.Stat(ImageChops.difference(source, actual)).mean) / 3
            assert error < 15, (event["login"], error)
            assert full_error < 15, (event["login"], "Square image including corners must match", full_error)
            report.append({"login": event["login"], "title": chat.title, "photoIdMatches": True, "pixelMeanError": round(error, 2), "fullSquareMeanError": round(full_error, 2)})
    finally:
        await client.disconnect()
    (private / "balloon-avatar-verification.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print(json.dumps({"verified": len(report), "photos": report}, ensure_ascii=False))


asyncio.run(main())

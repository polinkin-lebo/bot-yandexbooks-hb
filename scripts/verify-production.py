"""Read live Telegram evidence; optionally send /start and /status to this bot.

Run only after cloud status reports all due groups ready: this reuses the
authorized session sequentially, never alongside cloud group creation.
"""
import argparse
import asyncio
import json
import os
from pathlib import Path
import subprocess
from telethon import TelegramClient, functions, types
from telethon.sessions import StringSession

parser = argparse.ArgumentParser()
parser.add_argument("--send-commands", action="store_true")
parser.add_argument("--check-commands", action="store_true")
parser.add_argument("--subscribe", action="store_true")
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent
private = root / "private"
cfg = json.loads((private / "production-secrets.json").read_text())
status = json.loads((private / "production-status.json").read_text())
snapshot = json.loads((private / "production-backup.json").read_text())
if not status.get("lastTick", {}).get("complete"):
    raise SystemExit("Cloud group preparation must finish before sequential verification.")
START_TEXT = subprocess.check_output(["node", "--input-type=module", "-e", "import { START_TEXT } from './src/domain.js'; process.stdout.write(START_TEXT)"], cwd=root, text=True)

def save(name, data):
    file = private / name
    fd = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as output:
        json.dump(data, output, ensure_ascii=False, indent=2)

async def main():
    client = TelegramClient(StringSession(cfg["TELEGRAM_SESSION"]), int(cfg["TELEGRAM_API_ID"]), cfg["TELEGRAM_API_HASH"], request_retries=0, connection_retries=1, auto_reconnect=False, timeout=15)
    try:
        await client.connect()
        me = await client.get_me()
        assert str(me.id) == cfg["OWNER_TELEGRAM_ID"]
        bot = await client.get_entity("yandexbooks_hb_bot")
        if args.send_commands:
            a = await client.send_message(bot, "/start")
            b = await client.send_message(bot, "/status")
            save("command-test.json", {"startRequestId": a.id, "statusRequestId": b.id})
            print(json.dumps({"realCommandsSent": ["/start", "/status"]}))
            return
        result = {"groups": [], "remindersVerified": 0}
        messages = await client.get_messages(bot, limit=30)
        data = snapshot["data"]
        due = status["lastTick"]["due"]
        avatars = private / "production-live-avatars"
        avatars.mkdir(exist_ok=True, mode=0o700)
        for key in due:
            event = data["event:"]["event:" + key]
            peer = types.InputChannel(int(event["chatId"]), int(event["accessHash"]))
            full = await client(functions.channels.GetFullChannelRequest(peer))
            chat = next(c for c in full.chats if c.id == int(event["chatId"]))
            members = await client.get_participants(peer, limit=3)
            assert chat.title == event["title"] and not chat.username and chat.creator
            assert full.full_chat.participants_count == 1 and len(members) == 1 and members[0].id == me.id
            photo = await client.download_profile_photo(chat, file=str(avatars / (event["login"] + ".jpg")))
            assert photo and Path(photo).stat().st_size > 1000
            delivery = data["delivery:"][f"delivery:{key}:{me.id}"]
            assert delivery["status"] == "sent"
            # Bot API message IDs and the user's MTProto IDs are different.
            # Verify the actual user-visible text and invitation instead.
            message = next((m for m in messages if not m.out and m.raw_text == event["text"]), None)
            assert message and message.raw_text == event["text"]
            buttons = message.reply_markup.rows[0].buttons
            url = getattr(buttons[0], "url", None) or getattr(getattr(buttons[0], "type", None), "url", None)
            assert buttons[0].text == "Добавиться" and url == event["inviteUrl"]
            assert buttons[1].text == "В другой раз"
            result["groups"].append({"key": key, "title": chat.title, "private": True, "ownerOnly": True, "avatarDownloaded": True})
            result["remindersVerified"] += 1
        if args.check_commands or args.subscribe:
            sent = json.loads((private / "command-test.json").read_text())
            messages = await client.get_messages(bot, limit=20)
            start = next((m for m in messages if not m.out and m.id > sent["startRequestId"] and m.raw_text == START_TEXT), None)
            assert start and start.reply_markup
            buttons = start.reply_markup.rows[0].buttons
            assert [b.text for b in buttons] == ["Участвую", "Нет, спасибо"]
            assert any(not m.out and m.id > sent["statusRequestId"] and m.raw_text == "Ты подписан на напоминания." for m in messages)
            result.update(startVerified=True, statusVerified=True, startButtonsVerified=True)
            if args.subscribe:
                await client(functions.messages.GetBotCallbackAnswerRequest(peer=bot, msg_id=start.id, data=b"subscribe"))
                result["realSubscribeButtonPressed"] = True
        save("production-live-verification.json", result)
        print(json.dumps(result, ensure_ascii=False))
    finally:
        await client.disconnect()

asyncio.run(main())

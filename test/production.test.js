import { test } from "node:test";
import assert from "node:assert/strict";
import { BirthdayEngine } from "../src/engine.js";
import { BotError } from "../src/bot-api.js";
import { dueEvents, formatEvent, telegramUsername, moscowDate, START_TEXT } from "../src/domain.js";
import { same } from "../src/common.js";

const MEMBER = { login: "test-person", displayName: "Маша Примерова", birthday: "12-02" };
function fixture(members = [MEMBER]) {
  const data = new Map(), calls = [], groups = [];
  let alarm = null;
  const storage = {
    async get(k) { return structuredClone(data.get(k)); },
    async put(k, v) { if (typeof k === "object") { for (const [a, b] of Object.entries(k)) data.set(a, structuredClone(b)); } else data.set(k, structuredClone(v)); },
    async list({ prefix }) { return new Map([...data].filter(([k]) => k.startsWith(prefix)).sort()); },
    async getAlarm() { return alarm; }, async setAlarm(v) { alarm = v; },
  };
  const env = { TEST_ADMIN_TOKEN: "a".repeat(48), WEBHOOK_SECRET: "w".repeat(48), BOT_TOKEN: "not-real", OWNER_TELEGRAM_ID: "1" };
  const telegram = {
    async owner() { return { id: "1" }; },
    async create(title, marker) { groups.push({ title, marker }); return { chatId: "100", accessHash: "200" }; },
    async photo() {}, async invite() { return "https://t.me/+test-invite"; }, async clearAbout() {}, async recover() { return null; },
    async rename(group, title) { calls.push({ renamed: group.chatId, title }); },
  };
  const engine = new BirthdayEngine({ storage }, env, async (_env, run) => run(telegram));
  engine.bot = {
    async send(id, text, keyboard) { calls.push({ id, text, keyboard }); return { message_id: calls.length }; },
    async call(method, params) { calls.push({ method, params }); return true; },
  };
  data.set("config", { members, enabled: true, offset: 10 });
  data.set("subscriber:1", { userId: 1, active: true });
  for (const m of members) data.set(`avatar:${m.login}`, new ArrayBuffer(10));
  return { engine, storage, data, calls, groups, telegram, env };
}
test("Moscow date changes at local midnight, not UTC midnight", () => {
  assert.equal(moscowDate(new Date("2026-11-27T21:01:00Z")), "2026-11-28");
});
test("window includes today and day ten, excludes yesterday and day eleven", () => {
  const dates = ["11-26", "11-27", "12-07", "12-08"].map((birthday, i) => ({ ...MEMBER, login: `p${i}`, birthday }));
  assert.deepEqual(dueEvents(dates, "2026-11-27").map(x => x.login), ["p1", "p2"]);
});
test("year rollover and leap-day policy match the original bot", () => {
  assert.equal(dueEvents([{ ...MEMBER, birthday: "01-02" }], "2026-12-27")[0].key, "test-person:2027");
  assert.equal(dueEvents([{ ...MEMBER, birthday: "02-29" }], "2027-02-18")[0].birthday, "2027-02-28");
});
test("short first name and surname appear in title and full-date reminder", () => {
  const event = dueEvents([MEMBER], "2026-11-27")[0];
  assert.equal(event.title, "др Маша Примерова | 2 дек");
  assert.match(event.text, /^Маша Примерова празднует свой день рождения 2 декабря/);
});
test("create, photo, invite, delivery survive repeated ticks without duplicates", async () => {
  const f = fixture();
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(f.groups.length, 1);
  assert.equal(f.calls.filter(c => c.text?.includes("празднует")).length, 1);
  assert.equal(f.data.get("delivery:test-person:2026:1").status, "sent");
  assert.equal(f.calls[0].keyboard[0][0].url, "https://t.me/+test-invite");
});
test("imported sent delivery is never sent again", async () => {
  const f = fixture(), event = dueEvents([MEMBER], "2026-11-27")[0];
  f.data.set(`event:${event.key}`, { ...event, chatId: "100", avatarSet: true, inviteUrl: "https://t.me/+old" });
  f.data.set(`delivery:${event.key}:1`, { status: "sent", eventKey: event.key, userId: 1 });
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(f.groups.length, 0);
  assert.equal(f.calls.length, 0);
});
test("uncertain create is recovered or blocked, never repeated", async () => {
  const f = fixture(), event = dueEvents([MEMBER], "2026-11-27")[0];
  f.data.set(`event:${event.key}`, { ...event, createStarted: true });
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(f.groups.length, 0);
  assert.equal(f.data.get(`event:${event.key}`).createStarted, true);
});
test("Telegram flood wait is persisted and suppresses creation attempts", async () => {
  const f = fixture(); let attempts = 0;
  f.telegram.create = async () => { attempts++; throw Object.assign(new Error("FLOOD_WAIT"), { seconds: 300, code: 420 }); };
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(attempts, 1);
  assert.ok(f.data.get("flood-until") > Date.now());
  assert.equal(f.data.get("event:test-person:2026").createStarted, false);
});
test("send timeout is uncertain and is not automatically resent", async () => {
  const f = fixture();
  const send = f.engine.bot.send;
  let attempts = 0;
  f.engine.bot.send = async (id, text, keyboard) => { if (text.includes("празднует")) { attempts++; throw new Error("timeout"); } return send(id, text, keyboard); };
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(attempts, 1);
  assert.equal(f.data.get("delivery:test-person:2026:1").status, "uncertain");
});
test("explicit 429 is retried later while a blocked subscriber is disabled", async () => {
  const f = fixture(); let attempts = 0;
  f.engine.bot.send = async () => { attempts++; throw new BotError("sendMessage", { error_code: 429, parameters: { retry_after: 60 } }); };
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(attempts, 1);
  assert.equal(f.data.get("delivery:test-person:2026:1").status, "retry");
  f.data.get("delivery:test-person:2026:1").retryAt = 0;
  f.engine.bot.send = async () => { throw new BotError("sendMessage", { error_code: 403 }); };
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(f.data.get("subscriber:1").active, false);
});
test("duplicate webhook is queued once, unauthenticated update is rejected", async () => {
  const f = fixture();
  const request = secret => new Request("https://example.test/telegram", { method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret }, body: JSON.stringify({ update_id: 12, message: { text: "/start", chat: { id: 1, type: "private" }, from: { id: 1 } } }) });
  assert.equal((await f.engine.fetch(request("wrong"))).status, 401);
  await f.engine.fetch(request(f.env.WEBHOOK_SECRET));
  await f.engine.fetch(request(f.env.WEBHOOK_SECRET));
  await f.engine.processUpdates();
  await f.engine.fetch(request(f.env.WEBHOOK_SECRET));
  await f.engine.processUpdates();
  assert.equal(f.calls.filter(c => c.text === START_TEXT).length, 1);
});
test("stop disables reminders and skip declines only a single birthday", async () => {
  const f = fixture();
  await f.engine.processUpdate({ callback_query: { id: "q", from: { id: 1 }, message: { message_id: 3, chat: { id: 1, type: "private" } }, data: "skip:test-person:2026" } });
  assert.equal(f.data.get("subscriber:1").active, true);
  await f.engine.processUpdate({ message: { text: "/stop", from: { id: 1 }, chat: { id: 1, type: "private" } } });
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(f.calls.filter(c => c.text?.includes("празднует")).length, 0);
});
test("admin token comparison rejects missing or differently sized tokens", () => {
  assert.equal(same(undefined, undefined), false);
  assert.equal(same("short", "short"), false);
  assert.equal(same("a".repeat(48), "a".repeat(48)), true);
  assert.equal(same("b".repeat(48), "a".repeat(48)), false);
});
test("two birthdays on the same date produce separate groups on successive ticks", async () => {
  const f = fixture([MEMBER, { ...MEMBER, login: "another-person", displayName: "Паша Другой" }]);
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(f.groups.length, 1);
  assert.equal(f.data.get("last-tick").complete, false);
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(f.groups.length, 2);
  assert.notEqual(f.groups[0].marker, f.groups[1].marker);
  assert.equal(f.data.get("last-tick").complete, true);
  assert.equal(f.calls.filter(c => c.text?.includes("празднует")).length, 2);
});
test("missing avatar prevents creation and reminder delivery", async () => {
  const f = fixture(); f.data.delete(`avatar:${MEMBER.login}`);
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(f.groups.length, 0);
  assert.equal(f.calls.filter(c => c.text?.includes("празднует")).length, 0);
});
test("expired callback still confirms a persisted subscription", async () => {
  const f = fixture();
  f.engine.bot.call = async () => { throw new BotError("answerCallbackQuery", { error_code: 400 }); };
  await f.engine.processUpdate({ callback_query: { id: "old", from: { id: 2 }, message: { chat: { id: 2, type: "private" } }, data: "subscribe" } });
  assert.equal(f.data.get("subscriber:2").active, true);
  assert.ok(f.calls.some(c => c.id === 2 && c.text.includes("Супер!")));
});
test("wake replaces an expired alarm after an interrupted run", async () => {
  const f = fixture();
  await f.storage.setAlarm(Date.now() - 60000);
  await f.engine.wake(1000);
  assert.ok(await f.storage.getAlarm() > Date.now());
});
test("webhook accepts a reset update ID lower than the old polling offset", async () => {
  const f = fixture();
  const request = new Request("https://example.test/telegram", { method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": f.env.WEBHOOK_SECRET }, body: JSON.stringify({ update_id: 3, message: { text: "/start", chat: { id: 1, type: "private" }, from: { id: 1 } } }) });
  await f.engine.fetch(request);
  assert.equal(f.data.get("update:3").status, "done");
  assert.equal(f.calls.filter(c => c.text === START_TEXT).length, 1);
});
test("Staff handle follows the full display name only in reminder text", () => {
  const e = formatEvent({ ...MEMBER, telegramUsername: "@test_person" }, "2026-12-02");
  assert.equal(e.title, "др Маша Примерова | 2 дек");
  assert.match(e.text, /^Маша Примерова @test_person празднует/);
  assert.equal(telegramUsername("not a valid handle"), null);
  assert.doesNotMatch(formatEvent(MEMBER, "2026-12-02").text, /@/);
});
test("presentation updates rename and edit existing records without sending again", async () => {
  const f = fixture([{ ...MEMBER, telegramUsername: "test_person" }]);
  const config = { ...f.data.get("config"), presentationEnabled: true };
  const event = { ...dueEvents([MEMBER], "2026-11-27")[0], title: "др 2 дек | Маша Примерова", chatId: "100", avatarSet: true, inviteUrl: "https://t.me/+old" };
  const keyboard = [[{ text: "Добавиться", url: event.inviteUrl }, { text: "В другой раз", callback_data: `skip:${event.key}` }]];
  f.data.set(`event:${event.key}`, event);
  f.data.set(`delivery:${event.key}:1`, { status: "sent", eventKey: event.key, userId: 1, messageId: 123, keyboard });
  await f.engine.tick(config, "2026-11-27");
  await f.engine.tick(config, "2026-11-27");
  assert.equal(f.groups.length, 0);
  assert.equal(f.calls.filter(c => c.renamed).length, 1);
  assert.equal(f.calls.filter(c => c.method === "editMessageText").length, 1);
  assert.equal(f.calls.filter(c => c.text).length, 0);
  assert.deepEqual(f.calls.find(c => c.method === "editMessageText").params.reply_markup.inline_keyboard, keyboard);
  assert.equal(f.data.get(`delivery:${event.key}:1`).status, "sent");
});
test("editing a declined reminder never restores its buttons", async () => {
  const f = fixture([{ ...MEMBER, telegramUsername: "test_person" }]);
  const event = { ...dueEvents([MEMBER], "2026-11-27")[0], chatId: "100", avatarSet: true, inviteUrl: "https://t.me/+old" };
  f.data.set(`event:${event.key}`, event);
  f.data.set(`delivery:${event.key}:1`, { status: "sent", eventKey: event.key, userId: 1, messageId: 123, skipped: true, keyboard: [] });
  await f.engine.syncPresentation({ ...f.data.get("config"), presentationEnabled: true });
  assert.deepEqual(f.calls.find(c => c.method === "editMessageText").params.reply_markup.inline_keyboard, []);
});

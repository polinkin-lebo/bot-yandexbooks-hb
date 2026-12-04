import { test } from "node:test";
import assert from "node:assert/strict";
import { BirthdayEngine } from "../src/engine.js";
import { BotError } from "../src/bot-api.js";
import { dueEvents, formatEvent, telegramUsername, moscowDate, START_TEXT, START_DESCRIPTION, SUBSCRIBED_TEXT } from "../src/domain.js";
import { same } from "../src/common.js";
import { photoChangeMessageIds, botSetupMessageIds, hideCreationForOwner } from "../src/telegram.js";
import { Api } from "telegram";

test("photo cleanup selects only photo-change service messages from the updated channel", () => {
  const action = new Api.MessageActionChatEditPhoto({ photo: new Api.PhotoEmpty({ id: 1n }) });
  const photo = (id, channelId) => ({ message: { id, peerId: new Api.PeerChannel({ channelId: BigInt(channelId) }), action } });
  const updates = [photo(10, 100), photo(11, 200), { message: { id: 12, peerId: new Api.PeerChannel({ channelId: 100n }), message: "Собираем подарок" } }, { message: { id: 13, peerId: new Api.PeerChannel({ channelId: 100n }), action: new Api.MessageActionChatEditTitle({ title: "Новый заголовок" }) } }];
  assert.deepEqual(photoChangeMessageIds(updates, "100"), [10]);
  assert.deepEqual(photoChangeMessageIds(undefined, "100"), []);
});
test("setup cleanup deletes only invitations of the two known bots in the selected chat", () => {
  const message = (id, channelId, action) => ({ id, peerId: new Api.PeerChannel({ channelId: BigInt(channelId) }), action });
  const add = users => new Api.MessageActionChatAddUser({ users: users.map(BigInt) });
  const messages = [message(1, 100, new Api.MessageActionChannelCreate({ title: "Чат" })), message(3, 100, add([11])), message(4, 100, add([22])), message(5, 100, add([33])), message(6, 100, add([11, 33])), message(7, 200, add([11])), message(8, 100, undefined), message(9, 100, add([11, 22]))];
  assert.deepEqual(botSetupMessageIds(messages, "100", ["11", "22"]), [3, 4, 9]);
  assert.deepEqual(botSetupMessageIds(undefined, "100", ["11"]), []);
});

const MEMBER = { login: "test-person", displayName: "Маша Примерова", birthday: "12-02" };
function fixture(members = [MEMBER]) {
  const data = new Map(), calls = [], groups = [];
  let alarm = null;
  const storage = {
    async get(k) { return structuredClone(data.get(k)); },
    async put(k, v) { if (typeof k === "object") { for (const [a, b] of Object.entries(k)) data.set(a, structuredClone(b)); } else data.set(k, structuredClone(v)); },
    async list({ prefix }) { return new Map([...data].filter(([k]) => k.startsWith(prefix)).sort()); },
    async delete(k) { if (Array.isArray(k)) return k.reduce((n, key) => n + Number(data.delete(key)), 0); return data.delete(k); },
    async getAlarm() { return alarm; }, async setAlarm(v) { alarm = v; },
    async deleteAlarm() { alarm = null; },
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
    async send(id, text, keyboard, entities) { calls.push({ id, text, keyboard, ...(entities ? { entities } : {}) }); return { message_id: calls.length }; },
    async call(method, params) { calls.push({ method, params }); return true; },
  };
  data.set("config", { members, enabled: true, offset: 10 });
  data.set("subscriber:1", { userId: 1, active: true });
  for (const m of members) data.set(`avatar:${m.login}`, new ArrayBuffer(10));
  return { engine, storage, data, calls, groups, telegram, env };
}

test("scenario reset requires a paused bot and an exact set of deleted chats", async () => {
  const f = fixture(); f.data.set("group:test-person", { chatId: "100" });
  const reset = deletedChatIds => f.engine.fetch(new Request("https://example.test/admin/reset-scenario", { method: "POST", headers: { Authorization: `Bearer ${f.env.TEST_ADMIN_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ resetId: "test-reset", deletedChatIds }) }));
  assert.equal((await reset(["100"])).status, 409);
  f.data.get("config").enabled = false;
  assert.equal((await reset(["999"])).status, 400);
  assert.equal(f.data.has("group:test-person"), true);
  f.data.set("delivery:test", { status: "sent" }); f.data.set("flood-until", 12345); f.data.set("portrait-meta:test-person", { fileId: "cached" });
  assert.equal((await reset(["100"])).status, 200);
  assert.equal(f.data.has("group:test-person"), false); assert.equal(f.data.has("subscriber:1"), false); assert.equal(f.data.has("delivery:test"), false);
  assert.equal(f.data.has("avatar:test-person"), true); assert.equal(f.data.has("portrait-meta:test-person"), true); assert.equal(f.data.get("config").members.length, 1); assert.equal(f.data.get("flood-until"), 12345);
  assert.equal(f.data.get("config").awaitingFirstSubscription, true);
  f.data.set("subscriber:2", { active: true });
  assert.equal((await (await reset(["100"])).json()).alreadyReset, true);
  assert.equal(f.data.has("subscriber:2"), true);
});
test("after a reset only Telegram Start opens the subscription gate", async () => {
  const f = fixture(); f.data.delete("subscriber:1");
  const config = { ...f.data.get("config"), annualEnabled: true, awaitingFirstSubscription: true }; f.data.set("config", config);
  let ticks = 0; f.engine.annual.tick = async () => { ticks++; };
  await f.engine.tick(config); assert.equal(ticks, 0);
  await f.engine.processUpdate({ message: { text: "/status", chat: { id: 1, type: "private" }, from: { id: 1 } } });
  await f.engine.tick(config); assert.equal(ticks, 0);
  await f.engine.processUpdate({ message: { text: "/start", chat: { id: 1, type: "private" }, from: { id: 1 } } });
  await f.engine.tick(config); assert.equal(ticks, 1); assert.equal(f.data.get("config").awaitingFirstSubscription, false);
});
test("first-time owner test clears only the owner's state and preserves permanent chats and other users", async () => {
  const f = fixture(); f.data.set("group:test-person", { chatId: "100" }); f.data.set("delivery:test:1", { userId: 1 });
  f.data.set("subscriber:2", { userId: 2, active: true }); f.data.set("delivery:test:2", { userId: 2 }); f.data.set("user-lifecycle:1", { enabled: true });
  const request = () => new Request("https://example.test/admin/reset-owner-test", { method: "POST", headers: { Authorization: `Bearer ${f.env.TEST_ADMIN_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ resetId: "first-time" }) });
  assert.equal((await f.engine.fetch(request())).status, 409);
  f.data.get("config").enabled = false;
  const response = await f.engine.fetch(request()); assert.equal(response.status, 200);
  assert.equal(f.data.has("subscriber:1"), false); assert.equal(f.data.has("user-lifecycle:1"), false); assert.equal(f.data.has("delivery:test:1"), false);
  assert.equal(f.data.has("group:test-person"), true); assert.equal(f.data.get("subscriber:2").active, true); assert.equal(f.data.has("delivery:test:2"), true); assert.equal(f.data.has("avatar:test-person"), true);
  f.data.set("subscriber:1", { active: true }); await f.engine.fetch(request()); assert.equal(f.data.get("subscriber:1").active, true);
});
test("restoring a confirmed-deleted group keeps sent invitations for link replacement without resending", async () => {
  const f = fixture(); const event = { ...formatEvent(MEMBER, "2026-12-02"), chatId: "100", accessHash: "200", inviteUrl: "https://t.me/+old", avatarSet: true };
  f.data.set("group:test-person", event); f.data.set(`event:${event.key}`, event); f.data.set(`delivery:${event.key}:1`, { eventKey: event.key, userId: 1, status: "sent", messageId: 12, skipped: true });
  const request = chatId => new Request("https://example.test/admin/recreate-deleted-groups", { method: "POST", headers: { Authorization: `Bearer ${f.env.TEST_ADMIN_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ resetId: "restore-test", groups: [{ login: MEMBER.login, chatId }] }) });
  assert.equal((await f.engine.fetch(request("100"))).status, 409); f.data.get("config").enabled = false;
  assert.equal((await f.engine.fetch(request("999"))).status, 400); assert.equal(f.data.has("group:test-person"), true);
  assert.equal((await f.engine.fetch(request("100"))).status, 200);
  assert.equal(f.data.has("group:test-person"), false); assert.equal(f.data.get(`event:${event.key}`).chatId, undefined); assert.equal(f.data.get(`event:${event.key}`).createStarted, false);
  assert.equal(f.data.get(`delivery:${event.key}:1`).status, "sent"); assert.equal(f.data.get(`delivery:${event.key}:1`).messageId, 12); assert.equal(f.data.get(`delivery:${event.key}:1`).skipped, false);
  f.data.set("group:test-person", { chatId: "300" }); await f.engine.fetch(request("100")); assert.equal(f.data.get("group:test-person").chatId, "300");
});

test("chat avatar import reads only the matching private asset", async () => {
  const f = fixture(); const fetched = [];
  f.env.PORTRAITS = { async fetch(url) { fetched.push(url); return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } }); } };
  const response = await f.engine.fetch(new Request("https://example.test/admin/avatar/test-person", { method: "POST", headers: { Authorization: `Bearer ${f.env.TEST_ADMIN_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ sourceAsset: "chat-avatars/test-person.png" }) }));
  assert.equal(response.status, 200);
  assert.deepEqual(fetched, ["https://portraits.internal/chat-avatars/test-person.png"]);
  assert.equal(f.data.get("avatar-meta:test-person").bytes, 4);
});
test("chat avatar import rejects paths outside the selected employee asset", async () => {
  const f = fixture(); let fetched = false;
  f.env.PORTRAITS = { async fetch() { fetched = true; } };
  for (const sourceAsset of ["chat-avatars/another-person.png", "../secrets.json", "https://example.com/avatar.png"]) {
    const response = await f.engine.fetch(new Request("https://example.test/admin/avatar/test-person", { method: "POST", headers: { Authorization: `Bearer ${f.env.TEST_ADMIN_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ sourceAsset }) }));
    assert.equal(response.status, 400);
  }
  assert.equal(fetched, false);
});
test("Telegram Start subscribes immediately and sends one balloon without a second welcome or Start button", async () => {
  const f = fixture();
  f.data.set("config", { ...f.data.get("config"), featuresEnabled: true, subscriptionSticker: "one-balloon", groupStickers: { 0: "three-balloons" } });
  await f.engine.processUpdate({ message: { text: "/start", chat: { id: 2, type: "private" }, from: { id: 2 } } });
  assert.deepEqual(f.calls[0], { method: "sendSticker", params: { chat_id: 2, sticker: "one-balloon" } });
  assert.equal(f.calls[1].text, SUBSCRIBED_TEXT);
  assert.deepEqual(f.calls[1].keyboard, [[{ text: "Ближайшие дни рождения", callback_data: "menu:upcoming" }]]);
  assert.equal(f.calls.filter(c => c.text).length, 1);
  assert.equal(f.calls.some(c => c.text === START_TEXT), false);
  assert.equal(f.data.get("subscriber:2").active, true);
});
test("each owner Start opens a fresh notice round; repeats of the same update do not and stop preserves the counter", async () => {
  const f = fixture(); const message = text => ({ text, chat: { id: 1, type: "private" }, from: { id: 1 } });
  await f.engine.processUpdate({ update_id: 101, message: message("/start") });
  assert.equal(f.data.get("subscriber:1").ownerNoticeRound, 1);
  await f.engine.processUpdate({ update_id: 101, message: message("/start") });
  assert.equal(f.data.get("subscriber:1").ownerNoticeRound, 1);
  await f.engine.processUpdate({ update_id: 102, message: message("/stop") });
  assert.equal(f.data.get("subscriber:1").ownerNoticeRound, 1);
  await f.engine.processUpdate({ update_id: 103, message: message("/start") });
  assert.equal(f.data.get("subscriber:1").ownerNoticeRound, 2);
  await f.engine.processUpdate({ update_id: 104, message: { text: "/start", chat: { id: 2, type: "private" }, from: { id: 2 } } });
  assert.equal(f.data.get("subscriber:2").ownerNoticeRound, undefined);
});
test("central description preserves the requested four paragraphs", () => {
  assert.deepEqual(START_TEXT.split("\n\n"), [
    "Привет, это бот дней рождения в команде Яндекс Книг 😎",
    "Нажми «Старт», и я буду отправлять тебе напоминания о днях рождения коллег за 10 дней до их начала",
    "Бот не будет тебя никуда автоматически добавлять, он лишь напомнит, что скоро день рождения, и предложит присоединиться в чат",
    "Решение об участии в поздравлении конкретного коллеги ты будешь принимать самостоятельно",
  ]);
  assert.equal(START_DESCRIPTION, START_TEXT.replace(" 😎", ""));
  assert.doesNotMatch(START_DESCRIPTION, /😎/);
  assert.equal(START_DESCRIPTION.split("\n\n").length, 4);
});
test("owner receives one connection notice despite repeated starts and subscribing", async () => {
  const f = fixture(); const from = { id: 2, first_name: "Маша", last_name: "Примерова", username: "example" };
  const start = { message: { text: "/start", chat: { id: 2, type: "private" }, from } };
  await f.engine.processUpdate(start); await f.engine.processUpdate(start);
  await f.engine.processUpdate({ callback_query: { id: "subscribe", from, message: { chat: { id: 2, type: "private" } }, data: "subscribe" } });
  await f.engine.lifecycle.flush();
  const notices = f.calls.filter(c => c.text?.startsWith("🟢"));
  assert.equal(notices.length, 1); assert.equal(String(notices[0].id), "1");
  assert.match(notices[0].text, /Маша Примерова @example\nID: 2$/);
});
test("stopping, blocking and restarting notify only on state transitions", async () => {
  const f = fixture(); const from = { id: 2, first_name: "Маша" };
  const message = text => ({ message: { text, chat: { id: 2, type: "private" }, from } });
  await f.engine.processUpdate(message("/start")); await f.engine.processUpdate(message("/stop"));
  await f.engine.processUpdate(message("/stop"));
  await f.engine.processUpdate({ my_chat_member: { chat: { id: 2, type: "private", first_name: "Маша" }, new_chat_member: { status: "kicked" } } });
  assert.equal(f.data.get("subscriber:2").active, false);
  await f.engine.processUpdate(message("/start")); await f.engine.lifecycle.flush();
  assert.equal(f.calls.filter(c => c.text?.startsWith("🟢")).length, 2);
  assert.equal(f.calls.filter(c => c.text?.startsWith("🔴")).length, 1);
});
test("private bot blocking notifies the owner while group membership changes do not", async () => {
  const f = fixture();
  await f.engine.processUpdate({ my_chat_member: { chat: { id: -100100, type: "supergroup" }, new_chat_member: { status: "kicked" } } });
  await f.engine.processUpdate({ my_chat_member: { chat: { id: 2, type: "private", first_name: "Маша" }, new_chat_member: { status: "kicked" } } });
  await f.engine.lifecycle.flush();
  const notices = f.calls.filter(c => c.text?.startsWith("🔴"));
  assert.equal(notices.length, 1); assert.match(notices[0].text, /Бот заблокирован/);
  assert.equal(f.data.has("subscriber:-100100"), false);
});
test("uncertain owner notification is not repeated or propagated to the user flow", async () => {
  const f = fixture(); await f.engine.lifecycle.record({ first_name: "Маша" }, 2, true, "start");
  let attempts = 0; f.engine.bot.send = async () => { attempts++; throw Error("BOT_RESPONSE_UNCERTAIN"); };
  await f.engine.lifecycle.flush(); await f.engine.lifecycle.flush();
  assert.equal(attempts, 1); assert.equal(f.data.get("owner-notification:2:1").status, "uncertain");
});
test("owner notification retries only an explicit Telegram rate limit", async () => {
  const f = fixture(); await f.engine.lifecycle.record({}, 2, true, "start");
  let attempts = 0; const send = f.engine.bot.send;
  f.engine.bot.send = async (...args) => { if (attempts++ === 0) throw Object.assign(Error("limit"), { code: 429, retryAfter: 1 }); return send(...args); };
  await f.engine.lifecycle.flush(); f.data.get("owner-notification:2:1").retryAt = 0;
  await f.engine.lifecycle.flush(); assert.equal(attempts, 2); assert.equal(f.data.get("owner-notification:2:1").status, "sent");
});
test("subscribe sends the configured balloon sticker before the unchanged confirmation", async () => {
  const f = fixture();
  f.data.set("config", { ...f.data.get("config"), subscriptionSticker: "balloon-file" });
  await f.engine.processUpdate({ callback_query: { id: "subscribe", from: { id: 2 }, message: { chat: { id: 2, type: "private" } }, data: "subscribe" } });
  assert.equal(f.data.get("subscriber:2").active, true);
  assert.deepEqual(f.calls[1], { method: "sendSticker", params: { chat_id: 2, sticker: "balloon-file" } });
  assert.equal(f.calls[2].text, SUBSCRIBED_TEXT);
  assert.equal(f.calls[2].id, 2);
  f.calls.length = 0;
  await f.engine.processUpdate({ callback_query: { id: "unsubscribe", from: { id: 2 }, message: { chat: { id: 2, type: "private" } }, data: "unsubscribe" } });
  assert.equal(f.data.get("subscriber:2").active, false);
  assert.equal(f.calls.some(c => c.method === "sendSticker"), false);
});
test("chunked avatar upload verifies checksum before replacing an existing image", async () => {
  const f = fixture(), bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const revision = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
  const post = (path, body, type) => f.engine.fetch(new Request(`https://example.test/admin/${path}`, { method: "POST", headers: { Authorization: `Bearer ${f.env.TEST_ADMIN_TOKEN}`, "Content-Type": type }, body }));
  assert.equal((await post(`avatar/${MEMBER.login}`, JSON.stringify({ revision, parts: 2 }), "application/json")).status, 400);
  for (let i = 0; i < 2; i++) assert.equal((await post(`avatar-part/${MEMBER.login}/${revision}/${i}`, JSON.stringify({ data: Buffer.from(bytes.slice(i * 4, (i + 1) * 4)).toString("base64") }), "application/json")).status, 200);
  assert.equal((await post(`avatar/${MEMBER.login}`, JSON.stringify({ revision, parts: 2 }), "application/json")).status, 200);
  assert.deepEqual(new Uint8Array(f.data.get(`avatar:${MEMBER.login}`)), bytes);
  assert.equal(f.data.get(`avatar-meta:${MEMBER.login}`).revision, revision);
  assert.equal((await f.storage.list({ prefix: "avatar-upload:" })).size, 0);
});
test("remote avatar import accepts only Figma PNG assets and preserves exact bytes", async () => {
  const f = fixture(), originalFetch = globalThis.fetch;
  const post = sourceUrl => f.engine.fetch(new Request(`https://example.test/admin/avatar/${MEMBER.login}`, { method: "POST", headers: { Authorization: `Bearer ${f.env.TEST_ADMIN_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ sourceUrl }) }));
  const before = f.data.get(`avatar:${MEMBER.login}`);
  assert.equal((await post("https://example.com/avatar.png")).status, 400);
  assert.deepEqual(f.data.get(`avatar:${MEMBER.login}`), before);
  const bytes = new Uint8Array([137, 80, 78, 71, 9]);
  globalThis.fetch = async (_url, options) => { assert.equal(options.redirect, "manual"); return new Response(bytes, { headers: { "Content-Type": "image/png" } }); };
  try {
    assert.equal((await post("https://www.figma.com/api/mcp/asset/1234-abcd.png")).status, 200);
    assert.deepEqual(new Uint8Array(f.data.get(`avatar:${MEMBER.login}`)), bytes);
    assert.equal(f.data.get(`avatar-meta:${MEMBER.login}`).revision.length, 64);
  } finally { globalThis.fetch = originalFetch; }
});
test("avatar rollout updates past chats once without sending reminders or creating groups", async () => {
  const f = fixture();
  const event = { ...formatEvent(MEMBER, "2026-10-02"), key: "test-person:2026", login: MEMBER.login, birthday: "2026-10-02", chatId: "100", avatarSet: true, inviteUrl: "https://t.me/+old" };
  f.data.set("config", { ...f.data.get("config"), presentationEnabled: true, avatarSyncEnabled: true });
  f.data.set(`event:${event.key}`, event);
  f.data.set(`avatar-meta:${MEMBER.login}`, { revision: "new-image" });
  f.data.set(`delivery:${event.key}:1`, { eventKey: event.key, status: "sent", userId: 1 });
  let photos = 0;
  f.telegram.photo = async () => { photos++; return { photoId: "500" }; };
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  await f.engine.tick(f.data.get("config"), "2026-11-27");
  assert.equal(photos, 1);
  assert.equal(f.data.get(`event:${event.key}`).avatarRevision, "new-image");
  assert.equal(f.data.get(`event:${event.key}`).avatarPhotoId, "500");
  assert.equal(f.groups.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.engine.status()).avatarSync.pending, 0);
});
test("avatar flood wait retains old version and retries after the saved wait", async () => {
  const f = fixture();
  const event = { ...formatEvent(MEMBER, "2026-10-02"), key: "test-person:2026", login: MEMBER.login, birthday: "2026-10-02", chatId: "100", avatarSet: true };
  f.data.set(`event:${event.key}`, event);
  f.data.set(`avatar-meta:${MEMBER.login}`, { revision: "new-image" });
  const config = { ...f.data.get("config"), presentationEnabled: true, avatarSyncEnabled: true };
  let photos = 0;
  f.telegram.photo = async () => { photos++; throw Object.assign(new Error("FLOOD_WAIT"), { seconds: 120 }); };
  await f.engine.syncPresentation(config);
  await f.engine.syncPresentation(config);
  assert.equal(photos, 1);
  assert.equal(f.data.get(`event:${event.key}`).avatarRevision, undefined);
  assert.ok(f.data.get("flood-until") > Date.now());
});
test("roster rollout requires all versioned avatars and retains subscriptions and delivery history", async () => {
  const removed = { ...MEMBER, login: "former" }, f = fixture([MEMBER, removed]);
  f.data.set("delivery:old:1", { status: "sent" });
  const request = () => new Request("https://example.test/admin/avatar-rollout", { method: "POST", headers: { Authorization: `Bearer ${f.env.TEST_ADMIN_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ logins: [MEMBER.login] }) });
  assert.equal((await f.engine.fetch(request())).status, 400);
  assert.equal(f.data.get("config").members.length, 2);
  f.data.set(`avatar-meta:${MEMBER.login}`, { revision: "ready" });
  assert.equal((await f.engine.fetch(request())).status, 200);
  assert.deepEqual(f.data.get("config").members.map(m => m.login), [MEMBER.login]);
  assert.equal(f.data.get("subscriber:1").active, true);
  assert.equal(f.data.get("delivery:old:1").status, "sent");
});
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
  assert.equal(f.calls.filter(c => c.text === SUBSCRIBED_TEXT).length, 1);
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
  assert.ok(f.calls.some(c => c.id === 2 && c.text === SUBSCRIBED_TEXT));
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
  assert.equal(f.calls.filter(c => c.text === SUBSCRIBED_TEXT).length, 1);
});
test("Staff handle follows the full display name only in reminder text", () => {
  const e = formatEvent({ ...MEMBER, telegramUsername: "@test_person" }, "2026-12-02");
  assert.equal(e.title, "др Маша Примерова | 2 дек");
  assert.match(e.text, /^Маша Примерова @test_person празднует/);
  assert.equal(telegramUsername("not a valid handle"), null);
  assert.doesNotMatch(formatEvent(MEMBER, "2026-12-02").text, /@/);
});
test("birthday invitations choose the pronoun from Staff gender", () => {
  for (const [gender, pronoun] of [["female", "её"], ["male", "его"]]) {
    const event = formatEvent({ ...MEMBER, gender }, "2026-12-02");
    assert.match(event.text, new RegExp(`Если хочешь поздравить ${pronoun} и поучаствовать в подарке, добавься в группу$`));
    assert.doesNotMatch(event.text, /его\/ее/);
  }
});
test("presentation updates rename and edit existing records without sending again", async () => {
  const f = fixture([{ ...MEMBER, telegramUsername: "test_person" }]);
  const config = { ...f.data.get("config"), presentationEnabled: true };
  const event = { ...dueEvents([MEMBER], "2026-11-27")[0], title: "др 2 дек | Маша Примерова", chatId: "100", avatarSet: true, inviteUrl: "https://t.me/+old" };
  const keyboard = [[{ text: "Добавиться", url: event.inviteUrl }]];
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
test("a previously declined invitation regains its permanent join button even when its text is unchanged", async () => {
  const f = fixture([{ ...MEMBER, telegramUsername: "test_person" }]);
  const event = { ...dueEvents([MEMBER], "2026-11-27")[0], chatId: "100", avatarSet: true, inviteUrl: "https://t.me/+old" };
  f.data.set(`event:${event.key}`, event);
  f.data.set(`delivery:${event.key}:1`, { status: "sent", eventKey: event.key, userId: 1, messageId: 123, skipped: true, keyboard: [], presentationText: event.text });
  await f.engine.syncPresentation({ ...f.data.get("config"), presentationEnabled: true });
  assert.deepEqual(f.calls.find(c => c.method === "editMessageText").params.reply_markup.inline_keyboard, [[{ text: "Добавиться", url: event.inviteUrl }]]);
  assert.equal(f.data.get(`delivery:${event.key}:1`).skipped, false);
});

test("a clean scenario waits silently for Start and stays healthy without treating a stalled active bot as healthy", async () => {
  const f = fixture(); f.data.delete("subscriber:1"); f.data.get("config").awaitingFirstSubscription = true;
  let backgroundWork = 0; f.engine.ops.weekly = async () => { backgroundWork++; }; f.engine.tick = async () => { backgroundWork++; };
  await f.engine.alarm(); assert.equal(backgroundWork, 0); assert.equal(f.calls.length, 0);
  const heartbeat = () => f.engine.fetch(new Request("https://example.test/admin/heartbeat", { headers: { Authorization: `Bearer ${f.env.TEST_ADMIN_TOKEN}` } }));
  let response = await heartbeat(); assert.equal(response.status, 200); assert.equal((await response.json()).waitingForStart, true);
  f.data.get("config").awaitingFirstSubscription = false; assert.equal((await heartbeat()).status, 503);
  f.data.get("config").awaitingFirstSubscription = true; f.data.get("config").enabled = false; assert.equal((await heartbeat()).status, 503);
});


test("creation cleanup affects only the owner's history and refuses a boundary containing another message", async () => {
  const group = { chatId: "100", accessHash: "200" };
  const creation = { id: 1, peerId: new Api.PeerChannel({ channelId: 100n }), action: new Api.MessageActionChannelCreate({ title: "Чат" }) };
  const calls = []; let hidden = false, occupied = false;
  const client = {
    // Targeted historic reads can still return creation after a personal clear.
    async getMessages(_, options) { return options.ids ? occupied ? [{ id: 2, message: "Подарок" }] : [] : [creation]; },
    async invoke(request) {
      if (request instanceof Api.channels.GetFullChannel) return { fullChat: { availableMinId: hidden ? 2 : undefined } };
      calls.push(request); hidden = true;
    },
  };
  await hideCreationForOwner(client, group);
  assert.equal(calls.length, 1); assert.ok(calls[0] instanceof Api.channels.DeleteHistory);
  assert.equal(calls[0].maxId, 2); assert.equal(calls[0].forEveryone, false);
  await hideCreationForOwner(client, group); assert.equal(calls.length, 1);
  hidden = false; occupied = true;
  await assert.rejects(hideCreationForOwner(client, group), /UNSAFE_CREATION_HISTORY_BOUNDARY/);
  assert.equal(calls.length, 1);
});
test("a fresh heartbeat is unhealthy when delivery remains stuck", async t => {
  const now=Date.parse("2026-11-28T10:00:00Z");
  t.mock.timers.enable({apis:["Date"],now});
  const f=fixture([]); f.data.get("config").featuresEnabled=true;
  f.data.set("last-tick",{at:new Date().toISOString()});
  f.data.set("delivery:stuck",{status:"sending",at:new Date(now).toISOString()});
  const request=()=>new Request("https://internal/admin/heartbeat",{headers:{Authorization:`Bearer ${f.env.TEST_ADMIN_TOKEN}`}});
  assert.equal((await f.engine.fetch(request())).status,200);
  t.mock.timers.tick(16*60000);
  f.data.set("last-tick",{at:new Date().toISOString()});
  const response=await f.engine.fetch(request());
  assert.equal(response.status,503); assert.equal((await response.json()).deliveryProblems,1);
});
test("manual Staff snapshot validates branch, freshness and completeness before applying",async()=>{
 const f=fixture(); f.data.get('config').staffBranch='test-branch'; let applied=0;
 f.engine.ops.applyRoster=async()=>{applied++;await f.engine.ctx.storage.put('staff-sync',{lastSuccessAt:new Date().toISOString()});return{count:1,added:0,removed:0};};
 const body={branch:'test-branch',fetchedAt:new Date().toISOString(),total:1,people:[{login:'person'}]};
 const request=x=>new Request('https://internal/admin/staff-snapshot',{method:'POST',headers:{Authorization:`Bearer ${f.env.TEST_ADMIN_TOKEN}`,'Content-Type':'application/json'},body:JSON.stringify(x)});
 for(const invalid of [{...body,branch:'other'},{...body,total:2},{...body,fetchedAt:'2000-01-01'}])assert.equal((await f.engine.fetch(request(invalid))).status,400);
 assert.equal(applied,0);
 assert.equal((await f.engine.fetch(request(body))).status,200);assert.equal(applied,1);
 assert.equal(f.data.get('staff-sync').source,'manual');
});
test("manual invite refresh updates event and old invitation buttons on the same chat",async()=>{
 const f=fixture(); const group={login:MEMBER.login,chatId:'100',botsReady:true,inviteUrl:'https://t.me/+old'};
 f.data.set('group:'+MEMBER.login,group);f.data.get('config').presentationEnabled=true;f.data.get('config').annualEnabled=true;
 const event={...formatEvent(MEMBER,'2026-12-02'),chatId:'100',inviteUrl:group.inviteUrl};
 f.data.set('event:'+event.key,event);
 f.data.set('delivery:'+event.key+':1',{eventKey:event.key,userId:1,status:'sent',messageId:77,keyboard:[[{text:'Добавиться',url:group.inviteUrl}]],presentationText:event.text});
 const call=f.engine.bot.call;f.engine.bot.call=async(method,params)=>method==='createChatInviteLink'?{invite_link:'https://t.me/+new',creates_join_request:true}:call(method,params);
 const request=chatId=>new Request('https://internal/admin/refresh-invite',{method:'POST',headers:{Authorization:`Bearer ${f.env.TEST_ADMIN_TOKEN}`,'Content-Type':'application/json'},body:JSON.stringify({login:MEMBER.login,chatId})});
 assert.equal((await f.engine.fetch(request('wrong'))).status,409);
 const r=await f.engine.fetch(request('100'));assert.equal(r.status,200);
 assert.equal(f.data.get('event:'+event.key).inviteUrl,'https://t.me/+new');
 assert.equal(f.data.get('group:'+MEMBER.login).chatId,'100');
 assert.equal(f.data.get('delivery:'+event.key+':1').keyboard[0][0].url,'https://t.me/+new');
});
test("permanent invitation validation rejects usage limits and expiry even before exhaustion",async()=>{
 const {inviteRestriction}=await import('../src/telegram.js');
 assert.equal(inviteRestriction({usageLimit:1,usage:0}),'member-limit');
 assert.equal(inviteRestriction({usageLimit:1,usage:1}),'member-limit');
 assert.equal(inviteRestriction({expireDate:9999999999}),'expiry-date');
 assert.equal(inviteRestriction({revoked:true}),'revoked');
 assert.equal(inviteRestriction({usage:20}),null);
});
test("invitation incidents are delivered only to the configured owner and not repeated",async()=>{
 const f=fixture();
 const group={chatId:'100',title:'др Маша | 2 дек',inviteUrl:'https://t.me/+old'};
 await f.engine.ops.notifyInvite(group,'repaired','https://t.me/+new');
 await f.engine.ops.notifyInvite(group,'repaired','https://t.me/+new');
 assert.equal(f.calls.filter(c=>c.text?.includes('Обнаружена проблема со ссылкой')).length,1);
 assert.equal(String(f.calls[0].id),String(f.env.OWNER_TELEGRAM_ID));
 assert.equal([...f.data.entries()].find(([k])=>k.startsWith('owner-notification:invite:'))[1].status,'sent');
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { BirthdayEngine } from "../src/engine.js";
import { formatEvent } from "../src/domain.js";
import { botChatId, groupReminderText, isParticipant, moscowHour, reminderSlot } from "../src/annual.js";

const MEMBER = { login: "masha", displayName: "Маша Примерова", birthday: "12-02", gender: "female" };
function portraits(f) {
  f.engine.env.PORTRAITS = { async fetch() { return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/webp" } }); } };
  f.engine.bot.sticker = async userId => { f.calls.push({ method: "portrait", userId }); return { message_id: 555, sticker: { file_id: "cached-portrait" } }; };
}

test("circular Staff portrait precedes the private invitation and preserves buttons", async () => {
  const f = fixture({ memberStatus: "left" }); portraits(f);
  await f.tick("2026-11-23");
  const privateCalls = f.calls.filter(c => c.userId === 1);
  assert.deepEqual(privateCalls.map(c => c.method), ["portrait", "sendMessage"]);
  assert.match(privateCalls[1].text, /Маша Примерова празднует свой день рождения/);
  assert.equal(privateCalls[1].keyboard[0][0].text, "Добавиться");
  assert.equal(f.data.get("delivery:masha:2026:1").portraitMessageId, 555);
});
test("group participants get neither portrait nor private invitation", async () => {
  const f = fixture(); portraits(f); await f.tick("2026-11-23");
  assert.equal(f.calls.some(c => c.userId === 1), false);
});
test("a late subscription receives one invitation within ten days even after the exact ten-day date", async () => {
  const f = fixture({ memberStatus: "left" }); portraits(f);
  await f.tick("2026-11-28"); await f.tick("2026-11-28");
  assert.equal(f.calls.filter(c => c.method === "portrait").length, 1);
  assert.equal(f.calls.filter(c => c.method === "sendMessage" && c.userId === 1).length, 1);
  assert.equal(f.data.get("delivery:masha:2026:1").status, "sent");
});
test("owner receives one notice every year in an existing chat while member colleagues do not", async () => {
  const f = fixture(); portraits(f);
  f.engine.env.OWNER_TELEGRAM_ID = "1";
  f.data.set("delivery:masha:2026:1", { eventKey: "masha:2026", userId: 1, status: "member" });
  f.data.set("subscriber:2", { userId: 2, active: true }); f.statuses.set(2, "member");
  await f.tick("2026-11-28"); await f.tick("2026-11-28");
  assert.equal(f.calls.filter(c => c.method === "portrait" && c.userId === 1).length, 1);
  assert.equal(f.calls.filter(c => c.method === "sendMessage" && c.userId === 1).length, 1);
  assert.equal(f.calls.some(c => c.userId === 2), false);
  assert.equal(f.data.get("delivery:masha:2026:2").status, "member");
  await f.tick("2027-11-28");
  await f.tick("2027-11-28");
  assert.equal(f.data.get("delivery:masha:2027:1").status, "sent");
  assert.equal(f.calls.filter(c => c.method === "sendMessage" && c.userId === 1).length, 2);
  assert.equal(f.calls.some(c => c.method === "getChatMember" && c.params.user_id === 1), false);
});
test("an owner restart replays the upcoming birthday once without background duplicates", async () => {
  const f = fixture(); f.engine.env.OWNER_TELEGRAM_ID = "1";
  f.data.set("delivery:masha:2026:1", { eventKey: "masha:2026", userId: 1, status: "sent", messageId: 10 });
  f.data.get("subscriber:1").ownerNoticeRound = 1;
  await f.tick("2026-11-28"); await f.tick("2026-11-28");
  assert.equal(f.data.get("delivery:masha:2026:1:start:1").status, "sent");
  assert.equal(f.calls.filter(c => c.method === "sendMessage" && c.userId === 1).length, 1);
  f.data.get("subscriber:1").ownerNoticeRound = 2;
  await f.tick("2026-11-28"); await f.tick("2026-11-28");
  assert.equal(f.data.get("delivery:masha:2026:1:start:2").status, "sent");
  assert.equal(f.data.get("delivery:masha:2026:1").messageId, 10);
  assert.equal(f.calls.filter(c => c.method === "sendMessage" && c.userId === 1).length, 2);
});
test("rate-limited invitation retries the text without duplicating its portrait", async () => {
  const f = fixture({ memberStatus: "left" }); portraits(f);
  const send = f.engine.bot.send; let attempts = 0;
  f.engine.bot.send = async (...args) => { if (attempts++ === 0) throw Object.assign(Error("limit"), { code: 429, retryAfter: 1 }); return send(...args); };
  await f.tick("2026-11-23");
  f.data.get("delivery:masha:2026:1").retryAt = 0;
  await f.tick("2026-11-23");
  assert.equal(f.calls.filter(c => c.method === "portrait").length, 1);
  assert.equal(f.data.get("delivery:masha:2026:1").status, "sent");
});
test("uncertain portrait delivery is not repeated and blocks invitation text", async () => {
  const f = fixture({ memberStatus: "left" }); portraits(f); let attempts = 0;
  f.engine.bot.sticker = async () => { attempts++; throw Error("BOT_RESPONSE_UNCERTAIN"); };
  await f.tick("2026-11-23"); await f.tick("2026-11-23");
  assert.equal(attempts, 1);
  assert.equal(f.data.get("delivery:masha:2026:1").status, "uncertain");
  assert.equal(f.calls.some(c => c.keyboard), false);
});
function fixture({ group = true, memberStatus = "member" } = {}) {
  const data = new Map(), calls = [], creations = [], preparations = [];
  const storage = {
    async get(key) { return structuredClone(data.get(key)); },
    async put(key, value) { data.set(key, structuredClone(value)); },
    async list({ prefix }) { return new Map([...data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)])); },
    async getAlarm() { return null; }, async setAlarm() {}, async delete() {},
  };
  const env = { OWNER_TELEGRAM_ID: "99", BOT_TOKEN: "test", TEST_ADMIN_TOKEN: "a".repeat(48) };
  const telegram = {
    async owner() {}, async create(title) { creations.push(title); return { chatId: "100", accessHash: "200" }; },
    async photo() { return { photoId: "500" }; }, async invite() { return "https://t.me/+legacy"; }, async clearAbout() {},
    async prepareGroup(g) { preparations.push(g.chatId); return [{ username: "TashaNaturalBot" }, { username: "yandexbooks_hb_bot" }]; },
    async rename() {}, async hideCreation() {},
  };
  const engine = new BirthdayEngine({ storage }, env, async (_, run) => run(telegram));
  const statuses = new Map([[1, memberStatus]]);
  engine.bot = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "getChatMember") return { status: statuses.get(params.user_id) || "left" };
      if (method === "sendSticker") return { message_id: calls.length, sticker: { file_id: params.sticker } };
      if (method === "createChatInviteLink") return { invite_link: "https://t.me/+requests" };
      if (method === "approveChatJoinRequest") statuses.set(params.user_id, "member");
      return { message_id: calls.length };
    },
    async send(userId, text, keyboard) { calls.push({ method: "sendMessage", userId, text, keyboard }); return { message_id: calls.length }; },
  };
  const config = { members: [MEMBER], enabled: true, annualEnabled: true, groupStickers: { 10: "ten", 3: "three", 0: "birthday" } };
  data.set("config", config); data.set("subscriber:1", { userId: 1, active: true });
  data.set("avatar:masha", new ArrayBuffer(10)); data.set("avatar-meta:masha", { revision: "current" });
  if (group) data.set("group:masha", { ...formatEvent(MEMBER, "2026-12-02"), chatId: "100", accessHash: "200", avatarSet: true, avatarRevision: "current", botsPrepared: true, botAdminLabelsCleared: true, ownerCreationHidden: true, botsReady: true, inviteUrl: "https://t.me/+requests", joinRequestUrl: "https://t.me/+requests" });
  const tick = (today, time = "07:00:00") => engine.annual.tick(config, today, new Date(`${today}T${time}Z`));
  return { engine, data, calls, creations, preparations, tick, config, statuses, telegram };
}

test("next-year event uses the same permanent group and never creates a second chat", async () => {
  const f = fixture();
  await f.tick("2026-11-22"); await f.tick("2027-11-22");
  assert.equal(f.creations.length, 0);
  assert.equal(f.data.get("event:masha:2027").chatId, "100");
  assert.equal(f.data.get("event:masha:2026").chatId, "100");
  assert.equal(f.data.get("delivery:masha:2027:1").status, "member");
});
test("old history repairs a missing registry without recreating the group", async () => {
  const f = fixture({ group: false });
  f.data.set("event:masha:2026", { ...formatEvent(MEMBER, "2026-12-02"), chatId: "100", accessHash: "200", avatarSet: true, avatarRevision: "current", inviteUrl: "https://t.me/+old" });
  await f.tick("2027-11-22");
  assert.equal(f.creations.length, 0);
  assert.equal(f.preparations.length, 1);
  assert.equal(f.data.get("group:masha").botsReady, true);
});
test("registry migration chooses the newest existing chat when old yearly copies exist", async () => {
  const f = fixture({ group: false });
  f.data.set("event:masha:2025", { ...formatEvent(MEMBER, "2025-12-02"), chatId: "old", accessHash: "old", avatarSet: true });
  f.data.set("event:masha:2026", { ...formatEvent(MEMBER, "2026-12-02"), chatId: "100", accessHash: "200", avatarSet: true, avatarRevision: "current" });
  await f.engine.annual.seedGroups();
  assert.equal(f.data.get("group:masha").chatId, "100");
});
test("new group is prepared with both bots before any invitation or group reminder", async () => {
  const f = fixture({ group: false, memberStatus: "left" });
  await f.tick("2026-11-22");
  assert.equal(f.creations.length, 1);
  assert.equal(f.calls.filter(c => c.method === "sendMessage").length, 0);
  await f.tick("2026-11-22"); await f.tick("2026-11-22");
  assert.equal(f.creations.length, 1); assert.equal(f.preparations.length, 1);
  assert.equal(f.calls.filter(c => c.method === "sendMessage" && c.userId === 1).length, 1);
  const link = f.calls.find(c => c.method === "createChatInviteLink");
  assert.equal(link.params.creates_join_request, true);
});
test("current participants never receive private birthday invitations", async () => {
  const f = fixture(); await f.tick("2026-11-22");
  assert.equal(f.calls.some(c => c.method === "sendMessage" && c.userId === 1), false);
  assert.equal(f.data.get("delivery:masha:2026:1").status, "member");
  assert.equal(isParticipant({ status: "restricted", is_member: true }), true);
  assert.equal(isParticipant({ status: "restricted", is_member: false }), false);
});
test("unknown membership defers the private invitation instead of risking a duplicate", async () => {
  const f = fixture(); const call = f.engine.bot.call;
  f.engine.bot.call = async (method, params) => { if (method === "getChatMember") throw Error("network"); return call(method, params); };
  await f.tick("2026-11-22");
  assert.equal(f.data.get("delivery:masha:2026:1").status, "retry");
  assert.equal(f.calls.some(c => c.userId === 1 && c.method === "sendMessage"), false);
});
test("reminders are sent at 10 Moscow only, once per annual milestone", async () => {
  const f = fixture();
  await f.tick("2026-11-22", "06:59:00");
  assert.equal(f.calls.some(c => c.method === "sendSticker"), false);
  await f.tick("2026-11-22"); await f.tick("2026-11-22");
  await f.tick("2026-11-29"); await f.tick("2026-11-29");
  await f.tick("2026-12-02"); await f.tick("2026-12-02");
  assert.deepEqual(f.calls.filter(c => c.method === "sendSticker").map(c => c.params.sticker), ["ten", "three", "birthday"]);
  assert.equal(f.calls.filter(c => c.method === "sendMessage" && c.userId === -100100).length, 3);
  assert.equal(moscowHour(new Date("2026-11-22T07:00:00Z")), 10);
});
test("missed ten-day date is not backfilled with an incorrect countdown", async () => {
  const f = fixture(); await f.tick("2026-11-23");
  assert.equal(f.calls.some(c => c.method === "sendSticker"), false);
  assert.equal(reminderSlot("2027-01-02", "2026-12-23"), 10);
  assert.equal(reminderSlot("2027-02-28", "2027-02-25"), 3);
});
test("ten-day text uses Staff gender, other supplied texts stay exact", () => {
  assert.match(groupReminderText({ ...MEMBER, displayName: "Сережа Примеров", gender: "male" }, 10), /^через 10 дней Серёжа празднует/);
  assert.match(formatEvent({ ...MEMBER, displayName: "Сережа Примеров" }, "2026-12-02").title, /Серёжа Примеров/);
  assert.equal(groupReminderText(MEMBER, 10), "через 10 дней Маша празднует свой день рождения! пора подумать о том, что её может порадовать");
  assert.match(groupReminderText({ ...MEMBER, gender: "male" }, 10), /что его может порадовать$/);
  assert.equal(groupReminderText(MEMBER, 3), "осталось всего 3 дня до даты Х, а это напоминалка о том, что пора позаботиться о поздравлении");
  assert.equal(groupReminderText(MEMBER, 0), "Ура! День рождения настал! не забудьте поздравить именинницу!");
  assert.equal(groupReminderText({ ...MEMBER, gender: "male" }, 0), "Ура! День рождения настал! не забудьте поздравить именинника!");
});
test("uncertain text send never repeats the already delivered sticker or text", async () => {
  const f = fixture(); let attempts = 0;
  f.engine.bot.send = async (id) => { if (id === -100100) { attempts++; throw Error("timeout"); } return { message_id: 99 }; };
  await f.tick("2026-11-22"); await f.tick("2026-11-22");
  assert.equal(attempts, 1);
  assert.equal(f.calls.filter(c => c.method === "sendSticker").length, 1);
  assert.equal(f.data.get("group-reminder:masha:2026:10:text").status, "uncertain");
});
test("explicit rate limit retries only the missing reminder text", async () => {
  const f = fixture(); const send = f.engine.bot.send; let attempts = 0;
  f.engine.bot.send = async (id, ...args) => { if (id === -100100 && attempts++ === 0) throw Object.assign(Error("limit"), { code: 429, retryAfter: 1 }); return send(id, ...args); };
  await f.tick("2026-11-22");
  f.data.get("group-reminder:masha:2026:10:text").retryAt = 0;
  await f.tick("2026-11-22");
  assert.equal(f.calls.filter(c => c.method === "sendSticker").length, 1);
  assert.equal(f.data.get("group-reminder:masha:2026:10:text").status, "sent");
});
test("subscribers are admitted only after an explicit join request; outsiders are declined", async () => {
  const f = fixture(); f.data.set("subscriber:2", { userId: 2, active: true });
  const request = id => ({ chat: { id: botChatId(f.data.get("group:masha")) }, from: { id }, date: 123 });
  assert.equal(f.calls.some(c => c.method === "approveChatJoinRequest"), false);
  await f.engine.annual.queueJoinRequest(request(2));
  assert.equal(f.calls.filter(c => c.method === "approveChatJoinRequest").length, 1);
  await f.engine.annual.queueJoinRequest(request(2));
  assert.equal(f.calls.filter(c => c.method === "approveChatJoinRequest").length, 1);
  await f.engine.annual.queueJoinRequest(request(3));
  assert.equal(f.calls.filter(c => c.method === "declineChatJoinRequest").length, 1);
});
test("webhook and scheduler cannot approve the same pending request concurrently", async () => {
  const f = fixture(); f.data.set("subscriber:2", { userId: 2, active: true });
  const request = { chat: { id: -100100 }, from: { id: 2 }, date: 123 };
  await Promise.all([f.engine.annual.queueJoinRequest(request), f.engine.annual.queueJoinRequest(request)]);
  assert.equal(f.calls.filter(c => c.method === "approveChatJoinRequest").length, 1);
  assert.equal(f.data.get("join-request:-100100:2").status, "joined");
});

test("a birthday person never receives their invitation, including the owner exception", async () => {
  const f = fixture(); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {}; portraits(f); f.config.ownerLogin = "masha"; f.engine.env.OWNER_TELEGRAM_ID = "1";
  await f.tick("2026-11-28");
  assert.equal(f.calls.some(c => c.method === "sendMessage" && c.userId === 1), false);
  assert.equal(f.data.has("delivery:masha:2026:1"), false);
});
test("birthday person is rejected at join-request approval even when subscribed", async () => {
  const f = fixture({ memberStatus: "left" }); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {}; portraits(f); f.config.members = [{ ...MEMBER, telegramUserId: "1" }];
  await f.engine.annual.queueJoinRequest({ chat: { id: -100100 }, from: { id: 1 }, date: 100 });
  assert.equal(f.calls.some(c => c.method === "approveChatJoinRequest"), false);
  assert.equal(f.calls.some(c => c.method === "declineChatJoinRequest"), true);
});
test("owner birthday cannot be created by the owner's account", async () => {
  const f = fixture({ group: false }); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {}; portraits(f); f.config.ownerLogin = "masha";
  await f.tick("2026-11-28");
  assert.equal(f.creations.length, 0);
  assert.deepEqual(f.data.get("last-tick").pendingGroups, ["masha:2026"]);
});
test("returning-year group reminder uses the birthday portrait and the approved annual text", async () => {
  const f = fixture(); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {}; portraits(f);
  await f.tick("2027-11-22"); await f.tick("2027-11-22");
  const groupMessages = f.calls.filter(c => c.method === "sendMessage" && c.userId === -100100);
  assert.equal(groupMessages.length, 1);
  assert.equal(groupMessages[0].text, "Вот и прошёл ещё один год, а Маша снова празднует свой день рождения! до него осталось 10 дней");
  assert.equal(f.calls.filter(c => c.method === "portrait" && c.userId === -100100).length, 1);
});
test("catchup sends the latest milestone with truthful timing and no late numeric balloon", async () => {
  const f = fixture(); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {}; portraits(f);
  await f.tick("2026-11-30"); await f.tick("2026-11-30");
  const messages = f.calls.filter(c => c.method === "sendMessage" && c.userId === -100100);
  assert.equal(messages.length, 1); assert.match(messages[0].text, /Через 2 дня Маша/);
  assert.equal(f.calls.filter(c => c.method === "portrait" && c.userId === -100100).length, 1);
  assert.equal(f.data.has("group-reminder:masha:2026:10:text"), false);
});
test("already sent milestones do not generate false catchup alerts", async () => {
  const f = fixture(); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {}; portraits(f);
  await f.tick("2026-11-22"); const before = f.calls.length;
  await f.tick("2026-11-28");
  assert.equal(f.calls.slice(before).some(c => c.text?.includes("Дослано")), false);
});
test("inactive Staff colleagues receive neither invitations nor new birthday groups", async () => {
  const f = fixture({ memberStatus: "left" }); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {}; portraits(f);
  f.config.members.push({ login: "former", displayName: "Дима", birthday: "12-04", staffActive: false, telegramUserId: "1" });
  await f.tick("2026-11-28");
  assert.equal(f.calls.some(c => c.method === "sendMessage" && c.userId === 1), false);
  assert.equal(f.data.has("event:former:2026"), false);
});

test("the first announcement and birthday use the portrait, while the three-day reminder keeps its number", async () => {
  const f = fixture(); portraits(f); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {};
  await f.tick("2026-11-22"); await f.tick("2026-11-22");
  await f.tick("2026-11-29"); await f.tick("2026-12-02");
  await f.tick("2026-12-02"); // A repeated scheduler tick cannot resend the birthday portrait.
  assert.equal(f.calls.filter(c => c.method === "portrait" && c.userId === -100100).length, 1);
  assert.deepEqual(f.calls.filter(c => c.method === "sendSticker" && c.params.chat_id === -100100).map(c => c.params.sticker), ["three", "cached-portrait"]);
  assert.equal(f.data.get("group-reminder:masha:2026:10:sticker").imageKind, "portrait");
  assert.equal(f.data.get("group-reminder:masha:2026:0:sticker").imageKind, "portrait");
  assert.match(f.calls.find(c => c.method === "sendMessage" && c.userId === -100100 && c.text.startsWith("Ура!")).text, /именинницу/);
});
test("a group text retry never resends the first portrait", async () => {
  const f = fixture(); portraits(f); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {};
  const send = f.engine.bot.send; let failed = false;
  f.engine.bot.send = async (id, ...args) => {
    if (id === -100100 && !failed) { failed = true; throw Object.assign(Error("limit"), { code: 429, retryAfter: 1 }); }
    return send(id, ...args);
  };
  await f.tick("2026-11-22"); f.data.get("group-reminder:masha:2026:10:text").retryAt = 0;
  await f.tick("2026-11-22");
  assert.equal(f.calls.filter(c => c.method === "portrait" && c.userId === -100100).length, 1);
  assert.equal(f.data.get("group-reminder:masha:2026:10:text").status, "sent");
});


test("a failed personal cleanup never blocks group reminders or private invitations", async () => {
  const f = fixture({ memberStatus: "left" }); portraits(f); f.config.featuresEnabled = true; f.engine.ops.checkGroups = async () => {};
  const group = f.data.get("group:masha"); group.botsReady = false; group.botsPrepared = false; group.ownerCreationHidden = false;
  f.telegram.hideCreation = async () => { throw Error("CREATION_HIDE_UNCONFIRMED"); };
  await f.tick("2026-11-28"); await f.tick("2026-11-28");
  assert.equal(f.data.get("group:masha").botsReady, true);
  assert.equal(f.data.get("group:masha").ownerCreationHidden, false);
  assert.ok(f.data.get("group:masha").ownerCreationHideRetryAt);
  assert.equal(f.data.get("delivery:masha:2026:1").status, "sent");
  assert.equal(f.data.get("group-reminder:masha:2026:10:text").status, "sent");
  assert.equal(f.calls.filter(c => c.userId === 1 && c.method === "sendMessage").length, 1);
});

test("stopping private reminders preserves admission through an already sent link", async () => {
  const f = fixture(); f.data.get("subscriber:1").active = false;
  f.data.set("join-request:-100100:1", { chatId: -100100, userId: 1, status: "pending" });
  await f.engine.annual.processJoinRequests();
  assert.equal(f.data.get("join-request:-100100:1").status, "joined");
  await f.tick("2026-11-28");
  assert.equal(f.calls.some(c => c.method === "sendMessage" && c.userId === 1), false);
  assert.equal(f.data.get("group:masha").chatId, "100");
});
test("a fully missed birthday with no event is created and gets a late announcement", async () => {
  const f = fixture({ group: false }); portraits(f); f.config.featuresEnabled = true;
  f.engine.ops.checkGroups = async () => {};
  await f.tick("2026-12-03"); await f.tick("2026-12-03");
  assert.equal(f.creations.length, 1);
  assert.equal(f.data.get("group-reminder:masha:2026:0:text").status, "sent");
  assert.match(f.calls.find(c => c.userId === -100100 && c.method === "sendMessage").text, /Маша праздновала день рождения вчера/);
  assert.equal(f.calls.some(c => c.userId === 1 && c.method === "sendMessage"), false);
});
test("missing employee avatar uses the default and does not block group creation", async () => {
  const f = fixture({ group: false }); portraits(f); f.data.delete("avatar:masha");
  await f.tick("2026-11-28");
  assert.equal(f.creations.length, 1);
  assert.equal(f.data.get("event:masha:2026").avatarFallback, true);
  assert.match(f.data.get("event:masha:2026").avatarRevision, /^default:/);
});
test("missing portrait falls back to the standard image", async () => {
  const f = fixture(); portraits(f); const paths = [];
  f.engine.env.PORTRAITS.fetch = async url => { paths.push(url); return url.endsWith('/masha.webp') ? new Response(null,{status:404}) : new Response(new Uint8Array([1,2,3]), {headers:{"Content-Type":"image/webp"}}); };
  await f.engine.sendPortrait(1,"masha");
  assert.equal(paths.length,2); assert.match(paths[1],/default-portrait.webp$/);
});
test("a repair outside the birthday window creates a replacement and updates old invitations without birthday spam", async () => {
  const f = fixture({ group: false }); portraits(f); f.config.featuresEnabled = true;
  f.engine.ops.checkGroups = async () => {};
  f.data.set("restore-job:masha", { login: "masha", status: "pending", firstBirthday: "2025-12-02" });
  f.data.set("event:masha:2025", { ...formatEvent(MEMBER,"2025-12-02"), restoredFromChatId:"old" });
  await f.tick("2026-06-01"); await f.tick("2026-06-01");
  assert.equal(f.creations.length, 1);
  assert.equal(f.data.get("restore-job:masha").status,"complete");
  assert.equal(f.data.get("event:masha:2025").inviteUrl,"https://t.me/+requests");
  assert.equal(f.data.get("group:masha").firstBirthday,"2025-12-02");
  assert.equal([...f.data.keys()].some(k => k.startsWith("group-reminder:")),false);
  assert.equal([...f.data.keys()].some(k => k.startsWith("delivery:")),false);
});

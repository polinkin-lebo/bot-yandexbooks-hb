import test from "node:test";
import assert from "node:assert/strict";
import { parseLiteral, fetchStaffRoster, mondaySlot } from "../src/staff.js";
import { Operations, samePerson } from "../src/operations.js";
import { formatEvent } from "../src/domain.js";

test("MCP literal parsing handles quoted apostrophes, Unicode, null and booleans without executing code", () => {
  const result = parseLiteral("{'result': [{'name': 'O\\'Neil', 'label': '\\u041cаша', 'value': None, 'ok': False}], 'page': 1}");
  assert.equal(result.result[0].name, "O'Neil"); assert.equal(result.result[0].label, "Маша"); assert.equal(result.result[0].value, null);
  assert.throws(() => parseLiteral("__import__('os').system('x')"));
});
test("weekly slot is Monday 09:00 Moscow and missed runs catch up later", () => {
  assert.equal(mondaySlot(new Date("2026-11-30T05:59:59Z")), "2026-11-23");
  assert.equal(mondaySlot(new Date("2026-11-30T06:00:00Z")), "2026-11-30");
  assert.equal(mondaySlot(new Date("2026-12-03T06:00:00Z")), "2026-11-30");
});
test("Staff pagination must finish completely before a snapshot is accepted", async () => {
  const pages = [];
  const people = await fetchStaffRoster("secret", async (_, args) => {
    const page = args._page; pages.push(page); return { page, pages: 2, total: 2, result: [{ login: `person${page}` }] };
  });
  assert.deepEqual(pages, [1, 2]); assert.equal(people.length, 2);
  await assert.rejects(fetchStaffRoster("secret", async () => ({ page: 1, pages: 1, total: 2, result: [{ login: "one" }] })), /INCOMPLETE/);
});
test("stable Telegram IDs override changed or recycled usernames", () => {
  assert.equal(samePerson({ login: "one", telegramUserId: "1", telegramUsername: "old" }, { userId: 2, username: "old" }, 99, "owner"), false);
  assert.equal(samePerson({ login: "one", telegramUserId: "1" }, { userId: 1, username: "new" }, 99, "owner"), true);
});
function fixture() {
  const data = new Map(), calls = [];
  const storage = { async get(k) { return structuredClone(data.get(k)); }, async put(k, v) { data.set(k, structuredClone(v)); }, async delete(k) { data.delete(k); }, async list({ prefix }) { return new Map([...data].filter(([k]) => k.startsWith(prefix))); } };
  const engine = { ctx: { storage }, env: { OWNER_TELEGRAM_ID: "99", BOT_TOKEN: "123:test" }, bot: { async send(id, text, keyboard) { calls.push({ id, text, keyboard }); }, async call() {} }, lifecycle: { async flush() {} }, async alert() {}, async wake() {} };
  engine.connect = async (_, run) => run({ async owner() {}, async checkInvite() { return { valid: true }; } });
  const member = { login: "masha", displayName: "Маша Примерова", birthday: "12-02", telegramUsername: "masha", telegramUserId: "1", staffActive: true };
  data.set("config", { featuresEnabled: true, ownerLogin: "owner", members: [member, { login: "old", displayName: "Дима", staffActive: true, telegramUserId: "2" }, { login: "keep", displayName: "Саша", staffActive: true }, { login: "keep2", displayName: "Женя", staffActive: true }] });
  return { ops: new Operations(engine), engine, data, calls, member };
}
test("weekly roster preserves manual birthdays, disables leavers and queues new colleagues for owner", async () => {
  const f = fixture(); f.data.set("subscriber:2", { userId: 2, active: true });
  await f.ops.applyRoster([{ login: "masha", name: { first: { ru: "Мария" } }, personal: { birthday: null } }, { login: "keep" }, { login: "keep2" }, { login: "new", name: { first: { ru: "Сергей" }, last: { ru: "Новый" } } }], "2026-11-30");
  const config = f.data.get("config");
  assert.equal(config.members.find(m => m.login === "masha").birthday, "12-02");
  assert.equal(config.members.find(m => m.login === "old").staffActive, false);
  assert.equal(f.data.get("subscriber:2").active, false);
  assert.match(f.data.get("owner-notification:staff:2026-11-30").text, /Серёжа Новый/);
});
test("incomplete or suspicious Staff snapshots never mass-disable employees", async () => {
  const f = fixture(); await assert.rejects(f.ops.applyRoster([{ login: "masha" }], "2026-11-30"), /REQUIRES_REVIEW/);
  assert.equal(f.data.get("config").members.every(m => m.staffActive), true);
});
test("legacy invitations open the upcoming list with current links, names and dates", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-28T10:00:00Z") });
  const f = fixture(), event = formatEvent(f.member, "2026-12-02");
  f.data.set("subscriber:10", { userId: 10, active: true });
  f.data.set(`event:${event.key}`, event); f.data.set(`delivery:${event.key}:10`, { eventKey: event.key, userId: 10, status: "sent" });
  f.data.set("delivery:keep:2026:20", { eventKey: "keep:2026", userId: 20, status: "sent" });
  f.data.set("group:masha", { botsReady: true, inviteUrl: "https://t.me/+current" });
  await f.ops.menu(10, "invitations");
  assert.equal(f.calls[0].keyboard[0][0].text, "Добавиться в чат | Маша Примерова 2 дек");
  assert.equal(f.calls[0].keyboard[0][0].url, "https://t.me/+current");
  assert.equal(f.calls[0].keyboard.length, 1);
  assert.equal(f.calls[0].text.includes("Саша"), false);
});
test("owner restore request is idempotent and cannot delete a newer replacement group", async () => {
  const f = fixture(); f.data.set("group:masha", { chatId: "200", unavailable: true });
  await f.ops.restore("masha", "100"); assert.equal(f.data.has("restore-request:masha"), false);
  await f.ops.restore("masha", "200"); assert.equal(f.data.get("restore-request:masha").chatId, "200");
});

test("a revoked link is replaced on the same group and all stored invitations point to it", async () => {
  const f = fixture(), group = { login: "masha", chatId: "100", title: "Чат", botsReady: true, inviteUrl: "https://t.me/+old" };
  f.data.set("group:masha", group);
  f.engine.annual = { async recordGroup(g) { f.data.set("group:masha", g); } };
  f.engine.bot.call = async method => {
    if (method === "getChatMember") return { status: "administrator", can_invite_users: true };
    if (method === "getChat") return { id: -100100 };
    if (method === "editChatInviteLink") throw Object.assign(Error("revoked"), { code: 400, description: "INVITE_HASH_EXPIRED" });
    if (method === "createChatInviteLink") return { invite_link: "https://t.me/+new" };
    throw Error(`Unexpected ${method}`);
  };
  await f.ops.checkGroups(f.data.get("config"));
  assert.equal(f.data.get("group:masha").inviteUrl, "https://t.me/+new");
  assert.equal(f.data.get("group:masha").unavailable, undefined);
});
test("missing group rights alert the owner and prevent silent automatic recreation", async () => {
  const f = fixture(); f.data.set("group:masha", { login: "masha", chatId: "100", title: "Чат", botsReady: true });
  f.engine.bot.call = async () => ({ status: "left" });
  await f.ops.checkGroups(f.data.get("config"));
  assert.equal(f.data.get("group:masha").unavailable, true);
  assert.equal(f.data.has("restore-request:masha"), false);
  assert.match(f.calls[0].keyboard[1][0].callback_data, /^restore:masha:100$/);
});
test("manual retry requires a separate confirmation and cannot replay Telegram commands", async () => {
  const f = fixture(); f.data.set("review-case:one", { key: "delivery:event:1" }); f.data.set("delivery:event:1", { status: "uncertain" });
  await f.ops.review("one", "retry"); assert.equal(f.data.get("delivery:event:1").status, "uncertain");
  await f.ops.review("one", "retryconfirm"); assert.equal(f.data.get("delivery:event:1").status, "retry");
  f.data.set("review-case:two", { key: "update:123" }); f.data.set("update:123", { status: "failed" });
  await f.ops.review("two", "retryconfirm"); assert.equal(f.data.get("update:123").status, "failed");
});

test("Staff access failure preserves the last successful snapshot and records retry rather than success", async () => {
  const f = fixture(), config = f.data.get("config"); config.staffSyncEnabled = true; config.staffBranch = "test-department";
  f.data.set("staff-sync", { status: "complete", slot: "2026-11-23", lastSuccessAt: "2026-11-23T06:00:00Z" });
  await f.ops.weekly(config, new Date("2026-11-30T06:00:00Z"));
  assert.equal(f.data.get("staff-sync").status, "retry");
  assert.equal(f.data.get("staff-sync").lastSuccessAt, "2026-11-23T06:00:00Z");
  assert.equal(f.data.get("config").members.every(m => m.staffActive), true);
});
test("same-sized wrong Staff branch cannot silently disable the whole team",async()=>{
 const f=fixture(); await assert.rejects(f.ops.applyRoster([1,2,3,4].map(n=>({login:`other${n}`})),"2026-11-30"),/REQUIRES_REVIEW/);
 assert.equal(f.data.get("config").members.every(m=>m.staffActive),true);
});
test("replacement clears old chat reminder claims but preserves them in the archive",async()=>{
 const f=fixture(); f.data.set("group:masha",{login:"masha",chatId:"100",unavailable:true,birthday:"2026-12-02"});
 f.data.set("restore-request:masha",{login:"masha",chatId:"100",at:"2026-11-28"});
 f.data.set("group-reminder:masha:2026:10:text",{chatId:"100",status:"sent"});
 await f.ops.restorePending(f.data.get("config"));
 assert.equal(f.data.has("group-reminder:masha:2026:10:text"),false);
 assert.equal(f.data.get("restore-job:masha").status,"pending");
 assert.equal(f.data.get("retired-group-reminder:masha:2026:10:text:100").status,"sent");
});
test("manual Staff reminder is due Monday at 09 Moscow, is persisted once and never invokes automatic access",async()=>{
 const f=fixture(), c={...f.data.get('config'),staffSyncEnabled:true,staffSyncMode:'manual-reminder',staffReminderSince:'2026-11-28'};
 await f.ops.weekly(c,new Date('2026-11-30T05:59:59Z'));
 assert.equal([...f.data.keys()].some(k=>k.startsWith('owner-notification:staff-manual:')),false);
 await f.ops.weekly(c,new Date('2026-11-30T06:00:00Z'));
 const key='owner-notification:staff-manual:2026-11-30';
 assert.match(f.data.get(key).text,/Сверь команду со Стафом и обнови бота/);
 f.data.get(key).status='sent';
 await f.ops.weekly(c,new Date('2026-12-01T08:00:00Z'));
 assert.equal(f.data.get(key).status,'sent');
 assert.equal([...f.data.keys()].filter(k=>k.startsWith('owner-notification:staff-manual:')).length,1);
 await f.ops.weekly(c,new Date('2026-12-07T06:00:00Z'));
 assert.equal([...f.data.keys()].filter(k=>k.startsWith('owner-notification:staff-manual:')).length,2);
 assert.equal(f.data.has('staff-sync'),false);
});
test("daily invitation check preserves join-request admission",async()=>{
 const f=fixture();f.data.set('group:masha',{login:'masha',chatId:'100',botsReady:true,inviteUrl:'https://t.me/+current'});
 let edited;
 f.engine.bot.call=async(method,params)=>{
  if(method==='getChatMember')return{status:'administrator',can_invite_users:true};
  if(method==='getChat')return{id:-100100};
  if(method==='editChatInviteLink'){edited=params;return{invite_link:params.invite_link};}
 };
 await f.ops.checkGroups(f.data.get('config'));
 assert.equal(edited.creates_join_request,true);
});
test("real Telegram check repairs an exhausted link even when Bot API would report success",async()=>{
 const f=fixture();f.data.set('group:masha',{login:'masha',chatId:'100',botsReady:true,inviteUrl:'https://t.me/+exhausted'});
 f.engine.annual={async recordGroup(g){f.data.set('group:masha',g);}};
 f.engine.connect=async(_,run)=>run({async owner(){},async checkInvite(){return{valid:false,reason:'member-limit'};}});
 f.engine.bot.call=async(method,params)=>{
  if(method==='getChatMember')return{status:'administrator',can_invite_users:true};
  if(method==='getChat')return{id:-100100};
  if(method==='createChatInviteLink'){assert.equal(params.member_limit,undefined);assert.equal(params.expire_date,undefined);assert.equal(params.creates_join_request,true);return{invite_link:'https://t.me/+unlimited'};}
  if(method==='editChatInviteLink')throw Error('An exhausted link should be replaced before editing');
 };
 await f.ops.checkGroups(f.data.get('config'));
 assert.equal(f.data.get('group:masha').inviteUrl,'https://t.me/+unlimited');
});
test("a transient real-link check failure never rotates an invitation or marks the chat unavailable",async()=>{
 const f=fixture();f.data.set('group:masha',{login:'masha',chatId:'100',botsReady:true,inviteUrl:'https://t.me/+current'});
 f.engine.connect=async()=>{throw Error('timeout');};
 f.engine.bot.call=async method=>method==='getChatMember'?{status:'administrator',can_invite_users:true}:{id:-100100};
 await f.ops.checkGroups(f.data.get('config'));
 assert.equal(f.data.get('group:masha').inviteUrl,'https://t.me/+current');
 assert.equal(f.data.get('group:masha').unavailable,undefined);
 assert.ok(f.data.get('group:masha').linkCheckRetryAt>Date.now());
});
test("owner gets one queued incident notification with the chat and replacement link",async()=>{
 const f=fixture(),g={login:'masha',chatId:'100',title:'др Маша | 2 дек',inviteUrl:'https://t.me/+old'};
 await f.ops.notifyInvite(g,'repaired','https://t.me/+new');await f.ops.notifyInvite(g,'repaired','https://t.me/+new');
 const notices=[...f.data.entries()].filter(([k])=>k.startsWith('owner-notification:invite:'));
 assert.equal(notices.length,1);assert.equal(notices[0][1].status,'queued');
 assert.match(notices[0][1].text,/др Маша/);assert.match(notices[0][1].text,/https:\/\/t.me\/\+new/);
});
test("failed link repair notifies the owner and later recovery has its own notice",async()=>{
 const f=fixture(),g={login:'masha',chatId:'100',title:'др Маша | 2 дек',botsReady:true,inviteUrl:'https://t.me/+old'};
 f.data.set('group:masha',g);f.engine.connect=async(_,run)=>run({async owner(){},async checkInvite(){return{valid:false};}});
 f.engine.annual={async recordGroup(next){f.data.set('group:masha',next);}};
 let fail=true;
 f.engine.bot.call=async method=>{
  if(method==='getChatMember')return{status:'administrator',can_invite_users:true};
  if(method==='getChat')return{id:-100100};
  if(method==='createChatInviteLink'){if(fail)throw Error('timeout');return{invite_link:'https://t.me/+new'};}
 };
 await f.ops.checkGroups(f.data.get('config'));
 let notices=[...f.data.values()].filter(r=>r?.text?.includes('Обнаружена проблема со ссылкой'));
 assert.equal(notices.length,1);assert.match(notices[0].text,/пока не удалось/);
 assert.equal(f.data.get('group:masha').unavailable,undefined);
 fail=false;f.data.get('group:masha').linkCheckRetryAt=0;
 await f.ops.checkGroups(f.data.get('config'));
 notices=[...f.data.values()].filter(r=>r?.text?.includes('Обнаружена проблема со ссылкой'));
 assert.equal(notices.length,2);assert.equal(f.data.get('group:masha').inviteUrl,'https://t.me/+new');
});

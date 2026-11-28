import { dueEvents, formatEvent, moscowDate, reminderKeyboard, personName } from "./domain.js";
import { safeError } from "./telegram.js";

export const botChatId = group => Number(`-100${group.chatId}`);
export const isParticipant = member => ["creator", "administrator", "member"].includes(member?.status) || (member?.status === "restricted" && member.is_member === true);
export function reminderSlot(birthday, today) {
  const days = Math.round((Date.parse(`${birthday}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
  return [10, 3, 0].includes(days) ? days : null;
}
export function groupReminderText(member, days) {
  if (days === 10) return `через 10 дней ${personName(member).split(/\s+/)[0]} празднует свой день рождения! пора подумать о том, что ${member.gender === "female" ? "её" : "его"} может порадовать`;
  if (days === 3) return "осталось всего 3 дня до даты Х, а это напоминалка о том, что пора позаботиться о поздравлении";
  return `Ура! День рождения настал! не забудьте поздравить ${member.gender === "female" ? "именинницу" : "именинника"}!`;
}
export function moscowHour(now = new Date()) {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Moscow", hour: "2-digit", hourCycle: "h23" }).format(now));
}

export class AnnualChats {
  constructor(engine) { this.e = engine; this.s = engine.ctx.storage; }
  async seedGroups() {
    const events = [...(await this.s.list({ prefix: "event:" })).values()].filter(e => e.chatId).sort((a, b) => b.birthday.localeCompare(a.birthday));
    for (const event of events) {
      if (await this.s.get(`group:${event.login}`)) continue;
      await this.s.put(`group:${event.login}`, { ...event, botsReady: false, registeredAt: new Date().toISOString() });
    }
  }
  async attach(event) {
    let group = await this.s.get(`group:${event.login}`);
    if (!group) {
      const old = [...(await this.s.list({ prefix: "event:" })).values()].filter(e => e.login === event.login && e.chatId).sort((a, b) => b.birthday.localeCompare(a.birthday))[0];
      if (old) { group = { ...old, botsReady: false }; await this.s.put(`group:${event.login}`, group); }
    }
    if (group) {
      event = { ...event, chatId: group.chatId, accessHash: group.accessHash, avatarSet: group.avatarSet, avatarRevision: group.avatarRevision, avatarPhotoId: group.avatarPhotoId, inviteUrl: group.inviteUrl, permanentGroup: true };
      await this.s.put(`event:${event.key}`, event);
    }
    return event;
  }
  async recordGroup(group) {
    await this.s.put(`group:${group.login}`, group);
    for (const [key, event] of await this.s.list({ prefix: "event:" })) {
      if (event.login !== group.login) continue;
      await this.s.put(key, { ...event, chatId: group.chatId, accessHash: group.accessHash, avatarSet: group.avatarSet, avatarRevision: group.avatarRevision, avatarPhotoId: group.avatarPhotoId, inviteUrl: group.inviteUrl, permanentGroup: true });
    }
  }
  async accountError(group, error) {
    if (error.seconds) await this.s.put("flood-until", Date.now() + (error.seconds + 2) * 1000);
    await this.s.put(`group:${group.login}`, { ...group, retryAt: Date.now() + (error.seconds || 60) * 1000 });
    await this.s.put("annual-error", { login: group.login, at: new Date().toISOString(), ...safeError(error, this.e.env) });
    if (!error.seconds) await this.e.alert("Не удалось настроить постоянный чат дня рождения. Состояние сохранено, бот повторит настройку автоматически.", `annual-group:${group.login}`);
  }
  async prepare(group) {
    if (!group.botsPrepared) {
      const bots = await this.e.connect(this.e.env, async telegram => { await telegram.owner(); return telegram.prepareGroup(group); });
      group = { ...group, botsPrepared: true, bots, retryAt: null };
      await this.recordGroup(group);
    }
    if (!group.joinRequestUrl) {
      const link = await this.e.bot.call("createChatInviteLink", { chat_id: botChatId(group), name: `др ${group.login}`.slice(0, 32), creates_join_request: true });
      group = { ...group, legacyInviteUrl: group.inviteUrl, inviteUrl: link.invite_link, joinRequestUrl: link.invite_link };
    }
    group = { ...group, botsReady: true, retryAt: null };
    await this.recordGroup(group);
    await this.s.put("annual-error", null);
    return group;
  }
  async syncGroups(config, due) {
    if (Date.now() < (await this.s.get("flood-until") || 0)) return false;
    const members = new Map(config.members.map(m => [m.login, m]));
    for (const group of (await this.s.list({ prefix: "group:" })).values()) {
      const member = members.get(group.login);
      if (!member || (group.retryAt || 0) > Date.now()) continue;
      try {
        if (!group.botsReady) { await this.prepare(group); return true; }
        const meta = await this.s.get(`avatar-meta:${group.login}`);
        const birthday = due.find(e => e.login === group.login)?.birthday || group.birthday;
        const title = formatEvent(member, birthday).title;
        if (group.title === title && (!meta?.revision || group.avatarRevision === meta.revision)) continue;
        let photo;
        await this.e.connect(this.e.env, async telegram => {
          await telegram.owner();
          if (group.title !== title) await telegram.rename(group, title);
          if (meta?.revision && group.avatarRevision !== meta.revision) photo = await telegram.photo(group, await this.s.get(`avatar:${group.login}`), group.login);
        });
        await this.recordGroup({ ...group, title, birthday, avatarRevision: meta?.revision || group.avatarRevision, avatarPhotoId: photo?.photoId || group.avatarPhotoId, retryAt: null });
        await this.s.put("annual-error", null);
        return true;
      } catch (error) { await this.accountError(group, error); return true; }
    }
    return false;
  }
  async tick(config, today = moscowDate(), now = new Date()) {
    await this.seedGroups();
    const due = dueEvents(config.members, today);
    await this.e.syncPresentation(config, { skipAccount: true });
    let worked = await this.syncGroups(config, due);
    const pendingGroups = [];
    for (const candidate of due) {
      let event = await this.s.get(`event:${candidate.key}`) || { ...candidate, createStarted: false, avatarSet: false };
      event = { ...event, ...candidate };
      await this.s.put(`event:${event.key}`, event);
      event = await this.attach(event);
      if (!event.chatId && !worked && Date.now() >= (await this.s.get("flood-until") || 0)) {
        worked = true;
        try {
          event = await this.e.ensureGroup(event);
          await this.recordGroup({ ...event, botsReady: false });
        } catch (error) {
          if (error.seconds) await this.s.put("flood-until", Date.now() + (error.seconds + 2) * 1000);
          await this.s.put("annual-error", { event: event.key, at: new Date().toISOString(), ...safeError(error, this.e.env) });
        }
      }
      const group = await this.s.get(`group:${event.login}`);
      if (!group?.botsReady) { pendingGroups.push(event.key); continue; }
      event = await this.attach(event);
      await this.deliver(event, group);
      const days = reminderSlot(event.birthday, today);
      if (days !== null && moscowHour(now) >= 10) await this.remind(event, group, config.members.find(m => m.login === event.login), days, config);
    }
    await this.processJoinRequests();
    await this.s.put("last-tick", { at: new Date().toISOString(), today, due: due.map(e => e.key), pendingGroups, complete: pendingGroups.length === 0 });
  }
  async deliver(event, group) {
    const subscribers = [...(await this.s.list({ prefix: "subscriber:" })).values()].filter(x => x.active);
    let attempted = 0;
    for (const sub of subscribers) {
      const key = `delivery:${event.key}:${sub.userId}`, old = await this.s.get(key);
      // The creator is added automatically; that must not suppress their first
      // notice for a newly created chat. In later years normal membership wins.
      const initialOwnerNotice = group.createStarted === true && group.key === event.key && String(sub.userId) === String(this.e.env.OWNER_TELEGRAM_ID);
      if (old && !(initialOwnerNotice && old.status === "member") && !(old.status === "retry" && old.retryAt <= Date.now())) continue;
      if (attempted++ >= 20) { await this.e.wake(); break; }
      if (!(await this.s.get(`subscriber:${sub.userId}`))?.active) continue;
      if (!initialOwnerNotice) try {
        const member = await this.e.bot.call("getChatMember", { chat_id: botChatId(group), user_id: sub.userId });
        if (isParticipant(member)) { await this.s.put(key, { eventKey: event.key, userId: sub.userId, status: "member", checkedAt: new Date().toISOString() }); continue; }
      } catch (error) {
        // Unknown membership must never cause a private invitation to an existing participant.
        await this.s.put(key, { ...old, eventKey: event.key, userId: sub.userId, status: "retry", retryAt: Date.now() + (error.retryAfter || 60) * 1000, error: safeError(error, this.e.env) });
        continue;
      }
      await this.s.put(key, { ...old, eventKey: event.key, userId: sub.userId, status: "sending", at: new Date().toISOString() });
      try {
        const keyboard = reminderKeyboard(event), sent = await this.e.sendInvitation(sub.userId, event, keyboard, key);
        await this.s.put(key, { ...await this.s.get(key), eventKey: event.key, userId: sub.userId, status: "sent", messageId: sent.message_id, presentationText: event.text, keyboard });
      } catch (error) {
        const retry = error.code === 429;
        await this.s.put(key, { ...await this.s.get(key), eventKey: event.key, userId: sub.userId, status: retry ? "retry" : error.code < 500 ? "failed" : "uncertain", retryAt: retry ? Date.now() + (error.retryAfter || 60) * 1000 : null, error: safeError(error, this.e.env) });
        if (error.code === 403) await this.s.put(`subscriber:${sub.userId}`, { ...sub, active: false });
        if (!retry && !error.code) await this.e.alert("Ответ Telegram о личном приглашении не подтверждён. Повторная отправка заблокирована, чтобы не создать дубль.", `annual-delivery:${event.key}:${sub.userId}`);
      }
    }
  }
  async remind(event, group, member, days, config) {
    const root = `group-reminder:${event.key}:${days}`;
    for (const part of ["sticker", "text"]) {
      const key = `${root}:${part}`, old = await this.s.get(key);
      if (old?.status === "sent") continue;
      if (old && !(old.status === "retry" && old.retryAt <= Date.now())) return;
      await this.s.put(key, { status: "sending", at: new Date().toISOString() });
      try {
        const result = part === "sticker"
          ? await this.e.bot.call("sendSticker", { chat_id: botChatId(group), sticker: config.groupStickers[String(days)] })
          : await this.e.bot.send(botChatId(group), groupReminderText(member, days));
        await this.s.put(key, { status: "sent", messageId: result.message_id, at: new Date().toISOString() });
      } catch (error) {
        await this.s.put(key, { status: error.code === 429 ? "retry" : error.code < 500 ? "failed" : "uncertain", retryAt: Date.now() + (error.retryAfter || 60) * 1000, error: safeError(error, this.e.env) });
        await this.e.alert("Не удалось подтвердить напоминание в чате дня рождения. Проверьте состояние бота: неопределённые отправки не повторяются автоматически.", `group-reminder:${event.key}:${days}:${part}`);
        return;
      }
    }
  }
  async queueJoinRequest(request) {
    const group = [...(await this.s.list({ prefix: "group:" })).values()].find(g => botChatId(g) === request.chat.id);
    if (!group?.botsReady) return;
    await this.s.put(`join-request:${request.chat.id}:${request.from.id}`, { chatId: request.chat.id, userId: request.from.id, status: "pending", at: request.date });
    await this.processJoinRequests();
  }
  async processJoinRequests() {
    if (this.joining) return this.joining;
    this.joining = this.drainJoinRequests();
    try { return await this.joining; } finally { this.joining = null; }
  }
  async drainJoinRequests() {
    let count = 0;
    for (const [key, row] of await this.s.list({ prefix: "join-request:" })) {
      if (row.status !== "pending" || (row.retryAt || 0) > Date.now() || count++ >= 10) continue;
      try {
        const member = await this.e.bot.call("getChatMember", { chat_id: row.chatId, user_id: row.userId });
        if (isParticipant(member)) { await this.s.put(key, { ...row, status: "joined" }); continue; }
        const subscribed = (await this.s.get(`subscriber:${row.userId}`))?.active;
        await this.e.bot.call(subscribed ? "approveChatJoinRequest" : "declineChatJoinRequest", { chat_id: row.chatId, user_id: row.userId });
        await this.s.put(key, { ...row, status: subscribed ? "joined" : "declined" });
      } catch (error) {
        await this.s.put(key, { ...row, status: error.code === 400 ? "failed" : "pending", retryAt: Date.now() + (error.retryAfter || 60) * 1000, error: safeError(error, this.e.env) });
      }
    }
  }
}

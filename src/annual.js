import { formatEvent, moscowDate, reminderKeyboard, personName } from "./domain.js";
import { safeError } from "./telegram.js";

export const botChatId = group => Number(`-100${group.chatId}`);
export const isParticipant = member => ["creator", "administrator", "member"].includes(member?.status) || (member?.status === "restricted" && member.is_member === true);
export function reminderSlot(birthday, today) {
  const days = Math.round((Date.parse(`${birthday}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
  return [10, 3, 0].includes(days) ? days : null;
}
export function groupReminderText(member, days, remaining = days, returning = false) {
  const name = personName(member).split(/\s+/)[0];
  if (days === 10 && returning && remaining === 10) return `Вот и прошёл ещё один год, а ${name} снова празднует свой день рождения! до него осталось 10 дней`;
  if (remaining !== days) {
    if (remaining > 0) return `Через ${remaining} ${remaining === 1 ? "день" : remaining < 5 ? "дня" : "дней"} ${name} празднует свой день рождения! Пора подумать о том, что ${member.gender === "female" ? "её" : "его"} может порадовать`;
    if (remaining < 0) return `${name} ${member.gender === "female" ? "праздновала" : "праздновал"} день рождения ${remaining === -1 ? "вчера" : `${-remaining} дня назад`}. Напоминание задержалось — ещё можно поздравить ${member.gender === "female" ? "именинницу" : "именинника"}!`;
  }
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
    const old = await this.s.get(`group:${group.login}`);
    group = { ...group, firstBirthday: old?.firstBirthday || old?.birthday || group.firstBirthday || group.birthday };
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
    if (!group.botsPrepared || !group.botAdminLabelsCleared) {
      const bots = await this.e.connect(this.e.env, async telegram => { await telegram.owner(); return telegram.prepareGroup(group); });
      group = { ...group, botsPrepared: true, botAdminLabelsCleared: true, bots, retryAt: null };
      await this.recordGroup(group);
    }
    if (!group.joinRequestUrl) {
      const link = await this.e.bot.call("createChatInviteLink", { chat_id: botChatId(group), name: `др ${group.login}`.slice(0, 32), creates_join_request: true });
      group = { ...group, legacyInviteUrl: group.inviteUrl, inviteUrl: link.invite_link, joinRequestUrl: link.invite_link };
    }
    group = { ...group, botsReady: true, retryAt: null };
    await this.recordGroup(group);
    await this.s.put("annual-error", null);
    await this.e.wake(5000);
    return group;
  }
  async hideCreation(group) {
    try {
      await this.e.connect(this.e.env, async telegram => { await telegram.owner(); await telegram.hideCreation(group); });
      await this.recordGroup({ ...group, ownerCreationHidden: true, ownerCreationHideError: null, ownerCreationHideRetryAt: null });
      await this.e.wake(5000);
    } catch (error) {
      if (error.seconds) await this.s.put("flood-until", Date.now() + (error.seconds + 2) * 1000);
      await this.recordGroup({ ...group, ownerCreationHideRetryAt: Date.now() + (error.seconds || 60) * 1000, ownerCreationHideError: safeError(error, this.e.env) });
      await this.e.alert("Сообщение о создании чата пока не удалось скрыть. Напоминания и приглашения продолжают работать; очистка будет повторена отдельно.", `creation-hide:${group.login}`);
    }
  }
  async syncGroups(config, due, deferCosmetics = false) {
    if (Date.now() < (await this.s.get("flood-until") || 0)) return false;
    const members = new Map(config.members.map(m => [m.login, m]));
    for (const group of (await this.s.list({ prefix: "group:" })).values()) {
      const member = members.get(group.login);
      if (!member || member.staffActive === false || group.unavailable || group.externalOwnerGroup || (group.retryAt || 0) > Date.now()) continue;
      try {
        if (!group.botsReady || !group.botAdminLabelsCleared) { await this.prepare(group); return true; }
        if (deferCosmetics) continue;
        if (!group.ownerCreationHidden && (group.ownerCreationHideRetryAt || 0) <= Date.now()) { await this.hideCreation(group); return true; }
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
        await this.recordGroup({ ...group, title, birthday, avatarRevision: meta?.revision || group.avatarRevision, avatarFallback: photo ? false : group.avatarFallback, avatarPhotoId: photo?.photoId || group.avatarPhotoId, retryAt: null });
        await this.s.put("annual-error", null);
        return true;
      } catch (error) { await this.accountError(group, error); return true; }
    }
    return false;
  }
  async tick(config, today = moscowDate(), now = new Date()) {
    await this.seedGroups();
    const plan = await this.e.calendar.plan(config, today), due = plan.work;
    let missingGroup = false;
    for (const event of due) if (!(await this.s.get(`group:${event.login}`))?.chatId && !(await this.s.get(`event:${event.key}`))?.chatId) missingGroup = true;
    await this.e.syncPresentation(config, { skipAccount: true });
    await this.e.ops.checkGroups(config);
    let worked = await this.syncGroups(config, due, missingGroup);
    const pendingGroups = [];
    for (const candidate of due) {
      let event = await this.s.get(`event:${candidate.key}`) || { ...candidate, createStarted: false, avatarSet: false };
      event = { ...event, ...candidate, calendarTrackedAt: event.calendarTrackedAt || new Date().toISOString() };
      await this.s.put(`event:${event.key}`, event);
      event = await this.attach(event);
      if (config.featuresEnabled && event.login === config.ownerLogin && !event.chatId) {
        await this.e.alert(`Для твоего дня рождения нужен чат, созданный координатором (${config.members.find(m => m.login === config.coordinatorLogin)?.displayName || "организатор"}). Твоим аккаунтом его создавать не буду. Координатор должен добавить обоих ботов администраторами и отправить в группе /birthday_owner.`, "owner-birthday-group");
        pendingGroups.push(event.key); continue;
      }
      if (!event.chatId && !worked && (event.createRetryAt || 0) <= Date.now() && Date.now() >= (await this.s.get("flood-until") || 0)) {
        worked = true;
        try {
          event = await this.e.ensureGroup(event);
          await this.recordGroup({ ...event, firstBirthday: plan.repairs.find(j => j.login === event.login)?.firstBirthday, botsReady: false });
          await this.e.wake(5000);
        } catch (error) {
          if (error.seconds) await this.s.put("flood-until", Date.now() + (error.seconds + 2) * 1000);
          const saved = await this.s.get(`event:${event.key}`) || event;
          await this.s.put(`event:${event.key}`, { ...saved, createRetryAt: Date.now() + (error.seconds || 300) * 1000, creationError: safeError(error, this.e.env) });
          await this.s.put("annual-error", { event: event.key, at: new Date().toISOString(), ...safeError(error, this.e.env) });
        }
      }
      const group = await this.s.get(`group:${event.login}`);
      if (!group?.botsReady || group.unavailable) { pendingGroups.push(event.key); continue; }
      event = await this.attach(event);
      if (plan.personalKeys.has(event.key)) await this.deliver(event, group);
      const remaining = Math.round((Date.parse(event.birthday) - Date.parse(today)) / 86400000);
      const days = config.featuresEnabled ? remaining >= 4 ? 10 : remaining >= 1 ? 3 : 0 : reminderSlot(event.birthday, today);
      if (plan.reminderKeys.has(event.key) && days !== null && moscowHour(now) >= 10) await this.remind(event, group, config.members.find(m => m.login === event.login), days, config, remaining);

    }
    await this.processJoinRequests();
    await this.e.calendar.complete(plan, config);
    await this.e.syncPresentation(config, { skipAccount: true });
    await this.s.put("last-tick", { at: new Date().toISOString(), today, due: due.map(e => e.key), pendingGroups, complete: pendingGroups.length === 0 });
  }
  async deliver(event, group) {
    const subscribers = [...(await this.s.list({ prefix: "subscriber:" })).values()].filter(x => x.active);
    let attempted = 0;
    for (const sub of subscribers) {
      if (!await this.e.ops.recipientAllowed(sub, event.login)) continue;
      const ownerNotice = String(sub.userId) === String(this.e.env.OWNER_TELEGRAM_ID);
      const key = `delivery:${event.key}:${sub.userId}${ownerNotice && sub.ownerNoticeRound ? `:start:${sub.ownerNoticeRound}` : ""}`, old = await this.s.get(key);
      // The owner gets one notice per birthday year in each explicit Start
      // session, even in an existing group. Background ticks never repeat it.
      if (old && !(ownerNotice && old.status === "member") && !(old.status === "retry" && old.retryAt <= Date.now())) continue;
      if (attempted++ >= 20) { await this.e.wake(); break; }
      if (!(await this.s.get(`subscriber:${sub.userId}`))?.active) continue;
      if (!ownerNotice) try {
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
  async remind(event, group, member, days, config, remaining = days) {
    const returning = config.featuresEnabled && Number((group.firstBirthday || group.birthday || event.birthday).slice(0, 4)) < Number(event.birthday.slice(0, 4));
    const root = `group-reminder:${event.key}:${days}`;
    if ((await this.s.get(`${root}:sticker`))?.status === "sent" && (await this.s.get(`${root}:text`))?.status === "sent") return;
    const earlierAnnouncement = [...(await this.s.list({ prefix: `group-reminder:${event.key}:` })).entries()].some(([key, row]) =>
      !key.startsWith(`${root}:`) && row?.status === "sent" && (!row.chatId || String(row.chatId) === String(group.chatId))
    );
    const usePortrait = config.featuresEnabled && (days === 10 || days === 0 || !earlierAnnouncement);
    for (const part of ["sticker", "text"]) {
      const key = `${root}:${part}`, old = await this.s.get(key);
      if (old?.status === "sent") continue;
      if (old && !(old.status === "retry" && old.retryAt <= Date.now())) return;
      await this.s.put(key, { status: "sending", chatId: group.chatId, ...(part === "sticker" ? { imageKind: usePortrait ? "portrait" : "balloons" } : {}), at: new Date().toISOString() });
      try {
        const result = part === "sticker"
          ? usePortrait
            ? await this.e.sendPortrait(botChatId(group), event.login)
            : await this.e.bot.call("sendSticker", { chat_id: botChatId(group), sticker: config.groupStickers[String(remaining !== days ? 0 : days)] })
          : await this.e.bot.send(botChatId(group), groupReminderText(member, days, remaining, returning));
        await this.s.put(key, { ...await this.s.get(key), status: "sent", messageId: result.message_id, at: new Date().toISOString() });
      } catch (error) {
        await this.s.put(key, { ...await this.s.get(key), status: error.code === 429 ? "retry" : error.code < 500 ? "failed" : "uncertain", retryAt: Date.now() + (error.retryAfter || 60) * 1000, error: safeError(error, this.e.env) });
        await this.e.alert("Не удалось подтвердить напоминание в чате дня рождения. Проверьте состояние бота: неопределённые отправки не повторяются автоматически.", `group-reminder:${event.key}:${days}:${part}`);
        return;
      }
    }
    if (remaining !== days && !(await this.s.get(`${root}:catchup-reported`))) {
      await this.e.alert(`Дослано пропущенное напоминание в «${group.title}». До дня рождения: ${remaining} дн.`, `catchup:${event.key}:${days}`);
      await this.s.put(`${root}:catchup-reported`, true);
    }
  }
  async registerOwnerGroup(message) {
    const config = await this.s.get("config");
    if (!config?.featuresEnabled || config.skipOwnerBirthday) return;
    const coordinator = config.members.find(m => m.login === config.coordinatorLogin), owner = config.members.find(m => m.login === config.ownerLogin);
    if (String(message.from.id) !== coordinator?.telegramUserId) return;
    const chatId = message.chat.id;
    const [admin, creator, me, tasha] = await Promise.all([message.from.id, this.e.env.OWNER_TELEGRAM_ID, this.e.env.BOT_TOKEN.split(":")[0], 793835103].map(id => this.e.bot.call("getChatMember", { chat_id: chatId, user_id: Number(id) })));
    if (!["creator", "administrator"].includes(admin.status) || isParticipant(creator) || me.status !== "administrator" || !me.can_invite_users || tasha.status !== "administrator" || !tasha.can_restrict_members) {
      await this.e.bot.send(chatId, "Для подключения координатор должен быть администратором, владелец бота — вне группы, а оба бота — администраторами: бот дней рождения с правом приглашать, Таша — удалять участников."); return;
    }
    const old = await this.s.get(`group:${owner.login}`);
    if (old && botChatId(old) !== chatId) { await this.e.bot.send(chatId, "Чат уже подключён. Для замены сначала обратитесь к владельцу бота."); return; }
    const event = dueEvents([owner], moscowDate())[0] || formatEvent(owner, `${new Date().getFullYear()}-${owner.birthday}`);
    const link = await this.e.bot.call("createChatInviteLink", { chat_id: chatId, creates_join_request: true, name: `др ${owner.login}` });
    await this.recordGroup({ ...event, chatId: String(chatId).replace(/^-100/, ""), externalOwnerGroup: true, botsReady: true, botsPrepared: true, avatarSet: true, inviteUrl: link.invite_link, joinRequestUrl: link.invite_link });
    await this.e.bot.send(chatId, "Чат подключён. Напоминания будут приходить сюда, именинник не получит приглашение на свой день рождения."); await this.e.wake();
  }
  async queueJoinRequest(request) {
    const group = [...(await this.s.list({ prefix: "group:" })).values()].find(g => botChatId(g) === request.chat.id);
    if (!group?.botsReady) return;
    await this.s.put(`join-request:${request.chat.id}:${request.from.id}`, { chatId: request.chat.id, userId: request.from.id, status: "pending", username: request.from.username || null, at: request.date });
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
        const group = [...(await this.s.list({ prefix: "group:" })).values()].find(g => botChatId(g) === row.chatId);
        if (!group || group.unavailable) continue;
        const subscriber = await this.s.get(`subscriber:${row.userId}`);
        if (!await this.e.ops.recipientAllowed({ ...subscriber, userId: row.userId, username: row.username || subscriber?.username }, group.login)) {
          await this.e.bot.call("declineChatJoinRequest", { chat_id: row.chatId, user_id: row.userId });
          await this.s.put(key, { ...row, status: "declined", reason: "birthday-or-inactive-person" }); continue;
        }
        const member = await this.e.bot.call("getChatMember", { chat_id: row.chatId, user_id: row.userId });
        if (isParticipant(member)) { await this.s.put(key, { ...row, status: "joined" }); continue; }
        // /stop disables private reminders, not previously sent invitations.
        const subscribed = Boolean(await this.s.get(`subscriber:${row.userId}`));
        await this.e.bot.call(subscribed ? "approveChatJoinRequest" : "declineChatJoinRequest", { chat_id: row.chatId, user_id: row.userId });
        await this.s.put(key, { ...row, status: subscribed ? "joined" : "declined" });
      } catch (error) {
        await this.s.put(key, { ...row, status: error.code === 400 ? "failed" : "pending", retryAt: Date.now() + (error.retryAfter || 60) * 1000, error: safeError(error, this.e.env) });
      }
    }
  }
}

import { dueEvents, formatEvent, moscowDate, personName, formatShortBirthday, reminderKeyboard } from "./domain.js";
import { botChatId, isParticipant } from "./annual.js";
import { fetchStaffRoster, mondaySlot } from "./staff.js";
import { safeError } from "./telegram.js";

export const UPCOMING_BUTTONS = [[{ text: "Ближайшие дни рождения", callback_data: "menu:upcoming" }]];
export function samePerson(member, user, ownerId, ownerLogin) {
  if (String(user.userId ?? user.id) === String(ownerId) && member.login === ownerLogin) return true;
  if (member.telegramUserId) return String(member.telegramUserId) === String(user.userId ?? user.id);
  return Boolean(member.telegramUsername && user.username && member.telegramUsername.toLowerCase() === user.username.replace(/^@/, "").toLowerCase());
}
export class Operations {
  constructor(engine) { this.e = engine; this.s = engine.ctx.storage; }
  async identity(user) {
    if (!user) return;
    const key = `subscriber:${user.id}`, old = await this.s.get(key);
    if (old) await this.s.put(key, { ...old, username: user.username || null, name: [user.first_name, user.last_name].filter(Boolean).join(" ") });
    const config = await this.s.get("config");
    if (!config?.featuresEnabled) return;
    const matches = config.members.filter(m => samePerson(m, user, this.e.env.OWNER_TELEGRAM_ID, config.ownerLogin));
    if (matches.length === 1 && !matches[0].telegramUserId) {
      await this.s.put("config", { ...config, members: config.members.map(m => m.login === matches[0].login ? { ...m, telegramUserId: String(user.id) } : m) });
    }
  }
  async recipientAllowed(sub, birthdayLogin) {
    const config = await this.s.get("config");
    if (!config?.featuresEnabled) return true;
    const identity = { ...await this.s.get(`user-lifecycle:${sub.userId}`), ...sub };
    const member = config.members.find(m => samePerson(m, identity, this.e.env.OWNER_TELEGRAM_ID, config.ownerLogin));
    if (member?.staffActive === false) return false;
    const birthday = config.members.find(m => m.login === birthdayLogin);
    return !birthday || !samePerson(birthday, identity, this.e.env.OWNER_TELEGRAM_ID, config.ownerLogin);
  }
  async menu(userId, kind = "home", page = 0) {
    const config = await this.s.get("config");
    if (!config?.featuresEnabled) return;
    if (!(await this.s.get(`subscriber:${userId}`))?.active) return this.e.bot.send(userId, "Напоминания отключены. Для просмотра приглашений нажми /start");
    const sub = await this.s.get(`subscriber:${userId}`);
    if (!(await this.recipientAllowed(sub, null))) return this.e.bot.send(userId, "Подписка на дни рождения этой команды больше недоступна.");
    // Older menu and invitation buttons open the same upcoming birthdays.
    const today = moscowDate(), rows = [];
    for (const event of dueEvents(config.members.filter(m => m.staffActive !== false), today)) {
      if (await this.recipientAllowed(sub, event.login)) rows.push({ event });
    }
    const size = 6, pages = Math.max(1, Math.ceil(rows.length / size)); page = Math.max(0, Math.min(page, pages - 1));
    const buttons = [], lines = ["Ближайшие дни рождения · 10 дней"];
    for (const { event } of rows.slice(page * size, (page + 1) * size)) {
      const person = config.members.find(m => m.login === event.login), group = await this.s.get(`group:${event.login}`);
      const date = event.text?.match(/день рождения (.+?)(?:\n|$)/)?.[1] || event.birthday;
      if (!group?.botsReady || group.unavailable) lines.push(`${personName(person)} — ${date} · чат готовится`);
      if (group?.botsReady && !group.unavailable && group.inviteUrl) buttons.push([{ text: `Добавиться в чат | ${personName(person)} ${formatShortBirthday(event.birthday)}`, url: group.inviteUrl }]);
    }
    if (!rows.length) lines.push("В ближайшие 10 дней дней рождения нет.");
    if (pages > 1) buttons.push([...(page ? [{ text: "←", callback_data: `menu:upcoming:${page - 1}` }] : []), ...(page + 1 < pages ? [{ text: "→", callback_data: `menu:upcoming:${page + 1}` }] : [])]);
    return this.e.bot.send(userId, lines.join("\n\n"), buttons.length ? buttons : undefined);
  }
  async report(userId) {
    if (String(userId) !== String(this.e.env.OWNER_TELEGRAM_ID)) return;
    const status = await this.e.status(), groups = [...(await this.s.list({ prefix: "group:" })).values()], issues = [];
    for (const prefix of ["delivery:", "group-reminder:", "owner-notification:", "update:"]) {
      for (const [key, row] of await this.s.list({ prefix })) {
        if (row.reviewed) continue;
        if (["uncertain", "failed"].includes(row.status) || ["sending", "processing"].includes(row.status) && Date.now() - Date.parse(row.at || row.receivedAt || 0) > 15 * 60000) issues.push({ key, status: row.status });
      }
    }
    const staff = await this.s.get("staff-sync"), heartbeat = status.lastTick?.at;
    const lines = ["Состояние бота", `Работа: ${status.enabled ? "включена" : "приостановлена"}`, `Последняя проверка: ${heartbeat ? new Date(heartbeat).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) : "ещё не было"}`, `Чаты: ${groups.filter(g => g.botsReady && !g.unavailable).length} готовы / ${groups.length}`, `Требуют проверки: ${issues.length}`, `Контроль доставки: ${status.deliveryMonitor?.problems || 0} незавершённых действий`, `Стаф: ${staff?.lastSuccessAt ? new Date(staff.lastSuccessAt).toLocaleString("ru-RU", { timeZone: "Europe/Moscow" }) : "доступ ещё не подключён"}`];
    if (!this.e.env.STAFF_MCP_TOKEN) lines.push("Автосверка Стафа: ожидает подключения доступа.");
    else if ((await this.s.get("config"))?.staffSyncMode === "manual-reminder") lines.push("Ручная сверка Стафа: напоминание владельцу по понедельникам в 09:00 по Москве.");
    else lines.push("Автосверка Стафа: понедельник, 09:00 по Москве.");
    if (status.annual?.error) lines.push("Настройка одного из чатов не завершена — проверьте доступ Telegram.");
    if (staff?.error) lines.push("Сверка Стафа не завершена; сохранён последний проверенный список.");
    const buttons = groups.filter(g => g.unavailable).slice(0, 8).map(g => [{ text: `Создать заново · ${g.title}`, callback_data: `restore:${g.login}:${g.chatId}` }]);
    await this.e.bot.send(userId, lines.join("\n\n"), buttons.length ? buttons : undefined);
    for (const issue of issues.slice(0, 5)) {
      const id = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(issue.key)))].map(x => x.toString(16).padStart(2, "0")).join("").slice(0, 20);
      await this.s.put(`review-case:${id}`, { key: issue.key });
      await this.e.bot.send(userId, `Нужна проверка: ${issue.key}\nСостояние: ${issue.status}. Telegram не подтвердил результат либо отклонил действие. Автоматического повтора нет.`, [[{ text: "Проверено, не повторять", callback_data: `review:${id}` }], ...(!issue.key.startsWith("update:") ? [[{ text: "Повторить отправку…", callback_data: `retry:${id}` }]] : [])]);
    }
    return { issues, groups: groups.length };
  }
  async review(id, action) {
    const issue = await this.s.get(`review-case:${id}`); if (!issue) return;
    const row = await this.s.get(issue.key); if (!row || row.status === "sent" || row.status === "done") return;
    if (action === "retry") {
      await this.e.bot.send(this.e.env.OWNER_TELEGRAM_ID, "Проверь чат перед повтором: если сообщение уже доставлено, повтор создаст дубль. Повторить?", [[{ text: "Да, повторить отправку", callback_data: `retryconfirm:${id}` }]]); return;
    }
    if (action === "retryconfirm" && !issue.key.startsWith("update:")) {
      await this.s.put(issue.key, { ...row, status: "retry", retryAt: 0, reviewed: false, manualRetryAt: new Date().toISOString() }); await this.e.wake();
    } else await this.s.put(issue.key, { ...row, reviewed: true });
  }
  async weekly(config, now = new Date()) {
    if (!config.staffSyncEnabled) return;
    const slot = mondaySlot(now), old = await this.s.get("staff-sync");
    if (config.staffSyncMode === "manual-reminder") {
      // Do not send an overdue reminder for the week before this mode was enabled.
      if (slot < (config.staffReminderSince || "9999-12-31")) return;
      const key = `owner-notification:staff-manual:${slot}`;
      if (!(await this.s.get(key))) await this.s.put(key, {
        status: "queued", at: now.toISOString(),
        text: "Пора сверить команду со Стафом 👀\n\nОткрой наш чат в Codex и напиши:\n«Сверь команду со Стафом и обнови бота».\n\nПроверим новых и уволившихся сотрудников и обновим бота."
      });
      await this.e.lifecycle.flush();
      return;
    }
    if (old?.slot === slot && old.status === "complete" || old?.retryAt > now.getTime()) return;
    try {
      const people = await fetchStaffRoster(this.e.env.STAFF_MCP_TOKEN, undefined, config.staffBranch);
      await this.applyRoster(people, slot);
    } catch (error) {
      await this.s.put("staff-sync", { ...old, status: "retry", retryAt: now.getTime() + 3600000, error: safeError(error, this.e.env) });
      await this.e.alert("Не удалось свериться со Стафом. Последний проверенный список сохранён; уведомления об изменениях команды временно недоступны. /status — состояние бота.", "staff-sync");
    }
  }
  async applyRoster(people, slot, bootstrap = false) {
    if (!Array.isArray(people) || !people.length || people.some(p => !p.login || p.official?.is_dismissed) || new Set(people.map(p => p.login)).size !== people.length) throw Error("STAFF_INVALID_SNAPSHOT");
    const config = await this.s.get("config"), oldMembers = new Map(config.members.map(m => [m.login, m])), present = new Set(people.map(p => p.login));
    // An unexpectedly large loss needs human review, never mass-unsubscribe on a broken query.
    if (!bootstrap && config.members.filter(m => m.staffActive !== false && present.has(m.login)).length < config.members.filter(m => m.staffActive !== false).length * .7) throw Error("STAFF_SNAPSHOT_REQUIRES_REVIEW");
    const short = { Мария: "Маша", Александр: "Саша", Александра: "Саша", Дмитрий: "Дима", Евгений: "Женя", Евгения: "Женя", Дарья: "Даша", Анастасия: "Настя", Сергей: "Серёжа", Алексей: "Лёша", Виталий: "Виталик", Екатерина: "Катя", Анна: "Аня", Елизавета: "Лиза" };
    const members = people.map(p => {
      const old = oldMembers.get(p.login), first = p.name?.first?.ru || p.login, last = p.name?.last?.ru || "";
      return { ...old, login: p.login, displayName: old?.displayName || `${short[first] || first} ${last}`.trim(), birthday: old?.birthday || p.personal?.birthday?.slice(-5) || null, gender: p.personal?.gender || old?.gender, telegramUsername: p.telegram_accounts?.find(a => !a.private)?.value?.replace(/^@/, "") || old?.telegramUsername || null, staffActive: true };
    });
    const added = members.filter(m => !oldMembers.has(m.login) || oldMembers.get(m.login).staffActive === false), removed = config.members.filter(m => m.staffActive !== false && !present.has(m.login));
    for (const m of config.members) if (!present.has(m.login)) members.push({ ...m, staffActive: false });
    await this.s.put("config", { ...config, members });
    for (const [key, sub] of await this.s.list({ prefix: "subscriber:" })) {
      const identity = { ...await this.s.get(`user-lifecycle:${sub.userId}`), ...sub };
      if (removed.some(m => samePerson(m, identity, this.e.env.OWNER_TELEGRAM_ID, config.ownerLogin))) await this.s.put(key, { ...sub, active: false, staffInactive: true });
    }
    if (!bootstrap && (added.length || removed.length)) {
      const text = ["Еженедельная сверка команды со Стафом", added.length ? `Новые сотрудники — расскажи им про @yandexbooks_hb_bot:\n${added.map(m => `${m.displayName}${m.telegramUsername ? ` @${m.telegramUsername}` : ""}\nhttps://yandex-team.ru/staff/${m.login}`).join("\n\n")}` : "Новых сотрудников нет.", removed.length ? `Больше не в ветке команды — уведомления отключены. Удаление из чатов остаётся за Ташей:\n${removed.map(m => m.displayName).join("\n")}` : "Выбывших сотрудников нет."].join("\n\n");
      await this.s.put(`owner-notification:staff:${slot}`, { status: "queued", at: new Date().toISOString(), text });
    }
    await this.s.put("staff-sync", { status: "complete", slot, lastSuccessAt: new Date().toISOString(), count: people.length, added: added.map(m => m.login), removed: removed.map(m => m.login) });
    await this.e.lifecycle.flush();
    return { count: people.length, added: added.length, removed: removed.length };
  }
  async notifyInvite(group, outcome, newUrl) {
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${group.chatId}:${group.inviteUrl}`)))].map(b => b.toString(16).padStart(2, "0")).join("");
    const key = `owner-notification:invite:${digest}:${outcome}`;
    if (!(await this.s.get(key))) await this.s.put(key, {
      status: "queued", at: new Date().toISOString(),
      text: `Обнаружена проблема со ссылкой в чат «${group.title}».\n\n${outcome === "repaired" ? `Создана новая ссылка без срока действия и лимита участников:\n${newUrl}\n\nОбновляю кнопки в ранее отправленных приглашениях бота.` : "Автоматически восстановить ссылку пока не удалось. Повторю попытку и сообщу, когда ссылка будет заменена."}`
    });
    await this.e.lifecycle.flush();
  }
  async checkGroups(config) {
    if (!config.featuresEnabled) return;
    const groups = [...(await this.s.list({ prefix: "group:" })).values()];
    const group = groups.find(g => g.botsReady && !g.unavailable && (g.linkCheckRetryAt || 0) <= Date.now() && (!g.checkedAt || Date.now() - Date.parse(g.checkedAt) >= 86400000));
    if (!group) return;
    try {
      const me = await this.e.bot.call("getChatMember", { chat_id: botChatId(group), user_id: Number(this.e.env.BOT_TOKEN.split(":")[0]) });
      if (!isParticipant(me) || me.status !== "administrator" || me.can_invite_users === false) throw Object.assign(Error("BOT_RIGHTS_MISSING"), { code: 403 });
      const chat = await this.e.bot.call("getChat", { chat_id: botChatId(group) });
      if (chat.id !== botChatId(group)) throw Error("GROUP_ID_MISMATCH");
      let next = group;
      try {
        const actual = await this.e.connect(this.e.env, async telegram => { await telegram.owner(); return telegram.checkInvite(group); });
        if (!actual.valid) throw Object.assign(Error(actual.reason), { code: 400, description: "INVITE_HASH_INVALID" });
        await this.e.bot.call("editChatInviteLink", { chat_id: botChatId(group), invite_link: group.inviteUrl, name: `др ${group.login}`.slice(0, 32), creates_join_request: true });
      } catch (error) {
        if (error.code !== 400 || !/INVITE_HASH|invite link.*(invalid|revoked|expired)|INVITE_REVOKED/i.test(error.description || "")) throw error;
        try {
          const link = await this.e.bot.call("createChatInviteLink", { chat_id: botChatId(group), creates_join_request: true, name: `др ${group.login}`.slice(0, 32) });
          if (!link.invite_link || link.is_revoked) throw Error("INVALID_NEW_INVITE");
          next = { ...group, inviteUrl: link.invite_link, joinRequestUrl: link.invite_link };
          await this.e.annual.recordGroup(next);
        } catch (repairError) {
          await this.s.put(`group:${group.login}`, { ...group, linkCheckRetryAt: Date.now() + (repairError.retryAfter || repairError.seconds || 3600) * 1000, linkRepairError: safeError(repairError, this.e.env) });
          if (repairError.seconds) await this.s.put("flood-until", Date.now() + (repairError.seconds + 2) * 1000);
          await this.notifyInvite(group, "failed");
          return;
        }
        await this.notifyInvite(group, "repaired", next.inviteUrl);
      }
      await this.s.put(`group:${group.login}`, { ...next, checkedAt: new Date().toISOString() });
    } catch (error) {
      if (![400, 403].includes(error.code)) {
        await this.s.put(`group:${group.login}`, { ...group, linkCheckRetryAt: Date.now() + (error.seconds || 3600) * 1000 });
        if (error.seconds) await this.s.put("flood-until", Date.now() + (error.seconds + 2) * 1000);
        await this.e.alert("Не удалось проверить ссылку одного из чатов через Telegram. Повторю проверку автоматически; сохранённое приглашение пока не меняю.", `link-check:${group.login}`);
        return;
      }
      await this.s.put(`group:${group.login}`, { ...group, unavailable: true, healthError: safeError(error, this.e.env), checkedAt: new Date().toISOString() });
      await this.e.bot.send(this.e.env.OWNER_TELEGRAM_ID, `Чат «${group.title}» недоступен боту: группа удалена или у бота нет нужных прав. Верни бота и права либо создай чат заново.`, [[{ text: "Проверить ещё раз", callback_data: `check:${group.login}:${group.chatId}` }], [{ text: "Создать заново", callback_data: `restore:${group.login}:${group.chatId}` }]]);
    }
  }
  async restore(login, chatId, recheck = false) {
    const group = await this.s.get(`group:${login}`);
    if (!group || String(group.chatId) !== chatId || !group.unavailable) return;
    if (recheck) { await this.s.put(`group:${login}`, { ...group, unavailable: false, checkedAt: null }); await this.e.wake(); return; }
    await this.s.put(`restore-request:${login}`, { login, chatId, at: new Date().toISOString() }); await this.e.wake();
  }
  async restorePending(config) {
    for (const [key, request] of await this.s.list({ prefix: "restore-request:" })) {
      const group = await this.s.get(`group:${request.login}`);
      if (group?.unavailable && String(group.chatId) === request.chatId) {
        await this.s.put(`retired-group:${group.chatId}`, group);
        await this.s.put(`restore-job:${group.login}`, { login: group.login, status: "pending", firstBirthday: group.firstBirthday || group.birthday, requestedAt: request.at });
        for (const [eventKey, event] of await this.s.list({ prefix: `event:${group.login}:` })) {
          await this.s.put(eventKey, { ...formatEvent(config.members.find(m => m.login === group.login), event.birthday), createStarted: false, avatarSet: false, restoredFromChatId: group.chatId });
          for (const [deliveryKey, delivery] of await this.s.list({ prefix: `delivery:${event.key}:` })) await this.s.put(deliveryKey, { ...delivery, ...(delivery.status === "member" ? { status: "retry", retryAt: 0 } : {}), presentationUnavailable: false, presentationRetryAt: null });
        }
        for (const [reminderKey, reminder] of await this.s.list({ prefix: `group-reminder:${group.login}:` })) {
          if (!reminder.chatId || String(reminder.chatId) === String(group.chatId)) {
            await this.s.put(`retired-${reminderKey}:${group.chatId}`, reminder);
            await this.s.delete(reminderKey);
          }
        }
        await this.s.delete(`group:${group.login}`);
      }
      await this.s.delete(key);
    }
  }
}

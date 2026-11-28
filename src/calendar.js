import { eventsBetween, addDays, moscowDate, formatShortBirthday, personName } from "./domain.js";
export class BirthdayCalendar {
  constructor(engine) { this.e = engine; this.s = engine.ctx.storage; }
  async plan(config, today) {
    const members = config.members.filter(m => m.staffActive !== false && !(config.skipOwnerBirthday && m.login === config.ownerLogin));
    const upcoming = eventsBetween(members, today, addDays(today, 10));
    const baseline = config.catchupSince ? moscowDate(new Date(config.catchupSince)) : addDays(today, -3);
    const late = config.featuresEnabled ? eventsBetween(members, [addDays(today, -3), baseline].sort().at(-1), addDays(today, -1)) : [];
    const work = new Map([...upcoming, ...late].map(event => [event.key, event]));
    const repairs = [...(await this.s.list({ prefix: "restore-job:" })).values()].filter(j => j.status === "pending");
    for (const job of repairs) {
      const member = members.find(m => m.login === job.login); if (!member) continue;
      const event = eventsBetween([member], today, addDays(today, 366))[0];
      if (event) work.set(event.key, event);
    }
    const lastDate = await this.s.get("calendar-last-date") || (await this.s.get("last-tick"))?.today || today;
    const gap = config.featuresEnabled && lastDate < addDays(today, -3) ? eventsBetween(members, addDays(lastDate, 1), addDays(today, -4)) : [];
    return { today, work: [...work.values()].sort((a,b) => a.birthday.localeCompare(b.birthday) || a.login.localeCompare(b.login)), personalKeys: new Set(upcoming.map(e => e.key)), reminderKeys: new Set([...upcoming, ...late].map(e => e.key)), repairs, gap };
  }
  async complete(plan, config) {
    for (const job of plan.repairs) {
      const group = await this.s.get(`group:${job.login}`);
      if (group?.botsReady && !group.unavailable) {
        // Old invitations must point to the replacement even when their birthday is outside this year's active window.
        for (const [key, event] of await this.s.list({ prefix: `event:${job.login}:` })) await this.s.put(key, { ...event, chatId: group.chatId, accessHash: group.accessHash, inviteUrl: group.inviteUrl, avatarSet: true, botsReady: true });
        await this.s.put(`restore-job:${job.login}`, { ...job, status: "complete", chatId: group.chatId, completedAt: new Date().toISOString() });
      }
    }
    const missed = new Map(plan.gap.map(e => [e.key,e]));
    for (const event of (await this.s.list({ prefix: "event:" })).values()) {
      if (event.calendarTrackedAt && event.birthday < addDays(plan.today,-3)) missed.set(event.key,event);
    }
    const missing = [];
    for (const event of missed.values()) {
      if (await this.s.get(`calendar-missed:${event.key}`) || (await this.s.get(`group-reminder:${event.key}:0:text`))?.status === "sent") continue;
      const member = config.members.find(m => m.login === event.login && m.staffActive !== false); if (!member) continue;
      missing.push({ key: event.key, line: `${personName(member)} — ${formatShortBirthday(event.birthday)} ${event.birthday.slice(0,4)}` });
    }
    // Stable per-event outbox records are persisted before acknowledging the gap.
    // A crash between the two writes reuses the same record instead of losing or duplicating the notice.
    for (const event of missing) {
      const key = `owner-notification:calendar:${event.key}`;
      if (!(await this.s.get(key))) await this.s.put(key, { status: "queued", at: new Date().toISOString(), text: `Не подтверждено напоминание о прошедшем дне рождения:\n${event.line}\n\nДата прошла больше трёх дней назад. Старую массовую рассылку не отправляю; сообщаю тебе, чтобы событие не потерялось.` });
      await this.s.put(`calendar-missed:${event.key}`, true);
    }
    if (missing.length) await this.e.lifecycle.flush();
    await this.s.put("calendar-last-date", plan.today);
  }
}

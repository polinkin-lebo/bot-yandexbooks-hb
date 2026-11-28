import { dueEvents, moscowDate, eventsBetween, addDays } from "./domain.js";
import { moscowHour } from "./annual.js";
const GRACE = 15 * 60000;
export class DeliveryMonitor {
  constructor(engine) { this.e = engine; this.s = engine.ctx.storage; }
  async check(config, now = new Date()) {
    if (!config?.enabled || config.awaitingFirstSubscription || !config.featuresEnabled) return { problems: 0 };
    const today = moscowDate(now), found = new Map(), old = await this.s.get("monitor-state") || { issues: {} };
    const add = (key, label, since = now.getTime()) => found.set(key, { label, firstSeen: old.issues?.[key]?.firstSeen ?? since });
    for (const prefix of ["delivery:", "group-reminder:", "update:", "owner-notification:"]) {
      for (const [key, row] of await this.s.list({ prefix })) {
        if (row.reviewed || key.startsWith("owner-notification:monitor:")) continue;
        if (["failed", "uncertain"].includes(row.status) || ["sending", "processing"].includes(row.status) && now.getTime() - Date.parse(row.at || row.receivedAt || 0) > GRACE) add(key, "Telegram не подтвердил отправку или обработку", Number.isFinite(Date.parse(row.at || row.receivedAt || row.completedAt)) ? Date.parse(row.at || row.receivedAt || row.completedAt) : now.getTime());
      }
    }
    const members = config.members.filter(m => m.staffActive !== false && !(config.skipOwnerBirthday && m.login === config.ownerLogin));
    const subscribers = [...(await this.s.list({ prefix: "subscriber:" })).values()].filter(s => s.active);
    const upcoming = dueEvents(members, today), personalKeys = new Set(upcoming.map(e => e.key));
    const baseline = config.catchupSince ? moscowDate(new Date(config.catchupSince)) : addDays(today,-3);
    const late = eventsBetween(members,[addDays(today,-3),baseline].sort().at(-1),addDays(today,-1));
    for (const event of [...upcoming,...late]) {
      const group = await this.s.get(`group:${event.login}`);
      if (!group?.botsReady || group.unavailable) { add(`group:${event.key}`, "Чат дня рождения не готов"); continue; }
      for (const sub of personalKeys.has(event.key) ? subscribers : []) {
        if (!(await this.e.ops.recipientAllowed(sub, event.login))) continue;
        const round = String(sub.userId) === String(this.e.env.OWNER_TELEGRAM_ID) && sub.ownerNoticeRound ? `:start:${sub.ownerNoticeRound}` : "";
        const key = `delivery:${event.key}:${sub.userId}${round}`, row = await this.s.get(key);
        if (!row || row.status === "retry") add(key, "Не завершено личное приглашение");
      }
      if (moscowHour(now) >= (config.reminderHour ?? 10)) {
        const days = Math.round((Date.parse(event.birthday) - Date.parse(today)) / 86400000), slot = days >= 4 ? 10 : days >= 1 ? 3 : 0;
        for (const part of ["sticker", "text"]) {
          const key = `group-reminder:${event.key}:${slot}:${part}`, row = await this.s.get(key);
          if (!row || row.status === "retry") add(key, "Не завершено напоминание в чате");
        }
      }
    }
    for (const job of (await this.s.list({ prefix: "restore-job:" })).values()) if (job.status === "pending") add(`restore:${job.login}`, "Не завершено восстановление чата");
    const issues = Object.fromEntries(found), mature = [...found].filter(([,v]) => now.getTime() - v.firstSeen >= GRACE);
    const signature = mature.map(([k]) => k).sort().join("|");
    // The alert is queued before saving its signature; a crash cannot silently acknowledge it.
    if (signature && signature !== old.signature) {
      const id = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signature)))].map(x => x.toString(16).padStart(2,"0")).join("");
      const key = `owner-notification:monitor:${id}`;
      if (!(await this.s.get(key))) await this.s.put(key, { status: "queued", at: now.toISOString(), text: `Контроль доставки: ${mature.length} действий не завершены больше 15 минут.\n${[...new Set(mature.map(([,v]) => v.label))].join("\n")}\n\n/status — подробности. Неподтверждённые отправки автоматически не дублирую.` });
      await this.e.lifecycle.flush();
    }
    await this.s.put("monitor-state", { checkedAt: now.toISOString(), issues, signature, problems: mature.length });
    return { problems: mature.length };
  }
}

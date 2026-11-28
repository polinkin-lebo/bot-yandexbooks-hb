import { safeError } from "./telegram.js";

export class UserLifecycle {
  constructor(engine) { this.e = engine; this.s = engine.ctx.storage; }
  async record(user, userId, enabled, source) {
    const key = `user-lifecycle:${userId}`, old = await this.s.get(key);
    if (old?.enabled === enabled) return;
    const revision = (old?.revision || 0) + 1, at = new Date().toISOString();
    const name = [user?.first_name, user?.last_name].filter(Boolean).join(" ") || "Без имени";
    const username = user?.username ? ` @${user.username}` : "";
    const heading = enabled ? "🟢 Бот подключён" : source === "blocked" ? "🔴 Бот заблокирован" : "🔴 Бот остановлен";
    const text = `${heading}\n${name}${username}\nID: ${userId}`;
    await this.s.put({
      [key]: { userId, enabled, revision, source, at, name, username: user?.username || null },
      [`owner-notification:${userId}:${revision}`]: { userId, revision, source, at, text, status: "queued" },
    });
  }
  async flush() {
    const rows = [...(await this.s.list({ prefix: "owner-notification:" })).entries()]
      .filter(([, row]) => row.status === "queued" || row.status === "retry" && row.retryAt <= Date.now())
      .sort((a, b) => a[1].at.localeCompare(b[1].at)).slice(0, 10);
    for (const [key, row] of rows) {
      await this.s.put(key, { ...row, status: "sending" });
      try {
        const sent = await this.e.bot.send(this.e.env.OWNER_TELEGRAM_ID, row.text);
        await this.s.put(key, { ...row, status: "sent", messageId: sent.message_id });
      } catch (error) {
        const retry = error.code === 429, retryAt = Date.now() + (error.retryAfter || 60) * 1000;
        await this.s.put(key, { ...row, status: retry ? "retry" : error.code < 500 ? "failed" : "uncertain", retryAt, error: safeError(error, this.e.env) });
        if (retry) await this.e.wake(retryAt - Date.now());
        break;
      }
    }
  }
}

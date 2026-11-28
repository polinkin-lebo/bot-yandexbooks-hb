import { DurableObject } from "cloudflare:workers";
import { BirthdayEngine } from "./engine.js";
import { BUILD, json, same } from "./common.js";
import { probeStaffNetwork } from "./staff.js";

const coordinator = env => env.BIRTHDAYS.get(env.BIRTHDAYS.idFromName("production-v1"));

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") {
      const result = await coordinator(env).fetch(new Request("https://internal/admin/heartbeat", { headers: { Authorization: `Bearer ${env.TEST_ADMIN_TOKEN}` } }));
      const state = await result.json(); return json({ ...state, service: "yandexbooks-hb", build: BUILD }, result.status);
    }
    if (path === "/telegram" && request.method === "POST") {
      if (!same(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.WEBHOOK_SECRET)) return json({ error: "Unauthorized" }, 401);
      return coordinator(env).fetch(request);
    }
    if (!same(request.headers.get("Authorization"), `Bearer ${env.TEST_ADMIN_TOKEN || ""}`) || !env.TEST_ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);
    if (path === "/admin/staff-network" && request.method === "GET") return json(await probeStaffNetwork(env));
    if (!path.startsWith("/admin/")) return json({ error: "Not found" }, 404);
    return coordinator(env).fetch(request);
  },
  async scheduled(_event, env, ctx) {
    // A separate cron-path watchdog sees a stuck Durable Object/alarm.
    if (new Date(_event.scheduledTime).getUTCMinutes() % 5 === 0) ctx.waitUntil((async () => {
      const response = await coordinator(env).fetch(new Request("https://internal/admin/heartbeat", { headers: { Authorization: `Bearer ${env.TEST_ADMIN_TOKEN}` } }));
      const state = await response.json();
      if (state.enabled && !state.ok) await coordinator(env).fetch(new Request("https://internal/admin/watchdog", { method: "POST", headers: { Authorization: `Bearer ${env.TEST_ADMIN_TOKEN}` } }));
    })());
    ctx.waitUntil(coordinator(env).fetch(new Request("https://internal/tick", { method: "POST", headers: { Authorization: `Bearer ${env.TEST_ADMIN_TOKEN}` } })).then(r => {
      if (!r.ok) throw new Error("SCHEDULER_WAKE_FAILED");
    }));
  },
};

export class BirthdayCoordinator extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.engine = new BirthdayEngine(ctx, env); }
  fetch(request) { return this.engine.fetch(request); }
  alarm() { return this.engine.alarm(); }
}

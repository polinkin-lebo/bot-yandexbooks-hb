import { DurableObject } from "cloudflare:workers";
import { BirthdayEngine } from "./engine.js";
import { BUILD, json, same } from "./common.js";

const coordinator = env => env.BIRTHDAYS.get(env.BIRTHDAYS.idFromName("production-v1"));

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") return json({ ok: true, service: "yandexbooks-hb", build: BUILD });
    if (path === "/telegram" && request.method === "POST") {
      if (!same(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.WEBHOOK_SECRET)) return json({ error: "Unauthorized" }, 401);
      return coordinator(env).fetch(request);
    }
    if (!same(request.headers.get("Authorization"), `Bearer ${env.TEST_ADMIN_TOKEN || ""}`) || !env.TEST_ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);
    if (!path.startsWith("/admin/")) return json({ error: "Not found" }, 404);
    return coordinator(env).fetch(request);
  },
  async scheduled(_event, env, ctx) {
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

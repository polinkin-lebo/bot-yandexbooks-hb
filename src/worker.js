import { DurableObject } from "cloudflare:workers";
import { timingSafeEqual } from "node:crypto";
import { createOnce, verifyCreated } from "./test-group.js";
import { withTelegram, safeError } from "./telegram.js";

const json = (body, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-HB-Build": "poc-3" } });
export function authorized(request, expected) {
  if (!expected || expected.length < 32) return false;
  const token = request.headers.get("Authorization") || "";
  const a = Buffer.from(token), b = Buffer.from(`Bearer ${expected}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") return json({ service: "yandexbooks-hb-cloudflare-test", ok: true, build: "poc-3" });
    if (!authorized(request, env.TEST_ADMIN_TOKEN)) return json({ error: "Unauthorized" }, 401);
    if (!((request.method === "GET" && path === "/status") || (request.method === "POST" && ["/probe", "/test-group", "/verify"].includes(path)))) return json({ error: "Not found" }, 404);
    // v1 was checked after the failed connection: status=not-started, no claim
    // or Telegram create was made. v2 starts the verified client build fresh.
    const name = path === "/probe" ? "connectivity-probe-v3" : "single-authorized-test-v2";
    return env.GROUP_TEST.get(env.GROUP_TEST.idFromName(name)).fetch(request);
  },
};

export class BirthdayGroupTest extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.inFlight = null; }
  async fetch(request) {
    if (!authorized(request, this.env.TEST_ADMIN_TOKEN)) return json({ error: "Unauthorized" }, 401);
    const path = new URL(request.url).pathname;
    if (path === "/status") return json(await this.ctx.storage.get("group-test") || { status: "not-started" });
    if (this.inFlight) return json({ error: "TEST_IN_PROGRESS" }, 409);
    this.inFlight = this.run(path);
    try { return await this.inFlight; } finally { this.inFlight = null; }
  }
  async run(path) {
    try {
      const result = await withTelegram(this.env, async telegram => {
        if (path === "/probe") return { status: "connected", ownerId: (await telegram.owner()).id, runtime: "Cloudflare Durable Object" };
        if (path === "/test-group") return createOnce(this.ctx.storage, telegram);
        const existing = await this.ctx.storage.get("group-test");
        if (!existing?.chatId) return { error: "NO_RECORDED_GROUP" };
        await telegram.owner();
        return verifyCreated(this.ctx.storage, telegram, existing);
      });
      return json(result);
    } catch (error) { return json(safeError(error, this.env), 502); }
  }
}

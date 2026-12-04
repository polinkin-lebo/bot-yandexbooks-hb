import { BotAPI, BotError } from "./bot-api.js";
import { dueEvents, formatEvent, telegramUsername, moscowDate, SUBSCRIBED_TEXT, reminderKeyboard } from "./domain.js";
import { withTelegram, safeError } from "./telegram.js";
import { BUILD, json, same } from "./common.js";
import { AnnualChats } from "./annual.js";
import { UserLifecycle } from "./lifecycle.js";
import { Operations, UPCOMING_BUTTONS } from "./operations.js";
import { DeliveryMonitor } from "./monitor.js";
import { BirthdayCalendar } from "./calendar.js";
import { mondaySlot } from "./staff.js";

export class BirthdayEngine {
  constructor(ctx, env, connect = withTelegram) { this.ctx = ctx; this.env = env; this.connect = connect; this.running = false; this.bot = new BotAPI(env.BOT_TOKEN); this.annual = new AnnualChats(this); this.lifecycle = new UserLifecycle(this); this.ops = new Operations(this); this.calendar = new BirthdayCalendar(this); this.monitor = new DeliveryMonitor(this); }
  async wake(delay = 1000) {
    const at = Date.now() + delay, existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing <= Date.now() || existing > at) await this.ctx.storage.setAlarm(at);
  }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const s = this.ctx.storage;
    try {
      if (path === "/telegram") {
        if (!same(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), this.env.WEBHOOK_SECRET)) return json({ error: "Unauthorized" }, 401);
        const update = await request.json();
        if (!Number.isSafeInteger(update.update_id)) return json({ error: "INVALID_UPDATE" }, 400);
        const config = await s.get("config");
        if (!config) return json({ error: "NOT_IMPORTED" }, 503);
        // Telegram can randomize the next update ID after a week of inactivity.
        // Deduplicate exact IDs; a historic polling offset is not a watermark
        // for webhook updates.
        if (!await s.get(`update:${update.update_id}`)) {
          // Store before acknowledging to Telegram. Processing survives a restart.
          await s.put(`update:${update.update_id}`, { status: "queued", update, receivedAt: new Date().toISOString() });
          await this.wake();
        }
        // Handle commands in the webhook request, so button answers do not
        // depend on alarm retries after a previous interrupted group job.
        if (config.enabled) {
          await this.processUpdates();
          if ((await s.get(`update:${update.update_id}`))?.status === "queued") await this.processUpdates();
        }
        return json({ ok: true });
      }
      if (!same(request.headers.get("Authorization"), `Bearer ${this.env.TEST_ADMIN_TOKEN || ""}`) || !this.env.TEST_ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);
      if (path === "/admin/status" && request.method === "GET") return json(await this.status());
      if (path === "/admin/features" && request.method === "POST") {
        const config = await s.get("config"), body = await request.json();
        if (!config || !/^[a-zA-Z0-9_-]+$/.test(body.staffBranch || "") || !config.members.some(m => m.login === body.ownerLogin) || !config.members.some(m => m.login === body.coordinatorLogin)) return json({ error: "INVALID_PEOPLE" }, 400);
        const coordinator = config.members.find(m => m.login === body.coordinatorLogin);
        const resolved = await this.connect(this.env, async telegram => { await telegram.owner(); return telegram.resolveUsername(coordinator.telegramUsername); });
        await s.put("config", { ...config, featuresEnabled: true, skipOwnerBirthday: true, staffSyncEnabled: true, staffBranch: body.staffBranch, ownerLogin: body.ownerLogin, coordinatorLogin: body.coordinatorLogin, catchupSince: config.catchupSince || new Date().toISOString(), members: config.members.map(m => ({ ...m, ...(m.login === body.ownerLogin ? { telegramUserId: String(this.env.OWNER_TELEGRAM_ID) } : m.login === body.coordinatorLogin ? { telegramUserId: resolved.id } : {}), staffActive: m.staffActive !== false })) });
        if (body.staffBaseline) await this.ops.applyRoster(body.staffBaseline, mondaySlot(), true);
        await this.wake(); return json({ enabled: true, coordinatorResolved: true, staffAccessConfigured: Boolean(this.env.STAFF_MCP_TOKEN) });
      }
      if (path === "/admin/refresh-invite" && request.method === "POST") {
        const { login, chatId } = await request.json();
        const group = await s.get(`group:${login}`);
        if (!group || String(group.chatId) !== String(chatId) || !group.botsReady || group.unavailable) return json({ error: "GROUP_MISMATCH" }, 409);
        const link = await this.bot.call("createChatInviteLink", { chat_id: Number(`-100${group.chatId}`), creates_join_request: true, name: `др ${group.login}`.slice(0,32) });
        if (!link.invite_link || link.is_revoked) throw Error("INVALID_NEW_INVITE");
        await this.annual.recordGroup({ ...group, inviteUrl: link.invite_link, joinRequestUrl: link.invite_link, checkedAt: null });
        await this.syncPresentation(await s.get("config"), { skipAccount: true });
        await this.wake();
        return json({ inviteUrl: link.invite_link });
      }
      if (path === "/admin/staff-snapshot" && request.method === "POST") {
        const config = await s.get("config"), body = await request.json();
        const age = Date.now() - Date.parse(body.fetchedAt);
        if (!config || body.branch !== config.staffBranch || !Array.isArray(body.people) || !Number.isInteger(body.total) || body.total !== body.people.length || !Number.isFinite(age) || age < -300000 || age > 3600000) return json({ error: "INVALID_STAFF_SNAPSHOT" }, 400);
        const result = await this.ops.applyRoster(body.people, mondaySlot());
        await s.put("staff-sync", { ...await s.get("staff-sync"), source: "manual", fetchedAt: body.fetchedAt });
        await this.wake();
        return json({ ...result, checkedAt: (await s.get("staff-sync")).lastSuccessAt });
      }
      if (path === "/admin/staff-sync" && request.method === "POST") {
        await s.put("staff-sync", { ...await s.get("staff-sync"), slot: null, retryAt: 0 }); await this.ops.weekly(await s.get("config")); return json(await s.get("staff-sync"));
      }
      if (path === "/admin/menu-preview" && request.method === "POST") {
        await this.bot.send(this.env.OWNER_TELEGRAM_ID, "Ближайшие дни рождения", UPCOMING_BUTTONS);
        await this.ops.menu(this.env.OWNER_TELEGRAM_ID, "upcoming");
        return json({ sentToOwner: true });
      }
      if (path === "/admin/watchdog" && request.method === "POST") {
        await this.alert("Бот не завершал проверку больше 10 минут. Проверяю восстановление; /status покажет последнее состояние.", "watchdog");
        await this.wake(); return json({ warned: true });
      }
      if (path === "/admin/heartbeat" && request.method === "GET") {
        const config = await s.get("config"), tick = await s.get("last-tick");
        const waitingForStart = Boolean(config?.awaitingFirstSubscription);
        const monitoring = await this.monitor.check(config);
        const ok = Boolean(config?.enabled && !monitoring.problems && (waitingForStart || tick?.at && Date.now() - Date.parse(tick.at) < 10 * 60000));
        return json({ ok, enabled: Boolean(config?.enabled), waitingForStart, deliveryProblems: monitoring.problems, lastTickAt: tick?.at || null }, ok ? 200 : 503);
      }

      if (path === "/admin/staff-reminder" && request.method === "POST") {
        const config = await s.get("config");
        if (!config) return json({ error: "NOT_CONFIGURED" }, 409);
        await s.put("config", { ...config, staffSyncEnabled: true, staffSyncMode: "manual-reminder", staffReminderSince: config.staffSyncMode === "manual-reminder" ? config.staffReminderSince : moscowDate() });
        const old = await s.get("staff-sync") || {};
        await s.put("staff-sync", { ...old, status: "manual-reminder", error: null, retryAt: null });
        await this.wake();
        return json({ mode: "manual-reminder", weekday: "Monday", hour: "09:00", timeZone: "Europe/Moscow" });
      }
      if (path === "/admin/owner-notice-replay" && request.method === "POST") {
        const { replayId } = await request.json();
        if (!/^[a-z0-9-]{1,64}$/.test(replayId || "")) return json({ error: "INVALID_REPLAY" }, 400);
        if (!(await s.get(`subscriber:${this.env.OWNER_TELEGRAM_ID}`))?.active) return json({ error: "OWNER_NOT_SUBSCRIBED" }, 409);
        return json(await this.restartOwnerNotices(replayId));
      }
      if (path === "/admin/recreate-deleted-groups" && request.method === "POST") {
        const { resetId, groups } = await request.json();
        if (!/^[a-z0-9-]{1,64}$/.test(resetId || "") || !Array.isArray(groups) || !groups.length || groups.some(g => !/^[a-z0-9-]+$/.test(g.login || "") || !/^\d+$/.test(g.chatId || "")) || new Set(groups.map(g => g.login)).size !== groups.length) return json({ error: "INVALID_RESTORE" }, 400);
        const auditKey = `chat-restore:${resetId}`, audit = await s.get(auditKey);
        if (audit?.status === "complete") return json({ ...audit, alreadyRestored: true });
        const config = await s.get("config");
        if (!config || config.enabled || this.running) return json({ error: "PAUSE_BEFORE_RESTORE" }, 409);
        for (const row of groups) {
          const current = await s.get(`group:${row.login}`);
          if (!config.members.some(m => m.login === row.login) || current?.chatId !== row.chatId) return json({ error: "RESTORE_CHAT_MISMATCH" }, 400);
        }
        this.running = true;
        try {
          for (const row of groups) {
            await s.put(`retired-group:${row.chatId}`, await s.get(`group:${row.login}`));
            for (const [key, event] of await s.list({ prefix: "event:" })) {
              if (event.login !== row.login || event.chatId !== row.chatId) continue;
              const member = config.members.find(m => m.login === row.login);
              await s.put(key, { ...formatEvent(member, event.birthday), createStarted: false, avatarSet: false, restoredFromChatId: row.chatId });
              for (const [deliveryKey, delivery] of await s.list({ prefix: `delivery:${event.key}:` })) await s.put(deliveryKey, { ...delivery, skipped: false, presentationUnavailable: false, presentationRetryAt: null });
            }
            await s.delete(`group:${row.login}`);
          }
          const receipt = { status: "complete", groups, at: new Date().toISOString() };
          await s.put(auditKey, receipt);
          return json(receipt);
        } finally { this.running = false; }
      }
      if (path === "/admin/reset-owner-test" && request.method === "POST") {
        const { resetId } = await request.json(), owner = String(this.env.OWNER_TELEGRAM_ID);
        if (!/^[a-z0-9-]{1,64}$/.test(resetId || "")) return json({ error: "INVALID_RESET" }, 400);
        const auditKey = `owner-test-reset:${resetId}`, audit = await s.get(auditKey);
        if (audit?.status === "complete") return json({ ...audit, alreadyReset: true });
        const config = await s.get("config");
        if (!config || config.enabled || this.running) return json({ error: "PAUSE_BEFORE_RESET" }, 409);
        this.running = true;
        try {
          const keys = new Set([`subscriber:${owner}`, `user-lifecycle:${owner}`]);
          for (const key of (await s.list({ prefix: "owner-notice-round:" })).keys()) keys.add(key);
          for (const prefix of ["delivery:", "owner-notification:", "join-request:"]) {
            for (const [key, row] of await s.list({ prefix })) if (String(row.userId) === owner) keys.add(key);
          }
          const rows = [...keys];
          for (let i = 0; i < rows.length; i += 100) await s.delete(rows.slice(i, i + 100));
          const receipt = { status: "complete", userId: owner, cleared: rows.length, groupsPreserved: (await s.list({ prefix: "group:" })).size, at: new Date().toISOString() };
          await s.put(auditKey, receipt);
          return json(receipt);
        } finally { this.running = false; }
      }
      if (path === "/admin/reset-scenario" && request.method === "POST") {
        const { resetId, deletedChatIds } = await request.json();
        if (!/^[a-z0-9-]{1,64}$/.test(resetId || "") || !Array.isArray(deletedChatIds) || !deletedChatIds.length || deletedChatIds.some(id => !/^\d+$/.test(id)) || new Set(deletedChatIds).size !== deletedChatIds.length) return json({ error: "INVALID_RESET" }, 400);
        const auditKey = `scenario-reset:${resetId}`, audit = await s.get(auditKey);
        if (audit?.status === "complete") return json({ ...audit, alreadyReset: true });
        const config = await s.get("config");
        if (!config || config.enabled || this.running) return json({ error: "PAUSE_BEFORE_RESET" }, 409);
        const groups = [...(await s.list({ prefix: "group:" })).values(), ...(await s.list({ prefix: "event:" })).values()];
        const expected = (audit?.deletedChatIds || [...new Set(groups.filter(g => g.chatId).map(g => String(g.chatId)))]).sort();
        if (JSON.stringify([...deletedChatIds].sort()) !== JSON.stringify(expected)) return json({ error: "RESET_CHAT_SET_MISMATCH" }, 400);
        this.running = true;
        try {
          await s.put(auditKey, { status: "clearing", deletedChatIds: expected });
          const cleared = {};
          for (const prefix of ["event:", "group:", "delivery:", "subscriber:", "group-reminder:", "join-request:", "update:", "preview:", "alert:", "user-lifecycle:", "owner-notification:", "owner-notice-round:", "restore-request:", "restore-job:", "calendar-missed:", "retired-group-reminder:", "review-case:"]) {
            const keys = [...(await s.list({ prefix })).keys()];
            cleared[prefix] = keys.length;
            for (let i = 0; i < keys.length; i += 100) await s.delete(keys.slice(i, i + 100));
          }
          await s.delete(["work-stage", "last-error", "annual-error", "last-tick", "avatar-sync-error", "presentation-error", "calendar-last-date", "monitor-state"]);
          await s.put("config", { ...config, enabled: false, awaitingFirstSubscription: true, scenarioResetAt: new Date().toISOString() });
          await s.deleteAlarm();
          const receipt = { status: "complete", deletedChatIds: expected, cleared, at: new Date().toISOString() };
          await s.put(auditKey, receipt);
          return json(receipt);
        } finally { this.running = false; }
      }
      if (path === "/admin/preview-invitation" && request.method === "POST") {
        const { login, previewId } = await request.json(), config = await s.get("config");
        if (!/^[a-z0-9-]{1,64}$/.test(previewId || "") || !config?.members.some(m => m.login === login)) return json({ error: "INVALID_PREVIEW" }, 400);
        const event = [...(await s.list({ prefix: `event:${login}:` })).values()].sort((a, b) => b.key.localeCompare(a.key))[0];
        if (!event?.inviteUrl) return json({ error: "NO_EXISTING_INVITATION" }, 400);
        const key = `preview:${previewId}`, old = await s.get(key);
        if (old) return json({ status: old.status, portraitMessageId: old.portraitMessageId, messageId: old.messageId });
        await s.put(key, { status: "sending" });
        const sent = await this.sendInvitation(this.env.OWNER_TELEGRAM_ID, event, reminderKeyboard(event), key);
        const result = { ...await s.get(key), status: "sent", messageId: sent.message_id };
        await s.put(key, result);
        return json(result);
      }
      if (path === "/admin/annual" && request.method === "POST") {
        if (this.running) return json({ error: "TICK_IN_PROGRESS_TRY_LATER" }, 409);
        const config = await s.get("config"), data = await request.json();
        if (!config || !Array.isArray(data.genders) || !data.stickers || ["10", "3", "0"].some(k => typeof data.stickers[k] !== "string" || !/^[A-Za-z0-9_-]{20,512}$/.test(data.stickers[k]))) return json({ error: "INVALID_ANNUAL_CONFIG" }, 400);
        const genders = new Map(data.genders.map(m => [m.login, m.gender]));
        if (config.members.some(m => !["male", "female"].includes(genders.get(m.login)))) return json({ error: "MISSING_GENDER" }, 400);
        for (const id of Object.values(data.stickers)) await this.bot.call("getFile", { file_id: id });
        await this.annual.seedGroups();
        await s.put("config", { ...config, annualEnabled: true, reminderHour: 10, groupStickers: data.stickers, members: config.members.map(m => ({ ...m, gender: genders.get(m.login) })) });
        await this.wake();
        return json({ annualEnabled: true, reminderHour: 10 });
      }
      if (path === "/admin/subscription-sticker" && request.method === "POST") {
        const config = await s.get("config"), { fileId } = await request.json();
        if (!config || typeof fileId !== "string" || !/^[A-Za-z0-9_-]{20,512}$/.test(fileId)) return json({ error: "INVALID_STICKER" }, 400);
        await this.bot.call("getFile", { file_id: fileId });
        await s.put("config", { ...config, subscriptionSticker: fileId });
        return json({ subscriptionBalloon: true });
      }
      if (path === "/admin/avatar-rollout" && request.method === "POST") {
        if (this.running) return json({ error: "TICK_IN_PROGRESS_TRY_LATER" }, 409);
        const config = await s.get("config"), data = await request.json();
        const logins = data.logins;
        if (!config || !Array.isArray(logins) || !logins.length || new Set(logins).size !== logins.length || logins.some(login => !config.members.some(m => m.login === login))) return json({ error: "INVALID_ROSTER" }, 400);
        for (const login of logins) if (!(await s.get(`avatar-meta:${login}`))?.revision) return json({ error: "MISSING_VERSIONED_AVATAR", login }, 400);
        await s.put("config", { ...config, members: config.members.filter(m => logins.includes(m.login)), avatarSyncEnabled: true, avatarsUpdatedAt: new Date().toISOString() });
        await this.wake();
        return json({ members: logins.length, avatarSyncEnabled: true });
      }
      if (path === "/admin/handles" && request.method === "POST") {
        if (this.running) return json({ error: "TICK_IN_PROGRESS_TRY_LATER" }, 409);
        const config = await s.get("config"), data = await request.json();
        if (!config || !Array.isArray(data.handles)) return json({ error: "INVALID_HANDLES" }, 400);
        const allowed = new Set(config.members.map(m => m.login));
        if (new Set(data.handles.map(m => m.login)).size !== data.handles.length || data.handles.some(m => !allowed.has(m.login) || (m.telegramUsername && !telegramUsername(m.telegramUsername)))) return json({ error: "INVALID_HANDLES" }, 400);
        const byLogin = new Map(data.handles.map(m => [m.login, telegramUsername(m.telegramUsername)]));
        for (const row of data.deliveryKeyboards || []) {
          const key = `delivery:${row.eventKey}:${row.userId}`, old = await s.get(key);
          if (old?.status === "sent") await s.put(key, { ...old, keyboard: row.keyboard, skipped: !row.keyboard?.length });
        }
        await s.put("config", { ...config, presentationEnabled: true, handlesUpdatedAt: new Date().toISOString(), members: config.members.map(m => byLogin.has(m.login) ? { ...m, telegramUsername: byLogin.get(m.login) } : m) });
        await this.wake();
        return json({ updated: data.handles.length });
      }
      if (path === "/admin/restart" && request.method === "POST") {
        await s.put("last-restart", new Date().toISOString());
        await s.setAlarm(Date.now() + 1000);
        this.ctx.abort("Restart after durable checkpoint; storage retained");
      }
      if (path === "/admin/backup" && request.method === "GET") {
        const data = {};
        for (const prefix of ["event:", "delivery:", "subscriber:", "update:", "avatar-meta:", "group:", "group-reminder:", "join-request:", "portrait-meta:", "user-lifecycle:", "owner-notification:", "owner-notice-round:", "restore-request:", "restore-job:", "calendar-missed:", "retired-group-reminder:", "review-case:"]) data[prefix] = Object.fromEntries(await s.list({ prefix }));
        return json({ at: new Date().toISOString(), bookmark: await s.getCurrentBookmark(), config: await s.get("config"), operations: { staffSync: await s.get("staff-sync"), deliveryMonitor: await s.get("monitor-state"), calendarLastDate: await s.get("calendar-last-date") }, data });
      }
      if (path === "/admin/pause" && request.method === "POST") {
        if (this.running) return json({ error: "TICK_IN_PROGRESS_TRY_LATER" }, 409);
        this.running = true;
        try {
          const config = await s.get("config");
          if (!config) return json({ error: "NOT_IMPORTED" }, 400);
          await s.put("config", { ...config, enabled: false });
          await s.deleteAlarm();
          return json({ enabled: false });
        } finally { this.running = false; }
      }
      if (path === "/admin/import" && request.method === "POST") {
        if (await s.get("config")) return json({ error: "ALREADY_IMPORTED" }, 409);
        const data = await request.json();
        if (!Array.isArray(data.members) || !data.members.length || !Array.isArray(data.events) || !Array.isArray(data.subscribers)) return json({ error: "INVALID_IMPORT" }, 400);
        if (new Set(data.members.map(m => m.login)).size !== data.members.length) return json({ error: "DUPLICATE_MEMBER" }, 400);
        const config = { members: data.members, offset: data.offset || 0, enabled: false, importedAt: new Date().toISOString() };
        const values = { config };
        for (const row of data.events) values[`event:${row.key}`] = row;
        for (const row of data.subscribers) values[`subscriber:${row.userId}`] = row;
        for (const row of data.deliveries || []) values[`delivery:${row.eventKey}:${row.userId}`] = row;
        for (const id of data.processedUpdates || []) values[`update:${id}`] = { status: "done", imported: true };
        await s.put(values);
        return json({ imported: true, members: data.members.length, events: data.events.length, subscribers: data.subscribers.length });
      }
      if (path.startsWith("/admin/avatar-part/") && request.method === "POST") {
        const [login, revision, index] = path.slice("/admin/avatar-part/".length).split("/");
        const config = await s.get("config");
        const bytes = request.headers.get("Content-Type")?.startsWith("application/json")
          ? Uint8Array.from(atob((await request.json()).data), c => c.charCodeAt(0)).buffer
          : await request.arrayBuffer();
        if (!config?.members.some(m => m.login === login) || !/^[a-f0-9]{64}$/.test(revision || "") || !/^\d{1,2}$/.test(index || "") || !bytes.byteLength || bytes.byteLength > 65536) return json({ error: "INVALID_AVATAR_PART" }, 400);
        await s.put(`avatar-upload:${login}:${revision}:${index}`, bytes);
        return json({ saved: true });
      }
      if (path.startsWith("/admin/avatar/") && request.method === "POST") {
        const login = path.slice("/admin/avatar/".length), config = await s.get("config");
        if (!config || !config.members.some(m => m.login === login)) return json({ error: "UNKNOWN_MEMBER" }, 400);
        let bytes, upload;
        if (request.headers.get("Content-Type")?.startsWith("application/json")) {
          upload = await request.json();
          if (upload.sourceAsset) {
            if (upload.sourceAsset !== `chat-avatars/${login}.png` || !this.env.PORTRAITS) return json({ error: "INVALID_ASSET_SOURCE" }, 400);
            const asset = await this.env.PORTRAITS.fetch(`https://portraits.internal/${upload.sourceAsset}`);
            if (!asset.ok || !asset.headers.get("Content-Type")?.includes("image/png")) return json({ error: "ASSET_DOWNLOAD_FAILED", status: asset.status }, 502);
            bytes = await asset.arrayBuffer();
            upload = null;
          } else if (upload.sourceUrl) {
            const url = new URL(upload.sourceUrl);
            if (url.protocol !== "https:" || url.hostname !== "www.figma.com" || !/^\/api\/mcp\/asset\/[a-f0-9-]+\.png$/.test(url.pathname)) return json({ error: "INVALID_ASSET_SOURCE" }, 400);
            const asset = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20000) });
            if (!asset.ok || !asset.headers.get("Content-Type")?.includes("image/png")) return json({ error: "ASSET_DOWNLOAD_FAILED", status: asset.status }, 502);
            bytes = await asset.arrayBuffer();
            upload = null;
          } else {
          if (!/^[a-f0-9]{64}$/.test(upload.revision || "") || !Number.isInteger(upload.parts) || upload.parts < 1 || upload.parts > 64) return json({ error: "INVALID_AVATAR_UPLOAD" }, 400);
          const chunks = [];
          for (let i = 0; i < upload.parts; i++) {
            const chunk = await s.get(`avatar-upload:${login}:${upload.revision}:${i}`);
            if (!chunk) return json({ error: "MISSING_AVATAR_PART", part: i }, 400);
            chunks.push(new Uint8Array(chunk));
          }
          const merged = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
          let offset = 0;
          for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length; }
          bytes = merged.buffer;
          }
        } else bytes = await request.arrayBuffer();
        if (bytes.byteLength > 3 * 1024 * 1024 || new Uint8Array(bytes)[0] !== 137) return json({ error: "INVALID_AVATAR" }, 400);
        const revision = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
        if (upload && revision !== upload.revision) return json({ error: "AVATAR_CHECKSUM_MISMATCH" }, 400);
        await s.put(`avatar:${login}`, bytes);
        await s.put(`avatar-meta:${login}`, { bytes: bytes.byteLength, revision });
        if (upload) for (let i = 0; i < upload.parts; i++) await s.delete(`avatar-upload:${login}:${revision}:${i}`);
        return json({ saved: true, login });
      }
      if (path === "/admin/activate" && request.method === "POST") {
        const config = await s.get("config");
        if (!config || !this.env.BOT_TOKEN || !this.env.WEBHOOK_SECRET) return json({ error: "MISSING_CONFIGURATION" }, 400);
        for (const m of config.members.filter(m => m.birthday)) if (!await s.get(`avatar-meta:${m.login}`)) return json({ error: "MISSING_AVATAR", login: m.login }, 400);
        const me = await this.bot.call("getMe");
        if (me.username !== "yandexbooks_hb_bot") return json({ error: "WRONG_BOT" }, 400);
        const hook = await this.bot.call("getWebhookInfo");
        if (hook.url !== `${this.env.PUBLIC_URL}/telegram`) return json({ error: "WEBHOOK_NOT_CONFIGURED" }, 400);
        await s.put("config", { ...config, enabled: true, activatedAt: new Date().toISOString() });
        await this.wake();
        return json({ enabled: true, bot: me.username });
      }
      if (["/tick", "/wake", "/admin/wake"].includes(path) && request.method === "POST") { await this.alarm(); return json({ checked: true }); }
      return json({ error: "Not found" }, 404);
    } catch (e) { return json(safeError(e, this.env), 500); }
  }
  async status() {
    const s = this.ctx.storage, config = await s.get("config");
    const [events, deliveries, subscribers, updates, assets] = await Promise.all(["event:", "delivery:", "subscriber:", "update:", "avatar-meta:"].map(prefix => s.list({ prefix })));
    const counts = {};
    for (const d of deliveries.values()) counts[d.status] = (counts[d.status] || 0) + 1;
    const members = new Map((config?.members || []).map(m => [m.login, m]));
    const pendingTitles = [...events.values()].filter(e => e.chatId && members.has(e.login) && e.title !== formatEvent(members.get(e.login), e.birthday).title).length;
    const pendingMessages = [...deliveries.values()].filter(d => {
      const event = events.get(`event:${d.eventKey}`);
      return d.status === "sent" && d.messageId && !d.presentationUnavailable && event && (event.text !== d.presentationText || JSON.stringify(d.keyboard) !== JSON.stringify(reminderKeyboard(event)) || d.skipped);
    }).length;
    const pendingAvatars = [...events.values()].filter(e => e.chatId && members.has(e.login) && assets.get(`avatar-meta:${e.login}`)?.revision && e.avatarRevision !== assets.get(`avatar-meta:${e.login}`).revision).length;
    const permanent = [...(await s.list({ prefix: "group:" })).values()].filter(g => members.has(g.login));
    return { build: BUILD, presentation: { enabled: Boolean(config?.presentationEnabled), handles: (config?.members || []).filter(m => m.telegramUsername).length, pendingTitles, pendingMessages }, running: this.running, workStage: await s.get("work-stage"), lastRestart: await s.get("last-restart"), enabled: Boolean(config?.enabled), importedAt: config?.importedAt, activatedAt: config?.activatedAt,
      members: config?.members.length || 0, subscriptionBalloon: Boolean(config?.subscriptionSticker), avatars: [...assets.keys()].filter(key => members.has(key.slice("avatar-meta:".length))).length, avatarSync: { enabled: Boolean(config?.avatarSyncEnabled), pending: pendingAvatars, error: await s.get("avatar-sync-error") }, activeSubscribers: [...subscribers.values()].filter(x => x.active).length,
      deliveryMonitor: await s.get("monitor-state"),
      annual: { enabled: Boolean(config?.annualEnabled), reminderHour: config?.reminderHour, groups: permanent.length, ready: permanent.filter(g => g.botsReady).length, error: await s.get("annual-error"), reminderParts: [...(await s.list({ prefix: "group-reminder:" })).values()].map(r => r.status) },
      events: [...events.values()].map(({ accessHash, inviteUrl, text, ...rest }) => rest), deliveries: counts,
      queuedUpdates: [...updates.values()].filter(x => x.status === "queued").length,
      failedUpdates: [...updates.values()].filter(x => ["failed", "processing"].includes(x.status)).length,
      lastTick: await s.get("last-tick"), lastError: await s.get("last-error"), floodUntil: await s.get("flood-until"),
      alarm: await s.getAlarm() };
  }
  async alarm() {
    if (this.running) { await this.wake(5000); return; }
    this.running = true;
    try {
      const config = await this.ctx.storage.get("config");
      if (!config?.enabled) return;
      await this.processUpdates();
      const current = await this.ctx.storage.get("config");
      if (current.awaitingFirstSubscription && ![...(await this.ctx.storage.list({ prefix: "subscriber:" })).values()].some(s => s.active)) return;
      await this.ops.weekly(await this.ctx.storage.get("config"));
      await this.ops.restorePending(await this.ctx.storage.get("config"));
      await this.tick(await this.ctx.storage.get("config"));
    } catch (e) {
      await this.ctx.storage.put("last-error", { at: new Date().toISOString(), ...safeError(e, this.env) });
      await this.alert("Проверка дней рождения временно не завершилась. Бот повторит проверку автоматически.", "scheduler");
    } finally {
      try { await this.monitor.check(await this.ctx.storage.get("config")); } catch (error) { await this.ctx.storage.put("monitor-error", { at: new Date().toISOString(), ...safeError(error, this.env) }); }
      this.running = false;
      // Self-healing heartbeat, independent of the HTTP client and local Mac.
      if ((await this.ctx.storage.get("config"))?.enabled) await this.wake(60000);
    }
  }
  async processUpdates() {
    if (this.updating) return this.updating;
    this.updating = this.drainUpdates();
    try { return await this.updating; } finally { this.updating = null; }
  }
  async drainUpdates() {
    const s = this.ctx.storage;
    const queued = [...(await s.list({ prefix: "update:" })).entries()].filter(([, r]) => r.status === "queued").sort((a, b) => a[1].update.update_id - b[1].update.update_id).slice(0, 10);
    for (const [key, row] of queued) {
      // Do not replay an uncertain command response after a network timeout.
      await s.put(key, { ...row, status: "processing" });
      try { await this.processUpdate(row.update); await s.put(key, { status: "done", completedAt: new Date().toISOString() }); }
      catch (e) { await s.put(key, { status: "failed", error: safeError(e, this.env), completedAt: new Date().toISOString() }); }
    }
    if (queued.length === 10) await this.wake(1000);
    await this.lifecycle.flush();
  }
  async processUpdate(update) {
    const s = this.ctx.storage, query = update.callback_query;
    const membership = update.my_chat_member;
    if (membership?.chat?.type === "private") {
      const id = membership.chat.id, status = membership.new_chat_member?.status;
      if (status === "kicked" || status === "left") {
        await s.put(`subscriber:${id}`, { ...await s.get(`subscriber:${id}`), userId: id, active: false });
        await this.lifecycle.record(membership.chat, id, false, "blocked");
      } else if (status === "member") await this.lifecycle.record(membership.chat, id, true, "connected");
      return;
    }
    if (update.chat_join_request && (await s.get("config"))?.annualEnabled) { await this.annual.queueJoinRequest(update.chat_join_request); return; }
    if (query) {
      const id = query.from.id, message = query.message, action = query.data || "";
      await this.ops.identity(query.from);
      if (message?.chat?.type !== "private" || message.chat.id !== id) return;
      if (/^(review|retry|retryconfirm):/.test(action) && String(id) === String(this.env.OWNER_TELEGRAM_ID)) {
        const [kind, caseId] = action.split(":");
        await this.bot.call("answerCallbackQuery", { callback_query_id: query.id });
        await this.ops.review(caseId, kind); return;
      }
      if (action.startsWith("menu:")) {
        await this.bot.call("answerCallbackQuery", { callback_query_id: query.id });
        const [, kind, page] = action.split(":"); await this.ops.menu(id, kind, Number(page) || 0); return;
      }
      if (/^(restore|check):/.test(action) && String(id) === String(this.env.OWNER_TELEGRAM_ID)) {
        const [kind, login, chatId] = action.split(":");
        await this.ops.restore(login, chatId, kind === "check");
        await this.bot.call("answerCallbackQuery", { callback_query_id: query.id, text: kind === "check" ? "Проверю доступ к чату." : "Восстановление поставлено в очередь." }); return;
      }
      if (action === "subscribe" || action === "unsubscribe") {
        await s.put(`subscriber:${id}`, { ...await s.get(`subscriber:${id}`), userId: id, active: action === "subscribe" });
        if (action === "subscribe" && String(id) === String(this.env.OWNER_TELEGRAM_ID)) await this.restartOwnerNotices(`callback-${query.id}`);
        await this.lifecycle.record(query.from, id, action === "subscribe", action);
        try { await this.bot.call("answerCallbackQuery", { callback_query_id: query.id }); }
        catch (e) { if (e.code !== 400) throw e; } // Expired callback must not undo a saved subscription.
        const sticker = action === "subscribe" && (await s.get("config"))?.subscriptionSticker;
        if (sticker) await this.bot.call("sendSticker", { chat_id: id, sticker });
        await this.bot.send(id, action === "subscribe" ? SUBSCRIBED_TEXT : "Хорошо, не буду присылать напоминания. Если передумаешь, нажми /start", action === "subscribe" && (await s.get("config"))?.featuresEnabled ? UPCOMING_BUTTONS : undefined);
      } else if (action.startsWith("skip:")) {
        const key = `delivery:${action.slice(5)}:${id}`, old = await s.get(key), event = await s.get(`event:${action.slice(5)}`);
        await this.bot.call("answerCallbackQuery", { callback_query_id: query.id, text: "Добавиться можно в любой момент." });
        if (event?.inviteUrl) {
          const keyboard = reminderKeyboard(event);
          if (old) await s.put(key, { ...old, skipped: false, keyboard });
          await this.bot.call("editMessageReplyMarkup", { chat_id: id, message_id: message.message_id, reply_markup: { inline_keyboard: keyboard } });
        }
      }
      return;
    }
    const message = update.message;
    if (message?.chat?.type === "supergroup" && message.text?.split("@")[0] === "/birthday_owner") { await this.annual.registerOwnerGroup(message); return; }
    if (message?.chat?.type !== "private" || message.from?.is_bot) return;
    const id = message.chat.id, command = (message.text || "").split(/\s/)[0].split("@")[0];
    if (command === "/start") {
      await s.put(`subscriber:${id}`, { ...await s.get(`subscriber:${id}`), userId: id, active: true });
      if (String(id) === String(this.env.OWNER_TELEGRAM_ID)) await this.restartOwnerNotices(`telegram-${update.update_id ?? message.message_id ?? crypto.randomUUID()}`);
      await this.ops.identity(message.from);
      await this.lifecycle.record(message.from, id, true, "start");
      const sticker = (await s.get("config"))?.subscriptionSticker;
      if (sticker) await this.bot.call("sendSticker", { chat_id: id, sticker });
      await this.bot.send(id, SUBSCRIBED_TEXT, (await s.get("config"))?.featuresEnabled ? UPCOMING_BUTTONS : undefined);
    }
    else if (command === "/stop") {
      await s.put(`subscriber:${id}`, { ...await s.get(`subscriber:${id}`), userId: id, active: false });
      await this.lifecycle.record(message.from, id, false, "stop");
      await this.bot.send(id, "Личные напоминания отключены. Уже присланные ссылки на чаты продолжат работать. Чтобы подписаться снова, нажми /start");
    } else if (["/menu", "/upcoming", "/invitations"].includes(command)) {
      await this.ops.menu(id, command === "/upcoming" ? "upcoming" : command === "/invitations" ? "invitations" : "home");
    } else if (command === "/status" && String(id) === String(this.env.OWNER_TELEGRAM_ID) && (await s.get("config"))?.featuresEnabled) {
      await this.ops.report(id);
    } else if (command === "/status") {
      await this.bot.send(id, (await s.get(`subscriber:${id}`))?.active ? "Ты подписан на напоминания." : "Ты пока не подписан. Нажми /start");
    } else await this.bot.send(id, "Чтобы подписаться на дни рождения команды, нажми /start");
  }
  async restartOwnerNotices(replayId) {
    const s = this.ctx.storage, auditKey = `owner-notice-round:${replayId}`;
    const previous = await s.get(auditKey);
    if (previous) return previous;
    const key = `subscriber:${this.env.OWNER_TELEGRAM_ID}`, subscriber = await s.get(key);
    const ownerNoticeRound = (subscriber?.ownerNoticeRound || 0) + 1;
    const receipt = { ownerNoticeRound, at: new Date().toISOString() };
    await s.put({ [key]: { ...subscriber, ownerNoticeRound }, [auditKey]: receipt });
    await this.wake(1000);
    return receipt;
  }
  async tick(config, today = moscowDate()) {
    if (config.awaitingFirstSubscription) {
      if (![...(await this.ctx.storage.list({ prefix: "subscriber:" })).values()].some(s => s.active)) return;
      config = { ...config, awaitingFirstSubscription: false };
      await this.ctx.storage.put("config", config);
    }
    if (config.annualEnabled) return this.annual.tick(config, today);
    const s = this.ctx.storage;
    const due = dueEvents(config.members, today);
    let groupWorked = await this.syncPresentation(config);
    for (const candidate of due) {
      let event = await s.get(`event:${candidate.key}`) || { ...candidate, createStarted: false, avatarSet: false };
      if (!await s.get(`event:${candidate.key}`)) await s.put(`event:${candidate.key}`, event);
      if ((!event.inviteUrl || !event.avatarSet) && !groupWorked && Date.now() >= (await s.get("flood-until") || 0)) {
        groupWorked = true;
        try { event = await this.ensureGroup(event); }
        catch (e) {
          if (e.seconds) await s.put("flood-until", Date.now() + (e.seconds + 2) * 1000);
          await s.put("last-error", { at: new Date().toISOString(), event: event.key, ...safeError(e, this.env) });
          if (!e.seconds) await this.alert("Не удалось подготовить чат ближайшего дня рождения. Бот сохранит состояние и повторит проверку.", `group:${event.key}`);
          continue;
        }
      }
      if (event.inviteUrl && event.avatarSet) await this.deliver(event);
    }
    const pendingGroups = [];
    for (const candidate of due) {
      const actual = await s.get(`event:${candidate.key}`);
      if (!actual?.inviteUrl || !actual?.avatarSet) pendingGroups.push(candidate.key);
    }
    if (!pendingGroups.length) await s.put("last-error", null);
    await s.put("last-tick", { at: new Date().toISOString(), today, due: due.map(e => e.key), pendingGroups, complete: pendingGroups.length === 0 });
  }
  async syncPresentation(config, { skipAccount = false } = {}) {
    if (!config.presentationEnabled) return false;
    const s = this.ctx.storage, members = new Map(config.members.map(m => [m.login, m]));
    const events = await s.list({ prefix: "event:" });
    const pendingTitles = [];
    for (const [key, event] of events) {
      const member = members.get(event.login);
      if (!member) continue;
      const desired = formatEvent(member, event.birthday);
      const next = { ...event, text: desired.text };
      if (!event.chatId && !event.createStarted) next.title = desired.title;
      if (next.text !== event.text || next.title !== event.title) await s.put(key, next);
      events.set(key, next);
      if (event.chatId && event.title !== desired.title) pendingTitles.push({ event: next, title: desired.title });
    }
    let edits = 0;
    for (const [key, delivery] of await s.list({ prefix: "delivery:" })) {
      const event = events.get(`event:${delivery.eventKey}`);
      if (delivery.status !== "sent" || !delivery.messageId || !event?.inviteUrl || delivery.presentationUnavailable || (delivery.presentationRetryAt || 0) > Date.now()) continue;
      const keyboard = reminderKeyboard(event);
      if (delivery.presentationText === event.text && JSON.stringify(delivery.keyboard) === JSON.stringify(keyboard) && !delivery.skipped) continue;
      if (config.annualEnabled && !(await s.get(`group:${event.login}`))?.botsReady) continue;
      if (edits++ >= 20) break;
      try {
        await this.bot.call("editMessageText", { chat_id: delivery.userId, message_id: delivery.messageId, text: event.text, reply_markup: { inline_keyboard: keyboard } });
        await s.put(key, { ...delivery, presentationText: event.text, keyboard, skipped: false, presentationRetryAt: null });
      } catch (e) {
        if (e.code === 400 && /message is not modified/i.test(e.description || "")) await s.put(key, { ...delivery, presentationText: event.text, keyboard, skipped: false });
        else await s.put(key, { ...delivery, presentationUnavailable: e.code === 400 || e.code === 403, presentationRetryAt: Date.now() + (e.retryAfter || 60) * 1000, presentationError: safeError(e, this.env) });
        if (e.code === 429) break;
      }
    }
    if (skipAccount || Date.now() < (await s.get("flood-until") || 0)) return false;
    if (!pendingTitles.length) return this.syncAvatars(config, events);
    // Current birthdays first; at most one account mutation per tick.
    pendingTitles.sort((a, b) => Number(a.event.birthday < moscowDate()) - Number(b.event.birthday < moscowDate()) || a.event.birthday.localeCompare(b.event.birthday));
    const { event, title } = pendingTitles[0];
    try {
      await this.connect(this.env, async telegram => { await telegram.owner(); await telegram.rename(event, title); });
      await s.put(`event:${event.key}`, { ...event, title });
    } catch (e) {
      if (e.seconds) await s.put("flood-until", Date.now() + (e.seconds + 2) * 1000);
      await s.put("presentation-error", { event: event.key, at: new Date().toISOString(), ...safeError(e, this.env) });
    }
    return true;
  }
  async syncAvatars(config, events) {
    if (!config.avatarSyncEnabled) return false;
    const s = this.ctx.storage, pending = [];
    const allowed = new Set(config.members.map(m => m.login));
    for (const event of events.values()) {
      if (!event.chatId || !allowed.has(event.login)) continue;
      const meta = await s.get(`avatar-meta:${event.login}`);
      if (meta?.revision && event.avatarRevision !== meta.revision && (event.avatarRetryAt || 0) <= Date.now()) pending.push({ event, meta });
    }
    pending.sort((a, b) => Number(a.event.birthday < moscowDate()) - Number(b.event.birthday < moscowDate()) || a.event.birthday.localeCompare(b.event.birthday));
    if (!pending.length) return false;
    const { event, meta } = pending[0];
    try {
      await s.put("work-stage", { stage: "avatar-sync", event: event.key, at: new Date().toISOString() });
      const photo = await this.connect(this.env, async telegram => {
        await telegram.owner();
        return telegram.photo(event, await s.get(`avatar:${event.login}`), event.login);
      });
      await s.put(`event:${event.key}`, { ...event, avatarSet: true, avatarRevision: meta.revision, avatarPhotoId: photo?.photoId, avatarRetryAt: null });
      await s.put("avatar-sync-error", null);
    } catch (e) {
      if (e.seconds) await s.put("flood-until", Date.now() + (e.seconds + 2) * 1000);
      await s.put(`event:${event.key}`, { ...event, avatarRetryAt: Date.now() + (e.seconds || 60) * 1000 });
      await s.put("avatar-sync-error", { event: event.key, at: new Date().toISOString(), ...safeError(e, this.env) });
    }
    return true;
  }
  async ensureGroup(event) {
    const s = this.ctx.storage, marker = `birthday-event:${event.key}`;
    let avatar = await s.get(`avatar:${event.login}`), avatarRevision = (await s.get(`avatar-meta:${event.login}`))?.revision;
    const avatarFallback = !avatar;
    if (!avatar) {
      const response = this.env.PORTRAITS && await this.env.PORTRAITS.fetch("https://portraits.internal/default-avatar.png");
      if (!response?.ok) throw new Error("MISSING_DEFAULT_AVATAR");
      avatar = await response.arrayBuffer();
      avatarRevision = `default:${[...new Uint8Array(await crypto.subtle.digest("SHA-256", avatar))].map(b => b.toString(16).padStart(2,"0")).join("")}`;
    }
    await s.put("work-stage", { stage: "connect", event: event.key, at: new Date().toISOString() });
    return this.connect(this.env, async telegram => {
      await telegram.owner();
      await s.put("work-stage", { stage: "authorized", event: event.key, at: new Date().toISOString() });
      if (!event.chatId) {
        if (event.createStarted) {
          const found = await telegram.recover(event.title, marker);
          if (!found) throw new Error("CREATE_RESULT_UNCERTAIN");
          event = { ...event, ...found };
        } else {
          event = { ...event, createStarted: true };
          await s.put(`event:${event.key}`, event);
          try { event = { ...event, ...await telegram.create(event.title, marker) }; }
          catch (e) {
            // An explicit RPC 4xx/flood rejection is known not to have created it.
            if (e.code >= 400 && e.code < 500) await s.put(`event:${event.key}`, { ...event, createStarted: false });
            throw e;
          }
        }
        await s.put(`event:${event.key}`, event);
      }
      if (!event.avatarSet) {
        await s.put("work-stage", { stage: "avatar", event: event.key, at: new Date().toISOString() });
        const photo = await telegram.photo(event, avatar, event.login, async (part, parts) => {
          await s.put("work-stage", { stage: "avatar-upload", event: event.key, part, parts, at: new Date().toISOString() });
        });
        event = { ...event, avatarSet: true, avatarRevision, avatarFallback, avatarPhotoId: photo?.photoId };
        await s.put(`event:${event.key}`, event);
      }
      if (!event.inviteUrl) {
        await s.put("work-stage", { stage: "invite", event: event.key, at: new Date().toISOString() });
        event = { ...event, inviteUrl: await telegram.invite(event) };
        await s.put(`event:${event.key}`, event);
      }
      await telegram.clearAbout(event);
      await s.put("work-stage", { stage: "ready", event: event.key, at: new Date().toISOString() });
      return event;
    });
  }
  async deliver(event) {
    const s = this.ctx.storage;
    const subscribers = [...(await s.list({ prefix: "subscriber:" })).values()].filter(x => x.active);
    let attempted = 0;
    for (const sub of subscribers) {
      const key = `delivery:${event.key}:${sub.userId}`, old = await s.get(key);
      if (old && !(old.status === "retry" && old.retryAt <= Date.now())) continue;
      if (attempted >= 20) { await this.wake(1000); break; }
      // Read the subscription again, since /stop may arrive during a tick.
      if (!(await s.get(`subscriber:${sub.userId}`))?.active) continue;
      attempted++;
      const row = { ...old, eventKey: event.key, userId: sub.userId, status: "sending", at: new Date().toISOString() };
      await s.put(key, row);
      try {
        const sent = await this.sendInvitation(sub.userId, event, reminderKeyboard(event), key);
        await s.put(key, { ...row, ...await s.get(key), status: "sent", messageId: sent.message_id, presentationText: event.text, keyboard: reminderKeyboard(event) });
      } catch (e) {
        if (e instanceof BotError && e.code === 429) {
          await s.put(key, { ...row, ...await s.get(key), status: "retry", retryAt: Date.now() + (e.retryAfter || 30) * 1000 });
          break;
        }
        await s.put(key, { ...row, ...await s.get(key), status: e instanceof BotError && e.code < 500 ? "failed" : "uncertain", error: safeError(e, this.env) });
        if (e.code === 403) await s.put(`subscriber:${sub.userId}`, { ...sub, active: false });
        else await this.alert("Ответ Telegram об отправке одного напоминания не подтверждён. Автоповтор отключён, чтобы не прислать дубль.", `delivery:${event.key}:${sub.userId}`);
      }
    }
  }
  async sendPortrait(chatId, login) {
    if (!this.env.PORTRAITS) throw new Error("MISSING_STAFF_PORTRAIT");
    let asset = await this.env.PORTRAITS.fetch(`https://portraits.internal/${encodeURIComponent(login)}.webp`);
    if (asset.status === 404) asset = await this.env.PORTRAITS.fetch("https://portraits.internal/default-portrait.webp");
    if (!asset.ok || !asset.headers.get("Content-Type")?.includes("image/webp")) throw new Error("MISSING_STAFF_PORTRAIT");
    const bytes = await asset.arrayBuffer();
    const revision = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
    const meta = await this.ctx.storage.get(`portrait-meta:${login}`);
    const portrait = meta?.revision === revision && meta.fileId
      ? await this.bot.call("sendSticker", { chat_id: chatId, sticker: meta.fileId })
      : await this.bot.sticker(chatId, bytes, login);
    if (!portrait.sticker?.file_id) throw new Error("PORTRAIT_NOT_RECOGNIZED");
    await this.ctx.storage.put(`portrait-meta:${login}`, { revision, fileId: portrait.sticker.file_id });
    return portrait;
  }
  async sendInvitation(userId, event, keyboard, deliveryKey) {
    const s = this.ctx.storage;
    const delivery = await s.get(deliveryKey);
    if (this.env.PORTRAITS && !delivery?.portraitMessageId) {
      const portrait = await this.sendPortrait(userId, event.login);
      await s.put(deliveryKey, { ...delivery, portraitMessageId: portrait.message_id });
    }
    return this.bot.send(userId, event.text, keyboard);
  }
  async alert(text, key) {
    const name = `alert:${key}`, old = await this.ctx.storage.get(name);
    if (old && Date.now() - old < 86400000) return;
    await this.ctx.storage.put(name, Date.now());
    try { await this.bot.send(this.env.OWNER_TELEGRAM_ID, text); } catch { /* Persisted status remains available. */ }
  }
}

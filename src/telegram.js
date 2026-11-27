import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";

export async function withTelegram(env, run) {
  for (const key of ["TELEGRAM_SESSION", "TELEGRAM_API_ID", "TELEGRAM_API_HASH", "OWNER_TELEGRAM_ID"]) {
    if (!env[key]) throw new Error("MISSING_TELEGRAM_CONFIGURATION");
  }
  const logger = new Logger(LogLevel.NONE);
  const client = new TelegramClient(new StringSession(env.TELEGRAM_SESSION), Number(env.TELEGRAM_API_ID), env.TELEGRAM_API_HASH, {
    // GramJS counts attempts here: 1 means send once, never retry a create.
    baseLogger: logger, requestRetries: 1, connectionRetries: 1,
    autoReconnect: false, floodSleepThreshold: 0, timeout: 10,
    receiveUpdates: false, deviceModel: "Yandex Books birthday test",
    appVersion: "0.1.0", systemVersion: "Cloudflare Workers",
  });
  const timer = setTimeout(() => { void client.disconnect(); }, 25000);
  try {
    await client.connect();
    const telegram = {
      async owner() {
        const me = await client.getMe();
        if (me.bot || me.id.toString() !== String(env.OWNER_TELEGRAM_ID)) throw new Error("OWNER_MISMATCH");
        return { id: me.id.toString() };
      },
      async create(title, marker) {
        const result = await client.invoke(new Api.channels.CreateChannel({ title, about: marker, megagroup: true }));
        const channel = result.chats.find(c => c instanceof Api.Channel);
        if (!channel) throw new Error("CREATE_RESULT_UNCERTAIN");
        return { chatId: channel.id.toString(), accessHash: channel.accessHash.toString() };
      },
      async verify(group) {
        const peer = new Api.InputChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
        const full = await client.invoke(new Api.channels.GetFullChannel({ channel: peer }));
        const channel = full.chats.find(c => c.id.toString() === group.chatId);
        return { title: channel.title, participantsCount: full.fullChat.participantsCount, creator: Boolean(channel.creator), private: !channel.username };
      },
    };
    return await run(telegram);
  } finally {
    clearTimeout(timer);
    await client.disconnect();
  }
}

export function safeError(error, env = {}) {
  // Never serialize the client, session or request. Diagnostic text is
  // redacted against all secret values and returned only to the admin.
  if (error?.seconds) return { error: "TELEGRAM_WAIT", retryAfter: Number(error.seconds) };
  const known = new Set(["OWNER_MISMATCH", "GROUP_VERIFICATION_FAILED", "CREATE_RESULT_UNCERTAIN", "MISSING_TELEGRAM_CONFIGURATION"]);
  let detail = String(error?.message || "");
  for (const value of Object.values(env)) {
    if (typeof value === "string" && value) detail = detail.replaceAll(value, "[REDACTED]");
  }
  detail = detail.replace(/[A-Za-z0-9_+\/=-]{32,}/g, "[REDACTED]").slice(0, 240);
  return { error: known.has(error?.message) ? error.message : "TELEGRAM_TEST_FAILED", type: String(error?.name || "Error").replace(/[^A-Za-z0-9_]/g, "").slice(0, 80), detail };
}

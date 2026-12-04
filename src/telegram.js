import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";

export function photoChangeMessageIds(updates, chatId) {
  return (updates || []).map(u => u.message).filter(m =>
    m?.action instanceof Api.MessageActionChatEditPhoto &&
    m.peerId instanceof Api.PeerChannel && m.peerId.channelId.toString() === String(chatId)
  ).map(m => m.id);
}

export function botSetupMessageIds(messages, chatId, botIds) {
  const allowed = new Set(botIds.map(String));
  return (messages || []).filter(m => m?.peerId instanceof Api.PeerChannel &&
    m.peerId.channelId.toString() === String(chatId) &&
    m.action instanceof Api.MessageActionChatAddUser && m.action.users.length > 0 &&
    m.action.users.every(id => allowed.has(id.toString()))
  ).map(m => m.id);
}

export async function hideCreationForOwner(client, group) {
  const peer = new Api.InputPeerChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
  const channel = new Api.InputChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
  const full = await client.invoke(new Api.channels.GetFullChannel({ channel }));
  if ((full.fullChat.availableMinId || 0) >= 2) return { hidden: true };
  const visible = await client.getMessages(peer, { limit: 2, maxId: 2 });
  if (!visible.length) return { hidden: true };
  if (visible.length !== 1 || visible[0].id !== 1 || !(visible[0].action instanceof Api.MessageActionChannelCreate) || !(visible[0].peerId instanceof Api.PeerChannel) || visible[0].peerId.channelId.toString() !== String(group.chatId)) throw new Error("UNEXPECTED_CREATION_MESSAGE");
  // maxId=1 leaves the creation message visible. The working personal-history
  // boundary is 2; require that slot to be empty before touching this range.
  const boundary = await client.getMessages(peer, { ids: [2] });
  if (boundary.some(m => m?.id === 2 && !(m instanceof Api.MessageEmpty))) throw new Error("UNSAFE_CREATION_HISTORY_BOUNDARY");
  await client.invoke(new Api.channels.DeleteHistory({ channel, maxId: 2, forEveryone: false }));
  // Explicit reads below the cleared boundary can still return message 1.
  // Telegram's personal availableMinId is the authoritative visibility marker.
  const after = await client.invoke(new Api.channels.GetFullChannel({ channel }));
  if ((after.fullChat.availableMinId || 0) < 2) throw new Error("CREATION_HIDE_UNCONFIRMED");
  return { hidden: true };
}

export function inviteRestriction(invite) {
  if (invite.revoked) return "revoked";
  if (invite.usageLimit > 0) return "member-limit";
  if (invite.expireDate > 0) return "expiry-date";
  return null;
}

export async function withTelegram(env, run) {
  for (const key of ["TELEGRAM_SESSION", "TELEGRAM_API_ID", "TELEGRAM_API_HASH", "OWNER_TELEGRAM_ID"]) {
    if (!env[key]) throw new Error("MISSING_TELEGRAM_CONFIGURATION");
  }
  const logger = new Logger(LogLevel.NONE);
  const client = new TelegramClient(new StringSession(env.TELEGRAM_SESSION), Number(env.TELEGRAM_API_ID), env.TELEGRAM_API_HASH, {
    // GramJS counts attempts here: 1 means send once, never retry a create.
    baseLogger: logger, requestRetries: 1, connectionRetries: 1,
    autoReconnect: false, floodSleepThreshold: 0, timeout: 10,
    receiveUpdates: false, deviceModel: "Yandex Books birthday bot",
    appVersion: "0.1.0", systemVersion: "Cloudflare Workers",
  });
  let expired = false, timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { expired = true; void client.disconnect(); reject(new Error("TELEGRAM_DEADLINE")); }, 25000);
  });
  const guard = () => { if (expired) throw new Error("TELEGRAM_DEADLINE"); };
  const operation = async () => {
    await client.connect();
    const telegram = {
      async owner() {
        const me = await client.getMe();
        if (me.bot || me.id.toString() !== String(env.OWNER_TELEGRAM_ID)) throw new Error("OWNER_MISMATCH");
        return { id: me.id.toString() };
      },
      async checkInvite(group) {
        const hash = /^https:\/\/t\.me\/\+([A-Za-z0-9_-]+)$/.exec(group.inviteUrl || "")?.[1];
        if (!hash) return { valid: false, reason: "invalid-url" };
        try {
          const checked = await client.invoke(new Api.messages.CheckChatInvite({ hash }));
          if (checked.chat && checked.chat.id.toString() !== String(group.chatId)) return { valid: false, reason: "wrong-chat" };
          const peer = new Api.InputPeerChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
          const exported = await client.invoke(new Api.messages.GetExportedChatInvite({ peer, link: group.inviteUrl }));
          const reason = inviteRestriction(exported.invite);
          return { valid: !reason, reason };
        } catch (error) {
          if (/INVITE_HASH_(EXPIRED|INVALID|EMPTY)|INVITE_REVOKED/.test(error.errorMessage || "")) return { valid: false, reason: "expired-or-invalid" };
          throw error;
        }
      },
      async resolveUsername(username) {
        const user = await client.getEntity(username);
        if (user.bot || !(user instanceof Api.User)) throw new Error("PERSON_IDENTITY_MISMATCH");
        return { id: user.id.toString(), username: user.username };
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
        return { title: channel.title, participantsCount: full.fullChat.participantsCount, creator: Boolean(channel.creator), private: !channel.username, photoId: channel.photo?.photoId?.toString() };
      },
      async rename(group, title) {
        const channel = new Api.InputChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
        try { await client.invoke(new Api.channels.EditTitle({ channel, title })); }
        catch (e) { if (e.errorMessage !== "CHAT_NOT_MODIFIED") throw e; }
        const actual = await client.invoke(new Api.channels.GetFullChannel({ channel }));
        if (actual.chats.find(c => c.id.toString() === group.chatId)?.title !== title) throw new Error("TITLE_VERIFICATION_FAILED");
      },
      async recover(title, marker) {
        const dialogs = await client.getDialogs({ limit: 100 });
        for (const dialog of dialogs) {
          if (dialog.title !== title || !(dialog.entity instanceof Api.Channel)) continue;
          const full = await client.invoke(new Api.channels.GetFullChannel({ channel: dialog.entity }));
          if (full.fullChat.about === marker) return { chatId: dialog.entity.id.toString(), accessHash: dialog.entity.accessHash.toString() };
        }
        return null;
      },
      async prepareGroup(group) {
        const channel = new Api.InputChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
        const bots = [{ username: "TashaNaturalBot", id: "793835103", right: "banUsers", rank: "" }, { username: "yandexbooks_hb_bot", id: String(env.BOT_TOKEN).split(":")[0], right: "inviteUsers", rank: "" }];
        const result = [];
        for (const bot of bots) {
          const user = await client.getEntity(bot.username);
          if (!user.bot || user.id.toString() !== bot.id) throw new Error("BOT_IDENTITY_MISMATCH");
          const input = new Api.InputUser({ userId: user.id, accessHash: user.accessHash });
          const peer = new Api.InputPeerUser({ userId: user.id, accessHash: user.accessHash });
          let participant;
          try { participant = (await client.invoke(new Api.channels.GetParticipant({ channel, participant: peer }))).participant; }
          catch (error) { if (error.errorMessage !== "USER_NOT_PARTICIPANT") throw error; }
          if (!participant) await client.invoke(new Api.channels.InviteToChannel({ channel, users: [input] }));
          if (!participant?.adminRights?.[bot.right] || participant.rank) await client.invoke(new Api.channels.EditAdmin({ channel, userId: input, adminRights: participant?.adminRights?.[bot.right] ? participant.adminRights : new Api.ChatAdminRights({ ...participant?.adminRights, [bot.right]: true }), rank: bot.rank }));
          const actual = (await client.invoke(new Api.channels.GetParticipant({ channel, participant: peer }))).participant;
          if (!actual.adminRights?.[bot.right] || actual.rank) throw new Error("BOT_RIGHTS_VERIFICATION_FAILED");
          result.push({ username: bot.username, id: bot.id, right: bot.right });
        }
        // Read after both invitations so cleanup is repeatable after a partial setup.
        // Creation cannot be revoked for everyone; hide it only from the owner.
        const peer = new Api.InputPeerChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
        const messages = await client.getMessages(peer, { limit: 100 });
        const setupIds = botSetupMessageIds(messages, group.chatId, bots.map(bot => bot.id));
        if (setupIds.length) {
          await client.invoke(new Api.channels.DeleteMessages({ channel, id: setupIds }));
          const remaining = await client.getMessages(peer, { ids: setupIds });
          if (botSetupMessageIds(remaining, group.chatId, bots.map(bot => bot.id)).length) throw new Error("BOT_SETUP_CLEANUP_UNCONFIRMED");
        }
        return result;
      },
      async hideCreation(group) { return hideCreationForOwner(client, group); },
      async photo(group, bytes, login, progress = async () => {}) {
        const buffer = Buffer.from(bytes);
        // Upload over the already authenticated sender. GramJS uploadFile opens
        // an additional exported sender and can retry forever in Workers.
        const random = crypto.getRandomValues(new Uint8Array(8));
        const fileId = new DataView(random.buffer).getBigInt64(0);
        const partSize = 16 * 1024, parts = Math.ceil(buffer.length / partSize);
        for (let part = 0; part < parts; part++) {
          guard();
          await progress(part, parts);
          await client.invoke(new Api.upload.SaveFilePart({ fileId, filePart: part, bytes: buffer.subarray(part * partSize, (part + 1) * partSize) }));
        }
        await progress(parts, parts);
        guard();
        const file = new Api.InputFile({ id: fileId, parts, name: `${login}.png`, md5Checksum: "" });
        const channel = new Api.InputChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
        const updated = await client.invoke(new Api.channels.EditPhoto({ channel, photo: new Api.InputChatUploadedPhoto({ file }) }));
        const photoMessages = photoChangeMessageIds(updated.updates, group.chatId);
        if (photoMessages.length) await client.invoke(new Api.channels.DeleteMessages({ channel, id: photoMessages }));
        const actual = await telegram.verify(group);
        if (!actual.photoId) throw new Error("AVATAR_VERIFICATION_FAILED");
        return { photoId: actual.photoId };
      },
      async invite(group) {
        const peer = new Api.InputPeerChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
        return (await client.invoke(new Api.messages.ExportChatInvite({ peer }))).link;
      },
      async clearAbout(group) {
        const peer = new Api.InputPeerChannel({ channelId: BigInt(group.chatId), accessHash: BigInt(group.accessHash) });
        try { await client.invoke(new Api.messages.EditChatAbout({ peer, about: "" })); }
        catch (e) { if (e.errorMessage !== "CHAT_ABOUT_NOT_MODIFIED") throw e; }
      },
    };
    for (const key of Object.keys(telegram)) {
      const action = telegram[key];
      telegram[key] = async (...args) => { guard(); return action(...args); };
    }
    return await run(telegram);
  };
  try {
    return await Promise.race([operation(), deadline]);
  } finally {
    clearTimeout(timer);
    let disconnectTimer;
    await Promise.race([client.disconnect(), new Promise(resolve => { disconnectTimer = setTimeout(resolve, 1000); })]);
    clearTimeout(disconnectTimer);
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

import { readFile, writeFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
const secrets = JSON.parse(await readFile(new URL("../private/production-secrets.json", import.meta.url)));
const base = "https://yandexbooks-hb.polina-a-k.workers.dev";
const action = process.argv[2];
async function admin(path, method = "GET", body, type = "application/json") {
  const response = await fetch(`${base}/admin/${path}?request=${crypto.randomUUID()}`, { method, headers: { Authorization: `Bearer ${secrets.TEST_ADMIN_TOKEN}`, "Content-Type": type }, body, signal: AbortSignal.timeout(45000) });
  const result = await response.json();
  if (!response.ok) throw new Error(JSON.stringify({ httpStatus: response.status, ...result }));
  return result;
}
async function bot(method, params = {}) {
  const response = await fetch(`https://api.telegram.org/bot${secrets.BOT_TOKEN}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) });
  const data = await response.json();
  if (!data.ok) throw new Error(`Bot API ${method} rejected: ${data.error_code}`);
  return data.result;
}
if (action === "annual") {
  const genders = JSON.parse(await readFile(new URL("../private/staff-genders.json", import.meta.url)));
  const stickers = JSON.parse(await readFile(new URL("../private/group-stickers.json", import.meta.url)));
  console.log(await admin("annual", "POST", JSON.stringify({ genders, stickers })));
} else if (action === "subscription-sticker") {
  const data = JSON.parse(await readFile(new URL("../private/subscription-balloon.json", import.meta.url)));
  console.log(await admin("subscription-sticker", "POST", JSON.stringify({ fileId: data.fileId })));
} else if (action === "handles") {
  console.log(await admin("handles", "POST", await readFile(new URL("../private/staff-handles.json", import.meta.url))));
} else if (action === "import") {
  console.log(await admin("import", "POST", await readFile(new URL("../private/production-import.json", import.meta.url))));
} else if (action === "avatars-remote") {
  const members = JSON.parse(await readFile(resolve(process.argv[3])));
  let done = 0;
  for (const member of members) {
    for (let attempt = 0; ; attempt++) {
      try { await admin(`avatar/${member.login}`, "POST", JSON.stringify({ sourceUrl: member.url })); break; }
      catch (error) { if (attempt >= 2) throw error; }
    }
    console.log(`Avatars fetched: ${++done}/${members.length}`);
  }
} else if (action === "avatars") {
  const source = resolve(process.argv[3]);
  const payload = JSON.parse(await readFile(new URL("../private/production-import.json", import.meta.url)));
  const files = new Set(await readdir(source));
  const members = files.has("manifest.json") ? JSON.parse(await readFile(resolve(source, "manifest.json"))) : payload.members.filter(m => m.birthday);
  if (new Set(members.map(m => m.login)).size !== members.length) throw new Error("Duplicate avatar login");
  let at = 0, done = 0;
  async function upload() {
    while (at < members.length) {
      const member = members[at++];
      const bytes = await readFile(resolve(source, `${member.login}.png`));
      const revision = createHash("sha256").update(bytes).digest("hex");
      const partSize = 16 * 1024, parts = Math.ceil(bytes.length / partSize);
      for (let i = 0; i < parts; i++) await admin(`avatar-part/${member.login}/${revision}/${i}`, "POST", JSON.stringify({ data: bytes.subarray(i * partSize, (i + 1) * partSize).toString("base64") }));
      await admin(`avatar/${member.login}`, "POST", JSON.stringify({ revision, parts }));
      done++;
      if (done % 10 === 0 || done === members.length) console.log(`Avatars migrated: ${done}/${members.length}`);
    }
  }
  await upload();
} else if (action === "avatar-rollout") {
  const manifest = JSON.parse(await readFile(resolve(process.argv[3], "manifest.json")));
  console.log(await admin("avatar-rollout", "POST", JSON.stringify({ logins: manifest.map(m => m.login) })));
} else if (action === "webhook") {
  const me = await bot("getMe");
  if (me.username !== "yandexbooks_hb_bot") throw new Error("Wrong bot; aborting");
  const previous = await bot("getWebhookInfo");
  await writeFile(new URL("../private/previous-webhook.json", import.meta.url), JSON.stringify(previous, null, 2), { mode: 0o600 });
  if (previous.url && previous.url !== `${base}/telegram`) throw new Error("Existing different webhook; aborting");
  await bot("setWebhook", { url: `${base}/telegram`, secret_token: secrets.WEBHOOK_SECRET, allowed_updates: ["message", "callback_query", "chat_join_request", "my_chat_member", "chat_member"], drop_pending_updates: false, max_connections: 1 });
  const actual = await bot("getWebhookInfo");
  if (actual.url !== `${base}/telegram`) throw new Error("Webhook verification failed");
  console.log({ webhook: actual.url, pending: actual.pending_update_count, lastError: actual.last_error_message });
} else if (action === "webhook-status") {
  const actual = await bot("getWebhookInfo");
  console.log({ webhook: actual.url, pending: actual.pending_update_count, lastError: actual.last_error_message, lastErrorDate: actual.last_error_date });
} else if (action === "activate" || action === "wake" || action === "pause" || action === "restart") {
  console.log(await admin(action, "POST"));
} else if (action === "backup") {
  const result = await admin("backup");
  await writeFile(new URL("../private/production-backup.json", import.meta.url), JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log({ savedPrivately: true, bookmark: result.bookmark, at: result.at });
} else if (action === "status") {
  const result = await admin("status");
  await writeFile(new URL("../private/production-status.json", import.meta.url), JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(result, null, 2));
} else throw new Error("Actions: annual | subscription-sticker | import | avatars PATH | avatars-remote PATH | avatar-rollout PATH | handles | webhook | webhook-status | activate | wake | pause | backup | status");

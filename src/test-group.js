export const TITLE = "Тест Cloudflare | Яндекс Книги";
export const MARKER = "yandexbooks-hb:cloudflare-free-test:v1";

// Persist the claim before the non-idempotent Telegram operation. A timeout or
// crash must never turn a retry into a second group.
export async function createOnce(storage, telegram) {
  const existing = await storage.get("group-test");
  if (existing) return { ...existing, repeated: true };
  const owner = await telegram.owner();
  const started = {
    status: "creating", title: TITLE, ownerId: owner.id,
    startedAt: new Date().toISOString(), marker: MARKER,
  };
  await storage.put("group-test", started);
  const group = await telegram.create(TITLE, MARKER);
  // Record the ID before doing any other network operation.
  const created = { ...started, ...group, status: "created" };
  await storage.put("group-test", created);
  return verifyCreated(storage, telegram, created);
}

export async function verifyCreated(storage, telegram, existing) {
  const actual = await telegram.verify(existing);
  if (actual.title !== TITLE || actual.participantsCount !== 1 || !actual.creator || !actual.private) {
    throw new Error("GROUP_VERIFICATION_FAILED");
  }
  const result = { ...existing, ...actual, status: "verified", verifiedAt: new Date().toISOString() };
  await storage.put("group-test", result);
  return result;
}

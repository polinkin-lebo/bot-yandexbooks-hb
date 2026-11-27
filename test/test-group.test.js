import { test } from "node:test";
import assert from "node:assert/strict";
import { createOnce, TITLE } from "../src/test-group.js";

function fixture(overrides = {}) {
  const data = new Map();
  const storage = { async get(k) { return data.get(k); }, async put(k, v) { data.set(k, structuredClone(v)); } };
  let calls = 0;
  const telegram = {
    async owner() { return { id: "123" }; },
    async create() { calls++; return { chatId: "42", accessHash: "100" }; },
    async verify() { return { title: TITLE, participantsCount: 1, creator: true, private: true }; },
    ...overrides,
  };
  return { data, storage, telegram, count: () => calls };
}
test("retry returns recorded group without creating a duplicate", async () => {
  const f = fixture();
  assert.equal((await createOnce(f.storage, f.telegram)).status, "verified");
  assert.equal((await createOnce(f.storage, f.telegram)).repeated, true);
  assert.equal(f.count(), 1);
});
test("ambiguous creation timeout blocks all subsequent creates", async () => {
  let count = 0;
  const f = fixture({ async create() { count++; throw new Error("timeout"); } });
  await assert.rejects(createOnce(f.storage, f.telegram));
  assert.equal((await createOnce(f.storage, f.telegram)).status, "creating");
  assert.equal(count, 1);
});
test("owner failure does not claim or create a group", async () => {
  const f = fixture({ async owner() { throw new Error("wrong owner"); } });
  await assert.rejects(createOnce(f.storage, f.telegram));
  assert.equal(f.count(), 0);
  assert.equal(f.data.size, 0);
});
test("verification failure retains created ID for read-only recovery", async () => {
  const f = fixture({ async verify() { return { title: TITLE, participantsCount: 2, creator: true }; } });
  await assert.rejects(createOnce(f.storage, f.telegram), /VERIFICATION_FAILED/);
  assert.equal(f.data.get("group-test").chatId, "42");
  await createOnce(f.storage, f.telegram);
  assert.equal(f.count(), 1);
});
test("a public group cannot pass verification", async () => {
  const f = fixture({ async verify() { return { title: TITLE, participantsCount: 1, creator: true, private: false }; } });
  await assert.rejects(createOnce(f.storage, f.telegram), /VERIFICATION_FAILED/);
  assert.equal(f.data.get("group-test").status, "created");
});

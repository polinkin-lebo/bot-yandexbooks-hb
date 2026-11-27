import { readFile, writeFile, mkdir } from "node:fs/promises";

const base = process.argv[2];
const action = process.argv[3] || "status";
if (!base || !["status", "probe", "test-group", "verify"].includes(action)) throw new Error("Usage: node scripts/run-test.mjs https://worker.workers.dev [status|probe|test-group|verify]");
const secrets = JSON.parse(await readFile(new URL("../private/cloudflare-secrets.json", import.meta.url)));
const response = await fetch(`${base.replace(/\/$/, "")}/${action}?request=${crypto.randomUUID()}`, {
  method: action === "status" ? "GET" : "POST",
  headers: { Authorization: `Bearer ${secrets.TEST_ADMIN_TOKEN}`, "Cache-Control": "no-cache" },
  signal: AbortSignal.timeout(45000),
});
const result = await response.json();
await mkdir(new URL("../private/", import.meta.url), { recursive: true, mode: 0o700 });
await writeFile(new URL(`../private/${action}-result.json`, import.meta.url), JSON.stringify({ httpStatus: response.status, ...result }, null, 2), { mode: 0o600 });
// The result contains no Telegram credentials. Access hash is kept private.
const { accessHash, ...publicResult } = result;
console.log(JSON.stringify({ httpStatus: response.status, ...publicResult }, null, 2));
if (!response.ok) process.exitCode = 1;

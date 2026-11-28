import { timingSafeEqual } from "node:crypto";
export const BUILD = "birthday-cloud-v35";
export const json = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-HB-Build": BUILD } });
export function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || b.length < 32) return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

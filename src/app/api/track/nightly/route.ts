import { timingSafeEqual } from "node:crypto";
import { runNightlyCheck } from "@/lib/nightly-check";

/**
 * เช็คสถานะงานเมื่อวานอัตโนมัติ (ตี 3) → src/lib/nightly-check.ts
 *
 * ใครเรียก:
 *   - instrumentation.ts ทุก 5 นาที ตอนรันเซิร์ฟเวอร์ค้างไว้ (x-internal-key) — ยังไม่ถึงเวลา / เสร็จแล้ว = ไม่ทำอะไร
 *   - .github/workflows/nightly-check.yml ตอน deploy บน Vercel: GET พร้อม Authorization: Bearer <CRON_SECRET>
 *     เรียกวนจนได้ { done: true } (ครั้งละไม่เกิน ~4 นาที)
 *
 *   GET /api/track/nightly                      เมื่อวาน (ต้องถึงเวลา NIGHTLY_CHECK_AT แล้ว)
 *   GET /api/track/nightly?date=2026-11-27      วันที่ระบุ ไม่ต้องรอเวลา (ทดสอบ / ทำย้อนหลัง)
 *   GET /api/track/nightly?date=…&restart=1     เริ่มวันนั้นใหม่ แม้เคยเสร็จแล้ว
 * → { ran, done, ok, date, checked, remaining, message }
 *
 * ไม่ต้อง login (ยกเว้นไว้ใน src/proxy.ts) — ตรวจกุญแจเอง
 */

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const g = globalThis as unknown as { __shippedInternalKey?: string };

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function authorized(req: Request) {
  const cron = process.env.CRON_SECRET?.trim();
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (cron && bearer && same(bearer, cron)) return true;
  const internal = g.__shippedInternalKey;
  const given = req.headers.get("x-internal-key") ?? "";
  return Boolean(internal && given && same(given, internal));
}

export async function GET(req: Request) {
  if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const sp = new URL(req.url).searchParams;
  const raw = sp.get("date");
  if (raw && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return Response.json({ error: "date ต้องเป็น YYYY-MM-DD" }, { status: 400 });
  const r = await runNightlyCheck({ date: raw ?? undefined, restart: Boolean(raw) && sp.get("restart") === "1" });
  return Response.json(r);
}

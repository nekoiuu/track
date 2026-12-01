import "server-only";
import { revalidateTag } from "next/cache";
import { db } from "./db";
import type { Prisma } from "@/generated/prisma/client";
import type { ParcelStatus } from "@/generated/prisma/enums";
import { syncManifestStatuses } from "./bigseller";
import { refreshFlashStatuses } from "./flash";
import { flashOpenConfigured } from "./flash-open";
import { parcelTone, type FlashTone } from "./flash-state";
import { TRACK_COUNTS_TAG } from "./tracking";

/**
 * ดึงสถานะพัสดุทีละรอบ (Flash ก่อน แล้วต่อด้วย SPX / ขนส่งอื่นผ่าน BigSeller)
 * ใช้ร่วมกันระหว่าง
 *   - ปุ่ม "ดึงสถานะที่ยังไม่มี / ดึงใหม่ทั้งหมด" ในหน้ารอบรถ (app/actions/manifests.ts → refreshPickupsFlash)
 *   - ปุ่ม "เช็คหน้านี้ / เช็คทุกหน้า" ในหน้าติดตามสถานะ (refreshTrackingFlash)
 *   - รอบอัตโนมัติตอนตี 3 (lib/nightly-check.ts)
 * ไฟล์นี้ไม่ตรวจสิทธิ์ — คนเรียกต้องตรวจเอง (server action ตรวจ login · API ตรวจกุญแจ cron)
 */

/** ต่อรอบไม่เกินเท่านี้ — หน้าเว็บ Flash ให้ถามได้ ~500 เลขต่อนาที (เกินแล้วตอบ "ดำเนินการบ่อยเกินไป") */
export const FLASH_ROUND = 400;

export type FlashRoundState = { ok: boolean; message: string; checked: number; remaining: number; waitMs: number };

/** Open API ไม่ต้องพัก · หน้าเว็บ: พัก 1 นาทีต่อรอบ (โดนเตือนแล้วพักนานขึ้น) */
export const roundWaitMs = (errors: string[]) => (flashOpenConfigured() ? 0 : errors.some((e) => /บ่อยเกินไป|ลองใหม่ในอีก/.test(e)) ? 90_000 : 60_000);

/** ใบนำจ่ายต่อรอบที่ถาม BigSeller (ใบละ ~1 request · 50 ออเดอร์) */
const BS_ROUND = 10;

/**
 * SPX / ขนส่งอื่นที่ไม่ใช่ Flash — ถาม Flash ไม่ได้ ใช้สถานะจาก BigSeller แทน (ดึงทั้งใบนำจ่าย)
 * ทำหลังถาม Flash ครบแล้ว (ปุ่มเช็คเดียวกัน) · ทีละ BS_ROUND ใบ ที่เหลือคนเรียกเรียกต่อรอบถัดไป
 * @param before ใบที่ดึงสถานะก่อนเวลานี้ (ms) · 0 = เฉพาะใบที่ยังไม่เคยดึง
 */
export async function bigSellerRound(scope: Prisma.ManifestParcelWhereInput, before: number): Promise<FlashRoundState> {
  const where: Prisma.ManifestParcelWhereInput = {
    AND: [
      scope,
      // ไม่ใช่ Flash (ตรงข้ามกับ isFlashParcel — ไม่รู้ขนส่งนับเป็น Flash)
      { shippingMethod: { not: null } },
      { shippingMethod: { not: "" } },
      { NOT: { shippingMethod: { contains: "flash", mode: "insensitive" } } },
      { status: { notIn: ["DELIVERED", "RETURNED"] } },
      { manifest: before > 0 ? { OR: [{ statusesFetchedAt: null }, { statusesFetchedAt: { lt: new Date(before) } }] } : { statusesFetchedAt: null } },
    ],
  };
  const pending = async () => (await db.manifestParcel.findMany({ where, distinct: ["manifestId"], select: { manifestId: true } })).map((p) => p.manifestId);
  const ids = (await pending()).slice(0, BS_ROUND);
  if (!ids.length) return { ok: true, message: "เช็คครบแล้ว", checked: 0, remaining: 0, waitMs: 0 };
  const r = await syncManifestStatuses(ids, { notify: true });
  if (!r.ok) return { ok: false, message: `BigSeller (SPX): ${r.message}`, checked: 0, remaining: 0, waitMs: 0 };
  revalidateTag(TRACK_COUNTS_TAG, "max");
  return { ok: true, message: `BigSeller (SPX) ${ids.length} ใบ: ${r.message.split("\n")[0]}`, checked: r.count, remaining: (await pending()).length, waitMs: 0 };
}

/**
 * 1 รอบของพัสดุในใบนำจ่ายชุดนี้ — Flash ไม่เกิน FLASH_ROUND ชิ้น · Flash ครบแล้วต่อด้วย BigSeller (SPX / ขนส่งอื่น)
 * @param before ดึงชิ้นที่ยังไม่เคยเช็ค หรือเช็คก่อนเวลานี้ (ms) · 0 = เฉพาะที่ยังไม่เคยเช็ค
 * @param tones เฉพาะกลุ่มสถานะ (ชิปในหน้ารอบรถ) · null = ทุกกลุ่ม
 * ข้ามชิ้นที่จบแล้ว (เซ็นรับ/ตีกลับแล้ว/ยกเลิก)
 * @returns สถานะรอบ + changedIds (ชิ้นที่สถานะเปลี่ยน — ไว้อัปเดต Sheets ต่อ)
 */
export async function pickupFlashRound(
  manifestIds: string[],
  before: number,
  tones: FlashTone[] | null = null,
): Promise<FlashRoundState & { changedIds: string[] }> {
  const where = {
    manifestId: { in: [...new Set(manifestIds)] },
    status: { notIn: ["CANCELLED_AFTER", "RETURNED", "DELIVERED"] as ParcelStatus[] },
    OR: [{ shippingMethod: null }, { shippingMethod: { contains: "flash", mode: "insensitive" as const } }],
    AND: [
      { OR: [{ flashState: null }, { flashState: { notIn: [5, 7, 9] } }] },
      before > 0 ? { OR: [{ flashFetchedAt: null }, { flashFetchedAt: { lt: new Date(before) } }] } : { flashFetchedAt: null },
    ],
  };
  // เลือกเฉพาะกลุ่มสถานะ — กรองในเครื่องด้วยกติกาเดียวกับชิป (parcelTone)
  const want = tones?.length ? new Set(tones) : null;
  const candidates = async () =>
    want
      ? (
          await db.manifestParcel.findMany({
            where,
            orderBy: { flashFetchedAt: { sort: "asc", nulls: "first" } },
            select: { id: true, status: true, flashState: true, shippingMethod: true, bsStatusText: true },
          })
        ).filter((p) => want.has(parcelTone(p)))
      : null;

  const picked = await candidates();
  const batch = picked
    ? picked.slice(0, FLASH_ROUND)
    : await db.manifestParcel.findMany({ where, orderBy: { flashFetchedAt: { sort: "asc", nulls: "first" } }, take: FLASH_ROUND, select: { id: true } });
  if (!batch.length) {
    // เลือกแต่กลุ่มที่จบแล้ว (เซ็นรับ / ยกเลิก) → ไม่มีอะไรต้องถาม Flash
    if (want) return { ok: true, message: "สถานะที่เลือกเช็คล่าสุดแล้ว / จบแล้ว ไม่ต้องถามซ้ำ", checked: 0, remaining: 0, waitMs: 0, changedIds: [] };
    // Flash ครบแล้ว → SPX / ขนส่งอื่น ถาม BigSeller ต่อ
    return { ...(await bigSellerRound({ manifestId: where.manifestId }, before)), changedIds: [] };
  }

  const r = await refreshFlashStatuses({ parcelIds: batch.map((p) => p.id) }, { force: true });
  const remaining = want ? (await candidates())!.length : await db.manifestParcel.count({ where });
  return { ok: r.ok, message: r.message, checked: r.count, remaining, waitMs: roundWaitMs(r.errors), changedIds: "changedIds" in r ? r.changedIds : [] };
}

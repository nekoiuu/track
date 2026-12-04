import "server-only";
import { cache } from "react";
import { db } from "./db";
import type { Prisma } from "@/generated/prisma/client";
import { isFlashParcel } from "./flash-state";

/**
 * หน้า "ติดตามสถานะ" — รายการพัสดุที่ต้องตาม แบ่งเป็นแท็บ
 * นับเฉพาะของที่ขึ้นรถไปแล้ว (รอบรถปิดงาน) ภายในช่วงวันที่เลือก
 */

export type TrackTab = "cancel" | "stale" | "problem" | "notfound" | "all";

export const TRACK_TABS: { key: TrackTab; label: string; hint: string }[] = [
  { key: "cancel", label: "ยกเลิก ยังไม่คืน", hint: "ยกเลิกหลังขึ้นรถ / ยกเลิกใน BigSeller / Flash ยกเลิก — ร้านยังไม่ได้ของคืน" },
  { key: "stale", label: "สถานะไม่อัปเดต", hint: "ยังไม่จบ และ Flash ไม่มีความเคลื่อนไหวเกินจำนวนวันที่เลือก" },
  { key: "problem", label: "ตีกลับ / มีปัญหา", hint: "Flash: ตกค้าง · มีปัญหา · ตีกลับ · ปิดงานผิดปกติ — ยังไม่ได้รับคืนที่ร้าน" },
  { key: "notfound", label: "ยังไม่เข้า Flash", hint: "ถาม Flash แล้วไม่พบเลข (ยังไม่สแกนรับ / ไม่ใช่ Flash)" },
  { key: "all", label: "ทั้งหมด", hint: "ทุกชิ้นที่ขึ้นรถไปแล้วในช่วงวันที่เลือก" },
];

const DAY = 86_400_000;

/** ขึ้นรถไปแล้ว (รอบรถปิดงาน) ภายใน range วัน */
const shippedWithin = (rangeDays: number): Prisma.ManifestParcelWhereInput => ({
  manifest: { pickups: { some: { pickup: { status: "DONE", departedAt: { gte: new Date(Date.now() - rangeDays * DAY) } } } } },
});

/** โค้ดสถานะยกเลิกของ BigSeller (bsState — ไม่ขึ้นกับภาษาบัญชี ต่างจาก bsStatusText) */
export const BS_CANCELLED_STATES = ["canceled", "cancelled", "cancel"];

/**
 * หน้ายกเลิกหลังขึ้นรถ — ยังไม่ได้ของคืน (ใช้ทั้งรายการ และตรวจก่อนกด "ได้ของคืนแล้ว")
 * เราตั้ง "ยกเลิกหลังขึ้นรถ" เอง หรือ BigSeller ยกเลิกแล้วแต่ยังไม่ได้เปลี่ยนสถานะเรา (เช่น ตั้ง "มีปัญหา" ไว้) — รถปิดงานแล้ว
 * เทียบโค้ดตรง ๆ (มี index) — ค้นข้อความ contains ต้องอ่านพัสดุทั้งตาราง
 */
export const cancelledAfterPickup: Prisma.ManifestParcelWhereInput = {
  OR: [
    { status: "CANCELLED_AFTER" },
    {
      status: { notIn: ["RETURNED"] },
      bsState: { in: BS_CANCELLED_STATES },
      manifest: { pickups: { some: { pickup: { status: "DONE" } } } },
    },
  ],
};

/** งานตีกลับ — Flash ตีกลับ / เราตั้ง "กำลังตีกลับ" · ยังไม่ได้ของคืน (ไม่ได้ยกเลิก — ยกเลิกนับใน cancelledAfterPickup) */
export const returningBack: Prisma.ManifestParcelWhereInput = {
  status: { notIn: ["RETURNED", "DELIVERED"] },
  OR: [{ status: "RETURNING" }, { flashState: 7 }],
};

/** รอของคืน (หน้า /cancelled · กล่องรับคืน · เช็ค Stock-In) = ยกเลิกหลังขึ้นรถ + งานตีกลับ */
export const awaitingReturn: Prisma.ManifestParcelWhereInput = { OR: [cancelledAfterPickup, returningBack] };

/**
 * แยกงานรอคืน 4 แบบ
 * - back    ตีกลับ — ส่งไม่สำเร็จ Flash ส่งของกลับ
 * - stayed  ยกเลิก · ไม่ได้ไปกับรถ — Flash ไม่เคยสแกนรับ (ไม่พบใน Flash / Flash ยกเลิกงานรับ) ของอยู่ที่ร้าน
 * - went    ยกเลิก · ไปกับรถ — Flash สแกนรับไปแล้ว (ยกเลิกกลางทาง ยังไม่ได้คืน)
 * - other   ยกเลิก · ขนส่งอื่น — ไม่ใช่ Flash (SPX ส่งด่วน / ส่งทันที / J&T …) ที่สแกนปนมาในใบนำจ่าย
 *           ไม่ได้ไปกับรถ Flash และไม่ได้อยู่ในกรง → ตามกับขนส่งนั้นเอง (เดิมนับเป็น "ไปกับรถ" ทำให้ไปหาผิดที่)
 */
export type ReturnKind = "back" | "stayed" | "went" | "other";
export const RETURN_KINDS: { key: ReturnKind; label: string }[] = [
  { key: "back", label: "ตีกลับ" },
  { key: "stayed", label: "ยกเลิก · ไม่ได้ไปกับรถ" },
  { key: "went", label: "ยกเลิก · ไปกับรถ" },
  { key: "other", label: "ยกเลิก · ขนส่งอื่น" },
];
export const RETURN_KIND_LABEL = Object.fromEntries(RETURN_KINDS.map((k) => [k.key, k.label])) as Record<ReturnKind, string>;

/**
 * null = ไม่ใช่งานยกเลิก/ตีกลับ · ใช้ได้กับชิ้นที่รับคืนแล้ว (RETURNED) ด้วย
 * ไม่ได้ไปกับรถ ต้องมีหลักฐานจาก Flash (ถามแล้วไม่พบ / Flash ยกเลิกงานรับ) — ยังไม่เคยถาม Flash นับเป็นไปกับรถ (ต้องตาม)
 */
export function returnKind(p: {
  status: string;
  flashState: number | null;
  flashNotFound?: boolean | null;
  bsState?: string | null;
  shippingMethod?: string | null;
}): ReturnKind | null {
  const isCancelled = p.status === "CANCELLED_AFTER" || p.flashState === 9 || BS_CANCELLED_STATES.includes(p.bsState ?? "");
  if (isCancelled) {
    if (!isFlashParcel(p)) return "other";
    return p.flashState === 9 || (p.flashState == null && p.flashNotFound) ? "stayed" : "went";
  }
  if (p.status === "RETURNING" || p.status === "RETURNED" || p.flashState === 7) return "back";
  return null;
}

/**
 * ยกเลิกแล้ว (ของเรา / Flash / BigSeller) — ชิ้นที่ยกเลิกก่อนส่งให้ Flash จะไม่มีวันอยู่ใน Flash
 * เทียบค่าตรง ๆ ทุกช่อง (มี index) — เดิมค้นข้อความ ILIKE '%cancel%' / LIKE '%ยกเลิก%' ใช้ index ไม่ได้
 * ต้องอ่านพัสดุทั้งตารางทุกครั้งที่นับ (77k แถว 3–12 วินาที)
 */
export const cancelled: Prisma.ManifestParcelWhereInput = {
  OR: [{ status: "CANCELLED_AFTER" }, { flashState: 9 }, { bsState: { in: BS_CANCELLED_STATES } }],
};

/** ใบนำจ่ายที่ขึ้นรถ (ปิดงานแล้ว) ในช่วงวันที่เลือก — ทั้งหมด / ที่รถออกก่อนเส้นตัด "ไม่อัปเดต" */
export type ShippedSets = { ids: string[]; departedBefore: string[] };

/**
 * อ่านใบนำจ่ายที่ขึ้นรถในช่วงก่อน (ตาราง PickupManifest เล็ก ~พันแถว) แล้วกรองพัสดุด้วย manifestId IN (...) ที่มี index
 * เดิมใช้ EXISTS ซ้อนผ่าน Manifest → PickupManifest → Pickup ต่อพัสดุทุกชิ้น — Postgres อ่าน ManifestParcel ทั้งตาราง
 * (128k แถว 254 MB) ทุกครั้งที่นับ 4–16 วินาทีต่อแท็บ × 5 แท็บ = CPU/ดิสก์ของ DB (Nano) เต็มจนล่ม (30 ต.ค. 2026)
 */
export const shippedSets = cache(async (rangeDays: number, staleDays: number): Promise<ShippedSets> => {
  const since = new Date(Date.now() - rangeDays * DAY);
  const cutoff = new Date(Date.now() - staleDays * DAY);
  const inRange = await db.pickupManifest.findMany({
    where: { manifestId: { not: null }, pickup: { status: "DONE", departedAt: { gte: since } } },
    select: { manifestId: true },
    distinct: ["manifestId"],
  });
  const ids = inRange.map((l) => l.manifestId!);
  // รถออกก่อนเส้นตัด — คันไหนก็ได้ของใบนั้น (รวมคันที่ออกก่อนช่วงวันที่เลือก) เหมือนเงื่อนไข relation เดิม
  const before = ids.length
    ? await db.pickupManifest.findMany({
        where: { manifestId: { in: ids }, pickup: { status: "DONE", departedAt: { lt: cutoff } } },
        select: { manifestId: true },
        distinct: ["manifestId"],
      })
    : [];
  return { ids, departedBefore: before.map((l) => l.manifestId!) };
});

/**
 * เงื่อนไขของแต่ละแท็บ
 * @param shipped จาก shippedSets() — ส่งมาเมื่อทำได้ (เร็วกว่ามาก) · ไม่ส่ง = เงื่อนไขแบบ relation เดิม (ลิงก์แชร์เก็บ where แบบนี้)
 */
export function tabWhere(tab: TrackTab, { rangeDays, staleDays }: { rangeDays: number; staleDays: number }, shipped?: ShippedSets): Prisma.ManifestParcelWhereInput {
  const base: Prisma.ManifestParcelWhereInput = shipped ? { manifestId: { in: shipped.ids } } : shippedWithin(rangeDays);
  const cutoff = new Date(Date.now() - staleDays * DAY);
  const departedBeforeCutoff: Prisma.ManifestParcelWhereInput = shipped
    ? { manifestId: { in: shipped.departedBefore } }
    : { manifest: { pickups: { some: { pickup: { status: "DONE", departedAt: { lt: cutoff } } } } } };
  switch (tab) {
    case "cancel":
      return { AND: [base, cancelled, { status: { not: "RETURNED" } }, { returns: { none: {} } }] };
    case "stale":
      return {
        AND: [
          base,
          { status: { notIn: ["DELIVERED", "RETURNED", "CANCELLED_AFTER"] } },
          { OR: [{ flashState: null }, { flashState: { notIn: [5, 7, 9] } }] },
          { NOT: cancelled },
          {
            OR: [
              { flashRoutedAt: { lt: cutoff } },
              // ยังไม่มีความเคลื่อนไหวใน Flash เลย → นับจากเวลารถออก
              { AND: [{ flashRoutedAt: null }, departedBeforeCutoff] },
            ],
          },
        ],
      };
    case "problem":
      return {
        AND: [
          base,
          // Flash ตกค้าง/มีปัญหา/ตีกลับ/ปิดงานผิดปกติ
          { flashState: { in: [4, 6, 7, 8] } },
          // เซ็นรับแล้ว = จบ ไม่ต้องตาม
          { status: { notIn: ["DELIVERED", "RETURNED", "CANCELLED_AFTER"] } },
          { OR: [{ flashState: null }, { flashState: { not: 5 } }] },
          { returns: { none: {} } },
        ],
      };
    case "notfound":
      // ยกเลิกก่อนส่งให้ Flash → ไม่ใช่ "หาย" (อยู่แท็บยกเลิกแทน)
      return { AND: [base, { flashNotFound: true }, { status: { notIn: ["DELIVERED", "RETURNED", "CANCELLED_AFTER"] } }, { NOT: cancelled }] };
    case "all":
      return base;
  }
}

export const TRACK_COUNTS_TAG = "tracking-tab-counts";

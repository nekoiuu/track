"use server";

import { audit, requireUser } from "@/lib/auth";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { sheetsConfigured } from "@/lib/sheets";
import { updateSheetRowsFor } from "./sheets";

/**
 * สถานะเปลี่ยน → อัปเดตแถวที่เคยส่งไป Sheets ตามเอง (เบื้องหลัง หลังตอบหน้าเว็บแล้ว — ไม่ทำให้ปุ่มช้า)
 * รับผลของ refreshFlashStatuses (มี changedIds) หรือ id ตรง ๆ
 */
function syncSheets(r: unknown) {
  const ids = Array.isArray(r) ? (r as string[]) : r && typeof r === "object" && "changedIds" in r ? ((r as { changedIds?: string[] }).changedIds ?? []) : [];
  if (ids.length && sheetsConfigured()) after(() => updateSheetRowsFor(ids).catch((e) => console.warn("[sheets] อัปเดตตามสถานะไม่สำเร็จ:", e)));
}
import { db } from "@/lib/db";
import { fmtWeight, normalizeCode } from "@/lib/format";
import { totalWeight } from "@/lib/products";
import { createManualManifest, expandManifestCode, isFullManifestNo, linkPendingPickupManifests, orphanManifestWhere } from "@/lib/manifests";
import { fetchManifestTrackings, fetchParcelOrderLog, syncManifestStatuses, syncManifests } from "@/lib/bigseller";
import { flashWebCooldown, refreshFlashStatuses } from "@/lib/flash";
import { cageParcels, isFlashParcel, pickedUp } from "@/lib/flash-state";
import { BS_CANCELLED_STATES } from "@/lib/tracking";
import { requirePickupAccess } from "@/lib/pickup-access";
import { ParcelStatus } from "@/generated/prisma/enums";
import type { FormState } from "./pickups";

export type SyncState = { ok: boolean; message: string; errorKind?: string } | undefined;

export async function createManifest(_: FormState, form: FormData): Promise<FormState> {
  const user = await requireUser();
  const no = expandManifestCode(normalizeCode(String(form.get("manifestNo") ?? "")));
  if (!isFullManifestNo(no)) return { error: "ใส่ 4 หลักท้าย หรือเลขใบนำจ่ายเต็ม เช่น MFG963072007" };
  const m = await createManualManifest(no);
  audit(user, "manifest.create", "manifest", m.id, m.manifestNo);
  await linkPendingPickupManifests();
  revalidatePath("/", "layout");
  redirect(`/manifests/${m.id}`);
}

/**
 * ลบใบนำจ่าย + เลขแทร็คกิ้งในใบ + เลขที่จดใบนี้ไว้ในรอบรถ (ไม่งั้น sync ครั้งหน้าจะจับคู่กลับมาเอง)
 * ใบจาก BigSeller ถ้ายังอยู่ในรายการล่าสุด จะถูกดึงกลับมาเมื่อมีคนจดเลขนี้อีก
 * @param redirectTo ส่งเมื่อกดลบจากหน้ารายละเอียดใบ (หน้านั้นจะหายไป)
 */
export async function deleteManifest(id: string, redirectTo?: string) {
  const user = await requireUser();
  const [, m] = await db.$transaction([db.pickupManifest.deleteMany({ where: { manifestId: id } }), db.manifest.delete({ where: { id } })]);
  audit(user, "manifest.delete", "manifest", id, m.manifestNo);
  revalidatePath("/", "layout");
  if (redirectTo) redirect(redirectTo);
}

/** ฟอร์มในหน้าพัสดุ — ตรวจ login ใน editParcel */
export async function updateParcelStatus(id: string, form: FormData) {
  await editParcel(id, String(form.get("status")), String(form.get("statusNote") ?? ""));
}

/** แก้สถานะ + หมายเหตุ จาก popup ในตาราง (เช่น ยกเลิกกลางคันก่อนขึ้นรถ) — จำว่าใครแก้ */
export async function editParcel(id: string, rawStatus: string, rawNote: string): Promise<{ ok?: string; error?: string }> {
  const user = await requireUser();
  const status = rawStatus as ParcelStatus;
  if (!Object.values(ParcelStatus).includes(status)) return { error: "สถานะไม่ถูกต้อง" };
  const note = rawNote.trim().slice(0, 500);
  const p = await db.manifestParcel.update({ where: { id }, data: { status, statusNote: note || null, statusBy: user.name } });
  audit(user, "parcel.status", "parcel", id, `${p.trackingNo} → ${status}${note ? ` · ${note}` : ""}`);
  syncSheets([id]);
  revalidatePath("/", "layout");
  return { ok: `บันทึก ${p.trackingNo} แล้ว` };
}

/** แก้สถานะหลายชิ้นพร้อมกัน (ติ๊กเลือกในตาราง) · note ว่าง = ไม่แตะหมายเหตุเดิม */
export async function editParcels(ids: string[], rawStatus: string, rawNote: string): Promise<{ ok?: string; error?: string }> {
  const user = await requireUser();
  const status = rawStatus as ParcelStatus;
  if (!Object.values(ParcelStatus).includes(status)) return { error: "สถานะไม่ถูกต้อง" };
  const list = [...new Set(ids)].slice(0, 1000);
  if (!list.length) return { error: "ยังไม่ได้เลือกพัสดุ" };
  const note = rawNote.trim().slice(0, 500);
  const r = await db.manifestParcel.updateMany({
    where: { id: { in: list } },
    data: { status, statusBy: user.name, ...(note ? { statusNote: note } : {}) },
  });
  audit(user, "parcel.status", "parcel", null, `${r.count} ชิ้น → ${status}${note ? ` · ${note}` : ""}`);
  syncSheets(list);
  revalidatePath("/", "layout");
  return { ok: `เปลี่ยนสถานะ ${r.count} ชิ้นแล้ว` };
}

export async function runManifestSync(): Promise<SyncState> {
  const user = await requireUser();
  const res = await syncManifests({ fresh: true });
  audit(user, "bigseller.sync", "manifest", null, res.message);
  revalidatePath("/", "layout");
  return { ok: res.ok, message: res.message, errorKind: res.ok ? undefined : res.errorKind };
}

/** ปุ่ม "ดึงเลขแทร็คกิ้งใหม่" ในหน้าใบนำจ่าย */
export async function runTrackingFetch(manifestId: string): Promise<SyncState> {
  const user = await requireUser();
  const t = await fetchManifestTrackings(manifestId, { force: true });
  audit(user, "manifest.fetch", "manifest", manifestId, t.ok ? `${t.count} ชิ้น` : "ไม่สำเร็จ");
  revalidatePath(`/manifests/${manifestId}`);
  const dup = t.duplicates.length ? ` · ซ้ำกับใบอื่น ${t.duplicates.length} ชิ้น` : "";
  return { ok: t.ok, message: t.ok ? `ได้ ${t.count}${t.expected != null ? `/${t.expected}` : ""} ชิ้น${dup}` : t.message };
}

/** ปุ่ม "รีโหลด" ในหน้าพัสดุ — สถานะ + ใครสแกน/พิมพ์ จาก BigSeller */
export async function runParcelOrderLog(parcelId: string): Promise<SyncState> {
  const user = await requireUser();
  const r = await fetchParcelOrderLog(parcelId, { force: true });
  audit(user, "parcel.reload", "parcel", parcelId, r.message);
  revalidatePath(`/parcels/${parcelId}`);
  return { ok: r.ok, message: r.message };
}

/** ปุ่มเช็คกรงรอ BigSeller นานสุดเท่านี้ — เกินแล้วตอบเจ้าหน้าที่ก่อน ดึงต่อเบื้องหลัง */
const CAGE_CHECK_MAX_MS = 15_000;
/** ถาม Flash ต่อครั้งไม่เกินเท่านี้ (10 request · ไม่มีงานเบื้องหลังแย่งโควตาแล้ว ~500 ชิ้น/นาที เหลือพอ) */
const CAGE_FLASH_MAX = 100;
/** รอ Flash นานสุด — เกินแล้วตอบด้วยผล BigSeller ให้ Flash ทำต่อเบื้องหลัง */
const CAGE_FLASH_WAIT_MS = 10_000;

/**
 * ปุ่มเช็คสถานะทีละกรงในหน้ารอบรถ — เฉพาะใบที่คันนี้ยิงลงกรงนั้น (cageId null = ใบที่ไม่ได้ลงกรง)
 * เจ้าหน้าที่ดูได้ว่ากรงไหนยังมีชิ้นที่ยังไม่รับ
 */
export async function runCageFlash(pickupId: string, cageId: string | null, uncheckedOnly = false): Promise<SyncState> {
  const user = await requirePickupAccess(pickupId);
  const pms = await db.pickupManifest.findMany({ where: { pickupId, cageId, manifestId: { not: null } }, select: { manifestId: true } });
  if (!pms.length) return { ok: true, message: "กรงนี้ยังไม่มีใบนำจ่าย" };
  const manifestIds = [...new Set(pms.map((pm) => pm.manifestId!))];

  // BigSeller เป็นหลัก ("จัดส่งแล้ว" = รถรับไปแล้ว) ใช้ได้ทุกขนส่ง รวม SPX
  // Flash เฉพาะพัสดุ Flash ไม่กี่ชิ้นที่ BigSeller ยังไม่ขยับ · นับชุดเดียวกับการ์ดกรง (cageParcels)
  const load = async () => {
    const all = await db.manifestParcel.findMany({
      where: { manifestId: { in: manifestIds } },
      select: { id: true, shippingMethod: true, bsState: true, flashState: true },
    });
    return cageParcels(all).filter((p) => !p.bsState || !BS_CANCELLED_STATES.includes(p.bsState));
  };
  let parcels = await load();
  const notYet = () => parcels.filter((p) => !pickedUp(p));
  const within = <T,>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

  // ชิ้นที่ยืนยันแล้ว (Flash มีสถานะ / BigSeller จัดส่งแล้ว) เก็บไว้แล้ว ไม่ถามซ้ำ — ถามเฉพาะชิ้นที่ยังไม่ยืนยัน
  let pending = notYet();
  const steps: string[] = [];
  if (pending.length) {
    // 1) BigSeller เฉพาะออเดอร์ที่ยังไม่ยืนยัน (ปกติ ~2 วิ) · ช้าผิดปกติไม่ให้ปุ่มค้าง — ดึงต่อเบื้องหลัง
    const sync = syncManifestStatuses(manifestIds, { parcelIds: pending.map((p) => p.id) });
    const bs = await within(sync, CAGE_CHECK_MAX_MS);
    if (!bs) after(sync.catch(() => {}));
    if (bs?.ok) {
      steps.push("BigSeller");
      parcels = await load();
      pending = notYet();
    }

    // 2) BigSeller อัปเดตช้ากว่า Flash (Flash รับแล้วแต่ BigSeller ยังรอรับสินค้าได้หลายนาที)
    //    → ถาม Flash เฉพาะชิ้นที่ยังไม่ยืนยัน (ไม่เกิน CAGE_FLASH_MAX ชิ้น · เกินกดซ้ำได้) · Flash พักอยู่ = ข้าม
    const askFlash = pending.filter(isFlashParcel).map((p) => p.id);
    if (askFlash.length && !flashWebCooldown()) {
      const flash = refreshFlashStatuses({ parcelIds: askFlash.slice(0, CAGE_FLASH_MAX) }, { force: true });
      const fr = await within(flash, CAGE_FLASH_WAIT_MS);
      if (!fr) after(flash.then(syncSheets).catch(() => {}));
      else {
        syncSheets(fr);
        steps.push("Flash");
        parcels = await load();
        pending = notYet();
      }
    }
    if (!steps.length) return { ok: false, message: bs ? "เช็คไม่ได้ — ลองใหม่อีกครั้ง" : "ตอบช้า — รอสักครู่แล้วกดใหม่" };
  }
  const total = parcels.length;
  const left = pending.length;
  const ok = left === 0;
  const message = left ? `รับแล้ว ${total - left}/${total} · ยังไม่รับ ${left}` : `ครบ ${total}/${total} ✓`;

  audit(user, "manifest.statuses", "pickup", pickupId, `กรง ${cageId ?? "ไม่ระบุ"}${uncheckedOnly ? " · เฉพาะที่ยังไม่เช็ค" : ""} · ${steps.join("+") || "ไม่ต้องถาม"} · ${message}`);
  revalidatePath("/", "layout");
  return { ok, message };
}

/**
 * ปุ่ม "ดูน้ำหนักรวม" — ดึงรายการสินค้าในทุกกล่องจาก BigSeller (พร้อมสถานะ ใน request เดียวกัน)
 * แล้วรวม จำนวน × น้ำหนักต่อชิ้น จาก productData/products.json
 */
async function weightMessage(manifestIds: string[]) {
  const parcels = await db.manifestParcel.findMany({ where: { manifestId: { in: manifestIds } }, select: { items: true } });
  const w = totalWeight(parcels);
  return [
    `น้ำหนักรวม ${fmtWeight(w.grams)}`,
    w.missing && `ไม่มีรายการสินค้า ${w.missing} ชิ้น`,
    w.unknown.length && `ไม่รู้น้ำหนัก ${w.unknown.length} SKU`,
  ]
    .filter(Boolean)
    .join(" · ");
}

export async function runManifestWeight(manifestId: string): Promise<SyncState> {
  const user = await requireUser();
  const r = await syncManifestStatuses([manifestId]);
  const message = r.ok ? await weightMessage([manifestId]) : r.message;
  audit(user, "manifest.weight", "manifest", manifestId, message);
  revalidatePath("/", "layout");
  return { ok: r.ok, message };
}

export async function runPickupWeight(pickupId: string): Promise<SyncState> {
  const user = await requirePickupAccess(pickupId);
  const pms = await db.pickupManifest.findMany({ where: { pickupId, manifestId: { not: null } }, select: { manifestId: true } });
  const ids = [...new Set(pms.map((pm) => pm.manifestId!))];
  const r = await syncManifestStatuses(ids);
  const message = r.ok ? await weightMessage(ids) : r.message;
  audit(user, "manifest.weight", "pickup", pickupId, message);
  revalidatePath("/", "layout");
  return { ok: r.ok, message };
}

export async function runLinkPending(): Promise<SyncState> {
  const user = await requireUser();
  const r = await linkPendingPickupManifests();
  audit(user, "manifest.link", "manifest", null, `${r.linked}/${r.pending}`);
  revalidatePath("/", "layout");
  return { ok: true, message: `จับคู่ได้ ${r.linked} จากที่ค้าง ${r.pending}` };
}

/** ปุ่ม "ลบใบที่ไม่มีรถรับ" ในหน้าใบนำจ่าย — เก็บกวาดใบค้างจากการลบรอบรถก่อนหน้า */
export async function runDeleteOrphanManifests() {
  const user = await requireUser();
  const r = await db.manifest.deleteMany({ where: orphanManifestWhere });
  audit(user, "manifest.cleanup", "manifest", null, `ลบใบที่ไม่มีรถรับ ${r.count} ใบ`);
  revalidatePath("/", "layout");
  return { ok: `ลบ ${r.count} ใบแล้ว` };
}

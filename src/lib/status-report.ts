import "server-only";
import { db } from "./db";
import { canCallBigSeller, syncManifestStatuses } from "./bigseller";
import { refreshFlashStatuses } from "./flash";
import { toLocalInput } from "./format";
import { dailyTabName, sheetsConfigured, updateStatusCells, type StatusCell } from "./sheets";
import { STATUS_CAT, statusCat, type StatusCat } from "./status-cat";

export { STATUS_CAT, statusCat, type StatusCat };

/**
 * อัปเดตสถานะพัสดุประจำวัน → ช่องสถานะใน Google Sheets
 *
 * ติดตามเฉพาะชิ้นที่ขึ้นรถไปแล้ว (รอบรถปิดงาน) ภายใน STATUS_TRACK_DAYS วัน และยังไม่จบ
 *   สำเร็จ / ยกเลิก → รายงานครั้งเดียว แล้วเลิกติดตาม (trackingDoneAt)
 *   สถานะไม่ขยับเกิน STATUS_STUCK_DAYS วัน → "ค้าง" รายงานทุกวันจนกว่าจะขยับ
 * เรียกจาก: ตั้งเวลาอัตโนมัติ (instrumentation → /api/track/daily)
 */

const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
export const reportConfig = () => ({
  trackDays: num(process.env.STATUS_TRACK_DAYS, 14),
  stuckDays: num(process.env.STATUS_STUCK_DAYS, 2),
  /** เวลาส่งรายงานอัตโนมัติ (เวลาไทย HH:MM) · "off" = ปิด */
  dailyAt: (process.env.STATUS_DAILY_AT ?? process.env.LINE_DAILY_AT ?? "00:05").trim() || "00:05",
});

const DAY = 86_400_000;
type Row = {
  id: string;
  trackingNo: string;
  orderNo: string | null;
  bsStatusText: string | null;
  cat: StatusCat;
  plate: string | null;
  pickupId: string | null;
  arrivedAt: Date | null;
  departedAt: Date | null;
  sinceDays: number;
};

export type ReportResult = { ok: boolean; message: string; tracked: number };

/** ชิ้นที่ยังติดตามอยู่: ขึ้นรถที่ปิดงานแล้วภายในกี่วัน และยังไม่จบ */
function trackedWhere(trackDays: number) {
  return {
    trackingDoneAt: null,
    manifest: { pickups: { some: { pickup: { status: "DONE" as const, departedAt: { gte: new Date(Date.now() - trackDays * DAY) } } } } },
  };
}

/** @param trigger auto = ตั้งเวลา · manual = เรียกเอง */
export async function runStatusReport({ trigger, by }: { trigger: "auto" | "manual"; by?: string }): Promise<ReportResult> {
  const cfg = reportConfig();
  const run = await db.syncRun.create({ data: { kind: trigger === "auto" ? "daily-report" : "status-report" } });
  const notes: string[] = [];
  try {
    // 1) ดึงสถานะล่าสุดจาก BigSeller (เฉพาะชิ้นที่ยังติดตาม)
    const manifestIds = [
      ...new Set((await db.manifestParcel.findMany({ where: trackedWhere(cfg.trackDays), select: { manifestId: true } })).map((p) => p.manifestId)),
    ];
    if (manifestIds.length) {
      // สถานะขนส่งจากเว็บ Flash (หลัก) — BigSeller ไว้จับยกเลิก
      const flash = await refreshFlashStatuses({ manifestIds }, { staleMinutes: 30 }).catch((e) => ({ ok: false, message: String(e) }));
      if (!flash.ok) notes.push(`เช็ค Flash ไม่ครบ: ${flash.message.split("\n")[0]}`);
      if (await canCallBigSeller()) {
        const r = await syncManifestStatuses(manifestIds, { untrackedOnly: true });
        if (!r.ok) notes.push(`ดึงสถานะไม่ครบ: ${r.message.split("\n")[0]} — ใช้ข้อมูลล่าสุดที่มี`);
      } else notes.push("เชื่อม BigSeller ไม่ได้ — ใช้สถานะล่าสุดที่เคยดึงไว้");
    }

    // 2) อ่านกลับมาจัดกลุ่ม
    const now = Date.now();
    const parcels = await db.manifestParcel.findMany({
      where: trackedWhere(cfg.trackDays),
      orderBy: { trackingNo: "asc" },
      select: {
        id: true,
        trackingNo: true,
        orderNo: true,
        status: true,
        bsState: true,
        bsStatusText: true,
        bsStatusChangedAt: true,
        flashState: true,
        flashStateText: true,
        flashRoutedAt: true,
        createdAt: true,
        manifest: {
          select: {
            pickups: {
              where: { pickup: { status: "DONE" } },
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { pickup: { select: { id: true, plate: true, arrivedAt: true, departedAt: true } } },
            },
          },
        },
      },
    });
    const rows: Row[] = parcels.map((p) => {
      const truck = p.manifest.pickups[0]?.pickup;
      // Flash มีความเคลื่อนไหวล่าสุดเมื่อไหร่ — ไม่มีก็ใช้เวลาสถานะ BigSeller เปลี่ยน
      const since = p.flashRoutedAt ?? p.bsStatusChangedAt ?? truck?.departedAt ?? p.createdAt;
      return {
        id: p.id,
        trackingNo: p.trackingNo,
        orderNo: p.orderNo,
        // ข้อความสถานะที่โชว์ในการ์ด/ชีต — Flash ก่อน
        bsStatusText: p.flashStateText ?? p.bsStatusText,
        cat: statusCat(p),
        plate: truck?.plate ?? null,
        pickupId: truck?.id ?? null,
        arrivedAt: truck?.arrivedAt ?? null,
        departedAt: truck?.departedAt ?? null,
        sinceDays: Math.floor((now - since.getTime()) / DAY),
      };
    });

    const count = Object.fromEntries((Object.keys(STATUS_CAT) as StatusCat[]).map((c) => [c, 0])) as Record<StatusCat, number>;
    for (const r of rows) count[r.cat]++;
    const finished = rows.filter((r) => r.cat === "done" || r.cat === "cancel");
    const stuck = rows
      .filter((r) => r.cat !== "done" && r.cat !== "cancel" && r.sinceDays >= cfg.stuckDays)
      .sort((a, b) => b.sinceDays - a.sinceDays);

    // 3) อัปเดตช่องสถานะใน Sheets (เฉพาะแถวที่เคยส่งไป)
    let sheetNote: string | null = null;
    if (sheetsConfigured()) {
      const cells: StatusCell[] = rows
        .filter((r) => r.arrivedAt)
        .map((r) => ({
          tab: dailyTabName(r.arrivedAt!),
          trackingNo: r.trackingNo,
          value: r.bsStatusText ?? STATUS_CAT[r.cat].label,
          color: STATUS_CAT[r.cat].sheet,
        }));
      try {
        const s = await updateStatusCells(cells);
        sheetNote = `Sheets: อัปเดต ${s.updated} แถว${s.notFound ? ` · ยังไม่อยู่ในชีต ${s.notFound}` : ""}`;
      } catch (e) {
        console.warn("[report] อัปเดต Sheets ไม่สำเร็จ:", e);
        sheetNote = "Sheets: อัปเดตไม่สำเร็จ";
      }
    }

    // 4) สำเร็จ/ยกเลิก → เลิกติดตาม
    if (finished.length) {
      await db.manifestParcel.updateMany({ where: { id: { in: finished.map((r) => r.id) } }, data: { trackingDoneAt: new Date() } });
    }

    const message = [
      `ติดตาม ${rows.length} ชิ้น`,
      (Object.keys(STATUS_CAT) as StatusCat[]).filter((c) => count[c]).map((c) => `${STATUS_CAT[c].label} ${count[c]}`).join(" · "),
      stuck.length && `ค้าง ≥${cfg.stuckDays} วัน ${stuck.length}`,
      sheetNote,
      ...notes,
    ]
      .filter(Boolean)
      .join(" · ");
    await db.syncRun.update({ where: { id: run.id }, data: { ok: true, finishedAt: new Date(), count: rows.length, message: by ? `${message} (โดย ${by})` : message } });
    return { ok: true, message, tracked: rows.length };
  } catch (e) {
    const message = (e as Error).message?.slice(0, 1000) ?? String(e);
    await db.syncRun.update({ where: { id: run.id }, data: { ok: false, finishedAt: new Date(), errorKind: "report", message } });
    return { ok: false, message: `ทำรายงานไม่สำเร็จ: ${message}`, tracked: 0 };
  }
}

/** เวลาทำอัตโนมัติ "HH:MM" · null = ปิด ("off" หรือรูปแบบผิด) */
export function dailyTime(dailyAt = reportConfig().dailyAt) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(dailyAt);
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
}

/** ถึงเวลาส่งรายงานอัตโนมัติของวันนี้แล้ว และวันนี้ยังไม่ได้ส่ง */
export async function dailyReportDue(now = new Date()) {
  const at = dailyTime();
  if (!at) return false;
  const local = toLocalInput(now); // YYYY-MM-DDTHH:mm เวลาไทย
  if (local.slice(11) < at) return false;
  const startOfDay = new Date(`${local.slice(0, 10)}T00:00:00+07:00`);
  const runs = await db.syncRun.findMany({
    where: { kind: "daily-report", startedAt: { gte: startOfDay } },
    orderBy: { startedAt: "desc" },
    select: { ok: true, startedAt: true },
  });
  if (runs.some((r) => r.ok)) return false; // วันนี้ส่งแล้ว
  // ไม่ผ่าน → รอ 1 ชม. ค่อยลองใหม่ (ไม่ยิง BigSeller รัวทุก 5 นาที)
  return !runs[0] || now.getTime() - runs[0].startedAt.getTime() > 3_600_000;
}

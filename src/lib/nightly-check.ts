import "server-only";
import { db } from "./db";
import { dayRange, fmtDate, toLocalInput } from "./format";
import { notify } from "./line";
import { pickupFlashRound } from "./pickup-rounds";

/**
 * เช็คสถานะพัสดุของ "งานเมื่อวาน" อัตโนมัติทุกคืน — แทนการเข้าไปกด "ดึงใหม่ทั้งหมด" ในหน้ารอบรถเอง
 * เช่น ตี 3 วันที่ 28 → ดึงสถานะทุกชิ้นของรถที่เข้ารับวันที่ 27 (ทุกขนส่ง: Flash ก่อน แล้วต่อด้วย SPX / อื่น ๆ ผ่าน BigSeller)
 *
 * ทำงานเหมือนกดปุ่ม "ดึงใหม่ทั้งหมด" — ใช้โค้ดรอบเดียวกัน (lib/pickup-rounds.ts) · ข้ามชิ้นที่จบแล้ว (เซ็นรับ / ตีกลับแล้ว / ยกเลิก)
 * พักระหว่างรอบตามที่ Flash ต้องการ (กันโดนบล็อก) — 6,000 ชิ้นใช้ราว 15–30 นาที จึงแบ่งเป็นหลายครั้ง:
 *   ครั้งละไม่เกิน budgetMs แล้วจำไว้ใน DB (แถว SyncRun ของวันนั้น) ครั้งถัดไปทำต่อจากที่ค้าง
 *
 * ใครเรียก → /api/track/nightly
 *   - instrumentation.ts ทุก 5 นาที ตอนรันเซิร์ฟเวอร์ค้างไว้ (npm start)
 *   - .github/workflows/nightly-check.yml ตอน deploy บน Vercel (เรียกวนจน done)
 *
 * ตั้งค่า (.env)
 *   NIGHTLY_CHECK_AT=03:00     เริ่มได้ตั้งแต่กี่โมง (เวลาไทย) · "off" = ปิด
 *   NIGHTLY_CHECK_MAX_HOURS=8  ทำไม่จบภายในกี่ชั่วโมงนับจากเริ่ม = เลิก (กันวนทั้งวันตอน Flash ล่ม)
 * แจ้ง LINE ตอนเสร็จ: ใส่ nightly ใน LINE_NOTIFY (เช่น LINE_NOTIFY="close,cancelled,cookie,nightly")
 */

const DAY = 86_400_000;
const KIND = "nightly-check";
/** แถวล็อก — กันสองที่ (timer ในเว็บ + cron / หลาย instance) ทำวันเดียวกันพร้อมกัน */
const LOCK_ID = "nightly-check-lock";
/** ไม่ขยับกี่รอบติดกันแล้วหยุดครั้งนี้ (Flash ไม่ตอบ / เน็ตหลุด) — ครั้งหน้าลองใหม่ */
const STUCK_ROUNDS = 2;

export function nightlyConfig() {
  const raw = (process.env.NIGHTLY_CHECK_AT ?? "").trim().toLowerCase();
  const off = raw === "off" || raw === "0";
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  const at = m && Number(m[1]) < 24 && Number(m[2]) < 60 ? `${m[1].padStart(2, "0")}:${m[2]}` : "03:00";
  const hours = Number(process.env.NIGHTLY_CHECK_MAX_HOURS);
  return { enabled: !off, at, maxHours: hours > 0 ? hours : 8 };
}

/** "YYYY-MM-DD" ของเมื่อวานตามเวลาไทย */
export const yesterdayKey = (now = new Date()) => toLocalInput(new Date(dayRange(toLocalInput(now).slice(0, 10)).gte.getTime() - DAY)).slice(0, 10);

/** ถึงเวลาเริ่มของวันนี้แล้วหรือยัง (เวลาไทย) */
const isDue = (at: string, now = new Date()) => toLocalInput(now).slice(11, 16) >= at;

const runId = (date: string) => `${KIND}:${date}`;

export type NightlyResult = {
  /** ทำงานจริงไหม (false = ยังไม่ถึงเวลา / ปิดอยู่ / อีกที่กำลังทำ) */
  ran: boolean;
  /** วันนั้นเสร็จแล้ว (ครบ / ไม่มีงาน / เกินเวลา) — cron หยุดเรียกได้ */
  done: boolean;
  ok: boolean;
  date: string;
  checked: number;
  remaining: number;
  /** ยังไม่เสร็จ: ให้คนเรียกรอเท่านี้ (ms) ก่อนเรียกครั้งถัดไป — พักระหว่างรอบ Flash ข้ามครั้ง (cron ต้องเคารพ) */
  waitMs?: number;
  message: string;
};

/** จองล็อก — ได้ = true · อีกที่ถือล็อกอยู่และยังไม่หมดอายุ = false */
async function claim(leaseMs: number) {
  const now = new Date();
  const got = await db.syncRun.updateMany({ where: { id: LOCK_ID, startedAt: { lte: new Date(now.getTime() - leaseMs) } }, data: { startedAt: now } });
  if (got.count) return true;
  return db.syncRun
    .create({ data: { id: LOCK_ID, kind: LOCK_ID, startedAt: now } })
    .then(() => true)
    .catch(() => false);
}
const release = () => db.syncRun.update({ where: { id: LOCK_ID }, data: { startedAt: new Date(0) } }).catch(() => null);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const minutes = (ms: number) => (ms < 60_000 ? "ไม่ถึง 1 นาที" : `${Math.round(ms / 60_000)} นาที`);

/**
 * ทำต่อ 1 ครั้ง (ไม่เกิน budgetMs) — เรียกซ้ำได้เรื่อย ๆ จนได้ done: true
 * @param date วันที่จะเช็ค (YYYY-MM-DD) · ไม่ใส่ = เมื่อวาน และต้องถึงเวลา NIGHTLY_CHECK_AT แล้ว
 * @param restart เริ่มวันนั้นใหม่ทั้งหมด แม้เคยเสร็จแล้ว (ปุ่มทดสอบ / ?restart=1)
 */
export async function runNightlyCheck({ date, budgetMs = 240_000, restart = false }: { date?: string; budgetMs?: number; restart?: boolean } = {}): Promise<NightlyResult> {
  const cfg = nightlyConfig();
  const target = date ?? yesterdayKey();
  const base = { date: target, checked: 0, remaining: 0 };
  if (!date) {
    if (!cfg.enabled) return { ...base, ran: false, done: false, ok: true, message: "ปิดอยู่ (NIGHTLY_CHECK_AT=off)" };
    if (!isDue(cfg.at)) return { ...base, ran: false, done: false, ok: true, message: `ยังไม่ถึงเวลา ${cfg.at}` };
  }

  const id = runId(target);
  const finished = async () => {
    const row = await db.syncRun.findUnique({ where: { id } });
    return row?.finishedAt ? { ...base, ran: false, done: true, ok: row.ok, checked: row.count, message: row.message ?? "เสร็จแล้ว" } : null;
  };
  // เสร็จแล้ว → ตอบเลยไม่ต้องจองล็อก (timer ถามทุก 5 นาทีทั้งวัน)
  if (!restart) {
    const done = await finished();
    if (done) return done;
  }

  if (!(await claim(budgetMs + 60_000))) return { ...base, ran: false, done: false, ok: true, message: "อีกที่กำลังทำอยู่" };
  try {
    if (restart) await db.syncRun.delete({ where: { id } }).catch(() => null);
    // อ่านใหม่หลังได้ล็อก — อีกที่อาจเพิ่งทำเสร็จระหว่างรอ
    const done = await finished();
    if (done) return done;
    const existing = await db.syncRun.findUnique({ where: { id } });
    // startedAt ของแถววันนั้น = เวลาตัด "ดึงใหม่ทั้งหมด" — ชิ้นที่เช็คหลังเวลานี้แล้วไม่ต้องถามซ้ำ (ทำต่อข้ามครั้งได้)
    const run = existing ?? (await db.syncRun.create({ data: { id, kind: KIND } }));
    const before = run.startedAt.getTime();
    const label = fmtDate(dayRange(target).gte);

    const finish = async (ok: boolean, message: string, total: number) => {
      await db.syncRun.update({ where: { id }, data: { finishedAt: new Date(), ok, message: message.slice(0, 500), count: total } });
      await notify("nightly", `🌙 เช็คสถานะงาน ${label} อัตโนมัติ\n${message}`).catch(() => null);
    };

    // รถทุกคันที่เข้ารับวันนั้น (ทุกคน ไม่ได้แยกเจ้าของ เหมือนแอดมินเปิดหน้ารอบรถ)
    const pms = await db.pickupManifest.findMany({
      where: { manifestId: { not: null }, pickup: { arrivedAt: dayRange(target) } },
      select: { manifestId: true },
    });
    const manifestIds = [...new Set(pms.map((pm) => pm.manifestId!))];
    if (!manifestIds.length) {
      await finish(true, "ไม่มีรถเข้ารับวันนั้น", 0);
      return { ...base, ran: true, done: true, ok: true, message: "ไม่มีรถเข้ารับวันนั้น" };
    }

    const start = Date.now();
    let checked = 0;
    let remaining = Infinity;
    let stuck = 0;
    let complete = false;
    let last = { ok: true, message: "" };
    let waitMs = 0; // ต้องพักก่อนรอบถัดไป (ครั้งหน้า) — คนเรียกต้องรอเท่านี้ ไม่งั้นยิง Flash ติดกันจนโดนบล็อก
    let slowest = 0; // รอบที่นานที่สุดในครั้งนี้ — ใช้กะว่ารอบหน้าจะทันก่อนหมดเวลาของ function ไหม
    for (;;) {
      const t0 = Date.now();
      const r = await pickupFlashRound(manifestIds, before);
      slowest = Math.max(slowest, Date.now() - t0);
      checked += r.checked;
      last = r;
      // BigSeller (SPX) ใช้ไม่ได้ → remaining = 0 แต่ ok = false — ไม่นับว่าครบ
      if (r.remaining === 0) {
        complete = r.ok;
        break;
      }
      stuck = r.remaining >= remaining ? stuck + 1 : 0;
      remaining = r.remaining;
      if (stuck >= STUCK_ROUNDS) break;
      // รอบหน้าทำไม่ทันในครั้งนี้ → จบครั้งนี้ ให้ครั้งหน้าทำต่อ — บอกคนเรียกให้พักก่อน (ช่วงพักไม่ได้เกิดในครั้งนี้)
      if (Date.now() - start + r.waitMs + slowest > budgetMs) {
        waitMs = r.waitMs;
        break;
      }
      await sleep(r.waitMs);
    }

    const total = run.count + checked;
    if (complete) {
      const message = `เช็คครบแล้ว ${total.toLocaleString()} ชิ้น (ใช้เวลา ${minutes(Date.now() - before)})`;
      await finish(true, message, total);
      return { ...base, ran: true, done: true, ok: true, checked, remaining: 0, message };
    }
    await db.syncRun.update({ where: { id }, data: { count: total, ok: last.ok, message: last.message.slice(0, 500) } });
    const left = Number.isFinite(remaining) ? remaining : 0;

    // ทำมานานเกินไปแล้ว (Flash ล่ม / ถูกบล็อกทั้งคืน / cookie BigSeller ตาย) → เลิกวันนั้น ไม่วนทั้งวัน
    if (Date.now() - before > cfg.maxHours * 3_600_000) {
      const message = `ทำไม่ครบใน ${cfg.maxHours} ชม. — เช็คได้ ${total.toLocaleString()} ชิ้น เหลือ ${left.toLocaleString()} · ล่าสุด: ${last.message}`;
      await finish(false, message, total);
      return { ...base, ran: true, done: true, ok: false, checked, remaining: left, message };
    }
    const why = stuck >= STUCK_ROUNDS ? "ไม่ขยับ — ครั้งหน้าลองใหม่" : "ครั้งหน้าทำต่อ";
    // ไม่ขยับ (Flash/BigSeller ไม่ตอบ) → ให้พักนานหน่อยก่อนลองใหม่ ไม่เรียกวนติดกัน
    const pause = stuck >= STUCK_ROUNDS || checked === 0 ? Math.max(waitMs, 120_000) : waitMs;
    return { ...base, ran: true, done: false, ok: last.ok, checked, remaining: left, waitMs: pause, message: `เช็คแล้ว ${checked} · เหลือ ${left} · ${why} · ${last.message}` };
  } finally {
    await release();
  }
}

/**
 * ตั้งเวลาต่ออายุ cookie BigSeller ทุก BIGSELLER_KEEPALIVE_MINUTES นาที (ค่าเริ่มต้น 15, ใส่ 0 = ปิด)
 * ทำงานเมื่อรันเป็นเซิร์ฟเวอร์ค้างไว้ (npm run dev / npm start)
 * ถ้า deploy แบบ serverless (เช่น Vercel) ให้ตั้ง cron เรียก /api/bigseller/keepalive แทน
 */

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  // เครื่อง dev ใช้ DB/cookie ชุดเดียวกับระบบจริง — ตัวตั้งเวลาทำงานเฉพาะบนเซิร์ฟเวอร์จริง (ดู bigSellerBlockedHere)
  if (process.env.NODE_ENV !== "production" && process.env.BIGSELLER_ALLOW_LOCAL?.trim() !== "1") {
    console.log("[timers] เครื่อง dev — ไม่เปิดตัวตั้งเวลา (keep-alive / ตามยกเลิก / Sheets ประจำวัน)");
    return;
  }

  const g = globalThis as unknown as { __bigsellerKeepAlive?: boolean };
  if (g.__bigsellerKeepAlive) return; // dev hot-reload เรียกซ้ำได้
  g.__bigsellerKeepAlive = true;

  startDailyReportTimer();
  startCancelHuntTimer();

  const { keepAlive, KEEPALIVE_MINUTES } = await import("./lib/bigseller-session");
  if (!KEEPALIVE_MINUTES) return;

  const tick = async () => {
    try {
      const r = await keepAlive();
      if (r.ran) console.log(`[bigseller] keep-alive: ${r.ok ? "ok" : `ไม่ผ่าน (${r.errorKind})`}`);
    } catch (e) {
      console.warn("[bigseller] keep-alive พัง:", (e as Error).message);
    }
  };

  setTimeout(tick, 30_000).unref();
  setInterval(tick, KEEPALIVE_MINUTES * 60_000).unref();
}

/**
 * ตามหาของยกเลิก — ดึงออเดอร์ที่ยกเลิกวันนี้จาก BigSeller ทุก CANCEL_HUNT_MINUTES นาที (ค่าเริ่มต้น 5, ใส่ 0 = ปิด)
 * ยิงไปที่ /api/cancels/tick ของตัวเอง → src/lib/cancel-hunt.ts
 */
function startCancelHuntTimer() {
  const raw = process.env.CANCEL_HUNT_MINUTES?.trim();
  if (raw === "0") return;
  const minutes = Number(raw) > 0 ? Number(raw) : 5;
  const g = globalThis as unknown as { __shippedInternalKey?: string };
  g.__shippedInternalKey ??= crypto.randomUUID();

  const tick = async () => {
    const port = process.env.PORT;
    if (!port) return;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/cancels/tick`, { headers: { "x-internal-key": g.__shippedInternalKey! } });
      const r = (await res.json()) as { ran?: boolean; ok?: boolean; message?: string };
      if (r.ran) console.log(`[cancel-hunt] ${r.ok ? "" : "ไม่สำเร็จ — "}${r.message}`);
    } catch (e) {
      console.warn("[cancel-hunt] เรียกดึงยกเลิกไม่สำเร็จ:", (e as Error).message);
    }
  };
  setTimeout(tick, 45_000).unref();
  setInterval(tick, minutes * 60_000).unref();
}

/**
 * อัปเดตสถานะประจำวัน (Sheets + เลิกติดตามชิ้นที่จบแล้ว) — เช็คทุก 5 นาทีว่าถึงเวลา STATUS_DAILY_AT หรือยัง
 * โค้ดใช้โมดูล server-only ที่โหลดในนี้ไม่ได้ เลยยิงไปที่ /api/track/daily ของตัวเอง
 * พร้อมกุญแจภายในที่สุ่มใหม่ทุกครั้งที่เปิดเซิร์ฟเวอร์ (ไม่ต้องตั้ง CRON_SECRET)
 */
function startDailyReportTimer() {
  const g = globalThis as unknown as { __shippedInternalKey?: string };
  g.__shippedInternalKey ??= crypto.randomUUID();

  const tick = async () => {
    const port = process.env.PORT; // Next ใส่ให้หลังเปิดพอร์ตแล้ว
    if (!port) return;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/track/daily`, { headers: { "x-internal-key": g.__shippedInternalKey! } });
      const r = (await res.json()) as { ran?: boolean; ok?: boolean; message?: string };
      if (r.ran) console.log(`[report] อัปเดตสถานะประจำวัน: ${r.ok ? "เสร็จ" : "ไม่สำเร็จ"} — ${r.message}`);
    } catch (e) {
      console.warn("[report] เรียกรายงานประจำวันไม่สำเร็จ:", (e as Error).message);
    }
  };
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}

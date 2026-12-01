# เช็คสถานะงานเมื่อวานอัตโนมัติ (ตี 3) — บันทึกการแก้ไข 28 พ.ย. 2569

## สรุปสั้น

เดิมทุกเช้าต้องเปิดหน้า **รอบรถ** ของเมื่อวาน แล้วกด **"ดึงใหม่ทั้งหมด"** เอง และต้องเปิดหน้าค้างไว้จนเสร็จ
ตอนนี้ระบบทำให้เองทุกคืนตอนตี 3 (เวลาไทย) เช่น ตี 3 วันที่ 28 ระบบจะดึงสถานะพัสดุ **ทุกชิ้นของรถที่เข้ารับวันที่ 27**

- ทำงานเหมือนกดปุ่ม "ดึงใหม่ทั้งหมด" ทุกอย่าง เพราะใช้โค้ดรอบเดียวกัน
  - เช็ค Flash ก่อน แล้วต่อด้วย SPX และขนส่งอื่นผ่าน BigSeller
  - ข้ามชิ้นที่จบแล้ว (เซ็นรับ / ตีกลับแล้ว / ยกเลิก)
  - นับรถทุกคันของวันนั้น ไม่แยกว่าใครเป็นคนเริ่มงาน
- พักระหว่างรอบเท่ากับตอนกดเอง (หน้าเว็บ Flash พักราว 1 นาทีต่อ 400 ชิ้น) จะได้ไม่โดน Flash บล็อก
- **ไม่อัปเดต Google Sheets** เพราะส่วนนี้ยังอัปเดตเองตามปกติ

---

## หลักการทำงาน

```
cron ตี 3 (GitHub Actions)  หรือ  timer ในเว็บ (npm start)
        │
        ▼
GET /api/track/nightly  (ตรวจ CRON_SECRET / กุญแจภายใน)
        │
        ▼
lib/nightly-check.ts → runNightlyCheck()
   ├─ ยังไม่ถึงเวลา / วันนั้นเสร็จแล้ว → ตอบกลับทันที ไม่ทำอะไร
   ├─ จองล็อกใน DB (กันสองที่ทำพร้อมกัน)
   ├─ หาใบนำจ่ายของรถที่เข้ารับเมื่อวาน
   └─ วนรอบ pickupFlashRound() ครั้งละไม่เกิน ~4 นาที
        ├─ ครบ → บันทึกว่าเสร็จ (+ แจ้ง LINE ถ้าเปิดไว้)
        └─ ยังไม่ครบ → จำความคืบหน้าไว้ ครั้งหน้าทำต่อ
```

- **ทำไมต้องแบ่งเป็นหลายครั้ง:** งานวันหนึ่ง ~6,000 ชิ้นใช้เวลาราว 15–30 นาที แต่ function บน Vercel รันได้ครั้งละไม่เกิน 5 นาที
  - ความคืบหน้าเก็บไว้ในตาราง `SyncRun` แถวละ 1 วัน (`id = nightly-check:YYYY-MM-DD`)
  - `startedAt` ของแถวนี้ใช้เป็นเวลาตัด ชิ้นที่เช็คหลังเวลานี้ไปแล้วจะไม่ถูกถามซ้ำ
- **ล็อก:** ใช้แถว `SyncRun` ชื่อ `nightly-check-lock` เป็นตัวล็อก (แบบเดียวกับตามของยกเลิก)
  - timer ในเว็บกับ cron เรียกพร้อมกันได้ ไม่ยิง Flash ซ้ำ
  - ถ้าตัวที่ถือล็อกค้าง ล็อกจะหมดอายุเองใน 5 นาที
- **กันวนไม่จบ:**
  - Flash ไม่ขยับ 2 รอบติดกัน → หยุดครั้งนี้ ครั้งหน้าลองใหม่
  - เกิน `NIGHTLY_CHECK_MAX_HOURS` (ค่าเริ่มต้น 8 ชม.) → เลิกวันนั้น และบันทึกว่าไม่ครบ
- **ถ้า cookie BigSeller ตาย:** ส่วน Flash ยังเช็คได้ครบ (ไม่ต้องใช้ cookie) ที่ค้างจะมีแค่ SPX/ขนส่งอื่น ซึ่งระบบจะลองต่อจนกว่าจะแปะ cookie ใหม่ หรือจนเกินเวลาที่ตั้งไว้

---

## ไฟล์ที่เปลี่ยน

| ไฟล์ | สถานะ | ทำอะไร |
|---|---|---|
| `src/lib/nightly-check.ts` | ใหม่ | ตัวงานตอนกลางคืน: เลือกวัน, ล็อก, วนรอบ, จำความคืบหน้า, แจ้ง LINE |
| `src/lib/pickup-rounds.ts` | ใหม่ | ย้ายโค้ด "ดึงสถานะทีละรอบ" ออกมาจาก `app/actions/manifests.ts` (`pickupFlashRound`, `bigSellerRound`, `roundWaitMs`, `FLASH_ROUND`) ให้ปุ่มกับงานกลางคืนใช้ร่วมกัน |
| `src/app/api/track/nightly/route.ts` | ใหม่ | API ที่ cron / timer เรียก ตรวจ `CRON_SECRET` หรือกุญแจภายใน (เทียบแบบ timing-safe) |
| `src/app/actions/manifests.ts` | แก้ | `refreshPickupsFlash` เหลือแค่ตรวจสิทธิ์ แล้วเรียก `pickupFlashRound` (ปุ่มเดิมทำงานเหมือนเดิม) · `refreshTrackingFlash` import จากไฟล์ใหม่ |
| `src/instrumentation.ts` | แก้ | เพิ่ม `startNightlyCheckTimer()` เรียก API ทุก 5 นาทีตอนรันเซิร์ฟเวอร์ค้างไว้ |
| `src/proxy.ts` | แก้ | ยกเว้น `/api/track/nightly` จากการบังคับ login (API ตรวจกุญแจเอง) |
| `src/lib/line.ts` | แก้ | เพิ่มเหตุการณ์ LINE `nightly` (ปิดไว้เป็นค่าเริ่มต้น) |
| `.env.example` | แก้ | เพิ่มคำอธิบาย `NIGHTLY_CHECK_AT`, `NIGHTLY_CHECK_MAX_HOURS`, `LINE_NOTIFY=…,nightly` |
| `.github/workflows/nightly-check.yml` | ใหม่ | cron ตี 3 บน GitHub Actions เรียก API วนจนได้ `done: true` · ระหว่างครั้งพักตาม `waitMs` ที่ API บอก |

---

## ตั้งค่า (deploy บน Vercel)

1. push ไฟล์ `.github/workflows/nightly-check.yml` (อยู่ในโปรเจกต์แล้ว — ไม่ต้องใช้ตัวใน `Claude outputs/`)
2. เพิ่ม secret ใน GitHub (repo → Settings → Secrets and variables → Actions):
   - `NIGHTLY_CHECK_URL` = `https://<โดเมนของแอป>/api/track/nightly`
   - `CRON_SECRET` = ตัวเดียวกับใน Vercel (ถ้าตั้งไว้สำหรับ keep-alive แล้ว ใช้ตัวเดิมได้)
3. (ไม่บังคับ) ตั้งค่าใน Environment Variables ของ Vercel:

| ตัวแปร | ค่าเริ่มต้น | ความหมาย |
|---|---|---|
| `NIGHTLY_CHECK_AT` | `03:00` | เริ่มได้ตั้งแต่กี่โมง (เวลาไทย) · `off` = ปิด |
| `NIGHTLY_CHECK_MAX_HOURS` | `8` | ทำไม่จบภายในกี่ชั่วโมงแล้วเลิกวันนั้น |
| `LINE_NOTIFY` | `close,cancelled,cookie` | เติม `,nightly` ถ้าอยากให้แจ้ง LINE ตอนเสร็จ |

> เปลี่ยนเวลา: ต้องแก้ทั้ง `NIGHTLY_CHECK_AT` และ cron ใน workflow ให้ตรงกัน (cron ของ GitHub เป็น UTC: `0 20 * * *` = 03:00 ไทย)
> GitHub อาจเลื่อนรอบไปบ้าง 5–30 นาทีช่วงคนใช้เยอะ

**รันเซิร์ฟเวอร์ค้างไว้เอง (`npm start`):** ไม่ต้องใช้ GitHub เพราะ timer ในเว็บทำเองตอนถึงเวลา

---

## ทดสอบ / สั่งเอง

- **ผ่าน GitHub:** แท็บ Actions → *Nightly status check* → *Run workflow* → ใส่วันที่ (ว่าง = เมื่อวาน)
- **ผ่าน curl:**

```bash
# เมื่อวาน (ต้องถึงเวลา NIGHTLY_CHECK_AT แล้ว)
curl -H "Authorization: Bearer $CRON_SECRET" https://<โดเมน>/api/track/nightly

# วันที่ระบุ ไม่ต้องรอเวลา
curl -H "Authorization: Bearer $CRON_SECRET" "https://<โดเมน>/api/track/nightly?date=2026-11-27"

# เริ่มวันนั้นใหม่ทั้งหมด แม้เคยเสร็จแล้ว
curl -H "Authorization: Bearer $CRON_SECRET" "https://<โดเมน>/api/track/nightly?date=2026-11-27&restart=1"
```

คำตอบ: `{ ran, done, ok, date, checked, remaining, waitMs, message }`
- `done: false` = ยังไม่ครบ ให้เรียกซ้ำ **หลังรอ `waitMs`** (workflow ทำให้เอง) — เรียกทันทีจะยิง Flash ติดกันจนโดนบล็อก
- `ran: false` = ยังไม่ถึงเวลา / อีกที่กำลังทำ / เสร็จไปแล้ว

---

## การตรวจสอบที่ทำแล้ว

- `tsc --noEmit` ผ่าน 0 error ทั้งก่อนและหลังแก้
- `eslint` ไม่มี error (มี warning เดิม 1 ตัวใน `install-hint.tsx` ที่ไม่เกี่ยวกับงานนี้)
- เทสต์จำลอง (mock DB / Flash) 6 กรณี ผ่านทั้งหมด:
  - ทำต่อหลายครั้งจนเสร็จ โดยใช้เวลาตัดเดิมตลอด
  - เสร็จแล้วไม่ยิง Flash ซ้ำ และปล่อยล็อกเรียบร้อย
  - `restart` เริ่มวันนั้นใหม่ได้
  - อีกที่ถือล็อกอยู่ → ข้าม
  - Flash ไม่ขยับ → หยุดครั้งนี้ และเกินเวลาแล้วเลิกวันนั้น
  - วันที่ไม่มีรถเข้ารับ → จบทันที · ปิดอยู่ / ยังไม่ถึงเวลา → ไม่ทำอะไร
- เช็คการคำนวณ "เมื่อวาน" ตามเวลาไทย ทั้งช่วงข้ามเดือนและข้ามปี
- **ยังไม่ได้รัน `next build` เต็ม** เพราะเครื่องที่ใช้ทดสอบโหลด Google Fonts ไม่ได้ ควรรัน `npm run build` อีกครั้งก่อน deploy
- ยังไม่ได้ทดสอบกับข้อมูลจริง (Flash / BigSeller / DB จริง) แนะนำให้ลองรันวันที่ย้อนหลังผ่าน Actions สักครั้งก่อน

---

## ข้อสังเกตจากการตรวจโค้ด (ยังไม่ได้แก้)

| ระดับ | เรื่อง | จุดที่เกี่ยวข้อง |
|---|---|---|
| สำคัญ | ปิดใช้บัญชี / รีเซ็ตรหัสแล้ว คนนั้นยังใช้ระบบต่อได้ถึง 14 วัน เพราะ session ไม่เช็ค `active` ใน DB | `lib/session-token.ts`, `lib/auth.ts` |
| สำคัญ | ลายเซ็น webhook ของ Flash ยอมรับแบบที่เซ็นแค่ `mchId` + `nonceStr` (ไม่ครอบ `data`) และไม่กัน nonce ซ้ำ | `lib/flash-open.ts` → `verifyFlashWebhook` |
| สำคัญ | ตัวพักยิง Flash / กันเดารหัส / ล็อก tick เก็บในหน่วยความจำ บน Vercel แต่ละ instance เลยไม่เห็นกัน | `lib/flash.ts`, `app/actions/auth.ts`, `lib/track-tick.ts` |
| ควรตัดสินใจ | staff ทุกคนลบใบนำจ่าย / ลบรถ / เปลี่ยน cookie BigSeller ของร้านได้ | `deleteManifest`, `deleteVehicle`, `updateCookie` |
| เล็ก | ลิงก์แชร์พัสดุรายชิ้นไม่มีวันหมดอายุ และผูกกับ `AUTH_SECRET` | `lib/share.ts` |
| เล็ก | `at` ที่ผิดรูปแบบใน `/api/cancels/received` ได้ `Invalid Date` · มีไฟล์ว่าง `pickups.ts.tmp` · `cn` ใช้ package `cn` ไม่ใช่ `clsx + tailwind-merge` | |

---

## เรื่อง cookie BigSeller หมดอายุ

Claude ไม่ดึง cookie จาก Chrome มากรอกในเว็บแทนผู้ใช้ เพราะเป็นข้อมูล login ของบัญชีร้าน ทางเลือกที่คุยกันไว้:

1. **หาสาเหตุที่ cookie หลุด** — มี `bigseller-keepalive.yml` ต่ออายุทุก 10 นาทีอยู่แล้ว ถ้ายังหลุดอยู่ อาจเป็นเพราะ BigSeller จำกัดอายุ session, มีคน login บัญชีเดียวกันซ้อน หรือมีการกด logout
2. **ส่วนขยาย Chrome ปุ่มเดียว** — อ่าน cookie ของ bigseller.com (รวม HttpOnly) แล้วส่งเข้า Shipped ผ่าน API ที่ต้องใช้กุญแจลับ ผู้ใช้เป็นคนกดเอง (ยังไม่ได้ทำ)

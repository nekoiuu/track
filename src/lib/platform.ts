/**
 * แพลตฟอร์มของพัสดุ — ดูจากรูปแบบเลขออเดอร์ (ใช้ได้ทั้ง server และ client)
 * ใช้ชื่อขนส่งแยกไม่ได้: Flash ส่งของให้ทั้ง TikTok / Shopee / Lazada
 * เทียบกับ platform จริงใน CancelHunt 14,034 ออเดอร์ (10 ธ.ค. 2026): ตรงทั้งหมด ยกเว้น 3 ออเดอร์ที่ไม่เข้ารูปแบบ (= other)
 */
export type Platform = "tiktok" | "shopee" | "lazada" | "other";

export const PLATFORMS: { key: Platform; label: string }[] = [
  { key: "tiktok", label: "TikTok" },
  { key: "shopee", label: "Shopee" },
  { key: "lazada", label: "Lazada" },
  { key: "other", label: "ไม่รู้แพลตฟอร์ม" },
];

export function platformOf(p: { orderNo?: string | null }): Platform {
  const no = p.orderNo?.trim().toUpperCase() ?? "";
  if (/^\d{18}$/.test(no)) return "tiktok"; // 587612345678901234
  if (/^\d{6}[A-Z0-9]{8}$/.test(no)) return "shopee"; // วันที่ 6 หลัก + 8 ตัว เช่น 261209ABCD1234
  if (/^\d{15,16}$/.test(no)) return "lazada"; // 1132123456789012
  return "other";
}

export type PlatformGroup = { key: Platform; count: number; items: { trackingNo: string; shippingMethod: string | null }[] };

/**
 * นับแยกแพลตฟอร์ม (มากก่อน) — กลุ่มใหญ่สุดส่งแค่จำนวน · กลุ่มที่ปนมาส่งเลขไปด้วย ให้หาบนกล่องได้
 */
export function groupByPlatform(parcels: { trackingNo: string; orderNo: string | null; shippingMethod: string | null }[]): PlatformGroup[] {
  const groups = new Map<Platform, PlatformGroup>();
  // ชิ้นเดียวกันอยู่ได้หลายใบ — นับครั้งเดียว
  for (const p of new Map(parcels.map((x) => [x.trackingNo, x])).values()) {
    const key = platformOf(p);
    const g = groups.get(key) ?? { key, count: 0, items: [] };
    g.count++;
    g.items.push({ trackingNo: p.trackingNo, shippingMethod: p.shippingMethod });
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).map((g, i) => (i === 0 ? { ...g, items: [] } : g));
}

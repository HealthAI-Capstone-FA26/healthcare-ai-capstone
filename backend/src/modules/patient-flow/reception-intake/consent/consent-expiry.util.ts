/** Cộng số tháng; nếu tháng đích không có ngày tương ứng thì lấy ngày cuối tháng (31/08 + 6 -> 28/02). */
export function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return result;
}

/** Điều kiện "chưa hết hạn". effectiveTo NULL = consent cũ, không thời hạn. */
export const notExpired = (now = new Date()) => ({
  OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
});

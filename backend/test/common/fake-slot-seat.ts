// Giả lập ngữ nghĩa 2 câu UPDATE của src/common/utils/slot-seat.util.ts cho unit test (mock Prisma).
// Câu SQL thật được kiểm chứng riêng ở test/common/slot-seat.util.integration.spec.ts (Postgres thật).
export interface FakeSlotRow {
  capacity: number;
  bookedCount: number;
  status: string;
}

export function installFakeSlotSeat(prisma: any, slots: Record<string, FakeSlotRow>) {
  prisma.$queryRaw = jest.fn(async (strings: TemplateStringsArray, slotId: string) => {
    const sql = strings.join('?');
    const row = slots[slotId];
    if (!row) return [];
    if (sql.includes("IN ('free', 'full')")) {
      // reserveExtraSlotSeat: giữ được khi free/full, được vượt capacity; full khi chạm/vượt capacity
      if (row.status !== 'free' && row.status !== 'full') return [];
      row.bookedCount += 1;
      if (row.bookedCount >= row.capacity) row.status = 'full';
    } else if (sql.includes('booked_count + 1')) {
      // reserveSlotSeat: chỉ giữ được khi free và còn chỗ
      if (row.status !== 'free' || row.bookedCount >= row.capacity) return [];
      row.bookedCount += 1;
      if (row.bookedCount >= row.capacity) row.status = 'full';
    } else {
      // releaseSlotSeat: không xuống dưới 0, full -> free chỉ khi bookedCount sau giảm < capacity, blocked/cancelled giữ nguyên
      row.bookedCount = Math.max(row.bookedCount - 1, 0);
      if (row.status === 'full' && row.bookedCount < row.capacity) row.status = 'free';
    }
    return [{ slot_id: slotId, booked_count: row.bookedCount, capacity: row.capacity, status: row.status }];
  });
  return slots;
}

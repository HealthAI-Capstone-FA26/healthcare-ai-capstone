import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { releaseSlotSeat, reserveExtraSlotSeat, reserveSlotSeat } from '../../src/common/utils/slot-seat.util';

/**
 * Kiểm chứng câu SQL thật của reserveSlotSeat/releaseSlotSeat trên Postgres, gồm cả đặt đồng thời.
 * CHỈ chạy khi đặt SLOT_SEAT_TEST_DATABASE_URL (một Postgres local/branch riêng — KHÔNG dùng DB demo).
 * Test tự tạo schema riêng `slot_seat_test` với bảng appointment_slots rút gọn (đúng tên cột theo @map) và xoá lại khi xong.
 */
const url = process.env.SLOT_SEAT_TEST_DATABASE_URL;
const maybeDescribe = url ? describe : describe.skip;

maybeDescribe('slot-seat.util (Postgres thật)', () => {
  let prisma: PrismaClient;
  let counter = 0;

  const newSlot = async (capacity: number, bookedCount = 0, status = 'free') => {
    counter += 1;
    const id = `slot-${counter}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO appointment_slots (slot_id, capacity, booked_count, status) VALUES ('${id}', ${capacity}, ${bookedCount}, '${status}')`,
    );
    return id;
  };
  const readSlot = async (id: string) =>
    (await prisma.$queryRawUnsafe<any[]>(`SELECT booked_count, status FROM appointment_slots WHERE slot_id = '${id}'`))[0];

  beforeAll(async () => {
    const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    await admin.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS slot_seat_test');
    await admin.$executeRawUnsafe('DROP TABLE IF EXISTS slot_seat_test.appointment_slots');
    await admin.$executeRawUnsafe(
      'CREATE TABLE slot_seat_test.appointment_slots (slot_id text PRIMARY KEY, capacity int NOT NULL, booked_count int NOT NULL DEFAULT 0, status varchar(20) NOT NULL DEFAULT \'free\')',
    );
    await admin.$disconnect();
    // search_path trỏ vào schema test (qua tham số kết nối) nên câu SQL của util (tên bảng không kèm schema) chạy trên bảng test
    const testUrl = new URL(url!);
    testUrl.searchParams.set('options', '-c search_path=slot_seat_test');
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS slot_seat_test CASCADE');
    await prisma.$disconnect();
  });

  const reserve = (id: string) => prisma.$transaction((tx) => reserveSlotSeat(tx, id));
  const release = (id: string) => prisma.$transaction((tx) => releaseSlotSeat(tx, id));

  it('reserve: tăng bookedCount, còn chỗ thì giữ free', async () => {
    const id = await newSlot(3);
    expect(await reserve(id)).toMatchObject({ bookedCount: 1, capacity: 3, status: 'free' });
  });

  it('reserve: chỗ cuối chuyển full NGAY trong cùng câu lệnh', async () => {
    const id = await newSlot(2, 1);
    expect(await reserve(id)).toMatchObject({ bookedCount: 2, status: 'full' });
    expect(await readSlot(id)).toMatchObject({ booked_count: 2, status: 'full' });
  });

  it('reserve: slot đầy / blocked / cancelled / không tồn tại -> null và không đổi gì', async () => {
    const full = await newSlot(1, 1, 'full');
    const blocked = await newSlot(5, 0, 'blocked');
    const cancelled = await newSlot(5, 0, 'cancelled');
    expect(await reserve(full)).toBeNull();
    expect(await reserve(blocked)).toBeNull();
    expect(await reserve(cancelled)).toBeNull();
    expect(await reserve('khong-co')).toBeNull();
    expect(await readSlot(blocked)).toMatchObject({ booked_count: 0, status: 'blocked' });
  });

  it('reserve đồng thời: 20 người tranh slot còn 1 chỗ -> đúng 1 người được, slot full, bookedCount = capacity', async () => {
    const id = await newSlot(1);
    const results = await Promise.all(Array.from({ length: 20 }, () => reserve(id)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await readSlot(id)).toMatchObject({ booked_count: 1, status: 'full' });
  });

  it('reserve đồng thời: 30 người tranh slot còn 3 chỗ (đã có 7/10) -> đúng 3 người được, không vượt capacity', async () => {
    const id = await newSlot(10, 7);
    const results = await Promise.all(Array.from({ length: 30 }, () => reserve(id)));
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await readSlot(id)).toMatchObject({ booked_count: 10, status: 'full' });
  });

  const reserveExtra = (id: string) => prisma.$transaction((tx) => reserveExtraSlotSeat(tx, id));

  it('reserveExtra: vượt capacity được, giữ full; slot blocked/cancelled -> null', async () => {
    const full = await newSlot(10, 10, 'full');
    const blocked = await newSlot(10, 3, 'blocked');
    const cancelled = await newSlot(10, 3, 'cancelled');
    expect(await reserveExtra(full)).toMatchObject({ bookedCount: 11, capacity: 10, status: 'full' });
    expect(await reserveExtra(blocked)).toBeNull();
    expect(await reserveExtra(cancelled)).toBeNull();
    expect(await readSlot(blocked)).toMatchObject({ booked_count: 3, status: 'blocked' });
  });

  it('release: slot 11/10 trả 1 chỗ -> 10/10 vẫn full; trả tiếp -> 9/10 về free', async () => {
    const id = await newSlot(10, 11, 'full');
    expect(await release(id)).toMatchObject({ bookedCount: 10, status: 'full' });
    expect(await release(id)).toMatchObject({ bookedCount: 9, status: 'free' });
  });

  it('release: giảm bookedCount và đưa full về free', async () => {
    const id = await newSlot(2, 2, 'full');
    expect(await release(id)).toMatchObject({ bookedCount: 1, status: 'free' });
  });

  it('release: không xuống dưới 0, giữ nguyên blocked và cancelled', async () => {
    const zero = await newSlot(2, 0);
    const blocked = await newSlot(2, 1, 'blocked');
    const cancelled = await newSlot(2, 1, 'cancelled');
    expect(await release(zero)).toMatchObject({ bookedCount: 0, status: 'free' });
    expect(await release(blocked)).toMatchObject({ bookedCount: 0, status: 'blocked' });
    expect(await release(cancelled)).toMatchObject({ bookedCount: 0, status: 'cancelled' });
  });

  it('reserve rồi release trả slot về trạng thái ban đầu; transaction rollback thì không để lại dấu vết', async () => {
    const id = await newSlot(1);
    await reserve(id);
    await release(id);
    expect(await readSlot(id)).toMatchObject({ booked_count: 0, status: 'free' });

    await expect(
      prisma.$transaction(async (tx) => {
        await reserveSlotSeat(tx, id);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await readSlot(id)).toMatchObject({ booked_count: 0, status: 'free' });
  });
});

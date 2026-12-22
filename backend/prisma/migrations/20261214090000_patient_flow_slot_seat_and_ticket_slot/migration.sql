-- Patient-flow phase 1: chỗ ngồi theo slot + chứng từ thanh toán + khung giờ của vé walk-in.

-- AlterTable: Appointment
ALTER TABLE "appointments"
  ADD COLUMN "payment_proof_url" VARCHAR(500),
  ADD COLUMN "payment_proof_reason" VARCHAR(500),
  ADD COLUMN "payment_proof_uploaded_at" TIMESTAMP(3),
  ADD COLUMN "seat_counted" BOOLEAN NOT NULL DEFAULT false;

-- Backfill: code cũ đã cộng booked_count cho mọi appointment có slot_id nên đánh dấu seat_counted = true.
-- Ngoại lệ: lịch đã 'cancelled' đã được TRẢ chỗ lúc huỷ (cancel() giảm booked_count nhưng giữ slot_id),
-- nên để false để sau này không bị trả chỗ lần thứ hai.
UPDATE "appointments"
SET "seat_counted" = true
WHERE "slot_id" IS NOT NULL
  AND "status" NOT IN ('cancelled');

-- AlterTable: QueueTicket
ALTER TABLE "queue_tickets" ADD COLUMN "slot_start_time" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "queue_tickets_ticket_date_slot_start_time_status_idx"
  ON "queue_tickets"("ticket_date", "slot_start_time", "status");

/**
 * Bộ nhớ "đã thông báo rồi" theo khoá, có TTL — chống gửi lặp thông báo nguy kịch cho cùng một phát hiện trong văn bản
 * mỗi lần KTV lưu nháp/sửa/ký (detection chạy lại nhiều lần).
 *
 * GIỚI HẠN (cố ý đơn giản, không cần migration): lưu trong BỘ NHỚ TIẾN TRÌNH -> mất khi restart và không dùng chung giữa nhiều
 * instance. Hậu quả tệ nhất là thông báo lặp 1 lần sau restart — chấp nhận được so với bỏ sót. Muốn bền vững: thêm bảng/cột
 * (vd. DiagnosticResultAlert) hoặc Redis SETNX + TTL.
 */
export class TtlKeySet {
    private readonly seen = new Map<string, number>();

    constructor(
        private readonly ttlMs = 24 * 60 * 60 * 1000,
        private readonly maxEntries = 5000,
    ) {}

    /** true nếu khoá MỚI (chưa thấy trong TTL) — đồng thời ghi nhận luôn; false nếu đã thông báo rồi. */
    markIfNew(key: string, now = Date.now()): boolean {
        this.evict(now);
        const at = this.seen.get(key);
        if (at !== undefined && now - at < this.ttlMs) return false;
        this.seen.set(key, now);
        return true;
    }

    /** Gỡ ghi nhận (vd. gửi thông báo thất bại -> cho phép thử lại ở lần detection sau). */
    forget(key: string): void {
        this.seen.delete(key);
    }

    private evict(now: number): void {
        for (const [k, t] of this.seen) {
            if (now - t >= this.ttlMs) this.seen.delete(k);
            else break; // Map giữ thứ tự chèn -> phần còn lại còn hạn
        }
        while (this.seen.size >= this.maxEntries) {
            const oldest = this.seen.keys().next().value as string | undefined;
            if (oldest === undefined) break;
            this.seen.delete(oldest);
        }
    }
}

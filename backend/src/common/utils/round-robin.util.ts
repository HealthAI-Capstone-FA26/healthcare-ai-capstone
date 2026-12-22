/**
 * Chọn ứng viên kế tiếp theo thuật toán Round-Robin vòng tròn dựa trên danh sách ứng viên đã sắp xếp cố định
 * và ID của ứng viên vừa được phân công gần nhất trong ngày.
 *
 * - Nếu chưa có ai được phân công (`lastAssignedId = null`) -> chọn ứng viên đầu tiên.
 * - Nếu ứng viên gần nhất vẫn còn trong danh sách -> chọn ứng viên ngay sau đó (quay vòng về đầu nếu ở cuối).
 * - Nếu ứng viên gần nhất đã nghỉ ca / ngưng hoạt động -> chọn ứng viên đầu tiên có ID lớn hơn `lastAssignedId`,
 *   nếu không có thì quay vòng về ứng viên đầu tiên.
 */
export function pickRoundRobin<T>(
  candidates: readonly T[],
  lastAssignedId: string | null | undefined,
  getId: (item: T) => string,
): T | null {
  if (candidates.length === 0) return null;
  if (!lastAssignedId) return candidates[0];

  const lastIndex = candidates.findIndex((item) => getId(item) === lastAssignedId);
  if (lastIndex >= 0) {
    return candidates[(lastIndex + 1) % candidates.length];
  }

  const nextAfterRemoved = candidates.find((item) => getId(item) > lastAssignedId);
  return nextAfterRemoved ?? candidates[0];
}

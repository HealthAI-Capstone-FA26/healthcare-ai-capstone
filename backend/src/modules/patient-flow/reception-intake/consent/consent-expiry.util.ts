/**
 * Điều kiện "chưa hết hạn" cho Consent.
 * Model Consent không có cột effectiveTo — hiệu lực của consent đi theo ConsentPolicy:
 * policy.effectiveTo NULL = vô thời hạn, ngược lại phải >= thời điểm hiện tại.
 *
 * Trả về dưới dạng AND để có thể spread cạnh `policy: { policyType }` mà không ghi đè nhau.
 */
export const notExpired = (now = new Date()) => ({
  AND: [{ policy: { OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }] } }],
});

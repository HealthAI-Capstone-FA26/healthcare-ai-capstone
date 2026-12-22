export const AI_ANALYSIS_CONSENT_POLICY_TYPE = 'ai_assisted_analysis';
export const AI_TRAINING_CONSENT_POLICY_TYPE = 'ai_model_training';
export const SUPPORTED_CONSENT_POLICY_TYPES = [
  AI_ANALYSIS_CONSENT_POLICY_TYPE,
  AI_TRAINING_CONSENT_POLICY_TYPE,
] as const;
export const CONSENT_VALIDITY_MONTHS = 6;

export function consentExpiresAt(signedAt: Date): Date {
  const expiresAt = new Date(signedAt);
  const originalDay = expiresAt.getUTCDate();
  expiresAt.setUTCDate(1);
  expiresAt.setUTCMonth(expiresAt.getUTCMonth() + CONSENT_VALIDITY_MONTHS);
  const lastDayOfTargetMonth = new Date(
    Date.UTC(expiresAt.getUTCFullYear(), expiresAt.getUTCMonth() + 1, 0),
  ).getUTCDate();
  expiresAt.setUTCDate(Math.min(originalDay, lastDayOfTargetMonth));
  return expiresAt;
}

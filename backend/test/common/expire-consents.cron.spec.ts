import { ExpireConsentsCron } from '../../src/common/cron/expire-consents.cron';
import { consentExpiresAt } from '../../src/common/constants/consent.constants';

describe('Consent expiration', () => {
  it('sets validity to six calendar months and clamps month-end dates', () => {
    expect(consentExpiresAt(new Date('2026-01-31T12:00:00.000Z')).toISOString()).toBe(
      '2026-07-31T12:00:00.000Z',
    );
    expect(consentExpiresAt(new Date('2026-08-31T12:00:00.000Z')).toISOString()).toBe(
      '2027-02-28T12:00:00.000Z',
    );
  });

  it('expires active consents whose expiry timestamp has passed', async () => {
    const prisma = { consent: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) } };
    const cron = new ExpireConsentsCron(prisma as any);
    const now = new Date('2026-12-22T18:00:00.000Z');

    await expect(cron.run(now)).resolves.toEqual({ expiredCount: 2 });
    expect(prisma.consent.updateMany).toHaveBeenCalledWith({
      where: { status: 'active', expiresAt: { lte: now } },
      data: { status: 'expired' },
    });
  });
});

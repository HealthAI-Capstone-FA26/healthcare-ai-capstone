import { PrismaService } from '../../../../../prisma/prisma.service';

/**
 * Gắn thông tin người ký (user đã thực hiện thao tác ký, lưu ở witnessedByUserId) vào từng consent.
 * Query user theo lô để tránh N+1.
 */
export async function attachConsentSigners<T extends { witnessedByUserId: string | null }>(
  prisma: PrismaService,
  consents: T[],
) {
  const userIds = [...new Set(consents.flatMap((c) => (c.witnessedByUserId ? [c.witnessedByUserId] : [])))];
  const users = userIds.length
    ? await prisma.user.findMany({
        where: { userId: { in: userIds } },
        select: {
          userId: true,
          email: true,
          profile: { select: { fullName: true } },
          role: { select: { roleCode: true } },
        },
      })
    : [];

  const signers = new Map(
    users.map((u) => [
      u.userId,
      { userId: u.userId, fullName: u.profile?.fullName || u.email, roleCode: u.role?.roleCode ?? null },
    ]),
  );

  return consents.map((c) => ({
    ...c,
    witnessedByUser: signers.get(c.witnessedByUserId ?? '') ?? null,
  }));
}

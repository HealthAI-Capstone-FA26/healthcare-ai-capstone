import { SecurityConfigService } from '../../../../src/modules/identity-access/auth/security-config/security-config.service';

describe('SecurityConfigService — chỗ extra walk-in', () => {
  let prisma: any;
  let service: SecurityConfigService;
  const row = {
    settingId: 's-1',
    accessTokenTtlMins: 15,
    refreshTokenTtlHours: 8,
    maxSessionHours: 8,
    maxLoginAttempts: 5,
    lockoutDurationMins: 15,
    mfaRequired: true,
    extraSlotCapacity: 5,
    extraSlotBlock: false,
  };

  beforeEach(() => {
    prisma = {
      securitySetting: {
        findFirst: jest.fn(),
        update: jest.fn(async ({ data }: any) => ({ ...row, ...data })),
        create: jest.fn(async ({ data }: any) => ({ ...row, ...data })),
      },
    };
    service = new SecurityConfigService(prisma, { get: jest.fn() } as any);
  });

  it('getConfig trả extraSlotCapacity/extraSlotBlock từ DB; chưa có cấu hình thì mặc định 0 và khoá', async () => {
    prisma.securitySetting.findFirst.mockResolvedValue(row);
    await expect(service.getConfig()).resolves.toMatchObject({ extraSlotCapacity: 5, extraSlotBlock: false });

    prisma.securitySetting.findFirst.mockResolvedValue(null);
    await expect(service.getConfig()).resolves.toMatchObject({ extraSlotCapacity: 0, extraSlotBlock: true });
  });

  it('updateConfig (đã có dòng): đổi k và khoá, field không gửi giữ nguyên', async () => {
    prisma.securitySetting.findFirst.mockResolvedValue(row);

    const res = await service.updateConfig('admin-1', { extraSlotCapacity: 8, extraSlotBlock: true });

    expect(prisma.securitySetting.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ extraSlotCapacity: 8, extraSlotBlock: true, maxLoginAttempts: 5 }) }),
    );
    expect(res).toMatchObject({ extraSlotCapacity: 8, extraSlotBlock: true });

    await service.updateConfig('admin-1', {});
    expect(prisma.securitySetting.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ extraSlotCapacity: 5, extraSlotBlock: false }) }),
    );
  });

  it('updateConfig (chưa có dòng): tạo mới với mặc định 0/khoá, ghi đè bằng field admin gửi', async () => {
    prisma.securitySetting.findFirst.mockResolvedValue(null);

    const res = await service.updateConfig('admin-1', { extraSlotCapacity: 3, extraSlotBlock: false });

    expect(prisma.securitySetting.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ extraSlotCapacity: 3, extraSlotBlock: false }),
    });
    expect(res).toMatchObject({ extraSlotCapacity: 3, extraSlotBlock: false });

    await service.updateConfig('admin-1', {});
    expect(prisma.securitySetting.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ extraSlotCapacity: 0, extraSlotBlock: true }),
    });
  });
});

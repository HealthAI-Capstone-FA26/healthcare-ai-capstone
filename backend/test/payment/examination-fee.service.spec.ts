import { ConflictException, NotFoundException } from '@nestjs/common';
import { ExaminationFeeService } from '../../src/modules/payment/examination-fee/examination-fee.service';

describe('ExaminationFeeService', () => {
  let service: ExaminationFeeService;
  let prisma: {
    examinationFeeCatalog: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
  };

  beforeEach(() => {
    prisma = {
      examinationFeeCatalog: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
    };
    service = new ExaminationFeeService(prisma as any);
  });

  describe('create', () => {
    it('tạo mới mức phí standard thành công khi chưa có bản ghi active cùng loại', async () => {
      prisma.examinationFeeCatalog.findFirst.mockResolvedValue(null);
      prisma.examinationFeeCatalog.findUnique.mockResolvedValue(null);
      prisma.examinationFeeCatalog.create.mockImplementation(async ({ data }) => ({
        feeId: 'fee-1',
        ...data,
      }));

      const result = await service.create({
        feeName: 'Khám Tim mạch ban đầu',
        feeType: 'standard',
        price: 186000,
        isActive: true,
      });

      expect(prisma.examinationFeeCatalog.findFirst).toHaveBeenCalledWith({
        where: { feeType: 'standard', isActive: true },
      });
      expect(result).toMatchObject({
        feeName: 'Khám Tim mạch ban đầu',
        feeType: 'standard',
        price: 186000,
        isActive: true,
      });
      expect(result.feeCode).toMatch(/^PK/);
    });

    it('tạo mới mức phí follow_up thành công ngay cả khi standard đã active', async () => {
      prisma.examinationFeeCatalog.findFirst.mockResolvedValue(null);
      prisma.examinationFeeCatalog.findUnique.mockResolvedValue(null);
      prisma.examinationFeeCatalog.create.mockImplementation(async ({ data }) => ({
        feeId: 'fee-2',
        ...data,
      }));

      const result = await service.create({
        feeName: 'Tái khám Tim mạch',
        feeType: 'follow_up',
        price: 120000,
        isActive: true,
      });

      expect(prisma.examinationFeeCatalog.findFirst).toHaveBeenCalledWith({
        where: { feeType: 'follow_up', isActive: true },
      });
      expect(result).toMatchObject({ feeType: 'follow_up', price: 120000, isActive: true });
    });

    it('ném ConflictException khi tạo mới mức phí active trùng feeType đang hoạt động', async () => {
      prisma.examinationFeeCatalog.findFirst.mockResolvedValue({
        feeId: 'fee-existing',
        feeType: 'standard',
        isActive: true,
      });

      await expect(
        service.create({
          feeName: 'Khám Tim mạch ban đầu mới',
          feeType: 'standard',
          price: 200000,
          isActive: true,
        }),
      ).rejects.toThrow(ConflictException);

      expect(prisma.examinationFeeCatalog.create).not.toHaveBeenCalled();
    });

    it('cho phép tạo mới bản ghi tạm ngưng (isActive = false) không kiểm tra trùng active', async () => {
      prisma.examinationFeeCatalog.findUnique.mockResolvedValue(null);
      prisma.examinationFeeCatalog.create.mockImplementation(async ({ data }) => ({
        feeId: 'fee-draft',
        ...data,
      }));

      const result = await service.create({
        feeName: 'Bảng giá dự kiến quý sau',
        feeType: 'standard',
        price: 220000,
        isActive: false,
      });

      expect(prisma.examinationFeeCatalog.findFirst).not.toHaveBeenCalled();
      expect(result.isActive).toBe(false);
    });
  });

  describe('update', () => {
    it('cập nhật giá của chính bản ghi đang active mà không tự conflict với chính nó', async () => {
      prisma.examinationFeeCatalog.findUnique.mockResolvedValue({
        feeId: 'fee-1',
        feeType: 'standard',
        isActive: true,
        price: 186000,
      });
      prisma.examinationFeeCatalog.findFirst.mockResolvedValue(null);
      prisma.examinationFeeCatalog.update.mockResolvedValue({
        feeId: 'fee-1',
        feeType: 'standard',
        isActive: true,
        price: 200000,
      });

      const result = await service.update('fee-1', { price: 200000 });

      expect(prisma.examinationFeeCatalog.findFirst).toHaveBeenCalledWith({
        where: {
          feeType: 'standard',
          isActive: true,
          feeId: { not: 'fee-1' },
        },
      });
      expect(result.price).toBe(200000);
    });

    it('ném ConflictException khi kích hoạt lại bản ghi tạm ngưng nhưng cùng feeType đã có bản ghi active khác', async () => {
      prisma.examinationFeeCatalog.findUnique.mockResolvedValue({
        feeId: 'fee-b',
        feeType: 'standard',
        isActive: false,
      });
      prisma.examinationFeeCatalog.findFirst.mockResolvedValue({
        feeId: 'fee-a',
        feeType: 'standard',
        isActive: true,
      });

      await expect(service.update('fee-b', { isActive: true })).rejects.toThrow(ConflictException);
      expect(prisma.examinationFeeCatalog.update).not.toHaveBeenCalled();
    });

    it('ném ConflictException khi đổi feeType của bản ghi đang active sang loại đã có bản ghi active khác', async () => {
      prisma.examinationFeeCatalog.findUnique.mockResolvedValue({
        feeId: 'fee-1',
        feeType: 'standard',
        isActive: true,
      });
      prisma.examinationFeeCatalog.findFirst.mockResolvedValue({
        feeId: 'fee-2',
        feeType: 'follow_up',
        isActive: true,
      });

      await expect(service.update('fee-1', { feeType: 'follow_up' })).rejects.toThrow(ConflictException);
      expect(prisma.examinationFeeCatalog.update).not.toHaveBeenCalled();
    });

    it('cho phép tạm ngưng (isActive = false) mà không kiểm tra trùng active', async () => {
      prisma.examinationFeeCatalog.findUnique.mockResolvedValue({
        feeId: 'fee-1',
        feeType: 'standard',
        isActive: true,
      });
      prisma.examinationFeeCatalog.update.mockResolvedValue({
        feeId: 'fee-1',
        feeType: 'standard',
        isActive: false,
      });

      const result = await service.update('fee-1', { isActive: false });

      expect(prisma.examinationFeeCatalog.findFirst).not.toHaveBeenCalled();
      expect(result.isActive).toBe(false);
    });

    it('ném NotFoundException khi feeId không tồn tại', async () => {
      prisma.examinationFeeCatalog.findUnique.mockResolvedValue(null);

      await expect(service.update('fee-missing', { price: 150000 })).rejects.toThrow(NotFoundException);
    });
  });

  describe('findActiveFee', () => {
    it('tìm mức phí active mới nhất đã đến ngày hiệu lực theo đúng feeType', async () => {
      const mockFee = { feeId: 'fee-fu', feeType: 'follow_up', price: 120000, isActive: true };
      prisma.examinationFeeCatalog.findFirst.mockResolvedValue(mockFee);

      const res = await service.findActiveFee('follow_up');

      expect(prisma.examinationFeeCatalog.findFirst).toHaveBeenCalledWith({
        where: {
          feeType: 'follow_up',
          isActive: true,
          effectiveFrom: { lte: expect.any(Date) },
        },
        orderBy: { effectiveFrom: 'desc' },
      });
      expect(res).toEqual(mockFee);
    });
  });
});

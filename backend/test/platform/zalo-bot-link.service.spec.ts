import {
  ZaloBotLinkService,
  extractPhoneAndIdentity,
} from '../../src/modules/platform/notification/zalo-bot-link.service';

describe('ZaloBotLinkService (liên kết Zalo bằng SĐT + CCCD/CMND)', () => {
  let service: ZaloBotLinkService;
  let prisma: any;
  let sender: any;

  beforeEach(() => {
    prisma = {
      patient: { findMany: jest.fn() },
      patientZaloLink: { upsert: jest.fn() },
    };
    sender = { sendText: jest.fn().mockResolvedValue(undefined) };
    service = new ZaloBotLinkService(prisma, sender);
  });

  describe('extractPhoneAndIdentity', () => {
    it('tách được SĐT trước, CCCD 12 số sau', () => {
      expect(extractPhoneAndIdentity('0912345678 079090001234')).toEqual({
        phone: '0912345678',
        identityNumber: '079090001234',
      });
    });

    it('tách được CCCD 12 số (bắt đầu bằng 0) trước, SĐT sau mà không nhận nhầm', () => {
      expect(extractPhoneAndIdentity('079090001234 0912345678')).toEqual({
        phone: '0912345678',
        identityNumber: '079090001234',
      });
    });

    it('tách được dạng có nhãn và dấu cách: "sdt 0912 345 678 cccd 079090001234"', () => {
      expect(extractPhoneAndIdentity('sdt 0912 345 678 cccd 079090001234')).toEqual({
        phone: '0912345678',
        identityNumber: '079090001234',
      });
    });

    it('tách được SĐT +84 kèm CMND 9 số', () => {
      expect(extractPhoneAndIdentity('+84912345678 201234567')).toEqual({
        phone: '0912345678',
        identityNumber: '201234567',
      });
    });

    it('chỉ có SĐT (thiếu CCCD) -> identityNumber = null', () => {
      expect(extractPhoneAndIdentity('0912345678')).toEqual({
        phone: '0912345678',
        identityNumber: null,
      });
    });

    it('chỉ có CCCD (thiếu SĐT) -> phone = null', () => {
      expect(extractPhoneAndIdentity('079090001234')).toEqual({
        phone: null,
        identityNumber: '079090001234',
      });
    });
  });

  describe('handleIncomingText', () => {
    it('chỉ nhắn SĐT (thiếu CCCD) -> hướng dẫn nhập cả 2, không truy vấn/liên kết DB', async () => {
      await service.handleIncomingText('chat-1', '0912345678');

      expect(prisma.patient.findMany).not.toHaveBeenCalled();
      expect(prisma.patientZaloLink.upsert).not.toHaveBeenCalled();
      expect(sender.sendText).toHaveBeenCalledWith(
        'chat-1',
        expect.stringContaining('CẢ số điện thoại VÀ số CCCD/CMND'),
      );
    });

    it('SĐT và CCCD không khớp hồ sơ chính thức (hoặc hồ sơ còn draft) -> báo không tìm thấy, không liên kết', async () => {
      prisma.patient.findMany.mockResolvedValue([]);

      await service.handleIncomingText('chat-1', '0912345678 079090009999');

      expect(prisma.patient.findMany).toHaveBeenCalledWith({
        where: {
          phoneNumber: { in: ['0912345678', '+84912345678', '84912345678'] },
          identityNumber: '079090009999',
          isActive: true,
          status: 'main',
        },
        select: { patientId: true, fullName: true },
      });
      expect(prisma.patientZaloLink.upsert).not.toHaveBeenCalled();
      expect(sender.sendText).toHaveBeenCalledWith(
        'chat-1',
        expect.stringContaining('Không tìm thấy hồ sơ bệnh nhân chính thức khớp với số điện thoại và số CCCD/CMND'),
      );
    });

    it('SĐT và CCCD khớp hồ sơ active -> lưu PatientZaloLink và báo thành công', async () => {
      prisma.patient.findMany.mockResolvedValue([{ patientId: 'pat-1', fullName: 'Nguyễn Văn A' }]);

      await service.handleIncomingText('chat-1', 'sdt 0912345678 cccd 079090001234');

      expect(prisma.patientZaloLink.upsert).toHaveBeenCalledWith({
        where: { patientId: 'pat-1' },
        create: { patientId: 'pat-1', chatId: 'chat-1' },
        update: { chatId: 'chat-1', linkedAt: expect.any(Date) },
      });
      expect(sender.sendText).toHaveBeenCalledWith(
        'chat-1',
        expect.stringContaining('Liên kết thành công cho: Nguyễn Văn A'),
      );
    });
  });
});

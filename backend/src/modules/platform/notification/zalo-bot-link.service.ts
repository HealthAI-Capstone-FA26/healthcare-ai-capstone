import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { ZaloOaSender } from './zalo-oa.sender';

/** Chuẩn hoá SĐT VN về dạng 0xxxxxxxxx; trả null nếu không giống SĐT. */
export function normalizeVnPhone(input: string): string | null {
  let digits = input.replace(/[\s.\-()]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (!/^\d{9,12}$/.test(digits)) return null;
  if (digits.startsWith('84')) digits = '0' + digits.slice(2);
  return /^0\d{9}$/.test(digits) ? digits : null;
}

/** Tìm SĐT VN trong câu, ví dụ "sdt 0949 730 930" -> 0949730930 (không khớp nhầm vào tiền tố của CCCD 12 số). */
export function extractVnPhone(input: string): string | null {
  const m = input.match(/(?<!\d)(?:\+?84|0)(?:[\s.\-]?\d){8,9}(?!\d)/);
  return m ? normalizeVnPhone(m[0]) : null;
}

/**
 * Tách đồng thời SĐT VN và số CCCD/CMND (identityNumber) từ tin nhắn Zalo.
 * Hỗ trợ nhiều cách nhập:
 *  - "0912345678 079090001234"
 *  - "079090001234 0912345678"
 *  - "sdt 0912 345 678 cccd 079090001234"
 *  - "+84912345678 201234567" (CMND 9 số)
 */
export function extractPhoneAndIdentity(input: string): {
  phone: string | null;
  identityNumber: string | null;
} {
  let remaining = input;
  let identityNumber: string | null = null;

  // 1. Ưu tiên khớp CCCD/CMND có nhãn rõ ràng (vd: "cccd 079090001234", "cmnd: 201234567", "cccd 079 090 001 234")
  const labeledIdMatch = remaining.match(
    /(?:cccd|cmnd|căn\s*cước|định\s*danh|identity)\s*[:=\-]?\s*([0-9A-Za-z](?:[\s.\-]?[0-9A-Za-z]){8,19})(?![0-9A-Za-z])/i,
  );
  if (labeledIdMatch) {
    const cleaned = labeledIdMatch[1].replace(/[\s.\-]/g, '');
    if (/^[0-9A-Za-z]{9,20}$/.test(cleaned)) {
      identityNumber = cleaned;
      remaining = remaining.replace(labeledIdMatch[0], ' ');
    }
  }

  // 2. Nếu chưa có nhãn -> tìm chuỗi CCCD 12 chữ số hoặc CMND 9 chữ số độc lập (không trùng độ dài 10 chữ số của SĐT)
  if (!identityNumber) {
    const standaloneIdMatch = remaining.match(/(?<!\d)(\d{12}|\d{9})(?!\d)/);
    if (standaloneIdMatch) {
      identityNumber = standaloneIdMatch[1];
      remaining = remaining.replace(standaloneIdMatch[0], ' ');
    }
  }

  // 3. Tách SĐT VN từ phần còn lại (đã loại CCCD/CMND nên không bị khớp nhầm)
  const phone = extractVnPhone(remaining);

  return { phone, identityNumber };
}

/**
 * Liên kết bệnh nhân với Zalo Bot: bệnh nhân nhắn SĐT + số CCCD/CMND đã đăng ký cho bot ->
 * đối chiếu khớp cả 2 thông tin trên hồ sơ Patient rồi mới lưu chat_id vào PatientZaloLink.
 */
@Injectable()
export class ZaloBotLinkService {
  private readonly logger = new Logger(ZaloBotLinkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: ZaloOaSender,
  ) {}

  async handleIncomingText(chatId: string, text: string): Promise<void> {
    const { phone, identityNumber } = extractPhoneAndIdentity(text);
    if (!phone || !identityNumber) {
      await this.reply(
        chatId,
        'Xin chào! Để liên kết nhận phiếu khám qua Zalo, vui lòng nhắn CẢ số điện thoại VÀ số CCCD/CMND đã đăng ký với bệnh viện (ví dụ: 0912345678 079090001234).',
      );
      return;
    }

    const variants = [phone, `+84${phone.slice(1)}`, `84${phone.slice(1)}`];
    const patients = await this.prisma.patient.findMany({
      where: {
        phoneNumber: { in: variants },
        identityNumber,
        isActive: true,
        status: 'main',
      },
      select: { patientId: true, fullName: true },
    });
    if (patients.length === 0) {
      await this.reply(
        chatId,
        'Không tìm thấy hồ sơ bệnh nhân chính thức khớp với số điện thoại và số CCCD/CMND này. Nếu hồ sơ của bạn chưa được xác nhận (nháp), vui lòng liên hệ quầy tiếp đón.',
      );
      return;
    }

    for (const p of patients) {
      await this.prisma.patientZaloLink.upsert({
        where: { patientId: p.patientId },
        create: { patientId: p.patientId, chatId },
        update: { chatId, linkedAt: new Date() },
      });
    }
    this.logger.log(`Đã liên kết ${patients.length} hồ sơ với Zalo chat ${chatId}`);
    await this.reply(
      chatId,
      `Liên kết thành công cho: ${patients.map((p) => p.fullName).join(', ')}. Bạn sẽ nhận phiếu khám qua Zalo này.`,
    );
  }

  async handleUnsupported(chatId: string): Promise<void> {
    await this.reply(
      chatId,
      'Zalo không chuyển được tin dạng danh thiếp. Vui lòng nhắn số điện thoại và số CCCD/CMND kèm chữ, ví dụ: sdt 0912345678 cccd 079090001234',
    );
  }

  private async reply(chatId: string, text: string) {
    try {
      await this.sender.sendText(chatId, text);
    } catch (err) {
      this.logger.warn(`Không gửi được tin phản hồi Zalo Bot: ${err}`);
    }
  }
}

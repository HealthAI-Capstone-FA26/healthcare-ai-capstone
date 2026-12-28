import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';

// Brevo Transactional Email API (HTTPS) — thay cho SMTP/nodemailer
const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly apiKey: string;
  private readonly sender: { email: string; name?: string };

  constructor(private readonly configService: ConfigService) {
    // API key lấy ở Brevo: SMTP & API > API Keys
    this.apiKey = this.configService.getOrThrow<string>('BREVO_API_KEY');
    // Sender phải là email/domain đã được verify trong Brevo
    this.sender = {
      email: this.configService.getOrThrow<string>('MAIL_FROM_EMAIL'),
      name: this.configService.get<string>('MAIL_FROM_NAME') || undefined,
    };
  }

  /** Gửi mail qua Brevo API — dùng chung cho mọi loại mail bên dưới. */
  private async send(
    to: string,
    subject: string,
    html: string,
    text?: string,
    attachment?: { name: string; content: string }, // content: base64
  ): Promise<void> {
    try {
      await axios.post(
        BREVO_SEND_URL,
        {
          sender: this.sender,
          to: [{ email: to }],
          subject,
          htmlContent: html,
          ...(text ? { textContent: text } : {}),
          ...(attachment ? { attachment: [attachment] } : {}),
        },
        {
          headers: { 'api-key': this.apiKey, 'content-type': 'application/json', accept: 'application/json' },
          timeout: 15000,
        },
      );
    } catch (err) {
      // Log chi tiết lỗi từ Brevo (vd: sender chưa verify, key sai) rồi ném lại để caller xử lý như trước
      const detail = axios.isAxiosError(err) ? JSON.stringify(err.response?.data ?? err.message) : String(err);
      this.logger.error(`Gửi mail qua Brevo tới ${to} thất bại: ${detail}`);
      throw err;
    }
  }

  async sendOtpMail(to: string, otp: string): Promise<void> {
    const expiresMinutes = this.configService.get<string>('OTP_EXPIRES_MINUTES') ?? '5';

    await this.send(
      to,
      'Mã xác thực đăng ký tài khoản',
      `
        <p>Xin chào,</p>
        <p>Mã OTP xác thực đăng ký tài khoản của bạn là:</p>
        <h2 style="letter-spacing: 4px;">${otp}</h2>
        <p>Mã có hiệu lực trong ${expiresMinutes} phút. Vui lòng không chia sẻ mã này cho bất kỳ ai.</p>
      `,
    );

    this.logger.log(`Đã gửi OTP đăng ký tới ${to}`);
  }

  async sendLoginOtpMail(to: string, otp: string): Promise<void> {
    const expiresMinutes = this.configService.get<string>('OTP_EXPIRES_MINUTES') ?? '5';

    await this.send(
      to,
      'Mã xác thực đăng nhập (MFA)',
      `
        <p>Xin chào,</p>
        <p>Mã OTP xác thực đăng nhập của bạn là:</p>
        <h2 style="letter-spacing: 4px;">${otp}</h2>
        <p>Mã có hiệu lực trong ${expiresMinutes} phút. Nếu không phải bạn đăng nhập, vui lòng đổi mật khẩu ngay.</p>
      `,
    );

    this.logger.log(`Đã gửi OTP đăng nhập tới ${to}`);
  }

  async sendGuestAppointmentOtpMail(to: string, otp: string): Promise<void> {
    const expiresMinutes = this.configService.get<string>('OTP_EXPIRES_MINUTES') ?? '5';

    await this.send(
      to,
      'Mã xác thực đặt lịch khám',
      `
        <p>Xin chào,</p>
        <p>Mã OTP xác thực đặt lịch khám của bạn là:</p>
        <h2 style="letter-spacing: 4px;">${otp}</h2>
        <p>Mã có hiệu lực trong ${expiresMinutes} phút. Vui lòng không chia sẻ mã này cho bất kỳ ai.</p>
      `,
    );

    this.logger.log(`Đã gửi OTP đặt lịch guest tới ${to}`);
  }

  async sendPasswordResetOtpMail(to: string, otp: string): Promise<void> {
    const expiresMinutes = this.configService.get<string>('OTP_EXPIRES_MINUTES') ?? '5';

    await this.send(
      to,
      'Mã xác thực đặt lại mật khẩu',
      `
        <p>Xin chào,</p>
        <p>Mã OTP đặt lại mật khẩu của bạn là:</p>
        <h2 style="letter-spacing: 4px;">${otp}</h2>
        <p>Mã có hiệu lực trong ${expiresMinutes} phút. Nếu không phải bạn yêu cầu, vui lòng bỏ qua email này.</p>
      `,
    );

    this.logger.log(`Đã gửi OTP đặt lại mật khẩu tới ${to}`);
  }

  /** Email thông báo nghiệp vụ (worker thông báo SE07 gọi): nội dung text thuần, được escape HTML. */
  async sendPlainMail(to: string, subject: string, text: string): Promise<void> {
    const escaped = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\n/g, '<br/>');

    await this.send(to, subject, `<p>${escaped}</p>`, text);
    this.logger.log(`Đã gửi email thông báo tới ${to}`);
  }

  /**
   * Gửi email hướng dẫn bệnh nhân chưa có tài khoản tự đăng ký và liên kết hồ sơ cũ.
   * Không chứa thông tin cá nhân hay y tế nhạy cảm của bệnh nhân để đảm bảo bảo mật.
   */
  async sendPatientPortalGuideMail(to: string): Promise<void> {
    const baseUrl = (this.configService.get<string>('FRONTEND_URL') ?? 'https://www.4am.website').replace(/\/$/, '');
    const registerUrl = `${baseUrl}/register`;
    const loginUrl = `${baseUrl}/login`;
    // Link tải ứng dụng Android (APK) — có thể đổi bằng biến môi trường ANDROID_APP_URL.
    const androidAppUrl =
      this.configService.get<string>('ANDROID_APP_URL') ??
      'https://drive.google.com/file/d/1RXhxrv0F3I_AsPgYgGPNVmRnuvg3SKDI/view?usp=drive_link';

    await this.send(
      to,
      'Hướng dẫn truy cập phần mềm, đăng ký tài khoản & liên kết hồ sơ bệnh nhân',
      `
        <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1e293b; max-width: 600px;">
          <p>Xin chào Quý khách,</p>
          <p>Cảm ơn Quý khách đã đến thăm khám tại phòng khám. Để thuận tiện cho việc đặt lịch khám trực tuyến và theo dõi lịch sử khám bệnh, đơn thuốc về sau, Quý khách có thể truy cập phần mềm theo một trong hai cách dưới đây:</p>

          <h2 style="color: #0b3c8f; margin-bottom: 6px;">Cách 1: Dùng ứng dụng di động trên điện thoại Android</h2>
          <p style="margin-top: 0;">
            Nếu Quý khách sử dụng điện thoại <strong>Android</strong>, vui lòng tải và cài đặt ứng dụng tại đường dẫn:<br/>
            <a href="${androidAppUrl}" style="display: inline-block; margin: 8px 0; padding: 10px 18px; background: #16a34a; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: bold;">
              Tải ứng dụng Android
            </a><br/>
            <span style="font-size: 13px; color: #475569;">Hoặc mở đường dẫn: ${androidAppUrl}</span>
          </p>
          <p style="font-size: 13px; color: #475569;">
            Lưu ý: khi cài đặt tệp ứng dụng từ ngoài cửa hàng, điện thoại có thể yêu cầu cho phép "Cài đặt ứng dụng không rõ nguồn gốc". Sau khi cài đặt, Quý khách mở ứng dụng để đăng ký tài khoản và liên kết hồ sơ bệnh nhân.
          </p>

          <h2 style="color: #0b3c8f; margin-bottom: 6px;">Cách 2: Dùng trình duyệt web (nếu không dùng điện thoại Android)</h2>
          <p style="margin-top: 0;">Nếu Quý khách sử dụng thiết bị không chạy hệ điều hành Android (iPhone, máy tính...), vui lòng thực hiện theo 2 bước dưới đây:</p>

          <h3 style="color: #0b3c8f; margin-bottom: 6px;">Bước 1: Đăng ký tài khoản bệnh nhân</h3>
          <p style="margin-top: 0;">
            Truy cập đường dẫn đăng ký:<br/>
            <a href="${registerUrl}" style="display: inline-block; margin: 8px 0; padding: 10px 18px; background: #0b3c8f; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: bold;">
              Đăng ký tài khoản ngay
            </a><br/>
            <span style="font-size: 13px; color: #475569;">Hoặc mở trình duyệt và truy cập: ${registerUrl}</span>
          </p>
          <p>Điền Họ tên, Email, Số điện thoại, Mật khẩu và nhập mã OTP được gửi về email để kích hoạt tài khoản.</p>

          <h3 style="color: #0b3c8f; margin-bottom: 6px;">Bước 2: Liên kết với hồ sơ bệnh nhân đã có</h3>
          <ol style="padding-left: 20px; margin-top: 0;">
            <li>Đăng nhập vào hệ thống tại: <a href="${loginUrl}">${loginUrl}</a></li>
            <li>Vào mục <strong>Hồ sơ bệnh nhân</strong> và chọn <strong>Tra cứu &amp; Liên kết hồ sơ</strong>.</li>
            <li>Nhập <strong>Số CCCD / Số BHYT / Số điện thoại</strong> đã sử dụng khi đăng ký khám tại quầy để liên kết hồ sơ vào tài khoản của Quý khách.</li>
          </ol>

          <p style="font-size: 13px; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 12px; margin-top: 20px;">
            Lưu ý: Vì lý do bảo mật thông tin y tế, email này không đính kèm thông tin hồ sơ cá nhân của Quý khách. Nếu Quý khách đã có tài khoản trước đó, vui lòng bỏ qua email này.
          </p>
        </div>
      `,
    );

    this.logger.log(`Đã gửi email hướng dẫn đăng ký & liên kết hồ sơ tới ${to}`);
  }

  /**
   * Gửi email giấy hẹn + hoá đơn sau khi lịch online đã thanh toán (dùng chung cho Guest và Bệnh nhân có tài khoản).
   * Giao diện bảng thông báo đồng bộ với modal "Đăng ký khám thành công" trên web.
   */
  async sendOnlineBookingSuccessMail(params: {
    to: string;
    appointmentCode: string;
    patientName: string;
    patientSubLabel?: string; // SĐT (với Guest) hoặc Mã BN (với Patient có tài khoản)
    doctorName: string;
    slotStartTime: Date;
    slotEndTime: Date;
    reasonForVisit?: string | null;
    isGuest?: boolean;
    invoiceCode: string;
    paidAmount: number;
    attachment?: { name: string; content: string };
  }): Promise<void> {
    const esc = (s: string) =>
      s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const startTimeStr = params.slotStartTime.toLocaleTimeString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
    });
    const endTimeStr = params.slotEndTime.toLocaleTimeString('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
    });
    const dateStr = params.slotStartTime.toLocaleDateString('vi-VN', {
      weekday: 'long',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: 'UTC',
    });

    const customerDisplay = params.patientSubLabel
      ? `${esc(params.patientName)} (${esc(params.patientSubLabel)})`
      : esc(params.patientName);

    const reasonRow = params.reasonForVisit?.trim()
      ? `
        <tr>
          <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #bfdbfe; font-size: 13px;">Lý do khám:</td>
          <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #ffffff; font-weight: 700; font-size: 13px; text-align: right;">${esc(params.reasonForVisit.trim())}</td>
        </tr>
      `
      : '';

    const html = `
      <div style="font-family: Arial, Helvetica, sans-serif; background-color: #f1f5f9; padding: 24px 12px;">
        <div style="max-width: 560px; margin: 0 auto; background: linear-gradient(180deg, #2563eb 0%, #1d4ed8 55%, #0b3c8f 100%); background-color: #0b3c8f; border-radius: 24px; overflow: hidden; box-shadow: 0 10px 25px rgba(11, 60, 143, 0.25); color: #ffffff;">
          
          <!-- Header -->
          <div style="background-color: #0b3c8f; padding: 16px 24px; text-align: center; border-bottom: 1px solid rgba(255,255,255,0.15);">
            <div style="font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: #dbeafe;">
              Phòng Khám Chuyên Khoa Tim Mạch 4AM · Đăng Ký Khám Trực Tuyến
            </div>
          </div>

          <!-- Body -->
          <div style="padding: 28px 24px; text-align: center;">
            <div style="width: 56px; height: 56px; line-height: 56px; border-radius: 999px; background-color: rgba(255,255,255,0.12); border: 1px solid rgba(255,255,255,0.25); margin: 0 auto 16px auto; font-size: 28px; color: #facc15; font-weight: bold;">
              ✓
            </div>

            <h2 style="margin: 0 0 6px 0; font-size: 20px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #ffffff;">
              Đăng ký khám thành công
            </h2>
            <p style="margin: 0; font-size: 13px; color: #dbeafe;">
              Mã số lịch hẹn của bạn là:
            </p>
            <div style="margin: 8px 0 20px 0; font-family: 'Courier New', Courier, monospace; font-size: 24px; font-weight: 800; color: #facc15; letter-spacing: 2px;">
              ${esc(params.appointmentCode)}
            </div>

            <!-- Info Table Card -->
            <div style="background-color: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.18); border-radius: 16px; padding: 16px 20px; text-align: left; margin-bottom: 18px;">
              <table style="width: 100%; border-collapse: collapse;">
                <tr>
                  <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #bfdbfe; font-size: 13px;">
                    ${params.isGuest ? 'Khách hàng:' : 'Bệnh nhân:'}
                  </td>
                  <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #ffffff; font-weight: 700; font-size: 13px; text-align: right;">
                    ${customerDisplay}
                  </td>
                </tr>
                <tr>
                  <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #bfdbfe; font-size: 13px;">
                    Bác sĩ khám:
                  </td>
                  <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #ffffff; font-weight: 700; font-size: 13px; text-align: right;">
                    ${esc(params.doctorName)}
                  </td>
                </tr>
                <tr>
                  <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #bfdbfe; font-size: 13px;">
                    Ngày khám:
                  </td>
                  <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #ffffff; font-weight: 700; font-size: 13px; text-align: right;">
                    ${esc(dateStr)}
                  </td>
                </tr>
                <tr>
                  <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #bfdbfe; font-size: 13px;">
                    Khung giờ hẹn:
                  </td>
                  <td style="padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.14); color: #fde047; font-weight: 700; font-size: 13px; text-align: right;">
                    ${esc(startTimeStr)} - ${esc(endTimeStr)}
                  </td>
                </tr>
                ${reasonRow}
                <tr>
                  <td style="padding: 10px 0 2px 0; color: #bfdbfe; font-size: 13px;">
                    Email nhận thông báo:
                  </td>
                  <td style="padding: 10px 0 2px 0; color: #ffffff; font-weight: 700; font-size: 13px; text-align: right;">
                    <a href="mailto:${esc(params.to)}" style="color: #ffffff; text-decoration: none; font-weight: 700;">${esc(params.to)}</a>
                  </td>
                </tr>
              </table>
            </div>

            <!-- Next Steps Box -->
            <div style="background-color: rgba(0,0,0,0.2); border: 1px solid rgba(255,255,255,0.12); border-radius: 16px; padding: 16px 20px; text-align: left;">
              <div style="font-size: 12px; font-weight: 700; color: #fcd34d; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 10px;">
                📋 Các bước tiếp theo:
              </div>
              <div style="font-size: 12.5px; color: #dbeafe; line-height: 1.6;">
                <div style="margin-bottom: 8px;">
                  <strong style="color: #ffffff;">1. Đã thanh toán:</strong> ${params.paidAmount.toLocaleString('vi-VN')} VND — hoá đơn ${esc(params.invoiceCode)}.
                </div>
                <div>
                  <strong style="color: #ffffff;">2. Đến quầy Lễ tân đúng khung giờ:</strong> Đọc mã lịch hẹn <strong style="color: #facc15;">${esc(params.appointmentCode)}</strong> và xuất trình CCCD để check-in.
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    const text =
      `ĐĂNG KÝ KHÁM THÀNH CÔNG\n` +
      `Mã số lịch hẹn: ${params.appointmentCode}\n` +
      `Bệnh nhân: ${params.patientName}${params.patientSubLabel ? ` (${params.patientSubLabel})` : ''}\n` +
      `Bác sĩ khám: ${params.doctorName}\n` +
      `Thời gian hẹn: ${startTimeStr} - ${endTimeStr}, ${dateStr}\n` +
      `Đã thanh toán: ${params.paidAmount.toLocaleString('vi-VN')} VND (hoá đơn ${params.invoiceCode})\n` +
      `Vui lòng đến quầy Lễ tân đúng khung giờ, đọc mã ${params.appointmentCode} và xuất trình CCCD để check-in.`;

    await this.send(
      params.to,
      `[Phòng khám Tim mạch 4AM] Xác nhận đăng ký lịch khám thành công — Mã ${params.appointmentCode}`,
      html,
      text,
      params.attachment,
    );

    this.logger.log(`Đã gửi email xác nhận đặt lịch ${params.appointmentCode} tới ${params.to}`);
  }

  /**
   * Gửi email thông báo cho bệnh nhân / khách khi lễ tân từ chối ảnh chứng từ thanh toán kẹt.
   */
  async sendStuckPaymentRejectedMail(params: {
    to: string;
    appointmentCode: string;
    patientName: string;
    doctorName: string;
    slotStartTime?: Date | null;
    slotEndTime?: Date | null;
    reason: string;
  }): Promise<void> {
    const esc = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    const pad = (n: number) => String(n).padStart(2, '0');
    const dateStr = params.slotStartTime
      ? `${pad(params.slotStartTime.getUTCDate())}/${pad(params.slotStartTime.getUTCMonth() + 1)}/${params.slotStartTime.getUTCFullYear()}`
      : '—';
    const timeRange =
      params.slotStartTime && params.slotEndTime
        ? `${pad(params.slotStartTime.getUTCHours())}:${pad(params.slotStartTime.getUTCMinutes())} - ${pad(params.slotEndTime.getUTCHours())}:${pad(params.slotEndTime.getUTCMinutes())}`
        : '—';

    const html = `
      <div style="margin: 0; padding: 24px 12px; background-color: #f1f5f9; font-family: 'Segoe UI', Arial, sans-serif;">
        <div style="max-width: 560px; margin: 0 auto; border-radius: 20px; overflow: hidden; background-color: #ffffff; border: 1px solid #e2e8f0; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08);">
          <div style="background-color: #b91c1c; padding: 24px; text-align: center; color: #ffffff;">
            <div style="font-size: 28px; font-weight: 800; margin-bottom: 8px;">✕</div>
            <h2 style="margin: 0 0 6px 0; font-size: 19px; font-weight: 800; text-transform: uppercase;">
              Từ chối xác nhận chứng từ thanh toán
            </h2>
            <p style="margin: 0; font-size: 13px; color: #fee2e2;">
              Mã lịch hẹn: <strong>${esc(params.appointmentCode)}</strong>
            </p>
          </div>
          <div style="padding: 24px; color: #1e293b; font-size: 14px; line-height: 1.6;">
            <p style="margin-top: 0;">Xin chào <strong>${esc(params.patientName)}</strong>,</p>
            <p>
              Phòng khám Tim mạch 4AM rất tiếc phải thông báo chứng từ chuyển khoản bạn gửi lên cho lịch hẹn
              <strong>${esc(params.appointmentCode)}</strong> chưa thể được xác nhận và lịch hẹn đã bị huỷ.
            </p>
            <div style="background-color: #fef2f2; border: 1px solid #fecaca; border-radius: 12px; padding: 14px 16px; margin: 16px 0;">
              <div style="font-size: 12px; font-weight: 700; color: #991b1b; text-transform: uppercase; margin-bottom: 4px;">
                Lý do từ chối:
              </div>
              <div style="color: #7f1d1d; font-weight: 600;">${esc(params.reason)}</div>
            </div>
            <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 13px;">
              <tr>
                <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;">Bác sĩ khám:</td>
                <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; text-align: right; font-weight: 600;">${esc(params.doctorName)}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; color: #64748b;">Ngày khám:</td>
                <td style="padding: 8px 0; border-bottom: 1px solid #e2e8f0; text-align: right; font-weight: 600;">${esc(dateStr)}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: #64748b;">Khung giờ:</td>
                <td style="padding: 8px 0; text-align: right; font-weight: 600;">${esc(timeRange)}</td>
              </tr>
            </table>
            <p style="margin-bottom: 0; color: #475569; font-size: 13px;">
              Nếu bạn đã thực sự chuyển khoản hoặc cần hỗ trợ đối soát / hoàn tiền, vui lòng liên hệ trực tiếp quầy Lễ tân của phòng khám kèm mã lịch hẹn <strong>${esc(params.appointmentCode)}</strong>.
            </p>
          </div>
        </div>
      </div>
    `;

    const text =
      `THÔNG BÁO TỪ CHỐI CHỨNG TỪ THANH TOÁN\n` +
      `Mã lịch hẹn: ${params.appointmentCode}\n` +
      `Bệnh nhân: ${params.patientName}\n` +
      `Bác sĩ khám: ${params.doctorName}\n` +
      `Thời gian hẹn: ${timeRange}, ${dateStr}\n` +
      `Lý do từ chối: ${params.reason}\n` +
      `Lịch hẹn và hoá đơn liên quan đã được huỷ. Nếu bạn cần hỗ trợ đối soát hoặc hoàn tiền, vui lòng liên hệ quầy Lễ tân kèm mã ${params.appointmentCode}.`;

    await this.send(
      params.to,
      `[Phòng khám Tim mạch 4AM] Thông báo từ chối chứng từ thanh toán — Mã ${params.appointmentCode}`,
      html,
      text,
    );

    this.logger.log(`Đã gửi email thông báo từ chối chứng từ cho lịch ${params.appointmentCode} tới ${params.to}`);
  }
}
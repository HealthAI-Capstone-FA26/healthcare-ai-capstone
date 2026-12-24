import { INestApplication } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RegistrationOtpStore } from '../../src/modules/identity-access/auth/registration/registration-otp.store';
import { MailService } from '../../src/modules/platform/mail/mail.service';
import { client, createE2EApp, expectSuccess } from './helpers/app';
import { Fixtures, seedFixtures } from './helpers/fixtures';

const randomDigits = (length: number) =>
  Array.from(randomBytes(length), (b) => b % 10).join('');

/**
 * Test double cho MailService trong CI E2E:
 * - Chặn việc gọi HTTPS thật ra api.brevo.com trong CI (khi BREVO_API_KEY là dummy).
 * - Ghi lại mã OTP cuối cùng được gửi tới từng email để E2E test đọc đúng mã OTP vừa sinh
 *   và gọi POST /auth/verify-otp như người dùng thật mở hộp thư.
 */
class CapturingMailService {
  readonly otpByEmail = new Map<string, string>();
  readonly portalGuideSentTo: string[] = [];

  async sendOtpMail(to: string, otp: string): Promise<void> {
    this.otpByEmail.set(to, otp);
  }

  async sendLoginOtpMail(to: string, otp: string): Promise<void> {
    this.otpByEmail.set(to, otp);
  }

  async sendPasswordResetOtpMail(to: string, otp: string): Promise<void> {
    this.otpByEmail.set(to, otp);
  }

  async sendPlainMail(_to: string, _subject: string, _text: string): Promise<void> {
    // no-op in CI E2E
  }

  async sendPatientPortalGuideMail(to: string): Promise<void> {
    this.portalGuideSentTo.push(to);
  }

  async sendOnlineBookingSuccessMail(_params: any): Promise<void> {
    // no-op in CI E2E
  }
}

/**
 * WORKFLOW 5 (WF-05) — Account Registration and Patient Encounter Overview.
 * E2E automation cho 2 demo scenario trong BM04 Review 2 Commitment Section 6.5:
 *   - DS-09 (Main):
 *     1. Bệnh nhân gửi form đăng ký tài khoản (email, password, fullName, phoneNumber) -> lưu OTP vào Redis & gửi email.
 *     2. Bệnh nhân nhập đúng OTP kích hoạt -> key OTP bị xoá khỏi Redis; tạo User (status=active, emailVerified=true, role=patient).
 *     3. Bệnh nhân đăng nhập bằng email & password -> cấp cặp accessToken/refreshToken và tạo UserSession;
 *        kiểm tra thêm F-01/F-02 (RBAC: bệnh nhân gọi endpoint nhân viên bị chặn 403; refresh token xoay vòng; session hết hạn/thu hồi -> 401).
 *     4. Bệnh nhân nhập CCCD/SĐT tìm hồ sơ phòng khám có sẵn (userId=null, status=draft, đã có 1 encounter finished).
 *     5. Hệ thống trả về hồ sơ khớp với CCCD và SĐT chỉ hiển thị 3 số cuối (masked), họ tên & ngày sinh giữ nguyên;
 *        bệnh nhân bấm "Confirm link" (POST /patients/:id/link-user) -> Patient.userId = user.userId.
 *     6. Lễ tân xác nhận hồ sơ nháp (PATCH /patients/:id/confirm-main) -> status chuyển từ draft -> main.
 *     7. Bệnh nhân xem hồ sơ đã liên kết (GET /patients/my, GET /patients/:id/full) và lịch sử khám bệnh trên Patient Portal.
 *   - DS-10 (Exception):
 *     1. Bệnh nhân gửi đăng ký tài khoản nhưng nhập sai OTP -> trả 401 Unauthorized và bộ đếm attempts trong Redis tăng lên.
 *     2. Nhập sai đủ 5 lần (max 5 retries) hoặc OTP hết hạn -> trả 400 Bad Request và bản ghi đăng ký tạm trong Redis bị xoá.
 *     3. Bệnh nhân gửi đăng ký lại để nhận OTP mới, kích hoạt tài khoản và đăng nhập thành công.
 *     4. Sau khi đăng nhập, bệnh nhân tìm hồ sơ theo CCCD chưa từng có tại phòng khám -> trả về { matched: false }.
 *     5. Bệnh nhân chọn "Create my own patient profile" (POST /patients), điền thông tin cá nhân và lưu -> tạo hồ sơ Patient gắn với user;
 *        thử tạo hồ sơ bản thân lần thứ 2 -> bị chặn 409 Conflict.
 */
describe('Workflow 5: account registration, profile linking & patient encounter overview', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let otpStore: RegistrationOtpStore;
  let fixtures: Fixtures;
  const mail = new CapturingMailService();

  beforeAll(async () => {
    app = await createE2EApp((b) => b.overrideProvider(MailService).useValue(mail));
    prisma = app.get(PrismaService);
    otpStore = app.get(RegistrationOtpStore);
    fixtures = await seedFixtures(app);
  }, 180_000);

  afterAll(async () => {
    await app.close();
  });

  // ================================================================================================================
  describe('DS-09 (main): register with OTP -> login -> receptionist confirm draft->main -> match masked clinic profile -> link (CCCD+SĐT) -> view portal history', () => {
    const runTag = randomBytes(4).toString('hex');
    const email = `e2e-wf05-ds09-${runTag}@example.test`;
    const password = 'Password123!';
    const fullName = 'Truong Le Danh Thai E2E';
    const identityNumber = `079${randomDigits(9)}`;
    const phoneNumber = `09${randomDigits(8)}`;
    const dateOfBirth = '1999-08-15';

    let unlinkedPatientId: string;
    let finishedEncounterId: string;
    let userId: string;
    let accessToken: string;
    let refreshToken: string;

    /**
     * Tiền điều kiện DS-09:
     * - Một hồ sơ Patient chưa liên kết tài khoản (userId = null, status = 'draft', tạo < 1 ngày trước,
     *   đủ 5 thông tin, khớp CCCD/SĐT của người đăng ký, độc lập với bệnh nhân của DS-01).
     * - Có sẵn 1 lượt khám đã hoàn tất (status = 'finished') trên hồ sơ đó để lịch sử khám không rỗng.
     */
    beforeAll(async () => {
      const patient = await prisma.patient.create({
        data: {
          patientCode: `BN9${randomDigits(5)}`,
          userId: null,
          fullName,
          dateOfBirth: new Date(dateOfBirth),
          gender: 'male',
          identityNumber,
          phoneNumber,
          address: '123 Nguyen Trai, Quan 5, TP.HCM',
          status: 'draft',
        },
      });
      unlinkedPatientId = patient.patientId;

      const appointment = await prisma.appointment.create({
        data: {
          appointmentCode: `LH9${randomDigits(5)}`,
          patientId: patient.patientId,
          doctorId: fixtures.doctor.doctorId,
          bookingChannel: 'walk_in',
          appointmentType: 'new',
          appointmentDate: new Date(),
          status: 'completed',
          reasonForVisit: 'Khám tim mạch định kỳ (DS-09 history)',
        },
      });

      const encounter = await prisma.encounter.create({
        data: {
          encounterCode: `LK9${randomDigits(5)}`,
          appointmentId: appointment.appointmentId,
          patientId: patient.patientId,
          doctorId: fixtures.doctor.doctorId,
          patientType: 'new',
          status: 'finished',
          arrivedAt: new Date(Date.now() - 3600_000),
          registeredAt: new Date(Date.now() - 3300_000),
          finishedAt: new Date(Date.now() - 1800_000),
        },
      });
      finishedEncounterId = encounter.encounterId;
    }, 180_000);

    it('1. [F-01] bệnh nhân gửi form đăng ký (email, password, fullName, phoneNumber) -> lưu OTP vào Redis & gửi email OTP', async () => {
      const res = expectSuccess(
        await client(app).post('/auth/register', {
          email,
          password,
          fullName,
          phoneNumber,
        }),
        'register patient account',
      );
      expect(res.message).toContain('OTP');

      const pendingInRedis = await otpStore.find(email);
      expect(pendingInRedis).not.toBeNull();
      expect(pendingInRedis?.email).toBe(email);
      expect(pendingInRedis?.attempts).toBe(0);
      expect(mail.otpByEmail.get(email)).toMatch(/^\d{6}$/);
    });

    it('2. [F-01] bệnh nhân xác thực OTP -> xoá key OTP khỏi Redis, tạo User active (emailVerified=true, role=patient)', async () => {
      const otp = mail.otpByEmail.get(email)!;
      const verified = expectSuccess(
        await client(app).post('/auth/verify-otp', { email, otp }),
        'verify registration OTP',
      );

      expect(verified.user).toMatchObject({
        email,
        status: 'active',
        emailVerified: true,
      });
      userId = verified.user.userId;

      const redisAfter = await otpStore.find(email);
      expect(redisAfter).toBeNull();

      const dbUser = await prisma.user.findUniqueOrThrow({
        where: { userId },
        include: { role: true, profile: true },
      });
      expect(dbUser.status).toBe('active');
      expect(dbUser.emailVerified).toBe(true);
      expect(dbUser.role.roleCode.toLowerCase()).toContain('patient');
      expect(dbUser.profile?.fullName).toBe(fullName);
    });

    it('3. [F-01, F-02] bệnh nhân đăng nhập với email & mật khẩu -> nhận cặp access/refresh token và UserSession; kiểm tra RBAC 403 trên workspace nhân viên', async () => {
      const loggedIn = expectSuccess(
        await client(app).post('/auth/login', { email, password }),
        'patient login',
      );

      expect(loggedIn.accessToken).toBeTruthy();
      expect(loggedIn.refreshToken).toBeTruthy();
      accessToken = loggedIn.accessToken;
      refreshToken = loggedIn.refreshToken;

      const session = await prisma.userSession.findFirst({ where: { userId } });
      expect(session).not.toBeNull();
      expect(session?.revokedAt).toBeNull();

      // [F-01 / F-02 RBAC] Bệnh nhân truy cập workspace của Lễ tân/Admin (vd: gọi số thứ tự hoặc xem audit log) phải bị chặn 403
      const forbiddenStaffEndpoint = await client(app, accessToken).get('/audit-logs');
      expect(forbiddenStaffEndpoint.status).toBe(403);

      // [F-02 Session refresh] Dùng refreshToken hợp lệ để xoay vòng cấp cặp token mới
      const refreshed = expectSuccess(
        await client(app).post('/auth/refresh-token', { refreshToken }),
        'refresh token rotation',
      );
      expect(refreshed.accessToken).toBeTruthy();
      expect(refreshed.refreshToken).toBeTruthy();
      accessToken = refreshed.accessToken;
      refreshToken = refreshed.refreshToken;
    });

    it('4. hồ sơ đang draft chưa được gợi ý/liên kết -> lễ tân xác nhận draft->main -> bệnh nhân tìm thấy hồ sơ khớp (che CCCD & SĐT chỉ lộ 3 số cuối)', async () => {
      // Khi hồ sơ vẫn ở trạng thái draft: match-suggestion không gợi ý và link-user bị chặn 400
      const draftSuggestion = expectSuccess(
        await client(app, accessToken).get(
          `/patients/match-suggestion?identityNumber=${encodeURIComponent(identityNumber)}&phoneNumber=${encodeURIComponent(phoneNumber)}`,
        ),
        'match-suggestion while patient is still draft',
      );
      expect(draftSuggestion.matched).toBe(false);

      const draftLinkRes = await client(app, accessToken).post(`/patients/${unlinkedPatientId}/link-user`, {
        identityNumber,
        phoneNumber,
      });
      expect(draftLinkRes.status).toBe(400);

      // Lễ tân xác nhận hồ sơ nháp -> main
      const confirmed = expectSuccess(
        await client(app, fixtures.receptionist.token).patch(`/patients/${unlinkedPatientId}/confirm-main`, {}),
        'receptionist confirms draft patient profile to main',
      );
      expect(confirmed.patientId).toBe(unlinkedPatientId);
      expect(confirmed.status).toBe('main');

      // Sau khi là hồ sơ chính thức (main) đã hoàn tất lượt khám -> match-suggestion trả về hồ sơ masked
      const suggestion = expectSuccess(
        await client(app, accessToken).get(
          `/patients/match-suggestion?identityNumber=${encodeURIComponent(identityNumber)}&phoneNumber=${encodeURIComponent(phoneNumber)}`,
        ),
        'find matching patient profile suggestion',
      );

      expect(suggestion.matched).toBe(true);
      expect(suggestion.patient.patientId).toBe(unlinkedPatientId);
      expect(suggestion.patient.fullName).toBe(fullName);
      expect(new Date(suggestion.patient.dateOfBirth).toISOString().slice(0, 10)).toBe(dateOfBirth);

      // Chỉ lộ đúng 3 chữ số cuối, phần đầu che bằng dấu '*'
      expect(suggestion.patient.maskedIdentityNumber).toBe(
        `${'*'.repeat(identityNumber.length - 3)}${identityNumber.slice(-3)}`,
      );
      expect(suggestion.patient.maskedPhoneNumber).toBe(
        `${'*'.repeat(phoneNumber.length - 3)}${phoneNumber.slice(-3)}`,
      );
    });

    it('5. bệnh nhân bấm "Confirm link" (POST /patients/:id/link-user) kèm CCCD & SĐT -> Patient.userId gắn với tài khoản vừa tạo', async () => {
      // Thiếu CCCD/SĐT bị validation chặn 400
      const missingBodyRes = await client(app, accessToken).post(`/patients/${unlinkedPatientId}/link-user`, {});
      expect(missingBodyRes.status).toBe(400);

      const linked = expectSuccess(
        await client(app, accessToken).post(`/patients/${unlinkedPatientId}/link-user`, {
          identityNumber,
          phoneNumber,
        }),
        'confirm link patient profile to user account',
      );

      expect(linked.patientId).toBe(unlinkedPatientId);
      expect(linked.userId).toBe(userId);
      expect(linked.status).toBe('main');
    });

    it('6. kiểm tra hồ sơ đã liên kết trên DB ở trạng thái main và gắn đúng userId', async () => {
      const persisted = await prisma.patient.findUniqueOrThrow({ where: { patientId: unlinkedPatientId } });
      expect(persisted.status).toBe('main');
      expect(persisted.userId).toBe(userId);
    });

    it('7. bệnh nhân xem hồ sơ đã liên kết và lịch sử lượt khám trên Patient Portal', async () => {
      const myProfiles = expectSuccess(
        await client(app, accessToken).get('/patients/my'),
        'get linked patient profile in portal',
      );
      expect(Array.isArray(myProfiles)).toBe(true);
      expect(myProfiles).toHaveLength(1);
      expect(myProfiles[0]).toMatchObject({
        patientId: unlinkedPatientId,
        userId,
        status: 'main',
      });

      const fullProfile = expectSuccess(
        await client(app, accessToken).get(`/patients/${unlinkedPatientId}/full`),
        'get full own patient profile',
      );
      expect(fullProfile.patientId).toBe(unlinkedPatientId);
      expect(fullProfile.identityNumber).toBe(identityNumber);

      // Lịch sử khám bệnh và lịch hẹn của hồ sơ vừa liên kết
      const myAppointments = expectSuccess(
        await client(app, accessToken).get(`/appointments?patientId=${unlinkedPatientId}`),
        'list patient appointments history in portal',
      );
      expect(Array.isArray(myAppointments)).toBe(true);
      expect(myAppointments.length).toBeGreaterThanOrEqual(1);

      const encounters = await prisma.encounter.findMany({
        where: { patientId: unlinkedPatientId, status: 'finished' },
      });
      expect(encounters.map((e) => e.encounterId)).toContain(finishedEncounterId);
    });
  });

  // ================================================================================================================
  describe('DS-10 (exception): wrong OTP (401 + attempts++) -> 5 failures delete pending registration (400) -> re-register -> no profile match -> self-create profile & duplicate 409', () => {
    const runTag = randomBytes(4).toString('hex');
    const email = `e2e-wf05-ds10-${runTag}@example.test`;
    const password = 'Password123!';
    const fullName = 'Nguyen Van Moi DS10';
    const phoneNumber = `09${randomDigits(8)}`;
    const unmatchedIdentity = `079${randomDigits(9)}`;

    let accessToken: string;
    let refreshToken: string;
    let userId: string;

    it('1. bệnh nhân gửi đăng ký nhưng nhập sai OTP -> trả 401 Unauthorized và bộ đếm attempts trong Redis tăng lên', async () => {
      expectSuccess(
        await client(app).post('/auth/register', {
          email,
          password,
          fullName,
          phoneNumber,
        }),
        'initial registration request (DS-10)',
      );

      const realOtp = mail.otpByEmail.get(email)!;
      const wrongOtp = realOtp === '000000' ? '999999' : '000000';

      const wrongRes = await client(app).post('/auth/verify-otp', {
        email,
        otp: wrongOtp,
      });
      expect(wrongRes.status).toBe(401);

      const pendingAfter1 = await otpStore.find(email);
      expect(pendingAfter1).not.toBeNull();
      expect(pendingAfter1?.attempts).toBe(1);
    });

    it('2. nhập sai đủ 5 lần (max 5 retries) -> lần kế tiếp trả 400 Bad Request và yêu cầu đăng ký tạm trong Redis bị xoá', async () => {
      const realOtp = mail.otpByEmail.get(email)!;
      const wrongOtp = realOtp === '000000' ? '999999' : '000000';

      // Đã sai 1 lần ở bước 1; nhập sai thêm 4 lần nữa để chạm ngưỡng MAX_OTP_ATTEMPTS = 5
      for (let attempt = 2; attempt <= 5; attempt++) {
        const res = await client(app).post('/auth/verify-otp', { email, otp: wrongOtp });
        expect(res.status).toBe(401);
        const pending = await otpStore.find(email);
        expect(pending?.attempts).toBe(attempt);
      }

      // Lần gọi khi attempts đã >= 5 -> 400 Bad Request và xoá bản ghi tạm khỏi Redis
      const exceededRes = await client(app).post('/auth/verify-otp', {
        email,
        otp: wrongOtp,
      });
      expect(exceededRes.status).toBe(400);

      const pendingDeleted = await otpStore.find(email);
      expect(pendingDeleted).toBeNull();
    });

    it('3. bệnh nhân đăng ký lại để nhận OTP mới, kích hoạt tài khoản và đăng nhập thành công', async () => {
      expectSuccess(
        await client(app).post('/auth/register', {
          email,
          password,
          fullName,
          phoneNumber,
        }),
        're-register for fresh OTP',
      );

      const freshOtp = mail.otpByEmail.get(email)!;
      const verified = expectSuccess(
        await client(app).post('/auth/verify-otp', { email, otp: freshOtp }),
        'activate account with fresh OTP',
      );
      expect(verified.user.email).toBe(email);
      userId = verified.user.userId;

      const loggedIn = expectSuccess(
        await client(app).post('/auth/login', { email, password }),
        'login after re-registration',
      );
      expect(loggedIn.accessToken).toBeTruthy();
      accessToken = loggedIn.accessToken;
      refreshToken = loggedIn.refreshToken;
    });

    it('4. sau khi đăng nhập, bệnh nhân tìm hồ sơ theo số CCCD chưa từng có tại phòng khám -> trả về { matched: false }', async () => {
      const suggestion = expectSuccess(
        await client(app, accessToken).get(
          `/patients/match-suggestion?identityNumber=${encodeURIComponent(unmatchedIdentity)}&phoneNumber=${encodeURIComponent(phoneNumber)}`,
        ),
        'search match suggestion with no existing record',
      );

      expect(suggestion).toEqual({ matched: false });
    });

    it('5. bệnh nhân chọn "Create my own patient profile" (POST /patients) -> tạo hồ sơ Patient gắn với user; tạo lần 2 bị chặn 409 Conflict; sau logout refresh token cũ bị chặn 401', async () => {
      const createdProfile = expectSuccess(
        await client(app, accessToken).post('/patients', {
          fullName,
          dateOfBirth: '1998-11-20',
          gender: 'male',
          identityNumber: unmatchedIdentity,
          phoneNumber,
          email,
          address: '456 Le Loi, Quan 1, TP.HCM',
        }),
        'create own patient profile',
      );

      expect(createdProfile).toMatchObject({
        userId,
        fullName,
        identityNumber: unmatchedIdentity,
        status: 'main',
      });

      // Thử tự tạo hồ sơ bản thân lần thứ 2 trên cùng tài khoản -> 409 Conflict
      const secondAttempt = await client(app, accessToken).post('/patients', {
        fullName: 'Ho So Thu Hai',
        dateOfBirth: '1998-11-20',
        gender: 'male',
        identityNumber: `079${randomDigits(9)}`,
        phoneNumber: `09${randomDigits(8)}`,
      });
      expect(secondAttempt.status).toBe(409);

      // [F-02] Khi đăng xuất (thu hồi session), dùng lại refreshToken cũ phải bị từ chối 401 Unauthorized
      expectSuccess(await client(app, accessToken).post('/auth/logout', {}), 'logout revokes session');
      const refreshAfterRevoke = await client(app).post('/auth/refresh-token', { refreshToken });
      expect(refreshAfterRevoke.status).toBe(401);
    });
  });
});

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { RequestUser } from '../../../identity-access/auth/strategies/jwt.strategy';
import { Action, Resource, Scope } from '../../../../common/constants/permissions.dictionary';
import { hasPermissionScope } from '../../../../common/utils/permission.util';
import { generateUniqueCode } from '../../../../common/utils/code-generator.util';
import { PatientStatus } from '../../../../common/constants/patient-status.constants';
import { CreatePatientDto } from './dto/create-patient.dto';
import { UpdatePatientDto } from './dto/update-patient.dto';
import { SearchPatientDto } from './dto/search-patient.dto';
import { MatchSuggestionQueryDto } from './dto/match-suggestion-query.dto';
import { ConfirmMainPatientDto } from './dto/confirm-main-patient.dto';

const PATIENT_CODE_PREFIX = 'BN';

// PATCH /patients/:id/confirm-main: insuranceNumber là thông tin bổ sung, không bắt buộc khi
// đổi status draft -> main. Các field còn lại phải có đủ sau khi merge dữ liệu request.
const CONFIRM_MAIN_REQUIRED_FIELDS: { field: 'fullName' | 'dateOfBirth' | 'gender' | 'phoneNumber'; label: string }[] = [
  { field: 'fullName', label: 'Họ tên' },
  { field: 'dateOfBirth', label: 'Ngày sinh' },
  { field: 'gender', label: 'Giới tính' },
  { field: 'phoneNumber', label: 'Số điện thoại' },
];

@Injectable()
export class PatientService {
  constructor(private readonly prisma: PrismaService) { }

  private generatePatientCode(): Promise<string> {
    return generateUniqueCode(PATIENT_CODE_PREFIX, async (code) => {
      const existing = await this.prisma.patient.findUnique({ where: { patientCode: code } });
      return Boolean(existing);// Trả về true nếu có data (trùng), false nếu null
    });
  }

  //POST /patient
  async create(dto: CreatePatientDto, currentUser: RequestUser) {
    const isStaffCreatingForCounter = hasPermissionScope(
      currentUser.permissions,
      Resource.PATIENT,
      Action.CREATE,
      Scope.GROUP,
    );

    if (isStaffCreatingForCounter) {
      return this.createPatientRecord(dto, null);
    }

    // Self-service: mỗi tài khoản chỉ có tối đa 1 hồ sơ bệnh nhân bản thân (Patient.userId unique)
    const existingSelf = await this.prisma.patient.findUnique({
      where: { userId: currentUser.userId },
    });
    if (existingSelf) {
      throw new ConflictException('Bạn đã có hồ sơ bệnh nhân bản thân, không thể tạo thêm hồ sơ bản thân');
    }

    return this.createPatientRecord(dto, currentUser.userId);
  }

  private async createPatientRecord(
    dto: Omit<CreatePatientDto, 'identityNumber'> & { identityNumber?: string },
    userId: string | null,
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
    status: PatientStatus = PatientStatus.MAIN,
  ) {
    const duplicateConditions: Prisma.PatientWhereInput[] = [];
    if (dto.identityNumber) {
      duplicateConditions.push({ identityNumber: dto.identityNumber });
    }

    if (dto.insuranceNumber) {
      duplicateConditions.push({ insuranceNumber: dto.insuranceNumber });
    }
    if (dto.email) {
      duplicateConditions.push({ email: { equals: dto.email, mode: 'insensitive' } });
    }

    const duplicatePatient = duplicateConditions.length
      ? await tx.patient.findFirst({
        where: { OR: duplicateConditions },
        select: {
          identityNumber: true,
          insuranceNumber: true,
          email: true,
        },
      })
      : null;

    if (duplicatePatient) {
      if (dto.identityNumber && duplicatePatient.identityNumber === dto.identityNumber) {
        throw new ConflictException('Số CCCD/CMND đã được sử dụng');
      }
      if (dto.insuranceNumber && duplicatePatient.insuranceNumber === dto.insuranceNumber) {
        throw new ConflictException('Số bảo hiểm đã được sử dụng');
      }
      throw new ConflictException('Email đã được sử dụng');
    }

    const patientCode = await this.generatePatientCode();

    try {
      return await tx.patient.create({
        data: {
          patientCode,
          userId,
          fullName: dto.fullName,
          dateOfBirth: new Date(dto.dateOfBirth),
          gender: dto.gender,
          identityNumber: dto.identityNumber,
          insuranceNumber: dto.insuranceNumber,
          phoneNumber: dto.phoneNumber,
          email: dto.email,
          address: dto.address,
          ethnicity: dto.ethnicity,
          // Tạo qua các luồng đã xác thực (tự đăng ký tài khoản / lễ tân tạo tại quầy) ->
          // coi là hồ sơ chính thức ngay (status mặc định = MAIN). Chỉ luồng đặt lịch guest (đã
          // xác thực OTP nhưng không đủ field khớp hồ sơ main có sẵn) mới truyền status=DRAFT
          // qua createDraftPatientRecord — xem GuestAppointmentService.
          status,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const target = Array.isArray(error.meta?.target) ? error.meta.target.join(',') : '';
        if (target.includes('identity_number')) {
          throw new ConflictException('Số CCCD/CMND đã được sử dụng');
        }
        if (target.includes('insurance_number')) {
          throw new ConflictException('Số bảo hiểm đã được sử dụng');
        }
        throw new ConflictException('Thông tin bệnh nhân đã tồn tại');
      }
      throw error;
    }
  }

  // Dùng bởi GuestAppointmentService (Phase 2) khi guest đặt lịch nhưng KHÔNG đủ >=2 field khớp
  // với 1 patient status='main' có sẵn — tạo patient mới với status='draft' (không có userId,
  // không gắn tài khoản). Tái dùng nguyên logic check trùng identityNumber/insuranceNumber/
  // email của createPatientRecord, chỉ khác status; PHẢI truyền `tx` để nằm trong cùng transaction
  // với bước tạo Appointment.b
  async createDraftPatientRecord(
    dto: Omit<CreatePatientDto, 'identityNumber'> & { identityNumber?: string },
    tx: Prisma.TransactionClient) {
    return this.createPatientRecord(dto, null, tx, PatientStatus.DRAFT);
  }

  /** Tạo hồ sơ bệnh nhân chính thức (status='main') trong transaction khi lễ tân tạo mới tại quầy. */
  async createMainPatientRecord(
    dto: CreatePatientDto,
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    return this.createPatientRecord(dto, null, tx, PatientStatus.MAIN);
  }

  async findById(patientId: string) {
    const patient = await this.prisma.patient.findUnique({ where: { patientId } });
    if (!patient) {
      throw new NotFoundException('Không tìm thấy hồ sơ bệnh nhân');
    }
    return patient;
  }

  search(query: SearchPatientDto) {
    const { search } = query;

    return this.prisma.patient.findMany({
      where: search
        ? {
          OR: [
            { fullName: { contains: search, mode: 'insensitive' } },
            { identityNumber: { contains: search, mode: 'insensitive' } },// tìm kiếm k phân biệt chữ hoa chữ thường mode:'sensitive'
            { patientCode: { contains: search, mode: 'insensitive' } },
          ],
        }
        : undefined,
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  async update(patientId: string, dto: UpdatePatientDto, currentUser: RequestUser) {
    const patient = await this.findById(patientId);

    // Nhân viên (scope >= group) sửa được mọi hồ sơ; user chỉ có scope own chỉ sửa hồ sơ gắn với tài khoản của mình.
    const isStaff = hasPermissionScope(
      currentUser.permissions,
      Resource.PATIENT,
      Action.UPDATE,
      Scope.GROUP,
    );
    if (!isStaff && patient.userId !== currentUser.userId) {
      throw new ForbiddenException('Bạn chỉ được chỉnh sửa hồ sơ của chính mình');
    }

    const duplicateConditions: Prisma.PatientWhereInput[] = [];
    if (dto.identityNumber && dto.identityNumber !== patient.identityNumber) {
      duplicateConditions.push({ identityNumber: dto.identityNumber });
    }
    if (dto.insuranceNumber && dto.insuranceNumber !== patient.insuranceNumber) {
      duplicateConditions.push({ insuranceNumber: dto.insuranceNumber });
    }

    if (duplicateConditions.length > 0) {
      const duplicatePatient = await this.prisma.patient.findFirst({
        where: {
          patientId: { not: patientId },
          OR: duplicateConditions,
        },
        select: { identityNumber: true, insuranceNumber: true },
      });
      if (duplicatePatient) {
        if (dto.identityNumber && duplicatePatient.identityNumber === dto.identityNumber) {
          throw new ConflictException('Số CCCD/CMND đã được sử dụng');
        }
        throw new ConflictException('Số bảo hiểm đã được sử dụng');
      }
    }

    try {
      return await this.prisma.patient.update({
        where: { patientId },
        data: {
          ...dto,
          dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : undefined,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const target = Array.isArray(error.meta?.target) ? error.meta.target.join(',') : '';
        if (target.includes('identity_number')) {
          throw new ConflictException('Số CCCD/CMND đã được sử dụng');
        }
        if (target.includes('insurance_number')) {
          throw new ConflictException('Số bảo hiểm đã được sử dụng');
        }
        throw new ConflictException('Thông tin bệnh nhân đã tồn tại');
      }
      throw error;
    }
  }

  //GET /patients/match-suggestion: user vừa đăng ký xong, kiểm tra có Patient (userId = null) nào khớp CCCD/BHYT/SĐT không.
  async findMatchSuggestion(currentUser: RequestUser, query: MatchSuggestionQueryDto) {
    let phoneNumber = query.phoneNumber

    if (!phoneNumber) {
      const profile = await this.prisma.userProfile.findUnique({
        where: { userId: currentUser.userId }
      })
      phoneNumber = profile?.phoneNumber ?? undefined;
    }

    if (!query.identityNumber && !query.insuranceNumber && !phoneNumber) {
      throw new BadRequestException(
        'Cần ít nhất một trong: Thông tin định danh, số bảo hiểm y tế, hoặc số điện thoại đã đăng ký',
      );
    }
    const orConditions: Prisma.PatientWhereInput[] = [];
    if (query.identityNumber) orConditions.push({ identityNumber: query.identityNumber });
    if (query.insuranceNumber) orConditions.push({ insuranceNumber: query.insuranceNumber });
    if (phoneNumber) orConditions.push({ phoneNumber });

    const candidate = await this.prisma.patient.findFirst({
      where: { userId: null, OR: orConditions },
    });// tìm user_id null

    if (!candidate) {
      return { matched: false };
    }
    return {
      matched: true,
      patient: {
        patientId: candidate.patientId,
        patientCode: candidate.patientCode,
        fullName: candidate.fullName,
        dateOfBirth: candidate.dateOfBirth,
        maskedIdentityNumber: maskTail(candidate.identityNumber),
        maskedPhoneNumber: maskTail(candidate.phoneNumber),
      },
    };
  }

  // GET /patients/:id/full (hoặc mở rộng GET /patients/:id) — quyền xem toàn bộ hồ sơ.
  async getFullProfile(patientId: string, currentUser: RequestUser) {
    const patient = await this.findById(patientId);

    const isStaff =
      hasPermissionScope(currentUser.permissions, Resource.PATIENT, Action.READ, Scope.ALL) ||
      hasPermissionScope(currentUser.permissions, Resource.PATIENT, Action.READ, Scope.GROUP);

    if (!isStaff && patient.userId !== currentUser.userId) {
      throw new ForbiddenException('Bạn không có quyền xem hồ sơ bệnh nhân này');
    }

    return patient;
  }

  // GET /patients/my — hồ sơ bệnh nhân gắn với tài khoản hiện tại (tối đa 1, qua Patient.userId).
  async listMyPatients(currentUser: RequestUser) {
    return this.prisma.patient.findMany({
      where: { userId: currentUser.userId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async linkUser(patientId: string, currentUser: RequestUser) {
    const patient = await this.findById(patientId);

    if (patient.userId !== null && patient.userId !== currentUser.userId) {
      throw new ConflictException('Hồ sơ bệnh nhân này đã được liên kết với một tài khoản');
    }

    const existingSelfPatient = await this.prisma.patient.findUnique({
      where: { userId: currentUser.userId },
    });
    if (existingSelfPatient && existingSelfPatient.patientId !== patientId) {
      throw new ConflictException('Tài khoản của bạn đã liên kết với một hồ sơ bệnh nhân khác');
    }

    const updated = await this.prisma.patient.update({
      where: { patientId },
      data: { userId: currentUser.userId },
    });

    return updated;
  }

  // PATCH /patients/:id/confirm-main — lễ tân xác nhận danh tính bệnh nhân (thường là bệnh nhân
  // guest đặt lịch qua OTP, patient được tạo với status='draft') -> chuyển sang 'main' (hồ sơ
  // chính thức). Từ lúc này patient KHÔNG còn bị CleanupDraftPatientsCron dọn dẹp nữa.
  // Chỉ cho đổi status khi đang ở 'draft' (không cho gọi lại nếu đã 'main' hoặc trạng thái khác),
  // và phải có đủ 4 field bắt buộc: fullName/dateOfBirth/gender/phoneNumber.
  async confirmMain(patientId: string, dto: ConfirmMainPatientDto) {
    const patient = await this.findById(patientId);

    if (patient.status !== PatientStatus.DRAFT) {
      throw new BadRequestException(
        `Chỉ có thể xác nhận hồ sơ đang ở trạng thái 'draft', hồ sơ này hiện đang ở trạng thái '${patient.status}'`,
      );
    }

    const mergedPatient = {
      ...patient,
      ...dto,
    };
    const missingLabels = CONFIRM_MAIN_REQUIRED_FIELDS.filter(({ field }) =>
      isBlank(mergedPatient[field]),
    ).map(({ label }) => label);

    if (missingLabels.length > 0) {
      throw new BadRequestException(`Thiếu: ${missingLabels.join(', ')}`);
    }

    const updateData: Prisma.PatientUpdateInput = { status: PatientStatus.MAIN };
    if (dto.fullName !== undefined) updateData.fullName = dto.fullName;
    if (dto.dateOfBirth !== undefined) updateData.dateOfBirth = new Date(dto.dateOfBirth);
    if (dto.gender !== undefined) updateData.gender = dto.gender;
    if (dto.phoneNumber !== undefined) updateData.phoneNumber = dto.phoneNumber;

    return this.prisma.patient.update({
      where: { patientId },
      data: updateData,
    });
  }
}

function isBlank(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  return false;
}

function maskTail(value: string | null | undefined, visibleTail = 3): string | null { // che để lộ 3 số cuối
  if (!value) return null;
  if (value.length <= visibleTail) return value;
  return `${'*'.repeat(value.length - visibleTail)}${value.slice(-visibleTail)}`;
}
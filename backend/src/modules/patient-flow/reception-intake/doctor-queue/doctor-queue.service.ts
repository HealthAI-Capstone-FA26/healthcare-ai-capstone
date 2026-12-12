import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../../prisma/prisma.service';
import { toDateOnlyUTC } from '../../../../common/constants/queue-ticket.constants';

@Injectable()
export class DoctorQueueService {
  constructor(private readonly prisma: PrismaService) {}

  // GET /doctor-queue?date=&status=&doctorId= — xem hàng đợi bác sĩ (có thể lọc theo bác sĩ).
  async findMany(query: { date?: string; status?: string; doctorId?: string }) {
    const where: Prisma.DoctorQueueEntryWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.doctorId ? { doctorId: query.doctorId } : {}),
    };
    if (query.date) {
      where.doctorQueueDate = toDateOnlyUTC(new Date(query.date));
    }

    return this.prisma.doctorQueueEntry.findMany({
      where,
      include: {
        encounter: { include: { patient: true } },
        doctor: {
          select: {
            doctorId: true,
            doctorCode: true,
            fullName: true,
            title: true,
          },
        },
      },
      orderBy: [{ doctorQueueDate: 'desc' }, { queueOrder: 'asc' }],
    });
  }

  // GET /doctor-queue/my — danh sách bệnh nhân được phân công cho chính bác sĩ đang đăng nhập.
  async findMyQueue(userId: string, query: { date?: string; status?: string }) {
    const doctor = await this.prisma.doctor.findUnique({
      where: { userId },
      select: { doctorId: true },
    });
    if (!doctor) {
      throw new NotFoundException('Không tìm thấy hồ sơ bác sĩ cho tài khoản hiện tại');
    }

    return this.findMany({
      date: query.date,
      status: query.status,
      doctorId: doctor.doctorId,
    });
  }
}

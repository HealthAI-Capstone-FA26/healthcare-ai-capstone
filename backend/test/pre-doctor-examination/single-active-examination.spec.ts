import { BadRequestException, ConflictException } from '@nestjs/common';
import { DoctorEncounterAccessService } from '../../src/modules/clinical/pre-doctor-examination/common/doctor-encounter-access.service';
import { pauseIfDoctorBusy } from '../../src/common/utils/doctor-active-exam.util';
import { EncounterStatus } from '../../src/common/utils/encounter-status.util';
import { DoctorQueueStatus } from '../../src/common/constants/doctor-queue.constants';

describe('Mỗi bác sĩ chỉ khám 1 bệnh nhân tại 1 thời điểm', () => {
  const service = new DoctorEncounterAccessService({} as any, {} as any, {} as any);
  const other = { encounterId: 'enc-A', encounterCode: 'LK-A', patient: { fullName: 'Nguyen Van A' } };
  const waiting = { encounterId: 'enc-B', doctorId: 'doc-01', status: EncounterStatus.WAITING_FOR_DOCTOR };
  const inProgress = { ...waiting, status: EncounterStatus.IN_PROGRESS };

  const makeTx = ({ occupying = null as any, entryStatus = 'waiting' } = {}) => ({
    $executeRaw: jest.fn(),
    encounter: {
      findFirst: jest.fn().mockResolvedValue(occupying),
      findUnique: jest.fn().mockResolvedValue({ doctorId: 'doc-01' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    doctorQueueEntry: {
      findUnique: jest.fn().mockResolvedValue({ status: entryStatus }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    appointment: { updateMany: jest.fn() },
  });

  it('chặn bắt đầu khám khi bác sĩ đang khám bệnh nhân khác, không đổi trạng thái nào', async () => {
    const tx = makeTx({ occupying: other });
    await expect(service.startExaminationIfNeeded(tx as any, waiting, 'doc-01')).rejects.toThrow(ConflictException);
    expect(tx.encounter.updateMany).not.toHaveBeenCalled();
    expect(tx.doctorQueueEntry.updateMany).not.toHaveBeenCalled();
  });

  it('cho bắt đầu khi ca kia đã tạm dừng hoặc đã chỉ định (không còn ca chiếm bác sĩ)', async () => {
    const tx = makeTx();
    await expect(service.startExaminationIfNeeded(tx as any, waiting, 'doc-01')).resolves.toBe(true);
    expect(tx.encounter.findFirst.mock.calls[0][0].where).toMatchObject({
      doctorId: 'doc-01',
      encounterId: { not: 'enc-B' },
      status: EncounterStatus.IN_PROGRESS,
      doctorQueueEntry: { is: { status: DoctorQueueStatus.IN_PROGRESS } },
    });
  });

  it('tiếp tục ca tạm dừng: bị chặn khi đang bận, chuyển lại in_progress khi rảnh', async () => {
    const busy = makeTx({ occupying: other, entryStatus: 'paused' });
    await expect(service.startExaminationIfNeeded(busy as any, inProgress, 'doc-01')).rejects.toThrow(ConflictException);

    const free = makeTx({ entryStatus: 'paused' });
    await service.startExaminationIfNeeded(free as any, inProgress, 'doc-01');
    expect(free.doctorQueueEntry.updateMany).toHaveBeenCalledWith({
      where: { encounterId: 'enc-B', status: 'paused' },
      data: { status: 'in_progress' },
    });
  });

  it('ghi tiếp trên ca đang khám không bị chặn', async () => {
    const tx = makeTx({ occupying: other, entryStatus: 'in_progress' });
    await expect(service.startExaminationIfNeeded(tx as any, inProgress, 'doc-01')).resolves.toBe(false);
  });

  it('tạm dừng: idempotent, từ chối ca không ở trạng thái đang khám', async () => {
    await expect(service.pauseExamination(makeTx() as any, 'enc-B', 'doc-01')).resolves.toBe(true);

    const paused = makeTx({ entryStatus: 'paused' });
    paused.doctorQueueEntry.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.pauseExamination(paused as any, 'enc-B', 'doc-01')).resolves.toBe(false);

    const done = makeTx({ entryStatus: 'done' });
    done.doctorQueueEntry.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.pauseExamination(done as any, 'enc-B', 'doc-01')).rejects.toThrow(BadRequestException);
  });

  it('huỷ hết chỉ định khi bác sĩ đã nhận ca khác: ca cũ chuyển sang tạm dừng', async () => {
    const busy = makeTx({ occupying: other });
    await pauseIfDoctorBusy(busy as any, 'enc-B');
    expect(busy.doctorQueueEntry.updateMany).toHaveBeenCalledWith({
      where: { encounterId: 'enc-B', status: 'in_progress' },
      data: { status: 'paused' },
    });

    const free = makeTx();
    await pauseIfDoctorBusy(free as any, 'enc-B');
    expect(free.doctorQueueEntry.updateMany).not.toHaveBeenCalled();
  });
});

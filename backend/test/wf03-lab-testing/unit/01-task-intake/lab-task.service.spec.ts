/**
 * WF-03 · Bước tiếp nhận nhiệm vụ cận lâm sàng (LabTaskService).
 * Vòng đời: payment_pending -> ready -> in_progress -> completed
 *                                   \-> on_hold -> ready | cancelled
 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { LabTaskService } from '../../../../src/modules/lab-test/lab-task-intake/lab-task.service';
import { LAB_TASK_EXCEPTION_REPORTED_EVENT } from '../../../../src/modules/lab-test/lab-task-intake/events/lab-task-exception-reported.event';
import { LAB_TASK_EXCEPTION_RESOLVED_EVENT } from '../../../../src/modules/lab-test/lab-task-intake/events/lab-task-exception-resolved.event';
import { ACTOR_ROLE } from '../../../../src/common/constants/actor-role.constant';
import { actorRoleMock, createPrismaMock, emitterMock } from '../../support/mocks';

const task = (over: Record<string, unknown> = {}) => ({
    taskId: 't1',
    orderItemId: 'oi1',
    diagnosticRoomId: 'room-lab',
    status: 'ready',
    priority: 'routine',
    paymentVerified: true,
    assignedStaffUserId: null,
    ...over,
});

describe('WF-03 / Task intake — LabTaskService', () => {
    let prisma: any, rooms: any, payment: any, events: any, roles: any, progress: any, service: LabTaskService;

    beforeEach(() => {
        prisma = createPrismaMock();
        rooms = { isStaffAssignedToRoom: jest.fn().mockResolvedValue(true) };
        payment = { isOrderItemPaid: jest.fn().mockResolvedValue(false) };
        events = emitterMock();
        roles = actorRoleMock();
        progress = { recomputeForTask: jest.fn() };
        service = new LabTaskService(prisma, rooms, payment, events, roles, progress);

        prisma.diagnosticTask.findUnique.mockResolvedValue(task());
        prisma.diagnosticTask.findUniqueOrThrow.mockResolvedValue(task({ status: 'in_progress' }));
        prisma.diagnosticTask.updateMany.mockResolvedValue({ count: 1 });
        prisma.diagnosticTask.update.mockImplementation(async ({ data }: any) => task(data));
        prisma.diagnosticOrderItem.updateMany.mockResolvedValue({ count: 1 });
    });

    describe('listWorklist', () => {
        it('sắp stat > urgent > routine, giữ thứ tự hàng đợi trong cùng mức, priority lạ xếp cuối', async () => {
            prisma.diagnosticTask.findMany.mockResolvedValue([
                task({ taskId: 'r1' }),
                task({ taskId: 'x', priority: 'unknown' }),
                task({ taskId: 'u1', priority: 'urgent' }),
                task({ taskId: 's1', priority: 'stat' }),
                task({ taskId: 'r2' }),
            ]);
            const result = await service.listWorklist({} as any);
            expect(result.map((t) => t.taskId)).toEqual(['s1', 'u1', 'r1', 'r2', 'x']);
        });

        it('dựng bộ lọc từ query và cắt theo limit SAU khi sắp ưu tiên', async () => {
            prisma.diagnosticTask.findMany.mockResolvedValue([task({ taskId: 'r' }), task({ taskId: 's', priority: 'stat' })]);
            const result = await service.listWorklist({ diagnosticRoomId: 'room-lab', status: 'ready', modality: 'ecg', limit: 1 } as any);

            expect(result.map((t) => t.taskId)).toEqual(['s']);
            const args = prisma.diagnosticTask.findMany.mock.calls[0][0];
            expect(args.where).toEqual({ diagnosticRoomId: 'room-lab', status: 'ready', diagnosticRoom: { modality: 'ecg' } });
            expect(args.orderBy).toEqual([{ readyAt: 'asc' }, { createdAt: 'asc' }]);
        });
    });

    it('getById: không tồn tại -> 404', async () => {
        prisma.diagnosticTask.findUnique.mockResolvedValue(null);
        await expect(service.getById('nope')).rejects.toBeInstanceOf(NotFoundException);
    });

    describe('verifyPayment (SE03 gọi service-to-service)', () => {
        it('task payment_pending -> ready, ghi paymentVerified + readyAt bằng cập nhật có điều kiện', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'payment_pending', paymentVerified: false }));
            await service.verifyPayment('t1');
            expect(prisma.diagnosticTask.updateMany).toHaveBeenCalledWith({
                where: { taskId: 't1', status: 'payment_pending' },
                data: expect.objectContaining({ status: 'ready', paymentVerified: true, readyAt: expect.any(Date) }),
            });
            expect(prisma.diagnosticTask.update).not.toHaveBeenCalled();
        });

        it('task đã đi xa hơn nhưng chưa ghi thanh toán -> chỉ ghi cờ, KHÔNG lùi trạng thái', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'on_hold', paymentVerified: false }));
            prisma.diagnosticTask.updateMany.mockResolvedValue({ count: 0 });
            await service.verifyPayment('t1');
            expect(prisma.diagnosticTask.update.mock.calls[0][0].data).not.toHaveProperty('status');
        });

        it('gọi lần 2 (đã xác nhận) -> idempotent', async () => {
            prisma.diagnosticTask.updateMany.mockResolvedValue({ count: 0 });
            await service.verifyPayment('t1');
            expect(prisma.diagnosticTask.update).not.toHaveBeenCalled();
        });
    });

    describe('receive — tiếp nhận (chặn thanh toán + tranh chấp)', () => {
        it('ready -> in_progress, tự gán KTV tiếp nhận và tính lại Order/Encounter trong cùng transaction', async () => {
            await service.receive('t1', 'tech-1');
            expect(roles.assertActorRole).toHaveBeenCalledWith('tech-1', [ACTOR_ROLE.LAB_STAFF]);
            expect(prisma.diagnosticTask.updateMany).toHaveBeenCalledWith({
                where: { taskId: 't1', status: 'ready', assignedStaffUserId: null },
                data: expect.objectContaining({ status: 'in_progress', assignedStaffUserId: 'tech-1', startedAt: expect.any(Date) }),
            });
            expect(progress.recomputeForTask).toHaveBeenCalledWith('t1', prisma);
        });

        it('chưa thanh toán -> 403, không đổi trạng thái', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'payment_pending', paymentVerified: false }));
            await expect(service.receive('t1', 'tech-1')).rejects.toBeInstanceOf(ForbiddenException);
            expect(prisma.diagnosticTask.updateMany).not.toHaveBeenCalled();
        });

        it('hoá đơn đã trả nhưng task chưa được báo -> tự nâng lên ready rồi tiếp nhận', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'payment_pending', paymentVerified: false }));
            payment.isOrderItemPaid.mockResolvedValue(true);
            await service.receive('t1', 'tech-1');
            const statuses = prisma.diagnosticTask.updateMany.mock.calls.map(([a]: any) => a.data.status);
            expect(statuses).toEqual(['ready', 'in_progress']);
        });

        it.each(['in_progress', 'on_hold', 'completed', 'cancelled'])('trạng thái %s -> 400', async (status) => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status }));
            await expect(service.receive('t1', 'tech-1')).rejects.toBeInstanceOf(BadRequestException);
        });

        it('đã phân công cho KTV khác -> 403', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ assignedStaffUserId: 'tech-2' }));
            await expect(service.receive('t1', 'tech-1')).rejects.toBeInstanceOf(ForbiddenException);
        });

        it('KTV không thuộc phòng -> 400', async () => {
            rooms.isStaffAssignedToRoom.mockResolvedValue(false);
            await expect(service.receive('t1', 'tech-1')).rejects.toBeInstanceOf(BadRequestException);
        });

        it('thua cuộc đua: KTV khác vừa bắt đầu -> 400 theo trạng thái mới, không recompute', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValueOnce(task()).mockResolvedValueOnce(task({ status: 'in_progress' }));
            prisma.diagnosticTask.updateMany.mockResolvedValue({ count: 0 });
            await expect(service.receive('t1', 'tech-1')).rejects.toBeInstanceOf(BadRequestException);
            expect(progress.recomputeForTask).not.toHaveBeenCalled();
        });

        it('thua cuộc đua: vẫn ready nhưng vừa bị gán người khác -> 409', async () => {
            prisma.diagnosticTask.findUnique
                .mockResolvedValueOnce(task())
                .mockResolvedValueOnce(task({ assignedStaffUserId: 'tech-2' }));
            prisma.diagnosticTask.updateMany.mockResolvedValue({ count: 0 });
            await expect(service.receive('t1', 'tech-1')).rejects.toBeInstanceOf(ConflictException);
        });

        it('người gọi không phải LAB_STAFF -> lỗi vai trò, không đọc task', async () => {
            roles.assertActorRole.mockRejectedValue(new ForbiddenException());
            await expect(service.receive('t1', 'doctor')).rejects.toBeInstanceOf(ForbiddenException);
            expect(prisma.diagnosticTask.findUnique).not.toHaveBeenCalled();
        });
    });

    describe('assign', () => {
        const dto = { assignedStaffUserId: 'tech-2' };

        it('gán KTV thuộc phòng', async () => {
            await service.assign('t1', dto, 'tech-1');
            expect(prisma.diagnosticTask.update).toHaveBeenCalledWith({ where: { taskId: 't1' }, data: dto });
        });

        it('gán lại đúng người đang giữ -> no-op', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ assignedStaffUserId: 'tech-2' }));
            await service.assign('t1', dto, 'tech-1');
            expect(prisma.diagnosticTask.update).not.toHaveBeenCalled();
        });

        it.each(['completed', 'cancelled'])('task %s -> 400', async (status) => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status }));
            await expect(service.assign('t1', dto, 'tech-1')).rejects.toBeInstanceOf(BadRequestException);
        });

        it('KTV được gán không thuộc phòng -> 400', async () => {
            rooms.isStaffAssignedToRoom.mockResolvedValue(false);
            await expect(service.assign('t1', dto, 'tech-1')).rejects.toBeInstanceOf(BadRequestException);
        });
    });

    describe('reportException / resolveException', () => {
        const report = { reasonCode: 'specimen_rejected', detail: 'mẫu đông' } as any;

        it('phòng báo ngoại lệ -> on_hold + phát event, không tự huỷ chỉ định', async () => {
            await service.reportException('t1', report, 'tech-1');
            expect(prisma.diagnosticTask.updateMany).toHaveBeenCalledWith({
                where: { taskId: 't1', status: { notIn: ['completed', 'cancelled', 'on_hold'] } },
                data: { status: 'on_hold' },
            });
            expect(events.emit).toHaveBeenCalledWith(
                LAB_TASK_EXCEPTION_REPORTED_EVENT,
                expect.objectContaining({ labTaskId: 't1', reasonCode: 'specimen_rejected' }),
            );
            expect(prisma.diagnosticOrderItem.updateMany).not.toHaveBeenCalled();
        });

        it('task đã kết thúc -> 400, không phát event', async () => {
            prisma.diagnosticTask.updateMany.mockResolvedValue({ count: 0 });
            await expect(service.reportException('t1', report, 'tech-1')).rejects.toBeInstanceOf(BadRequestException);
            expect(events.emit).not.toHaveBeenCalled();
        });

        it('bác sĩ chọn retry -> ready, xoá KTV và mốc nhận cũ', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'on_hold' }));
            await service.resolveException('t1', { decision: 'retry' } as any, 'doc-1');
            expect(roles.assertActorRole).toHaveBeenCalledWith('doc-1', [ACTOR_ROLE.DOCTOR]);
            expect(prisma.diagnosticTask.updateMany).toHaveBeenCalledWith({
                where: { taskId: 't1', status: 'on_hold' },
                data: { status: 'ready', assignedStaffUserId: null, receivedAt: null, startedAt: null },
            });
            expect(events.emit).toHaveBeenCalledWith(LAB_TASK_EXCEPTION_RESOLVED_EVENT, expect.objectContaining({ decision: 'retry' }));
        });

        it('bác sĩ chọn cancel -> task và order item cùng cancelled', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'on_hold' }));
            await service.resolveException('t1', { decision: 'cancel', reason: 'BN từ chối' } as any, 'doc-1');
            expect(prisma.diagnosticOrderItem.updateMany).toHaveBeenCalledWith({
                where: { orderItemId: 'oi1', status: 'ordered' },
                data: { status: 'cancelled' },
            });
            expect(events.emit).toHaveBeenCalledWith(LAB_TASK_EXCEPTION_RESOLVED_EVENT, expect.objectContaining({ decision: 'cancel' }));
        });

        it('task không ở on_hold -> 400', async () => {
            await expect(service.resolveException('t1', { decision: 'retry' } as any, 'doc-1')).rejects.toBeInstanceOf(BadRequestException);
        });

        it('quyết định khác vừa xử lý trước -> 409', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'on_hold' }));
            prisma.diagnosticTask.updateMany.mockResolvedValue({ count: 0 });
            await expect(service.resolveException('t1', { decision: 'retry' } as any, 'doc-1')).rejects.toBeInstanceOf(ConflictException);
        });
    });

    describe('applyCancellationFromOrder (SE02 huỷ chỉ định)', () => {
        it('không có task -> null', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(null);
            await expect(service.applyCancellationFromOrder('oi1', 'doc-1')).resolves.toBeNull();
        });

        it('task completed -> giữ nguyên, không ghi đè kết quả đã có', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'completed' }));
            await service.applyCancellationFromOrder('oi1', 'doc-1');
            expect(prisma.diagnosticTask.updateMany).not.toHaveBeenCalled();
        });
    });

    describe('assertReadyForResultEntry', () => {
        it('chưa thanh toán -> 403', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'in_progress', paymentVerified: false }));
            await expect(service.assertReadyForResultEntry('t1')).rejects.toBeInstanceOf(ForbiddenException);
        });

        it('chưa tiếp nhận -> 400', async () => {
            await expect(service.assertReadyForResultEntry('t1')).rejects.toBeInstanceOf(BadRequestException);
        });

        it('in_progress + đã trả tiền -> trả task', async () => {
            prisma.diagnosticTask.findUnique.mockResolvedValue(task({ status: 'in_progress' }));
            await expect(service.assertReadyForResultEntry('t1')).resolves.toMatchObject({ taskId: 't1' });
        });
    });
});

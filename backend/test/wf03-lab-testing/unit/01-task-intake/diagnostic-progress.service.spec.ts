/**
 * WF-03 · Tính lại DiagnosticOrder.status và Encounter.status từ trạng thái các DiagnosticTask.
 */
import { DiagnosticProgressService } from '../../../../src/modules/lab-test/lab-task-intake/diagnostic-progress.service';
import { createPrismaMock } from '../../support/mocks';

const item = (taskStatus: string | null, status = 'ordered') => ({ status, task: taskStatus ? { status: taskStatus } : null });

describe('WF-03 / Task intake — DiagnosticProgressService', () => {
    let prisma: any, service: DiagnosticProgressService;

    beforeEach(() => {
        prisma = createPrismaMock();
        service = new DiagnosticProgressService(prisma);
        prisma.encounter.updateMany.mockResolvedValue({ count: 1 });
    });

    describe('trạng thái Order', () => {
        it.each([
            ['cancelled', [item('cancelled'), item(null, 'cancelled')]],
            ['completed', [item('completed'), item('completed'), item('cancelled')]],
            ['in_progress', [item('completed'), item('ready')]],
            ['in_progress', [item('in_progress'), item('payment_pending')]],
            ['ordered', [item('ready'), item('payment_pending')]],
        ])('=> %s', async (expected, items) => {
            prisma.diagnosticOrder.findUnique.mockResolvedValue({ status: 'x', completedAt: null, items });
            await expect(service.recomputeOrderStatus('o1')).resolves.toBe(expected);
            expect(prisma.diagnosticOrder.update).toHaveBeenCalledWith({
                where: { orderId: 'o1' },
                data: { status: expected, completedAt: expected === 'completed' ? expect.any(Date) : null },
            });
        });

        it('không đổi -> không ghi DB (idempotent, giữ completedAt cũ)', async () => {
            prisma.diagnosticOrder.findUnique.mockResolvedValue({ status: 'completed', completedAt: new Date(0), items: [item('completed')] });
            await service.recomputeOrderStatus('o1');
            expect(prisma.diagnosticOrder.update).not.toHaveBeenCalled();
        });
    });

    describe('trạng thái Encounter', () => {
        const setup = (current: string, taskStatuses: (string | null)[]) => {
            prisma.encounter.findUnique.mockResolvedValue({ status: current });
            prisma.diagnosticOrder.findMany.mockResolvedValue([{ items: taskStatuses.map((s) => ({ task: s ? { status: s } : null })) }]);
        };

        it.each([
            ['awaiting_diagnostics', ['in_progress', 'ready'], 'diagnostics_in_progress'],
            ['diagnostics_in_progress', ['completed', 'completed'], 'awaiting_review'],
            ['diagnostics_in_progress', ['completed', 'cancelled'], 'awaiting_review'],
            ['diagnostics_in_progress', ['completed', 'ready'], 'diagnostics_in_progress'],
        ])('%s + task %j -> %s', async (current, statuses, expected) => {
            setup(current, statuses);
            await expect(service.recomputeEncounterStage('e1')).resolves.toEqual({ before: current, after: expected });
        });

        it.each(['in_progress', 'completed', 'cancelled'])('encounter %s nằm ngoài phạm vi WF-03 -> không đụng', async (status) => {
            setup(status, ['completed']);
            await expect(service.recomputeEncounterStage('e1')).resolves.toEqual({ before: status, after: status });
            expect(prisma.encounter.updateMany).not.toHaveBeenCalled();
        });

        it('ghi theo CAS; bị request khác đổi trước -> giữ trạng thái cũ', async () => {
            setup('diagnostics_in_progress', ['completed']);
            prisma.encounter.updateMany.mockResolvedValue({ count: 0 });
            const result = await service.recomputeEncounterStage('e1');
            expect(prisma.encounter.updateMany).toHaveBeenCalledWith({
                where: { encounterId: 'e1', status: 'diagnostics_in_progress' },
                data: { status: 'awaiting_review' },
            });
            expect(result.after).toBe('diagnostics_in_progress');
        });
    });

    it('recomputeForTask: báo encounterBecameAwaitingReview đúng ở lần chuyển vào awaiting_review', async () => {
        prisma.diagnosticTask.findUnique.mockResolvedValue({ orderItem: { orderId: 'o1', order: { encounterId: 'e1' } } });
        prisma.diagnosticOrder.findUnique.mockResolvedValue({ status: 'in_progress', completedAt: null, items: [item('completed')] });
        prisma.diagnosticOrder.findMany.mockResolvedValue([{ items: [{ task: { status: 'completed' } }] }]);
        prisma.encounter.findUnique
            .mockResolvedValueOnce({ status: 'diagnostics_in_progress' })
            .mockResolvedValueOnce({ status: 'awaiting_review' });

        const first = await service.recomputeForTask('t1');
        const second = await service.recomputeForTask('t1');

        expect(first).toMatchObject({ orderStatus: 'completed', encounterBecameAwaitingReview: true });
        expect(second).toMatchObject({ encounterBecameAwaitingReview: false });
    });

    it('recomputeForTask: task không tồn tại -> null', async () => {
        prisma.diagnosticTask.findUnique.mockResolvedValue(null);
        await expect(service.recomputeForTask('t1')).resolves.toBeNull();
    });
});

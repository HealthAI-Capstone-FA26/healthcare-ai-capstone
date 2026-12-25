/**
 * WF-03 · 'lab-result.submitted' -> đồng bộ ResultValueAlert -> đẩy realtime -> báo bác sĩ; vòng đời cảnh báo.
 */
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { LabResultDetectionListener } from '../../../../src/modules/lab-test/lab-anomaly/listeners/lab-result-detection.listener';
import { LabResultAlertService } from '../../../../src/modules/lab-test/lab-anomaly/lab-result-alert.service';
import { LabResultDetectionOrchestrator } from '../../../../src/modules/lab-test/lab-anomaly/orchestrators/lab-result-detection.orchestrator';
import { LabPatientContextResolver } from '../../../../src/modules/lab-test/lab-anomaly/resolvers/lab-patient-context.resolver';
import { actorRoleMock, createPrismaMock } from '../../support/mocks';

const detected = (riskLevel: string | null) => ({
    resultValueId: 'v1', parameterId: 'p1', isAbnormal: !!riskLevel, riskLevel, thresholdId: 'th', expectedMin: 3.5, expectedMax: 5.1,
});

describe('WF-03 / Critical alerts — LabResultDetectionOrchestrator', () => {
    let prisma: any, detector: { detect: jest.Mock }, orchestrator: LabResultDetectionOrchestrator;
    const open = (...rows: any[]) => prisma.resultValueAlert.findMany.mockResolvedValue(rows);

    beforeEach(() => {
        prisma = createPrismaMock();
        detector = { detect: jest.fn().mockResolvedValue([detected('critical')]) };
        const context = { resolve: jest.fn().mockResolvedValue({ encounterId: 'e1', doctorUserId: 'doc' }) };
        orchestrator = new LabResultDetectionOrchestrator(prisma, detector as any, context as any);
        prisma.diagnosticResult.findUniqueOrThrow.mockResolvedValue({
            findings: null, overallConclusion: null,
            values: [{ resultValueId: 'v1', parameter: { parameterName: 'Kali' } }],
        });
        prisma.resultValueAlert.create.mockResolvedValue({ alertId: 'al1' });
        open();
    });

    it('bất thường lần đầu -> tạo alert active, đánh dấu isAbnormal, trả newAlerts', async () => {
        const out = await orchestrator.run('res1');
        expect(prisma.resultValue.update).toHaveBeenCalledWith({ where: { resultValueId: 'v1' }, data: { isAbnormal: true } });
        expect(prisma.resultValueAlert.create.mock.calls[0][0].data).toMatchObject({ status: 'active', riskLevel: 'critical', encounterId: 'e1' });
        expect(out.newAlerts).toEqual([{ alertId: 'al1', resultValueId: 'v1', parameterName: 'Kali', riskLevel: 'critical' }]);
    });

    it('chạy lại (idempotent): alert đã có cùng mức -> không tạo, không báo lại', async () => {
        open({ alertId: 'al1', riskLevel: 'critical' });
        const out = await orchestrator.run('res1');
        expect(out.newAlerts).toEqual([]);
        expect(prisma.resultValueAlert.create).not.toHaveBeenCalled();
        expect(prisma.resultValueAlert.update).not.toHaveBeenCalled();
    });

    it('đổi mức -> cập nhật alert cũ; alert thừa bị resolved', async () => {
        open({ alertId: 'al1', riskLevel: 'high' }, { alertId: 'al2', riskLevel: 'high' });
        await orchestrator.run('res1');
        expect(prisma.resultValueAlert.update.mock.calls[0][0]).toMatchObject({ where: { alertId: 'al1' }, data: { riskLevel: 'critical' } });
        expect(prisma.resultValueAlert.updateMany).toHaveBeenCalledWith({ where: { alertId: { in: ['al2'] } }, data: { status: 'resolved' } });
    });

    it('đính chính về bình thường -> alert mở chuyển resolved', async () => {
        detector.detect.mockResolvedValue([detected(null)]);
        open({ alertId: 'al1', riskLevel: 'critical' });
        await orchestrator.run('res1');
        expect(prisma.resultValueAlert.updateMany).toHaveBeenCalledWith({ where: { alertId: { in: ['al1'] } }, data: { status: 'resolved' } });
    });

    it('quét luôn văn bản mô tả', async () => {
        prisma.diagnosticResult.findUniqueOrThrow.mockResolvedValue({ findings: 'Chèn ép tim', values: [] });
        detector.detect.mockResolvedValue([]);
        expect((await orchestrator.run('res1')).narrativeFlags[0].code).toBe('CARDIAC_TAMPONADE');
    });

    it('LabPatientContextResolver: lấy tuổi/giới, encounter và bác sĩ chỉ định', async () => {
        prisma.diagnosticResult.findUniqueOrThrow.mockResolvedValue({
            task: { orderItem: { order: { doctor: null, encounter: { encounterId: 'e1', patientId: 'pt', patient: { dateOfBirth: null, gender: 'female' } } } } },
        });
        await expect(new LabPatientContextResolver(prisma).resolve('res1')).resolves.toEqual({
            dateOfBirth: null, gender: 'female', encounterId: 'e1', patientId: 'pt', doctorUserId: null,
        });
    });
});

describe('WF-03 / Critical alerts — LabResultDetectionListener', () => {
    let orchestrator: any, gateway: any, completion: any, dispatcher: any, listener: LabResultDetectionListener;
    const output = (over: Record<string, unknown> = {}) => ({
        results: [detected('critical')], narrativeFlags: [], encounterId: 'e1', doctorUserId: 'doc',
        newAlerts: [
            { alertId: 'al1', parameterName: 'Kali', riskLevel: 'critical' },
            { alertId: 'al2', parameterName: 'Na', riskLevel: 'high' },
        ],
        ...over,
    });
    const submit = (notifyCompletion = false) => listener.handleLabResultSubmitted({ labResultId: 'res1', notifyCompletion });

    beforeEach(() => {
        orchestrator = { run: jest.fn().mockResolvedValue(output()) };
        gateway = { pushAlertUpdate: jest.fn() };
        completion = { notifyForResult: jest.fn() };
        dispatcher = { dispatch: jest.fn() };
        listener = new LabResultDetectionListener(orchestrator, gateway, completion, dispatcher);
    });

    it('đẩy realtime và chỉ thông báo bác sĩ cho mức critical', async () => {
        await submit();
        expect(gateway.pushAlertUpdate).toHaveBeenCalledWith(expect.objectContaining({ labResultId: 'res1', encounterId: 'e1', abnormalCount: 1 }));
        expect(dispatcher.dispatch).toHaveBeenCalledTimes(1);
        expect(dispatcher.dispatch).toHaveBeenCalledWith(
            expect.objectContaining({ recipient: { userId: 'doc' }, notificationType: 'critical_value_alert', referenceId: 'al1' }),
            ['in_app'],
        );
        expect(completion.notifyForResult).not.toHaveBeenCalled();
    });

    it('phát hiện trong văn bản chỉ báo 1 lần dù detection chạy lại', async () => {
        orchestrator.run.mockResolvedValue(
            output({ newAlerts: [], narrativeFlags: [{ code: 'X', label: 'x', severity: 'critical', certainty: 'present', field: 'findings', excerpt: 'x' }] }),
        );
        await submit();
        await submit();
        expect(dispatcher.dispatch).toHaveBeenCalledTimes(1);
    });

    it('detection lỗi -> vẫn gửi thông báo hoàn tất', async () => {
        orchestrator.run.mockRejectedValue(new Error('boom'));
        await expect(submit(true)).resolves.toBeUndefined();
        expect(completion.notifyForResult).toHaveBeenCalledWith('res1');
    });
});

describe('WF-03 / Critical alerts — LabResultAlertService', () => {
    let prisma: any, orchestrator: { run: jest.Mock }, service: LabResultAlertService;
    beforeEach(() => {
        prisma = createPrismaMock();
        orchestrator = { run: jest.fn().mockResolvedValue({ results: [] }) };
        service = new LabResultAlertService(prisma, actorRoleMock() as any, orchestrator as any);
    });

    it('confirm chỉ từ active (CAS), ghi người xác nhận', async () => {
        prisma.resultValueAlert.updateMany.mockResolvedValue({ count: 1 });
        await service.confirm('al1', 'doc');
        expect(prisma.resultValueAlert.updateMany.mock.calls[0][0]).toMatchObject({
            where: { alertId: 'al1', status: 'active' }, data: { status: 'confirmed', confirmedByUserId: 'doc' },
        });
    });

    it('resolve từ active hoặc confirmed', async () => {
        prisma.resultValueAlert.updateMany.mockResolvedValue({ count: 1 });
        await service.resolve('al1', 'doc');
        expect(prisma.resultValueAlert.updateMany.mock.calls[0][0].where.status).toEqual({ in: ['active', 'confirmed'] });
    });

    it.each([[{ status: 'resolved' }, ConflictException], [null, NotFoundException]])('chuyển trạng thái sai (%j) -> lỗi', async (row, error) => {
        prisma.resultValueAlert.updateMany.mockResolvedValue({ count: 0 });
        prisma.resultValueAlert.findUnique.mockResolvedValue(row);
        await expect(service.confirm('al1', 'doc')).rejects.toBeInstanceOf(error);
    });

    it('lọc theo status không hợp lệ -> 400; detect thủ công kết quả không tồn tại -> 404', async () => {
        await expect(service.listByEncounter('e1', 'xxx')).rejects.toBeInstanceOf(BadRequestException);
        prisma.diagnosticResult.findUnique.mockResolvedValue(null);
        await expect(service.detect('res1', 'doc')).rejects.toBeInstanceOf(NotFoundException);
        expect(orchestrator.run).not.toHaveBeenCalled();
    });
});

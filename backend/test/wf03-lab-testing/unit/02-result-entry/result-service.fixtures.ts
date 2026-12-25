import { LabResultService } from '../../../../src/modules/lab-test/lab-result-entry/lab-result.service';
import { actorRoleMock, createPrismaMock, emitterMock } from '../../support/mocks';

export const param = (id: string, code: string, over: Record<string, unknown> = {}) => ({
    parameterId: id,
    parameterCode: code,
    dataType: 'numeric',
    serviceId: 'svc',
    ...over,
});

export const serviceOf = (resultKind: string, modality: string) => ({
    serviceId: 'svc',
    serviceName: `Dịch vụ ${modality}`,
    resultKind,
    modality,
});

/** Bản ghi DiagnosticResult đang là nháp, sẵn để sửa / Complete / ký. */
export const draft = (over: Record<string, any> = {}) => ({
    resultId: 'res1',
    taskId: 't1',
    findings: null,
    overallConclusion: null,
    resultStatus: 'preliminary',
    signedAt: null,
    completedAt: null,
    completedByUserId: null,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    values: [],
    attachments: [],
    task: { status: 'in_progress', orderItem: { serviceId: 'svc', service: serviceOf('parametric', 'blood_test') } },
    ...over,
});

export function setup(ecgStorage?: any) {
    const prisma = createPrismaMock();
    const tasks = { assertReadyForResultEntry: jest.fn(), markCompleted: jest.fn() };
    const progress = { recomputeForTask: jest.fn().mockResolvedValue({ encounterBecameAwaitingReview: false }) };
    const events = emitterMock();
    const roles = actorRoleMock();
    const ocr = { getAcceptedScan: jest.fn() };
    const service = new LabResultService(prisma, tasks as any, progress as any, events as any, roles as any, ocr as any, ecgStorage);
    return { prisma, tasks, progress, events, roles, ocr, service };
}

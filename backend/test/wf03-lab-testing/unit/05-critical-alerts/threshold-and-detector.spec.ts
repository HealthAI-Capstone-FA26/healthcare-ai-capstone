/**
 * WF-03 · Ngưỡng tham chiếu theo tuổi/giới và bộ phát hiện bất thường theo luật.
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RuleBasedLabDetector } from '../../../../src/modules/lab-test/lab-anomaly/detectors/rule-based.detector';
import { LabReferenceRangeService } from '../../../../src/modules/lab-test/lab-reference-range/lab-reference-range.service';
import { ResultThresholdResolver } from '../../../../src/modules/lab-test/lab-reference-range/result-threshold.resolver';
import { createPrismaMock } from '../../support/mocks';

const band = (riskLevel: string, rangeMin: number | null, rangeMax: number | null, over: Record<string, unknown> = {}) => ({
    thresholdId: `th-${riskLevel}`, riskLevel, rangeMin, rangeMax, gender: null, effectiveFrom: new Date('2025-01-01Z'), ...over,
});
const K_BANDS = [band('critical', null, 2.5), band('low', 2.6, 3.4), band('normal', 3.5, 5.1), band('high', 5.2, 6.4), band('critical', 6.5, null)];

describe('WF-03 / Critical alerts — ResultThresholdResolver', () => {
    let prisma: any, resolver: ResultThresholdResolver;
    beforeEach(() => {
        prisma = createPrismaMock();
        resolver = new ResultThresholdResolver(prisma);
    });

    it('tính tuổi theo sinh nhật', () => {
        const dob = new Date(1980, 11, 20);
        expect(resolver.calculateAge(dob, new Date(2026, 11, 19))).toBe(45);
        expect(resolver.calculateAge(dob, new Date(2026, 11, 20))).toBe(46);
    });

    it('ưu tiên dòng đúng giới tính và phiên bản effectiveFrom mới nhất', async () => {
        const newest = new Date('2026-01-01Z');
        prisma.resultParameterThreshold.findMany.mockResolvedValue([
            band('normal', 13, 17, { gender: 'male', effectiveFrom: newest }),
            band('normal', 12, 16, { effectiveFrom: newest }),
            band('normal', 14, 18, { gender: 'male' }),
        ]);
        const rows = await resolver.findApplicableRows('p', 40, 'male', new Date('2026-06-01Z'));
        expect(rows.map((r) => Number(r.rangeMin))).toEqual([13]);
    });

    it('không biết tuổi -> chỉ lấy ngưỡng không ràng buộc tuổi', async () => {
        prisma.resultParameterThreshold.findMany.mockResolvedValue([]);
        await resolver.findApplicableRows('p', null, null, new Date());
        expect(prisma.resultParameterThreshold.findMany.mock.calls[0][0].where).toMatchObject({ ageMin: null, ageMax: null, OR: [{ gender: null }] });
    });
});

describe('WF-03 / Critical alerts — RuleBasedLabDetector', () => {
    const resolver = { findApplicableRows: jest.fn(), calculateAge: () => 40 } as any;
    const detector = new RuleBasedLabDetector(resolver);
    const value = (over: Record<string, unknown>, dataType = 'numeric') => ({
        resultValueId: 'v1', parameterId: 'p1', valueNumeric: null, valueBoolean: null,
        parameter: { dataType, parameterName: 'Kali', parameterCode: 'K', unit: 'mmol/L' }, ...over,
    });
    const detect = (v: unknown) =>
        detector.detect({ values: [v], resultedAt: new Date(), patientContext: { dateOfBirth: new Date('1986-01-01Z'), gender: 'male' } } as any);

    beforeEach(() => resolver.findApplicableRows.mockResolvedValue(K_BANDS));

    it.each([
        [2.0, true, 'critical'], [3.0, true, 'low'], [3.5, false, null], [5.1, false, null], [5.8, true, 'high'], [7.0, true, 'critical'],
    ])('K = %s -> bất thường=%s, mức=%s', async (n, isAbnormal, riskLevel) => {
        const [r] = await detect(value({ valueNumeric: n }));
        expect(r).toMatchObject({ isAbnormal, riskLevel, expectedMin: 3.5, expectedMax: 5.1 });
    });

    it('chưa cấu hình ngưỡng -> không kết luận bất thường', async () => {
        resolver.findApplicableRows.mockResolvedValue([]);
        const [r] = await detect(value({ valueNumeric: 99 }));
        expect(r).toMatchObject({ isAbnormal: false, riskLevel: null, thresholdId: null });
    });

    it('boolean true = bất thường mức high', async () => {
        const [r] = await detect(value({ valueBoolean: true }, 'boolean'));
        expect(r).toMatchObject({ isAbnormal: true, riskLevel: 'high' });
    });

    it('tham số text và giá trị trống bị bỏ qua', async () => {
        await expect(detect(value({}, 'text'))).resolves.toEqual([]);
        await expect(detect(value({}))).resolves.toEqual([]);
    });

    it('preview (dùng khi quét OCR): giá trị rơi vào khe giữa 2 dải -> noMatchingBand', async () => {
        const preview = await detector.previewNumeric({ parameterId: 'p1', parameterName: 'Kali', unit: 'mmol/L', value: 3.45, age: 40, gender: 'male', at: new Date() });
        expect(preview).toMatchObject({ noMatchingBand: true, isAbnormal: false, hasThresholds: true });
    });
});

describe('WF-03 / Critical alerts — LabReferenceRangeService', () => {
    let prisma: any, service: LabReferenceRangeService;
    beforeEach(() => {
        prisma = createPrismaMock();
        service = new LabReferenceRangeService(prisma, new ResultThresholdResolver(prisma));
    });

    it('trả dải ngưỡng cho từng tham số; tham số chưa cấu hình bị bỏ', async () => {
        prisma.patient.findUnique.mockResolvedValue({ dateOfBirth: new Date('1980-01-01Z'), gender: 'male' });
        prisma.resultParameter.findMany.mockResolvedValue([{ parameterId: 'k', parameterCode: 'K' }, { parameterId: 'note', parameterCode: 'NOTE' }]);
        prisma.resultParameterThreshold.findMany.mockImplementation(async ({ where }: any) => (where.parameterId === 'k' ? K_BANDS : []));
        const result = await service.getReferenceRanges('pt', 'svc');
        expect(result.map((p) => p.parameterCode)).toEqual(['K']);
        expect(result[0].bands).toHaveLength(5);
    });

    it('không có bệnh nhân -> 404; không có ngày sinh -> 400', async () => {
        prisma.patient.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ dateOfBirth: null });
        await expect(service.getReferenceRanges('pt', 'svc')).rejects.toBeInstanceOf(NotFoundException);
        await expect(service.getReferenceRanges('pt', 'svc')).rejects.toBeInstanceOf(BadRequestException);
    });
});

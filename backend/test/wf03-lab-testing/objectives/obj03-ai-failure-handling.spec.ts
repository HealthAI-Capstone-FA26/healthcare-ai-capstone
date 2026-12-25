import { ConflictException, Logger } from '@nestjs/common';
import { EcgAiError, EcgAnomalyProvider } from '../../../src/modules/lab-test/ecg-ai-analysis/ecg-anomaly-provider.port';
import { AiHandler, buildPipeline, json, providerFor, startFakeAi, FakeAi } from '../support/ecg-pipeline.harness';

// @nestjs/event-emitter phát hành ESM — Jest (CJS) không nạp được; chỉ cần kiểu/decorator nên mock rỗng (giống ecg-analysis.service.spec).
jest.mock('@nestjs/event-emitter', () => ({ EventEmitter2: class {}, OnEvent: () => () => undefined }));

/**
 * OBJ-03 — "Ensure AI failure does not stop the outpatient process"  (Linked problem PB-02)
 * Metric: AI-failure handling · Target: thử trên 10 kịch bản bằng cách chạy test.
 *
 * Mỗi kịch bản chạy ĐÚNG chuỗi production: upload xong -> Listener -> EcgAnalysisService -> HttpEcgAnomalyProvider (HTTP thật)
 * -> DB (in-memory, có rollback). Tiêu chí ĐẠT chung của mọi kịch bản (xem expectOutpatientFlowUnaffected):
 *   (a) không có exception nào lọt ra ngoài (upload/listener không bị ảnh hưởng),
 *   (b) bản ghi ECG vẫn 'completed' -> bác sĩ/kỹ thuật viên vẫn nhập kết quả ECG thủ công được,
 *   (c) analysis hiện hành có status 'failed'|'skipped' + errorCode ổn định (UI báo "AI không khả dụng"),
 *   (d) KHÔNG có sự kiện bất thường nào bị ghi nửa vời, KHÔNG có thông báo cảnh báo giả,
 *   (e) FE nhận được push realtime trạng thái cuối cùng.
 *
 *   TC-OBJ03-01 … 10 : 10 kịch bản lỗi bắt buộc của OBJ-03
 *   TC-OBJ03-11 … 16 : kiểm tra mở rộng (không chặn upload, treo giữa chừng, phục hồi, tiến trình kẹt)
 */
describe('OBJ-03 · AI failure never stops the outpatient process', () => {
    let ai: FakeAi | undefined;
    const timers = new Set<NodeJS.Timeout>();
    const later = (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref(); timers.add(t); return t; };

    beforeEach(() => {
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });
    afterEach(async () => {
        jest.restoreAllMocks();
        timers.forEach(clearTimeout); timers.clear();
        await ai?.close(); ai = undefined;
    });

    const withAi = async (handler: AiHandler, timeoutMs = 2000) => { ai = await startFakeAi(handler); return providerFor(ai.baseUrl, timeoutMs); };

    /** Tiêu chí đạt chung (a)–(e). */
    const expectOutpatientFlowUnaffected = (p: ReturnType<typeof buildPipeline>, recId: string, status: 'failed' | 'skipped', errorCode: string) => {
        expect(p.db.recordings.get(recId)!.status).toBe('completed');                                   // (b)
        const cur = p.currentAnalysis(recId);
        expect(cur).toMatchObject({ status, errorCode });                                              // (c)
        expect(cur!.errorMessage).toBeTruthy();
        expect(p.db.events).toHaveLength(0);                                                           // (d)
        expect(p.notifications).toHaveLength(0);                                                       // (d)
        expect(p.pushes[p.pushes.length - 1]).toMatchObject({ status, errorCode, anomalyCount: 0 });   // (e)
    };

    const runFailure = async (provider: EcgAnomalyProvider, prep?: (p: ReturnType<typeof buildPipeline>) => void) => {
        const p = buildPipeline({ provider });
        const rec = p.db.addRecording();
        prep?.(p);
        expect(() => p.uploadCompleted(rec.ecgRecordingId)).not.toThrow();                            // (a) upload trả về bình thường
        await p.emitter.idle();                                                                        // (a) không có rejection nào lọt ra
        return { p, recId: rec.ecgRecordingId };
    };

    // ---------------------------------------------------------------------------------------------------- 10 kịch bản bắt buộc
    it('TC-OBJ03-01 [A]: AI service chưa cấu hình (ECG_AI_BASE_URL trống) -> analysis skipped/AI_NOT_CONFIGURED', async () => {
        const { p, recId } = await runFailure(providerFor(undefined));
        expectOutpatientFlowUnaffected(p, recId, 'skipped', 'AI_NOT_CONFIGURED');
    });

    it('TC-OBJ03-02 [A]: AI service không phản hồi trong timeout -> failed/AI_TIMEOUT, trả lỗi đúng hạn', async () => {
        const provider = await withAi(() => { /* giữ kết nối, không trả lời */ }, 250);
        const t0 = Date.now();
        const { p, recId } = await runFailure(provider);
        expectOutpatientFlowUnaffected(p, recId, 'failed', 'AI_TIMEOUT');
        expect(Date.now() - t0).toBeLessThan(2000);
    });

    it('TC-OBJ03-03 [A]: AI service đã tắt / sai cổng (ECONNREFUSED) -> failed/AI_UNAVAILABLE', async () => {
        const tmp = await startFakeAi(() => undefined);
        const deadUrl = tmp.baseUrl; await tmp.close();                                               // cổng vừa đóng
        const { p, recId } = await runFailure(providerFor(deadUrl, 2000));
        expectOutpatientFlowUnaffected(p, recId, 'failed', 'AI_UNAVAILABLE');
    });

    it('TC-OBJ03-04 [A]: AI service lỗi suy luận HTTP 500 -> failed/AI_HTTP_500', async () => {
        const provider = await withAi((_q, res) => json(res, 500, { detail: 'Lỗi suy luận: RuntimeError' }));
        const { p, recId } = await runFailure(provider);
        expectOutpatientFlowUnaffected(p, recId, 'failed', 'AI_HTTP_500');
        expect(p.currentAnalysis(recId)!.errorMessage).toContain('Lỗi suy luận');
    });

    it('TC-OBJ03-05 [A]: model chưa nạp (Python /analyze trả HTTP 503) -> failed/AI_HTTP_503', async () => {
        const provider = await withAi((_q, res) => json(res, 503, { detail: 'Model chưa sẵn sàng: FileNotFoundError' }));
        const { p, recId } = await runFailure(provider);
        expectOutpatientFlowUnaffected(p, recId, 'failed', 'AI_HTTP_503');
    });

    it('TC-OBJ03-06 [A]: AI trả 200 nhưng sai hợp đồng (score=7, severity lạ) -> failed/AI_INVALID_RESPONSE, không ghi dữ liệu xấu', async () => {
        const bad = { overallResult: 'abnormal', anomalies: [{ score: 7, severity: 'catastrophic', startOffsetMs: 0, endOffsetMs: 10 }] };
        const provider = await withAi((_q, res) => json(res, 200, bad));
        const { p, recId } = await runFailure(provider);
        expectOutpatientFlowUnaffected(p, recId, 'failed', 'AI_INVALID_RESPONSE');
    });

    it('TC-OBJ03-07 [A]: AI từ chối tệp tín hiệu hỏng (HTTP 422) -> failed/AI_HTTP_422', async () => {
        const provider = await withAi((_q, res) => json(res, 422, { detail: 'CSV có ô không phải số' }));
        const { p, recId } = await runFailure(provider);
        expectOutpatientFlowUnaffected(p, recId, 'failed', 'AI_HTTP_422');
    });

    it('TC-OBJ03-08 [A]: kho lưu trữ (MinIO) không đọc được tệp -> failed/SIGNAL_READ_FAILED, KHÔNG gọi AI', async () => {
        const provider = await withAi((_q, res) => json(res, 200, {}));
        const p = buildPipeline({ provider, storage: { get: async () => { throw new Error('MinIO: connect ETIMEDOUT'); } } });
        const rec = p.db.addRecording();
        p.uploadCompleted(rec.ecgRecordingId);
        await p.emitter.idle();
        expectOutpatientFlowUnaffected(p, rec.ecgRecordingId, 'failed', 'SIGNAL_READ_FAILED');
        expect(ai!.requests).toHaveLength(0);
    });

    it('TC-OBJ03-09 [A]: DB lỗi khi lưu kết quả AI hợp lệ -> rollback toàn bộ, analysis failed/AI_INTERNAL_ERROR, không còn event nửa vời', async () => {
        const ok = { overallResult: 'abnormal', anomalies: [{ anomalyType: null, score: 0.9, severity: 'high', startOffsetMs: 1000, endOffsetMs: 2000, affectedLeads: ['I'], heartRateBpm: null, details: null }] };
        const provider = await withAi((_q, res) => json(res, 200, ok));
        const { p, recId } = await runFailure(provider, (pp) => {
            let first = true;
            pp.db.failOn = (op) => { if (op === 'event.createMany' && first) { first = false; throw new Error('DB: deadlock detected'); } };
        });
        expectOutpatientFlowUnaffected(p, recId, 'failed', 'AI_INTERNAL_ERROR');
    });

    it('TC-OBJ03-10 [A]: realtime push + thông báo bác sĩ đều lỗi -> kết quả AI vẫn được lưu, analysis vẫn completed', async () => {
        const ok = { overallResult: 'abnormal', anomalies: [{ anomalyType: null, score: 0.95, severity: 'high', startOffsetMs: 500, endOffsetMs: 1500, affectedLeads: ['I', 'II'], heartRateBpm: null, details: null }] };
        const provider = await withAi((_q, res) => json(res, 200, ok));
        const p = buildPipeline({ provider });
        const rec = p.db.addRecording();
        (p as any).service.alertGateway.pushEcgAlertUpdate = () => { throw new Error('socket.io adapter down'); };
        (p as any).service.dispatcher.dispatch = async () => { throw new Error('notification channel down'); };

        p.uploadCompleted(rec.ecgRecordingId);
        await p.emitter.idle();

        expect(p.currentAnalysis(rec.ecgRecordingId)).toMatchObject({ status: 'completed', overallResult: 'abnormal', errorCode: null });
        expect(p.db.events).toHaveLength(1);
        expect(p.db.recordings.get(rec.ecgRecordingId)!.status).toBe('completed');
    });

    // ---------------------------------------------------------------------------------------------------- kiểm tra mở rộng
    it('TC-OBJ03-11 [B]: AI chậm 1s -> bước upload trả về ngay (không chờ AI), kết quả đến sau qua nền', async () => {
        const provider = await withAi((_q, res) => { later(() => json(res, 200, { overallResult: 'normal', anomalies: [] }), 1000); });
        const p = buildPipeline({ provider });
        const rec = p.db.addRecording();

        const t0 = Date.now();
        p.uploadCompleted(rec.ecgRecordingId);                                                         // đồng bộ: chỉ phát event
        expect(Date.now() - t0).toBeLessThan(50);
        expect(p.db.analyses).toHaveLength(0);                                                         // AI chưa chạm tới
        await p.emitter.idle();
        expect(p.currentAnalysis(rec.ecgRecordingId)).toMatchObject({ status: 'completed', overallResult: 'normal' });
    });

    it('TC-OBJ03-12 [A]: AI gửi header rồi treo giữa chừng khi truyền body -> vẫn phải kết thúc đúng hạn timeout (failed), không treo vô hạn', async () => {
        const provider = await withAi((_q, res) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '5000' }); res.write('{"overallResult":'); /* không bao giờ end() */ }, 300);
        const p = buildPipeline({ provider });
        const rec = p.db.addRecording();
        p.uploadCompleted(rec.ecgRecordingId);

        const outcome = await Promise.race([
            p.emitter.idle().then(() => 'finished'),
            new Promise<string>((r) => later(() => r('HUNG'), 3000)),
        ]);
        expect(outcome).toBe('finished');                                                              // timeout 300ms phải áp cả khi đọc body
        expect(p.currentAnalysis(rec.ecgRecordingId)).toMatchObject({ status: 'failed' });
    });

    it('TC-OBJ03-13 [N]: phục hồi — AI sập rồi hoạt động lại -> chạy lại phân tích được, bản completed giành isCurrent', async () => {
        let up = false;
        const ok = { overallResult: 'abnormal', anomalies: [{ anomalyType: null, score: 0.8, severity: 'high', startOffsetMs: 0, endOffsetMs: 900, affectedLeads: ['II'], heartRateBpm: null, details: null }] };
        const provider = await withAi((_q, res) => (up ? json(res, 200, ok) : json(res, 503, { detail: 'down' })));
        const p = buildPipeline({ provider });
        const rec = p.db.addRecording();

        p.uploadCompleted(rec.ecgRecordingId); await p.emitter.idle();
        expect(p.currentAnalysis(rec.ecgRecordingId)).toMatchObject({ status: 'failed', errorCode: 'AI_HTTP_503' });

        up = true;                                                                                     // AI hồi phục
        await expect(p.service.reanalyze(rec.ecgRecordingId, {}, 'doc-001')).resolves.toMatchObject({ status: 'queued' });
        await p.emitter.idle();

        expect(p.currentAnalysis(rec.ecgRecordingId)).toMatchObject({ status: 'completed', overallResult: 'abnormal' });
        expect(p.db.analyses.filter((a) => a.isCurrent)).toHaveLength(1);
        expect((await p.eventService.listByEncounter('enc-001', {} as any))).toHaveLength(1);
    });

    it('TC-OBJ03-14 [A]: DB chập chờn ngay lúc ghi trạng thái lỗi -> analysis không được kẹt "running" vĩnh viễn chặn chạy lại', async () => {
        const provider = await withAi((_q, res) => json(res, 500, { detail: 'boom' }));
        const p = buildPipeline({ provider });
        const rec = p.db.addRecording();
        p.db.failOn = (op) => { if (op === 'analysis.update') throw new Error('DB: connection reset'); }; // cả persistSuccess lẫn markFailed đều không ghi được
        p.uploadCompleted(rec.ecgRecordingId); await p.emitter.idle();
        p.db.failOn = undefined;                                                                       // DB hồi phục
        expect(p.db.analyses[0].status).toBe('running');                                               // (hiện trạng: kẹt)

        // Sau khi analysis đã quá cũ (> 1 giờ) hệ thống phải cho phép chạy lại thay vì trả 409 mãi mãi.
        p.db.analyses[0].createdAt = new Date(Date.now() - 3600_000 - 1000); p.db.analyses[0].startedAt = p.db.analyses[0].createdAt;
        await expect(p.service.enqueue(rec.ecgRecordingId, 'reanalysis')).resolves.toBeTruthy();
    });

    it('TC-OBJ03-15 [A]: backend khởi động lại giữa enqueue và run (event in-memory mất) -> analysis "queued" mồ côi không được chặn chạy lại mãi mãi', async () => {
        const provider = await withAi((_q, res) => json(res, 200, { overallResult: 'normal', anomalies: [] }));
        const p = buildPipeline({ provider });
        const rec = p.db.addRecording();
        p.emitter['handlers'].clear();                                                                 // tiến trình chết trước khi event kịp chạy: event in-memory bị mất
        await p.service.enqueue(rec.ecgRecordingId, 'batch');                                          // DB đã ghi 'queued' nhưng không ai chạy nó
        await p.emitter.idle();
        expect(p.db.analyses[0].status).toBe('queued');

        p.db.analyses[0].createdAt = new Date(Date.now() - 3600_000 - 1000);
        await expect(p.service.enqueue(rec.ecgRecordingId, 'reanalysis')).resolves.toBeTruthy();
    });

    it('TC-OBJ03-16 [B]: analysis "running" mới 1 phút (chưa quá hạn) vẫn chặn chạy trùng (409) — cơ chế dọn kẹt không làm hỏng chống trùng', async () => {
        const provider = await withAi((_q, res) => json(res, 200, { overallResult: 'normal', anomalies: [] }));
        const p = buildPipeline({ provider });
        const rec = p.db.addRecording();
        p.db.analyses.push({ analysisId: 'ana-live', ecgRecordingId: rec.ecgRecordingId, status: 'running', createdAt: new Date(Date.now() - 60_000), startedAt: new Date(Date.now() - 60_000), isCurrent: false });
        await expect(p.service.enqueue(rec.ecgRecordingId, 'reanalysis')).rejects.toThrow(ConflictException);
    });
});

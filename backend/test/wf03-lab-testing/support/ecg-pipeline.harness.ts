import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { EcgAnalysisService } from '../../../src/modules/lab-test/ecg-ai-analysis/ecg-analysis.service';
import { EcgAnalysisListener } from '../../../src/modules/lab-test/ecg-ai-analysis/ecg-analysis.listener';
import { EcgAnomalyEventService } from '../../../src/modules/lab-test/ecg-ai-analysis/ecg-anomaly-event.service';
import { HttpEcgAnomalyProvider } from '../../../src/modules/lab-test/ecg-ai-analysis/http-ecg-anomaly.provider';
import { EcgAnomalyProvider } from '../../../src/modules/lab-test/ecg-ai-analysis/ecg-anomaly-provider.port';
import { ECG_ANALYSIS_QUEUED_EVENT } from '../../../src/modules/lab-test/ecg-ai-analysis/events/ecg-analysis-queued.event';
import { ECG_RECORDING_COMPLETED_EVENT, EcgRecordingCompletedEvent } from '../../../src/modules/lab-test/ecg-recording/events/ecg-recording-completed.event';

/**
 * Harness dùng chung cho test OBJ-02 / OBJ-03: chạy ĐÚNG code production của chuỗi
 *   upload xong -> EcgAnalysisListener -> EcgAnalysisService (enqueue/run) -> HttpEcgAnomalyProvider (HTTP thật tới server giả)
 *   -> lưu EcgAnomalyEvent -> EcgAnomalyEventService.listByEncounter (feed của "doctor workspace").
 * Chỉ thay thế: Prisma (DB in-memory, có rollback transaction), EventEmitter2 (bất đồng bộ như @OnEvent({async:true})),
 * storage MinIO, LabAlertGateway, NotificationDispatcher và dịch vụ AI (server HTTP giả).
 */

type Row = Record<string, any>;

const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            if ('in' in v) return (v.in as unknown[]).includes(row[k]);
            if ('not' in v) return row[k] !== v.not;
        }
        return row[k] === v;
    });

const apply = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = v;
    return row;
};

export class FakeDb {
    recordings = new Map<string, Row>();
    models: Row[] = [];
    analyses: Row[] = [];
    events: Row[] = [];
    private seq = 0;
    /** hook để test chèn lỗi DB: được gọi trước mỗi thao tác ghi; ném lỗi để mô phỏng DB sự cố. */
    failOn?: (op: string) => void;
    txWrites: string[] = [];

    private tx = {
        ecgAiAnalysis: {
            update: async ({ where, data }: any) => { this.failOn?.('analysis.update'); const r = this.analyses.find((a) => a.analysisId === where.analysisId)!; this.txWrites.push(`analysis.update:${data.status ?? 'isCurrent'}`); return apply(r, data); },
            updateMany: async ({ where, data }: any) => { this.failOn?.('analysis.updateMany'); const rows = this.analyses.filter((a) => matches(a, where)); rows.forEach((r) => apply(r, data)); return { count: rows.length }; },
            count: async ({ where }: any) => this.analyses.filter((a) => matches(a, where)).length,
        },
        ecgAnomalyEvent: {
            createMany: async ({ data }: any) => {
                this.failOn?.('event.createMany');
                data.forEach((d: Row) => this.events.push({ eventId: `evt-${++this.seq}`, alertStatus: 'active', reviewVerdict: 'pending', createdAt: new Date(), acknowledgedByUser: null, reviewedByUser: null, ...d }));
                return { count: data.length };
            },
        },
        ecgRecording: { update: async ({ where, data }: any) => { this.failOn?.('recording.update'); return apply(this.recordings.get(where.ecgRecordingId)!, data); } },
    };

    prisma: any = {
        ecgRecording: {
            findUnique: async ({ where }: any) => this.recordings.get(where.ecgRecordingId) ?? null,
            findUniqueOrThrow: async ({ where }: any) => {
                const r = this.recordings.get(where.ecgRecordingId);
                if (!r) throw new Error('not found');
                return { encounterId: r.encounterId, task: { orderItem: { order: { doctor: { userId: r.doctorUserId ?? null } } } } };
            },
        },
        aiModelVersion: {
            findFirst: async ({ where }: any) => this.models.find((m) => m.taskType === where.taskType && (where.status?.in ? where.status.in.includes(m.status) : m.status === where.status) && (!where.modelVersionId || m.modelVersionId === where.modelVersionId)) ?? null,
        },
        ecgAiAnalysis: {
            findFirst: async ({ where }: any) => this.analyses.find((a) => matches(a, where)) ?? null,
            create: async ({ data }: any) => { const row = { analysisId: `ana-${++this.seq}`, createdAt: new Date(), errorCode: null, errorMessage: null, ...data }; this.analyses.push(row); return { ...row }; },
            updateMany: async ({ where, data }: any) => { this.failOn?.('analysis.updateMany.claim'); const rows = this.analyses.filter((a) => matches(a, where)); rows.forEach((r) => apply(r, data)); return { count: rows.length }; },
            findUniqueOrThrow: async ({ where }: any) => {
                const a = this.analyses.find((x) => x.analysisId === where.analysisId);
                if (!a) throw new Error('not found');
                return { ...a, ecgRecording: this.recordings.get(a.ecgRecordingId), modelVersion: this.models.find((m) => m.modelVersionId === a.modelVersionId) };
            },
        },
        ecgAnomalyEvent: {
            findMany: async ({ where }: any) => this.events
                .filter((e) => { const a = this.analyses.find((x) => x.analysisId === e.analysisId)!; const rec = this.recordings.get(a.ecgRecordingId)!; return rec.encounterId === where.analysis.ecgRecording.encounterId && a.isCurrent === where.analysis.isCurrent && (!where.alertStatus || e.alertStatus === where.alertStatus); })
                .map((e) => ({ ...e, analysis: this.analyses.find((x) => x.analysisId === e.analysisId) })),
        },
        /** Transaction có rollback: lỗi giữa chừng thì khôi phục toàn bộ trạng thái như Postgres. */
        $transaction: async (cb: any) => {
            const snap = JSON.stringify({ a: this.analyses, e: this.events, r: [...this.recordings.entries()] });
            try { return await cb(this.tx); } catch (err) {
                const s = JSON.parse(snap);
                this.analyses.splice(0, this.analyses.length, ...s.a); this.events.splice(0, this.events.length, ...s.e); this.recordings = new Map(s.r);
                throw err;
            }
        },
    };

    addRecording(over: Row = {}) {
        const id = over.ecgRecordingId ?? `rec-${this.recordings.size + 1}`;
        const rec = { ecgRecordingId: id, encounterId: 'enc-001', doctorUserId: 'doc-001', status: 'completed', signalFileUrl: `ecg/enc-001/${id}.csv`, signalFormat: 'csv', sampleRateHz: 100, numLeads: 2, leadNames: ['I', 'II'], durationMs: 10_000, ...over };
        this.recordings.set(id, rec);
        return rec;
    }
    addActiveModel() {
        this.models.push({ modelVersionId: 'model-v1', modelName: 'ecg-tcn-vae-diffusion', version: '1.0.0', status: 'active', taskType: 'ecg_anomaly_detection', defaultThreshold: 0.5, inputSpec: {}, deployedAt: new Date(), createdAt: new Date() });
    }
}

/** EventEmitter2 giả: handler chạy bất đồng bộ (như @OnEvent({async:true})), theo dõi để chờ hệ thống "rảnh". */
export class FakeEmitter {
    private handlers = new Map<string, ((p: any) => Promise<void>)[]>();
    private inflight = new Set<Promise<unknown>>();
    on(name: string, h: (p: any) => Promise<void>) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), h]); }
    emit(name: string, payload: unknown) {
        for (const h of this.handlers.get(name) ?? []) {
            const p = new Promise<void>((res) => setImmediate(res)).then(() => h(payload)).catch(() => undefined).finally(() => this.inflight.delete(p));
            this.inflight.add(p);
        }
        return true;
    }
    async idle() { while (this.inflight.size) await Promise.all([...this.inflight]); }
}

export interface FakeAi { baseUrl: string; close(): Promise<void>; requests: { url?: string; bytes: number }[] }
export type AiHandler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;

/** Server HTTP giả của dịch vụ AI Python (POST /v1/ecg/analyze). */
export async function startFakeAi(handler: AiHandler): Promise<FakeAi> {
    const requests: FakeAi['requests'] = [];
    const server: Server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c as Buffer));
        req.on('end', () => { const body = Buffer.concat(chunks); requests.push({ url: req.url, bytes: body.length }); handler(req, res, body); });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return {
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        requests,
        close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
    };
}

export const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };

export interface PipelineOptions {
    provider: EcgAnomalyProvider;
    storage?: { get: (key: string) => Promise<Buffer> };
    signal?: Buffer;
}

export function buildPipeline(opts: PipelineOptions) {
    const db = new FakeDb();
    db.addActiveModel();
    const emitter = new FakeEmitter();
    const pushes: any[] = [];
    const notifications: any[] = [];
    const gateway = { pushEcgAlertUpdate: (p: any) => { pushes.push(p); } };
    const dispatcher = { dispatch: async (n: any, ch: string[]) => { notifications.push({ n, ch }); } };
    const actorRole = { assertActorRole: async () => undefined };
    const storage = opts.storage ?? { get: async () => opts.signal ?? Buffer.from('I,II\n0.1,0.2\n') };

    const service = new EcgAnalysisService(db.prisma, actorRole as any, emitter as any, gateway as any, dispatcher as any, storage as any, opts.provider);
    const listener = new EcgAnalysisListener(service);
    const eventService = new EcgAnomalyEventService(db.prisma, actorRole as any);
    emitter.on(ECG_RECORDING_COMPLETED_EVENT, (e) => listener.onRecordingCompleted(e));
    emitter.on(ECG_ANALYSIS_QUEUED_EVENT, (e) => listener.onAnalysisQueued(e));

    return {
        db, emitter, pushes, notifications, service, eventService, listener,
        /** Giống EcgRecordingService.createFromFile sau khi lưu xong: phát event rồi trả về ngay (không chờ AI). */
        uploadCompleted(recordingId: string, autoAnalyze = true) { emitter.emit(ECG_RECORDING_COMPLETED_EVENT, new EcgRecordingCompletedEvent(recordingId, autoAnalyze)); },
        currentAnalysis(recordingId: string) { return db.analyses.find((a) => a.ecgRecordingId === recordingId && a.isCurrent); },
    };
}

export const providerFor = (baseUrl: string | undefined, timeoutMs = 5000) => new HttpEcgAnomalyProvider({ baseUrl, timeoutMs });

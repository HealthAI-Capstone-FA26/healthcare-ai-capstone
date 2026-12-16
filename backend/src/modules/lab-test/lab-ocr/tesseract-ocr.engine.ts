import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { createWorker, Worker } from 'tesseract.js';
import { LabOcrConfig, readLabOcrConfig } from './lab-ocr.config';
import { LabOcrEngine } from './ocr-engine.port';
import { OcrDocument, OcrLine, OcrWord } from './lab-ocr.types';

/**
 * Tesseract (WASM, chạy trong tiến trình Node — không cần cài binary). Dữ liệu ngôn ngữ vie+eng đóng gói sẵn trong
 * assets/tessdata (không tải từ internet lúc chạy). Một worker dùng chung, các yêu cầu xếp hàng tuần tự; hàng đợi đầy -> 503
 * (OCR tốn CPU, tránh bị dùng để làm nghẽn server). Quá thời gian -> huỷ worker và tạo lại ở lần sau.
 */
@Injectable()
export class TesseractOcrEngine extends LabOcrEngine implements OnModuleDestroy {
    private readonly logger = new Logger(TesseractOcrEngine.name);
    private readonly config: LabOcrConfig;
    private worker: Worker | null = null;
    private workerInit: Promise<Worker> | null = null;
    private tail: Promise<unknown> = Promise.resolve();
    private pending = 0;

    constructor() {
        super();
        this.config = readLabOcrConfig();
    }

    private async getWorker(): Promise<Worker> {
        if (this.worker) return this.worker;
        if (!this.workerInit) {
            this.workerInit = (async () => {
                const w = await createWorker(this.config.langs, 1, { langPath: this.config.langPath, gzip: false, cacheMethod: 'none' });
                await w.setParameters({ preserve_interword_spaces: '1' });
                this.worker = w;
                return w;
            })().catch((e) => {
                this.workerInit = null;
                throw e;
            });
        }
        return this.workerInit;
    }

    private async resetWorker(): Promise<void> {
        const w = this.worker;
        this.worker = null;
        this.workerInit = null;
        if (w) await w.terminate().catch(() => undefined);
    }

    async recognize(image: Buffer, opts: { psm?: 3 | 4 | 6 | 11 } = {}): Promise<OcrDocument> {
        if (this.pending >= this.config.maxQueue) {
            throw new ServiceUnavailableException('Hệ thống OCR đang bận, vui lòng thử lại sau ít giây.');
        }
        this.pending++;
        const run = this.tail.then(() => this.doRecognize(image, opts.psm ?? 3));
        this.tail = run.catch(() => undefined);
        try {
            return await run;
        } finally {
            this.pending--;
        }
    }

    private async doRecognize(image: Buffer, psm: number): Promise<OcrDocument> {
        let timer: NodeJS.Timeout | undefined;
        try {
            const worker = await this.getWorker();
            await worker.setParameters({ tessedit_pageseg_mode: String(psm) as never });
            const result = await Promise.race([
                worker.recognize(image, {}, { blocks: true, text: true }),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('OCR_TIMEOUT')), this.config.timeoutMs);
                }),
            ]);
            const data = result.data;
            const lines: OcrLine[] = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines)).map((l) => ({
                text: l.text.replace(/\n/g, ' ').trim(),
                confidence: l.confidence,
                bbox: { x0: l.bbox.x0, y0: l.bbox.y0, x1: l.bbox.x1, y1: l.bbox.y1 },
                words: l.words.map((w): OcrWord => ({
                    text: w.text,
                    confidence: w.confidence,
                    bbox: { x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 },
                })),
            }));
            const words = lines.flatMap((l) => l.words).filter((w) => w.text.trim().length > 0);
            const avg = words.length ? words.reduce((s, w) => s + w.confidence, 0) / words.length : 0;
            return { text: data.text ?? '', lines, avgConfidence: avg, width: 0, height: 0 };
        } catch (e) {
            if ((e as Error).message === 'OCR_TIMEOUT') {
                this.logger.error(`OCR quá ${this.config.timeoutMs}ms — huỷ worker`);
                await this.resetWorker();
                throw new ServiceUnavailableException('OCR mất quá nhiều thời gian. Thử lại với ảnh nhỏ/rõ hơn.');
            }
            this.logger.error(`OCR lỗi: ${(e as Error).message}`, (e as Error).stack);
            await this.resetWorker();
            throw new ServiceUnavailableException('Dịch vụ OCR tạm thời không khả dụng.');
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async onModuleDestroy(): Promise<void> {
        await this.resetWorker();
    }
}

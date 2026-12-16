/** BƯỚC 1+2 (phía NestJS): gọi dịch vụ OCR nội bộ để xoay/làm rõ ảnh và tách vùng. */
import { GatewayTimeoutException, Logger, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { HeaderPhase, PreparedSheet } from './pipeline.types';

const logger = new Logger('LabOcrSidecarClient');
/** Paddle chạy CPU (nhất là trong Docker) có thể mất >90s ở lượt đầu/ảnh lớn -> cho cấu hình bằng LAB_OCR_SIDECAR_TIMEOUT_MS. */
const DEFAULT_TIMEOUT_MS = 180_000;

/** Gọi sidecar, ghi log nguyên nhân thật khi lỗi. Trả Response để caller tự xử lý status. */
async function callSidecar(path: string, init: { body: BodyInit; headers?: Record<string, string> }): Promise<Response> {
    const url = process.env.LAB_OCR_SIDECAR_URL ?? 'http://127.0.0.1:8100';
    const timeoutMs = Number(process.env.LAB_OCR_SIDECAR_TIMEOUT_MS) > 0 ? Number(process.env.LAB_OCR_SIDECAR_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
    const token = process.env.LAB_OCR_SIDECAR_TOKEN;
    const started = Date.now();
    let res: Response;
    try {
        res = await fetch(`${url}${path}`, {
            method: 'POST', body: init.body, signal: AbortSignal.timeout(timeoutMs),
            headers: { ...(init.headers ?? {}), ...(token ? { 'x-internal-token': token } : {}) }, // sidecar trả về PII -> xác thực nội bộ (xem app.py)
        });
    } catch (e) {
        const err = e as Error & { cause?: { code?: string; message?: string } };
        logger.error(`Gọi sidecar ${url}${path} thất bại sau ${Date.now() - started}ms: ${err.name} ${err.message}${err.cause ? ` | cause=${err.cause.code ?? ''} ${err.cause.message ?? ''}` : ''}`);
        if (err.name === 'TimeoutError' || err.name === 'AbortError') {
            throw new GatewayTimeoutException(`OCR xử lý quá ${Math.round(timeoutMs / 1000)}s. Thử ảnh nhỏ/rõ hơn hoặc tăng LAB_OCR_SIDECAR_TIMEOUT_MS.`);
        }
        throw new ServiceUnavailableException(`Không kết nối được dịch vụ OCR nội bộ (${err.cause?.code ?? err.name}).`);
    }
    logger.log(`Sidecar ${path} -> ${res.status} sau ${Date.now() - started}ms`);
    return res;
}

async function readSheet(res: Response): Promise<PreparedSheet> {
    if (res.status === 422) {
        throw new UnprocessableEntityException({ code: 'NO_TABLE', message: 'Không tìm thấy bảng kết quả — chụp lại hoặc nhập tay.' });
    }
    if (res.status === 401) throw new ServiceUnavailableException('Dịch vụ OCR nội bộ từ chối token (LAB_OCR_SIDECAR_TOKEN không khớp).');
    if (res.status === 400) throw new UnprocessableEntityException({ code: 'IMAGE_INVALID', message: 'Dịch vụ OCR không đọc được ảnh này.' });
    if (!res.ok) throw new ServiceUnavailableException(`Dịch vụ OCR nội bộ lỗi (${res.status}).`);
    return (await res.json()) as PreparedSheet;
}

function imageForm(image: Buffer): FormData {
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(image)]), 'sheet');
    return body;
}

/** PHA 1: xoay/làm rõ ảnh và OCR CHỈ phần header. Trả sessionId để pha 2 dùng lại ảnh đã xử lý. */
export async function prepareHeader(image: Buffer): Promise<HeaderPhase> {
    const res = await callSidecar('/header', { body: imageForm(image) });
    if (!res.ok) await readSheet(res); // ném lỗi tương ứng
    return (await res.json()) as HeaderPhase;
}

/** PHA 2: OCR phần còn lại + tách bảng. Session hết hạn/sidecar restart -> tự chạy lại toàn bộ bằng /prepare. */
export async function prepareTable(sessionId: string, image: Buffer): Promise<PreparedSheet> {
    const res = await callSidecar('/table', { body: JSON.stringify({ sessionId }), headers: { 'content-type': 'application/json' } });
    if (res.status === 404) {
        logger.warn('Session OCR hết hạn — chạy lại toàn bộ bằng /prepare.');
        return prepareSheet(image);
    }
    return readSheet(res);
}

/** Chạy một lượt đầy đủ (không tách pha). */
export async function prepareSheet(image: Buffer): Promise<PreparedSheet> {
    return readSheet(await callSidecar('/prepare', { body: imageForm(image) }));
}

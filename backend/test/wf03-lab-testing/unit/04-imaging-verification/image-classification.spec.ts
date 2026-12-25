/**
 * WF-03 · Xác thực loại ảnh CHEST_XRAY / ECHOCARDIOGRAM / INVALID (POST /lab-images/classify).
 * Che PII cục bộ (sidecar) -> VLM phân loại. Echo chỉ được kiểm bằng bước này; backend không lưu ảnh khi phân loại.
 */
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { NoopChestXrayClassifier } from '../../../../src/modules/lab-test/lab-ocr/chest-xray-classifier.port';
import { LabXrayScanService } from '../../../../src/modules/lab-test/lab-ocr/lab-xray-scan.service';
import { redactMedicalImage } from '../../../../src/modules/lab-test/lab-ocr/vlm/image-redact.client';
import { VlmChestXrayClassifier } from '../../../../src/modules/lab-test/lab-ocr/vlm/vlm-chest-xray.classifier';
import { buildVlmRequest, parseVlmContent } from '../../../../src/modules/lab-test/lab-ocr/vlm/vlm-image-type.client';
import { readVlmConfig } from '../../../../src/modules/lab-test/lab-ocr/vlm/vlm.config';
import { actorRoleMock, createPrismaMock } from '../../support/mocks';

const ENV = { LAB_VLM_ENABLED: 'true', LAB_VLM_BASE_URL: 'https://vlm.test/v1/', LAB_VLM_MODEL: 'm', LAB_VLM_API_KEY: 'k' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const redacted = () => json({ imageBase64: 'UkVEQUNURUQ=', mime: 'image/jpeg', stats: {} });
const modelSays = (image_type: string, confidence = 0.9, view = 'UNKNOWN') =>
    json({ choices: [{ message: { content: JSON.stringify({ image_type, view, confidence }) } }] });

describe('WF-03 / Imaging — phân loại ảnh bằng VLM', () => {
    const ORIGINAL_ENV = { ...process.env };
    let http: jest.SpyInstance;
    const upload = { buffer: Buffer.from('ANH-GOC-CO-TEN-BENH-NHAN') } as Express.Multer.File;
    const serviceWith = (classifier = new VlmChestXrayClassifier()) =>
        new LabXrayScanService(createPrismaMock(), actorRoleMock() as any, {} as any, {} as any, classifier);
    const answer = (model: Response) => http.mockResolvedValueOnce(redacted()).mockResolvedValueOnce(model);

    beforeEach(() => {
        Object.assign(process.env, ENV);
        http = jest.spyOn(global, 'fetch');
    });
    afterEach(() => {
        http.mockRestore();
        process.env = { ...ORIGINAL_ENV };
    });

    it.each([
        ['CHEST_XRAY', 'CHEST_XRAY'],
        ['ECHOCARDIOGRAM', 'ECHOCARDIOGRAM'],
        ['INVALID', 'INVALID'],
    ])('ảnh %s -> category %s', async (type, category) => {
        answer(modelSays(type));
        await expect(serviceWith().classify(upload, 'tech')).resolves.toEqual({ category, confidence: 0.9 });
    });

    it('độ tin cậy < 0.5 -> hạ về INVALID', async () => {
        answer(modelSays('ECHOCARDIOGRAM', 0.49));
        await expect(serviceWith().classify(upload, 'tech')).resolves.toMatchObject({ category: 'INVALID' });
    });

    it('chỉ ảnh ĐÃ che PII được gửi ra ngoài', async () => {
        answer(modelSays('CHEST_XRAY'));
        await serviceWith().classify(upload, 'tech');
        const [redactCall, vlmCall] = http.mock.calls;
        expect(String(redactCall[0])).toContain('/redact-image');
        expect(String(vlmCall[0])).toBe('https://vlm.test/v1/chat/completions');
        expect(vlmCall[1].body).toContain('UkVEQUNURUQ=');
        expect(vlmCall[1].body).not.toContain(upload.buffer.toString('base64'));
    });

    it.each([
        ['còn chữ đọc được sau khi che (422)', json({}, 422)],
        ['sidecar lỗi', json({}, 500)],
    ])('che PII thất bại: %s -> 503, KHÔNG gọi VLM', async (_label, response) => {
        http.mockResolvedValueOnce(response);
        await expect(serviceWith().classify(upload, 'tech')).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(http).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['VLM trả 429', json({}, 429)],
        ['VLM trả sai khuôn', json({ choices: [{ message: { content: 'ok' } }] })],
    ])('%s -> 503 (không kiểm được ≠ ảnh không hợp lệ)', async (_label, response) => {
        answer(response);
        await expect(serviceWith().classify(upload, 'tech')).rejects.toMatchObject({ response: { code: 'CLASSIFIER_UNAVAILABLE' } });
    });

    it('mô hình tắt -> 503, không gọi mạng', async () => {
        process.env.LAB_VLM_ENABLED = 'false';
        await expect(serviceWith().classify(upload, 'tech')).rejects.toBeInstanceOf(ServiceUnavailableException);
        await expect(serviceWith(new NoopChestXrayClassifier() as any).classify(upload, 'tech')).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(http).not.toHaveBeenCalled();
    });

    it('thiếu file -> 400', async () => {
        await expect(serviceWith().classify(undefined, 'tech')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('cấu hình: chỉ bật khi đủ cờ + URL + model', () => {
        expect(readVlmConfig(ENV).baseUrl).toBe('https://vlm.test/v1');
        expect(readVlmConfig({ LAB_VLM_ENABLED: 'true', LAB_VLM_MODEL: 'm' }).enabled).toBe(false);
    });

    it('request ép JSON schema, temperature 0; parse chấp nhận ```json và chặn nhãn lạ', () => {
        const request = buildVlmRequest(readVlmConfig(ENV), 'QQ==', 'image/jpeg');
        expect(request.temperature).toBe(0);
        expect(request.response_format.json_schema.schema.properties.image_type.enum).toEqual(['CHEST_XRAY', 'ECHOCARDIOGRAM', 'INVALID']);
        expect(parseVlmContent('```json\n{"image_type":"CHEST_XRAY","view":"PA","confidence":2}\n```')).toEqual({ imageType: 'CHEST_XRAY', view: 'PA', confidence: 1 });
        expect(() => parseVlmContent('{"image_type":"CT","confidence":1}')).toThrow('VLM_BAD_RESPONSE');
    });

    it('client che ảnh: phản hồi thiếu ảnh -> lỗi UNAVAILABLE', async () => {
        http.mockResolvedValueOnce(json({ mime: 'image/png' }));
        await expect(redactMedicalImage(Buffer.from('x'))).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
    });
});

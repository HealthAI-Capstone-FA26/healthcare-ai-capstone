import { VlmChestXrayClassifier } from './vlm-chest-xray.classifier';
import { buildVlmRequest, parseVlmContent } from './vlm-image-type.client';
import { readVlmConfig } from './vlm.config';

const ENV = { LAB_VLM_ENABLED: 'true', LAB_VLM_BASE_URL: 'https://vlm.example/v1/', LAB_VLM_MODEL: 'm', LAB_VLM_API_KEY: 'k' };
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const vlmReply = (o: object) => jsonRes({ choices: [{ message: { content: JSON.stringify(o) } }] });

describe('readVlmConfig', () => {
    it('chỉ bật khi LAB_VLM_ENABLED=true và đủ URL + model', () => {
        expect(readVlmConfig({ ...ENV }).enabled).toBe(true);
        expect(readVlmConfig({ ...ENV, LAB_VLM_ENABLED: 'false' }).enabled).toBe(false);
        expect(readVlmConfig({ LAB_VLM_ENABLED: 'true', LAB_VLM_MODEL: 'm' }).enabled).toBe(false);
        expect(readVlmConfig({ ...ENV }).baseUrl).toBe('https://vlm.example/v1');
    });
});

describe('parseVlmContent', () => {
    it('đọc JSON hợp lệ, kể cả bọc ```json', () => {
        expect(parseVlmContent('{"image_type":"CHEST_XRAY","view":"PA","confidence":0.93}')).toEqual({ imageType: 'CHEST_XRAY', view: 'PA', confidence: 0.93 });
        expect(parseVlmContent('```json\n{"image_type":"ECHOCARDIOGRAM","view":"PA","confidence":2}\n```')).toEqual({ imageType: 'ECHOCARDIOGRAM', view: 'UNKNOWN', confidence: 1 });
    });
    it('độ tin cậy < 50% cho CHEST_XRAY hoặc ECHOCARDIOGRAM -> trả về INVALID', () => {
        expect(parseVlmContent('{"image_type":"CHEST_XRAY","view":"PA","confidence":0.49}')).toEqual({ imageType: 'INVALID', view: 'UNKNOWN', confidence: 0.49 });
        expect(parseVlmContent('{"image_type":"ECHOCARDIOGRAM","view":"UNKNOWN","confidence":0.3}')).toEqual({ imageType: 'INVALID', view: 'UNKNOWN', confidence: 0.3 });
        expect(parseVlmContent('{"image_type":"CHEST_XRAY","view":"PA","confidence":0.5}')).toEqual({ imageType: 'CHEST_XRAY', view: 'PA', confidence: 0.5 });
    });
    it('từ chối giá trị ngoài danh sách / không phải JSON', () => {
        expect(() => parseVlmContent('{"image_type":"CT","view":"PA","confidence":1}')).toThrow('VLM_BAD_RESPONSE');
        expect(() => parseVlmContent('xin chào')).toThrow('VLM_BAD_RESPONSE');
        expect(() => parseVlmContent(undefined)).toThrow('VLM_BAD_RESPONSE');
    });
});

describe('buildVlmRequest', () => {
    it('ép JSON schema, temperature 0, ảnh là data URI', () => {
        const req = buildVlmRequest(readVlmConfig({ ...ENV }), 'QUJD', 'image/jpeg');
        expect(req.temperature).toBe(0);
        expect(req.max_tokens).toBeGreaterThanOrEqual(1024);
        expect('reasoning_effort' in req).toBe(false);
        expect(buildVlmRequest(readVlmConfig({ ...ENV, LAB_VLM_REASONING_EFFORT: 'low' }), 'QUJD', 'image/jpeg')).toMatchObject({ reasoning_effort: 'low' });
        expect(req.response_format.json_schema.schema.properties.image_type.enum).toEqual(['CHEST_XRAY', 'ECHOCARDIOGRAM', 'INVALID']);
        expect(JSON.stringify(req)).toContain('data:image/jpeg;base64,QUJD');
    });
});

describe('VlmChestXrayClassifier', () => {
    const OLD = { ...process.env };
    let fetchMock: jest.SpyInstance;
    const redactOk = () => jsonRes({ imageBase64: 'UkVEQUNURUQ=', mime: 'image/jpeg', stats: { textBoxesMasked: 2 } });
    beforeEach(() => { Object.assign(process.env, ENV); fetchMock = jest.spyOn(global, 'fetch'); });
    afterEach(() => { fetchMock.mockRestore(); process.env = { ...OLD }; });

    it('tắt -> trả null và không gọi mạng', async () => {
        process.env.LAB_VLM_ENABLED = 'false';
        const c = new VlmChestXrayClassifier();
        expect(c.enabled).toBe(false);
        expect(await c.classify(Buffer.from('x'))).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('che xong mới gọi VLM, và VLM chỉ nhận ảnh ĐÃ che', async () => {
        fetchMock.mockImplementationOnce(async () => redactOk()).mockImplementationOnce(async () => vlmReply({ image_type: 'CHEST_XRAY', view: 'PA', confidence: 0.9 }));
        const r = await new VlmChestXrayClassifier().classify(Buffer.from('ANH-GOC-CO-TEN-BN'));
        expect(r).toEqual({ isChestXray: true, confidence: 0.9, imageType: 'CHEST_XRAY', view: 'PA' });
        expect(String(fetchMock.mock.calls[0][0])).toContain('/redact-image');
        const [vlmUrl, vlmInit] = fetchMock.mock.calls[1];
        expect(String(vlmUrl)).toBe('https://vlm.example/v1/chat/completions');
        expect(vlmInit.body).toContain('UkVEQUNURUQ=');
        expect(vlmInit.body).not.toContain(Buffer.from('ANH-GOC-CO-TEN-BN').toString('base64'));
        expect(vlmInit.headers.authorization).toBe('Bearer k');
    });

    it.each([
        ['sidecar từ chối vì còn chữ', async () => new Response('{}', { status: 422 })],
        ['sidecar sập', async () => { throw new TypeError('fetch failed'); }],
        ['sidecar trả 500', async () => new Response('', { status: 500 })],
    ])('%s -> KHÔNG gọi VLM, trả null', async (_n, redact) => {
        fetchMock.mockImplementationOnce(redact as () => Promise<Response>);
        expect(await new VlmChestXrayClassifier().classify(Buffer.from('x'))).toBeNull();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0][0])).toContain('/redact-image');
    });

    it('VLM lỗi mạng/HTTP/sai khuôn -> null (không ném)', async () => {
        for (const bad of [async () => new Response('', { status: 429 }), async () => jsonRes({ choices: [{ message: { content: 'ok' } }] })]) {
            fetchMock.mockReset();
            fetchMock.mockImplementationOnce(async () => redactOk()).mockImplementationOnce(bad as () => Promise<Response>);
            expect(await new VlmChestXrayClassifier().classify(Buffer.from('x'))).toBeNull();
        }
    });

    it.each([
        [{ image_type: 'ECHOCARDIOGRAM', view: 'UNKNOWN', confidence: 0.8 }, false],
        [{ image_type: 'INVALID', view: 'UNKNOWN', confidence: 0.95 }, false],
        [{ image_type: 'CHEST_XRAY', view: 'LATERAL', confidence: 0.9 }, false],
        [{ image_type: 'CHEST_XRAY', view: 'AP', confidence: 0.7 }, true],
    ])('ánh xạ %j -> isChestXray=%s', async (reply, expected) => {
        fetchMock.mockImplementationOnce(async () => redactOk()).mockImplementationOnce(async () => vlmReply(reply));
        expect((await new VlmChestXrayClassifier().classify(Buffer.from('x')))?.isChestXray).toBe(expected);
    });
});

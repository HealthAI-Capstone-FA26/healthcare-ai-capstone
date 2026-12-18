/** Gọi VLM qua API chat-completions kèm JSON Schema để ép đầu ra đúng khuôn. Chỉ nhận ảnh ĐÃ che PII. */
import { ChestXrayView, MedicalImageType } from '../chest-xray-classifier.port';
import { VlmConfig } from './vlm.config';

export const IMAGE_TYPES: MedicalImageType[] = ['CHEST_XRAY', 'ECHOCARDIOGRAM', 'INVALID'];
export const VIEWS: ChestXrayView[] = ['PA', 'AP', 'LATERAL', 'UNKNOWN'];

const SYSTEM_PROMPT =
    'You are an image-type gate for a hospital workflow. You only classify the kind of image; you never diagnose, describe findings, or read text. ' +
    'Black rectangles are privacy redactions: ignore them. Answer only with the requested JSON.';

const USER_PROMPT =
    'Classify this medical image into strictly one category: ' +
    '`CHEST_XRAY` (chest radiograph, frontal PA/AP or lateral), ' +
    '`ECHOCARDIOGRAM` (ultrasound image of the heart, including B-mode, M-mode, or Doppler), or ' +
    '`INVALID` (anything else: CT/MRI slices, other body parts, other ultrasound, text documents, lab slips, photos, screenshots, blank or unreadable images). ' +
    'Also report `view` for a chest radiograph (PA, AP, LATERAL, or UNKNOWN; UNKNOWN for every other category) and your `confidence` from 0 to 1.';

export const RESPONSE_SCHEMA = {
    type: 'object',
    properties: {
        image_type: { type: 'string', enum: IMAGE_TYPES },
        view: { type: 'string', enum: VIEWS },
        confidence: { type: 'number' },
    },
    required: ['image_type', 'view', 'confidence'],
    additionalProperties: false,
} as const;

export interface VlmImageType {
    imageType: MedicalImageType;
    view: ChestXrayView;
    confidence: number;
}

export function buildVlmRequest(cfg: VlmConfig, imageBase64: string, mime: string) {
    return {
        model: cfg.model,
        temperature: 0,
        // Model suy luận (Gemini 3.x...) tính cả token suy nghĩ vào giới hạn này -> để rộng, kẻo JSON bị cắt cụt.
        max_tokens: 1024,
        ...(cfg.reasoningEffort ? { reasoning_effort: cfg.reasoningEffort } : {}),
        messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
                role: 'user',
                content: [
                    { type: 'text', text: USER_PROMPT },
                    { type: 'image_url', image_url: { url: `data:${mime};base64,${imageBase64}` } },
                ],
            },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'medical_image_type', strict: true, schema: RESPONSE_SCHEMA } },
    };
}

/** Mô hình đôi khi bọc JSON trong ```; tách rồi kiểm tra chặt từng trường. Sai khuôn -> ném lỗi (caller coi là "không kiểm tra được"). */
export function parseVlmContent(content: unknown): VlmImageType {
    if (typeof content !== 'string') throw new Error('VLM_BAD_RESPONSE');
    const raw = content.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, '');
    let obj: Record<string, unknown>;
    try {
        obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
        throw new Error('VLM_BAD_RESPONSE');
    }
    const rawType = obj.image_type as MedicalImageType;
    if (!IMAGE_TYPES.includes(rawType)) throw new Error('VLM_BAD_RESPONSE');
    const view = VIEWS.includes(obj.view as ChestXrayView) ? (obj.view as ChestXrayView) : 'UNKNOWN';
    const c = Number(obj.confidence);
    const confidence = Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : 0;
    // Độ tin cậy dưới 50% cho CHEST_XRAY / ECHOCARDIOGRAM -> hạ về INVALID.
    const imageType: MedicalImageType =
        (rawType === 'CHEST_XRAY' || rawType === 'ECHOCARDIOGRAM') && confidence < 0.5 ? 'INVALID' : rawType;
    return { imageType, view: imageType === 'CHEST_XRAY' ? view : 'UNKNOWN', confidence };
}

export async function classifyImageType(cfg: VlmConfig, imageBase64: string, mime: string): Promise<VlmImageType> {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: AbortSignal.timeout(cfg.timeoutMs),
        headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
        body: JSON.stringify(buildVlmRequest(cfg, imageBase64, mime)),
    });
    if (!res.ok) throw new Error(`VLM_HTTP_${res.status}`);
    const json = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    return parseVlmContent(json.choices?.[0]?.message?.content);
}

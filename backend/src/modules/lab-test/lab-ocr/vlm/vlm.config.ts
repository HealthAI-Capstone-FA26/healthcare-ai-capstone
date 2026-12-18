/** Cấu hình gọi VLM (API kiểu OpenAI chat-completions: OpenAI, Gemini endpoint /openai, vLLM, Ollama...). Đọc env mỗi lần gọi để dễ test. */
export interface VlmConfig {
    enabled: boolean;
    /** vd. https://api.openai.com/v1 | https://generativelanguage.googleapis.com/v1beta/openai | http://vllm:8000/v1 */
    baseUrl: string;
    apiKey: string;
    model: string;
    timeoutMs: number;
    /** Tuỳ chọn ('minimal'|'low'|'medium'|'high'); chỉ gửi khi đặt, vì không phải provider nào cũng chấp nhận tham số này. */
    reasoningEffort?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export function readVlmConfig(env: NodeJS.ProcessEnv = process.env): VlmConfig {
    const baseUrl = (env.LAB_VLM_BASE_URL ?? '').replace(/\/+$/, '');
    const model = env.LAB_VLM_MODEL ?? '';
    const timeout = Number(env.LAB_VLM_TIMEOUT_MS);
    return {
        // Bật tường minh VÀ đủ thông tin; thiếu một trong hai thì coi như tắt (không gửi gì đi đâu cả).
        enabled: env.LAB_VLM_ENABLED === 'true' && !!baseUrl && !!model,
        baseUrl,
        apiKey: env.LAB_VLM_API_KEY ?? '',
        model,
        timeoutMs: timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
        reasoningEffort: env.LAB_VLM_REASONING_EFFORT || undefined,
    };
}

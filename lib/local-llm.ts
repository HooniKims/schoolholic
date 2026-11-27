// ===== AI 모델 설정 (상담기록 sangdamgirok과 같은 구성) =====
export const LOCAL_LLM_BASE_URL = "https://lm.alluser.kr";
export const LOCAL_LLM_CHAT_COMPLETIONS_ENDPOINT = `${LOCAL_LLM_BASE_URL}/v1/chat/completions`;
export const UPSTAGE_CHAT_COMPLETIONS_ENDPOINT = "https://api.upstage.ai/v1/chat/completions";
// Upstage 모델은 서버 프록시(/api/llm)로 호출하고 키(UPSTAGE_API_KEY)는 서버에만 둡니다.
// 로컬 LM Studio는 한국 밖에서 연결되지 않는데 Netlify 함수는 미국 리전에서 실행되므로,
// 로컬 모델은 브라우저가 직접 호출합니다(NEXT_PUBLIC_LOCAL_LLM_API_KEY, X-API-Key).
export const LLM_PROXY_ENDPOINT = "/api/llm";

export function getLocalLlmApiKey(): string {
    return process.env.NEXT_PUBLIC_LOCAL_LLM_API_KEY || "";
}

export type ModelProvider = "upstage" | "local";

export type LocalModelOption = {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly provider: ModelProvider;
    readonly requestModel: string;
    readonly defaultMaxTokens: number;
    readonly minMaxTokens?: number;
};

// 기본은 Upstage(외부 API)이고, Upstage 공급자 오류일 때만 로컬 E2B로 한 번 전환합니다.
// 로컬 모델을 직접 고르면 로컬만 호출합니다(로컬 실패 시 Upstage로 넘기지 않음).
export const AVAILABLE_MODELS = [
    {
        id: "upstage:solar-mini-4-5-preview",
        name: "Upstage Solar Mini 4.5 Preview",
        description: "기본 모델 · 외부 API · 알림장 내용이 Upstage 서버로 전송됨",
        provider: "upstage",
        requestModel: "solar-mini-4-5-preview",
        defaultMaxTokens: 4096,
    },
    {
        id: "lmstudio:gemma-4-12b-it",
        name: "Gemma 4 12B IT",
        description: "로컬 · 품질 가장 좋음, 느림",
        provider: "local",
        requestModel: "unsloth/gemma-4-12b-it",
        defaultMaxTokens: 4096,
        minMaxTokens: 4096,
    },
    {
        id: "gemma4:e4b",
        name: "Gemma 4 E4B",
        description: "로컬 · 품질 높음, 설명 출력 가능성 있음",
        provider: "local",
        requestModel: "google/gemma-4-e4b",
        defaultMaxTokens: 3072,
        minMaxTokens: 3072,
    },
    {
        id: "gemma4:e2b",
        name: "Gemma 4 E2B",
        description: "로컬 · 빠르고 안정적, Upstage 실패 시 대신 사용",
        provider: "local",
        requestModel: "google/gemma-4-e2b",
        defaultMaxTokens: 2048,
    },
] as const satisfies readonly LocalModelOption[];

export const DEFAULT_MODEL = "upstage:solar-mini-4-5-preview";
/** Upstage 공급자 오류 때 대신 쓰는 로컬 모델 */
export const FALLBACK_LOCAL_MODEL = "gemma4:e2b";

// 예전 화면에서 쓰던 모델 ID → 현재 ID
const LEGACY_MODEL_ID_MAP: Record<string, string> = {
    "lmstudio:unsloth-gemma-4-12b-it": "lmstudio:gemma-4-12b-it",
    "lmstudio:google-gemma-4-12b": "lmstudio:gemma-4-12b-it",
};

// 예전 화면이 보내던 요청 model 값 → 현재 모델 ID (배포 중 이미 열린 탭 호환용)
const LEGACY_REQUEST_MODEL_MAP: Record<string, string> = {
    "google/gemma-4-12b": "lmstudio:gemma-4-12b-it",
};

export function normalizeModelId(model?: string | null): string {
    const value = String(model ?? "").trim();
    return LEGACY_MODEL_ID_MAP[value] ?? value;
}

/** 허용 목록에 있는 모델만 찾습니다. 없으면 undefined */
export function findModelConfig(model?: string | null): LocalModelOption | undefined {
    const normalized = normalizeModelId(model);
    return AVAILABLE_MODELS.find((option) => option.id === normalized);
}

/** 서버 검증용: 브라우저가 보낸 요청 model 값(requestModel)으로 허용 목록의 모델을 찾습니다. */
export function findModelConfigByRequestModel(requestModel?: string | null): LocalModelOption | undefined {
    const value = String(requestModel ?? "").trim();
    const direct = AVAILABLE_MODELS.find((option) => option.requestModel === value);
    if (direct) return direct;
    const legacyId = LEGACY_REQUEST_MODEL_MAP[value];
    return legacyId ? findModelConfig(legacyId) : undefined;
}

/**
 * 호출용: 빈 값이면 기본 모델, 알 수 없는 값이면 로컬 대체 모델을 돌려줍니다.
 * (모르는 값이 외부 API로 가지 않도록 로컬로 둡니다.)
 */
export function getLocalModelConfig(modelId?: string): LocalModelOption {
    const id = modelId?.trim() ? modelId : DEFAULT_MODEL;
    return (
        findModelConfig(id) ||
        findModelConfig(FALLBACK_LOCAL_MODEL) ||
        AVAILABLE_MODELS[0]
    );
}

export function isExternalModel(model?: string | null): boolean {
    return findModelConfig(model)?.provider === "upstage";
}

export function getModelOptionLabel(model: Pick<LocalModelOption, "name" | "description">): string {
    return `${model.name} - ${model.description}`;
}

/** 모델 ID를 사람이 읽을 이름으로 (모르는 ID는 그대로) */
export function getModelDisplayName(model?: string | null): string {
    const config = findModelConfig(model);
    return config ? config.name : String(model ?? "");
}

function resolveMaxTokens(model: LocalModelOption, maxTokens?: number): number {
    if (typeof maxTokens !== "number") {
        return model.defaultMaxTokens;
    }

    if (typeof model.minMaxTokens === "number") {
        return Math.max(maxTokens, model.minMaxTokens);
    }

    return maxTokens;
}

export function buildChatCompletionBody(params: {
    systemMessage: string;
    userPrompt: string;
    modelId?: string;
    temperature?: number;
    maxTokens?: number;
}) {
    const model = getLocalModelConfig(params.modelId);

    return {
        model: model.requestModel,
        messages: [
            { role: "system", content: params.systemMessage },
            { role: "user", content: params.userPrompt },
        ],
        temperature: params.temperature ?? 0.7,
        max_tokens: resolveMaxTokens(model, params.maxTokens),
        // Solar Mini 4.5는 reasoning을 켜면 크게 느려지므로 끕니다.
        reasoning_effort: "none",
        stream: false,
    };
}

// ===== 오류 구분과 Upstage → 로컬 자동 전환 =====
// 서버(/api/llm)가 돌려주는 code
// - app_auth: 앱 로그인(Firebase) 문제 → 전환하지 않음
// - bad_request: 잘못된 요청 → 전환하지 않음
// - provider_*: 공급자(Upstage/LM Studio) 쪽 문제. Upstage의 401/403은 provider_error + providerStatus로 옵니다.
export type LlmErrorCode =
    | "app_auth"
    | "bad_request"
    | "provider_not_configured"
    | "provider_unavailable"
    | "provider_timeout"
    | "provider_error"
    | "provider_empty"
    | "empty_response"
    | "unknown";

export class LlmRequestError extends Error {
    readonly code: LlmErrorCode;
    readonly provider: ModelProvider;
    readonly status?: number;
    readonly providerStatus?: number;

    constructor(message: string, options: { code: LlmErrorCode; provider: ModelProvider; status?: number; providerStatus?: number }) {
        super(message);
        this.name = "LlmRequestError";
        this.code = options.code;
        this.provider = options.provider;
        this.status = options.status;
        this.providerStatus = options.providerStatus;
    }
}

const FALLBACK_ELIGIBLE_CODES = new Set<LlmErrorCode>([
    "provider_not_configured",
    "provider_unavailable",
    "provider_timeout",
    "provider_error",
    "provider_empty",
    "empty_response",
]);

/** Upstage 공급자 오류·빈 응답일 때만 true. 앱 로그인 오류·잘못된 요청·로컬 오류는 false */
export function shouldFallbackToLocal(error: unknown, model: string): boolean {
    if (!isExternalModel(model)) return false;
    if (!(error instanceof Error) || error.name !== "LlmRequestError") return false;
    const llmError = error as LlmRequestError;
    return llmError.provider === "upstage" && FALLBACK_ELIGIBLE_CODES.has(llmError.code);
}

export function describeFallbackReason(error: unknown): string {
    if (!(error instanceof Error) || error.name !== "LlmRequestError") return "알 수 없는 오류";
    const llmError = error as LlmRequestError;
    switch (llmError.code) {
        case "provider_not_configured": return "키가 서버에 설정되지 않음";
        case "provider_unavailable": return "연결 실패";
        case "provider_timeout": return "응답 시간 초과";
        case "provider_empty":
        case "empty_response": return "응답이 비어 있음";
        case "provider_error":
            if (llmError.providerStatus === 401 || llmError.providerStatus === 403) return `인증 오류(${llmError.providerStatus})`;
            if (llmError.providerStatus === 429) return "사용 한도 초과(429)";
            return llmError.providerStatus ? `오류(${llmError.providerStatus})` : "응답 오류";
        default: return llmError.message;
    }
}

/** 전환 안내 문구 */
export function getFallbackNotice(usedModel: string, fallbackReason?: string): string {
    if (!fallbackReason) return "";
    return `Upstage 요청 실패(${fallbackReason}) → ${getModelDisplayName(usedModel)}(로컬)로 대신 작성했습니다.`;
}

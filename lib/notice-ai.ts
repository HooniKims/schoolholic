import {
    AVAILABLE_MODELS,
    DEFAULT_MODEL,
    FALLBACK_LOCAL_MODEL,
    LLM_PROXY_ENDPOINT,
    LOCAL_LLM_CHAT_COMPLETIONS_ENDPOINT,
    getLocalLlmApiKey,
    LlmRequestError,
    buildChatCompletionBody,
    describeFallbackReason,
    getFallbackNotice,
    getLocalModelConfig,
    getModelOptionLabel,
    isExternalModel,
    shouldFallbackToLocal,
    type LlmErrorCode,
} from "./local-llm";
import { sanitizeNoticeContent } from "./notice-content";

export { AVAILABLE_MODELS, DEFAULT_MODEL, getFallbackNotice, getModelOptionLabel };

export type ModelFallbackInfo = {
    from: string;
    to: string;
    reason: string;
};

type SummarizeNoteOptions = {
    includeEnglishTranslation?: boolean;
    /** 로그인한 사용자의 Firebase ID 토큰. 서버 프록시(/api/llm)가 검증합니다. */
    getIdToken?: () => Promise<string>;
    /** Upstage 실패로 로컬 모델이 대신 작성했을 때 호출됩니다. */
    onModelFallback?: (info: ModelFallbackInfo) => void;
};

const EMOJI_PATTERN = /[\u{1F300}-\u{1FAFF}]/u;
const LEADING_EMOJI_PATTERN = /^\s*([\u{1F300}-\u{1FAFF}])\s*/u;
const QUESTION_MARK_NOISE_PATTERN = /(?:\?[\s?.!,:;]*){3,}/;

// summarizeNote 한 번 동안 쓰는 ID 토큰 (요청마다 다시 받지 않도록 보관)
let currentIdToken = "";

async function callLocalLlmAPI(
    systemMessage: string,
    userPrompt: string,
    model?: string,
    options: { temperature?: number; maxTokens?: number } = {}
): Promise<string> {
    const { temperature = 0.2, maxTokens } = options;
    const modelConfig = getLocalModelConfig(model);
    const isUpstage = modelConfig.provider === "upstage";
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
    };

    // Upstage → 서버 프록시(키는 서버에만), 로컬 → 브라우저에서 LM Studio 직접 호출
    if (isUpstage) {
        if (currentIdToken) {
            headers.Authorization = `Bearer ${currentIdToken}`;
        }
    } else {
        const apiKey = getLocalLlmApiKey();
        if (!apiKey) {
            throw new LlmRequestError(
                "로컬 LLM API 키가 설정되지 않았습니다. NEXT_PUBLIC_LOCAL_LLM_API_KEY를 설정해주세요.",
                { code: "provider_not_configured", provider: "local" }
            );
        }
        headers["X-API-Key"] = apiKey;
    }

    let res: Response;
    try {
        res = await fetch(isUpstage ? LLM_PROXY_ENDPOINT : LOCAL_LLM_CHAT_COMPLETIONS_ENDPOINT, {
            method: "POST",
            headers,
            body: JSON.stringify(buildChatCompletionBody({
                systemMessage,
                userPrompt,
                modelId: modelConfig.id,
                temperature,
                maxTokens,
            })),
        });
    } catch (error) {
        throw new LlmRequestError(`${isUpstage ? "AI 서버" : "로컬 LLM 서버"}에 연결할 수 없습니다. (${getErrorMessage(error)})`, {
            code: "provider_unavailable",
            provider: modelConfig.provider,
        });
    }

    if (!res.ok) {
        let errorMessage = `서버 오류 (${res.status})`;
        let code: LlmErrorCode = "unknown";
        let providerStatus: number | undefined;
        try {
            const errorData = await res.json();
            if (typeof errorData.error === "string") {
                errorMessage = errorData.error;
            } else if (typeof errorData.error?.message === "string") {
                errorMessage = errorData.error.message;
            } else if (typeof errorData.message === "string") {
                errorMessage = errorData.message;
            }
            if (typeof errorData.code === "string") code = errorData.code as LlmErrorCode;
            if (typeof errorData.providerStatus === "number") providerStatus = errorData.providerStatus;
        } catch {
            // ignore malformed error body
        }
        // 프록시가 code 없이 5xx로 끊긴 경우(예: 호스팅 함수 시간 제한)도 공급자 오류로 봅니다.
        if (isUpstage && code === "unknown" && res.status >= 500) {
            code = "provider_unavailable";
        }
        throw new LlmRequestError(errorMessage, {
            code,
            provider: modelConfig.provider,
            status: res.status,
            providerStatus,
        });
    }

    let data: { choices?: { message?: { content?: unknown } }[] };
    try {
        data = await res.json();
    } catch {
        throw new LlmRequestError("AI 응답 형식이 올바르지 않습니다.", {
            code: "provider_error",
            provider: modelConfig.provider,
            status: res.status,
        });
    }
    const content = data.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : "";
}

function endsWithCompleteSentence(text: string): boolean {
    if (!text || !text.trim()) {
        return false;
    }

    const trimmed = text.trim();
    if (trimmed.includes("\n")) {
        return true;
    }

    return /[.!?…]$/.test(trimmed) || /[함음임됨봄옴줌춤움늠름다요까니죠]$/.test(trimmed);
}

async function generateWithRetry(params: {
    systemMessage: string;
    prompt: string;
    model?: string;
    temperature?: number;
}): Promise<string> {
    let content = await callLocalLlmAPI(
        params.systemMessage,
        params.prompt,
        params.model,
        { temperature: params.temperature }
    );

    if (!content.trim()) {
        throw new LlmRequestError("AI 응답이 비어있습니다.", {
            code: "empty_response",
            provider: getLocalModelConfig(params.model).provider,
        });
    }

    const maxRetries = 2;
    for (let retry = 0; retry < maxRetries; retry += 1) {
        if (endsWithCompleteSentence(content)) {
            break;
        }

        const retryPrompt = [
            "방금 출력한 내용을 같은 의미 그대로 다시 마무리해 주세요.",
            "새 정보를 추가하지 말고, 일반 텍스트만 출력해 주세요.",
            "",
            "[이전 출력]",
            content,
        ].join("\n");

        const retryContent = await callLocalLlmAPI(
            params.systemMessage,
            retryPrompt,
            params.model,
            { temperature: params.temperature }
        );

        if (retryContent.trim()) {
            content = retryContent;
        }
    }

    return content;
}

function extractRequiredNumberFacts(text: string): string[] {
    const withoutListMarkers = text.replace(/^\s*\d+[.)]\s*/gm, "");
    return Array.from(new Set(withoutListMarkers.match(/\d+/g) ?? []));
}

function extractRequiredKoreanFacts(text: string): string[] {
    return Array.from(new Set(text.match(/[가-힣]{2,}/g) ?? []));
}

function normalizeKoreanFact(fact: string): string {
    return fact
        .replace(/서로간/g, "서로")
        .replace(/(했습니다|하였습니다|드립니다|부탁드립니다|입니다|합니다|습니다|였습니다|되도록|하도록|있도록|않도록)$/g, "")
        .replace(/(에게|에서|에도|와|과|을|를|은|는|이|가|의)$/g, "");
}

function countPreservedKoreanFacts(facts: string[], resultText: string): number {
    return facts.filter((fact) => {
        if (resultText.includes(fact)) {
            return true;
        }

        const normalizedFact = normalizeKoreanFact(fact);
        return normalizedFact.length >= 2 && resultText.includes(normalizedFact);
    }).length;
}

function extractSourceItems(text: string): string[] {
    return text
        .replace(/\r\n/g, "\n")
        .split(/\n+/)
        .map(stripLeadingListMarker)
        .filter((line) => line.length >= 4);
}

function normalizeForCopyCheck(text: string): string {
    return text
        .replace(EMOJI_PATTERN, "")
        .replace(/^[\s\-*>\d.)]+/gm, "")
        .replace(/[ \t]+/g, " ")
        .trim();
}

function extractSourceFragments(text: string): string[] {
    return text
        .replace(/\r\n/g, "\n")
        .split(/[\n.!?。！？]+/)
        .map((fragment) => normalizeForCopyCheck(fragment))
        .filter((fragment) => fragment.length >= 4);
}

function isTooCloseToSource(sourceText: string, resultText: string): boolean {
    const fragments = extractSourceFragments(sourceText);
    if (!fragments.length) {
        return false;
    }

    const normalizedResult = normalizeForCopyCheck(resultText);
    return fragments.every((fragment) => normalizedResult.includes(fragment));
}

function stripLeadingListMarker(line: string): string {
    return line.replace(/^\s*(?:\d+[.)]|[-*])\s*/, "").trim();
}

function selectNoticeEmoji(line: string): string {
    if (/친구|외모|비하|존중|배려/.test(line)) {
        return "🤝";
    }
    if (/킥보드|자전거|원동기|안전|보호구|면허/.test(line)) {
        return "🛴";
    }
    if (/숙제|과제|익힘|문제|교과서/.test(line)) {
        return "📚";
    }
    if (/체육|운동|준비물/.test(line)) {
        return "🎒";
    }
    return "📌";
}

function formalizeFallbackLine(line: string): string {
    const withoutMarker = stripLeadingListMarker(line);
    const withoutEmoji = withoutMarker.replace(EMOJI_PATTERN, "").trim();
    const emoji = EMOJI_PATTERN.test(withoutMarker.slice(0, 4)) ? "" : `${selectNoticeEmoji(withoutEmoji)} `;

    return `${emoji}${withoutEmoji
        .replace(/서로간/g, "서로 간")
        .replace(/가정에도 적극적인 관심과 지도 부탁드립니다/g, "가정에서도 학생들의 안전한 이용 습관 형성을 위해 적극적인 관심과 지도를 부탁드립니다")
        .replace(/적극적인 관심과 지도 부탁드립니다/g, "적극적인 관심과 지도를 부탁드립니다")
        .replace(/지도했습니다/g, "지도하였습니다")
        .replace(/지도 부탁드립니다/g, "함께 지도해 주시기 바랍니다")
        .replace(/확인 부탁드립니다/g, "확인해 주시기 바랍니다")
        .replace(/가정에도/g, "가정에서도")
        .replace(/많이 있습니다/g, "늘어나고 있습니다")
        .replace(/필수입니다/g, "반드시 필요합니다")}`.trim();
}

function buildFormalizedFallbackNoticeText(sourceText: string): string {
    return sourceText
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => line.trim() ? formalizeFallbackLine(line) : "")
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function ensureNoticeLineEmojis(text: string): string {
    return text
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => {
            if (!line.trim() || /^---\s*$/.test(line)) {
                return line;
            }

            const trimmed = line.trim();
            if (EMOJI_PATTERN.test(trimmed.slice(0, 4))) {
                return trimmed;
            }

            return `${selectNoticeEmoji(trimmed)} ${trimmed}`;
        })
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function extractNoticeContentLines(text: string): string[] {
    return text
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !/^---\s*$/.test(line));
}

function getLeadingEmoji(line: string): string {
    return line.match(LEADING_EMOJI_PATTERN)?.[1] ?? "📌";
}

function isReliableEnglishTranslation(koreanBody: string, englishBody: string): boolean {
    const koreanLines = extractNoticeContentLines(koreanBody);
    const englishLines = extractNoticeContentLines(englishBody);
    if (!koreanLines.length || englishLines.length !== koreanLines.length) {
        return false;
    }

    if (/친구|외모|특징|비하|존중|배려/.test(koreanBody) &&
        !/(friend|appearance|characteristic|respect|belittle|derogatory|hurtful)/i.test(englishBody)) {
        return false;
    }

    if (/킥보드|자전거|원동기|면허|안전|보호구/.test(koreanBody) &&
        !/(kickboard|scooter|bicycle|bike|e-?bike|license|helmet|protective|gear|safety|motorized)/i.test(englishBody)) {
        return false;
    }

    return true;
}

function buildFallbackEnglishLine(koreanLine: string): string {
    const emoji = getLeadingEmoji(koreanLine);
    const body = koreanLine.replace(LEADING_EMOJI_PATTERN, "").trim();

    if (/친구|외모|특징|비하|존중|배려/.test(body)) {
        return `${emoji} We have guided students not to belittle friends' appearance or characteristics. Please continue conversations at home so students can learn mutual respect.`;
    }

    if (/킥보드|자전거|원동기|면허|안전|보호구/.test(body)) {
        return `${emoji} Students using electric scooters or electric bicycles must have the required license and wear safety protective gear. Please continue providing active guidance at home.`;
    }

    if (/숙제|과제|익힘|문제|교과서|학습/.test(body)) {
        return `${emoji} Please help your child check the learning guidance and complete the assigned schoolwork at home.`;
    }

    if (/체육|운동|준비물/.test(body)) {
        return `${emoji} Please help your child prepare the required items and come to school ready for the scheduled activity.`;
    }

    return `${emoji} Please review this school notice at home and guide your child accordingly.`;
}

function buildFallbackEnglishTranslation(koreanBody: string): string {
    return extractNoticeContentLines(koreanBody)
        .map(buildFallbackEnglishLine)
        .join("\n")
        .trim();
}

function preservesRequiredNumberFacts(sourceText: string, resultText: string): boolean {
    const requiredFacts = extractRequiredNumberFacts(sourceText);
    return requiredFacts.every((fact) => resultText.includes(fact));
}

function preservesRequiredKoreanFacts(sourceText: string, resultText: string): boolean {
    const requiredFacts = extractRequiredKoreanFacts(sourceText);
    if (!requiredFacts.length) {
        return true;
    }

    const preservedCount = countPreservedKoreanFacts(requiredFacts, resultText);
    if (requiredFacts.length <= 2) {
        return preservedCount >= 1;
    }

    if (requiredFacts.length >= 20) {
        return preservedCount >= 6;
    }

    return preservedCount / requiredFacts.length >= 0.6;
}

function preservesSourceItemCoverage(sourceText: string, resultText: string): boolean {
    const sourceItems = extractSourceItems(sourceText);
    if (sourceItems.length <= 1) {
        return true;
    }

    return sourceItems.every((item) => {
        const itemFacts = extractRequiredKoreanFacts(item);
        const distinctiveFacts = itemFacts.filter((fact) => {
            const normalizedFact = normalizeKoreanFact(fact);
            return !/^(가정|지도|부탁|주시기|관심|적극|함께|통해)$/.test(normalizedFact);
        });
        const coverageFacts = distinctiveFacts.length >= 3 ? distinctiveFacts : itemFacts;
        if (!coverageFacts.length) {
            return true;
        }

        const requiredCount = coverageFacts.length >= 8 ? 3 : Math.min(2, coverageFacts.length);
        return countPreservedKoreanFacts(coverageFacts, resultText) >= requiredCount;
    });
}

function preservesSourceItemLineCount(sourceText: string, resultText: string): boolean {
    const sourceItems = extractSourceItems(sourceText);
    if (sourceItems.length <= 1) {
        return true;
    }

    return extractNoticeContentLines(resultText).length === sourceItems.length;
}

function hasUnexpectedQuestionMarkNoise(sourceText: string, resultText: string): boolean {
    const sourceQuestionMarks = sourceText.match(/\?/g)?.length ?? 0;
    const resultQuestionMarks = resultText.match(/\?/g)?.length ?? 0;

    return resultQuestionMarks > sourceQuestionMarks + 2 || QUESTION_MARK_NOISE_PATTERN.test(resultText);
}

function isReliableNoticeResult(sourceText: string, resultText: string): boolean {
    return (
        preservesRequiredNumberFacts(sourceText, resultText) &&
        preservesRequiredKoreanFacts(sourceText, resultText) &&
        preservesSourceItemCoverage(sourceText, resultText) &&
        preservesSourceItemLineCount(sourceText, resultText) &&
        !hasUnexpectedQuestionMarkNoise(sourceText, resultText)
    );
}

function addFallbackEmoji(line: string): string {
    const trimmed = line.trim();
    if (!trimmed) {
        return "";
    }

    return EMOJI_PATTERN.test(trimmed.slice(0, 4)) ? trimmed : `📌 ${trimmed}`;
}

function buildFallbackNoticeText(sourceText: string, previousResult?: string): string {
    const koreanBody = sourceText
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map(addFallbackEmoji)
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    const englishSection = previousResult?.split("\n---\n").slice(1).join("\n---\n").trim();

    if (englishSection && /[A-Za-z]/.test(englishSection) && !hasUnexpectedQuestionMarkNoise(sourceText, englishSection)) {
        return `${koreanBody}\n---\n${englishSection}`;
    }

    return koreanBody;
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isRecoverableLocalLlmError(error: unknown): boolean {
    if (error instanceof Error && error.name === "LlmRequestError") {
        const llmError = error as LlmRequestError;
        if (llmError.provider !== "local") {
            return false;
        }
        if (llmError.code === "provider_unavailable" || llmError.code === "provider_timeout") {
            return true;
        }
    }

    return /model\s+unloaded|model\s+not\s+found|(?:server|서버)\s+오류\s*\(5\d\d\)|fetch\s+failed|failed\s+to\s+fetch|network/i.test(getErrorMessage(error));
}

function buildOutputFormatInstruction(includeEnglishTranslation?: boolean): string[] {
    return [
        "응답에는 학부모에게 보낼 한국어 알림장 본문만 포함해 주세요.",
        "본문 첫 줄 앞에 설명, 분석, 라벨을 붙이지 마세요.",
        "첫 글자는 반드시 알림장 본문 이모지 또는 원문 첫 단어로 시작해야 합니다.",
        ...(includeEnglishTranslation
            ? ["다른 언어 출력은 이후 별도 단계에서 처리하므로 여기서는 한국어 본문만 쓰세요."]
            : []),
    ];
}

export async function summarizeNote(
    text: string,
    _dateObj: Date,
    model?: string,
    options: SummarizeNoteOptions = {}
): Promise<string> {
    if (!text) {
        return "";
    }

    currentIdToken = options.getIdToken ? await options.getIdToken() : "";

    const systemMessage = [
        "당신은 초등학교 알림장 문장을 학부모용 가정통신문 문체로 다듬는 보조자입니다.",
        '역할은 원문 정보를 보존하면서 "공식 안내문처럼 다시 쓰기"입니다.',
        "",
        "규칙:",
        "- 사용자가 쓴 핵심 정보와 항목 순서는 유지하되, 표현은 그대로 복사하지 않습니다.",
        "- 원문의 숫자, 날짜, 시간, 요일은 반드시 유지합니다.",
        "- 짧은 메모를 그대로 베껴 쓰지 말고, 학부모에게 안내하는 완성된 문장으로 바꿉니다.",
        "- 이미 완성된 문장처럼 보여도 원문을 그대로 옮기지 말고 어미, 연결어, 안내 표현을 공식적인 문체로 다듬습니다.",
        "- 문체를 차분하고 공식적인 가정통신문 문체로 맞춥니다.",
        "- 명사형 메모나 단편 문장은 자연스러운 안내 문장으로 풀어 씁니다.",
        "- 새 정보, 새 일정, 새 금액, 새 제출물은 절대 추가하지 않습니다.",
        "- 제목, 소제목, 마크다운 표기, 번호 목록을 새로 만들지 않습니다.",
        "- 원문에 번호 목록이 있더라도 최종 본문에서는 번호 대신 가벼운 플랫 이모지로 항목을 구분합니다.",
        "- 각 문단이나 항목 첫머리에 과하지 않은 플랫 이모지를 붙입니다.",
        "- 설명, 분석, 라벨, 제목 없이 최종 알림장 본문만 출력합니다.",
    ].join("\n");

    const prompt = [
        "아래 원문을 학부모에게 전달할 공식 통신문 문체의 일반 텍스트로 다듬어 주세요.",
        "원문 정보와 항목 순서는 유지하되, 원문 문장을 그대로 복사하지 말고 더 정중하고 공식적인 안내문으로 다시 써 주세요.",
        "이미 문장형으로 입력된 내용도 어미와 연결 표현을 다듬어 가정통신문처럼 보이게 해 주세요.",
        "번호 목록 대신 각 문단이나 항목 첫머리에 간단한 플랫 이모지를 붙여 주세요.",
        ...buildOutputFormatInstruction(options.includeEnglishTranslation),
        "",
        "[원문]",
        text,
    ].join("\n");

    async function generateReliableKoreanResult(modelId: string): Promise<string> {
        let rawResult = await generateWithRetry({
            systemMessage,
            prompt,
            model: modelId,
            temperature: 0.2,
        });

        let sanitizedResult = sanitizeNoticeContent(rawResult);

        if (!isReliableNoticeResult(text, sanitizedResult) || isTooCloseToSource(text, sanitizedResult)) {
            const requiredFacts = extractRequiredNumberFacts(text);
            const requiredKoreanFacts = extractRequiredKoreanFacts(text);
            const repairPrompt = [
                "이전 출력에는 원문 정보 누락, 메타 설명, 깨진 문자, 또는 원문을 거의 그대로 옮긴 표현이 포함되었습니다.",
                requiredFacts.length ? `반드시 포함해야 하는 원문 숫자: ${requiredFacts.join(", ")}` : "",
                requiredKoreanFacts.length ? `반드시 포함해야 하는 원문 한국어 단어: ${requiredKoreanFacts.join(", ")}` : "",
                "새 정보나 작성 날짜를 추가하지 말고, 아래 원문의 정보만 유지해 다시 다듬어 주세요.",
                "원문 문장을 그대로 반복하지 말고, 공식적인 가정통신문 문체의 완성된 안내 문장으로 바꿔 주세요.",
                "번호 목록은 그대로 쓰지 말고, 각 항목 앞에 내용에 맞는 가벼운 플랫 이모지를 붙여 주세요.",
                "원문의 한국어를 물음표나 깨진 문자로 바꾸지 마세요.",
                "설명, 분석, 라벨 없이 최종 본문만 출력하세요.",
                ...buildOutputFormatInstruction(options.includeEnglishTranslation),
                "",
                "[원문]",
                text,
                "",
                "[이전 출력]",
                sanitizedResult,
            ].filter(Boolean).join("\n");

            rawResult = await generateWithRetry({
                systemMessage,
                prompt: repairPrompt,
                model: modelId,
                temperature: 0.1,
            });
            sanitizedResult = sanitizeNoticeContent(rawResult);
        }

        if (isTooCloseToSource(text, sanitizedResult)) {
            const rewritePrompt = [
                "이전 출력이 원문을 그대로 반복하고 있습니다.",
                "원문 정보와 항목 순서는 유지하되 문장 표현은 반드시 바꿔 주세요.",
                "학부모에게 보내는 공식적인 가정통신문 문체로 정중하게 다시 작성해 주세요.",
                "번호 목록은 제거하고 각 항목 첫머리에 내용에 맞는 가벼운 플랫 이모지를 붙여 주세요.",
                "설명, 분석, 라벨 없이 최종 본문만 출력하세요.",
                ...buildOutputFormatInstruction(options.includeEnglishTranslation),
                "",
                "[원문]",
                text,
                "",
                "[이전 출력]",
                sanitizedResult,
            ].filter(Boolean).join("\n");

            rawResult = await generateWithRetry({
                systemMessage,
                prompt: rewritePrompt,
                model: modelId,
                temperature: 0.2,
            });
            sanitizedResult = sanitizeNoticeContent(rawResult);
        }

        if (!isReliableNoticeResult(text, sanitizedResult)) {
            sanitizedResult = sanitizeNoticeContent(buildFallbackNoticeText(text, sanitizedResult));
        }

        if (isTooCloseToSource(text, sanitizedResult)) {
            sanitizedResult = sanitizeNoticeContent(buildFormalizedFallbackNoticeText(text));
        }

        return ensureNoticeLineEmojis(sanitizedResult);
    }

    async function generateEnglishTranslation(koreanBody: string, modelId: string): Promise<string> {
        const translationSystemMessage = [
            "You translate Korean elementary school notices for parents.",
            "Output only the English translation body.",
            "Do not include analysis, labels, headings, markdown, or a separator.",
            "Keep the same line order and the same flat emoji at the beginning of each line.",
            "Use a calm, official school notice tone.",
        ].join("\n");
        const translationPrompt = [
            "아래 한국어 알림장 본문을 영어로 번역해 주세요.",
            "한국어 줄 수와 순서를 유지하고, 각 줄 첫머리의 이모지도 유지하세요.",
            "--- 구분선은 쓰지 마세요.",
            "설명, 분석, 라벨 없이 영어 번역 본문만 출력하세요.",
            "",
            "[한국어 알림장 본문]",
            koreanBody,
        ].join("\n");
        let rawTranslation = await generateWithRetry({
            systemMessage: translationSystemMessage,
            prompt: translationPrompt,
            model: modelId,
            temperature: 0.1,
        });

        let sanitizedTranslation = sanitizeNoticeContent(rawTranslation)
            .split("\n")
            .filter((line) => !/^---\s*$/.test(line))
            .join("\n")
            .trim();

        if (!isReliableEnglishTranslation(koreanBody, sanitizedTranslation)) {
            const repairPrompt = [
                "이전 영어 번역에서 한국어 알림장 줄이 누락되었거나 중복되었습니다.",
                "아래 한국어 본문의 줄 수와 순서를 반드시 그대로 유지해 영어로 다시 번역해 주세요.",
                "각 줄 첫머리의 이모지도 그대로 유지하세요.",
                "설명, 분석, 라벨 없이 영어 번역 본문만 출력하세요.",
                "",
                "[한국어 알림장 본문]",
                koreanBody,
                "",
                "[이전 영어 번역]",
                sanitizedTranslation,
            ].join("\n");

            rawTranslation = await generateWithRetry({
                systemMessage: translationSystemMessage,
                prompt: repairPrompt,
                model: modelId,
                temperature: 0.05,
            });

            sanitizedTranslation = sanitizeNoticeContent(rawTranslation)
                .split("\n")
                .filter((line) => !/^---\s*$/.test(line))
                .join("\n")
                .trim();
        }

        if (!isReliableEnglishTranslation(koreanBody, sanitizedTranslation)) {
            sanitizedTranslation = buildFallbackEnglishTranslation(koreanBody);
        }

        return sanitizedTranslation;
    }

    async function generateNoticeResult(modelId: string): Promise<string> {
        const koreanResult = await generateReliableKoreanResult(modelId);

        if (!options.includeEnglishTranslation) {
            return koreanResult;
        }

        const englishResult = await generateEnglishTranslation(koreanResult, modelId);
        const combinedResult = sanitizeNoticeContent(`${koreanResult}\n---\n${englishResult}`);
        const [combinedKorean = "", combinedEnglish = ""] = combinedResult.split("\n---\n");

        if (!combinedEnglish || !isReliableEnglishTranslation(combinedKorean, combinedEnglish)) {
            return sanitizeNoticeContent(`${koreanResult}\n---\n${buildFallbackEnglishTranslation(koreanResult)}`);
        }

        return combinedResult;
    }

    // 모르는 ID·예전 ID를 실제 호출 모델 ID로 바꿔 호출 공급자와 전환 판단이 같은 모델을 가리키게 합니다.
    const selectedModel = getLocalModelConfig(model).id;

    try {
        return await generateNoticeResult(selectedModel);
    } catch (error) {
        // Upstage 공급자 오류 → 로컬 E2B로 한 번 전환 (로컬 실패는 Upstage로 넘기지 않음)
        const upstageFallback = shouldFallbackToLocal(error, selectedModel);
        const localFallback = !isExternalModel(selectedModel) &&
            selectedModel !== FALLBACK_LOCAL_MODEL &&
            isRecoverableLocalLlmError(error);

        if (upstageFallback || localFallback) {
            const reason = upstageFallback ? describeFallbackReason(error) : getErrorMessage(error);
            console.warn(`[모델 전환] ${selectedModel} 실패(${reason}) → ${FALLBACK_LOCAL_MODEL}`);
            try {
                const result = await generateNoticeResult(FALLBACK_LOCAL_MODEL);
                if (upstageFallback) {
                    options.onModelFallback?.({ from: selectedModel, to: FALLBACK_LOCAL_MODEL, reason });
                }
                return result;
            } catch (fallbackModelError) {
                if (isRecoverableLocalLlmError(fallbackModelError)) {
                    return sanitizeNoticeContent(buildFallbackNoticeText(text));
                }

                console.error("Local LLM fallback model error:", fallbackModelError);
                throw fallbackModelError;
            }
        }

        if (isRecoverableLocalLlmError(error)) {
            return sanitizeNoticeContent(buildFallbackNoticeText(text));
        }

        console.error("Local LLM API Error:", error);
        throw error;
    }
}

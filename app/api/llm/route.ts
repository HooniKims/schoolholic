import { NextResponse } from "next/server"
import { getAdminAuth } from "@/lib/firebase-admin"
import {
    AVAILABLE_MODELS,
    UPSTAGE_CHAT_COMPLETIONS_ENDPOINT,
    findModelConfigByRequestModel,
    type LocalModelOption as ModelConfig,
} from "@/lib/local-llm"

// Upstage AI 프록시 (상담기록 sangdamgirok의 /api/llm과 같은 형식)
// - upstage(외부 API): UPSTAGE_API_KEY를 Bearer로 붙여 서버에서만 호출합니다.
// - 로컬 LM Studio는 한국 밖(Netlify 함수 기본 리전 us-east-2)에서 연결되지 않으므로
//   이 라우트를 거치지 않고 브라우저가 직접 호출합니다.
// Upstage 실패 시 로컬 전환은 브라우저가 새 요청으로 보냅니다(code로 오류 종류를 알려줌).
// 로그인한 사용자(Firebase ID 토큰)만 사용할 수 있습니다.

export const dynamic = "force-dynamic"

const ALLOWED_REQUEST_MODELS = new Set<string>(
    AVAILABLE_MODELS.filter(model => model.provider === "upstage").map(model => model.requestModel)
)
const ALLOWED_ROLES = new Set(["system", "user", "assistant"])
const MAX_MESSAGES = 10
const MAX_TOTAL_CHARS = 200_000
const MAX_TOKENS_LIMIT = 8192
// Netlify 함수 실행 제한 안에서 끝나도록 짧게 둡니다. 플랫폼이 먼저 끊으면 브라우저가 로컬로 전환합니다.
const UPSTAGE_TIMEOUT_MS = 25_000

type ChatMessage = { role: string; content: string }

// app_auth: 앱 로그인 오류, bad_request: 잘못된 요청, provider_*: 공급자 쪽 오류(Upstage 401/403 포함)
type ErrorCode =
    | "app_auth"
    | "bad_request"
    | "provider_not_configured"
    | "provider_unavailable"
    | "provider_timeout"
    | "provider_error"
    | "provider_empty"

function jsonError(message: string, status: number, code: ErrorCode, extra: Record<string, unknown> = {}) {
    return NextResponse.json({ error: message, code, ...extra }, { status })
}

function isValidMessages(value: unknown): value is ChatMessage[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MESSAGES) return false
    let totalChars = 0
    for (const item of value) {
        if (!item || typeof item !== "object") return false
        const { role, content } = item as Record<string, unknown>
        if (typeof role !== "string" || !ALLOWED_ROLES.has(role)) return false
        if (typeof content !== "string") return false
        totalChars += content.length
    }
    return totalChars <= MAX_TOTAL_CHARS
}

function getUpstreamRequest(modelConfig: ModelConfig): { url: string; headers: Record<string, string> } | { error: string } {
    if (modelConfig.provider !== "upstage") return { error: "이 서버는 Upstage 모델만 중계합니다." }
    const upstageKey = process.env.UPSTAGE_API_KEY?.trim()
    if (!upstageKey) return { error: "서버에 Upstage API 키가 설정되지 않았습니다." }
    return {
        url: UPSTAGE_CHAT_COMPLETIONS_ENDPOINT,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${upstageKey}` },
    }
}

export async function POST(request: Request) {
    const authHeader = request.headers.get("authorization") || ""
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : ""
    if (!idToken) {
        return jsonError("로그인이 필요합니다. 다시 로그인해주세요.", 401, "app_auth")
    }

    try {
        const adminAuth = await getAdminAuth()
        await adminAuth.verifyIdToken(idToken)
    } catch {
        return jsonError("로그인 정보가 만료되었습니다. 다시 로그인해주세요.", 401, "app_auth")
    }

    let body: Record<string, unknown>
    try {
        body = await request.json()
    } catch {
        return jsonError("요청 형식이 올바르지 않습니다.", 400, "bad_request")
    }

    const { model, messages, temperature, max_tokens } = body ?? {}

    // 브라우저는 공통 목록의 requestModel 값을 보냅니다(기존 요청 형식 유지).
    const modelConfig = typeof model === "string" ? findModelConfigByRequestModel(model) : undefined
    if (!modelConfig || !ALLOWED_REQUEST_MODELS.has(modelConfig.requestModel)) {
        return jsonError("허용되지 않은 모델입니다.", 400, "bad_request")
    }
    if (!isValidMessages(messages)) {
        return jsonError("요청 내용이 올바르지 않거나 너무 깁니다.", 400, "bad_request")
    }

    const safeTemperature = typeof temperature === "number" && Number.isFinite(temperature)
        ? Math.min(Math.max(temperature, 0), 2)
        : 0.7
    const safeMaxTokens = typeof max_tokens === "number" && Number.isFinite(max_tokens)
        ? Math.min(Math.max(Math.floor(max_tokens), 1), MAX_TOKENS_LIMIT)
        : 2048

    const upstreamRequest = getUpstreamRequest(modelConfig)
    if ("error" in upstreamRequest) {
        return jsonError(upstreamRequest.error, 503, "provider_not_configured", { provider: modelConfig.provider })
    }

    const isUpstage = modelConfig.provider === "upstage"
    const providerName = isUpstage ? "Upstage API" : "로컬 LLM 서버"
    const controller = isUpstage ? new AbortController() : null
    const timeout = controller ? setTimeout(() => controller.abort(), UPSTAGE_TIMEOUT_MS) : null

    let upstream: Response
    let text: string
    try {
        upstream = await fetch(upstreamRequest.url, {
            method: "POST",
            headers: upstreamRequest.headers,
            body: JSON.stringify({
                model: modelConfig.requestModel,
                messages,
                temperature: safeTemperature,
                max_tokens: safeMaxTokens,
                // Solar Mini 4.5는 reasoning을 켜면 크게 느려지므로 끕니다(생기부와 같은 설정).
                reasoning_effort: "none",
                stream: false,
            }),
            cache: "no-store",
            signal: controller?.signal,
        })
        text = await upstream.text()
    } catch (error) {
        const aborted = error instanceof Error && error.name === "AbortError"
        console.error(`${modelConfig.provider} LLM proxy error:`, aborted ? "timeout" : error)
        return jsonError(
            aborted ? `${providerName} 응답 시간이 초과되었습니다.` : `${providerName}에 연결할 수 없습니다.`,
            aborted ? 504 : 502,
            aborted ? "provider_timeout" : "provider_unavailable",
            { provider: modelConfig.provider },
        )
    } finally {
        if (timeout) clearTimeout(timeout)
    }

    if (isUpstage && !upstream.ok) {
        // Upstage 오류 본문은 입력값을 되비출 수 있으므로 브라우저에는 상태와 일반 메시지만 보냅니다.
        // Upstage의 401/403(키 문제)은 앱 로그인 오류(401 app_auth)와 섞이지 않도록 502 + providerStatus로 보냅니다.
        console.error(`Upstage API error: status ${upstream.status}`)
        return jsonError(`Upstage API 요청에 실패했습니다. (${upstream.status})`, 502, "provider_error", {
            provider: "upstage",
            providerStatus: upstream.status,
        })
    }

    if (isUpstage) {
        let content: unknown
        try {
            content = JSON.parse(text)?.choices?.[0]?.message?.content
        } catch {
            return jsonError("Upstage API 응답 형식이 올바르지 않습니다.", 502, "provider_error", { provider: "upstage" })
        }
        if (typeof content !== "string" || !content.trim()) {
            return jsonError("Upstage API 응답이 비어 있습니다.", 502, "provider_empty", { provider: "upstage" })
        }
    }

    return new NextResponse(text, {
        status: upstream.status,
        headers: { "Content-Type": upstream.headers.get("content-type") || "application/json" },
    })
}

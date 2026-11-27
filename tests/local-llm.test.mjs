import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

function loadTsModule(relativePath) {
    const filename = path.join(import.meta.dirname, "..", relativePath);
    const source = fs.readFileSync(filename, "utf8");
    const output = ts.transpileModule(source, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
        },
    }).outputText;
    const cjsModule = { exports: {} };
    const sandbox = {
        module: cjsModule,
        exports: cjsModule.exports,
        process,
        __dirname: path.dirname(filename),
        __filename: filename,
    };

    vm.runInNewContext(output, sandbox, { filename });
    return cjsModule.exports;
}

test("AI models match sangdamgirok: Upstage Solar Mini default plus local Gemma 4 models", () => {
    const { AVAILABLE_MODELS, DEFAULT_MODEL, FALLBACK_LOCAL_MODEL, getModelOptionLabel } = loadTsModule("lib/local-llm.ts");

    assert.equal(DEFAULT_MODEL, "upstage:solar-mini-4-5-preview");
    assert.equal(FALLBACK_LOCAL_MODEL, "gemma4:e2b");
    assert.deepEqual(
        plain(AVAILABLE_MODELS.map(({ id, provider, requestModel }) => ({ id, provider, requestModel }))),
        [
            { id: "upstage:solar-mini-4-5-preview", provider: "upstage", requestModel: "solar-mini-4-5-preview" },
            { id: "lmstudio:gemma-4-12b-it", provider: "local", requestModel: "unsloth/gemma-4-12b-it" },
            { id: "gemma4:e4b", provider: "local", requestModel: "google/gemma-4-e4b" },
            { id: "gemma4:e2b", provider: "local", requestModel: "google/gemma-4-e2b" },
        ]
    );
    assert.equal(
        getModelOptionLabel(AVAILABLE_MODELS[0]),
        "Upstage Solar Mini 4.5 Preview - 기본 모델 · 외부 API · 알림장 내용이 Upstage 서버로 전송됨"
    );
});

test("AI requests go through the server proxy and keep provider endpoints on the server", () => {
    const {
        AVAILABLE_MODELS,
        LLM_PROXY_ENDPOINT,
        LOCAL_LLM_CHAT_COMPLETIONS_ENDPOINT,
        UPSTAGE_CHAT_COMPLETIONS_ENDPOINT,
        buildChatCompletionBody,
    } = loadTsModule("lib/local-llm.ts");

    assert.equal(LLM_PROXY_ENDPOINT, "/api/llm");
    assert.equal(LOCAL_LLM_CHAT_COMPLETIONS_ENDPOINT, "https://lm.alluser.kr/v1/chat/completions");
    assert.equal(UPSTAGE_CHAT_COMPLETIONS_ENDPOINT, "https://api.upstage.ai/v1/chat/completions");

    const expectedMaxTokens = new Map([
        ["upstage:solar-mini-4-5-preview", 4096],
        ["lmstudio:gemma-4-12b-it", 4096],
        ["gemma4:e4b", 3072],
        ["gemma4:e2b", 2048],
    ]);

    for (const model of AVAILABLE_MODELS) {
        const body = buildChatCompletionBody({
            systemMessage: "시스템 지시문",
            userPrompt: "사용자 프롬프트",
            modelId: model.id,
        });
        assert.equal(body.model, model.requestModel);
        assert.equal(body.max_tokens, expectedMaxTokens.get(model.id));
        assert.equal(body.reasoning_effort, "none");
        assert.equal(body.stream, false);
        assert.deepEqual(plain(body.messages), [
            { role: "system", content: "시스템 지시문" },
            { role: "user", content: "사용자 프롬프트" },
        ]);
    }
});

test("empty model uses Upstage default, unknown model falls back to local E2B, legacy IDs are mapped", () => {
    const { getLocalModelConfig, findModelConfigByRequestModel } = loadTsModule("lib/local-llm.ts");

    assert.equal(getLocalModelConfig().id, "upstage:solar-mini-4-5-preview");
    assert.equal(getLocalModelConfig("missing-model").id, "gemma4:e2b");
    assert.equal(getLocalModelConfig("lmstudio:google-gemma-4-12b").id, "lmstudio:gemma-4-12b-it");
    assert.equal(findModelConfigByRequestModel("google/gemma-4-12b").id, "lmstudio:gemma-4-12b-it");
    assert.equal(findModelConfigByRequestModel("gpt-4o"), undefined);
});

test("only Upstage provider errors trigger the local fallback", () => {
    const { LlmRequestError, shouldFallbackToLocal, describeFallbackReason, getFallbackNotice } = loadTsModule("lib/local-llm.ts");
    const upstage = "upstage:solar-mini-4-5-preview";

    const keyError = new LlmRequestError("x", { code: "provider_error", provider: "upstage", providerStatus: 401 });
    assert.equal(shouldFallbackToLocal(keyError, upstage), true);
    assert.equal(describeFallbackReason(keyError), "인증 오류(401)");
    assert.equal(shouldFallbackToLocal(new LlmRequestError("x", { code: "app_auth", provider: "upstage" }), upstage), false);
    assert.equal(shouldFallbackToLocal(new LlmRequestError("x", { code: "provider_unavailable", provider: "local" }), "gemma4:e4b"), false);
    assert.equal(
        getFallbackNotice("gemma4:e2b", "연결 실패"),
        "Upstage 요청 실패(연결 실패) → Gemma 4 E2B(로컬)로 대신 작성했습니다."
    );
});

test("local max token floors are enforced for larger models", () => {
    const { buildChatCompletionBody } = loadTsModule("lib/local-llm.ts");
    const maxTokensFor = (modelId) => buildChatCompletionBody({ systemMessage: "s", userPrompt: "p", modelId, maxTokens: 1024 }).max_tokens;

    assert.equal(maxTokensFor("gemma4:e2b"), 1024);
    assert.equal(maxTokensFor("gemma4:e4b"), 3072);
    assert.equal(maxTokensFor("lmstudio:gemma-4-12b-it"), 4096);
});

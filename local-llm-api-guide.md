# AI(LLM) API 연동 가이드

알림장 AI 다듬기 기능의 AI 사용 설정은 상담기록(sangdamgirok) 프로젝트와 같다.

- 기본 모델은 **Upstage Solar Mini 4.5 Preview**(외부 API)이다.
- Upstage 공급자 오류(키 미설정, 연결 실패, 시간 초과, 401/403/429 등, 빈 응답)일 때만 로컬 **Gemma 4 E2B**로 한 번 자동 전환하고, 화면에 전환 사유를 안내한다.
- 앱 로그인 오류(`app_auth`)나 잘못된 요청(`bad_request`)은 전환하지 않는다.
- 로컬 모델을 직접 고르면 로컬만 호출한다(로컬 실패 시 Upstage로 넘기지 않음).

## 호출 경로

```
브라우저(lib/notice-ai.ts)
  ├─ Upstage 모델 → POST /api/llm (Authorization: Bearer <Firebase ID 토큰>)
  │                  └─ https://api.upstage.ai/v1/chat/completions (Authorization: Bearer UPSTAGE_API_KEY)
  └─ 로컬 모델   → https://lm.alluser.kr/v1/chat/completions 직접 호출 (X-API-Key: NEXT_PUBLIC_LOCAL_LLM_API_KEY)
```

- schoolholic은 Netlify에 배포된다. Netlify 함수는 미국 리전(us-east-2)에서 실행되고 무료 플랜에서는 리전을 바꿀 수 없다.
  LM Studio 서버는 한국 밖에서 연결되지 않으므로 로컬 모델은 sangdamgirok과 달리 브라우저가 직접 호출한다.
- Upstage 키는 서버 환경변수에만 둔다.
- 프록시가 Netlify 함수 시간 제한으로 끊겨도(JSON 없는 5xx) 브라우저가 로컬 E2B로 전환한다.

## 환경변수

| 변수 | 위치 | 용도 |
|---|---|---|
| `UPSTAGE_API_KEY` | 서버 전용 | Upstage Solar Mini 호출 |
| `NEXT_PUBLIC_LOCAL_LLM_API_KEY` | 브라우저 | 로컬 LM Studio 호출(`X-API-Key`) |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | 서버 전용(선택) | ID 토큰 검증. 없으면 `NEXT_PUBLIC_FIREBASE_PROJECT_ID`로 검증 |

## 사용 모델

| 표시 ID | 표시 이름 | 공급자 | 실제 요청 model | max_tokens |
|---|---|---|---|---|
| `upstage:solar-mini-4-5-preview` | Upstage Solar Mini 4.5 Preview | upstage (기본) | `solar-mini-4-5-preview` | 4096 |
| `lmstudio:gemma-4-12b-it` | Gemma 4 12B IT | local | `unsloth/gemma-4-12b-it` | 최소 4096 |
| `gemma4:e4b` | Gemma 4 E4B | local | `google/gemma-4-e4b` | 최소 3072 |
| `gemma4:e2b` | Gemma 4 E2B | local (Upstage 실패 시 대체) | `google/gemma-4-e2b` | 2048 |

모든 요청은 `reasoning_effort: "none"`, `stream: false`로 보낸다.

## 프로젝트 구현 위치

- 공통 모델/엔드포인트/요청 body/전환 규칙: `lib/local-llm.ts`
- Upstage 서버 프록시: `app/api/llm/route.ts`, Firebase Admin: `lib/firebase-admin.ts`
- 알림장 AI 다듬기 호출과 자동 전환: `lib/notice-ai.ts`
- 교사용 모델 선택 UI: `app/notice/teacher/page.tsx`
- 테스트: `tests/local-llm.test.mjs`, `tests/notice-ai.test.mjs`

## 검증 명령

```bash
npm test
npm run lint
npx tsc --noEmit
npm run build
```

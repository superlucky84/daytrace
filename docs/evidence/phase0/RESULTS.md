# Phase 0 기술 실증 결과 (`daytrace`)

- 실행일: 2026-12-18
- 기준 커밋: `95313c8`
- 실행 환경: Linux (Antigravity 원격 클라우드 VM), Node `v22.23.5`, Git `2.56.1`, `gh 2.103.3`
- 범위 주의: 합성 픽스처·임시 Git 저장소·로컬 mock Contents API 서버 기준 실증이며, 실제 원격 `daytrace-store` 생성/쓰기나 제품 CLI 완성을 뜻하지 않는다.

## 1. Spike 1 — `node:sqlite` + FTS5 `trigram` 한글 검색 (`DC-08`, `RQ-10`)

- 스크립트: `node spikes/phase0/01-sqlite-fts5-korean.mjs`
- 규모: Workstream 400건 + Event 10,000건 (초기 적재 `82.59 ms`)
- 결과 (`PASS`):
  - `"결제 재시도"` -> `ws-pay-retry` (`1.13 ms`)
  - `"재시도 백오프"` -> `ws-pay-retry` (`0.15 ms`)
  - `"로그인 리프레시 토큰"` -> `ws-auth-refresh` (`0.51 ms`)
  - `"영수증 PDF"` -> `ws-old-pay` (`0.13 ms`)
  - `"retry-backoff"` -> `ws-pay-retry` (`0.22 ms`)
- **핵심 발견 (설계 반영)**:
  1. FTS5 `trigram`은 3글자 이상 토큰만 매칭하므로, 2글자 한국어 핵심어(`결제`, `알림`, `토큰` 등)는 `LIKE`/태그 보조 매칭을 합쳐 점수화해야 누락이 없다. 하이브리드 방식에서도 검색 지연은 `~1.1 ms`로 목표(`<50 ms`) 대비 여유가 크다.
  2. Node 22의 `node:sqlite`는 엄격한 SQL 문자열 리터럴(`DQS=0`, 작은따옴표 필수)을 요구하며, 최초 import 시 `stderr`에 `ExperimentalWarning: SQLite` 경고를 출력한다. Phase 1 CLI 구현 시 `--json` 기계 출력은 `stdout` 순수성을 유지하고 경고 처리를 명시적으로 고려한다.

## 2. Spike 2 — 에이전트 3대장 증분 파서 및 Tier 2 Distiller (`DC-02`, `DC-04`, `RQ-05`)

- 스크립트: `node spikes/phase0/02-agent-parsers-distiller.mjs`
- 결과 (`PASS`):
  - **Claude Code**: 원본 `588,795 B` -> Tier 2 `.json.gz` `367 B` (**99.94%** 절감), 증분 추가 `1`줄 정확 판독
  - **Codex CLI**: 원본 `480,595 B` -> Tier 2 `.json.gz` `330 B` (**99.93%** 절감), 증분 추가 `1`줄 정확 판독
  - **Antigravity**: 원본 `1,068,640 B` -> Tier 2 `.json.gz` `322 B` (**99.97%** 절감), 증분 추가 `1`줄 정확 판독
  - 테스트용 가짜 토큰(`ghp_...`, `sk-...`) 마스킹 누출 0건 확인.
- **핵심 발견 (설계 반영)**:
  - 3대장의 실제 로컬 로그 경로를 정확히 확인했다:
    - Claude Code: `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`
    - Codex CLI: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread-id>.jsonl` (기본 `~/.codex`)
    - Antigravity: `$ANTIGRAVITY_APP_DATA_DIR`, `~/.gemini/antigravity-cli/brain/<cid>/.system_generated/logs/transcript.jsonl` (로컬 CLI), `~/.gemini/jetski/brain/<cid>/.system_generated/logs/transcript.jsonl` (원격/IDE)

## 3. Spike 3 — 비침습 Git 스캐너 및 삭제 브랜치 사후 행방 복원 (`RQ-03`, `RQ-14`)

- 스크립트: `node spikes/phase0/03-deleted-branch-recovery.mjs`
- 결과 (`PASS`):
  - **일반 `--no-ff` 머지 후 삭제** (`feat/regular-auth`): `merged_deleted` (`strategy: ancestor`), 머지 커밋 SHA 및 `docs/DESIGN.md` 복원.
  - **Squash 머지 후 삭제** (`feat/retry-backoff`): `merged_deleted` (`strategy: squash_heuristic`, `jaccard: 1`, `#412` 매칭), `.docatlas/private/retry/IMPLEMENT.md` 복원.
  - **미머지 삭제** (`exp/abandoned-cache`): `deleted_unmerged`, 마지막 `headSha` 및 변경 파일 `src/cache.js` 보존.
  - **비침습 검증**: 대상 저장소 `.git/hooks` 목록과 `git status --porcelain` 변경 0건 확인.

## 4. Spike 4 — `gh api` 단건 접근, SHA 낙관적 잠금(409 재시도) 및 403 Outbox (`DC-03`, `DC-05`, `DC-11`, `DC-12`)

- 스크립트: `node spikes/phase0/04-gh-api-optimistic-lock.mjs`
- 결과 (`PASS`):
  - **실시간 읽기 전용 `gh api` 검증**: 로그인 계정 `superlucky84` 및 `repos/superlucky84/daytrace/contents/README.md` 40자리 Git blob SHA 조회 확인.
  - **동시 쓰기 409 충돌 복구**: 머신 A·B 동시 갱신 시 `HTTP 409` 감지 후 최신본 재조회 → 멱등 병합 → `1`회 재시도로 양쪽 Workstream(`ws-from-A`, `ws-from-B`) 무손실 반영 확인.
  - **403 권한 차단 및 Outbox 복구**: 권한 우회 없이 명확한 경고 출력 + 로컬 Outbox 보류 → 권한 복구 후 멱등 flush로 `ws-cloud-pending` 무손실 반영 확인.

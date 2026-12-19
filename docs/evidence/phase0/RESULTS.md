# Phase 0 기술 실증 결과 (`daytrace`)

- 실행일: 2026-12-18 (리뷰 후 보강 재실증 반영)
- 기준 커밋: `45d3e99`
- 실행 환경: Linux (Antigravity 원격 클라우드 VM), Node `v22.23.5`, Git `2.56.1`, `gh 2.103.3`
- 범위 주의: 합성 픽스처·임시 Git 저장소·로컬 mock Contents API 서버 기준 실증이며, 실제 원격 `daytrace-store` 생성/쓰기나 제품 CLI 완성을 뜻하지 않는다.

## 1. Spike 1 — `node:sqlite` + FTS5 `trigram` + 한글 조사 스트리핑 (`DC-08`, `RQ-10`)

- 스크립트: `node spikes/phase0/01-sqlite-fts5-korean.mjs`
- 규모: Workstream 400건 + Event 10,000건 (초기 적재 `62.14 ms`)
- 결과 (`PASS`):
  - `"저번에 결제가 실패하던 백오프"` -> `ws-pay-retry` (`3.54 ms`)
  - `"재시도는 어디 브랜치"` -> `ws-pay-retry` (`0.98 ms`)
  - `"토큰에서 레이스 버그"` -> `ws-auth-refresh` (`1.35 ms`)
  - `"결제 재시도"` -> `ws-pay-retry` (`1.37 ms`)
  - `"영수증 PDF"` -> `ws-old-pay` (`0.18 ms`)
  - `"retry-backoff"` -> `ws-pay-retry` (`0.35 ms`)
- **핵심 발견 (설계 반영)**:
  1. FTS5 `trigram`은 3글자 이상 부분 문자열만 매칭하므로, 질의에 조사가 붙은 경우(`결제가`, `재시도는`, `토큰에서`) 경량 한국어 조사·어미 스트리핑으로 원형을 병행 검색하고, 2글자 토큰은 `LIKE ... ESCAPE '\\'` `OR` 결합 + `ORDER BY last_activity_ms DESC` + 전체 컬럼 매칭으로 보완한다.
  2. Node 22 `node:sqlite`는 `DQS=0`(작은따옴표 리터럴 필수)을 강제하며 import 시 `stderr`에 `ExperimentalWarning`을 출력할 수 있으므로 `--json` 출력은 `stdout` 순수성을 유지한다.

## 2. Spike 2 — 에이전트 3대장 증분 파서 및 Tier 2 Distiller (`DC-02`, `DC-04`, `RQ-05`)

- 스크립트: `node spikes/phase0/02-agent-parsers-distiller.mjs`
- 결과 (`PASS`):
  - **Claude Code**: 원본 `588,795 B` -> Tier 2 `.json.gz` `367 B` (**99.94%** 절감), 증분 추가 `1`줄 판독
  - **Codex CLI**: 원본 `480,595 B` -> Tier 2 `.json.gz` `330 B` (**99.93%** 절감), 증분 추가 `1`줄 판독
  - **Antigravity**: 원본 `1,068,640 B` -> Tier 2 `.json.gz` `322 B` (**99.97%** 절감), 증분 추가 `1`줄 판독
  - 가짜 토큰(`ghp_...`, `sk-...`) 마스킹 누출 0건.
- **후속 구현 반영 사항 (Phase 1·3)**:
  - 대용량(1GB+) 로그 OOM 방지를 위해 제품 코드는 `fs.createReadStream` + 원시 바이트 `0x0a` 오프셋 + `inode`/`size < offset` 리셋 + `meta_json` 세션 메타 영속화로 구현한다.
  - 마스킹 범위는 `github_pat_`, `.env` 대입, JWT, AWS 키 및 `tool_call` 인자까지 재귀 적용한다.

## 3. Spike 3 — 비침습 Git 스캐너, git-ignored 개인 문서 및 삭제 브랜치 복원 (`RQ-03`, `RQ-14`)

- 스크립트: `node spikes/phase0/03-deleted-branch-recovery.mjs`
- 결과 (`PASS`):
  - **일반 `--no-ff` 머지 후 삭제** (`feat/regular-auth`): `merged_deleted` (`strategy: ancestor`), `docs/DESIGN.md` 복원.
  - **Squash 머지 + 실제 git-ignored `.docatlas/private/retry/IMPLEMENT.md`** (`feat/retry-backoff`): `git ls-files` 미추적 상태에서 파일시스템 `mtime` 스캔으로 개인 문서 연결 및 `merged_deleted` (`jaccard: 1`, `#412`) 복원.
  - **미머지 삭제** (`exp/abandoned-cache`): `deleted_unmerged`, 마지막 `headSha` 및 변경 파일 보존.
  - **0-커밋 빈 브랜치 삭제** (`chore/empty-branch`): `deleted_unmerged` (`strategy: zero_commits`) — `is-ancestor` 오판 차단 확인.
  - **단명 브랜치 `git reflog` 탐지** (`fix/short-lived`): 스캔 사이 삭제된 브랜치를 `reflog`에서 감지 확인.
  - **비침습 검증**: 대상 저장소 `.git/hooks` 및 `git status --porcelain` 변경 0건.

## 4. Spike 4 — `gh api` 읽기, 동일 Workstream 필드별 병합, 409/422 재시도 및 401/403 Outbox (`DC-03`, `DC-05`, `DC-11`, `DC-12`)

- 스크립트: `node spikes/phase0/04-gh-api-optimistic-lock.mjs`
- 결과 (`PASS`):
  - **실시간 읽기 전용 `gh api` 검증**: 로그인 계정 `superlucky84` 및 `repos/superlucky84/daytrace/contents/README.md` 40자리 Git blob SHA 조회.
  - **동일 `workstream_id` 동시 갱신 409 충돌 복구**: 머신 A·B가 같은 `ws-shared`에 서로 다른 저장소·세션·문서를 추가할 때 `HTTP 409` → `1`회 재시도 → 필드별 합집합 병합으로 3개 세션(`claude`, `antigravity`, `codex`)·2개 저장소·2개 문서 전부 무손실 보존 확인.
  - **최초 생성 경합 `HTTP 422`** 감지 및 **`HTTP 401`/`403`** 경고·Outbox 보류 후 권한 복구 시 멱등 flush 확인.
  - *(Phase 4 제품 구현에서 `gh api --input -` 표준입력 및 1MB 초과 시 Git Blobs API 폴백을 실제 전송기에 포함한다.)*

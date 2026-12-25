# daytrace — 구현 계획

- 상태: v0.1.6 구현 완료 후 2026-12-22 운영 중단·npm unpublish. 2026-12-23 **Phase 10(v0.2.0: 단일 저장소 E2E 전체 암호화 + 체감 핵심 개선)** 계획 및 결정 체크리스트(`DC-15`~`DC-19`) 확정 완료 (`feat/e2e-encryption-recall` 브랜치). **Phase 10.1~10.5 자동 검증 완료, 실환경 검증 및 게시 대기**
- 갱신일: 2026-12-25
- 기준 문서: [요구사항 문서](REQUIREMENTS.md), [설계 문서](DESIGN.md), [수동 검증 체크리스트](MANUAL_TEST_CHECKLIST.md)

## 실행 원칙

- 각 Phase는 진입 조건, 구현 체크리스트, 기준 검증, 종료 기준을 충족해야 완료로 표시한다.
- 계약이나 데이터 형식이 바뀌면 코드보다 먼저 네 기준 문서를 갱신한다.
- 계획 단계에서는 `Files:` 블록을 쓰지 않으며, 각 Phase 구현 완료 시 `git status`·`git diff` 결과로 실제 변경 파일을 기록한다.
- 모든 테스트 픽스처는 합성·재배포 가능한 데이터만 사용하고 실제 회사 코드나 시크릿을 포함하지 않는다.

## Phase 0 — 기술 실증 (Spike): done

Refs: RQ-03, RQ-05, RQ-09, RQ-10, RQ-14, DC-02, DC-03, DC-04, DC-05, DC-08, DC-11, DC-12

- **진입 조건**: `REQUIREMENTS.md`·`DESIGN.md`와 결정 체크리스트 `DC-01`~`DC-14`가 확정된 상태.
- **구현 체크리스트**:
  - [x] Node 22 내장 `node:sqlite` + FTS5 `tokenize='trigram'` + 한글 조사 스트리핑/2글자 하이브리드 검색 동작과 지연을 실증한다(`DC-08`).
  - [x] Claude Code, Codex CLI, Antigravity 세 도구의 로컬 로그 구조 샘플(합성 픽스처)을 기준으로 공통 파싱 계약과 노이즈 제거 비율을 검증한다(`DC-02`).
  - [x] 임시 Git 저장소에서 일반 머지·squash 머지·미머지 삭제·0-커밋 빈 브랜치·git-ignored `.docatlas/private/*` 파일시스템 스캔 및 `git reflog` 탐지를 실증한다(`RQ-03`, `RQ-14`).
  - [x] `gh api` 실시간 읽기, 동일 `workstream_id` 필드별 합집합 병합 + SHA 409/422 재시도, 401/403 Outbox 보류·복구를 실증한다(`DC-11`, `DC-12`).
  - [x] Phase 0 리뷰 지적 사항(`H-01`~`H-04`, `M-01`~`M-04`)을 `REQUIREMENTS.md`·`DESIGN.md`·`IMPLEMENT.md`·[Phase 0 실증 결과](evidence/phase0/RESULTS.md)에 반영했다.
- **기준 검증**: 보강된 4종 스파이크 전부 PASS (Node `v22.23.5`, Git `2.56.1`, `gh 2.103.3` — 400 Workstream/10,000 Event 조사 포함 한글 검색 `0.18~3.54ms`, 3대장 Tier 2 `.json.gz` `99.93~99.97%` 절감, git-ignored 개인 문서 + `reflog` + 0-커밋 예외 + 비침습 확인, 동일 `workstream_id` 409 재시도 무손실 병합 + 422/401/403 Outbox 확인).
- **종료 기준**: 핵심 기술 리스크 4건이 실증되고 리뷰 지적 계약이 문서에 반영되어 Phase 1 착수 시 미확인 전제가 남지 않는다.

Files:
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `docs/evidence/phase0/RESULTS.md` (added)
- `spikes/phase0/01-sqlite-fts5-korean.mjs` (added)
- `spikes/phase0/02-agent-parsers-distiller.mjs` (added)
- `spikes/phase0/03-deleted-branch-recovery.mjs` (added)
- `spikes/phase0/04-gh-api-optimistic-lock.mjs` (added)

## Phase 1 — 코어 스키마, 로컬 SQLite FTS5 저장소 및 Append-only 이벤트 엔진: done

Refs: RQ-01, RQ-10, RQ-14, RQ-15, RQ-16, DC-01, DC-04, DC-06, DC-07, DC-08, DC-12, M-01

- **진입 조건**: Phase 0 종료 및 리뷰 계약 반영 완료 (`DC-08` `src/*.ts -> tsc -> dist/*.js`, `engines.node >= 22.5.0`).
- **구현 체크리스트**:
  - [x] `.gitignore`, `package.json`(`engines.node >= 22.5.0`, `"files"` 화이트리스트로 `spikes/`·`docs/evidence/` 제외, `build`/`typecheck`/`test`/`check` 스크립트), `tsconfig.json`, `bin/daytrace.js`, `src/cli.ts`(`--version`, `--help`, 순수 `--json` stdout)를 구성한다.
  - [x] `DAYTRACE_HOME`·`machine_id` 정책(`src/core/paths.ts`), `RepoIdentity`/`MachinePath`/`Event`/`Workstream` 타입(`src/core/types.ts`), 이벤트 종류별 결정론적 `event_id` 해시(`src/core/event-id.ts`, `branch_seen` 중복 폭증 방지 포함)를 구현한다.
  - [x] 동일 `workstream_id` 필드별 합집합 병합(`src/core/merge.ts`), Append-only JSONL 멱등 병합(`src/core/jsonl.ts`), 재귀 시크릿 마스킹(`src/core/redaction.ts` — `ghp_`/`github_pat_`/`sk-`/`Bearer`/JWT/AWS/`.env`/tool 인자)을 구현한다.
  - [x] 로컬 SQLite(`node:sqlite`) 초기화(`src/store/db.ts` — `events`/`workstreams`/`workstreams_fts` `trigram`/`machine_paths`/`repo_policies`/`scan_cursors` `meta_json`/`outbox`) 및 멱등 upsert를 구현한다.
  - [x] 한국어 조사·어미 스트리핑 + FTS5 `trigram` + 2글자 `LIKE ... ESCAPE '\\'` `OR` 전체 컬럼 보조 매칭 + 시간 감쇠가 결합된 1단계 검색 엔진(`src/store/search.ts`)을 구현한다.
- **기준 검증**: `npm run check` (`tsc --noEmit` + `tsc` 빌드 + `node --test` 7스위트 13테스트 통과, 리뷰 보완 `66fa86b` 반영 후 전체 통과) 및 `npm pack --dry-run`.
- **종료 기준**: 네이티브 빌드 없이 `tsc` 빌드 및 CLI가 실행되고, 합성 이벤트 JSONL 반복 병합 및 한국어 조사 포함 FTS5 검색이 통과한다.

Files:
- `.gitignore` (added)
- `bin/daytrace.js` (added)
- `docs/IMPLEMENT.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `package-lock.json` (added)
- `package.json` (added)
- `src/cli.ts` (added)
- `src/core/event-id.ts` (added)
- `src/core/jsonl.ts` (added)
- `src/core/merge.ts` (added)
- `src/core/paths.ts` (added)
- `src/core/redaction.ts` (added)
- `src/core/types.ts` (added)
- `src/index.ts` (added)
- `src/store/db.ts` (added)
- `src/store/search.ts` (added)
- `test/cli.test.ts` (added)
- `test/core.test.ts` (added)
- `test/store.test.ts` (added)
- `tsconfig.json` (added)
- `tsconfig.test.json` (added)

## Phase 2 — 비침습 Git·`docatlas` 스캐너 및 삭제 브랜치 추적기: done

Refs: RQ-02, RQ-03, RQ-07, RQ-13, RQ-14, DC-06, DC-10, M-03, M-13

- **진입 조건**: Phase 1 종료 (`DC-10` 회사 프로필 기본값 `summary-only` 확정 완료).
- **구현 체크리스트**:
  - [x] 워크스페이스 루트 탐색(심볼릭 링크 순환 차단, 중첩 `local-only` 구체성 우선) 및 보안 프로필(`personal`=`full`, `work`=`summary-only`, 선택 `local-only`) 해석기(`src/collectors/workspace.ts`)를 구현한다.
  - [x] `git remote` URL 정규화(자격 증명·트레일링 슬래시 제거), 기본 브랜치 동적 감지(`origin/HEAD` → `main` → `master`), 머신별 로컬 절대경로(`machine_paths`) 및 저장소 정책(`repo_policies`) 자동 등록을 구현한다.
  - [x] 비침습 Git 스캐너(`core.quotePath=false`, `--branches`, 활성 브랜치 스냅샷, `git reflog` 단명 브랜치 FF/0-커밋 판정)와 삭제 브랜치 사후 행방 판정기(0-커밋 예외, `ancestor` 최초 머지 커밋, `gh pr` 우선 매칭, `git patch-id`/Jaccard 최고 점수 Squash/Rebase 매칭, `deleted_unmerged`)를 구현하고 `daytrace scan` CLI 명령을 연결한다.
  - [x] 공유 문서(`docs/*`, 브랜치 전용 신규 문서 포함) 및 git-ignored 개인 문서(`.docatlas/private/*`) 파일시스템 직접 스캔(`src/collectors/docatlas.ts`, `<feature>` 매칭 우선) 및 Workstream 연결을 구현한다.
  - [x] 대상 Git 저장소 파일·`.git/hooks`·`.git/config`·`git status`를 일절 변경하지 않음을 검증하는 비침습 테스트 및 리뷰 회귀 테스트(`test/git-collector.test.ts`)를 추가한다.
- **기준 검증**: `npm run check` (Phase 1~2 리뷰 수정 `66fa86b` 포함 9스위트 17/17 테스트 통과) 및 `npm pack --dry-run`.
- **종료 기준**: 피처 브랜치를 머지 후 삭제한 합성 저장소에서 브랜치 행방(일반/다중머지/squash/rebase/gh-pr/미머지/0-커밋/reflog-FF)과 한글·git-ignored 개인 문서 경로까지 정확히 복원하며 대상 저장소를 수정하지 않는다.

Files:
- `docs/IMPLEMENT.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `src/cli.ts` (modified)
- `src/collectors/docatlas.ts` (added)
- `src/collectors/git.ts` (added)
- `src/collectors/workspace.ts` (added)
- `src/index.ts` (modified)
- `test/git-collector.test.ts` (added)

## Phase 3 — 에이전트 3대장 네이티브 로그 파서 및 정제 대화(Tier 2) 추출기: done

Refs: RQ-02, RQ-05, RQ-06, RQ-08, RQ-10, DC-02, DC-04, M-04, M-05

- **진입 조건**: Phase 2 종료 및 Phase 1~2 리뷰 수정(`66fa86b`) 완료.
- **구현 체크리스트**:
  - [x] `fs.createReadStream` + 원시 바이트 개행(`0x0a`) 오프셋 + `inode`/`size < offset` 리셋 + 초대형 단일 라인 스킵 + `meta_json` 세션 메타 영속화를 지원하는 스트리밍 증분 커서 리더(`src/collectors/agents/stream.ts`)를 구현한다.
  - [x] Claude Code(`claude.ts`), Codex CLI(`codex.ts`), Antigravity(`antigravity.ts`, 로컬 CLI·원격 `jetski` 다중 세그먼트 경로 포함) 네이티브 로그 어댑터 3종과 통합 수집기(`src/collectors/agents/index.ts`)를 구현해 `cwd`·파일 경로 기준으로 `repo_id`·Workstream에 매핑하고 `daytrace scan`에 연결한다.
  - [x] 파일 전체 덤프·대용량 stdout·배열/base64 이미지 블록을 스트리밍 제거하고 재귀 시크릿 마스킹을 적용해 원자적으로 `.json.gz`를 저장하는 Tier 2 Distiller(`src/collectors/agents/distiller.ts`)를 구현한다.
  - [x] `wmux` 로컬 DB가 존재할 때만 읽기 전용(`readOnly: true`)으로 관제탑 이름·별칭을 보강하는 선택 어댑터(`src/collectors/wmux.ts`)를 구현한다(`wmux` 미설치 시 무오류 통과).
- **기준 검증**: `npm run check` (11스위트 **19/19 테스트 전부 통과** — 스트리밍 UTF-8/부분쓰기/truncate/초대형라인, 3대장 네이티브 로그 압축·재귀 마스킹·증분 병합, `wmux` 유무 테스트 포함) 및 `npm pack --dry-run` (43파일, 35.8 kB).
- **종료 기준**: `wmux`에 초대하지 않은 3대장 세션이 자동 수집되고, 대용량 합성 원본 로그가 수 KB의 Tier 2 `.json.gz`로 정제되며 재스캔 시 증분 구간만 읽는다.

Files:
- `docs/DESIGN.md` (modified)
- `docs/IMPLEMENT.md` (modified)
- `docs/MANUAL_TEST_CHECKLIST.md` (modified)
- `docs/REQUIREMENTS.md` (modified)
- `src/cli.ts` (modified)
- `src/collectors/agents/antigravity.ts` (added)
- `src/collectors/agents/claude.ts` (added)
- `src/collectors/agents/codex.ts` (added)
- `src/collectors/agents/distiller.ts` (added)
- `src/collectors/agents/index.ts` (added)
- `src/collectors/agents/stream.ts` (added)
- `src/collectors/wmux.ts` (added)
- `src/index.ts` (modified)
- `test/agents-collector.test.ts` (added)

## Phase 4 — `gh` Private Repo 원격 동기화, 클라우드 Outbox 및 Cold Archive Lazy Fetch: done

Refs: RQ-07, RQ-08, RQ-09, RQ-10, RQ-13, RQ-15, DC-03, DC-04, DC-05, DC-11, DC-12, DC-14, M-02, M-07, M-08, M-09, M-10

- **진입 조건**: Phase 3 종료 (`DC-11`·`DC-12`·`DC-14` 확정 완료).
- **구현 체크리스트**:
  - [x] `gh` 로그인 계정 자동 확인, `<user>/daytrace-store` 자동 발견, `daytrace init`(사용자 명시적 동의 후 `gh repo create --private`) 및 `daytrace doctor` 진단을 구현한다.
  - [x] 로컬·클라우드 공통 `gh api`(`--input -` 표준입력, 1MB 초과 시 Git Blobs API 폴백) 기반 `events/<machine>/<YYYY-MM>.jsonl` 및 `workstreams.json` SHA 낙관적 잠금(409/422 멱등 병합 재시도) 동기화를 구현한다.
  - [x] 보안 프로필(`full` / `summary-only` / `local-only`)에 따라 원격 전송 대상을 필터링하고, 클라우드 환경에서는 Tier 2 `.json.gz`를 기본 업로드하도록 구현한다.
  - [x] `daytrace show <id> --transcript` 실행 시 해당 세션의 Tier 2 `.json.gz` 단건만 원격에서 내려받는 Lazy Fetch 및 로컬 캐시를 구현한다.
  - [x] `gh` 권한 차단(401/403/404)·네트워크 단절 시 명확한 경고 출력, 로컬 Outbox 보류, 권한 복구 후 `daytrace sync` 멱등 재전송을 구현한다.
- **기준 검증**: Phase 1~3 전체 테스트 + mock `gh` 전송기 기반 push/pull·Blobs 1MB 폴백·동시 갱신 409/422 재시도·권한 차단(401/403/404/네트워크)/Outbox 복구·Lazy Fetch·프로필 유출 차단 테스트 통과.
- **종료 기준**: 환경변수 추가 없이 `gh api` 단일 원본으로 동기화되고, 권한 차단 시 우회 없이 경고·Outbox 보류 후 정상 복구된다.

Files:
- `docs/IMPLEMENT.md` (modified)
- `README.md` (modified)
- `src/cli.ts` (modified)
- `src/collectors/agents/antigravity.ts` (modified)
- `src/collectors/agents/claude.ts` (modified)
- `src/collectors/agents/codex.ts` (modified)
- `src/collectors/agents/index.ts` (modified)
- `src/index.ts` (modified)
- `src/sync/engine.ts` (added)
- `src/sync/gh-api.ts` (added)
- `src/sync/outbox.ts` (added)
- `test/cli.test.ts` (modified)
- `test/sync.test.ts` (added)

## Phase 4.1 — 고정 저장소와 클라우드 초기 설정

- [x] 명시한 저장소와 인증 계정을 분리하고 기존 자동 발견 방식을 유지한다.
- [x] `daytrace skill install`로 세 에이전트의 글로벌 스킬과 공통 설정을 배치한다. `--publish`를 지정한 경우에만 설정과 템플릿을 원격에 쓴다.
- [x] `scripts/bootstrap.sh`로 CLI를 설치하고 `daytrace bootstrap`으로 설정과 최근 맥락을 복원한다. `--offline`으로 GitHub 연결 전에도 설정할 수 있다.
- **검증**: 모의 gh로 계정 분리, 인증 실패, 대상 변경 방지, 재설치, 원격 템플릿 검증, 명시적 게시를 확인한다.
- **실환경 확인**: 새 VM에는 신뢰하는 소스와 지속적인 설치 스크립트, GitHub 인증이 필요하다. 실제 로그 접근 가능 여부와 에이전트의 스킬 로딩을 각 환경에서 확인해야 한다.

Files:
- `README.md`, `docs/IMPLEMENT.md`, `src/cli.ts`, `src/core/paths.ts`, `src/core/types.ts`, `src/sync/engine.ts`, `src/sync/gh-api.ts`, `test/cli.test.ts` (modified)
- `scripts/bootstrap.sh`, `src/skills/install.ts`, `test/bootstrap.test.ts` (added)

## Phase 5 — AI 다면 파이프라인, 사용자 명령 및 글로벌 스킬·스케줄러: done

Refs: RQ-04, RQ-10, RQ-11, RQ-12, DC-07, DC-09, M-06, M-11, M-14

- **진입 조건**: Phase 4 종료 (`DC-09` AI 실행 백엔드 확정 완료).
- **구현 체크리스트**:
  - [x] AI 백엔드 추상화(로컬 3대장 CLI headless 호출 + `--fast` 비-AI 폴백 + 클라우드 에이전트 스킬 체크포인트 주입)를 구현한다.
  - [x] 증분 세션 압축기, Workstream 클러스터러, 2단계 Recall(`FTS5 Top-K -> AI 재추론`, 현재 머신 로컬 경로 해석 포함)을 구현한다.
  - [x] 사용자 명령(`recent`, `recall`, `show`, `capture`, `checkpoint`, `brief`, `report`)의 사람용 출력 및 `--json` 기계용 출력을 구현한다.
  - [x] Claude Code · Codex CLI · Antigravity용 `daytrace` 글로벌 스킬 템플릿과 `daytrace skill install` 명령을 구현한다.
  - [x] macOS `launchd` 주기 One-shot 실행 등록/해제(`daytrace schedule install|uninstall`)를 구현한다.
- **기준 검증**: Phase 1~4 전체 테스트 + 가짜 AI provider 기반 증분 요약·클러스터링·2단계 Recall(`O(1)` 입력 상한 검증)·브리핑/리포트·글로벌 스킬 설치 테스트 통과.
- **종료 기준**: 모호한 자연어 질의로 저장소·브랜치(삭제 포함)·문서 경로·요약을 복원할 수 있으며, AI 장애 시에도 `--fast` FTS5 검색으로 정상 응답한다.

- **검증 결과**: Node 24.19.0, `npm run check` 41/41 통과. 합성 저장소와 모의 AI CLI·gh·launchctl 사용. `npm pack --dry-run` 59개 파일. 현재 Linux VM에 오프라인 설치 후 세 스킬과 recent 및 recall의 JSON 출력을 확인했다.
- **동작 범위**: AI는 명시적으로 설정한 로컬 CLI를 사용한다. 최근 7일 활성 작업, 상위 12개 검색 후보, 입력 16,000자 상한, 5분 유휴 또는 명시적 capture 시 최대 8건 요약, macOS 10분 주기다. 클라우드는 에이전트가 스킬에 따라 checkpoint와 capture를 호출한다.

Files:
- `docs/IMPLEMENT.md` (modified)
- `README.md` (modified)
- `src/ai/commands.ts` (added)
- `src/ai/pipeline.ts` (added)
- `src/ai/provider.ts` (added)
- `src/cli.ts` (modified)
- `src/collectors/agents/claude.ts` (modified)
- `src/collectors/agents/codex.ts` (modified)
- `src/collectors/agents/distiller.ts` (modified)
- `src/collectors/agents/index.ts` (modified)
- `src/collectors/git.ts` (modified)
- `src/core/merge.ts` (modified)
- `src/core/types.ts` (modified)
- `src/skills/install.ts` (modified)
- `src/skills/schedule.ts` (added)
- `src/store/db.ts` (modified)
- `src/sync/engine.ts` (modified)
- `test/bootstrap.test.ts` (modified)
- `test/cli.test.ts` (modified)
- `test/phase5.test.ts` (added)
- `test/sync.test.ts` (modified)

### Phase 5 리뷰 반영

- `8579a0a`에서 혼합 세션의 전송 제한, 동기화 범위별 미전송 ID 유지, 정책 변경 직후 AI 차단, 검색어 전송 동의, 독립 체크포인트 보존, 세션 인덱스와 구간별 요약 재시작, SQL 필터, AI 진단, 주기 설정을 반영했다. 자동 테스트 49개를 통과했다.

## Phase 6 — Test Hardening (성능 · 경계 · 보안 · 장애 복원력 강화): done

Refs: RQ-03, RQ-08, RQ-09, RQ-10, RQ-13, RQ-14, RQ-15, DC-04, DC-05, DC-06, DC-10, DC-12, M-12, M-13

- **진입 조건**: Phase 5 종료.
- **구현 체크리스트**:
  - [x] 대규모 합성 벤치마크(이벤트 10,000건+, Workstream 400건+, 가상 3대장 원본 로그 1GB+)에서 FTS5 한글 검색 지연(<50ms), 증분 스트리밍 스캔 지연/메모리, AI 입력 상한(Top-20 카드 이하)을 검증한다.
  - [x] 부분 쓰기·깨진 JSONL 라인, 파일 로테이션/inode 변경, 한글·공백 포함 경로, 심볼릭 링크 순환에 대한 경계 테스트를 추가한다.
  - [x] `local-only` 자료, `summary-only`의 Tier 2 대화 및 Tier 3 날것 로그·시크릿 패턴이 어떤 동기화 경로로도 원격 페이로드에 포함되지 않음을 회귀 테스트로 고정한다.
  - [x] Outbox 누적 중 프로세스 중단·재시작, `workstreams.json`·`events/` 동시 push 409/422 경합, 클라우드 냉기동 시 Tier 2 일괄 미다운로드를 검증한다.
- **기준 검증**: 전체 단위·경계·보안·성능 회귀 테스트 통과 및 기준 수치 기록.
- **종료 기준**: 성능·보안·장애 복원력 항목에 알려진 회귀나 미처리 경계 결함이 없다.

- **결과**: 전체 테스트 55/55 통과. 1,075,945,101바이트 합성 로그에서 한글 검색 p95 5.199ms, 변경 없는 스캔 1.82ms, 증분 스캔 42.36ms. [재현 방법과 상세 결과](evidence/phase6/RESULTS.md).

Files:
- `README.md`, `docs/IMPLEMENT.md`, `package.json` (modified)
- `src/collectors/agents/antigravity.ts`, `src/collectors/agents/claude.ts`, `src/collectors/agents/codex.ts`, `src/collectors/agents/stream.ts` (modified)
- `scripts/phase6-bench.mjs`, `test/phase6.test.ts`, `docs/evidence/phase6/RESULTS.md` (added)

## Phase 7 — Integration Test (멀티 머신 · 클라우드 종단 검증 및 패키징): done

Refs: RQ-01, RQ-02, RQ-03, RQ-04, RQ-05, RQ-06, RQ-07, RQ-08, RQ-09, RQ-10, RQ-11, RQ-12, RQ-13, RQ-14, RQ-15, RQ-16, M-01, M-02, M-03, M-04, M-05, M-06, M-07, M-08, M-09, M-10, M-11, M-12, M-13, M-14

- **진입 조건**: Phase 6 종료.
- **구현 체크리스트**:
  - [x] `npm pack --dry-run` 및 임시 클린 디렉토리 tarball 설치로 패키지 포함 파일(`spikes/`·`docs/evidence/` 제외)과 제로-네이티브 실행을 검증한다.
  - [x] 로컬 머신 A(경로 `/tmp/work-a`), 로컬 머신 B(경로 `/tmp/home-b`), 임시 클라우드 VM C(휘발 환경)를 시뮬레이션하는 종단 통합 테스트를 작성·실행한다:
    - 머신 A에서 브랜치 작업 + `docatlas` 문서 수정 + 머지 후 브랜치 삭제 → 동기화
    - 클라우드 VM C에서 `recall`로 머신 A 작업 조회 → 새 작업 및 `capture` 후 VM C 로컬 디스크 삭제
    - 머신 B에서 `sync` 후 머신 A·VM C 작업 모두 `recall` + VM C의 정제 대화 `--transcript` Lazy Fetch 확인
  - [x] 글로벌 스킬 설치 후 에이전트 호출 계약(`--json` 출력 파싱, 오류 메시지, 권한 경고)을 종단 검증한다.
  - [x] 수동 검증 체크리스트(`M-01`~`M-14`) 중 자동화로 대체할 수 없는 실제 환경 항목의 검증 계획을 정리하고 실행 결과를 기록한다.
- **기준 검증**: 전체 자동 테스트 스위트(단위 + Hardening + 종단 통합) 및 `npm pack` 클린 설치 테스트 통과.
- **종료 기준**: 모든 자동 통합 검증이 통과하고, 배포 후 수동 검증(`M-01`~`M-14`) 수행 준비가 완료된다.

검증 결과
- Linux와 Node 24에서 오프라인 설치 후 합성 데이터로 로컬 A → 임시 VM → 로컬 B 복원을 확인했다. 세 환경은 임시 경로 아래 독립된 홈을 사용하며 GitHub Contents API는 모의 구현을 사용한다.
- CLI의 개인 계정 고정, 쓰기 권한 경고, 스킬 3종, 브랜치 삭제 후 문서 위치 조회, VM 삭제 후 보관 대화 지연 로딩을 검증했다. 실제 환경 항목은 사용자 요청에 따라 배포 후 확인한다.

Files:
- `test/phase7.test.ts` (new)
- `README.md`, `docs/MANUAL_TEST_CHECKLIST.md`, `docs/IMPLEMENT.md` (modified)

## Phase 8 — 장기 보존 및 정리

Phase 6 이후 사용자 요청에 따라 Phase 7 실환경 검증에 앞서 구현했다. RQ-10을 기준으로 한다.

- [x] 통계, 90일 캐시 정리, 2년 경과 대화의 연도별 보관, FTS5 재구축 및 SQLite 정리
- [x] 미리보기와 선택적 일일 실행, 정책·대기열·무결성 검증
- [x] 모의 비공개 저장소로 두 기기 간 복원, 손상, 충돌, 재실행과 미리보기 검증

Files:
- `src/retention.ts`, `src/sync/archive.ts` (new)
- `src/cli.ts`, `src/sync/engine.ts`, `src/skills/schedule.ts`, `src/collectors/agents/index.ts` (modified)
- `test/cli.test.ts`, `test/sync.test.ts` (modified)
- `README.md`, `docs/REQUIREMENTS.md`, `docs/DESIGN.md`, `docs/IMPLEMENT.md`, `docs/MANUAL_TEST_CHECKLIST.md` (modified)

## Phase 8.1 — 에이전트 자동 관리

- 공통 스킬에서 동기화 성공 후 주기별 유지 관리 실행, 실패 재시도 및 중복 방지 검증.

Files:
- `src/cli.ts`, `src/retention.ts`, `src/skills/install.ts` (modified)
- `test/bootstrap.test.ts`, `test/phase5.test.ts`, `test/sync.test.ts` (modified)
- `README.md`, `docs/REQUIREMENTS.md`, `docs/DESIGN.md`, `docs/MANUAL_TEST_CHECKLIST.md`, `docs/IMPLEMENT.md` (modified)

## 현재 인계

- **최신 상태 (2026-12-25)**: `feat/e2e-encryption-recall`에서 Phase 10.5와 저장 공간 관리(RQ-26) 자동 검증을 마쳤다. 0.2.0 배포 후보는 아직 게시하지 않았다. [결과와 재현 방법](evidence/phase10/RESULTS.md)
- **검증**: Linux Node 24.19.0에서 `npm run check` 성공(저장 공간 관리 추가 후 154개 통과, 실패 0개, 1개 생략 후 가상 터미널에서 별도 검증). `npm run bench:phase10`의 모든 p95 기준을 충족했다. 실제 macOS Keychain, 실제 GitHub 저장소, Node 22, 실제 대화 기록 검증은 남았다.
- **미결 사항**:
  - 릴리스 직전 `superlucky84/daytrace` PUBLIC 전환+OIDC `--provenance` 재등록 vs PRIVATE 유지·`--provenance` 제외 확인.
- **테스트 주의**: CLI를 띄우는 테스트는 `test/support/env.ts`의 `guarded()`를 쓴다. 임시 `HOME`만으로는 로그인 Keychain과 `launchd`가 격리되지 않는다.
- **다음 단계**: 전용 테스트 환경에서 [M-15~M-20](MANUAL_TEST_CHECKLIST.md)을 확인하고 릴리스 방식을 결정한다. 현재 소스는 비공개이며 게시 워크플로에 `--provenance`가 남아 있다.

## v0.1.1 npm 배포

- 공통 스킬의 npx 실행 전환과 빈 환경 설치를 검증한다. M-01의 실제 npm 검증은 게시 후 진행한다.
- Node 24에서 63개 테스트 통과. npm pack과 npx 캐시를 분리하고 임시 레지스트리에서 실제 다운로드, 버전 확인, 도움말, bootstrap, 스킬 버전 고정, recent 실행을 검증했다.
- `npm publish --dry-run` 통과. 공개 레지스트리 게시와 공개 M-01은 npm 계정 인증 후 확인한다.

Files:
- `src/core/version.ts`, `test/npx.test.ts` (new)
- `src/cli.ts`, `src/skills/install.ts`, `test/bootstrap.test.ts`, `package.json`, `package-lock.json` (modified)
- `README.md`, `docs/REQUIREMENTS.md`, `docs/DESIGN.md`, `docs/IMPLEMENT.md`, `docs/MANUAL_TEST_CHECKLIST.md` (modified)

### npm 개인 스코프 적용

- 패키지 이름을 `@kimjinwoo/daytrace`로 변경하고 CLI 이름과 GitHub 계정 설정을 유지한다. 소스 설치 및 세 스킬은 동일한 스코프를 사용한다.
- 스코프 변경 후 테스트 63개, 임시 홈 소스 설치 및 npm 공개 게시 시뮬레이션 통과. 실제 게시 여부는 별도 확인한다.

Files:
- `package.json`, `package-lock.json`, `scripts/bootstrap.sh`, `src/cli.ts`, `src/core/version.ts`, `src/skills/install.ts` (modified)
- `test/bootstrap.test.ts`, `test/npx.test.ts`, `README.md`, `docs/IMPLEMENT.md`, `docs/DESIGN.md`, `docs/REQUIREMENTS.md`, `docs/MANUAL_TEST_CHECKLIST.md` (modified)

## v0.1.2

- 에이전트 전용 도움말과 태그 배포를 구현한다. 로컬 테스트와 공개 npm 게시 검증을 구분한다.

- Node 24에서 64개 테스트 통과. actionlint 검증과 버전 일치·불일치 테스트를 통과했다. GitHub에서 publish.yml 활성화를 확인했다. 최초 공개 배포는 npm 신뢰 등록 후 확인한다.
- 0.1.1의 공개 tarball 무결성, 빈 홈 설치와 recent 실행을 확인했다.

Files:
- `.github/workflows/publish.yml`, `scripts/check-release.mjs`, `src/skills/guide.ts` (new)
- `src/cli.ts`, `src/skills/install.ts`, `test/cli.test.ts`, `test/npx.test.ts`, `package.json`, `package-lock.json` (modified)
- `README.md`, `docs/DESIGN.md`, `docs/REQUIREMENTS.md`, `docs/MANUAL_TEST_CHECKLIST.md`, `docs/IMPLEMENT.md` (modified)

## v0.1.3

- 기존 bootstrap과 최초 수집 요청을 구분하고, 제한된 범위와 반복 실행, macOS 예약 인자를 검증한다.
- Node 24에서 65개 테스트 통과. 임시 VM의 명시적 최초 수집·재실행, 기존 bootstrap 호환, npx 캐시 제거 후 CLI 실행을 확인했다. 실제 macOS 로그인은 수동 확인 대상이다.

Files:
- `src/cli.ts`, `src/skills/guide.ts`, `src/skills/schedule.ts`, `package.json`, `package-lock.json` (modified)
- `test/bootstrap.test.ts`, `test/phase5.test.ts`, `test/phase7.test.ts` (modified)
- `README.md`, `docs/IMPLEMENT.md`, `docs/REQUIREMENTS.md`, `docs/DESIGN.md`, `docs/MANUAL_TEST_CHECKLIST.md` (modified)

## Phase 8.2

- 로컬·클라우드의 교차 저장소 경로 탐지, 안전한 Git 수집 범위 확장, 작업 흐름 연결, 권한 경계와 회귀 검증.
- 세 에이전트의 세션 경로를 사용한다. 기존 수집 대상과 직접 연결된 등록 개인 저장소에서만 Git 이벤트를 추가한다. 혼합 대화와 분리된 작업 흐름을 저장하고 자동 AI 분류에서 제외한다.
- 로그가 없는 환경에서는 capture --root . --related-root ../state-ref --no-agents로 연결할 수 있다. 기존 설치에서는 배포 후 bootstrap을 다시 실행해 스킬을 갱신한다.
- Node 24에서 npm run check 67개 통과. 세 제공자의 모의 로그, 권한 제한, 추가 저장소의 대화와 체크포인트 제외, 모의 원격 저장소에서 VM 삭제 후 다른 기기로 복구 및 검색을 검증했다. 실제 환경은 수동 확인 대상이다.

Files:
- `src/collectors/related.ts` (new)
- `src/collectors/agents/index.ts`, `src/collectors/git.ts`, `src/cli.ts`, `src/ai/pipeline.ts`, `src/sync/engine.ts` (modified)
- `src/skills/guide.ts`, `src/skills/install.ts`, `test/phase7.test.ts`, `test/sync.test.ts` (modified)
- `README.md`, `docs/IMPLEMENT.md`, `docs/REQUIREMENTS.md`, `docs/DESIGN.md`, `docs/MANUAL_TEST_CHECKLIST.md` (modified)

## Phase 9 — 한 번 설정 자동 수집과 수집 품질 보강 (v0.1.4)

Refs: RQ-02, RQ-03, RQ-04, RQ-07, RQ-08, RQ-10, RQ-11, RQ-16, RQ-17, RQ-18, DC-07, DC-08, DC-10, DC-12, M-06, M-09

- **진입 조건**: v0.1.3과 Phase 8.2가 `npm run check` 67개 통과 상태. 2026-12-20 사용자가 혼합 세션 업로드 규칙 변경과 설정 개편을 승인했다. 구현 전 재현 실험으로 아래 결함을 확인했다: 커밋 제목·파일 경로 검색 0건, 체크포인트 요약이 다음 스캔에서 Git 문구로 교체, 로컬 main이 오래된 squash 머지 삭제를 `deleted_unmerged`로 판정, `for-each-ref` 1회 실패 시 활성 브랜치 전체가 삭제로 기록, 24개월 누적 시 변경 없는 동기화마다 GET 27회·카탈로그 PUT 1회, 오타 옵션 무시, 클라우드에서 `--root .`일 때 다른 체크아웃 미수집·혼합 세션 대화 미업로드, `--schedule`이 마지막 실행 루트만 예약.
- **구현 체크리스트**:
  - [x] 기준 문서 4종에 Phase 9 계약과 혼합 세션 규칙 변경을 먼저 반영한다.
  - [x] `scan`·`capture`·`init`·`bootstrap`·`setup`·`cloud-init`의 허용 옵션 검사(RQ-18).
  - [x] Workstream 요약 순위·상태 필드 분리, 병합 규칙, `commits`·`files`·`prompts` 수집, FTS `context_text` 마이그레이션, 정책별 전송 제거, Claude `ai-title` 제목(RQ-18, DC-10, DC-12).
  - [x] `origin/<default>` 기반 머지 판정, `for-each-ref` 실패 가드, 스캔 시각에 따른 카탈로그 변경 제거(RQ-03, RQ-18).
  - [x] 동기화 영수증과 트리 기반 가져오기, 트리 미지원 폴백(RQ-10).
  - [x] 혼합 세션 업로드 규칙 변경과 임시 폴더 중립 처리(Phase 8.2 변경).
  - [x] `setup`, `cloud-init`, `hook`, 안정 CLI 복사, LaunchAgent `RunAtLoad`·로그·등록 루트 실행, `last_capture`, `doctor` 확장, 환경 판정 보강, 스킬·도움말 명령 갱신(RQ-17).
  - [x] README 상단을 로컬 1줄·클라우드 1줄·확인 1줄로 재작성하고 버전 기록은 아래로 내린다. 패키지 0.1.4, `engines.node >= 22.13.0`.
- **기준 검증**: `npm run check` 전체 통과. 새 테스트: `test/setup.test.ts`(로컬 설정 반복 실행 루트 유지, 클라우드 체크아웃 상위 자동 등록, 훅 병합·멱등·잘못된 JSON 거부, 훅 작업자 잠금·dirty·최소 간격, 여러 저장소를 오간 클라우드 세션의 대화 업로드, 원격 실패 시 cloud-init 종료 코드 0), `test/recall-quality.test.ts`(커밋 제목·파일·첫 요청 검색, 체크포인트 요약 보존, 정책별 필드 제거), `test/branch-tracking.test.ts`(오래된 로컬 main의 squash 머지 판정, Git 실패 가드, 변화 없는 스캔의 카탈로그 불변), `test/sync-cost.test.ts`(24개월 누적 후 변경 없는 동기화 GET·PUT 상한, 트리 미지원 폴백, 원격 파일 누락 재전송), 옵션 오타 거부.
- **종료 기준**: 위 결함 재현 시나리오가 모두 기대 결과로 바뀌고 기존 테스트가 통과한다. 실제 Claude Code 클라우드 환경과 macOS 재부팅은 [수동 검증](MANUAL_TEST_CHECKLIST.md)의 Phase 9 항목으로 남긴다.
- **검증 결과 (2026-12-20)**: Node 22.23, `npm run check` 90/90 통과(진입 시 67개에 Phase 9 테스트 21개, v0.1.6 테스트 2개 추가). 진입 조건의 결함 재현 시나리오(검색 0건, 요약 덮어쓰기, squash 판정, `for-each-ref` 실패, 동기화 GET 27회, 옵션 오타, 클라우드 다른 체크아웃 미수집, 혼합 세션 미업로드, 예약 루트 덮어쓰기)를 각각 테스트로 고정했다. `test/setup.test.ts`는 임시 홈·모의 gh로 로컬 `setup` 반복 실행, 훅 병합·멱등, 잘못된 설정 JSON 거부, 작업자 잠금·재시도 상한, `cloud-init`이 체크아웃 상위 폴더를 등록하고 머신 ID를 만들지 않는 것, 설치된 훅 명령을 셸로 실행했을 때 두 체크아웃과 두 저장소를 오간 세션 대화가 업로드되고 다른 기기에서 `ai-title`로 검색되는 것을 확인한다.
- **구현 중 결정**:
  - `cloud-init`은 첫 수집을 하지 않고 가져오기까지만 한다. 시작 스크립트 결과가 환경 스냅샷으로 재사용될 수 있어 머신 ID를 만들면 여러 세션이 같은 ID를 공유하기 때문이다. 각 세션의 첫 훅 수집이 ID를 만든다.
  - 마지막 수집 기록은 SQLite `meta` 대신 `$DAYTRACE_HOME/last-capture.json`에 둔다. 동기화 실패 시에도 데이터베이스 상태와 무관하게 남기고 `doctor`가 열기 전에도 읽을 수 있다.
  - 체크포인트가 Git 상태 문구를 막지 않도록 `state_at`을 `status_at`과 분리했다.
  - `setup --no-agents`는 `config.no_agents`로 남겨 훅·예약 수집에도 적용하고, `--agents`로만 해제한다.
  - 훅 진입점(`bin/daytrace.js`의 `hook stop|session-end`)은 `node:sqlite`를 읽지 않아 경고 출력 없이 즉시 끝난다.
  - 상한은 `commits` 20, `files` 40, `prompts` 5로 정했다(카탈로그 크기 유지).
  - (사용자 피드백 반영) 저장소 밖 파일을 한 번 읽기만 해도 대화 전체가 영구히 로컬에만 남는 것을 재현했다(`/etc/hosts` 읽기 1회). 클라우드에서는 그 대화가 VM과 함께 사라진다. 설계 9.6의 중립 경로 규칙으로 바꾸고, 중립 경로만 본 단계(홈에서 시작한 대화)는 차단 표시와 `origin:`을 남기지 않게 했다. `test/sync.test.ts`에 설정 파일·임시 복제·홈 시작 대화 업로드와 미등록 프로젝트 체크아웃 차단, 경로 판정 단위 테스트를 추가했다.
  - (사용자 판단) 요약 전용 `work` 루트는 대화가 남지 않아 실익이 작아 `setup --work`를 없앴다. `init --profile work`와 기존 설정은 그대로 동작한다.
  - (사용자 승인) 클라우드에서 대화 도중 관련 저장소를 체크아웃 폴더 밖에 클론해 고치면 대화가 VM과 함께 사라지는 문제를 막기 위해 클라우드 자동 추가(설계 9.6)를 넣었다. `related.adopt`가 체크아웃을 스캔해 수집 범위·연결 후보·루트에 넣고 `config.json`에 저장한다. `test/setup.test.ts`에서 홈 아래 클론의 커밋·대화 업로드, 도구 설정 체크아웃 제외, 다음 수집의 루트 유지를 확인한다.
  - (사용자 질문) `gh`가 없거나 로그인 전인 컴퓨터에서 `setup`이 "GitHub login unavailable"만 출력해 다음 할 일을 알 수 없었다. `gh` 미설치(`ENOENT`)와 미로그인(`gh auth login` 안내 출력)을 구분해 설치·로그인 명령을 알려 주고, 로컬 설정은 끝났으며 다음 자동 수집이 올린다는 안내를 덧붙였다. 클라우드 세션은 환경이 `GH_TOKEN`을 넣어 주므로 로그인 단계가 없다(이 세션에서 저장된 로그인 없이 `gh api user` 성공 확인). `test/setup.test.ts`에서 두 경우의 안내와, 로그인 뒤 예약 수집이 밀린 기록을 올리는 것을 확인한다.
  - (사용자 질문) `agents help`와 설치 스킬 문구가 9.6 이후 동작을 따라가지 못했다(대화 밖 체크아웃은 `--related-root`만 안내, 요약 전용 `--profile work` 권장, gh 미로그인·클라우드 토큰 설명 없음). 중립 경로, 클라우드 자동 추가, 로컬은 사용자 승인 후 `setup --personal`, gh 안내를 사용자에게 전하고 에이전트가 직접 로그인하지 않을 것을 넣었다. `agents help`의 `OWNER/REPO`·`LOGIN`은 설계대로 자리표시로 두고, 설치된 스킬에는 설정된 저장소·계정이 들어간다. `test/setup.test.ts`가 두 문구를 함께 확인한다.
  - (사용자 결정, v0.1.6) 스킬이 작업 시작마다 `doctor`·`recent --pull`, 중간마다 `scan`·`checkpoint`를 지시해, 이 저장소 하루치만으로도 시작할 때 약 5.7KB(약 1,600토큰)의 기록이 대화에 들어갔다. 오래되거나 잘못 묶인 기록이 판단을 흐릴 수 있어 "수집은 자동, 조회는 필요할 때만, 기록은 힌트이고 현재 코드가 우선"으로 바꿨다(요구사항 RQ-19, 설계 9.8). 세션 시작 훅으로 짧게 넣는 방식은 넣지 않았다.
  - (같은 측정에서 발견) 세션 요약이 마지막 에이전트 응답 앞부분이라, 작업 도중 수집되면 "확인해 보겠습니다" 같은 안내문이 요약이 됐다. 세션 제목 → 첫 요청 → 마지막 응답 순으로 고르고, 제목이 이미 작업 흐름 제목이면 첫 요청을 쓴다. `test/agents-collector.test.ts`에 회귀 테스트를 추가했다.
  - (사용자 지적) 첫 요청이 "ctxbin으로 맥락 불러와줘" 같은 맥락 조회인 경우가 많아, 수집기 세 곳이 작업을 설명하는 첫 요청을 고르게 했다(`distiller.ts`의 `isContextRequest`·`taskPrompt`). 저장소 이름이 daytrace·ctxbin인 작업 요청("daytrace 프로젝트 분석해줘")을 잘못 거르지 않도록 도구 이름은 조회 낱말과 함께 있을 때만 맥락 조회로 본다. 맥락 조회 뒤 다음 수집에서 요약이 작업 요청으로 바뀌는 회귀 테스트를 추가했다.
- **남은 수동 확인**: [Phase 9 수동 검증](MANUAL_TEST_CHECKLIST.md#phase-9-한-번-설정-자동-수집-v014). 특히 Claude Code on the web이 시작 스크립트로 쓴 `~/.claude/settings.json` 훅을 세션에서 실행하는지, macOS 재부팅 후 `RunAtLoad` 실행을 실제로 확인해야 한다.

Files:
- `src/capture.ts`, `src/setup.ts`, `src/core/args.ts`, `src/skills/hooks.ts` (new)
- `bin/daytrace.js`, `src/cli.ts`, `src/core/merge.ts`, `src/core/paths.ts`, `src/core/types.ts`, `src/core/version.ts`, `src/retention.ts` (modified)
- `src/ai/commands.ts`, `src/ai/pipeline.ts`, `src/collectors/git.ts`, `src/collectors/related.ts`, `src/collectors/agents/claude.ts`, `src/collectors/agents/distiller.ts`, `src/collectors/agents/index.ts` (modified)
- `src/store/db.ts`, `src/store/search.ts`, `src/sync/engine.ts`, `src/sync/gh-api.ts`, `src/skills/guide.ts`, `src/skills/install.ts`, `src/skills/schedule.ts` (modified)
- `test/setup.test.ts`, `test/recall-quality.test.ts`, `test/branch-tracking.test.ts`, `test/sync-cost.test.ts` (new)
- `test/bootstrap.test.ts`, `test/cli.test.ts`, `test/npx.test.ts`, `test/phase5.test.ts`, `test/phase7.test.ts`, `test/sync.test.ts` (modified)
- `package.json`, `package-lock.json`, `README.md`, `docs/REQUIREMENTS.md`, `docs/DESIGN.md`, `docs/IMPLEMENT.md`, `docs/MANUAL_TEST_CHECKLIST.md` (modified)

---

## Phase 10.1 — E2E 암호화 코어, 키체인 관리 및 v2 암호화 동기화: done

Refs: RQ-09, RQ-15, RQ-20, RQ-21, RQ-25, DC-11, DC-12, DC-15, DC-16, M-15, M-16

- **진입 조건**: Phase 9(`npm run check` 90/90 통과) 및 `DC-16`(복구 키 형식·클라우드 키 주입 계약) 확정 완료.
- **구현 체크리스트**:
  - [x] Node 내장 `node:crypto` 기반 E2E 암호화 모듈(`src/core/crypto.ts`) 구현: `HKDF-SHA256` 용도별 하위 키(`encKey`/`pathKey`/`verifyKey`) 파생, `DT2E` 봉투(`AES-256-GCM`, 96-bit 랜덤 IV, 128-bit auth tag, AAD 경로 바인딩), `store.json` `key_fingerprint` 검증, 결정론적 HMAC 경로 생성(`events/<hmac16>/<YYYY-MM>.enc`, `blobs/<hmac32>.enc`, `archives/<YYYY>/<hmac32>.enc`).
  - [x] 키 저장·해석 모듈(`src/core/keychain.ts`) 구현: `DAYTRACE_KEY` 환경변수 → macOS Keychain(`security` CLI) → 비-macOS `$DAYTRACE_HOME/store.key`(`0600` 권한 검증) 우선순위, 및 `daytrace key init|unlock|verify|export` CLI 명령 연결(명령행 인자 키 전달 거부, `--json`/`doctor`/로그 키 노출 차단).
  - [x] `src/sync/gh-api.ts`, `src/sync/engine.ts`, `src/sync/archive.ts`, `src/retention.ts`를 v2 암호화 레이아웃(`store.json`, `manifest.enc`, `catalog.enc`, `events/<hmac16>/<YYYY-MM>.enc`, `blobs/<hmac32>.enc`, `archives/<YYYY>/<hmac32>.enc`)으로 전환한다. PUT 커밋 메시지를 고정 문자열 `'Sync'`로 익명화한다.
  - [x] 평문 업로드 금지 불변식(`encryption_key_missing` 시 원격 쓰기 차단 + Outbox 보류), 잘못된 키(`key_mismatch`) 및 평문 v1/암호화 v2 혼용(`store_version_mismatch`) 즉시 거부 가드를 구현한다.
  - [x] `setup`·`cloud-init`·`doctor`에 암호화 키 상태(`key_configured`, `key_source`, `store_schema`)를 연동한다(키 값 자체는 출력하지 않음).
  - [x] 새 머신 복구용 `sync --with-transcripts [--days N]` 선택 복원 옵션을 추가한다.
- **기준 검증**: `npm run check` 전체 통과 + 새 단위 테스트 `test/crypto-sync.test.ts` (암·복호화 라운드트립, AAD 경로 변조/잘못된 키 거부, `store_version_mismatch` 차단, 키 미설정 시 Outbox 보류 및 PUT 0건, 409/422 동시 갱신 복호화→병합→재암호화, `git/trees` 유휴 동기화 PUT 0건, 모의 원격 저장소의 모든 파일명·내용·커밋 메시지에 평문 레포명·브랜치명·세션 ID·본문 0건 검증).
- **종료 기준**: 모든 원격 동기화 경로가 v2 E2E 암호화를 강제하고, 키 없이는 단 1바이트도 원격에 업로드되지 않으며, 기존 테스트 스위트와 신규 암호화 테스트가 모두 통과한다.
- **검증 결과 (2026-12-24, macOS, Node v24.22.1)**: `npm run check` 122/122 통과. 기준 검증 항목은 `test/crypto-sync.test.ts`(트리 API가 있을 때와 없을 때 모두), `key` 명령과 키 없는 `setup`·`sync`·`capture`·`doctor`는 `test/key.test.ts`가 확인한다. 빌드 결과물에 결함 13종(AAD 미결합, 평문 차단 제거, 커밋 메시지 노출, 영수증 유지, 헤더 경합 무시, `store_id` 고정 등)을 하나씩 넣어 모두 테스트가 실패하는 것도 확인했다.
- **구현 중 확인**:
  - `key unlock`이 프롬프트를 출력한 뒤에 에코를 꺼서, 바로 붙여넣은 복구 키가 화면에 보였다. 에코를 먼저 끄도록 고쳤고 `expect`가 있는 환경에서 실제 의사 터미널로 확인한다.
  - (사용자 결정) 저장소를 지우고 같은 이름·키로 다시 만들면 두 번째 이후 컴퓨터가 이를 알 수 없어, 대화 원문을 다시 올리지 않고 Outbox도 0으로 표시했다. `store.json`에 만들 때마다 바뀌는 `store_id`를 추가하고, 마지막으로 확인한 헤더와 다르면 영수증을 버리고 다시 확인하게 했다(설계 10.1). 도중에 끊긴 첫 업로드도 이어서 진행한다. 0.2.0 게시 전이라 옮길 데이터는 없다.
  - macOS에서 기존 테스트 3건이 실패하던 원인은 실경로와 심볼릭 링크 경로의 비교였다. `src/core/locate.ts`의 `repoAt`으로 해결했다.
- **남은 수동 확인**: 실제 Keychain과 GitHub 저장소를 쓰는 `M-15`·`M-16`.

Files:
- `src/core/crypto.ts`, `src/core/keychain.ts`, `src/core/locate.ts`, `src/key.ts`, `src/sync/vault.ts` (new)
- `src/ai/commands.ts`, `src/ai/provider.ts`, `src/capture.ts`, `src/cli.ts`, `src/core/redaction.ts`, `src/index.ts`, `src/retention.ts`, `src/setup.ts`, `src/skills/install.ts`, `src/sync/archive.ts`, `src/sync/engine.ts`, `src/sync/gh-api.ts` (modified)
- `test/crypto-sync.test.ts`, `test/key.test.ts`, `test/support/env.ts`, `test/support/github.ts`, `test/support/guard.ts`, `test/support/store.ts` (new)
- `test/bootstrap.test.ts`, `test/cli.test.ts`, `test/npx.test.ts`, `test/phase5.test.ts`, `test/phase6.test.ts`, `test/phase7.test.ts`, `test/recall-quality.test.ts`, `test/setup.test.ts`, `test/sync-cost.test.ts`, `test/sync.test.ts` (modified)
- `docs/DESIGN.md`, `docs/IMPLEMENT.md` (modified)

## Phase 10.2 — 대화 본문 FTS5 색인 및 스니펫 기반 통합 Recall: done

Refs: RQ-04, RQ-10, RQ-19, RQ-22, DC-17, M-17

- **진입 조건**: Phase 10.1 완료 및 전체 자동 테스트 통과.
- **구현 체크리스트**:
  - [x] `src/store/db.ts`에 `transcript_turns` 및 `transcript_turns_fts`(`tokenize='trigram'`) 테이블과 `fts_schema = 3` 자동 마이그레이션을 추가한다.
  - [x] `scanAgentLogs`(`src/collectors/agents/index.ts`), `showTranscript`·`sync --with-transcripts`(`src/sync/engine.ts`), `compact`(`src/retention.ts`)에서 정제 대화 턴(`user`/`assistant` 텍스트 + `tool_call` `name`/`target`)을 트랜잭션으로 자동 색인·재구축하도록 연결한다.
  - [x] `src/store/search.ts`의 검색 엔진을 확장해 `workstreams_fts`와 `transcript_turns_fts`를 한국어 조사 스트리핑 + 3글자 `trigram` + 2글자 검색(카드 `LIKE`, 본문 trigram 접두 조회)으로 통합 검색하고 Workstream 단위로 점수를 합산한다.
  - [x] 매칭된 Workstream마다 키워드 중심 대화 스니펫(최대 3건, `role`·`ts`·발췌문)과 최근 변경 파일(`files`, 최대 8개)·최근 커밋(`commits`, 최대 5개)·브랜치 상태를 함께 반환하도록 `src/ai/commands.ts`의 `recall`(사람용 출력 및 `--json`)을 개편한다.
  - [x] `ai_provider` 미설정 시에도 본문 FTS + 스니펫 결과만으로 완결된 응답을 제공함을 확인한다.
- **기준 검증**: `npm run check` 전체 통과 + 새 테스트 `test/transcript-fts.test.ts` (카드 메타데이터에 없고 대화 중간 턴에만 등장하는 키워드 예: `real-deploy-guard` 및 한국어 조사 변형·2글자 토큰 검색 적중, 스니펫·변경 파일·커밋 반환, `show --transcript` / `sync --with-transcripts` 복원 직후 본문 검색 적중, `compact` 재구축 일관성, `ai_provider` 미설정 상태 정상 동작).
- **종료 기준**: 대화 본문에만 존재하는 키워드가 50ms 이내에 스니펫·변경 파일·커밋과 함께 검색되고, 기존 `recall` 호환성과 테스트가 모두 유지된다.
- **검증 결과 (2026-12-24, macOS, Node v24.22.1)**: 타입 검사·빌드·전체 테스트 131/131 통과(`npm run check`와 같은 항목을 나눠 동시에 실행). `test/transcript-fts.test.ts`가 기준 검증 항목을 확인하고, `test/key.test.ts`가 실제 CLI로 두 번째 컴퓨터의 복원 → `recall` 스니펫까지 확인한다. 빌드 결과물에 결함 12종(색인 누락, `gc`·`compact` 미연결, 희소도 제거 등)을 하나씩 넣어 모두 테스트가 실패하는 것도 확인했다.
- **응답 시간**: 합성 대화 1,000세션·10만 턴(DB 약 103MB)에서 본문에만 있는 키워드는 중앙값 약 2ms, 6단어 질의는 약 23ms, 전체 최댓값 31ms였다. 정식 벤치마크는 Phase 10.4에서 `docs/evidence/phase10/RESULTS.md`에 남긴다.
- **구현 중 결정**:
  - 테이블 이름은 `DC-17` 그대로이고 세부 구조는 측정 결과로 바꿨다(설계 10.3 "구조를 정한 이유"). 확정안의 2글자 `LIKE`는 본문에서 trigram 접두 조회로 대신한다.
  - 카드의 토큰당 가산점에도 희소도를 곱한다. 여러 낱말로 찾을 때 기존 `recall`의 순서가 달라질 수 있다. 모든 카드에 있는 낱말이 드문 키워드를 이기던 문제 때문이다.
  - `recall` 결과의 `files`는 8개, `commits`는 5개로 줄였다. 전체 목록은 `show`에 있다.
- **남은 일**: 스킬·`agents help`·README 안내는 Phase 10.3에서 함께 갱신했다. 실제 기록으로 하는 확인은 `M-17`.

Files:
- `src/store/turns.ts`, `test/transcript-fts.test.ts` (new)
- `src/ai/commands.ts`, `src/ai/pipeline.ts`, `src/collectors/agents/index.ts`, `src/core/types.ts`, `src/retention.ts`, `src/store/db.ts`, `src/store/search.ts`, `src/sync/engine.ts` (modified)
- `test/key.test.ts`, `docs/DESIGN.md`, `docs/IMPLEMENT.md` (modified)

## Phase 10.3 — 브랜치 한눈에 보기(`branches`), 파일 역추적(`trace`) 및 정책 fail-closed 보강: done

Refs: RQ-03, RQ-11, RQ-13, RQ-19, RQ-23, RQ-24, DC-18, DC-19, M-18, M-19, M-20

- **진입 조건**: Phase 10.2 완료 및 `DC-19`(배포 경로) 확정 완료.
- **구현 체크리스트**:
  - [x] `daytrace branches [질의] [--repo R] [--all] [--days N] [--state active|merged|deleted|all] [--json]` 명령을 `src/ai/commands.ts`·`src/cli.ts`에 구현한다(활성 브랜치·커밋 전 dirty 상태·최근 30일 머지/삭제 브랜치 최신순 출력 및 키워드 필터링).
  - [x] `daytrace trace <파일경로> [--repo R] [--limit N] [--json]` 명령을 구현한다(지정 파일을 변경·참조한 Workstream, 커밋, `transcript_turns.target`/`files` 매칭 세션 및 대화 스니펫 시간순 역추적).
  - [x] `src/store/db.ts`와 `src/core/policy.ts`의 `repo_policies` 덮어쓰기 결함을 수정한다(동일 `repo_id` 다중 클론 시 단조 보수 `stricter` 유지 + `config.host_policies` 및 `default_unknown_host_policy` 지원).
  - [x] `src/skills/install.ts`, `src/skills/guide.ts`, `README.md`를 v0.2.0 계약에 맞게 갱신한다(`RQ-19` on-demand 원칙 유지, `branches`/`trace`/`recall`/`key` 안내 반영, `DC-19` 배포 경로 반영).
- **기준 검증**: `npm run check` 전체 통과 + 새 테스트 `test/branches-trace.test.ts` (활성/dirty/머지삭제/미머지삭제 브랜치 조회·필터링, 특정 파일 수정 커밋+대화 스니펫 역추적, 동일 `repo_id` 2개 클론 중 하나가 `local-only`일 때 재스캔해도 `full`로 덮어써지지 않음, `host_policies` 매칭 검증, 스킬·도움말 문구 검증).
- **종료 기준**: 메모장 대신 `branches`로 최근 작업 브랜치를 1초 이내 조회하고 `trace`로 파일 변경 배경을 역추적할 수 있으며, 다중 클론 정책 덮어쓰기 결함이 재현되지 않는다.
- **검증 결과 (2026-12-24, macOS, Node v24.22.1)**: 타입 검사, 빌드, 전체 테스트 149개 통과(`npm run check`와 같은 검사를 나눠서 동시에 실행). 기준 검증 항목은 `test/branches-trace.test.ts`(18개)가 확인한다. 빌드 결과물에 결함 23종(마지막 클론 우선, 호스트 규칙 누락, 다른 클론의 브랜치를 삭제로 판정, 이름 변경 무시 등)을 하나씩 넣어 모두 테스트가 실패하는 것도 확인했다.
- **응답 시간**: 합성 저장소 40개(브랜치 1,240개)와 대화 1,000세션·10만 턴에서 CLI 전체 시간은 `branches` 중앙값 약 0.52초(최대 0.66초), `trace` 약 0.22초(최대 0.25초)였다. 보안 프로그램이 프로세스 실행을 검사하는 컴퓨터에서 쟀고, 시간의 대부분은 클론마다 `git status`를 실행하는 비용이다.
- **구현 중 확인한 결함과 결정**:
  - 저장소당 경로를 하나만 기억하던 것이 정책 완화뿐 아니라 브랜치 오판정과 대화 미업로드의 원인이었다(설계 10.5). `repo_clones`로 함께 고쳤다. **등록된 `personal`/`full` 폴더의 두 번째 이후 클론에서 한 새 대화가 이제 업로드된다.** README에 적힌 계약과 같다. 이미 로컬 전용으로 표시된 대화는 바꾸지 않는다.
  - `--policy`·`--profile`로 한 번 준 제한은 다음 자동 수집에도 남는다. 이전에는 10분 뒤 자동 수집이 `full`로 되돌렸다. `--force-policy`로만 푼다.
  - `trace`는 `git log --follow`를 쓰지 않는다. 내용이 비슷한 다른 파일의 복사까지 따라가 엉뚱한 이력이 섞인다.
  - `recall` 화면의 `Changed ·` 표시는 `Files ·`로 바꿨다. 에이전트가 읽기만 한 파일도 들어 있기 때문이다. 화면의 발췌문 시각은 UTC 대신 현지 시각으로 쓴다.
- **남은 일**: 실제 저장소와 기록으로 하는 확인은 `M-18`~`M-20`. 브랜치가 30개인 저장소 하나의 스캔이 변경이 없어도 약 4초 걸린다. 대부분 이전부터 있던 비용이다(같은 조건에서 10.2 커밋은 3.4~3.5초, 지금은 3.7~3.8초, 클론 2개는 둘 다 약 7.6초). Phase 10.4 성능 항목에서 검토한다.
- **배포 전 주의**: README의 설치 명령은 0.2.0 기준이다. 2026-12-24 현재 npm에 이 패키지가 없으므로 0.2.0을 게시하기 전에는 동작하지 않는다.

Files:
- `src/ai/branches.ts`, `src/ai/live-git.ts`, `src/ai/trace.ts`, `test/branches-trace.test.ts` (new)
- `src/ai/commands.ts`, `src/capture.ts`, `src/cli.ts`, `src/collectors/agents/index.ts`, `src/collectors/git.ts`, `src/collectors/related.ts`, `src/core/args.ts`, `src/core/locate.ts`, `src/core/policy.ts`, `src/core/types.ts`, `src/index.ts`, `src/setup.ts`, `src/skills/guide.ts`, `src/skills/install.ts`, `src/store/db.ts`, `src/store/search.ts`, `src/store/turns.ts`, `src/sync/engine.ts` (modified)
- `test/transcript-fts.test.ts`, `README.md`, `docs/DESIGN.md`, `docs/IMPLEMENT.md`, `docs/MANUAL_TEST_CHECKLIST.md` (modified)

## Phase 10.4 — Test Hardening (암호화 보안 · 본문 FTS 성능 · 정책/장애 복원력): done

Refs: RQ-10, RQ-15, RQ-20, RQ-21, RQ-22, RQ-23, RQ-24, DC-15, DC-16, DC-17, DC-18, M-16, M-17, M-20

- **진입 조건**: Phase 10.1~10.3 완료 및 전체 자동 테스트 통과.
- **구현 체크리스트**:
  - [x] **평문 유출 zero-tolerance 회귀 테스트**: 회사 호스트명·Jira URL·브랜치명·파일 경로·세션 ID·대화 본문이 포함된 합성 데이터 동기화 후 모의 원격 저장소 전체(트리 경로·blob 바이트·커밋 메시지)를 전수 스캔해 평문 문자열 0건 노출을 고정 검증한다.
  - [x] **암호화 변조·키 오류·중단 복원력 테스트**: IV 재사용 금지(동일 평문 재암호화 시 암호문 상이), AAD 경로 바꿔치기/authTag 1비트 변조 거부, 잘못된 복구 키, 동기화 중 프로세스 중단 후 Outbox 재시도 멱등성, `store.key` 권한 오류(`0644` 거부)를 검증한다.
  - [x] **본문 FTS 대규모 성능 벤치마크**: Workstream 400건+, 정제 대화 200세션(턴 20,000개+) 합성 DB에서 한글 조사·2글자·영문 식별자 본문 통합 `recall` p95 지연(<50ms), `branches`·`trace` 지연(<30ms), `compact` 재구축 안정성을 측정하고 결과를 `docs/evidence/phase10/RESULTS.md`에 기록한다.
  - [x] **정책 경계 회귀 테스트**: 다중 클론(예: `joongangscripts` 7개 체크아웃 시뮬레이션), `host_policies` 차단, 암호화 키 부재 상태에서 `capture`/`hook`/`sync`가 원격 PUT 0회·Outbox 안전 보류로 동작함을 고정한다.
- **기준 검증**: 전체 단위·경계·보안·성능 회귀 테스트 통과 및 Phase 10 벤치마크 기준 수치 충족.
- **종료 기준**: 암호화·본문 검색·정책 보호 영역에 알려진 회귀나 미처리 경계 결함이 없다.

- **검증 결과**: [Phase 10.4 검증 기록](evidence/phase10/RESULTS.md). 합성 대화 2만 턴에서 `recall` p95 최대 15.99ms, `branches` 10.59ms, `trace` 7.25ms. 변경 없는 30개 브랜치 Git 스캔은 별도 측정에서 중앙값 1.35초였다.

Files:
- `scripts/phase10-bench.mjs`, `docs/evidence/phase10/RESULTS.md` (new)
- `package.json`, `src/ai/branches.ts`, `test/agents-collector.test.ts`, `test/branches-trace.test.ts`, `test/crypto-sync.test.ts`, `test/key.test.ts`, `test/support/guard.ts`, `docs/IMPLEMENT.md` (modified)

## Phase 10.5 — Integration Test (멀티 머신 · 클라우드 암호화 종단 복원 및 배포 검증): done

Refs: RQ-07, RQ-08, RQ-20, RQ-21, RQ-22, RQ-23, RQ-24, RQ-25, DC-15, DC-16, DC-17, DC-18, DC-19, M-15, M-16, M-17, M-18, M-19, M-20

- **진입 조건**: Phase 10.4 종료 및 모든 Hardening 테스트 통과.
- **구현 체크리스트**:
  - [x] 3환경 종단 통합 테스트(`test/phase10-integration.test.ts`):
    - 머신 A(로컬)에서 `key init` → 회사·개인 합성 저장소 작업(활성 브랜치·커밋·대화 본문 키워드·파일 수정) → 암호화 `capture` → 원격 저장소 평문 0건 확인.
    - 머신 B(새 로컬 기기)에서 복구 키 1줄로 `key unlock` → `sync --with-transcripts` → `recall`(대화 본문 스니펫 적중), `branches`(머신 A 작업 브랜치 표시), `trace <파일>`(수정 배경 대화 스니펫 표시) 검증.
    - 클라우드 VM C에서 `DAYTRACE_KEY` 환경변수만으로 `cloud-init` → 새 작업 및 암호화 `capture` → VM 삭제 → 머신 B에서 `sync` 후 복원·`show --transcript` 검증.
  - [x] `DC-19`에 따라 `package.json`/`package-lock.json` 버전을 `0.2.0`으로 준비하고, `npm pack` tarball 및 임시 로컬 레지스트리 기반 `npx -y @kimjinwoo/daytrace@0.2.0` 클린 설치·실행·스킬 설치를 종단 검증한다. 릴리스 직전의 공개 여부 결정과 OIDC 등록은 위 인계에 남겼다.
  - [x] [수동 검증 체크리스트](MANUAL_TEST_CHECKLIST.md)의 `M-15`~`M-20` 실환경 검증 절차를 최종 점검하고 인계 블록을 갱신한다.
- **기준 검증**: `npm run check` 전체 스위트(기존 Phase 1~9 + Phase 10.1~10.5) 통과 및 클린 설치 종단 검증 통과.
- **종료 기준**: 모든 자동 통합 검증이 통과하고, 실제 macOS Keychain·GitHub Private Repo·클라우드 VM에서의 수동 검증(`M-15`~`M-20`) 착수 준비가 완료된다.

- **검증 결과**: [Phase 10.5 검증 기록](evidence/phase10/RESULTS.md). 새 기기에서 본문 검색과 파일 이력을 확인하고 모의 VM 폐기 후 대화를 복원했다. tarball 설치, 임시 레지스트리에서 고정 버전 실행, 스킬 세 개 설치를 확인했다.

Files:
- `test/phase10-integration.test.ts`, `test/support/machines.ts` (new)
- `package.json`, `package-lock.json`, `test/key.test.ts`, `test/npx.test.ts`, `docs/MANUAL_TEST_CHECKLIST.md`, `docs/evidence/phase10/RESULTS.md`, `docs/IMPLEMENT.md` (modified)

## 저장 공간 관리 (RQ-26, DC-20)
- `stats`에서 로컬 용량과 저장한 GitHub 관측값을 확인한다. `stats --remote`는 저장소 크기를 갱신한다. 하루 이상 떨어진 관측값부터 1년·3년 추정치를 제공한다.
- `retention` 설정으로 기간과 경고 기준을 지정한다. 로컬 목표가 있는 경우 동기화에 성공한 일반 수집에도 일일 GC를 적용한다. 제한·미전송·요약 대기·최근 사용 대화는 남긴다.
- 파일 기반 SQLite와 모의 GitHub로 합성 대화 14개를 수집한 뒤 1 MiB 목표로 12개를 정리했다. 관리 대상 용량이 2,183,534바이트에서 948,571바이트로 줄었다. 원격 쓰기는 없었고 정리한 대화를 다시 다운로드해 원문과 인덱스를 확인했다.
- 저장 공간 관리가 포함된 0.2.0 tarball은 99개 파일, 142,700바이트이며 이전 Phase 10.5 후보와 다르다. 이 패키지의 CLI로 용량 및 멀티 머신 복원 테스트를 통과했다.

Files:
- `src/storage.ts`, `test/storage.test.ts` (new)
- `src/capture.ts`, `src/cli.ts`, `src/core/types.ts`, `src/retention.ts`, `src/store/db.ts`, `src/sync/gh-api.ts`, `test/support/github.ts`, `test/sync.test.ts`, `README.md`, `docs/REQUIREMENTS.md`, `docs/DESIGN.md`, `docs/MANUAL_TEST_CHECKLIST.md`, `docs/IMPLEMENT.md` (modified)

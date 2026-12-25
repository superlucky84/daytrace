# daytrace — 설계 문서

- 상태: v0.1 설계 확정(`DC-01`~`DC-14`) 및 Phase 0~9 구현 완료. **Phase 10(v0.2.0) 설계 확정 완료** (`DC-15`~`DC-19` 모두 확정, 구현 착수 대기)
- 갱신일: 2026-12-23
- 기준 요구사항: [요구사항 문서](REQUIREMENTS.md)
- 연결 문서: [구현 계획](IMPLEMENT.md), [수동 검증 체크리스트](MANUAL_TEST_CHECKLIST.md)

## 1. 아키텍처 개요

`daytrace`는 **데몬 비의존 One-shot CLI**를 코어로 삼아 로컬 머신(회사 맥·집 맥)과 임시 클라우드 VM(Linux)에서 동일한 실행 경로로 동작한다.

```text
[로컬/클라우드 작업 환경]
  ├─ Git 저장소들 (브랜치·커밋·reflog·PR)
  ├─ docatlas 문서 (docs/*, .docatlas/private/*)
  ├─ 3대장 네이티브 로그 (Claude / Codex / Antigravity)
  └─ (선택) wmux 메타데이터
          │
          ▼  (증분 스캔: byte offset 커서, 비침습 읽기 전용)
   [daytrace CLI — One-shot Engine]
     ├─ Collector (Git / docatlas / 3대장 어댑터 / wmux 보강)
     ├─ Distiller (95% 노이즈 제거 -> Tier 2 정제 대화 .json.gz)
     ├─ Local Index (SQLite FTS5 trigram + 시간 감쇠, 로컬 캐시)
     ├─ AI Pipeline (세션 압축 / Workstream 묶기 / 2단계 Recall / 리포트)
     └─ Sync Engine (gh api <-> <user>/daytrace-store, Outbox 보류)
          │
          ├─► 사람용 CLI (`recent`, `recall`, `show`, `brief`, `report`, `doctor`)
          └─► 글로벌 스킬 (3대장 에이전트 자율 `recall` / `checkpoint` / `sync`)
```

### 실행 모드 분리
- **상시 로컬 머신 (회사 맥 · 집 맥)**: `daytrace setup`을 한 번 실행한다. macOS `launchd`가 로그인 직후와 주기마다 등록된 모든 루트에 `capture`를 One-shot으로 실행하고, Claude Code 훅이 응답 종료마다 백그라운드 `capture`를 요청한다. 상주 데몬을 띄우지 않는다(Phase 9).
- **임시 클라우드 VM (Claude Code on the web, Antigravity 등)**: 환경 시작 스크립트의 `daytrace cloud-init`이 체크아웃 상위 폴더를 등록하고 스킬과 Claude Code 훅을 설치한다. 데몬 없이 훅과 스킬이 작업 중·종료 시 `capture`(Tier 1 + Tier 2 push)를, 작업 시작 시 `recent --pull`/`recall`을 실행한다(Phase 9).

## 2. 데이터 모델 및 3단 보관 구조

### 2.1 핵심 엔티티 및 식별자 계약

1. **`DAYTRACE_HOME` & `machine_id`**
   - 로컬 데이터 루트(`DAYTRACE_HOME`): `$DAYTRACE_HOME` → `$XDG_DATA_HOME/daytrace` → `~/.local/share/daytrace` 순으로 해석한다 (`daytrace.sqlite`, `config.json`, `outbox/`, `cache/transcripts/` 저장).
   - `machine_id`:
     - 상시 로컬 머신: 최초 실행 시 `<hostname-slug>-<8hex>` 형태로 생성해 `config.json`에 영속 저장한다.
     - 임시 클라우드 VM: `DAYTRACE_MACHINE_ID`가 없으면 `cloud-<YYYYMMDD>-<8hex>`로 생성하여 동일 세션 내 일관성을 유지하고 병렬 클라우드 세션 간 파일 충돌을 피한다.
2. **`RepoIdentity` & `MachinePath`**
   - 저장소 식별자(`repo_id`): `git remote` URL을 정규화한 문자열(예: `github.com/superlucky84/daytrace`). remote가 없는 로컬 전용 저장소는 최초 루트 커밋 해시 + 디렉토리명 기반 지문(`local:<hash>:<name>`)을 사용한다.
   - 머신별 로컬 경로(`machine_paths`): `(machine_id, repo_id) -> local_abs_path`를 로컬 DB에 보관해 머신마다 다른 작업 경로를 자동 해석한다.
3. **`Event` (불변 Append-only 단위)**
   - 공통 필드: `event_id` (결정론적 SHA-256 앞 24자리), `machine_id`, `env` (`local` | `cloud`), `ts`, `kind` (`git_commit` | `branch_seen` | `branch_merged` | `branch_deleted` | `doc_touched` | `agent_session` | `checkpoint`), `repo_id`, `branch`, `summary`, `tags[]`, `refs` (커밋 SHA, PR 번호, 문서 상대경로, `transcript_ref`, `wmux_tower` 등).
   - **`event_id` 결정론적 해시 입력 (중복 폭증 방지)**:
     - `git_commit`: `(kind, repo_id, commit_sha)`
     - `branch_seen`: `(kind, machine_id, repo_id, branch, head_sha)` — `ts`를 해시에서 제외하고 상태 변화 시에만 기록해 5분 주기 스캔 중복 폭증을 원천 차단한다.
     - `branch_merged` / `branch_deleted`: `(kind, repo_id, branch, last_head_sha)`
     - `doc_touched`: `(kind, repo_id, rel_path, content_hash_or_mtime_bucket)`
     - `agent_session`: `(kind, provider, session_id, turn_range_or_end_offset)`
     - `checkpoint`: `(kind, machine_id, repo_id, ts, summary_hash)`
4. **`Workstream` (1급 작업 맥락 단위)**
   - 브랜치 수명에 종속되지 않는 작업 단위.
   - 필드: `workstream_id`, `title`, `status` (`active` | `merged` | `paused` | `archived`), `summary`, `open_items[]`, `tags[]`, `repos[]`, `branches[]` (`name`, `state`: `active` | `merged_deleted` | `deleted_unmerged`, `merged_pr`, `merged_sha`, `last_seen_at`), `docs[]` (`repo_id`, `rel_path`, `kind`: `shared` | `private`), `sessions[]` (`provider`, `session_id`, `transcript_ref`), `last_activity_at`.
   - **동일 `workstream_id` 동시 갱신 병합 규칙 (필드별 합집합)**: 단순 LWW 덮어쓰기를 금지하고, `repos`·`tags`·`open_items`는 합집합, `branches`는 `(repo_id, name)` 키로 최신 상태 우선 병합, `docs`는 `(repo_id, rel_path)` 키로 합집합, `sessions`는 `(provider, session_id)` 키로 합집합, `title`은 `last_activity_at`이 최신인 쪽을 채택한다. Phase 9부터 `summary`는 `(summary_rank, summary_at)`이 큰 쪽, `status`는 `status_at`, `state_note`는 `state_at`이 최신인 쪽을 채택한다(값이 없으면 `last_activity_at`). `commits`는 SHA, `files`·`prompts`는 값 기준 합집합 후 최신순 상한을 적용한다.

### 2.2 3단 보관 구조 (성능 · 클라우드 보존 · 보안 균형)

| 계층 | 내용 | 저장 위치 | 동기화 방식 | 크기 / 검색 영향 |
| --- | --- | --- | --- | --- |
| **Tier 1 (검색 인덱스)** | `workstreams.json` 요약 카탈로그 + 월별 `Event` JSONL + 로컬 SQLite FTS5 | 로컬 + 원격 `daytrace-store` | 기본 sync (최근 N개월 + 전체 카탈로그) | 연 수 MB, 검색 1~20ms |
| **Tier 2 (정제 대화 아카이브)** | 95% 도구/덤프 노이즈를 제거한 질문·핵심 답변·건드린 파일/커밋 요약 (`transcripts/<session-id>.json.gz`) | 원격 `daytrace-store` Cold Storage + 로컬 캐시 | 클라우드 VM 기본 업로드 / 로컬은 프로필별 선택 / **조회 시 단건 Lazy Fetch** | 세션당 ~5~20KB, 평소 검색·냉기동 영향 0% |
| **Tier 3 (날것 원본 로그)** | Claude/Codex/Antigravity 원본 `.jsonl` (파일 전체 덤프, stdout 포함) | 해당 머신 로컬 원본 경로 그대로 유지 | **절대 원격 전송 안 함** | 로컬 포인터 참조만 보관 |

## 3. 수집 및 추적 설계

### 3.1 비침습 Git·`docatlas` 스캐너 및 삭제 브랜치 추적
- 등록된 워크스페이스 루트(예: `~/work`, `~/dev`) 아래 Git 저장소를 탐색하며, 대상 저장소의 `.git/hooks`, 설정, 워킹 트리를 수정하지 않는다.
- 기본 브랜치는 하드코딩하지 않고 `git symbolic-ref refs/remotes/origin/HEAD` → `main` → `master` 순으로 동적 감지한다.
- **삭제된 피처 브랜치 사후 행방 추적**:
  1. 스캔마다 살아있는 로컬 브랜치 목록(`branch_name`, `head_sha`, `base_sha`, `commit_count`, `upstream`, `dirty`, `touched_files`, `touched_docs`)을 `branch_seen` 스냅샷으로 기록한다.
  2. 스캔 주기 사이에 생성·머지·삭제된 단명 브랜치는 `git reflog`의 `checkout: moving from <branch>` / `branch: Created` 기록을 보조 탐색해 보완한다.
  3. 이전 활성 브랜치가 사라진 것을 감지하면 다음 순서로 행방을 판정한다:
     - 분기 이후 추가 커밋이 0건(`commit_count === 0`)인 빈 브랜치는 `deleted_unmerged`로 분류해 `is-ancestor` 오판을 방지한다.
     - `git merge-base --is-ancestor <last_head_sha> <default_branch>` 확인 → 일반/FF 머지 판정 (`merged_deleted`). Phase 9부터 로컬 기본 브랜치와 `refs/remotes/origin/<default>`를 모두 대상으로 확인한다(로컬 main이 오래된 상태 대비).
     - `gh pr list --head <branch_name> --state merged` 조회 가능 시 PR 번호·머지 커밋 우선 매칭(Rebase-and-merge 포함).
     - `git patch-id` 및 기본 브랜치 최근 커밋(브랜치 생성 시각 이후)의 변경 파일 Jaccard 유사도 최고 점수 후보 + 브랜치명 힌트 대조 → Squash/Rebase 머지 판정 (`merged_deleted`).
     - 위 근거가 모두 없으면 `deleted_unmerged`로 기록하되, 마지막 `head_sha`, 변경 파일 목록, 연결된 `docatlas` 문서 경로를 그대로 유지한다.
  4. (Phase 9) 브랜치 목록 조회(`for-each-ref`)가 실패한 스캔은 빈 목록으로 취급하지 않는다. 해당 저장소의 브랜치 이벤트·삭제 판정·스냅샷 저장을 건너뛰고 다음 스캔에서 다시 판단한다.
- **`docatlas` 문서 연결 (파일시스템 직접 스캔)**:
  - 공유 문서(`docs/REQUIREMENTS.md`, `docs/DESIGN.md`, `docs/IMPLEMENT.md`, `docs/MANUAL_TEST_CHECKLIST.md`)뿐 아니라 **항상 git-ignored 상태인 개인 문서(`.docatlas/private/<feature>/*`)도 `git diff`가 아닌 파일시스템 스캔(`mtime` + 최근 활성 브랜치/커밋 시각 상관)**으로 수집해 Workstream에 연결한다.

### 3.2 에이전트 3대장 네이티브 로그 어댑터
- `wmux` 관제탑 가입 여부와 무관하게 각 도구의 로컬 기본 로그를 직접 읽는다:
  - **Claude Code**: `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`
  - **Codex CLI**: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread-id>.jsonl` (기본 `~/.codex`)
  - **Antigravity**: `$ANTIGRAVITY_APP_DATA_DIR`, `~/.gemini/antigravity-cli/brain/<cid>/.system_generated/logs/transcript.jsonl` (로컬 CLI), `~/.gemini/jetski/brain/<cid>/.system_generated/logs/transcript.jsonl` (원격/IDE)
- **스트리밍 증분 커서**: 로컬 SQLite `scan_cursors(file_path, inode, byte_offset, mtime, meta_json)` 테이블을 유지하고, `fs.createReadStream({ start: offset })` + 원시 바이트 개행(`0x0a`) 기준으로 스트리밍 판독한다(1GB+ 파일 OOM 방지). `inode` 변경 또는 `size < offset`(로테이션/truncate) 감지 시 `offset = 0`으로 리셋하며, 증분 읽기에서도 `meta_json`에 영속화한 `session_id`·`cwd`를 유지한다.
- **노이즈 정제(Distiller)**: 파일 전체 본문 덤프, 대용량 stdout, 배열/base64 이미지 블록, 반복 시스템 프롬프트를 스트리밍 단계에서 제거하고 사용자 요청·핵심 응답·도구 호출 메타(경로/명령/결과 코드)만 추려 시크릿 마스킹 후 Tier 2 `.json.gz`로 압축한다.
- **`wmux` 선택적 보강**: `wmux` 로컬 DB가 존재하는 머신에서만 세션 ID/pane 매핑을 읽기 전용으로 조회해 `wmux_tower`·협업 세션 묶음 힌트를 덧붙인다.

## 4. 검색 성능 및 AI 다면 파이프라인

### 4.1 2단계 검색 (장기 누적 `O(1)` 보장)
1. **1단계 — 로컬 SQLite FTS5 (`tokenize='trigram'`) + 한국어 조사 스트리핑 + 2글자 하이브리드 + 시간 감쇠 (~1~20ms)**
   - `Workstream` 제목·요약·태그(한/영)·저장소명·브랜치명·문서 경로 전체 컬럼을 `trigram` FTS5 테이블에 인덱싱한다. Phase 9부터 `context_text` 컬럼에 Git 상태 문구, 최근 커밋 제목, 변경 파일 경로, 세션 첫 요청·제목을 추가 인덱싱한다.
   - **한국어 조사·어미 스트리핑**: 질의 토큰에 붙은 대표 한국어 조사/어미(`은/는/이/가/을/를/에/에서/으로/로/와/과/도/만/의/하던/했던` 등)를 경량 제거해 원형 토큰을 추출하고, 원문 토큰과 함께 `OR` 검색한다(예: `"결제가"` → `"결제"`, `"재시도는"` → `"재시도"`, `"토큰에서"` → `"토큰"`).
   - **2글자 토큰 보조 매칭**: FTS5 `trigram`은 3글자 이상만 매칭하므로 2글자 토큰은 `LIKE ... ESCAPE '\\'`(`%`, `_` 이스케이프) `OR` 결합 + `ORDER BY last_activity_at DESC LIMIT 60`으로 전체 컬럼(`title`, `summary`, `tags`, `repos`, `branches`, `docs`)에서 후보를 합집합한다.
   - 점수식: `BM25(trigram) + token_match_bonus + recency_decay(last_activity_at)`로 최근 작업에 가산점을 부여하고 상위 **10~20개 후보 카드**(총 2~4KB)를 추출한다.
   - Node 22 내장 `node:sqlite`는 `DQS=0`(작은따옴표 리터럴 필수)을 강제하며 import 시 `stderr`에 `ExperimentalWarning`을 출력할 수 있으므로, `--json` 기계 출력은 `stdout` 순수성을 엄격히 보장한다.
2. **2단계 — AI 재추론 및 응답 합성 (선택·고정 입력)**
   - 모호한 자연어 질의(`daytrace recall "저번에 결제 실패할 때 손대던 거"`)에서는 1단계 상위 10~20개 카드만 AI에 전달해 최적 Workstream을 판별하고, 현재 머신의 로컬 경로(`machine_paths`), 브랜치 상태, 문서 위치, 남은 할 일을 구조화해 반환한다.
   - AI 호출이 불가능하거나 `--fast` 플래그를 준 경우 1단계 FTS5 결과를 그대로 반환한다.

### 4.2 AI 4대 역할
1. **증분 세션 압축기**: 유휴(idle) 판정되거나 새로 완료된 3대장 세션의 Tier 2 정제본만 입력받아 `summary`, `decisions[]`, `open_items[]`, `tags[]`를 생성한다.
2. **Workstream 클러스터링**: 새 `Event`를 기존 활성 Workstream(동일 `repo_id`·브랜치·최근 7일·의미 유사도)에 귀속시키거나 새 Workstream을 생성한다.
3. **2단계 Recall 추론**: 상위 후보 카드 기반 자연어 위치 복원.
4. **브리핑 & 리포트**: `daytrace brief`(진행 중 작업 현황) / `daytrace report --since 7d --format standup|weekly|retro`.

## 5. 원격 동기화 및 보안 경계

### 5.1 원격 저장소 레이아웃 (`<user>/daytrace-store`, Private)

```text
<user>/daytrace-store/
  ├─ manifest.json                       # 스키마 버전, 머신 목록, 정책 메타
  ├─ workstreams.json                    # Tier 1 전체 Workstream 요약 카탈로그 (수백 KB)
  ├─ events/
  │   └─ <machine-id>/
  │       └─ <YYYY-MM>.jsonl             # 머신별·월별 Append-only 이벤트 로그
  └─ transcripts/
      └─ <session-id>.json.gz            # Tier 2 정제 대화 아카이브 (Lazy Fetch)
```

### 5.2 동기화 및 권한 차단(Outbox) 계약
- **자동 발견**: 별도 환경변수 없이 `gh api user --jq .login`으로 로그인 계정을 확인하고 `<login>/daytrace-store`를 기본 원격 저장소로 사용한다.
- **경량 접근 및 동시성 계약 (`DC-11`, `DC-12`)**:
  - 로컬 머신과 클라우드 VM 모두 무클론 `gh api` 단건 read/write로 통일하며, 대용량 PUT은 커맨드라인 `ARG_MAX`를 피하기 위해 `gh api --input -` 표준입력으로 전달한다.
  - 냉기동 시 `workstreams.json`과 최근 2~3개월치 `events/`만 당겨오고, 이전 월 이벤트와 `transcripts/*.json.gz`는 필요 시에만 lazy fetch한다.
  - GitHub Contents API는 1MB 초과 파일 GET 시 `content`가 비므로 `sha`를 이용해 Git Blobs API(`/repos/{owner}/{repo}/git/blobs/{sha}`)로 자동 폴백한다.
  - 공용 `workstreams.json`뿐 아니라 `events/<machine>/<YYYY-MM>.jsonl`(동일 머신 `launchd`·수동 실행 경합 대비)도 파일 SHA 기반 낙관적 잠금으로 갱신하며, `409 Conflict` 및 최초 생성 경합 `422 Unprocessable Entity` 발생 시 최신본을 다시 내려받아 멱등 병합(`workstreams` 필드별 합집합 / `events` `event_id` 합집합) 후 재시도한다.
- **최초 생성 정책 (`DC-14`)**: `daytrace init` 실행 시 `<login>/daytrace-store`가 없으면 사용자에게 명시적 동의를 받은 뒤 `gh repo create --private`로 생성한다. `scan`/`recall` 중 무확인 자동 생성은 금지한다.
- **권한 차단 / 저장소 미발견 처리 (우회 금지)**:
  - `HTTP 401` / `403` / `404` 또는 네트워크 단절 시 권한 우회를 시도하지 않는다.
  - 현재 `gh` 계정, 대상 저장소명, 원인(예: 프로젝트 리소스 미첨부, 계정 불일치, 저장소 미생성)을 명확히 경고한다.
  - 새 이벤트와 정제 대화는 로컬 Outbox(`$DAYTRACE_HOME/outbox/`)에 안전하게 보류하며, 권한 확보 후 `daytrace sync` 재실행 시 멱등 병합으로 유실 없이 반영한다.
- **변경 없는 동기화 비용 (Phase 9)**: 월별 이벤트 파일·카탈로그·manifest는 마지막으로 보낸 내용의 digest를 `sent:<repo>:<path>` 영수증으로 남기고 같으면 PUT하지 않는다. 가져오기는 저장소 루트 트리와 `events` 하위 트리 SHA로 바뀐 파일만 내려받고 `pulled:<path>`에 blob SHA를 기록한다. 트리 API를 쓸 수 없으면 이전 방식으로 폴백한다. 원격 트리에 없는 월 파일은 영수증과 관계없이 다시 보낸다.
- **시크릿 필터링**: Tier 1·Tier 2 생성 단계에서 사용자 텍스트뿐 아니라 `tool_call` 인자·경로까지 재귀적으로 검사해 GitHub 토큰(`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), API 키(`sk-`, `AKIA...`), `Bearer` 토큰, JWT(`eyJ...`), `.env` 비밀 대입(`*_TOKEN=`, `*_SECRET=`, `*_KEY=`, `PASSWORD=`)을 자동 마스킹(redaction)한다.

### 5.3 워크스페이스 보안 프로필 (`DC-10`)
- 워크스페이스 루트 또는 저장소별 정책:
  - `full`: Tier 1 + Tier 2 원격 동기화 (`personal` 및 클라우드 VM 기본값)
  - `summary-only`: Tier 1(메타데이터·짧은 요약)만 원격 동기화 (`work` 프로필 기본값, Tier 2 대화 아카이브는 로컬 전용)
  - `local-only`: 로컬 SQLite에만 기록, 원격 전송 완전 차단

## 6. CLI 및 글로벌 스킬 인터페이스 (v0.1 범위, v0.2 웹 뷰어 예정)

| 명령 | 용도 |
| --- | --- |
| `daytrace setup` | (Phase 9) 로컬 한 번 설정: 루트 등록, 스킬·훅 설치, 원격 연결, 첫 수집, macOS 반복 수집 |
| `daytrace cloud-init` | (Phase 9) 클라우드 환경 시작 스크립트용: 체크아웃 상위 폴더 자동 등록, 스킬·훅 설치, 최선 노력 맥락 가져오기(수집은 세션의 훅이 담당) |
| `daytrace hook stop\|session-end\|run\|install` | (Phase 9) Claude Code 훅 진입점(즉시 종료하고 백그라운드 `capture` 요청), `run`은 백그라운드 작업자, `install`은 훅만 다시 설치 |
| `daytrace init` | 워크스페이스 루트·프로필 등록 및 `<user>/daytrace-store` 점검/생성(사용자 동의 후) |
| `daytrace doctor` | `gh` 로그인 계정, 저장소 접근 권한, 3대장 로그 경로, Outbox 대기 건수 진단 |
| `daytrace scan` | Git·`docatlas`·3대장 로그 증분 스캔 및 로컬 인덱스 갱신 |
| `daytrace sync` | Outbox 반영 + 머신별 이벤트 push/pull + 요약 카탈로그 동기화 |
| `daytrace capture` | 클라우드/수동 체크포인트용 `scan + distill + sync` 단발 실행 (Phase 9: `--root` 없으면 등록된 모든 루트) |
| `daytrace recent [--days N] [--repo R]` | 최근 활성/종료 Workstream 목록 조회 |
| `daytrace recall "<질의>" [--fast] [--json]` | 자연어 기반 저장소·브랜치·문서·맥락 복원 |
| `daytrace show <workstream-id> [--transcript]` | 상세 타임라인 조회 및 Tier 2 정제 대화 Lazy Fetch |
| `daytrace checkpoint "<메모>"` | 에이전트 또는 사용자의 명시적 의사결정/마무리 메모 기록 |
| `daytrace brief` / `daytrace report` | 진행 중 작업 브리핑 / 주간·스탠드업 리포트 생성 |
| `daytrace skill install` | Claude Code · Codex · Antigravity 글로벌 스킬 설치 안내/배치 |
| `daytrace schedule install\|uninstall` | macOS `launchd` 주기 One-shot 실행 등록 및 해제 (`DC-07`, `M-06`) |

*(v0.2 예정 — `DC-13`: `lithent` 기반 로컬 웹 타임라인 뷰어를 별도 Phase로 추가한다.)*

## 7. 모듈 경계 및 TypeScript 빌드 계약 (`DC-08`)

- 소스 언어는 **TypeScript (ESM, strict)**, 최소 지원 런타임은 **`engines.node >= 22.13.0`**(`node:sqlite`를 실험 플래그 없이 쓰는 기준, Phase 9에서 22.5.0에서 상향)이다.
- `tsc`로 `src/**/*.ts`를 `dist/**/*.js`로 컴파일해 배포하며, `bin/daytrace.js`가 컴파일된 `dist/cli.js`를 실행한다. 런타임 의존성은 0개(네이티브 C++ 애드온 0개)를 유지하고, `package.json`의 `"files"` 화이트리스트로 `spikes/`·`docs/evidence/`가 npm 패키지에 포함되지 않게 차단한다.

```text
bin/daytrace.js           # 실행 진입점 (dist/cli.js 호출, 종료 코드 처리)
src/
  ├─ cli.ts               # 인자 파싱, 서브커맨드 라우터, --json stdout 계약
  ├─ capture.ts           # scan/capture 실행, 등록 루트 범위, last-capture.json 기록 (Phase 9)
  ├─ setup.ts             # setup(로컬 한 번 설정), cloud-init(시작 스크립트) (Phase 9)
  ├─ retention.ts         # stats, gc, archive, compact, 자동 유지 관리
  ├─ core/                # types.ts, event-id.ts, redaction.ts, merge.ts, jsonl.ts, paths.ts
  ├─ store/               # db.ts (node:sqlite FTS5 trigram), search.ts (한글 스트리핑·점수화)
  ├─ collectors/
  │   ├─ workspace.ts     # 심볼릭 링크 안전 워크스페이스 탐색, 보안 프로필 우선순위 해석
  │   ├─ docatlas.ts      # 공유 docs/* 및 git-ignored .docatlas/private/* FS 직접 스캔
  │   ├─ git.ts           # 비침습 Git 스캔, 삭제 브랜치/reflog 추적
  │   ├─ related.ts       # 여러 저장소에 걸친 세션 연결(Phase 8.2)
  │   ├─ agents/          # stream.ts, claude.ts, codex.ts, antigravity.ts, distiller.ts
  │   └─ wmux.ts          # 선택적 wmux 메타데이터 읽기 전용 보강
  ├─ sync/                # gh-api.ts (단건/Blobs/트리/409·422/stdin), engine.ts, outbox.ts, archive.ts
  ├─ ai/                  # provider.ts(3대장 headless), pipeline.ts(요약·클러스터·Recall), commands.ts(사용자 명령)
  └─ skills/              # install.ts(스킬), guide.ts(agents help), schedule.ts(launchd), hooks.ts(Claude Code 훅·백그라운드 수집, Phase 9)
dist/                     # tsc 컴파일 산출물 (npm 배포 포함, git 제외)
test/                     # 단위·경계·성능·멀티머신 통합 테스트 및 합성 픽스처
```

## 8. 결정 체크리스트 (Decision Checklist)

### 확정된 결정 (v0.1 미결 없음)

- [x] **DC-01 — 프로젝트 및 CLI 이름**: `daytrace`, npm 패키지 `@kimjinwoo/daytrace` (원격 데이터 저장소 기본명 `<user>/daytrace-store`).
  - *근거*: npm은 기존 `dd-trace`와 이름이 유사하다는 이유로 `daytrace` 게시를 거부했다. 개인 스코프를 사용하고 CLI와 저장소 이름은 유지한다.
  - *검증 연결*: Phase 1 패키지 메타데이터, Phase 7 `npm pack --dry-run` 및 M-01.
- [x] **DC-02 — 1차 지원 에이전트 수집 방식**: Claude Code · Codex CLI · Antigravity 3대장의 네이티브 로컬 로그 직접 파싱 (`wmux` 비의존, 선택 보강).
  - *근거*: 사용자가 3대장만 사용하며, 모든 세션을 `wmux` 관제탑에 초대해야 하는 부담을 제거해야 한다.
  - *검증 연결*: Phase 3 3대장 어댑터 단위 테스트 및 M-04, M-05.
- [x] **DC-03 — 원격 동기화 단일 진실 원천**: `gh` 기반 개인 Private Repo(`<user>/daytrace-store`) 단일 원본 사용 (외부 KV 이중 폴백 제외).
  - *근거*: 무료 KV 용량 한계와 3대장별 환경변수 세팅 부담을 없애고, 양쪽 저장소 분기(split-brain)를 원천 차단한다.
  - *검증 연결*: Phase 4 동기화 테스트 및 M-07, M-08.
- [x] **DC-04 — 3단 보관 구조 및 정제 대화 Lazy Fetch**: Tier 1(인덱스·요약), Tier 2(정제 대화 `.json.gz` 원격 Cold Storage + Lazy Fetch), Tier 3(날것 `.jsonl` 로컬 전용).
  - *근거*: 임시 클라우드 VM의 작업 휘발을 막으면서도 장기 누적 시 검색 성능과 클라우드 냉기동 속도를 유지한다.
  - *검증 연결*: Phase 3 Distiller 테스트, Phase 4 Lazy Fetch 테스트, Phase 6 벤치마크 및 M-09, M-12.
- [x] **DC-05 — 샌드박스/권한 차단 처리**: 권한 우회 금지, 명확한 경고 출력 + 로컬 Outbox 보류 및 재전송.
  - *근거*: 호스트/토큰 스코프 보안을 준수하면서 작업 맥락 유실을 방지한다.
  - *검증 연결*: Phase 4 권한 오류 모킹 테스트 및 M-10.
- [x] **DC-06 — 다중 머신 충돌 방지**: 불변 `event_id` + 머신별·월별 Append-only JSONL + 로컬 SQLite FTS5 재구축.
  - *근거*: 회사 맥·집 맥·클라우드 VM이 동시에 작업해도 SQLite 바이너리 충돌 없이 멱등 병합된다.
  - *검증 연결*: Phase 1 멱등 병합 테스트, Phase 7 멀티 머신 통합 테스트 및 M-08.
- [x] **DC-07 — 실행 모델**: 데몬 비의존 One-shot CLI 중심 (로컬은 `launchd` 주기 실행, 클라우드는 스킬/사용자 on-demand 실행).
  - *근거*: `launchd`가 없는 임시 Linux 클라우드 VM에서도 동일한 코드 경로로 동작해야 한다.
  - *검증 연결*: Phase 5 `launchd` / 클라우드 원샷 실행 검증 및 M-06, M-09.
- [x] **DC-08 — 구현 런타임 및 빌드 계약 (2026-12-18 확정)**: Node.js 22.13+ (`engines.node >= 22.13.0`, Phase 9 상향) TypeScript(ES Modules, `src/*.ts` -> `tsc` -> `dist/*.js` 빌드 배포, 내장 `node:sqlite`, 네이티브 C++ 애드온 0개).
  - *근거*: `npx @kimjinwoo/daytrace`로 macOS·Linux·임시 클라우드 VM에서 빌드 없이 즉시 실행 가능하며 Node 22 LTS 전반과 호환되고 `docatlas`·`ctxbin`·`lithent` 생태계와 통일된다.
  - *검증 연결*: Phase 0 `node:sqlite` 실증, Phase 1 `tsc`/CLI, Phase 7 `npm pack` 설치 검증 및 M-01.
- [x] **DC-09 — AI 요약·클러스터링·Recall 실행 백엔드 (2026-12-18 확정)**: 로컬은 설정된 3대장 CLI(Claude/Codex/Antigravity) headless 호출, 클라우드 VM은 현재 대화 에이전트 스킬 체크포인트 주입 + `--fast`(비-AI) 폴백.
  - *근거*: 별도 LLM API 키 발급·관리 없이 기존 3대장 로그인을 그대로 활용하고, 클라우드 내 CLI 중첩 호출 부담을 피한다.
  - *검증 연결*: Phase 5 AI 파이프라인 테스트 및 M-11.
- [x] **DC-10 — 회사(`work`) 프로필 기본 보안 정책 (2026-12-18 확정)**: `summary-only` (Tier 1 메타데이터·짧은 요약만 원격 sync, Tier 2 대화 아카이브는 로컬 전용; 사용자가 루트/저장소별로 `local-only`·`full` 전환 가능).
  - *근거*: 집·클라우드에서도 회사 작업 위치/요약은 조회할 수 있게 하되 상세 대화는 로컬 경계 안에 유지한다.
  - *검증 연결*: Phase 2 정책 필터링 테스트, Phase 6 유출 차단 회귀 테스트 및 M-13.
- [x] **DC-11 — `gh` 원격 동기화 전송 방식 (2026-12-18 확정)**: 로컬·클라우드 모두 무클론 `gh api` 단건 read/write(`--input -` 표준입력, 1MB 초과 시 Blobs API 폴백)로 통일.
  - *근거*: 로컬과 클라우드의 동기화 코드 경로를 하나로 단순화하고 거대한 원격 mirror clone 관리와 API 크기 제한 문제를 함께 해소한다.
  - *검증 연결*: Phase 0 `gh api` 실증, Phase 4 동기화 테스트 및 M-07.
- [x] **DC-12 — 원격 `workstreams.json` 및 `events/` 갱신 전략 (2026-12-18 확정)**: `gh api` 파일 SHA 기반 낙관적 잠금(409/422 충돌 시 최신본 pull 후 `workstreams` 필드별 합집합·`events` `event_id` 합집합 병합 재시도).
  - *근거*: 클라우드 VM 냉기동 시 요약 카탈로그 1개 파일만 즉시 읽을 수 있는 장점을 유지하면서 동일 Workstream 동시 갱신 유실(LWW)을 방지한다.
  - *검증 연결*: Phase 0 실증, Phase 1 병합 테스트, Phase 4 동시 갱신 테스트, Phase 6 Test Hardening 및 M-08.
- [x] **DC-13 — 사람용 인터랙티브 뷰 방향 (2026-12-18 확정)**: v0.1은 CLI + 글로벌 스킬에 집중하고, v0.2에서 `lithent` 기반 로컬 웹 타임라인 뷰어를 추가한다.
  - *근거*: v0.1 핵심 가치(수집·동기화·Recall·글로벌 스킬)를 빠르게 완성하고, 이후 동일 TS/JS 생태계인 `lithent`로 가벼운 로컬 UI를 얹는다.
  - *검증 연결*: v0.1 범위 경계 확인 (v0.2 별도 Phase에서 검증).
- [x] **DC-14 — `<user>/daytrace-store` 최초 생성 정책 (2026-12-18 확정)**: `daytrace init` 실행 시 미존재 확인 후 사용자 명시적 동의 하에 `gh repo create --private`로 자동 생성 (`scan`/`recall` 중 무확인 생성 금지).
  - *근거*: 초기 진입 마찰을 줄이면서 파괴적/외부 변경 작업에 대한 명시적 동의 원칙을 지킨다.
  - *검증 연결*: Phase 4 초기화 테스트 및 M-02.

### Phase 10 (v0.2.0) 결정 체크리스트

- [x] **DC-15 — 단일 저장소 E2E 전체 암호화 (2026-12-23 확정)**: GitHub/GitLab 이중 저장소 대신 단일 개인 GitHub Private Repo(`<user>/daytrace-store`)를 유지하고, Node 내장 `node:crypto`의 `AES-256-GCM`(제로 네이티브, 외부 의존성 0개)으로 모든 원격 페이로드와 경로 메타데이터를 E2E 암호화한다. 키가 없거나 암호화되지 않은 원격 업로드는 전면 차단한다(오류 코드는 10.1의 `encryption_key_missing`으로 통일).
  - *근거*: 사용자가 단일 저장소 운영 단순성과 회사 데이터 노출 방어를 동시에 요구했다(2026-12-23 옵션 2 선택). 기존 `gh api` 전송·`git/trees` 유휴 동기화 최적화·SHA 낙관적 잠금 구조를 그대로 유지할 수 있다.
  - *검증 연결*: Phase 10.1 암호화/동기화 테스트, Phase 10.4 평문 미노출 회귀 테스트 및 M-15, M-16.
- [x] **DC-16 — 복구 키 형식 및 클라우드 키 주입 계약 (2026-12-23 확정)**: 256-bit 암호학적 난수 마스터 키를 `dtk1_<base64url>` 형식의 1줄 복구 키(약 48자)로 생성한다. macOS 로컬은 Keychain(`security add-generic-password` / `find-generic-password`, service `io.daytrace.store-key`)에 자동 저장해 무입력 동작하고, Linux·클라우드 VM은 환경변수 `DAYTRACE_KEY`(우선) 또는 `$DAYTRACE_HOME/store.key`(`0600`) / `daytrace key unlock`으로 주입한다.
  - *근거*: 사용자 패스프레이즈 대비 높은 엔트로피(256-bit)를 보장하면서도 비밀번호 관리자에 1줄로 백업하기 쉽고, macOS Keychain 및 클라우드 환경변수 주입 흐름과 깔끔하게 맞는다(2026-12-23 사용자 권장안 채택).
  - *검증 연결*: Phase 10.1 키체인/환경변수/오류 키 테스트, Phase 10.5 멀티 머신·클라우드 복원 통합 테스트 및 M-15.
- [x] **DC-17 — 대화 본문 FTS5 로컬 색인 및 스니펫 기반 통합 Recall (2026-12-23 확정)**: 로컬 SQLite에 `transcript_turns` 및 `transcript_turns_fts`(`tokenize='trigram'`) 테이블을 추가해 정제 대화 본문(`user`/`assistant` 텍스트 + `tool_call` 대상)을 색인하고, `recall`이 Workstream 카드와 대화 본문을 통합 검색해 매칭 스니펫(최대 3건)·변경 파일·커밋을 함께 반환한다. 백그라운드 AI 요약 없이도 완결된 결과를 제공한다.
  - *근거*: v0.1.6 실사용에서 대화 본문이 이미 로컬 `.json.gz`에 저장돼 있는데도 `recall`이 카드 메타데이터만 검색해 `real-deploy-guard`가 0건이었고, `ai_provider` 미설정으로 요약이 비어 체감 효용이 낮았다.
  - *검증 연결*: Phase 10.2 본문 FTS/스니펫 테스트, Phase 10.4 대용량 한글 본문 검색 벤치마크 및 M-17.
- [x] **DC-18 — `branches`·`trace` 조회 명령 및 `repo_policies` fail-closed 불변식 (2026-12-23 확정)**: 메모장 대체용 `daytrace branches [query]`와 파일 변경 배경 역추적용 `daytrace trace <file>`을 추가한다. `repo_policies`는 동일 `repo_id` 복수 클론 스캔 시 `stricter` 정책을 단조 유지하고 `host_policies`(remote host 기준 정책)를 지원한다.
  - *근거*: 사용자의 가장 빈번한 일상 불편("작업하던 브랜치 이름·내용이 기억 안 나 메모장을 뒤짐")을 직접 해결하고, b-deploy 조사에서 드러난 다중 클론 `repo_policies` upsert 덮어쓰기 결함을 제거한다.
  - *검증 연결*: Phase 10.3 `branches`/`trace`/정책 테스트, Phase 10.4 다중 클론 정책 회귀 테스트 및 M-18, M-19, M-20.
- [x] **DC-19 — v0.2.0 배포 및 실행 경로 (2026-12-23 확정)**: npm unpublish 24시간 제한 해제 이후 `@kimjinwoo/daytrace@0.2.0`으로 공개 npm에 재게시해 로컬·클라우드 VM(`npx -y @kimjinwoo/daytrace@0.2.0 cloud-init ...`) 1줄 실행 흐름을 유지한다. 릴리스 시점에 소스 레포(`superlucky84/daytrace`)를 PUBLIC으로 전환해 기존 `publish.yml` OIDC Trusted Publishing(`--provenance`)을 재등록할지, PRIVATE를 유지하며 `--provenance` 없이 게시할지 최종 확인한다.
  - *근거*: 클라우드 VM과 다중 머신에서 `npx` 한 줄로 즉시 설치·실행하는 기존 장점을 유지하기 위해 사용자가 옵션 A를 선택했다(2026-12-23 확정).
  - *검증 연결*: Phase 10.5 `npm pack`/임시 레지스트리 `npx` 설치 종단 검증 및 M-15.

## Phase 8 장기 보존

- SQLite의 이벤트와 작업 흐름은 만료시키지 않는다. `stats`는 로컬 DB와 WAL·SHM, 캐시·Outbox의 압축 파일 크기, 최근 30일과 직전 30일 이벤트 수를 반환한다. `compact`는 트랜잭션 안에서 FTS5를 재구축하고 별도로 VACUUM을 실행한다.
- `gc`는 세션 활동, 캐시 수정, 로컬 열람, 원격 대화 갱신 후 각각 90일 이상 지나고 개인 저장소의 압축 파일과 일치할 때만 로컬 사본을 삭제한다. 동기화 영수증을 먼저 남긴다. 미전송 및 요약 대기 파일은 제외한다. AI 미설정 시 새 요약 작업을 쌓지 않는다.
- `archive`는 2년 지난 대화의 원격 원본을 UTC 갱신 연도 기준 `archives/YYYY/<sha256>.json.gz`에 저장한다. 재조회 검증 후 원본이 그대로일 때만 기존 경로에 gzip JSON 포인터(`archive_version=1`, year, digest, provider, session_id)를 쓴다. 충돌 시 최신 원본을 유지한다. 복원 시 참조는 한 번만 따라가며 해시와 세션을 확인한다. Git 이력은 유지된다.
- 예약 유지 관리는 선택 사항이다. 성공한 예약 수집 후 24시간마다 작업별 최대 25건을 원격 확인한다. SQLite에 순회 위치와 보관한 세션 시점을 기록한다. 수동 실행은 제한을 두지 않는다.

## Phase 8.1 에이전트 자동 관리
Codex, Claude Code, Antigravity의 공통 스킬은 허용된 종료 작업에서 `capture --maintenance --json`(Phase 9 이전: `capture --root . --maintenance --json`)을 호출한다. v0.1.6부터는 자동 수집이 없는 환경에서만 호출한다(9.8). CLI는 동기화 성공 후 같은 DAYTRACE_HOME에서 예약 실행과 완료 기록을 공유한다. archive와 gc는 각각 24시간, compact는 UTC 달력 월을 기준으로 한다. 실패한 작업은 완료를 기록하지 않는다. 세션 수집을 제외한 실행은 자동 관리도 생략한다.

## v0.1.1 npm 배포

DC-08에 따라 빌드된 dist와 bin을 npm에 배포한다. bootstrap과 skill install은 실행 패키지 버전을 읽어 각 명령을 npx -y @kimjinwoo/daytrace@VERSION 형식으로 생성한다. 새 VM은 환경 초기화 시 bootstrap을 호출한다.

## v0.1.2 배포 계약

- `agents help`는 공통 절차를 텍스트와 JSON으로 출력한다. 저장소와 계정은 사용자 설정에서 결정한다. 예시 문자열은 기본값으로 사용하지 않는다.
- `publish.yml`은 vMAJOR.MINOR.PATCH 태그와 패키지 버전, main 포함 여부를 검사한다. 빌드 작업은 읽기 전용이며 게시 작업에만 id-token 쓰기 권한을 준다. 게시 작업은 전달받은 tarball을 그대로 공개하며 장기 npm 토큰을 저장하지 않는다.

## v0.1.3 최초 수집

`bootstrap --root DIR --capture`는 인증과 가져오기가 성공한 뒤 명시한 폴더에 capture를 적용한다. 기존 제한을 자동 완화하지 않는다. `--offline`과 함께 사용할 수 없다. macOS의 `--schedule 10m`은 해당 폴더와 수집 옵션으로 사용자 LaunchAgent 하나를 설치하거나 갱신한다. 재부팅 후 로그인할 때 자동 로드된다.

## Phase 8.2 수집 범위

capture에서 구조화된 작업 경로와 파일 경로가 원래 대상에 직접 연결된 경우만 추가한다. 추가 대상은 설정에 등록된 personal/full Git 루트여야 한다. 추가 범위를 AI 요약, 체크포인트의 전송 범위로 사용하지 않는다. 분리된 작업 흐름에는 저장소 ID, Git 브랜치, 커밋 제목 및 문서 위치만 포함한다. Phase 9부터 혼합 대화는 연결이 성립하면(모든 경로가 등록된 personal/full 저장소로 해석되고 시작 저장소를 포함) 차단하지 않고 시작 저장소의 대화로 업로드한다. 판정에서 중립으로 취급하는 경로(Phase 9.6)는 빼고 본다. 연결이 성립하지 않으면 이전처럼 `blocked:` 표시로 로컬에만 남긴다. 로그 없는 환경에서는 capture --root DIR --related-root OTHER로 같은 검사를 거친다.

## Phase 9 한 번 설정 자동 수집과 수집 품질 (v0.1.4)

### 9.1 설정 진입점
- `setup --store OWNER/REPO [--store-account LOGIN] [--personal DIR]... [--every 10m] [--no-schedule] [--no-hooks] [--no-agents|--agents] [--offline] [--ai-provider NAME] [--create-private]`
  - 실행 위치와 무관하다. DIR은 절대경로로 바꿔 `personal`/`full`로 등록한다. 기존 루트는 유지하고 추가만 하며, 이미 제한된 루트(`init --profile work`·`--policy`로 지정)는 완화하지 않는다. 첫 실행에 루트가 하나도 없으면 거부한다. 요약 전용 루트는 `setup`에서 받지 않는다(대화가 남지 않아 실익이 작음, 2026-12-20 사용자 판단).
  - 순서: 설정 저장 → 스킬 설치 → Claude Code 훅 설치 → (오프라인이 아니면) 원격 연결·가져오기 → 등록된 모든 루트 첫 수집 → macOS LaunchAgent 설치. 원격 실패·오프라인이면 첫 수집 대신 로컬 `scan`으로 색인만 만들고(다음 수집이 업로드), 원격 실패는 `remote_unavailable`·종료 코드 1로 보고한다. 설정·스킬·훅·예약은 남는다.
  - `--no-agents`는 `config.no_agents = true`로 남아 이후 무인 수집(훅·LaunchAgent)도 세션을 제외한다. 해제는 `--agents`로만 한다(루트 추가 재실행이 세션 업로드를 켜지 않게).
  - 같은 `DAYTRACE_HOME`이 다른 저장소에 묶여 있으면 `store_mismatch`로 거부한다. macOS가 아니면 예약 대신 `{installed:false, reason}`을 반환한다.
  - LaunchAgent는 `capture --scheduled --maintenance`만 실행하고 `--root`를 넣지 않는다. 실행 시점에 `config.json`의 루트를 읽으므로 루트 추가가 예약을 덮어쓰지 않는다. `RunAtLoad`로 로그인 직후 1회 실행하고 `StandardOutPath`/`StandardErrorPath`를 `$DAYTRACE_HOME/logs/launchd.log`로 둔다. 기존 `schedule install`은 같은 형식으로 동작한다.
- `cloud-init --store OWNER/REPO [--store-account LOGIN] [--root DIR] [--no-hooks]`
  - 루트 결정: `--root` → 현재 폴더가 Git 저장소 안이면 그 최상위의 상위 폴더 → 현재 폴더. 시작 스크립트는 체크아웃을 담은 폴더에서 실행되므로 보통 세 번째 경우다. 루트는 `personal`/`full`로 등록한다(이미 등록된 루트의 제한 정책은 완화하지 않는다).
  - `config.env = 'cloud'`를 기록해 시작 스크립트 단계의 환경변수와 무관하게 클라우드 머신 ID·정책을 유지한다.
  - 스킬과 훅을 설치하고 원격 연결·맥락 가져오기를 최선 노력으로 시도한다. 첫 수집은 하지 않는다. 시작 스크립트 결과는 환경 스냅샷으로 재사용될 수 있으므로 `cloud-init`은 머신 ID를 만들지 않고, 각 세션의 첫 수집(훅)이 자기 `cloud-YYYYMMDD-xxxx` ID를 만든다. 원격 실패는 `warnings`로 보고하고 종료 코드 0을 반환한다(시작 스크립트 실패가 세션 시작을 막지 않게). 인자 오류는 종료 코드 1이다. 파일 시스템 루트(`/`)는 감시 루트로 받지 않는다.
  - 실패 안내에는 비공개 저장소를 환경 설정의 저장소 목록에 추가하라는 힌트를 포함한다.
- 환경 판정: `DAYTRACE_ENV` → `CODESPACES`·`CLOUD_SHELL`·`ANTIGRAVITY_REMOTE`·`CONTAINER_ID`·`CLAUDE_CODE_REMOTE` → `config.env` 순.

### 9.2 Claude Code 훅과 백그라운드 수집
- 설치 위치: `$CLAUDE_CONFIG_DIR/settings.json` 또는 `~/.claude/settings.json`. 기존 JSON에 `hooks.Stop`, `hooks.SessionEnd` 항목을 병합한다. 명령 문자열에 `daytrace-hook` 표식이 있는 항목만 교체하므로 반복 실행해도 하나만 남는다. 파일이 올바른 JSON이 아니면 수정하지 않고 경고한다. 임시 파일 후 rename으로 쓴다.
- 훅 명령: `DAYTRACE_HOME='<home>' '<node>' '<안정 CLI>' hook stop|session-end # daytrace-hook`. 안정 CLI는 npx 캐시(`_npx`) 안에서 실행될 때 `$DAYTRACE_HOME/runtime/<version>/`에 복사한 패키지다(LaunchAgent와 공유). 그 외 설치(전역·로컬 개발)는 실행 중인 CLI 경로를 그대로 쓴다.
- `hook stop|session-end`는 데이터베이스 코드를 읽지 않는 가벼운 진입점이다. stdin은 읽지 않는다. `capture.dirty`에 표식을 남기고, 살아 있는 수집 잠금이 없으면 분리된 작업자(`hook run` → `capture --hook --maintenance`)를 띄우고 즉시 0으로 끝난다. 출력은 없고 실패도 로그에만 남긴다.
- 작업자: `$DAYTRACE_HOME/capture.lock`을 `O_EXCL`로 잡는다(pid·시각 기록, 죽은 pid 또는 30분 경과는 회수). `dirty`가 있는 동안 반복하되, 직전 시작(`capture.last`) 후 최소 간격(기본 60초, `DAYTRACE_HOOK_INTERVAL`초)이 지나기를 기다린 뒤 `dirty`를 지우고 등록된 모든 루트에 `capture --hook --maintenance`를 실행한다. `session-end`는 대기 없이 실행한다. 최대 5회 반복 후 종료한다(잠금 해제 직후 새 표식이 있으면 다시 잡는다). 출력은 `$DAYTRACE_HOME/logs/capture.log`(1MB 초과 시 `.1`로 교체)에 남긴다. LaunchAgent 로그 `logs/launchd.log`도 예약 실행 시작 때 같은 기준으로 교체한다.
- 무인 수집(`--hook`, `--scheduled`)은 등록 루트가 없으면 실패하고, AI 요약을 강제하지 않는다.
- 모든 `capture`(동기화 단계)는 `$DAYTRACE_HOME/last-capture.json`에 `{at, ok, trigger(manual|scheduled|hook|setup), error?, outbox, repos, sessions}`를 기록한다. `doctor`는 이 값과 환경, 머신 ID, 등록 루트, `no_agents`, 훅 설치 이벤트, LaunchAgent 설치 여부(macOS 외 `{supported:false}`)를 보여 주고, 클라우드에서 원격 연결이 실패하면 저장소를 환경의 저장소 목록에 추가하라는 `hint`를 붙인다.

### 9.3 수집 범위와 스킬 명령
- `capture`·`scan`에 `--root`가 없으면 등록된 모든 루트가 범위다(등록 루트가 없으면 현재 폴더). 스킬은 자동 수집이 없는 환경에서만 `capture --maintenance --json`·`capture --no-agents --json`을, 체크포인트가 스캔을 요구할 때만 `scan --no-agents --json`을 사용하고(9.8), 설정이 없으면 로컬은 `setup`, 클라우드는 `cloud-init`을 안내한다. `--root .`는 `--related-root`처럼 명시 범위가 필요할 때만 쓴다.
- `scan`·`capture`·`setup`·`cloud-init`·`init`·`bootstrap`은 허용 옵션 목록 밖의 인자를 `invalid_argument`로 거부한다.

### 9.4 요약 필드 분리와 검색 문맥
- Workstream 선택 필드: `summary_rank`(0 Git 기계 문구, 1 에이전트 응답·요청, 2 AI 요약·체크포인트), `summary_at`, `state_note`, `state_at`, `status_at`, `commits[]`(`sha`, `subject`, `at`, 최신 20개), `files[]`(`path`, `at`, 최신 40개), `prompts[]`(`text`, `at`, 최신 5개).
- Git 수집기는 `state_note`·`state_at`·`status`·`status_at`과 순위 0 `summary`를 쓴다. 체크포인트는 `status_at`을 갱신해도 `state_at`은 바꾸지 않으므로 이후 Git 상태 문구가 계속 반영된다. 순위가 높은 요약은 순위 0 문구로 바뀌지 않는다. 체크포인트와 AI 요약은 순위 2, 에이전트 세션 요약은 순위 1이다. 세션 요약은 세션 제목 → 첫 요청 → 마지막 응답 순으로 고르고, 세션 제목이 이미 작업 흐름 제목이면 첫 요청을 쓴다(v0.1.6, 9.8). 첫 요청은 작업을 설명하는 첫 요청이다(9.8의 맥락 조회 요청 제외).
- Claude Code 로그의 `ai-title`(또는 `summary`) 레코드를 세션 작업 흐름 제목에 사용하고 커서 메타에 보관한다. 세션 작업 흐름에는 저장소 기준 상대 경로의 변경 파일과 첫 요청 문장을 담는다.
- 동기화: `summary-only`는 `files`·`prompts`를 제거하고 `commits`는 커밋 제목만 유지한다. `local-only`는 기존처럼 전송하지 않는다.
- SQLite: `workstreams.context_text` 열과 FTS `context_text` 열을 추가한다. `meta.fts_schema = 2`가 없으면 FTS 테이블을 다시 만들고 전체를 재색인한다.

### 9.5 브랜치 추적 안정화
- 브랜치 레코드 `last_seen_at`은 스캔 시각이 아니라 `max(head 커밋 시각, 최초 관찰 시각)`이다. 기본 브랜치 작업 흐름도 스캔 시각 대신 Git·문서 시각을 쓴다. 변화가 없는 스캔은 카탈로그를 바꾸지 않는다.
- 삭제 판정은 로컬 기본 브랜치와 `origin/<default>`를 함께 사용한다.

### 9.6 판정에서 빼는 경로 (중립 경로)
대화가 로컬에만 남는 경계는 실제 프로젝트 저장소로 좁힌다. 아래 경로는 세션의 저장소 판정과 연결 판정에서 제외한다. 단, 등록된 루트 중 제한된 루트(`work` 프로필이거나 `full`이 아닌 정책) 안의 경로는 중립이 아니다.
- Git 체크아웃 안에 있지 않은 경로: 홈의 설정 파일(`~/.zshrc`, `~/.tmux.conf`), `/etc`, `/opt`, 전역 패키지·캐시, 등록 루트 바로 아래의 메모 파일, 임시 파일.
- 홈 폴더 자체가 Git 저장소인 dotfiles 구성(체크아웃 루트가 홈이거나 그 상위).
- 홈의 숨김 폴더 안 체크아웃: `~/.config/nvim`, `~/.tmux/plugins/*`, `~/.vim/pack/*` 등 도구 설정·플러그인.
- 등록 루트 밖의 OS 임시 폴더(`os.tmpdir()`, `/tmp`) 안 체크아웃: 참고용 임시 복제.
- 이미 스캔된 저장소 경로(`machine_paths`)는 항상 저장소로 본다.
남는 차단 사유는 (1) 등록되지 않은 일반 프로젝트 체크아웃(예: `~/src/other`, 로컬만 해당), (2) 제한된 루트, (3) 시작 저장소가 바뀐 경우다.

**클라우드 자동 추가 (cloud adoption)**: 환경이 `cloud`이고 세션을 읽는 `capture`이면, 세션 경로 중 이미 스캔된 저장소도 중립 경로도 아닌 경로를 담은 Git 체크아웃을 그 자리에서 `personal`/`full` 루트로 추가한다. 이때 임시 폴더 복제 규칙은 적용하지 않는다(임시 폴더의 체크아웃도 추가). 추가 절차: 심볼릭 링크·제한된 루트 안·이미 제한 정책이 있는 저장소는 거부 → `scanGitRepo`(최근 커밋 최대 15개) → 수집 범위·연결 후보·정책 계산용 루트 목록에 넣음 → `config.json` 루트로 저장해 이후 수집(훅)이 계속 포함. 결과는 `capture` 응답의 `adopted`에 남는다. 로컬 환경에서는 하지 않는다. 중립 경로만 남아 아직 어느 저장소도 가리키지 않는 단계(예: 홈에서 시작한 대화)는 차단 표시를 남기지 않고, `unmapped:local`을 시작 저장소(`origin:`)로 기록하지 않는다. 이후 등록된 저장소로 들어가면 그 저장소의 대화가 된다. 이전 판정으로 이미 남은 `blocked:` 표시는 유지한다.

### 9.7 알려진 제약
- 훅은 Claude Code만 지원한다. Codex·Antigravity는 스킬 지시(`capture`)와 macOS LaunchAgent가 수집한다.
- 로컬 반복 수집은 macOS LaunchAgent만 지원한다. Linux·Windows 로컬은 Claude Code 훅과 수동 `capture`에 의존한다.
- 클라우드 훅은 Claude Code가 세션 시작 때 사용자 설정(`~/.claude/settings.json`)을 읽는다는 전제에 기대므로 `doctor`의 `hooks`·`last_capture`로 확인한다. 세션이 끝나기 직전의 마지막 응답은 최소 간격 때문에 최대 60초 늦게 수집될 수 있다(세션 종료 훅은 즉시 실행).
- 에이전트가 직접 실행한 `capture`와 훅 작업자가 겹칠 수 있다. SQLite `busy_timeout`과 원격 SHA 잠금이 충돌을 처리한다.
- 이전 버전에서 `blocked:`로 표시된 혼합 세션은 표시가 유지되어 계속 로컬에만 남는다.

### 9.8 필요할 때만 조회 (v0.1.6, RQ-19)
- 스킬 설명(에이전트가 스킬을 고르는 기준)은 이전 작업 질문, 인수인계 메모 요청, 훅 없는 임시 VM 종료 직전으로 한정하고 한국어 예시 문장을 넣는다. 파일·버그가 분명한 평소 작업은 대상이 아니라고 적는다. 설명은 YAML 일반 문자열로 쓰므로 `: `를 넣지 않는다.
- 스킬 본문의 순서: 자동 수집이라 평소에는 실행하지 않음 → 기록은 힌트이며 현재 작업 폴더가 우선 → 질문을 받으면 `recall`(주제)·`recent`(하던 일, `--repo`·`--days`로 좁힘) → `show` → 필요할 때만 `--transcript` → 요청 시 `checkpoint` → 자동 수집이 없을 때만 `capture` → 오류·설정 안내.
- 시작 시 맥락 자동 주입(세션 시작 훅)은 넣지 않는다. 같은 브랜치일 때만 1~2줄 안내하는 방식도 검토했으나, 잘못된 기록이 끼어들 여지를 없애는 쪽을 택했다.
- `agents help`의 3~5단계도 같은 기준으로 맞춘다. `test/setup.test.ts`가 두 문구를 함께 확인한다.
- 세션 요약 선택 순서는 9.4에 적었다. 작업 중(예약 수집) 수집돼도 "확인해 보겠습니다" 같은 문장이 요약이 되지 않는다.
- 맥락 조회 요청: 슬래시 명령·명령 출력 래퍼(`<command-name>`, `<local-command-`, `Caveat:`)이거나, `ctxbin`·`ctxloc`·`daytrace`와 조회 낱말(load, restore, pull, context, 맥락, 컨텍스트, 불러, 조회, 가져와/가져오, 복원)이 함께 있는 문장. 도구 이름만 있는 "ctxbin 파서 버그 고쳐줘"는 작업 요청이다. 수집기 세 곳은 지금까지의 첫 요청이 맥락 조회이거나 6자 미만이면 다음 요청으로 바꾼다(커서에 저장된 값도 같다). 맥락 조회로 보이는 세션 제목은 요약에 쓰지 않고, 맥락 조회 요청과 그런 제목은 검색용 `prompts`에도 넣지 않는다.

---

## Phase 10 — 단일 저장소 E2E 전체 암호화와 체감 핵심 개선 (v0.2.0)

### 10.1 E2E 암호화 프로토콜 및 키 관리 (`RQ-20`, `RQ-21`, `DC-15`, `DC-16`)

#### 암호화 포맷 (`src/core/crypto.ts`)
- 외부 라이브러리 없이 Node.js 내장 `node:crypto`만 사용한다(`DC-08` 제로 네이티브 유지).
- 마스터 키(`masterKey`, 32바이트)에서 `HKDF-SHA256`으로 용도별 하위 키 3종을 파생한다:
  - `encKey` (`info = "daytrace-v2-enc"`): 페이로드 `AES-256-GCM` 암호화 키 (32바이트)
  - `pathKey` (`info = "daytrace-v2-path"`): 원격 경로 익명화용 `HMAC-SHA256` 키 (32바이트)
  - `verifyKey` (`info = "daytrace-v2-verify"`): 저장소 헤더 `key_fingerprint` 검증용 키 (32바이트)
- 암호문 봉투(binary envelope, `.enc` 파일):
  - `magic` (4바이트: `"DT2E"`) + `version` (1바이트: `0x01`) + `iv` (12바이트 CSPRNG 난수) + `authTag` (16바이트) + `ciphertext` (`gzip(plaintext)`를 `AES-256-GCM` 암호화)
  - **AAD(Additional Authenticated Data)**: `utf8("daytrace:v2:" + remotePath)`를 AAD로 바인딩해, 원격 저장소 내 다른 경로의 `.enc` 파일과 바꿔치기(swap/replay)하는 변조를 복호화 시 즉시 거부한다.
- **키 검증(`store.json`)**:
  - 저장소 루트에 최소 평문 헤더 `store.json`만 둔다:
    ```json
    {
      "schema_version": 2,
      "encryption": "aes-256-gcm-v1",
      "kdf": "hkdf-sha256",
      "key_fingerprint": "<hex(HMAC-SHA256(verifyKey, store_repo_lowercase))>",
      "store_id": "<32hex, 헤더를 만들 때마다 새로 뽑는 난수>"
    }
    ```
  - 동기화 시작 시 `store.json`의 `key_fingerprint`를 로컬 키와 대조해, 잘못된 키로 접근하면 즉시 `key_mismatch` 오류를 반환하고 어떤 쓰기도 수행하지 않는다.
  - 기존 평문 v1 저장소(`manifest.json` 또는 `workstreams.json` 존재, `store.json` 미존재)를 감지하면 `store_version_mismatch`로 즉시 중단한다(평문·암호문 혼용 금지).
  - `store.json` 옆에 v1 평문 파일이 다시 생긴 경우(구버전 클라이언트가 쓴 경우)도 트리 목록에서 발견 즉시 `store_version_mismatch`로 멈춘다.
  - `store.json`은 빈 저장소에 **첫 암호문을 쓰기 직전**에 만든다. 올릴 것이 없으면 PUT은 0회다. 두 머신이 서로 다른 키로 동시에 시작하면 나중 쪽이 409/422 뒤 헤더를 다시 읽고 `key_mismatch`로 멈춘다.
  - `store.json`만 지워지고 `.enc`가 남아 있으면 `manifest.enc` 또는 `catalog.enc`를 현재 키로 열어 본 뒤, 열릴 때만 헤더를 복구한다. 열리지 않으면 `key_mismatch`다.
  - **저장소 재생성 감지(`store_id`)**: 저장소가 비어 있거나 `store.json`이 이 컴퓨터가 마지막으로 확인한 것과 다르면, 로컬 DB의 전송 영수증(`sent:`, `sentstat:`, `pulled:`, `archived:`)을 버리고 모두 다시 확인한다. 같은 이름으로 저장소를 지웠다 다시 만들면 예전 영수증 때문에 업로드가 생략되기 때문이다. 빈 저장소를 만나는 것은 첫 컴퓨터뿐이고 키와 이름이 같으면 나머지 필드도 같으므로, 두 번째 이후 컴퓨터는 `store_id`로만 알 수 있다. 원격에 이미 같은 내용이 있으면 다시 쓰지 않는다. 로컬 사본이 이미 정리된 대화는 다시 올릴 수 없으므로 그 영수증만 남긴다.
  - 확인한 헤더는 동기화가 도중에 실패해도 기록한다. 다음 실행이 이미 올린 대화를 처음부터 다시 확인하지 않게 하기 위해서다. `store_id`는 비밀도 인증 값도 아니며, 누가 바꿔도 각 컴퓨터가 한 번 더 확인할 뿐이다.
- **평문 쓰기 차단**: `Remote.update`가 PUT 직전에 `store.json`이거나 `DT2E` 봉투인 `.enc` 파일인지 검사하고, 아니면 `plaintext_refused`로 거부한다. 호출하는 쪽의 실수와 무관한 마지막 방어선이다.
- **오류 코드** (`--json`의 `error`, 종료 코드 1): `encryption_key_missing`(키 없음 또는 Keychain 잠김), `invalid_key`(형식 오류), `insecure_key_file`(`store.key` 권한), `key_mismatch`, `store_version_mismatch`, `decrypt_failed`(변조·손상), `plaintext_refused`. 키 오류로 멈춘 `sync`·`capture`도 기존 원격 장애와 같이 Outbox에 보류하고 종료 코드 1을 낸다.

#### 키 저장 및 CLI (`src/core/keychain.ts`, `DC-16` 확정)
- 키 해석 우선순위:
  1. `DAYTRACE_KEY` 환경변수 (클라우드 VM·CI·테스트용; 값 검증 실패 시 즉시 오류)
  2. macOS Keychain (`/usr/bin/security find-generic-password -s io.daytrace.store-key -a <store_repo> -w`; `launchd` 및 Claude Code 훅에서 사용자 로그인 세션 키체인으로 무입력 자동 접근). `<store_repo>`는 `key_fingerprint`와 같이 소문자로 맞춘다. 종료 코드 44만 "키 없음"이고, 잠김·거부·시간 초과는 "확인 불가"로 구분한다.
  3. 비-macOS 로컬 폴백: `$DAYTRACE_HOME/store.key` (`0600` 권한 검사; 그룹/타인 읽기 가능 시 거부. POSIX 권한이 없는 Windows는 검사를 건너뛴다)
- 저장할 때는 `security -i`의 **표준입력**으로 `add-generic-password` 명령을 넘긴다. `-w <키>`를 프로세스 인자로 주면 저장하는 동안 `ps`에 키가 보인다. 저장 후 다시 읽어 같은 값인지 확인한다.
- `DAYTRACE_KEY`는 daytrace가 실행하는 `gh`와 AI CLI에 전달하지 않는다. 복구 키(`dtk1_…`) 문자열은 마스킹 규칙에 추가해, 에이전트 대화에 섞여도 로컬 캐시·DB·원격에 저장되지 않게 한다.
- 키 관리 명령:
  - `daytrace key init [--store OWNER/REPO]`: 32바이트 랜덤 키 생성 → 로컬 저장소(macOS Keychain 등)에 저장 → 표준출력으로 1줄 복구 키(`dtk1_...`)를 **최초 1회만** 표시하고 비밀번호 관리자 백업 안내(안내문은 표준오류). 이미 키가 있거나, 원격 저장소가 다른 키로 초기화돼 있거나, Keychain을 확인할 수 없으면 덮어쓰지 않고 거부한다. `--json`에는 키 대신 `key export` 안내만 낸다.
  - `daytrace key unlock [--store OWNER/REPO]`: stdin 또는 대화형 프롬프트(에코 비활성)로 복구 키를 받아 저장(명령행 인자로 키 전달 금지 — 셸 히스토리·`ps` 노출 방지. 거부 메시지에도 받은 인자를 되풀이하지 않는다). 원격에 접근할 수 있으면 저장 전에 `key_fingerprint`를 대조해 다른 키는 저장하지 않고, 접근할 수 없으면 저장한 뒤 미확인(`verified: false`)임을 알린다.
  - `daytrace key verify`: 현재 저장된 키와 원격 `store.json`의 `key_fingerprint` 일치 여부 확인(키 원문 출력 없음).
  - `daytrace key export`: 명시적 사용자 실행 시에만 복구 키 1줄 출력(`--json` 및 `doctor`에는 절대 포함하지 않음).
- **평문 업로드 금지 불변식**: `sync`·`capture` 실행 시 키가 없거나 Keychain 잠금 상태면 원격 PUT을 일절 시도하지 않고, 이벤트를 로컬 Outbox에 보류하며 `encryption_key_missing` 경고를 반환한다.

### 10.2 암호화 원격 저장소 레이아웃 (`RQ-20`, `DC-15`)

```text
<user>/daytrace-store/
  ├─ store.json                          # 최소 평문 헤더 (schema_version: 2, encryption, kdf, key_fingerprint, store_id)
  ├─ manifest.enc                        # 암호화된 머신 목록 및 메타
  ├─ catalog.enc                         # 암호화된 Workstream 카탈로그 (gzip + AES-256-GCM)
  ├─ events/
  │   └─ <hmac16(machine_id)>/
  │       └─ <YYYY-MM>.enc               # 암호화된 머신별·월별 Append-only 이벤트 JSONL
  ├─ blobs/
  │   └─ <hmac32(transcript_ref)>.enc    # 암호화된 Tier 2 정제 대화 (세션 ID·프로바이더명 완전 은닉)
  ├─ archives/
  │   └─ <YYYY>/
  │       └─ <hmac32(digest)>.enc        # 암호화된 2년 경과 연도별 아카이브
  └─ config/
      └─ <hmac32("config:" + 이름)>.enc   # `skill install --publish`를 명시했을 때만: 이동용 설정·스킬 사본
```

- **`config/` 추가 이유 (2026-12-23 구현 중 확인)**: 기존 `skill install --publish`는 `config/settings.json`과 `skills/<agent>/SKILL.md`를 평문으로 올리고, `bootstrap`·`setup`이 이 설정을 읽었다. 그대로 두면 RQ-20과 M-16(`store.json` 외에는 `.enc`만 존재)에 어긋난다. 명시적 옵션인 기능은 유지하되 다른 페이로드와 같이 암호화한다. 원격 스킬은 번들 템플릿과 같을 때만 쓰였으므로 내려받지 않고 항상 번들 템플릿을 설치한다.
- **페이로드 원문**: 봉투가 `gzip`을 맡으므로 대화 원문은 `.json.gz`가 아니라 JSON 바이트다. 아카이브 `digest`와 `gc`의 로컬·원격 비교도 이 JSON 바이트를 기준으로 한다.
- **변경 판정**: IV가 매번 달라 암호문은 항상 달라진다. "변경 없음"은 복호화한 원문으로 판정하고, `pulled:` 영수증에는 실제로 쓴 암호문의 Git blob SHA를 기록한다. 검증을 마친 `store.json`의 SHA도 기억해 유휴 동기화의 요청 수를 늘리지 않는다.

- **메타데이터 은닉**:
  - `gh api` PUT 커밋 메시지는 파일명을 넣지 않고 고정 문자열 `'Sync'`만 사용한다(커밋 히스토리에서도 파일·레포·머신 정보 노출 차단).
  - `machine_id`는 `HMAC-SHA256(pathKey, "machine:" + machine_id)` 앞 16hex로, `transcript_ref`는 `HMAC-SHA256(pathKey, "transcript:" + transcript_ref)` 앞 32hex로 결정론적 매핑한다.
  - 결정론적 경로 덕분에 기존 Phase 9의 **`git/trees` 유휴 동기화 최적화(변경 없을 때 PUT 0회)**, **SHA 낙관적 잠금(409/422 복호화→멱등 병합→재암호화 재시도)**, **단건 Lazy Fetch**가 모두 그대로 유지된다.
- **새 머신 복구 시 본문 선택 복원 (`sync --with-transcripts`)**:
  - 기본 `sync` / 클라우드 냉기동은 기존처럼 `catalog.enc` + 최근 3개월 `events/*.enc`만 가져온다(냉기동 성능 유지).
  - 새 맥북 세팅이나 포맷 복구 직후 대화 본문 FTS까지 바로 쓰고 싶을 때는 `daytrace sync --with-transcripts [--days 30]`으로 최근 N일치 암호화 `blobs/*.enc`만 내려받아 복호화 후 로컬 캐시·본문 FTS에 자동 색인한다.

### 10.3 대화 본문 FTS5 로컬 색인 및 통합 Recall (`RQ-22`, `DC-17`)

#### 로컬 SQLite 스키마 확장 (`src/store/db.ts`, `fts_schema = 3`)
- 로컬 SQLite에만 아래 테이블을 추가한다(원격 동기화 대상 아님 — 로컬 캐시 및 수집된 `DistilledTranscript`에서 자동 파생):
  ```sql
  CREATE TABLE IF NOT EXISTS transcript_sessions (
    session_pk INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    branch TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(provider, session_id)
  );
  CREATE TABLE IF NOT EXISTS transcript_turns (
    turn_pk INTEGER PRIMARY KEY,          -- session_pk * 1000 + 정제 대화 안의 순번
    role TEXT NOT NULL,
    ts TEXT,
    content TEXT NOT NULL,                -- user/assistant 텍스트, tool_call은 도구 이름
    target TEXT NOT NULL                  -- tool_call의 대상 경로·명령
  );
  CREATE VIEW IF NOT EXISTS transcript_turns_text AS
    SELECT turn_pk, content || char(10) AS content, target || char(10) AS target FROM transcript_turns;
  CREATE VIRTUAL TABLE IF NOT EXISTS transcript_turns_fts USING fts5(
    content, target, content='transcript_turns_text', content_rowid='turn_pk', tokenize='trigram'
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS transcript_terms USING fts5vocab(transcript_turns_fts, 'row');
  ```
- **구조를 정한 이유 (2026-12-24 구현 중 측정)**:
  - 본문을 색인에 다시 저장하지 않도록 FTS가 뷰를 참조한다(external content). `compact`는 FTS5의 `rebuild`로 재구축한다.
  - 2글자 토큰은 trigram으로 찾을 수 없다. `LIKE`는 대화 전체를 읽어 5만 턴에서 토큰당 약 15ms가 걸리고 턴 수에 비례해 늘어난다. 대신 `transcript_terms`에서 그 두 글자로 시작하는 trigram을 모아 `MATCH`한다(같은 조건 약 0.3ms, 결과 동일). 문장 끝의 두 글자도 trigram이 되도록 뷰가 줄바꿈 하나를 덧붙인다. 카드 검색(`workstreams`)은 행이 적어 `LIKE`를 유지한다.
  - 대화는 최근 400턴만 남는 이동 창이라 순번이 밀린다. 순번은 "현재 정제 대화 안의 위치"로 정의하고, 저장할 때 앞에서부터 같은 행은 두고 달라진 지점부터 바꾼다. 색인은 항상 로컬 캐시 사본과 같은 내용이다.
  - `workstream_id`는 저장하지 않고 검색할 때 `session_links`로 찾는다. 세션이 다른 Workstream으로 묶이면 저장한 값이 틀려지기 때문이다.
- **색인 시점**:
  1. `scanAgentLogs`가 `DistilledTranscript`를 저장/갱신할 때 카드·커서와 같은 트랜잭션에서 색인한다.
  2. `showTranscript`(Lazy Fetch) 또는 `sync --with-transcripts`로 원격에서 정제 대화를 내려받아 복호화할 때도 자동 색인한다.
  3. `compact` 실행 시 `workstreams_fts`와 함께 `transcript_turns_fts`도 재구축한다.
  4. `gc`가 로컬 `.json.gz` 사본을 정리하면 색인도 함께 지운다. 정리된 대화는 카드로만 검색되며, `show --transcript` 등으로 복원하면 다시 색인된다.
  5. 이전 버전의 DB를 처음 열었을 때는 이미 있는 로컬 사본을 다음 수집(`scanAgentLogs`)이 한 번 색인한다.
- **통합 Recall 점수화 및 스니펫 반환 (`src/store/search.ts`, `src/store/turns.ts`, `src/ai/commands.ts`)**:
  - `expandSearchTokens`(한국어 조사 스트리핑)의 토큰을 카드와 본문 양쪽에 적용한다. "저번에", "어디였지", "고쳤지"처럼 찾는 대상을 말하지 않는 낱말은 다른 토큰이 있을 때 뺀다. 대화 본문에는 이런 말이 많아 순위를 흐린다.
  - 본문에서 매칭된 세션을 `session_links`로 Workstream에 모아 기존 카드 점수에 더한다. 토큰마다 `ln(1 + 전체 세션 수 / 매칭 세션 수)`를 더하므로, 드문 키워드 하나가 흔한 낱말 여러 개보다 앞선다. 카드의 토큰당 가산점(2.5)에도 카드 기준 희소도를 곱한다. 고정 점수로 두면 모든 카드에 있는 낱말 두 개가 본문의 드문 키워드를 이긴다. 2글자 토큰은 카드에서 bm25 점수를 받지 못하므로 희소도를 따로 더해, 제목에 있는 작업이 대화에서 스치듯 언급한 작업보다 앞서게 한다.
  - 각 매칭 Workstream마다 상위 **1~3개 대화 스니펫**(`snippets`)을 반환한다:
    - 매칭 턴의 `provider`, `session_id`, `role`, `ts`, 키워드 중심 발췌(최대 240자). 매칭 턴이 80자보다 짧으면 인접 턴 1개를 `context`로 붙인다.
    - 해당 Workstream의 최근 변경 파일(`files`, 최대 8개), 최근 커밋(`commits`, 최대 5개), 브랜치 상태를 함께 출력한다.
  - **백그라운드 AI 비의존**: `ai_provider`가 `none`이거나 미설정이어도 `recall`은 위 스니펫 + 변경 파일·커밋·브랜치를 즉시 반환하며, 에이전트 스킬은 이 결과를 직접 읽어 사용자에게 답변한다. `--ai-query`로 모델에 보내는 후보 카드에는 스니펫을 넣지 않는다.

### 10.4 `branches` 및 `trace` CLI 인터페이스 (`RQ-23`, `DC-18`)

| 명령 | 용도 및 옵션 |
| --- | --- |
| `daytrace branches [질의]` | `[--repo R] [--all] [--days N(기본 30)] [--state active\|merged\|deleted\|all] [--json]` — 최근 작업한 브랜치 목록을 최신 활동순으로 출력. |
| `daytrace trace <파일경로>` | `[--repo R] [--limit N(기본 10)] [--json]` — 파일을 변경·참조한 커밋, 대화, 작업을 최신순으로 출력. |
| `daytrace key init\|unlock\|verify\|export` | E2E 암호화 마스터 키 생성·잠금 해제·검증·복구 키 출력. |

두 명령 모두 로컬 기록만 읽는다. `--pull`과 `--fast`는 `recent`와 같다. `--repo`는 전체 `repo_id` 또는 끝부분(`shop`, `demo/shop`)을 받는다.

**`branches`**
- 기록된 카드에 이 컴퓨터 클론들의 현재 Git 상태를 겹쳐 보여 준다. 마지막 수집 뒤에 만들거나 지운 브랜치도 바로 맞게 나온다. Git은 읽기만 하고(`GIT_OPTIONAL_LOCKS=0`) 클론마다 0.9초를 넘기면 그 항목을 `null`로 둔다. 응답 시간의 대부분이 Git 실행이므로, 브랜치 목록은 ref 파일을 직접 읽고 마지막 스캔에서 본 커밋과 모두 같으면 Git을 부르지 않는다. 형식을 모르는 ref 저장소(reftable 등)나 새 커밋이 있으면 `git for-each-ref`를 쓴다.
- 각 행: `repo_id`, `local_path`, `branch`, `state`(`active`/`merged_deleted`/`deleted_unmerged`), `current`(체크아웃됨), `dirty`(커밋 전 변경, 체크아웃되지 않았거나 이 컴퓨터에 없으면 `null`), `last_activity_at`, `commit`, `summary`, `workstream_id`.
- `last_activity_at`은 브랜치 고유 커밋, 커밋 전 파일의 수정 시각, 대화 중 가장 늦은 때다. 고유 커밋이 없는 새 브랜치는 마지막 체크아웃 시각을 쓴다. 기반 커밋을 그 브랜치의 커밋으로 보여 주지 않는다.
- 기본 출력: 활성 브랜치 전체와 최근 30일의 머지·삭제 브랜치. 기본 브랜치(`main` 등)는 최근 30일에 활동했거나 커밋 전 변경이 있을 때만 넣는다. `--days`를 직접 주면 모든 상태에 적용하고 `--all`은 기간 제한을 없앤다. `--state merged`는 `merged_deleted`, `deleted`는 `deleted_unmerged`다.
- 질의의 모든 낱말이 브랜치명·레포명·제목·요약·커밋·첫 요청·대화 본문 중 어딘가에 있어야 한다. 대화 본문으로만 맞은 행에는 근거 발췌문 1건을 붙인다(최신 20행까지).

**`trace`**
- 경로는 현재 디렉터리 기준으로 풀고, 기록이 없으면 끝부분이 같은 파일을 찾는다(최대 5개 파일). 현재 저장소에 그런 파일이 있으면 다른 저장소의 같은 이름은 넣지 않는다.
- 항목은 세 가지다. `commit`은 클론의 `git log`에서 읽고, 파일이 추가된 커밋의 이름 변경을 따라가 이전 이름의 기록도 잇는다. `git log --follow`는 내용이 비슷한 다른 파일의 복사까지 따라가므로 쓰지 않는다. `session`은 그 파일을 대상으로 도구를 쓰거나 본문에서 언급한 대화다. `workstream`은 위 둘로 드러나지 않은 작업이다(다른 컴퓨터의 기록 등).
- 대화는 턴이 아니라 **요청 단위**로 보여 준다. 파일을 고친 턴의 바로 앞뒤는 대개 다른 도구 호출이라 이유가 드러나지 않는다. 그 작업을 시킨 사용자 요청과, 파일을 언급한 답변(없으면 그 요청의 마지막 답변)을 짝지어 대화마다 최대 3건을 낸다.
- `changed`는 파일을 고친 도구 호출이 있으면 `true`, 읽거나 언급만 했으면 `false`, 대화 사본이 없어 알 수 없으면 `null`이다. 한도를 넘으면 `false`부터 뺀다.
- `Workstream.files`에는 에이전트가 읽기만 한 파일도 들어 있다. 화면에는 "변경"이라고 쓰지 않는다.

- **스킬 안내 연동 (`src/skills/install.ts`, `src/skills/guide.ts`)**:
  - RQ-19("수집은 자동, 조회는 필요할 때만") 원칙은 그대로 유지한다.
  - 사용자가 *"저번에 작업하던 브랜치 뭐였지?"* → `daytrace branches`, *"이 파일 왜 이렇게 바꿨지?"* → `daytrace trace <파일>`, *"저번에 real-deploy-guard 어떻게 짰지?"* → `daytrace recall "real-deploy-guard"` 순으로 도구 선택 가이드를 추가한다.

### 10.5 `repo_policies` fail-closed 및 다중 클론 안전성 (`RQ-24`, `DC-18`)

v0.1.6까지는 저장소마다 경로와 정책을 하나만 기억했다. 같은 저장소를 여러 곳에 클론하면 마지막에 스캔한 클론이 앞의 기록을 덮어써 세 가지가 틀어졌다(2026-12-24 재현).
1. `local-only` 클론이 있어도 저장소 정책이 `full`이 된다.
2. 다른 클론에 살아 있는 브랜치가 `deleted_unmerged`로 기록된다.
3. 마지막 클론이 아닌 곳에서 한 대화가 "여러 저장소를 오간 대화"로 오인되어 로컬에만 남는다.

- **클론 기록**: `repo_clones(machine_id, repo_id, local_path, profile, policy, pinned, updated_at)`에 클론마다 한 행을 둔다. `policy`는 등록 폴더가 정한 값이고 스캔마다 갱신한다. `pinned`는 명령줄 `--policy`·`--profile`로 준 제한이다. 기존 DB는 `machine_paths`와 `repo_policies`에서 한 번 채운다. 폴더가 사라진 클론은 제한이 없을 때만 지운다.
- **저장소 정책 = 모든 클론 중 가장 엄격한 값**(`local-only > summary-only > full`). 스캔 전에 클론을 모두 기록하므로 순서와 무관하다. `setRepoPolicy()`를 직접 불러도 기존 값보다 완화되지 않는다. `effectivePolicies()`는 여기에 모든 클론의 등록 폴더 정책과 호스트 규칙을 더해 가장 엄격한 값을 쓴다.
- **완화하는 방법은 둘뿐이다.**
  - 등록 폴더의 정책을 바꾸고 다시 스캔한다(`init --root DIR --policy full`).
  - `scan|capture --root DIR --policy P --force-policy`: 그 폴더 저장소들의 `pinned`와, 폴더가 없어졌거나 등록에서 빠진 클론의 제한을 지운다. 현재 등록 폴더의 정책과 호스트 규칙은 그대로 이긴다.
  - `--force-policy` 없는 `--policy`·`--profile`은 등록된 정책을 조일 수만 있고, 다음 자동 수집에서도 유지된다.
- **remote host 규칙(`config.json`)**: `host_policies?: Record<string, SyncPolicy>`(예: `{ "jlab.example.com": "local-only" }`)와 `default_unknown_host_policy?: SyncPolicy`.
  - 키는 호스트 또는 `호스트/그룹`이며 `/` 경계로 비교하고 대소문자를 구분하지 않는다. 여러 키가 맞으면 가장 엄격한 값을 쓴다. 원격이 없는 저장소는 `local`로 지정한다. `default_unknown_host_policy`는 어느 키에도 맞지 않는 저장소에 적용한다.
  - 규칙은 조일 수만 있다. `full`이라고 써도 폴더의 제한은 풀리지 않는다. 저장하지 않고 매번 계산하므로 규칙을 지우면 바로 풀린다. 단, 이미 수집된 이벤트의 정책 표시는 남는다.
  - 값이 잘못됐거나 키가 URL·포트·와일드카드면 무시하지 않고 `invalid_config`로 멈춘다. 조용히 넘기면 막으려던 저장소가 올라간다.
  - 아직 스캔하지 않은 저장소를 연결(`--related-root`, 세션 연결)하거나 클라우드에서 자동 추가할 때, 다른 컴퓨터에서 받은 카드를 다시 올릴 때도 적용한다.
  - (참고) E2E 전체 암호화가 활성화된 v2 store에서는 사용자가 원하면 `jlab` 호스트도 암호화 `full`로 둘 수 있고, 원격에서 완전히 빼려면 `local-only`로 강제한다.
- **브랜치 상태**: 한 클론에 없는 브랜치라도 다른 클론에 있으면 삭제로 판정하지 않는다. 모든 클론에서 사라졌을 때, 마지막으로 그 브랜치가 있던 클론에서 머지 여부를 판정한다.
- **대화의 저장소 판정**: 모든 클론 경로를 쓴다. 등록된 `personal`/`full` 폴더 안의 어느 클론에서 한 대화든 저장소 정책이 `full`이면 업로드 대상이다(Phase 9 계약). 이미 `blocked:`로 표시된 대화는 그대로 로컬에 남긴다.

### 10.6 알려진 제약 및 운영 주의사항
- **복구 키 분실**: E2E 암호화 특성상 복구 키(`dtk1_...`)를 분실하고 모든 로컬 기기(Keychain 포함)를 잃으면 원격 `daytrace-store`의 데이터는 영구적으로 복호화할 수 없다.
- **로컬 SQLite 평문성**: E2E 암호화는 원격 저장소 전송·보관 구간을 보호한다. 로컬 디스크 보호는 macOS FileVault 및 파일 권한(`0600`/`0700`)에 의존한다.
- **사내 보안 규정**: E2E 암호화는 외부 유출 시 내용 해독을 기술적으로 차단하지만, 사내 규정상 암호문의 외부 개인 계정 저장 허용 여부는 사용자 판단 영역이다. 필요 시 `host_policies`로 특정 사내 호스트를 즉시 `local-only`로 전환할 수 있다.

### DC-20. 저장 공간 관측 및 정리 (RQ-26)
- 기기별 SQLite에 UTC 날짜별 마지막 관측치를 30일 범위로 유지한다. 로컬 증가량은 WAL 중복을 제외한 SQLite 페이지와 압축 파일 합계로 계산한다. 원격은 GitHub 저장소 정보의 size를 KiB로 해석한다. 관측 간격 24시간 이상이면 순증가율을 선형 외삽한다.
- config.json의 retention은 transcript_cache_days(기본 90), max_local_size_mb, warning_size_mb, remote_warning_size_mb를 받는다. 용량은 1 MiB 단위다. 상한은 정리 목표로, 최근 하루와 기존 GC 보호 조건을 지킨다.

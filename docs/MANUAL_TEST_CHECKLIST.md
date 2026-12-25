# daytrace — 수동 검증 체크리스트

- 상태: v0.1.0~v0.1.6 실사용 중단 후 **Phase 10(v0.2.0) 수동 검증 항목(`M-15`~`M-20`) 추가** (실환경 검증 대기)
- 갱신일: 2026-12-25
- 기준 문서: [요구사항 문서](REQUIREMENTS.md), [설계 문서](DESIGN.md), [구현 계획](IMPLEMENT.md)

## 1. 사용 방법

- 각 항목은 릴리스 후 실제 로컬 환경(macOS) 및 클라우드 에이전트 환경(Linux 원격 VM)에서 수행하는 수동 인수 기준이다.
- 자동화 테스트(단위·모킹·합성 픽스처)의 통과를 수동 검증 완료로 대체하지 않는다.
- 검증 시 실제 실행 환경(OS, Node 버전, `gh` 계정, 검증 커밋 SHA)과 결과를 기록한다.

## 2. 설치·초기화 및 진단

### M-01. 크로스 플랫폼 제로-빌드 실행 확인 (`RQ-16`, `DC-01`, `DC-08`)
- **사전 조건**: Node 22.13 이상(권장 Node 24 LTS)이 설치된 macOS 로컬 머신 및 Linux 클라우드 VM.
- **절차**: 전역 CLI가 없는 빈 폴더에서 `npx @kimjinwoo/daytrace --version` 및 `npx @kimjinwoo/daytrace --help`를 각각 실행한다. `npx -y @kimjinwoo/daytrace bootstrap --store OWNER/daytrace-store --store-account LOGIN --offline`으로 설치한 세 스킬의 버전 고정 명령을 확인한다. 공개 npm 검증은 모의 레지스트리 테스트와 구분한다.
- **합격 기준**: 네이티브 C++ 컴파일 과정 없이 즉시 실행되고, 명령 목록과 버전이 출력되며 종료 코드 0을 반환한다.

### M-02. 초기 설정 및 진단 (`RQ-09`, `DC-03`, `DC-14`)
- **사전 조건**: `gh auth status`로 로그인된 로컬 머신.
- **절차**: `daytrace init` 실행 후 워크스페이스 루트·보안 프로필(`personal`=`full`, `work`=`summary-only` 기본)을 선택하고, `<user>/daytrace-store` 생성 확인에 동의한 뒤 `daytrace doctor`를 실행한다. 또한 미초기화 상태에서 `daytrace scan`/`recall` 실행 시 무확인 저장소 생성이 일어나지 않음을 확인한다.
- **합격 기준**: 원격 Private Repo 생성 전 명시적 확인을 거치며, `doctor`에서 로그인 계정·원격 저장소 연결·3대장 로그 경로·Outbox 0건이 모두 정상 표시된다.

## 3. 비침습 수집 및 삭제 브랜치 추적

### M-03. 삭제된 피처 브랜치 사후 행방 복원 (`RQ-02`, `RQ-03`, `RQ-14`)
- **사전 조건**: 테스트용 Git 저장소와 `docs/DESIGN.md` 등 `docatlas` 문서가 존재한다.
- **절차**:
  1. `feat/sample-retry` 브랜치를 만들고 코드 및 `docs/DESIGN.md`를 수정·커밋한 뒤 `daytrace scan` 실행.
  2. 해당 브랜치를 `main`에 머지(일반 머지 및 squash 머지 각각)한 뒤 `git branch -D feat/sample-retry`로 브랜치 삭제.
  3. 다시 `daytrace scan` 실행 후 `daytrace recall "sample retry"` 조회.
- **합격 기준**: 삭제된 브랜치명(`feat/sample-retry`), 머지 후 삭제 상태(`merged_deleted`), 머지 커밋/PR 정보, 당시 수정한 `docs/DESIGN.md` 경로가 정확히 출력된다. 대상 저장소에 git hook이나 추적 파일이 추가되지 않았음을 `git status` 및 `.git/hooks`로 확인한다.

### M-04. 에이전트 3대장 네이티브 로그 자동 수집 (`RQ-05`, `DC-02`)
- **사전 조건**: `wmux` 관제탑에 초대하지 않은 일반 터미널/IDE에서 Claude Code, Codex CLI, Antigravity 세션을 각각 1회 이상 실행한다.
- **절차**: `daytrace scan` 실행 후 `daytrace recent`로 최근 세션을 확인한다.
- **합격 기준**: 세 도구의 세션이 별도 수동 등록 없이 모두 수집되고, 각 세션의 `cwd`에 해당하는 저장소·브랜치에 정확히 매핑된다.

### M-05. `wmux` 선택적 보강 및 미설치 독립 동작 (`RQ-06`, `DC-02`)
- **사전 조건**: (A) `wmux` 관제탑을 사용한 세션이 있는 맥, (B) `wmux`가 전혀 없는 머신 또는 클라우드 VM.
- **절차**: 두 환경에서 각각 `daytrace scan` 및 `daytrace recent`를 실행한다.
- **합격 기준**: (A)에서는 관제탑 이름/협업 묶음이 보강 표시되고, (B)에서는 오류나 경고 없이 정상 동작한다.

### M-06. macOS `launchd` 주기 수집 및 비침습 확인 (`RQ-02`, `RQ-14`, `DC-07`)
- **사전 조건**: macOS 로컬 머신.
- **절차**: 주기 실행 에이전트 등록 후 새 커밋을 만들고 1주기 대기한 뒤 `daytrace recent`를 확인한다. 이후 등록 해제 명령을 실행한다.
- **합격 기준**: 수동 `scan` 없이도 새 커밋이 자동 반영되며, 해제 후 잔여 상주 프로세스가 남지 않는다.

## 4. 멀티 머신 · 클라우드 동기화 및 권한 경계

### M-07. 환경변수 0개 `gh api` 원격 동기화 (`RQ-07`, `RQ-09`, `DC-03`, `DC-11`)
- **사전 조건**: 별도의 `daytrace` 전용 환경변수나 외부 KV 토큰을 설정하지 않은 로컬 맥 2대(또는 서로 다른 경로의 워크스페이스 2개).
- **절차**: 머신 A(`/path/a/repo`)에서 작업 후 `daytrace sync`, 머신 B(`/path/b/repo`)에서 `daytrace sync` 후 `daytrace recall`을 실행한다.
- **합격 기준**: 환경변수 추가 및 원격 전체 clone 없이 `gh api`로 동기화되며, 머신 B에서 머신 A의 작업 맥락을 조회할 때 머신 B의 로컬 경로(`/path/b/repo`)로 자동 변환해 안내한다.

### M-08. 동시 작업 시 무충돌 Append-only 병합 및 `workstreams.json` 낙관적 잠금 (`RQ-15`, `DC-06`, `DC-12`)
- **사전 조건**: 머신 A와 머신 B가 모두 같은 시점에 서로 다른 작업을 수행한다.
- **절차**: 양쪽에서 각각 `daytrace scan` 후 순차 및 교차로 `daytrace sync`를 2회 실행한다.
- **합격 기준**: 충돌 오류나 이벤트 유실·중복 없이 양쪽 머신 모두 두 작업의 타임라인을 동일하게 표시한다.

### M-09. 임시 클라우드 VM 작업 보존 및 로컬 Lazy Transcript 열람 (`RQ-07`, `RQ-08`, `DC-04`, `DC-07`)
- **사전 조건**: `daytrace-store`가 연결된 Linux 클라우드 VM과 로컬 맥.
- **절차**:
  1. 클라우드 VM에서 `daytrace recall`로 로컬 맥의 최근 작업을 조회한다.
  2. 클라우드 VM에서 새 작업을 수행하고 `daytrace capture`로 Tier 1 + Tier 2 정제 대화를 업로드한다.
  3. 로컬 맥에서 `daytrace sync` 후 `daytrace show <workstream-id> --transcript`를 실행한다.
- **합격 기준**: 클라우드 VM에서 로컬 맥 작업을 바로 조회할 수 있고, VM 종료 후에도 로컬 맥에서 클라우드 작업의 요약과 정제 대화(파일 전체 덤프 제외, 질문·결정·변경 파일 요약 포함)를 Lazy Fetch로 열람할 수 있다.

### M-10. 샌드박스 권한 차단 및 계정 불일치 경고 + Outbox 복구 (`RQ-09`, `DC-05`)
- **사전 조건**: `daytrace-store` 접근 권한이 없는 클라우드 세션 또는 다른 GitHub 계정으로 전환된 테스트 환경.
- **절차**: `daytrace capture` 실행 후 출력 메시지와 Outbox 상태를 확인한다. 이후 정상 권한을 부여하고 `daytrace sync`를 재실행한다.
- **합격 기준**: 권한 우회를 시도하지 않으며, 현재 `gh` 계정·대상 저장소·원인을 명확히 경고하고 로컬 Outbox에 이벤트를 보류한다. 권한 복구 후 `sync` 시 보류된 이벤트가 유실 없이 원격에 반영된다.

## 5. AI Recall · 글로벌 스킬 · 성능 · 보안

### M-11. 글로벌 스킬을 통한 에이전트 자율 Recall (`RQ-04`, `RQ-11`, `RQ-12`, `DC-09`)
- **사전 조건**: Claude Code · Codex · Antigravity에 `daytrace` 글로벌 스킬 설치 완료.
- **절차**: 저장소명·브랜치명을 직접 말하지 않고 *"저번주에 결제 쪽 손대던 문서 어디였지?"*처럼 모호하게 질문한다.
- **합격 기준**: 에이전트가 자율적으로 `daytrace recall`을 호출해 정확한 저장소 경로, 브랜치 상태, `docatlas` 문서 위치를 찾아 안내한다.

### M-12. 대량 누적 데이터 검색 및 클라우드 냉기동 체감 성능 (`RQ-10`, `DC-04`)
- **사전 조건**: Phase 6 합성 벤치마크 기준 1년 이상 분량(이벤트 10,000건+, Workstream 400건+, 가상 원본 로그 1GB+)이 적재된 상태.
- **절차**: 한글 조사 변형 포함 자연어 질의로 `daytrace recall --fast` 및 증분 `daytrace scan` 실행 시간을 측정하고, 새 클라우드 VM에서 초기 pull 시 내려받는 파일 목록을 확인한다.
- **합격 기준**: 로컬 FTS5 검색이 50ms 이내, 변경 없는 증분 스캔이 1초 이내이며, 클라우드 초기 pull 시 Tier 2 `.json.gz` 아카이브를 일괄 다운로드하지 않는다.

### M-13. 회사 보안 프로필(`work`=`summary-only` 기본) 및 시크릿 마스킹 검증 (`RQ-13`, `DC-10`)
- **사전 조건**: `local-only`, `summary-only`(`work` 기본), `full`(`personal` 기본) 프로필이 각각 지정된 테스트 저장소 3개와, 테스트용 가짜 토큰 문자열(`ghp_TEST...`, `sk-TEST...`)이 포함된 합성 세션 로그.
- **절차**: `daytrace scan && daytrace sync` 실행 후 원격 `daytrace-store` 저장소 내용을 직접 검사한다.
- **합격 기준**:
  - `local-only` 저장소의 이벤트·문서는 원격에 전혀 올라가지 않는다.
  - `summary-only` 저장소는 Tier 1 요약만 올라가고 Tier 2 대화 아카이브는 올라가지 않는다.
  - Tier 3 날것 `.jsonl`과 가짜 토큰 문자열은 원격 어떤 파일에도 포함되지 않는다.

### M-14. 브리핑 및 주간 리포트 실용성 확인 (`RQ-12`)
- **사전 조건**: 최근 7일간 2개 이상 저장소의 작업 기록이 누적된 상태.
- **절차**: `daytrace brief` 및 `daytrace report --since 7d --format standup` / `--format weekly`를 실행한다.
- **합격 기준**: 진행 중 작업, 미완료 항목, 완료·머지된 작업이 저장소별로 읽기 쉽게 구분되어 출력된다.

## Phase 8 장기 보존 실환경 점검

별도 DAYTRACE_HOME과 테스트용 비공개 저장소에서 모든 클라이언트를 업데이트한 뒤 진행한다.

- [ ] 2년 이상 지난 합성 세션을 동기화하고 `stats`, `archive --dry-run`, `gc --dry-run`으로 대상을 확인한다. 원격 커밋과 캐시 파일이 그대로인지 확인한다.
- [ ] `archive`와 `gc` 실행 후 다른 기기에서 같은 ID로 `show ID --transcript`를 실행한다. 복원 후 오프라인 조회를 반복한다.
- [ ] 미전송·요약 대기·제한된 세션이 남는지 확인하고 `compact` 전후 검색 결과와 Outbox를 비교한다.
- [ ] macOS에서 `schedule install --maintenance`로 등록 후 하루 동안 중복 실행 여부를 확인한다. 옵션 없이 재등록해 자동 정리를 끈다.

## Phase 8.1 에이전트 자동 관리
- [ ] 격리된 저장소에서 세 에이전트의 설치된 스킬로 종료 캡처를 실행한다. 같은 DAYTRACE_HOME에서 당일 반복 실행 시 관리 작업이 중복되지 않는지 확인한다.
- [ ] 동기화 실패와 관리 실패를 구분해 보고하는지, 다음 성공한 캡처에서 실패한 작업이 다시 시도되는지 확인한다.


## v0.1.0 배포 후 검증 순서

자동 검증은 Linux의 격리된 홈 3개와 모의 GitHub로 수행했다. 아래 실사용 항목은 모두 미실시 상태다. 업무 자료를 사용하기 전에 공개 가능한 합성 로그와 별도 비공개 저장소로 검증한다.

1. M-01·02·07·10·13에서 설치와 개인 계정 고정, 권한 오류, 정책 차단을 확인한다.
2. M-03·04·05·06·11에서 실제 에이전트별 기록과 체크포인트, macOS 예약 수집을 확인한다.
3. M-08·09에서 다른 기기와 클라우드 간 복원, 위 Phase 8·8.1 절차에서 장기 보관과 재시도를 확인한다.
4. M-12·14에서 누적 기록 검색 지연과 보고서 품질을 기록한다.

## v0.1.2

- [ ] npm에서 publish.yml의 신뢰 관계를 확인하고 main의 패키지 버전과 일치하는 태그를 푸시한다.
- [ ] 게시 후 빈 환경에서 `npx -y @kimjinwoo/daytrace agents help`와 JSON 출력을 확인한다. 설치나 업로드가 발생하지 않아야 한다.

## v0.1.3

- [ ] 새 VM에서 체크아웃 후 시작 스크립트로 최초 수집하고, 작업 종료 시 새 체크포인트가 전송되는지 확인한다.
- [ ] macOS에서 --schedule 10m으로 최초 수집 후 재부팅하고 사용자 로그인 뒤 대상 경로와 수집 주기를 확인한다.

## Phase 8.2

- [ ] 등록된 개인 저장소 두 개를 한 세션에서 변경하고 시작 저장소에서 capture한다. 두 번째 기기에서 두 이름으로 recall하고 show로 브랜치·문서 위치를 확인한다.
- [ ] 로그가 없는 VM에서 --related-root를 사용한다. 미등록·회사·제한 저장소는 거부되고 혼합 대화 원문과 무관한 세션은 전송되지 않는지 확인한다.

## Phase 9 한 번 설정 자동 수집 (v0.1.4)

자동 검증은 Linux 임시 홈과 모의 GitHub로 수행한다. 아래 항목은 실제 환경에서 확인한다.

- [ ] **로컬 macOS**: 아무 폴더에서 `npx -y @kimjinwoo/daytrace setup --store OWNER/daytrace-store --store-account LOGIN --personal ~/dev`를 실행한다. `doctor --json`에 루트, 훅, LaunchAgent, `last_capture.ok=true`가 보이는지 확인한다.
- [ ] 다른 폴더에서 `setup ... --personal ~/side`를 다시 실행한 뒤 `~/Library/LaunchAgents/io.daytrace.capture.plist`에 `--root`가 없고 세 루트 모두 다음 주기에 수집되는지 확인한다.
- [ ] 재부팅 후 로그인만 하고 1분 안에 `$DAYTRACE_HOME/logs/launchd.log`와 `doctor`의 `last_capture.trigger=scheduled`를 확인한다.
- [ ] Claude Code에서 두 저장소를 오가며 대화하고 응답이 끝난 뒤 1~2분 안에 `last_capture.trigger=hook`과 `recall`로 두 저장소 커밋 제목이 검색되는지 확인한다. 응답 지연이나 훅 오류 표시가 없어야 한다.
- [ ] **클라우드(Claude Code on the web)**: 환경 설정의 Setup script에 `npx -y @kimjinwoo/daytrace@0.1.4 cloud-init --store OWNER/daytrace-store --store-account LOGIN`을 넣고, 저장소 목록에 작업 저장소 두 개와 `daytrace-store`를 추가한다. 새 대화에서 첫 저장소로 시작해 두 번째 저장소로 옮겨 수정한다.
- [ ] 대화 중 `doctor --json`에서 등록 루트가 체크아웃 상위 폴더이고 `env=cloud`인지 확인한다. 대화를 끝내고 집 맥에서 `recall`로 두 저장소 작업과 `show ID --transcript` 대화를 확인한다.
- [ ] `daytrace-store`를 저장소 목록에서 뺀 환경에서 새 대화가 정상 시작되고(시작 스크립트 성공), `doctor`가 원인과 Outbox 보류 건수를 보여 주는지 확인한다.
- [ ] (기존 설정) `init --profile work`로 제한한 루트의 세션 대화와 파일 경로·요청 문구가 원격 `workstreams.json`과 `transcripts/`에 없는지 확인한다.
- [ ] 한 대화에서 등록 저장소를 고치다가 `~/.tmux.conf`, `~/.config/nvim` 설정과 `/tmp` 임시 파일을 건드린다. 대화가 업로드되는지, 반대로 등록하지 않은 `~/src/other` 저장소를 건드리면 로컬에만 남는지 확인한다.
- [ ] 홈 폴더에서 Claude Code를 시작해 등록 저장소로 이동해 작업한 대화가 그 저장소의 대화로 업로드되는지 확인한다.
- [ ] 클라우드 대화 도중 관련 저장소를 체크아웃 폴더 밖(`~/other`, `/tmp/other`)에 클론해 함께 고친다. 다음 수집 응답의 `adopted`와 `doctor`의 `roots`에 그 경로가 있고, 다른 기기에서 두 저장소의 커밋과 대화가 보이는지 확인한다.
- [ ] 같은 클라우드 환경에서 새 대화 두 개를 연달아 시작하고 각 대화의 `doctor --json`에서 `machine_id`가 서로 다른지 확인한다(시작 스크립트 결과 캐시 대비).
- [ ] 클라우드 대화에서 응답이 끝난 뒤 1~2분 안에 `doctor`의 `last_capture.trigger=hook`이 보이는지 확인한다. 보이지 않으면 `~/.claude/settings.json`의 `# daytrace-hook` 항목과 `~/.local/share/daytrace/logs/capture.log`를 기록한다.
- [ ] `gh`를 아직 설치하지 않았거나 `gh auth logout`한 맥에서 `setup`을 실행한다. 설치·로그인 명령과 "Local setup is done" 안내가 나오는지 확인하고, `gh auth login` 뒤 10분 안에 예약 수집이 밀린 기록을 올리는지(`doctor`의 `last_capture.ok=true`) 확인한다.
- [ ] 클라우드 대화에서 `gh auth status`나 `~/.config/gh` 없이도 `doctor`의 원격 확인이 성공하는지(환경이 넣어 준 토큰 사용) 확인한다.
- [ ] Linux 로컬에서 `setup`이 `scheduled.installed=false`와 이유를 반환하고 Claude Code 훅으로만 수집되는지 확인한다.

### v0.1.6 필요할 때만 조회

- [ ] `setup`(또는 `skill install`)으로 스킬을 갱신한 뒤, Claude Code·Codex·Antigravity에서 "이 파일의 이 버그 고쳐줘"처럼 대상이 분명한 작업을 시킨다. 에이전트가 `daytrace` 명령(`doctor`, `recent`, `scan`, `checkpoint`)을 실행하지 않는지 확인한다.
- [ ] 같은 에이전트에 "저번에 하던 거 어디였지?", "지난주에 왜 이렇게 바꿨더라?"라고 묻는다. 스킬을 골라 `recall` 또는 `recent`와 `show`를 쓰는지 확인한다.
- [ ] 기록과 현재 코드가 다른 상황(기록의 TODO가 이미 해결됨, 기록의 브랜치가 이미 머지됨)에서 에이전트가 Git과 파일로 확인하고 현재 상태를 따르며, 기록이 오래됐다고 알려 주는지 확인한다.
- [ ] 응답 도중 예약 수집이 돈 세션을 `recent`로 볼 때, 요약이 "확인해 보겠습니다" 같은 중간 안내문이 아니라 세션 제목이나 첫 요청인지 확인한다.
- [ ] "ctxbin으로 맥락 불러와줘"로 시작해 실제 작업을 요청한 세션의 요약과 `recall` 결과가 맥락 조회 문장이 아니라 작업 요청인지 확인한다. 평소 ctxbin을 부르는 표현이 이 규칙에 걸리는지도 확인한다.

---

## 6. Phase 10 — 단일 저장소 E2E 전체 암호화 및 체감 핵심 개선 (v0.2.0)

아래 항목은 실환경 검증 대기 중이다. 게시 전에는 검증한 tarball을 별도 디렉터리에 설치해 해당 실행 파일을 사용한다. 게시 후에는 `npx -y @kimjinwoo/daytrace@0.2.0`으로도 확인한다. 아래 `daytrace`는 이 버전의 실행 파일이다. 먼저 `daytrace --version`과 `gh auth status`를 확인한다.

테스트 전용 OS 계정과 빈 비공개 저장소, 합성 프로젝트만 사용한다. `STORE`는 실제 검증용 `OWNER/REPO`, `ROOT`는 합성 프로젝트가 들어 있는 상위 폴더다. `DAYTRACE_HOME`만 바꾸면 macOS 로그인 키체인과 에이전트 로그, 훅, 예약 작업은 여전히 공유된다. 증거에는 키나 대화 원문을 넣지 않는다.

### M-15. macOS Keychain 자동 암·복호화 및 1줄 복구 키 멀티 머신 복원 (`RQ-20`, `RQ-21`, `DC-15`, `DC-16`, `DC-19`)

1. A에서 `DAYTRACE_KEY`가 없는 상태로 `daytrace key init --store "$STORE"`를 실행한다. 출력된 복구 키 한 줄은 비밀번호 관리자에 저장한다.
2. A에서 `daytrace setup --store "$STORE" --personal "$ROOT"`를 실행한다. M-17의 대화를 만든 뒤 예약 수집 또는 훅 실행을 기다린다. `daytrace doctor --json`에서 `key_source=keychain`, 최근 수집 성공과 Outbox 0건을 확인한다.
3. 별도의 기기 B에서 `daytrace key unlock --store "$STORE"`의 숨김 입력에 복구 키 한 줄을 넣는다. 빈 테스트 폴더에서 `daytrace init --store "$STORE" --root "$ROOT"`, `daytrace sync --with-transcripts`를 실행한다. 최근 30일 대화로 M-17~19를 확인한다.
4. VM C에는 복구 키를 비밀 환경변수 `DAYTRACE_KEY`로만 주입한다. `daytrace cloud-init --store "$STORE" --root "$ROOT"` 후 새 세션에서 작업한다. `daytrace capture --json`의 `sync.outbox`가 0이고 `doctor --json`의 키 출처가 `env`인지 확인한다. 세션 ID를 기록하고 테스트 VM을 폐기한 뒤 B에서 `daytrace sync`, `daytrace show "$SESSION_ID" --transcript`로 복원한다.
5. 격리된 테스트 환경에서 형식은 유효하지만 다른 복구 키를 비밀 환경변수로 주입한다. `daytrace key verify --store "$STORE"`와 같은 저장소에 설정된 `daytrace sync`가 `key_mismatch`로 중단되고 원격 HEAD가 그대로인지 확인한다. 정상 키를 덮어쓰지 않는다.

키 재입력 없이 자동 수집되고 B에서 A와 C의 기록이 복원되어야 한다. `doctor --json`, `config.json`, 로그에는 복구 키가 없어야 한다.

### M-16. 원격 저장소 평문 미노출 및 키 미설정 차단 검증 (`RQ-20`, `DC-15`)
- **사전 조건**: 사내 호스트명·가짜 Jira 키·브랜치명·파일 경로·특정 대화 키워드가 포함된 테스트 저장소에서 암호화 `capture`를 완료한 상태.
- **절차**:
  1. GitHub 웹 UI(또는 `gh api`)로 `<user>/daytrace-store`의 파일 목록, 커밋 메시지, 각 `.enc` 파일 원문을 직접 확인한다.
  2. 키가 처음부터 없는 별도 환경에서 `daytrace init --store "$STORE" --root "$ROOT"`로 합성 프로젝트를 등록한다. 새 커밋을 만들고 `daytrace capture`, `daytrace sync`를 실행한다. 전후 원격 HEAD와 `daytrace doctor --json`의 Outbox를 비교한다. 정상 키로 복구한 후 재동기화해 보류분이 한 번만 올라가는지 확인한다.
- **합격 기준**:
  - 원격 저장소 전체 트리에서 `store.json` 외에는 `.enc` 파일만 존재하며, 파일 경로·커밋 메시지(`Sync`)·파일 내용 어디에서도 저장소명·브랜치명·파일명·세션 ID·대화 본문이 평문으로 보이지 않는다.
  - 키가 없는 상태에서는 원격 커밋이 0건이며 로컬 Outbox에 안전 보류되고 `encryption_key_missing` 경고가 출력된다.

### M-17. 대화 본문 FTS5 통합 검색 및 스니펫 반환 (`RQ-22`, `DC-17`)
- **사전 조건**: `ai_provider`를 설정하지 않은 상태에서, 세션 첫 요청이나 커밋 제목에는 없고 **대화 중간 턴에만 등장하는 키워드**(예: `real-deploy-guard`, 한글 조사 변형 포함)로 작업한 세션이 수집된 상태.
- **절차**: `daytrace recall "real-deploy-guard"` 및 본문의 “재시도”를 찾는 `daytrace recall "재시도는"`을 실행한다. B에서도 네트워크 없이 `--fast`로 반복한다.
- **합격 기준**: AI 설정 없이도 해당 Workstream이 상위 결과로 반환되며, 키워드가 포함된 대화 스니펫(앞뒤 문맥)과 함께 실제 수정된 파일·최근 커밋·브랜치 상태가 출력된다.

### M-18. 작업 브랜치 한눈에 보기(`branches`) 메모장 대체 확인 (`RQ-23`, `DC-18`)
- **사전 조건**: 2개 이상 저장소에 활성 브랜치(미커밋 변경 포함)와 최근 머지·삭제된 브랜치가 존재하는 상태.
- **절차**: `daytrace branches`, `daytrace branches <키워드>`, `daytrace branches --all --json`을 실행한다.
- **합격 기준**: 최근 작업한 저장소·브랜치명·상태(`active`/`merged_deleted`/`deleted_unmerged`)·dirty 여부·마지막 커밋 또는 요약이 최신순으로 1초 이내 출력되고, 키워드 필터가 정확히 동작한다. B에 체크아웃이 없는 브랜치는 `dirty: null`이어야 한다.

### M-19. 파일 기준 역추적(`trace`) 실용성 확인 (`RQ-23`, `DC-18`)
- **사전 조건**: 특정 소스 파일을 에이전트와 함께 수정하고 커밋한 이력이 수집된 상태.
- **절차**: A에서 `daytrace trace src/retry.ts`를 실제 수정한 상대 경로로 실행한다. B에서는 같은 경로와 `--repo OWNER/REPO`로 조회한다.
- **합격 기준**: 해당 파일을 변경·참조한 과거 세션의 대화 스니펫, 브랜치, 커밋 제목이 최신순으로 출력되어 변경 이유를 즉시 파악할 수 있다. B에 로컬 클론이 없어도 복원된 세션의 `notes`와 `changed`가 맞는지 확인한다. Git 커밋 이력은 A에서 확인한다.

### M-20. 다중 클론 및 remote host 기반 정책 fail-closed 확인 (`RQ-24`, `DC-18`)
- **사전 조건**: 동일한 원격 저장소를 로컬 두 경로(`~/project/clone-a`, `~/project/clone-b`)에 클론하고, 하나를 `local-only`로 지정하거나 `host_policies`에 해당 호스트를 `local-only`로 설정한 상태.
- **절차**: 최초 동기화 전에 정책을 적용한다. 각 클론을 `daytrace scan --root DIR`로 A→B, B→A 순서로 스캔하고 `daytrace sync`를 실행한다. 원격 파일은 암호화되므로 새 기기에서 복원해 금지한 고유 키워드가 없고 허용한 대조 프로젝트의 키워드는 있는지 검사한다. 폴더 규칙과 호스트 규칙은 각각 새로운 테스트 데이터로 확인한다.
- **합격 기준**: 스캔 순서와 무관하게 해당 `repo_id`는 항상 `local-only`로 유지되며(더 완화된 `full`로 덮어써지지 않음), 원격에 업로드되지 않는다. 한 클론에만 있는 브랜치가 `daytrace branches`에서 `active`로 남는다. `host_policies` 키를 `https://호스트`로 잘못 쓰면 `invalid_config`로 멈춘다.

### M-21. 저장 공간 관리
- stats와 stats --remote의 관측 시각과 용량을 비교한다. 오프라인에서는 마지막 원격 관측 시각을 확인한다. 24시간 이상 간격을 둔 뒤 예측치를 확인한다.
- 합성 데이터의 로컬 상한을 낮추고 gc --dry-run과 실제 gc를 비교한다. 원격과 다른 대화와 미전송 자료가 보존되고, 정리 후에도 상한을 넘으면 경고가 남아야 한다.

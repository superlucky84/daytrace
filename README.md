# daytrace

Codex·Claude Code·Antigravity로 여러 저장소와 컴퓨터를 오가며 하던 일을 다시 찾게 해 주는 개인 작업 기억입니다. Git 활동, 삭제된 브랜치, 문서 위치, 체크포인트와 승인된 에이전트 대화를 **본인의 비공개 GitHub 저장소** 하나에 모읍니다. 올리는 내용은 모두 이 컴퓨터에서 먼저 암호화하므로, GitHub에는 암호문만 남습니다.

[로컬](#1-로컬-컴퓨터--한-번만) · [클라우드](#2-클라우드--환경-설정에-한-번) · [확인](#3-확인) · [찾기](#찾기) · [자동 수집 범위](#자동-수집-범위와-한계) · [이전 버전](#previous-versions-01x)

## 시작하기 (0.2.0 이상)

준비물: Node.js 22.13 이상, `superlucky84`로 로그인된 GitHub CLI(`gh auth login`), 기록을 모을 **비공개** 저장소 `superlucky84/daytrace-store`. 프로젝트는 `~/project` 아래에 있다고 보고 아래 명령을 그대로 붙여 넣으면 됩니다. 저장소가 아직 없으면 로컬 명령 끝에 `--create-private`를 붙여 한 번만 만드세요.

### 1. 로컬 컴퓨터 — 한 번만

먼저 암호화 키를 준비합니다. 키는 macOS 키체인(다른 OS는 본인만 읽을 수 있는 파일)에 저장됩니다.

```sh
# 첫 컴퓨터: 키를 만들고 복구 키(dtk1_…)를 한 번 보여 줍니다
npx -y @kimjinwoo/daytrace@latest key init --store superlucky84/daytrace-store
# 두 번째 컴퓨터부터: 저장해 둔 복구 키를 입력합니다
npx -y @kimjinwoo/daytrace@latest key unlock --store superlucky84/daytrace-store
```

**복구 키는 비밀번호 관리자에 꼭 저장하세요.** 키와 모든 컴퓨터를 함께 잃으면 올린 기록은 누구도 되살릴 수 없습니다. 첫 컴퓨터가 남아 있으면 `key export`로 다시 볼 수 있습니다. 에이전트 대화창에는 붙여 넣지 마세요.

다음은 폴더 등록입니다. 터미널의 **어느 폴더에서 실행해도 됩니다.** 기록할 프로젝트들이 들어 있는 상위 폴더를 지정하세요.

```sh
npx -y @kimjinwoo/daytrace@latest setup --store superlucky84/daytrace-store --store-account superlucky84 --personal ~/project
```

- `--personal DIR`: 그 아래 모든 Git 저장소(4단계 깊이까지)를 대화까지 전체 동기화합니다. 폴더마다 반복할 수 있습니다. 올리면 안 되는 저장소는 이 폴더들 밖에 두세요.
- 하는 일: 폴더 등록 → Codex·Claude Code·Antigravity 스킬 설치 → Claude Code 훅 설치(응답이 끝날 때마다 백그라운드 수집) → 첫 수집·업로드 → macOS면 10분마다와 로그인 직후 자동 수집 예약.
- **재부팅 후에는 할 일이 없습니다.** macOS는 로그인하면 다시 돌고, 에이전트를 열어 둘 필요도 없습니다. 다른 OS는 Claude Code 훅이 수집합니다.
- 폴더를 추가하려면 같은 명령을 `--personal 새폴더`로 다시 실행하세요. 기존 폴더와 제한은 유지됩니다.
- `gh`가 없거나 로그인 전이어도 등록·스킬·훅·예약·로컬 색인은 끝나고, 업로드만 실패하며 원인과 다음 할 일을 알려 줍니다. `brew install gh`(macOS, 그 외는 https://cli.github.com) 후 `gh auth login`으로 `superlucky84` 계정에 한 번 로그인하면, 다음 자동 수집이 밀린 기록을 올립니다. 바로 올리려면 같은 setup 명령을 다시 실행하세요. 로그인은 컴퓨터마다 한 번이고 재부팅 후에도 유지됩니다.
- 대화를 올리지 않으려면 `--no-agents`(Git·문서·체크포인트만, 이후 자동 수집에도 적용, 해제는 `--agents`). 예약 간격은 `--every 30m`, 예약이나 훅이 필요 없으면 `--no-schedule`, `--no-hooks`.

### 2. 클라우드 — 환경 설정에 한 번

Claude Code on the web 기준입니다. 세션 제목 표시줄의 클라우드 환경 메뉴에서 **Edit**를 엽니다.

1. **Setup script**에 다음 한 줄을 넣습니다.

   ```sh
   npx -y @kimjinwoo/daytrace@0.2.0 cloud-init --store superlucky84/daytrace-store --store-account superlucky84
   ```

2. **Repositories**에 `superlucky84/daytrace-store`를 추가하고, 새 세션을 그 저장소가 선택된 상태로 시작합니다. Default 환경에는 이 목록이 없으니 새 환경을 만드세요. 이 저장소에도 Claude GitHub App이 설치되어 있어야 합니다.

3. 환경 변수에 `DAYTRACE_KEY`를 추가하고 값으로 복구 키를 넣습니다. 없으면 수집은 하지만 아무것도 올리지 않습니다. 이 환경을 함께 쓰는 사람은 키를 볼 수 있으니 혼자 쓰는 환경에만 넣으세요.

- 시작 스크립트는 체크아웃들이 들어 있는 폴더에서 실행되고, **그 폴더 전체**를 수집 범위로 등록합니다. 어느 저장소에서 대화를 시작하든, 도중에 다른 저장소로 옮겨 가든 모두 수집합니다.
- 대화 도중 관련 저장소를 그 폴더 밖(`~/other`, `/tmp/other` 등)에 클론해 함께 고쳐도, 대화가 건드린 저장소는 다음 수집 때 자동으로 범위에 추가됩니다. 대화와 그 저장소의 커밋이 모두 올라갑니다.
- 수집은 Claude Code 훅이 응답이 끝날 때마다(최소 60초 간격) 백그라운드에서 하고, 세션이 끝날 때 한 번 더 합니다. 시작 스크립트 시점에 저장소에 접근하지 못해도 실패하지 않으며 세션 안에서 다시 시도합니다.
- 클라우드 세션에서는 `gh auth login`이 필요 없습니다. 새 세션마다 환경이 GitHub 토큰을 넣어 주고, 그 토큰은 세션에 선택된 저장소에만 접근하므로 2번의 저장소 추가가 곧 로그인입니다.
- 버전(`@0.2.0`)을 고정하면 캐시된 환경과 설치된 스킬의 버전이 일치합니다. 새 버전으로 올릴 때 이 숫자만 바꾸세요.
- 다른 클라우드 VM에서는 체크아웃 후 같은 명령을 실행하고, 필요하면 `--root 체크아웃들의_상위폴더`를 붙이세요.

### 3. 확인

```sh
npx -y @kimjinwoo/daytrace@latest doctor
```

`repo`·`login`이 맞는지, `hooks.events`에 `Stop`과 `SessionEnd`가 있는지, `key_configured`와 `last_capture.ok`가 `true`이고 `outbox`가 `0`인지 봅니다. 키가 저장소와 맞는지는 `key verify`로 확인합니다. 클라우드에서 원격 연결이 실패하면 응답의 `hint`를 따르세요. 백그라운드 수집 기록은 `~/.local/share/daytrace/logs/capture.log`(macOS 예약은 `launchd.log`)에 남습니다.

### 찾기

에이전트에게 지난 일을 물을 때만 설치된 스킬이 아래 명령을 씁니다. "이 파일의 이 버그 고쳐줘" 같은 평소 작업에서는 기록을 읽지 않고 현재 코드만 봅니다. 기록은 과거의 힌트라서, 실제 파일·브랜치와 다르면 에이전트가 현재 코드를 우선하도록 안내되어 있습니다. 직접 실행해도 됩니다.

| 궁금한 것 | 명령 |
| --- | --- |
| "작업하던 브랜치 뭐였지?" | `daytrace branches`, 거르려면 `daytrace branches 결제` |
| "이 파일 왜 이렇게 바꿨지?" | `daytrace trace src/pay/retry.ts` |
| "저번에 real-deploy-guard 어떻게 짰지?" | `daytrace recall "real-deploy-guard"` |
| "지난주에 뭐 했지?" | `daytrace recent --days 7` |
| 찾은 작업 자세히 보기 | `daytrace show WORKSTREAM_ID` |
| 결정과 남은 일 남기기 | `daytrace checkpoint "결정과 남은 일"` |

`daytrace`는 `npx -y @kimjinwoo/daytrace@latest`로 바꿔 실행하세요.

- `branches`는 모든 저장소의 브랜치를 최근에 작업한 순서로 보여 줍니다. 커밋하지 않은 변경이 있는지, 머지됐는지, 머지 없이 지웠는지도 나옵니다. 지운 브랜치는 최근 30일치만 나오며 `--days N`이나 `--all`로 넓힙니다.
- `trace`는 파일을 바꾼 커밋과, 그 파일을 고치게 한 요청과 답변을 최신순으로 보여 줍니다. 이름을 바꾼 파일은 이전 이름의 기록까지 잇습니다.
- `recall`은 작업 제목·커밋·파일 경로뿐 아니라 **대화 본문**도 검색하고, 맞은 부분의 발췌문을 함께 보여 줍니다. AI 설정은 필요 없습니다. 새 컴퓨터에서 지난 대화 본문까지 찾으려면 먼저 `daytrace sync --with-transcripts`로 최근 30일치를 받으세요.

### 자동 수집 범위와 한계

| 환경 | 자동 수집 |
| --- | --- |
| macOS 로컬 | 10분마다 + 로그인 직후(launchd), Claude Code 응답마다 |
| Linux·Windows 로컬 | Claude Code 응답마다(훅). 예약 실행은 없습니다 |
| Claude Code 클라우드 | 응답마다 + 세션 종료 시(훅) |
| Codex·Antigravity | 훅이 없어 스킬 지시(`capture`) 또는 macOS 예약으로 수집 |

- 여러 저장소를 오간 대화는 관련 저장소가 **모두 등록된 폴더 안**이면 시작 저장소의 대화로 업로드합니다.
- 작업 중 건드린 저장소 밖 파일은 판정에 쓰지 않습니다: 홈의 설정 파일(`~/.zshrc`, `~/.tmux.conf`), `~/.config/nvim` 같은 숨김 폴더의 설정 저장소, dotfiles 저장소인 홈 폴더, `/etc`·`/opt`·패키지 캐시, `/tmp`의 임시 파일과 임시 복제. 홈 폴더에서 대화를 시작해 저장소로 옮겨 가도 그 저장소의 대화가 됩니다.
- 로컬 컴퓨터에서 대화가 로컬에만 남는 경우는 **등록하지 않은 프로젝트 저장소**(예: `~/src/other`)나 `init --profile work`·`--policy`로 제한한 폴더를 건드렸을 때뿐입니다. 필요하면 `setup --personal 그폴더`로 추가하세요.
- 클라우드에서는 대화가 건드린 저장소를 위치와 관계없이 자동으로 추가하므로 이 경우가 생기지 않습니다(제한한 폴더 제외). 이전 버전에서 로컬에만 남긴 대화는 그대로입니다.
- 커밋하지 않은 변경 내용 자체는 백업하지 않습니다. 임시 VM이 갑자기 사라지면 마지막 응답 이후 기록이 빠질 수 있습니다.
- 정책을 바꿔도 이미 올린 기록은 지워지지 않습니다.

### 올리지 않을 저장소 정하기

- **폴더로:** `daytrace init --root ~/work --policy local-only`. 그 아래 저장소는 이 컴퓨터에만 기록합니다.
- **Git 호스트로:** `~/.local/share/daytrace/config.json`에 규칙을 넣습니다. 어디에 클론하든 적용됩니다.

  ```json
  { "host_policies": { "git.example.com": "local-only" }, "default_unknown_host_policy": "summary-only" }
  ```

  키는 호스트나 `호스트/그룹`입니다. `default_unknown_host_policy`는 어느 키에도 맞지 않는 저장소에 적용하고, 원격이 없는 저장소는 `local`로 지정합니다. 기존 설정은 지우지 말고 두 항목만 추가하세요. 잘못 쓰면 무시하지 않고 명령이 멈춥니다.
- **같은 저장소를 여러 곳에 클론했다면** 가장 엄격한 클론의 정책을 모두가 따릅니다.
- `scan`·`capture`에 준 `--policy`는 더 엄격하게만 바꾸고 다음 자동 수집에도 남습니다. 풀려면 `daytrace scan --root 폴더 --policy full --force-policy`를 실행하세요. 등록한 폴더와 호스트 규칙은 이것으로도 풀리지 않습니다.

### 용량 확인과 자동 정리

`daytrace stats`는 인터넷 연결 없이 로컬 사용량과 마지막 GitHub 관측값을 보여 줍니다. `daytrace stats --remote`는 설정된 비공개 저장소의 크기를 갱신합니다. GitHub 수치는 Git 이력을 포함하고 최신 업로드가 늦게 반영될 수 있습니다. 조회 실패 시 마지막 관측 시각과 경고를 확인하세요. 자동화에는 `--json`을 사용하세요.

`stats`와 성공한 `capture`·`sync`는 이 기기에 날짜별 마지막 관측값을 기록합니다. 최근 30일 안에 24시간 이상 떨어진 표본이 있어야 1년·3년 예상 용량이 나옵니다. 관측 기간의 하루 평균 순증가량이 유지된다고 가정하므로 대량 복원이나 정리 직후에는 오차가 클 수 있습니다.

기존 `~/.local/share/daytrace/config.json`에 아래 `retention` 항목을 추가하면 이 기기의 정리 목표와 경고 기준을 정할 수 있습니다. `DAYTRACE_HOME`을 지정했다면 그 폴더의 설정을 사용합니다.

```json
{
  "retention": {
    "transcript_cache_days": 90,
    "max_local_size_mb": 1024,
    "warning_size_mb": 800,
    "remote_warning_size_mb": 2048
  }
}
```

- 모든 값은 선택 사항이며 양의 정수입니다. 용량 단위는 MiB입니다. 기본 보관 기간은 90일이며, 용량 목표와 경고는 설정한 경우에만 적용합니다. 로컬 경고 기준은 목표 이하여야 합니다.
- `Local`은 SQLite 페이지와 압축 대화 캐시, Outbox 파일을 합한 값으로 정리와 예측에 씁니다. `Disk`는 SQLite 임시 파일(WAL·SHM)까지 포함한 파일 크기 합계입니다. 에이전트 원본 로그와 실행 파일은 제외합니다.
- 목표를 넘으면 최근 24시간 동안 사용하지 않은 대화 중 원격 사본이 동일한 것부터 오래된 순으로 로컬 캐시와 본문 검색 인덱스를 정리합니다. 원격 기록은 유지됩니다. 정리된 본문은 온라인에서 `daytrace show ID --transcript`로 복원할 수 있습니다.
- 미전송·정책 제한·요약 대기 자료와 Git 이력은 남깁니다. 저장을 강제로 차단하지 않으므로 정리 후에도 목표를 넘을 수 있습니다. 원격 기준은 경고에만 쓰입니다.
- `daytrace gc --dry-run`으로 후보를 확인하고 `daytrace gc`로 적용합니다. 미리보기는 DB에서 회수할 페이지를 예측하지 않아 실제보다 후보가 많을 수 있습니다. 목표가 설정되면 일반 `capture`도 동기화 성공 후 하루 한 번 최대 25개를 검사합니다. `--no-agents` 실행은 자동 정리를 건너뜁니다.

## Check the result

```sh
npx -y @kimjinwoo/daytrace --version
npx -y @kimjinwoo/daytrace doctor --json
npx -y @kimjinwoo/daytrace recent --fast --json
```

Check the expected `repo` and `login` in `doctor`, plus `hooks`, `schedule`, `roots` and `last_capture` (`at`, `ok`, `trigger`, `error`, `outbox`). In a capture response, check `repos_scanned`, `sync.outbox` and any `maintenance` errors. A successful upload with no pending items reports `sync.outbox: 0`.

## Agent instructions

Give Codex, Claude Code or Antigravity this instruction with the approved private repository and GitHub login.

> Run `npx -y @kimjinwoo/daytrace agents help` and follow the guide. Reuse my configured store. If setup is needed, use superlucky84/daytrace-store and superlucky84. Do not upload anything until the export policy is clear.

Use `agents help --json` for structured steps. Help works before setup and does not install skills, sign in to GitHub or collect logs. Put the instruction in persistent agent settings to reuse it across environments.

The installed skills pin the npm version that installed them. Refresh them by running `setup` again (cloud: change the version in the setup script). Update all clients before enabling automatic maintenance.

## Sync with a private GitHub store

For the remaining examples, replace the leading `daytrace` with `npx -y @kimjinwoo/daytrace` when using npm. From a source checkout, build with `npm ci && npm run build` and run `node bin/daytrace.js`.

```sh
daytrace init --root ~/project
daytrace doctor
daytrace scan
daytrace sync
daytrace show SESSION_OR_WORKSTREAM_ID --transcript
```

If the store is missing, check the active account and permissions. Only run `daytrace init --root ~/project --create-private` if you want to create `superlucky84/daytrace-store`. A workstream ID selects its most recent session.

The work profile defaults to `summary-only`. Personal defaults to `full`, including distilled conversations. Set `--policy local-only` to exclude a repository. Agent discovery searches the user's agent log directories independently of the Git roots. A session that spans repositories uploads under its starting repository when every repository it touched is a registered personal/full one. Paths outside project checkouts (dotfiles, editor and tmux settings, a home folder kept in Git, hidden tool folders, system and package paths, temp files and temp clones) are ignored for this decision. Sessions that touch an unregistered project checkout or a restricted root stay local. Use `scan --no-agents` to skip collection. Every clone of a repository follows its strictest clone, and `host_policies` in config.json restricts by Git host. Review your policies before the first sync. Policy changes do not erase data already published.

Sync pulls the catalog and three calendar months of events. If access fails, keep the local daytrace data directory and retry `daytrace sync` after restoring access. Pending writes are tracked in SQLite and pending archive copies are held in `outbox/`. Use `--json` for machine-readable output.

## One destination across accounts and fresh VMs

Use Node.js 22.13+ with SQLite enabled, npm and a recent GitHub CLI. Choose a private repository where storing this information is permitted. The examples use the store `superlucky84/daytrace-store`, the GitHub login `superlucky84` and projects under `~/project`.

```sh
daytrace init --store superlucky84/daytrace-store --store-account superlucky84 --root ~/project
daytrace skill install
daytrace doctor
```

With a fixed store, omitting `--store-account` lets an authorized active account access the same destination. Specifying a login uses that account for Daytrace only. Authenticate the selected login separately on each machine. Daytrace never changes the active login or writes a token to settings or skills. A missing credential or denied repository stops sync and leaves pending work in the outbox. There is no fallback destination.

If GitHub authentication is unavailable during setup, install the skills and save the destination for later.

```sh
npx -y @kimjinwoo/daytrace bootstrap --store superlucky84/daytrace-store --store-account superlucky84 --offline
```

This setup-only command skips GitHub requests and collection. npm still needs network access or a cached package. After authentication, use `recent --pull` for context, then follow the capture instructions above. Do not combine `--offline` with `--capture`. Keep credentials in the environment's secret manager. `setup --offline` also works: it registers folders and indexes them locally, and the next capture uploads.

Use `daytrace skill install --publish` to explicitly save encrypted copies of the portable settings and bundled skills. No workspace paths or machine IDs are published by that command. Skills are always installed from the package, never from the store. A preexisting unmanaged local skill is preserved.

Settings are resolved from setup arguments, machine config, the skill installer’s `~/.config/daytrace/settings.json` (or XDG config directory), then `DAYTRACE_STORE`. Without a destination, legacy login discovery applies. To isolate another destination use a separate `DAYTRACE_HOME` and specify the store and account. A global skill is guidance for supported agents. It cannot guarantee an exit hook or access to native session files.

## Recall and checkpoint work

```sh
daytrace recent --days 7 --pull
daytrace branches --state merged --days 14
daytrace trace src/pay/retry.ts --limit 20
daytrace recall "저번에 결제 재시도 손대던 거 어디였지?" --fast
daytrace show WORKSTREAM_ID
daytrace scan --no-agents
daytrace checkpoint "Retry only transient payment failures"
daytrace capture
daytrace brief
daytrace report --since 7d --format standup --json
```

- `recent` accepts `--repo REPO_ID`; `branches` and `trace` also accept the end of an ID, such as `shop`. `recent`, `recall`, `branches` and `trace` refresh the catalog and three months of events on a configured cloud machine. Use `--pull` for an explicit refresh or `--fast` for local search. If refresh fails, output includes a warning and cached results.
- `branches` reads local clones as they are now, so branches created, changed or deleted since the last capture are correct. In JSON, `dirty` is `null` for a branch that is not checked out on this computer.
- `trace` resolves the path from the current folder, then falls back to files whose path ends the same way. In JSON, `changed` is `false` for conversations that only read or mentioned the file and `null` when the conversation is not on this computer.
- `checkpoint` records a redacted note locally. It uses the closest scanned repository containing the current directory. Use `--repo REPO_ID` and optionally `--branch NAME` to select another target. Run capture before a temporary VM is discarded.
- `capture` scans every registered root (or `--root DIR`; the working directory when nothing is registered), processes summaries and syncs the selected repositories. It can publish existing data for those repositories. A scoped upload keeps the outstanding event and catalog IDs for other repositories in the outbox. `capture --no-agents` also excludes agent events, archives and session-derived fields, while retaining independent checkpoint cards from this upload. Standalone `sync` applies the full store's policies. A failed upload leaves pending writes on the current disk.
- `brief` lists active work. `report` accepts `standup`, `weekly` and `retro`. Reports use the last activity time of each workstream. Append `--json` for structured output.

### Local AI

To opt in, run `daytrace setup --ai-provider codex` (or `init --ai-provider codex`). Other choices are `claude`, `antigravity` and `none`. Install and authenticate the corresponding CLI first. Adapters use `codex exec`, `claude -p` or `agy -p` with stdin. Check compatibility with the installed version. The provider may send data to its service. Only opt in where permitted.

Only workstreams with known full policies are eligible for AI. With an AI provider configured, a local scan queues changed distilled sessions until five minutes of inactivity. Manual capture processes pending sessions immediately. Each run attempts up to eight summaries and twelve model calls. Inputs are capped at 16,000 characters. Recall uses local search by default. To explicitly send a redacted query for AI ranking, use `recall "query" --ai-query` inside a registered full-policy repository. If any of the top twelve matches have a restricted policy, ranking stays local. Provider errors leave local results available. JSON responses report fallback reasons and `doctor` includes the most recent diagnostic without prompt content. Use `--fast` to skip AI. Cloud mode uses the agent's explicit checkpoint and local search. Use `DAYTRACE_ENV=cloud` if the VM is not detected automatically.

### Automatic collection

`setup` installs both automatic paths. Use these commands to manage them separately.

- **Claude Code hooks**: `daytrace hook install` merges `Stop` and `SessionEnd` entries into `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) and leaves other hooks untouched. Each hook returns immediately and starts one background capture of all registered roots, at most once a minute; the end of a session runs at once. Invalid JSON in the settings file is reported and never rewritten. Remove the entries marked `# daytrace-hook` to disable them.
- **macOS launchd**: `daytrace schedule install` runs a one-shot capture of all registered roots every ten minutes and once after login. Use `--interval 15m` to select a period from 1 to 1440 minutes and `daytrace schedule uninstall` to remove it. The job relies on the user's GitHub CLI credentials and executable paths. It does not store authentication tokens in the plist.

Both run a copy of the CLI under `DAYTRACE_HOME/runtime/<version>`, so clearing the npx cache does not break them. Run `setup` again after moving Node.js. The skills read Daytrace only when the user asks about earlier work or requests a handoff note; collection needs no agent action. An agent without hooks may not capture before abrupt termination.

## Regression and performance checks

Run `npm run check` from the source checkout. The suite uses synthetic repositories, isolated command-line fixtures and an in-memory GitHub transport. The recovery test deliberately terminates its own SQLite writer subprocess and reopens the database.

Run `npm run bench:phase6` separately with at least 1.2 GiB of free temporary storage. It generates 10,000 events, 400 workstreams and three native JSONL logs containing synthetic tool outputs. It prints initial, unchanged and append scan timings, peak process RSS, Korean FTS latency and bounded recall input size. The benchmark deletes its fixtures on normal completion. See [Phase 6 measurements](docs/evidence/phase6/RESULTS.md).

## Long-term retention

Upgrade **every client** before using `archive` or enabling automatic maintenance. Older clients cannot follow the new archive pointers.

```sh
daytrace stats --remote
daytrace stats --json
daytrace gc --dry-run
daytrace archive --dry-run
```

`stats` reports local database, cache and Outbox sizes in bytes and compares event counts for the last two 30-day periods. Use `--json` for byte counts and `--remote` to refresh GitHub repository size. The local target and projections use SQLite pages plus cache and Outbox files, excluding transient WAL and SHM overhead. Forecasts use net growth across at least 24 hours of observations in the last 30 days. Previews verify remote content and report candidate counts, payload bytes and skip reasons. Remove `--dry-run` to apply either operation. A run can stop after partial progress on a network or integrity error. Fix the error and run it again.

* `gc` evicts local transcript copies after 90 days of inactivity by default, only when the private store has an identical copy. Use `daytrace show ID --transcript` online to restore one. Offline access to evicted conversations requires a previous restore.
* `archive` moves distilled conversations inactive for two years into `archives/YYYY/` in the private store. A verified pointer at the original path preserves lookup by ID. Git history remains intact and remote repository size can grow.
* `compact` rebuilds local full-text search and vacuums SQLite. It requires temporary disk space and can also be run manually while the database is idle.

Maintenance keeps summaries, decisions, checkpoints, Git events, document locations and Outbox data indefinitely. Only known full-policy sessions qualify. Pending uploads and unfinished summaries are protected. New local summary batches are queued only with an AI provider configured.

### Automatic maintenance from an agent

After upgrading all clients, refresh managed skills with `daytrace skill install`. Claude Code hooks and the macOS schedule pass `--maintenance`. Where nothing collects automatically (Codex or Antigravity in a temporary cloud VM), the skills run `daytrace capture --maintenance --json` before the VM closes. No scheduler is required. If session export is disallowed, the skill uses `--no-agents` and skips automatic maintenance. A plain `capture` skips maintenance unless `retention.max_local_size_mb` is set. That setting enables daily GC and allows earlier eviction of verified copies inactive for at least one day, oldest first. The target is best effort. Set `retention.warning_size_mb` and `retention.remote_warning_size_mb` to enable warnings in MiB. Override the normal age with `retention.transcript_cache_days`.

After sync succeeds, archive and gc each check up to 25 eligible remote candidates every 24 hours. Compact runs on the first eligible capture of each UTC calendar month. The CLI shares these timestamps across agents and scheduled runs using the same `DAYTRACE_HOME`. A fresh VM with an empty database has its own schedule. Maintenance covers the local database and known eligible sessions across the store, even when capture targets a single root.

Check the JSON `maintenance` array for per-job errors. Successful sync remains successful when a maintenance job fails. The next eligible capture retries failed jobs. Abrupt termination can delay maintenance until the next capture and a stale lock expires after 30 minutes.

For unattended runs on macOS, `setup` installs `daytrace schedule install --interval 10m --maintenance`, which targets all registered roots. To disable scheduled cleanup, remove the optional storage target and repeat the scheduling command without `--maintenance`. External schedulers (cron, systemd timers) can run `daytrace capture --scheduled --maintenance` with registered workspaces.

## Previous versions (0.1.x)

Versions 0.1.1 to 0.1.6 were withdrawn from npm on 2026-12-22. They stored records unencrypted. Version 0.2.0 refuses to read or write a store they created, so start with an empty private repository and follow the [setup above](#시작하기-020-이상). The local database is kept and upgraded in place.

## Publish from a version tag

Once per npm package, a maintainer with npm 2FA registers the exact workflow filename from an authenticated terminal.

```sh
npx -y npm@11.15.0 trust github @kimjinwoo/daytrace --repo superlucky84/daytrace --file publish.yml --allow-publish
npx -y npm@11.15.0 trust list @kimjinwoo/daytrace
```

Restrict release tag creation and workflow edits to trusted maintainers. The workflow uses GitHub-hosted runners and OIDC. No npm token secret is required. For each new release, update both manifest versions on main and push a matching stable tag. From a clean, up-to-date main checkout:

```sh
npm version patch --no-git-tag-version
git add package.json package-lock.json
git commit -m "Bump npm package version"
git push origin main
tag="v$(node -p 'require("./package.json").version')"
git tag "$tag"
git push origin "$tag"
```

Only the tag push starts `.github/workflows/publish.yml`. It checks main ancestry and version, runs the complete suite, then publishes the tested tarball with provenance. If authentication fails before publication, fix the trust configuration and rerun the failed job in Actions. Published npm versions are immutable.

# daytrace

## Mac 자동 수집 — 최초 한 번만 실행

**npm 0.1.3 이상 필요.** 0.1.2에서는 이 명령으로 최초 수집과 예약이 설정되지 않습니다. [0.1.2 설정 방법](#setup-with-012)

아래는 `superlucky84` 계정용 예시입니다. GitHub CLI 인증을 마친 뒤, 기존 대화를 포함한 기록을 해당 비공개 저장소에 전송해도 되는 프로젝트 폴더에서 **아래 명령 하나만 실행하세요.** 다른 계정에서는 저장소와 로그인 이름을 모두 바꾸세요.

```sh
npx -y @kimjinwoo/daytrace bootstrap \
  --store superlucky84/daytrace-store \
  --store-account superlucky84 \
  --root . --capture --maintenance \
  --schedule 10m
```

Codex·Claude Code·Antigravity 스킬을 설치하고 현재 폴더를 등록해 즉시 수집·동기화합니다. 이후 Mac에 로그인한 동안 10분마다 수집하고, 유지 관리 시점이 되면 정리도 실행합니다. **재부팅 후에도 로그인만 하면 됩니다.** 기존 Daytrace 예약은 교체되므로 여러 폴더를 수집하려면 같은 명령에 `--root`를 폴더마다 추가하세요.

Recall work across repositories and machines with Codex, Claude Code and Antigravity. Daytrace tracks Git activity, deleted branches, document locations, checkpoints and approved agent sessions in a private GitHub store.

[Setup with 0.1.2](#setup-with-012) · [Cloud startup](#cloud-startup) · [Mac setup](#mac-setup) · [Agent instructions](#agent-instructions) · [Retention](#long-term-retention)

**Check the published version** with `npm view @kimjinwoo/daytrace version`. Use the two commands below for `0.1.2`. The one-command examples require `0.1.3` or later. Earlier versions can accept the extra flags without starting collection.

Use Node.js 24 LTS, npm and an authenticated GitHub CLI. Node.js 22.13+ enables SQLite by default. Replace `OWNER/daytrace-store` with your private GitHub repository and `LOGIN` with the GitHub account that has access. The npm scope `@kimjinwoo` stays the same.

**Before uploading**, choose an approved repository. New personal roots default to full sync, including existing distilled sessions. For authorized work metadata only, use `--profile work` on the root and `--no-agents` on each capture. See [export policies](#sync-with-a-private-github-store).

## Setup with 0.1.2

Run these commands from the intended Git repository. On **0.1.2**, setup and first capture are separate. The first command registers the root, installs all three skills and pulls existing context. The second scans and syncs the selected root.

```sh
npx -y @kimjinwoo/daytrace@0.1.2 bootstrap \
  --store OWNER/daytrace-store --store-account LOGIN --root . --json &&
npx -y @kimjinwoo/daytrace@0.1.2 capture --root . --maintenance --json
```

For a fresh cloud VM, put both commands in its startup script after checkout and authentication. Run them as the agent user, in the approved repository. For setup without collection, omit the trailing `&&` and the second command.

## Cloud startup

**Requires 0.1.3 or later.** Use this single command instead of the two above. Run it at the start of each fresh environment, before the agent loads skills. If the startup directory varies, replace `.` with the absolute checkout path. Avoid a workspace parent containing unrelated repositories.

```sh
npx -y @kimjinwoo/daytrace@0.1.3 bootstrap \
  --store OWNER/daytrace-store --store-account LOGIN \
  --root . --capture --maintenance --json
```

Startup captures work already on disk. For work created **after startup**, the agent skill requests another capture before handoff. A temporary VM may not expose native chat logs or run an exit hook. Save a checkpoint and sync before discarding it. See [recall and checkpoints](#recall-and-checkpoint-work).

## Mac setup

**Requires 0.1.3 or later.** Run once from the approved repository in a macOS login session. This captures immediately and installs a user LaunchAgent for subsequent runs.

```sh
npx -y @kimjinwoo/daytrace@0.1.3 bootstrap \
  --store OWNER/daytrace-store --store-account LOGIN \
  --root . --capture --maintenance --schedule 10m --json
```

- **After reboot**, log in normally. The job resumes every ten minutes. You do not need to rerun setup or keep an agent open.
- Omit `--schedule 10m` for a single capture. This leaves any existing schedule in place. To stop the job, run `npx -y @kimjinwoo/daytrace schedule uninstall`.
- One schedule is shared by the user. Replacing it updates the roots and flags. Repeat `--root` for each approved folder. Reinstall after moving Node.js or upgrading the scheduled CLI. Version 0.1.3 copies the scheduled CLI out of the temporary npx cache.

**Still on 0.1.2?** After the two setup commands above, use the following command to schedule **all registered roots**. Review them first. On this version the scheduled executable can disappear if you clear the npx cache. Rerun the schedule command if that happens.

```sh
npx -y @kimjinwoo/daytrace@0.1.2 schedule install --interval 10m --maintenance
```

## 여러 저장소를 오가는 작업 (0.1.3 배포 후)

`lithent`에서 시작해 `state-ref`까지 수정한다면 두 저장소를 체크아웃한 뒤 아래처럼 등록하세요. 두 곳 모두 개인 기록의 전체 동기화를 승인한 경우에만 사용하세요. 새 클라우드 환경에서는 시작 스크립트에 넣고, Mac에서 두 곳을 주기적으로 수집하려면 끝에 `--schedule 10m`을 추가하세요.

```sh
# lithent 폴더에서 실행
npx -y @kimjinwoo/daytrace@0.1.3 bootstrap \
  --store superlucky84/daytrace-store --store-account superlucky84 \
  --root . --root ../state-ref --capture --maintenance --json
```

이후 `capture --root .`는 새로 읽은 세션의 작업 디렉터리와 도구가 기록한 파일 경로를 확인합니다. 두 저장소를 함께 사용했다면 브랜치, 최근 커밋과 문서 경로를 한 작업으로 연결합니다. `recall state-ref` 또는 `show <related.workstreams의 ID>`로 찾을 수 있습니다. 혼합 세션의 대화는 로컬에만 남고, 추가로 찾은 저장소의 다른 대화나 체크포인트는 함께 보내지 않습니다. 이미 전송된 기록은 소급 삭제하지 않습니다.

클라우드에서 세션 로그가 없거나 경로가 셸 명령 문자열에만 있으면 에이전트가 종료 전에 다음처럼 관련 저장소를 직접 지정합니다. `--related-root`는 반복할 수 있습니다. `--no-agents`는 대화 로그를 읽지 않습니다.

```sh
npx -y @kimjinwoo/daytrace@0.1.3 capture --root . --related-root ../state-ref --no-agents --json
```

등록되지 않은 경로, 회사용 또는 제한된 저장소가 섞이면 자동 연결하지 않습니다. 시작 스크립트만으로는 이후 작업이 기록되지 않으므로 임시 환경이 사라지기 전에 수집이 필요합니다. 커밋 전 변경 내용은 별도로 백업되지 않습니다.

## Check the result

```sh
npx -y @kimjinwoo/daytrace --version
npx -y @kimjinwoo/daytrace doctor --json
npx -y @kimjinwoo/daytrace recent --fast --json
```

Check the expected `repo` and `login` in `doctor`. In the capture response, check `repos_scanned`, `sync.outbox` and any `maintenance` errors. A successful upload with no pending items reports `sync.outbox: 0`. On macOS, `scheduled.file` identifies the installed LaunchAgent when scheduling was requested.

## Agent instructions

Give Codex, Claude Code or Antigravity this instruction with the approved private repository and GitHub login.

> Run `npx -y @kimjinwoo/daytrace agents help` and follow the guide. Reuse my configured store. If setup is needed, use OWNER/REPO and LOGIN. Do not upload anything until the export policy is clear.

Use `agents help --json` for structured steps. Help works before setup and does not install skills, sign in to GitHub or collect logs. Put the instruction in persistent agent settings to reuse it across environments.

The installed skills pin the npm version that installed them. Refresh them with `npx -y @kimjinwoo/daytrace@latest bootstrap --store OWNER/daytrace-store --store-account LOGIN`. Update all clients before enabling automatic maintenance.

## Sync with a private GitHub store

For the remaining examples, replace the leading `daytrace` with `npx -y @kimjinwoo/daytrace` when using npm. From a source checkout, build with `npm ci && npm run build` and run `node bin/daytrace.js`.

```sh
daytrace init --root ~/work --profile work
daytrace doctor
daytrace scan
daytrace sync
daytrace show SESSION_OR_WORKSTREAM_ID --transcript
```

If the store is missing, check the active account and permissions. Only run `daytrace init --root ~/work --profile work --create-private` if you want to create `<login>/daytrace-store`. A workstream ID selects its most recent session.

The work profile defaults to `summary-only`. Personal defaults to `full`, including distilled conversations. Set `--policy local-only` to exclude a repository. Agent discovery searches the user's agent log directories independently of the Git roots. Sessions that span repositories or cannot be attributed to a registered repository stay local. Use `scan --no-agents` to skip collection. Review your policies before the first sync. Policy changes do not erase data already published.

Sync pulls the catalog and three calendar months of events. If access fails, keep the local daytrace data directory and retry `daytrace sync` after restoring access. Pending writes are tracked in SQLite and pending archive copies are held in `outbox/`. Use `--json` for machine-readable output.

## One destination across accounts and fresh VMs

Use Node.js 22.13+ with SQLite enabled, npm and a recent GitHub CLI. Choose a private repository where storing this information is permitted. In the examples, replace OWNER and LOGIN with the repository owner and your selected GitHub login.

```sh
daytrace init --store OWNER/daytrace-store --store-account LOGIN --root ~/work --profile work
daytrace skill install
daytrace doctor
```

With a fixed store, omitting `--store-account` lets an authorized active account access the same destination. Specifying a login uses that account for Daytrace only. Authenticate the selected login separately on each machine. Daytrace never changes the active login or writes a token to settings or skills. A missing credential or denied repository stops sync and leaves pending work in the outbox. There is no fallback destination.

If GitHub authentication is unavailable during setup, install the skills and save the destination for later.

```sh
npx -y @kimjinwoo/daytrace bootstrap --store OWNER/daytrace-store --store-account LOGIN --offline
```

This setup-only command skips GitHub requests and collection. npm still needs network access or a cached package. After authentication, use `recent --pull` for context, then follow the capture instructions above. Do not combine `--offline` with `--capture`. Keep credentials in the environment's secret manager.

Use `daytrace skill install --publish` to explicitly publish the portable settings and bundled templates. No workspace paths or machine IDs are published by that command. Remote skill contents must match the bundled templates. Modified remote instructions are ignored. A preexisting unmanaged local skill is preserved.

Settings are resolved from setup arguments, machine config, the skill installer’s `~/.config/daytrace/settings.json` (or XDG config directory), then `DAYTRACE_STORE`. Without a destination, legacy login discovery applies. To isolate another destination use a separate `DAYTRACE_HOME` and specify the store and account. A global skill is guidance for supported agents. It cannot guarantee an exit hook or access to native session files.

## Recall and checkpoint work

```sh
daytrace recent --days 7 --pull
daytrace recall "저번에 결제 재시도 손대던 거 어디였지?" --fast
daytrace show WORKSTREAM_ID
daytrace scan --root . --no-agents
daytrace checkpoint "Retry only transient payment failures"
daytrace capture --root .
daytrace brief
daytrace report --since 7d --format standup --json
```

- `recent` accepts `--repo REPO_ID`. Both `recent` and `recall` refresh the catalog and three months of events on a configured cloud machine. Use `--pull` for an explicit refresh or `--fast` for local search. If refresh fails, output includes a warning and cached results.
- `checkpoint` records a redacted note locally. It uses the closest scanned repository containing the current directory. Use `--repo REPO_ID` and optionally `--branch NAME` to select another target. Run capture before a temporary VM is discarded.
- `capture` scans configured roots (the working directory when unconfigured), processes summaries and syncs the selected repositories. It can publish existing data for those repositories. A scoped upload keeps the outstanding event and catalog IDs for other repositories in the outbox. `capture --no-agents` also excludes agent events, archives and session-derived fields, while retaining independent checkpoint cards from this upload. Standalone `sync` applies the full store's policies. A failed upload leaves pending writes on the current disk.
- `brief` lists active work. `report` accepts `standup`, `weekly` and `retro`. Reports use the last activity time of each workstream. Append `--json` for structured output.

### Local AI

To opt in, run `daytrace init --root . --ai-provider codex` with your desired profile. Other choices are `claude`, `antigravity` and `none`. Install and authenticate the corresponding CLI first. Adapters use `codex exec`, `claude -p` or `agy -p` with stdin. Check compatibility with the installed version. The provider may send data to its service. Only opt in where permitted.

Only workstreams with known full policies are eligible for AI. With an AI provider configured, a local scan queues changed distilled sessions until five minutes of inactivity. Manual capture processes pending sessions immediately. Each run attempts up to eight summaries and twelve model calls. Inputs are capped at 16,000 characters. Recall uses local search by default. To explicitly send a redacted query for AI ranking, use `recall "query" --ai-query` inside a registered full-policy repository. If any of the top twelve matches have a restricted policy, ranking stays local. Provider errors leave local results available. JSON responses report fallback reasons and `doctor` includes the most recent diagnostic without prompt content. Use `--fast` to skip AI. Cloud mode uses the agent's explicit checkpoint and local search. Use `DAYTRACE_ENV=cloud` if the VM is not detected automatically.

### Automatic collection

For all registered roots, use `daytrace schedule install` in a macOS login session to run a one-shot capture every ten minutes by default. Use `daytrace schedule install --interval 15m` to select a period from 1 to 1440 minutes. Use `daytrace schedule uninstall` to remove it. The job relies on the user's GitHub CLI credentials and executable paths. It does not store authentication tokens in the plist.

Run `daytrace skill install` after upgrading an older installation. The skills request context on startup and a checkpoint plus capture before handoff. Cloud setup must still make the CLI and skills available to each VM. An agent may not run the skill before abrupt termination.

## Regression and performance checks

Run `npm run check` from the source checkout. The suite uses synthetic repositories, isolated command-line fixtures and an in-memory GitHub transport. The recovery test deliberately terminates its own SQLite writer subprocess and reopens the database.

Run `npm run bench:phase6` separately with at least 1.2 GiB of free temporary storage. It generates 10,000 events, 400 workstreams and three native JSONL logs containing synthetic tool outputs. It prints initial, unchanged and append scan timings, peak process RSS, Korean FTS latency and bounded recall input size. The benchmark deletes its fixtures on normal completion. See [Phase 6 measurements](docs/evidence/phase6/RESULTS.md).

## Long-term retention

Upgrade **every client** before using `archive` or enabling automatic maintenance. Older clients cannot follow the new archive pointers.

```sh
daytrace stats
daytrace gc --dry-run
daytrace archive --dry-run
```

`stats` reports local database, cache and Outbox sizes in bytes and compares event counts for the last two 30-day periods. Previews verify remote content and report candidate counts, compressed bytes and skip reasons. Remove `--dry-run` to apply either operation. A run can stop after partial progress on a network or integrity error. Fix the error and run it again.

* `gc` evicts local transcript copies after 90 days of inactivity only when the private store has an identical copy. Use `daytrace show ID --transcript` online to restore one. Offline access to evicted conversations requires a previous restore.
* `archive` moves distilled conversations inactive for two years into `archives/YYYY/` in the private store. A verified pointer at the original path preserves lookup by ID. Git history remains intact and remote repository size can grow.
* `compact` rebuilds local full-text search and vacuums SQLite. It requires temporary disk space and can also be run manually while the database is idle.

Maintenance keeps summaries, decisions, checkpoints, Git events, document locations and Outbox data indefinitely. Only known full-policy sessions qualify. Pending uploads and unfinished summaries are protected. New local summary batches are queued only with an AI provider configured.

### Automatic maintenance from an agent

After upgrading all clients, refresh managed skills with `daytrace skill install`. Codex, Claude Code and Antigravity use `daytrace capture --root . --maintenance --json` when completing an authorized task. No scheduler is required. If session export is disallowed, the skill uses `--no-agents` and skips automatic maintenance. A plain `capture` without `--maintenance` also skips it.

After sync succeeds, archive and gc each check up to 25 eligible remote candidates every 24 hours. Compact runs on the first eligible capture of each UTC calendar month. The CLI shares these timestamps across agents and scheduled runs using the same `DAYTRACE_HOME`. A fresh VM with an empty database has its own schedule. Maintenance covers the local database and known eligible sessions across the store, even when capture targets a single root.

Check the JSON `maintenance` array for per-job errors. Successful sync remains successful when a maintenance job fails. The next eligible capture retries failed jobs. Abrupt termination can delay maintenance until the next capture and a stale lock expires after 30 minutes.

For unattended runs on macOS, use `daytrace schedule install --interval 10m --maintenance`. This replaces the schedule and targets all registered roots. For selected roots on 0.1.3+, use the [Mac setup](#mac-setup). To disable scheduled cleanup, repeat the same scheduling command without `--maintenance`. External schedulers can run `daytrace capture --scheduled --maintenance` with registered workspaces.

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

# daytrace
Personal cross-repo working memory for developers and AI coding agents — track git activity, deleted branches, docs, and Claude/Codex/Antigravity sessions across machines.

## Let an agent set up Daytrace

Give Codex, Claude Code or Antigravity this instruction along with the approved private repository and GitHub login.

> Run `npx -y @kimjinwoo/daytrace agents help` and follow the guide. Reuse my configured store. If setup is needed, use OWNER/REPO and LOGIN. Do not upload anything until the export policy is clear.

The guide can be read before setup. Add `--json` for a list of steps and commands. Reading help does not install skills, sign in to GitHub or collect logs. To reuse the instruction in fresh environments, put it in the agent's persistent instructions.

## Set up with npx

Use Node.js 24 LTS, npm and an authenticated GitHub CLI. Node.js 22.13+ enables SQLite by default. Older Node 22 builds that gate SQLite require the experimental SQLite flag. Use a private store you control. Replace OWNER and LOGIN with the repository owner and the GitHub account authorized to access it.

```sh
npx @kimjinwoo/daytrace --version
npx -y @kimjinwoo/daytrace bootstrap --store OWNER/daytrace-store --store-account LOGIN
npx -y @kimjinwoo/daytrace doctor --json
```

Bootstrap installs the Codex, Claude Code and Antigravity skills for the current user. Their commands use the exact npm version that installed them. Re-run bootstrap with `npx -y @kimjinwoo/daytrace@latest bootstrap --store OWNER/daytrace-store --store-account LOGIN` to upgrade. Update all clients before enabling automatic maintenance.

## Set up and capture in one command

When the root and session export are approved, run this in the intended Git repository. For a cloud startup script, use an absolute checkout path instead of `.` and run after checkout and GitHub authentication. Keep setup-only bootstrap for environments that cannot upload.

```sh
npx -y @kimjinwoo/daytrace@0.1.3 bootstrap --store OWNER/daytrace-store --store-account LOGIN --root . --capture --maintenance --json
```

This installs the skills, pulls context, registers the specified roots and syncs those roots now. Repeated runs reuse the local machine ID and do not weaken existing root policies. For approved work metadata only, replace `--maintenance` with `--profile work --no-agents`. New personal roots default to full transcript export. The initial capture can include existing sessions. New work needs another capture before a temporary VM closes. An agent skill cannot guarantee that it runs on shutdown.

On macOS, append `--schedule 10m` to the first capture command to install a user LaunchAgent. It starts recurring capture after login, including after reboot. This replaces the user's Daytrace schedule, so include all approved roots for that schedule. Repeat `--root` for multiple folders. The CLI copies the npx runtime out of the cache. Reinstall after moving Node.js or upgrading the scheduled CLI. Without a schedule, settings persist but collection depends on a skill invocation or another capture.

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

For ephemeral VMs, configure the following command once in the environment startup script. Run it as the agent user before skills are discovered.

```sh
npx -y @kimjinwoo/daytrace@0.1.3 bootstrap --store OWNER/daytrace-store --store-account LOGIN --offline
```

The offline flag skips GitHub setup requests. npm still requires the package in its cache or network access. Bootstrap does not upload logs, register a workspace or create a repository. After authentication the skill uses `recent --pull` to load context. Keep credentials in the environment's secret manager.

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

After configuring the permitted workspace roots, use `daytrace schedule install` in a macOS login session to run a one-shot capture every ten minutes by default. Use `daytrace schedule install --interval 15m` to select a period from 1 to 1440 minutes. Use `daytrace schedule uninstall` to remove it. The job relies on the user's GitHub CLI credentials and executable paths. It does not store authentication tokens in the plist.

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

For unattended runs on macOS, use `daytrace schedule install --interval 10m --maintenance`. Reinstall without `--maintenance` to disable the scheduler's cleanup. External schedulers can run `daytrace capture --scheduled --maintenance` with registered workspaces.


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

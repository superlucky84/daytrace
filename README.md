# daytrace
Personal cross-repo working memory for developers and AI coding agents — track git activity, deleted branches, docs, and Claude/Codex/Antigravity sessions across machines.

## Sync with a private GitHub store

Use Node.js 22.5+ and an authenticated GitHub CLI. Run `npm ci && npm run build` in the source checkout. The examples use the installed `daytrace` command. From a checkout, use `node bin/daytrace.js` instead.

```sh
daytrace init --root ~/work --profile work
daytrace doctor
daytrace scan
daytrace sync
daytrace show SESSION_OR_WORKSTREAM_ID --transcript
```

If the store is missing, check the active account and permissions. Only run `daytrace init --root ~/work --profile work --create-private` if you want to create `<login>/daytrace-store`. A workstream ID selects its most recent session.

The work profile defaults to `summary-only`. Personal defaults to `full`, including distilled conversations. Set `--policy local-only` to exclude a repository. Agent discovery searches the user's agent log directories independently of the Git roots. Unregistered sessions default to full sync. Use `scan --no-agents` to skip collection. Review your policies before the first sync. Policy changes do not erase data already published.

Sync pulls the catalog and three calendar months of events. If access fails, keep the local daytrace data directory and retry `daytrace sync` after restoring access. Pending writes are tracked in SQLite and pending archive copies are held in `outbox/`. Use `--json` for machine-readable output.

## One destination across accounts and fresh VMs

Use a trusted checkout, Node.js 22.5+ with SQLite enabled, npm and a recent GitHub CLI. Choose a private repository where storing this information is permitted. In the examples, replace OWNER and LOGIN with the repository owner and your selected GitHub login.

```sh
daytrace init --store OWNER/daytrace-store --store-account LOGIN --root ~/work --profile work
daytrace skill install
daytrace doctor
```

With a fixed store, omitting `--store-account` lets an authorized active account access the same destination. Specifying a login uses that account for Daytrace only. Authenticate the selected login separately on each machine. Daytrace never changes the active login or writes a token to settings or skills. A missing credential or denied repository stops sync and leaves pending work in the outbox. There is no fallback destination.

When provisioning a new environment, put these commands in its persistent setup script. Make the trusted checkout available first and keep the bin directory on the runtime PATH.

```sh
export PATH="$HOME/.local/bin:$PATH"
bash /path/to/daytrace/scripts/bootstrap.sh --store OWNER/daytrace-store --store-account LOGIN
```

The script builds and installs the CLI in `~/.local` by default. If the CLI is already installed, use `daytrace bootstrap` with the same flags. This installs managed Codex, Claude and Antigravity skills and pulls the catalog and three months of events. It does not upload logs, register the current directory or create a repository automatically. Add `--offline` to skip GitHub access during CLI configuration. Building still requires npm dependencies. After login, rerun `daytrace bootstrap` to pull context.

Use `daytrace skill install --publish` to explicitly publish the portable settings and bundled templates. No workspace paths or machine IDs are published by that command. Remote skill contents must match the bundled templates. Modified remote instructions are ignored. A preexisting unmanaged local skill is preserved.

Settings are resolved from setup arguments, machine config, the skill installer’s `~/.config/daytrace/settings.json` (or XDG config directory), then `DAYTRACE_STORE`. Without a destination, legacy login discovery applies. To isolate another destination use a separate `DAYTRACE_HOME` and specify the store and account. A global skill is guidance for supported agents. It cannot guarantee an exit hook or access to native session files.

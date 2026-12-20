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

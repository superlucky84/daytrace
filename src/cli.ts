import { stricter } from './core/policy.js';
import { resolveEffectivePolicy } from './collectors/workspace.js';
import { agentGuide, formatAgentGuide } from './skills/guide.js';
import { formatStorage, MiB, storageReport } from './storage.js';
import { compact, stats, retain, diskUsage } from './retention.js';
import { provider } from './ai/provider.js';
import { query } from './ai/commands.js';
import { intervalSeconds, schedule } from './skills/schedule.js';
import { installSkills, publishedSettings } from './skills/install.js';
import { StoreError } from './core/crypto.js';
import { keyStatus, readSecretLine, runKey } from './key.js';
import { showTranscript, sync, SyncError, pullContext, pullTranscripts } from './sync/engine.js';
import { openVault, storeSchema } from './sync/vault.js';
import { defaultClaudeRoot } from './collectors/agents/claude.js';
import { defaultCodexHome } from './collectors/agents/codex.js';
import { defaultAntigravityRoots } from './collectors/agents/antigravity.js';
import fs from 'node:fs';
import path from 'node:path';
import { readPackageVersion } from './core/version.js';
import { CONFIG_VALUE_FLAGS, unknownOption } from './core/args.js';
export { readPackageVersion };
import { detectEnvKind, resolveDaytraceHome, resolveDaytracePaths, resolveOrCreateMachineId } from './core/paths.js';
import { appendLog, hookStatus, installClaudeHooks, requestCapture, rotateLog, runCaptureWorker } from './skills/hooks.js';
import { scheduleStatus } from './skills/schedule.js';
import { CLOUD_HINT, CLOUD_KEY_HINT, runCloudInit, runSetup, type SetupResult } from './setup.js';
import type { DaytraceConfig, WorkspaceRootConfig } from './core/types.js';
import { branches } from './ai/branches.js';
import { trace } from './ai/trace.js';
import {
  CliError,
  destination,
  diagnosticsFor,
  openStore,
  parseFlagValues,
  readLastCapture,
  runCapture,
  type CaptureOutcome,
} from './capture.js';

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  /** Reads the recovery key for `key unlock`. */
  readSecret?: (prompt: string) => Promise<string>;
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk) => process.stdout.write(chunk),
  stderr: (chunk) => process.stderr.write(chunk),
};

const MEMORY = ['recent', 'recall', 'branches', 'trace', 'show', 'checkpoint', 'brief', 'report'];
const MAINTENANCE = ['stats', 'gc', 'archive', 'compact'];
const ALL_COMMANDS = [
  'setup',
  'cloud-init',
  'hook',
  'agents',
  'scan',
  'init',
  'doctor',
  'sync',
  'skill',
  'bootstrap',
  'capture',
  'schedule',
  'key',
  ...MAINTENANCE,
  ...MEMORY,
];

export function formatHelp(version: string): string {
  return [
    `daytrace v${version} — Personal cross-repo working memory for developers & AI coding agents`,
    '',
    'Start here (run from any folder):',
    '  Local, once per computer:',
    '    npx -y @kimjinwoo/daytrace setup --store OWNER/daytrace-store --store-account LOGIN --personal ~/dev',
    '  Cloud environment setup script:',
    '    npx -y @kimjinwoo/daytrace cloud-init --store OWNER/daytrace-store --store-account LOGIN',
    '  Check:',
    '    npx -y @kimjinwoo/daytrace doctor',
    '',
    'Usage:',
    '  daytrace <command> [options]',
    '  daytrace --version | -v',
    '  daytrace --help | -h',
    '',
    'Setup commands:',
    '  setup --store owner/repo [--store-account login] [--personal DIR]... [--every 10m]',
    '        [--no-schedule] [--no-hooks] [--no-agents|--agents] [--offline] [--ai-provider NAME] [--create-private]',
    '                      Register roots, install skills and Claude Code hooks, capture once, schedule on macOS.',
    '                      Re-run to add roots; existing restrictions are kept.',
    '  cloud-init --store owner/repo [--store-account login] [--root DIR] [--no-hooks]',
    '                      For cloud setup scripts: watch the folder holding the checkouts. Never fails the start.',
    '  hook stop|session-end  Called by Claude Code hooks; queues a background capture',
    '  hook install        Reinstall the Claude Code hooks only',
    '',
    'Encryption key (everything uploaded is encrypted on this computer first):',
    '  key init [--store owner/repo]    First computer: create the key and show its recovery key once',
    '  key unlock [--store owner/repo]  Other computers: enter the recovery key (prompt or stdin, never an argument)',
    '  key verify | key export          Check the key against the store | print the recovery key again',
    '                      Cloud environments: set the DAYTRACE_KEY variable instead.',
    '',
    'Other commands:',
    '  agents help [--json]  Agent setup, recall, checkpoint and capture guide',
    '  scan [--root <dir>] [--profile personal|work] [--policy full|summary-only|local-only] [--gh-pr] [--no-agents]',
    '                      Incrementally scan Git repos, deleted branches, docatlas docs, and 3-agent logs.',
    '                      --policy only tightens and stays; --root DIR --policy P --force-policy lifts it again.',
    '',
    '  init [--ai-provider claude|codex|antigravity|none] [--store owner/repo] [--store-account login] [--root <dir>] [--profile personal|work] [--policy full|summary-only|local-only] [--create-private]',
    '  bootstrap [--store owner/repo] [--store-account login] [--offline]  Install skills and pull context',
    '  bootstrap --root DIR --capture [--no-agents] [--maintenance] [--schedule 10m]  Register and sync now, optionally repeat on macOS',
    '  skill install [--publish]  Install global skills, optionally save templates to the private store',
    '  doctor              Check gh auth, store repo access, agent logs, and outbox',
    '  sync [--with-transcripts [--days 30]]  Sync with <user>/daytrace-store; optionally restore recent conversations',
    '  show <id> --transcript  Read a session or the latest session in a workstream',
    '',
    '  capture [--root <dir>] [--related-root <dir>] [--no-agents] [--maintenance]',
    '                      Scan registered roots (or --root) and sync; optionally run due maintenance',
    '  recent [--days N] [--repo ID] [--pull]',
    '  recall "<query>" [--ai-query]    Search tasks and conversations; shows excerpts, files and commits',
    '  branches ["<query>"] [--repo R] [--state active|merged|deleted] [--days N] [--all]',
    '                      Recent branches of every repository, with uncommitted work',
    '  trace <file> [--repo R] [--limit N]  Commits and conversations that explain a file',
    '  show <id>           Inspect workstream timeline',
    '  checkpoint "<note>" Record explicit decision or handoff note',
    '  brief               Summarize active workstreams & open items',
    '  report [--since 7d] [--format standup|weekly|retro]',
    '  stats [--remote]    Storage, warnings and forecasts. Refresh GitHub size with --remote',
    '  gc [--dry-run]      Evict verified local copies by age or storage target',
    '  archive [--dry-run] Move remote transcripts to yearly archives after two years',
    '  compact             Rebuild local search and vacuum SQLite',
    '  schedule install [--interval 10m] [--maintenance] | uninstall  Manage macOS launchd capture',
    '',
    '  --fast              Skip AI and automatic remote refresh',
    'Global flags:',
    '  --json              Emit machine-readable JSON on stdout only',
    '  -v, --version       Print version',
    '  -h, --help          Print this help message',
    '',
  ].join('\n');
}

const redactRecoveryKeys = (text: string) => text.replace(/dtk1_[A-Za-z0-9_-]+/g, 'dtk1_…');

function emitError(
  io: CliIo,
  jsonMode: boolean,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): number {
  // An error may quote what the user typed; a recovery key must not reach logs that way.
  if (jsonMode) {
    io.stdout(redactRecoveryKeys(JSON.stringify({ ok: false, error: code, message, ...extra })) + '\n');
  } else {
    io.stderr(redactRecoveryKeys(`daytrace: ${message}\n`));
  }
  return 1;
}

function printCapture(io: CliIo, json: boolean, outcome: CaptureOutcome, extra: Record<string, unknown> = {}) {
  if (json) io.stdout(JSON.stringify({ ok: true, ...outcome.data, ...extra }) + '\n');
  else {
    for (const line of outcome.warnings) io.stderr(line + '\n');
    for (const line of outcome.human) io.stdout(line + '\n');
  }
  return 0;
}

async function handleScanCommand(argv: readonly string[], jsonMode: boolean, io: CliIo, capture = false) {
  // launchd appends every run to one file; the next run opens a fresh one.
  if (argv.includes('--scheduled')) rotateLog(path.join(resolveDaytraceHome(), 'logs', 'launchd.log'));
  try {
    return printCapture(io, jsonMode, await runCapture(argv, capture));
  } catch (error: unknown) {
    if (error instanceof CliError) return emitError(io, jsonMode, error.code, error.message, error.extra);
    throw error;
  }
}

function printSetup(io: CliIo, json: boolean, result: SetupResult) {
  if (json) io.stdout(JSON.stringify(result.data) + '\n');
  else {
    for (const line of result.warnings) io.stderr(line + '\n');
    for (const line of result.human) io.stdout(line + '\n');
  }
  return result.code;
}

async function handleHook(args: readonly string[], json: boolean, io: CliIo) {
  const event = args[0];
  if ((event === 'stop' || event === 'session-end') && args.length === 1) {
    // Hooks must stay silent and never fail the agent's turn.
    requestCapture(event);
    return 0;
  }
  if (event === 'run' && args.length === 1) {
    const home = resolveDaytraceHome();
    const stamp = () => new Date().toISOString() + ' ';
    await runCaptureWorker(async () => {
      try {
        const outcome = await runCapture(['--hook', '--maintenance'], true, 'hook');
        appendLog(home, [...outcome.warnings, ...outcome.human].map((line) => stamp() + line + '\n').join(''));
        return 0;
      } catch (error) {
        appendLog(home, stamp() + 'capture failed: ' + (error instanceof Error ? error.message : String(error)) + '\n');
        return 1;
      }
    }, home);
    return 0;
  }
  if (event === 'install' && args.filter((a) => a !== '--json').length === 1) {
    const result = installClaudeHooks(resolveDaytraceHome());
    if (json) io.stdout(JSON.stringify({ ok: result.installed, ...result }) + '\n');
    else io.stdout((result.installed ? 'Claude Code hooks installed in ' : 'Hooks not installed: ') + result.file + '\n');
    if (!result.installed && 'warning' in result && !json) io.stderr(result.warning + '\n');
    return result.installed ? 0 : 1;
  }
  return emitError(io, json, 'invalid_argument', 'Usage: daytrace hook stop|session-end|run|install');
}

async function handleKey(args: readonly string[], json: boolean, io: CliIo) {
  const result = await runKey(args, json, io.readSecret ?? readSecretLine);
  if (json) {
    io.stdout(JSON.stringify({ ok: true, ...result.data }) + '\n');
    return 0;
  }
  if (result.secret) io.stdout(result.secret + '\n');
  // Guidance goes to stderr so `key export | pbcopy` copies only the key.
  for (const line of result.notes) (result.secret ? io.stderr : io.stdout)(line + '\n');
  return 0;
}

async function handleRemote(command: string, args: readonly string[], json: boolean, io: CliIo) {
  const paths = resolveDaytracePaths();
  const existing: Partial<DaytraceConfig> = fs.existsSync(paths.configPath)
    ? JSON.parse(fs.readFileSync(paths.configPath, 'utf8'))
    : {};
  const configuring = command === 'init' || command === 'bootstrap';
  const allowed: Record<string, [string[], string[], number]> = {
    init: [CONFIG_VALUE_FLAGS, ['--create-private', '--json'], 0],
    bootstrap: [
      [...CONFIG_VALUE_FLAGS, '--schedule'],
      ['--capture', '--no-agents', '--maintenance', '--fast', '--offline', '--create-private', '--json'],
      0,
    ],
    skill: [[], ['--publish', '--json'], 1],
    schedule: [['--interval'], ['--maintenance', '--json'], 1],
    doctor: [[], ['--json'], 0],
    sync: [['--days'], ['--with-transcripts', '--json'], 0],
  };
  const rule = allowed[command] ?? (command === 'show' && args.includes('--transcript') ? [[], ['--transcript', '--json'], 1] : undefined);
  const unknown = rule && unknownOption(args, ...rule);
  if (unknown) throw new Error(unknown + ' Run "daytrace --help" for usage.');
  const repoFlag = parseFlagValues(args, '--store');
  const accountFlag = parseFlagValues(args, '--store-account');
  if (repoFlag.error || accountFlag.error) throw new Error(repoFlag.error || accountFlag.error);
  if (!configuring && (repoFlag.values.length || accountFlag.values.length))
    throw new Error('Set the destination with init or bootstrap');
  const { fixed, account, expected, remote } = destination(
    existing,
    repoFlag.values[0],
    accountFlag.values[0],
  );
  if (existing.store_repo && fixed && existing.store_repo.toLowerCase() !== fixed.toLowerCase())
    throw new Error(
      'Store already bound to ' + existing.store_repo + '. Use a separate DAYTRACE_HOME for another store.',
    );

  const print = (result: object) => {
    io.stdout(JSON.stringify({ ok: true, ...result }, null, json ? undefined : 2) + '\n');
    return 0;
  };
  if (command === 'skill') {
    if (args[0] !== 'install' || !expected)
      throw new Error('Run daytrace init before daytrace skill install [--publish]');
    const publish = args.includes('--publish');
    if (publish) remote.connect(expected);
    return print({
      repo: expected,
      installed: installSkills(expected, account, publish ? openVault(remote) : undefined),
      publish,
    });
  }
  if (command === 'schedule') {
    const interval = parseFlagValues(args, '--interval');
    if (interval.error) throw new Error(interval.error);
    const result = schedule(
      args[0] ?? '',
      !!existing.workspaces?.length,
      interval.values[0],
      args.includes('--maintenance'),
    );
    if (json) return print(result);
    io.stdout('launchd ' + result.action + ' · ' + result.file + '\n');
    return 0;
  }
  if (configuring) {
    const ai = parseFlagValues(args, '--ai-provider');
    if (ai.error) throw new Error(ai.error);
    const name = ai.values[0];
    if (name === 'none') delete existing.ai_provider;
    else if (name === 'codex' || name === 'claude' || name === 'antigravity') existing.ai_provider = name;
    else if (name) throw new Error('Invalid --ai-provider');
    const roots = parseFlagValues(args, '--root');
    const profile = parseFlagValues(args, '--profile');
    const policy = parseFlagValues(args, '--policy');
    const error = roots.error || profile.error || policy.error;
    if (error) throw new Error(error);
    const p = profile.values[0];
    const mode = policy.values[0];
    if (p !== undefined && p !== 'personal' && p !== 'work') throw new Error('Invalid --profile');
    if (mode !== undefined && mode !== 'full' && mode !== 'local-only' && mode !== 'summary-only')
      throw new Error('Invalid --policy');
    const firstCapture = command === 'bootstrap' && args.includes('--capture');
    const repeat = parseFlagValues(args, '--schedule');
    if (repeat.error) throw new Error(repeat.error);
    const interval = repeat.values[0];
    if (interval && !firstCapture) throw new Error('--schedule requires bootstrap --root DIR --capture');
    if (firstCapture) {
      if (!roots.values.length || !expected)
        throw new Error('bootstrap --capture requires an explicit --root and a configured --store');
      const flags = new Set([
        '--store',
        '--store-account',
        '--root',
        '--profile',
        '--policy',
        '--ai-provider',
        '--schedule',
      ]);
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (flags.has(arg.split('=')[0]!)) {
          if (!arg.includes('=')) i++;
          continue;
        }
        if (!['--capture', '--no-agents', '--maintenance', '--json', '--fast'].includes(arg))
          throw new Error('Unsupported bootstrap --capture option: ' + arg);
      }
      if (interval) {
        intervalSeconds(interval);
        if (process.platform !== 'darwin') throw new Error('--schedule requires macOS launchd');
      }
    }
    const rootsByPath = new Map(existing.workspaces?.map((w) => [w.path, w]));
    const targets = roots.values.length || command === 'bootstrap' ? roots.values : [process.cwd()];
    for (const root of targets) {
      const dir = path.resolve(root);
      if (!fs.statSync(dir).isDirectory()) throw new Error('Invalid directory: ' + dir);
      const old =
        rootsByPath.get(dir) ??
        (firstCapture
          ? existing.workspaces
              ?.filter((w) => dir.startsWith(w.path + path.sep))
              .sort((a, b) => b.path.length - a.path.length)[0]
          : undefined);
      const next: WorkspaceRootConfig = {
        path: dir,
        profile: p || old?.profile || 'personal',
        policy: mode || (p && p !== old?.profile ? undefined : old?.policy),
      };
      if (firstCapture && old)
        next.policy = stricter(resolveEffectivePolicy(old), resolveEffectivePolicy(next));
      rootsByPath.set(dir, next);
    }
    const machine_id = resolveOrCreateMachineId(paths);
    const config: DaytraceConfig = {
      ...existing,
      schema_version: 1,
      machine_id,
      store_repo: expected,
      fixed_store: !!fixed,
      store_account: account,
      workspaces: [...rootsByPath.values()],
    };
    fs.mkdirSync(paths.homeDir, { recursive: true });
    const save = () => {
      const temp = paths.configPath + '.' + process.pid;
      fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temp, paths.configPath);
    };
    if (command === 'bootstrap' && args.includes('--offline')) {
      if (!expected || args.includes('--create-private'))
        throw new Error('Offline bootstrap requires a known store and cannot create it');
      config.fixed_store = true;
      save();
      return print({ repo: expected, offline: true, installed: installSkills(expected, account) });
    }
    save();
    try {
      const info = remote.connect(expected, args.includes('--create-private'));
      config.store_repo = info.repo;
      save();
      if (command === 'bootstrap') {
        config.fixed_store = true;
        save();
        // Skills need no key, so a missing key still leaves the agent with its instructions.
        let installed = installSkills(info.repo, config.store_account);
        const vault = openVault(remote);
        // A downloaded file may never select an unrelated local credential.
        if (!account && publishedSettings(vault)?.store_account === info.login) {
          config.store_account = info.login;
          save();
          installed = installSkills(info.repo, config.store_account);
        }
        const store = openStore(paths.dbPath, config);
        let pulled;
        try {
          pulled = pullContext(store, remote, vault);
        } finally {
          store.close();
        }
        const setupInfo = { ...info, installed, pulled };
        if (!firstCapture) return print(setupInfo);
        const selected = roots.values.map((root) => path.resolve(root));
        const captureArgs = [
          ...selected.flatMap((dir) => ['--root', dir]),
          ...args.filter((arg) => ['--no-agents', '--maintenance', '--fast'].includes(arg)),
        ];
        const outcome = await runCapture(captureArgs, true, 'setup');
        // The LaunchAgent reads registered roots when it runs, so later setups never drop earlier roots.
        const scheduled = interval
          ? schedule('install', true, interval, args.includes('--maintenance'), args.includes('--no-agents') ? ['--no-agents'] : [])
          : undefined;
        if (!json) io.stdout('Bootstrap complete. ' + (scheduled ? 'Scheduled via launchd.' : '') + '\n');
        return printCapture(io, json, outcome, { ...setupInfo, scheduled, command: 'bootstrap' });
      }
      return print({ ...info, workspaces: config.workspaces });
    } catch (err) {
      const message = 'Workspace saved locally. ' + (remote.repo || 'gh') + ': ';
      if (err instanceof StoreError) throw new CliError(err.code, message + err.message);
      if (err instanceof SyncError && err.code) throw new CliError(err.code, message + err.message);
      throw new Error(message + String(err));
    }
  }
  const store = openStore(paths.dbPath, existing);
  try {
    if (command === 'stats') {
      const local = stats(store, paths);
      let size: number | undefined;
      if (args.includes('--remote') && expected) {
        try {
          remote.connect(expected);
          size = remote.sizeBytes;
        } catch {
          // A GitHub outage must not prevent local diagnostics.
        }
      }
      const report = storageReport(store, local, existing.retention, expected, size);
      if (args.includes('--remote') && size === undefined)
        report.warnings.push('GitHub size unavailable. Showing the last observation if available.');
      if (json) return print({ ...local, ...report });
      const mib = (n: number) => (n / MiB).toFixed(2);
      io.stdout([
        ...formatStorage(report),
        `Disk: ${mib(local.total_bytes)} MiB (DB incl. WAL/SHM ${mib(local.database_bytes)}, cache ${mib(local.cache.bytes)}, Outbox ${mib(local.outbox.bytes)})`,
        `Workstreams: ${local.workstreams} · pending: ${local.pending} · events: ${local.events}`,
        `Events in last 30 days: ${local.events_last_30d} · previous 30 days: ${local.events_previous_30d}`,
      ].join('\n') + '\n');
      return 0;
    }
    if (command === 'compact') {
      const before = stats(store, paths);
      compact(store);
      return print({ before, after: stats(store, paths) });
    }
    if (command === 'gc' || command === 'archive') {
      store.applyPolicies(resolveOrCreateMachineId(paths), existing.workspaces ?? []);
      const preview = args.includes('--dry-run');
      const result = retain(store, paths.transcriptCacheDir, remote, expected, command, preview,
        Date.now(), false, existing.retention);
      if (command === 'gc' && !preview && existing.retention)
        return print({ ...result, storage: storageReport(store, diskUsage(paths), existing.retention, expected, remote.sizeBytes) });
      return print(result);
    }
    if (MEMORY.includes(command) && !(command === 'show' && args.includes('--transcript'))) {
      const env = detectEnvKind(process.env, existing.env);
      store.applyPolicies(resolveOrCreateMachineId(paths), existing.workspaces ?? []);
      const fast = args.includes('--fast');
      let warning: string | undefined;
      if (
        ['recent', 'recall', 'branches', 'trace'].includes(command) &&
        (args.includes('--pull') || (!fast && env === 'cloud' && expected))
      ) {
        try {
          remote.connect(expected);
          pullContext(store, remote);
        } catch (err) {
          warning = 'Using cached records: ' + String(err);
        }
      }
      const model = provider(existing.ai_provider, env, fast);
      const reasons = diagnosticsFor(store, model);
      const machine = resolveOrCreateMachineId(paths);
      const result =
        command === 'branches'
          ? await branches(store, machine, args)
          : command === 'trace'
            ? await trace(store, machine, args)
            : query(store, machine, env, command, args, model);
      if (json) return print({ command, ...result.data, warning, ai_fallbacks: [...reasons] });
      if (reasons.size) io.stderr('AI fallback: ' + [...reasons].join(', ') + '\n');
      if (warning) io.stderr(warning + '\n');
      io.stdout(result.human + '\n');
      return 0;
    }
    if (command === 'doctor') {
      const logs = [
        defaultClaudeRoot(),
        path.join(defaultCodexHome(), 'sessions'),
        ...defaultAntigravityRoots(),
      ].map((dir) => ({ path: dir, exists: fs.existsSync(dir) }));
      const last = store.db.prepare("SELECT value FROM meta WHERE key='last_ai_fallback'").get();
      const env = detectEnvKind(process.env, existing.env);
      const diagnostics = {
        env,
        machine_id: existing.machine_id ?? null,
        roots: existing.workspaces ?? [],
        host_policies: existing.host_policies ?? {},
        default_unknown_host_policy: existing.default_unknown_host_policy ?? null,
        no_agents: !!existing.no_agents,
        last_capture: readLastCapture(paths.homeDir),
        hooks: hookStatus(),
        schedule: process.platform === 'darwin' ? scheduleStatus() : { supported: false },
        ai_provider: existing.ai_provider ?? null,
        last_ai_fallback: last ? JSON.parse(String(last.value)) : null,
        logs,
        outbox: store.listOutbox().length,
        ...(expected ? keyStatus(expected) : { key_configured: false, key_source: null }),
        store_schema: null as number | null,
      };
      try {
        const info = remote.connect(expected);
        if (info.permissions?.push === false) throw new Error('No push permission');
        if (!expected) Object.assign(diagnostics, keyStatus(info.repo));
        diagnostics.store_schema = storeSchema(remote);
        openVault(remote);
        return print({ ...info, ...diagnostics });
      } catch (err) {
        const code = err instanceof StoreError ? err.code : undefined;
        const hint = env === 'cloud' ? (code ? CLOUD_KEY_HINT : CLOUD_HINT) : undefined;
        return emitError(
          io,
          json,
          code ?? 'remote_unavailable',
          (remote.repo || existing.store_repo || 'gh') +
            ': ' +
            (code ? (err as Error).message : String(err)) +
            (hint ? ' ' + hint : '') +
            ' ' +
            (json ? '' : JSON.stringify(diagnostics)),
          { ...diagnostics, hint },
        );
      }
    }
    if (command === 'sync') {
      const days = parseFlagValues(args, '--days');
      const restore = args.includes('--with-transcripts');
      if (days.error || (days.values.length && !restore) || !/^[1-9]\d{0,4}$/.test(days.values[0] ?? '30'))
        throw new CliError('invalid_argument', days.error ?? 'Usage: daytrace sync --with-transcripts [--days N]');
      const result = sync(
        store,
        resolveOrCreateMachineId(paths),
        paths.transcriptCacheDir,
        expected,
        remote,
        new Date(),
        existing.workspaces,
      );
      const transcripts = restore
        ? pullTranscripts(store, paths.transcriptCacheDir, remote, Number(days.values[0] ?? 30))
        : undefined;
      let storage;
      try {
        storage = storageReport(store, diskUsage(paths), existing.retention, result.repo, remote.sizeBytes);
      } catch {
        storage = { warnings: ['Could not sample storage. Run daytrace stats.'] };
      }
      return print({ ...result, transcripts, storage });
    }
    const id = args.find((a) => !a.startsWith('-'));
    if (!id) throw new Error('Usage: daytrace show <id> --transcript');
    const transcript = showTranscript(store, paths.transcriptCacheDir, id, () => {
      remote.connect(expected);
      return remote;
    });
    if (json) return print({ transcript });
    io.stdout(
      [
        transcript.provider + ' · ' + transcript.session_id,
        ...transcript.turns.map((t) => t.role + ' · ' + (t.text ?? t.name ?? t.target ?? '')),
      ].join('\n') + '\n',
    );
    return 0;
  } finally {
    store.close();
  }
}

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const jsonMode = argv.includes('--json');
  try {
    const firstPositional = argv.find((arg) => !arg.startsWith('-')) ?? '';
    const version = readPackageVersion();

    if (argv.includes('--version') || argv.includes('-v')) {
      if (jsonMode) {
        io.stdout(JSON.stringify({ name: 'daytrace', version }) + '\n');
      } else {
        io.stdout(`${version}\n`);
      }
      return 0;
    }

    if (
      firstPositional === 'bootstrap' &&
      argv.includes('--capture') &&
      argv.slice(0, argv.indexOf(firstPositional)).some((arg) => arg !== '--json')
    )
      throw new Error('Put capture options after bootstrap');
    if (firstPositional === 'agents') {
      const args = argv.filter((arg) => arg !== '--json');
      if (args[0] !== 'agents' || args.length > 2 || !['help', '--help', '-h'].includes(args[1] ?? 'help'))
        return emitError(io, jsonMode, 'invalid_arguments', 'Usage: daytrace agents help [--json]');
      const guide = agentGuide(version);
      io.stdout((jsonMode ? JSON.stringify(guide) : formatAgentGuide(guide)) + '\n');
      return 0;
    }

    if (argv.length === 0 || argv.includes('--help') || argv.includes('-h') || firstPositional === 'help') {
      if (jsonMode) {
        io.stdout(
          JSON.stringify({
            name: 'daytrace',
            version,
            commands: ALL_COMMANDS,
          }) + '\n',
        );
      } else {
        io.stdout(formatHelp(version));
      }
      return 0;
    }

    if (firstPositional === 'setup' || firstPositional === 'cloud-init' || firstPositional === 'hook') {
      const args = argv.slice(argv.indexOf(firstPositional) + 1);
      if (firstPositional === 'hook') return await handleHook(args, jsonMode, io);
      try {
        return printSetup(io, jsonMode, await (firstPositional === 'setup' ? runSetup(args) : runCloudInit(args)));
      } catch (error: unknown) {
        if (error instanceof CliError) return emitError(io, jsonMode, error.code, error.message, error.extra);
        throw error;
      }
    }

    if (firstPositional === 'key') return await handleKey(argv.filter((arg) => arg !== 'key'), jsonMode, io);

    if (MAINTENANCE.includes(firstPositional)) {
      const args = argv.filter((_, i) => i !== argv.indexOf(firstPositional));
      const canPreview = firstPositional === 'gc' || firstPositional === 'archive';
      if (args.some((arg) => arg !== '--json' && !(canPreview && arg === '--dry-run') &&
        !(firstPositional === 'stats' && arg === '--remote')))
        throw new Error('Unexpected option for ' + firstPositional);
      return await handleRemote(firstPositional, args, jsonMode, io);
    }
    if (argv.includes('--maintenance') && argv.includes('--dry-run'))
      throw new Error('Preview with archive --dry-run and gc --dry-run separately');
    if (firstPositional === 'scan' || firstPositional === 'capture') {
      const cmdIdx = argv.indexOf(firstPositional);
      return await handleScanCommand(argv.slice(cmdIdx + 1), jsonMode, io, firstPositional === 'capture');
    }

    if (ALL_COMMANDS.includes(firstPositional)) {
      return await handleRemote(firstPositional, argv.slice(argv.indexOf(firstPositional) + 1), jsonMode, io);
    }

    return emitError(
      io,
      jsonMode,
      'unknown_command',
      `unknown command "${firstPositional || argv[0]}". Run "daytrace --help" for usage.`,
      { command: firstPositional || argv[0] },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof CliError) return emitError(io, jsonMode, err.code, message, err.extra);
    if (err instanceof SyncError && err.code)
      return emitError(io, jsonMode, err.code, message, { outbox: err.outbox });
    return emitError(io, jsonMode, err instanceof StoreError ? err.code : 'runtime_error', message);
  }
}

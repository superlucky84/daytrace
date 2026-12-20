import { stricter } from './core/policy.js';
import { resolveEffectivePolicy } from './collectors/workspace.js';
import { agentGuide, formatAgentGuide } from './skills/guide.js';
import { compact, stats, retain, dailyMaintenance } from './retention.js';
import { provider, type Model } from './ai/provider.js';
import { summarize } from './ai/pipeline.js';
import { query } from './ai/commands.js';
import { intervalSeconds, schedule } from './skills/schedule.js';
import { installSkills, readPortable } from './skills/install.js';
import { Remote } from './sync/gh-api.js';
import { showTranscript, sync, pullContext } from './sync/engine.js';
import { defaultClaudeRoot } from './collectors/agents/claude.js';
import { defaultCodexHome } from './collectors/agents/codex.js';
import { defaultAntigravityRoots } from './collectors/agents/antigravity.js';
import fs from 'node:fs';
import path from 'node:path';
import { readPackageVersion } from './core/version.js';
import {
  CAPTURE_FLAGS,
  CAPTURE_VALUE_FLAGS,
  CONFIG_VALUE_FLAGS,
  SCAN_FLAGS,
  SCAN_VALUE_FLAGS,
  unknownOption,
} from './core/args.js';
export { readPackageVersion };
import { scanAgentLogs, type AgentLogsScanResult } from './collectors/agents/index.js';
import { relatedCapture, type RelatedScope } from './collectors/related.js';
import { scanWorkspaces } from './collectors/git.js';
import {
  detectEnvKind,
  resolveDaytraceHome,
  resolveDaytracePaths,
  resolveOrCreateMachineId,
} from './core/paths.js';
import type { DaytraceConfig, SyncPolicy, WorkspaceProfile, WorkspaceRootConfig } from './core/types.js';
import { DaytraceStore } from './store/db.js';

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk) => process.stdout.write(chunk),
  stderr: (chunk) => process.stderr.write(chunk),
};

const MEMORY = ['recent', 'recall', 'show', 'checkpoint', 'brief', 'report'];
const MAINTENANCE = ['stats', 'gc', 'archive', 'compact'];
const ALL_COMMANDS = [
  'agents',
  'scan',
  'init',
  'doctor',
  'sync',
  'skill',
  'bootstrap',
  'capture',
  'schedule',
  ...MAINTENANCE,
  ...MEMORY,
];

export function formatHelp(version: string): string {
  return [
    `daytrace v${version} — Personal cross-repo working memory for developers & AI coding agents`,
    '',
    'Usage:',
    '  npx -y @kimjinwoo/daytrace bootstrap --store OWNER/daytrace-store --store-account LOGIN',
    '  daytrace <command> [options]',
    '  daytrace --version | -v',
    '  daytrace --help | -h',
    '',
    'Implemented commands:',
    '  agents help [--json]  Agent setup, recall, checkpoint and capture guide',
    '  scan [--root <dir>] [--profile personal|work] [--policy full|summary-only|local-only] [--gh-pr] [--no-agents]',
    '                      Incrementally scan Git repos, deleted branches, docatlas docs, and 3-agent logs',
    '',
    '  init [--ai-provider claude|codex|antigravity|none] [--store owner/repo] [--store-account login] [--root <dir>] [--profile personal|work] [--policy full|summary-only|local-only] [--create-private]',
    '  bootstrap [--store owner/repo] [--store-account login] [--offline]  Install skills and pull context',
    '  bootstrap --root DIR --capture [--no-agents] [--maintenance] [--schedule 10m]  Register and sync now, optionally repeat on macOS',
    '  skill install [--publish]  Install global skills, optionally save templates to the private store',
    '  doctor              Check gh auth, store repo access, agent logs, and outbox',
    '  sync                Sync local events & catalog with <user>/daytrace-store',
    '  show <id> --transcript  Read a session or the latest session in a workstream',
    '',
    '  capture [--root <dir>] [--related-root <dir>] [--no-agents] [--maintenance]   Sync and optionally run due maintenance',
    '  recent [--days N] [--repo ID] [--pull]',
    '  recall "<query>" [--ai-query]    Find repo, branch state, docs, and context from vague query',
    '  show <id>           Inspect workstream timeline',
    '  checkpoint "<note>" Record explicit decision or handoff note',
    '  brief               Summarize active workstreams & open items',
    '  report [--since 7d] [--format standup|weekly|retro]',
    '  stats               Local storage usage and event growth',
    '  gc [--dry-run]      Evict verified local copies after 90 days',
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

interface ParsedFlagResult {
  values: string[];
  error?: string;
}

function parseFlagValues(argv: readonly string[], flag: string): ParsedFlagResult {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === flag) {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        return { values, error: `Missing value for flag "${flag}".` };
      }
      values.push(next);
      i++;
    } else if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1);
      if (!val) return { values, error: `Missing value for flag "${flag}".` };
      values.push(val);
    }
  }
  return { values };
}

function emitError(
  io: CliIo,
  jsonMode: boolean,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): number {
  if (jsonMode) {
    io.stdout(JSON.stringify({ ok: false, error: code, message, ...extra }) + '\n');
  } else {
    io.stderr(`daytrace: ${message}\n`);
  }
  return 1;
}

function diagnosticsFor(store: DaytraceStore, model?: Model) {
  const reasons = new Set<string>();
  if (model)
    model.fallback = (reason) => {
      reasons.add(reason);
      store.db
        .prepare("INSERT OR REPLACE INTO meta VALUES ('last_ai_fallback',?)")
        .run(JSON.stringify({ reason, at: new Date().toISOString() }));
    };
  return reasons;
}

async function handleScanCommand(
  argv: readonly string[],
  jsonMode: boolean,
  io: CliIo,
  capture = false,
  setup?: { info: object; interval?: string; roots: string[] },
): Promise<number> {
  const rootsRes = parseFlagValues(argv, '--root');
  if (rootsRes.error) return emitError(io, jsonMode, 'invalid_argument', rootsRes.error);
  const profileRes = parseFlagValues(argv, '--profile');
  if (profileRes.error) return emitError(io, jsonMode, 'invalid_argument', profileRes.error);
  const policyRes = parseFlagValues(argv, '--policy');
  if (policyRes.error) return emitError(io, jsonMode, 'invalid_argument', policyRes.error);

  const roots = rootsRes.values;
  const extra = parseFlagValues(argv, '--related-root');
  if (extra.error) return emitError(io, jsonMode, 'invalid_argument', extra.error);
  const unknown = capture
    ? unknownOption(argv, CAPTURE_VALUE_FLAGS, CAPTURE_FLAGS)
    : unknownOption(argv, SCAN_VALUE_FLAGS, SCAN_FLAGS);
  if (unknown) return emitError(io, jsonMode, 'invalid_argument', unknown);
  if (extra.values.length && (!capture || roots.length !== 1))
    return emitError(io, jsonMode, 'invalid_argument', '--related-root requires capture with one --root');
  const profileRaw = profileRes.values[0];
  const policyRaw = policyRes.values[0];
  const enableGhPr = argv.includes('--gh-pr');
  const skipAgents = argv.includes('--no-agents');

  if (profileRaw && profileRaw !== 'personal' && profileRaw !== 'work') {
    return emitError(
      io,
      jsonMode,
      'invalid_argument',
      `Invalid --profile "${profileRaw}". Expected "personal" or "work".`,
    );
  }
  if (policyRaw && policyRaw !== 'full' && policyRaw !== 'summary-only' && policyRaw !== 'local-only') {
    return emitError(
      io,
      jsonMode,
      'invalid_argument',
      `Invalid --policy "${policyRaw}". Expected "full", "summary-only", or "local-only".`,
    );
  }

  for (const r of roots) {
    if (!fs.existsSync(path.resolve(r))) {
      return emitError(io, jsonMode, 'invalid_path', `Workspace root does not exist: ${path.resolve(r)}`);
    }
  }

  const profileOverride = profileRaw as WorkspaceProfile | undefined;
  const policyOverride = policyRaw as SyncPolicy | undefined;

  const paths = resolveDaytracePaths(resolveDaytraceHome());
  const machineId = resolveOrCreateMachineId(paths);
  const env = detectEnvKind();

  const cfg: Partial<DaytraceConfig> = fs.existsSync(paths.configPath)
    ? JSON.parse(fs.readFileSync(paths.configPath, 'utf8'))
    : {};
  if (argv.includes('--scheduled') && !cfg.workspaces?.length)
    throw new Error('Scheduled capture requires registered roots');
  const model = provider(cfg.ai_provider, env, argv.includes('--fast'));
  let workspaces: WorkspaceRootConfig[] = [];
  if (roots.length > 0) {
    workspaces = roots.map((r) => {
      const dir = path.resolve(r);
      const old = cfg.workspaces
        ?.filter((w) => dir === w.path || dir.startsWith(w.path + path.sep))
        .sort((a, b) => b.path.length - a.path.length)[0];
      return {
        path: dir,
        profile: profileOverride ?? old?.profile ?? 'personal',
        policy: policyOverride ?? old?.policy,
      };
    });
    // Retain narrower policies when an explicit parent root is scanned.
    for (const nested of cfg.workspaces ?? []) {
      if (
        workspaces.some((w) => nested.path.startsWith(w.path + path.sep)) &&
        !workspaces.some((w) => w.path === nested.path)
      )
        workspaces.push(nested);
    }
  } else {
    workspaces = (cfg.workspaces ?? []).map((w) => ({
      ...w,
      profile: profileOverride ?? w.profile,
      policy: policyOverride ?? w.policy,
    }));
  }
  if (workspaces.length === 0) {
    workspaces = [
      {
        path: process.cwd(),
        profile: profileOverride ?? 'personal',
        policy: policyOverride,
      },
    ];
  }

  const store = new DaytraceStore(paths.dbPath);
  try {
    const reasons = diagnosticsFor(store, model);
    const repos = scanWorkspaces({
      store,
      workspaces,
      machineId,
      env,
      enableGhPrLookup: enableGhPr,
    });

    const policies = [...workspaces, ...(cfg.workspaces ?? [])];
    store.applyPolicies(machineId, policies);
    const scope = capture ? new Set(repos.map((r) => r.repo_id)) : undefined;
    const related = capture ? relatedCapture(store, machineId, env, repos, policies) : undefined;
    if (extra.values.length) related?.explicit(extra.values);
    const agents: AgentLogsScanResult | null = skipAgents
      ? null
      : await scanAgentLogs({
          store,
          model,
          queueSummaries: !!cfg.ai_provider,
          allowedRepos: scope,
          linkRepositories: related?.link,
          transcriptCacheDir: paths.transcriptCacheDir,
          machineId,
          env,
        });

    if (related?.scope.repos.size) store.applyPolicies(machineId, policies);
    const ai = summarize(
      store,
      paths.transcriptCacheDir,
      skipAgents ? undefined : model,
      capture && !argv.includes('--scheduled'),
      Date.now(),
      scope,
    );
    const result = capture
      ? handleRemoteSync(
          cfg,
          store,
          machineId,
          paths.transcriptCacheDir,
          policies,
          scope,
          skipAgents,
          related?.scope,
        )
      : undefined;
    const maintenance =
      result && !skipAgents && argv.includes('--maintenance')
        ? dailyMaintenance(store, paths.transcriptCacheDir, destination(cfg).remote, result.repo)
        : undefined;
    const scheduled = setup?.interval
      ? schedule('install', true, setup.interval, argv.includes('--maintenance'), [
          ...setup.roots.flatMap((root) => ['--root', root]),
          ...argv.filter((flag) => ['--no-agents', '--fast'].includes(flag)),
        ])
      : undefined;
    if (!jsonMode && setup)
      io.stdout('Bootstrap complete. ' + (scheduled ? 'Scheduled via launchd.' : '') + '\n');
    if (maintenance && !jsonMode) io.stdout(JSON.stringify(maintenance) + '\n');
    if (jsonMode) {
      io.stdout(
        JSON.stringify({
          ok: true,
          maintenance,
          ...setup?.info,
          scheduled,
          command: setup ? 'bootstrap' : capture ? 'capture' : 'scan',
          ai: { ...ai, fallbacks: [...reasons] },
          sync: result,
          machine_id: machineId,
          env,
          related: related?.scope.links.size
            ? { repositories: [...related.scope.repos], workstreams: [...related.scope.links] }
            : undefined,
          repos_scanned: repos.length,
          repos,
          agents,
        }) + '\n',
      );
    } else {
      if (reasons.size) io.stderr('AI fallback: ' + [...reasons].join(', ') + '\n');
      if (ai.failed) io.stderr(`AI summaries pending retry: ${ai.failed}\n`);
      if (result)
        io.stdout(
          `Synced ${result.repo} · ${result.writes} writes · ${result.pulled} new events · ${ai.summarized} summaries\n`,
        );
      for (const id of related?.scope.links ?? []) io.stdout('Linked Git workstream ' + id + '\n');
      io.stdout(`Scanned ${repos.length} git repo(s) [machine=${machineId}, env=${env}]:\n`);
      for (const r of repos) {
        io.stdout(
          `  - ${r.repo_id} (${r.policy}): ${r.active_branches.length} active, ${r.deleted_branches.length} deleted, ${r.docs_found} docs (+${r.events_inserted} events)\n`,
        );
      }
      if (agents) {
        for (const failure of agents.failures)
          io.stderr(`Scan warning for ${failure.file}: ${failure.reason}\n`);
        io.stdout(
          `Agent logs: ${agents.files_checked} file(s) checked, ${agents.sessions_updated} session(s) updated (+${agents.events_inserted} events, ${agents.wmux_enriched} wmux-enriched)\n`,
        );
      }
    }
    return 0;
  } finally {
    store.close();
  }
}

function destination(existing: Partial<DaytraceConfig>, repo?: string, login?: string) {
  const portable = existing.store_repo ? {} : readPortable();
  const fixed =
    repo ??
    (existing.fixed_store ? existing.store_repo : undefined) ??
    (existing.store_repo ? undefined : (portable.store_repo ?? process.env.DAYTRACE_STORE));
  const account = login ?? existing.store_account ?? portable.store_account;
  const expected = fixed ?? existing.store_repo;
  const remote = new Remote(undefined, fixed, account);
  return { fixed, account, expected, remote };
}

function handleRemoteSync(
  cfg: Partial<DaytraceConfig>,
  store: DaytraceStore,
  machine: string,
  cache: string,
  roots: WorkspaceRootConfig[],
  scope?: Set<string>,
  skipAgents = false,
  related?: RelatedScope,
) {
  const { expected, remote } = destination(cfg);
  return sync(store, machine, cache, expected, remote, new Date(), roots, scope, skipAgents, related);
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
    sync: [[], ['--json'], 0],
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
      installed: installSkills(expected, account, publish ? remote : undefined, publish),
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
        const saved = remote.read('config/settings.json');
        if (saved) {
          const settings = JSON.parse(saved.data.toString());
          if (settings.schema_version !== 1 || settings.store_repo !== info.repo)
            throw new Error('Remote settings do not match the configured store');
          // A downloaded file may never select an unrelated local credential.
          if (!account && settings.store_account === info.login) config.store_account = info.login;
        }
        config.fixed_store = true;
        save();
        const installed = installSkills(info.repo, config.store_account, remote);
        const store = new DaytraceStore(paths.dbPath);
        let pulled;
        try {
          pulled = pullContext(store, remote);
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
        return handleScanCommand(captureArgs, json, io, true, { info: setupInfo, interval, roots: selected });
      }
      return print({ ...info, workspaces: config.workspaces });
    } catch (err) {
      throw new Error('Workspace saved locally. ' + (remote.repo || 'gh') + ': ' + String(err));
    }
  }
  const store = new DaytraceStore(paths.dbPath);
  try {
    if (command === 'stats') return print(stats(store, paths));
    if (command === 'compact') {
      const before = stats(store, paths);
      compact(store);
      return print({ before, after: stats(store, paths) });
    }
    if (command === 'gc' || command === 'archive') {
      store.applyPolicies(resolveOrCreateMachineId(paths), existing.workspaces ?? []);
      return print(
        retain(store, paths.transcriptCacheDir, remote, expected, command, args.includes('--dry-run')),
      );
    }
    if (MEMORY.includes(command) && !(command === 'show' && args.includes('--transcript'))) {
      const env = detectEnvKind();
      store.applyPolicies(resolveOrCreateMachineId(paths), existing.workspaces ?? []);
      const fast = args.includes('--fast');
      let warning: string | undefined;
      if (
        ['recent', 'recall'].includes(command) &&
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
      const result = query(store, resolveOrCreateMachineId(paths), env, command, args, model);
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
      const diagnostics = {
        ai_provider: existing.ai_provider ?? null,
        last_ai_fallback: last ? JSON.parse(String(last.value)) : null,
        logs,
        outbox: store.listOutbox().length,
      };
      try {
        const info = remote.connect(expected);
        if (info.permissions?.push === false) throw new Error('No push permission');
        return print({ ...info, ...diagnostics });
      } catch (err) {
        return emitError(
          io,
          json,
          'remote_unavailable',
          (remote.repo || existing.store_repo || 'gh') +
            ': ' +
            String(err) +
            ' ' +
            (json ? '' : JSON.stringify(diagnostics)),
          diagnostics,
        );
      }
    }
    if (command === 'sync') {
      return print(
        sync(
          store,
          resolveOrCreateMachineId(paths),
          paths.transcriptCacheDir,
          expected,
          remote,
          new Date(),
          existing.workspaces,
        ),
      );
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

    if (MAINTENANCE.includes(firstPositional)) {
      const args = argv.filter((_, i) => i !== argv.indexOf(firstPositional));
      const canPreview = firstPositional === 'gc' || firstPositional === 'archive';
      if (args.some((arg) => arg !== '--json' && !(canPreview && arg === '--dry-run')))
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
    return emitError(io, jsonMode, 'runtime_error', message);
  }
}

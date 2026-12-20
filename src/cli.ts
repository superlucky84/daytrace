import { installSkills, readPortable } from './skills/install.js';
import { Remote } from './sync/gh-api.js';
import { showTranscript, sync, pullContext } from './sync/engine.js';
import { defaultClaudeRoot } from './collectors/agents/claude.js';
import { defaultCodexHome } from './collectors/agents/codex.js';
import { defaultAntigravityRoots } from './collectors/agents/antigravity.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanAgentLogs, type AgentLogsScanResult } from './collectors/agents/index.js';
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

const PLANNED_COMMANDS: Record<string, string> = {
  capture: 'Phase 5',
  recent: 'Phase 5',
  recall: 'Phase 5',
  show: 'Phase 5',
  checkpoint: 'Phase 5',
  brief: 'Phase 5',
  report: 'Phase 5',
  schedule: 'Phase 5',
};

const ALL_COMMANDS = [
  'scan',
  'init',
  'doctor',
  'sync',
  'skill',
  'bootstrap',
  ...Object.keys(PLANNED_COMMANDS),
];

export function readPackageVersion(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 4; depth++) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (pkg.name === 'daytrace' && pkg.version) return pkg.version;
      } catch {
        // Continue walking up
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return '0.0.0';
}

export function formatHelp(version: string): string {
  return [
    `daytrace v${version} — Personal cross-repo working memory for developers & AI coding agents`,
    '',
    'Usage:',
    '  daytrace <command> [options]',
    '  daytrace --version | -v',
    '  daytrace --help | -h',
    '',
    'Implemented commands:',
    '  scan [--root <dir>] [--profile personal|work] [--policy full|summary-only|local-only] [--gh-pr] [--no-agents]',
    '                      Incrementally scan Git repos, deleted branches, docatlas docs, and 3-agent logs',
    '',
    '  init [--store owner/repo] [--store-account login] [--root <dir>] [--profile personal|work] [--policy full|summary-only|local-only] [--create-private]',
    '  bootstrap [--store owner/repo] [--store-account login] [--offline]  Install skills and pull context',
    '  skill install [--publish]  Install global skills, optionally save templates to the private store',
    '  doctor              Check gh auth, store repo access, agent logs, and outbox',
    '  sync                Sync local events & catalog with <user>/daytrace-store',
    '  show <id> --transcript  Read a session or the latest session in a workstream',
    '',
    'Planned commands (v0.1 roadmap):',
    '  capture             One-shot scan + distill + sync for cloud/manual checkpoints (Phase 5)',
    '  recent              List recent active/merged workstreams (Phase 5)',
    '  recall "<query>"    Find repo, branch state, docs, and context from vague query (Phase 5)',
    '  show <id>           Inspect workstream timeline (Phase 5)',
    '  checkpoint "<note>" Record explicit decision or handoff note (Phase 5)',
    '  brief               Summarize active workstreams & open items (Phase 5)',
    '  report              Generate standup / weekly / retro summary (Phase 5)',
    '  schedule            Manage macOS launchd periodic one-shot runs (Phase 5)',
    '',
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

async function handleScanCommand(argv: readonly string[], jsonMode: boolean, io: CliIo): Promise<number> {
  const rootsRes = parseFlagValues(argv, '--root');
  if (rootsRes.error) return emitError(io, jsonMode, 'invalid_argument', rootsRes.error);
  const profileRes = parseFlagValues(argv, '--profile');
  if (profileRes.error) return emitError(io, jsonMode, 'invalid_argument', profileRes.error);
  const policyRes = parseFlagValues(argv, '--policy');
  if (policyRes.error) return emitError(io, jsonMode, 'invalid_argument', policyRes.error);

  const roots = rootsRes.values;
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

  let workspaces: WorkspaceRootConfig[] = [];
  if (roots.length > 0) {
    workspaces = roots.map((r) => ({
      path: path.resolve(r),
      profile: profileOverride ?? 'personal',
      policy: policyOverride,
    }));
  } else if (fs.existsSync(paths.configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) as Partial<DaytraceConfig>;
      if (Array.isArray(cfg.workspaces) && cfg.workspaces.length > 0) {
        workspaces = cfg.workspaces.map((w) => ({
          ...w,
          profile: profileOverride ?? w.profile,
          policy: policyOverride ?? w.policy,
        }));
      }
    } catch {
      // Fallback to cwd below
    }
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
    const repos = scanWorkspaces({
      store,
      workspaces,
      machineId,
      env,
      enableGhPrLookup: enableGhPr,
    });

    const agents: AgentLogsScanResult | null = skipAgents
      ? null
      : await scanAgentLogs({
          store,
          transcriptCacheDir: paths.transcriptCacheDir,
          machineId,
          env,
        });

    if (jsonMode) {
      io.stdout(
        JSON.stringify({
          ok: true,
          command: 'scan',
          machine_id: machineId,
          env,
          repos_scanned: repos.length,
          repos,
          agents,
        }) + '\n',
      );
    } else {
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

function handleRemote(command: string, args: readonly string[], json: boolean, io: CliIo) {
  const paths = resolveDaytracePaths();
  const existing: Partial<DaytraceConfig> = fs.existsSync(paths.configPath)
    ? JSON.parse(fs.readFileSync(paths.configPath, 'utf8'))
    : {};
  const configuring = command === 'init' || command === 'bootstrap';
  const repoFlag = parseFlagValues(args, '--store');
  const accountFlag = parseFlagValues(args, '--store-account');
  if (repoFlag.error || accountFlag.error) throw new Error(repoFlag.error || accountFlag.error);
  if (!configuring && (repoFlag.values.length || accountFlag.values.length))
    throw new Error('Set the destination with init or bootstrap');
  const portable = existing.store_repo ? {} : readPortable();
  const fixed =
    repoFlag.values[0] ??
    (existing.fixed_store ? existing.store_repo : undefined) ??
    (existing.store_repo ? undefined : (portable.store_repo ?? process.env.DAYTRACE_STORE));
  const account = accountFlag.values[0] ?? existing.store_account ?? portable.store_account;
  const expected = fixed ?? existing.store_repo;
  if (existing.store_repo && fixed && existing.store_repo.toLowerCase() !== fixed.toLowerCase())
    throw new Error(
      'Store already bound to ' + existing.store_repo + '. Use a separate DAYTRACE_HOME for another store.',
    );
  const remote = new Remote(undefined, fixed, account);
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
  if (configuring) {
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
    const rootsByPath = new Map(existing.workspaces?.map((w) => [w.path, w]));
    const targets = roots.values.length || command === 'bootstrap' ? roots.values : [process.cwd()];
    for (const root of targets) {
      const dir = path.resolve(root);
      if (!fs.statSync(dir).isDirectory()) throw new Error('Invalid directory: ' + dir);
      const old = rootsByPath.get(dir);
      rootsByPath.set(dir, {
        path: dir,
        profile: p || old?.profile || 'personal',
        policy: mode || (p && p !== old?.profile ? undefined : old?.policy),
      });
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
        try {
          return print({ ...info, installed, pulled: pullContext(store, remote) });
        } finally {
          store.close();
        }
      }
      return print({ ...info, workspaces: config.workspaces });
    } catch (err) {
      throw new Error('Workspace saved locally. ' + (remote.repo || 'gh') + ': ' + String(err));
    }
  }
  const store = new DaytraceStore(paths.dbPath);
  try {
    if (command === 'doctor') {
      const logs = [
        defaultClaudeRoot(),
        path.join(defaultCodexHome(), 'sessions'),
        ...defaultAntigravityRoots(),
      ].map((dir) => ({ path: dir, exists: fs.existsSync(dir) }));
      const diagnostics = { logs, outbox: store.listOutbox().length };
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
    return print({
      transcript: showTranscript(store, paths.transcriptCacheDir, id, () => {
        remote.connect(expected);
        return remote;
      }),
    });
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

    if (firstPositional === 'scan') {
      const cmdIdx = argv.indexOf('scan');
      return await handleScanCommand(argv.slice(cmdIdx + 1), jsonMode, io);
    }

    if (
      ['init', 'doctor', 'sync', 'skill', 'bootstrap'].includes(firstPositional) ||
      (firstPositional === 'show' && argv.includes('--transcript'))
    ) {
      return handleRemote(firstPositional, argv.slice(argv.indexOf(firstPositional) + 1), jsonMode, io);
    }

    const plannedPhase = PLANNED_COMMANDS[firstPositional];
    if (plannedPhase) {
      if (jsonMode) {
        io.stdout(
          JSON.stringify({
            ok: false,
            error: 'not_implemented',
            command: firstPositional,
            planned_phase: plannedPhase,
          }) + '\n',
        );
      } else {
        io.stderr(
          `daytrace: command "${firstPositional}" is planned for ${plannedPhase} and not implemented yet.\n`,
        );
      }
      return 2;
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

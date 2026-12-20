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
import type {
  DaytraceConfig,
  SyncPolicy,
  WorkspaceProfile,
  WorkspaceRootConfig,
} from './core/types.js';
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
  init: 'Phase 4',
  doctor: 'Phase 4',
  sync: 'Phase 4',
  capture: 'Phase 5',
  recent: 'Phase 5',
  recall: 'Phase 5',
  show: 'Phase 5',
  checkpoint: 'Phase 5',
  brief: 'Phase 5',
  report: 'Phase 5',
  skill: 'Phase 5',
  schedule: 'Phase 5',
};

const ALL_COMMANDS = ['scan', ...Object.keys(PLANNED_COMMANDS)];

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
    'Planned commands (v0.1 roadmap):',
    '  init                Register workspaces and connect <user>/daytrace-store (Phase 4)',
    '  doctor              Check gh auth, store repo access, agent logs, and outbox (Phase 4)',
    '  sync                Sync local events & catalog with <user>/daytrace-store (Phase 4)',
    '  capture             One-shot scan + distill + sync for cloud/manual checkpoints (Phase 5)',
    '  recent              List recent active/merged workstreams (Phase 5)',
    '  recall "<query>"    Find repo, branch state, docs, and context from vague query (Phase 5)',
    '  show <id>           Inspect workstream timeline (--transcript for lazy fetch) (Phase 5)',
    '  checkpoint "<note>" Record explicit decision or handoff note (Phase 5)',
    '  brief               Summarize active workstreams & open items (Phase 5)',
    '  report              Generate standup / weekly / retro summary (Phase 5)',
    '  skill install       Install global skills for Claude, Codex, and Antigravity (Phase 5)',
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
      return emitError(
        io,
        jsonMode,
        'invalid_path',
        `Workspace root does not exist: ${path.resolve(r)}`,
      );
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
        for (const failure of agents.failures) io.stderr(`Scan warning for ${failure.file}: ${failure.reason}\n`);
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
      argv.length === 0 ||
      argv.includes('--help') ||
      argv.includes('-h') ||
      firstPositional === 'help'
    ) {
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

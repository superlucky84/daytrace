import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
    '  scan [--root <dir>] [--profile personal|work] [--policy full|summary-only|local-only] [--gh-pr]',
    '                      Incrementally scan Git repos, deleted branches, and docatlas docs',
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

function parseFlagValues(argv: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === flag && i + 1 < argv.length) {
      values.push(argv[i + 1] ?? '');
      i++;
    } else if (arg.startsWith(`${flag}=`)) {
      values.push(arg.slice(flag.length + 1));
    }
  }
  return values;
}

function handleScanCommand(argv: readonly string[], jsonMode: boolean, io: CliIo): number {
  const roots = parseFlagValues(argv, '--root');
  const profileRaw = parseFlagValues(argv, '--profile')[0];
  const policyRaw = parseFlagValues(argv, '--policy')[0];
  const enableGhPr = argv.includes('--gh-pr');

  if (profileRaw && profileRaw !== 'personal' && profileRaw !== 'work') {
    const msg = `Invalid --profile "${profileRaw}". Expected "personal" or "work".`;
    if (jsonMode) io.stdout(JSON.stringify({ ok: false, error: 'invalid_argument', message: msg }) + '\n');
    else io.stderr(`daytrace: ${msg}\n`);
    return 1;
  }
  if (policyRaw && policyRaw !== 'full' && policyRaw !== 'summary-only' && policyRaw !== 'local-only') {
    const msg = `Invalid --policy "${policyRaw}". Expected "full", "summary-only", or "local-only".`;
    if (jsonMode) io.stdout(JSON.stringify({ ok: false, error: 'invalid_argument', message: msg }) + '\n');
    else io.stderr(`daytrace: ${msg}\n`);
    return 1;
  }

  const profile: WorkspaceProfile = (profileRaw as WorkspaceProfile | undefined) ?? 'personal';
  const policy = policyRaw as SyncPolicy | undefined;

  const paths = resolveDaytracePaths(resolveDaytraceHome());
  const machineId = resolveOrCreateMachineId(paths);
  const env = detectEnvKind();

  let workspaces: WorkspaceRootConfig[] = [];
  if (roots.length > 0) {
    workspaces = roots.map((r) => ({ path: path.resolve(r), profile, policy }));
  } else if (fs.existsSync(paths.configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) as Partial<DaytraceConfig>;
      if (Array.isArray(cfg.workspaces) && cfg.workspaces.length > 0) {
        workspaces = cfg.workspaces;
      }
    } catch {
      // Fallback to cwd below
    }
  }
  if (workspaces.length === 0) {
    workspaces = [{ path: process.cwd(), profile, policy }];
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

    if (jsonMode) {
      io.stdout(
        JSON.stringify({
          ok: true,
          command: 'scan',
          machine_id: machineId,
          env,
          repos_scanned: repos.length,
          repos,
        }) + '\n',
      );
    } else {
      io.stdout(`Scanned ${repos.length} git repo(s) [machine=${machineId}, env=${env}]:\n`);
      for (const r of repos) {
        io.stdout(
          `  - ${r.repo_id} (${r.policy}): ${r.active_branches.length} active, ${r.deleted_branches.length} deleted, ${r.docs_found} docs (+${r.events_inserted} events)\n`,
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
    return handleScanCommand(argv.slice(1), jsonMode, io);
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

  if (jsonMode) {
    io.stdout(
      JSON.stringify({
        ok: false,
        error: 'unknown_command',
        command: firstPositional || argv[0],
      }) + '\n',
    );
  } else {
    io.stderr(
      `daytrace: unknown command "${firstPositional || argv[0]}". Run "daytrace --help" for usage.\n`,
    );
  }
  return 1;
}

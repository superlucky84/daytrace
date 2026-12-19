import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  scan: 'Phase 2',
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
    'Commands (v0.1 roadmap):',
    '  init                Register workspaces and connect <user>/daytrace-store (Phase 4)',
    '  doctor              Check gh auth, store repo access, agent logs, and outbox (Phase 4)',
    '  scan                Incrementally scan Git, docatlas docs, and 3-agent logs (Phase 2-3)',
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

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => !arg.startsWith('-'));
  const version = readPackageVersion();

  if (argv.includes('--version') || argv.includes('-v')) {
    if (jsonMode) {
      io.stdout(JSON.stringify({ name: 'daytrace', version }) + '\n');
    } else {
      io.stdout(`${version}\n`);
    }
    return 0;
  }

  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h') || positional[0] === 'help') {
    if (jsonMode) {
      io.stdout(
        JSON.stringify({
          name: 'daytrace',
          version,
          commands: Object.keys(PLANNED_COMMANDS),
        }) + '\n',
      );
    } else {
      io.stdout(formatHelp(version));
    }
    return 0;
  }

  const command = positional[0] ?? '';
  const plannedPhase = PLANNED_COMMANDS[command];
  if (plannedPhase) {
    if (jsonMode) {
      io.stdout(
        JSON.stringify({
          ok: false,
          error: 'not_implemented',
          command,
          planned_phase: plannedPhase,
        }) + '\n',
      );
    } else {
      io.stderr(`daytrace: command "${command}" is planned for ${plannedPhase} and not implemented yet.\n`);
    }
    return 2;
  }

  if (jsonMode) {
    io.stdout(
      JSON.stringify({
        ok: false,
        error: 'unknown_command',
        command: command || argv[0],
      }) + '\n',
    );
  } else {
    io.stderr(`daytrace: unknown command "${command || argv[0]}". Run "daytrace --help" for usage.\n`);
  }
  return 1;
}

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CliError, destination, openStore, parseFlagValues, readConfig, runCapture, type CaptureOutcome } from './capture.js';
import { resolveEffectivePolicy } from './collectors/workspace.js';
import { unknownOption } from './core/args.js';
import { stricter } from './core/policy.js';
import { detectEnvKind, resolveDaytracePaths, resolveOrCreateMachineId } from './core/paths.js';
import type { DaytraceConfig, WorkspaceProfile, WorkspaceRootConfig } from './core/types.js';
import { installClaudeHooks } from './skills/hooks.js';
import { installSkills, publishedSettings } from './skills/install.js';
import { intervalSeconds, schedule } from './skills/schedule.js';
import { StoreError } from './core/crypto.js';
import { KEY_HELP } from './core/keychain.js';
import { keyStatus } from './key.js';
import { pullContext, SyncError } from './sync/engine.js';
import type { Remote } from './sync/gh-api.js';
import { openVault } from './sync/vault.js';

export const SETUP_VALUE_FLAGS = ['--store', '--store-account', '--personal', '--every', '--ai-provider'];
export const SETUP_FLAGS = [
  '--no-schedule',
  '--no-hooks',
  '--no-agents',
  '--agents',
  '--offline',
  '--create-private',
  '--json',
];
export const CLOUD_INIT_VALUE_FLAGS = ['--store', '--store-account', '--root'];
export const CLOUD_INIT_FLAGS = ['--no-hooks', '--json'];

export interface SetupResult {
  code: number;
  data: Record<string, unknown>;
  human: string[];
  warnings: string[];
}

function values(args: readonly string[], name: string) {
  const result = parseFlagValues(args, name);
  if (result.error) throw new CliError('invalid_argument', result.error);
  return result.values;
}

function directory(raw: string) {
  const dir = path.resolve(raw);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw new CliError('invalid_path', 'Not a directory: ' + dir);
  return dir;
}

/**
 * Add roots without relaxing anything already registered: an existing root, or the
 * nearest registered parent, keeps its stricter profile and policy.
 */
export function mergeRoots(
  existing: readonly WorkspaceRootConfig[],
  requests: readonly { path: string; profile: WorkspaceProfile }[],
) {
  const byPath = new Map(existing.map((w) => [w.path, w]));
  for (const request of requests) {
    const old =
      byPath.get(request.path) ??
      existing
        .filter((w) => request.path.startsWith(w.path + path.sep))
        .sort((a, b) => b.path.length - a.path.length)[0];
    const next: WorkspaceRootConfig = { path: request.path, profile: request.profile };
    if (old) {
      if (old.profile === 'work') next.profile = 'work';
      const policy = stricter(resolveEffectivePolicy(old), resolveEffectivePolicy(next));
      if (policy !== resolveEffectivePolicy(next)) next.policy = policy;
    }
    byPath.set(request.path, next);
  }
  return [...byPath.values()];
}

function saveConfig(configPath: string, config: Partial<DaytraceConfig>) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const temp = configPath + '.' + process.pid;
  fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, configPath);
}

function bindStore(existing: Partial<DaytraceConfig>, args: readonly string[]) {
  const target = destination(existing, values(args, '--store')[0], values(args, '--store-account')[0]);
  if (!target.expected) throw new CliError('invalid_argument', 'Pass --store OWNER/daytrace-store');
  if (existing.store_repo && existing.store_repo.toLowerCase() !== target.expected.toLowerCase())
    throw new CliError(
      'store_mismatch',
      'Store already bound to ' + existing.store_repo + '. Use a separate DAYTRACE_HOME for another store.',
    );
  return { ...target, expected: target.expected };
}

/** Connect and pull shared context. Remote settings never pick a different store. */
function connectAndPull(remote: Remote, expected: string, homeDb: string, config: Partial<DaytraceConfig>, create = false) {
  const info = remote.connect(expected, create);
  const vault = openVault(remote);
  publishedSettings(vault);
  const store = openStore(homeDb, config);
  try {
    return { info, pulled: pullContext(store, remote, vault), store_schema: vault.empty ? null : 2 };
  } finally {
    store.close();
  }
}

function captureSummary(outcome: CaptureOutcome) {
  const data = outcome.data as {
    repos?: { repo_id: string }[];
    sync?: unknown;
    agents?: { sessions_updated?: number } | null;
  };
  return {
    repos: (data.repos ?? []).map((r) => r.repo_id),
    sync: data.sync,
    sessions: data.agents?.sessions_updated ?? 0,
  };
}

/**
 * `setup`: one command for a local machine, runnable from any folder. Registers
 * roots, installs skills and Claude Code hooks, captures once and schedules
 * capture on macOS. Re-running adds roots and never relaxes restrictions.
 */
export async function runSetup(args: readonly string[]): Promise<SetupResult> {
  const unknown = unknownOption(args, SETUP_VALUE_FLAGS, SETUP_FLAGS);
  if (unknown) throw new CliError('invalid_argument', unknown);
  if (args.includes('--agents') && args.includes('--no-agents'))
    throw new CliError('invalid_argument', 'Choose either --agents or --no-agents');
  const every = values(args, '--every')[0];
  if (every) {
    try {
      intervalSeconds(every);
    } catch {
      throw new CliError('invalid_argument', 'Expected --every 1m through 1440m');
    }
  }
  const ai = values(args, '--ai-provider')[0];
  if (ai && !['claude', 'codex', 'antigravity', 'none'].includes(ai))
    throw new CliError('invalid_argument', 'Invalid --ai-provider');
  // Summary-only roots keep no conversations, so setup offers full roots only;
  // init --profile work still restricts a root.
  const requests = values(args, '--personal').map((dir) => ({ path: directory(dir), profile: 'personal' as const }));
  const offline = args.includes('--offline');
  if (offline && args.includes('--create-private'))
    throw new CliError('invalid_argument', '--offline cannot create the store');

  const paths = resolveDaytracePaths();
  const existing = readConfig(paths.configPath);
  const { expected, account, remote } = bindStore(existing, args);
  const workspaces = mergeRoots(existing.workspaces ?? [], requests);
  if (!workspaces.length)
    throw new CliError(
      'invalid_argument',
      'Register at least one folder: setup --personal ~/dev. Each folder may hold many Git repositories.',
    );

  const warnings: string[] = [];
  const human: string[] = [];
  const machine_id = resolveOrCreateMachineId(paths);
  const config: DaytraceConfig = {
    ...(existing as DaytraceConfig),
    schema_version: 1,
    machine_id,
    store_repo: expected,
    fixed_store: true,
    store_account: account,
    workspaces,
  };
  if (ai === 'none') delete config.ai_provider;
  else if (ai) config.ai_provider = ai as DaytraceConfig['ai_provider'];
  if (args.includes('--no-agents')) config.no_agents = true;
  if (args.includes('--agents')) delete config.no_agents;
  saveConfig(paths.configPath, config);
  const skills = installSkills(expected, account);

  let hooks: Record<string, unknown> = { installed: false, skipped: true };
  if (!args.includes('--no-hooks')) {
    hooks = installClaudeHooks(paths.homeDir);
    if (hooks.warning) warnings.push(String(hooks.warning));
  }

  let error: string | undefined;
  let code = 'remote_unavailable';
  const failed = (err: unknown) => {
    if (err instanceof StoreError || (err instanceof SyncError && err.code)) code = String(err.code);
    return String(err instanceof Error ? err.message : err);
  };
  let connected: ReturnType<typeof connectAndPull> | undefined;
  if (!offline) {
    try {
      connected = connectAndPull(remote, expected, paths.dbPath, config, args.includes('--create-private'));
      if (connected.info.repo !== config.store_repo) {
        config.store_repo = connected.info.repo;
        saveConfig(paths.configPath, config);
      }
    } catch (err) {
      error = (remote.repo || expected) + ': ' + failed(err);
    }
  }
  const key = keyStatus(expected);

  // Remote trouble still indexes locally, so recall works and the next capture uploads.
  const upload = !offline && !error;
  const captureArgs = config.no_agents ? ['--no-agents'] : upload ? ['--maintenance'] : [];
  let capture: ReturnType<typeof captureSummary> | undefined;
  try {
    const outcome = await runCapture(captureArgs, upload, 'setup');
    warnings.push(...outcome.warnings);
    capture = captureSummary(outcome);
  } catch (err) {
    const message = 'First capture failed: ' + (error ? String(err instanceof Error ? err.message : err) : failed(err));
    if (error) warnings.push(message);
    else error = message;
  }

  let scheduled: Record<string, unknown>;
  if (args.includes('--no-schedule')) scheduled = { installed: false, skipped: true };
  else if (process.platform !== 'darwin')
    scheduled = {
      installed: false,
      reason: 'Repeating capture uses macOS launchd. Claude Code hooks still capture after each answer.',
    };
  else {
    try {
      const result = schedule('install', true, every ?? '10m', !config.no_agents, config.no_agents ? ['--no-agents'] : []);
      scheduled = { installed: true, every: every ?? '10m', ...result };
    } catch (err) {
      scheduled = { installed: false, error: String(err instanceof Error ? err.message : err) };
      warnings.push('Schedule not installed: ' + scheduled.error);
    }
  }

  human.push('Daytrace setup · store ' + (connected?.info.repo ?? expected) + ' · machine ' + machine_id);
  for (const w of workspaces) human.push('  root ' + w.path + ' (' + w.profile + '/' + resolveEffectivePolicy(w) + ')');
  human.push('  skills: ' + skills.length + ' installed');
  human.push('  Claude Code hooks: ' + (hooks.installed ? 'installed in ' + hooks.file : 'not installed'));
  human.push(
    '  schedule: ' +
      (scheduled.installed ? 'every ' + scheduled.every + ', also after login' : String(scheduled.reason ?? scheduled.error ?? 'skipped')),
  );
  human.push('  encryption key: ' + (key.key_source ?? key.key_error ?? 'not set. ' + KEY_HELP));
  if (capture) human.push('  first capture: ' + capture.repos.length + ' repo(s), ' + capture.sessions + ' session(s)');
  if (offline) human.push('  offline: indexed locally; the next capture uploads.');
  const next = code === 'remote_unavailable' ? NEXT_STEP : KEY_NEXT_STEP;
  if (error) {
    human.push('  remote: ' + error);
    human.push(next);
  } else human.push('Done. Check anytime with: daytrace doctor');

  return {
    code: error ? 1 : 0,
    warnings,
    human,
    data: {
      ok: !error,
      command: 'setup',
      repo: connected?.info.repo ?? expected,
      login: connected?.info.login,
      machine_id,
      env: detectEnvKind(process.env, config.env),
      workspaces,
      no_agents: !!config.no_agents,
      installed: skills,
      hooks,
      scheduled,
      pulled: connected?.pulled,
      capture,
      offline,
      ...key,
      store_schema: connected?.store_schema ?? null,
      ...(error ? { error: code, message: error, next } : {}),
      warnings,
    },
  };
}

const KEY_NEXT_STEP =
  'Local setup is done and nothing was uploaded. ' + KEY_HELP + ' Then the next automatic capture uploads; or run the same setup command again.';

const NEXT_STEP =
  'Local setup is done (folders, skills, hooks, schedule). Fix GitHub access, then the next automatic capture uploads; or run the same setup command again to upload now.';

function cloudRoot(args: readonly string[]) {
  const given = values(args, '--root')[0];
  if (given) return directory(given);
  let top: string | undefined;
  try {
    top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    top = undefined;
  }
  // Setup scripts start in the folder holding the checkouts; inside one, use its parent.
  const dir = top ? path.dirname(top) : process.cwd();
  if (dir === path.parse(dir).root) throw new CliError('invalid_path', 'Pass --root DIR: refusing to watch ' + dir);
  return dir;
}

export const CLOUD_HINT =
  'If the store stays unreachable, add it to this cloud environment\'s repositories (for Claude Code on the web: the environment settings, Repositories) and start a new session.';

export const CLOUD_KEY_HINT =
  'Add DAYTRACE_KEY, the recovery key of this store, to the cloud environment variables and start a new session. Nothing is uploaded without it.';

/**
 * `cloud-init`: the environment setup script entry point. It never fails the
 * session start for remote trouble (exit 0 with warnings). It does not create a
 * machine ID, so sessions started from a cached setup snapshot get their own.
 */
export async function runCloudInit(args: readonly string[]): Promise<SetupResult> {
  const unknown = unknownOption(args, CLOUD_INIT_VALUE_FLAGS, CLOUD_INIT_FLAGS);
  if (unknown) throw new CliError('invalid_argument', unknown);
  const root = cloudRoot(args);
  const paths = resolveDaytracePaths();
  const existing = readConfig(paths.configPath);
  const { expected, account, remote } = bindStore(existing, args);
  const workspaces = mergeRoots(existing.workspaces ?? [], [{ path: root, profile: 'personal' }]);
  const config: Partial<DaytraceConfig> = {
    ...existing,
    schema_version: 1,
    env: 'cloud',
    store_repo: expected,
    fixed_store: true,
    store_account: account,
    workspaces,
  };
  saveConfig(paths.configPath, config);

  const warnings: string[] = [];
  let skills: string[] = [];
  try {
    skills = installSkills(expected, account);
  } catch (err) {
    warnings.push('Skills not installed: ' + String(err instanceof Error ? err.message : err));
  }
  let hooks: Record<string, unknown> = { installed: false, skipped: true };
  if (!args.includes('--no-hooks')) {
    try {
      hooks = installClaudeHooks(paths.homeDir);
      if (hooks.warning) warnings.push(String(hooks.warning));
    } catch (err) {
      hooks = { installed: false, error: String(err) };
      warnings.push('Claude Code hooks not installed: ' + String(err instanceof Error ? err.message : err));
    }
  }
  let connected: ReturnType<typeof connectAndPull> | undefined;
  let hint: string | undefined;
  try {
    connected = connectAndPull(remote, expected, paths.dbPath, config);
  } catch (err) {
    hint = err instanceof StoreError ? CLOUD_KEY_HINT : CLOUD_HINT;
    warnings.push('Context not pulled yet (' + String(err instanceof Error ? err.message : err) + '). ' + hint);
  }
  const key = keyStatus(expected);
  const human = [
    'Daytrace cloud-init · store ' + expected + ' · root ' + root,
    '  skills: ' + skills.length + ' installed',
    '  Claude Code hooks: ' + (hooks.installed ? 'installed' : 'not installed'),
    '  encryption key: ' + (key.key_source ?? 'not set'),
    connected ? '  pulled shared context' : '  pull pending; sessions retry automatically',
  ];
  return {
    code: 0,
    warnings,
    human,
    data: {
      ok: true,
      command: 'cloud-init',
      repo: connected?.info.repo ?? expected,
      root,
      env: 'cloud',
      workspaces,
      installed: skills,
      hooks,
      pulled: connected?.pulled,
      ...key,
      store_schema: connected?.store_schema ?? null,
      warnings,
      hint,
    },
  };
}

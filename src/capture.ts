import fs from 'node:fs';
import path from 'node:path';
import { provider, type Model } from './ai/provider.js';
import { summarize } from './ai/pipeline.js';
import { scanAgentLogs, type AgentLogsScanResult } from './collectors/agents/index.js';
import { scanWorkspaces } from './collectors/git.js';
import { resolveEffectivePolicy } from './collectors/workspace.js';
import { relatedCapture } from './collectors/related.js';
import {
  CAPTURE_FLAGS,
  CAPTURE_VALUE_FLAGS,
  SCAN_FLAGS,
  SCAN_VALUE_FLAGS,
  unknownOption,
} from './core/args.js';
import {
  defaultPolicyForProfile,
  detectEnvKind,
  resolveDaytraceHome,
  resolveDaytracePaths,
  resolveOrCreateMachineId,
} from './core/paths.js';
import { hostRules, stricter } from './core/policy.js';
import type { DaytraceConfig, SyncPolicy, WorkspaceProfile, WorkspaceRootConfig } from './core/types.js';
import { storageReport, validateRetention } from './storage.js';
import { dailyMaintenance, diskUsage } from './retention.js';
import { readPortable } from './skills/install.js';
import { DaytraceStore } from './store/db.js';
import { Remote } from './sync/gh-api.js';
import { sync, SyncError } from './sync/engine.js';

/** A user-facing error with a stable `--json` error code. */
export class CliError extends Error {
  constructor(
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface ParsedFlagResult {
  values: string[];
  error?: string;
}

export function parseFlagValues(argv: readonly string[], flag: string): ParsedFlagResult {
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

export function readConfig(configPath: string): Partial<DaytraceConfig> {
  return fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
}

/** Open the local store with the host rules of this computer. Every command must open it this way. */
export function openStore(dbPath: string, cfg: Partial<DaytraceConfig>) {
  let rules;
  try {
    validateRetention(cfg.retention);
    rules = hostRules(cfg);
  } catch (error) {
    throw new CliError('invalid_config', (error as Error).message);
  }
  return new DaytraceStore(dbPath, rules);
}

export function destination(existing: Partial<DaytraceConfig>, repo?: string, login?: string) {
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

export function diagnosticsFor(store: DaytraceStore, model?: Model) {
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

export type CaptureTrigger = 'manual' | 'scheduled' | 'hook' | 'setup';

export function lastCapturePath(home = resolveDaytraceHome()) {
  return path.join(home, 'last-capture.json');
}

export function readLastCapture(home = resolveDaytraceHome()) {
  try {
    return JSON.parse(fs.readFileSync(lastCapturePath(home), 'utf8'));
  } catch {
    return null;
  }
}

function recordCapture(home: string, record: object) {
  try {
    fs.mkdirSync(home, { recursive: true });
    const file = lastCapturePath(home);
    const temp = file + '.' + process.pid;
    fs.writeFileSync(temp, JSON.stringify(record) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch {
    /* diagnostics only */
  }
}

/** Save cloud-adopted checkouts as personal roots so later captures keep them. */
function registerRoots(configPath: string, dirs: readonly string[]) {
  const cfg = readConfig(configPath);
  const workspaces = [...(cfg.workspaces ?? [])];
  for (const dir of dirs)
    if (!workspaces.some((w) => path.resolve(w.path) === dir)) workspaces.push({ path: dir, profile: 'personal' });
  const temp = configPath + '.' + process.pid;
  fs.writeFileSync(temp, JSON.stringify({ ...cfg, workspaces }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, configPath);
}

const RESTRICTED = {
  host: ', by a host rule',
  clone_or_flag: ', by another clone or an earlier --policy',
};

export interface CaptureOutcome {
  data: Record<string, unknown>;
  human: string[];
  warnings: string[];
}

/**
 * Scan registered (or given) roots and, for capture, sync the result. Without
 * --root, capture covers every registered root (Phase 9).
 */
export async function runCapture(
  argv: readonly string[],
  capture: boolean,
  trigger: CaptureTrigger = 'manual',
): Promise<CaptureOutcome> {
  const flag = (name: string) => {
    const result = parseFlagValues(argv, name);
    if (result.error) throw new CliError('invalid_argument', result.error);
    return result.values;
  };
  const roots = flag('--root');
  const profileRaw = flag('--profile')[0];
  const policyRaw = flag('--policy')[0];
  const extra = flag('--related-root');
  const unknown = capture
    ? unknownOption(argv, CAPTURE_VALUE_FLAGS, CAPTURE_FLAGS)
    : unknownOption(argv, SCAN_VALUE_FLAGS, SCAN_FLAGS);
  if (unknown) throw new CliError('invalid_argument', unknown);
  if (extra.length && (!capture || roots.length !== 1))
    throw new CliError('invalid_argument', '--related-root requires capture with one --root');
  const force = argv.includes('--force-policy');
  if (force && (!policyRaw || !roots.length))
    throw new CliError('invalid_argument', '--force-policy requires --root and --policy');
  const enableGhPr = argv.includes('--gh-pr');
  const unattended = argv.includes('--scheduled') || argv.includes('--hook');
  if (argv.includes('--hook')) trigger = 'hook';
  else if (argv.includes('--scheduled')) trigger = 'scheduled';

  if (profileRaw && profileRaw !== 'personal' && profileRaw !== 'work')
    throw new CliError(
      'invalid_argument',
      `Invalid --profile "${profileRaw}". Expected "personal" or "work".`,
    );
  if (policyRaw && policyRaw !== 'full' && policyRaw !== 'summary-only' && policyRaw !== 'local-only')
    throw new CliError(
      'invalid_argument',
      `Invalid --policy "${policyRaw}". Expected "full", "summary-only", or "local-only".`,
    );
  for (const r of roots)
    if (!fs.existsSync(path.resolve(r)))
      throw new CliError('invalid_path', `Workspace root does not exist: ${path.resolve(r)}`);
  const profileOverride = profileRaw as WorkspaceProfile | undefined;
  const policyOverride = policyRaw as SyncPolicy | undefined;

  const paths = resolveDaytracePaths(resolveDaytraceHome());
  const cfg = readConfig(paths.configPath);
  // `setup --no-agents` keeps sessions out of every unattended capture.
  const skipAgents = argv.includes('--no-agents') || (unattended && cfg.no_agents === true);
  const machineId = resolveOrCreateMachineId(paths);
  const env = detectEnvKind(process.env, cfg.env);
  if (unattended && !cfg.workspaces?.length) throw new Error('Scheduled capture requires registered roots');
  const model = provider(cfg.ai_provider, env, argv.includes('--fast'));
  // Flags for one run may tighten a registered folder. Relaxing it takes --force-policy or init.
  const flagged = new Set<string>();
  const withFlags = (dir: string, old?: WorkspaceRootConfig): WorkspaceRootConfig => {
    const next = { path: dir, profile: profileOverride ?? old?.profile ?? 'personal', policy: policyOverride ?? old?.policy };
    if (!profileOverride && !policyOverride) return next;
    flagged.add(path.resolve(dir));
    return old && !force
      ? { ...next, policy: stricter(resolveEffectivePolicy(old), resolveEffectivePolicy(next)) }
      : next;
  };
  let workspaces: WorkspaceRootConfig[] = [];
  if (roots.length > 0) {
    workspaces = roots.map((r) => {
      const dir = path.resolve(r);
      const old = cfg.workspaces
        ?.filter((w) => dir === w.path || dir.startsWith(w.path + path.sep))
        .sort((a, b) => b.path.length - a.path.length)[0];
      return withFlags(dir, old);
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
    workspaces = (cfg.workspaces ?? []).map((w) => withFlags(w.path, w));
  }
  if (workspaces.length === 0) {
    workspaces = [withFlags(process.cwd())];
  }

  const started = Date.now();
  const store = openStore(paths.dbPath, cfg);
  try {
    const reasons = diagnosticsFor(store, model);
    const policies = [...workspaces, ...(cfg.workspaces ?? [])];
    const repos = scanWorkspaces({
      store,
      workspaces,
      machineId,
      env,
      enableGhPrLookup: enableGhPr,
      roots: policies,
      flag: { policy: policyOverride ?? defaultPolicyForProfile(profileOverride ?? 'personal'), folders: flagged },
      release: force ? (cfg.workspaces ?? []) : undefined,
    });
    const scope = capture ? new Set(repos.map((r) => r.repo_id)) : undefined;
    const related = capture ? relatedCapture(store, machineId, env, repos, policies) : undefined;
    if (extra.length) related?.explicit(extra);
    // Cloud VMs hold only checkouts brought in for this work: add any a session used.
    const adopted: string[] = [];
    const adoptCheckout =
      related && env === 'cloud'
        ? (dir: string) => {
            const result = related.adopt(dir);
            if (!result) return undefined;
            scope!.add(result.repo_id);
            if (!adopted.includes(result.repo_path)) adopted.push(result.repo_path);
            return result.repo_id;
          }
        : undefined;
    const agents: AgentLogsScanResult | null = skipAgents
      ? null
      : await scanAgentLogs({
          store,
          model,
          queueSummaries: !!cfg.ai_provider,
          allowedRepos: scope,
          roots: policies,
          adoptCheckout,
          linkRepositories: related?.link,
          transcriptCacheDir: paths.transcriptCacheDir,
          machineId,
          env,
        });

    if (related?.scope.repos.size || adopted.length) store.applyPolicies(machineId, policies);
    if (adopted.length) registerRoots(paths.configPath, adopted);
    const ai = summarize(
      store,
      paths.transcriptCacheDir,
      skipAgents ? undefined : model,
      capture && !unattended,
      Date.now(),
      scope,
    );
    let result;
    let remoteBytes: number | undefined;
    if (capture) {
      const { expected, remote } = destination(cfg);
      try {
        result = sync(
          store,
          machineId,
          paths.transcriptCacheDir,
          expected,
          remote,
          new Date(),
          policies,
          scope,
          skipAgents,
          related?.scope,
        );
      } catch (error) {
        recordCapture(paths.homeDir, {
          at: new Date(started).toISOString(),
          ok: false,
          trigger,
          error: String(error instanceof Error ? error.message : error),
          code: error instanceof SyncError ? error.code : undefined,
          outbox: store.listOutbox().length,
          repos: repos.length,
        });
        throw error;
      }
      remoteBytes = remote.sizeBytes;
      recordCapture(paths.homeDir, {
        at: new Date(started).toISOString(),
        ok: true,
        trigger,
        outbox: result.outbox,
        repos: repos.length,
        sessions: agents?.sessions_updated ?? 0,
      });
    }
    const maintain = argv.includes('--maintenance');
    const maintenance = result && !skipAgents && (maintain || cfg.retention?.max_local_size_mb)
      ? dailyMaintenance(store, paths.transcriptCacheDir, destination(cfg).remote, result.repo,
          Date.now(), cfg.retention, !maintain)
      : undefined;
    const human: string[] = [];
    const warnings: string[] = [];
    let storage;
    if (result) {
      try {
        storage = storageReport(store, diskUsage(paths), cfg.retention, result.repo, remoteBytes);
        warnings.push(...storage.warnings);
      } catch {
        warnings.push('Could not sample storage. Run daytrace stats.');
      }
    }
    if (reasons.size) warnings.push('AI fallback: ' + [...reasons].join(', '));
    if (ai.failed) warnings.push(`AI summaries pending retry: ${ai.failed}`);
    for (const r of repos)
      if (r.branch_scan_failed) warnings.push(`Branch listing failed for ${r.repo_id}; kept previous state.`);
    if (result)
      human.push(
        `Synced ${result.repo} · ${result.writes} writes · ${result.pulled} new events · ${ai.summarized} summaries`,
      );
    for (const dir of adopted) human.push('Added checkout used in this session: ' + dir);
    for (const id of related?.scope.links ?? []) human.push('Linked Git workstream ' + id);
    human.push(`Scanned ${repos.length} git repo(s) [machine=${machineId}, env=${env}]:`);
    for (const r of repos)
      human.push(
        `  - ${r.repo_id} (${r.policy}${r.restricted_by ? RESTRICTED[r.restricted_by] : ''}): ${r.active_branches.length} active, ${r.deleted_branches.length} deleted, ${r.docs_found} docs (+${r.events_inserted} events)`,
      );
    if (agents) {
      for (const failure of agents.failures) warnings.push(`Scan warning for ${failure.file}: ${failure.reason}`);
      human.push(
        `Agent logs: ${agents.files_checked} file(s) checked, ${agents.sessions_updated} session(s) updated (+${agents.events_inserted} events, ${agents.wmux_enriched} wmux-enriched)`,
      );
    }
    if (maintenance) human.push(JSON.stringify(maintenance));
    return {
      human,
      warnings,
      data: {
        maintenance,
        storage,
        command: capture ? 'capture' : 'scan',
        ai: { ...ai, fallbacks: [...reasons] },
        sync: result,
        machine_id: machineId,
        env,
        related: related?.scope.links.size
          ? { repositories: [...related.scope.repos], workstreams: [...related.scope.links] }
          : undefined,
        repos_scanned: repos.length,
        adopted: adopted.length ? adopted : undefined,
        repos,
        agents,
      },
    };
  } finally {
    store.close();
  }
}

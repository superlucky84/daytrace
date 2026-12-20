import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DaytraceConfig, EnvKind, SyncPolicy, WorkspaceProfile } from './types.js';

export interface DaytracePaths {
  homeDir: string;
  dbPath: string;
  configPath: string;
  outboxDir: string;
  transcriptCacheDir: string;
}

export function resolveDaytraceHome(
  env: NodeJS.ProcessEnv = process.env,
  userHome: string = os.homedir(),
): string {
  const explicit = env.DAYTRACE_HOME?.trim();
  if (explicit) return path.resolve(explicit);
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) return path.resolve(xdg, 'daytrace');
  return path.join(userHome, '.local', 'share', 'daytrace');
}

export function resolveDaytracePaths(homeDir: string = resolveDaytraceHome()): DaytracePaths {
  return {
    homeDir,
    dbPath: path.join(homeDir, 'daytrace.sqlite'),
    configPath: path.join(homeDir, 'config.json'),
    outboxDir: path.join(homeDir, 'outbox'),
    transcriptCacheDir: path.join(homeDir, 'cache', 'transcripts'),
  };
}

function isTruthyEnv(val: string | undefined): boolean {
  if (!val) return false;
  const normalized = val.trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false' && normalized !== 'no';
}

/**
 * `configured` is the kind `cloud-init` stored in config.json. It covers setup
 * scripts that run before the agent's own environment variables exist.
 */
export function detectEnvKind(env: NodeJS.ProcessEnv = process.env, configured?: EnvKind): EnvKind {
  const explicit = env.DAYTRACE_ENV?.trim().toLowerCase();
  if (explicit === 'cloud') return 'cloud';
  if (explicit === 'local') return 'local';
  if (
    isTruthyEnv(env.CODESPACES) ||
    isTruthyEnv(env.CLOUD_SHELL) ||
    isTruthyEnv(env.ANTIGRAVITY_REMOTE) ||
    isTruthyEnv(env.CONTAINER_ID) ||
    isTruthyEnv(env.CLAUDE_CODE_REMOTE)
  ) {
    return 'cloud';
  }
  return configured === 'cloud' ? 'cloud' : 'local';
}

export function defaultPolicyForProfile(profile: WorkspaceProfile): SyncPolicy {
  return profile === 'work' ? 'summary-only' : 'full';
}

function sanitizeSlug(raw: string, maxLen: number = 24): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return slug || 'host';
}

function formatUtcDateCompact(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

export function resolveOrCreateMachineId(
  paths: DaytracePaths = resolveDaytracePaths(),
  options: {
    env?: NodeJS.ProcessEnv;
    hostname?: string;
    now?: Date;
    persist?: boolean;
  } = {},
): string {
  const env = options.env ?? process.env;
  const explicit = env.DAYTRACE_MACHINE_ID?.trim();
  if (explicit) return sanitizeSlug(explicit, 64);

  let configured: EnvKind | undefined;
  if (fs.existsSync(paths.configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) as Partial<DaytraceConfig>;
      if (typeof parsed.machine_id === 'string' && parsed.machine_id.trim()) {
        return parsed.machine_id.trim();
      }
      configured = parsed.env;
    } catch {
      // Fall through and regenerate cleanly if config is unreadable
    }
  }

  const envKind = detectEnvKind(env, configured);
  const randHex = crypto.randomBytes(4).toString('hex');
  const machineId =
    envKind === 'cloud'
      ? `cloud-${formatUtcDateCompact(options.now ?? new Date())}-${randHex}`
      : `${sanitizeSlug(options.hostname ?? os.hostname())}-${randHex}`;

  if (options.persist !== false) {
    fs.mkdirSync(paths.homeDir, { recursive: true });
    let config: DaytraceConfig = {
      schema_version: 1,
      machine_id: machineId,
      workspaces: [],
    };
    if (fs.existsSync(paths.configPath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(paths.configPath, 'utf8')) as Partial<DaytraceConfig>;
        config = {
          ...existing,
          schema_version: existing.schema_version ?? 1,
          machine_id: machineId,
          workspaces: Array.isArray(existing.workspaces) ? existing.workspaces : [],
        };
      } catch {
        // Keep fresh config
      }
    }
    fs.writeFileSync(paths.configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  }

  return machineId;
}

import fs from 'node:fs';
import path from 'node:path';
import { defaultPolicyForProfile } from '../core/paths.js';
import type { SyncPolicy, WorkspaceProfile, WorkspaceRootConfig } from '../core/types.js';

export interface DiscoveredRepo {
  repoPath: string;
  workspaceRoot: string;
  profile: WorkspaceProfile;
  policy: SyncPolicy;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-test',
  'build',
  '.next',
  '.turbo',
  'vendor',
  'target',
  '__pycache__',
  '.venv',
]);

export function resolveEffectivePolicy(workspace: WorkspaceRootConfig): SyncPolicy {
  return workspace.policy ?? defaultPolicyForProfile(workspace.profile);
}

function isGitRepoDir(dirPath: string): boolean {
  const gitMarker = path.join(dirPath, '.git');
  try {
    const stat = fs.lstatSync(gitMarker);
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

export interface DiscoverReposOptions {
  maxDepth?: number;
}

/**
 * Discovers Git repositories under configured workspace roots without following symbolic links.
 * More-specific workspace rules (deeper paths, e.g. ~/work/secret-repo -> local-only) ALWAYS take
 * precedence over broader parent roots (e.g. ~/work -> summary-only), regardless of array order (H-5).
 */
export function discoverGitRepos(
  workspaces: readonly WorkspaceRootConfig[],
  options: DiscoverReposOptions = {},
): DiscoveredRepo[] {
  const maxDepth = options.maxDepth ?? 4;
  const normalized = workspaces
    .map((ws) => {
      const rootAbs = path.resolve(ws.path);
      let realRoot = rootAbs;
      try {
        realRoot = fs.realpathSync(rootAbs);
      } catch {
        // Non-existent root handled below
      }
      return {
        ws,
        rootAbs,
        realRoot,
        policy: resolveEffectivePolicy(ws),
      };
    })
    .filter((item) => fs.existsSync(item.rootAbs))
    // Most-specific (longest realRoot) first so nested overrides always win
    .sort((a, b) => b.realRoot.length - a.realRoot.length);

  const discovered: DiscoveredRepo[] = [];
  const seenRepos = new Set<string>();

  for (const item of normalized) {
    const walk = (dir: string, depth: number): void => {
      let realDir: string;
      try {
        realDir = fs.realpathSync(dir);
      } catch {
        return;
      }
      if (seenRepos.has(realDir)) return;

      if (isGitRepoDir(dir)) {
        seenRepos.add(realDir);
        discovered.push({
          repoPath: dir,
          workspaceRoot: item.rootAbs,
          profile: item.ws.profile,
          policy: item.policy,
        });
        return;
      }

      if (depth >= maxDepth) return;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (!entry.isDirectory()) continue;
        if (SKIP_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.config') continue;
        walk(path.join(dir, entry.name), depth + 1);
      }
    };

    walk(item.rootAbs, 0);
  }

  return discovered.sort((a, b) => (a.repoPath < b.repoPath ? -1 : a.repoPath > b.repoPath ? 1 : 0));
}

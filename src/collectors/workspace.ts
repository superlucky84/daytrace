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
    // Support both normal .git directory and worktree/submodule .git file (never follow symlinks)
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

export interface DiscoverReposOptions {
  maxDepth?: number;
}

/**
 * Discovers Git repositories under configured workspace roots without following symbolic links
 * or mutating any directory.
 */
export function discoverGitRepos(
  workspaces: readonly WorkspaceRootConfig[],
  options: DiscoverReposOptions = {},
): DiscoveredRepo[] {
  const maxDepth = options.maxDepth ?? 4;
  const discovered: DiscoveredRepo[] = [];
  const seenRepos = new Set<string>();

  for (const ws of workspaces) {
    const rootAbs = path.resolve(ws.path);
    if (!fs.existsSync(rootAbs)) continue;
    const policy = resolveEffectivePolicy(ws);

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
          workspaceRoot: rootAbs,
          profile: ws.profile,
          policy,
        });
        // Do not descend inside a discovered git repository looking for nested repos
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

    walk(rootAbs, 0);
  }

  return discovered.sort((a, b) => a.repoPath.localeCompare(b.repoPath));
}

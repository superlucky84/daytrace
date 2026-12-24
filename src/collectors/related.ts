import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EnvKind, WorkspaceRootConfig } from '../core/types.js';
import type { DaytraceStore } from '../store/db.js';
import { discoverGitRepos, resolveEffectivePolicy } from './workspace.js';
import { relatedGitContext, resolveRepoIdentity, scanGitRepo, type RepoScanResult } from './git.js';

export interface RelatedScope {
  repos: Set<string>;
  links: Set<string>;
}

// Never treat free-form commands as filesystem instructions. Walk only known
// checkout paths and reject symlinks and nested, unregistered repositories.
function contains(root: string, file: string) {
  return file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

export function relatedCapture(
  store: DaytraceStore,
  machineId: string,
  env: EnvKind,
  selected: RepoScanResult[],
  roots: WorkspaceRootConfig[],
) {
  const initial = new Map(selected.map((r) => [r.repo_path, r]));
  const scanned = new Map(initial);
  const scope: RelatedScope = { repos: new Set(), links: new Set() };
  const evidence = new Map<string, ReturnType<typeof relatedGitContext>>();
  let approved: Set<string> | undefined;

  function resolve(file: string) {
    if (!path.isAbsolute(file)) return;
    const absolute = path.resolve(file);
    if (!approved) {
      approved = new Set();
      for (const r of discoverGitRepos(roots)) {
        if (r.profile === 'personal' && r.policy === 'full') approved.add(r.repoPath);
      }
      for (const dir of initial.keys()) approved.add(dir);
    }
    for (let dir = absolute; ; dir = path.dirname(dir)) {
      if (approved.has(dir)) {
        const configured = roots.filter((r) => contains(path.resolve(r.path), absolute));
        if (configured.some((r) => r.profile !== 'personal' || resolveEffectivePolicy(r) !== 'full')) return;
        let part = dir;
        if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return;
        for (const segment of path.relative(dir, absolute).split(path.sep)) {
          if (!segment) continue;
          part = path.join(part, segment);
          if (
            fs.lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink() ||
            fs.existsSync(path.join(part, '.git'))
          )
            return;
        }
        return dir;
      }
      if (path.dirname(dir) === dir) return;
    }
  }

  function link(sources: ReadonlySet<string>, session: string, time: number, prefer?: string) {
    if (sources.size < 2) return;
    const paths = new Set<string>();
    for (const file of sources) {
      const dir = resolve(file);
      if (!dir) return;
      paths.add(dir);
    }
    const anchor =
      [...paths].find((dir) => prefer !== undefined && initial.get(dir)?.repo_id === prefer) ??
      [...paths].find((dir) => initial.has(dir));
    if (!anchor || paths.size < 2) return;
    const ids = new Map<string, string>();
    for (const dir of paths) {
      const id = scanned.get(dir)?.repo_id ?? resolveRepoIdentity(dir).repoId;
      const policy = store.getRepoPolicy(id);
      if (policy && (policy.policy !== 'full' || policy.profile !== 'personal')) return;
      // A repository never scanned before has no recorded policy, but a host rule may cover it.
      if ((store.hostPolicy(id) ?? 'full') !== 'full') return;
      if ([...ids.values()].includes(id)) return;
      ids.set(dir, id);
    }
    const repos = [...ids.values()].sort();
    const hash = createHash('sha256')
      .update(JSON.stringify([session, repos]))
      .digest('hex')
      .slice(0, 24);
    const key = 'ws-related-' + hash;
    const snapshots = [];
    for (const [repoPath, id] of ids) {
      let result = scanned.get(repoPath);
      if (!result) {
        result = scanGitRepo({ store, repoPath, machineId, env, policy: 'full', profile: 'personal' });
        if (result.repo_id !== id) throw new Error('Repository identity changed during capture');
        selected.push(result);
        scanned.set(repoPath, result);
        scope.repos.add(id);
      }
      if (!evidence.has(id)) evidence.set(id, relatedGitContext(result, Date.now()));
      snapshots.push(evidence.get(id)!);
    }
    store.upsertWorkstream({
      workstream_id: key,
      title: repos.map((id) => id.split('/').pop()).join(' + '),
      status: 'active',
      repos,
      sessions: [],
      tags: ['related-git'],
      open_items: [],
      summary: snapshots.map((s) => s.summary).join(' · '),
      branches: snapshots.flatMap((s) => s.branches),
      docs: snapshots.flatMap((s) => s.docs),
      last_activity_at: time,
    });
    scope.links.add(key);
    return { anchor: initial.get(anchor)!.repo_id };
  }
  function explicit(dirs: string[]) {
    if (initial.size !== 1) throw new Error('--related-root requires one starting Git repository');
    const sources = new Set([...initial.keys(), ...dirs.map((d) => path.resolve(d))]);
    if (
      dirs.some((d) => resolve(path.resolve(d)) !== path.resolve(d)) ||
      !link(sources, 'explicit', Date.now())
    )
      throw new Error('--related-root requires distinct registered personal/full Git repositories');
  }
  /**
   * Cloud only (Phase 9.6): take a checkout a session actually used into this capture
   * as a personal/full root. Refuses symlinks and anything already restricted.
   */
  function adopt(dir: string): RepoScanResult | undefined {
    const absolute = path.resolve(dir);
    const known = scanned.get(absolute);
    if (known && initial.has(absolute)) return known;
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || !fs.existsSync(path.join(absolute, '.git'))) return;
    if (
      roots.some(
        (r) =>
          contains(path.resolve(r.path), absolute) && (r.profile !== 'personal' || resolveEffectivePolicy(r) !== 'full'),
      )
    )
      return;
    const { repoId } = resolveRepoIdentity(absolute);
    const prior = store.getRepoPolicy(repoId);
    if (prior && (prior.policy !== 'full' || prior.profile !== 'personal')) return;
    if ((store.hostPolicy(repoId) ?? 'full') !== 'full') return;
    const result =
      known ?? scanGitRepo({ store, repoPath: absolute, machineId, env, policy: 'full', profile: 'personal' });
    if (!known) selected.push(result);
    if (!roots.some((r) => path.resolve(r.path) === absolute)) roots.push({ path: absolute, profile: 'personal' });
    initial.set(absolute, result);
    scanned.set(absolute, result);
    approved?.add(absolute);
    return result;
  }
  return { scope, link, explicit, adopt };
}

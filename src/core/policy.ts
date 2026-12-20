import path from 'node:path';
import type { DaytraceStore } from '../store/db.js';
import type { WorkspaceRootConfig, SyncPolicy } from './types.js';
import { resolveEffectivePolicy } from '../collectors/workspace.js';

export function stricter(a: SyncPolicy = 'full', b: SyncPolicy = 'full'): SyncPolicy {
  if (a === 'local-only' || b === 'local-only') return 'local-only';
  return a === 'full' && b === 'full' ? 'full' : 'summary-only';
}

export function effectivePolicies(store: DaytraceStore, machine: string, roots: WorkspaceRootConfig[]) {
  const policies = new Map(store.listRepoPolicies().map((r) => [r.repo_id, r.policy]));
  // A newly restricted root takes effect even before the next scan.
  const ordered = [...roots].sort((a, b) => b.path.length - a.path.length);
  for (const entry of store.listMachinePaths(machine)) {
    const root = ordered.find((r) => {
      const relative = path.relative(r.path, entry.local_path);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
    if (root)
      for (const match of ordered.filter((r) => r.path === root.path)) {
        policies.set(entry.repo_id, stricter(policies.get(entry.repo_id), resolveEffectivePolicy(match)));
      }
  }
  return policies;
}

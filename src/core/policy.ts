import type { DaytraceStore } from '../store/db.js';
import { resolveEffectivePolicy } from '../collectors/workspace.js';
import { contains } from './locate.js';
import type { DaytraceConfig, SyncPolicy, WorkspaceRootConfig } from './types.js';

export function stricter(a: SyncPolicy = 'full', b: SyncPolicy = 'full'): SyncPolicy {
  if (a === 'local-only' || b === 'local-only') return 'local-only';
  return a === 'full' && b === 'full' ? 'full' : 'summary-only';
}

/** Policies by Git remote host. They only ever tighten what a folder allows (RQ-24). */
export interface HostRules {
  hosts: readonly { host: string; policy: SyncPolicy }[];
  unknown?: SyncPolicy;
}

export const NO_HOST_RULES: HostRules = { hosts: [] };

/** Read the rules from config.json. A rule that could never match stops the command instead. */
export function hostRules(config: Partial<DaytraceConfig>): HostRules {
  const policy = (value: unknown, name: string): SyncPolicy => {
    if (value === 'full' || value === 'summary-only' || value === 'local-only') return value;
    throw new Error(`Invalid policy for ${name} in config.json. Use "full", "summary-only" or "local-only".`);
  };
  const hosts = Object.entries(config.host_policies ?? {}).map(([key, value]) => {
    const host = key.toLowerCase().replace(/\/+$/, '');
    if (!/^[^\s:*?@/]+(\/[^\s:*?@/]+)*$/.test(host))
      throw new Error(
        `Invalid host_policies key "${key}" in config.json. Use a host such as "git.example.com" or "git.example.com/group", without a scheme, port or wildcard.`,
      );
    return { host, policy: policy(value, `host_policies["${key}"]`) };
  });
  const unknown = config.default_unknown_host_policy;
  return { hosts, ...(unknown === undefined ? {} : { unknown: policy(unknown, 'default_unknown_host_policy') }) };
}

export function hostPolicy(rules: HostRules, repoId: string): SyncPolicy | undefined {
  if (repoId === 'unmapped:local') return undefined;
  const id = repoId.startsWith('local:') ? 'local' : repoId.toLowerCase();
  const matched = rules.hosts.filter(({ host }) => id === host || id.startsWith(host + '/'));
  return matched.length ? matched.map((rule) => rule.policy).reduce((a, b) => stricter(a, b)) : rules.unknown;
}

/** What the deepest registered folder says about a path. Two rules for one folder: the stricter wins. */
export function rootPolicy(roots: readonly WorkspaceRootConfig[], target: string): SyncPolicy | undefined {
  const covering = roots.filter((r) => contains(r.path, target)).sort((a, b) => b.path.length - a.path.length);
  return covering
    .filter((r) => r.path === covering[0]!.path)
    .map(resolveEffectivePolicy)
    .reduce<SyncPolicy | undefined>((a, b) => stricter(a, b), undefined);
}

export function effectivePolicies(store: DaytraceStore, machine: string, roots: readonly WorkspaceRootConfig[]) {
  const policies = new Map(
    store.listRepoPolicies().map((r) => [r.repo_id, stricter(r.policy, store.hostPolicy(r.repo_id))]),
  );
  // A newly restricted root takes effect even before the next scan, through any clone in it.
  for (const clone of store.listClones(machine)) {
    const own = rootPolicy(roots, clone.local_path);
    if (own) policies.set(clone.repo_id, stricter(policies.get(clone.repo_id), own));
  }
  return policies;
}

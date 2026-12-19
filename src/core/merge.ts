import type {
  BranchRecord,
  DocLink,
  SessionRef,
  Workstream,
  WorkstreamCatalog,
} from './types.js';

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
}

function mergeBranches(
  a: readonly BranchRecord[],
  b: readonly BranchRecord[],
): BranchRecord[] {
  const map = new Map<string, BranchRecord>();
  for (const br of [...a, ...b]) {
    const key = `${br.repo_id}\0${br.name}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...br });
      continue;
    }
    const newer = br.last_seen_at >= prev.last_seen_at ? br : prev;
    const older = newer === br ? prev : br;
    map.set(key, {
      ...older,
      ...newer,
      merged_pr: newer.merged_pr ?? older.merged_pr,
      merged_sha: newer.merged_sha ?? older.merged_sha,
      last_head_sha: newer.last_head_sha ?? older.last_head_sha,
      last_seen_at: Math.max(prev.last_seen_at, br.last_seen_at),
    });
  }
  return [...map.values()].sort((x, y) => {
    const repoCmp = x.repo_id.localeCompare(y.repo_id);
    return repoCmp !== 0 ? repoCmp : x.name.localeCompare(y.name);
  });
}

function mergeDocs(a: readonly DocLink[], b: readonly DocLink[]): DocLink[] {
  const map = new Map<string, DocLink>();
  for (const d of [...a, ...b]) {
    const key = `${d.repo_id}\0${d.rel_path}`;
    const prev = map.get(key);
    if (!prev || (d.mtime_ms ?? 0) >= (prev.mtime_ms ?? 0)) {
      map.set(key, { ...prev, ...d });
    }
  }
  return [...map.values()].sort((x, y) => {
    const repoCmp = x.repo_id.localeCompare(y.repo_id);
    return repoCmp !== 0 ? repoCmp : x.rel_path.localeCompare(y.rel_path);
  });
}

function mergeSessions(
  a: readonly SessionRef[],
  b: readonly SessionRef[],
): SessionRef[] {
  const map = new Map<string, SessionRef>();
  for (const s of [...a, ...b]) {
    const key = `${s.provider}\0${s.session_id}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...s });
      continue;
    }
    const newer = (s.last_seen_at ?? 0) >= (prev.last_seen_at ?? 0) ? s : prev;
    const older = newer === s ? prev : s;
    map.set(key, {
      ...older,
      ...newer,
      transcript_ref: newer.transcript_ref ?? older.transcript_ref,
      wmux_tower: newer.wmux_tower ?? older.wmux_tower,
      last_seen_at: Math.max(prev.last_seen_at ?? 0, s.last_seen_at ?? 0) || undefined,
    });
  }
  return [...map.values()].sort((x, y) => {
    const pCmp = x.provider.localeCompare(y.provider);
    return pCmp !== 0 ? pCmp : x.session_id.localeCompare(y.session_id);
  });
}

/**
 * Field-level set-union merge for concurrent updates to the same workstream_id (DC-12).
 * Prevents LWW loss of repos, branches, docs, sessions, tags, and open_items.
 */
export function mergeWorkstream(a: Workstream, b: Workstream): Workstream {
  if (a.workstream_id !== b.workstream_id) {
    throw new Error(
      `Cannot merge workstreams with different IDs: ${a.workstream_id} vs ${b.workstream_id}`,
    );
  }
  const newer = b.last_activity_at >= a.last_activity_at ? b : a;
  const older = newer === b ? a : b;

  return {
    workstream_id: a.workstream_id,
    title: newer.title || older.title,
    status: newer.status,
    summary: newer.summary || older.summary,
    open_items: uniqueSorted([...a.open_items, ...b.open_items]),
    tags: uniqueSorted([...a.tags, ...b.tags]),
    repos: uniqueSorted([...a.repos, ...b.repos]),
    branches: mergeBranches(a.branches, b.branches),
    docs: mergeDocs(a.docs, b.docs),
    sessions: mergeSessions(a.sessions, b.sessions),
    last_activity_at: Math.max(a.last_activity_at, b.last_activity_at),
  };
}

export function mergeWorkstreamCatalog(
  remote: WorkstreamCatalog,
  incoming: readonly Workstream[],
  nowMs: number = Date.now(),
): WorkstreamCatalog {
  const byId = new Map<string, Workstream>();
  for (const ws of remote.workstreams) {
    byId.set(ws.workstream_id, ws);
  }
  for (const ws of incoming) {
    const prev = byId.get(ws.workstream_id);
    byId.set(ws.workstream_id, prev ? mergeWorkstream(prev, ws) : ws);
  }
  return {
    schema_version: Math.max(remote.schema_version, 1),
    updated_at: Math.max(remote.updated_at, nowMs),
    workstreams: [...byId.values()].sort((x, y) =>
      x.workstream_id.localeCompare(y.workstream_id),
    ),
  };
}

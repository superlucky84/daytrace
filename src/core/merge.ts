import type {
  BranchRecord,
  CommitRef,
  DocLink,
  FileRef,
  PromptRef,
  SessionRef,
  Workstream,
  WorkstreamCatalog,
} from './types.js';

export const MAX_COMMITS = 20;
export const MAX_FILES = 40;
export const MAX_PROMPTS = 5;
const DAY_MS = 86_400_000;

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))].sort(cmpStr);
}

function pickNewerTieBreak<T>(a: T, b: T, tsA: number, tsB: number, tieKey: (x: T) => string): [T, T] {
  if (tsB > tsA) return [b, a];
  if (tsA > tsB) return [a, b];
  return cmpStr(tieKey(b), tieKey(a)) >= 0 ? [b, a] : [a, b];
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
    const [newer, older] = pickNewerTieBreak(
      prev,
      br,
      prev.last_seen_at,
      br.last_seen_at,
      (x) => `${x.state}\0${x.merged_sha ?? ''}\0${x.last_head_sha ?? ''}`,
    );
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
    const repoCmp = cmpStr(x.repo_id, y.repo_id);
    return repoCmp !== 0 ? repoCmp : cmpStr(x.name, y.name);
  });
}

function mergeDocs(a: readonly DocLink[], b: readonly DocLink[]): DocLink[] {
  const map = new Map<string, DocLink>();
  for (const d of [...a, ...b]) {
    const key = `${d.repo_id}\0${d.rel_path}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...d });
      continue;
    }
    const [newer, older] = pickNewerTieBreak(
      prev,
      d,
      prev.mtime_ms ?? 0,
      d.mtime_ms ?? 0,
      (x) => `${x.kind}\0${x.rel_path}`,
    );
    map.set(key, {
      ...older,
      ...newer,
      mtime_ms: Math.max(prev.mtime_ms ?? 0, d.mtime_ms ?? 0) || undefined,
    });
  }
  return [...map.values()].sort((x, y) => {
    const repoCmp = cmpStr(x.repo_id, y.repo_id);
    return repoCmp !== 0 ? repoCmp : cmpStr(x.rel_path, y.rel_path);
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
    const [newer, older] = pickNewerTieBreak(
      prev,
      s,
      prev.last_seen_at ?? 0,
      s.last_seen_at ?? 0,
      (x) => `${x.transcript_ref ?? ''}\0${x.wmux_tower ?? ''}`,
    );
    map.set(key, {
      ...older,
      ...newer,
      transcript_ref: newer.transcript_ref ?? older.transcript_ref,
      wmux_tower: newer.wmux_tower ?? older.wmux_tower,
      last_seen_at: Math.max(prev.last_seen_at ?? 0, s.last_seen_at ?? 0) || undefined,
    });
  }
  return [...map.values()].sort((x, y) => {
    const pCmp = cmpStr(x.provider, y.provider);
    return pCmp !== 0 ? pCmp : cmpStr(x.session_id, y.session_id);
  });
}

/**
 * Keyed union that keeps the newest `limit` entries. Selecting the top entries of a
 * total order keeps the merge commutative and associative across machines.
 */
function newest<T extends { at: number }>(
  items: readonly T[],
  key: (x: T) => string,
  limit: number,
): T[] | undefined {
  if (!items.length) return undefined;
  const map = new Map<string, T>();
  for (const item of items) {
    const k = key(item);
    const prev = map.get(k);
    if (!prev || item.at > prev.at || (item.at === prev.at && JSON.stringify(item) > JSON.stringify(prev)))
      map.set(k, { ...item });
  }
  return [...map.values()]
    .sort((x, y) => y.at - x.at || cmpStr(key(x), key(y)))
    .slice(0, limit);
}

export function mergeCommits(...lists: (readonly CommitRef[] | undefined)[]) {
  return newest(lists.flatMap((l) => l ?? []), (c) => c.sha, MAX_COMMITS);
}
export function mergeFiles(...lists: (readonly FileRef[] | undefined)[]) {
  return newest(lists.flatMap((l) => l ?? []), (f) => f.path, MAX_FILES);
}
export function mergePrompts(...lists: (readonly PromptRef[] | undefined)[]) {
  return newest(lists.flatMap((l) => l ?? []), (p) => p.text, MAX_PROMPTS);
}

/**
 * Agent and curated summaries outrank Git state text. A curated summary (AI or
 * checkpoint) also stays ahead of agent replies for one day.
 */
function summaryScore(w: Workstream): number {
  if (!w.summary) return -Infinity;
  const at = w.summary_at ?? w.last_activity_at;
  const rank = w.summary_rank ?? 0;
  return rank <= 0 ? at - 1e13 : at + (rank - 1) * DAY_MS;
}

/**
 * Field-level set-union merge for concurrent updates to the same workstream_id (DC-12).
 * Commutative even on equal timestamps via deterministic tie-breaking.
 */
export function mergeWorkstream(a: Workstream, b: Workstream): Workstream {
  if (a.workstream_id !== b.workstream_id) {
    throw new Error(
      `Cannot merge workstreams with different IDs: ${a.workstream_id} vs ${b.workstream_id}`,
    );
  }
  const [newer, older] = pickNewerTieBreak(
    a,
    b,
    a.last_activity_at,
    b.last_activity_at,
    (x) => `${x.status}\0${x.title}\0${x.summary}`,
  );

  const [summaryWin] = pickNewerTieBreak(
    a,
    b,
    summaryScore(a),
    summaryScore(b),
    (x) => `${x.summary}\0${x.summary_rank ?? 0}\0${x.summary_at ?? 0}`,
  );
  const [statusWin] = pickNewerTieBreak(
    a,
    b,
    a.status_at ?? a.last_activity_at,
    b.status_at ?? b.last_activity_at,
    (x) => `${x.status}\0${x.state_note ?? ''}\0${x.status_at ?? 0}`,
  );
  const noted = [a, b].filter((x) => x.state_note);
  const [noteWin] =
    noted.length === 2
      ? pickNewerTieBreak(
          a,
          b,
          a.state_at ?? a.status_at ?? a.last_activity_at,
          b.state_at ?? b.status_at ?? b.last_activity_at,
          (x) => `${x.state_note}\0${x.state_at ?? 0}`,
        )
      : noted;
  const optional = {
    summary_rank: summaryWin.summary_rank,
    summary_at: summaryWin.summary_at,
    state_note: noteWin?.state_note,
    state_at: noteWin?.state_at,
    status_at: statusWin.status_at,
    commits: mergeCommits(a.commits, b.commits),
    files: mergeFiles(a.files, b.files),
    prompts: mergePrompts(a.prompts, b.prompts),
  };
  for (const key of Object.keys(optional) as (keyof typeof optional)[])
    if (optional[key] === undefined) delete optional[key];

  return {
    workstream_id: a.workstream_id,
    title: newer.title || older.title,
    status: statusWin.status,
    summary: summaryWin.summary || newer.summary || older.summary,
    ...optional,
    ...(a.decisions || b.decisions ? {decisions:uniqueSorted([...(a.decisions??[]),...(b.decisions??[])])}:{}),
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
  for (const ws of [...remote.workstreams, ...incoming]) {
    const prev = byId.get(ws.workstream_id);
    byId.set(ws.workstream_id, prev ? mergeWorkstream(prev, ws) : ws);
  }
  return {
    schema_version: Math.max(remote.schema_version, 1),
    updated_at: Math.max(remote.updated_at, nowMs),
    workstreams: [...byId.values()].sort((x, y) =>
      cmpStr(x.workstream_id, y.workstream_id),
    ),
  };
}

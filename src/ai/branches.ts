import { branchCursorKey, classifyDeletedBranch, detectDefaultBranch, type BranchSnapshot } from '../collectors/git.js';
import { redactText } from '../core/redaction.js';
import type { BranchRecord, BranchState, CommitRef, TurnSnippet, Workstream } from '../core/types.js';
import type { DaytraceStore } from '../store/db.js';
import { queryTokens } from '../store/search.js';
import { searchTurns, type TurnMatch } from '../store/turns.js';
import { argumentsFor } from './commands.js';
import { inspectClone, lastCheckouts, localTime, mapLimit, namesRepo, newestChange, type CloneState, type Head } from './live-git.js';
import { DAY } from './pipeline.js';

const STATES: Record<string, BranchState | undefined> = {
  all: undefined,
  active: 'active',
  merged: 'merged_deleted',
  deleted: 'deleted_unmerged',
};

/** Rows found only by what was said show an excerpt; reading one costs a few milliseconds. */
const MAX_EXCERPTS = 20;

export interface BranchRow {
  repo_id: string;
  local_path: string | null;
  branch: string;
  state: BranchState;
  current: boolean;
  /** Uncommitted changes. Null when not checked out here or not known. */
  dirty: boolean | null;
  last_activity_at: number;
  commit?: CommitRef;
  merged_pr?: number;
  summary: string;
  workstream_id?: string;
  snippets?: TurnSnippet[];
}

interface Entry {
  repo_id: string;
  name: string;
  record?: BranchRecord;
  cards: Map<string, Workstream>;
  /** Latest conversation held on this branch. */
  talked: number;
  live: { clone: CloneState; head: Head }[];
  isDefault: boolean;
}

/** Recent branches of every repository: recorded cards under the current state of local clones. */
export async function branches(store: DaytraceStore, machine: string, args: readonly string[]) {
  const { params, text } = argumentsFor(args, ['--repo', '--days', '--state'], ['--all']);
  const days = params.get('--days');
  const stateName = params.get('--state') ?? 'all';
  if (days !== undefined && !/^[1-9]\d{0,4}$/.test(days)) throw new Error('Use --days N');
  if (!Object.hasOwn(STATES, stateName)) throw new Error('Use --state active, merged, deleted or all');
  const wanted = params.get('--repo');
  const cutoff = Date.now() - Number(days ?? 30) * DAY;

  const entries = new Map<string, Entry>();
  const entry = (repo_id: string, name: string) => {
    const key = repo_id + '\0' + name;
    let found = entries.get(key);
    if (!found) {
      found = { repo_id, name, cards: new Map(), talked: 0, live: [], isDefault: name === 'main' || name === 'master' };
      entries.set(key, found);
    }
    return found;
  };
  const cards = new Map(store.listWorkstreams(-1).map((w) => [w.workstream_id, w]));
  for (const card of cards.values())
    for (const record of card.branches) {
      if (!namesRepo(record.repo_id, wanted)) continue;
      const row = entry(record.repo_id, record.name);
      row.cards.set(card.workstream_id, card);
      if (!row.record || record.last_seen_at > row.record.last_seen_at) row.record = record;
      if (card.tags.includes('default-branch') && card.branches.length === 1) row.isDefault = true;
    }

  // Branches of the clones on this computer come from Git itself, not from the last scan.
  const clones = store.clonesOnDisk(machine).filter((clone) => namesRepo(clone.repo_id, wanted));
  const snapshots = new Map<string, Record<string, BranchSnapshot>>();
  for (const { repo_id: repo } of clones)
    if (!snapshots.has(repo))
      snapshots.set(
        repo,
        (store.getScanCursor(branchCursorKey(repo))?.meta_json.branches as Record<string, BranchSnapshot> | undefined) ?? {},
      );
  const subjects = new Map([...cards.values()].flatMap((card) => (card.commits ?? []).map((c) => [c.sha, c.subject] as const)));
  const known = (repo: string) => (name: string, sha: string): Head | undefined => {
    const seen = snapshots.get(repo)?.[name];
    // A branch without commits of its own shows none, so its subject is not needed.
    const subject = subjects.get(sha) ?? (seen?.commit_count === 0 && !entry(repo, name).isDefault ? '' : undefined);
    return seen?.head_sha === sha && subject !== undefined ? { sha, at: seen.head_time_ms, subject } : undefined;
  };
  const states = await mapLimit(clones, 8, (clone) => inspectClone(clone.local_path, known(clone.repo_id)));
  const byRepo = new Map<string, CloneState[]>();
  clones.forEach((clone, i) => byRepo.set(clone.repo_id, [...(byRepo.get(clone.repo_id) ?? []), states[i]!]));
  for (const [repo, list] of byRepo)
    for (const clone of list)
      for (const [name, head] of clone.heads ?? []) entry(repo, name).live.push({ clone, head });

  for (const row of store.db
    .prepare(
      `SELECT s.repo_id, s.branch, s.updated_at, l.workstream_id FROM transcript_sessions s
       LEFT JOIN session_links l ON l.provider=s.provider AND l.session_id=s.session_id WHERE s.branch IS NOT NULL`,
    )
    .all()) {
    const known = entries.get(row.repo_id + '\0' + row.branch);
    if (!known) continue;
    known.talked = Math.max(known.talked, Date.parse(String(row.updated_at)) || 0);
    const card = cards.get(String(row.workstream_id));
    if (card) known.cards.set(card.workstream_id, card);
  }

  /** The branch's own latest commit. A new branch still points at a commit of the branch it started from. */
  const ownCommit = (row: Entry, live: Entry['live'][number]) => {
    if (row.isDefault) return live.head;
    const seen = snapshots.get(row.repo_id)?.[row.name];
    if (seen?.head_sha === live.head.sha && seen.commit_count === 0) return undefined;
    for (const [name, head] of live.clone.heads!)
      if (head.sha === live.head.sha && name !== row.name && entries.get(row.repo_id + '\0' + name)?.isDefault)
        return undefined;
    return live.head;
  };
  const uncommitted = [...entries.values()].filter((row) => row.live.length && !row.live.some((l) => ownCommit(row, l)));
  const started = [...new Set(uncommitted.flatMap((row) => row.live.map((l) => l.clone.dir)))];
  const checkouts = new Map(
    await mapLimit(started, 8, async (dir) => [dir, await lastCheckouts(dir)] as const),
  );

  // A repository can have hundreds of branches with the same fallback path.
  const paths = new Map(store.listMachinePaths(machine).map((m) => [m.repo_id, m.local_path]));
  const rows: { row: BranchRow; source: Entry }[] = [];
  for (const source of entries.values()) {
    const { repo_id, name, record } = source;
    const own = [...source.cards.values()].filter((card) => !card.workstream_id.startsWith('ws-related-'));
    // A card spanning several branches says nothing about when this one was used.
    const worked = Math.max(0, source.talked, ...own.filter((c) => c.branches.length === 1).map((c) => c.last_activity_at));
    const card = own.sort(
      (a, b) => (b.summary_rank ?? 0) - (a.summary_rank ?? 0) || b.last_activity_at - a.last_activity_at,
    )[0];
    const row: BranchRow = {
      repo_id,
      local_path: null,
      branch: name,
      state: record?.state ?? 'active',
      current: false,
      dirty: null,
      last_activity_at: 0,
      merged_pr: record?.merged_pr,
      summary: (card?.summary_rank ? card.summary : (card?.state_note ?? card?.summary)) ?? '',
      workstream_id: card?.workstream_id,
    };
    if (source.live.length) {
      const here = source.live.sort(
        (a, b) =>
          Number(b.clone.current === name && !!b.clone.changed?.length) -
            Number(a.clone.current === name && !!a.clone.changed?.length) ||
          Number(b.clone.current === name) - Number(a.clone.current === name) ||
          b.head.at - a.head.at,
      )[0]!;
      const { clone } = here;
      row.state = 'active';
      row.merged_pr = undefined;
      row.local_path = clone.dir;
      row.current = clone.current === name;
      if (row.current) row.dirty = clone.changed!.length > 0;
      const commit = source.live
        .map((live) => ownCommit(source, live))
        .filter((head) => head !== undefined)
        .sort((a, b) => b.at - a.at)[0];
      if (commit) row.commit = { sha: commit.sha, subject: redactText(commit.subject), at: commit.at };
      const visited = commit ? 0 : Math.max(0, ...source.live.map((l) => checkouts.get(l.clone.dir)?.get(name) ?? 0));
      // A card still marked deleted describes an earlier branch of the same name.
      const recorded = record?.state === 'active' ? worked : source.talked;
      row.last_activity_at =
        Math.max(commit?.at ?? 0, recorded, visited, row.dirty ? newestChange(clone.dir, clone.changed!) : 0) || here.head.at;
    } else {
      const local = byRepo.get(repo_id);
      const seen = snapshots.get(repo_id)?.[name];
      // Listed here by the last scan and gone from every clone: deleted since then.
      if (row.state === 'active' && seen && local?.every((clone) => clone.heads)) {
        const dir = local.find((clone) => clone.dir === seen.clone)?.dir ?? local[0]!.dir;
        const found = classifyDeletedBranch(dir, repo_id, seen, detectDefaultBranch(dir));
        row.state = found.state;
        row.merged_pr = found.merged_pr;
      }
      row.last_activity_at = row.state === record?.state && row.state !== 'active' ? record.last_seen_at : worked || (record?.last_seen_at ?? 0);
      row.commit = own.flatMap((c) => (c.branches.length === 1 ? (c.commits ?? []) : [])).sort((a, b) => b.at - a.at)[0];
      row.local_path = paths.get(repo_id) ?? null;
    }
    rows.push({ row, source });
  }

  const tokens = text ? queryTokens(text).bodyTokens : [];
  if (text && !tokens.length) throw new Error('Use a longer query');
  const said = tokens.length ? searchTurns(store.db, tokens) : undefined;
  const said_by = new Map<BranchRow, TurnMatch>();
  const selected = rows.filter(({ row, source }) => {
    if (STATES[stateName] && row.state !== STATES[stateName]) return false;
    if (!args.includes('--all') && row.last_activity_at < cutoff && !(days === undefined && row.dirty)) {
      if (days !== undefined || row.state !== 'active' || source.isDefault) return false;
    }
    if (!said) return true;
    const own = [...source.cards.values()];
    const written = [
      row.branch,
      row.repo_id,
      row.commit?.subject,
      ...own.flatMap((c) => [
        c.title,
        c.summary,
        c.state_note,
        ...c.tags,
        ...c.open_items,
        ...(c.decisions ?? []),
        ...(c.commits ?? []).map((x) => x.subject),
        ...(c.prompts ?? []).map((x) => x.text),
      ]),
    ]
      .join('\n')
      .toLowerCase();
    const missing = tokens.filter((token) => !written.includes(token.toLowerCase()));
    if (!missing.length) return true;
    const talks = own.flatMap((c) => said.matches.get(c.workstream_id) ?? []);
    if (!missing.every((token) => talks.some((talk) => talk.tokens.has(token)))) return false;
    said_by.set(row, talks.sort((a, b) => b.score - a.score)[0]!);
    return true;
  });
  const results = selected.map(({ row }) => row).sort((a, b) => b.last_activity_at - a.last_activity_at);
  for (const row of results.filter((r) => said_by.has(r)).slice(0, MAX_EXCERPTS))
    row.snippets = said!.snippets(said_by.get(row)!).slice(0, 1);
  const label = (row: BranchRow) =>
    [
      row.state === 'active' ? 'active' : row.state === 'merged_deleted' ? 'merged, deleted' : 'deleted without merge',
      ...(row.merged_pr ? ['PR #' + row.merged_pr] : []),
      ...(row.current ? ['checked out'] : []),
      ...(row.dirty ? ['uncommitted changes'] : []),
    ].join(' · ');
  return {
    data: { results },
    human:
      results
        .map((row) =>
          [
            `${localTime(row.last_activity_at)}  ${row.branch}  [${label(row)}]`,
            '  ' + row.repo_id + (row.local_path ? ' → ' + row.local_path : ''),
            ...(row.summary ? ['  ' + row.summary] : []),
            ...(row.commit ? ['  Commit · ' + row.commit.sha.slice(0, 8) + ' ' + row.commit.subject] : []),
            ...(row.snippets ?? []).map((s) => '  > ' + s.role + ' · ' + s.text),
          ].join('\n'),
        )
        .join('\n\n') || 'No matching branches',
  };
}

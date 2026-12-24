import fs from 'node:fs';
import path from 'node:path';
import { contains, physical, repoAt } from '../core/locate.js';
import { redactText } from '../core/redaction.js';
import type { AgentProvider, BranchState, MachinePathRecord, Workstream } from '../core/types.js';
import type { DaytraceStore } from '../store/db.js';
import { escapeLike } from '../store/search.js';
import { cut, flat, sessionsContaining, sessionTurns, type IndexedSession, type TurnRow } from '../store/turns.js';
import { argumentsFor } from './commands.js';
import { git, localTime, mapLimit, namesRepo } from './live-git.js';

const MAX_FILES = 5;
const MAX_NOTES = 3;
const EXCERPT = 240;

/** One request that led to work on the file, and what the agent answered. */
export interface TraceNote {
  ts?: string;
  /** Tools used on the file. Empty when it was only talked about. */
  actions: string[];
  request?: string;
  answer?: string;
}

interface Located {
  file: string;
  repo_id: string;
  at: number;
  branch?: string;
  branch_state?: BranchState;
  workstream_id?: string;
  title?: string;
}

export type TraceEntry =
  | (Located & { kind: 'commit'; sha: string; subject: string })
  | (Located & {
      kind: 'session';
      provider: AgentProvider;
      session_id: string;
      /** False when the file was only read or mentioned, null when the conversation is not on this computer. */
      changed: boolean | null;
      summary?: string;
      notes: TraceNote[];
    })
  | (Located & { kind: 'workstream'; summary: string });

interface Target {
  repo_id: string;
  /** Path inside the repository. */
  file: string;
}

const CHANGES = /edit|write|patch|replace|create|delete|rename|move/i;
const CHANGING_COMMAND = /\bapply_patch\b|\bsed\s+(-\w+\s+)*-i|\bgit\s+(mv|rm|checkout|restore)\b|(^|[;&|]\s*)(mv|rm|cp|tee)\s/;
/** Names shared by many files; alone they do not identify one. */
const COMMON = /^(index|main|mod|lib|app|types?|utils?|helpers?|constants?|config|settings|package|readme|page|layout|route|styles?|test|setup|__init__)\./i;

/** What to look up in the index: the shortest part of the path that still identifies the file. */
function needle(file: string) {
  const name = path.posix.basename(file);
  return COMMON.test(name) || name.length < 3 ? file.split('/').slice(-2).join('/') : name;
}

/**
 * The file's current and earlier names, following real renames only. `git log --follow` also
 * follows copies, so a file started from a template would inherit another file's history.
 */
async function namesOf(dir: string, file: string): Promise<string[]> {
  const names = [file];
  while (names.length < 6) {
    const name = names.at(-1)!;
    const added = await git(dir, ['log', '-n', '1', '--diff-filter=A', '--format=%H', '--branches', 'HEAD', '--', name], 4000);
    if (!added?.trim()) break;
    const renames = await git(dir, ['show', '-M', '--diff-filter=R', '--name-status', '-z', '--format=', added.trim()], 4000);
    const fields = renames?.split('\0').map((field) => field.trim()) ?? [];
    const old = fields.find((_, i) => /^R\d+$/.test(fields[i - 1] ?? '') && fields[i + 1] === name);
    if (!old || names.includes(old)) break;
    names.push(old);
  }
  return names;
}

/** Decides whether a path written in a conversation names one of `names` in the repository. */
function matcher(clones: readonly MachinePathRecord[], repoId: string, names: ReadonlySet<string>) {
  const list = [...names];
  const wanted = list.map((name) => needle(name).toLowerCase());
  const owner = (absolute: string) =>
    clones
      .filter((clone) => contains(clone.local_path, absolute))
      .sort((a, b) => b.local_path.length - a.local_path.length)[0];
  const isFile = (raw: string, sessionRepo: string) => {
    const written = path.posix.normalize(raw.replace(/[.,]+$/, '') || '.');
    if (path.isAbsolute(written)) {
      const clone = owner(written);
      if (clone) return clone.repo_id === repoId && names.has(path.relative(clone.local_path, written));
      // Written on another computer, where the clone sat elsewhere.
      return sessionRepo === repoId && list.some((name) => written.endsWith('/' + name));
    }
    if (sessionRepo !== repoId) return false;
    // Agents also write paths relative to a subfolder, and people just the file name.
    return names.has(written) || (wanted.includes(written.toLowerCase()) || written.includes('/')) && list.some((name) => name.endsWith('/' + written));
  };
  return (text: string, sessionRepo: string) => {
    const lower = text.toLowerCase();
    if (!wanted.some((part) => lower.includes(part))) return false;
    return isFile(text, sessionRepo) || text.split(/[\s'"`(),:;<>|=[\]{}]+/).some((word) => word && isFile(word, sessionRepo));
  };
}

function notesFor(turns: readonly TurnRow[], names: (text: string) => boolean) {
  const notes: (TraceNote & { changed: boolean; at: number })[] = [];
  let start = 0;
  for (let end = 1; end <= turns.length; end++) {
    if (end < turns.length && turns[end]!.role !== 'user') continue;
    const exchange = turns.slice(start, end);
    start = end;
    const tools = exchange.filter((turn) => turn.role === 'tool_call' && names(turn.target));
    const talk = exchange.filter((turn) => turn.role !== 'tool_call');
    if (!tools.length && !talk.some((turn) => names(turn.content))) continue;
    const answers = talk.filter((turn) => turn.role === 'assistant');
    const answer = answers.filter((turn) => names(turn.content)).at(-1) ?? answers.at(-1);
    const request = talk.find((turn) => turn.role === 'user');
    const ts = (tools.at(-1) ?? answer ?? request)?.ts ?? undefined;
    notes.push({
      ...(ts ? { ts } : {}),
      actions: [...new Set(tools.map((turn) => turn.content))],
      ...(request ? { request: cut(flat(request.content), 0, EXCERPT) } : {}),
      ...(answer ? { answer: cut(flat(answer.content), 0, EXCERPT) } : {}),
      changed: tools.some((turn) => CHANGES.test(turn.content) || CHANGING_COMMAND.test(turn.target)),
      at: Date.parse(ts ?? '') || 0,
    });
  }
  return notes;
}

/** Why a file is the way it is: commits, conversations and tasks that touched it, newest first. */
export async function trace(store: DaytraceStore, machine: string, args: readonly string[], cwd = process.cwd()) {
  const { params, words } = argumentsFor(args, ['--repo', '--limit'], []);
  if (words.length !== 1) throw new Error('Provide one file path: daytrace trace <file>');
  const input = words[0]!;
  const limitText = params.get('--limit') ?? '10';
  if (!/^[1-9]\d{0,2}$/.test(limitText)) throw new Error('Use --limit N, from 1 to 999');
  const limit = Number(limitText);
  const wanted = params.get('--repo');
  const clones = store.clonesOnDisk(machine);
  const cards = store.listWorkstreams(-1);
  const read = (session: IndexedSession) => sessionTurns(store.db, session.session_pk);

  async function traceFile({ repo_id, file }: Target): Promise<TraceEntry[]> {
    const names = new Set([file]);
    const entries: TraceEntry[] = [];
    const related = cards.filter((card) => card.repos.includes(repo_id) && !card.workstream_id.startsWith('ws-related-'));
    const describe = (card?: Workstream): Partial<Located> =>
      card
        ? {
            workstream_id: card.workstream_id,
            title: card.title,
            ...(card.branches.length === 1
              ? { branch: card.branches[0]!.name, branch_state: card.branches[0]!.state }
              : {}),
          }
        : {};
    // Feature branches first: after a merge their commits are on the default branch as well.
    const byCommit = new Map<string, Workstream>();
    for (const card of [...related].sort(
      (a, b) => Number(a.tags.includes('default-branch')) - Number(b.tags.includes('default-branch')),
    ))
      for (const sha of [...(card.commits ?? []).map((c) => c.sha), ...card.branches.map((b) => b.merged_sha)])
        if (sha && !byCommit.has(sha)) byCommit.set(sha, card);

    const logs = await mapLimit(
      clones.filter((clone) => clone.repo_id === repo_id),
      4,
      async ({ local_path }) => {
        const known = await namesOf(local_path, file);
        for (const name of known) names.add(name);
        const format = ['--name-only', '--format=%x01%H%x09%ct%x09%s'];
        return (await git(local_path, ['log', '-n', String(limit), ...format, '--branches', 'HEAD', '--', ...known], 4000)) ?? '';
      },
    );
    const commits = new Map<string, TraceEntry>();
    for (const record of logs.flatMap((log) => log.split('\x01')).filter((r) => r.trim())) {
      const [head = '', ...rest] = record.split('\n');
      const [sha = '', at = '0', ...subject] = head.split('\t');
      const name = rest.find((line) => names.has(line)) ?? file;
      if (!commits.has(sha))
        commits.set(sha, {
          kind: 'commit',
          file: name,
          repo_id,
          at: Number(at) * 1000,
          sha,
          subject: redactText(subject.join('\t')),
          ...describe(byCommit.get(sha)),
        });
    }
    entries.push(...commits.values());

    const matches = matcher(clones, repo_id, names);
    const seen = new Set<string>();
    const sessionKey = (provider: unknown, id: unknown) => JSON.stringify([provider, id]);
    for (const session of sessionsContaining(store.db, [...new Set([...names].map(needle))])) {
      const notes = notesFor(read(session), (text) => matches(text, session.repo_id));
      if (!notes.length) continue;
      seen.add(sessionKey(session.provider, session.session_id));
      const best = [...notes]
        .sort((a, b) => Number(b.changed) - Number(a.changed) || Number(!!b.actions.length) - Number(!!a.actions.length) || b.at - a.at)
        .slice(0, MAX_NOTES)
        .sort((a, b) => a.at - b.at);
      const card = store.sessionWorkstream(session.provider, session.session_id) ?? undefined;
      entries.push({
        kind: 'session',
        file,
        repo_id,
        at: Math.max(...best.map((note) => note.at)) || Date.parse(session.updated_at) || 0,
        provider: session.provider,
        session_id: session.session_id,
        changed: notes.some((note) => note.changed),
        ...describe(card),
        ...(session.branch ? { branch: session.branch } : {}),
        notes: best.map(({ changed: _changed, at: _at, ...note }) => note),
      });
    }

    // Conversations whose text is not here (evicted, or held on another computer) still list their files.
    const parts = [...new Set([...names].map(needle))];
    const events = store.db
      .prepare(
        `SELECT ts, branch, summary, refs_json FROM events WHERE kind='agent_session' AND repo_id=?
         AND (${parts.map(() => "refs_json LIKE ? ESCAPE '\\'").join(' OR ')}) ORDER BY ts DESC`,
      )
      .all(repo_id, ...parts.map((part) => `%${escapeLike(part)}%`));
    for (const event of events) {
      const refs = JSON.parse(String(event.refs_json));
      const key = sessionKey(refs.provider, refs.session_id);
      if (seen.has(key) || !(refs.touched_files ?? []).some((name: string) => matches(name, repo_id))) continue;
      seen.add(key);
      entries.push({
        kind: 'session',
        file,
        repo_id,
        at: Date.parse(String(event.ts)) || 0,
        provider: refs.provider,
        session_id: refs.session_id,
        changed: null,
        summary: String(event.summary),
        ...describe(store.sessionWorkstream(refs.provider, refs.session_id) ?? undefined),
        ...(event.branch ? { branch: String(event.branch) } : {}),
        notes: [],
      });
    }

    for (const card of related) {
      const touched = card.files?.find((f) => names.has(f.path));
      if (!touched || entries.some((entry) => entry.workstream_id === card.workstream_id)) continue;
      entries.push({ kind: 'workstream', file: touched.path, repo_id, at: touched.at, summary: card.summary, ...describe(card) });
    }
    return entries;
  }

  // The exact file under the current folder first, then any file whose path ends the same way.
  const absolute = path.join(physical(path.dirname(path.resolve(cwd, input))), path.basename(input));
  const here = repoAt(store, machine, path.dirname(absolute));
  let targets: Target[] = [];
  if (here && namesRepo(here.repo_id, wanted))
    targets = [{ repo_id: here.repo_id, file: path.relative(physical(here.local_path), absolute) }];
  let found = (await Promise.all(targets.map(traceFile))).flat();
  let more = 0;
  // Someone saying "retry.ts" does not prove that the file sits in this very folder.
  const certain =
    (targets.length > 0 && fs.existsSync(absolute)) ||
    found.some((e) => e.kind !== 'session' || e.changed !== false || e.notes.some((note) => note.actions.length));
  if (!certain) {
    const tail = path.posix.normalize(input).replace(/^(\.\.?\/)+/, '').replace(/^\/+/, '');
    const context = wanted ? undefined : repoAt(store, machine, cwd)?.repo_id;
    const ends = (file: string) => file === tail || file.endsWith('/' + tail);
    const candidates = new Map<string, Target>();
    const add = (repo_id: string, file: string) => {
      if (ends(file) && namesRepo(repo_id, wanted)) candidates.set(repo_id + '\0' + file, { repo_id, file });
    };
    for (const card of cards) if (card.repos.length === 1) for (const { path: file } of card.files ?? []) add(card.repos[0]!, file);
    const listed = clones.filter((clone) => (wanted ? namesRepo(clone.repo_id, wanted) : clone.repo_id === context));
    await mapLimit(listed, 4, async (clone) => {
      const files = await git(clone.local_path, ['ls-files', '-z', '--', ':(glob)**/' + tail.replace(/[\\*?[\]]/g, '\\$&')]);
      for (const file of files?.split('\0').filter(Boolean) ?? []) add(clone.repo_id, file);
    });
    for (const session of sessionsContaining(store.db, [needle(tail)]).slice(0, 50))
      for (const { target } of read(session)) {
        const clone = path.isAbsolute(target) && clones.find((c) => contains(c.local_path, target));
        if (clone) add(clone.repo_id, path.relative(clone.local_path, target));
      }
    // Inside a repository, files of the same name elsewhere are noise.
    const inside = [...candidates.values()].filter((c) => c.repo_id === context);
    const all = inside.length ? inside : [...candidates.values()];
    more = Math.max(0, all.length - MAX_FILES);
    targets = all.slice(0, MAX_FILES);
    found = (await Promise.all(targets.map(traceFile))).flat();
  }

  // Over the limit, conversations that only read or mentioned the file go first.
  const changedIt = (entry: TraceEntry) => entry.kind !== 'session' || entry.changed !== false;
  const results = found
    .sort((a, b) => Number(changedIt(b)) - Number(changedIt(a)) || b.at - a.at)
    .slice(0, limit)
    .sort((a, b) => b.at - a.at);
  const files = targets.map(({ repo_id, file }) => ({
    repo_id,
    file,
    local_path:
      clones.map((c) => (c.repo_id === repo_id ? path.join(c.local_path, file) : '')).find((p) => p && fs.existsSync(p)) ?? null,
  }));
  const where = (entry: TraceEntry) =>
    [entry.branch, entry.workstream_id].filter(Boolean).join(' · ') + (files.length > 1 ? ' · ' + entry.file : '');
  const render = (entry: TraceEntry) => {
    const time = localTime(entry.at);
    if (entry.kind === 'commit') return [`${time}  commit ${entry.sha.slice(0, 8)}  ${entry.subject}`, '  ' + where(entry)];
    if (entry.kind === 'workstream') return [`${time}  task  ${entry.title}`, '  ' + where(entry), '  ' + entry.summary];
    const how = entry.changed ? 'changed it' : entry.changed === false ? 'read or mentioned it' : 'conversation not on this computer';
    return [
      `${time}  ${entry.provider} session ${entry.session_id}  [${how}]`,
      '  ' + where(entry),
      ...(entry.summary ? ['  ' + entry.summary] : []),
      ...entry.notes.flatMap((note) => [
        ...(note.request ? ['  > user · ' + note.request] : []),
        ...(note.answer ? ['    ' + (note.actions.length ? '(' + note.actions.join(', ') + ') ' : '') + 'assistant · ' + note.answer] : []),
      ]),
    ];
  };
  return {
    data: { files, more_files: more, results },
    human: results.length
      ? [
          ...files.map((f) => f.file + '  ' + f.repo_id + (f.local_path ? ' → ' + f.local_path : '')),
          ...(more ? [`${more} more files match. Give a longer path.`] : []),
          '',
          results.map((entry) => render(entry).filter((line) => line.trim()).join('\n')).join('\n\n'),
        ].join('\n')
      : 'No recorded work on ' + input,
  };
}

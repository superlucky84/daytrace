import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { withEventId } from '../core/event-id.js';
import { repoAt } from '../core/locate.js';
import { redactText } from '../core/redaction.js';
import { SUMMARY_RANK, type EnvKind, type Workstream } from '../core/types.js';
import type { DaytraceStore } from '../store/db.js';
import { localTime } from './live-git.js';
import { cluster, DAY, recall, shareable } from './pipeline.js';
import { ask, card, TOP_K, type Model } from './provider.js';

export function argumentsFor(
  args: readonly string[],
  valueFlags: readonly string[] = ['--days', '--repo', '--since', '--format', '--branch'],
  switches: readonly string[] = ['--ai-query'],
) {
  const params = new Map<string, string>();
  const text: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (['--json', '--fast', '--pull'].includes(a) || switches.includes(a)) continue;
    if (!a.startsWith('--')) {
      text.push(a);
      continue;
    }
    const flag = a.split('=')[0]!;
    if (!valueFlags.includes(flag)) throw new Error('Unknown option ' + flag);
    const value = a.includes('=') ? a.slice(flag.length + 1) : args[++i];
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + flag);
    params.set(flag, value);
  }
  return { params, words: text, text: text.join(' ').trim() };
}

function currentBranch(repoPath: string) {
  try {
    return execFileSync('git', ['-C', repoPath, 'symbolic-ref', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

function checkpoint(
  store: DaytraceStore,
  machine: string,
  env: EnvKind,
  note: string,
  params: Map<string, string>,
  model?: Model,
) {
  if (!note) throw new Error('Provide a checkpoint note');
  const repo = params.get('--repo');
  const location = repo
    ? store.listMachinePaths(machine).find((p) => p.repo_id === repo)
    : repoAt(store, machine);
  if (!location) throw new Error('Scan this repository first or specify --repo with a scanned repository ID');
  const id = location.repo_id;
  const policy = store.getRepoPolicy(id)?.policy ?? 'local-only';
  const branch = params.get('--branch') ?? currentBranch(location.local_path);
  const summary = redactText(note).slice(0, 2000);
  const now = Date.now();
  const previous = cluster(store, model, id, summary, now, undefined, branch);
  const event = withEventId({
    machine_id: machine,
    env,
    kind: 'checkpoint',
    repo_id: id,
    ts: new Date(now).toISOString(),
    branch,
    summary,
    refs: { sync_policy: policy },
  });
  const wsId = previous?.workstream_id ?? 'ws-' + event.event_id;
  event.refs.workstream_id = wsId;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store.upsertEvents([event]);
    store.upsertWorkstream({
      workstream_id: wsId,
      title: previous?.title ?? summary.slice(0, 80),
      summary,
      summary_rank: SUMMARY_RANK.curated,
      summary_at: now,
      status: 'active',
      status_at: now,
      open_items: [],
      decisions: [summary],
      tags: ['checkpoint'],
      repos: [id],
      docs: [],
      sessions: [],
      branches: branch ? [{ repo_id: id, name: branch, state: 'active', last_seen_at: now }] : [],
      last_activity_at: now,
    });
    store.db.exec('COMMIT');
  } catch (e) {
    store.db.exec('ROLLBACK');
    throw e;
  }
  return { data: { workstream_id: wsId, event }, human: wsId + ' · ' + summary };
}

export function query(
  store: DaytraceStore,
  machine: string,
  env: EnvKind,
  command: string,
  args: readonly string[],
  model?: Model,
) {
  const { params, text } = argumentsFor(args);
  if (command === 'checkpoint') return checkpoint(store, machine, env, text, params, model);
  const locate = (w: Workstream) => ({
    ...w,
    locations: w.repos.map((repo_id) => ({
      repo_id,
      local_path: store.resolveMachinePath(machine, repo_id),
    })),
  });
  const render = (w: Workstream) =>
    [
      w.title + ' [' + w.status + '] ' + w.workstream_id,
      '  ' + new Date(w.last_activity_at).toISOString() + ' · ' + w.summary,
      ...locate(w).locations.map((r) => '  ' + r.repo_id + (r.local_path ? ' → ' + r.local_path : '')),
      ...w.branches.map((b) => '  ' + b.name + ' [' + b.state + ']'),
      ...w.docs.map(
        (d) => '  ' + path.join(store.resolveMachinePath(machine, d.repo_id) ?? d.repo_id, d.rel_path),
      ),
      ...(w.decisions ?? []).map((s) => '  Decision · ' + s),
      ...w.open_items.map((s) => '  TODO · ' + s),
    ].join('\n');
  if (command === 'show') {
    const w = store.getWorkstream(text);
    if (!w) throw new Error('Unknown workstream: ' + text);
    const events = (w.repos.length ? w.repos : ['unmapped:local'])
      .flatMap((repo_id) => store.getEvents({ repo_id }))
      .filter((e) => {
        if (e.refs.workstream_id) return e.refs.workstream_id === text;
        if (e.kind === 'agent_session')
          return w.sessions.some((s) => s.provider === e.refs.provider && s.session_id === e.refs.session_id);
        if (e.branch && w.branches.some((b) => b.repo_id === e.repo_id && b.name === e.branch)) return true;
        if (e.refs.rel_path)
          return w.docs.some((d) => d.repo_id === e.repo_id && d.rel_path === e.refs.rel_path);
        return e.kind === 'git_commit' && w.branches.some((b) => b.last_head_sha === e.refs.commit_sha);
      })
      .sort((a, b) => b.ts.localeCompare(a.ts));
    return {
      data: { workstream: locate(w), events },
      human: [render(w), ...events.map((e) => e.ts + ' ' + e.kind + ' ' + e.summary)].join('\n'),
    };
  }
  if (command === 'recall') {
    if (!text) throw new Error('Provide a recall query');
    const current = repoAt(store, machine);
    const enabled =
      args.includes('--ai-query') && current && store.getRepoPolicy(current.repo_id)?.policy === 'full';
    const { mode, matches, snippets } = recall(store, text, enabled ? model : undefined, !!enabled);
    const results = matches.map((w) => ({
      ...locate(w),
      files: (w.files ?? []).slice(0, 8),
      commits: (w.commits ?? []).slice(0, 5),
      snippets: snippets[w.workstream_id] ?? [],
    }));
    const evidence = (r: (typeof results)[number]) => [
      ...r.snippets.flatMap((s) => [
        '  > ' + [s.ts && localTime(Date.parse(s.ts)), s.role, s.text].filter(Boolean).join(' · '),
        ...(s.context ? ['    ' + s.context.role + ' · ' + s.context.text] : []),
      ]),
      // Cards also list files an agent only read, so this line does not claim they changed.
      ...(r.files.length ? ['  Files · ' + r.files.map((f) => f.path).join(', ')] : []),
      ...r.commits.map((c) => '  Commit · ' + c.sha.slice(0, 8) + ' ' + c.subject),
    ];
    return {
      data: { mode, results },
      human: matches.map((w, i) => [render(w), ...evidence(results[i]!)].join('\n')).join('\n\n') || 'No matches',
    };
  }
  const days = params.get('--days') ?? '7';
  const since = params.get('--since') ?? days + 'd';
  if (!/^[1-9]\d{0,4}d$/.test(since)) throw new Error('Use --days N or --since 7d');
  const cutoff = Date.now() - Number(since.slice(0, -1)) * DAY;
  const repo = params.get('--repo');
  const items = store.filteredWorkstreams(cutoff, command === 'brief', repo);
  if (command === 'recent')
    return {
      data: { results: items.map(locate) },
      human: items.map(render).join('\n\n') || 'No recent work',
    };
  const format = command === 'brief' ? 'brief' : (params.get('--format') ?? 'weekly');
  const headers: Record<string, string[]> = {
    brief: ['Active', 'Open items', 'Completed'],
    standup: ['In progress', 'Next / blockers', 'Done'],
    weekly: ['This week', 'Follow-up', 'Delivered'],
    retro: ['Ongoing', 'What to improve', 'What went well'],
  };
  if (!Object.hasOwn(headers, format) || (command === 'report' && format === 'brief'))
    throw new Error('Use standup, weekly or retro');
  const groups = [...new Set(items.flatMap((w) => (w.repos.length ? w.repos : ['unmapped:local'])))].map(
    (repo_id) => {
      const rows = items.filter(
        (w) => w.repos.includes(repo_id) || (!w.repos.length && repo_id === 'unmapped:local'),
      );
      return {
        repo_id,
        active: rows.filter((w) => ['active', 'paused'].includes(w.status)).map(locate),
        open_items: [...new Set(rows.flatMap((w) => w.open_items))],
        completed: rows.filter((w) => ['merged', 'archived'].includes(w.status)).map(locate),
      };
    },
  );
  const cards = items
    .filter((w) => shareable(store, w))
    .slice(0, TOP_K)
    .map(card);
  const answer = cards.length
    ? ask(
        model,
        'Write a concise ' + format + ' report based only on these tasks. Return {"overview":"..."}.',
        cards,
      )
    : undefined;
  const overview = typeof answer?.overview === 'string' ? answer.overview.slice(0, 2400) : '';
  const lines = [format.toUpperCase(), overview];
  for (const group of groups) {
    lines.push('\n' + group.repo_id);
    const rows = [
      group.active.map((w) => w.summary),
      group.open_items,
      group.completed.map((w) => w.summary),
    ];
    rows.forEach((list, i) => {
      if (list.length) lines.push(headers[format]![i]!, ...list.map((v) => '  - ' + v));
    });
  }
  return { data: { format, overview, groups }, human: lines.filter(Boolean).join('\n') };
}

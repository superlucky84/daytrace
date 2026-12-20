import path from 'node:path';
import type { DaytraceStore } from '../store/db.js';
import type { Workstream, SessionRef } from '../core/types.js';
import { readDistilledTranscriptGz } from '../collectors/agents/distiller.js';
import { ask, card, strings, TOP_K, type Model } from './provider.js';

export const DAY = 86400000;
export function shareable(store: DaytraceStore, w: Workstream) {
  return w.repos.length > 0 && w.repos.every((repo) => store.getRepoPolicy(repo)?.policy === 'full');
}

export function cluster(
  store: DaytraceStore,
  model: Model | undefined,
  repo: string,
  summary: string,
  time: number,
  session?: SessionRef,
  branch?: string,
) {
  const candidates = store.listWorkstreams(200);
  const previous =
    session &&
    candidates.find((w) =>
      w.sessions.some((s) => s.provider === session.provider && s.session_id === session.session_id),
    );
  if (previous) return previous;
  if (repo === 'unmapped:local') return;
  const active = candidates.filter(
    (w) => w.status === 'active' && Math.abs(time - w.last_activity_at) <= 7 * DAY,
  );
  const same = active.filter((w) => w.repos.includes(repo));
  if (branch) {
    const exact = same.find((w) => w.branches.some((b) => b.repo_id === repo && b.name === branch));
    if (exact) return exact;
  }
  if (model && store.getRepoPolicy(repo)?.policy === 'full') {
    const choices = [...same, ...active.filter((w) => !w.repos.includes(repo))]
      .filter((w) => shareable(store, w))
      .slice(0, TOP_K);
    if (choices.length) {
      const choice = ask(
        model,
        'Cluster this activity. Return {"index":zero-based matching candidate or -1 for new work}.',
        { repo, branch, summary: summary.slice(0, 500), candidates: choices.map(card) },
      )?.index;
      if (typeof choice === 'number' && Number.isInteger(choice) && choice >= -1 && choice < choices.length)
        return choices[choice];
    }
  }
  return same.find((w) => !branch || !w.branches.length);
}

// A single pending entry per archive coalesces updates until idle or explicit capture.
export function queueSummary(store: DaytraceStore, id: string, ref: string, updated: number) {
  store.db
    .prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)')
    .run('summary:' + ref, JSON.stringify({ id, ref, updated }));
}

export function summarize(
  store: DaytraceStore,
  cache: string,
  model: Model | undefined,
  force = false,
  now = Date.now(),
  scope?: ReadonlySet<string>,
) {
  let summarized = 0,
    failed = 0;
  if (!model) return { summarized, failed };
  const rows = store.db.prepare("SELECT key,value FROM meta WHERE key GLOB 'summary:*' ORDER BY rowid").all();
  for (const row of rows) {
    if (summarized + failed >= 8) break;
    const { id, ref, updated } = JSON.parse(String(row.value));
    if (!force && updated > now - 5 * 60000) continue;
    const w = store.getWorkstream(id);
    if (!w || !shareable(store, w) || (scope && w.repos.some((id) => !scope.has(id)))) continue;
    const transcript = readDistilledTranscriptGz(path.join(cache, path.basename(ref)));
    if (
      !transcript ||
      !w.sessions.some((s) => s.provider === transcript.provider && s.session_id === transcript.session_id)
    )
      continue;
    const turns = transcript.turns
      .slice(-32)
      .map((t) => ({ role: t.role, text: t.text?.slice(0, 300), name: t.name?.slice(0, 60) }));
    const out = ask(
      model,
      'Summarize session. Return {"summary":"...","decisions":[],"open_items":[],"tags":[]}.',
      { previous: w.summary.slice(0, 500), turns },
    );
    if (typeof out?.summary !== 'string' || !out.summary.trim()) {
      failed++;
      continue;
    }
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const removed = store.db.prepare('DELETE FROM meta WHERE key=? AND value=?').run(row.key!, row.value!);
      if (removed.changes) {
        store.upsertWorkstream({
          ...w,
          summary: out.summary.slice(0, 800),
          decisions: strings(out.decisions),
          tags: strings(out.tags),
          open_items: strings(out.open_items),
          last_activity_at: Math.max(w.last_activity_at + 1, updated),
        });
        summarized++;
      }
      store.db.exec('COMMIT');
    } catch (e) {
      store.db.exec('ROLLBACK');
      throw e;
    }
  }
  return { summarized, failed };
}

export function recall(store: DaytraceStore, query: string, model?: Model) {
  const matches = store.search(query.slice(0, 512), { limit: TOP_K }).map((r) => r.workstream);
  const choices = model ? matches.filter((w) => shareable(store, w)) : [];
  const index = choices.length
    ? ask(model, 'Recall: select the best matching candidate. Return {"index":zero-based integer}.', {
        query: query.slice(0, 512),
        candidates: choices.map(card),
      })?.index
    : undefined;
  const best = typeof index === 'number' && Number.isInteger(index) ? choices[index] : undefined;
  return {
    mode: best ? 'ai' : 'fast',
    matches: best ? [best, ...matches.filter((w) => w !== best)] : matches,
  };
}

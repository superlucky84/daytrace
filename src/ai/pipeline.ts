import path from 'node:path';
import type { DaytraceStore } from '../store/db.js';
import { SUMMARY_RANK, type Workstream, type SessionRef } from '../core/types.js';
import { readDistilledTranscriptGz } from '../collectors/agents/distiller.js';
import { ask, card, strings, TOP_K, type Model } from './provider.js';

export const DAY = 86400000;
export function shareable(store: DaytraceStore, w: Workstream) {
  return (
    !w.sessions.some((s) => store.blockedSession(s.provider, s.session_id)) &&
    w.repos.length > 0 &&
    w.repos.every((repo) => store.getRepoPolicy(repo)?.policy === 'full')
  );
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
  const previous = session && store.sessionWorkstream(session.provider, session.session_id);
  if (previous) return previous;
  if (repo === 'unmapped:local') return;
  const active = store
    .filteredWorkstreams(time - 7 * DAY, true)
    .filter((w) => !w.workstream_id.startsWith('ws-related-'))
    .filter((w) => w.status === 'active' && Math.abs(time - w.last_activity_at) <= 7 * DAY);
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

// Retain bounded batches of distilled turns until a summary commits. The
// archive is a rolling window, so its oldest turns can disappear before idle.
export function queueSummary(
  store: DaytraceStore,
  id: string,
  ref: string,
  updated: number,
  turns?: { role: string; text?: string; name?: string }[],
  reset = false,
) {
  const key = 'summary:' + ref;
  if (reset) store.db.prepare('DELETE FROM summary_batches WHERE ref=?').run(ref);
  if (turns) {
    const insert = store.db.prepare('INSERT INTO summary_batches(ref,turns) VALUES (?,?)');
    for (let i = 0; i < turns.length; i += 32) {
      const batch = turns
        .slice(i, i + 32)
        .map((t) => ({ role: t.role, text: t.text?.slice(0, 300), name: t.name?.slice(0, 60) }));
      insert.run(ref, JSON.stringify(batch));
    }
  }
  store.db
    .prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)')
    .run(key, JSON.stringify({ id, ref, updated }));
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
    let batch = store.db
      .prepare('SELECT seq,turns FROM summary_batches WHERE ref=? ORDER BY seq LIMIT 1')
      .get(ref);
    if (!batch) {
      queueSummary(store, id, ref, updated, transcript.turns);
      batch = store.db
        .prepare('SELECT seq,turns FROM summary_batches WHERE ref=? ORDER BY seq LIMIT 1')
        .get(ref);
    }
    if (!batch) continue;
    const turns = JSON.parse(String(batch.turns));
    const out = ask(
      model,
      'Summarize session. Return {"summary":"...","decisions":[],"open_items":[],"tags":[]}.',
      { previous: w.summary.slice(0, 500), turns },
    );
    if (typeof out?.summary !== 'string' || !out.summary.trim()) {
      if (out) model.fallback?.('invalid_output');
      failed++;
      continue;
    }
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const removed = store.db
        .prepare('DELETE FROM summary_batches WHERE seq=? AND ref=?')
        .run(batch.seq!, ref);
      if (removed.changes) {
        store.upsertWorkstream({
          ...w,
          summary: out.summary.slice(0, 800),
          summary_rank: SUMMARY_RANK.curated,
          summary_at: Math.max(w.summary_at ?? 0, updated),
          decisions: strings(out.decisions),
          tags: strings(out.tags),
          open_items: strings(out.open_items),
          last_activity_at: Math.max(w.last_activity_at + 1, updated),
        });
        const more = store.db.prepare('SELECT 1 FROM summary_batches WHERE ref=?').get(ref);
        if (more) rows.push(row);
        else store.db.prepare('DELETE FROM meta WHERE key=? AND value=?').run(row.key!, row.value!);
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

export function recall(store: DaytraceStore, query: string, model?: Model, allowQuery = false) {
  const found = store.search(query.slice(0, 512), { limit: TOP_K });
  const matches = found.map((r) => r.workstream);
  // Conversation text is for the caller only. The model below sees cards.
  const snippets = Object.fromEntries(found.map((r) => [r.workstream.workstream_id, r.snippets]));
  const choices = model && matches.every((w) => shareable(store, w)) ? matches : [];
  const index = choices.length
    ? ask(model, 'Recall: select the best matching candidate. Return {"index":zero-based integer}.', {
        query: allowQuery ? query.slice(0, 512) : undefined,
        candidates: choices.map(card),
      })?.index
    : undefined;
  const best = typeof index === 'number' && Number.isInteger(index) ? choices[index] : undefined;
  return {
    mode: best ? 'ai' : 'fast',
    matches: best ? [best, ...matches.filter((w) => w !== best)] : matches,
    snippets,
  };
}

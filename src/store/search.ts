import type { DatabaseSync } from 'node:sqlite';
import type { SearchResult, Workstream } from '../core/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const KO_SUFFIXES: readonly string[] = [
  '에서는',
  '에서도',
  '으로는',
  '으로도',
  '이라는',
  '이라고',
  '했던거',
  '하던거',
  '하던',
  '했던',
  '에서',
  '으로',
  '에게',
  '부터',
  '까지',
  '처럼',
  '보다',
  '하고',
  '이랑',
  '은',
  '는',
  '이',
  '가',
  '을',
  '를',
  '에',
  '의',
  '도',
  '만',
  '로',
  '와',
  '과',
];

export function stripKoreanSuffix(token: string): string {
  const tokenChars = [...token].length;
  for (const suffix of KO_SUFFIXES) {
    if (token.endsWith(suffix) && tokenChars - [...suffix].length >= 2) {
      return token.slice(0, token.length - suffix.length);
    }
  }
  return token;
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export interface ExpandedTokens {
  trigramTokens: string[];
  shortTokens: string[];
  allTokens: string[];
}

export function expandSearchTokens(rawQuery: string): ExpandedTokens {
  const rawTokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) =>
      t
        .replace(/["'*()?,!;:{}\[\]]/g, '')
        .replace(/^[.,~]+|[.,~]+$/g, '')
        .trim(),
    )
    .filter((t) => [...t].length >= 2);

  const unique = new Set<string>();
  for (const token of rawTokens) {
    unique.add(token);
    const stem = stripKoreanSuffix(token);
    if ([...stem].length >= 2) {
      unique.add(stem);
    }
  }

  const allTokens = [...unique];
  return {
    trigramTokens: allTokens.filter((t) => [...t].length >= 3),
    shortTokens: allTokens.filter((t) => [...t].length === 2),
    allTokens,
  };
}

interface CandidateRow {
  workstream_id: string;
  payload_json: string;
  title: string;
  summary: string;
  tags_text: string;
  repos_text: string;
  branches_text: string;
  docs_text: string;
  context_text: string;
  last_activity_at: number;
  bm25_score: number;
}

export interface SearchOptions {
  limit?: number;
  nowMs?: number;
  halfLifeDays?: number;
}

export function searchWorkstreams(
  db: DatabaseSync,
  rawQuery: string,
  options: SearchOptions = {},
): SearchResult[] {
  const limit = options.limit ?? 20;
  const nowMs = options.nowMs ?? Date.now();
  const halfLifeDays = options.halfLifeDays ?? 30;

  const { trigramTokens, shortTokens, allTokens } = expandSearchTokens(rawQuery);
  if (allTokens.length === 0) return [];

  const byId = new Map<string, CandidateRow>();

  if (trigramTokens.length > 0) {
    const matchExpr = trigramTokens
      .map((t) => `"${t.replace(/"/g, '""')}"`)
      .join(' OR ');

    const ftsStmt = db.prepare(`
      SELECT
        w.workstream_id,
        w.payload_json,
        w.title,
        w.summary,
        w.tags_text,
        w.repos_text,
        w.branches_text,
        w.docs_text,
        w.context_text,
        w.last_activity_at,
        bm25(workstreams_fts) AS bm25_score
      FROM workstreams_fts
      JOIN workstreams w ON w.workstream_id = workstreams_fts.workstream_id
      WHERE workstreams_fts MATCH ?
      ORDER BY bm25_score
      LIMIT 60
    `);

    const ftsRows = ftsStmt.all(matchExpr) as unknown as CandidateRow[];
    for (const row of ftsRows) {
      byId.set(row.workstream_id, row);
    }
  }

  if (shortTokens.length > 0) {
    const likeConds = shortTokens
      .map(
        () =>
          `(title || ' ' || summary || ' ' || tags_text || ' ' || repos_text || ' ' || branches_text || ' ' || docs_text || ' ' || context_text) LIKE ? ESCAPE '\\'`,
      )
      .join(' OR ');
    const params = shortTokens.map((t) => `%${escapeLike(t)}%`);

    const shortStmt = db.prepare(`
      SELECT
        workstream_id,
        payload_json,
        title,
        summary,
        tags_text,
        repos_text,
        branches_text,
        docs_text,
        context_text,
        last_activity_at,
        -0.5 AS bm25_score
      FROM workstreams
      WHERE ${likeConds}
      ORDER BY last_activity_at DESC
      LIMIT 60
    `);

    const shortRows = shortStmt.all(...params) as unknown as CandidateRow[];
    for (const row of shortRows) {
      if (!byId.has(row.workstream_id)) {
        byId.set(row.workstream_id, row);
      }
    }
  }

  const scored: SearchResult[] = [];
  for (const row of byId.values()) {
    const haystack = [
      row.title,
      row.summary,
      row.tags_text,
      row.repos_text,
      row.branches_text,
      row.docs_text,
      row.context_text,
    ]
      .join(' ')
      .toLowerCase();

    const matchedTokens = allTokens.filter((t) => haystack.includes(t.toLowerCase()));
    const ageDays = Math.max(0, (nowMs - Number(row.last_activity_at)) / DAY_MS);
    const recencyBoost = 2.0 * Math.exp(-ageDays / halfLifeDays);
    const score = -Number(row.bm25_score) + matchedTokens.length * 2.5 + recencyBoost;

    scored.push({
      workstream: JSON.parse(row.payload_json) as Workstream,
      score,
      matched_tokens: matchedTokens,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.workstream.last_activity_at - a.workstream.last_activity_at;
  });

  return scored.slice(0, limit);
}

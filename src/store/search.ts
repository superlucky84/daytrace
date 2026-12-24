import type { DatabaseSync } from 'node:sqlite';
import type { SearchResult, Workstream } from '../core/types.js';
import { searchTurns } from './turns.js';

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

// Words that ask for a memory without naming it ("저번에 … 어디였지"). Conversations are
// full of them, so they would outrank the words that do name it.
const FILLER = new RegExp(
  '^(저번|저번에|지난번|지난번에|예전|예전에|아까|그때|어디|어디서|어디에|언제|무엇|무슨|뭐가|뭐를|어떻게|그거|이거|저거|' +
    '하던|하던거|손대던|관련|찾아줘|알려줘|보여줘|what|when|where|which|why|how|did|was|were|the|that|this|with|about)$' +
    '|[했었았였쳤꿨됐왔갔](지|더라|던|던거|나|는지|던가)$',
  'i',
);

export function queryTokens(rawQuery: string) {
  const { allTokens } = expandSearchTokens(rawQuery);
  const named = allTokens.filter((t) => !FILLER.test(t));
  const tokens = named.length ? named : allTokens;
  return {
    allTokens: tokens,
    trigramTokens: tokens.filter((t) => [...t].length >= 3),
    shortTokens: tokens.filter((t) => [...t].length === 2),
    // "재시도는" occurs only where "재시도" does, so counting both would weigh it twice.
    bodyTokens: tokens.filter((t) => stripKoreanSuffix(t) === t || !tokens.includes(stripKoreanSuffix(t))),
  };
}

const CARD_TEXT =
  "(title || ' ' || summary || ' ' || tags_text || ' ' || repos_text || ' ' || branches_text || ' ' || docs_text || ' ' || context_text)";

/**
 * What each word is worth when a card holds it: up to 2.5 for a word on a single card and
 * close to 0 for a word on every card. Two-character words get no bm25 score, so their
 * rarity is added here. Otherwise a passing mention in a conversation would beat a title.
 */
function cardCredits(db: DatabaseSync, tokens: readonly string[]) {
  const total = Number(db.prepare('SELECT count(*) AS n FROM workstreams').get()!.n);
  const count = db.prepare(`SELECT count(*) AS n FROM workstreams WHERE ${CARD_TEXT} LIKE ? ESCAPE '\\'`);
  return new Map(
    tokens.map((token) => {
      const cards = Math.max(1, Number(count.get(`%${escapeLike(token)}%`)!.n));
      const rarity = Math.log(1 + total / cards);
      return [token, (2.5 * rarity) / Math.log(1 + Math.max(1, total)) + ([...token].length < 3 ? rarity : 0)];
    }),
  );
}

const CARD_COLUMNS =
  'workstream_id, payload_json, title, summary, tags_text, repos_text, branches_text, docs_text, context_text, last_activity_at';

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

  const { trigramTokens, shortTokens, allTokens, bodyTokens } = queryTokens(rawQuery);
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
          `${CARD_TEXT} LIKE ? ESCAPE '\\'`,
      )
      .join(' OR ');
    const params = shortTokens.map((t) => `%${escapeLike(t)}%`);

    const shortStmt = db.prepare(`
      SELECT ${CARD_COLUMNS}, 0 AS bm25_score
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

  const body = searchTurns(db, bodyTokens);
  const card = db.prepare(`SELECT ${CARD_COLUMNS}, 0 AS bm25_score FROM workstreams WHERE workstream_id=?`);
  for (const [id] of [...body.matches].sort((a, b) => b[1].score - a[1].score).slice(0, 60)) {
    const row = byId.has(id) ? undefined : (card.get(id) as unknown as CandidateRow | undefined);
    if (row) byId.set(id, row);
  }

  const credits = cardCredits(db, allTokens);
  const scored: Omit<SearchResult, 'snippets'>[] = [];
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

    const cardTokens = allTokens.filter((t) => haystack.includes(t.toLowerCase()));
    const said = body.matches.get(row.workstream_id);
    const ageDays = Math.max(0, (nowMs - Number(row.last_activity_at)) / DAY_MS);
    const recencyBoost = 2.0 * Math.exp(-ageDays / halfLifeDays);
    const named = cardTokens.reduce((sum, t) => sum + credits.get(t)!, 0);
    const score = -Number(row.bm25_score) + named + (said?.score ?? 0) + recencyBoost;

    scored.push({
      workstream: JSON.parse(row.payload_json) as Workstream,
      score,
      matched_tokens: allTokens.filter((t) => cardTokens.includes(t) || said?.tokens.has(t)),
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.workstream.last_activity_at - a.workstream.last_activity_at;
  });

  return scored.slice(0, limit).map((result) => {
    const said = body.matches.get(result.workstream.workstream_id);
    return { ...result, snippets: said ? body.snippets(said) : [] };
  });
}

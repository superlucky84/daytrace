import type { DatabaseSync } from 'node:sqlite';
import type { DistilledTranscript } from '../collectors/agents/distiller.js';
import type { AgentProvider, TurnSnippet } from '../core/types.js';

/** Row IDs reserved per session, so a match names its session without reading the row. */
const SPAN = 1000;
const MAX_SNIPPETS = 3;
const EXCERPT = 240;
const SHORT_TURN = 80;

// Local only and derived from cached transcripts; never synced. The view ends every text
// with a newline, so its last two characters are the start of a trigram as well.
export const TURNS_SQL = `
  CREATE TABLE IF NOT EXISTS transcript_sessions (
    session_pk INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    branch TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(provider, session_id)
  );
  CREATE TABLE IF NOT EXISTS transcript_turns (
    turn_pk INTEGER PRIMARY KEY,
    role TEXT NOT NULL,
    ts TEXT,
    content TEXT NOT NULL,
    target TEXT NOT NULL
  );
  CREATE VIEW IF NOT EXISTS transcript_turns_text AS
    SELECT turn_pk, content || char(10) AS content, target || char(10) AS target FROM transcript_turns;
  CREATE VIRTUAL TABLE IF NOT EXISTS transcript_turns_fts USING fts5(
    content, target, content='transcript_turns_text', content_rowid='turn_pk', tokenize='trigram'
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS transcript_terms USING fts5vocab(transcript_turns_fts, 'row');
`;

export interface TurnRow {
  turn_pk: number;
  role: string;
  ts: string | null;
  content: string;
  target: string;
}

const sessionPk = (db: DatabaseSync, provider: string, sessionId: string) =>
  db.prepare('SELECT session_pk FROM transcript_sessions WHERE provider=? AND session_id=?').get(provider, sessionId)
    ?.session_pk as number | undefined;

/** The index reads old text from the table to remove it, so it always goes first. */
function removeTurns(db: DatabaseSync, from: number, to: number) {
  db.prepare('DELETE FROM transcript_turns_fts WHERE rowid BETWEEN ? AND ?').run(from, to);
  db.prepare('DELETE FROM transcript_turns WHERE turn_pk BETWEEN ? AND ?').run(from, to);
}

function atomic(db: DatabaseSync, run: () => void) {
  db.exec('SAVEPOINT index_turns');
  try {
    run();
    db.exec('RELEASE index_turns');
  } catch (error) {
    db.exec('ROLLBACK TO index_turns; RELEASE index_turns');
    throw error;
  }
}

/** Make the index mirror one distilled transcript. An appended conversation only adds rows. */
export function indexTranscript(db: DatabaseSync, transcript: DistilledTranscript) {
  const { provider, session_id } = transcript;
  atomic(db, () => {
    db.prepare(
      `INSERT INTO transcript_sessions(provider, session_id, repo_id, branch, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(provider, session_id) DO UPDATE SET
         repo_id=excluded.repo_id, branch=excluded.branch, updated_at=excluded.updated_at`,
    ).run(
      provider,
      session_id,
      transcript.repo_id ?? 'unmapped:local',
      transcript.branch ?? null,
      transcript.updated_at,
    );
    const first = sessionPk(db, provider, session_id)! * SPAN;
    const last = first + SPAN - 1;
    const rows = transcript.turns.slice(-SPAN).flatMap((turn, i): TurnRow[] => {
      const content = (turn.role === 'tool_call' ? turn.name : turn.role === 'tool_result' ? '' : turn.text) ?? '';
      const target = turn.role === 'tool_call' ? (turn.target ?? '') : '';
      return content || target ? [{ turn_pk: first + i, role: turn.role, ts: turn.ts ?? null, content, target }] : [];
    });
    const old = db
      .prepare('SELECT * FROM transcript_turns WHERE turn_pk BETWEEN ? AND ? ORDER BY turn_pk')
      .all(first, last) as unknown as TurnRow[];
    const same = (a: TurnRow, b?: TurnRow) =>
      a.turn_pk === b?.turn_pk && a.role === b.role && a.ts === b.ts && a.content === b.content && a.target === b.target;
    let keep = 0;
    while (keep < old.length && same(old[keep]!, rows[keep])) keep++;
    if (keep < old.length) removeTurns(db, old[keep]!.turn_pk, last);
    const added = rows.slice(keep);
    if (!added.length) return;
    const insert = db.prepare('INSERT INTO transcript_turns(turn_pk, role, ts, content, target) VALUES (?,?,?,?,?)');
    for (const row of added) insert.run(row.turn_pk, row.role, row.ts, row.content, row.target);
    db.prepare(
      `INSERT INTO transcript_turns_fts(rowid, content, target)
       SELECT turn_pk, content, target FROM transcript_turns_text WHERE turn_pk BETWEEN ? AND ?`,
    ).run(added[0]!.turn_pk, last);
  });
}

export function hasTranscript(db: DatabaseSync, provider: string, sessionId: string) {
  return sessionPk(db, provider, sessionId) !== undefined;
}

export function dropTranscript(db: DatabaseSync, provider: string, sessionId: string) {
  const pk = sessionPk(db, provider, sessionId);
  if (pk === undefined) return;
  atomic(db, () => {
    removeTurns(db, pk * SPAN, pk * SPAN + SPAN - 1);
    db.prepare('DELETE FROM transcript_sessions WHERE session_pk=?').run(pk);
  });
}

export interface IndexedSession {
  session_pk: number;
  provider: AgentProvider;
  session_id: string;
  repo_id: string;
  branch: string | null;
  updated_at: string;
}

/** Conversations with any of these strings in a turn or a tool target, newest first. */
export function sessionsContaining(db: DatabaseSync, needles: readonly string[]): IndexedSession[] {
  const expr = needles.map((needle) => expression(db, needle)).filter(Boolean).join(' OR ');
  if (!expr) return [];
  return db
    .prepare(
      `SELECT * FROM transcript_sessions WHERE session_pk IN (
         SELECT DISTINCT rowid / ${SPAN} FROM transcript_turns_fts WHERE transcript_turns_fts MATCH ?)
       ORDER BY updated_at DESC`,
    )
    .all(expr) as unknown as IndexedSession[];
}

export function sessionTurns(db: DatabaseSync, pk: number): TurnRow[] {
  return db
    .prepare('SELECT * FROM transcript_turns WHERE turn_pk BETWEEN ? AND ? ORDER BY turn_pk')
    .all(pk * SPAN, pk * SPAN + SPAN - 1) as unknown as TurnRow[];
}

const phrase = (text: string) => '"' + text.replace(/"/g, '""') + '"';

/** FTS expression for one token. Undefined when no indexed text can contain it. */
function expression(db: DatabaseSync, token: string) {
  if ([...token].length >= 3) return phrase(token);
  // Two characters are shorter than a trigram: match every trigram that starts with them.
  const start = token.toLowerCase();
  const terms = db
    .prepare('SELECT term FROM transcript_terms WHERE term>=? AND term<?')
    .all(start, start + '\u{10FFFF}');
  return terms.map((row) => phrase(String(row.term))).join(' OR ') || undefined;
}

export interface TurnMatch {
  score: number;
  tokens: Set<string>;
  sessions: { pk: number; score: number }[];
}

/** Find conversations that mention any token, grouped by the workstream that owns them. */
export function searchTurns(db: DatabaseSync, tokens: readonly string[]) {
  const matches = new Map<string, TurnMatch>();
  const total = Number(db.prepare('SELECT count(*) AS n FROM transcript_sessions').get()!.n);
  const count = db.prepare(
    `SELECT DISTINCT rowid / ${SPAN} AS pk FROM transcript_turns_fts WHERE transcript_turns_fts MATCH ?`,
  );
  const terms: { token: string; weight: number }[] = [];
  const bySession = new Map<number, { score: number; tokens: Map<string, number> }>();
  for (const token of total ? tokens : []) {
    const expr = expression(db, token);
    const hits = expr ? count.all(expr) : [];
    if (!expr || !hits.length) continue;
    // One rare keyword says more about a conversation than several common words.
    const weight = Math.log(1 + total / hits.length);
    terms.push({ token: token.toLowerCase(), weight });
    for (const { pk } of hits) {
      const session = bySession.get(Number(pk)) ?? { score: 0, tokens: new Map<string, number>() };
      session.score += weight;
      session.tokens.set(token, weight);
      bySession.set(Number(pk), session);
    }
  }
  const owners = bySession.size
    ? db
        .prepare(
          `SELECT s.session_pk AS pk, l.workstream_id AS id FROM transcript_sessions s
           JOIN session_links l ON l.provider=s.provider AND l.session_id=s.session_id`,
        )
        .all()
    : [];
  for (const { pk, id } of owners) {
    const session = bySession.get(Number(pk));
    if (!session) continue;
    const match = matches.get(String(id)) ?? { score: 0, tokens: new Set<string>(), sessions: [] };
    match.sessions.push({ pk: Number(pk), score: session.score });
    for (const [token, weight] of session.tokens) {
      if (!match.tokens.has(token)) match.score += weight;
      match.tokens.add(token);
    }
    matches.set(String(id), match);
  }

  const snippets = (match: TurnMatch): TurnSnippet[] => {
    const best = [...match.sessions].sort((a, b) => b.score - a.score).slice(0, MAX_SNIPPETS);
    // Reading a matched conversation is far cheaper than asking the index about each one again.
    const read = db.prepare(
      `SELECT t.*, s.provider, s.session_id FROM transcript_turns t JOIN transcript_sessions s ON s.session_pk = ?
       WHERE t.turn_pk BETWEEN ? AND ?`,
    );
    const ranked = best
      .flatMap(({ pk }) => read.all(pk, pk * SPAN, pk * SPAN + SPAN - 1))
      .flatMap((row) => {
        const turn = row as unknown as TurnRow & { provider: AgentProvider; session_id: string };
        const text = flat(turn.role === 'tool_call' ? turn.content + ' ' + turn.target : turn.content);
        const lower = text.toLowerCase();
        const found = terms.filter((term) => lower.includes(term.token)).sort((a, b) => b.weight - a.weight);
        if (!found.length) return [];
        // What was said explains more than the name of a file that was opened.
        const score = found.reduce((sum, term) => sum + term.weight, 0) * (turn.role === 'tool_call' ? 0.5 : 1);
        return [{ turn, text, at: lower.indexOf(found[0]!.token), score }];
      })
      .sort((a, b) => b.score - a.score || (b.turn.ts ?? '').localeCompare(a.turn.ts ?? '') || b.turn.turn_pk - a.turn.turn_pk);
    const result: TurnSnippet[] = [];
    for (const { turn, text, at } of ranked) {
      if (result.length === MAX_SNIPPETS) break;
      const excerpt = cut(text, at, EXCERPT);
      if (result.some((other) => other.text === excerpt)) continue;
      const near = text.length < SHORT_TURN && turn.role !== 'tool_call' ? neighbour(db, turn) : undefined;
      result.push({
        provider: turn.provider,
        session_id: turn.session_id,
        role: turn.role as TurnSnippet['role'],
        ...(turn.ts ? { ts: turn.ts } : {}),
        text: excerpt,
        ...(near ? { context: near } : {}),
      });
    }
    return result;
  };
  return { matches, snippets };
}

export const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

/** At most `max` characters around position `at`. */
export function cut(text: string, at: number, max: number) {
  if (text.length <= max) return text;
  const start = Math.min(Math.max(0, at - Math.floor(max / 3)), text.length - max);
  return (start ? '…' : '') + text.slice(start, start + max) + (start + max < text.length ? '…' : '');
}

/** The answer to a short request, or the request behind a short answer. */
function neighbour(db: DatabaseSync, turn: TurnRow): TurnSnippet['context'] {
  const first = Math.floor(turn.turn_pk / SPAN) * SPAN;
  const row =
    turn.role === 'user'
      ? db
          .prepare(
            "SELECT role, content FROM transcript_turns WHERE turn_pk>? AND turn_pk<? AND role='assistant' ORDER BY turn_pk LIMIT 1",
          )
          .get(turn.turn_pk, first + SPAN)
      : db
          .prepare(
            "SELECT role, content FROM transcript_turns WHERE turn_pk<? AND turn_pk>=? AND role='user' ORDER BY turn_pk DESC LIMIT 1",
          )
          .get(turn.turn_pk, first);
  return row && { role: row.role as 'user' | 'assistant', text: cut(flat(String(row.content)), 0, EXCERPT) };
}

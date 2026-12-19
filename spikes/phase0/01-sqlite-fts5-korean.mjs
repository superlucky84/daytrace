// Phase 0 Spike 1 (hardened): Node 22 node:sqlite + FTS5 trigram + Korean particle stripping
// + 2-char OR fallback (with LIKE wildcard escaping, ORDER BY recency, all columns).
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');

db.exec(`
  CREATE TABLE workstreams (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    tags TEXT NOT NULL,
    repos TEXT NOT NULL,
    branches TEXT NOT NULL,
    docs TEXT NOT NULL,
    last_activity_ms INTEGER NOT NULL
  );

  CREATE VIRTUAL TABLE workstreams_fts USING fts5(
    id UNINDEXED,
    title,
    summary,
    tags,
    repos,
    branches,
    docs,
    tokenize='trigram'
  );

  CREATE TABLE events (
    event_id TEXT PRIMARY KEY,
    workstream_id TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL
  );
  CREATE INDEX idx_events_ws_ts ON events(workstream_id, ts_ms DESC);
`);

const insertWs = db.prepare(`
  INSERT INTO workstreams (id, title, summary, tags, repos, branches, docs, last_activity_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertFts = db.prepare(`
  INSERT INTO workstreams_fts (id, title, summary, tags, repos, branches, docs)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const insertEvent = db.prepare(`
  INSERT INTO events (event_id, workstream_id, ts_ms, kind, summary)
  VALUES (?, ?, ?, ?, ?)
`);

const now = Date.now();
const dayMs = 24 * 60 * 60 * 1000;

const curated = [
  {
    id: 'ws-pay-retry',
    title: '결제 실패 재시도 백오프 개선',
    summary: '주문 결제를 재시도할 때 지수 백오프와 멱등성 키를 적용했다. feat/retry-backoff 브랜치는 main에 PR #412로 머지 후 삭제됨.',
    tags: '결제 retry backoff idempotency order-api',
    repos: 'github.com/acme/order-api github.com/acme/checkout-web',
    branches: 'feat/retry-backoff',
    docs: 'docs/DESIGN.md .docatlas/private/retry/IMPLEMENT.md',
    last_activity_ms: now - 2 * dayMs,
  },
  {
    id: 'ws-auth-refresh',
    title: '로그인 세션 토큰 갱신 race condition 수정',
    summary: '로그인에서 동시에 만료된 리프레시 토큰을 갱신할 때 중복 로그아웃되던 버그를 단일 flight lock으로 해결했다.',
    tags: '로그인 auth token refresh session race 레이스',
    repos: 'github.com/acme/auth-gateway',
    branches: 'fix/token-refresh-race',
    docs: 'docs/REQUIREMENTS.md docs/DESIGN.md',
    last_activity_ms: now - 10 * dayMs,
  },
  {
    id: 'ws-old-pay',
    title: '작년 결제 영수증 PDF 생성기 마이그레이션',
    summary: '결제 완료 후 영수증 PDF 렌더링을 워커로 분리하고 재시도 큐를 붙였다.',
    tags: '결제 영수증 pdf worker retry',
    repos: 'github.com/acme/billing-worker',
    branches: 'feat/receipt-pdf',
    docs: 'docs/DESIGN.md',
    last_activity_ms: now - 180 * dayMs,
  },
];

const tSeedStart = performance.now();
db.exec('BEGIN');
for (const ws of curated) {
  insertWs.run(ws.id, ws.title, ws.summary, ws.tags, ws.repos, ws.branches, ws.docs, ws.last_activity_ms);
  insertFts.run(ws.id, ws.title, ws.summary, ws.tags, ws.repos, ws.branches, ws.docs);
}
const sampleTopics = [
  ['캐시 무효화 정책', '레디스 캐시를 갱신할 때 스탬피드 방지 락을 적용함', 'cache redis lock'],
  ['대시보드 차트 렌더링', '브라우저에서 대량 시계열 데이터를 가상 스크롤로 표시함', 'chart frontend virtual-scroll'],
  ['배포 파이프라인 최적화', '깃허브 액션 빌드 캐시를 분리해 배포 시간을 단축함', 'ci deploy build cache'],
  ['알림 발송 큐 지연', '슬랙과 이메일 알림을 비동기 배치로 묶어 발송함', 'notification queue slack'],
];
for (let i = 0; i < 397; i++) {
  const [title, summary, tags] = sampleTopics[i % sampleTopics.length];
  const id = `ws-synth-${i}`;
  const ts = now - ((i % 365) + 1) * dayMs;
  insertWs.run(id, `${title} #${i}`, `${summary} (케이스 ${i})`, tags, `github.com/acme/service-${i % 12}`, `feat/task-${i}`, 'docs/IMPLEMENT.md', ts);
  insertFts.run(id, `${title} #${i}`, `${summary} (케이스 ${i})`, tags, `github.com/acme/service-${i % 12}`, `feat/task-${i}`, 'docs/IMPLEMENT.md');
}
for (let i = 0; i < 10000; i++) {
  const wsId = i < 30 ? curated[i % curated.length].id : `ws-synth-${i % 397}`;
  insertEvent.run(`evt-${i}`, wsId, now - (i % 365) * dayMs, i % 3 === 0 ? 'git_commit' : 'agent_session', `합성 이벤트 요약 ${i}`);
}
db.exec('COMMIT');
const seedMs = performance.now() - tSeedStart;

const KO_SUFFIXES = [
  '에서는', '에서도', '으로는', '으로도', '이라는', '이라고', '하던', '했던', '했던거', '하던거',
  '에서', '으로', '에게', '부터', '까지', '처럼', '보다', '하고', '이랑',
  '은', '는', '이', '가', '을', '를', '에', '의', '도', '만', '로', '와', '과',
];

function stripKoreanSuffix(token) {
  for (const s of KO_SUFFIXES) {
    if (token.endsWith(s) && [...token].length - [...s].length >= 2) {
      return token.slice(0, token.length - s.length);
    }
  }
  return token;
}

function escapeLike(str) {
  return str.replace(/[\\%_]/g, '\\$&');
}

function expandTokens(raw) {
  const rawTokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*()?,!]/g, ''))
    .filter((t) => [...t].length >= 2);
  const set = new Set();
  for (const t of rawTokens) {
    set.add(t);
    const stem = stripKoreanSuffix(t);
    if ([...stem].length >= 2) set.add(stem);
  }
  const all = [...set];
  return {
    trigramTokens: all.filter((t) => [...t].length >= 3),
    shortTokens: all.filter((t) => [...t].length === 2),
  };
}

function searchWorkstreams(rawQuery, limit = 10) {
  const { trigramTokens, shortTokens } = expandTokens(rawQuery);
  const t0 = performance.now();
  const byId = new Map();

  if (trigramTokens.length > 0) {
    const matchExpr = trigramTokens.map((t) => `"${t}"`).join(' OR ');
    const ftsRows = db.prepare(`
      SELECT w.*, bm25(workstreams_fts) AS bm25_score
      FROM workstreams_fts
      JOIN workstreams w ON w.id = workstreams_fts.id
      WHERE workstreams_fts MATCH ?
      ORDER BY bm25_score
      LIMIT 60
    `).all(matchExpr);
    for (const r of ftsRows) byId.set(r.id, r);
  }

  if (shortTokens.length > 0) {
    const likeExpr = shortTokens
      .map(() => `(title || ' ' || summary || ' ' || tags || ' ' || repos || ' ' || branches || ' ' || docs) LIKE ? ESCAPE '\\'`)
      .join(' OR ');
    const params = shortTokens.map((t) => `%${escapeLike(t)}%`);
    const shortRows = db.prepare(`
      SELECT *, -0.5 AS bm25_score
      FROM workstreams
      WHERE ${likeExpr}
      ORDER BY last_activity_ms DESC
      LIMIT 60
    `).all(...params);
    for (const r of shortRows) {
      if (!byId.has(r.id)) byId.set(r.id, r);
    }
  }

  const scored = [...byId.values()].map((r) => {
    const hay = `${r.title} ${r.summary} ${r.tags} ${r.repos} ${r.branches} ${r.docs}`.toLowerCase();
    const shortHits = shortTokens.filter((t) => hay.includes(t.toLowerCase())).length;
    const trigramHits = trigramTokens.filter((t) => hay.includes(t.toLowerCase())).length;
    const ageDays = Math.max(0, (now - r.last_activity_ms) / dayMs);
    const recencyBoost = 2.0 * Math.exp(-ageDays / 30);
    const score = -Number(r.bm25_score) + shortHits * 2.5 + trigramHits * 2.5 + recencyBoost;
    return { ...r, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const elapsedMs = performance.now() - t0;
  return { results: scored.slice(0, limit), elapsedMs };
}

const checks = [
  { query: '저번에 결제가 실패하던 백오프', expectTop: 'ws-pay-retry' },
  { query: '재시도는 어디 브랜치', expectTop: 'ws-pay-retry' },
  { query: '토큰에서 레이스 버그', expectTop: 'ws-auth-refresh' },
  { query: '결제 재시도', expectTop: 'ws-pay-retry' },
  { query: '영수증 PDF', expectTop: 'ws-old-pay' },
  { query: 'retry-backoff', expectTop: 'ws-pay-retry' },
];

const report = [];
for (const c of checks) {
  const { results, elapsedMs } = searchWorkstreams(c.query);
  assert.ok(results.length > 0, `No results for "${c.query}"`);
  assert.equal(results[0].id, c.expectTop, `Expected ${c.expectTop} first for "${c.query}", got ${results[0].id}`);
  assert.ok(elapsedMs < 50, `Search exceeded 50ms: ${elapsedMs.toFixed(2)}ms`);
  report.push({
    query: c.query,
    topId: results[0].id,
    elapsedMs: Number(elapsedMs.toFixed(2)),
  });
}

db.close();

console.log(JSON.stringify({
  spike: '01-sqlite-fts5-korean',
  nodeVersion: process.version,
  workstreamsCount: 400,
  eventsCount: 10000,
  seedMs: Number(seedMs.toFixed(2)),
  checks: report,
  status: 'PASS',
}, null, 2));

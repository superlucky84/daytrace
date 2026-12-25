// Run separately from the test suite so competing Git processes do not skew the p95.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DaytraceStore } from '../dist/index.js';
import { branches } from '../dist/ai/branches.js';
import { trace } from '../dist/ai/trace.js';
import { TOP_K } from '../dist/ai/provider.js';
import { recall } from '../dist/ai/pipeline.js';
import { scanGitRepo } from '../dist/collectors/git.js';
import { compact } from '../dist/retention.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-phase10-'));
const store = new DaytraceStore(path.join(dir, 'index.sqlite'));
const repo_id = 'github.com/demo/shop';
const now = Date.now();
// Each query has 20 hits in a different set of sessions, all in the middle of the body.
const queries = [
  { query: '재시도는', term: '재시도' },
  { query: '환불', term: '환불' },
  { query: 'applyCreditMemo', term: 'applyCreditMemo' },
];
const stats = { node: process.version, sqlite: process.versions.sqlite, platform: process.platform };
const ms = (n) => +n.toFixed(2);

// Separate from the database query budgets. Each topic has a different one-commit patch.
function measureScan() {
  const repoPath = path.join(dir, 'checkout');
  fs.mkdirSync(repoPath);
  const git = (...args) => execFileSync('git', args, {
    cwd: repoPath,
    env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'pipe',
  });
  git('init', '-q', '-b', 'main');
  const commit = (name) => {
    fs.writeFileSync(path.join(repoPath, name), name);
    git('add', name);
    git('-c', 'user.name=Bench', '-c', 'user.email=bench@example.org', 'commit', '-qm', name);
  };
  commit('base');
  for (let i = 1; i < 30; i++) {
    git('checkout', '-qb', 'topic-' + i, 'main');
    commit('file-' + i);
  }
  git('checkout', '-q', 'main');
  const db = new DaytraceStore();
  try {
    const scan = () => {
      const start = performance.now();
      const result = scanGitRepo({ store: db, repoPath, machineId: 'bench', env: 'local', policy: 'local-only' });
      assert.equal(result.active_branches.length, 30);
      assert.equal(result.deleted_branches.length, 0);
      return ms(performance.now() - start);
    };
    stats.initialScanMs = scan();
    stats.unchangedScanMs = [scan(), scan(), scan()];
  } finally {
    db.close();
  }
}

function populate() {
  for (let i = 0; i < 400; i++) {
    const at = now - i * 1000;
    const session = { provider: 'claude', session_id: 'session-' + i };
    const name = 'feature/task-' + i;
    store.upsertWorkstream({
      workstream_id: 'w' + i, title: 'task ' + i, summary: 'review ' + i, status: 'active',
      repos: [repo_id], tags: [], docs: [], open_items: [], last_activity_at: at,
      branches: [{ repo_id, name, state: 'active', last_seen_at: at }],
      files: [{ path: 'src/task-' + i + '.ts', at }],
      sessions: i < 200 ? [{ ...session, last_seen_at: at }] : [],
    });
    if (i < 200) store.indexTranscript({
      schema_version: 1, ...session, repo_id, branch: name, updated_at: new Date(at).toISOString(),
      touched_files: [],
      turns: Array.from({ length: 100 }, (_, j) => ({
        role: j % 2 ? 'assistant' : 'user',
        text: j === 50 && queries[i % 10] ? queries[i % 10].term + ' 정책 검토 ' + i
          : '주문 상태 변경 이력을 확인하고 테스트를 실행합니다. order_' + i + ' step ' + j,
      })),
    });
  }
}

function verify() {
  assert.equal(store.listWorkstreams(-1).length, 400);
  const row = store.db.prepare(
    'SELECT count(*) AS turns, (SELECT count(*) FROM transcript_sessions) AS sessions FROM transcript_turns',
  ).get();
  assert.deepEqual([row.turns, row.sessions], [20000, 200]);
  store.db.exec("INSERT INTO transcript_turns_fts(transcript_turns_fts, rank) VALUES ('integrity-check', 1)");
  return queries.map(({ query, term }) => {
    const result = recall(store, query);
    assert.equal(result.matches.length, Math.min(20, TOP_K), query);
    for (const w of result.matches) assert.ok(result.snippets[w.workstream_id][0].text.includes(term));
    return result;
  });
}

async function measure(name, run, limit) {
  const samples = [];
  for (let i = -5; i < 100; i++) {
    const start = performance.now();
    const result = await run();
    if (i >= 0) samples.push(performance.now() - start);
    assert.ok(result.length, name);
  }
  samples.sort((a, b) => a - b);
  stats[name] = { medianMs: ms(samples[49]), p95Ms: ms(samples[94]), maxMs: ms(samples[99]), pass: samples[94] < limit };
}

try {
  populate();
  const expected = verify();
  const start = performance.now();
  compact(store);
  stats.compactMs = ms(performance.now() - start);
  assert.deepEqual(verify(), expected);
  for (const { query } of queries) await measure(query, () => recall(store, query).matches, 50);
  assert.equal((await branches(store, 'bench', [])).data.results.length, 400);
  await measure('branches', async () => (await branches(store, 'bench', [])).data.results, 30);
  await measure('trace', async () => (await trace(store, 'bench', ['src/task-42.ts'], dir)).data.results, 30);
  measureScan();
  console.log(JSON.stringify(stats, null, 2));
  assert.ok(!Object.values(stats).some((row) => row.pass === false), 'p95 budget exceeded');
} finally {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

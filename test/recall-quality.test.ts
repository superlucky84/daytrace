import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { DaytraceStore, mergeWorkstream, scanGitRepo, type Workstream } from '../src/index.js';
import { query } from '../src/ai/commands.js';
import { sync } from '../src/sync/engine.js';
import { GhError, Remote, type Transport } from '../src/sync/gh-api.js';
import { codec } from './support/store.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function repo(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-recall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Dev');
  git(dir, 'config', 'user.email', 'dev@example.com');
  git(dir, 'remote', 'add', 'origin', 'https://github.com/demo/shop.git');
  fs.writeFileSync(path.join(dir, 'README.md'), '# shop\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'chore: init');
  return dir;
}

function commit(dir: string, file: string, message: string, offsetSeconds = 0) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.appendFileSync(path.join(dir, file), message + '\n');
  git(dir, 'add', '.');
  const date = new Date(Date.now() + offsetSeconds * 1000).toISOString();
  execFileSync('git', ['commit', '-m', message], {
    cwd: dir,
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

const scan = (store: DaytraceStore, dir: string, nowMs = Date.now()) =>
  scanGitRepo({ store, repoPath: dir, machineId: 'mac-1', env: 'local', policy: 'full', nowMs });

it('finds work by commit subject and touched file path', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-b', 'feature/x-1234');
  commit(dir, 'src/pay.ts', '결제 재시도 로직 추가');
  const store = new DaytraceStore();
  t.after(() => store.close());
  scan(store, dir);
  for (const q of ['결제 재시도', 'pay.ts', '재시도는 어디']) {
    const hit = store.search(q)[0]?.workstream;
    assert.ok(hit?.branches.some((b) => b.name === 'feature/x-1234'), q);
  }
});

it('keeps a checkpoint summary while Git state moves to state_note', (t) => {
  const dir = repo(t);
  git(dir, 'checkout', '-b', 'feature/x-1234');
  commit(dir, 'src/pay.ts', 'feat: retry');
  const store = new DaytraceStore();
  t.after(() => store.close());
  scan(store, dir);
  const cwd = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(cwd));
  const id = (query(store, 'mac-1', 'local', 'checkpoint', ['멱등키로 중복 결제 방지 결정']).data as {
    workstream_id: string;
  }).workstream_id;

  commit(dir, 'src/pay.ts', 'feat: second commit', 60);
  scan(store, dir);
  let ws = store.getWorkstream(id)!;
  assert.equal(ws.summary, '멱등키로 중복 결제 방지 결정');
  assert.match(ws.state_note ?? '', /활성 브랜치 feature\/x-1234 \(2 commits/);

  git(dir, 'checkout', 'main');
  git(dir, 'merge', '--no-ff', 'feature/x-1234', '-m', 'Merge feature/x-1234');
  git(dir, 'branch', '-D', 'feature/x-1234');
  scan(store, dir, Date.now() + 120_000);
  ws = store.getWorkstream(id)!;
  assert.equal(ws.summary, '멱등키로 중복 결제 방지 결정');
  assert.equal(ws.status, 'merged');
  assert.match(ws.state_note ?? '', /머지 후 삭제/);
  assert.equal(store.search('멱등키')[0]?.workstream.workstream_id, id);
});

it('merges summary rank and status time commutatively', () => {
  const base: Workstream = {
    workstream_id: 'ws-1',
    title: 't',
    status: 'active',
    summary: 'git text',
    summary_rank: 0,
    summary_at: 3000,
    status_at: 3000,
    open_items: [],
    tags: [],
    repos: [],
    branches: [],
    docs: [],
    sessions: [],
    last_activity_at: 3000,
  };
  const curated = { ...base, summary: 'decision', summary_rank: 2, summary_at: 1000, last_activity_at: 1000 };
  const merged = { ...base, status: 'merged' as const, status_at: 5000, state_note: 'merged', last_activity_at: 5000 };
  for (const [a, b] of [
    [base, curated],
    [curated, base],
  ] as const)
    assert.equal(mergeWorkstream(a, b).summary, 'decision');
  const x = mergeWorkstream(mergeWorkstream(curated, merged), base);
  const y = mergeWorkstream(base, mergeWorkstream(merged, curated));
  assert.deepEqual(x, y);
  assert.equal(x.status, 'merged');
  assert.equal(x.state_note, 'merged');
  // A day-old curated summary yields to a newer agent reply.
  const reply = { ...base, summary: 'agent reply', summary_rank: 1, summary_at: 1000 + 2 * 86_400_000 };
  assert.equal(mergeWorkstream(curated, reply).summary, 'agent reply');
});

it('drops prompts and file paths from restricted syncs but keeps commit subjects', (t) => {
  const files = new Map<string, Buffer>();
  const gh: Transport = (args, input) => {
    const endpoint = args[1]!;
    if (endpoint === 'user') return 'demo';
    if (endpoint === 'repos/demo/store') return JSON.stringify({ private: true });
    const file = endpoint.split('/contents/')[1]!;
    if (file === 'events') return '[]';
    if (input) {
      files.set(file, Buffer.from(JSON.parse(input).content, 'base64'));
      return '{}';
    }
    const data = files.get(file);
    if (!data) throw new GhError(404, 'missing');
    return JSON.stringify({ sha: String(data.length), content: data.toString('base64') });
  };
  const store = new DaytraceStore();
  t.after(() => store.close());
  store.setRepoPolicy({ repo_id: 'github.com/acme/api', profile: 'work', policy: 'summary-only', updated_at: 1 });
  store.upsertWorkstream({
    workstream_id: 'ws-work',
    title: 'api',
    status: 'active',
    summary: 'work summary',
    open_items: [],
    tags: [],
    repos: ['github.com/acme/api'],
    branches: [],
    docs: [],
    sessions: [],
    commits: [{ sha: 'a'.repeat(40), subject: 'fix: retry billing', at: 1 }],
    files: [{ path: 'src/secret-plan.ts', at: 1 }],
    prompts: [{ text: 'confidential customer question', at: 1 }],
    last_activity_at: Date.now(),
  });
  sync(store, 'mac-1', fs.mkdtempSync(path.join(os.tmpdir(), 'dt-c-')), 'demo/store', new Remote(gh, 'demo/store'));
  const catalog = codec().text(files, 'workstreams.json');
  assert.match(catalog, /fix: retry billing/);
  assert.doesNotMatch(catalog, /secret-plan|confidential customer/);
});

it('upgrades an older search index once and keeps results', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-fts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'db.sqlite');
  let store = new DaytraceStore(file);
  store.upsertWorkstream({
    workstream_id: 'ws-old',
    title: 'old card',
    status: 'active',
    summary: 'summary',
    open_items: [],
    tags: [],
    repos: [],
    branches: [],
    docs: [],
    sessions: [],
    commits: [{ sha: 'b'.repeat(40), subject: '정산 배치 수정', at: 1 }],
    last_activity_at: 1,
  });
  // Simulate a Phase 8 database: FTS without the context column.
  store.db.exec(`DROP TABLE workstreams_fts;
    CREATE VIRTUAL TABLE workstreams_fts USING fts5(workstream_id UNINDEXED, title, summary, tags_text,
      repos_text, branches_text, docs_text, tokenize='trigram');
    DELETE FROM meta WHERE key='fts_schema'`);
  store.close();
  store = new DaytraceStore(file);
  t.after(() => store.close());
  assert.equal(store.search('정산 배치')[0]?.workstream.workstream_id, 'ws-old');
});

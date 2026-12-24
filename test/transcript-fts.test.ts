import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import {
  DaytraceStore,
  scanAgentLogs,
  withEventId,
  writeDistilledTranscriptGz,
  type DistilledTranscript,
  type DistilledTurn,
} from '../src/index.js';
import { query } from '../src/ai/commands.js';
import { recall } from '../src/ai/pipeline.js';
import { compact, retain } from '../src/retention.js';
import { pullTranscripts, showTranscript, sync } from '../src/sync/engine.js';
import { Remote } from '../src/sync/gh-api.js';
import { github } from './support/github.js';
import './support/store.js';

const DAY = 86_400_000;
const repo_id = 'github.com/demo/shop';

function computer(t: TestContext, file = ':memory:') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dt-fts-')));
  const store = new DaytraceStore(file === ':memory:' ? file : path.join(dir, file));
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.setRepoPolicy({ repo_id, profile: 'personal', policy: 'full', updated_at: 1 });
  return { dir, store, cache: path.join(dir, 'transcripts') };
}

const transcript = (session_id: string, turns: (string | DistilledTurn)[], at = Date.now()): DistilledTranscript => ({
  schema_version: 1,
  provider: 'claude',
  session_id,
  repo_id,
  updated_at: new Date(at).toISOString(),
  touched_files: [],
  turns: turns.map((turn, i) =>
    typeof turn === 'string' ? { role: i % 2 ? 'assistant' : 'user', ts: new Date(at + i).toISOString(), text: turn } : turn,
  ),
});

/** A card that says nothing about the conversation, plus the conversation. */
function talk(store: DaytraceStore, id: string, turns: (string | DistilledTurn)[], at = Date.now(), card = {}) {
  store.upsertWorkstream({
    workstream_id: 'ws-' + id,
    title: 'claude — shop',
    summary: 'session',
    status: 'active',
    repos: [repo_id],
    sessions: [{ provider: 'claude', session_id: id, transcript_ref: 'transcripts/claude-' + id + '.json.gz', last_seen_at: at }],
    tags: [],
    branches: [],
    docs: [],
    open_items: [],
    last_activity_at: at,
    ...card,
  });
  const value = transcript(id, turns, at);
  store.indexTranscript(value);
  return value;
}

const ids = (store: DaytraceStore, text: string) => store.search(text).map((r) => r.workstream.workstream_id);
/** Throws when the index and the stored turns disagree. */
const verify = (store: DaytraceStore) =>
  store.db.exec("INSERT INTO transcript_turns_fts(transcript_turns_fts, rank) VALUES ('integrity-check', 1)");
const turnCount = (store: DaytraceStore) => Number(store.db.prepare('SELECT count(*) AS n FROM transcript_turns').get()!.n);

it('finds a keyword said only in the middle of a scanned conversation, without AI', async (t) => {
  const { dir, store, cache } = computer(t);
  const repo = path.join(dir, 'shop');
  store.setMachinePath({ machine_id: 'mac', repo_id, local_path: repo, updated_at: 1 });
  const log = path.join(dir, 'claude', 'projects', 'shop', 's1.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  let second = 0;
  const say = (type: string, content: unknown) =>
    fs.appendFileSync(
      log,
      JSON.stringify({
        type,
        sessionId: 's1',
        cwd: repo,
        gitBranch: 'feature/guard',
        timestamp: new Date(Date.now() - 60_000 + ++second * 1000).toISOString(),
        message: { content },
      }) + '\n',
    );
  const scan = () =>
    scanAgentLogs({
      store,
      transcriptCacheDir: cache,
      machineId: 'mac',
      env: 'local',
      claudeRoot: path.join(dir, 'claude'),
      codexHome: dir,
      antigravityRoots: [],
      wmuxDbPath: path.join(dir, 'none'),
    });
  say('user', '화면을 정리하자');
  say('assistant', [{ type: 'text', text: '정리했습니다' }]);
  await scan();
  assert.deepEqual(ids(store, 'real-deploy-guard'), []);

  // Arrives with a later, incremental scan.
  say('user', '운영 반영 전에 real-deploy-guard를 거치게 해줘');
  say('assistant', [
    { type: 'text', text: '승인 단계를 추가했습니다. 토큰은 ghp_' + 'A1b2'.repeat(9) + ' 입니다' },
    { type: 'tool_use', name: 'Edit', input: { file_path: path.join(repo, 'scripts/release-gate.mjs') } },
  ]);
  say('user', '좋아');
  await scan();
  store.upsertWorkstream({
    ...store.sessionWorkstream('claude', 's1')!,
    branches: [{ repo_id, name: 'feature/guard', state: 'active', last_seen_at: Date.now() }],
    commits: Array.from({ length: 7 }, (_, i) => ({ sha: String(i).repeat(40), subject: 'commit ' + i, at: i })),
  });

  for (const words of ['real-deploy-guard', 'REAL-DEPLOY-GUARD는 어디서 고쳤지?', '운영', '승인단계 승인', 'release-gate']) {
    const { data, human } = query(store, 'mac', 'local', 'recall', [words]);
    const { mode, results } = data as { mode: string; results: Record<string, any>[] };
    assert.equal(mode, 'fast');
    assert.equal(results.length, 1, words);
    assert.ok(results[0]!.snippets.length >= 1 && results[0]!.snippets.length <= 3, words);
    assert.deepEqual(results[0]!.files.map((f: { path: string }) => f.path), ['scripts/release-gate.mjs']);
    assert.equal(results[0]!.commits.length, 5);
    for (const shown of ['> ', 'Changed · scripts/release-gate.mjs', 'Commit · 66666666 commit 6', 'feature/guard [active]'])
      assert.ok(human.includes(shown), shown + '\n' + human);
  }
  const [hit] = store.search('real-deploy-guard');
  const [snippet] = hit!.snippets;
  assert.equal(snippet!.role, 'user');
  assert.equal(snippet!.session_id, 's1');
  assert.ok(snippet!.ts);
  assert.match(snippet!.text, /real-deploy-guard를 거치게/);
  // The request is short, so the reply that explains it comes along. Secrets never got in.
  assert.match(snippet!.context!.text, /승인 단계를 추가했습니다/);
  assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM transcript_turns').all()), /ghp_/);
  verify(store);
});

it('puts the conversation with the rare keyword before cards with common words', (t) => {
  const { store } = computer(t);
  for (let i = 0; i < 60; i++)
    talk(store, 'noise' + i, ['저번에 배포 수정한 화면 어디였지', '배포 설정을 확인했습니다 ' + i], Date.now(), {
      title: '배포 화면 수정 ' + i,
    });
  talk(store, 'target', ['버튼 색을 바꾸자', 'quota-limiter 배포 순서를 수정했습니다'], Date.now() - 40 * DAY);
  for (const words of ['quota-limiter', '저번에 quota-limiter 배포 수정하던거 어디였지?', 'where did we fix the quota-limiter'])
    assert.equal(ids(store, words)[0], 'ws-target', words);
  // A card named after the topic still wins over a conversation that mentions it.
  talk(store, 'named', ['시작'], Date.now() - 40 * DAY, { title: '환율 계산기' });
  talk(store, 'mention', ['환율 계산기는 나중에 보자'], Date.now() - 40 * DAY);
  for (const words of ['환율 계산기', '환율'])
    assert.deepEqual(ids(store, words).slice(0, 2), ['ws-named', 'ws-mention'], words);
  // Only filler words: still search for them instead of finding nothing.
  assert.ok(ids(store, '어디였지').length > 0);
});

it('matches two characters exactly like a full text scan', (t) => {
  const { store } = computer(t);
  const texts = ['결제', '재결제', '결제 실패', '끝은 배포', 'CI 확인', 'ci', '100% 완료', 'a_b', 'say "hi"', "it's", '줄\n바꿈', '🚀🚀 출시', '🚀', 'x* OR y', '결'];
  texts.forEach((text, i) => talk(store, 't' + i, [text]));
  const like = store.db.prepare(
    "SELECT DISTINCT 'ws-' || s.session_id AS id FROM transcript_turns t JOIN transcript_sessions s ON s.session_pk = t.turn_pk/1000 WHERE t.content LIKE ? ESCAPE '\\' ORDER BY id",
  );
  for (const token of ['결제', '배포', 'CI', 'ci', '0%', '_b', '🚀🚀', '바꿈', 'x*', 'OR', '없음']) {
    const expected = like.all('%' + token.replace(/[\\%_]/g, '\\$&') + '%').map((r) => String(r.id));
    // The query cleaner drops some punctuation, so compare what it searches for.
    const cleaned = token.replace(/["'*()?,!;:{}\[\]]/g, '');
    if (cleaned === token) assert.deepEqual(ids(store, token).sort(), expected, token);
    else assert.doesNotThrow(() => ids(store, token));
  }
  // A frequent pair has thousands of continuations.
  const many = Array.from({ length: 4000 }, (_, i) => '가나' + String.fromCodePoint(0xac00 + i));
  talk(store, 'many', [many.join(' ')]);
  assert.deepEqual(ids(store, '가나'), ['ws-many']);
});

it('keeps the index equal to a conversation that grows, slides and restarts', (t) => {
  const { store } = computer(t);
  const words = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => 'turn-number-' + (from + i) + '-end');
  const has = (n: number) => ids(store, 'turn-number-' + n + '-end').length === 1;
  talk(store, 's', words(0, 10));
  // Appending is the common case and must not rewrite what is already indexed.
  const at = Date.now();
  talk(store, 's', words(0, 10), at);
  store.db.exec("CREATE TEMP TRIGGER rewritten AFTER DELETE ON transcript_turns BEGIN SELECT raise(ABORT, 'rewritten'); END");
  talk(store, 's', words(0, 12), at);
  store.db.exec('DROP TRIGGER rewritten');
  assert.equal(turnCount(store), 12);
  verify(store);
  // Only the latest 400 turns are kept, so every position shifts.
  talk(store, 's', words(100, 500));
  assert.equal(turnCount(store), 400);
  assert.deepEqual([has(11), has(99), has(100), has(499)], [false, false, true, true]);
  verify(store);
  talk(store, 's', words(700, 703));
  assert.equal(turnCount(store), 3);
  assert.deepEqual([has(499), has(702)], [false, true]);
  verify(store);
  // Tool results hold no text and are not indexed; tool calls are found by their target.
  talk(store, 's', [{ role: 'tool_call', name: 'Read', target: 'src/quota.ts' }, { role: 'tool_result', bytes_dropped: 9 }]);
  assert.equal(turnCount(store), 1);
  assert.deepEqual(store.search('quota.ts')[0]!.snippets.map((s) => [s.role, s.text]), [['tool_call', 'Read src/quota.ts']]);
});

it('returns at most three short, distinct excerpts around the keyword', (t) => {
  const { store } = computer(t);
  const filler = '앞뒤로 긴 설명이 이어집니다. '.repeat(20);
  talk(store, 's', [
    filler + 'needle-word 첫째 ' + filler,
    'needle-word 같은 말', 'needle-word 같은 말', 'needle-word 다른 말', 'needle-word 또 다른 말',
    { role: 'tool_call', name: 'Bash', target: 'grep needle-word' },
  ]);
  const { snippets } = store.search('needle-word')[0]!;
  assert.equal(snippets.length, 3);
  assert.equal(new Set(snippets.map((s) => s.text)).size, 3);
  assert.ok(snippets.every((s) => s.role !== 'tool_call' && s.text.length <= 242 && s.text.includes('needle-word')));
  talk(store, 'long', [filler + 'other-word ' + filler]);
  const [long] = store.search('other-word')[0]!.snippets;
  assert.match(long!.text, /^….*other-word.*…$/);
  assert.equal(long!.context, undefined);
});

it('makes restored conversations searchable and forgets evicted ones', (t) => {
  const hub = github('demo/daytrace-store', { trees: true });
  const remote = () => new Remote(hub.gh, 'demo/daytrace-store');
  const connected = () => {
    const r = remote();
    r.connect();
    return r;
  };
  const a = computer(t);
  const now = Date.now();
  for (const [id, text, at] of [['one', 'alpha-only-word', now - DAY], ['two', 'beta-only-word', now - 2 * DAY], ['old', 'gamma-only-word', now - 100 * DAY]] as const) {
    const value = talk(a.store, id, ['시작', text], at);
    const { relRef, absPath } = writeDistilledTranscriptGz(a.cache, value);
    fs.utimesSync(absPath, new Date(at), new Date(at));
    a.store.upsertEvents([
      withEventId({
        machine_id: 'mac-a', env: 'local', repo_id, ts: value.updated_at, kind: 'agent_session', summary: 'session',
        refs: { provider: 'claude', session_id: id, transcript_ref: relRef, sync_policy: 'full' },
      }),
    ]);
  }
  sync(a.store, 'mac-a', a.cache, 'demo/daytrace-store', remote());

  const b = computer(t);
  sync(b.store, 'mac-b', b.cache, 'demo/daytrace-store', remote());
  assert.equal(b.store.listWorkstreams().length, 3);
  assert.deepEqual(ids(b.store, 'alpha-only-word'), [], 'cards alone do not hold the conversation');
  showTranscript(b.store, b.cache, 'one', connected);
  assert.deepEqual(ids(b.store, 'alpha-only-word'), ['ws-one']);
  assert.deepEqual(pullTranscripts(b.store, b.cache, connected(), 30), { days: 30, restored: 1, present: 1, missing: 0 });
  assert.deepEqual(ids(b.store, 'beta-only-word'), ['ws-two']);
  assert.deepEqual(ids(b.store, 'gamma-only-word'), []);

  // gc removes the cached copy and its index together; reading it again restores both.
  assert.deepEqual(ids(a.store, 'gamma-only-word'), ['ws-old']);
  assert.equal(retain(a.store, a.cache, remote(), 'demo/daytrace-store', 'gc', false).changed, 1);
  assert.deepEqual(ids(a.store, 'gamma-only-word'), []);
  assert.deepEqual(ids(a.store, 'alpha-only-word'), ['ws-one']);
  verify(a.store);
  showTranscript(a.store, a.cache, 'old', connected);
  assert.deepEqual(ids(a.store, 'gamma-only-word'), ['ws-old']);
});

it('rebuilds the index with compact', (t) => {
  const { store } = computer(t);
  talk(store, 's', ['시작', 'rebuild-this-word']);
  store.db.exec("INSERT INTO transcript_turns_fts(transcript_turns_fts) VALUES ('delete-all')");
  assert.deepEqual(ids(store, 'rebuild-this-word'), []);
  compact(store);
  assert.deepEqual(ids(store, 'rebuild-this-word'), ['ws-s']);
  verify(store);
});

it('indexes conversations cached by an older version on the next scan', async (t) => {
  const { dir, store, cache } = computer(t, 'old.db');
  writeDistilledTranscriptGz(cache, talk(store, 's', ['시작', 'cached-before-upgrade']));
  fs.writeFileSync(path.join(cache, 'claude-broken.json.gz'), 'not gzip');
  // What version 0.1.6 left behind: no conversation tables and FTS version 2.
  store.db.exec(`DROP TABLE transcript_terms; DROP TABLE transcript_turns_fts; DROP VIEW transcript_turns_text;
    DROP TABLE transcript_turns; DROP TABLE transcript_sessions;
    UPDATE meta SET value='2' WHERE key='fts_schema'`);
  const upgraded = new DaytraceStore(path.join(dir, 'old.db'));
  t.after(() => upgraded.close());
  assert.deepEqual(ids(upgraded, 'cached-before-upgrade'), []);
  const scan = () =>
    scanAgentLogs({
      store: upgraded, transcriptCacheDir: cache, machineId: 'mac', env: 'local',
      claudeRoot: dir, codexHome: dir, antigravityRoots: [], wmuxDbPath: path.join(dir, 'none'),
    });
  await scan();
  assert.deepEqual(ids(upgraded, 'cached-before-upgrade'), ['ws-s']);
  // Once only: a conversation evicted later must not come back from a stray file.
  upgraded.dropTranscript('claude', 's');
  await scan();
  assert.deepEqual(ids(upgraded, 'cached-before-upgrade'), []);
});

it('never sends conversation excerpts to the ranking model', (t) => {
  const { store } = computer(t);
  talk(store, 'a', ['시작', 'private-detail 결제 이야기'], Date.now(), { title: '결제 A' });
  talk(store, 'b', ['시작', 'private-detail 결제 다른 이야기'], Date.now(), { title: '결제 B' });
  let prompt = '';
  const ranked = recall(store, '결제', (input) => {
    prompt = input;
    return '{"index":1}';
  });
  assert.equal(ranked.mode, 'ai');
  assert.ok(prompt.includes('결제 A') && !prompt.includes('private-detail'));
  for (const w of ranked.matches) assert.match(ranked.snippets[w.workstream_id]![0]!.text, /private-detail/);
});

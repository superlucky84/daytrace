import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  DaytraceStore,
  inferAntigravityConversationId,
  loadWmuxEnrichmentMap,
  readDistilledTranscriptGz,
  scanAgentLogs,
  streamIncrementalJsonl,
} from '../src/index.js';

describe('collectors/agents/stream', () => {
  it('handles multi-byte UTF-8 offsets, incomplete trailing writes, truncation/inode rotation, and oversized line skips', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-stream-'));
    try {
      const file = path.join(tmp, 'session.jsonl');
      const line1 = JSON.stringify({ msg: '한글 멀티바이트 테스트 1' });
      const partialLine = '{"msg":"아직 쓰기 중인 라인';
      fs.writeFileSync(file, `${line1}\n${partialLine}`, 'utf8');

      const seen1: Array<Record<string, unknown>> = [];
      const res1 = await streamIncrementalJsonl(file, null, (rec) => seen1.push(rec));
      assert.equal(seen1.length, 1);
      assert.equal(seen1[0]?.msg, '한글 멀티바이트 테스트 1');
      assert.equal(res1.nextCursor.byte_offset, Buffer.byteLength(`${line1}\n`, 'utf8'));

      // Finish writing partial line + append an oversized line + another valid line
      const oversized = JSON.stringify({ huge: 'x'.repeat(2048) });
      const line3 = JSON.stringify({ msg: '한글 멀티바이트 테스트 3' });
      fs.appendFileSync(file, '"}\n' + oversized + '\n' + line3 + '\n', 'utf8');

      const seen2: Array<Record<string, unknown>> = [];
      const res2 = await streamIncrementalJsonl(
        file,
        res1.nextCursor,
        (rec) => seen2.push(rec),
        { maxLineBytes: 512 },
      );
      assert.equal(res2.wasReset, false);
      assert.equal(res2.skippedOversized, 1);
      assert.equal(seen2.length, 2);
      assert.equal(seen2[0]?.msg, '아직 쓰기 중인 라인');
      assert.equal(seen2[1]?.msg, '한글 멀티바이트 테스트 3');

      // Simulate file truncation -> cursor must reset cleanly to 0
      fs.writeFileSync(file, JSON.stringify({ msg: 'truncated-fresh' }) + '\n', 'utf8');
      const seen3: Array<Record<string, unknown>> = [];
      const res3 = await streamIncrementalJsonl(file, res2.nextCursor, (rec) => seen3.push(rec));
      assert.equal(res3.wasReset, true);
      assert.equal(seen3.length, 1);
      assert.equal(seen3[0]?.msg, 'truncated-fresh');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('collectors/agents (Claude, Codex, Antigravity) & optional wmux enricher', () => {
  it('collects all 3 native agent logs incrementally, distills Tier 2 .json.gz with redaction, and enriches optionally from wmux', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-agents-'));
    const store = new DaytraceStore(':memory:');
    try {
      const repoPath = path.join(tmp, 'work', 'order-api');
      fs.mkdirSync(repoPath, { recursive: true });
      store.setMachinePath({
        machine_id: 'mac-work',
        repo_id: 'github.com/acme/order-api',
        local_path: repoPath,
        updated_at: 1000,
      });
      store.setRepoPolicy({
        repo_id: 'github.com/acme/order-api',
        profile: 'work',
        policy: 'summary-only',
        updated_at: 1000,
      });

      const cacheDir = path.join(tmp, 'cache', 'transcripts');
      const claudeRoot = path.join(tmp, 'claude');
      const codexHome = path.join(tmp, 'codex');
      const agLocalRoot = path.join(tmp, 'antigravity-cli');
      const agRemoteRoot = path.join(tmp, 'jetski');

      const HUGE_DUMP = 'const line = 1234567890;\n'.repeat(15000); // ~375 KB
      const FAKE_PAT = 'github_pat_11ABCDEFG_0123456789abcdefghijklmnopqrstuvwxyz';

      // 1. Claude Code fixture (includes array + base64 image block + bare PASSWORD secret!)
      const claudeDir = path.join(claudeRoot, 'projects', '-tmp-work-order-api');
      fs.mkdirSync(claudeDir, { recursive: true });
      const claudeFile = path.join(claudeDir, 'cl-sess-001.jsonl');
      fs.writeFileSync(
        claudeFile,
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'cl-sess-001',
            cwd: repoPath,
            timestamp: '2026-12-19T01:00:00Z',
            message: { role: 'user', content: `결제 백오프 구현해줘 PASSWORD=super_secret_pw` },
          }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'cl-sess-001',
            cwd: repoPath,
            timestamp: '2026-12-19T01:00:05Z',
            message: {
              role: 'assistant',
              content: [
                {
                  type: 'tool_use',
                  name: 'Bash',
                  input: { file_path: path.join(repoPath, 'src/retry.ts'), command: `curl -H "Bearer ${FAKE_PAT}"` },
                },
              ],
            },
          }),
          JSON.stringify({
            type: 'user',
            sessionId: 'cl-sess-001',
            cwd: repoPath,
            timestamp: '2026-12-19T01:00:08Z',
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  is_error: false,
                  content: [
                    { type: 'text', text: HUGE_DUMP },
                    { type: 'image', source: { type: 'base64', data: 'A'.repeat(50000) } },
                  ],
                },
              ],
            },
          }),
          JSON.stringify({
            type: 'assistant',
            sessionId: 'cl-sess-001',
            cwd: repoPath,
            timestamp: '2026-12-19T01:00:15Z',
            message: { role: 'assistant', content: [{ type: 'text', text: '지수 백오프 구현을 완료했습니다.' }] },
          }),
        ].join('\n') + '\n',
      );

      // 2. Codex CLI fixture (rollout-*.jsonl with apply_patch & huge stdout)
      const codexDayDir = path.join(codexHome, 'sessions', '2026', '12', '19');
      fs.mkdirSync(codexDayDir, { recursive: true });
      const codexFile = path.join(
        codexDayDir,
        'rollout-2026-12-19T01-10-00-11111111-2222-3333-4444-555555555555.jsonl',
      );
      fs.writeFileSync(
        codexFile,
        [
          JSON.stringify({
            type: 'session_meta',
            timestamp: '2026-12-19T01:10:00Z',
            payload: { id: '11111111-2222-3333-4444-555555555555', cwd: repoPath },
          }),
          JSON.stringify({
            type: 'event_msg',
            timestamp: '2026-12-19T01:10:05Z',
            payload: { type: 'user_message', message: '단위 테스트 추가해줘' },
          }),
          JSON.stringify({
            type: 'response_item',
            timestamp: '2026-12-19T01:10:10Z',
            payload: {
              type: 'custom_tool_call',
              name: 'apply_patch',
              input: '*** Begin Patch\n*** Update File: src/retry.test.ts\n+test\n*** End Patch',
            },
          }),
          JSON.stringify({
            type: 'response_item',
            timestamp: '2026-12-19T01:10:15Z',
            payload: { type: 'function_call_output', output: HUGE_DUMP },
          }),
          JSON.stringify({
            type: 'event_msg',
            timestamp: '2026-12-19T01:10:20Z',
            payload: { type: 'task_complete', last_agent_message: '테스트 10개 모두 통과했습니다.' },
          }),
        ].join('\n') + '\n',
      );

      // 3. Antigravity fixtures (both local CLI + remote multi-segment jetski path, one without run_command!)
      const agLocalLogs = path.join(agLocalRoot, 'brain', 'conv-local-1', '.system_generated', 'logs');
      fs.mkdirSync(agLocalLogs, { recursive: true });
      const agLocalFile = path.join(agLocalLogs, 'transcript.jsonl');
      fs.writeFileSync(
        agLocalFile,
        [
          JSON.stringify({ step_index: 1, type: 'USER_INPUT', timestamp: '2026-12-19T02:00:00Z', content: 'DESIGN.md 업데이트해줘' }),
          JSON.stringify({
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            timestamp: '2026-12-19T02:00:05Z',
            content: '',
            tool_calls: [{ name: 'replace_file_content', args: { TargetFile: path.join(repoPath, 'docs/DESIGN.md') } }],
          }),
          JSON.stringify({ step_index: 3, type: 'TOOL_OUTPUT', timestamp: '2026-12-19T02:00:08Z', content: HUGE_DUMP }),
          JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', timestamp: '2026-12-19T02:00:12Z', content: 'docs/DESIGN.md 갱신 완료.', tool_calls: [] }),
        ].join('\n') + '\n',
      );

      const agRemoteLogs = path.join(
        agRemoteRoot,
        'brain',
        'v1',
        'default',
        'devbox',
        'conv-remote-99',
        '.system_generated',
        'logs',
      );
      fs.mkdirSync(agRemoteLogs, { recursive: true });
      const agRemoteFile = path.join(agRemoteLogs, 'transcript.jsonl');
      fs.writeFileSync(
        agRemoteFile,
        [
          JSON.stringify({ step_index: 1, type: 'USER_INPUT', timestamp: '2026-12-19T02:10:00Z', content: '클라우드 리뷰 반영' }),
          JSON.stringify({
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            timestamp: '2026-12-19T02:10:05Z',
            content: '',
            tool_calls: [{ name: 'run_command', args: { Cwd: repoPath, CommandLine: 'npm test' } }],
          }),
          JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', timestamp: '2026-12-19T02:10:10Z', content: '클라우드 검증 완료.', tool_calls: [] }),
        ].join('\n') + '\n',
      );

      assert.equal(inferAntigravityConversationId(agRemoteFile), 'v1/default/devbox/conv-remote-99');

      // Scan 1 WITHOUT wmux DB -> zero errors, all 4 sessions captured!
      const missingWmux = path.join(tmp, 'does-not-exist-wmux.db');
      assert.equal(loadWmuxEnrichmentMap(missingWmux).size, 0);

      const res1 = await scanAgentLogs({
        store,
        transcriptCacheDir: cacheDir,
        machineId: 'mac-work',
        env: 'local',
        claudeRoot,
        codexHome,
        antigravityRoots: [agLocalRoot, agRemoteRoot],
        wmuxDbPath: missingWmux,
      });

      assert.equal(res1.files_checked, 4);
      assert.equal(res1.sessions_updated, 4);
      assert.equal(res1.wmux_enriched, 0);
      assert.equal(res1.events_inserted, 4);
      for (const s of res1.sessions) {
        assert.equal(s.repo_id, 'github.com/acme/order-api');
        assert.ok(s.gz_bytes < 4096, `Expected compact .json.gz (<4KB), got ${s.gz_bytes}`);
      }

      // Inspect Claude Tier 2 .json.gz: huge dump dropped (>400KB), secrets scrubbed!
      const claudeSession = res1.sessions.find((s) => s.provider === 'claude');
      assert.ok(claudeSession);
      const claudeTx = readDistilledTranscriptGz(path.join(tmp, 'cache', claudeSession.transcript_ref));
      assert.ok(claudeTx);
      const claudeJson = JSON.stringify(claudeTx);
      assert.ok(!claudeJson.includes('super_secret_pw'), 'Bare PASSWORD leaked into Tier 2 transcript');
      assert.ok(!claudeJson.includes(FAKE_PAT), 'github_pat leaked into Tier 2 transcript');
      const toolResultTurn = claudeTx.turns.find((t) => t.role === 'tool_result');
      assert.ok((toolResultTurn?.bytes_dropped ?? 0) > 400_000, 'Expected accurate bytes_dropped for array+image block');

      // Scan 2 with NO new bytes -> 0 updates!
      const res2 = await scanAgentLogs({
        store,
        transcriptCacheDir: cacheDir,
        machineId: 'mac-work',
        env: 'local',
        claudeRoot,
        codexHome,
        antigravityRoots: [agLocalRoot, agRemoteRoot],
        wmuxDbPath: missingWmux,
      });
      assert.equal(res2.sessions_updated, 0);
      assert.equal(res2.events_inserted, 0);

      // Scan 3: append 1 turn to Codex log (NO session_meta repeated!) + provide optional wmux.db!
      const wmuxDbPath = path.join(tmp, 'wmux.db');
      const wmuxDb = new DatabaseSync(wmuxDbPath);
      wmuxDb.exec(`
        CREATE TABLE controllers (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE memberships (native_conversation_id TEXT, alias TEXT, controller_id TEXT);
        INSERT INTO controllers VALUES ('ctrl-1', '결제관제탑');
        INSERT INTO memberships VALUES ('11111111-2222-3333-4444-555555555555', 'codex-1', 'ctrl-1');
      `);
      wmuxDb.close();

      fs.appendFileSync(
        codexFile,
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-19T01:25:00Z',
          payload: { type: 'task_complete', last_agent_message: '리뷰 코멘트까지 반영했습니다.' },
        }) + '\n',
      );

      const res3 = await scanAgentLogs({
        store,
        transcriptCacheDir: cacheDir,
        machineId: 'mac-work',
        env: 'local',
        claudeRoot,
        codexHome,
        antigravityRoots: [agLocalRoot, agRemoteRoot],
        wmuxDbPath,
      });

      assert.equal(res3.sessions_updated, 1);
      assert.equal(res3.wmux_enriched, 1);
      assert.equal(res3.sessions[0]?.provider, 'codex');
      assert.equal(res3.sessions[0]?.repo_id, 'github.com/acme/order-api');
      assert.equal(res3.sessions[0]?.wmux_tower, '결제관제탑');
      assert.equal(res3.sessions[0]?.turns_added, 1);

      // Verify incremental turn was merged with previous turns in .json.gz!
      const codexTx = readDistilledTranscriptGz(path.join(tmp, 'cache', res3.sessions[0]!.transcript_ref));
      assert.ok(codexTx);
      assert.equal(codexTx.wmux_tower, '결제관제탑');
      assert.ok(codexTx.touched_files.includes('src/retry.test.ts'));
      assert.ok(codexTx.turns.some((t) => t.text?.includes('단위 테스트 추가해줘')));
      assert.ok(codexTx.turns.some((t) => t.text?.includes('리뷰 코멘트까지 반영했습니다')));
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

import { parseCodexLogFile } from '../src/collectors/agents/codex.js';
import { sanitizeTranscriptFilename } from '../src/collectors/agents/distiller.js';

it('resumes at EOF after skipping multiple chunks', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'large-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'log');
  fs.writeFileSync(file, 'x'.repeat(17 * 1024 ** 2) + '\n{}\n');
  const offsets: number[] = [];
  const result = await streamIncrementalJsonl(file, null, (_, pos) => offsets.push(pos));
  assert.deepEqual(offsets, [17 * 1024 ** 2 + 1]);
  assert.equal((await streamIncrementalJsonl(file, result.nextCursor, () => assert.fail())).bytesRead, 0);
});

it('isolates rotated sessions, deduplicates replies and retries failed writes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-'));
  const store = new DaytraceStore();
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true }); });
  const cache = path.join(dir, 'cache');
  const scan = () => scanAgentLogs({ store, machineId: 'm', env: 'local', transcriptCacheDir: cache,
    codexHome: dir, claudeRoot: dir + '/none', antigravityRoots: [], wmuxDbPath: dir + '/none' });
  fs.mkdirSync(path.join(dir, 'sessions'));
  const file = path.join(dir, 'sessions/rollout-x.jsonl');
  const add = (payload: object, type = 'event_msg') =>
    fs.appendFileSync(file, JSON.stringify({ type, payload }) + '\n');
  add({ id: 'old', cwd: '/old' }, 'session_meta');
  add({ type: 'user_message', message: 'old' });
  const old = await parseCodexLogFile(file, null);
  fs.renameSync(file, dir + '/old');
  add({ id: 'new' }, 'session_meta');
  add({ type: 'user_message', message: 'new' });
  const fresh = await parseCodexLogFile(file, old.nextCursor);
  assert.equal(fresh.delta?.cwd, undefined);
  assert.equal(fresh.delta?.first_user_prompt, 'new');
  fs.writeFileSync(cache, '');
  await assert.rejects(scan);
  assert.equal(store.getScanCursor(file), null);
  fs.unlinkSync(cache);
  await scan();
  const cursor = store.getScanCursor(file);
  add({ type: 'agent_message', message: 'done' });
  store.db.exec("CREATE TRIGGER fail BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'failed'); END");
  await assert.rejects(scan, /failed/);
  assert.deepEqual(store.getScanCursor(file), cursor);
  store.db.exec('DROP TRIGGER fail');
  await scan();
  add({ type: 'task_complete', last_agent_message: 'done' });
  await scan();
  const name = (s: string) => sanitizeTranscriptFilename('codex', s);
  assert.equal(readDistilledTranscriptGz(path.join(cache, name('new')))?.turns.length, 2);
  assert.notEqual(name('a/b'), name('a_b'));
  assert.notEqual(name('x'.repeat(130)), name('x'.repeat(131)));
  fs.appendFileSync(file, "invalid\n");
  assert.match((await scan()).failures[0]!.reason, /malformed/);
});

it('summarizes a session by its title or first request, not a mid-turn note', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-'));
  const store = new DaytraceStore();
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true });
  });
  const claudeRoot = path.join(dir, 'claude');
  const file = path.join(claudeRoot, 'projects', '-work', 's-1.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // An unmapped session, even when the temp directory itself lives under a checkout.
  const line = (rec: object) => fs.appendFileSync(file, JSON.stringify({ sessionId: 's-1', ...rec }) + '\n');
  const scan = () =>
    scanAgentLogs({ store, machineId: 'm', env: 'local', transcriptCacheDir: path.join(dir, 'cache'),
      codexHome: path.join(dir, 'none'), claudeRoot, antigravityRoots: [], wmuxDbPath: path.join(dir, 'none') });
  line({ type: 'user', timestamp: '2026-12-19T01:00:00Z', message: { role: 'user', content: '결제 재시도 백오프 고쳐줘' } });
  line({
    type: 'assistant',
    timestamp: '2026-12-19T01:00:05Z',
    message: { role: 'assistant', content: [{ type: 'text', text: '먼저 관련 코드를 확인해 보겠습니다.' }, { type: 'tool_use', name: 'Read', input: {} }] },
  });
  await scan();
  const ws = () => store.sessionWorkstream('claude', 's-1')!;
  assert.equal(ws().summary, '결제 재시도 백오프 고쳐줘');
  const events = () => store.getEvents({ repo_id: 'unmapped:local' }).filter((e) => e.kind === 'agent_session');
  assert.ok(events().every((e) => !e.summary.includes('확인해 보겠습니다')));

  line({ type: 'ai-title', aiTitle: 'Fix payment retry backoff' });
  line({ type: 'assistant', timestamp: '2026-12-19T01:10:00Z', message: { role: 'assistant', content: [{ type: 'text', text: '테스트를 돌려 보겠습니다.' }] } });
  await scan();
  assert.equal(ws().title, 'Fix payment retry backoff');
  assert.equal(ws().summary, '결제 재시도 백오프 고쳐줘', 'title is shown already, so the request stays');
  assert.equal(events()[0]?.summary, 'Fix payment retry backoff', 'newest event');
});

it('names a session by the task that follows a ctxbin context lookup', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-first-'));
  const store = new DaytraceStore();
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true });
  });
  const claudeRoot = path.join(dir, 'claude');
  const file = path.join(claudeRoot, 'projects', '-work', 's-2.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (rec: object) => fs.appendFileSync(file, JSON.stringify({ sessionId: 's-2', cwd: dir, ...rec }) + '\n');
  const user = (text: string, ts: string) => line({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });
  const scan = () =>
    scanAgentLogs({ store, machineId: 'm', env: 'local', transcriptCacheDir: path.join(dir, 'cache'),
      codexHome: path.join(dir, 'none'), claudeRoot, antigravityRoots: [], wmuxDbPath: path.join(dir, 'none') });
  const ws = () => store.sessionWorkstream('claude', 's-2')!;

  user('ctxbin으로 맥락 불러와줘', '2026-12-19T01:00:00Z');
  await scan();
  assert.equal(ws().summary, 'ctxbin으로 맥락 불러와줘', 'nothing better yet');

  // The next capture (a later hook run) sees the real request and replaces it.
  user('응', '2026-12-19T01:01:00Z');
  user('결제 재시도 백오프 고쳐줘', '2026-12-19T01:02:00Z');
  user('ctxbin 다시 불러와', '2026-12-19T01:03:00Z');
  line({ type: 'ai-title', aiTitle: 'Load project context with ctxbin' });
  await scan();
  assert.equal(ws().summary, '결제 재시도 백오프 고쳐줘');
  assert.ok(ws().prompts?.some((p) => p.text === '결제 재시도 백오프 고쳐줘'));
  assert.ok(!ws().prompts?.some((p) => p.text.startsWith('ctxbin으로')), 'lookup request is not kept as the first request');
});

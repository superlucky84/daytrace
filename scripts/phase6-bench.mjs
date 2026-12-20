// Synthetic only. Run after npm run build; writes about 1.1 GB to the OS temp directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DaytraceStore, scanAgentLogs, withEventId } from '../dist/index.js';
import { recall } from '../dist/ai/pipeline.js';
import { MAX_PROMPT, TOP_K } from '../dist/ai/provider.js';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-phase6-'));
const store = new DaytraceStore(path.join(dir, 'bench.sqlite'));
const stats = { node: process.version };
const now = Date.now(),
  ts = new Date(now).toISOString();
try {
  const machine = 'bench',
    repo = 'bench/payment';
  store.setRepoPolicy({ repo_id: repo, policy: 'full', profile: 'personal', updated_at: now });
  store.setMachinePath({ machine_id: machine, repo_id: repo, local_path: dir, updated_at: now });
  stats.events = store.upsertEvents(
    Array.from({ length: 10000 }, (_, i) =>
      withEventId({
        machine_id: machine,
        repo_id: repo,
        ts,
        kind: 'checkpoint',
        env: 'local',
        summary: '기록 ' + i,
      }),
    ),
  ).inserted;
  for (let i = 0; i < 400; i++)
    store.upsertWorkstream({
      workstream_id: 'w' + i,
      title: '결제실패 ' + i,
      summary: '재시도 정책 검토 ' + i,
      branches: [],
      docs: [],
      sessions: [],
      repos: [repo],
      tags: [],
      open_items: [],
      status: 'active',
      last_activity_at: now - i,
    });
  stats.workstreams = store.listWorkstreams(-1).length;
  assert.equal(stats.events, 10000);
  assert.equal(stats.workstreams, 400);
  const files = [
    'projects/한 글/claude.jsonl',
    'sessions/2026/12/20/rollout-test.jsonl',
    'brain/test/.system_generated/logs/transcript.jsonl',
  ].map((f) => path.join(dir, f));
  const header = [
    { type: 'user', cwd: dir, sessionId: 'c', message: { content: '안녕' } },
    { type: 'session_meta', payload: { id: 'x', cwd: dir } },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'read', args: { Cwd: dir, TargetFile: path.join(dir, 'demo.ts') } }],
    },
  ];
  const tail = [
    header[0],
    { type: 'event_msg', payload: { type: 'user_message', message: '테스트' } },
    { type: 'USER_INPUT', content: '테스트' },
  ];
  const line = (obj) => JSON.stringify({ ...obj, timestamp: ts }) + '\n';
  const raw = 'x'.repeat(1024 * 1024);
  const payloads = [
    { type: 'user', message: { content: [{ type: 'tool_result', content: raw }] } },
    { type: 'response_item', payload: { type: 'function_call_output', output: raw } },
    { type: 'TOOL_OUTPUT', content: raw },
  ];
  for (const [i, file] of files.entries()) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, line(header[i]));
    const block = Buffer.from(line(payloads[i]));
    for (let j = 0; j < 342; j++) fs.appendFileSync(file, block);
    fs.appendFileSync(file, line(tail[i]));
  }
  stats.bytes = files.reduce((n, f) => n + fs.statSync(f).size, 0);
  assert.ok(stats.bytes > 2 ** 30);
  const scan = () =>
    scanAgentLogs({
      store,
      machineId: machine,
      env: 'local',
      claudeRoot: dir,
      codexHome: dir,
      antigravityRoots: [dir],
      wmuxDbPath: dir + '/absent',
      transcriptCacheDir: dir + '/cache',
    });
  for (const stage of ['initial', 'unchanged', 'append']) {
    if (stage === 'append') files.forEach((f, i) => fs.appendFileSync(f, line(tail[i])));
    const start = performance.now();
    const result = await scan();
    stats[stage + 'Ms'] = +(performance.now() - start).toFixed(2);
    assert.deepEqual(result.failures, []);
    if (stage === 'initial') {
      stats.archiveBytes = result.sessions.reduce((sum, s) => sum + s.gz_bytes, 0);
      for (const s of result.sessions) assert.ok(s.turns_added >= 343 && s.gz_bytes < 16384);
    }
    assert.equal(result.sessions_updated, stage === 'unchanged' ? 0 : 3);
    for (const f of files) assert.equal(store.getScanCursor(f).byte_offset, fs.statSync(f).size);
  }
  stats.peakRssMiB = +(process.resourceUsage().maxRSS / 1024).toFixed(1);
  assert.ok(stats.unchangedMs < 1000 && stats.appendMs < 1000);
  const samples = [];
  for (let i = 0; i < 100; i++) {
    const start = performance.now();
    const matches = store.search('결제실패 재시도');
    samples.push(performance.now() - start);
    assert.ok(matches.length);
  }
  samples.sort((a, b) => a - b);
  stats.ftsP95Ms = +samples[94].toFixed(3);
  stats.ftsMaxMs = +samples[99].toFixed(3);
  const ranked = recall(store, '결제실패', (p) => {
    stats.promptLength = p.length;
    return '{"index":0}';
  });
  stats.cards = ranked.matches.length;
  assert.equal(ranked.mode, 'ai');
  assert.ok(stats.cards === TOP_K && stats.cards <= 20 && stats.promptLength <= MAX_PROMPT);
  console.log(JSON.stringify(stats, null, 2));
  assert.ok(stats.ftsP95Ms < 50);
} finally {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

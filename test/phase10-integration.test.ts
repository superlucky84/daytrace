import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import type { DistilledTurn } from '../src/index.js';
import type { BranchRow } from '../src/ai/branches.js';
import type { TraceEntry } from '../src/ai/trace.js';
import { world } from './support/machines.js';
import { codec, readTree } from './support/store.js';

const store = ['--store', 'personal/memory'];
type Machine = ReturnType<ReturnType<typeof world>['computer']>;

function activity(pc: Machine, name: string, host: string, keyword: string) {
  const cwd = path.join(pc.home, 'projects', name);
  fs.mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env: pc.env });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.org');
  git('remote', 'add', 'origin', 'https://' + host + '/team/' + name + '.git');
  git('commit', '--allow-empty', '-qm', 'base');
  const branch = 'feature/' + name;
  const file = 'src/' + name + '.ts';
  const subject = 'adjust interval for ' + name;
  git('switch', '-qc', branch);
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, file), 'export const interval = 3;\n');
  git('add', file);
  git('commit', '-qm', subject);
  const sessionId = 'session-' + name;
  const request = keyword + ' 때문에 간격을 바꿔줘';
  const rows = [
    { type: 'user', message: { role: 'user', content: 'check the interval' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }] } },
    { type: 'user', message: { role: 'user', content: request } },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Edit', input: { file_path: path.join(cwd, file) } },
    ] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Updated.' }] } },
  ];
  const logs = path.join(pc.home, '.claude/projects', name);
  fs.mkdirSync(logs, { recursive: true });
  const lines = rows.map((row, i) => JSON.stringify({
    ...row, sessionId, cwd, gitBranch: branch, timestamp: new Date(Date.now() - 10000 + i * 1000).toISOString(),
  }));
  fs.writeFileSync(path.join(logs, sessionId + '.jsonl'), lines.join('\n') + '\n');
  return { cwd, branch, file, subject, sessionId, keyword, request };
}

it('restores encrypted conversations and file history on a fresh computer and after VM deletion', (t) => {
  const w = world(t);
  const a = w.computer('local-a');
  const key = a.run(['key', 'init', ...store]).out.trim();
  const personal = activity(a, 'ledger', 'github.com', 'guardLedgerRetry');
  const work = activity(a, 'payroll', 'git.corp.example', 'internalOnlyTerm');
  a.json(['init', ...store, '--root', personal.cwd, '--profile', 'personal']);
  a.json(['init', ...store, '--root', work.cwd, '--profile', 'work']);
  const captured = a.json(['capture']);
  assert.equal(captured.repos_scanned, 2);
  assert.equal(captured.sync.outbox, 0);

  const checkRemote = (items: (typeof personal)[]) => {
    const files = readTree(w.store);
    const opened = codec(key).all(files);
    assert.ok(opened.includes(work.subject));
    assert.ok(!opened.includes(work.keyword), 'summary-only conversation stayed local');
    const puts = w.calls().filter((call) => call.put);
    assert.ok(puts.length && puts.every((call) => call.message === 'Sync' && !call.key));
    const secrets = [key, 'git.corp.example', ...items.flatMap((item) =>
      [item.branch, item.file, item.subject, item.sessionId, item.keyword, item.request])];
    for (const [file, data] of files) {
      assert.ok(file === 'store.json' || file.endsWith('.enc'));
      for (const secret of secrets) assert.ok(!file.includes(secret) && !data.includes(secret), file);
    }
  };
  checkRemote([personal, work]);

  const b = w.computer('local-b');
  assert.equal(b.json(['key', 'unlock', ...store], { input: key + '\n' }).verified, true);
  b.json(['init', ...store]);
  assert.equal(b.json(['sync', '--with-transcripts']).transcripts.restored, 1);
  const offline = { env: { FAIL_GH: '1' } };
  const hit = b.json(['recall', personal.keyword, '--fast'], offline).results[0];
  assert.ok(hit.snippets[0].text.includes(personal.request));
  const branches: BranchRow[] = b.json(['branches'], offline).results;
  for (const item of [personal, work])
    assert.ok(branches.some((row) => row.branch === item.branch && row.state === 'active'));
  const history: TraceEntry[] = b.json(['trace', personal.file], offline).results;
  const edit = history.find((row) => row.kind === 'session' && row.session_id === personal.sessionId);
  assert.ok(edit?.kind === 'session' && edit.changed);
  assert.equal(edit.branch, personal.branch);
  assert.equal(edit.notes[0]?.request, personal.request);

  const vm = w.computer('cloud-c', key);
  const root = path.join(vm.home, 'projects');
  fs.mkdirSync(root);
  const ready = vm.json(['cloud-init', ...store, '--root', root, '--no-hooks']);
  assert.deepEqual([ready.env, ready.key_source, ready.warnings], ['cloud', 'env', []]);
  assert.ok(vm.json(['branches']).results.some((row: BranchRow) => row.branch === personal.branch));
  const cloud = activity(vm, 'exporter', 'github.com', 'cloudBatchLimit');
  assert.equal(vm.json(['capture']).sync.outbox, 0);
  assert.equal(vm.storedKey(), undefined);
  assert.deepEqual(vm.leaks(key), []);
  checkRemote([personal, work, cloud]);
  fs.rmSync(vm.home, { recursive: true });

  assert.equal(b.json(['sync']).transcripts, undefined);
  const cache = path.join(b.home, 'data/cache/transcripts/claude-' + cloud.sessionId + '.json.gz');
  assert.ok(!fs.existsSync(cache));
  const show = ['show', cloud.sessionId, '--transcript'];
  const turns: DistilledTurn[] = b.json(show).transcript.turns;
  assert.ok(turns.some((turn) => turn.role === 'user' && turn.text === cloud.request));
  assert.ok(fs.existsSync(cache));
  assert.deepEqual(b.json(show, offline).transcript.turns, turns);
});

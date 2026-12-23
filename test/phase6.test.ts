import { it, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import {
  DaytraceStore,
  Remote,
  GhError,
  discoverAntigravityLogFiles,
  discoverClaudeLogFiles,
  discoverCodexLogFiles,
  streamIncrementalJsonl,
  scanAgentLogs,
  sync,
  withEventId,
  parseEventsJsonl,
  type Workstream,
} from '../src/index.js';
import { codec } from './support/store.js';

const { at, sealAt, text, all } = codec();

function temp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '한글 공백-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function remoteStore() {
  const files = new Map<string, Buffer>();
  const races = new Map<string, [number, Buffer]>();
  const requests: string[] = [];
  const remote = new Remote((args, input) => {
    const route = args[1]!;
    requests.push(route);
    if (route === 'user') return 'test';
    if (route === 'repos/test/daytrace-store') return '{"private":true}';
    const file = route.split('/contents/')[1]!;
    if (file === 'events') return JSON.stringify([{ type: 'dir', name: month.split('/')[1] }]);
    const current = files.get(file);
    const sha = current ? String(current.length) : undefined;
    if (input) {
      const body = JSON.parse(input);
      assert.equal(body.sha, sha);
      const race = races.get(file);
      if (race) {
        races.delete(file);
        files.set(file, race[1]);
        throw new GhError(race[0], 'concurrent write');
      }
      files.set(file, Buffer.from(body.content, 'base64'));
      return '{}';
    }
    if (!current) throw new GhError(404, 'missing');
    return JSON.stringify({ sha, content: current.toString('base64') });
  });
  return { remote, files, races, requests };
}
const ts = '2026-01-15T00:00:00Z',
  month = at('events/vm/2026-01.jsonl'),
  catalog = at('workstreams.json');
const event = (summary: string) =>
  withEventId({ kind: 'checkpoint', env: 'cloud', machine_id: 'vm', ts, summary, repo_id: 'repo' });
const ws = (tag: string): Workstream => ({
  workstream_id: 'ws',
  title: 'payment',
  summary: 'payment',
  status: 'active',
  open_items: [],
  tags: [tag],
  repos: ['repo'],
  sessions: [],
  branches: [],
  docs: [],
  last_activity_at: 1,
});

for (const status of [409, 422])
  it('re-reads competing event and catalog revisions after HTTP ' + status, (t) => {
    const store = new DaytraceStore();
    t.after(() => store.close());
    const { remote, files, races } = remoteStore();
    const run = () => sync(store, 'vm', tempDir, undefined, remote, new Date(ts));
    const tempDir = temp(t);
    store.upsertEvents([event('local')]);
    store.upsertWorkstream(ws('local'));
    const pack = (tags: string[]) =>
      sealAt(
        catalog,
        JSON.stringify({ schema_version: 1, updated_at: 1, workstreams: [{ ...ws('peer'), tags }] }),
      );
    const base = status === 409 ? [event('base')] : [];
    if (status === 409) {
      files.set(month, sealAt(month, JSON.stringify(base[0]) + '\n'));
      files.set(catalog, pack(['base']));
    }
    races.set(month, [
      status,
      sealAt(month, [...base, event('peer')].map((e) => JSON.stringify(e)).join('\n') + '\n'),
    ]);
    races.set(catalog, [status, pack(status === 409 ? ['peer', 'base'] : ['peer'])]);
    assert.equal(run().outbox, 0);
    assert.equal(races.size, 0);
    const expected = status === 409 ? ['base', 'local', 'peer'] : ['local', 'peer'];
    assert.deepEqual(
      parseEventsJsonl(text(files, 'events/vm/2026-01.jsonl'))
        .events.map((e) => e.summary)
        .sort(),
      expected,
    );
    assert.deepEqual(JSON.parse(text(files, 'workstreams.json')).workstreams[0].tags, expected);
    assert.equal(run().writes, 0);
  });

it('recovers an interrupted outbox in a new process without duplicate events', (t) => {
  const dir = temp(t),
    db = path.join(dir, 'db');
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
   import {DaytraceStore,Remote,sync} from './dist/index.js';
   const store=new DaytraceStore(process.argv[1]);
   store.upsertEvents(${JSON.stringify([event('queued')])});
   store.upsertWorkstream(${JSON.stringify(ws('queued'))});
   sync(store,'vm',process.argv[2],undefined,new Remote(()=>{process.kill(process.pid,'SIGKILL');}));
 `,
      db,
      dir,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const store = new DaytraceStore(db);
  t.after(() => store.close());
  assert.equal(store.listOutbox().length, 2);
  const { remote, files } = remoteStore();
  const retry = () => sync(store, 'vm', dir, undefined, remote, new Date(ts));
  assert.equal(retry().outbox, 0);
  assert.equal(retry().writes, 0);
  assert.equal(parseEventsJsonl(text(files, 'events/vm/2026-01.jsonl')).events.length, 1);
});

it('resumes a split UTF-8 record, ignores malformed lines, resets on rename and skips symlink loops', async (t) => {
  const dir = temp(t);
  const project = path.join(dir, 'projects', '프로젝트 A');
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, '대화.jsonl');
  const bytes = Buffer.from('{"text":"한글"}\n');
  fs.writeFileSync(file, Buffer.concat([Buffer.from('bad\n'), bytes.subarray(0, 10)]));
  const seen: unknown[] = [];
  const first = await streamIncrementalJsonl(file, null, (r) => seen.push(r));
  assert.equal(first.skippedMalformed, 1);
  assert.equal(first.nextCursor.byte_offset, 4);
  fs.appendFileSync(file, bytes.subarray(10));
  const second = await streamIncrementalJsonl(file, first.nextCursor, (r) => seen.push(r));
  assert.deepEqual([...seen], [{ text: '한글' }]);
  fs.renameSync(file, file + '.old');
  fs.writeFileSync(file, Buffer.concat([bytes, bytes]));
  const rotated = await streamIncrementalJsonl(file, second.nextCursor, (r) => seen.push(r));
  assert.ok(rotated.wasReset);
  assert.equal(seen.length, 3);
  fs.symlinkSync(project, path.join(project, 'loop'));
  fs.symlinkSync(file, path.join(project, 'alias.jsonl'));
  assert.deepEqual(discoverClaudeLogFiles(dir), [file]);
  const ag = path.join(dir, 'brain/id/.system_generated');
  fs.mkdirSync(ag, { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), '{}\n');
  fs.symlinkSync(dir, path.join(ag, 'logs'));
  assert.deepEqual(discoverAntigravityLogFiles([dir]), []);
  fs.symlinkSync(project, path.join(dir, 'sessions'));
  assert.deepEqual(discoverCodexLogFiles(dir), []);
});

it('keeps raw payloads and secrets out of retries and downloads no transcripts on cold start', async (t) => {
  const dir = temp(t);
  const { remote, files, requests } = remoteStore();
  const store = new DaytraceStore(path.join(dir, 'state.sqlite'));
  t.after(() => store.close());
  const logs = path.join(dir, 'projects');
  fs.mkdirSync(logs);
  for (const policy of ['local-only', 'summary-only', 'full'] as const) {
    const root = path.join(dir, policy);
    store.setMachinePath({ machine_id: 'vm', repo_id: policy, local_path: root, updated_at: 1 });
    store.setRepoPolicy({ repo_id: policy, profile: 'personal', policy, updated_at: 1 });
    const records = [
      { type: 'user', message: { content: policy + ' ghp_' + 'X'.repeat(36) } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'RAW_PRIVATE_DUMP' }] } },
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'PASSWORD=super_secret_value' },
            { type: 'tool_use', input: { command: 'TOKEN=another_secret_value' } },
          ],
        },
      },
    ];
    fs.writeFileSync(
      path.join(logs, policy + '.jsonl'),
      records.map((r) => JSON.stringify({ ...r, cwd: root, sessionId: policy, timestamp: ts })).join('\n') +
        '\n',
    );
  }
  const options = {
    store,
    machineId: 'vm',
    env: 'cloud' as const,
    transcriptCacheDir: path.join(dir, 'cache'),
    claudeRoot: dir,
    codexHome: dir,
    antigravityRoots: [],
    wmuxDbPath: path.join(dir, 'none'),
  };
  assert.equal((await scanAgentLogs(options)).sessions_updated, 3);
  assert.throws(
    () =>
      sync(
        store,
        'vm',
        options.transcriptCacheDir,
        undefined,
        new Remote(() => {
          throw Error('offline');
        }),
      ),
    /outbox=/,
  );
  fs.rmSync(options.transcriptCacheDir, { recursive: true });
  sync(store, 'vm', options.transcriptCacheDir, undefined, remote, new Date(ts));
  assert.deepEqual(
    [...files.keys()].filter((k) => k.startsWith('blobs/')),
    [at('transcripts/claude-full.json.gz')],
  );
  assert.match(text(files, 'events/vm/2026-01.jsonl'), /summary-only/);
  assert.doesNotMatch(
    all(files),
    /local-only|RAW_PRIVATE_DUMP|ghp_X|super_secret_value|another_secret_value|claude-summary-only/,
  );
  requests.length = 0;
  const cold = new DaytraceStore();
  t.after(() => cold.close());
  assert.equal(sync(cold, 'second', path.join(dir, 'new'), undefined, remote, new Date(ts)).pulled, 2);
  assert.ok(!requests.some((r) => r.includes('contents/blobs/')));
});

it('does not export Codex or Antigravity sessions that access another root through tools', async (t) => {
  const dir = temp(t),
    store = new DaytraceStore();
  t.after(() => store.close());
  const { files, remote } = remoteStore();
  const cwd = path.join(dir, 'selected'),
    workdir = path.join(dir, 'elsewhere');
  for (const root of [cwd, workdir]) {
    const repo_id = path.basename(root);
    store.setMachinePath({ machine_id: 'vm', repo_id, local_path: root, updated_at: 1 });
    store.setRepoPolicy({ repo_id, profile: 'personal', policy: 'full', updated_at: 1 });
  }
  const write = (file: string, rows: object[]) => {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, rows.map((row) => JSON.stringify({ ...row, timestamp: ts })).join('\n') + '\n');
  };
  write('sessions/rollout-mixed.jsonl', [
    { type: 'session_meta', payload: { id: 's', cwd } },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        arguments: JSON.stringify({ workdir, cmd: 'echo test' }),
      },
    },
  ]);
  write('brain/mixed/.system_generated/logs/transcript.jsonl', [
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'read', args: { Cwd: workdir } },
        { name: 'read', args: { Cwd: cwd } },
      ],
    },
  ]);
  const result = await scanAgentLogs({
    store,
    machineId: 'vm',
    env: 'local',
    transcriptCacheDir: dir,
    claudeRoot: dir,
    codexHome: dir,
    antigravityRoots: [dir],
    wmuxDbPath: dir + '/none',
  });
  assert.equal(result.sessions_updated, 2);
  sync(store, 'vm', dir, undefined, remote, new Date(ts));
  assert.equal(files.size, 0);
});

import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  DaytraceStore,
  Remote,
  GhError,
  withEventId,
  sync,
  showTranscript,
  writeDistilledTranscriptGz,
  type Transport,
  type SyncPolicy,
} from '../src/index.js';

const now = new Date('2026-01-04T00:00:00Z');
const repo = 'demo/daytrace-store';

function fake() {
  const files = new Map<string, Buffer>();
  const calls: string[] = [];
  const state = { status: -1, private: true, conflicts: [] as number[], created: false };
  const gh: Transport = (args, input) => {
    const endpoint = args[1]!;
    calls.push(args.join(' '));
    if (endpoint === 'user') return 'demo';
    if (endpoint === 'create') {
      assert.deepEqual(args, ['repo', 'create', repo, '--private']);
      state.created = true;
      state.status = -1;
      return '';
    }
    if (state.status >= 0) throw new GhError(state.status, 'blocked');
    if (endpoint === 'repos/' + repo) return JSON.stringify({ private: state.private });
    if (endpoint.includes('/git/blobs/'))
      return JSON.stringify({ content: files.get('big')!.toString('base64') });
    const file = endpoint.split('/contents/')[1]!;
    if (file === 'events') return JSON.stringify([{ name: 'cloud', type: 'dir' }]);
    const data = files.get(file);
    const sha = data ? String(data.length) : undefined;
    if (input) {
      assert.deepEqual(args.slice(-4), ['-X', 'PUT', '--input', '-']);
      const body = JSON.parse(input);
      assert.equal(body.sha, sha);
      const code = state.conflicts.shift();
      if (code) {
        files.set(file, Buffer.from((data?.toString() ?? '') + 'race'));
        throw new GhError(code, 'conflict');
      }
      files.set(file, Buffer.from(body.content, 'base64'));
      return '{}';
    }
    if (!data) throw new GhError(404, 'missing');
    return JSON.stringify({ sha, content: data.length > 1e6 ? '' : data.toString('base64') });
  };
  return { remote: new Remote(gh), files, calls, state };
}

function fixture(t: TestContext) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-'));
  const store = new DaytraceStore();
  t.after(() => {
    store.close();
    fs.rmSync(cache, { recursive: true });
  });
  const add = (id: string, policy: SyncPolicy) => {
    const session = { provider: 'codex' as const, session_id: id };
    const { relRef } = writeDistilledTranscriptGz(cache, {
      ...session,
      schema_version: 1,
      touched_files: [],
      updated_at: now.toISOString(),
      turns: [{ role: 'user', text: 'private discussion' }],
    });
    const refs = {
      ...session,
      transcript_ref: relRef,
      touched_files: ['sensitive-' + id],
      sync_policy: policy,
    };
    store.setRepoPolicy({ repo_id: id, profile: 'personal', policy, updated_at: 1 });
    store.upsertEvents([
      withEventId({
        machine_id: 'cloud',
        env: 'cloud',
        repo_id: id,
        ts: now.toISOString(),
        kind: 'agent_session',
        summary: 'ghp_' + 'X'.repeat(30),
        refs,
      }),
    ]);
    store.upsertWorkstream({
      workstream_id: id,
      title: id,
      summary: id,
      status: 'active',
      repos: [id],
      sessions: [{ ...session, transcript_ref: relRef }],
      tags: [],
      branches: [],
      docs: [],
      open_items: [],
      last_activity_at: 10,
    });
    return relRef;
  };
  return { cache, store, add };
}

it('requires creation consent, private visibility and matching account', () => {
  const { remote, state } = fake();
  state.status = 404;
  assert.throws(() => remote.connect(), /create-private/);
  assert.equal(state.created, false);
  assert.equal(remote.connect(undefined, true).repo, repo);
  assert.throws(() => remote.connect('other/daytrace-store'), /mismatch/);
  state.private = false;
  assert.throws(() => remote.connect(), /non-private/);
});

it('uses blobs for large files and remerges after 422 and 409', () => {
  const { remote, state, files } = fake();
  remote.connect();
  files.set('big', Buffer.alloc(1048577));
  assert.equal(remote.read('big')?.data.length, 1048577);
  state.conflicts = [422, 409];
  remote.update('x', (old) => Buffer.from((old?.toString() ?? '') + 'local'));
  assert.equal(files.get('x')?.toString(), 'raceracelocal');
});

it('filters policies, syncs both tiers, pulls three months and lazy fetches one archive once', (t) => {
  const { remote, files, calls } = fake();
  const a = fixture(t),
    b = fixture(t);
  const ref = a.add('personal', 'full');
  a.add('work', 'summary-only');
  a.add('hidden', 'local-only');
  const push = () => sync(a.store, 'cloud', a.cache, repo, remote, now);
  assert.equal(push().writes, 4);
  assert.equal(push().writes, 0);
  const json = [...files]
    .filter(([k]) => !k.endsWith('.gz'))
    .map(([, v]) => v.toString())
    .join('');
  assert.doesNotMatch(json, /ghp_|hidden|sensitive-work|codex-work/);
  assert.match(json, /work/);
  assert.deepEqual(
    [...files.keys()].filter((k) => k.endsWith('.gz')),
    [ref],
  );
  calls.length = 0;
  assert.equal(sync(b.store, 'local', b.cache, repo, remote, now).pulled, 2);
  assert.equal(calls.filter((c) => c.includes('transcripts/')).length, 0);
  assert.ok(calls.some((c) => c.includes('2025-11')));
  assert.ok(!calls.some((c) => c.includes('2025-10')));
  assert.equal(showTranscript(b.store, b.cache, 'personal', () => remote).turns.length, 1);
  showTranscript(b.store, b.cache, 'personal', () => assert.fail('cache missed'));
  assert.equal(calls.filter((c) => c.includes('transcripts/')).length, 1);
});

for (const status of [401, 403, 404, 0]) {
  it('retries outbox after failure ' + status + ' and reapplies policy', (t) => {
    const { remote, state, files } = fake();
    const { store, cache, add } = fixture(t);
    const keep = add('keep', 'full');
    add('restricted', 'full');
    const run = () => sync(store, 'cloud', cache, repo, remote, now);
    state.status = status;
    assert.throws(run, /outbox=4/);
    assert.equal(files.size, 0);
    fs.unlinkSync(path.join(cache, path.basename(keep)));
    assert.equal(store.listOutbox().length, 4);
    store.setRepoPolicy({ repo_id: 'restricted', profile: 'work', policy: 'local-only', updated_at: 2 });
    state.status = -1;
    assert.equal(run().outbox, 0);
    assert.ok(files.has(keep));
    assert.deepEqual(fs.readdirSync(path.join(cache, 'outbox')), []);
    assert.equal(run().writes, 0);
    assert.doesNotMatch([...files].join(''), /restricted/);
  });
}

it('honors a newly restricted parent workspace before rescanning', (t) => {
  const { remote, files } = fake();
  const { store, cache, add } = fixture(t);
  add('private', 'full');
  store.setMachinePath({
    machine_id: 'cloud',
    repo_id: 'private',
    local_path: '/work/private',
    updated_at: 1,
  });
  sync(store, 'cloud', cache, repo, remote, now, [{ path: '/work', profile: 'work', policy: 'local-only' }]);
  assert.equal(files.size, 0);
});

it('scoped capture excludes unrelated events, catalogs and archives', (t) => {
  const { remote, files } = fake();
  const { store, cache, add } = fixture(t);
  add('selected', 'full');
  add('outside', 'full');
  sync(store, 'cloud', cache, repo, remote, now, [], new Set(['selected']));
  assert.ok(files.has('transcripts/codex-selected.json.gz'));
  assert.doesNotMatch([...files].join(''), /outside/);
});

it('capture --no-agents does not upload existing session records', (t) => {
  const { remote, files } = fake();
  const { store, cache, add } = fixture(t);
  add('selected', 'full');
  sync(store, 'cloud', cache, repo, remote, now, [], new Set(['selected']), true);
  assert.equal(files.size, 0);
});

import { scanAgentLogs } from '../src/index.js';
for (const incremental of [true, false])
  it('blocks a mixed Claude conversation, incremental=' + incremental, async (t) => {
    const { store, cache } = fixture(t);
    const { files, remote } = fake();
    for (const repo_id of ['A', 'B']) {
      store.setMachinePath({
        repo_id,
        machine_id: 'cloud',
        local_path: cache + '/' + repo_id,
        updated_at: 1,
      });
      store.setRepoPolicy({
        repo_id,
        profile: 'personal',
        policy: repo_id === 'A' ? 'local-only' : 'full',
        updated_at: 1,
      });
    }
    fs.mkdirSync(cache + '/projects');
    const log = cache + '/projects/log.jsonl';
    const append = (id: string) =>
      fs.appendFileSync(
        log,
        JSON.stringify({
          sessionId: 's',
          cwd: cache + '/' + id,
          type: 'user',
          timestamp: now.toISOString(),
          message: { content: 'private-' + id },
        }) + '\n',
      );
    const scan = () =>
      scanAgentLogs({
        store,
        transcriptCacheDir: cache,
        machineId: 'cloud',
        env: 'local',
        claudeRoot: cache,
        codexHome: cache,
        antigravityRoots: [],
        wmuxDbPath: cache + '/none',
      });
    append('A');
    if (incremental) await scan();
    append('B');
    await scan();
    sync(store, 'cloud', cache, repo, remote, now, [], new Set(['B']));
    assert.equal(files.size, 0);
  });
it('keeps outstanding events and catalog when only another repo succeeds', (t) => {
  const { store, cache, add } = fixture(t);
  const { remote, state, files } = fake();
  add('A', 'full');
  add('B', 'full');
  const run = (id: string) => sync(store, 'cloud', cache, repo, remote, now, [], new Set([id]));
  state.status = 403;
  assert.throws(() => run('A'));
  state.status = -1;
  assert.equal(run('B').outbox, 3);
  assert.doesNotMatch(files.get('workstreams.json')!.toString(), /codex-A/);
  assert.equal(run('A').outbox, 0);
});
it('keeps independent checkpoints when skipping agent-derived fields', (t) => {
  const { store, cache, add } = fixture(t);
  const { remote, files } = fake();
  add('r', 'full');
  store.upsertEvents([
    withEventId({
      machine_id: 'cloud',
      repo_id: 'r',
      kind: 'checkpoint',
      env: 'cloud',
      ts: now.toISOString(),
      summary: 'approved note',
      refs: { workstream_id: 'r' },
    }),
  ]);
  sync(store, 'cloud', cache, repo, remote, now, [], new Set(['r']), true);
  assert.match(files.get('workstreams.json')!.toString(), /approved note/);
  assert.doesNotMatch(files.get('workstreams.json')!.toString(), /codex/);
});

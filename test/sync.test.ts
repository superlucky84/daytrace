import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { gunzipSync, gzipSync } from 'node:zlib';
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
import { Vault } from '../src/sync/vault.js';
import { parseRecoveryKey } from '../src/core/crypto.js';
import { TEST_KEY } from './support/env.js';
import { codec } from './support/store.js';

const { at, sealAt, openAt, text, all } = codec();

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
    if (file === 'events') return JSON.stringify([{ name: at('events/cloud/2026-01.jsonl').split('/')[1], type: 'dir' }]);
    const data = files.get(file);
    const sha = data ? String(data.length) : undefined;
    if (input) {
      assert.deepEqual(args.slice(-4), ['-X', 'PUT', '--input', '-']);
      const body = JSON.parse(input);
      assert.equal(body.sha, sha);
      const code = state.conflicts.shift();
      if (code) {
        files.set(file, sealAt(file, (data ? openAt(file, data) : '') + 'race'));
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

it('uses blobs for large files and remerges decrypted content after 422 and 409', () => {
  const { remote, state, files } = fake();
  remote.connect();
  files.set('big', Buffer.alloc(1048577));
  assert.equal(remote.read('big')?.data.length, 1048577);
  files.delete('big');
  const vault = new Vault(remote, parseRecoveryKey(TEST_KEY));
  vault.update('first.enc', () => Buffer.from('creates the header'));
  state.conflicts = [422, 409];
  vault.update('x.enc', (old) => Buffer.from((old?.toString() ?? '') + 'local'));
  assert.equal(openAt('x.enc', files.get('x.enc')!), 'raceracelocal');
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
  assert.doesNotMatch(all(files), /ghp_|hidden|sensitive-work|codex-work/);
  assert.match(all(files), /work/);
  assert.deepEqual(
    [...files.keys()].filter((k) => k.startsWith('blobs/')),
    [at(ref)],
  );
  calls.length = 0;
  assert.equal(sync(b.store, 'local', b.cache, repo, remote, now).pulled, 2);
  assert.equal(calls.filter((c) => c.includes('blobs/')).length, 0);
  assert.ok(calls.some((c) => c.includes('2025-11')));
  assert.ok(!calls.some((c) => c.includes('2025-10')));
  assert.equal(showTranscript(b.store, b.cache, 'personal', () => remote).turns.length, 1);
  showTranscript(b.store, b.cache, 'personal', () => assert.fail('cache missed'));
  assert.equal(calls.filter((c) => c.includes('contents/blobs/')).length, 1);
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
    assert.ok(files.has(at(keep)));
    assert.deepEqual(fs.readdirSync(path.join(cache, 'outbox')), []);
    assert.equal(run().writes, 0);
    assert.doesNotMatch(all(files), /restricted/);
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
  assert.ok(files.has(at('transcripts/codex-selected.json.gz')));
  assert.doesNotMatch(all(files), /outside/);
});

it('capture --no-agents does not upload existing session records', (t) => {
  const { remote, files } = fake();
  const { store, cache, add } = fixture(t);
  add('selected', 'full');
  sync(store, 'cloud', cache, repo, remote, now, [], new Set(['selected']), true);
  assert.equal(files.size, 0);
});

import { scanAgentLogs } from '../src/index.js';
import { neutralPath } from '../src/collectors/agents/index.js';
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
  assert.doesNotMatch(text(files, 'workstreams.json'), /codex-A/);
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
  assert.match(text(files, 'workstreams.json'), /approved note/);
  assert.doesNotMatch(text(files, 'workstreams.json'), /codex/);
});

import { pageBytes, MiB } from '../src/storage.js';
import { retain, compact, stats, dailyMaintenance } from '../src/retention.js';
import { resolveDaytracePaths } from '../src/core/paths.js';
import { plist } from '../src/skills/schedule.js';
const future = Date.parse('2029-01-01Z');
it('previews, archives, evicts, syncs and restores the same session across machines', (t) => {
  const { store, cache, add } = fixture(t),
    { remote, files } = fake();
  const ref = add('history', 'full'),
    file = path.join(cache, path.basename(ref));
  const push = () => sync(store, 'cloud', cache, repo, remote, now);
  push();
  const original = files.get(at(ref))!;
  fs.utimesSync(file, now, now);
  const run = (action: 'archive' | 'gc', dry = false) =>
    retain(store, cache, remote, repo, action, dry, future);
  assert.equal(run('archive', true).eligible, 1);
  assert.deepEqual(files.get(at(ref)), original);
  assert.equal(run('archive').changed, 1);
  const dest = [...files.keys()].find((k) => k.startsWith('archives/2026/'))!;
  const archived = files.get(dest)!;
  assert.equal(openAt(dest, archived), openAt(at(ref), original));
  assert.equal(run('archive').changed, 0);
  assert.equal(run('gc', true).eligible, 1);
  assert.ok(fs.existsSync(file));
  files.set(dest, Buffer.from('broken'));
  assert.throws(() => run('gc'), /decrypt_failed/);
  files.set(dest, sealAt(dest, '{}'));
  assert.throws(() => run('gc'), /corrupt/);
  assert.ok(fs.existsSync(file));
  files.set(dest, archived);
  assert.equal(run('gc').changed, 1);
  assert.ok(!fs.existsSync(file));
  assert.equal(push().writes, 0);
  const b = fixture(t);
  sync(b.store, 'local', b.cache, repo, remote, now);
  assert.equal(
    showTranscript(b.store, b.cache, 'history', () => remote).turns[0]?.text,
    'private discussion',
  );
  assert.equal(showTranscript(store, cache, 'history', () => remote).turns.length, 1);
});
it('protects restricted, recent, missing, different and pending copies', (t) => {
  const { store, cache, add } = fixture(t),
    { remote, files } = fake();
  const refs = ['pending', 'summary', 'missing', 'changed', 'fresh', 'viewed', 'restricted', 'batch'].map(
    (id) => add(id, 'full'),
  );
  sync(store, 'cloud', cache, repo, remote, now);
  const file = (i: number) => path.join(cache, path.basename(refs[i]!));
  refs.forEach((_, i) => fs.utimesSync(file(i), now, now));
  store.enqueueOutbox({
    id: 'sync:cloud:' + refs[0],
    kind: 'transcript',
    payload_json: '{}',
    created_at: 1,
    retry_count: 1,
  });
  store.db.prepare('INSERT INTO meta VALUES (?,?)').run('summary:' + refs[1], '{}');
  files.delete(at(refs[2]!));
  const edited = gunzipSync(fs.readFileSync(file(3))).toString().replace('private discussion', 'edited here');
  fs.writeFileSync(file(3), gzipSync(edited));
  fs.utimesSync(file(3), now, now);
  fs.utimesSync(file(4), new Date(future), new Date(future));
  store.db.prepare('INSERT INTO meta VALUES (?,?)').run('viewed:' + refs[5], String(future));
  store.setRepoPolicy({ repo_id: 'restricted', profile: 'personal', policy: 'local-only', updated_at: 2 });
  store.db.prepare("INSERT INTO summary_batches(ref,turns) VALUES (?,'[]')").run(refs[7]!);
  assert.equal(retain(store, cache, remote, repo, 'gc', false, future).changed, 0);
  assert.ok(refs.every((_, i) => fs.existsSync(file(i))));
  const paths = { ...resolveDaytracePaths(cache), transcriptCacheDir: cache };
  const before = stats(store, paths, now.getTime());
  assert.equal(before.pending, 1);
  assert.equal(before.cache.files, 8);
  store.db.exec('DELETE FROM workstreams_fts');
  compact(store);
  assert.ok(store.search('restricted').length);
  assert.deepEqual(stats(store, paths, now.getTime()), before);
});
it('bounds scheduled work, rotates candidates and requires opt-in', (t) => {
  const { store, cache, add } = fixture(t),
    { remote } = fake();
  for (let i = 0; i < 26; i++) add('item' + i, 'full');
  sync(store, 'cloud', cache, repo, remote, now);
  assert.doesNotMatch(plist('n', 'c', 'h', 'p'), /--maintenance/);
  assert.match(plist('n', 'c', 'h', 'p', 600, true), /--maintenance/);
  assert.equal(dailyMaintenance(store, cache, remote, repo, future)?.[0]?.changed, 25);
  assert.equal(dailyMaintenance(store, cache, remote, repo, future + 1), undefined);
  assert.equal(dailyMaintenance(store, cache, remote, repo, future + 86400000)?.[0]?.changed, 1);
});

it('preserves concurrent remote edits and rejects an unexpected store', (t) => {
  const { store, cache, add } = fixture(t),
    { remote, files, state } = fake();
  const ref = add('race', 'full');
  sync(store, 'cloud', cache, repo, remote, now);
  const run = () => retain(store, cache, remote, repo, 'archive', false, future);
  assert.throws(() => retain(store, cache, remote, 'other/store', 'archive', false, future), /bound/);
  const original = files.get(at(ref))!;
  state.conflicts = [0, 409];
  assert.equal(run().skipped.conflict, 1);
  assert.ok(text(files, ref).endsWith('race'));
  files.set(at(ref), original);
  assert.equal(run().changed, 1);
});

it('retries failed maintenance independently and compacts once per UTC month', (t) => {
  const { store, cache, add } = fixture(t),
    { remote, state } = fake();
  const ref = add('monthly', 'full');
  sync(store, 'cloud', cache, repo, remote, now);
  fs.utimesSync(path.join(cache, path.basename(ref)), now, now);
  const end = Date.parse('2029-01-31T23:59:59Z');
  const run = (at: number) => dailyMaintenance(store, cache, remote, repo, at);
  store.db.prepare("INSERT INTO meta VALUES ('maintenance:lease',?)").run(String(end + 1));
  assert.equal(run(end), undefined);
  state.status = 403;
  const failed = run(end + 1)!;
  assert.ok(failed[0] && 'error' in failed[0] && failed[0].error);
  assert.ok(failed[1] && 'error' in failed[1] && failed[1].error);
  assert.equal(failed[2]?.action, 'compact');
  state.status = -1;
  assert.deepEqual(
    run(end + 2)?.map((r) => [r.action, r.changed]),
    [
      ['archive', 1],
      ['gc', 1],
    ],
  );
  assert.equal(run(end + 3), undefined);
  assert.deepEqual(
    run(end + 1000)?.map((r) => r.action),
    ['compact'],
  );
  assert.equal(run(end + 1001), undefined);
});

import { execFileSync } from 'node:child_process';
import { scanWorkspaces } from '../src/collectors/git.js';
import { relatedCapture } from '../src/collectors/related.js';

function linkedFixture(t: TestContext) {
  const fixtureData = fixture(t);
  const { cache, store } = fixtureData;
  const roots = ['lithent', 'state-ref', 'other'].map((name) => {
    const cwd = path.join(cache, name);
    fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'docs/DESIGN.md'), 'design');
    const git = (...args: string[]) => execFileSync('git', args, { cwd });
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', 'https://github.com/demo/' + name + '.git');
    git('add', 'docs');
    git('-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '-qm', 'update ' + name);
    return { path: cwd, profile: 'personal' as const };
  });
  const base = { store, machineId: 'cloud', env: 'cloud' as const };
  const selected = scanWorkspaces({ ...base, workspaces: roots.slice(0, 1) });
  const allowedRepos = new Set(selected.map((r) => r.repo_id));
  const related = relatedCapture(store, 'cloud', 'cloud', selected, roots);
  const scan = (extra: Partial<Parameters<typeof scanAgentLogs>[0]> = {}) =>
    scanAgentLogs({
      ...base,
      allowedRepos,
      roots,
      linkRepositories: related.link,
      transcriptCacheDir: cache,
      claudeRoot: cache,
      codexHome: cache,
      antigravityRoots: [cache],
      wmuxDbPath: cache + '/none',
      ...extra,
    });
  return { ...fixtureData, roots, selected, allowedRepos, related, scan };
}

it('links Git evidence for three providers and uploads sessions across approved repositories only', async (t) => {
  const { cache, store, add, roots, selected, allowedRepos, related, scan } = linkedFixture(t);
  const a = roots[0]!.path,
    b = roots[1]!.path,
    c = roots[2]!.path;
  const append = (file: string, ...rows: object[]) => {
    const dest = path.join(cache, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    for (const row of rows)
      fs.appendFileSync(dest, JSON.stringify({ timestamp: now.toISOString(), ...row }) + '\n');
  };
  const claude = (cwd: string) => ({
    sessionId: 'mixed',
    cwd,
    type: 'user',
    message: { content: 'secret-text' },
  });
  append('projects/x.jsonl', claude(a));
  await scan();
  assert.equal(related.scope.links.size, 0);
  append('projects/x.jsonl', claude(b));
  append(
    'sessions/rollout-cross.jsonl',
    { type: 'session_meta', payload: { id: 'cross', cwd: a } },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        arguments: JSON.stringify({ workdir: b, cmd: 'secret-text' }),
      },
    },
  );
  append('brain/peer/.system_generated/logs/transcript.jsonl', {
    type: 'PLANNER_RESPONSE',
    tool_calls: [{ args: { Cwd: a } }, { args: { AbsolutePath: b + '/docs/DESIGN.md' } }],
  });
  append('projects/unrelated.jsonl', ...[b, c].map((cwd) => ({ ...claude(cwd), sessionId: 'elsewhere' })));
  await scan();
  assert.equal(selected.length, 2);
  assert.equal(related.scope.links.size, 3);
  // Phase 9: a session across registered personal/full repositories uploads under its start.
  for (const [provider, session] of [
    ['claude', 'mixed'],
    ['codex', 'cross'],
    ['antigravity', 'peer'],
  ] as const)
    assert.equal(store.blockedSession(provider, session), false, session);
  assert.ok(store.blockedSession('claude', 'elsewhere'));
  const id = selected[1]!.repo_id;
  add(id, 'full');
  store.upsertEvents([
    withEventId({
      machine_id: 'cloud',
      env: 'cloud',
      repo_id: id,
      kind: 'checkpoint',
      summary: 'private-note',
      ts: now.toISOString(),
      refs: {},
    }),
  ]);
  const { remote, files } = fake();
  sync(store, 'cloud', cache, repo, remote, now, roots, allowedRepos, false, related.scope);
  const exported = all(files);
  // Checkpoints and sessions of the peer repository itself still stay out of the start's capture.
  assert.doesNotMatch(exported, /private-note|demo\/other|sensitive-|elsewhere/);
  assert.ok([...files.keys()].some((name) => name.startsWith('blobs/')));
  assert.match(exported, /agent_session/);
  const catalog = text(files, 'workstreams.json');
  for (const key of related.scope.links) {
    assert.ok(catalog.includes(key));
    const card = store.getWorkstream(key)!;
    assert.equal(card.docs.length, 2);
    assert.equal(card.branches.length, 2);
    assert.deepEqual(card.sessions, []);
    assert.match(card.summary, /update state-ref/);
    assert.ok(JSON.stringify(store.search('lithent')).includes(key));
  }
  assert.match(all(new Map([...files].filter(([name]) => name.startsWith('events/')))), /state-ref/);
});

it('limits explicit and automatic links to registered personal repositories', (t) => {
  const { store, roots, selected, related, cache, allowedRepos } = linkedFixture(t);
  const a = roots[0]!,
    b = roots[1]!;
  const sources = new Set([a.path, b.path]);
  for (const restrictions of [
    [a],
    [a, { ...b, profile: 'work' as const, policy: 'full' as const }],
    [a, { ...b, policy: 'summary-only' as const }],
    [a, { ...b, policy: 'local-only' as const }],
  ]) {
    const denied = relatedCapture(store, 'cloud', 'cloud', selected, restrictions);
    assert.equal(denied.link(sources, 's', 1), undefined);
    assert.throws(() => denied.explicit([b.path]), /registered/);
  }
  fs.symlinkSync(roots[2]!.path, b.path + '/alias');
  assert.equal(related.link(new Set([a.path, b.path + '/alias/file']), 's', 1), undefined);
  assert.equal(related.link(new Set([...sources, cache + '/unknown']), 's', 1), undefined);
  assert.equal(selected.length, 1);
  related.explicit([b.path]);
  related.explicit([b.path]);
  assert.equal(related.scope.links.size, 1);
  const { remote, files } = fake();
  sync(store, 'cloud', cache, repo, remote, now, roots, allowedRepos, true, related.scope);
  assert.match(text(files, 'workstreams.json'), /ws-related-/);
});

it('ignores scratch, config and temp-clone paths but still blocks unregistered project checkouts', async (t) => {
  const { cache, store, roots, selected, scan } = linkedFixture(t);
  const a = roots[0]!.path;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-scratch-'));
  const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-foreign-'));
  execFileSync('git', ['init', '-q'], { cwd: foreign });
  t.after(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(foreign, { recursive: true, force: true });
  });
  const session = (id: string, files: string[], cwd = a) => {
    const dest = path.join(cache, 'projects', id + '.jsonl');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    for (const row of [
      { sessionId: id, cwd, type: 'user', message: { content: 'plan' } },
      ...files.map((file) => ({
        sessionId: id,
        cwd,
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: file } }] },
      })),
    ])
      fs.appendFileSync(dest, JSON.stringify({ timestamp: now.toISOString(), ...row }) + '\n');
  };
  const home = os.homedir();
  session('scratch', [path.join(scratch, 'notes.md')]);
  // tmux and vim settings, system files and a reference clone in the temp folder.
  session('config', [
    path.join(home, '.tmux.conf'),
    path.join(home, '.config', 'nvim', 'init.lua'),
    '/etc/hosts',
    path.join(foreign, 'src', 'index.ts'),
  ]);
  // Started in the home folder, then moved into the registered repository.
  session('wander', [], home);
  await scan();
  for (const id of ['scratch', 'config', 'wander']) assert.equal(store.blockedSession('claude', id), false, id);
  session('wander', [path.join(a, 'docs', 'DESIGN.md')], a);
  // The same checkout outside any temp folder is an unregistered project.
  session('foreign', [path.join(foreign, 'deleted', 'file.ts')]);
  await scan({ tempRoots: [] });
  assert.equal(store.blockedSession('claude', 'wander'), false);
  assert.equal(store.blockedSession('claude', 'foreign'), true);
  const uploaded = store.getEvents({ machine_id: 'cloud' }).filter((e) => e.kind === 'agent_session');
  for (const id of ['config', 'wander'])
    assert.ok(
      uploaded.some((e) => e.refs.session_id === id && e.repo_id === selected[0]!.repo_id),
      id + ' belongs to the starting repository',
    );
});

it('treats only project checkouts as repositories when judging a session', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dt-neutral-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const git = (cwd: string) => {
    fs.mkdirSync(cwd, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd });
    return cwd;
  };
  const nvim = git(path.join(home, '.config', 'nvim'));
  const other = git(path.join(home, 'src', 'other'));
  const work = path.join(home, 'company');
  fs.mkdirSync(work);
  const roots = [{ path: work, profile: 'work' as const }];
  const judge = (file: string, temps: string[] = []) => neutralPath(file, [], roots, new Map(), home, temps);
  assert.equal(judge(path.join(home, '.tmux.conf')), true);
  assert.equal(judge(path.join(nvim, 'lua', 'plugins.lua')), true);
  assert.equal(judge('/etc/hosts'), true);
  assert.equal(judge(path.join(other, 'main.ts')), false, 'an unregistered project checkout');
  assert.equal(judge(path.join(other, 'main.ts'), [home]), true, 'a clone inside the temp folder');
  assert.equal(judge(path.join(work, 'notes.md')), false, 'inside a restricted root');
  assert.equal(judge('relative/path.ts'), false);
  // A home folder kept in Git (dotfiles) is not a project either.
  git(home);
  assert.equal(judge(path.join(home, '.vimrc')), true);
  assert.equal(judge(path.join(other, 'main.ts')), false);
});

it('evicts older verified cache entries first under pressure and stops at the target', (t) => {
  const { store, cache, add } = fixture(t);
  const { remote, files } = fake();
  const ids = ['newer', 'older', 'restricted', 'pending', 'missing', 'fresh', 'different'];
  const paths = new Map(ids.map((id) => [id, add(id, 'full')]));
  const file = (id: string) => path.join(cache, path.basename(paths.get(id)!));
  const day = 86400000;
  const when = now.getTime() + 10 * day;
  sync(store, 'cloud', cache, repo, remote, now);
  for (const id of ids) {
    const stamp = new Date(when - (id === 'fresh' ? 0 : id === 'newer' ? 3 : id === 'older' ? 6 : 8) * day);
    if (id === 'different') fs.writeFileSync(file(id), gzipSync('not the same'));
    fs.utimesSync(file(id), stamp, stamp);
  }
  store.setRepoPolicy({ repo_id: 'restricted', profile: 'personal', policy: 'local-only', updated_at: 2 });
  store.enqueueOutbox({ id: 'sync:cloud:' + paths.get('pending'), kind: 'transcript', payload_json: '{}', created_at: 1, retry_count: 0 });
  files.delete(at(paths.get('missing')!));
  // A synthetic cache file fills the budget except for one excess byte.
  const bytes = ids.reduce((n, id) => n + fs.statSync(file(id)).size, 0);
  fs.writeFileSync(path.join(cache, 'other.json.gz'), Buffer.alloc(MiB - pageBytes(store, true) - bytes + 1));
  const budget = { max_local_size_mb: 1 };
  assert.equal(retain(store, cache, remote, repo, 'gc', false, when).changed, 0);
  const preview = retain(store, cache, remote, repo, 'gc', true, when, false, budget);
  assert.equal(preview.eligible, 1);
  assert.ok(ids.every((id) => fs.existsSync(file(id))));
  const result = dailyMaintenance(store, cache, remote, repo, when, budget, true);
  assert.equal(result?.[0]?.changed, 1);
  for (const id of ids) assert.equal(fs.existsSync(file(id)), id !== 'older', id);
  assert.ok(files.has(at(paths.get('older')!)));
  assert.equal(retain(store, cache, remote, repo, 'gc', true, when, false, { transcript_cache_days: 2 }).eligible, 1);
});

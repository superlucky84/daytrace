import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { DaytraceStore, scanWorkspaces, withEventId, type WorkspaceRootConfig } from '../src/index.js';
import { sync } from '../src/sync/engine.js';
import { GhError, gitBlobSha, Remote, type Transport } from '../src/sync/gh-api.js';

import { codec } from './support/store.js';

const { at } = codec();
const repo = 'demo/daytrace-store';

/** File-backed GitHub fake with Contents, Trees and Blobs endpoints. */
function store(options: { trees?: boolean } = {}) {
  const files = new Map<string, Buffer>();
  const counts = { get: 0, put: 0 };
  const treeSha = (dir: string) =>
    createHash('sha1')
      .update(
        [...files.entries()]
          .filter(([f]) => f.startsWith(dir + '/'))
          .map(([f, d]) => f + gitBlobSha(d))
          .sort()
          .join('\n'),
      )
      .digest('hex');
  const entries = (dir: string, recursive: boolean) => {
    const out = new Map<string, { path: string; type: string; sha: string }>();
    for (const [file, data] of files) {
      if (dir && !file.startsWith(dir + '/')) continue;
      const rel = dir ? file.slice(dir.length + 1) : file;
      const [head, ...rest] = rel.split('/');
      if (recursive || !rest.length) out.set(rel, { path: rel, type: 'blob', sha: gitBlobSha(data) });
      else out.set(head!, { path: head!, type: 'tree', sha: treeSha((dir ? dir + '/' : '') + head) });
    }
    return [...out.values()];
  };
  const gh: Transport = (args, input) => {
    const endpoint = args[1]!;
    if (endpoint === 'user') return 'demo';
    if (endpoint === 'repos/' + repo) return JSON.stringify({ private: true, default_branch: 'main' });
    const route = endpoint.slice(('repos/' + repo + '/').length);
    if (route.startsWith('git/trees/')) {
      if (!options.trees) throw new GhError(404, 'Not Found');
      counts.get++;
      const ref = route.slice('git/trees/'.length).split('?')[0]!;
      if (ref === 'main') return JSON.stringify({ tree: entries('', false), truncated: false });
      const dir = [...new Set([...files.keys()].map((f) => f.split('/')[0]!))].find((d) => treeSha(d) === ref);
      if (!dir) throw new GhError(404, 'Not Found');
      return JSON.stringify({ tree: entries(dir, true), truncated: false });
    }
    if (route.startsWith('git/blobs/')) {
      counts.get++;
      const sha = route.slice('git/blobs/'.length);
      const data = [...files.values()].find((d) => gitBlobSha(d) === sha);
      if (!data) throw new GhError(404, 'Not Found');
      return JSON.stringify({ content: data.toString('base64') });
    }
    const file = route.slice('contents/'.length);
    if (input) {
      counts.put++;
      files.set(file, Buffer.from(JSON.parse(input).content, 'base64'));
      return '{}';
    }
    counts.get++;
    if (file === 'events')
      return JSON.stringify(
        [...new Set([...files.keys()].filter((f) => f.startsWith('events/')).map((f) => f.split('/')[1]))].map(
          (name) => ({ name, type: 'dir' }),
        ),
      );
    const data = files.get(file);
    if (!data) throw new GhError(404, 'Not Found');
    return JSON.stringify({ sha: gitBlobSha(data), content: data.toString('base64') });
  };
  return { files, counts, gh };
}

function machine(t: TestContext, id: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-cost-'));
  const db = new DaytraceStore();
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const app = path.join(dir, 'ws', 'app');
  fs.mkdirSync(app, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', ...args], {
      cwd: app,
      stdio: 'ignore',
    });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(app, 'a'), 'a');
  git('add', '.');
  git('commit', '-qm', 'init');
  git('checkout', '-qb', 'feature/long');
  fs.writeFileSync(path.join(app, 'b'), 'b');
  git('add', '.');
  git('commit', '-qm', 'wip');
  const roots: WorkspaceRootConfig[] = [{ path: path.join(dir, 'ws'), profile: 'personal' }];
  // Two years of history for this machine.
  db.upsertEvents(
    Array.from({ length: 24 }, (_, m) =>
      withEventId({
        machine_id: id,
        env: 'local',
        ts: new Date(Date.UTC(2025, m, 15)).toISOString(),
        kind: 'checkpoint',
        repo_id: 'local:x:app',
        summary: 'note ' + m,
        refs: { sync_policy: 'full' },
      }),
    ),
  );
  return { db, dir, roots, app };
}

it('keeps idle syncs constant after two years of history', (t) => {
  const remote = store({ trees: true });
  const a = machine(t, 'mac-a');
  let now = Date.parse('2026-12-20T00:00:00Z');
  const run = () => {
    scanWorkspaces({ store: a.db, workspaces: a.roots, machineId: 'mac-a', env: 'local', nowMs: now });
    a.db.applyPolicies('mac-a', a.roots);
    remote.counts.get = remote.counts.put = 0;
    sync(a.db, 'mac-a', path.join(a.dir, 'cache'), repo, new Remote(remote.gh, repo), new Date(now), a.roots);
    now += 10 * 60_000;
    return { ...remote.counts };
  };
  const first = run();
  assert.ok(first.put >= 25, JSON.stringify(first));
  const second = run();
  const third = run();
  assert.deepEqual(second, { get: 2, put: 0 });
  assert.deepEqual(third, { get: 1, put: 0 });

  // A month file that disappeared remotely is sent again despite the receipt.
  remote.files.delete(at('events/mac-a/2025-03.jsonl'));
  const repaired = run();
  assert.equal(repaired.put, 1);
  assert.ok(remote.files.has(at('events/mac-a/2025-03.jsonl')));
});

it('pulls only the files another machine changed', (t) => {
  const remote = store({ trees: true });
  const a = machine(t, 'mac-a');
  const b = machine(t, 'mac-b');
  const now = new Date('2026-12-20T00:00:00Z');
  const push = (m: ReturnType<typeof machine>, id: string) =>
    sync(m.db, id, path.join(m.dir, 'cache'), repo, new Remote(remote.gh, repo), now, m.roots);
  push(a, 'mac-a');
  push(b, 'mac-b');
  push(a, 'mac-a');
  push(a, 'mac-a');
  b.db.upsertEvents([
    withEventId({
      machine_id: 'mac-b',
      env: 'local',
      ts: '2026-12-19T10:00:00.000Z',
      kind: 'checkpoint',
      repo_id: 'local:x:app',
      summary: '정산 재시도 결정',
      refs: { sync_policy: 'full' },
    }),
  ]);
  push(b, 'mac-b');
  remote.counts.get = 0;
  const result = push(a, 'mac-a');
  assert.equal(result.pulled, 1);
  // root tree, events tree, one changed month blob
  assert.equal(remote.counts.get, 3);
  assert.ok(a.db.getEvents({ machine_id: 'mac-b' }).some((e) => e.summary === '정산 재시도 결정'));
});

it('falls back to per-file reads when the tree API is unavailable', (t) => {
  const remote = store({ trees: false });
  const a = machine(t, 'mac-a');
  const now = new Date('2026-12-20T00:00:00Z');
  const result = sync(a.db, 'mac-a', path.join(a.dir, 'cache'), repo, new Remote(remote.gh, repo), now, a.roots);
  assert.equal(result.outbox, 0);
  assert.equal(remote.files.has(at('events/mac-a/2025-01.jsonl')), true);
});

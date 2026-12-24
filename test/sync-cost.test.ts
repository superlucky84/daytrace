import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { DaytraceStore, scanWorkspaces, withEventId, type WorkspaceRootConfig } from '../src/index.js';
import { sync } from '../src/sync/engine.js';
import { Remote } from '../src/sync/gh-api.js';
import { github } from './support/github.js';
import { codec } from './support/store.js';

const { at } = codec();
const repo = 'demo/daytrace-store';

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
  const remote = github(repo, { trees: true });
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
  const remote = github(repo, { trees: true });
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
  const remote = github(repo, { trees: false });
  const a = machine(t, 'mac-a');
  const now = new Date('2026-12-20T00:00:00Z');
  const result = sync(a.db, 'mac-a', path.join(a.dir, 'cache'), repo, new Remote(remote.gh, repo), now, a.roots);
  assert.equal(result.outbox, 0);
  assert.equal(remote.files.has(at('events/mac-a/2025-01.jsonl')), true);
});

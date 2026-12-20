import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { DaytraceStore, scanGitRepo } from '../src/index.js';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function temp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-branch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function commit(dir: string, file: string, message: string) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.appendFileSync(path.join(dir, file), message + '\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', message);
}

const scan = (store: DaytraceStore, dir: string, nowMs = Date.now()) =>
  scanGitRepo({ store, repoPath: dir, machineId: 'mac-1', env: 'local', policy: 'full', nowMs });

it('detects a squash merge on origin while the local default branch is stale', (t) => {
  const root = temp(t);
  const origin = path.join(root, 'origin.git');
  git(root, 'init', '--bare', '-b', 'main', origin);
  const local = path.join(root, 'local');
  git(root, 'clone', origin, local);
  commit(local, 'README.md', 'init');
  git(local, 'push', 'origin', 'main');
  git(local, 'remote', 'set-head', 'origin', 'main');
  git(local, 'checkout', '-b', 'feature/retry');
  commit(local, 'src/pay.ts', 'feat: retry payments');
  commit(local, 'src/pay.ts', 'fix: retry backoff');
  git(local, 'push', 'origin', 'feature/retry');
  const store = new DaytraceStore();
  t.after(() => store.close());
  scan(store, local);

  // Someone squash-merges the pull request on the server.
  const other = path.join(root, 'other');
  git(root, 'clone', origin, other);
  git(other, 'merge', '--squash', 'origin/feature/retry');
  git(other, 'commit', '-m', 'Retry payments (#42)');
  git(other, 'push', 'origin', 'main');

  git(local, 'checkout', 'main');
  git(local, 'fetch', 'origin');
  git(local, 'branch', '-D', 'feature/retry');
  const result = scan(store, local, Date.now() + 60_000);
  const deleted = result.deleted_branches.find((d) => d.branch === 'feature/retry');
  assert.equal(deleted?.classification.state, 'merged_deleted');
  assert.equal(deleted?.classification.merged_pr, 42);
});

it('does not record deletions when the branch listing fails', (t) => {
  const root = temp(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  commit(repo, 'README.md', 'init');
  for (const name of ['feature/a', 'feature/b']) {
    git(repo, 'checkout', '-b', name, 'main');
    commit(repo, name + '.txt', name);
  }
  const store = new DaytraceStore();
  t.after(() => store.close());
  scan(store, repo);

  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\nfor a in "$@"; do [ "$a" = for-each-ref ] && exit 128; done\nexec "${real}" "$@"\n`,
    { mode: 0o755 },
  );
  const savedPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + savedPath;
  let failed;
  try {
    failed = scan(store, repo, Date.now() + 60_000);
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(failed.branch_scan_failed, true);
  assert.deepEqual(failed.deleted_branches, []);

  const after = scan(store, repo, Date.now() + 120_000);
  assert.deepEqual(after.deleted_branches, []);
  assert.equal(store.getEvents({ kind: 'branch_deleted' }).length, 0);
  for (const ws of store.listWorkstreams(-1).filter((w) => w.title.includes('feature/')))
    assert.equal(ws.status, 'active', ws.title);
});

it('leaves the catalog unchanged when nothing happened between scans', (t) => {
  const root = temp(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  commit(repo, 'docs/DESIGN.md', 'init');
  git(repo, 'checkout', '-b', 'feature/idle');
  commit(repo, 'src/a.ts', 'feat: a');
  const store = new DaytraceStore();
  t.after(() => store.close());
  scan(store, repo);
  scan(store, repo, Date.now() + 1000);
  const before = JSON.stringify(store.listWorkstreams(-1));
  scan(store, repo, Date.now() + 3_600_000);
  scan(store, repo, Date.now() + 7_200_000);
  assert.equal(JSON.stringify(store.listWorkstreams(-1)), before);
});

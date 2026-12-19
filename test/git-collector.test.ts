import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DaytraceStore,
  discoverGitRepos,
  normalizeGitRemoteUrl,
  resolveEffectivePolicy,
  scanDocatlasDocs,
  scanGitRepo,
} from '../src/index.js';

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function initTempGitRepo(
  baseDir: string,
  name: string,
  defaultBranch: string = 'main',
  remoteUrl?: string,
): string {
  const repoDir = path.join(baseDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', defaultBranch]);
  git(repoDir, ['config', 'user.name', 'Test Dev']);
  git(repoDir, ['config', 'user.email', 'dev@example.com']);
  if (remoteUrl) {
    git(repoDir, ['remote', 'add', 'origin', remoteUrl]);
  }
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.docatlas/private/\n');
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`);
  fs.writeFileSync(path.join(repoDir, 'src/index.ts'), 'export {};\n');
  fs.writeFileSync(path.join(repoDir, 'docs/DESIGN.md'), '# Design\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: initial commit']);
  return repoDir;
}

describe('collectors/workspace & remote normalization', () => {
  it('normalizes SSH/HTTPS remote URLs and strips embedded credentials', () => {
    assert.equal(
      normalizeGitRemoteUrl('git@github.com:superlucky84/daytrace.git'),
      'github.com/superlucky84/daytrace',
    );
    assert.equal(
      normalizeGitRemoteUrl('https://github.com/superlucky84/daytrace.git'),
      'github.com/superlucky84/daytrace',
    );
    assert.equal(
      normalizeGitRemoteUrl('https://user:ghp_secret123456@github.com/acme/order-api.git'),
      'github.com/acme/order-api',
    );
    assert.equal(
      normalizeGitRemoteUrl('ssh://git@github.com:22/acme/order-api.git'),
      'github.com/acme/order-api',
    );
  });

  it('discovers nested repos safely (ignoring symlink cycles) and applies DC-10 profile defaults', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-ws-'));
    try {
      const workDir = path.join(tmp, 'work');
      const personalDir = path.join(tmp, 'personal');
      const localOnlyDir = path.join(tmp, 'secret-work');
      initTempGitRepo(workDir, 'order-api');
      initTempGitRepo(personalDir, 'daytrace');
      initTempGitRepo(localOnlyDir, 'internal-ops');

      // Create a symlink loop inside workDir to verify cycle-safe traversal
      fs.symlinkSync(workDir, path.join(workDir, 'loop-link'));

      assert.equal(resolveEffectivePolicy({ path: workDir, profile: 'work' }), 'summary-only');
      assert.equal(resolveEffectivePolicy({ path: personalDir, profile: 'personal' }), 'full');
      assert.equal(
        resolveEffectivePolicy({ path: localOnlyDir, profile: 'work', policy: 'local-only' }),
        'local-only',
      );

      const discovered = discoverGitRepos([
        { path: workDir, profile: 'work' },
        { path: personalDir, profile: 'personal' },
        { path: localOnlyDir, profile: 'work', policy: 'local-only' },
      ]);
      assert.equal(discovered.length, 3);
      const byName = new Map(discovered.map((r) => [path.basename(r.repoPath), r.policy]));
      assert.equal(byName.get('order-api'), 'summary-only');
      assert.equal(byName.get('daytrace'), 'full');
      assert.equal(byName.get('internal-ops'), 'local-only');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('collectors/git & collectors/docatlas', () => {
  it('tracks regular/squash/rebase-patch-id/gh-pr/unmerged/0-commit/reflog deletions and git-ignored private docs non-invasively', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-git-'));
    const store = new DaytraceStore(':memory:');
    try {
      const repoDir = initTempGitRepo(
        tmp,
        'order-api',
        'master', // dynamic default branch (not hardcoded main!)
        'git@github.com:acme/order-api.git',
      );

      const hooksBefore = fs.readdirSync(path.join(repoDir, '.git/hooks')).sort();
      const configBefore = fs.readFileSync(path.join(repoDir, '.git/config'), 'utf8');

      // 1. Create active branches: regular merge, squash merge + git-ignored private doc, rebase merge, unmerged, 0-commit
      git(repoDir, ['checkout', '-b', 'feat/regular-auth']);
      fs.writeFileSync(path.join(repoDir, 'src/auth.ts'), 'export const auth = true;\n');
      fs.appendFileSync(path.join(repoDir, 'docs/DESIGN.md'), '\n## Auth design\n');
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'feat: auth flow']);

      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'feat/retry-backoff']);
      fs.writeFileSync(path.join(repoDir, 'src/retry.ts'), 'export const retries = 3;\n');
      fs.mkdirSync(path.join(repoDir, '.docatlas/private/retry'), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, '.docatlas/private/retry/IMPLEMENT.md'),
        '# 결제 재시도 구현 계획\n',
      );
      git(repoDir, ['add', 'src/retry.ts']);
      git(repoDir, ['commit', '-m', 'feat: retry backoff wip']);
      fs.writeFileSync(path.join(repoDir, 'src/retry-config.ts'), 'export const maxMs = 5000;\n');
      git(repoDir, ['add', 'src/retry-config.ts']);
      git(repoDir, ['commit', '-m', 'feat: retry backoff config']);
      // Confirm private doc is genuinely git-ignored
      assert.equal(git(repoDir, ['ls-files', '.docatlas/private/retry/IMPLEMENT.md']), '');

      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'feat/rebase-patch']);
      fs.writeFileSync(path.join(repoDir, 'src/rebased.ts'), 'export const rebased = 42;\n');
      git(repoDir, ['add', 'src/rebased.ts']);
      git(repoDir, ['commit', '-m', 'feat: rebased logic']);
      const rebasedOrigSha = git(repoDir, ['rev-parse', 'HEAD']);

      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'feat/gh-pr-merged']);
      fs.writeFileSync(path.join(repoDir, 'src/ghpr.ts'), 'export const pr = 777;\n');
      git(repoDir, ['add', 'src/ghpr.ts']);
      git(repoDir, ['commit', '-m', 'feat: pr merged via gh']);

      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'exp/abandoned-cache']);
      fs.writeFileSync(path.join(repoDir, 'src/cache.ts'), 'export const c = 1;\n');
      git(repoDir, ['add', 'src/cache.ts']);
      git(repoDir, ['commit', '-m', 'wip: abandoned cache']);

      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'chore/empty-branch']);

      // First scan captures all active branch snapshots & git-ignored private doc
      const scan1 = scanGitRepo({
        store,
        repoPath: repoDir,
        machineId: 'mac-work',
        env: 'local',
        policy: 'summary-only',
      });
      assert.equal(scan1.repo_id, 'github.com/acme/order-api');
      assert.equal(scan1.default_branch, 'master');
      assert.equal(scan1.docs_found, 2);
      assert.equal(
        store.resolveMachinePath('mac-work', 'github.com/acme/order-api'),
        path.resolve(repoDir),
      );

      // Verify scanDocatlasDocs directly found both shared and private docs
      const docFiles = scanDocatlasDocs(repoDir);
      assert.deepEqual(
        docFiles.map((d) => [d.rel_path, d.kind]),
        [
          ['.docatlas/private/retry/IMPLEMENT.md', 'private'],
          ['docs/DESIGN.md', 'shared'],
        ],
      );

      // Perform merges & deletions
      git(repoDir, ['checkout', 'master']);
      // A: regular --no-ff merge
      git(repoDir, ['merge', '--no-ff', 'feat/regular-auth', '-m', 'Merge pull request #101 from feat/regular-auth']);
      git(repoDir, ['branch', '-D', 'feat/regular-auth']);

      // B: squash merge
      git(repoDir, ['merge', '--squash', 'feat/retry-backoff']);
      git(repoDir, ['commit', '-m', 'feat: retry-backoff implementation (#412)']);
      git(repoDir, ['branch', '-D', 'feat/retry-backoff']);

      // C: rebase-and-merge simulation (cherry-pick creates a brand-new commit SHA with same patch-id!)
      git(repoDir, ['cherry-pick', rebasedOrigSha]);
      git(repoDir, ['branch', '-D', 'feat/rebase-patch']);

      // D: delete branch whose merge is discovered via injectable ghPrLookup
      git(repoDir, ['branch', '-D', 'feat/gh-pr-merged']);

      // E: unmerged delete
      git(repoDir, ['branch', '-D', 'exp/abandoned-cache']);

      // F: 0-commit empty branch delete
      git(repoDir, ['branch', '-D', 'chore/empty-branch']);

      // G: short-lived branch created and deleted BETWEEN scan1 and scan2 (detected via git reflog!)
      git(repoDir, ['checkout', '-b', 'fix/short-lived-reflog']);
      fs.writeFileSync(path.join(repoDir, 'src/short.ts'), 'export const short = true;\n');
      git(repoDir, ['add', 'src/short.ts']);
      git(repoDir, ['commit', '-m', 'fix: short lived']);
      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['branch', '-D', 'fix/short-lived-reflog']);

      // Second scan detects all deleted branches
      const scan2 = scanGitRepo({
        store,
        repoPath: repoDir,
        machineId: 'mac-work',
        env: 'local',
        policy: 'summary-only',
        ghPrLookup: (_repoId, branch) =>
          branch === 'feat/gh-pr-merged'
            ? { number: 777, mergeCommitSha: 'feedface1234', title: 'PR 777 merged' }
            : null,
      });

      const byBranch = new Map(scan2.deleted_branches.map((d) => [d.branch, d]));

      assert.equal(byBranch.get('feat/regular-auth')?.classification.state, 'merged_deleted');
      assert.equal(byBranch.get('feat/regular-auth')?.classification.strategy, 'ancestor');
      assert.equal(byBranch.get('feat/regular-auth')?.classification.merged_pr, 101);
      assert.ok(byBranch.get('feat/regular-auth')?.docs.some((d) => d.rel_path === 'docs/DESIGN.md'));

      assert.equal(byBranch.get('feat/retry-backoff')?.classification.state, 'merged_deleted');
      assert.equal(byBranch.get('feat/retry-backoff')?.classification.strategy, 'squash_heuristic');
      assert.equal(byBranch.get('feat/retry-backoff')?.classification.merged_pr, 412);
      assert.ok(
        byBranch
          .get('feat/retry-backoff')
          ?.docs.some((d) => d.rel_path === '.docatlas/private/retry/IMPLEMENT.md' && d.kind === 'private'),
      );

      assert.equal(byBranch.get('feat/rebase-patch')?.classification.state, 'merged_deleted');
      assert.equal(byBranch.get('feat/rebase-patch')?.classification.strategy, 'patch_id');

      assert.equal(byBranch.get('feat/gh-pr-merged')?.classification.state, 'merged_deleted');
      assert.equal(byBranch.get('feat/gh-pr-merged')?.classification.strategy, 'gh_pr');
      assert.equal(byBranch.get('feat/gh-pr-merged')?.classification.merged_pr, 777);

      assert.equal(byBranch.get('exp/abandoned-cache')?.classification.state, 'deleted_unmerged');

      assert.equal(byBranch.get('chore/empty-branch')?.classification.state, 'deleted_unmerged');
      assert.equal(byBranch.get('chore/empty-branch')?.classification.strategy, 'zero_commits');

      assert.equal(byBranch.get('fix/short-lived-reflog')?.classification.state, 'deleted_unmerged');

      // Deleted branch + private doc must be searchable immediately in SQLite FTS5
      const hits = store.search('retry-backoff');
      assert.ok(hits.length > 0);
      assert.equal(hits[0]?.workstream.branches[0]?.state, 'merged_deleted');
      assert.equal(hits[0]?.workstream.branches[0]?.merged_pr, 412);
      assert.ok(
        hits[0]?.workstream.docs.some((d) => d.rel_path === '.docatlas/private/retry/IMPLEMENT.md'),
      );

      // Re-scanning with no changes must be idempotent (0 new events)
      const scan3 = scanGitRepo({
        store,
        repoPath: repoDir,
        machineId: 'mac-work',
        env: 'local',
        policy: 'summary-only',
      });
      assert.equal(scan3.events_inserted, 0);
      assert.equal(scan3.deleted_branches.length, 0);

      // Non-invasive check: target repo untouched!
      assert.deepEqual(fs.readdirSync(path.join(repoDir, '.git/hooks')).sort(), hooksBefore);
      assert.equal(fs.readFileSync(path.join(repoDir, '.git/config'), 'utf8'), configBefore);
      assert.equal(git(repoDir, ['status', '--porcelain']), '');
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs daytrace scan via CLI binary with --root, --profile work, and --json', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-cli-scan-'));
    try {
      const wsDir = path.join(tmp, 'work');
      const dataHome = path.join(tmp, 'dt-home');
      initTempGitRepo(wsDir, 'checkout-web', 'main', 'https://github.com/acme/checkout-web.git');

      const binPath = path.resolve(process.cwd(), 'bin/daytrace.js');
      const out = execFileSync(
        process.execPath,
        [binPath, 'scan', '--root', wsDir, '--profile', 'work', '--json'],
        {
          encoding: 'utf8',
          env: { ...process.env, DAYTRACE_HOME: dataHome },
        },
      );
      const parsed = JSON.parse(out) as {
        ok: boolean;
        command: string;
        repos_scanned: number;
        repos: Array<{ repo_id: string; policy: string; docs_found: number }>;
      };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.command, 'scan');
      assert.equal(parsed.repos_scanned, 1);
      assert.equal(parsed.repos[0]?.repo_id, 'github.com/acme/checkout-web');
      assert.equal(parsed.repos[0]?.policy, 'summary-only');
      assert.equal(parsed.repos[0]?.docs_found, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

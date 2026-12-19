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
    // M-6: trailing slash stripping
    assert.equal(
      normalizeGitRemoteUrl('https://github.com/acme/order-api/'),
      'github.com/acme/order-api',
    );
  });

  it('discovers nested repos safely (ignoring symlink cycles) and gives nested local-only precedence over parent root (H-5)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-ws-'));
    try {
      const workDir = path.join(tmp, 'work');
      const personalDir = path.join(tmp, 'personal');
      initTempGitRepo(workDir, 'order-api');
      const nestedSecret = initTempGitRepo(workDir, 'secret-repo');
      initTempGitRepo(personalDir, 'daytrace');

      fs.symlinkSync(workDir, path.join(workDir, 'loop-link'));

      assert.equal(resolveEffectivePolicy({ path: workDir, profile: 'work' }), 'summary-only');
      assert.equal(resolveEffectivePolicy({ path: personalDir, profile: 'personal' }), 'full');
      assert.equal(
        resolveEffectivePolicy({ path: nestedSecret, profile: 'work', policy: 'local-only' }),
        'local-only',
      );

      // Put parent workDir BEFORE nestedSecret to prove specificity wins regardless of order (H-5)
      const discovered = discoverGitRepos([
        { path: workDir, profile: 'work' },
        { path: personalDir, profile: 'personal' },
        { path: nestedSecret, profile: 'work', policy: 'local-only' },
      ]);
      assert.equal(discovered.length, 3);
      const byName = new Map(discovered.map((r) => [path.basename(r.repoPath), r.policy]));
      assert.equal(byName.get('order-api'), 'summary-only');
      assert.equal(byName.get('daytrace'), 'full');
      assert.equal(byName.get('secret-repo'), 'local-only');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('collectors/git & collectors/docatlas', () => {
  it('tracks regular/multi-merge/squash/rebase-patch-id/gh-pr/unmerged/0-commit/reflog-FF/Korean-path deletions non-invasively (H-2..H-4, M-1, M-2, L-5)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-git-'));
    const store = new DaytraceStore(':memory:');
    try {
      const repoDir = initTempGitRepo(
        tmp,
        'order-api',
        'master',
        'git@github.com:acme/order-api.git',
      );

      const hooksBefore = fs.readdirSync(path.join(repoDir, '.git/hooks')).sort();
      const configBefore = fs.readFileSync(path.join(repoDir, '.git/config'), 'utf8');

      // 1. Regular merge #101 with Korean doc path (H-2, H-3)
      git(repoDir, ['checkout', '-b', 'feat/regular-auth']);
      fs.writeFileSync(path.join(repoDir, 'src/auth.ts'), 'export const auth = true;\n');
      fs.writeFileSync(path.join(repoDir, 'docs/결제.md'), '# 결제 설계\n');
      git(repoDir, ['add', '.']);
      git(repoDir, ['commit', '-m', 'feat: auth flow']);

      // 2. Second --no-ff merge #202 between the same two scans to test oldest-merge matching (H-3)
      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'feat/second-merge']);
      fs.writeFileSync(path.join(repoDir, 'src/second.ts'), 'export const two = 2;\n');
      git(repoDir, ['add', 'src/second.ts']);
      git(repoDir, ['commit', '-m', 'feat: second feature']);

      // 3. Multi-commit squash merge + genuine git-ignored .docatlas/private/retry/IMPLEMENT.md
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
      assert.equal(git(repoDir, ['ls-files', '.docatlas/private/retry/IMPLEMENT.md']), '');

      // 4. Rebase-and-merge (patch-id)
      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'feat/rebase-patch']);
      fs.writeFileSync(path.join(repoDir, 'src/rebased.ts'), 'export const rebased = 42;\n');
      git(repoDir, ['add', 'src/rebased.ts']);
      git(repoDir, ['commit', '-m', 'feat: rebased logic']);
      const rebasedOrigSha = git(repoDir, ['rev-parse', 'HEAD']);

      // 5. gh PR lookup
      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'feat/gh-pr-merged']);
      fs.writeFileSync(path.join(repoDir, 'src/ghpr.ts'), 'export const pr = 777;\n');
      git(repoDir, ['add', 'src/ghpr.ts']);
      git(repoDir, ['commit', '-m', 'feat: pr merged via gh']);

      // 6. Unmerged delete
      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'exp/abandoned-cache']);
      fs.writeFileSync(path.join(repoDir, 'src/cache.ts'), 'export const c = 1;\n');
      git(repoDir, ['add', 'src/cache.ts']);
      git(repoDir, ['commit', '-m', 'wip: abandoned cache']);

      // 7. 0-commit empty branch
      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['checkout', '-b', 'chore/empty-branch']);

      const scan1 = scanGitRepo({
        store,
        repoPath: repoDir,
        machineId: 'mac-work',
        env: 'local',
        policy: 'summary-only',
      });
      assert.equal(scan1.repo_id, 'github.com/acme/order-api');
      assert.equal(scan1.default_branch, 'master');
      assert.equal(store.getRepoPolicy('github.com/acme/order-api')?.policy, 'summary-only');
      assert.equal(
        store.resolveMachinePath('mac-work', 'github.com/acme/order-api'),
        path.resolve(repoDir),
      );

      // Perform merges & deletions
      git(repoDir, ['checkout', 'master']);
      // Merge #101 first, then #202 second (H-3: #101 must keep #101, NOT #202!)
      git(repoDir, ['merge', '--no-ff', 'feat/regular-auth', '-m', 'Merge pull request #101 from feat/regular-auth']);
      git(repoDir, ['branch', '-D', 'feat/regular-auth']);

      git(repoDir, ['merge', '--no-ff', 'feat/second-merge', '-m', 'Merge pull request #202 from feat/second-merge']);
      git(repoDir, ['branch', '-D', 'feat/second-merge']);

      // L-5: commit title has issue #12 AND trailing PR (#412) -> must extract 412!
      git(repoDir, ['merge', '--squash', 'feat/retry-backoff']);
      git(repoDir, ['commit', '-m', 'fix: issue #12 retry-backoff implementation (#412)']);
      git(repoDir, ['branch', '-D', 'feat/retry-backoff']);

      git(repoDir, ['cherry-pick', rebasedOrigSha]);
      git(repoDir, ['branch', '-D', 'feat/rebase-patch']);

      git(repoDir, ['branch', '-D', 'feat/gh-pr-merged']);
      git(repoDir, ['branch', '-D', 'exp/abandoned-cache']);
      git(repoDir, ['branch', '-D', 'chore/empty-branch']);

      // H-4a: Short-lived branch FF-merged and deleted between scans -> MUST be merged_deleted!
      git(repoDir, ['checkout', '-b', 'fix/reflog-ff']);
      fs.writeFileSync(path.join(repoDir, 'src/ff.ts'), 'export const ff = 1;\n');
      git(repoDir, ['add', 'src/ff.ts']);
      git(repoDir, ['commit', '-m', 'fix: fast-forward between scans']);
      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['merge', '--ff-only', 'fix/reflog-ff']);
      git(repoDir, ['branch', '-D', 'fix/reflog-ff']);

      // H-4b: Short-lived 0-commit branch created, master moves ahead, branch deleted -> MUST be deleted_unmerged!
      git(repoDir, ['checkout', '-b', 'chore/reflog-empty']);
      git(repoDir, ['checkout', 'master']);
      fs.writeFileSync(path.join(repoDir, 'src/master-ahead.ts'), 'export const ahead = 1;\n');
      git(repoDir, ['add', 'src/master-ahead.ts']);
      git(repoDir, ['commit', '-m', 'chore: master moves ahead']);
      git(repoDir, ['branch', '-D', 'chore/reflog-empty']);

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

      // H-2 & H-3: Korean path preserved AND first merge PR #101 not overwritten by #202
      assert.equal(byBranch.get('feat/regular-auth')?.classification.state, 'merged_deleted');
      assert.equal(byBranch.get('feat/regular-auth')?.classification.strategy, 'ancestor');
      assert.equal(byBranch.get('feat/regular-auth')?.classification.merged_pr, 101);
      assert.ok(byBranch.get('feat/regular-auth')?.docs.some((d) => d.rel_path === 'docs/결제.md'));

      assert.equal(byBranch.get('feat/second-merge')?.classification.merged_pr, 202);

      // L-5 & M-1: PR #412 (not #12), private doc attached to feat/retry-backoff ONLY (not unrelated branches!)
      assert.equal(byBranch.get('feat/retry-backoff')?.classification.state, 'merged_deleted');
      assert.equal(byBranch.get('feat/retry-backoff')?.classification.strategy, 'squash_heuristic');
      assert.equal(byBranch.get('feat/retry-backoff')?.classification.merged_pr, 412);
      assert.ok(
        byBranch
          .get('feat/retry-backoff')
          ?.docs.some((d) => d.rel_path === '.docatlas/private/retry/IMPLEMENT.md' && d.kind === 'private'),
      );
      assert.ok(
        !byBranch
          .get('exp/abandoned-cache')
          ?.docs.some((d) => d.rel_path === '.docatlas/private/retry/IMPLEMENT.md'),
        'M-1: unrelated branch must not be polluted by retry private doc',
      );

      assert.equal(byBranch.get('feat/rebase-patch')?.classification.state, 'merged_deleted');
      assert.equal(byBranch.get('feat/rebase-patch')?.classification.strategy, 'patch_id');

      assert.equal(byBranch.get('feat/gh-pr-merged')?.classification.state, 'merged_deleted');
      assert.equal(byBranch.get('feat/gh-pr-merged')?.classification.strategy, 'gh_pr');
      assert.equal(byBranch.get('feat/gh-pr-merged')?.classification.merged_pr, 777);

      assert.equal(byBranch.get('exp/abandoned-cache')?.classification.state, 'deleted_unmerged');
      assert.equal(byBranch.get('chore/empty-branch')?.classification.state, 'deleted_unmerged');
      assert.equal(byBranch.get('chore/empty-branch')?.classification.strategy, 'zero_commits');

      // H-4a & H-4b reflog assertions
      assert.equal(byBranch.get('fix/reflog-ff')?.classification.state, 'merged_deleted');
      assert.equal(byBranch.get('chore/reflog-empty')?.classification.state, 'deleted_unmerged');
      assert.equal(byBranch.get('chore/reflog-empty')?.classification.strategy, 'zero_commits');

      // M-2: local-only repo must NEVER invoke ghPrLookup
      let ghLookupCalledForLocalOnly = false;
      git(repoDir, ['checkout', '-b', 'feat/local-secret']);
      fs.writeFileSync(path.join(repoDir, 'src/secret.ts'), 'export const s = 1;\n');
      git(repoDir, ['add', 'src/secret.ts']);
      git(repoDir, ['commit', '-m', 'feat: secret']);
      scanGitRepo({ store, repoPath: repoDir, machineId: 'mac-work', env: 'local', policy: 'local-only' });
      git(repoDir, ['checkout', 'master']);
      git(repoDir, ['branch', '-D', 'feat/local-secret']);
      scanGitRepo({
        store,
        repoPath: repoDir,
        machineId: 'mac-work',
        env: 'local',
        policy: 'local-only',
        ghPrLookup: () => {
          ghLookupCalledForLocalOnly = true;
          return { number: 999 };
        },
      });
      assert.equal(ghLookupCalledForLocalOnly, false, 'M-2: local-only repo must not call ghPrLookup');

      // Verify scanDocatlasDocs found Korean shared doc + git-ignored private doc
      const docFiles = scanDocatlasDocs(repoDir);
      assert.ok(docFiles.some((d) => d.rel_path === 'docs/결제.md' && d.kind === 'shared'));
      assert.ok(docFiles.some((d) => d.rel_path === '.docatlas/private/retry/IMPLEMENT.md' && d.kind === 'private'));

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

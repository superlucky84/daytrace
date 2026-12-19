// Phase 0 Spike 3 (hardened): Non-invasive Git scanner, git-ignored .docatlas/private/* FS scan,
// git reflog short-lived branch detection, 0-commit branch exemption, and try/finally cleanup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-spike3-git-'));

function git(args) {
  return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
}

function scanDocatlasFiles(rootDir) {
  const found = [];
  const walk = (rel) => {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) return;
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const nextRel = path.posix.join(rel, ent.name);
      if (ent.isDirectory()) walk(nextRel);
      else if (ent.isFile() && ent.name.endsWith('.md')) {
        const stat = fs.statSync(path.join(rootDir, nextRel));
        found.push({
          relPath: nextRel,
          kind: nextRel.startsWith('.docatlas/private/') ? 'private' : 'shared',
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  };
  walk('docs');
  walk('.docatlas/private');
  return found;
}

function detectDefaultBranch() {
  const heads = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean);
  if (heads.includes('main')) return 'main';
  if (heads.includes('master')) return 'master';
  return heads[0] || 'main';
}

function snapshotBranches(defaultBranch) {
  const out = git(['for-each-ref', '--format=%(refname:short)\t%(objectname)', 'refs/heads']);
  const allDocs = scanDocatlasFiles(repoDir);
  const map = new Map();
  for (const line of out.split('\n').filter(Boolean)) {
    const [branch, sha] = line.split('\t');
    const commitCount = Number(git(['rev-list', '--count', `${defaultBranch}..${sha}`]));
    const filesRaw = commitCount > 0 ? git(['diff', '--name-only', `${defaultBranch}...${sha}`]) : '';
    const files = filesRaw ? filesRaw.split('\n').filter(Boolean) : [];
    const headTimeSec = Number(git(['show', '-s', '--format=%ct', sha]));
    const headTimeMs = headTimeSec * 1000;
    // Correlate both git-tracked shared docs and git-ignored .docatlas/private/* via filesystem mtime
    const correlatedDocs = allDocs
      .filter((d) => files.includes(d.relPath) || (d.kind === 'private' && Math.abs(d.mtimeMs - headTimeMs) <= 60_000))
      .map((d) => d.relPath);
    map.set(branch, { branch, headSha: sha, commitCount, touchedFiles: files, docs: correlatedDocs });
  }
  return map;
}

function detectReflogDeletedBranches(defaultBranch, activeBranches) {
  const reflog = git(['reflog', '-n', '50', '--format=%H\t%gs']);
  const seen = new Set();
  for (const line of reflog.split('\n').filter(Boolean)) {
    const [, msg] = line.split('\t');
    const m = msg.match(/^checkout: moving from (\S+) to (\S+)$/);
    if (m) {
      const fromBranch = m[1];
      if (fromBranch !== defaultBranch && !activeBranches.has(fromBranch) && !/^[0-9a-f]{40}$/.test(fromBranch)) {
        seen.add(fromBranch);
      }
    }
  }
  return [...seen];
}

function classifyDeletedBranch(prevSnap, defaultBranch) {
  // 0-commit branch exemption: never misclassify empty branch as merged_deleted
  if (prevSnap.commitCount === 0) {
    return { state: 'deleted_unmerged', strategy: 'zero_commits', lastHeadSha: prevSnap.headSha, touchedFiles: [], docs: prevSnap.docs };
  }

  // 1. Regular/FF merge
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', prevSnap.headSha, defaultBranch], { cwd: repoDir, stdio: 'ignore' });
    const mergeSha = git(['log', defaultBranch, '--ancestry-path', '--merges', `${prevSnap.headSha}..${defaultBranch}`, '--format=%H', '-n', '1']) || prevSnap.headSha;
    return { state: 'merged_deleted', strategy: 'ancestor', mergedSha: mergeSha, docs: prevSnap.docs };
  } catch {
    // Fall through to squash heuristic
  }

  // 2. Squash merge heuristic (pick highest Jaccard candidate)
  const recentRaw = git(['log', defaultBranch, '-n', '20', '--format=%H\t%s']);
  const prevSet = new Set(prevSnap.touchedFiles);
  let bestMatch = null;
  for (const line of recentRaw.split('\n').filter(Boolean)) {
    const [sha, subject] = line.split('\t');
    const filesRaw = git(['diff-tree', '--no-commit-id', '--name-only', '-r', sha]);
    const commitFiles = filesRaw ? filesRaw.split('\n').filter(Boolean) : [];
    const overlap = commitFiles.filter((f) => prevSet.has(f)).length;
    const union = new Set([...prevSet, ...commitFiles]).size;
    const jaccard = union > 0 ? overlap / union : 0;
    const nameHint = subject.toLowerCase().includes(prevSnap.branch.split('/').pop().toLowerCase());
    if ((jaccard >= 0.7 || (jaccard >= 0.5 && nameHint)) && (!bestMatch || jaccard > bestMatch.jaccard)) {
      bestMatch = { sha, subject, jaccard: Number(jaccard.toFixed(2)) };
    }
  }
  if (bestMatch) {
    return { state: 'merged_deleted', strategy: 'squash_heuristic', mergedSha: bestMatch.sha, subject: bestMatch.subject, jaccard: bestMatch.jaccard, docs: prevSnap.docs };
  }

  return { state: 'deleted_unmerged', strategy: 'none', lastHeadSha: prevSnap.headSha, touchedFiles: prevSnap.touchedFiles, docs: prevSnap.docs };
}

try {
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test Dev']);
  git(['config', 'user.email', 'dev@example.com']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.docatlas/private/\n');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# sample\n');
  fs.writeFileSync(path.join(repoDir, 'docs/DESIGN.md'), '# Design\n');
  git(['add', '.']);
  git(['commit', '-m', 'chore: initial commit']);

  const defaultBranch = detectDefaultBranch();
  const hooksBefore = fs.readdirSync(path.join(repoDir, '.git/hooks')).sort();

  // Case A: Regular --no-ff merge then delete
  git(['checkout', '-b', 'feat/regular-auth']);
  fs.writeFileSync(path.join(repoDir, 'src/auth.js'), 'export const auth = true;\n');
  fs.appendFileSync(path.join(repoDir, 'docs/DESIGN.md'), '\n## Auth\n');
  git(['add', '.']);
  git(['commit', '-m', 'feat: add auth module']);
  const snapA = snapshotBranches(defaultBranch).get('feat/regular-auth');
  git(['checkout', defaultBranch]);
  git(['merge', '--no-ff', 'feat/regular-auth', '-m', 'Merge pull request #101 from feat/regular-auth']);
  git(['branch', '-D', 'feat/regular-auth']);
  const resA = classifyDeletedBranch(snapA, defaultBranch);

  // Case B: Squash merge + REAL git-ignored .docatlas/private/* (NO git add -f!)
  git(['checkout', '-b', 'feat/retry-backoff']);
  fs.writeFileSync(path.join(repoDir, 'src/retry.js'), 'export const retry = 3;\n');
  fs.mkdirSync(path.join(repoDir, '.docatlas/private/retry'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.docatlas/private/retry/IMPLEMENT.md'), '# Retry plan\n');
  git(['add', 'src/retry.js']);
  git(['commit', '-m', 'feat: retry backoff wip']);
  // Confirm .docatlas/private/retry/IMPLEMENT.md is genuinely git-ignored
  assert.equal(git(['ls-files', '.docatlas/private/retry/IMPLEMENT.md']), '', 'private doc must remain git-ignored');
  const snapB = snapshotBranches(defaultBranch).get('feat/retry-backoff');
  git(['checkout', defaultBranch]);
  git(['merge', '--squash', 'feat/retry-backoff']);
  git(['commit', '-m', 'feat: retry-backoff implementation (#412)']);
  git(['branch', '-D', 'feat/retry-backoff']);
  const resB = classifyDeletedBranch(snapB, defaultBranch);

  // Case C: Unmerged delete
  git(['checkout', '-b', 'exp/abandoned-cache']);
  fs.writeFileSync(path.join(repoDir, 'src/cache.js'), 'export const cache = new Map();\n');
  git(['add', 'src/cache.js']);
  git(['commit', '-m', 'wip: experimental cache']);
  const snapC = snapshotBranches(defaultBranch).get('exp/abandoned-cache');
  git(['checkout', defaultBranch]);
  git(['branch', '-D', 'exp/abandoned-cache']);
  const resC = classifyDeletedBranch(snapC, defaultBranch);

  // Case D: 0-commit empty branch deleted -> must NOT be misclassified as merged_deleted
  git(['checkout', '-b', 'chore/empty-branch']);
  const snapD = snapshotBranches(defaultBranch).get('chore/empty-branch');
  git(['checkout', defaultBranch]);
  git(['branch', '-D', 'chore/empty-branch']);
  const resD = classifyDeletedBranch(snapD, defaultBranch);

  // Case E: Short-lived branch created and deleted between scans -> detected via git reflog
  git(['checkout', '-b', 'fix/short-lived']);
  fs.writeFileSync(path.join(repoDir, 'src/short.js'), 'export const s = 1;\n');
  git(['add', 'src/short.js']);
  git(['commit', '-m', 'fix: short lived']);
  git(['checkout', defaultBranch]);
  git(['branch', '-D', 'fix/short-lived']);
  const activeNow = new Set(snapshotBranches(defaultBranch).keys());
  const reflogDeleted = detectReflogDeletedBranches(defaultBranch, activeNow);

  assert.equal(resA.state, 'merged_deleted');
  assert.equal(resA.strategy, 'ancestor');
  assert.deepEqual(resA.docs, ['docs/DESIGN.md']);

  assert.equal(resB.state, 'merged_deleted');
  assert.equal(resB.strategy, 'squash_heuristic');
  assert.ok(resB.docs.includes('.docatlas/private/retry/IMPLEMENT.md'), 'Expected git-ignored private doc via FS scan');

  assert.equal(resC.state, 'deleted_unmerged');
  assert.equal(resD.state, 'deleted_unmerged');
  assert.equal(resD.strategy, 'zero_commits');
  assert.ok(reflogDeleted.includes('fix/short-lived'), 'Expected short-lived branch from git reflog');

  const hooksAfter = fs.readdirSync(path.join(repoDir, '.git/hooks')).sort();
  assert.deepEqual(hooksAfter, hooksBefore, 'Target repo .git/hooks was modified!');
  assert.equal(git(['status', '--porcelain']), '', 'Target repo working tree was dirtied!');

  console.log(JSON.stringify({
    spike: '03-deleted-branch-recovery',
    regularMerge: resA,
    squashMergeWithGitIgnoredPrivateDoc: resB,
    unmergedDelete: resC,
    zeroCommitBranch: resD,
    reflogDetectedBranches: reflogDeleted,
    nonInvasiveVerified: true,
    status: 'PASS',
  }, null, 2));
} finally {
  fs.rmSync(repoDir, { recursive: true, force: true });
}

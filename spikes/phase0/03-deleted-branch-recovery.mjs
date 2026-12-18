// Phase 0 Spike 3: Non-invasive Git scanner & deleted feature branch recovery
// (regular merge, squash merge, and unmerged delete + docatlas doc links).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-spike3-git-'));

function git(args) {
  return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
}

// Initialize repo with main branch
git(['init', '-b', 'main']);
git(['config', 'user.name', 'Test Dev']);
git(['config', 'user.email', 'dev@example.com']);
fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
fs.writeFileSync(path.join(repoDir, 'README.md'), '# sample\n');
fs.writeFileSync(path.join(repoDir, 'docs/DESIGN.md'), '# Design\n');
git(['add', '.']);
git(['commit', '-m', 'chore: initial commit']);

// Snapshot helper (non-invasive, read-only)
function snapshotBranches() {
  const out = git(['for-each-ref', '--format=%(refname:short)\t%(objectname)', 'refs/heads']);
  const map = new Map();
  for (const line of out.split('\n').filter(Boolean)) {
    const [branch, sha] = line.split('\t');
    const filesRaw = git(['diff', '--name-only', `main...${sha}`]);
    const files = filesRaw ? filesRaw.split('\n').filter(Boolean) : [];
    const docs = files.filter((f) => f.startsWith('docs/') || f.startsWith('.docatlas/private/'));
    map.set(branch, { branch, headSha: sha, touchedFiles: files, docs });
  }
  return map;
}

// Classify a branch that disappeared between previous snapshot and current snapshot
function classifyDeletedBranch(prevSnap, defaultBranch = 'main') {
  // 1. Regular or fast-forward merge: is last headSha an ancestor of defaultBranch?
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', prevSnap.headSha, defaultBranch], { cwd: repoDir, stdio: 'ignore' });
    const mergeSha = git(['log', defaultBranch, '--ancestry-path', '--merges', `${prevSnap.headSha}..${defaultBranch}`, '--format=%H', '-n', '1']) || prevSnap.headSha;
    return { state: 'merged_deleted', strategy: 'ancestor', mergedSha: mergeSha, docs: prevSnap.docs };
  } catch {
    // Not a direct ancestor — check squash merge candidates on defaultBranch
  }

  // 2. Squash merge heuristic: inspect recent commits on defaultBranch for branch name / file overlap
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
    if (jaccard >= 0.7 || (jaccard >= 0.5 && nameHint)) {
      bestMatch = { sha, subject, jaccard: Number(jaccard.toFixed(2)) };
      break;
    }
  }

  if (bestMatch) {
    return { state: 'merged_deleted', strategy: 'squash_heuristic', mergedSha: bestMatch.sha, subject: bestMatch.subject, jaccard: bestMatch.jaccard, docs: prevSnap.docs };
  }

  // 3. Unmerged delete (still verify reflog / dangling head info preserved from snapshot)
  return { state: 'deleted_unmerged', strategy: 'none', lastHeadSha: prevSnap.headSha, touchedFiles: prevSnap.touchedFiles, docs: prevSnap.docs };
}

// Record pre-scan hooks list to verify non-invasiveness
const hooksBefore = fs.readdirSync(path.join(repoDir, '.git/hooks')).sort();

// Case A: Regular --no-ff merge then delete
git(['checkout', '-b', 'feat/regular-auth']);
fs.writeFileSync(path.join(repoDir, 'src/auth.js'), 'export const auth = true;\n');
fs.appendFileSync(path.join(repoDir, 'docs/DESIGN.md'), '\n## Auth\n');
git(['add', '.']);
git(['commit', '-m', 'feat: add auth module']);
const snapA = snapshotBranches().get('feat/regular-auth');
git(['checkout', 'main']);
git(['merge', '--no-ff', 'feat/regular-auth', '-m', 'Merge pull request #101 from feat/regular-auth']);
git(['branch', '-D', 'feat/regular-auth']);
const resA = classifyDeletedBranch(snapA);

// Case B: Squash merge then delete
git(['checkout', '-b', 'feat/retry-backoff']);
fs.writeFileSync(path.join(repoDir, 'src/retry.js'), 'export const retry = 3;\n');
fs.mkdirSync(path.join(repoDir, '.docatlas/private/retry'), { recursive: true });
fs.writeFileSync(path.join(repoDir, '.docatlas/private/retry/IMPLEMENT.md'), '# Retry plan\n');
git(['add', '-f', 'src/retry.js', '.docatlas/private/retry/IMPLEMENT.md']);
git(['commit', '-m', 'feat: retry backoff wip']);
const snapB = snapshotBranches().get('feat/retry-backoff');
git(['checkout', 'main']);
git(['merge', '--squash', 'feat/retry-backoff']);
git(['commit', '-m', 'feat: retry-backoff implementation (#412)']);
git(['branch', '-D', 'feat/retry-backoff']);
const resB = classifyDeletedBranch(snapB);

// Case C: Unmerged delete
git(['checkout', '-b', 'exp/abandoned-cache']);
fs.writeFileSync(path.join(repoDir, 'src/cache.js'), 'export const cache = new Map();\n');
git(['add', 'src/cache.js']);
git(['commit', '-m', 'wip: experimental cache']);
const snapC = snapshotBranches().get('exp/abandoned-cache');
git(['checkout', 'main']);
git(['branch', '-D', 'exp/abandoned-cache']);
const resC = classifyDeletedBranch(snapC);

// Verify assertions
assert.equal(resA.state, 'merged_deleted');
assert.equal(resA.strategy, 'ancestor');
assert.deepEqual(resA.docs, ['docs/DESIGN.md']);

assert.equal(resB.state, 'merged_deleted');
assert.equal(resB.strategy, 'squash_heuristic');
assert.ok(resB.subject.includes('#412'));
assert.deepEqual(resB.docs, ['.docatlas/private/retry/IMPLEMENT.md']);

assert.equal(resC.state, 'deleted_unmerged');
assert.equal(resC.lastHeadSha, snapC.headSha);
assert.deepEqual(resC.touchedFiles, ['src/cache.js']);

// Verify non-invasiveness
const hooksAfter = fs.readdirSync(path.join(repoDir, '.git/hooks')).sort();
assert.deepEqual(hooksAfter, hooksBefore, 'Target repo .git/hooks was modified!');
assert.equal(git(['status', '--porcelain']), '', 'Target repo working tree was dirtied!');

fs.rmSync(repoDir, { recursive: true, force: true });

console.log(JSON.stringify({
  spike: '03-deleted-branch-recovery',
  regularMerge: resA,
  squashMerge: resB,
  unmergedDelete: resC,
  nonInvasiveVerified: true,
  status: 'PASS',
}, null, 2));

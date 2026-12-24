import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withEventId } from '../core/event-id.js';
import { rootPolicy, stricter } from '../core/policy.js';
import { redactText } from '../core/redaction.js';
import {
  SUMMARY_RANK,
  type BranchRecord,
  type CommitRef,
  type DaytraceEvent,
  type DocLink,
  type EnvKind,
  type SyncPolicy,
  type Workstream,
  type WorkspaceProfile,
  type WorkspaceRootConfig,
} from '../core/types.js';
import type { DaytraceStore } from '../store/db.js';
import { scanDocatlasDocs, toDocLinks, type ScannedDocFile } from './docatlas.js';
import { discoverGitRepos, type DiscoveredRepo } from './workspace.js';

export interface BranchSnapshot {
  branch: string;
  head_sha: string;
  base_sha?: string;
  commit_count: number;
  head_time_ms: number;
  created_hint_ms: number;
  touched_files: string[];
  patch_ids: string[];
  docs: DocLink[];
  last_seen_at: number;
  /** First scan that observed this branch; keeps catalog timestamps stable between scans. */
  first_seen_at?: number;
  commits?: CommitRef[];
  /** Clone that last held this branch. */
  clone?: string;
}

export const branchCursorKey = (repoId: string) => `git-branches:${repoId}`;

export interface MergedPrInfo {
  number: number;
  mergeCommitSha?: string;
  title?: string;
}

export type GhPrLookup = (repoId: string, branchName: string) => MergedPrInfo | null;

export interface DeletedBranchClassification {
  state: 'merged_deleted' | 'deleted_unmerged';
  strategy: 'zero_commits' | 'ancestor' | 'gh_pr' | 'patch_id' | 'squash_heuristic' | 'none';
  merged_sha?: string;
  merged_pr?: number;
  subject?: string;
  jaccard?: number;
}

export interface ScanGitRepoOptions {
  store: DaytraceStore;
  repoPath: string;
  machineId: string;
  env: EnvKind;
  policy: SyncPolicy;
  profile?: WorkspaceProfile;
  /** Given when the caller has already recorded this clone. */
  repoId?: string;
  nowMs?: number;
  maxRecentCommits?: number;
  ghPrLookup?: GhPrLookup;
}

export interface RepoScanResult {
  repo_id: string;
  repo_path: string;
  default_branch: string;
  /** The policy in effect: the strictest of every clone, its folder and any host rule. */
  policy: SyncPolicy;
  /** Why `policy` is stricter than this clone's own folder. */
  restricted_by?: 'host' | 'clone_or_flag';
  active_branches: string[];
  deleted_branches: Array<{
    branch: string;
    classification: DeletedBranchClassification;
    docs: DocLink[];
  }>;
  docs_found: number;
  events_inserted: number;
  events_skipped: number;
  /** Branch listing failed: branch state and deletions were left untouched for this scan. */
  branch_scan_failed?: boolean;
}

function runGit(repoPath: string, args: readonly string[], input?: string): string | null {
  try {
    // Force core.quotePath=false so Korean/non-ASCII file paths stay UTF-8 (H-2)
    return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
      cwd: repoPath,
      encoding: 'utf8',
      input,
      stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: 10 * 1024 * 1024,
    }).trim();
  } catch {
    return null;
  }
}

function slugify(value: string): string {
  const s = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || 'repo';
}

/**
 * Normalizes SSH / HTTPS git remote URLs into a credential-free canonical repo_id
 * (e.g. `github.com/superlucky84/daytrace`). Strips trailing slashes and embedded creds (M-6).
 */
export function normalizeGitRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  // SCP-style SSH: git@github.com:owner/repo.git
  const scpMatch = trimmed.match(/^(?:[^@]+@)?([^:/\s]+):(.+)$/);
  if (scpMatch && !trimmed.includes('://')) {
    const host = (scpMatch[1] ?? '').toLowerCase();
    const repoPath = (scpMatch[2] ?? '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    return `${host}/${repoPath}`;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const repoPath = parsed.pathname
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    return `${host}/${repoPath}`;
  } catch {
    // Strip any user:pass@ prefix and redact secrets before returning fallback
    const scrubbed = redactText(trimmed.replace(/^[a-z]+:\/\/[^/\s@]+@/i, '').replace(/^[^/\s@]+@/, ''));
    return scrubbed.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  }
}

export function resolveRepoIdentity(repoPath: string): {
  repoId: string;
  remoteUrl?: string;
} {
  const originUrl = runGit(repoPath, ['remote', 'get-url', 'origin']);
  if (originUrl) {
    return { repoId: normalizeGitRemoteUrl(originUrl), remoteUrl: redactText(originUrl) };
  }
  const remotes = runGit(repoPath, ['remote']);
  const firstRemote = remotes?.split('\n').filter(Boolean)[0];
  if (firstRemote) {
    const url = runGit(repoPath, ['remote', 'get-url', firstRemote]);
    if (url) {
      return { repoId: normalizeGitRemoteUrl(url), remoteUrl: redactText(url) };
    }
  }

  const rootCommits = runGit(repoPath, ['rev-list', '--max-parents=0', 'HEAD']);
  const firstRoot = rootCommits?.split('\n').filter(Boolean)[0];
  const dirSlug = slugify(path.basename(repoPath));
  if (firstRoot) {
    return { repoId: `local:${firstRoot.slice(0, 12)}:${dirSlug}` };
  }
  return { repoId: `local:empty:${dirSlug}` };
}

export function detectDefaultBranch(repoPath: string): string {
  const sym = runGit(repoPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (sym) {
    return sym.replace(/^origin\//, '');
  }
  const headsRaw = runGit(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  const heads = headsRaw ? headsRaw.split('\n').filter(Boolean) : [];
  if (heads.includes('main')) return 'main';
  if (heads.includes('master')) return 'master';
  const current = runGit(repoPath, ['symbolic-ref', '--short', 'HEAD']);
  if (current) return current;
  return heads[0] ?? 'main';
}

function computePatchIdForCommit(repoPath: string, sha: string): string | null {
  const diff = runGit(repoPath, ['diff-tree', '-p', '--root', sha]);
  if (!diff) return null;
  const out = runGit(repoPath, ['patch-id', '--stable'], diff);
  if (!out) return null;
  return out.split(/\s+/)[0] ?? null;
}

/**
 * Prioritize explicit PR merge phrasing or trailing `(#123)` over mid-title issue refs (L-5).
 */
export function extractPrNumberFromSubject(subject: string): number | undefined {
  const mergePr = subject.match(/Merge pull request #(\d+)\b/i);
  if (mergePr?.[1]) return Number(mergePr[1]);
  const trailingPr = subject.match(/\(#(\d+)\)\s*$/);
  if (trailingPr?.[1]) return Number(trailingPr[1]);
  const anyPr = subject.match(/(?:pull request #|#)(\d+)\b/i);
  return anyPr?.[1] ? Number(anyPr[1]) : undefined;
}

function defaultGhPrLookup(repoId: string, branchName: string): MergedPrInfo | null {
  if (!repoId.startsWith('github.com/')) return null;
  const ownerRepo = repoId.slice('github.com/'.length);
  try {
    const out = execFileSync(
      'gh',
      [
        'pr',
        'list',
        '-R',
        ownerRepo,
        '--head',
        branchName,
        '--state',
        'merged',
        '--limit',
        '1',
        '--json',
        'number,mergeCommit,title',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
    );
    const list = JSON.parse(out) as Array<{
      number?: number;
      mergeCommit?: { oid?: string };
      title?: string;
    }>;
    const first = list[0];
    if (first && typeof first.number === 'number') {
      return {
        number: first.number,
        mergeCommitSha: first.mergeCommit?.oid,
        title: first.title,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function classifyDeletedBranch(
  repoPath: string,
  repoId: string,
  prevSnap: BranchSnapshot,
  defaultBranch: string,
  ghPrLookup?: GhPrLookup,
): DeletedBranchClassification {
  // 1. 0-commit empty branch exemption (M-03): never misclassify as merged_deleted
  if (prevSnap.commit_count === 0) {
    return { state: 'deleted_unmerged', strategy: 'zero_commits' };
  }

  // The local default branch may be stale after a remote merge. Check the
  // remote-tracking ref as well (Phase 9).
  const remoteDefault = `refs/remotes/origin/${defaultBranch}`;
  const targets = [
    defaultBranch,
    ...(runGit(repoPath, ['rev-parse', '--verify', '--quiet', remoteDefault]) ? [remoteDefault] : []),
  ];

  // 2. Direct ancestor check (regular merge / fast-forward)
  for (const target of prevSnap.head_sha ? targets : []) {
    const isAncestor = runGit(repoPath, ['merge-base', '--is-ancestor', prevSnap.head_sha, target]);
    if (isAncestor !== null) {
      // H-3: Do NOT pass -n 1 (newest first). Pick the OLDEST (last line) merge commit that brought head_sha in!
      const mergesRaw = runGit(repoPath, [
        'log',
        target,
        '--ancestry-path',
        '--merges',
        `${prevSnap.head_sha}..${target}`,
        '--format=%H',
      ]);
      const mergeLines = mergesRaw ? mergesRaw.split('\n').filter(Boolean) : [];
      const mergeSha = mergeLines[mergeLines.length - 1] ?? prevSnap.head_sha;
      const mergeSubject = runGit(repoPath, ['show', '-s', '--format=%s', mergeSha]) ?? '';
      return {
        state: 'merged_deleted',
        strategy: 'ancestor',
        merged_sha: mergeSha,
        merged_pr: extractPrNumberFromSubject(mergeSubject),
        subject: mergeSubject || undefined,
      };
    }
  }

  // 3. Optional gh PR lookup (handles squash & rebase-and-merge accurately when PR exists)
  if (ghPrLookup) {
    const pr = ghPrLookup(repoId, prevSnap.branch);
    if (pr) {
      return {
        state: 'merged_deleted',
        strategy: 'gh_pr',
        merged_pr: pr.number,
        merged_sha: pr.mergeCommitSha,
        subject: pr.title,
      };
    }
  }

  // 4. Inspect recent commits on defaultBranch (since branch creation hint) for patch-id & squash match
  const recentRaw = runGit(repoPath, ['log', ...targets, '-n', '60', '--format=%H\t%ct\t%s']);
  const recentCommits = recentRaw
    ? recentRaw
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [sha = '', ct = '0', ...rest] = line.split('\t');
          return { sha, timeMs: Number(ct) * 1000, subject: rest.join('\t') };
        })
        .filter((c) => c.timeMs >= prevSnap.created_hint_ms - 60_000)
    : [];

  // 4a. Patch-id matching (catches rebase-and-merge offline!)
  if (prevSnap.patch_ids.length > 0) {
    const branchPatchSet = new Set(prevSnap.patch_ids);
    for (const c of recentCommits) {
      const pid = computePatchIdForCommit(repoPath, c.sha);
      if (pid && branchPatchSet.has(pid)) {
        return {
          state: 'merged_deleted',
          strategy: 'patch_id',
          merged_sha: c.sha,
          merged_pr: extractPrNumberFromSubject(c.subject),
          subject: c.subject || undefined,
        };
      }
    }
  }

  // 4b. Squash heuristic: pick highest Jaccard file-overlap candidate
  if (prevSnap.touched_files.length > 0) {
    const prevFiles = new Set(prevSnap.touched_files);
    const branchLeaf = prevSnap.branch.split('/').pop()?.toLowerCase() ?? '';
    let best: { sha: string; subject: string; jaccard: number } | null = null;

    for (const c of recentCommits) {
      const filesRaw = runGit(repoPath, ['diff-tree', '--no-commit-id', '--name-only', '-r', c.sha]);
      const commitFiles = filesRaw ? filesRaw.split('\n').filter(Boolean) : [];
      if (commitFiles.length === 0) continue;
      const overlap = commitFiles.filter((f) => prevFiles.has(f)).length;
      if (overlap === 0) continue;
      const union = new Set([...prevFiles, ...commitFiles]).size;
      const jaccard = union > 0 ? overlap / union : 0;
      const nameHint = branchLeaf.length >= 3 && c.subject.toLowerCase().includes(branchLeaf);
      if ((jaccard >= 0.7 || (jaccard >= 0.5 && nameHint)) && (!best || jaccard > best.jaccard)) {
        best = { sha: c.sha, subject: c.subject, jaccard: Number(jaccard.toFixed(2)) };
      }
    }

    if (best) {
      return {
        state: 'merged_deleted',
        strategy: 'squash_heuristic',
        merged_sha: best.sha,
        merged_pr: extractPrNumberFromSubject(best.subject),
        subject: best.subject || undefined,
        jaccard: best.jaccard,
      };
    }
  }

  return { state: 'deleted_unmerged', strategy: 'none' };
}

function correlateDocsForBranch(
  repoId: string,
  branch: string,
  isDefault: boolean,
  isCurrent: boolean,
  headTimeMs: number,
  touchedFiles: readonly string[],
  scannedDocs: readonly ScannedDocFile[],
): DocLink[] {
  const branchLower = branch.toLowerCase();
  const branchLeaf = (branch.split('/').pop() ?? branch).toLowerCase();
  const scannedByPath = new Map(scannedDocs.map((d) => [d.rel_path, d]));
  const docMap = new Map<string, DocLink>();

  // 1. Include all shared docs (`docs/**/*.md`) touched on this branch, even when another branch is checked out
  for (const relPath of touchedFiles) {
    if (relPath.startsWith('docs/') && relPath.toLowerCase().endsWith('.md')) {
      const onDisk = scannedByPath.get(relPath);
      docMap.set(relPath, {
        repo_id: repoId,
        rel_path: relPath,
        kind: 'shared',
        mtime_ms: onDisk?.mtime_ms ?? headTimeMs,
      });
    }
  }

  // 2. Include git-ignored `.docatlas/private/<feature>/*` via filesystem scan (M-1)
  if (!isDefault) {
    for (const d of scannedDocs) {
      if (d.kind !== 'private') continue;
      const parts = d.rel_path.split('/');
      const featureSeg = (parts[2] ?? '').toLowerCase();
      const featureMatch =
        featureSeg.length >= 2 &&
        (branchLower.includes(featureSeg) ||
          branchLeaf.includes(featureSeg) ||
          featureSeg.includes(branchLeaf));
      const recentCurrent = isCurrent && Math.abs(d.mtime_ms - headTimeMs) <= 10 * 60 * 1000;
      if (featureMatch || recentCurrent) {
        docMap.set(d.rel_path, {
          repo_id: repoId,
          rel_path: d.rel_path,
          kind: 'private',
          mtime_ms: d.mtime_ms,
        });
      }
    }
  }

  return [...docMap.values()].sort((a, b) =>
    a.rel_path < b.rel_path ? -1 : a.rel_path > b.rel_path ? 1 : 0,
  );
}

function collectActiveBranchSnapshots(
  repoPath: string,
  repoId: string,
  defaultBranch: string,
  scannedDocs: readonly ScannedDocFile[],
  nowMs: number,
  previous: ReadonlyMap<string, BranchSnapshot>,
): Map<string, BranchSnapshot> | null {
  const out = runGit(repoPath, [
    'for-each-ref',
    '--format=%(refname:short)\t%(objectname)\t%(committerdate:unix)',
    'refs/heads',
  ]);
  const currentBranch = runGit(repoPath, ['symbolic-ref', '--short', 'HEAD']);
  const map = new Map<string, BranchSnapshot>();
  // A failed listing is not an empty repository. Treating it as one would mark
  // every live branch deleted (Phase 9). An unborn repository prints nothing.
  if (out === null) return null;

  for (const line of out.split('\n').filter(Boolean)) {
    const [branch = '', sha = '', ctStr = '0'] = line.split('\t');
    if (!branch || !sha) continue;
    const headTimeMs = Number(ctStr) * 1000 || nowMs;
    const isDefault = branch === defaultBranch;
    const commitCount = isDefault
      ? 0
      : Number(runGit(repoPath, ['rev-list', '--count', `${defaultBranch}..${sha}`]) ?? '0');
    const baseSha = isDefault
      ? undefined
      : (runGit(repoPath, ['merge-base', defaultBranch, sha]) ?? undefined);
    const filesRaw =
      !isDefault && commitCount > 0
        ? runGit(repoPath, ['diff', '--name-only', `${defaultBranch}...${sha}`])
        : '';
    const touchedFiles = filesRaw ? filesRaw.split('\n').filter(Boolean) : [];

    // Compute per-commit patch-ids (capped at 10 commits for speed)
    const patchIds: string[] = [];
    if (!isDefault && commitCount > 0 && commitCount <= 10) {
      const shasRaw = runGit(repoPath, ['rev-list', `${defaultBranch}..${sha}`]);
      for (const csha of shasRaw ? shasRaw.split('\n').filter(Boolean) : []) {
        const pid = computePatchIdForCommit(repoPath, csha);
        if (pid) patchIds.push(pid);
      }
    }

    // H-3: never combine --reverse with -n. Newest first; the oldest branch commit is the last line.
    let createdHintMs = headTimeMs;
    const commits: CommitRef[] = [];
    if (!isDefault && commitCount > 0) {
      const lines = (runGit(repoPath, ['log', `${defaultBranch}..${sha}`, '--format=%H\t%ct\t%s']) ?? '')
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('\t'));
      const oldestCt = lines[lines.length - 1]?.[1];
      if (oldestCt) createdHintMs = Number(oldestCt) * 1000;
      for (const [commitSha = '', ct = '0', ...subject] of lines.slice(0, 20))
        if (commitSha)
          commits.push({ sha: commitSha, subject: redactText(subject.join('\t')), at: Number(ct) * 1000 });
    }

    const correlatedDocs = correlateDocsForBranch(
      repoId,
      branch,
      isDefault,
      branch === currentBranch,
      headTimeMs,
      touchedFiles,
      scannedDocs,
    );

    map.set(branch, {
      branch,
      head_sha: sha,
      base_sha: baseSha,
      commit_count: commitCount,
      head_time_ms: headTimeMs,
      created_hint_ms: createdHintMs,
      touched_files: touchedFiles,
      patch_ids: patchIds,
      docs: correlatedDocs,
      last_seen_at: nowMs,
      first_seen_at: previous.get(branch)?.first_seen_at ?? Math.min(previous.get(branch)?.last_seen_at ?? nowMs, nowMs),
      commits,
    });
  }

  return map;
}

function parseReflogUnixTime(gd: string, fallbackMs: number): number {
  const m = gd.match(/@\{(\d+)\}/);
  return m?.[1] ? Number(m[1]) * 1000 : fallbackMs;
}

/**
 * Inspects git reflog for short-lived branches created and deleted between scans.
 * Compares branch exit SHA vs entry SHA so FF merges and 0-commit deletions are classified accurately (H-4).
 */
function discoverReflogDeletedSnapshots(
  repoPath: string,
  repoId: string,
  defaultBranch: string,
  activeBranches: ReadonlySet<string>,
  knownPrevBranches: ReadonlySet<string>,
  scannedDocs: readonly ScannedDocFile[],
  nowMs: number,
): BranchSnapshot[] {
  const reflogRaw = runGit(repoPath, ['reflog', '-n', '80', '--date=unix', '--format=%H\t%gd\t%gs']);
  if (!reflogRaw) return [];

  const entries = reflogRaw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha = '', gd = '', ...rest] = line.split('\t');
      return {
        sha,
        timeMs: parseReflogUnixTime(gd, nowMs),
        msg: rest.join('\t'),
      };
    });

  const candidates = new Map<string, { exitSha: string; entrySha?: string; timeMs: number }>();

  for (let i = 0; i < entries.length; i++) {
    const cur = entries[i];
    if (!cur) continue;
    const leaveMatch = cur.msg.match(/^checkout: moving from (\S+) to (\S+)$/);
    if (!leaveMatch) continue;
    const fromBranch = leaveMatch[1] ?? '';
    if (
      !fromBranch ||
      fromBranch === defaultBranch ||
      activeBranches.has(fromBranch) ||
      knownPrevBranches.has(fromBranch) ||
      /^[0-9a-f]{40}$/.test(fromBranch) ||
      candidates.has(fromBranch)
    ) {
      continue;
    }

    // H-4 boundary guard: exit SHA lives in the older entry (i + 1)
    const exitEntry = entries[i + 1];
    if (!exitEntry?.sha) continue;

    // Walk further down reflog (older) to find when we entered `fromBranch`
    let entrySha: string | undefined;
    for (let j = i + 1; j < entries.length; j++) {
      const older = entries[j];
      if (!older) continue;
      const enterMatch = older.msg.match(/^checkout: moving from \S+ to (\S+)$/);
      if (enterMatch?.[1] === fromBranch) {
        entrySha = older.sha;
        break;
      }
    }

    candidates.set(fromBranch, {
      exitSha: exitEntry.sha,
      entrySha,
      timeMs: cur.timeMs,
    });
  }

  const snapshots: BranchSnapshot[] = [];
  for (const [branch, info] of candidates) {
    if (runGit(repoPath, ['cat-file', '-t', info.exitSha]) !== 'commit') continue;

    // Determine real commit count made on this short-lived branch
    let commitCount = 0;
    let touchedFiles: string[] = [];
    const patchIds: string[] = [];

    if (info.entrySha && info.entrySha === info.exitSha) {
      // Entered and left at the exact same SHA -> 0 commits added on branch!
      commitCount = 0;
    } else if (info.entrySha && runGit(repoPath, ['cat-file', '-t', info.entrySha]) === 'commit') {
      commitCount = Number(
        runGit(repoPath, ['rev-list', '--count', `${info.entrySha}..${info.exitSha}`]) ?? '0',
      );
      if (commitCount > 0) {
        const filesRaw = runGit(repoPath, [
          'diff',
          '--name-only',
          `${info.entrySha}...${info.exitSha}`,
        ]);
        touchedFiles = filesRaw ? filesRaw.split('\n').filter(Boolean) : [];
        const pid = computePatchIdForCommit(repoPath, info.exitSha);
        if (pid) patchIds.push(pid);
      }
    } else {
      commitCount = Number(
        runGit(repoPath, ['rev-list', '--count', `${defaultBranch}..${info.exitSha}`]) ?? '0',
      );
      if (commitCount > 0) {
        const filesRaw = runGit(repoPath, [
          'diff',
          '--name-only',
          `${defaultBranch}...${info.exitSha}`,
        ]);
        touchedFiles = filesRaw ? filesRaw.split('\n').filter(Boolean) : [];
        const pid = computePatchIdForCommit(repoPath, info.exitSha);
        if (pid) patchIds.push(pid);
      }
    }

    const docs = correlateDocsForBranch(
      repoId,
      branch,
      false,
      false,
      info.timeMs,
      touchedFiles,
      scannedDocs,
    );

    snapshots.push({
      branch,
      head_sha: info.exitSha,
      base_sha: info.entrySha,
      commit_count: commitCount,
      head_time_ms: info.timeMs,
      created_hint_ms: info.timeMs - 5 * 60 * 1000,
      touched_files: touchedFiles,
      patch_ids: patchIds,
      docs,
      last_seen_at: info.timeMs,
    });
  }

  return snapshots;
}

function deterministicWorkstreamId(repoId: string, branchOrDefault: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${repoId}\0${branchOrDefault}`)
    .digest('hex')
    .slice(0, 12);
  return `ws-${slugify(branchOrDefault)}-${hash}`;
}

export function scanGitRepo(options: ScanGitRepoOptions): RepoScanResult {
  const { store, repoPath, machineId, env } = options;
  const here = path.resolve(repoPath);
  const nowMs = options.nowMs ?? Date.now();
  const maxRecentCommits = options.maxRecentCommits ?? 15;
  const nowIso = new Date(nowMs).toISOString();

  const repoId = options.repoId ?? resolveRepoIdentity(repoPath).repoId;
  const defaultBranch = detectDefaultBranch(repoPath);

  // Register machine-specific local path mapping and repo security policy (M-2)
  if (!options.repoId)
    store.recordClone({
      machine_id: machineId,
      repo_id: repoId,
      local_path: here,
      profile: options.profile ?? (options.policy === 'full' ? 'personal' : 'work'),
      policy: options.policy,
      updated_at: nowMs,
    });
  const policy = stricter(store.getRepoPolicy(repoId)?.policy, options.policy);

  // Other clones of this repository. A branch that is missing here may still live in one of them.
  const siblings = store
    .clonesOnDisk(machineId)
    .filter((clone) => clone.repo_id === repoId && clone.local_path !== here)
    .map((clone) => clone.local_path);
  const siblingBranches = new Map<string, Set<string>>();
  const cloneHolding = (branch: string) =>
    siblings.find((dir) => {
      let names = siblingBranches.get(dir);
      if (!names) {
        names = new Set(runGit(dir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])?.split('\n'));
        siblingBranches.set(dir, names);
      }
      return names.has(branch);
    });

  // Scan docatlas files directly from filesystem (shared docs/* + git-ignored .docatlas/private/*)
  const scannedDocs = scanDocatlasDocs(repoPath);
  const events: DaytraceEvent[] = [];

  for (const doc of scannedDocs) {
    events.push(
      withEventId({
        machine_id: machineId,
        env,
        ts: new Date(doc.mtime_ms).toISOString(),
        kind: 'doc_touched',
        repo_id: repoId,
        summary: redactText(`Document ${doc.kind}: ${doc.rel_path}`),
        tags: ['docatlas', doc.kind],
        refs: {
          rel_path: doc.rel_path,
          content_hash: doc.content_hash,
          sync_policy: policy,
        },
      }),
    );
  }

  // Load previous branch snapshot from scan_cursors
  const snapshotKey = branchCursorKey(repoId);
  const prevCursor = store.getScanCursor(snapshotKey);
  const prevBranchesObj =
    (prevCursor?.meta_json.branches as Record<string, BranchSnapshot> | undefined) ?? {};
  const prevBranches = new Map<string, BranchSnapshot>(Object.entries(prevBranchesObj));

  // Snapshot active branches
  const listed = collectActiveBranchSnapshots(
    repoPath,
    repoId,
    defaultBranch,
    scannedDocs,
    nowMs,
    prevBranches,
  );
  const branchScanFailed = listed === null;
  const currentBranches = listed ?? new Map<string, BranchSnapshot>();
  const activeBranchSet = new Set(currentBranches.keys());

  for (const snap of currentBranches.values()) {
    events.push(
      withEventId({
        machine_id: machineId,
        env,
        ts: nowIso,
        kind: 'branch_seen',
        repo_id: repoId,
        branch: snap.branch,
        summary: redactText(`Branch ${snap.branch} at ${snap.head_sha.slice(0, 8)}`),
        tags: [snap.branch],
        refs: {
          head_sha: snap.head_sha,
          touched_files: snap.touched_files.slice(0, 20),
          sync_policy: policy,
        },
      }),
    );

    if (snap.branch !== defaultBranch) {
      const wsId = deterministicWorkstreamId(repoId, snap.branch);
      // Stable across scans: only a new commit or a newly observed branch moves it.
      const seenAt = Math.max(snap.head_time_ms, snap.first_seen_at ?? snap.head_time_ms);
      const branchRec: BranchRecord = {
        repo_id: repoId,
        name: snap.branch,
        state: 'active',
        last_head_sha: snap.head_sha,
        last_seen_at: seenAt,
      };
      const note = redactText(
        `활성 브랜치 ${snap.branch} (${snap.commit_count} commits, ${snap.touched_files.length} files)`,
      );
      const ws: Workstream = {
        workstream_id: wsId,
        title: `${path.basename(repoPath)} — ${snap.branch}`,
        status: 'active',
        status_at: seenAt,
        state_note: note,
        state_at: seenAt,
        summary: note,
        summary_rank: SUMMARY_RANK.git,
        summary_at: seenAt,
        open_items: [],
        tags: [path.basename(repoPath), snap.branch],
        repos: [repoId],
        branches: [branchRec],
        docs: snap.docs,
        sessions: [],
        ...(snap.commits?.length ? { commits: snap.commits } : {}),
        ...(snap.touched_files.length
          ? { files: snap.touched_files.slice(0, 40).map((f) => ({ path: redactText(f), at: snap.head_time_ms })) }
          : {}),
        last_activity_at: snap.head_time_ms,
      };
      store.upsertWorkstream(ws);
    }
  }

  // M-3: Scan local branches only (`--branches`), excluding remote tracking branches & refs/stash
  const defaultCommits: CommitRef[] = [];
  const defaultHistory = new Set((runGit(repoPath, ['rev-list','-n',String(maxRecentCommits),defaultBranch])??'').split('\n'));
  const commitsRaw = runGit(repoPath, [
    'log',
    '--branches',
    '-n',
    String(maxRecentCommits),
    '--format=%H\t%ct\t%s',
  ]);
  if (commitsRaw) {
    for (const line of commitsRaw.split('\n').filter(Boolean)) {
      const [sha = '', ct = '0', ...rest] = line.split('\t');
      if (!sha) continue;
      const subject = redactText(rest.join('\t'));
      if (defaultHistory.has(sha)) defaultCommits.push({ sha, subject, at: Number(ct) * 1000 || nowMs });
      events.push(
        withEventId({
          machine_id: machineId,
          env,
          ts: new Date(Number(ct) * 1000 || nowMs).toISOString(),
          kind: 'git_commit',
          branch:defaultHistory.has(sha)?defaultBranch:undefined,
          repo_id: repoId,
          summary: subject,
          tags: [path.basename(repoPath)],
          refs: {
            commit_sha: sha,
            sync_policy: policy,
          },
        }),
      );
    }
  }

  // Detect deleted branches (from previous snapshot + reflog short-lived branches)
  const deletedSnapshots: BranchSnapshot[] = [];
  const elsewhere = new Map<string, BranchSnapshot>();
  for (const [branchName, prevSnap] of branchScanFailed ? [] : prevBranches) {
    if (branchName === defaultBranch) continue;
    if (!activeBranchSet.has(branchName)) {
      const clone = cloneHolding(branchName);
      if (clone) elsewhere.set(branchName, { ...prevSnap, clone });
      else deletedSnapshots.push(prevSnap);
    }
  }

  const reflogSnaps = branchScanFailed ? [] : discoverReflogDeletedSnapshots(
    repoPath,
    repoId,
    defaultBranch,
    activeBranchSet,
    new Set(prevBranches.keys()),
    scannedDocs,
    nowMs,
  );
  const processedDeletedSet = new Set<string>(
    Array.isArray(prevCursor?.meta_json.processed_deleted)
      ? (prevCursor.meta_json.processed_deleted as string[])
      : [],
  );
  for (const rSnap of reflogSnaps) {
    const key = `${rSnap.branch}:${rSnap.head_sha}`;
    if (!processedDeletedSet.has(key) && !cloneHolding(rSnap.branch)) {
      deletedSnapshots.push(rSnap);
    }
  }

  // M-2: Never call external ghPrLookup for local-only repos!
  const effectivePrLookup = policy === 'local-only' ? undefined : options.ghPrLookup;

  const deletedResults: RepoScanResult['deleted_branches'] = [];
  for (const dSnap of deletedSnapshots) {
    // Only the clone that held the branch is sure to have its commits.
    const holder = dSnap.clone && siblings.includes(dSnap.clone) ? dSnap.clone : undefined;
    const classification = classifyDeletedBranch(
      holder ?? repoPath,
      repoId,
      dSnap,
      holder ? detectDefaultBranch(holder) : defaultBranch,
      effectivePrLookup,
    );
    const kind = classification.state === 'merged_deleted' ? 'branch_merged' : 'branch_deleted';
    const prText = classification.merged_pr ? ` (PR #${classification.merged_pr})` : '';
    const summaryText =
      classification.state === 'merged_deleted'
        ? `브랜치 ${dSnap.branch} 머지 후 삭제${prText}${classification.subject ? `: ${classification.subject}` : ''}`
        : `브랜치 ${dSnap.branch} 미머지 삭제 (${classification.strategy})`;

    events.push(
      withEventId({
        machine_id: machineId,
        env,
        ts: nowIso,
        kind,
        repo_id: repoId,
        branch: dSnap.branch,
        summary: redactText(summaryText),
        tags: [dSnap.branch, classification.state],
        refs: {
          last_head_sha: dSnap.head_sha,
          merged_sha: classification.merged_sha,
          merged_pr: classification.merged_pr,
          touched_files: dSnap.touched_files.slice(0, 30),
          sync_policy: policy,
        },
      }),
    );

    const wsId = deterministicWorkstreamId(repoId, dSnap.branch);
    const branchRec: BranchRecord = {
      repo_id: repoId,
      name: dSnap.branch,
      state: classification.state,
      merged_pr: classification.merged_pr,
      merged_sha: classification.merged_sha,
      last_head_sha: dSnap.head_sha,
      last_seen_at: nowMs,
    };
    store.upsertWorkstream({
      workstream_id: wsId,
      title: `${path.basename(repoPath)} — ${dSnap.branch}`,
      status: classification.state === 'merged_deleted' ? 'merged' : 'archived',
      status_at: nowMs,
      state_note: redactText(summaryText),
      state_at: nowMs,
      summary: redactText(summaryText),
      summary_rank: SUMMARY_RANK.git,
      summary_at: nowMs,
      open_items: [],
      tags: [path.basename(repoPath), dSnap.branch, classification.state],
      repos: [repoId],
      branches: [branchRec],
      docs: dSnap.docs,
      sessions: [],
      ...(dSnap.commits?.length ? { commits: dSnap.commits } : {}),
      ...(dSnap.touched_files.length
        ? { files: dSnap.touched_files.slice(0, 40).map((f) => ({ path: redactText(f), at: dSnap.head_time_ms })) }
        : {}),
      last_activity_at: nowMs,
    });

    processedDeletedSet.add(`${dSnap.branch}:${dSnap.head_sha}`);
    deletedResults.push({
      branch: dSnap.branch,
      classification,
      docs: dSnap.docs,
    });
  }

  // A repository with only default-branch commits must still appear in recent.
  const defaultSnap = currentBranches.get(defaultBranch);
  if (scannedDocs.length > 0 || defaultSnap) {
    const head = events.find(e=>e.kind==='git_commit' && e.refs.commit_sha===defaultSnap?.head_sha);
    // Use Git and document times, never the scan time, so idle scans leave the catalog unchanged.
    const activity =
      defaultSnap?.head_time_ms ?? (Math.max(0, ...scannedDocs.map((d) => d.mtime_ms)) || nowMs);
    store.upsertWorkstream({
      workstream_id: deterministicWorkstreamId(repoId, defaultBranch),
      title: `${path.basename(repoPath)} (${defaultBranch})`,
      status: 'active',
      status_at: activity,
      summary_rank: SUMMARY_RANK.git,
      summary_at: activity,
      ...(defaultCommits.length ? { commits: defaultCommits.slice(0, 20) } : {}),
      summary: head?.summary ?? redactText(`${path.basename(repoPath)} 기본 브랜치 문서 ${scannedDocs.length}건`),
      open_items: [],
      tags: [path.basename(repoPath), defaultBranch, 'default-branch', ...(scannedDocs.length?['docatlas']:[])],
      repos: [repoId],
      branches: defaultSnap
        ? [
            {
              repo_id: repoId,
              name: defaultBranch,
              state: 'active',
              last_head_sha: defaultSnap.head_sha,
              last_seen_at: activity,
            },
          ]
        : [],
      docs: toDocLinks(repoId, scannedDocs),
      sessions: [],
      last_activity_at: activity,
    });
  }

  // Persist current branch snapshot cursor
  if (!branchScanFailed) store.setScanCursor({
    file_path: snapshotKey,
    inode: 'git-refs',
    byte_offset: currentBranches.size,
    mtime_ms: nowMs,
    meta_json: {
      branches: Object.fromEntries([
        ...elsewhere,
        ...[...currentBranches].map(([name, snap]) => [name, { ...snap, clone: here }] as const),
      ]),
      processed_deleted: [...processedDeletedSet].slice(-200),
    },
  });

  const upsertRes = store.upsertEvents(events);
  return {
    repo_id: repoId,
    repo_path: path.resolve(repoPath),
    default_branch: defaultBranch,
    policy,
    ...(policy === options.policy
      ? {}
      : { restricted_by: store.hostPolicy(repoId) === policy ? ('host' as const) : ('clone_or_flag' as const) }),
    active_branches: [...currentBranches.keys()].sort(),
    deleted_branches: deletedResults,
    docs_found: scannedDocs.length,
    events_inserted: upsertRes.inserted,
    events_skipped: upsertRes.skipped,
    ...(branchScanFailed ? { branch_scan_failed: true } : {}),
  };
}

export interface ScanWorkspacesOptions {
  store: DaytraceStore;
  workspaces: readonly WorkspaceRootConfig[];
  machineId: string;
  env: EnvKind;
  nowMs?: number;
  enableGhPrLookup?: boolean;
  ghPrLookup?: GhPrLookup;
  /** Every folder rule that applies, when it is more than the folders being scanned. */
  roots?: readonly WorkspaceRootConfig[];
  /** A policy from the command line and the folders it was given for. */
  flag?: { policy: SyncPolicy; folders: ReadonlySet<string> };
  /** --force-policy: registered folders, whose rules still hold after earlier restrictions are dropped. */
  release?: readonly WorkspaceRootConfig[];
}

export function scanWorkspaces(options: ScanWorkspacesOptions): RepoScanResult[] {
  const { store, machineId, flag, release } = options;
  const repos = discoverGitRepos(options.workspaces).map((repo: DiscoveredRepo) => ({
    ...repo,
    repoId: resolveRepoIdentity(repo.repoPath).repoId,
    flagged: !!flag?.folders.has(repo.workspaceRoot),
  }));
  const prLookup =
    options.ghPrLookup ?? (options.enableGhPrLookup ? defaultGhPrLookup : undefined);

  // Record every clone before scanning any: the strictest decides for all, whatever the order.
  if (release)
    store.releasePolicies(machineId, new Set(repos.filter((r) => r.flagged).map((r) => r.repoId)), (dir) =>
      rootPolicy(release, dir),
    );
  store.forgetMissingClones(machineId);
  for (const repo of repos)
    store.recordClone({
      machine_id: machineId,
      repo_id: repo.repoId,
      local_path: path.resolve(repo.repoPath),
      profile: repo.profile,
      policy: repo.policy,
      ...(flag && repo.flagged && !release ? { pinned: flag.policy } : {}),
      updated_at: options.nowMs ?? Date.now(),
    });
  store.applyPolicies(machineId, options.roots ?? options.workspaces);

  return repos.map((repo) =>
    scanGitRepo({
      store,
      repoPath: repo.repoPath,
      repoId: repo.repoId,
      machineId,
      env: options.env,
      profile: repo.profile,
      policy: repo.policy,
      nowMs: options.nowMs,
      ghPrLookup: prLookup,
    }),
  );
}

// Use Git and docatlas directly. Existing workstream summaries can include
// agent turns or checkpoints and must not be copied into a shared link.
export function relatedGitContext(repo: RepoScanResult, now: number) {
  const branch = runGit(repo.repo_path, ['symbolic-ref', '--short', 'HEAD']);
  const sha = runGit(repo.repo_path, ['rev-parse','--verify','HEAD']);
  const subject = runGit(repo.repo_path, ['log', '-1', '--format=%s']);
  const branches: BranchRecord[] = branch ? [{
    repo_id: repo.repo_id,
    name: branch,
    state: 'active',
    last_head_sha: sha ?? undefined,
    last_seen_at: now,
  }] : [];
  return {
    branches,
    docs: toDocLinks(repo.repo_id,scanDocatlasDocs(repo.repo_path)),
    summary: redactText([repo.repo_id, branch, sha?.slice(0,8),subject?.slice(0,240)].filter(Boolean).join(' ')),
  };
}

import { cluster, queueSummary } from '../../ai/pipeline.js';
import type { Model } from '../../ai/provider.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withEventId } from '../../core/event-id.js';
import { redactText } from '../../core/redaction.js';
import {
  SUMMARY_RANK,
  type AgentProvider,
  type DaytraceEvent,
  type Workstream,
  type EnvKind,
  type MachinePathRecord,
  type SyncPolicy,
  type WorkspaceRootConfig,
} from '../../core/types.js';
import { resolveEffectivePolicy } from '../workspace.js';
import type { DaytraceStore } from '../../store/db.js';
import { resolveRepoIdentity } from '../git.js';
import { defaultWmuxDbPath, loadWmuxEnrichmentMap } from '../wmux.js';
import {
  defaultAntigravityRoots,
  discoverAntigravityLogFiles,
  parseAntigravityLogFile,
} from './antigravity.js';
import {
  defaultClaudeRoot,
  discoverClaudeLogFiles,
  parseClaudeLogFile,
  type ParseAgentFileResult,
} from './claude.js';
import { defaultCodexHome, discoverCodexLogFiles, parseCodexLogFile } from './codex.js';
import {
  isContextRequest,
  mergeDistilledTranscript,
  readDistilledTranscriptGz,
  sanitizeTranscriptFilename,
  writeDistilledTranscriptGz,
} from './distiller.js';

export interface ScanAgentLogsOptions {
  store: DaytraceStore;
  transcriptCacheDir: string;
  machineId: string;
  env: EnvKind;
  claudeRoot?: string;
  codexHome?: string;
  antigravityRoots?: readonly string[];
  wmuxDbPath?: string;
  model?: Model;
  queueSummaries?: boolean;
  allowedRepos?: Set<string>;
  /** Registered roots, so restricted roots and temp-folder checkouts are judged correctly. */
  roots?: readonly WorkspaceRootConfig[];
  /** Temp folders whose unregistered checkouts are throwaway clones. Defaults to the OS temp folders. */
  tempRoots?: readonly string[];
  /**
   * Cloud capture: called with each project checkout a session used outside the
   * scanned repositories. Returns the repository ID when it was added to the capture.
   */
  adoptCheckout?: (dir: string) => string | undefined;
  linkRepositories?: (
    sources: ReadonlySet<string>,
    session: string,
    time: number,
    prefer?: string,
  ) => { anchor: string } | undefined;
  nowMs?: number;
}

export interface AgentSessionScanItem {
  provider: AgentProvider;
  session_id: string;
  repo_id: string;
  transcript_ref: string;
  gz_bytes: number;
  turns_added: number;
  wmux_tower?: string;
  was_reset: boolean;
}

export interface AgentLogsScanResult {
  failures: { file: string; reason: string }[];
  files_checked: number;
  sessions_updated: number;
  events_inserted: number;
  events_skipped: number;
  wmux_enriched: number;
  sessions: AgentSessionScanItem[];
}

function matchPathToMachineRepo(
  candidatePath: string | undefined,
  machinePaths: readonly MachinePathRecord[],
): { repoId: string; repoLocalPath: string } | null {
  if (!candidatePath) return null;
  const resolved = path.resolve(candidatePath);
  // Longest-prefix match so nested repos win; on a reused folder the latest scan comes first.
  let best: MachinePathRecord | null = null;
  for (const mp of machinePaths) {
    const base = path.resolve(mp.local_path);
    if (resolved === base || resolved.startsWith(base + path.sep)) {
      if (!best || base.length > path.resolve(best.local_path).length) {
        best = mp;
      }
    }
  }
  return best ? { repoId: best.repo_id, repoLocalPath: best.local_path } : null;
}

function findEnclosingGitRepo(startPath: string | undefined): string | null {
  if (!startPath) return null;
  let cur = path.resolve(startPath);
  if (fs.existsSync(cur)) {
    try {
      if (fs.lstatSync(cur).isFile()) cur = path.dirname(cur);
    } catch {
      return null;
    }
  } else {
    return null;
  }

  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

const UNMAPPED = 'unmapped:local';

function resolveSessionRepoId(
  cwd: string | undefined,
  touchedFiles: readonly string[],
  machinePaths: readonly MachinePathRecord[],
): string {
  const direct = matchPathToMachineRepo(cwd, machinePaths);
  if (direct) return direct.repoId;

  for (const f of touchedFiles) {
    if (path.isAbsolute(f)) {
      const m = matchPathToMachineRepo(f, machinePaths);
      if (m) return m.repoId;
    }
  }

  const enclosing = findEnclosingGitRepo(cwd);
  if (enclosing) {
    return resolveRepoIdentity(enclosing).repoId;
  }

  return UNMAPPED;
}

// Scratch clones under the OS temp folder say nothing about which repository a
// session belongs to, unless a registered root itself lives there.
const TEMP_ROOTS = [
  ...new Set(
    [os.tmpdir(), '/tmp'].flatMap((dir) => {
      try {
        return [path.resolve(dir), fs.realpathSync(dir)];
      } catch {
        return [path.resolve(dir)];
      }
    }),
  ),
];

const within = (parent: string, child: string) => child === parent || child.startsWith(parent + path.sep);

/** The nearest folder holding `.git` at or above `source`, even for files not created yet. */
function enclosingCheckout(source: string, cache: Map<string, string | null>): string | null {
  const visited: string[] = [];
  let found: string | null = null;
  for (let dir = path.resolve(source); ; dir = path.dirname(dir)) {
    const known = cache.get(dir);
    if (known !== undefined) {
      found = known;
      break;
    }
    visited.push(dir);
    if (fs.existsSync(path.join(dir, '.git'))) {
      found = dir;
      break;
    }
    if (path.dirname(dir) === dir) break;
  }
  for (const dir of visited) cache.set(dir, found);
  return found;
}

/**
 * Paths that never decide where a session belongs (Phase 9.6): files outside any
 * Git checkout (dotfiles, tmux or vim settings, /etc, package caches, scratch
 * files), a home folder kept in Git, tool checkouts in hidden home folders, and
 * throwaway clones in the temp folder. Paths inside a restricted root still count.
 */
export function neutralPath(
  source: string,
  machinePaths: readonly MachinePathRecord[],
  roots: readonly WorkspaceRootConfig[] = [],
  cache: Map<string, string | null> = new Map(),
  home: string = os.homedir(),
  temps: readonly string[] = TEMP_ROOTS,
) {
  if (!path.isAbsolute(source) || matchPathToMachineRepo(source, machinePaths)) return false;
  const absolute = path.resolve(source);
  const root = roots
    .filter((r) => within(path.resolve(r.path), absolute))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (root && (root.profile !== 'personal' || resolveEffectivePolicy(root) !== 'full')) return false;
  const checkout = enclosingCheckout(absolute, cache);
  if (!checkout) return true;
  if (within(checkout, path.resolve(home))) return true;
  const inHome = path.relative(path.resolve(home), checkout);
  if (inHome && !inHome.startsWith('..') && !path.isAbsolute(inHome) && inHome.split(path.sep)[0]!.startsWith('.'))
    return true;
  return !root && temps.some((temp) => within(path.resolve(temp), checkout));
}

function workstreamIdForSession(repoId: string, sessionId: string, existingWsId?: string): string {
  if (existingWsId) return existingWsId;
  const hash = crypto
    .createHash('sha256')
    .update(`${repoId}\0session\0${sessionId}`)
    .digest('hex')
    .slice(0, 12);
  const slug =
    repoId
      .split('/')
      .pop()
      ?.toLowerCase()
      .replace(/[^a-z0-9]+/g, '-') || 'session';
  return `ws-${slug}-${hash}`;
}

/** Index conversations cached before the body index existed. Runs once per database. */
function indexCachedTranscripts(store: DaytraceStore, cacheDir: string) {
  if (store.db.prepare("SELECT 1 FROM meta WHERE key='turns_indexed'").get()) return;
  for (const name of fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []) {
    const cached = name.endsWith('.json.gz') ? readDistilledTranscriptGz(path.join(cacheDir, name)) : null;
    if (Array.isArray(cached?.turns) && !store.hasTranscript(cached.provider, cached.session_id))
      store.indexTranscript(cached);
  }
  store.db.exec("INSERT OR REPLACE INTO meta VALUES ('turns_indexed','1')");
}

/**
 * Incrementally scans native logs of Claude Code, Codex CLI, and Antigravity (RQ-05),
 * distills Tier 2 `.json.gz` transcripts with secret redaction (DC-04),
 * optionally enriches from wmux DB (RQ-06), and updates DaytraceStore.
 */
export async function scanAgentLogs(options: ScanAgentLogsOptions): Promise<AgentLogsScanResult> {
  const { store, transcriptCacheDir, machineId, env } = options;
  const nowMs = options.nowMs ?? Date.now();
  indexCachedTranscripts(store, transcriptCacheDir);

  const claudeFiles = discoverClaudeLogFiles(options.claudeRoot ?? defaultClaudeRoot());
  const codexFiles = discoverCodexLogFiles(options.codexHome ?? defaultCodexHome());
  const agFiles = discoverAntigravityLogFiles(options.antigravityRoots ?? defaultAntigravityRoots());

  const allTargets: Array<{
    provider: AgentProvider;
    filePath: string;
    parse: (file: string, prev: ReturnType<DaytraceStore['getScanCursor']>) => Promise<ParseAgentFileResult>;
  }> = [
    ...claudeFiles.map((filePath) => ({ provider: 'claude' as const, filePath, parse: parseClaudeLogFile })),
    ...codexFiles.map((filePath) => ({ provider: 'codex' as const, filePath, parse: parseCodexLogFile })),
    ...agFiles.map((filePath) => ({
      provider: 'antigravity' as const,
      filePath,
      parse: parseAntigravityLogFile,
    })),
  ];

  let machinePaths = store.listClones(machineId);
  const checkouts = new Map<string, string | null>();
  const home = os.homedir();
  // In the cloud every checkout a session used is adopted, temp clones included.
  const temps = options.adoptCheckout ? [] : options.tempRoots;
  const wmuxMap = loadWmuxEnrichmentMap(options.wmuxDbPath ?? defaultWmuxDbPath());

  const failures: AgentLogsScanResult['failures'] = [];
  const upsertRes = { inserted: 0, skipped: 0 };
  const sessions: AgentSessionScanItem[] = [];
  let wmuxEnriched = 0;

  for (const target of allTargets) {
    const prevCursor = store.getScanCursor(target.filePath);
    let parsed: ParseAgentFileResult;
    try {
      const legacy = prevCursor && !Array.isArray(prevCursor.meta_json.contexts);
      parsed = await target.parse(target.filePath, legacy ? null : prevCursor);
      if (legacy) parsed.wasReset = true;
      if (parsed.delta && !parsed.wasReset && prevCursor) {
        const file = sanitizeTranscriptFilename(target.provider, parsed.delta.session_id);
        const cache = readDistilledTranscriptGz(path.join(transcriptCacheDir, file));
        // A crash after rename but before SQLite commit leaves the cache ahead.
        if (!cache || (cache.source_end ?? 0) > prevCursor.byte_offset) {
          parsed = await target.parse(target.filePath, null);
          parsed.wasReset = true;
        }
      }
    } catch (err) {
      failures.push({ file: target.filePath, reason: redactText(String(err)) });
      continue;
    }
    if (parsed.skippedMalformed) {
      failures.push({
        file: target.filePath,
        reason: `${parsed.skippedMalformed} malformed JSONL record(s)`,
      });
    }
    if (!parsed.delta) {
      if (parsed.wasReset) parsed.nextCursor.meta_json.reset_pending = true;
      store.setScanCursor(parsed.nextCursor);
      continue;
    }

    if (prevCursor?.meta_json.reset_pending) parsed.wasReset = true;
    delete parsed.nextCursor.meta_json.reset_pending;
    const delta = parsed.delta;

    const contexts = parsed.nextCursor.meta_json.contexts as string[];
    const sources = new Set(contexts);
    for (const file of delta.touched_files) {
      if (path.isAbsolute(file)) sources.add(file);
      else if (delta.cwd) sources.add(path.resolve(delta.cwd, file));
    }
    // Never assign every turn to the final cwd. Retain a local-only boundary
    // across chunks, cache replays, different log files and interrupted writes.
    const sid = JSON.stringify([delta.provider, delta.session_id]);
    // Keep file-only crossings visible to subsequent incremental captures.
    parsed.nextCursor.meta_json.contexts = [...sources];
    if (options.adoptCheckout) {
      let adopted = false;
      for (const source of sources) {
        if (neutralPath(source, machinePaths, options.roots, checkouts, home, temps)) continue;
        if (!path.isAbsolute(source) || matchPathToMachineRepo(source, machinePaths)) continue;
        const dir = enclosingCheckout(path.resolve(source), checkouts);
        if (dir && options.adoptCheckout(dir)) adopted = true;
      }
      if (adopted) machinePaths = store.listClones(machineId);
    }
    const relevant = new Set(
      [...sources].filter((source) => !neutralPath(source, machinePaths, options.roots, checkouts, home, temps)),
    );
    const natural = resolveSessionRepoId(delta.cwd, delta.touched_files, machinePaths);
    const recorded = store.db.prepare('SELECT value FROM meta WHERE key=?').get('origin:' + sid)?.value;
    // Older versions recorded sessions started outside any repository under this placeholder.
    const oldRepo = recorded === UNMAPPED ? undefined : recorded;
    const link = options.linkRepositories?.(
      relevant,
      sid,
      Date.parse(delta.updated_at) || nowMs,
      typeof oldRepo === 'string' ? oldRepo : natural,
    );
    const repoId = link?.anchor ?? natural;
    // Phase 9: a session across registered personal/full repositories only is shareable
    // under its starting repository. Anything else stays local, as before.
    // Only neutral paths so far (e.g. started in the home folder): nothing to protect
    // yet, so leave no sticky mark and decide again once a repository appears.
    const ambiguous =
      !link &&
      relevant.size > 0 &&
      ((oldRepo !== undefined && oldRepo !== repoId) ||
        [...relevant].some(
          (source) =>
            !path.isAbsolute(source) || matchPathToMachineRepo(source, machinePaths)?.repoId !== repoId,
        ));
    if (ambiguous)
      store.db.prepare("INSERT OR REPLACE INTO meta VALUES (?, 'local-only')").run('blocked:' + sid);
    if (options.allowedRepos && !options.allowedRepos.has(repoId)) continue;
    if (relevant.size && repoId !== UNMAPPED)
      store.db.prepare('INSERT OR IGNORE INTO meta VALUES (?,?)').run('origin:' + sid, repoId);
    const blocked = store.blockedSession(delta.provider, delta.session_id);
    const repoPolicy: SyncPolicy = blocked
      ? 'local-only'
      : (store.getRepoPolicy(repoId)?.policy ?? 'local-only');

    const wmuxInfo = wmuxMap.get(delta.session_id);
    if (wmuxInfo) wmuxEnriched++;

    const fileName = sanitizeTranscriptFilename(delta.provider, delta.session_id);
    const existingPath = path.join(transcriptCacheDir, fileName);
    const existingTranscript =
      parsed.wasReset || !prevCursor ? null : readDistilledTranscriptGz(existingPath);

    const mergedTranscript = mergeDistilledTranscript(existingTranscript, delta, {
      repo_id: repoId,
      wmux_tower: wmuxInfo?.tower_name,
    });
    mergedTranscript.source_end = parsed.nextCursor.byte_offset;
    const written = writeDistilledTranscriptGz(transcriptCacheDir, mergedTranscript);

    // A session summary says what the session is about. The latest reply is often a
    // mid-turn note ("let me check ...") when capture runs during a turn, and it
    // misleads whoever reads the record later, so it is only the last resort.
    // A title that only names a context lookup ("Load ctxbin context") yields to the task.
    const named = delta.title && !isContextRequest(delta.title) ? delta.title : undefined;
    const summaryBase =
      named ??
      delta.first_user_prompt ??
      delta.title ??
      delta.last_assistant_reply ??
      `${delta.provider} session ${delta.session_id}`;
    const summaryText = redactText(summaryBase.slice(0, 240));
    const updatedMs = Date.parse(delta.updated_at) || nowMs;

    const events: DaytraceEvent[] = [];
    events.push(
      withEventId({
        machine_id: machineId,
        env,
        ts: delta.updated_at,
        kind: 'agent_session',
        branch: mergedTranscript.branch,
        repo_id: repoId,
        summary: summaryText,
        tags: [delta.provider, ...(wmuxInfo ? [`wmux:${wmuxInfo.tower_name}`] : [])],
        refs: {
          provider: delta.provider,
          session_id: delta.session_id,
          end_offset: parsed.nextCursor.byte_offset,
          transcript_ref: written.relRef,
          wmux_tower: wmuxInfo?.tower_name,
          touched_files: mergedTranscript.touched_files.slice(0, 20),
          sync_policy: repoPolicy,
        },
      }),
    );

    const matchingWs = blocked
      ? undefined
      : cluster(
          store,
          repoPolicy === 'full' ? options.model : undefined,
          repoId,
          summaryText,
          updatedMs,
          { provider: delta.provider, session_id: delta.session_id },
          mergedTranscript.branch,
        );
    const wsId = workstreamIdForSession(repoId, delta.session_id, matchingWs?.workstream_id);
    const ownWorkstream = wsId === workstreamIdForSession(repoId, delta.session_id);
    const startedMs = Date.parse(delta.started_at ?? '') || updatedMs;
    const files = mergedTranscript.touched_files.flatMap((file) => {
      const absolute = path.isAbsolute(file) ? file : delta.cwd ? path.resolve(delta.cwd, file) : '';
      const clone = absolute ? matchPathToMachineRepo(absolute, machinePaths) : null;
      const relative = clone?.repoId === repoId ? path.relative(clone.repoLocalPath, absolute) : '';
      return relative ? [{ path: redactText(relative), at: updatedMs }] : [];
    });
    // Searchable requests: context lookups and slash commands would only add noise.
    const task = delta.first_user_prompt && !isContextRequest(delta.first_user_prompt) ? delta.first_user_prompt : undefined;
    const prompts = [
      ...(task ? [{ text: redactText(task.slice(0, 160)), at: startedMs }] : []),
      ...(named ? [{ text: redactText(named.slice(0, 160)), at: updatedMs }] : []),
    ];
    const incoming: Workstream = {
      workstream_id: wsId,
      title:
        (ownWorkstream && delta.title ? redactText(delta.title.slice(0, 120)) : undefined) ??
        matchingWs?.title ??
        `${delta.provider} — ${repoId.split('/').pop() ?? delta.session_id}`,
      status: matchingWs?.status ?? 'active',
      status_at: updatedMs,
      // When the session title already names this workstream, the first request adds more.
      summary: ownWorkstream && delta.title && task ? redactText(task.slice(0, 240)) : summaryText,
      summary_rank: SUMMARY_RANK.agent,
      summary_at: updatedMs,
      ...(files.length ? { files } : {}),
      ...(prompts.length ? { prompts } : {}),
      open_items: matchingWs?.open_items ?? [],
      tags: [delta.provider, ...(wmuxInfo ? [wmuxInfo.tower_name] : [])],
      repos: repoId !== 'unmapped:local' ? [repoId] : [],
      branches: [],
      docs: [],
      sessions: [
        {
          provider: delta.provider,
          session_id: delta.session_id,
          transcript_ref: written.relRef,
          wmux_tower: wmuxInfo?.tower_name,
          last_seen_at: updatedMs,
        },
      ],
      last_activity_at: updatedMs,
    };
    store.db.exec('BEGIN IMMEDIATE');

    try {
      store.upsertWorkstream(incoming);
      store.indexTranscript(mergedTranscript);
      if (repoPolicy === 'full' && env === 'local' && (options.queueSummaries ?? !!options.model))
        queueSummary(store, wsId, written.relRef, updatedMs, delta.turns, parsed.wasReset);
      const result = store.upsertEvents(events);
      store.setScanCursor(parsed.nextCursor);
      store.db.exec('COMMIT');
      upsertRes.inserted += result.inserted;
      upsertRes.skipped += result.skipped;
    } catch (err) {
      store.db.exec('ROLLBACK');
      throw err;
    }
    sessions.push({
      provider: delta.provider,
      session_id: delta.session_id,
      repo_id: repoId,
      transcript_ref: written.relRef,
      gz_bytes: written.gzBytes,
      turns_added: delta.turns.length,
      wmux_tower: wmuxInfo?.tower_name,
      was_reset: parsed.wasReset,
    });
  }

  return {
    failures,
    files_checked: allTargets.length,
    sessions_updated: sessions.length,
    events_inserted: upsertRes.inserted,
    events_skipped: upsertRes.skipped,
    wmux_enriched: wmuxEnriched,
    sessions,
  };
}

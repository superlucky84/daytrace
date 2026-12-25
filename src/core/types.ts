export type EnvKind = 'local' | 'cloud';

export type SyncPolicy = 'full' | 'summary-only' | 'local-only';

export type WorkspaceProfile = 'personal' | 'work';

export type AgentProvider = 'claude' | 'codex' | 'antigravity';

export type EventKind =
  | 'git_commit'
  | 'branch_seen'
  | 'branch_merged'
  | 'branch_deleted'
  | 'doc_touched'
  | 'agent_session'
  | 'checkpoint';

export interface EventRefs {
  commit_sha?: string;
  head_sha?: string;
  last_head_sha?: string;
  merged_sha?: string;
  merged_pr?: number;
  rel_path?: string;
  content_hash?: string;
  mtime_bucket?: number;
  provider?: AgentProvider;
  session_id?: string;
  turn_range?: string;
  end_offset?: number;
  transcript_ref?: string;
  wmux_tower?: string;
  touched_files?: string[];
  sync_policy?: SyncPolicy;
  [key: string]: unknown;
}

export interface DaytraceEventInput {
  machine_id: string;
  env: EnvKind;
  ts: string;
  kind: EventKind;
  repo_id: string;
  branch?: string;
  summary: string;
  tags?: string[];
  refs?: EventRefs;
}

export interface DaytraceEvent extends DaytraceEventInput {
  event_id: string;
  tags: string[];
  refs: EventRefs;
}

export type BranchState = 'active' | 'merged_deleted' | 'deleted_unmerged';

export interface BranchRecord {
  repo_id: string;
  name: string;
  state: BranchState;
  merged_pr?: number;
  merged_sha?: string;
  last_head_sha?: string;
  last_seen_at: number;
}

export type DocKind = 'shared' | 'private';

export interface DocLink {
  repo_id: string;
  rel_path: string;
  kind: DocKind;
  mtime_ms?: number;
}

export interface SessionRef {
  provider: AgentProvider;
  session_id: string;
  transcript_ref?: string;
  wmux_tower?: string;
  last_seen_at?: number;
}

export type WorkstreamStatus = 'active' | 'merged' | 'paused' | 'archived';

/** Ranks for `Workstream.summary`: mechanical Git text never replaces agent or human text. */
export const SUMMARY_RANK = { git: 0, agent: 1, curated: 2 } as const;

export interface CommitRef {
  sha: string;
  subject: string;
  at: number;
}

export interface FileRef {
  path: string;
  at: number;
}

export interface PromptRef {
  text: string;
  at: number;
}

export interface Workstream {
  workstream_id: string;
  title: string;
  status: WorkstreamStatus;
  summary: string;
  /** 0 Git state text, 1 agent reply or prompt, 2 AI summary or checkpoint. Missing means 0. */
  summary_rank?: number;
  summary_at?: number;
  /** Latest mechanical Git state, kept apart from the human-facing summary. */
  state_note?: string;
  state_at?: number;
  status_at?: number;
  open_items: string[];
  decisions?: string[];
  tags: string[];
  repos: string[];
  branches: BranchRecord[];
  docs: DocLink[];
  sessions: SessionRef[];
  /** Searchable context: newest first, bounded by merge. Files and prompts stay out of restricted syncs. */
  commits?: CommitRef[];
  files?: FileRef[];
  prompts?: PromptRef[];
  last_activity_at: number;
}

export interface WorkstreamCatalog {
  schema_version: number;
  updated_at: number;
  workstreams: Workstream[];
}

export interface MachinePathRecord {
  machine_id: string;
  repo_id: string;
  local_path: string;
  updated_at: number;
}

export interface RepoPolicyRecord {
  repo_id: string;
  profile: WorkspaceProfile;
  policy: SyncPolicy;
  updated_at: number;
}

/** One local checkout of a repository. The strictest checkout decides for the repository (RQ-24). */
export interface CloneRecord extends MachinePathRecord {
  profile: WorkspaceProfile;
  /** What the registered folder says; refreshed by every scan. */
  policy: SyncPolicy;
  /** A restriction given with --policy or --profile. It stays until --force-policy. */
  pinned?: SyncPolicy;
}

export interface ScanCursorRecord {
  file_path: string;
  inode: string;
  byte_offset: number;
  mtime_ms: number;
  meta_json: Record<string, unknown>;
}

export interface OutboxItem {
  id: string;
  kind: 'event' | 'transcript' | 'workstream';
  payload_json: string;
  created_at: number;
  retry_count: number;
  last_error?: string;
}

export interface SearchResult {
  workstream: Workstream;
  score: number;
  matched_tokens: string[];
  /** What was said about the query, best first. Empty when only the card matched. */
  snippets: TurnSnippet[];
}

export interface TurnSnippet {
  provider: AgentProvider;
  session_id: string;
  role: 'user' | 'assistant' | 'tool_call';
  ts?: string;
  text: string;
  /** Reply to a short request, or the request behind a short reply. */
  context?: { role: 'user' | 'assistant'; text: string };
}

export interface WorkspaceRootConfig {
  path: string;
  profile: WorkspaceProfile;
  policy?: SyncPolicy;
}

export interface RetentionConfig {
  transcript_cache_days?: number;
  max_local_size_mb?: number;
  warning_size_mb?: number;
  remote_warning_size_mb?: number;
}

export interface DaytraceConfig {
  retention?: RetentionConfig;
  schema_version: number;
  machine_id: string;
  store_repo?: string;
  store_account?: string;
  fixed_store?: boolean;
  workspaces: WorkspaceRootConfig[];
  /** Policy by Git remote host or host/group, such as { "git.example.com": "local-only" }. Only tightens. */
  host_policies?: Record<string, SyncPolicy>;
  /** Policy for repositories no host_policies key matches. */
  default_unknown_host_policy?: SyncPolicy;
  ai_provider?: AgentProvider;
  /** Set by cloud-init so the environment kind survives setup scripts that lack runtime variables. */
  env?: EnvKind;
  /** Set by `setup --no-agents`: unattended captures (hooks, launchd) skip agent sessions. */
  no_agents?: boolean;
}

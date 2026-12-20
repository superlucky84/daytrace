import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { redactText, redactUnknown } from '../../core/redaction.js';
import type { AgentProvider } from '../../core/types.js';

export type DistilledTurnRole = 'user' | 'assistant' | 'tool_call' | 'tool_result';

export interface DistilledTurn {
  role: DistilledTurnRole;
  ts?: string;
  text?: string;
  name?: string;
  target?: string;
  is_error?: boolean;
  bytes_dropped?: number;
}

export interface DistilledTranscript {
  schema_version: number;
  source_end?: number;
  provider: AgentProvider;
  session_id: string;
  cwd?: string;
  repo_id?: string;
  branch?: string;
  wmux_tower?: string;
  started_at?: string;
  updated_at: string;
  touched_files: string[];
  turns: DistilledTurn[];
}

export interface ParsedSessionDelta {
  branch?: string;
  provider: AgentProvider;
  session_id: string;
  cwd?: string;
  started_at?: string;
  updated_at: string;
  touched_files: string[];
  turns: DistilledTurn[];
  first_user_prompt?: string;
  last_assistant_reply?: string;
  /** Session title written by the agent itself (Claude Code `ai-title` / `summary` records). */
  title?: string;
}

const MAX_TURN_CHARS = 800;
const MAX_TURNS_PER_TRANSCRIPT = 400;

export function truncateAndRedact(text: string, maxChars: number = MAX_TURN_CHARS): string {
  const scrubbed = redactText(text.trim());
  if (scrubbed.length <= maxChars) return scrubbed;
  return `${scrubbed.slice(0, maxChars)}… [truncated ${scrubbed.length - maxChars} chars]`;
}

// Slash commands and command output wrappers say nothing about the task, nor does a
// request to load earlier context with a context tool. A tool name alone is not enough:
// "fix the ctxbin parser" is a task in the ctxbin repository.
const COMMAND = /^\s*\/[\w:-]+(\s|$)|<command-name>|<local-command-|^Caveat: The messages below/i;
const CONTEXT_TOOL = /\b(ctxbin|ctxloc|daytrace)\b/i;
const LOOKUP = /load|restore|pull|context|맥락|컨텍스트|불러|조회|가져와|가져오|복원/i;

/** True when a prompt or title only asks to load context or runs a command. */
export function isContextRequest(text: string) {
  return COMMAND.test(text) || (CONTEXT_TOOL.test(text) && LOOKUP.test(text));
}

/**
 * Keep the first prompt that describes the task. A context request or a short reply
 * held so far gives way to the next prompt, so a session that opens with
 * "load my context with ctxbin" is named by what the user asked next.
 */
export function taskPrompt(current: string | undefined, next: string) {
  const describes = (text: string) => !isContextRequest(text) && text.trim().length >= 6;
  return current && describes(current) ? current : next;
}

export function measureDroppedBytes(content: unknown): number {
  if (content === null || content === undefined) return 0;
  if (typeof content === 'string') return Buffer.byteLength(content, 'utf8');
  try {
    return Buffer.byteLength(JSON.stringify(content), 'utf8');
  } catch {
    return 0;
  }
}

export function sanitizeTranscriptFilename(provider: AgentProvider, sessionId: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'unknown';
  const suffix = safeId === sessionId ? '' : '-' + createHash('sha256').update(sessionId).digest('hex').slice(0, 20);
  return `${provider}-${safeId}${suffix}.json.gz`;
}

export function mergeDistilledTranscript(
  existing: DistilledTranscript | null,
  delta: ParsedSessionDelta,
  extra: { repo_id?: string; branch?: string; wmux_tower?: string } = {},
): DistilledTranscript {
  const prevTurns = existing?.turns ?? [];
  const combinedTurns = [...prevTurns, ...delta.turns].slice(-MAX_TURNS_PER_TRANSCRIPT);
  const touched = [
    ...new Set([...(existing?.touched_files ?? []), ...delta.touched_files].map((p) => redactText(p))),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const transcript: DistilledTranscript = {
    schema_version: 1,
    provider: delta.provider,
    session_id: delta.session_id,
    cwd: delta.cwd ?? existing?.cwd,
    repo_id: extra.repo_id ?? existing?.repo_id,
    branch: extra.branch ?? delta.branch ?? existing?.branch,
    wmux_tower: extra.wmux_tower ?? existing?.wmux_tower,
    started_at: existing?.started_at ?? delta.started_at ?? delta.updated_at,
    updated_at: delta.updated_at,
    touched_files: touched,
    turns: combinedTurns,
  };

  // Final recursive redaction sweep across every field before persistence
  return redactUnknown(transcript);
}

export interface WriteTranscriptResult {
  relRef: string;
  absPath: string;
  gzBytes: number;
}

export function readDistilledTranscriptGz(absPath: string): DistilledTranscript | null {
  if (!fs.existsSync(absPath)) return null;
  try {
    const gz = fs.readFileSync(absPath);
    const json = zlib.gunzipSync(gz).toString('utf8');
    return JSON.parse(json) as DistilledTranscript;
  } catch {
    return null;
  }
}

export function writeDistilledTranscriptGz(
  cacheDir: string,
  transcript: DistilledTranscript,
): WriteTranscriptResult {
  fs.mkdirSync(cacheDir, { recursive: true });
  const fileName = sanitizeTranscriptFilename(transcript.provider, transcript.session_id);
  const absPath = path.join(cacheDir, fileName);
  const scrubbed = redactUnknown(transcript);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(scrubbed), 'utf8'));

  // Atomic write via temp file + rename
  const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, gz);
  fs.renameSync(tmpPath, absPath);

  return {
    relRef: `transcripts/${fileName}`,
    absPath,
    gzBytes: gz.length,
  };
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ScanCursorRecord } from '../../core/types.js';
import {
  measureDroppedBytes,
  taskPrompt,
  truncateAndRedact,
  type DistilledTurn,
  type ParsedSessionDelta,
} from './distiller.js';
import { streamIncrementalJsonl, validCursor, isLogDirectory } from './stream.js';

export function defaultClaudeRoot(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const custom = env.CLAUDE_CONFIG_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(homeDir, '.claude');
}

/**
 * Discovers Claude Code native session transcripts under `<claudeRoot>/projects/**\/*.jsonl`
 * without following symlinks.
 */
export function discoverClaudeLogFiles(claudeRoot: string): string[] {
  const projectsDir = path.join(claudeRoot, 'projects');
  if (!isLogDirectory(projectsDir)) return [];
  const found: string[] = [];

  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && depth < 3) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        found.push(full);
      }
    }
  };

  walk(projectsDir, 0);
  return found.sort();
}

function extractToolTarget(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of ['file_path', 'path', 'target_file', 'notebook_path']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key].trim();
  }
  if (typeof obj.command === 'string' && obj.command.trim()) {
    return truncateAndRedact(obj.command, 160);
  }
  return undefined;
}

export interface ParseAgentFileResult {
  delta: ParsedSessionDelta | null;
  nextCursor: ScanCursorRecord;
  linesParsed: number;
  skippedMalformed: number;
  wasReset: boolean;
}

export async function parseClaudeLogFile(
  filePath: string,
  original: ScanCursorRecord | null,
): Promise<ParseAgentFileResult> {
  const prevCursor = validCursor(filePath, original);
  const fallbackSessionId = path.basename(filePath, '.jsonl');
  let sessionId =
    typeof prevCursor?.meta_json.session_id === 'string'
      ? prevCursor.meta_json.session_id
      : fallbackSessionId;
  let branch = typeof prevCursor?.meta_json.branch === 'string' ? prevCursor.meta_json.branch : undefined;
  let cwd = typeof prevCursor?.meta_json.cwd === 'string' ? prevCursor.meta_json.cwd : undefined;
  let startedAt =
    typeof prevCursor?.meta_json.started_at === 'string' ? prevCursor.meta_json.started_at : undefined;
  let lastTs = startedAt;
  let firstUserPrompt =
    typeof prevCursor?.meta_json.first_user_prompt === 'string'
      ? prevCursor.meta_json.first_user_prompt
      : undefined;
  let lastAssistantReply: string | undefined;
  let title = typeof prevCursor?.meta_json.title === 'string' ? prevCursor.meta_json.title : undefined;

  const turns: DistilledTurn[] = [];
  const touchedFiles = new Set<string>();

  const contexts = new Set<string>(
    Array.isArray(prevCursor?.meta_json.contexts) ? prevCursor.meta_json.contexts : [],
  );
  if (cwd) contexts.add(cwd);
  const streamRes = await streamIncrementalJsonl(filePath, original, (rec) => {
    const ts = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
    if (ts) {
      if (!startedAt) startedAt = ts;
      lastTs = ts;
    }
    if (typeof rec.gitBranch === 'string' && rec.gitBranch.trim()) branch = rec.gitBranch.trim();
    if (typeof rec.sessionId === 'string' && rec.sessionId.trim()) {
      sessionId = rec.sessionId.trim();
    }
    if (typeof rec.cwd === 'string' && rec.cwd.trim()) {
      cwd = rec.cwd.trim();
      contexts.add(cwd);
    }

    const named =
      rec.type === 'ai-title' ? rec.aiTitle : rec.type === 'summary' ? rec.summary : undefined;
    if (typeof named === 'string' && named.trim()) title = truncateAndRedact(named, 160);

    const msg =
      rec.message && typeof rec.message === 'object' ? (rec.message as Record<string, unknown>) : undefined;

    if (rec.type === 'user' && msg?.content !== undefined) {
      const content = msg.content;
      if (typeof content === 'string' && content.trim()) {
        const clean = truncateAndRedact(content);
        firstUserPrompt = taskPrompt(firstUserPrompt, clean);
        turns.push({ role: 'user', ts, text: clean });
      } else if (Array.isArray(content)) {
        for (const blk of content) {
          if (!blk || typeof blk !== 'object') continue;
          const b = blk as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            const clean = truncateAndRedact(b.text);
            firstUserPrompt = taskPrompt(firstUserPrompt, clean);
            turns.push({ role: 'user', ts, text: clean });
          } else if (b.type === 'tool_result') {
            turns.push({
              role: 'tool_result',
              ts,
              is_error: Boolean(b.is_error),
              bytes_dropped: measureDroppedBytes(b.content),
            });
          }
        }
      }
    } else if (rec.type === 'assistant' && Array.isArray(msg?.content)) {
      for (const blk of msg.content) {
        if (!blk || typeof blk !== 'object') continue;
        const b = blk as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          const clean = truncateAndRedact(b.text);
          lastAssistantReply = clean;
          turns.push({ role: 'assistant', ts, text: clean });
        } else if (b.type === 'tool_use') {
          const name = typeof b.name === 'string' ? b.name : 'tool';
          const target = extractToolTarget(b.input);
          const input = b.input as Record<string, unknown> | undefined;
          for (const key of ['cwd', 'workdir', 'target_file', 'notebook_path']) {
            const value = input?.[key];
            if (typeof value === 'string' && path.isAbsolute(value)) contexts.add(value);
          }
          if (target && (b.input as Record<string, unknown> | undefined)?.file_path) {
            touchedFiles.add(String((b.input as Record<string, unknown>).file_path));
          } else if (target && (b.input as Record<string, unknown> | undefined)?.path) {
            touchedFiles.add(String((b.input as Record<string, unknown>).path));
          }
          turns.push({ role: 'tool_call', ts, name, target });
        }
      }
    }
  });

  streamRes.nextCursor.meta_json = {
    ...streamRes.nextCursor.meta_json,
    contexts: [...contexts],
    provider: 'claude',
    session_id: sessionId,
    cwd,
    branch,
    started_at: startedAt,
    first_user_prompt: firstUserPrompt,
    title,
  };

  if (turns.length === 0) {
    return {
      delta: null,
      nextCursor: streamRes.nextCursor,
      linesParsed: streamRes.linesParsed,
      skippedMalformed: streamRes.skippedMalformed,
      wasReset: streamRes.wasReset,
    };
  }

  return {
    delta: {
      provider: 'claude',
      session_id: sessionId,
      cwd,
      branch,
      started_at: startedAt,
      updated_at: lastTs ?? new Date(streamRes.nextCursor.mtime_ms).toISOString(),
      touched_files: [...touchedFiles],
      turns,
      first_user_prompt: firstUserPrompt,
      last_assistant_reply: lastAssistantReply,
      title,
    },
    nextCursor: streamRes.nextCursor,
    linesParsed: streamRes.linesParsed,
    skippedMalformed: streamRes.skippedMalformed,
    wasReset: streamRes.wasReset,
  };
}

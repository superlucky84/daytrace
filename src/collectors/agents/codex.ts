import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ScanCursorRecord } from '../../core/types.js';
import type { ParseAgentFileResult } from './claude.js';
import { measureDroppedBytes, taskPrompt, truncateAndRedact, type DistilledTurn } from './distiller.js';
import { streamIncrementalJsonl, validCursor, isLogDirectory } from './stream.js';

export function defaultCodexHome(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const custom = env.CODEX_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(homeDir, '.codex');
}

/**
 * Discovers Codex CLI rollout logs under `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`
 * without following symlinks.
 */
export function discoverCodexLogFiles(codexHome: string): string[] {
  const sessionsDir = path.join(codexHome, 'sessions');
  if (!isLogDirectory(sessionsDir)) return [];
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
      if (ent.isDirectory() && depth < 4) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.startsWith('rollout-') && ent.name.endsWith('.jsonl')) {
        found.push(full);
      }
    }
  };

  walk(sessionsDir, 0);
  return found.sort();
}

function inferCodexSessionIdFromFilename(filePath: string): string {
  const base = path.basename(filePath, '.jsonl');
  const uuidMatch = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return uuidMatch?.[1] ?? base;
}

function extractPathsFromCodexArgs(
  rawArgs: unknown,
  contexts: Set<string>,
): { target?: string; files: string[] } {
  const files: string[] = [];
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) return { files };

  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    for (const key of ['file_path', 'path', 'target_file', 'workdir']) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        if (key !== 'workdir') files.push(parsed[key].trim());
        else contexts.add(parsed[key].trim());
      }
    }
    if (typeof parsed.cmd === 'string' || typeof parsed.command === 'string') {
      const cmd = String(parsed.cmd ?? parsed.command);
      return { target: truncateAndRedact(cmd, 160), files };
    }
    if (Array.isArray(parsed.command)) {
      return { target: truncateAndRedact(parsed.command.map(String).join(' '), 160), files };
    }
    if (files[0]) return { target: files[0], files };
  } catch {
    // Non-JSON raw patch / text argument (e.g. apply_patch)
    for (const m of rawArgs.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
      if (m[1]?.trim()) files.push(m[1].trim());
    }
    return { target: files[0] ?? truncateAndRedact(rawArgs, 120), files };
  }
  return { files };
}

export async function parseCodexLogFile(
  filePath: string,
  original: ScanCursorRecord | null,
): Promise<ParseAgentFileResult> {
  const prevCursor = validCursor(filePath, original);
  let sessionId =
    typeof prevCursor?.meta_json.session_id === 'string'
      ? prevCursor.meta_json.session_id
      : inferCodexSessionIdFromFilename(filePath);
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

  const turns: DistilledTurn[] = [];
  const touchedFiles = new Set<string>();

  let pendingReply = prevCursor?.meta_json.pending_reply;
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
    const payload =
      rec.payload && typeof rec.payload === 'object' ? (rec.payload as Record<string, unknown>) : {};

    if (payload.type === 'user_message' || payload.type === 'task_started') pendingReply = undefined;
    if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
      cwd = payload.cwd.trim();
      contexts.add(cwd);
    }
    if (rec.type === 'session_meta') {
      const git = payload.git as { branch?: unknown } | undefined;
      if (typeof git?.branch === 'string' && git.branch.trim()) branch = git.branch.trim();
      if (typeof payload.id === 'string' && payload.id.trim()) sessionId = payload.id.trim();
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) cwd = payload.cwd.trim();
      if (typeof payload.timestamp === 'string' && !startedAt) startedAt = payload.timestamp;
      return;
    }

    if (rec.type === 'event_msg') {
      if (payload.type === 'user_message' && typeof payload.message === 'string' && payload.message.trim()) {
        const clean = truncateAndRedact(payload.message);
        firstUserPrompt = taskPrompt(firstUserPrompt, clean);
        turns.push({ role: 'user', ts, text: clean });
      } else if (
        payload.type === 'task_complete' &&
        typeof payload.last_agent_message === 'string' &&
        payload.last_agent_message.trim()
      ) {
        const clean = truncateAndRedact(payload.last_agent_message);
        lastAssistantReply = clean;
        if (clean !== pendingReply) turns.push({ role: 'assistant', ts, text: clean });
        pendingReply = undefined;
      } else if (
        payload.type === 'agent_message' &&
        typeof payload.message === 'string' &&
        payload.message.trim()
      ) {
        const clean = truncateAndRedact(payload.message);
        pendingReply = clean;
        lastAssistantReply = clean;
        turns.push({ role: 'assistant', ts, text: clean });
      }
      return;
    }

    if (rec.type === 'response_item') {
      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        const { target, files } = extractPathsFromCodexArgs(payload.arguments ?? payload.input, contexts);
        for (const f of files) touchedFiles.add(f);
        turns.push({ role: 'tool_call', ts, name, target });
      } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
        turns.push({
          role: 'tool_result',
          ts,
          bytes_dropped: measureDroppedBytes(payload.output),
        });
      }
    }
  });

  streamRes.nextCursor.meta_json = {
    ...streamRes.nextCursor.meta_json,
    contexts: [...contexts],
    pending_reply: pendingReply,
    provider: 'codex',
    session_id: sessionId,
    cwd,
    branch,
    started_at: startedAt,
    first_user_prompt: firstUserPrompt,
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
      provider: 'codex',
      session_id: sessionId,
      cwd,
      branch,
      started_at: startedAt,
      updated_at: lastTs ?? new Date(streamRes.nextCursor.mtime_ms).toISOString(),
      touched_files: [...touchedFiles],
      turns,
      first_user_prompt: firstUserPrompt,
      last_assistant_reply: lastAssistantReply,
    },
    nextCursor: streamRes.nextCursor,
    linesParsed: streamRes.linesParsed,
    skippedMalformed: streamRes.skippedMalformed,
    wasReset: streamRes.wasReset,
  };
}

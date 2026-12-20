import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ScanCursorRecord } from '../../core/types.js';
import type { ParseAgentFileResult } from './claude.js';
import { measureDroppedBytes, taskPrompt, truncateAndRedact, type DistilledTurn } from './distiller.js';
import { streamIncrementalJsonl, validCursor, isLogDirectory } from './stream.js';

/**
 * Returns default Antigravity app data roots covering both local CLI (`~/.gemini/antigravity-cli`)
 * and remote/IDE (`~/.gemini/jetski`), plus `$ANTIGRAVITY_APP_DATA_DIR`.
 */
export function defaultAntigravityRoots(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string[] {
  const candidates: string[] = [];
  const explicit = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (explicit) candidates.push(path.resolve(explicit));
  candidates.push(path.join(homeDir, '.gemini', 'antigravity-cli'));
  candidates.push(path.join(homeDir, '.gemini', 'jetski'));
  return [...new Set(candidates)];
}

/**
 * Discovers Antigravity `transcript.jsonl` files under `<root>/brain/<cid>/.system_generated/logs/transcript.jsonl`
 * (including nested multi-segment conversation IDs such as remote `v1/default/.../<uuid>`).
 */
export function discoverAntigravityLogFiles(roots: readonly string[]): string[] {
  const found: string[] = [];
  const seenReal = new Set<string>();

  for (const root of roots) {
    const brainDir = path.join(root, 'brain');
    if (!isLogDirectory(brainDir)) continue;

    const walk = (dir: string, depth: number): void => {
      if (depth > 8) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === '.system_generated') {
            const candidate = path.join(full, 'logs', 'transcript.jsonl');
            try {
              if (!fs.lstatSync(path.dirname(candidate)).isDirectory()) continue;
              const stat = fs.lstatSync(candidate);
              if (!stat.isSymbolicLink() && stat.isFile()) {
                const real = fs.realpathSync(candidate);
                if (!seenReal.has(real)) {
                  seenReal.add(real);
                  found.push(candidate);
                }
              }
            } catch {
              // Not present
            }
            continue;
          }
          walk(full, depth + 1);
        }
      }
    };

    walk(brainDir, 0);
  }

  return found.sort();
}

export function inferAntigravityConversationId(filePath: string): string {
  const norm = filePath.split(path.sep).join('/');
  const marker = '/brain/';
  const sysMarker = '/.system_generated/logs/transcript.jsonl';
  const start = norm.lastIndexOf(marker);
  const end = norm.indexOf(sysMarker);
  if (start !== -1 && end > start + marker.length) {
    return norm.slice(start + marker.length, end);
  }
  return path.basename(path.dirname(path.dirname(path.dirname(filePath))));
}

export async function parseAntigravityLogFile(
  filePath: string,
  original: ScanCursorRecord | null,
): Promise<ParseAgentFileResult> {
  const prevCursor = validCursor(filePath, original);
  const sessionId =
    typeof prevCursor?.meta_json.session_id === 'string'
      ? prevCursor.meta_json.session_id
      : inferAntigravityConversationId(filePath);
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

    if (rec.type === 'USER_INPUT' && typeof rec.content === 'string' && rec.content.trim()) {
      const clean = truncateAndRedact(rec.content);
      firstUserPrompt = taskPrompt(firstUserPrompt, clean);
      turns.push({ role: 'user', ts, text: clean });
      return;
    }

    if (rec.type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      for (const tcRaw of toolCalls) {
        if (!tcRaw || typeof tcRaw !== 'object') continue;
        const tc = tcRaw as Record<string, unknown>;
        const name = typeof tc.name === 'string' ? tc.name : 'tool';
        const args = tc.args && typeof tc.args === 'object' ? (tc.args as Record<string, unknown>) : {};
        const argCwd = typeof args.Cwd === 'string' ? args.Cwd.trim() : undefined;
        const targetFile =
          typeof args.TargetFile === 'string'
            ? args.TargetFile.trim()
            : typeof args.AbsolutePath === 'string'
              ? args.AbsolutePath.trim()
              : undefined;
        const cmd =
          typeof args.CommandLine === 'string' ? truncateAndRedact(args.CommandLine, 160) : undefined;

        if (argCwd) {
          contexts.add(argCwd);
          cwd = argCwd;
        }
        if (targetFile) {
          touchedFiles.add(targetFile);
          if (!cwd && path.isAbsolute(targetFile)) {
            cwd = path.dirname(targetFile);
          }
        }
        turns.push({
          role: 'tool_call',
          ts,
          name,
          target: targetFile ?? cmd ?? argCwd,
        });
      }

      if (typeof rec.content === 'string' && rec.content.trim() && toolCalls.length === 0) {
        const clean = truncateAndRedact(rec.content);
        lastAssistantReply = clean;
        turns.push({ role: 'assistant', ts, text: clean });
      }
      return;
    }

    if (rec.type === 'TOOL_OUTPUT') {
      turns.push({
        role: 'tool_result',
        ts,
        is_error: rec.status === 'ERROR' || rec.status === 'FAILED',
        bytes_dropped: measureDroppedBytes(rec.content),
      });
    }
  });

  streamRes.nextCursor.meta_json = {
    ...streamRes.nextCursor.meta_json,
    contexts: [...contexts],
    provider: 'antigravity',
    session_id: sessionId,
    cwd,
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
      provider: 'antigravity',
      session_id: sessionId,
      cwd,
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

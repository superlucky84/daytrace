import crypto from 'node:crypto';
import type { DaytraceEvent, DaytraceEventInput } from './types.js';

function sha256Hex(parts: readonly (string | number | undefined)[]): string {
  const hash = crypto.createHash('sha256');
  for (const part of parts) {
    hash.update(String(part ?? ''));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Deterministic 24-hex event_id per DESIGN.md Section 2.1.
 * Notably excludes `ts` for `branch_seen` so periodic scans never emit duplicate events
 * while a branch stays at the same HEAD.
 */
export function computeEventId(input: DaytraceEventInput): string {
  const refs = input.refs ?? {};
  let keyParts: readonly (string | number | undefined)[];

  switch (input.kind) {
    case 'git_commit':
      keyParts = [input.kind, input.repo_id, refs.commit_sha ?? refs.head_sha ?? input.ts];
      break;
    case 'branch_seen':
      keyParts = [
        input.kind,
        input.machine_id,
        input.repo_id,
        input.branch ?? '',
        refs.head_sha ?? '',
      ];
      break;
    case 'branch_merged':
    case 'branch_deleted':
      keyParts = [
        input.kind,
        input.repo_id,
        input.branch ?? '',
        refs.last_head_sha ?? refs.head_sha ?? refs.merged_sha ?? '',
      ];
      break;
    case 'doc_touched':
      keyParts = [
        input.kind,
        input.repo_id,
        refs.rel_path ?? '',
        refs.content_hash ?? refs.mtime_bucket ?? input.ts,
      ];
      break;
    case 'agent_session':
      keyParts = [
        input.kind,
        refs.provider ?? '',
        refs.session_id ?? '',
        refs.turn_range ?? refs.end_offset ?? input.ts,
      ];
      break;
    case 'checkpoint':
      keyParts = [
        input.kind,
        input.machine_id,
        input.repo_id,
        input.ts,
        sha256Hex([input.summary]),
      ];
      break;
  }

  return sha256Hex(keyParts).slice(0, 24);
}

export function withEventId(input: DaytraceEventInput): DaytraceEvent {
  return {
    ...input,
    tags: Array.isArray(input.tags) ? [...new Set(input.tags)] : [],
    refs: input.refs ? { ...input.refs } : {},
    event_id: computeEventId(input),
  };
}

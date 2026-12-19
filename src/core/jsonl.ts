import { computeEventId } from './event-id.js';
import type { DaytraceEvent, EnvKind, EventKind } from './types.js';

export interface ParseJsonlResult {
  events: DaytraceEvent[];
  skippedLines: number;
}

const VALID_ENVS = new Set<EnvKind>(['local', 'cloud']);
const VALID_KINDS = new Set<EventKind>([
  'git_commit',
  'branch_seen',
  'branch_merged',
  'branch_deleted',
  'doc_touched',
  'agent_session',
  'checkpoint',
]);

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isValidEventObject(value: unknown): value is DaytraceEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.machine_id === 'string' &&
    typeof v.env === 'string' &&
    VALID_ENVS.has(v.env as EnvKind) &&
    typeof v.ts === 'string' &&
    typeof v.kind === 'string' &&
    VALID_KINDS.has(v.kind as EventKind) &&
    typeof v.repo_id === 'string' &&
    typeof v.summary === 'string'
  );
}

export function parseEventsJsonl(raw: string): ParseJsonlResult {
  const events: DaytraceEvent[] = [];
  let skippedLines = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isValidEventObject(parsed)) {
        skippedLines++;
        continue;
      }
      const refsObj =
        parsed.refs && typeof parsed.refs === 'object' && !Array.isArray(parsed.refs)
          ? { ...parsed.refs }
          : {};
      const normalized: DaytraceEvent = {
        ...parsed,
        tags: Array.isArray(parsed.tags) ? [...new Set(parsed.tags.map(String))] : [],
        refs: refsObj,
        event_id:
          typeof parsed.event_id === 'string' && parsed.event_id.trim()
            ? parsed.event_id.trim()
            : computeEventId({ ...parsed, refs: refsObj }),
      };
      events.push(normalized);
    } catch {
      skippedLines++;
    }
  }

  return { events, skippedLines };
}

export function mergeEventLists(
  existing: readonly DaytraceEvent[],
  incoming: readonly DaytraceEvent[],
): DaytraceEvent[] {
  const byId = new Map<string, DaytraceEvent>();
  for (const ev of existing) {
    byId.set(ev.event_id, ev);
  }
  for (const ev of incoming) {
    if (!byId.has(ev.event_id)) {
      byId.set(ev.event_id, ev);
    }
  }
  return [...byId.values()].sort((a, b) => {
    const tsCmp = cmpStr(a.ts, b.ts);
    return tsCmp !== 0 ? tsCmp : cmpStr(a.event_id, b.event_id);
  });
}

export function serializeEventsJsonl(events: readonly DaytraceEvent[]): string {
  if (events.length === 0) return '';
  return events.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
}

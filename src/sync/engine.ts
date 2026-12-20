import { resolveEffectivePolicy } from '../collectors/workspace.js';
import { ArchiveOutbox } from './outbox.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { parseEventsJsonl, serializeEventsJsonl, mergeEventLists } from '../core/jsonl.js';
import { mergeWorkstream, mergeWorkstreamCatalog } from '../core/merge.js';
import { redactUnknown } from '../core/redaction.js';
import type {
  WorkspaceRootConfig,
  DaytraceEvent,
  WorkstreamCatalog,
  SyncPolicy,
  SessionRef,
  OutboxItem,
} from '../core/types.js';
import type { DaytraceStore } from '../store/db.js';
import type { DistilledTranscript } from '../collectors/agents/distiller.js';
import { Remote } from './gh-api.js';

function archivePath(cache: string, ref: string) {
  if (!/^transcripts\/[\w.-]+\.json\.gz$/.test(ref)) throw new Error('Invalid transcript reference');
  return path.join(cache, path.basename(ref));
}

function decode(data: Buffer, session: SessionRef): DistilledTranscript {
  const value = JSON.parse(gunzipSync(data, { maxOutputLength: 32 * 1024 ** 2 }).toString());
  if (
    value.session_id !== session.session_id ||
    value.provider !== session.provider ||
    !Array.isArray(value.turns)
  )
    throw new Error('Transcript identity mismatch');
  return value;
}

export function showTranscript(store: DaytraceStore, cache: string, id: string, connect: () => Remote) {
  const ws = store.getWorkstream(id);
  const session = ws
    ? [...ws.sessions].sort((a, b) => (b.last_seen_at ?? 0) - (a.last_seen_at ?? 0))[0]
    : store
        .listWorkstreams(-1)
        .flatMap((w) => w.sessions)
        .find((s) => s.session_id === id);
  if (!session?.transcript_ref) throw new Error('No transcript reference for ' + id);
  const file = archivePath(cache, session.transcript_ref);
  if (fs.existsSync(file)) return decode(fs.readFileSync(file), session);
  const data = connect().read(session.transcript_ref)?.data;
  if (!data) throw new Error('Transcript unavailable (HTTP 404)');
  const value = decode(data, session);
  fs.mkdirSync(cache, { recursive: true });
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, data, { mode: 0o600 });
  fs.renameSync(temp, file);
  return value;
}

function parseEvents(data?: Buffer) {
  const result = parseEventsJsonl(data?.toString() ?? '');
  if (result.skippedLines) throw new Error('Malformed remote events; refusing overwrite');
  return result.events;
}

function stricter(a: SyncPolicy = 'full', b: SyncPolicy = 'full'): SyncPolicy {
  if (a === 'local-only' || b === 'local-only') return 'local-only';
  return a === 'full' && b === 'full' ? 'full' : 'summary-only';
}

function plan(
  store: DaytraceStore,
  machine: string,
  roots: WorkspaceRootConfig[],
  scope?: ReadonlySet<string>,
  skipAgents = false,
) {
  if (!/^[\w-][\w.-]*$/.test(machine)) throw new Error('Invalid machine ID');
  const policies = new Map(store.listRepoPolicies().map((r) => [r.repo_id, r.policy]));
  // A newly restricted root takes effect even before the next scan.
  const ordered = [...roots].sort((a, b) => b.path.length - a.path.length);
  for (const entry of store.listMachinePaths(machine)) {
    const root = ordered.find((r) => {
      const relative = path.relative(r.path, entry.local_path);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
    if (root)
      policies.set(entry.repo_id, stricter(policies.get(entry.repo_id), resolveEffectivePolicy(root)));
  }
  const events = store.getEvents().filter((e) => e.machine_id === machine);
  const restrictions = new Map<string, SyncPolicy>();
  const key = (s: Partial<SessionRef>) => JSON.stringify([s.provider, s.session_id]);
  for (const e of events) {
    if (!e.refs.session_id) continue;
    const k = key(e.refs);
    restrictions.set(k, stricter(restrictions.get(k), stricter(policies.get(e.repo_id), e.refs.sync_policy)));
  }
  const months = new Map<string, DaytraceEvent[]>();
  const archives = new Map<string, SessionRef>();
  for (const e of events) {
    if (scope && !scope.has(e.repo_id)) continue;
    if (skipAgents && e.kind === 'agent_session') continue;
    const policy = stricter(
      restrictions.get(key(e.refs)),
      stricter(policies.get(e.repo_id), e.refs.sync_policy),
    );
    if (policy === 'local-only') continue;
    const month = new Date(e.ts).toISOString().slice(0, 7);
    const file = 'events/' + machine + '/' + month + '.jsonl';
    const group = months.get(file) ?? [];
    const { transcript_ref, session_id, provider } = e.refs;
    if (policy === 'full' && transcript_ref && session_id && provider)
      archives.set(transcript_ref, { session_id, provider });
    group.push(
      redactUnknown(
        policy === 'full'
          ? e
          : {
              ...e,
              summary: e.summary.slice(0, 240),
              tags: [],
              refs: { provider, session_id, workstream_id: e.refs.workstream_id, sync_policy: policy },
            },
      ),
    );
    months.set(file, group);
  }

  const workstreams = store.listWorkstreams(-1).flatMap((w) => {
    const repos = [...w.repos, ...w.docs.map((d) => d.repo_id), ...w.branches.map((b) => b.repo_id)];
    if (skipAgents && w.sessions.length) return [];
    if (scope && (!repos.length || repos.some((id) => !scope.has(id)))) return [];
    let policy: SyncPolicy = 'full';
    for (const repo of repos) policy = stricter(policy, policies.get(repo));
    for (const s of w.sessions) policy = stricter(policy, restrictions.get(key(s)));
    if (policy === 'local-only') return [];
    return [
      redactUnknown(
        policy === 'full'
          ? w
          : {
              ...w,
              summary: w.summary.slice(0, 240),
              open_items: [],
              decisions: undefined,
              docs: [],
              tags: [],
              sessions: w.sessions.map(({ provider, session_id, last_seen_at }) => ({
                provider,
                session_id,
                last_seen_at,
              })),
            },
      ),
    ];
  });
  return { months, archives, workstreams };
}

export function sync(
  store: DaytraceStore,
  machine: string,
  cache: string,
  expected?: string,
  remote = new Remote(),
  now = new Date(),
  roots: WorkspaceRootConfig[] = [],
  scope?: ReadonlySet<string>,
  skipAgents = false,
) {
  const { months, archives, workstreams } = plan(store, machine, roots, scope, skipAgents);
  const catalog = 'workstreams.json';
  const pending = new Map<string, OutboxItem['kind']>();
  for (const file of months.keys()) pending.set(file, 'event');
  for (const file of archives.keys()) pending.set(file, 'transcript');
  if (workstreams.length) pending.set(catalog, 'workstream');
  // Queue references, never copies of sensitive data. Regenerate under current policy on retry.
  const prefix = 'sync:' + machine + ':';
  const outbox = new ArchiveOutbox(store, cache);
  const prior = new Map(store.listOutbox().map((i) => [i.id, i]));
  for (const id of prior.keys()) {
    if (!scope && id.startsWith(prefix) && !pending.has(id.slice(prefix.length))) {
      if (prior.get(id)?.kind === 'transcript') outbox.remove(id);
      store.removeOutbox(id);
    }
  }
  const queue = (file: string, kind: OutboxItem['kind'], error?: string) => {
    const id = prefix + file;
    store.enqueueOutbox({
      id,
      kind,
      payload_json: JSON.stringify({ file }),
      created_at: Date.now(),
      retry_count: (prior.get(id)?.retry_count ?? 0) + Number(Boolean(error)),
      last_error: error,
    });
  };
  for (const [file, kind] of pending) queue(file, kind);
  let writes = 0,
    pulled = 0;
  const done = (file: string, changed: boolean) => {
    if (changed) writes++;
    if (pending.get(file) === 'transcript') outbox.remove(prefix + file);
    store.removeOutbox(prefix + file);
    pending.delete(file);
  };
  try {
    const pinned = store.db.prepare("SELECT value FROM meta WHERE key='sync_repo'").get()?.value;
    if (typeof pinned === 'string' && expected && pinned.toLowerCase() !== expected.toLowerCase())
      throw new Error('Local database bound to ' + pinned + '. Use a separate DAYTRACE_HOME.');
    remote.connect(expected ?? (typeof pinned === 'string' ? pinned : undefined));
    store.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES ('sync_repo',?)").run(remote.repo);
    for (const [file, session] of archives) {
      const receipt = 'sent:' + remote.repo + ':' + file;
      const cached = archivePath(cache, file);
      const local = fs.existsSync(cached) ? cached : outbox.file(prefix + file);
      if (!fs.existsSync(local) && store.db.prepare('SELECT 1 FROM meta WHERE key=?').get(receipt)) {
        done(file, false);
        continue;
      }
      if (!fs.existsSync(local)) throw new Error('Missing local archive: ' + file);
      const value = decode(fs.readFileSync(local), session);
      const data = gzipSync(JSON.stringify(redactUnknown(value)));
      const digest = createHash('sha256').update(data).digest('hex');
      if (store.db.prepare('SELECT 1 FROM meta WHERE key=? AND value=?').get(receipt, digest)) {
        done(file, false);
        continue;
      }
      const changed = remote.update(file, (old) => {
        if (old && Date.parse(decode(old, session).updated_at) > Date.parse(value.updated_at)) return;
        return data;
      });
      store.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(receipt, digest);
      done(file, changed);
    }
    for (const [file, group] of months) {
      done(
        file,
        remote.update(file, (old) => {
          const merged = mergeEventLists(parseEvents(old), group);
          pulled += store.upsertEvents(merged).inserted;
          return Buffer.from(serializeEventsJsonl(merged));
        }),
      );
    }
    const machines = new Set(remote.machines());
    if (
      months.size &&
      remote.update('manifest.json', (old) => {
        const manifest = old ? JSON.parse(old.toString()) : { schema_version: 1, machines: [] };
        if (manifest.schema_version !== 1 || !Array.isArray(manifest.machines))
          throw new Error('Unsupported remote manifest');
        if (manifest.machines.includes(machine)) return;
        manifest.machines = [...new Set([...manifest.machines, machine])].sort();
        return Buffer.from(JSON.stringify(manifest));
      })
    )
      writes++;
    pulled += pullMonths(store, remote, machines, now, new Set(months.keys()));
    done(
      catalog,
      remote.update(catalog, (old) => {
        const previous: WorkstreamCatalog = old
          ? JSON.parse(old.toString())
          : { schema_version: 1, updated_at: 0, workstreams: [] };
        if (previous.schema_version !== 1 || !Array.isArray(previous.workstreams))
          throw new Error('Unsupported remote catalog');
        // Normalize set ordering on first publication as well as on subsequent merges.
        const merged = mergeWorkstreamCatalog(
          previous,
          workstreams.map((w) => mergeWorkstream(w, w)),
          previous.updated_at,
        );
        for (const w of previous.workstreams) store.upsertWorkstream(w);
        if (JSON.stringify(previous.workstreams) === JSON.stringify(merged.workstreams)) return;
        merged.updated_at = Math.max(now.getTime(), previous.updated_at);
        return Buffer.from(JSON.stringify(merged));
      }),
    );
    return { repo: remote.repo, writes, pulled, outbox: store.listOutbox().length };
  } catch (error) {
    const message = (remote.repo || expected || '<gh account>/daytrace-store') + ': ' + String(error);
    for (const [file, kind] of pending) {
      queue(file, kind, message);
      if (kind === 'transcript') outbox.preserve(prefix + file, archivePath(cache, file));
    }
    throw new Error(
      message +
        '; outbox=' +
        store.listOutbox().length +
        '. Check gh auth and repository access, then rerun daytrace sync.',
    );
  }
}

function pullMonths(
  store: DaytraceStore,
  remote: Remote,
  machines: Set<string>,
  now: Date,
  exclude: Set<string>,
) {
  let pulled = 0;
  for (const other of machines) {
    for (let i = 0; i < 3; i++) {
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
        .toISOString()
        .slice(0, 7);
      const file = 'events/' + other + '/' + month + '.jsonl';
      if (!exclude.has(file)) pulled += store.upsertEvents(parseEvents(remote.read(file)?.data)).inserted;
    }
  }
  return pulled;
}

// Bootstrap never sends existing local events or archives to a new environment.
export function pullContext(store: DaytraceStore, remote: Remote) {
  const raw = remote.read('workstreams.json');
  if (raw) {
    const catalog = JSON.parse(raw.data.toString()) as WorkstreamCatalog;
    if (catalog.schema_version !== 1 || !Array.isArray(catalog.workstreams))
      throw new Error('Unsupported remote catalog');
    for (const w of catalog.workstreams) store.upsertWorkstream(w);
  }
  return pullMonths(store, remote, new Set(remote.machines()), new Date(), new Set());
}

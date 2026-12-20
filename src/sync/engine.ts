import type { RelatedScope } from '../collectors/related.js';
import { effectivePolicies, stricter } from '../core/policy.js';
import { ArchiveOutbox } from './outbox.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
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
import { decode, resolveArchive } from './archive.js';
import { gitBlobSha, Remote } from './gh-api.js';
import { readPackageVersion } from '../core/version.js';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const MONTH_FILE = /^events\/([\w-][\w.-]*)\/(\d{4}-\d{2})\.jsonl$/;

function archivePath(cache: string, ref: string) {
  if (!/^transcripts\/[\w.-]+\.json\.gz$/.test(ref)) throw new Error('Invalid transcript reference');
  return path.join(cache, path.basename(ref));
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
  if (fs.existsSync(file)) {
    const value = decode(fs.readFileSync(file), session);
    store.db
      .prepare('INSERT OR REPLACE INTO meta VALUES (?,?)')
      .run('viewed:' + session.transcript_ref, String(Date.now()));
    return value;
  }
  const remote = connect();
  const raw = remote.read(session.transcript_ref)?.data;
  if (!raw) throw new Error('Transcript unavailable (HTTP 404)');
  const { data, value } = resolveArchive(remote, raw, session);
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

function plan(
  store: DaytraceStore,
  machine: string,
  roots: WorkspaceRootConfig[],
  scope?: ReadonlySet<string>,
  skipAgents = false,
  related?: RelatedScope,
) {
  if (!/^[\w-][\w.-]*$/.test(machine)) throw new Error('Invalid machine ID');
  const policies = effectivePolicies(store, machine, roots);
  const canLink = (id: string) =>
    policies.get(id) === 'full' && store.getRepoPolicy(id)?.profile === 'personal';
  const events = store.getEvents({ machine_id: machine });
  const restrictions = new Map<string, SyncPolicy>(
    store.db
      .prepare("SELECT key FROM meta WHERE key GLOB 'blocked:*'")
      .all()
      .map((r) => [String(r.key).slice(8), 'local-only']),
  );
  const key = (s: Partial<SessionRef>) => JSON.stringify([s.provider, s.session_id]);
  for (const e of events) {
    if (!e.refs.session_id) continue;
    const k = key(e.refs);
    restrictions.set(k, stricter(restrictions.get(k), stricter(policies.get(e.repo_id), e.refs.sync_policy)));
  }
  const checkpoints = new Map<string, DaytraceEvent[]>();
  const months = new Map<string, DaytraceEvent[]>();
  const archives = new Map<string, SessionRef>();
  for (const e of events) {
    if (scope && !scope.has(e.repo_id)) {
      if (!related?.repos.has(e.repo_id) || !canLink(e.repo_id) || e.refs.session_id || e.refs.transcript_ref)
        continue;
      if (!['git_commit', 'branch_seen', 'branch_merged', 'branch_deleted', 'doc_touched'].includes(e.kind))
        continue;
    }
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
    const wsId = e.refs.workstream_id;
    if (e.kind === 'checkpoint' && typeof wsId === 'string') {
      const notes = checkpoints.get(wsId) ?? [];
      notes.push(group[group.length - 1]!);
      checkpoints.set(wsId, notes);
    }
    months.set(file, group);
  }

  const workstreams = store.listWorkstreams(-1).flatMap((w) => {
    const repos = [...w.repos, ...w.docs.map((d) => d.repo_id), ...w.branches.map((b) => b.repo_id)];
    if (w.workstream_id.startsWith('ws-related-') && (w.sessions.length || !repos.every(canLink))) return [];
    if (skipAgents && w.sessions.length) {
      // Build a card only from independent evidence. The original summary and
      // title may both have been generated from private conversation turns.
      const notes = checkpoints.get(w.workstream_id) ?? [];
      if (!notes.length) return [];
      w = {
        ...w,
        title: notes[0]!.summary.slice(0, 80),
        summary: notes[0]!.summary,
        decisions: notes.map((n) => n.summary),
        last_activity_at: Date.parse(notes[0]!.ts),
        tags: ['checkpoint'],
        sessions: [],
        open_items: [],
        docs: [],
        branches: [],
        summary_rank: 2,
        summary_at: Date.parse(notes[0]!.ts),
        state_note: undefined,
        state_at: undefined,
        commits: undefined,
        files: undefined,
        prompts: undefined,
      };
    }
    if (scope && (!repos.length || repos.some((id) => !scope.has(id)))) {
      if (!related?.links.has(w.workstream_id) || !repos.every(id => scope.has(id) || related.repos.has(id)))
        return [];
    }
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
              // Prompts are conversation text and file paths stay inside the restricted boundary.
              files: undefined,
              prompts: undefined,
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
  related?: RelatedScope,
) {
  const { months, archives, workstreams } = plan(store, machine, roots, scope, skipAgents, related);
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
  // Keep unsent members of shared monthly files and the catalog across scoped retries.
  const members = new Map<string, string[]>();
  for (const [file, group] of months)
    members.set(
      file,
      group.map((e) => e.event_id),
    );
  members.set(
    catalog,
    workstreams.map((w) => w.workstream_id + (skipAgents ? ':filtered' : '')),
  );
  const outstanding = new Map<string, string[]>();
  for (const [file, current] of members) {
    const old = prior.get(prefix + file);
    if (!old || !scope) continue;
    const sent = new Set(current);
    const ids: string[] = JSON.parse(old.payload_json).members ?? ['legacy-full-sync'];
    outstanding.set(
      file,
      ids.filter(
        (id) => !sent.has(id) && !(!skipAgents && id.endsWith(':filtered') && sent.has(id.slice(0, -9))),
      ),
    );
  }
  const queue = (file: string, kind: OutboxItem['kind'], error?: string, remainingOnly = false) => {
    const id = prefix + file;
    store.enqueueOutbox({
      id,
      kind,
      payload_json: JSON.stringify({
        file,
        members: [...(outstanding.get(file) ?? []), ...(remainingOnly ? [] : (members.get(file) ?? []))],
      }),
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
    if (outstanding.get(file)?.length)
      queue(file, prior.get(prefix + file)!.kind, prior.get(prefix + file)!.last_error, true);
    else store.removeOutbox(prefix + file);
    pending.delete(file);
  };
  const meta = (key: string) => {
    const value = store.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
    return typeof value === 'string' ? value : undefined;
  };
  const put = (key: string, value: string) =>
    store.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(key, value);
  try {
    const pinned = store.db.prepare("SELECT value FROM meta WHERE key='sync_repo'").get()?.value;
    if (typeof pinned === 'string' && expected && pinned.toLowerCase() !== expected.toLowerCase())
      throw new Error('Local database bound to ' + pinned + '. Use a separate DAYTRACE_HOME.');
    remote.connect(expected ?? (typeof pinned === 'string' ? pinned : undefined));
    store.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES ('sync_repo',?)").run(remote.repo);
    // Receipts say what this database last sent; `pulled:` keys hold the blob SHA last
    // seen. With a tree listing an idle sync reads two trees and writes nothing.
    const sent = (file: string) => 'sent:' + remote.repo + ':' + file;
    const seen = (file: string) => 'pulled:' + remote.repo + ':' + file;
    const root = remote.tree();
    let listing: Map<string, string> | undefined;
    const eventsTree = root?.get('events');
    if (root && !eventsTree) listing = new Map();
    else if (eventsTree && eventsTree === meta(seen('events')) && meta(seen('events-listing')))
      listing = new Map(JSON.parse(meta(seen('events-listing'))!) as [string, string][]);
    else if (eventsTree) listing = remote.tree(eventsTree, 'events/');
    const version = readPackageVersion();
    for (const [file, session] of archives) {
      const receipt = sent(file);
      const cached = archivePath(cache, file);
      const local = fs.existsSync(cached) ? cached : outbox.file(prefix + file);
      if (!fs.existsSync(local) && store.db.prepare('SELECT 1 FROM meta WHERE key=?').get(receipt)) {
        done(file, false);
        continue;
      }
      if (!fs.existsSync(local)) throw new Error('Missing local archive: ' + file);
      // Skip re-encoding unchanged archives on every sync. A new version re-checks
      // them so improved redaction reaches the store.
      const stat = fs.statSync(local);
      const stamp = [version, stat.mtimeMs, stat.size, local].join(':');
      if (meta(receipt) && meta('sentstat:' + remote.repo + ':' + file) === stamp) {
        done(file, false);
        continue;
      }
      const value = decode(fs.readFileSync(local), session);
      const data = gzipSync(JSON.stringify(redactUnknown(value)));
      const digest = createHash('sha256').update(data).digest('hex');
      if (store.db.prepare('SELECT 1 FROM meta WHERE key=? AND value=?').get(receipt, digest)) {
        done(file, false);
        continue;
      }
      const changed = remote.update(file, (old) => {
        if (old) {
          const previous = resolveArchive(remote, old, session);
          if (
            previous.data.equals(data) ||
            Date.parse(previous.value.updated_at) > Date.parse(value.updated_at)
          )
            return;
        }
        return data;
      });
      put(receipt, digest);
      put('sentstat:' + remote.repo + ':' + file, stamp);
      done(file, changed);
    }
    for (const [file, group] of months) {
      const digest = sha256(JSON.stringify(group));
      // Only this machine writes its month files. Resend when the file is missing remotely.
      if (listing?.has(file) && meta(sent(file)) === digest) {
        done(file, false);
        continue;
      }
      let final: Buffer | undefined;
      const changed = remote.update(file, (old) => {
        const merged = mergeEventLists(parseEvents(old), group);
        pulled += store.upsertEvents(merged).inserted;
        final = Buffer.from(serializeEventsJsonl(merged));
        return final;
      });
      put(sent(file), digest);
      if (final) put(seen(file), gitBlobSha(final));
      done(file, changed);
    }
    const machines = listing ? new Set<string>() : new Set(remote.machines());
    const manifestKnown = !!root?.has('manifest.json') && meta(sent('manifest.json')) === machine;
    if (
      months.size &&
      !manifestKnown &&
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
    if (months.size) put(sent('manifest.json'), machine);
    if (listing) {
      pulled += pullListed(store, remote, listing, now, new Set(months.keys()), meta, (file, sha) =>
        put(seen(file), sha),
      );
      if (eventsTree) {
        put(seen('events'), eventsTree);
        put(seen('events-listing'), JSON.stringify([...listing]));
      }
    } else pulled += pullMonths(store, remote, machines, now, new Set(months.keys()));
    const catalogDigest = sha256(JSON.stringify(workstreams));
    const remoteCatalog = root?.get(catalog);
    if (root && remoteCatalog === meta(seen(catalog)) && meta(sent(catalog)) === catalogDigest) {
      done(catalog, false);
    } else {
      let final: Buffer | undefined;
      const changed = remote.update(catalog, (old) => {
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
        final = old;
        if (JSON.stringify(previous.workstreams) === JSON.stringify(merged.workstreams)) return;
        merged.updated_at = Math.max(now.getTime(), previous.updated_at);
        final = Buffer.from(JSON.stringify(merged));
        return final;
      });
      put(sent(catalog), catalogDigest);
      if (final) put(seen(catalog), gitBlobSha(final));
      done(catalog, changed);
    }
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

function recentMonths(now: Date) {
  return new Set(
    [0, 1, 2].map((i) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7),
    ),
  );
}

// Read only month files whose blob changed since the last pull.
function pullListed(
  store: DaytraceStore,
  remote: Remote,
  listing: Map<string, string>,
  now: Date,
  exclude: Set<string>,
  meta: (key: string) => string | undefined,
  mark: (file: string, sha: string) => void,
) {
  const window = recentMonths(now);
  let pulled = 0;
  for (const [file, sha] of listing) {
    const month = MONTH_FILE.exec(file)?.[2];
    if (!month || !window.has(month) || exclude.has(file)) continue;
    if (meta('pulled:' + remote.repo + ':' + file) === sha) continue;
    pulled += store.upsertEvents(parseEvents(remote.blob(sha))).inserted;
    mark(file, sha);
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

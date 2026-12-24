import type { RelatedScope } from '../collectors/related.js';
import { effectivePolicies, stricter } from '../core/policy.js';
import { ArchiveOutbox } from './outbox.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { StoreError } from '../core/crypto.js';
import { KEY_HELP } from '../core/keychain.js';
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
import { decode, digest as digestOf, resolveArchive, unpackCopy } from './archive.js';
import { Remote } from './gh-api.js';
import { CATALOG, HEADER, MANIFEST, openVault, type Vault } from './vault.js';
import { readPackageVersion } from '../core/version.js';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const MONTH_FILE = /^events\/[0-9a-f]{16}\/(\d{4}-\d{2})\.enc$/;

/** A sync that kept its pending work locally. `code` is set for key and store problems. */
export class SyncError extends Error {
  constructor(
    message: string,
    public code: string | undefined,
    public outbox: number,
  ) {
    super(message);
  }
}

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
    const value = decode(unpackCopy(fs.readFileSync(file)), session);
    store.db
      .prepare('INSERT OR REPLACE INTO meta VALUES (?,?)')
      .run('viewed:' + session.transcript_ref, String(Date.now()));
    return value;
  }
  const value = fetchTranscript(store, openVault(connect()), file, session.transcript_ref, session);
  if (!value) throw new Error('Transcript unavailable (HTTP 404)');
  return value;
}

/** Decrypt one stored conversation into the local cache and index. Undefined when the store has no copy. */
function fetchTranscript(
  store: DaytraceStore,
  vault: Vault,
  file: string,
  ref: string,
  session: SessionRef,
) {
  const raw = vault.read(vault.transcriptPath(ref));
  if (!raw) return undefined;
  const { data, value } = resolveArchive(vault, raw, session);
  // Before the file exists, so an interrupted restore is fetched again, not left unsearchable.
  store.indexTranscript(value);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, gzipSync(data), { mode: 0o600 });
  fs.renameSync(temp, file);
  return value;
}

/**
 * Restore the conversations of the last `days` days after a sync, for a new or
 * reinstalled computer. Copies that already exist locally are left alone.
 */
export function pullTranscripts(
  store: DaytraceStore,
  cache: string,
  remote: Remote,
  days: number,
  now = Date.now(),
) {
  const since = now - days * 86_400_000;
  const wanted = new Map<string, SessionRef>();
  for (const ws of store.listWorkstreams(-1))
    for (const session of ws.sessions)
      if (session.transcript_ref && (session.last_seen_at ?? ws.last_activity_at) >= since)
        wanted.set(session.transcript_ref, session);
  const result = { days, restored: 0, present: 0, missing: 0 };
  let vault: Vault | undefined;
  for (const [ref, session] of wanted) {
    const file = archivePath(cache, ref);
    if (fs.existsSync(file)) result.present++;
    else if (fetchTranscript(store, (vault ??= openVault(remote)), file, ref, session)) result.restored++;
    else result.missing++;
  }
  return result;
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
  const known = effectivePolicies(store, machine, roots);
  // Cards from other computers may name repositories never scanned here; host rules cover them too.
  const policyOf = (id: string) => known.get(id) ?? store.hostPolicy(id);
  const canLink = (id: string) => known.get(id) === 'full' && store.getRepoPolicy(id)?.profile === 'personal';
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
    restrictions.set(k, stricter(restrictions.get(k), stricter(policyOf(e.repo_id), e.refs.sync_policy)));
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
      stricter(policyOf(e.repo_id), e.refs.sync_policy),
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
    for (const repo of repos) policy = stricter(policy, policyOf(repo));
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
  // Logical names stay local, in outbox IDs and `sent:` receipts. The vault maps them to stored paths.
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
  // Receipts say what this database last sent; `pulled:` keys hold the blob SHA last
  // seen. With a tree listing an idle sync reads two trees and writes nothing.
  const sent = (file: string) => 'sent:' + remote.repo + ':' + file;
  const seen = (file: string) => 'pulled:' + remote.repo + ':' + file;
  let current: Vault | undefined;
  try {
    const pinned = store.db.prepare("SELECT value FROM meta WHERE key='sync_repo'").get()?.value;
    if (typeof pinned === 'string' && expected && pinned.toLowerCase() !== expected.toLowerCase())
      throw new Error('Local database bound to ' + pinned + '. Use a separate DAYTRACE_HOME.');
    const target = expected ?? (typeof pinned === 'string' ? pinned : undefined);
    // Without a key there is nothing to send, so do not even contact GitHub.
    if (target) remote.key(target);
    remote.connect(target);
    store.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES ('sync_repo',?)").run(remote.repo);
    const root = remote.tree();
    const known = meta(seen(HEADER));
    const vault = (current = openVault(remote, { root, verified: known }));
    if (vault.empty || (vault.receipt && vault.receipt !== known))
      forgetReceipts(store, remote.repo, (ref) =>
        [archivePath(cache, ref), outbox.file(prefix + ref)].some((copy) => fs.existsSync(copy)),
      );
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
      const value = decode(unpackCopy(fs.readFileSync(local)), session);
      const data = Buffer.from(JSON.stringify(redactUnknown(value)));
      const digest = digestOf(data);
      if (store.db.prepare('SELECT 1 FROM meta WHERE key=? AND value=?').get(receipt, digest)) {
        done(file, false);
        continue;
      }
      const { changed } = vault.update(vault.transcriptPath(file), (old) => {
        if (old) {
          const previous = resolveArchive(vault, old, session);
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
    const own = new Set<string>();
    for (const [file, group] of months) {
      const digest = sha256(JSON.stringify(group));
      const stored = vault.eventsPath(machine, file.slice(-13, -6));
      own.add(stored);
      // Only this machine writes its month files. Resend when the file is missing remotely.
      if (listing?.has(stored) && meta(sent(file)) === digest) {
        done(file, false);
        continue;
      }
      const { changed, sha } = vault.update(stored, (old) => {
        const merged = mergeEventLists(parseEvents(old), group);
        pulled += store.upsertEvents(merged).inserted;
        return Buffer.from(serializeEventsJsonl(merged));
      });
      put(sent(file), digest);
      if (sha) put(seen(stored), sha);
      done(file, changed);
    }
    const machines = listing ? new Set<string>() : new Set(remote.machines());
    const manifestKnown = !!root?.has(MANIFEST) && meta(sent('manifest.json')) === machine;
    if (
      months.size &&
      !manifestKnown &&
      vault.update(MANIFEST, (old) => {
        const manifest = old ? JSON.parse(old.toString()) : { schema_version: 1, machines: [] };
        if (manifest.schema_version !== 1 || !Array.isArray(manifest.machines))
          throw new Error('Unsupported remote manifest');
        if (manifest.machines.includes(machine)) return;
        manifest.machines = [...new Set([...manifest.machines, machine])].sort();
        return Buffer.from(JSON.stringify(manifest));
      }).changed
    )
      writes++;
    if (months.size) put(sent('manifest.json'), machine);
    if (listing) {
      pulled += pullListed(store, vault, listing, now, own, meta, (file, sha) => put(seen(file), sha));
      if (eventsTree) {
        put(seen('events'), eventsTree);
        put(seen('events-listing'), JSON.stringify([...listing]));
      }
    } else pulled += pullMonths(store, vault, machines, now, own);
    const catalogDigest = sha256(JSON.stringify(workstreams));
    const remoteCatalog = root?.get(CATALOG);
    if (root && remoteCatalog === meta(seen(CATALOG)) && meta(sent(catalog)) === catalogDigest) {
      done(catalog, false);
    } else {
      const { changed, sha } = vault.update(CATALOG, (old) => {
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
      });
      put(sent(catalog), catalogDigest);
      if (sha) put(seen(CATALOG), sha);
      done(catalog, changed);
    }
    if (vault.receipt) put(seen(HEADER), vault.receipt);
    return { repo: remote.repo, writes, pulled, outbox: store.listOutbox().length };
  } catch (error) {
    // Receipts written so far belong to this store, so the next run may continue from them.
    if (current?.receipt) put(seen(HEADER), current.receipt);
    const code = error instanceof StoreError ? error.code : undefined;
    const message =
      (remote.repo || expected || '<gh account>/daytrace-store') +
      ': ' +
      (code ? (error as Error).message : String(error));
    for (const [file, kind] of pending) {
      queue(file, kind, message);
      if (kind === 'transcript') outbox.preserve(prefix + file, archivePath(cache, file));
    }
    const waiting = store.listOutbox().length;
    throw new SyncError(
      message +
        '; outbox=' +
        waiting +
        (code
          ? '. Pending work stays on this computer and uploads after the key or store is fixed.' +
            (message.includes(KEY_HELP) ? '' : ' Check it with: daytrace key verify')
          : '. Check gh auth and repository access, then rerun daytrace sync.'),
      code,
      waiting,
    );
  }
}

/**
 * A new store knows nothing of what this database sent to an earlier store with the
 * same name. Drop those receipts so everything is checked and sent again, except for
 * conversations whose local copy is gone: they can no longer be sent.
 */
function forgetReceipts(store: DaytraceStore, repo: string, hasCopy: (ref: string) => boolean) {
  const drop = store.db.prepare('DELETE FROM meta WHERE key=?');
  for (const kind of ['sent:', 'sentstat:', 'pulled:', 'archived:']) {
    const prefix = kind + repo + ':';
    for (const row of store.db.prepare('SELECT key FROM meta WHERE substr(key,1,?)=?').all(prefix.length, prefix)) {
      const file = String(row.key).slice(prefix.length);
      if (kind === 'sent:' && file.startsWith('transcripts/') && !hasCopy(file)) continue;
      drop.run(String(row.key));
    }
  }
}

function pullMonths(
  store: DaytraceStore,
  vault: Vault,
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
      const file = 'events/' + other + '/' + month + '.enc';
      if (!exclude.has(file)) pulled += store.upsertEvents(parseEvents(vault.read(file))).inserted;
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
  vault: Vault,
  listing: Map<string, string>,
  now: Date,
  exclude: Set<string>,
  meta: (key: string) => string | undefined,
  mark: (file: string, sha: string) => void,
) {
  const window = recentMonths(now);
  let pulled = 0;
  for (const [file, sha] of listing) {
    const month = MONTH_FILE.exec(file)?.[1];
    if (!month || !window.has(month) || exclude.has(file)) continue;
    if (meta('pulled:' + vault.remote.repo + ':' + file) === sha) continue;
    pulled += store.upsertEvents(parseEvents(vault.blob(file, sha))).inserted;
    mark(file, sha);
  }
  return pulled;
}

// Bootstrap never sends existing local events or archives to a new environment.
export function pullContext(store: DaytraceStore, remote: Remote, vault = openVault(remote)) {
  const raw = vault.read(CATALOG);
  if (raw) {
    const catalog = JSON.parse(raw.toString()) as WorkstreamCatalog;
    if (catalog.schema_version !== 1 || !Array.isArray(catalog.workstreams))
      throw new Error('Unsupported remote catalog');
    for (const w of catalog.workstreams) store.upsertWorkstream(w);
  }
  return pullMonths(store, vault, new Set(remote.machines()), new Date(), new Set());
}

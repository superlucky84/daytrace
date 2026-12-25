import fs from 'node:fs';
import { redactText } from './core/redaction.js';
import path from 'node:path';
import type { DaytracePaths } from './core/paths.js';
import { MiB, pageBytes } from './storage.js';
import type { RetentionConfig, SessionRef } from './core/types.js';
import { FTS_COLUMNS, type DaytraceStore } from './store/db.js';
import { archiveRemote, digest, resolveArchive, unpackCopy } from './sync/archive.js';
import type { Remote } from './sync/gh-api.js';
import { openVault, type Vault } from './sync/vault.js';

const day = 86400000;
function size(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.size : 0;
}
function usage(dir: string) {
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith('.json.gz'))
    : [];
  return { files: files.length, bytes: files.reduce((n, f) => n + size(path.join(dir, f.name)), 0) };
}
export function diskUsage(paths: DaytracePaths) {
  const cache = usage(paths.transcriptCacheDir),
    outbox = usage(paths.outboxDir);
  const database_bytes = ['', '-wal', '-shm'].reduce((n, s) => n + size(paths.dbPath + s), 0);
  return { database_bytes, cache, outbox, total_bytes: database_bytes + cache.bytes + outbox.bytes };
}
export function stats(store: DaytraceStore, paths: DaytracePaths, now = Date.now()) {
  const count = (sql: string, ...args: string[]) =>
    Number(store.db.prepare('SELECT count(*) AS n FROM ' + sql).get(...args)?.n);
  const since = (days: number) => new Date(now - days * day).toISOString();
  return {
    ...diskUsage(paths),
    pending: count('outbox'),
    workstreams: count('workstreams'),
    events: count('events'),
    events_last_30d: count('events WHERE ts>=?', since(30)),
    events_previous_30d: count('events WHERE ts>=? AND ts<?', since(60), since(30)),
  };
}

export function compact(store: DaytraceStore) {
  const columns = FTS_COLUMNS;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    store.db.exec(`DELETE FROM workstreams_fts;
 INSERT INTO workstreams_fts(${columns}) SELECT ${columns} FROM workstreams;
 INSERT INTO workstreams_fts(workstreams_fts) VALUES('optimize');
 INSERT INTO transcript_turns_fts(transcript_turns_fts) VALUES('rebuild');
 INSERT INTO transcript_turns_fts(transcript_turns_fts) VALUES('optimize'); COMMIT`);
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
  store.db.exec('PRAGMA optimize; VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
}

function meta(store: DaytraceStore, key: string) {
  return store.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
}
function put(store: DaytraceStore, key: string, value: string) {
  store.db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key, value);
}

/** A damaged local copy counts as different, so it is never evicted as if it were safely stored. */
function sameContent(file: string, json: Buffer) {
  try {
    return unpackCopy(fs.readFileSync(file)).equals(json);
  } catch {
    return false;
  }
}

export function retain(
  store: DaytraceStore,
  cache: string,
  remote: Remote,
  expected: string | undefined,
  action: 'gc' | 'archive',
  dryRun: boolean,
  now = Date.now(),
  scheduled = false,
  config: RetentionConfig = {},
) {
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 2);
  const expiry = action === 'gc' ? now - (config.transcript_cache_days ?? 90) * day : cutoff.getTime();
  const target = action === 'gc' && config.max_local_size_mb ? config.max_local_size_mb * MiB : undefined;
  const home = store.dbPath === ':memory:' ? cache : path.dirname(store.dbPath);
  let files = target ? usage(cache).bytes + usage(path.join(home, 'outbox')).bytes : 0;
  const pressure = target !== undefined && pageBytes(store) + files > target;
  // A restored or active conversation gets at least one day, even above the target.
  const limit = pressure ? now - day : expiry;
  const ages = new Map<string, number>();
  const refs = new Map<string, SessionRef>(),
    protectedRefs = new Set<string>();
  for (const ws of store.listWorkstreams(-1)) {
    const restricted = !ws.repos.length || ws.repos.some((id) => store.getRepoPolicy(id)?.policy !== 'full');
    for (const s of ws.sessions) {
      const ref = s.transcript_ref;
      if (!ref || !/^transcripts\/[\w.-]+\.json\.gz$/.test(ref)) continue;
      const previous = refs.get(ref);
      if (
        restricted ||
        store.blockedSession(s.provider, s.session_id) ||
        (s.last_seen_at ?? 0) > limit ||
        (previous && (previous.session_id !== s.session_id || previous.provider !== s.provider))
      )
        protectedRefs.add(ref);
      if (pressure) ages.set(ref, Math.max(ages.get(ref) ?? 0, s.last_seen_at ?? 0));
      refs.set(ref, s);
    }
  }
  const queued = store.db.prepare('SELECT 1 FROM outbox WHERE substr(id,-length(?))=? LIMIT 1');
  const batch = store.db.prepare('SELECT 1 FROM summary_batches WHERE ref=? LIMIT 1');
  const pending = (ref: string) =>
    queued.get(':' + ref, ':' + ref) || batch.get(ref) || meta(store, 'summary:' + ref) !== undefined;
  const recent = (ref: string) => Number(meta(store, 'viewed:' + ref) ?? 0) > limit;
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  let checked = 0,
    eligible = 0,
    changed = 0,
    bytes = 0;
  const cursor = 'maintenance:cursor:' + (pressure ? 'budget' : action);
  let nextCursor: string | undefined;
  const keys = [...refs.keys()].sort();
  if (pressure) {
    for (const ref of keys) {
      const stat = fs.lstatSync(path.join(cache, path.basename(ref)), { throwIfNoEntry: false });
      ages.set(ref, Math.max(ages.get(ref)!, stat?.mtimeMs ?? 0, Number(meta(store, 'viewed:' + ref) ?? 0)));
    }
    keys.sort((a, b) => ages.get(a)! - ages.get(b)!);
  }
  const last = scheduled ? String(meta(store, cursor) ?? '') : '';
  const start = Math.max(
    0,
    pressure ? (keys.indexOf(last) + 1) % (keys.length || 1) : keys.findIndex((k) => k > last),
  );
  const pinned = meta(store, 'sync_repo');
  let vault: Vault | undefined;
  for (const ref of keys.slice(start).concat(keys.slice(0, start))) {
    if (scheduled && checked >= 25) break;
    if (protectedRefs.has(ref) || pending(ref)) {
      skip('protected');
      continue;
    }
    const session = refs.get(ref)!;
    const file = path.join(cache, path.basename(ref));
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) {
      skip('unsafe');
      continue;
    }
    if (action === 'gc' && (!stat || stat.mtimeMs > limit || recent(ref))) {
      skip('absent_or_recent');
      continue;
    }
    // Stop early evictions once the live pages and remaining files fit. A preview
    // counts only file savings because SQLite page reclamation depends on the deletes.
    if (pressure && ages.get(ref)! > expiry && pageBytes(store, true) + files <= target!) break;
    const archivedKey = 'archived:' + (expected ?? pinned) + ':' + ref;
    const revision = String(session.last_seen_at ?? 0);
    if (scheduled && action === 'archive' && meta(store, archivedKey) === revision) {
      skip('archived');
      continue;
    }
    if (!vault) {
      if (typeof pinned === 'string' && expected && expected.toLowerCase() !== pinned.toLowerCase())
        throw new Error('Local database bound to ' + pinned);
      if (!expected && typeof pinned !== 'string')
        throw new Error('Configure a private store before maintenance');
      remote.connect(expected ?? String(pinned));
      vault = openVault(remote);
    }
    checked++;
    nextCursor = ref;
    const raw = vault.read(vault.transcriptPath(ref));
    if (!raw) {
      skip('missing');
      continue;
    }
    const source = resolveArchive(vault, raw, session);
    if (action === 'archive' && source.archived) {
      if (!dryRun) put(store, archivedKey, revision);
      skip('archived');
      continue;
    }
    if (Date.parse(source.value.updated_at) > limit) {
      skip('recent');
      continue;
    }
    if (stat && !sameContent(file, source.data)) {
      skip('different');
      continue;
    }
    if (pending(ref)) {
      skip('protected');
      continue;
    }
    eligible++;
    bytes += source.data.length;
    if (dryRun) {
      if (pressure) files -= stat!.size;
      continue;
    }
    if (action === 'archive') {
      if (!archiveRemote(vault, ref, session, raw)) {
        skip('conflict');
        continue;
      }
      put(store, archivedKey, revision);
    } else {
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (
        !current?.isFile() ||
        current.ino !== stat?.ino ||
        current.mtimeMs !== stat.mtimeMs ||
        recent(ref)
      ) {
        skip('conflict');
        continue;
      }
      put(store, 'sent:' + remote.repo + ':' + ref, digest(source.data));
      fs.unlinkSync(file);
      if (pressure) files -= current.size;
      store.dropTranscript(session.provider, session.session_id);
    }
    changed++;
  }
  // Physically return reusable pages when necessary. Never delete the DB or pending data.
  const vacuum = pressure && !dryRun && pageBytes(store) + files > target! &&
    (changed > 0 || pageBytes(store, true) < pageBytes(store));
  if (vacuum) store.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
  // Retry the same batch on failure or a concurrent edit.
  if (scheduled && !dryRun && nextCursor && !skipped.conflict) put(store, cursor, nextCursor);
  return { action, dry_run: dryRun, checked, eligible, bytes, changed, skipped,
    ...(target ? { pressure, vacuum, target_bytes: target } : {}) };
}

export function dailyMaintenance(
  store: DaytraceStore,
  cache: string,
  remote: Remote,
  expected?: string,
  now = Date.now(),
  config: RetentionConfig = {},
  gcOnly = false,
) {
  // Share a lease across schedulers and agents without holding SQLite open
  // in a write transaction during network requests. Expire after a crash.
  const lease = String(now + 30 * 60_000);
  const acquired = store.db
    .prepare(
      `INSERT INTO meta VALUES ('maintenance:lease',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(meta.value AS INTEGER)<=?`,
    )
    .run(lease, now);
  if (!acquired.changes) return;
  try {
    const results: Array<ReturnType<typeof retain> | { action: string; changed?: number; error?: string }> =
      [];
    const month = new Date(now).toISOString().slice(0, 7);
    for (const action of ['archive', 'gc', 'compact'] as const) {
      if (gcOnly && action !== 'gc') continue;
      const key = 'maintenance:last:' + action;
      const last = meta(store, key);
      if (
        action === 'compact'
          ? last === month
          : Number(last ?? meta(store, 'maintenance:last') ?? 0) > now - day
      )
        continue;
      try {
        if (action === 'compact') {
          compact(store);
          put(store, key, month);
          results.push({ action, changed: 1 });
        } else {
          const result = retain(store, cache, remote, expected, action, false, now, true, config);
          if (!result.skipped.conflict) put(store, key, String(now));
          results.push(result);
        }
      } catch (error) {
        results.push({ action, error: redactText(String(error)) });
      }
    }
    return results.length ? results : undefined;
  } finally {
    store.db.prepare("DELETE FROM meta WHERE key='maintenance:lease' AND value=?").run(lease);
  }
}

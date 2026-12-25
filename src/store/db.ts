import type { CloneRecord, SyncPolicy, WorkspaceProfile, WorkspaceRootConfig } from '../core/types.js';
import { effectivePolicies, hostPolicy, NO_HOST_RULES, stricter, type HostRules } from '../core/policy.js';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mergeWorkstream } from '../core/merge.js';
import type {
  DaytraceEvent,
  MachinePathRecord,
  OutboxItem,
  RepoPolicyRecord,
  ScanCursorRecord,
  SearchResult,
  Workstream,
} from '../core/types.js';
import type { DistilledTranscript } from '../collectors/agents/distiller.js';
import { searchWorkstreams, type SearchOptions } from './search.js';
import { dropTranscript, hasTranscript, indexTranscript, TURNS_SQL } from './turns.js';

export interface UpsertEventsResult {
  inserted: number;
  skipped: number;
}

export interface EventQueryFilter {
  repo_id?: string;
  machine_id?: string;
  kind?: string;
  since_ts?: string;
  limit?: number;
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS storage_samples (
    source TEXT NOT NULL,
    day INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    PRIMARY KEY (source, day)
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY,
    machine_id TEXT NOT NULL,
    env TEXT NOT NULL,
    ts TEXT NOT NULL,
    kind TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    branch TEXT,
    summary TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    refs_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_repo_ts ON events(repo_id, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC);

  CREATE TABLE IF NOT EXISTS workstreams (
    workstream_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    tags_text TEXT NOT NULL,
    repos_text TEXT NOT NULL,
    branches_text TEXT NOT NULL,
    docs_text TEXT NOT NULL,
    last_activity_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    context_text TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_workstreams_activity ON workstreams(last_activity_at DESC);

  CREATE TABLE IF NOT EXISTS summary_batches(seq INTEGER PRIMARY KEY AUTOINCREMENT,ref TEXT NOT NULL,turns TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS batch_ref ON summary_batches(ref,seq);
  CREATE TABLE IF NOT EXISTS session_links(
    provider TEXT, session_id TEXT, workstream_id TEXT,
    PRIMARY KEY(provider,session_id)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS workstreams_fts USING fts5(
    workstream_id UNINDEXED,
    title,
    summary,
    tags_text,
    repos_text,
    branches_text,
    docs_text,
    context_text,
    tokenize='trigram'
  );

  CREATE TABLE IF NOT EXISTS machine_paths (
    machine_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    local_path TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (machine_id, repo_id)
  );

  CREATE TABLE IF NOT EXISTS repo_clones (
    machine_id TEXT NOT NULL,
    repo_id TEXT NOT NULL,
    local_path TEXT NOT NULL,
    profile TEXT NOT NULL,
    policy TEXT NOT NULL,
    pinned TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (machine_id, repo_id, local_path)
  );

  CREATE TABLE IF NOT EXISTS repo_policies (
    repo_id TEXT PRIMARY KEY,
    profile TEXT NOT NULL,
    policy TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS scan_cursors (
    file_path TEXT PRIMARY KEY,
    inode TEXT NOT NULL,
    byte_offset INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    meta_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_outbox_created ON outbox(created_at ASC);
`;

export const FTS_COLUMNS =
  'workstream_id,title,summary,tags_text,repos_text,branches_text,docs_text,context_text';

function workstreamIndexFields(ws: Workstream): {
  tagsText: string;
  reposText: string;
  branchesText: string;
  docsText: string;
  contextText: string;
} {
  return {
    tagsText: [...ws.tags, ...(ws.decisions ?? []), ...ws.open_items].join(' '),
    reposText: ws.repos.join(' '),
    branchesText: ws.branches.map((b) => b.name).join(' '),
    docsText: ws.docs.map((d) => d.rel_path).join(' '),
    contextText: [
      ws.state_note ?? '',
      ...(ws.commits ?? []).map((c) => c.subject),
      ...(ws.files ?? []).map((f) => f.path),
      ...(ws.prompts ?? []).map((p) => p.text),
    ]
      .filter(Boolean)
      .join(' '),
  };
}

export class DaytraceStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(
    dbPath: string = ':memory:',
    private readonly hostRules: HostRules = NO_HOST_RULES,
  ) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA_SQL + TURNS_SQL);
    if (!this.db.prepare("SELECT 1 FROM meta WHERE key='links_v1'").get()) {
      this.db.exec(`INSERT OR IGNORE INTO session_links
        SELECT json_extract(s.value,'$.provider'),json_extract(s.value,'$.session_id'),w.workstream_id
        FROM workstreams w,json_each(w.payload_json,'$.sessions') s ORDER BY w.last_activity_at DESC;
        INSERT OR IGNORE INTO meta VALUES('links_v1','1');`);
    }
    if (!this.db.prepare("SELECT 1 FROM meta WHERE key='clones_v1'").get()) {
      // Older databases know one clone per repository. Its policy must outlive a scan of another clone.
      this.db.exec(`INSERT OR IGNORE INTO repo_clones
        SELECT m.machine_id,m.repo_id,m.local_path,p.profile,p.policy,NULL,m.updated_at
        FROM machine_paths m JOIN repo_policies p ON p.repo_id=m.repo_id;
        INSERT OR IGNORE INTO meta VALUES('clones_v1','1');`);
    }
    this.db.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')`).run();
    this.migrateContextIndex();
  }

  /**
   * Version 2 indexes commit subjects, file paths and prompts, and older databases rebuild
   * once. Version 3 adds the conversation index, which the next scan fills from the cache.
   */
  private migrateContextIndex() {
    const version = this.db.prepare("SELECT value FROM meta WHERE key='fts_schema'").get()?.value;
    if (version === '3') return;
    if (version === '2') {
      this.db.exec("INSERT OR REPLACE INTO meta VALUES ('fts_schema','3')");
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns = this.db.prepare('PRAGMA table_info(workstreams)').all().map((c) => String(c.name));
      if (!columns.includes('context_text'))
        this.db.exec("ALTER TABLE workstreams ADD COLUMN context_text TEXT NOT NULL DEFAULT ''");
      const update = this.db.prepare('UPDATE workstreams SET context_text=? WHERE workstream_id=?');
      for (const row of this.db.prepare('SELECT workstream_id,payload_json FROM workstreams').all())
        update.run(
          workstreamIndexFields(JSON.parse(String(row.payload_json)) as Workstream).contextText,
          String(row.workstream_id),
        );
      this.db.exec(`DROP TABLE IF EXISTS workstreams_fts;
        CREATE VIRTUAL TABLE workstreams_fts USING fts5(
          workstream_id UNINDEXED, title, summary, tags_text, repos_text, branches_text, docs_text,
          context_text, tokenize='trigram');
        INSERT INTO workstreams_fts(${FTS_COLUMNS}) SELECT ${FTS_COLUMNS} FROM workstreams;
        INSERT OR REPLACE INTO meta VALUES ('fts_schema','3');
        COMMIT`);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  upsertEvents(events: readonly DaytraceEvent[]): UpsertEventsResult {
    if (events.length === 0) return { inserted: 0, skipped: 0 };

    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO events (
        event_id, machine_id, env, ts, kind, repo_id, branch, summary, tags_json, refs_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let inserted = 0;
    let skipped = 0;
    this.db.exec('SAVEPOINT write_item');
    try {
      for (const ev of events) {
        const res = stmt.run(
          ev.event_id,
          ev.machine_id,
          ev.env,
          ev.ts,
          ev.kind,
          ev.repo_id,
          ev.branch ?? null,
          ev.summary,
          JSON.stringify(ev.tags ?? []),
          JSON.stringify(ev.refs ?? {}),
        );
        if (Number(res.changes) > 0) inserted++;
        else skipped++;
      }
      this.db.exec('RELEASE write_item');
    } catch (err) {
      this.db.exec('ROLLBACK TO write_item; RELEASE write_item');
      throw err;
    }

    return { inserted, skipped };
  }

  getEvents(filter: EventQueryFilter = {}): DaytraceEvent[] {
    const conds: string[] = [];
    const params: (string | number)[] = [];

    if (filter.repo_id) {
      conds.push('repo_id = ?');
      params.push(filter.repo_id);
    }
    if (filter.machine_id) {
      conds.push('machine_id = ?');
      params.push(filter.machine_id);
    }
    if (filter.kind) {
      conds.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.since_ts) {
      conds.push('ts >= ?');
      params.push(filter.since_ts);
    }

    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const limitClause = filter.limit !== undefined ? 'LIMIT ?' : '';
    if (filter.limit !== undefined) params.push(filter.limit);

    const rows = this.db
      .prepare(`SELECT * FROM events ${where} ORDER BY ts DESC, event_id ASC ${limitClause}`)
      .all(...params) as unknown as Array<{
      event_id: string;
      machine_id: string;
      env: 'local' | 'cloud';
      ts: string;
      kind: DaytraceEvent['kind'];
      repo_id: string;
      branch: string | null;
      summary: string;
      tags_json: string;
      refs_json: string;
    }>;

    return rows.map((r) => ({
      event_id: r.event_id,
      machine_id: r.machine_id,
      env: r.env,
      ts: r.ts,
      kind: r.kind,
      repo_id: r.repo_id,
      branch: r.branch ?? undefined,
      summary: r.summary,
      tags: JSON.parse(r.tags_json) as string[],
      refs: JSON.parse(r.refs_json) as DaytraceEvent['refs'],
    }));
  }

  getWorkstream(workstreamId: string): Workstream | null {
    const row = this.db
      .prepare('SELECT payload_json FROM workstreams WHERE workstream_id = ?')
      .get(workstreamId) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as Workstream) : null;
  }

  upsertWorkstream(incoming: Workstream): Workstream {
    this.db.exec('SAVEPOINT write_item');
    try {
      const existing = this.getWorkstream(incoming.workstream_id);
      // Normalize the first write too, so a later no-op merge stores identical JSON.
      const merged = mergeWorkstream(existing ?? incoming, incoming);
      const mergedJson = JSON.stringify(merged);
      if (existing && JSON.stringify(existing) === mergedJson) {
        this.db.exec('RELEASE write_item');
        return merged;
      }

      const link = this.db.prepare('INSERT OR REPLACE INTO session_links VALUES(?,?,?)');
      for (const session of merged.sessions)
        link.run(session.provider, session.session_id, merged.workstream_id);
      const idx = workstreamIndexFields(merged);
      this.db
        .prepare(
          `
          INSERT INTO workstreams (
            workstream_id, title, status, summary,
            tags_text, repos_text, branches_text, docs_text,
            last_activity_at, payload_json, context_text
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workstream_id) DO UPDATE SET
            title = excluded.title,
            status = excluded.status,
            summary = excluded.summary,
            tags_text = excluded.tags_text,
            repos_text = excluded.repos_text,
            branches_text = excluded.branches_text,
            docs_text = excluded.docs_text,
            last_activity_at = excluded.last_activity_at,
            payload_json = excluded.payload_json,
            context_text = excluded.context_text
        `,
        )
        .run(
          merged.workstream_id,
          merged.title,
          merged.status,
          merged.summary,
          idx.tagsText,
          idx.reposText,
          idx.branchesText,
          idx.docsText,
          merged.last_activity_at,
          mergedJson,
          idx.contextText,
        );

      this.db.prepare('DELETE FROM workstreams_fts WHERE workstream_id = ?').run(merged.workstream_id);

      this.db
        .prepare(
          `
          INSERT INTO workstreams_fts (${FTS_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          merged.workstream_id,
          merged.title,
          merged.summary,
          idx.tagsText,
          idx.reposText,
          idx.branchesText,
          idx.docsText,
          idx.contextText,
        );

      this.db.exec('RELEASE write_item');
      return merged;
    } catch (err) {
      this.db.exec('ROLLBACK TO write_item; RELEASE write_item');
      throw err;
    }
  }

  blockedSession(provider: string, id: string) {
    return !!this.db
      .prepare('SELECT 1 FROM meta WHERE key=?')
      .get('blocked:' + JSON.stringify([provider, id]));
  }

  sessionWorkstream(provider: string, id: string) {
    const row = this.db
      .prepare('SELECT workstream_id FROM session_links WHERE provider=? AND session_id=?')
      .get(provider, id);
    return row ? this.getWorkstream(String(row.workstream_id)) : null;
  }

  filteredWorkstreams(since: number, active: boolean, repo?: string) {
    const query = active ? "status='active'" : 'last_activity_at>=?';
    const whereRepo = repo
      ? " AND EXISTS (SELECT 1 FROM json_each(payload_json,'$.repos') WHERE value=?)"
      : '';
    return this.db
      .prepare(
        'SELECT payload_json FROM workstreams WHERE ' + query + whereRepo + ' ORDER BY last_activity_at DESC',
      )
      .all(...(active ? [] : [since]), ...(repo ? [repo] : []))
      .map((r) => JSON.parse(String(r.payload_json)) as Workstream);
  }

  private policies?: Map<string, SyncPolicy>;
  applyPolicies(machine: string, roots: readonly WorkspaceRootConfig[]) {
    this.policies = effectivePolicies(this, machine, roots);
  }

  listWorkstreams(limit: number = 50): Workstream[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM workstreams ORDER BY last_activity_at DESC LIMIT ?')
      .all(limit) as unknown as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as Workstream);
  }

  search(rawQuery: string, options?: SearchOptions): SearchResult[] {
    return searchWorkstreams(this.db, rawQuery, options);
  }

  /** Make a conversation searchable. Call it whenever its local copy is written. */
  indexTranscript(transcript: DistilledTranscript): void {
    indexTranscript(this.db, transcript);
  }

  hasTranscript(provider: string, sessionId: string): boolean {
    return hasTranscript(this.db, provider, sessionId);
  }

  /** Call it whenever the local copy of a conversation is evicted. */
  dropTranscript(provider: string, sessionId: string): void {
    dropTranscript(this.db, provider, sessionId);
  }

  setMachinePath(record: MachinePathRecord): void {
    this.db
      .prepare(
        `
        INSERT INTO machine_paths (machine_id, repo_id, local_path, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(machine_id, repo_id) DO UPDATE SET
          local_path = excluded.local_path,
          updated_at = excluded.updated_at
      `,
      )
      .run(record.machine_id, record.repo_id, record.local_path, record.updated_at);
  }

  resolveMachinePath(machineId: string, repoId: string): string | null {
    const row = this.db
      .prepare('SELECT local_path FROM machine_paths WHERE machine_id = ? AND repo_id = ?')
      .get(machineId, repoId) as { local_path: string } | undefined;
    return row ? row.local_path : null;
  }

  listMachinePaths(machineId?: string): MachinePathRecord[] {
    const rows = machineId
      ? (this.db
          .prepare('SELECT * FROM machine_paths WHERE machine_id = ? ORDER BY repo_id ASC')
          .all(machineId) as unknown as MachinePathRecord[])
      : (this.db
          .prepare('SELECT * FROM machine_paths ORDER BY machine_id ASC, repo_id ASC')
          .all() as unknown as MachinePathRecord[]);
    return rows;
  }

  /** Every known clone on a machine, most recently scanned first. */
  listClones(machineId: string): MachinePathRecord[] {
    return this.db
      .prepare(
        `SELECT machine_id, repo_id, local_path, updated_at FROM repo_clones WHERE machine_id = :machine
         UNION
         SELECT machine_id, repo_id, local_path, updated_at FROM machine_paths m
         WHERE machine_id = :machine AND NOT EXISTS (
           SELECT 1 FROM repo_clones c
           WHERE c.machine_id = m.machine_id AND c.repo_id = m.repo_id AND c.local_path = m.local_path)
         ORDER BY updated_at DESC, local_path`,
      )
      .all({ machine: machineId }) as unknown as MachinePathRecord[];
  }

  /** Clones still on disk. A folder reused by another repository counts for the newer one only. */
  clonesOnDisk(machineId: string): MachinePathRecord[] {
    const seen = new Set<string>();
    return this.listClones(machineId).filter((clone) => {
      if (seen.has(clone.local_path)) return false;
      seen.add(clone.local_path);
      return fs.existsSync(clone.local_path);
    });
  }

  /**
   * Record one clone and set the repository policy to the strictest of all its clones, so a
   * full clone never relaxes a restricted one, whatever the scan order (RQ-24).
   */
  recordClone(clone: CloneRecord): void {
    const { machine_id, repo_id, local_path, updated_at } = clone;
    const old = this.db
      .prepare('SELECT pinned FROM repo_clones WHERE machine_id=? AND repo_id=? AND local_path=?')
      .get(machine_id, repo_id, local_path) as { pinned: SyncPolicy | null } | undefined;
    const pinned = stricter(old?.pinned ?? undefined, clone.pinned);
    this.db
      .prepare('INSERT OR REPLACE INTO repo_clones VALUES (?,?,?,?,?,?,?)')
      .run(machine_id, repo_id, local_path, clone.profile, clone.policy, pinned === 'full' ? null : pinned, updated_at);
    this.setMachinePath({ machine_id, repo_id, local_path, updated_at });
    const clones = this.db
      .prepare('SELECT profile, policy, pinned FROM repo_clones WHERE repo_id = ?')
      .all(repo_id) as unknown as { profile: WorkspaceProfile; policy: SyncPolicy; pinned: SyncPolicy | null }[];
    const record: RepoPolicyRecord = {
      repo_id,
      profile: clones.some((c) => c.profile === 'work') ? 'work' : 'personal',
      policy: clones.map((c) => stricter(c.policy, c.pinned ?? undefined)).reduce((a, b) => stricter(a, b)),
      updated_at,
    };
    this.writeRepoPolicy(record);
  }

  /** Forget clones whose folder is gone, unless they restrict their repository. */
  forgetMissingClones(machineId: string): void {
    const drop = this.db.prepare(
      `DELETE FROM repo_clones WHERE machine_id=? AND repo_id=? AND local_path=?
       AND policy='full' AND profile='personal' AND pinned IS NULL`,
    );
    for (const { repo_id, local_path } of this.listClones(machineId))
      if (!fs.existsSync(local_path)) drop.run(machineId, repo_id, local_path);
  }

  /**
   * --force-policy: drop earlier flags and the restrictions of clones that are gone or no longer
   * registered. Clones in a registered folder get that folder's current policy.
   */
  releasePolicies(
    machineId: string,
    repoIds: ReadonlySet<string>,
    registered: (localPath: string) => SyncPolicy | undefined,
  ): void {
    for (const { repo_id, local_path } of this.listClones(machineId)) {
      if (!repoIds.has(repo_id)) continue;
      const policy = fs.existsSync(local_path) ? registered(local_path) : undefined;
      if (policy)
        this.db
          .prepare('UPDATE repo_clones SET policy=?, pinned=NULL WHERE machine_id=? AND repo_id=? AND local_path=?')
          .run(policy, machineId, repo_id, local_path);
      else
        this.db
          .prepare('DELETE FROM repo_clones WHERE machine_id=? AND repo_id=? AND local_path=?')
          .run(machineId, repo_id, local_path);
    }
  }

  /** The policy a remote host rule sets, if any. */
  hostPolicy(repoId: string): SyncPolicy | undefined {
    return hostPolicy(this.hostRules, repoId);
  }

  /** Never relaxes what is recorded. `recordClone` recomputes the policy from every clone. */
  setRepoPolicy(record: RepoPolicyRecord): void {
    const old = this.db.prepare('SELECT * FROM repo_policies WHERE repo_id = ?').get(record.repo_id) as
      | RepoPolicyRecord
      | undefined;
    this.writeRepoPolicy({
      ...record,
      policy: stricter(old?.policy, record.policy),
      profile: old?.profile === 'work' ? 'work' : record.profile,
    });
  }

  private writeRepoPolicy(record: RepoPolicyRecord): void {
    this.db
      .prepare(
        `
        INSERT INTO repo_policies (repo_id, profile, policy, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(repo_id) DO UPDATE SET
          profile = excluded.profile,
          policy = excluded.policy,
          updated_at = excluded.updated_at
      `,
      )
      .run(record.repo_id, record.profile, record.policy, record.updated_at);
  }

  getRepoPolicy(repoId: string): RepoPolicyRecord | null {
    const row = this.db.prepare('SELECT * FROM repo_policies WHERE repo_id = ?').get(repoId) as
      | RepoPolicyRecord
      | undefined;
    if (!row) return null;
    return { ...row, policy: stricter(stricter(this.policies?.get(repoId), row.policy), this.hostPolicy(repoId)) };
  }

  listRepoPolicies(): RepoPolicyRecord[] {
    return this.db
      .prepare('SELECT * FROM repo_policies ORDER BY repo_id ASC')
      .all() as unknown as RepoPolicyRecord[];
  }

  getScanCursor(filePath: string): ScanCursorRecord | null {
    const row = this.db.prepare('SELECT * FROM scan_cursors WHERE file_path = ?').get(filePath) as
      | {
          file_path: string;
          inode: string;
          byte_offset: number;
          mtime_ms: number;
          meta_json: string;
        }
      | undefined;
    if (!row) return null;
    return {
      file_path: row.file_path,
      inode: row.inode,
      byte_offset: Number(row.byte_offset),
      mtime_ms: Number(row.mtime_ms),
      meta_json: JSON.parse(row.meta_json) as Record<string, unknown>,
    };
  }

  setScanCursor(cursor: ScanCursorRecord): void {
    this.db
      .prepare(
        `
        INSERT INTO scan_cursors (file_path, inode, byte_offset, mtime_ms, meta_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(file_path) DO UPDATE SET
          inode = excluded.inode,
          byte_offset = excluded.byte_offset,
          mtime_ms = excluded.mtime_ms,
          meta_json = excluded.meta_json
      `,
      )
      .run(
        cursor.file_path,
        cursor.inode,
        cursor.byte_offset,
        cursor.mtime_ms,
        JSON.stringify(cursor.meta_json ?? {}),
      );
  }

  enqueueOutbox(item: OutboxItem): void {
    this.db
      .prepare(
        `
        INSERT INTO outbox (id, kind, payload_json, created_at, retry_count, last_error)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          payload_json = excluded.payload_json,
          retry_count = excluded.retry_count,
          last_error = excluded.last_error
      `,
      )
      .run(item.id, item.kind, item.payload_json, item.created_at, item.retry_count, item.last_error ?? null);
  }

  listOutbox(): OutboxItem[] {
    const rows = this.db.prepare('SELECT * FROM outbox ORDER BY created_at ASC').all() as unknown as Array<{
      id: string;
      kind: OutboxItem['kind'];
      payload_json: string;
      created_at: number;
      retry_count: number;
      last_error: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      payload_json: r.payload_json,
      created_at: Number(r.created_at),
      retry_count: Number(r.retry_count),
      last_error: r.last_error ?? undefined,
    }));
  }

  removeOutbox(id: string): boolean {
    const res = this.db.prepare('DELETE FROM outbox WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }
}

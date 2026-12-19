import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface WmuxSessionEnrichment {
  tower_name: string;
  alias?: string;
}

export function defaultWmuxDbPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const custom = env.WMUX_DB_PATH?.trim();
  if (custom) return path.resolve(custom);
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'wmux', 'wmux.db');
  }
  return path.join(homeDir, '.local', 'share', 'wmux', 'wmux.db');
}

/**
 * Optionally reads wmux's local SQLite DB in strict read-only mode to enrich sessions
 * with tower name and alias metadata (RQ-06).
 * Always returns an empty map without error when wmux is absent or schema differs.
 */
export function loadWmuxEnrichmentMap(
  dbPath: string = defaultWmuxDbPath(),
): Map<string, WmuxSessionEnrichment> {
  const result = new Map<string, WmuxSessionEnrichment>();
  if (!dbPath || !fs.existsSync(dbPath)) return result;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as Array<{ name: string }>;
    const tableNames = new Set(tables.map((t) => t.name));

    // Support both canonical wmux schema (controllers/memberships) and simple towers/sessions schema
    if (tableNames.has('controllers') && tableNames.has('memberships')) {
      const rows = db
        .prepare(`
          SELECT
            m.native_conversation_id AS session_id,
            m.alias AS alias,
            c.name AS tower_name
          FROM memberships m
          JOIN controllers c ON c.id = m.controller_id
          WHERE m.native_conversation_id IS NOT NULL AND m.native_conversation_id != ''
        `)
        .all() as Array<{ session_id: string; alias?: string; tower_name: string }>;
      for (const r of rows) {
        if (r.session_id && r.tower_name) {
          result.set(r.session_id, {
            tower_name: r.tower_name,
            alias: r.alias || undefined,
          });
        }
      }
    } else if (tableNames.has('towers') && tableNames.has('sessions')) {
      const rows = db
        .prepare(`
          SELECT
            s.session_id AS session_id,
            s.alias AS alias,
            t.name AS tower_name
          FROM sessions s
          JOIN towers t ON t.id = s.tower_id
          WHERE s.session_id IS NOT NULL AND s.session_id != ''
        `)
        .all() as Array<{ session_id: string; alias?: string; tower_name: string }>;
      for (const r of rows) {
        if (r.session_id && r.tower_name) {
          result.set(r.session_id, {
            tower_name: r.tower_name,
            alias: r.alias || undefined,
          });
        }
      }
    }
  } catch {
    // Non-fatal: wmux enrichment is strictly optional (RQ-06)
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }

  return result;
}

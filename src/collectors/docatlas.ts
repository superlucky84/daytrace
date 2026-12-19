import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DocKind, DocLink } from '../core/types.js';

export interface ScannedDocFile {
  rel_path: string;
  kind: DocKind;
  mtime_ms: number;
  content_hash: string;
  is_canonical: boolean;
}

const CANONICAL_DOC_NAMES = new Set([
  'REQUIREMENTS.md',
  'DESIGN.md',
  'IMPLEMENT.md',
  'MANUAL_TEST_CHECKLIST.md',
]);

const MAX_HASH_BYTES = 2 * 1024 * 1024;

function sha256FilePrefix(filePath: string, fileSize: number): string {
  const hash = crypto.createHash('sha256');
  if (fileSize <= MAX_HASH_BYTES) {
    hash.update(fs.readFileSync(filePath));
  } else {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      hash.update(buf.subarray(0, bytesRead));
      hash.update(`:size=${fileSize}`);
    } finally {
      fs.closeSync(fd);
    }
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Directly scans the repository filesystem for both shared docs (`docs/**\/*.md`)
 * and git-ignored private docatlas docs (`.docatlas/private/**\/*.md`).
 * Never follows symlinks and never modifies any file.
 */
export function scanDocatlasDocs(
  repoPath: string,
  options: { maxDepth?: number } = {},
): ScannedDocFile[] {
  const maxDepth = options.maxDepth ?? 6;
  const results: ScannedDocFile[] = [];

  const walk = (relDir: string, kind: DocKind, depth: number): void => {
    const absDir = path.join(repoPath, relDir);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absDir);
    } catch {
      return;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const nextRel = path.posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          walk(nextRel, kind, depth + 1);
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const absFile = path.join(repoPath, nextRel);
        try {
          const fstat = fs.lstatSync(absFile);
          if (fstat.isSymbolicLink() || !fstat.isFile()) continue;
          results.push({
            rel_path: nextRel,
            kind,
            mtime_ms: Math.floor(fstat.mtimeMs),
            content_hash: sha256FilePrefix(absFile, fstat.size),
            is_canonical: CANONICAL_DOC_NAMES.has(entry.name),
          });
        } catch {
          // Skip unreadable files safely
        }
      }
    }
  };

  walk('docs', 'shared', 0);
  walk('.docatlas/private', 'private', 0);

  return results.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
}

export function toDocLinks(repoId: string, scanned: readonly ScannedDocFile[]): DocLink[] {
  return scanned.map((d) => ({
    repo_id: repoId,
    rel_path: d.rel_path,
    kind: d.kind,
    mtime_ms: d.mtime_ms,
  }));
}

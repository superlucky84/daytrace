import { createHmac, hkdfSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { seal, unseal } from '../../src/core/crypto.js';
import { TEST_KEY } from './env.js';

// In-process syncs resolve this key first, so no test asks the login Keychain.
process.env.DAYTRACE_KEY = TEST_KEY;

type Files = Map<string, Buffer>;

/**
 * Reads a fake store the way DESIGN 10.1 and 10.2 describe it. Names are computed
 * here from the documented scheme, not with src, so a format change fails tests.
 */
export function codec(recoveryKey = TEST_KEY) {
  const master = Buffer.from(recoveryKey.slice(5), 'base64url');
  const sub = (use: string) => Buffer.from(hkdfSync('sha256', master, '', 'daytrace-v2-' + use, 32));
  const enc = sub('enc');
  const name = (label: string, size: number) =>
    createHmac('sha256', sub('path')).update(label).digest('hex').slice(0, size);
  /** Stored path of a logical name such as `events/MACHINE/2026-01.jsonl`. */
  const at = (logical: string) => {
    if (logical === 'workstreams.json') return 'catalog.enc';
    if (logical === 'manifest.json') return 'manifest.enc';
    const event = /^events\/(.+)\/(\d{4}-\d{2})\.jsonl$/.exec(logical);
    if (event) return 'events/' + name('machine:' + event[1], 16) + '/' + event[2] + '.enc';
    if (logical.startsWith('transcripts/')) return 'blobs/' + name('transcript:' + logical, 32) + '.enc';
    return logical;
  };
  const sealAt = (stored: string, text: string) => seal(enc, stored, Buffer.from(text));
  const openAt = (stored: string, data: Buffer) => unseal(enc, stored, data).toString();
  return {
    at,
    sealAt,
    openAt,
    put: (files: Files, logical: string, text: string) => files.set(at(logical), sealAt(at(logical), text)),
    text: (files: Files, logical: string) => openAt(at(logical), files.get(at(logical))!),
    /** Everything the store holds, decrypted, with its stored paths. */
    all: (files: Files) =>
      [...files].map(([file, data]) => file + '\n' + (file === 'store.json' ? data : openAt(file, data))).join('\n'),
  };
}

/** Load a filesystem-backed fake store. */
export function readTree(root: string): Files {
  const files: Files = new Map();
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      files.set(path.relative(root, file), fs.readFileSync(file));
    }
  return files;
}

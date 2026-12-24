import fs from 'node:fs';
import path from 'node:path';
import type { DaytraceStore } from '../store/db.js';
import type { MachinePathRecord } from './types.js';

/**
 * `process.cwd()` is physical, while a registered folder may be reached through a symbolic link.
 * For a deleted file, the part that still exists is resolved.
 */
export function physical(target: string): string {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync(absolute);
  } catch {
    const parent = path.dirname(absolute);
    return parent === absolute ? absolute : path.join(physical(parent), path.basename(absolute));
  }
}

export function contains(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/** The deepest scanned clone holding `dir` on this machine. */
export function repoAt(store: DaytraceStore, machine: string, dir = process.cwd()): MachinePathRecord | undefined {
  const target = physical(dir);
  return store
    .listClones(machine)
    .sort((a, b) => b.local_path.length - a.local_path.length)
    .find((entry) => contains(physical(entry.local_path), target));
}

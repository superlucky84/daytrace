import fs from 'node:fs';
import path from 'node:path';
import type { DaytraceStore } from '../store/db.js';
import type { MachinePathRecord } from './types.js';

/** `process.cwd()` is physical, while a registered folder may be reached through a symbolic link. */
export function physical(target: string) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function contains(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/** The deepest scanned repository holding `dir` on this machine. */
export function repoAt(store: DaytraceStore, machine: string, dir = process.cwd()): MachinePathRecord | undefined {
  const target = physical(dir);
  return store
    .listMachinePaths(machine)
    .sort((a, b) => b.local_path.length - a.local_path.length)
    .find((entry) => contains(physical(entry.local_path), target));
}

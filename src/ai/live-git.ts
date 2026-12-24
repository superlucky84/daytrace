import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Read-only Git for lookups: no lock files, and a slow repository never holds up the answer. */
export function git(cwd: string, args: readonly string[], timeout = 900): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.quotePath=false', ...args],
      { cwd, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

export async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await run(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface Head {
  sha: string;
  at: number;
  subject: string;
}

export interface CloneState {
  dir: string;
  /** Undefined when Git could not list the branches. */
  heads?: Map<string, Head>;
  current?: string;
  /** Uncommitted paths of the checked-out branch. Undefined when unknown. */
  changed?: string[];
}

/** `git status --porcelain=v2 --branch -z`: the checked-out branch and every uncommitted path. */
export function parseStatus(raw: string): { current?: string; changed: string[] } {
  const parts = raw.split('\0');
  const changed: string[] = [];
  let current: string | undefined;
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]!;
    const after = (fields: number) => line.split(' ').slice(fields).join(' ');
    if (line.startsWith('# branch.head ')) current = line.slice(14) === '(detached)' ? undefined : line.slice(14);
    else if (line.startsWith('1 ')) changed.push(after(8));
    else if (line.startsWith('2 ')) {
      changed.push(after(9));
      i++; // the old name follows as its own field
    } else if (line.startsWith('u ')) changed.push(after(10));
    else if (line.startsWith('? ')) changed.push(line.slice(2));
  }
  return { current, changed };
}

/**
 * Branch names and commits straight from the ref files. Starting a process per clone is most of
 * the cost of a lookup. Undefined for anything but plain ref files, so the caller asks Git.
 */
export function readHeads(dir: string): Map<string, string> | undefined {
  const prefix = 'refs/heads/';
  try {
    let common = path.join(dir, '.git');
    if (fs.statSync(common).isFile()) {
      const link = /^gitdir: (.+)$/m.exec(fs.readFileSync(common, 'utf8'));
      if (!link) return undefined;
      common = path.resolve(dir, link[1]!);
      const shared = path.join(common, 'commondir');
      if (fs.existsSync(shared)) common = path.resolve(common, fs.readFileSync(shared, 'utf8').trim());
    }
    if (fs.existsSync(path.join(common, 'reftable'))) return undefined;
    const heads = new Map<string, string>();
    const packed = path.join(common, 'packed-refs');
    if (fs.existsSync(packed))
      for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
        const [sha = '', name = ''] = line.split(' ');
        if (name.startsWith(prefix)) heads.set(name.slice(prefix.length), sha);
      }
    // A loose file is newer than the packed entry of the same name.
    const loose = path.join(common, prefix);
    for (const entry of fs.readdirSync(loose, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name.endsWith('.lock')) continue;
      const file = path.join(entry.parentPath, entry.name);
      heads.set(path.relative(loose, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8').trim());
    }
    return [...heads.values()].every((sha) => /^[0-9a-f]{40,64}$/.test(sha)) ? heads : undefined;
  } catch {
    return undefined;
  }
}

/** `known` describes a commit the last scan has seen; with all of them known, Git lists nothing. */
export async function inspectClone(
  dir: string,
  known: (branch: string, sha: string) => Head | undefined = () => undefined,
): Promise<CloneState> {
  const status = git(dir, ['status', '--porcelain=v2', '--branch', '-z']);
  const stored = [...(readHeads(dir) ?? [])].map(([name, sha]) => [name, known(name, sha)] as const);
  const heads =
    stored.length && stored.every(([, head]) => head) ? new Map(stored as [string, Head][]) : await listHeads(dir);
  const state = await status;
  return { dir, heads, ...(state === undefined ? {} : parseStatus(state)) };
}

async function listHeads(dir: string): Promise<Map<string, Head> | undefined> {
  const refs = await git(dir, [
    'for-each-ref',
    '--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)%09%(contents:subject)',
    'refs/heads',
  ]);
  return refs === undefined
    ? undefined
    : new Map(
        refs
          .split('\n')
          .filter(Boolean)
          .map((line): [string, Head] => {
            const [name = '', sha = '', at = '0', ...subject] = line.split('\t');
            return [name, { sha, at: Number(at) * 1000, subject: subject.join('\t') }];
          }),
      );
}

/** When uncommitted work last changed. */
export function newestChange(dir: string, files: readonly string[]) {
  let newest = 0;
  for (const file of files.slice(0, 200)) {
    const stat = fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false });
    if (stat) newest = Math.max(newest, stat.mtimeMs);
  }
  return Math.round(newest);
}

/** When each branch was last switched to or from, according to the reflog. */
export async function lastCheckouts(dir: string): Promise<Map<string, number>> {
  const raw = await git(dir, ['log', '-g', '-n', '300', '--date=unix', '--format=%gd%x09%gs', 'HEAD', '--']);
  const times = new Map<string, number>();
  for (const line of raw?.split('\n') ?? []) {
    const match = /@\{(\d+)\}\tcheckout: moving from (\S+) to (\S+)$/.exec(line);
    for (const name of match ? [match[2]!, match[3]!] : [])
      if (!times.has(name)) times.set(name, Number(match![1]) * 1000);
  }
  return times;
}

/** Local time, the way the user remembers it. */
export function localTime(ms: number) {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** `shop`, `demo/shop` and the full ID all name `github.com/demo/shop`. */
export const namesRepo = (repoId: string, wanted: string | undefined) =>
  !wanted || repoId === wanted || repoId.endsWith('/' + wanted) || (repoId.startsWith('local:') && repoId.endsWith(':' + wanted));

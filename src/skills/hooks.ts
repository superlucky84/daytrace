import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDaytraceHome } from '../core/paths.js';
import { packageRoot, readPackageVersion } from '../core/version.js';

/** Marks the Claude Code hook entries daytrace owns. Other entries are never touched. */
export const HOOK_MARKER = '# daytrace-hook';
const HOOK_EVENTS = { Stop: 'stop', SessionEnd: 'session-end' } as const;
const LOG_LIMIT = 1024 * 1024;
const STALE_LOCK_MS = 30 * 60_000;
const MAX_ROUNDS = 5;

function currentCli() {
  const argv = process.argv[1] ? fs.realpathSync(process.argv[1]) : '';
  if (argv.endsWith(path.join('bin', 'daytrace.js'))) return argv;
  const root = packageRoot();
  if (!root) throw new Error('Cannot locate the daytrace CLI');
  return path.join(root, 'bin', 'daytrace.js');
}

/**
 * A CLI path that survives npx cache eviction, shared by launchd and hooks.
 * The dependency-free package is copied once per version into DAYTRACE_HOME.
 */
export function stableCli(home = resolveDaytraceHome()) {
  const cli = currentCli();
  if (!cli.includes(path.sep + '_npx' + path.sep)) return cli;
  const dest = path.join(home, 'runtime', readPackageVersion());
  const target = path.join(dest, 'bin', 'daytrace.js');
  if (fs.existsSync(target)) return target;
  const pkg = path.dirname(path.dirname(cli));
  const temp = dest + '.' + randomUUID();
  fs.mkdirSync(temp, { recursive: true, mode: 0o700 });
  for (const item of ['package.json', 'bin', 'dist'])
    fs.cpSync(path.join(pkg, item), path.join(temp, item), { recursive: true });
  try {
    fs.renameSync(temp, dest);
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    if (!fs.existsSync(target)) throw error;
  }
  return target;
}

export function claudeSettingsPath() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export function hookCommand(event: string, home = resolveDaytraceHome(), cli = stableCli(home)) {
  return `DAYTRACE_HOME=${quote(home)} ${quote(process.execPath)} ${quote(cli)} hook ${event} ${HOOK_MARKER}`;
}

type HookGroup = { matcher?: string; hooks?: { type?: string; command?: string }[] };

function readSettings(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Expected a JSON object in ' + file);
  return parsed;
}

const ours = (command?: string) => typeof command === 'string' && command.includes(HOOK_MARKER);

/**
 * Merge the Stop and SessionEnd hooks into Claude Code's user settings. Repeated
 * runs keep one entry per event. Invalid JSON is reported and left untouched.
 */
export function installClaudeHooks(home = resolveDaytraceHome()) {
  const file = claudeSettingsPath();
  let settings: Record<string, unknown>;
  try {
    settings = readSettings(file);
  } catch (error) {
    return { installed: false, file, warning: 'Left Claude Code settings unchanged: ' + String(error) };
  }
  const cli = stableCli(home);
  const hooks = (
    settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks) ? settings.hooks : {}
  ) as Record<string, HookGroup[]>;
  for (const [name, event] of Object.entries(HOOK_EVENTS)) {
    const groups = (Array.isArray(hooks[name]) ? hooks[name] : [])
      .map((group) => ({
        ...group,
        hooks: Array.isArray(group?.hooks) ? group.hooks.filter((h) => !ours(h?.command)) : group?.hooks,
      }))
      .filter((group) => !Array.isArray(group.hooks) || group.hooks.length);
    groups.push({ hooks: [{ type: 'command', command: hookCommand(event, home, cli), timeout: 10 } as never] });
    hooks[name] = groups;
  }
  settings.hooks = hooks;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(settings, null, 2) + '\n', { mode, flag: 'wx' });
  fs.renameSync(temp, file);
  return { installed: true, file, events: Object.keys(HOOK_EVENTS) };
}

export function hookStatus() {
  const file = claudeSettingsPath();
  try {
    const hooks = readSettings(file).hooks as Record<string, HookGroup[]> | undefined;
    const events = Object.keys(HOOK_EVENTS).filter((name) =>
      (Array.isArray(hooks?.[name]) ? hooks[name] : []).some((group) =>
        (group?.hooks ?? []).some((h) => ours(h?.command)),
      ),
    );
    return { file, events };
  } catch (error) {
    return { file, events: [], error: String(error) };
  }
}

function files(home: string) {
  return {
    dirty: path.join(home, 'capture.dirty'),
    lock: path.join(home, 'capture.lock'),
    last: path.join(home, 'capture.last'),
    log: path.join(home, 'logs', 'capture.log'),
  };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function lockHolder(lock: string) {
  try {
    const { pid, at } = JSON.parse(fs.readFileSync(lock, 'utf8'));
    if (Number.isInteger(pid) && alive(pid) && Date.now() - at < STALE_LOCK_MS) return pid as number;
  } catch {
    /* missing or unreadable lock */
  }
  return undefined;
}

function acquire(lock: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || lockHolder(lock) !== undefined) return false;
      fs.rmSync(lock, { force: true });
    }
  }
  return false;
}

/** Keep one previous generation once a log passes 1 MB. */
export function rotateLog(file: string) {
  try {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT) fs.renameSync(file, file + '.1');
  } catch {
    /* logging must never break capture */
  }
}

export function appendLog(home: string, text: string) {
  const { log } = files(home);
  fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
  rotateLog(log);
  fs.appendFileSync(log, text, { mode: 0o600 });
}

/**
 * Claude Code hook entry point. Never blocks or fails the agent: it records that
 * work happened and starts a detached worker unless one is already running.
 */
export function requestCapture(event: string, home = resolveDaytraceHome()) {
  try {
    const paths = files(home);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.appendFileSync(paths.dirty, event + '\n', { mode: 0o600 });
    if (lockHolder(paths.lock) !== undefined) return 'queued';
    appendLog(home, '');
    const out = fs.openSync(paths.log, 'a');
    const child = spawn(process.execPath, [currentCli(), 'hook', 'run'], {
      detached: true,
      stdio: ['ignore', out, out],
      cwd: home,
      env: { ...process.env, DAYTRACE_HOME: home },
    });
    child.unref();
    fs.closeSync(out);
    return 'started';
  } catch (error) {
    try {
      appendLog(home, new Date().toISOString() + ' hook ' + event + ' failed: ' + String(error) + '\n');
    } catch {
      /* the agent must not see hook failures */
    }
    return 'failed';
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Detached worker: one capture at a time, at least `DAYTRACE_HOOK_INTERVAL` seconds
 * apart (default 60) unless the session ended, repeated while new work is flagged.
 */
export async function runCaptureWorker(capture: () => Promise<number>, home = resolveDaytraceHome()) {
  const paths = files(home);
  const interval = Math.max(0, Number(process.env.DAYTRACE_HOOK_INTERVAL ?? 60)) * 1000;
  let rounds = 0;
  while (rounds < MAX_ROUNDS && fs.existsSync(paths.dirty)) {
    if (!acquire(paths.lock)) return rounds;
    try {
      while (rounds < MAX_ROUNDS && fs.existsSync(paths.dirty)) {
        const urgent = fs.readFileSync(paths.dirty, 'utf8').includes('session-end');
        const last = Number(fs.readFileSync(paths.last, { encoding: 'utf8', flag: 'a+' }) || 0);
        const wait = last + interval - Date.now();
        if (!urgent && wait > 0) await sleep(wait);
        fs.rmSync(paths.dirty, { force: true });
        fs.writeFileSync(paths.last, String(Date.now()), { mode: 0o600 });
        rounds++;
        const code = await capture();
        appendLog(home, new Date().toISOString() + ' hook capture exit ' + code + '\n');
      }
    } finally {
      fs.rmSync(paths.lock, { force: true });
    }
    // A hook may have flagged new work after the last check but before release.
  }
  return rounds;
}

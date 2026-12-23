import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { formatRecoveryKey, parseRecoveryKey, StoreError } from './crypto.js';
import { resolveDaytraceHome } from './paths.js';

export const KEYCHAIN_SERVICE = 'io.daytrace.store-key';
const SECURITY = '/usr/bin/security';
const NOT_FOUND = 44;

export type KeySource = 'env' | 'keychain' | 'file';

export interface ResolvedKey {
  key: Buffer;
  source: KeySource;
}

export interface KeyContext {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  /** Runs /usr/bin/security. Injectable so tests never touch the login Keychain. */
  security?: (args: string[], input?: string) => { status: number | null; stdout: string };
}

const runSecurity: NonNullable<KeyContext['security']> = (args, input) => {
  // A locked Keychain may open a dialog; an unattended capture must not wait for it.
  const result = spawnSync(SECURITY, args, { input, encoding: 'utf8', timeout: 20_000 });
  return { status: result.status, stdout: result.stdout ?? '' };
};

function context(options: KeyContext) {
  const env = options.env ?? process.env;
  return {
    env,
    file: path.join(options.home ?? resolveDaytraceHome(env), 'store.key'),
    platform: options.platform ?? process.platform,
    security: options.security ?? runSecurity,
  };
}

/** GitHub names are case-insensitive, so one store must never end up with two Keychain items. */
function account(repo: string) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Expected OWNER/REPO');
  return repo.toLowerCase();
}

function readKeychain(repo: string, security: NonNullable<KeyContext['security']>) {
  const result = security(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account(repo), '-w']);
  if (result.status === NOT_FOUND) return undefined;
  if (result.status !== 0)
    throw new StoreError(
      'encryption_key_missing',
      'the macOS Keychain is locked or refused access (security exit ' + (result.status ?? 'timeout') + ')',
    );
  return parseRecoveryKey(result.stdout, 'Keychain item');
}

function readKeyFile(file: string, platform: NodeJS.Platform) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  // Windows has no POSIX permission bits to check.
  if (platform !== 'win32' && stat.mode & 0o077)
    throw new StoreError('insecure_key_file', file + ' is readable by other users. Run: chmod 600 ' + file);
  return parseRecoveryKey(fs.readFileSync(file, 'utf8'), 'store.key file');
}

/**
 * DAYTRACE_KEY, then the macOS Keychain, or `$DAYTRACE_HOME/store.key` elsewhere.
 * Undefined means no key is stored; an unreadable or invalid one throws.
 */
export function lookupKey(repo: string, options: KeyContext = {}): ResolvedKey | undefined {
  const { env, file, platform, security } = context(options);
  const given = env.DAYTRACE_KEY?.trim();
  if (given) return { key: parseRecoveryKey(given, 'DAYTRACE_KEY value'), source: 'env' };
  const key = platform === 'darwin' ? readKeychain(repo, security) : readKeyFile(file, platform);
  return key && { key, source: platform === 'darwin' ? 'keychain' : 'file' };
}

export const KEY_HELP =
  'On the first computer run "daytrace key init"; elsewhere run "daytrace key unlock" with the saved recovery key, or set DAYTRACE_KEY in a cloud environment.';

export function requireKey(repo: string, options: KeyContext = {}): ResolvedKey {
  const found = lookupKey(repo, options);
  if (!found) throw new StoreError('encryption_key_missing', 'no encryption key for ' + repo + '. ' + KEY_HELP);
  return found;
}

export function storeKey(repo: string, key: Buffer, options: KeyContext = {}): KeySource {
  const { file, platform, security } = context(options);
  const line = formatRecoveryKey(key);
  if (platform === 'darwin') {
    // Through stdin: a password argument would be visible in `ps` while the command runs.
    const command = ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account(repo), '-w', line];
    const result = security(['-i'], command.join(' ') + '\n');
    if (result.status !== 0 || !readKeychain(repo, security)?.equals(key))
      throw new Error('Could not save the key in the macOS Keychain (security exit ' + result.status + ')');
    return 'keychain';
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID();
  fs.writeFileSync(temp, line + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
  return 'file';
}

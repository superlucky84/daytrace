import { CliError, destination, readConfig } from './capture.js';
import { formatRecoveryKey, generateMasterKey, parseRecoveryKey, StoreError } from './core/crypto.js';
import { lookupKey, requireKey, storeKey, type KeySource } from './core/keychain.js';
import { resolveDaytracePaths } from './core/paths.js';
import type { Remote } from './sync/gh-api.js';
import { storeSchema, Vault } from './sync/vault.js';

export interface KeyResult {
  data: Record<string, unknown>;
  /** The only place a recovery key may appear. Never set together with `--json`. */
  secret?: string;
  /** Guidance, printed apart from the key so the key can be piped. */
  notes: string[];
}

const USAGE = 'Usage: daytrace key init|unlock|verify|export [--store OWNER/REPO]';
const SAVE_NOTE =
  'Save this one line in your password manager now. Without it and without this computer, the encrypted store can never be read again.';

/** Key state for `setup`, `cloud-init` and `doctor`. It never holds the key itself. */
export function keyStatus(repo: string): {
  key_configured: boolean;
  key_source: KeySource | null;
  key_error?: string;
} {
  try {
    const found = lookupKey(repo);
    return { key_configured: !!found, key_source: found?.source ?? null };
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    return { key_configured: false, key_source: null, key_error: error.message };
  }
}

function storedKey(repo: string) {
  return lookupKey(repo, { env: { ...process.env, DAYTRACE_KEY: undefined } });
}

function reach(remote: Remote, repo: string) {
  try {
    remote.connect(repo);
    return undefined;
  } catch (error) {
    return String(error instanceof Error ? error.message : error);
  }
}

/** Arguments are never echoed: someone may have typed the recovery key there. */
function parse(args: readonly string[]) {
  const [action, ...rest] = args.filter((arg) => arg !== '--json');
  if (!action || !['init', 'unlock', 'verify', 'export'].includes(action))
    throw new CliError('invalid_argument', USAGE);
  let store: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const value = arg === '--store' ? rest[++i] : arg.startsWith('--store=') ? arg.slice(8) : undefined;
    if (!value || value.startsWith('-') || store)
      throw new CliError(
        'invalid_argument',
        USAGE + '. The recovery key is read from stdin or a prompt, never from arguments.',
      );
    store = value;
  }
  return { action, store };
}

export async function runKey(
  args: readonly string[],
  json: boolean,
  readSecret: (prompt: string) => Promise<string>,
): Promise<KeyResult> {
  const { action, store } = parse(args);
  const existing = readConfig(resolveDaytracePaths().configPath);
  const { expected: repo, remote } = destination(existing, store);
  if (!repo) throw new CliError('invalid_argument', 'Pass --store OWNER/daytrace-store, or run daytrace setup first');
  if (existing.store_repo && existing.store_repo.toLowerCase() !== repo.toLowerCase())
    throw new CliError('store_mismatch', 'This computer uses ' + existing.store_repo + '. Use a separate DAYTRACE_HOME for another store.');
  const result = (data: object, notes: string[], secret?: string): KeyResult => ({
    data: { command: 'key ' + action, repo, ...data },
    notes,
    secret,
  });

  if (action === 'export') {
    if (json) throw new CliError('invalid_argument', 'The recovery key is never printed as JSON. Run key export without --json.');
    return result({}, [SAVE_NOTE], formatRecoveryKey(requireKey(repo).key));
  }

  if (action === 'init') {
    const found = lookupKey(repo);
    if (found)
      throw new CliError(
        'key_exists',
        'A key for ' + repo + ' already exists (' + found.source + '). It was not replaced. Show it with: daytrace key export',
      );
    const offline = reach(remote, repo);
    if (!offline && storeSchema(remote))
      throw new CliError(
        'store_initialized',
        repo + ' already holds data written with another key. Run daytrace key unlock with its recovery key instead.',
      );
    const key = generateMasterKey();
    const key_source = storeKey(repo, key);
    if (json)
      return result({ key_configured: true, key_source, next: 'Run "daytrace key export" in your own terminal and save the recovery key.' }, []);
    return result({ key_configured: true, key_source }, [
      'Created the encryption key for ' + repo + ' (saved in ' + key_source + ').',
      SAVE_NOTE,
      'On another computer: daytrace key unlock. In a cloud environment: set DAYTRACE_KEY.',
    ], formatRecoveryKey(key));
  }

  if (action === 'verify') {
    const { key, source } = requireKey(repo);
    const offline = reach(remote, repo);
    if (offline) throw new CliError('remote_unavailable', repo + ': ' + offline);
    const vault = new Vault(remote, key);
    return result(
      { key_configured: true, key_source: source, store_schema: vault.empty ? null : 2, verified: !vault.empty },
      [vault.empty ? 'The key is ready. ' + repo + ' is still empty; the first sync will use this key.' : 'The key opens ' + repo + '.'],
    );
  }

  const key = parseRecoveryKey(await readSecret('Recovery key for ' + repo + ' (input stays hidden): '));
  const saved = storedKey(repo);
  const offline = reach(remote, repo);
  // Throws key_mismatch before anything is saved.
  const vault = offline ? undefined : new Vault(remote, key);
  if (!vault && saved && !saved.key.equals(key))
    throw new CliError(
      'key_exists',
      'Another key for ' + repo + ' is already saved and the new one cannot be checked (' + offline + '). Nothing was changed.',
    );
  const key_source = storeKey(repo, key);
  const verified = !!vault && !vault.empty;
  return result({ key_configured: true, key_source, verified }, [
    'Saved the key for ' + repo + ' in ' + key_source + '.',
    verified
      ? 'It opens the store. Restore recent conversations with: daytrace sync --with-transcripts'
      : vault
        ? 'The store is still empty; the first sync will use this key.'
        : 'Not checked yet (' + offline + '). Run daytrace key verify when GitHub is reachable.',
    ...(process.env.DAYTRACE_KEY?.trim() ? ['DAYTRACE_KEY is set and takes priority over the saved key.'] : []),
  ]);
}

/** Read one secret line: a hidden prompt on a terminal, otherwise all of stdin. */
export async function readSecretLine(prompt: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) {
    let text = '';
    for await (const chunk of input) {
      text += chunk;
      if (text.length > 4096) break;
    }
    return text;
  }
  // Echo goes off before the prompt appears: a key pasted at once would otherwise be shown.
  input.setRawMode(true);
  input.setEncoding('utf8');
  process.stderr.write(prompt);
  try {
    return await new Promise<string>((resolve, reject) => {
      let text = '';
      const finish = (action: () => void) => {
        input.off('data', onData);
        action();
      };
      const onData = (chunk: string) => {
        for (const char of chunk) {
          if (char === '\r' || char === '\n') return finish(() => resolve(text));
          if (char === '\u0003' || char === '\u0004')
            return finish(() => reject(new CliError('cancelled', 'Cancelled. Nothing was changed.')));
          if (char === '\u007f' || char === '\b') text = text.slice(0, -1);
          else if (char >= ' ') text += char;
        }
      };
      input.on('data', onData);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
    process.stderr.write('\n');
  }
}

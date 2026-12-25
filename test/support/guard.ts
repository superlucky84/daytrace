/**
 * Preloaded into every process a test starts (see `guarded` in env.ts). It replaces the
 * macOS commands that would otherwise change the developer's own login Keychain and
 * launchd jobs: a temporary HOME does not isolate either of them.
 */
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';

type Result = { status: number; stdout: string; stderr: string };

const childProcess = createRequire(import.meta.url)('node:child_process') as Record<string, unknown>;

/** File-backed Keychain. Without TEST_KEYCHAIN it is empty and read-only. */
export function fakeSecurity(args: readonly string[], input = ''): Result {
  const forced = Number(process.env.TEST_KEYCHAIN_STATUS ?? 0);
  if (forced) return { status: forced, stdout: '', stderr: 'User interaction is not allowed.' };
  const file = process.env.TEST_KEYCHAIN;
  if (args[0] === '-i') {
    let last: Result = { status: 0, stdout: '', stderr: '' };
    for (const line of input.split('\n').filter(Boolean)) last = fakeSecurity(line.split(' '));
    return last;
  }
  const value = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
  const id = value('-s') + '|' + value('-a');
  const items: Record<string, string> =
    file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (args[0] === 'find-generic-password')
    return items[id]
      ? { status: 0, stdout: items[id] + '\n', stderr: '' }
      : { status: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.' };
  if (args[0] === 'add-generic-password' && file) {
    if (items[id] && !args.includes('-U')) return { status: 45, stdout: '', stderr: 'already exists' };
    fs.writeFileSync(file, JSON.stringify({ ...items, [id]: value('-w') }), { mode: 0o600 });
    return { status: 0, stdout: '', stderr: '' };
  }
  return { status: 1, stdout: '', stderr: 'unsupported by the test Keychain' };
}

function fakeLaunchctl(args: readonly string[]): Result {
  if (process.env.TEST_LAUNCHCTL) fs.appendFileSync(process.env.TEST_LAUNCHCTL, args.join(' ') + '\n');
  return { status: args[0] === 'print' ? 1 : 0, stdout: '', stderr: '' };
}

for (const name of ['spawnSync', 'execFileSync'] as const) {
  const original = childProcess[name] as (...args: unknown[]) => unknown;
  childProcess[name] = (file: string, args: readonly string[] = [], options: { input?: string } = {}) => {
    const result =
      file === '/usr/bin/security'
        ? fakeSecurity(args, options.input)
        : file === '/bin/launchctl'
          ? fakeLaunchctl(args)
          : undefined;
    if (!result) {
      const child = original(file, args, options);
      // Terminate only the guarded CLI after the fake server commits, before sync records a receipt.
      if (process.env.TEST_EXIT_AFTER_CATALOG && process.env.TEST_STORE && file === 'gh' &&
          args[1]?.endsWith('/contents/catalog.enc') && args.includes('PUT') && (child as Result).status === 0)
        process.exit(77);
      return child;
    }
    if (name === 'spawnSync') return result;
    if (result.status) throw Object.assign(new Error('Command failed: ' + file), result);
    return result.stdout;
  };
}
syncBuiltinESMExports();

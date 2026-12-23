import { pathToFileURL } from 'node:url';
import path from 'node:path';

/** A synthetic recovery key. It protects nothing. */
export const TEST_KEY = 'dtk1_' + Buffer.alloc(32, 7).toString('base64url');
export const OTHER_KEY = 'dtk1_' + Buffer.alloc(32, 9).toString('base64url');

/** Environment for a spawned CLI: fake Keychain and launchd, and a key unless the test sets its own. */
export function guarded(env: Record<string, string>): Record<string, string> {
  const guard = pathToFileURL(path.resolve('dist-test/test/support/guard.js')).href;
  return { DAYTRACE_KEY: TEST_KEY, ...env, NODE_OPTIONS: '--import=' + guard };
}

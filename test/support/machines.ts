import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { guarded } from './env.js';
import { installGh } from './github.js';
import { readTree } from './store.js';

const cli = path.resolve('bin/daytrace.js');
/** A fake GitHub and any number of computers. No key is set unless a test does it. */
export function world(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dt-keycli-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  installGh(bin);
  const store = path.join(dir, 'store');
  fs.mkdirSync(store);
  const log = path.join(dir, 'gh.log');
  const calls = (): { args: string[]; put: boolean; message?: string; key?: string }[] =>
    fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];

  const computer = (name: string, key = '') => {
    const home = path.join(dir, name);
    fs.mkdirSync(home);
    // Keep the mock Keychain isolated per machine.
    const keychain = path.join(dir, name + '-keychain.json');
    const env = guarded({
      DAYTRACE_KEY: key,
      HOME: home,
      PATH: bin + path.delimiter + process.env.PATH,
      DAYTRACE_HOME: path.join(home, 'data'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      CODEX_HOME: path.join(home, '.codex'),
      TEST_STORE: store,
      TEST_GH_LOG: log,
      TEST_KEYCHAIN: keychain,
      GH_TOKEN: 'personal-token',
      GIT_CONFIG_NOSYSTEM: '1',
    });
    const run = (args: string[], options: { code?: number; input?: string; env?: Record<string, string> } = {}) => {
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: home,
        encoding: 'utf8',
        input: options.input ?? '',
        env: { ...env, ...options.env },
      });
      assert.equal(result.status, options.code ?? 0, result.stdout + result.stderr);
      return { out: result.stdout, err: result.stderr };
    };
    const json = (args: string[], options?: Parameters<typeof run>[1]) => {
      const { out, err } = run([...args, '--json'], options);
      assert.doesNotMatch(out + err, /dtk1_[\w-]/, 'JSON output never holds a key');
      return JSON.parse(out);
    };
    const keyFile = path.join(home, 'data', 'store.key');
    const storedKey = () => {
      if (process.platform !== 'darwin') return fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : undefined;
      if (!fs.existsSync(keychain)) return undefined;
      return JSON.parse(fs.readFileSync(keychain, 'utf8'))['io.daytrace.store-key|personal/memory'] as string | undefined;
    };
    /** Files under this HOME that hold the key, other than the documented key file. */
    const leaks = (key: string) =>
      [...readTree(home)].filter(([file, data]) => path.join(home, file) !== keyFile && data.includes(key)).map(([file]) => file);
    /** A Git repository with one Claude Code conversation about it. */
    const work = (body: string, session: string) => {
      const repo = path.join(home, 'dev', 'alpha');
      fs.mkdirSync(repo, { recursive: true });
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...env } });
      git('init', '-q', '-b', 'main');
      git('remote', 'add', 'origin', 'https://github.com/demo/alpha.git');
      fs.writeFileSync(path.join(repo, 'README.md'), 'alpha\n');
      git('add', '.');
      git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-qm', 'start alpha');
      const logs = path.join(home, '.claude', 'projects', 'alpha');
      fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(
        path.join(logs, session + '.jsonl'),
        JSON.stringify({
          sessionId: session,
          cwd: repo,
          type: 'user',
          timestamp: new Date(Date.now() - 60_000).toISOString(),
          message: { role: 'user', content: body },
        }) + '\n',
      );
      return path.dirname(repo);
    };
    return { home, env, run, json, storedKey, leaks, work };
  };
  return { dir, store, calls, computer };
}

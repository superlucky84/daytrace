import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { guarded, OTHER_KEY, TEST_KEY } from './support/env.js';
import { installGh } from './support/github.js';
import { codec, readTree } from './support/store.js';

const cli = path.resolve('bin/daytrace.js');
const EXPECT = '/usr/bin/expect';
const STORE = ['--store', 'personal/memory'];
const saved = process.platform === 'darwin' ? 'keychain' : 'file';

/** A fake GitHub and any number of computers. No key is set unless a test does it. */
function world(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dt-keycli-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  installGh(bin);
  const store = path.join(dir, 'store');
  fs.mkdirSync(store);
  const log = path.join(dir, 'gh.log');
  const calls = (): { args: string[]; put: boolean; message?: string; key?: string }[] =>
    fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];

  const computer = (name: string) => {
    const home = path.join(dir, name);
    fs.mkdirSync(home);
    // Outside HOME, so a search of HOME finds only leaks.
    const keychain = path.join(dir, name + '-keychain.json');
    const env = guarded({
      DAYTRACE_KEY: '',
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

it('creates one key, shows it apart from the guidance and never replaces it', (t) => {
  const w = world(t);
  const mac = w.computer('mac');
  assert.equal(mac.json(['key', 'verify', ...STORE], { code: 1 }).error, 'encryption_key_missing');
  assert.equal(mac.json(['key', 'export', ...STORE], { code: 1 }).error, 'invalid_argument');
  assert.match(mac.run(['key', 'export', ...STORE], { code: 1 }).err, /no encryption key/);

  const { out, err } = mac.run(['key', 'init', ...STORE]);
  assert.match(out, /^dtk1_[\w-]{43}\n$/, 'stdout is the key alone');
  assert.match(err, /password manager/);
  assert.doesNotMatch(err, /dtk1_[\w-]/);
  const key = out.trim();
  assert.equal(mac.storedKey(), key);

  for (const again of [['key', 'init', ...STORE], ['key', 'init', '--store', 'Personal/Memory']])
    assert.equal(mac.json(again, { code: 1 }).error, 'key_exists');
  assert.equal(mac.storedKey(), key);
  assert.equal(mac.run(['key', 'export', ...STORE]).out, out);
  assert.equal(mac.json(['key', 'export', ...STORE], { code: 1 }).error, 'invalid_argument');
  const checked = mac.json(['key', 'verify', ...STORE]);
  assert.deepEqual([checked.verified, checked.store_schema, checked.key_source], [false, null, saved]);

  const quiet = w.computer('quiet').json(['key', 'init', ...STORE]);
  assert.equal(quiet.key_configured, true);
  assert.match(quiet.next, /key export/);
  assert.equal(w.calls().filter((c) => c.put).length, 0, 'key commands write nothing remotely');
});

it('uploads only after a key exists and restores on a second computer from one line', (t) => {
  const w = world(t);
  const mac = w.computer('mac');
  const body = 'refund retry decision';
  const dev = mac.work(body, 'session-one');

  // Setup without a key indexes locally, says why nothing was sent and keeps the outbox.
  const blocked = mac.json(['setup', ...STORE, '--personal', dev], { code: 1 });
  assert.equal(blocked.error, 'encryption_key_missing');
  assert.deepEqual([blocked.key_configured, blocked.key_source], [false, null]);
  assert.match(blocked.next, /key init/);
  const denied = mac.json(['sync'], { code: 1 });
  assert.equal(denied.error, 'encryption_key_missing');
  assert.ok(denied.outbox > 0);
  assert.equal(mac.json(['capture'], { code: 1 }).error, 'encryption_key_missing');
  assert.equal(mac.json(['doctor'], { code: 1 }).error, 'encryption_key_missing');
  assert.deepEqual(fs.readdirSync(w.store), []);
  assert.equal(w.calls().filter((c) => c.put).length, 0);

  const key = mac.run(['key', 'init']).out.trim();
  assert.equal(mac.json(['sync']).outbox, 0);
  const files = readTree(w.store);
  const { all } = codec(key);
  assert.ok(all(files).includes(body));
  assert.deepEqual([...files.keys()].filter((f) => !f.endsWith('.enc')), ['store.json']);
  const visible = [...files].map(([f, d]) => f + d.toString('latin1')).join('\n');
  for (const secret of [body, 'session-one', 'alpha', 'refund']) assert.ok(!visible.includes(secret), secret);
  const puts = w.calls().filter((c) => c.put);
  assert.ok(puts.length > 0 && puts.every((c) => c.message === 'Sync'));

  const doctor = mac.json(['doctor']);
  assert.deepEqual([doctor.key_configured, doctor.key_source, doctor.store_schema], [true, saved, 2]);
  assert.equal(mac.json(['key', 'verify']).verified, true);

  // Second computer: refuse a second key, a mistyped argument and the wrong key, then unlock.
  const next = w.computer('next');
  assert.equal(next.json(['key', 'init', ...STORE], { code: 1 }).error, 'store_initialized');
  for (const args of [['key', 'unlock', key], ['key', 'unlock', '--key=' + key], ['key', key]]) {
    const refused = next.run(args, { code: 1 });
    assert.ok(!(refused.out + refused.err).includes(key), 'a typed key is not repeated');
  }
  assert.equal(next.json(['key', 'unlock', ...STORE], { code: 1, input: 'not a key\n' }).error, 'invalid_key');
  assert.equal(next.json(['key', 'unlock', ...STORE], { code: 1, input: OTHER_KEY + '\n' }).error, 'key_mismatch');
  assert.equal(next.storedKey(), undefined, 'a wrong key is never saved');
  const unlocked = next.json(['key', 'unlock', ...STORE], { input: key + '\n' });
  assert.deepEqual([unlocked.verified, unlocked.key_source], [true, saved]);

  next.json(['init', ...STORE]);
  for (const bad of [['--days', '30'], ['--with-transcripts', '--days', '0'], ['--with-transcripts', '--days', 'x']])
    assert.equal(next.json(['sync', ...bad], { code: 1 }).error, 'invalid_argument', bad.join(' '));
  assert.equal(next.json(['sync']).transcripts, undefined);
  assert.deepEqual(next.json(['sync', '--with-transcripts']).transcripts, { days: 30, restored: 1, present: 0, missing: 0 });
  const offline = next.run(['show', 'session-one', '--transcript', '--json'], { env: { FAIL_GH: '1' } });
  assert.ok(offline.out.includes(body), 'the conversation is readable offline');
  const recalled = next.json(['recall', 'retry', '--fast'], { env: { FAIL_GH: '1' } });
  assert.ok(recalled.results[0].snippets[0].text.includes(body), 'and searchable');

  assert.ok(w.calls().every((c) => !c.key && !JSON.stringify(c.args).includes('dtk1_')), 'gh never sees the key');
  assert.deepEqual([mac.leaks(key), next.leaks(key)], [[], []]);
});

it('prefers DAYTRACE_KEY and does not pass it on', (t) => {
  const w = world(t);
  const vm = w.computer('vm');
  const dev = vm.work('cloud note', 'session-vm');
  const env = { DAYTRACE_KEY: TEST_KEY };
  assert.equal(vm.json(['setup', ...STORE, '--personal', dev], { env }).key_source, 'env');
  assert.ok(codec().all(readTree(w.store)).includes('cloud note'));
  assert.equal(vm.storedKey(), undefined);
  assert.ok(w.calls().every((c) => !c.key));
  assert.deepEqual(vm.leaks(TEST_KEY), []);

  const before = readTree(w.store);
  for (const [value, code] of [[OTHER_KEY, 'key_mismatch'], ['dtk1_broken', 'invalid_key']] as const)
    for (const args of [['sync'], ['doctor'], ['key', 'verify']])
      assert.equal(vm.json(args, { code: 1, env: { DAYTRACE_KEY: value } }).error, code, args.join(' '));
  assert.deepEqual(readTree(w.store), before);
});

it('saves an unchecked key offline but never replaces a saved one that way', (t) => {
  const w = world(t);
  const mac = w.computer('mac');
  const env = { FAIL_GH: '1' };
  const first = mac.json(['key', 'unlock', ...STORE], { input: TEST_KEY, env });
  assert.deepEqual([first.verified, first.key_configured], [false, true]);
  assert.equal(mac.json(['key', 'unlock', ...STORE], { code: 1, input: OTHER_KEY, env }).error, 'key_exists');
  assert.equal(mac.storedKey(), TEST_KEY);
  assert.equal(mac.json(['key', 'verify', ...STORE], { code: 1, env }).error, 'remote_unavailable');
});

it('reports an unencrypted v1 store instead of touching it', (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.store, 'manifest.json'), '{"schema_version":1,"machines":["old"]}');
  const mac = w.computer('mac');
  const env = { DAYTRACE_KEY: TEST_KEY };
  const dev = mac.work('new work', 'session-new');
  assert.equal(mac.json(['setup', ...STORE, '--personal', dev], { code: 1, env }).error, 'store_version_mismatch');
  assert.equal(mac.json(['sync'], { code: 1, env }).error, 'store_version_mismatch');
  const doctor = mac.json(['doctor'], { code: 1, env });
  assert.deepEqual([doctor.error, doctor.store_schema], ['store_version_mismatch', 1]);
  assert.equal(mac.json(['key', 'init', ...STORE], { code: 1 }).error, 'store_initialized');
  assert.deepEqual([...readTree(w.store).keys()], ['manifest.json']);
});

it('hides the recovery key typed on a terminal and lets Ctrl-C cancel', { skip: !fs.existsSync(EXPECT) }, (t) => {
  const w = world(t);
  const mac = w.computer('mac');
  /** Runs `key unlock` on a real pseudo-terminal and types `keys` as soon as it asks. */
  const type = (keys: string) => {
    const script = [
      'set timeout 20',
      'spawn -noecho $env(NODE) $env(CLI) key unlock --store personal/memory',
      'expect "input stays hidden): "',
      'send -- $env(KEYS)',
      'expect eof',
      'exit [lindex [wait] 3]',
    ].join('\n');
    const result = spawnSync(EXPECT, ['-c', script], {
      cwd: mac.home,
      encoding: 'utf8',
      env: { ...mac.env, NODE: process.execPath, CLI: cli, KEYS: keys, TERM: 'xterm' },
    });
    return { code: result.status, screen: result.stdout + result.stderr };
  };
  const cancelled = type(TEST_KEY.slice(0, 20) + '\u0003');
  assert.equal(cancelled.code, 1, cancelled.screen);
  assert.match(cancelled.screen, /Cancelled/);
  assert.equal(mac.storedKey(), undefined);

  // A typo removed with backspace, then Enter.
  const done = type(TEST_KEY + 'x\u007f\r');
  assert.equal(done.code, 0, done.screen);
  assert.equal(mac.storedKey(), TEST_KEY);
  for (const { screen } of [cancelled, done]) assert.ok(!screen.includes(TEST_KEY.slice(0, 12)), screen);
});

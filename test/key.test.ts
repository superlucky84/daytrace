import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { OTHER_KEY, TEST_KEY } from './support/env.js';
import { world } from './support/machines.js';
import { codec, readTree } from './support/store.js';

const cli = path.resolve('bin/daytrace.js');
const EXPECT = '/usr/bin/expect';
const STORE = ['--store', 'personal/memory'];
const saved = process.platform === 'darwin' ? 'keychain' : 'file';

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
  // Exercise the hook worker synchronously, without leaving a detached process behind.
  fs.writeFileSync(path.join(mac.env.DAYTRACE_HOME!, 'capture.dirty'), 'session-end');
  assert.deepEqual(mac.run(['hook', 'run']), { out: '', err: '' });
  const pending = mac.json(['doctor'], { code: 1 });
  assert.equal(pending.last_capture.trigger, 'hook');
  assert.equal(pending.last_capture.ok, false);
  assert.equal(pending.last_capture.code, 'encryption_key_missing');
  assert.equal(pending.error, 'encryption_key_missing');
  assert.ok(pending.outbox >= denied.outbox);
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

it('resumes after process exit between a catalog PUT and its local receipt', (t) => {
  const w = world(t);
  const pc = w.computer('retry');
  const dev = pc.work('resume my conversation', 'retry-session');
  pc.run(['setup', ...STORE, '--personal', dev, '--offline', '--no-hooks', '--no-schedule']);
  pc.run(['sync'], { code: 77, env: { DAYTRACE_KEY: TEST_KEY, TEST_EXIT_AFTER_CATALOG: '1' } });
  const before = readTree(w.store);
  assert.ok(before.has('catalog.enc'));
  assert.ok(pc.json(['doctor'], { code: 1 }).outbox > 0);
  const retry = () => pc.json(['sync'], { env: { DAYTRACE_KEY: TEST_KEY } });
  assert.equal(retry().outbox, 0);
  const restored = readTree(w.store);
  assert.ok(codec().all(restored).includes('resume my conversation'));
  for (const [file, data] of before) assert.deepEqual(restored.get(file), data, file);
  assert.equal(retry().outbox, 0);
  const puts = w.calls().filter((c) => c.put).map((c) => c.args[1]);
  assert.equal(puts.length, restored.size);
  assert.equal(new Set(puts).size, puts.length);
});

import { readPackageVersion } from '../src/core/version.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { guarded } from './support/env.js';

it('bootstraps fresh VMs, isolates GitHub accounts and never uploads on setup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-bootstrap-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const gh = path.join(dir, 'gh');
  fs.writeFileSync(
    gh,
    `#!/bin/sh
echo "$@" >> "$HOME/calls"
case "$1 $2" in
  "api user") if [ "$GH_TOKEN" = scoped ]; then echo personal; else echo company; fi ;;
  "auth token") [ "$6" = personal ] && echo scoped || exit 1 ;;
  "api repos/personal/memory") echo '{"private":true,"full_name":"personal/memory"}' ;;
  "api repos/personal/memory/contents/"*)
    case "$*" in
      *PUT*) cat >/dev/null; echo '{}' ;;
      *settings.json) echo '{"sha":"a","content":"eyJzY2hlbWFfdmVyc2lvbiI6MSwic3RvcmVfcmVwbyI6InBlcnNvbmFsL21lbW9yeSJ9"}' ;;
      *SKILL.md) echo '{"sha":"a","content":"dW50cnVzdGVk"}' ;;
      *) echo 'HTTP 404' >&2; exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  const run = (args: string[], code = 0, home = 'data') => {
    const result = spawnSync(process.execPath, ['bin/daytrace.js', ...args, '--json'], {
      encoding: 'utf8',
      env: guarded({
        HOME: dir,
        PATH: dir + path.delimiter + process.env.PATH,
        DAYTRACE_HOME: path.join(dir, home),
        GH_TOKEN: 'work',
      }),
    });
    assert.equal(result.status, code, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const args = ['bootstrap', '--store', 'personal/memory', '--store-account', 'personal'];
  for (const flags of [
    [],
    ['--root', dir, '--offline'],
    ['--root', dir, '--dry-run'],
    ['--root', dir, '--no-agent'],
  ]) {
    assert.equal(run([...args, '--capture', ...flags], 1).ok, false);
  }
  assert.equal(fs.existsSync(path.join(dir, 'data/config.json')), false);
  assert.equal(run([...args, '--offline']).offline, true);
  assert.equal(fs.existsSync(path.join(dir, 'calls')), false);
  const { installed } = run(args);
  assert.equal(installed.length, 3);
  for (const file of installed) {
    const body = fs.readFileSync(file, 'utf8');
    assert.match(body, /personal\/memory/);
    for (const command of [
      'doctor',
      'setup',
      'recent',
      'recall',
      'show',
      'scan',
      'checkpoint',
      'capture',
    ])
      assert.ok(body.includes('npx -y @kimjinwoo/daytrace@' + readPackageVersion() + ' ' + command));
    assert.match(body, /capture --maintenance --json/);
    assert.match(body, /capture --no-agents --json/);
    assert.match(body, / setup --store /);
    assert.doesNotMatch(body, /capture --root \. --maintenance/);
    assert.doesNotMatch(body, /scoped|untrusted/);
  }
  assert.deepEqual(run(['bootstrap']).installed, installed);
  assert.equal(run(['doctor'], 0, 'fresh').login, 'personal');
  assert.equal(run(['sync']).writes, 0);
  assert.equal(run(['init', '--store', 'company/memory'], 1).ok, false);
  assert.equal(run(['bootstrap', '--store-account', 'missing'], 1, 'blocked').ok, false);
  assert.match(run(['sync'], 1, 'blocked').message, /outbox/);
  const calls = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8');
  assert.doesNotMatch(calls(), /auth switch|scoped|repos\/company|PUT/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'data/config.json'), 'utf8'), /scoped/);
  assert.equal(run(['doctor']).login, 'personal');
  fs.writeFileSync(installed[0], 'own file');
  assert.equal(run(['skill', 'install'], 1).ok, false);
  assert.equal(fs.readFileSync(installed[0], 'utf8'), 'own file');
});

it('publishes only encrypted portable settings and three skills on explicit request', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-publish-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh
case "$2" in
 user) echo company ;;
 repos/personal/memory) echo '{"private":true}' ;;
 *) if [ "$4" = PUT ]; then echo "$2" >> "$HOME/uploads"; cat >/dev/null; else echo "HTTP 404" >&2; exit 1; fi ;;
esac
`,
    { mode: 0o700 },
  );
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, ['bin/daytrace.js', ...args, '--json'], {
      encoding: 'utf8',
      env: guarded({ PATH: dir + ':' + process.env.PATH, HOME: dir }),
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.equal(run('init', '--store', 'personal/memory').login, 'company');
  run('skill', 'install');
  assert.ok(!fs.existsSync(path.join(dir, 'uploads')));
  run('skill', 'install', '--publish');
  const uploads = fs.readFileSync(path.join(dir, 'uploads'), 'utf8').trim().split('\n');
  assert.equal(uploads.length, 5, 'the header, settings and three skills');
  for (const route of uploads)
    assert.match(route, /^repos\/personal\/memory\/contents\/(store\.json|config\/[0-9a-f]{32}\.enc)$/);
});

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { guarded } from './support/env.js';

it('installs the release offline and recovers work across two machines and a discarded cloud VM', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = guarded({
    HOME: dir,
    PATH: dir + path.delimiter + process.env.PATH,
    npm_config_cache: path.join(dir, 'npm-cache'),
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const pack = (...args: string[]) => {
    const parsed = JSON.parse(
      execFileSync(
        'npm',
        ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', dir, ...args],
        { env, encoding: 'utf8' },
      ),
    );
    return Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  };
  const preview = pack('--dry-run');
  const actual = pack();
  assert.deepEqual(actual.files, preview.files);
  for (const entry of actual.files)
    assert.match(entry.path, /^(bin\/daytrace\.js|dist\/.+\.(js|ts)|README\.md|package\.json|LICENSE)$/);
  execFileSync(
    'npm',
    [
      'install',
      '--prefix',
      dir,
      '--offline',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      path.join(dir, actual.filename),
    ],
    { cwd: dir, env },
  );
  const cli = path.join(dir, 'node_modules/.bin/daytrace');
  const remote = path.join(dir, 'store');
  fs.mkdirSync(remote);
  // A filesystem-backed GitHub Contents API shared by otherwise isolated homes.
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const [, ,cmd,route,flag,method]=process.argv;
const root=process.env.TEST_STORE;
const repo='repos/personal/memory';
if(cmd==='auth' && route==='token') console.log('personal-token');
else if(route==='user') console.log(process.env.GH_TOKEN==='personal-token'?'personal':'company');
else if(process.env.GH_TOKEN!=='personal-token') process.exit(1);
else if(route===repo) console.log(JSON.stringify({private:true,full_name:'personal/memory',permissions:{push:!process.env.READONLY_STORE}}));
else if(route.startsWith(repo+'/contents/')){
 const file=path.join(root,route.slice((repo+'/contents/').length));
 if(!file.startsWith(root+path.sep)) process.exit(1);
 if(method==='PUT'){
   fs.mkdirSync(path.dirname(file),{recursive:true});
   fs.writeFileSync(file,Buffer.from(JSON.parse(fs.readFileSync(0,'utf8')).content,'base64'));
   console.log('{}');
 }else if(!fs.existsSync(file)){console.error('HTTP 404');process.exit(1)}
 else if(fs.statSync(file).isDirectory()) console.log(JSON.stringify(fs.readdirSync(file).map(name=>({name,type:'dir'}))));
 else console.log(JSON.stringify({sha:'fixture',content:fs.readFileSync(file,'base64')}));
}else process.exit(1);
`,
    { mode: 0o700 },
  );
  function machine(name: string) {
    const home = path.join(dir, name),
      cwd = path.join(home, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const options = {
      cwd,
      env: {
        ...env,
        HOME: home,
        DAYTRACE_HOME: path.join(home, 'data'),
        DAYTRACE_ENV: name === 'vm' ? 'cloud' : 'local',
        CODEX_HOME: path.join(home, '.codex'),
        TEST_STORE: remote,
        GH_TOKEN: 'company-token',
      },
    };
    const git = (...args: string[]) => execFileSync('git', args, options);
    const run = (...args: string[]) => JSON.parse(execFileSync(cli, [...args, '--json'], options).toString());
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'test@example.org');
    git('remote', 'add', 'origin', 'https://github.com/demo/payments.git');
    fs.writeFileSync(path.join(cwd, '.gitignore'), '.docatlas/private/\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'base');
    const setup = run(
      'bootstrap',
      '--store',
      'personal/memory',
      '--store-account',
      'personal',
      '--root',
      cwd,
      ...(name === 'vm' ? ['--capture', '--no-agents'] : []),
    );
    if (name === 'vm') {
      assert.equal(setup.command, 'bootstrap');
      assert.equal(setup.repos_scanned, 1);
      assert.equal(setup.agents, null);
      assert.equal(setup.sync.outbox, 0);
      const again = run('bootstrap', '--root', cwd, '--capture', '--no-agents');
      assert.equal(again.machine_id, setup.machine_id);
      // Catalog timestamps can advance even when event IDs are unchanged.
      assert.equal(again.repos[0].events_inserted, 0);
      assert.equal(again.sync.outbox, 0);
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(home, 'data/config.json'), 'utf8')).workspaces.length,
        1,
      );
    } else assert.equal(setup.sync, undefined);
    assert.equal(setup.installed.length, 3);
    for (const file of setup.installed)
      assert.match(fs.readFileSync(file, 'utf8'), /capture --maintenance --json/);
    assert.equal(run('doctor').login, 'personal');
    if (name === 'vm') {
      const denied = spawnSync(cli, ['doctor', '--json'], {
        ...options,
        env: { ...options.env, READONLY_STORE: '1' },
        encoding: 'utf8',
      });
      assert.equal(denied.status, 1);
      const warning = JSON.parse(denied.stdout);
      assert.equal(warning.error, 'remote_unavailable');
      assert.match(warning.message, /No push permission/);
      assert.doesNotMatch(denied.stdout + denied.stderr, /personal-token|company-token/);
    }
    return { home, cwd, git, run };
  }
  const a = machine('work-a');
  a.git('checkout', '-qb', 'feat/retry-backoff');
  fs.mkdirSync(path.join(a.cwd, '.docatlas/private/retry'), { recursive: true });
  fs.writeFileSync(path.join(a.cwd, '.docatlas/private/retry/IMPLEMENT.md'), '# retry backoff');
  fs.writeFileSync(path.join(a.cwd, 'retry.ts'), 'export const retries = 3;');
  a.git('add', 'retry.ts');
  a.git('commit', '-qm', 'retry backoff');
  a.run('scan', '--no-agents');
  a.git('checkout', '-q', 'main');
  a.git('merge', '--ff-only', 'feat/retry-backoff');
  a.git('branch', '-d', 'feat/retry-backoff');
  assert.equal(a.run('capture', '--root', '.', '--maintenance').sync.outbox, 0);
  const vm = machine('vm');
  const recalled = JSON.stringify(vm.run('recall', 'retry').results);
  assert.match(recalled, /merged_deleted/);
  assert.match(recalled, /IMPLEMENT.md/);
  const logs = path.join(vm.home, '.codex/sessions');
  fs.mkdirSync(logs, { recursive: true });
  const rows = [
    { type: 'session_meta', payload: { id: 'vm-session', cwd: vm.cwd } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'cloudrecovery verification' } },
  ];
  fs.writeFileSync(
    path.join(logs, 'rollout-cloud.jsonl'),
    rows.map((row) => JSON.stringify({ ...row, timestamp: '2020-01-01T00:00:00Z' })).join('\n') + '\n',
  );
  vm.run('scan', '--no-agents');
  vm.run('checkpoint', 'cloudrecovery validation');
  const captured = vm.run('bootstrap', '--root', '.', '--capture', '--maintenance');
  assert.equal(captured.sync.outbox, 0);
  assert.equal(captured.maintenance[0].changed, 1);
  vm.git('init', '-q', '-b', 'main', '../state-ref');
  vm.git('-C', '../state-ref', 'remote', 'add', 'origin', 'https://github.com/demo/state-ref.git');
  vm.run('bootstrap', '--root', '.', '--root', '../state-ref');
  const linked = vm.run('capture', '--root', '.', '--related-root', '../state-ref', '--no-agents');
  assert.equal(linked.agents, null);
  assert.equal(linked.repos_scanned, 2);
  assert.equal(linked.related.workstreams.length, 1);
  fs.rmSync(vm.home, { recursive: true });
  const b = machine('home-b');
  b.run('sync');
  assert.ok(JSON.stringify(b.run('recall', 'state-ref').results).includes(linked.related.workstreams[0]));
  assert.match(JSON.stringify(b.run('recall', 'retry').results), /feat\/retry-backoff/);
  assert.match(JSON.stringify(b.run('recall', 'cloudrecovery').results), /cloudrecovery/);
  const cached = path.join(b.home, 'data/cache/transcripts/codex-vm-session.json.gz');
  assert.ok(!fs.existsSync(cached));
  assert.equal(
    b.run('show', 'vm-session', '--transcript').transcript.turns[0].text,
    'cloudrecovery verification',
  );
  assert.ok(fs.existsSync(cached));
});

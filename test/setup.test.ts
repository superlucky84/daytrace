import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { HOOK_MARKER, installClaudeHooks, runCaptureWorker } from '../src/skills/hooks.js';

// A filesystem-backed GitHub Contents API. Tree requests fail, so sync uses its fallback.
const FAKE_GH = `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const [, ,cmd,route,flag,method]=process.argv;
const root=process.env.TEST_STORE;
const repo='repos/personal/memory';
if(process.env.FAIL_GH) process.exit(1);
if(cmd==='auth' && route==='token') console.log('personal-token');
else if(route==='user') console.log(process.env.GH_TOKEN==='personal-token'?'personal':'company');
else if(process.env.GH_TOKEN!=='personal-token') process.exit(1);
else if(route===repo) console.log(JSON.stringify({private:true,full_name:'personal/memory',permissions:{push:true}}));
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
`;

function world(t: { after: (fn: () => void) => void }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dt-setup-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o700 });
  const store = path.join(dir, 'store');
  fs.mkdirSync(store);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  // Only what the CLI needs: never the agent session's own Claude settings or cloud markers.
  const env: Record<string, string> = {
    HOME: home,
    PATH: bin + path.delimiter + process.env.PATH,
    DAYTRACE_HOME: path.join(home, 'data'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CODEX_HOME: path.join(home, '.codex'),
    TEST_STORE: store,
    GH_TOKEN: 'company-token',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const cli = path.resolve('bin/daytrace.js');
  const run = (args: string[], options: { cwd?: string; code?: number; env?: Record<string, string> } = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], {
      cwd: options.cwd ?? dir,
      encoding: 'utf8',
      env: { ...env, ...options.env },
    });
    assert.equal(result.status, options.code ?? 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const repo = (dest: string, slug: string) => {
    fs.mkdirSync(dest, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dest, env });
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'test@example.org');
    git('remote', 'add', 'origin', 'https://github.com/demo/' + slug + '.git');
    fs.writeFileSync(path.join(dest, 'README.md'), slug + '\n');
    git('add', 'README.md');
    git('commit', '-qm', 'start ' + slug);
    return dest;
  };
  const settings = () => JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  return { dir, home, store, env, run, repo, settings };
}

const ours = (groups: { hooks: { command: string }[] }[]) =>
  groups.flatMap((g) => g.hooks).filter((h) => h.command.includes(HOOK_MARKER));

it('sets up a local computer from any folder in one command and re-runs safely', (t) => {
  const w = world(t);
  const dev = path.join(w.home, 'dev');
  const work = path.join(w.home, 'work');
  w.repo(path.join(dev, 'alpha'), 'alpha');
  w.repo(path.join(dev, 'group', 'beta'), 'beta');
  w.repo(path.join(work, 'gamma'), 'gamma');
  fs.mkdirSync(path.join(w.home, '.claude'));
  const mine = { type: 'command', command: 'echo mine' };
  fs.writeFileSync(
    path.join(w.home, '.claude', 'settings.json'),
    JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [mine] }] } }),
  );
  const store = ['--store', 'personal/memory', '--store-account', 'personal'];

  assert.equal(w.run(['setup', ...store], { code: 1 }).error, 'invalid_argument', 'needs a folder');
  assert.equal(w.run(['setup', ...store, '--personl', dev], { code: 1 }).error, 'invalid_argument');
  assert.equal(w.run(['setup', ...store, '--personal', path.join(w.home, 'nope')], { code: 1 }).error, 'invalid_path');

  // Run from an unrelated folder: roots are absolute and every repository below them counts.
  assert.equal(w.run(['setup', ...store, '--work', work], { code: 1 }).error, 'invalid_argument', 'no summary-only roots');
  const first = w.run(['setup', ...store, '--personal', dev], { cwd: os.tmpdir() });
  assert.equal(first.ok, true);
  assert.deepEqual(
    first.workspaces.map((x: { path: string; profile: string }) => [x.path, x.profile]),
    [[dev, 'personal']],
  );
  assert.deepEqual(first.capture.repos.sort(), ['github.com/demo/alpha', 'github.com/demo/beta']);
  // A root restricted with init (older setups) stays restricted when setup runs again.
  w.run(['init', '--root', work, '--profile', 'work']);
  assert.equal(first.hooks.installed, true);
  assert.equal(first.installed.length, 3);
  if (process.platform !== 'darwin') assert.equal(first.scheduled.installed, false);
  const events = path.join(w.store, 'events');
  assert.ok(fs.readdirSync(events).length, 'first capture uploaded');
  assert.ok(fs.existsSync(path.join(w.store, 'workstreams.json')));

  // Existing settings survive; one hook per event, pointing at this home.
  const merged = w.settings();
  assert.equal(merged.model, 'x');
  assert.deepEqual(merged.hooks.Stop[0].hooks[0], mine);
  assert.equal(ours(merged.hooks.Stop).length, 1);
  assert.equal(ours(merged.hooks.SessionEnd).length, 1);
  assert.match(ours(merged.hooks.Stop)[0]!.command, /hook stop # daytrace-hook$/);
  assert.ok(ours(merged.hooks.Stop)[0]!.command.includes(w.env.DAYTRACE_HOME!));

  // Re-running adds a folder, keeps the old ones and never relaxes the work folder.
  const extra = w.repo(path.join(w.home, 'side', 'delta'), 'delta');
  const again = w.run(['setup', '--personal', path.dirname(extra), '--personal', work]);
  assert.equal(again.ok, true);
  const byPath = Object.fromEntries(again.workspaces.map((x: { path: string }) => [x.path, x]));
  assert.equal(Object.keys(byPath).length, 3);
  assert.equal(byPath[work].profile, 'work');
  assert.ok(again.capture.repos.includes('github.com/demo/delta'));
  const twice = w.settings();
  assert.equal(ours(twice.hooks.Stop).length, 1);
  assert.equal(ours(twice.hooks.SessionEnd).length, 1);
  assert.equal(twice.hooks.Stop.length, 2);

  const doctor = w.run(['doctor']);
  assert.deepEqual(doctor.hooks.events, ['Stop', 'SessionEnd']);
  assert.equal(doctor.last_capture.ok, true);
  assert.equal(doctor.last_capture.trigger, 'setup');
  assert.equal(doctor.roots.length, 3);
  assert.equal(doctor.env, 'local');
  if (process.platform !== 'darwin') assert.equal(doctor.schedule.supported, false);

  // Another store is refused; a remote failure keeps local setup and reports exit 1.
  assert.equal(w.run(['setup', '--store', 'other/store', '--personal', dev], { code: 1 }).error, 'store_mismatch');
  const offline = w.run(['setup', '--personal', dev], { code: 1, env: { FAIL_GH: '1' } });
  assert.equal(offline.ok, false);
  assert.equal(offline.error, 'remote_unavailable');
  assert.equal(offline.capture.repos.length, 4, 'still indexed locally');
});

it('refuses to rewrite unreadable Claude Code settings', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-hooks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  t.after(() => (old === undefined ? delete process.env.CLAUDE_CONFIG_DIR : (process.env.CLAUDE_CONFIG_DIR = old)));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '{ "hooks": ');
  const result = installClaudeHooks(path.join(dir, 'data'));
  assert.equal(result.installed, false);
  assert.match(String(result.warning), /unchanged/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "hooks": ');
  fs.writeFileSync(file, '{}');
  assert.equal(installClaudeHooks(path.join(dir, 'data')).installed, true);
});

it('runs one background capture at a time and catches work flagged meanwhile', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-worker-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const old = process.env.DAYTRACE_HOOK_INTERVAL;
  process.env.DAYTRACE_HOOK_INTERVAL = '0';
  t.after(() =>
    old === undefined ? delete process.env.DAYTRACE_HOOK_INTERVAL : (process.env.DAYTRACE_HOOK_INTERVAL = old),
  );
  const dirty = path.join(home, 'capture.dirty');
  const lock = path.join(home, 'capture.lock');

  assert.equal(await runCaptureWorker(async () => 0, home), 0, 'nothing flagged');
  fs.writeFileSync(dirty, 'stop\n');
  let calls = 0;
  const rounds = await runCaptureWorker(async () => {
    calls++;
    // A hook fires while the first capture runs.
    if (calls === 1) fs.writeFileSync(dirty, 'stop\n');
    return 0;
  }, home);
  assert.equal(rounds, 2);
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(dirty), false);

  // A live holder keeps the work queued for itself.
  fs.writeFileSync(dirty, 'stop\n');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  assert.equal(await runCaptureWorker(async () => 0, home), 0);
  assert.ok(fs.existsSync(dirty));
  // A dead holder's lock is recovered.
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
  assert.equal(await runCaptureWorker(async () => 0, home), 1);
  // Even if every capture fails, the worker stops after a bounded number of rounds.
  let failures = 0;
  fs.writeFileSync(dirty, 'stop\n');
  await runCaptureWorker(async () => {
    failures++;
    fs.writeFileSync(dirty, 'stop\n');
    return 1;
  }, home);
  assert.equal(failures, 5);
});

it('initializes a cloud VM from its setup script and captures every checkout through the hook', async (t) => {
  const w = world(t);
  const checkouts = path.join(w.dir, 'checkouts');
  const one = w.repo(path.join(checkouts, 'one'), 'one');
  const two = w.repo(path.join(checkouts, 'two'), 'two');
  const store = ['--store', 'personal/memory', '--store-account', 'personal'];

  // The setup script runs before the store is reachable: warn, never fail the session start.
  const early = w.run(['cloud-init', ...store], { cwd: one, env: { FAIL_GH: '1' } });
  assert.equal(early.ok, true);
  assert.equal(early.root, checkouts, 'inside a checkout, the parent folder is watched');
  assert.equal(early.env, 'cloud');
  assert.match(early.warnings.join(' '), /repositories/);
  assert.equal(w.run(['cloud-init', ...store, '--rot', checkouts], { code: 1 }).error, 'invalid_argument');
  const config = JSON.parse(fs.readFileSync(path.join(w.env.DAYTRACE_HOME!, 'config.json'), 'utf8'));
  assert.equal(config.env, 'cloud');
  assert.equal(config.machine_id, undefined, 'a cached setup snapshot must not share one machine ID');

  // Re-run from the folder that holds the checkouts, now with access.
  const ready = w.run(['cloud-init', ...store], { cwd: checkouts });
  assert.equal(ready.root, checkouts);
  assert.equal(ready.workspaces.length, 1);
  assert.deepEqual(ready.warnings, []);

  // One session starts in `one`, then edits `two`, and gets a generated title.
  const session = path.join(w.home, '.claude', 'projects', 'x', 'jump.jsonl');
  fs.mkdirSync(path.dirname(session), { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(
    session,
    [
      { type: 'user', sessionId: 'jump', cwd: one, timestamp: at, message: { content: 'fix the ledger import' } },
      { type: 'user', sessionId: 'jump', cwd: two, timestamp: at, message: { content: 'now patch the exporter' } },
      { type: 'ai-title', sessionId: 'jump', aiTitle: 'Ledger importer rescue' },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  // Claude Code runs the installed Stop hook command through a shell, from anywhere.
  const command = ours(w.settings().hooks.Stop)[0]!.command;
  const hook = spawnSync('/bin/sh', ['-c', command], {
    cwd: two,
    env: { ...w.env, DAYTRACE_HOME: '/nonexistent-overridden', DAYTRACE_HOOK_INTERVAL: '0' },
    input: JSON.stringify({ hook_event_name: 'Stop', cwd: two }),
    encoding: 'utf8',
  });
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(hook.stdout + hook.stderr, '', 'hooks stay silent');
  const last = path.join(w.env.DAYTRACE_HOME!, 'last-capture.json');
  const lock = path.join(w.env.DAYTRACE_HOME!, 'capture.lock');
  for (let i = 0; i < 600 && !(fs.existsSync(last) && !fs.existsSync(lock)); i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  const record = JSON.parse(fs.readFileSync(last, 'utf8'));
  assert.equal(record.trigger, 'hook', fs.readFileSync(path.join(w.env.DAYTRACE_HOME!, 'logs', 'capture.log'), 'utf8'));
  assert.equal(record.ok, true);
  assert.equal(record.repos, 2);

  const machine = JSON.parse(fs.readFileSync(path.join(w.env.DAYTRACE_HOME!, 'config.json'), 'utf8')).machine_id;
  assert.match(machine, /^cloud-\d{8}-[0-9a-f]{8}$/);
  const uploaded = fs.readdirSync(path.join(w.store, 'events', machine)).map((f) =>
    fs.readFileSync(path.join(w.store, 'events', machine, f), 'utf8'),
  );
  const text = uploaded.join('');
  for (const repoId of ['github.com/demo/one', 'github.com/demo/two']) assert.ok(text.includes(repoId), repoId);
  assert.ok(text.includes('agent_session'), 'the session spanning both approved repositories is uploaded');
  assert.ok(fs.existsSync(path.join(w.store, 'transcripts')));

  // The generated title and the request are searchable on the next machine.
  const other = { DAYTRACE_HOME: path.join(w.dir, 'laptop'), DAYTRACE_ENV: 'local' };
  w.run(['setup', ...store, '--personal', path.join(w.dir, 'store'), '--no-hooks', '--no-schedule', '--no-agents'], {
    env: other,
  });
  const found = w.run(['recall', 'ledger importer', '--fast'], { env: other });
  assert.ok(JSON.stringify(found).includes('Ledger importer rescue'), JSON.stringify(found));
  void two;
});

it('adds checkouts a cloud session used outside the checkout folder', (t) => {
  const w = world(t);
  const checkouts = path.join(w.dir, 'checkouts');
  const one = w.repo(path.join(checkouts, 'one'), 'one');
  // Cloned mid-session next to the home folder, and a tool checkout that must stay out.
  const other = w.repo(path.join(w.home, 'other'), 'other');
  const nvim = w.repo(path.join(w.home, '.config', 'nvim'), 'nvim');
  const store = ['--store', 'personal/memory', '--store-account', 'personal'];
  w.run(['cloud-init', ...store], { cwd: checkouts });

  const at = new Date().toISOString();
  const edit = (file: string) => ({
    type: 'assistant',
    sessionId: 'pair',
    cwd: one,
    timestamp: at,
    message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: file } }] },
  });
  const log = path.join(w.home, '.claude', 'projects', 'x', 'pair.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(
    log,
    [
      { type: 'user', sessionId: 'pair', cwd: one, timestamp: at, message: { content: 'fix the shared parser in both' } },
      edit(path.join(one, 'README.md')),
      edit(path.join(other, 'src', 'parser.ts')),
      edit(path.join(nvim, 'init.lua')),
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  const first = w.run(['capture', '--maintenance']);
  assert.deepEqual(first.adopted, [other]);
  assert.deepEqual(first.repos.map((r: { repo_id: string }) => r.repo_id).sort(), [
    'github.com/demo/one',
    'github.com/demo/other',
  ]);
  const config = JSON.parse(fs.readFileSync(path.join(w.env.DAYTRACE_HOME!, 'config.json'), 'utf8'));
  assert.deepEqual(
    config.workspaces.map((x: { path: string }) => x.path),
    [checkouts, other],
    'kept for later captures',
  );
  const machine = config.machine_id;
  const text = fs
    .readdirSync(path.join(w.store, 'events', machine))
    .map((f) => fs.readFileSync(path.join(w.store, 'events', machine, f), 'utf8'))
    .join('');
  assert.ok(text.includes('github.com/demo/other'), "the other repository's commits are uploaded");
  assert.ok(text.includes('"session_id":"pair"'), 'the conversation is uploaded');
  assert.ok(!text.includes('github.com/demo/nvim'));
  assert.ok(fs.readdirSync(path.join(w.store, 'transcripts'), { recursive: true }).length);

  // The next capture scans it as a registered root; nothing new to adopt.
  const next = w.run(['capture', '--maintenance']);
  assert.equal(next.adopted, undefined);
  assert.ok(next.repos.some((r: { repo_id: string }) => r.repo_id === 'github.com/demo/other'));
});

it('explains missing or logged-out GitHub CLI and uploads on the next automatic capture', (t) => {
  const w = world(t);
  const dev = path.join(w.home, 'dev');
  w.repo(path.join(dev, 'alpha'), 'alpha');
  const args = ['setup', '--store', 'personal/memory', '--store-account', 'personal', '--personal', dev];
  // No gh on PATH at all: only git is reachable.
  const bare = path.join(w.dir, 'bare');
  fs.mkdirSync(bare);
  const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.symlinkSync(git, path.join(bare, 'git'));
  const missing = w.run(args, { code: 1, env: { PATH: bare } });
  assert.match(missing.message, /gh\) is not installed.*gh auth login/);
  assert.match(missing.next, /next automatic capture uploads/);
  assert.equal(missing.capture.repos.length, 1, 'indexed locally anyway');
  // gh installed but never logged in.
  const loggedOut = path.join(w.dir, 'logged-out');
  fs.mkdirSync(loggedOut);
  fs.writeFileSync(
    path.join(loggedOut, 'gh'),
    '#!/bin/sh\necho "To get started with GitHub CLI, please run:  gh auth login" >&2\nexit 4\n',
    { mode: 0o700 },
  );
  const out = w.run(args, { code: 1, env: { PATH: loggedOut + path.delimiter + bare } });
  assert.match(out.message, /not logged in as personal\. Run: gh auth login/);
  assert.equal(fs.existsSync(path.join(w.store, 'events')), false);

  // After logging in, the next unattended capture uploads what setup indexed.
  const later = w.run(['capture', '--scheduled', '--maintenance']);
  assert.equal(later.sync.outbox, 0);
  const machine = JSON.parse(fs.readFileSync(path.join(w.env.DAYTRACE_HOME!, 'config.json'), 'utf8')).machine_id;
  const text = fs
    .readdirSync(path.join(w.store, 'events', machine))
    .map((f) => fs.readFileSync(path.join(w.store, 'events', machine, f), 'utf8'))
    .join('');
  assert.ok(text.includes('github.com/demo/alpha'));
});

it('keeps agent help and installed skills in step with setup, adoption and GitHub login guidance', (t) => {
  const w = world(t);
  const guide = w.run(['agents', 'help', '--json']);
  const text = guide.steps.map((s: { guidance: string; commands: string[] }) => s.guidance + '\n' + s.commands.join('\n')).join('\n');
  for (const needle of [' setup --store OWNER/REPO --store-account LOGIN --personal DIR', ' cloud-init --store', 'gh auth login', 'adds any other checkout', 'never block upload'])
    assert.ok(text.includes(needle), needle);
  assert.ok(!text.includes('--profile work'));
  const installed = w.run([
    'setup',
    '--store',
    'personal/memory',
    '--store-account',
    'personal',
    '--personal',
    w.home,
    '--offline',
    '--no-schedule',
    '--no-hooks',
  ]).installed;
  assert.deepEqual(installed, [
    path.join(w.home, '.agents', 'skills', 'daytrace', 'SKILL.md'),
    path.join(w.home, '.claude', 'skills', 'daytrace', 'SKILL.md'),
    path.join(w.home, '.gemini', 'config', 'skills', 'daytrace', 'SKILL.md'),
  ]);
  const skill = fs.readFileSync(path.join(w.home, '.claude', 'skills', 'daytrace', 'SKILL.md'), 'utf8');
  assert.match(skill, /setup --store personal\/memory --store-account personal --personal DIR/);
  assert.match(skill, /gh auth login as personal/);
  assert.match(skill, /adds other checkouts the session worked in/);
  // Collection is automatic; reading is on demand and the current workspace wins.
  const description = /^description: (.*)$/m.exec(skill)?.[1] ?? '';
  assert.match(description, /only when the user asks about earlier work/);
  assert.match(description, /저번에 하던 거 어디였지/);
  assert.match(description, /Not for ordinary tasks/);
  assert.ok(!/: /.test(description), 'plain YAML scalar');
  assert.match(skill, /the current workspace wins/);
  assert.match(skill, /Do not run Daytrace at task start/);
  for (const body of [skill, text]) {
    assert.ok(!body.includes('recent --pull'), 'no refresh ritual');
    assert.ok(!/At task start, run|On startup use|At milestones/.test(body));
  }
  assert.match(text, /do not read Daytrace/);
  assert.match(text, /current workspace wins/);
});

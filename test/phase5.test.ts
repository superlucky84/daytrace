import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { DaytraceStore, writeDistilledTranscriptGz, type Workstream } from '../src/index.js';
import { query } from '../src/ai/commands.js';
import { MAX_PROMPT, provider, TOP_K } from '../src/ai/provider.js';
import { cluster, DAY, queueSummary, recall, summarize } from '../src/ai/pipeline.js';
import { plist, manageLaunchAgent } from '../src/skills/schedule.js';
import { guarded } from './support/env.js';

function fixture(t: TestContext) {
  const store = new DaytraceStore();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-p5-'));
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true });
  });
  const now = Date.now();
  const add = (id: string, extra: Partial<Workstream> = {}) => {
    store.setRepoPolicy({ repo_id: id, profile: 'personal', policy: 'full', updated_at: now });
    store.setMachinePath({ repo_id: id, machine_id: 'm', local_path: '/local/' + id, updated_at: now });
    return store.upsertWorkstream({
      title: '결제 ' + id,
      workstream_id: id,
      summary: '결제 재시도',
      tags: ['payment'],
      repos: [id],
      status: 'active',
      last_activity_at: now,
      branches: [],
      docs: [],
      sessions: [],
      open_items: ['검증'],
      ...extra,
    });
  };
  return { dir, store, now, add };
}

it('summarizes one idle archive revision once and retries failed AI', (t) => {
  const { dir, store, now, add } = fixture(t);
  const s = { session_id: 's', provider: 'codex' as const };
  const { relRef } = writeDistilledTranscriptGz(dir, {
    ...s,
    schema_version: 1,
    touched_files: [],
    updated_at: new Date(now).toISOString(),
    turns: [{ role: 'user', text: 'hello' }],
  });
  add('r', { sessions: [{ ...s, transcript_ref: relRef }] });
  queueSummary(store, 'r', relRef, now);
  let calls = 0;
  const ai = (prompt: string) => {
    calls++;
    assert.match(prompt, /hello/);
    return JSON.stringify({
      summary: '승인 로직',
      decisions: ['재시도'],
      open_items: ['수정'],
      tags: ['api'],
    });
  };
  assert.equal(summarize(store, dir, ai, false, now).summarized, 0);
  assert.equal(
    summarize(
      store,
      dir,
      () => {
        throw Error('offline');
      },
      true,
    ).failed,
    1,
  );
  assert.equal(summarize(store, dir, ai, false, now + DAY).summarized, 1);
  assert.equal(summarize(store, dir, ai, true).summarized, 0);
  assert.equal(calls, 1);
  assert.equal(store.getWorkstream('r')?.summary, '승인 로직');
  assert.deepEqual(store.getWorkstream('r')?.decisions, ['재시도']);
  queueSummary(store, 'r', relRef, now + 1);
  assert.equal(summarize(store, dir, ai, true).summarized, 1);
  assert.equal(calls, 2);
});

it('selects active work across repos and limits recall to bounded local candidates', (t) => {
  const { add, store, now } = fixture(t);
  add('old', { last_activity_at: now - 9 * DAY });
  add('orders');
  add('payments');
  assert.equal(cluster(store, () => '{"index":1}', 'orders', 'billing', now)?.workstream_id, 'payments');
  assert.equal(cluster(store, undefined, 'old', 'billing', now), undefined);
  for (let i = 0; i < 25; i++) add('api' + i, { summary: '결제 ' + 'x'.repeat(5000) });
  const fast = recall(store, '결제');
  assert.equal(fast.matches.length, TOP_K);
  let prompt = '';
  const ranked = recall(store, '결제', (input) => {
    prompt = input;
    return '{"index":1}';
  });
  assert.ok(prompt.length <= MAX_PROMPT && prompt.length > 1);
  assert.equal(ranked.mode, 'ai');
  assert.equal(ranked.matches[0]?.workstream_id, fast.matches[1]?.workstream_id);
  assert.deepEqual(
    recall(store, '결제', () => 'invalid'),
    fast,
  );
  assert.deepEqual(
    recall(store, '결제', () => {
      throw Error();
    }),
    fast,
  );
  assert.equal(provider('codex', 'cloud', false), undefined);
  assert.equal(provider('claude', 'local', true), undefined);
});

it('renders paths, deleted branches and grouped reports without forwarding private material', (t) => {
  const { add, store, now } = fixture(t);
  add('payment', {
    status: 'merged',
    branches: [{ name: 'fix', repo_id: 'payment', state: 'merged_deleted', last_seen_at: now }],
    docs: [{ repo_id: 'payment', kind: 'shared', rel_path: 'docs/order.md' }],
  });
  add('private', { summary: 'sensitive' });
  store.setRepoPolicy({ repo_id: 'private', policy: 'local-only', profile: 'work', updated_at: now });
  const find = query(store, 'm', 'local', 'recall', ['저번에 결제 쪽 손대던 문서']);
  assert.match(find.human, /merged_deleted/);
  assert.match(find.human, /\/local\/payment\/docs\/order.md/);
  for (const format of ['retro', 'weekly', 'standup']) {
    let input = '';
    const report = query(store, 'm', 'local', 'report', ['--format', format, '--since', '7d'], (p) => {
      input = p;
      return '{"overview":"이번 주"}';
    });
    assert.doesNotMatch(input, /sensitive/);
    assert.match(report.human, /이번 주/);
    assert.match(report.human, /payment/);
  }
  assert.doesNotMatch(query(store, 'm', 'local', 'brief', []).human, /payment/);
  assert.match(query(store, 'm', 'local', 'recent', ['--repo', 'private']).human, /sensitive/);
});

it('runs capture, cloud checkpoint, offline recall, timeline and failed sync via CLI', (t) => {
  const { dir } = fixture(t);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-b', 'main');
  git(
    '-c',
    'user.email=test@example.org',
    '-c',
    'user.name=test',
    'commit',
    '--allow-empty',
    '-m',
    '결제 시작',
  );
  git('remote', 'add', 'origin', 'https://github.com/acme/payment.git');
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh
case "$2" in
user) echo demo ;;
repos/demo/daytrace-store) echo '{"private":true}' ;;
*) if [ "$4" = PUT ]; then cat >/dev/null; echo '{}'; else echo 'HTTP 404' >&2; exit 1; fi ;;
esac
`,
    { mode: 0o700 },
  );
  const cli = path.resolve('bin/daytrace.js');
  function run(args: string[], status = 0) {
    const res = spawnSync(process.execPath, [cli, ...args, '--json'], {
      encoding: 'utf8',
      cwd: repo,
      env: guarded({
        HOME: dir,
        PATH: dir + ':' + process.env.PATH,
        DAYTRACE_ENV: 'cloud',
        DAYTRACE_HOME: path.join(dir, 'data'),
      }),
    });
    assert.equal(res.status, status, res.stdout + res.stderr);
    return JSON.parse(res.stdout);
  }
  run(['init', '--root', repo, '--ai-provider', 'codex']);
  assert.ok(run(['capture', '--fast']).sync.writes > 0);
  assert.equal(run(['capture', '--no-agents', '--maintenance']).maintenance, undefined);
  const capture = ['capture', '--root', '.', '--maintenance', '--fast'];
  assert.deepEqual(
    run(capture).maintenance.map((job: { action: string }) => job.action),
    ['archive', 'gc', 'compact'],
  );
  assert.equal(run(capture).maintenance, undefined);
  assert.equal(run(['capture', '--scheduled', '--maintenance']).maintenance, undefined);
  assert.equal(run(['recent', '--fast']).results.length, 1);
  const checkpoint = run(['checkpoint', '재시도 결정 PASSWORD=shouldnotappear']);
  assert.doesNotMatch(JSON.stringify(checkpoint), /shouldnotappear/);
  const id = checkpoint.workstream_id;
  assert.equal(run(['recall', '재시도', '--fast']).results[0].workstream_id, id);
  assert.ok(run(['show', id]).events.some((e: { kind: string }) => e.kind === 'checkpoint'));
  assert.equal(run(['report', '--format', 'weekly']).groups.length, 1);
  assert.equal(run(['brief']).groups.length, 1);
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\nexit 1\n');
  assert.match(run(['capture'], 1).message, /outbox=/);
  assert.equal(run(['recent']).results[0].workstream_id, id);
  assert.ok(run(['doctor'], 1).outbox > 0);
});

it('builds a one-shot launch agent with escaped arguments', () => {
  const xml = plist('/x & y/node', '/bin/cli.js', '/a<b', '/bin');
  assert.match(xml, /x &amp; y/);
  assert.match(xml, /a&lt;b/);
  assert.match(xml, /StartInterval.*600/);
  assert.match(xml, /capture/);
  assert.doesNotMatch(xml, /KeepAlive|GH_TOKEN/);
  const scoped = plist('node', 'cli', 'home', 'path', 600, false, ['--root', '/a & b', '--no-agents']);
  assert.match(scoped, /--root<.string><string>\/a &amp; b<.string><string>--no-agents/);
});

it('runs each configured headless adapter with bounded stdin and no GitHub token', (t) => {
  const { dir } = fixture(t);
  for (const bin of ['codex', 'claude', 'agy']) {
    fs.writeFileSync(
      path.join(dir, bin),
      `#!/bin/sh
test -z "$GH_TOKEN" && test -z "$GITHUB_TOKEN" || exit 2
grep -q 'hello' || exit 3
echo '{"index":0}'
`,
      { mode: 0o700 },
    );
  }
  const code = `
    import {provider} from './dist/ai/provider.js';
    for(const name of ['claude','codex','antigravity']) {
      const ai=provider(name,'local',false);
      if(JSON.parse(ai('hello')).index!==0)process.exit(1);
    }`;
  execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { PATH: dir + ':' + process.env.PATH, HOME: dir, GH_TOKEN: 'fake', GITHUB_TOKEN: 'fake' },
  });
});

it('registers, replaces and removes launchd jobs without a resident daemon', (t) => {
  const { dir } = fixture(t);
  const oldHome = process.env.DAYTRACE_HOME;
  process.env.DAYTRACE_HOME = path.join(dir, 'data');
  t.after(() => (oldHome === undefined ? delete process.env.DAYTRACE_HOME : (process.env.DAYTRACE_HOME = oldHome)));
  const calls: string[] = [];
  let active = false;
  const fake = (...args: string[]) => {
    calls.push(args.join(' '));
    if (args[0] === 'bootstrap') active = true;
    if (args[0] === 'bootout') active = false;
    return { status: args[0] === 'print' && !active ? 1 : 0, stderr: '' };
  };
  assert.throws(() => manageLaunchAgent('install', false, dir, 501, fake), /Register/);
  const { file } = manageLaunchAgent('install', true, dir, 501, fake);
  assert.ok(fs.existsSync(file) && active);
  manageLaunchAgent('install', true, dir, 501, fake);
  assert.ok(active);
  manageLaunchAgent('uninstall', true, dir, 501, fake);
  assert.equal(active, false);
  assert.ok(!fs.existsSync(file));
  assert.equal(calls.filter((c) => c === 'bootout gui/501/io.daytrace.capture').length, 2);
});

import { intervalSeconds } from '../src/skills/schedule.js';
it('finds older sessions and applies the configured policy before another scan', (t) => {
  const { store, add, now } = fixture(t);
  const session = { provider: 'claude' as const, session_id: 'first' };
  add('legacy', { last_activity_at: now - 30 * DAY, sessions: [session] });
  for (let i = 0; i < 205; i++) add('new' + i);
  assert.equal(cluster(store, undefined, 'legacy', '', now, session)?.workstream_id, 'legacy');
  store.applyPolicies('m', [{ path: '/local', profile: 'work', policy: 'local-only' }]);
  let calls = 0;
  const ai = () => {
    calls++;
    return '{}';
  };
  query(store, 'm', 'local', 'brief', [], ai);
  query(store, 'm', 'local', 'recall', ['결제', '--ai-query'], ai);
  assert.equal(calls, 0);
  assert.equal(store.filteredWorkstreams(now - DAY, false, 'legacy').length, 0);
});
it('keeps raw queries out of model input and validates launch intervals', (t) => {
  const { store, add } = fixture(t);
  add('r');
  let prompt = '';
  const ai = (p: string) => {
    prompt = p;
    return '{"index":0}';
  };
  query(store, 'm', 'local', 'recall', ['결제 confidential'], ai);
  assert.equal(prompt, '');
  recall(store, '결제 confidential', ai);
  assert.doesNotMatch(prompt, /confidential/);
  assert.equal(intervalSeconds('15m'), 900);
  assert.throws(() => intervalSeconds('0m'));
  assert.match(plist('a', 'b', 'c', 'd', intervalSeconds('15m')), /900/);
});
it('keeps early decisions and resumes summary chunks after failure', (t) => {
  const { store, add, now, dir } = fixture(t);
  const s = { session_id: 'long', provider: 'codex' as const };
  const turns = Array.from({ length: 70 }, (_, i) => ({ role: 'user' as const, text: 'turn-' + i }));
  const { relRef } = writeDistilledTranscriptGz(dir, {
    ...s,
    turns,
    touched_files: [],
    schema_version: 1,
    updated_at: new Date(now).toISOString(),
  });
  add('r', { sessions: [{ ...s, transcript_ref: relRef }] });
  queueSummary(store, 'r', relRef, now, turns);
  let count = 0;
  const ai = (p: string) => {
    count++;
    if (count === 2) throw Error('offline');
    return JSON.stringify({ summary: 'part', decisions: p.includes('turn-0') ? ['first'] : ['later'] });
  };
  assert.equal(summarize(store, dir, ai, true).failed, 1);
  assert.equal(summarize(store, dir, ai, true).summarized, 2);
  assert.deepEqual(store.getWorkstream('r')?.decisions, ['first', 'later']);
  assert.equal(count, 4);
});

it('records safe AI diagnostics and applies changed root policy to CLI reports', (t) => {
  const { dir } = fixture(t);
  const home = path.join(dir, 'home');
  const db = new DaytraceStore(path.join(home, 'daytrace.sqlite'));
  db.setMachinePath({ machine_id: 'm', repo_id: 'r', local_path: dir, updated_at: 1 });
  db.setRepoPolicy({ repo_id: 'r', policy: 'full', profile: 'personal', updated_at: 1 });
  db.upsertWorkstream({
    workstream_id: 's',
    title: 's',
    summary: 'private text',
    status: 'active',
    last_activity_at: Date.now(),
    repos: ['r'],
    branches: [],
    docs: [],
    sessions: [],
    open_items: [],
    tags: [],
  });
  db.close();
  const cfg = (policy: string) =>
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        schema_version: 1,
        machine_id: 'm',
        ai_provider: 'claude',
        workspaces: [{ path: dir, profile: 'personal', policy }],
      }),
    );
  const run = (cmd: string) =>
    JSON.parse(
      execFileSync(process.execPath, ['bin/daytrace.js', cmd, '--json'], {
        encoding: 'utf8',
        env: guarded({ HOME: dir, DAYTRACE_HOME: home, PATH: dir, DAYTRACE_ENV: 'local' }),
      }),
    );
  cfg('local-only');
  assert.deepEqual(run('brief').ai_fallbacks, []);
  cfg('full');
  assert.deepEqual(run('brief').ai_fallbacks, ['cli_missing']);
  const status = spawnSync(process.execPath, ['bin/daytrace.js', 'doctor', '--json'], {
    encoding: 'utf8',
    env: guarded({ HOME: dir, DAYTRACE_HOME: home, PATH: dir }),
  });
  assert.equal(JSON.parse(status.stdout).last_ai_fallback.reason, 'cli_missing');
});

it('keeps the scheduled CLI runnable when the npx cache disappears', (t) => {
  const { dir } = fixture(t);
  const cache = path.join(dir, '_npx', 'example', 'node_modules', '@kimjinwoo', 'daytrace');
  const home = path.join(dir, 'data');
  fs.mkdirSync(cache, { recursive: true });
  for (const part of ['package.json', 'bin', 'dist'])
    fs.cpSync(path.resolve(part), path.join(cache, part), { recursive: true });
  const oldCli = process.argv[1]!;
  const oldHome = process.env.DAYTRACE_HOME;
  try {
    process.env.DAYTRACE_HOME = home;
    process.argv[1] = path.join(cache, 'bin/daytrace.js');
    const result = manageLaunchAgent(
      'install',
      true,
      dir,
      501,
      () => ({ status: 0, stderr: '' }),
      600,
      false,
      ['--root', dir, '--no-agents'],
    );
    const xml = fs.readFileSync(result.file, 'utf8');
    assert.ok(!xml.includes('_npx'));
    const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
    const script = path.join(home, 'runtime', version, 'bin/daytrace.js');
    assert.ok(xml.includes(script));
    assert.ok(xml.includes('<key>RunAtLoad</key>'), 'runs again after login or reboot');
    fs.rmSync(path.join(dir, '_npx'), { recursive: true });
    assert.equal(
      execFileSync(process.execPath, [script, '--version'], { encoding: 'utf8' }).trim(),
      JSON.parse(fs.readFileSync('package.json', 'utf8')).version,
    );
  } finally {
    process.argv[1] = oldCli;
    if (oldHome === undefined) delete process.env.DAYTRACE_HOME;
    else process.env.DAYTRACE_HOME = oldHome;
  }
});

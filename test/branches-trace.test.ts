import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import {
  DaytraceStore,
  hostPolicy,
  hostRules,
  scanAgentLogs,
  scanWorkspaces,
  withEventId,
  type DistilledTurn,
  type WorkspaceRootConfig,
} from '../src/index.js';
import { branches, type BranchRow } from '../src/ai/branches.js';
import { inspectClone, readHeads } from '../src/ai/live-git.js';
import { trace } from '../src/ai/trace.js';
import { relatedCapture } from '../src/collectors/related.js';
import { sync } from '../src/sync/engine.js';
import { guarded } from './support/env.js';
import { Remote } from '../src/sync/gh-api.js';
import { github } from './support/github.js';
import { codec } from './support/store.js';

const DAY = 86_400_000;
const repo_id = 'github.com/demo/shop';
const identity = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Dev',
  GIT_AUTHOR_EMAIL: 'dev@example.com',
  GIT_COMMITTER_NAME: 'Dev',
  GIT_COMMITTER_EMAIL: 'dev@example.com',
};

function world(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dt-look-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  /** A checkout with one commit on main. `age` is in days. */
  const checkout = (at: string, remote = 'git@github.com:demo/shop.git') => {
    const root = path.join(dir, at);
    fs.mkdirSync(root, { recursive: true });
    const git = (args: string[], age = 0) => {
      const when = new Date(Date.now() - age * DAY).toISOString();
      return execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, ...identity, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
      }).trim();
    };
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    const commit = (file: string, subject: string, age = 0) => {
      write(file, subject + '\n' + 'line\n'.repeat(20));
      git(['add', '.']);
      git(['commit', '-qm', subject], age);
      return git(['rev-parse', 'HEAD']);
    };
    git(['init', '-q', '-b', 'main']);
    if (remote) git(['remote', 'add', 'origin', remote]);
    commit('readme.txt', 'first commit', 200);
    return { root, git, write, commit };
  };
  const open = (...args: ConstructorParameters<typeof DaytraceStore>) => {
    const store = new DaytraceStore(...args);
    t.after(() => {
      try {
        store.close();
      } catch {
        /* closed by the test */
      }
    });
    return store;
  };
  return { dir, checkout, open };
}

const personal = (dir: string, policy?: WorkspaceRootConfig['policy']): WorkspaceRootConfig => ({
  path: dir,
  profile: 'personal',
  ...(policy ? { policy } : {}),
});
const scan = (store: DaytraceStore, workspaces: WorkspaceRootConfig[], more = {}) =>
  scanWorkspaces({ store, workspaces, machineId: 'mac', env: 'local', ...more });
const policy = (store: DaytraceStore, id = repo_id) => store.getRepoPolicy(id)?.policy;

/** A conversation held on this computer. */
function talk(
  store: DaytraceStore,
  session_id: string,
  turns: DistilledTurn[],
  { at = Date.now(), branch = undefined as string | undefined, repo = repo_id, card = {} } = {},
) {
  store.indexTranscript({
    schema_version: 1,
    provider: 'claude',
    session_id,
    repo_id: repo,
    branch,
    updated_at: new Date(at).toISOString(),
    touched_files: [],
    turns: turns.map((turn, i) => ({ ts: new Date(at + i * 1000).toISOString(), ...turn })),
  });
  store.upsertWorkstream({
    workstream_id: 'ws-' + session_id,
    title: 'session ' + session_id,
    summary: 'talk',
    summary_rank: 1,
    status: 'active',
    repos: [repo],
    sessions: [{ provider: 'claude', session_id, last_seen_at: at }],
    tags: [],
    branches: [],
    docs: [],
    open_items: [],
    last_activity_at: at,
    ...card,
  });
}
const user = (text: string): DistilledTurn => ({ role: 'user', text });
const agent = (text: string): DistilledTurn => ({ role: 'assistant', text });
const tool = (name: string, target: string): DistilledTurn => ({ role: 'tool_call', name, target });

const list = async (store: DaytraceStore, ...args: string[]) => (await branches(store, 'mac', args)).data.results;
const names = (rows: BranchRow[]) => rows.map((row) => row.branch);

it('lists recent branches with their real state, newest work first', async (t) => {
  const { dir, checkout, open } = world(t);
  const shop = checkout('dev/shop');
  const store = open();
  const roots = [personal(path.join(dir, 'dev'))];
  shop.git(['switch', '-qc', 'feature/empty'], 20);
  shop.git(['switch', '-q', 'main'], 20);
  for (const [name, age] of [['feature/old', 90], ['feature/merged', 5], ['feature/dropped', 4], ['feature/pay', 2]] as const) {
    shop.git(['switch', '-q', 'main']);
    shop.git(['switch', '-qc', name]);
    shop.commit(name.slice(8) + '.txt', 'work on ' + name.slice(8), age);
  }
  scan(store, roots);
  shop.git(['switch', '-q', 'main']);
  shop.git(['merge', '-q', '--no-ff', '-m', 'Merge pull request #7 from demo/merged', 'feature/merged'], 3);
  shop.git(['branch', '-qD', 'feature/merged', 'feature/dropped']);
  scan(store, roots);

  // Everything from here on happens after the last scan.
  shop.git(['switch', '-qc', 'feature/just-started']);
  shop.write('결제 메모.txt', 'not committed');
  const rows = await list(store);
  const row = (name: string) => rows.find((r) => r.branch === name)!;
  assert.equal(rows[0]!.branch, 'feature/just-started');
  assert.deepEqual(
    rows.map((r) => [r.branch, r.state, r.current, r.dirty]).sort(),
    [
      ['feature/dropped', 'deleted_unmerged', false, null],
      ['feature/empty', 'active', false, null],
      ['feature/just-started', 'active', true, true],
      ['feature/merged', 'merged_deleted', false, null],
      ['feature/old', 'active', false, null],
      ['feature/pay', 'active', false, null],
      ['main', 'active', false, null],
    ].sort(),
  );
  assert.equal(names(rows).at(-1), 'feature/old', 'an old branch is still active, but last');
  assert.equal(row('feature/pay').commit?.subject, 'work on pay');
  assert.equal(row('feature/just-started').commit, undefined, 'its last commit belongs to main');
  assert.equal(row('feature/empty').commit, undefined, 'still true after main moved on');
  assert.ok(Math.abs(row('feature/empty').last_activity_at - (Date.now() - 20 * DAY)) < 60_000, 'when it was last checked out');
  assert.equal(row('feature/merged').merged_pr, 7);
  assert.ok(Math.abs(row('feature/pay').last_activity_at - (Date.now() - 2 * DAY)) < 60_000, 'not the scan time');
  assert.equal(row('feature/pay').local_path, shop.root);

  // Deleted after the last scan: classified now, without waiting for the next one.
  shop.git(['branch', '-qD', 'feature/pay']);
  assert.equal((await list(store, 'pay'))[0]!.state, 'deleted_unmerged');

  assert.deepEqual(names(await list(store, '--state', 'merged')), ['feature/merged']);
  assert.deepEqual(names(await list(store, '--state', 'deleted')).sort(), ['feature/dropped', 'feature/pay']);
  assert.ok(!names(await list(store, '--days', '10')).includes('feature/old'), '--days covers active branches too');
  await assert.rejects(list(store, '--state', 'gone'), /--state active, merged, deleted or all/);
  await assert.rejects(list(store, '--days', 'x'), /--days N/);
  await assert.rejects(list(store, '--dyas', '3'), /Unknown option --dyas/);
});

it('hides finished branches and idle default branches after 30 days unless asked', async (t) => {
  const { checkout, dir, open } = world(t);
  checkout('dev/idle', 'git@github.com:demo/idle.git');
  const shop = checkout('dev/shop');
  const store = open();
  scan(store, [personal(path.join(dir, 'dev'))]);
  const at = Date.now() - 45 * DAY;
  store.upsertWorkstream({
    workstream_id: 'ws-gone', title: 'gone', summary: '', status: 'merged', repos: [repo_id], sessions: [], tags: [], docs: [],
    open_items: [], last_activity_at: at,
    branches: [{ repo_id, name: 'feature/gone', state: 'merged_deleted', last_seen_at: at }],
  });
  assert.deepEqual(await list(store), []);
  assert.deepEqual(names(await list(store, '--all')).sort(), ['feature/gone', 'main', 'main']);
  assert.deepEqual(names(await list(store, '--days', '60')), ['feature/gone']);
  shop.write('readme.txt', 'edited on main');
  const [main] = await list(store);
  assert.deepEqual([main!.branch, main!.repo_id, main!.dirty], ['main', repo_id, true]);
});

it('filters branches by name, repository, commit and what was said', async (t) => {
  const { dir, checkout, open } = world(t);
  const shop = checkout('dev/shop');
  const blog = checkout('dev/blog', 'https://github.com/demo/blog.git');
  const store = open();
  shop.git(['switch', '-qc', 'feature/a']);
  shop.commit('a.txt', '결제 재시도 간격 조정');
  blog.git(['switch', '-qc', 'feature/b']);
  blog.commit('b.txt', 'rss feed');
  scan(store, [personal(path.join(dir, 'dev'))]);
  talk(store, 's1', [user('배포 전에 뭘 확인해?'), agent('real-deploy-guard 가 태그를 확인합니다')], { branch: 'feature/a' });
  assert.deepEqual(names(await list(store, '재시도는')), ['feature/a']);
  assert.deepEqual(names(await list(store, 'blog')), ['feature/b', 'main'].filter((n) => n !== 'main'));
  assert.deepEqual(names(await list(store, '--repo', 'demo/blog')), ['feature/b']);
  assert.deepEqual(await list(store, 'rss 결제'), [], 'every word must match');
  const [said] = await list(store, 'real-deploy-guard');
  assert.equal(said!.branch, 'feature/a');
  assert.match(said!.snippets![0]!.text, /real-deploy-guard/, 'shows why it matched');
  assert.equal((await list(store, '재시도'))[0]!.snippets, undefined);
});

it('keeps branches of other computers and of repositories missing here', async (t) => {
  const store = world(t).open();
  store.upsertWorkstream({
    workstream_id: 'ws-remote', title: 'other', summary: 'from the laptop', summary_rank: 1, status: 'active', repos: [repo_id],
    sessions: [], tags: [], docs: [], open_items: [], last_activity_at: Date.now() - DAY,
    branches: [{ repo_id, name: 'feature/laptop', state: 'active', last_seen_at: Date.now() }],
  });
  const [row] = await list(store);
  assert.deepEqual([row!.branch, row!.state, row!.dirty, row!.local_path, row!.summary], ['feature/laptop', 'active', null, null, 'from the laptop']);
});

it('reads renamed, conflicted and oddly named uncommitted files', async (t) => {
  const shop = world(t).checkout('dev/shop');
  shop.commit('old name.txt', 'add');
  shop.commit('conflict.txt', 'base');
  shop.git(['switch', '-qc', 'other']);
  shop.commit('conflict.txt', 'theirs');
  shop.git(['switch', '-q', 'main']);
  shop.commit('conflict.txt', 'ours');
  assert.throws(() => shop.git(['merge', 'other']));
  shop.git(['mv', 'old name.txt', 'new name.txt']);
  shop.write('한글 파일.txt', 'x');
  const state = await inspectClone(shop.root);
  assert.equal(state.current, 'main');
  assert.deepEqual(state.changed!.sort(), ['conflict.txt', 'new name.txt', '한글 파일.txt'].sort());
  shop.git(['checkout', '-qf', '--detach']);
  assert.equal((await inspectClone(shop.root)).current, undefined);
  assert.equal((await inspectClone(path.dirname(shop.root))).heads, undefined, 'not a repository');
});

it('reads the same branches from ref files as Git lists', (t) => {
  const { dir, checkout } = world(t);
  const shop = checkout('dev/shop');
  const same = (root: string) => {
    const listed = shop.git(['-C', root, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads']).split('\n').sort();
    assert.deepEqual([...readHeads(root)!].map((x) => x.join(' ')).sort(), listed);
    return listed.length;
  };
  for (const name of ['feature/a', 'feature/deep/b', '한글']) shop.git(['branch', name]);
  assert.equal(same(shop.root), 4);
  shop.git(['pack-refs', '--all']);
  shop.git(['switch', '-q', 'feature/a']);
  shop.commit('a.txt', 'newer than the packed entry');
  shop.git(['branch', '-qD', '한글']);
  assert.equal(same(shop.root), 3);
  const tree = path.join(dir, 'tree');
  shop.git(['worktree', 'add', '-q', '-b', 'in-tree', tree]);
  assert.equal(same(tree), 4);
  // Formats this reader does not know are left to Git.
  shop.git(['symbolic-ref', 'refs/heads/alias', 'refs/heads/main']);
  assert.equal(readHeads(shop.root), undefined);
  assert.equal(readHeads(dir), undefined);
});

it('traces a file through commits, renames and the requests behind each change', async (t) => {
  const { dir, checkout, open } = world(t);
  const shop = checkout('dev/shop');
  const blog = checkout('dev/blog', 'git@github.com:demo/blog.git');
  blog.commit('src/pay/retry.ts', 'same path in another repository');
  const store = open();
  shop.git(['switch', '-qc', 'feature/pay']);
  shop.commit('src/pay/again.ts', '재시도 추가', 9);
  // `readme.txt` looks almost the same as this file, and must not become part of its history.
  shop.git(['mv', 'src/pay/again.ts', 'src/pay/retry.ts']);
  shop.git(['commit', '-qm', 'rename to retry'], 8);
  shop.commit('unrelated.txt', 'something else', 7);
  scan(store, [personal(path.join(dir, 'dev'))]);
  const file = path.join(shop.root, 'src/pay/retry.ts');
  const ago = (days: number) => ({ at: Date.now() - days * DAY, branch: 'feature/pay' });
  talk(store, 'edited', [
    user('인사말'), agent('안녕하세요'),
    user('간격을 3초로 바꿔줘, 결제사가 1초 재시도를 막아'),
    tool('Read', file), tool('Edit', file), tool('Edit', file),
    agent('retry.ts 의 간격을 3초로 바꿨습니다'), tool('Bash', 'npm test'), agent('테스트 통과'),
  ], ago(6));
  talk(store, 'old-name', [user('재시도 만들어줘'), tool('Write', path.join(shop.root, 'src/pay/again.ts')), agent('만들었습니다')], ago(9));
  talk(store, 'read-only', [user('흐름 설명해줘'), tool('Read', file), agent('설명')], ago(1));
  talk(store, 'mentioned', [user('retry.ts 이름이 어색해'), agent('그대로 두죠')], ago(2));
  talk(store, 'elsewhere', [user('블로그'), tool('Edit', path.join(blog.root, 'src/pay/retry.ts')), agent('고침')], { ...ago(1), repo: 'github.com/demo/blog' });
  talk(store, 'prefix', [user('다른 파일'), tool('Edit', path.join(shop.root, 'lib/src/pay/retry.ts')), agent('고침')], ago(1));

  const at = async (cwd: string, ...args: string[]) => (await trace(store, 'mac', args, cwd)).data;
  const { files, results } = await at(shop.root, 'src/pay/retry.ts');
  assert.deepEqual(files, [{ repo_id, file: 'src/pay/retry.ts', local_path: file }]);
  assert.deepEqual(
    results.map((e) => (e.kind === 'commit' ? e.subject : e.kind === 'session' ? e.session_id + ':' + e.changed : e.kind)),
    ['read-only:false', 'mentioned:false', 'edited:true', 'rename to retry', 'old-name:true', '재시도 추가'],
  );
  const edited = results.find((e) => e.kind === 'session' && e.session_id === 'edited');
  assert.ok(edited?.kind === 'session');
  assert.equal(edited.branch, 'feature/pay');
  assert.equal(edited.notes.length, 1, 'only the request that touched the file');
  const [{ ts, ...note }] = edited.notes as [(typeof edited.notes)[number]];
  assert.ok(ts);
  assert.deepEqual(note, {
    actions: ['Read', 'Edit'],
    request: '간격을 3초로 바꿔줘, 결제사가 1초 재시도를 막아',
    answer: 'retry.ts 의 간격을 3초로 바꿨습니다',
  });
  const commit = results.find((e) => e.kind === 'commit')!;
  assert.equal(commit.branch, 'feature/pay');

  // Work that only read the file gives way first.
  assert.deepEqual(
    (await at(shop.root, 'src/pay/retry.ts', '--limit', '4')).results.map((e) => e.kind + (e.kind === 'session' ? e.changed : '')),
    ['sessiontrue', 'commit', 'sessiontrue', 'commit'],
  );
  // The same file from a subfolder, by absolute path, and by the end of its path.
  for (const [cwd, input] of [[path.join(shop.root, 'src'), 'pay/retry.ts'], [dir, file], [shop.root, 'y/retry.ts']] as const)
    assert.equal((await at(cwd, input)).results.length, input === 'y/retry.ts' ? 0 : 6, input);
  const byName = await at(shop.root, 'retry.ts');
  assert.deepEqual(byName.files.map((f) => f.file).sort(), ['lib/src/pay/retry.ts', 'src/pay/retry.ts'], 'every such file here, none elsewhere');
  const everywhere = await at(dir, 'pay/retry.ts');
  assert.deepEqual(everywhere.files.map((f) => f.repo_id).sort(), ['github.com/demo/blog', repo_id, repo_id].sort());
  assert.deepEqual((await at(dir, 'pay/retry.ts', '--repo', 'blog')).files.map((f) => f.repo_id), ['github.com/demo/blog']);
  // A deleted file still has a history.
  shop.git(['rm', '-q', 'src/pay/retry.ts']);
  shop.git(['commit', '-qm', 'drop retry']);
  assert.ok((await at(shop.root, 'src/pay/retry.ts')).results.some((e) => e.kind === 'commit' && e.subject === 'drop retry'));
  assert.deepEqual((await at(shop.root, 'no/such-file.ts')).results, []);
  await assert.rejects(at(shop.root), /Provide one file path/);
  await assert.rejects(at(shop.root, 'a.ts', '--limit', '0'), /--limit N/);
});

it('traces work whose conversation is on another computer', async (t) => {
  const store = world(t).open();
  const at = Date.now() - DAY;
  store.upsertEvents([
    withEventId({
      machine_id: 'laptop', env: 'local', ts: new Date(at).toISOString(), kind: 'agent_session', repo_id, branch: 'feature/x',
      summary: 'retry 고침', refs: { provider: 'codex', session_id: 'far', touched_files: ['/Users/other/work/shop/src/pay/retry.ts'] },
    }),
  ]);
  store.upsertWorkstream({
    workstream_id: 'ws-card', title: 'card', summary: 'retry again', status: 'active', repos: [repo_id], sessions: [], tags: [], branches: [],
    docs: [], open_items: [], last_activity_at: at, files: [{ path: 'src/pay/retry.ts', at: at - DAY }],
  });
  const { results } = (await trace(store, 'mac', ['pay/retry.ts'], os.tmpdir())).data;
  assert.deepEqual(results.map((e) => [e.kind, e.kind === 'session' ? e.changed : e.title]), [['session', null], ['workstream', 'card']]);
});

it('gives every clone of a repository the strictest policy, in any scan order', (t) => {
  const { dir, checkout, open } = world(t);
  checkout('a/shop');
  checkout('b/shop');
  const [a, b] = [path.join(dir, 'a'), path.join(dir, 'b')];
  for (const roots of [[personal(a, 'local-only'), personal(b)], [personal(b), personal(a, 'local-only')], [personal(a), personal(b, 'local-only')]]) {
    const store = open();
    for (let i = 0; i < 2; i++) assert.deepEqual(scan(store, roots).map((r) => r.policy), ['local-only', 'local-only']);
    assert.equal(policy(store), 'local-only');
    const relaxed = roots.find((r) => !r.policy)!;
    const [only] = scan(store, [relaxed], { roots });
    assert.deepEqual([only!.policy, only!.restricted_by], ['local-only', 'clone_or_flag'], 'scanning the full clone alone');
    // Nothing else in the store says so: a fresh reader sees the same.
    assert.equal(store.listRepoPolicies()[0]!.policy, 'local-only');
  }
  // Changing the registered folder is the normal way to lift it.
  const store = open();
  scan(store, [personal(a, 'local-only'), personal(b)]);
  scan(store, [personal(a), personal(b)]);
  assert.equal(policy(store), 'full');
  scan(store, [{ path: a, profile: 'work' }, personal(b)]);
  assert.deepEqual([policy(store), store.getRepoPolicy(repo_id)?.profile], ['summary-only', 'work']);
  store.setRepoPolicy({ repo_id, profile: 'personal', policy: 'full', updated_at: 9 });
  const [recorded] = store.listRepoPolicies();
  assert.deepEqual([recorded!.policy, recorded!.profile], ['summary-only', 'work'], 'a direct write never relaxes');
});

it('uploads nothing of a repository with one local-only clone', (t) => {
  const { dir, checkout, open } = world(t);
  checkout('a/shop').commit('x.txt', 'secret-subject-a');
  for (let i = 0; i < 6; i++) checkout('b/shop-' + i).commit('y.txt', 'secret-subject-' + i);
  checkout('b/blog', 'git@github.com:demo/blog.git').commit('z.txt', 'public-subject');
  const roots = [personal(path.join(dir, 'a'), 'local-only'), personal(path.join(dir, 'b'))];
  const remote = github('personal/memory');
  const store = open();
  scan(store, roots);
  sync(store, 'mac', path.join(dir, 'cache'), 'personal/memory', new Remote(remote.gh, 'personal/memory'), new Date(), roots);
  const uploaded = codec().all(remote.files);
  assert.ok(uploaded.includes('public-subject'));
  for (const secret of ['secret-subject', 'demo/shop']) assert.ok(!uploaded.includes(secret), secret);
});

it('keeps a restriction when its clone disappears, and drops clones that restrict nothing', (t) => {
  const { dir, checkout, open } = world(t);
  const a = checkout('a/shop');
  const b = checkout('b/shop');
  const store = open();
  const roots = [personal(path.join(dir, 'a'), 'local-only'), personal(path.join(dir, 'b'))];
  scan(store, roots);
  fs.rmSync(a.root, { recursive: true });
  scan(store, [roots[1]!]);
  assert.equal(policy(store), 'local-only');
  // --force-policy forgets the missing clone.
  scan(store, [roots[1]!], { flag: { policy: 'full', folders: new Set([roots[1]!.path]) }, release: roots });
  assert.equal(policy(store), 'full');
  fs.rmSync(b.root, { recursive: true });
  scan(store, roots);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM repo_clones').get()!.n, 0);
});

it('keeps the recorded policy of a database from an earlier version', (t) => {
  const { dir, checkout, open } = world(t);
  const a = checkout('a/shop');
  checkout('b/shop');
  const file = path.join(dir, 'old.db');
  const old = open(file);
  scan(old, [personal(path.join(dir, 'a'), 'local-only')]);
  old.db.exec("DROP TABLE repo_clones; DELETE FROM meta WHERE key='clones_v1'");
  old.close();
  const store = open(file);
  assert.deepEqual(store.listClones('mac').map((c) => c.local_path), [a.root]);
  scan(store, [personal(path.join(dir, 'b'))]);
  assert.equal(policy(store), 'local-only');
});

it('applies host rules everywhere and refuses rules that would never match', (t) => {
  const rules = hostRules({
    host_policies: { 'Git.Example.com': 'local-only', 'github.com/Demo': 'summary-only', 'github.com': 'full', local: 'full' },
    default_unknown_host_policy: 'summary-only',
  });
  const of = (id: string) => hostPolicy(rules, id);
  assert.equal(of('git.example.com/team/app'), 'local-only');
  assert.equal(of('github.com/demo/shop'), 'summary-only', 'the strictest matching key wins');
  assert.equal(of('github.com/other/shop'), 'full');
  assert.equal(of('github.com/demo-2/shop'), 'full', 'a group is matched whole');
  assert.equal(of('git.example.com.evil.org/x'), 'summary-only');
  assert.equal(of('local:0123456789ab:new'), 'full');
  assert.equal(of('unmapped:local'), undefined);
  assert.equal(hostPolicy(hostRules({}), 'github.com/a/b'), undefined);
  for (const key of ['https://git.example.com', '*.example.com', 'git.example.com:22', 'git@git.example.com', ''])
    assert.throws(() => hostRules({ host_policies: { [key]: 'local-only' } }), /Invalid host_policies key/, key);
  for (const bad of ['local', 'LOCAL-ONLY', '', null, true])
    assert.throws(() => hostRules({ host_policies: { 'a.com': bad as 'full' } }), /Invalid policy/);
  assert.throws(() => hostRules({ default_unknown_host_policy: 'none' as 'full' }), /default_unknown_host_policy/);

  const { dir, checkout, open } = world(t);
  checkout('dev/work', 'git@git.example.com:team/app.git').commit('x.txt', 'secret-subject');
  checkout('dev/mine', 'git@github.com:me/app.git').commit('y.txt', 'my-subject');
  const roots = [personal(path.join(dir, 'dev'))];
  const only = hostRules({ host_policies: { 'git.example.com': 'local-only' } });
  const store = open(':memory:', only);
  const work = scan(store, roots).find((r) => r.repo_id.startsWith('git.example.com'))!;
  assert.deepEqual([work.policy, work.restricted_by], ['local-only', 'host']);
  // A card of a repository this computer never scanned, received from another one.
  store.upsertWorkstream({
    workstream_id: 'ws-far', title: 'far-card', summary: '', status: 'active', repos: ['git.example.com/team/other'], sessions: [], tags: [],
    branches: [], docs: [], open_items: [], last_activity_at: 1,
  });
  const remote = github('personal/memory');
  sync(store, 'mac', path.join(dir, 'cache'), 'personal/memory', new Remote(remote.gh, 'personal/memory'), new Date(), roots);
  const uploaded = codec().all(remote.files);
  assert.ok(uploaded.includes('my-subject'));
  for (const secret of ['secret-subject', 'git.example.com', 'far-card']) assert.ok(!uploaded.includes(secret), secret);
  // The rule also holds for a reader that never applied folder policies.
  const bare = open(':memory:', only);
  bare.setRepoPolicy({ repo_id: 'git.example.com/team/app', profile: 'personal', policy: 'full', updated_at: 1 });
  assert.equal(policy(bare, 'git.example.com/team/app'), 'local-only');
  // Host rules are never written down, so removing one lifts it.
  assert.equal(store.listRepoPolicies().find((r) => r.repo_id === 'git.example.com/team/app')!.policy, 'full');
});

it('never links or adopts a repository a host rule restricts before its first scan', (t) => {
  const { dir, checkout, open } = world(t);
  const mine = checkout('dev/mine', 'git@github.com:me/app.git');
  const work = checkout('dev/work', 'git@git.example.com:team/app.git');
  const store = open(':memory:', hostRules({ host_policies: { 'git.example.com': 'local-only' } }));
  const all = [personal(path.join(dir, 'dev'))];
  const selected = scan(store, [personal(mine.root)], { roots: all });
  const related = relatedCapture(store, 'mac', 'cloud', selected, all);
  assert.equal(related.link(new Set([mine.root + '/a', work.root + '/b']), 's', 1), undefined);
  assert.equal(related.adopt(work.root), undefined);
  assert.equal(selected.length, 1);
  assert.equal(store.getRepoPolicy('git.example.com/team/app'), null, 'not even scanned');
});

it('never calls a branch deleted while another clone has it', (t) => {
  const { dir, checkout, open } = world(t);
  // Folders are scanned by name: b, where the branch is gone, comes before the clone that has it.
  const a = checkout('z/shop');
  const b = checkout('b/shop');
  a.git(['switch', '-qc', 'feature/in-a']);
  a.commit('a.txt', 'work in a');
  // Visited in b and gone from there, so only its reflog knows it.
  b.git(['switch', '-qc', 'feature/in-a']);
  b.git(['switch', '-q', 'main']);
  b.git(['branch', '-qD', 'feature/in-a']);
  const store = open();
  const roots = [personal(path.join(dir, 'b')), personal(path.join(dir, 'z'))];
  const state = () =>
    store.listWorkstreams(-1).flatMap((w) => w.branches).filter((x) => x.name === 'feature/in-a').map((x) => x.state);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(scan(store, roots).flatMap((r) => r.deleted_branches), []);
    scan(store, [roots[0]!], { roots });
    assert.deepEqual(state(), ['active']);
  }
  a.git(['switch', '-q', 'main']);
  a.git(['merge', '-q', '--no-ff', '-m', 'Merge pull request #3 from demo/in-a', 'feature/in-a']);
  a.git(['branch', '-qD', 'feature/in-a']);
  // b is scanned first and has never seen the merge; the answer still comes from a.
  const deleted = scan(store, [roots[0]!], { roots }).flatMap((r) => r.deleted_branches);
  assert.deepEqual(deleted.map((d) => [d.classification.state, d.classification.merged_pr]), [['merged_deleted', 3]]);
  assert.deepEqual(state(), ['merged_deleted']);
});

it('shares conversations held in any registered clone, with their files', async (t) => {
  const { dir, checkout, open } = world(t);
  const clones = Array.from({ length: 7 }, (_, i) => checkout('dev/shop-' + i));
  const store = open();
  const roots = [personal(path.join(dir, 'dev'))];
  scan(store, roots);
  clones.forEach(({ root }, i) => {
    const log = path.join(dir, 'claude/projects/p', `s${i}.jsonl`);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const line = { sessionId: 's' + i, cwd: root, gitBranch: 'topic-' + i, timestamp: new Date().toISOString() };
    fs.writeFileSync(
      log,
      [
        { ...line, type: 'user', message: { role: 'user', content: 'fix it' } },
        { ...line, type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: root + `/src/f${i}.ts` } }] } },
      ].map((x) => JSON.stringify(x)).join('\n') + '\n',
    );
  });
  await scanAgentLogs({
    store, machineId: 'mac', env: 'local', roots, transcriptCacheDir: path.join(dir, 'cache'), claudeRoot: path.join(dir, 'claude'),
    codexHome: dir, antigravityRoots: [], wmuxDbPath: path.join(dir, 'none'), tempRoots: [],
  });
  for (const i of clones.keys()) {
    assert.equal(store.blockedSession('claude', 's' + i), false, 'clone ' + i);
    assert.ok(store.sessionWorkstream('claude', 's' + i)!.files!.some((f) => f.path === `src/f${i}.ts`));
  }
  const { results } = (await trace(store, 'mac', ['src/f1.ts'], clones[6]!.root)).data;
  assert.deepEqual(results.map((e) => e.kind === 'session' && e.session_id), ['s1'], 'found from another clone');
});

it('restricts, explains and lifts policies from the command line', (t) => {
  const { dir, checkout } = world(t);
  const shop = checkout('dev/shop');
  const data = path.join(dir, 'data');
  const run = (args: string[], code = 0) => {
    const result = spawnSync(process.execPath, [path.resolve('bin/daytrace.js'), ...args], {
      cwd: shop.root,
      encoding: 'utf8',
      env: guarded({ HOME: dir, PATH: process.env.PATH!, DAYTRACE_HOME: data, XDG_CONFIG_HOME: dir, ...identity }),
    });
    assert.equal(result.status, code, result.stdout + result.stderr);
    return result.stdout;
  };
  const json = (args: string[], code?: number) => JSON.parse(run([...args, '--json'], code));
  const config = (extra: object) => {
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ schema_version: 1, machine_id: 'mac', workspaces: [personal(path.join(dir, 'dev'))], ...extra }));
  };
  const scanned = (...args: string[]) => json(['scan', '--no-agents', ...args]).repos[0].policy;
  config({});
  assert.equal(scanned(), 'full');
  assert.equal(scanned('--root', shop.root, '--policy', 'local-only'), 'local-only');
  assert.equal(scanned(), 'local-only', 'the next automatic scan keeps it');
  assert.match(run(['scan', '--no-agents']), /\(local-only, by another clone or an earlier --policy\)/);
  assert.equal(scanned('--root', shop.root, '--policy', 'full'), 'local-only');
  assert.equal(json(['scan', '--root', shop.root, '--force-policy'], 1).error, 'invalid_argument');
  assert.equal(json(['scan', '--policy', 'full', '--force-policy'], 1).error, 'invalid_argument');
  assert.equal(scanned('--root', shop.root, '--policy', 'full', '--force-policy'), 'full');
  assert.equal(scanned(), 'full');
  // A flag never outranks a registered folder, not even with force.
  config({ workspaces: [personal(path.join(dir, 'dev'), 'local-only')] });
  assert.equal(scanned('--root', path.join(dir, 'dev'), '--policy', 'full', '--force-policy'), 'local-only');
  config({ host_policies: { 'github.com': 'summary-only' } });
  assert.match(run(['scan', '--no-agents']), /\(summary-only, by a host rule\)/);
  config({ host_policies: { 'https://github.com': 'local-only' } });
  for (const command of [['scan', '--no-agents'], ['recent'], ['branches'], ['sync']]) assert.equal(json(command, 1).error, 'invalid_config', command[0]);

  config({});
  shop.git(['switch', '-qc', 'feature/cli']);
  shop.commit('src/pay.ts', 'add pay');
  shop.write('src/pay.ts', 'dirty');
  const listed = json(['branches']);
  assert.deepEqual([listed.command, listed.results[0].branch, listed.results[0].dirty], ['branches', 'feature/cli', true]);
  assert.match(run(['branches', 'cli']), /feature\/cli {2}\[active · checked out · uncommitted changes\]/);
  assert.equal(run(['branches', 'nothing-like-this']).trim(), 'No matching branches');
  assert.equal(json(['trace', 'src/pay.ts']).results[0].subject, 'add pay');
  assert.match(run(['trace', 'src/pay.ts']), /commit [0-9a-f]{8} {2}add pay/);
});

it('tells agents which lookup answers which question, only on demand', (t) => {
  const { dir } = world(t);
  const env = guarded({ HOME: dir, PATH: process.env.PATH!, DAYTRACE_HOME: path.join(dir, 'data'), XDG_CONFIG_HOME: dir });
  const run = (...args: string[]) => execFileSync(process.execPath, [path.resolve('bin/daytrace.js'), ...args], { encoding: 'utf8', env, cwd: dir });
  run('setup', '--store', 'personal/memory', '--personal', dir, '--offline', '--no-schedule', '--no-hooks');
  const skill = fs.readFileSync(path.join(dir, '.claude/skills/daytrace/SKILL.md'), 'utf8');
  const guide = run('agents', 'help');
  for (const text of [skill, guide]) {
    for (const command of ['branches --json', 'trace FILE --json', 'recall "query" --json', 'recent --json', 'key unlock'])
      assert.ok(text.includes(command), command);
    assert.match(text, /Never ask for the recovery key in the conversation/);
    assert.match(text, /--force-policy/);
  }
  assert.match(skill, /작업하던 브랜치 뭐였지/);
  assert.match(skill, /Do not run Daytrace at task start/);
  const help = run('--help');
  for (const line of ['branches ["<query>"]', 'trace <file>', '--force-policy']) assert.ok(help.includes(line), line);
});

import assert from 'node:assert/strict';
import { createDecipheriv, createHmac, hkdfSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { DaytraceStore, withEventId, writeDistilledTranscriptGz } from '../src/index.js';
import {
  deriveKeys,
  formatRecoveryKey,
  generateMasterKey,
  parseRecoveryKey,
  seal,
  unseal,
} from '../src/core/crypto.js';
import { lookupKey, requireKey, storeKey, type KeyContext } from '../src/core/keychain.js';
import { redactText } from '../src/core/redaction.js';
import { pullTranscripts, showTranscript, sync, SyncError } from '../src/sync/engine.js';
import { GhError, Remote } from '../src/sync/gh-api.js';
import { storeSchema } from '../src/sync/vault.js';
import { OTHER_KEY, TEST_KEY } from './support/env.js';
import { github } from './support/github.js';
// Also replaces the real `security` command in this process.
import { fakeSecurity } from './support/guard.js';
import { codec } from './support/store.js';

const repo = 'demo/daytrace-store';
const now = new Date('2026-12-20T00:00:00Z');
const day = 86_400_000;
const { at, all, text } = codec();

type Hub = ReturnType<typeof github>;

/** One computer: its own database and transcript cache, and a key unless `keys` says otherwise. */
function computer(t: TestContext, hub: Hub, id: string, keys: string | (() => ReturnType<typeof requireKey>) = TEST_KEY) {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-crypto-'));
  const db = new DaytraceStore();
  t.after(() => {
    db.close();
    fs.rmSync(cache, { recursive: true, force: true });
  });
  const state = { keys };
  const remote = () =>
    new Remote(hub.gh, repo, undefined, () =>
      typeof state.keys === 'string' ? { key: parseRecoveryKey(state.keys), source: 'env' } : state.keys(),
    );
  /** A conversation, its event and its workstream. */
  const add = (session_id: string, options: { repo_id?: string; body?: string; ageDays?: number } = {}) => {
    const { repo_id = 'github.com/demo/app', body = 'talk about ' + session_id, ageDays = 1 } = options;
    const seen = new Date(now.getTime() - ageDays * day);
    const session = { provider: 'claude' as const, session_id };
    const { relRef } = writeDistilledTranscriptGz(cache, {
      ...session,
      schema_version: 1,
      touched_files: ['src/' + session_id + '.ts'],
      updated_at: seen.toISOString(),
      turns: [{ role: 'user', text: body }],
    });
    db.setRepoPolicy({ repo_id, profile: 'personal', policy: 'full', updated_at: 1 });
    db.upsertEvents([
      withEventId({
        machine_id: id,
        env: 'local',
        repo_id,
        ts: seen.toISOString(),
        kind: 'agent_session',
        summary: body,
        branch: 'feature/' + session_id,
        refs: { ...session, transcript_ref: relRef, touched_files: ['src/' + session_id + '.ts'], sync_policy: 'full' },
      }),
    ]);
    db.upsertWorkstream({
      workstream_id: 'ws-' + session_id,
      title: 'work ' + session_id,
      summary: body,
      status: 'active',
      repos: [repo_id],
      sessions: [{ ...session, transcript_ref: relRef, last_seen_at: seen.getTime() }],
      tags: [],
      branches: [{ repo_id, name: 'feature/' + session_id, state: 'active', last_seen_at: seen.getTime() }],
      docs: [],
      open_items: [],
      last_activity_at: seen.getTime(),
    });
    return relRef;
  };
  const local = (ref: string) => path.join(cache, path.basename(ref));
  const push = () => sync(db, id, cache, repo, remote(), now);
  return { db, cache, state, remote, add, local, push };
}

/** The error of a sync that must stop, with nothing written by it. */
function refused(hub: Hub, push: () => unknown, code: string) {
  const before = new Map(hub.files);
  const puts = hub.counts.put;
  let caught: unknown;
  try {
    push();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof SyncError, String(caught));
  assert.equal(caught.code, code, caught.message);
  assert.ok(caught.outbox > 0, 'pending work is kept');
  assert.equal(hub.counts.put, puts, 'nothing was sent');
  assert.deepEqual(hub.files, before);
  return caught;
}

it('writes the documented envelope and opens it again', () => {
  const master = parseRecoveryKey(TEST_KEY);
  const file = 'events/0123456789abcdef/2026-12.enc';
  const plain = Buffer.from('정산 재시도 '.repeat(50));
  const { enc } = deriveKeys(master);
  const sealed = seal(enc, file, plain);
  assert.deepEqual(unseal(enc, file, sealed), plain);
  const second = seal(enc, file, plain);
  assert.notDeepEqual(second.subarray(5, 17), sealed.subarray(5, 17), 'fresh IV');
  assert.notDeepEqual(second.subarray(33), sealed.subarray(33), 'different ciphertext');

  // Read by hand from DESIGN 10.1, so stored data stays readable if the code changes.
  const key = Buffer.from(hkdfSync('sha256', master, '', 'daytrace-v2-enc', 32));
  assert.equal(sealed.subarray(0, 4).toString(), 'DT2E');
  assert.equal(sealed[4], 1);
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(5, 17));
  decipher.setAAD(Buffer.from('daytrace:v2:' + file));
  decipher.setAuthTag(sealed.subarray(17, 33));
  assert.deepEqual(gunzipSync(Buffer.concat([decipher.update(sealed.subarray(33)), decipher.final()])), plain);
});

it('refuses a moved, changed, cut or foreign envelope', () => {
  const { enc } = deriveKeys(parseRecoveryKey(TEST_KEY));
  const sealed = seal(enc, 'catalog.enc', Buffer.from('content'));
  const refuse = (key: Buffer, file: string, data: Buffer, why: string) =>
    assert.throws(() => unseal(key, file, data), { code: 'decrypt_failed' }, why);
  refuse(enc, 'manifest.enc', sealed, 'another path');
  refuse(deriveKeys(parseRecoveryKey(OTHER_KEY)).enc, 'catalog.enc', sealed, 'another key');
  for (const [part, offset] of Object.entries({ magic: 0, version: 4, iv: 5, tag: 17, body: 33 })) {
    const changed = Buffer.from(sealed);
    changed[offset]! ^= 1;
    refuse(enc, 'catalog.enc', changed, part);
  }
  for (const size of [0, 4, 33, sealed.length - 1]) refuse(enc, 'catalog.enc', sealed.subarray(0, size), 'cut at ' + size);
  refuse(enc, 'catalog.enc', Buffer.from('{"schema_version":1}'), 'plaintext');
});

it('accepts only one exact recovery key line and never repeats it', () => {
  const key = generateMasterKey();
  const line = formatRecoveryKey(key);
  assert.match(line, /^dtk1_[\w-]{43}$/);
  assert.deepEqual(parseRecoveryKey('  ' + line + '\n'), key);
  // The last character carries two unused bits; a changed one must not pass as the same key.
  const last = TEST_KEY.at(-1)!;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const sloppy = TEST_KEY.slice(0, -1) + alphabet[alphabet.indexOf(last) + 1];
  assert.deepEqual(Buffer.from(sloppy.slice(5), 'base64url'), Buffer.from(TEST_KEY.slice(5), 'base64url'));
  for (const bad of ['', 'dtk1_', line.slice(0, -1), line + 'A', line.slice(5), line + '\n' + line, sloppy])
    assert.throws(
      () => parseRecoveryKey(bad),
      (error: Error & { code: string }) => error.code === 'invalid_key' && (bad.length < 10 || !error.message.includes(bad)),
    );
  assert.doesNotMatch(redactText('my key is ' + line + ' ok'), new RegExp(line));
});

it('looks for the key in the environment, then the Keychain, then a private file', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-key-'));
  t.after(() => {
    delete process.env.TEST_KEYCHAIN;
    delete process.env.TEST_KEYCHAIN_STATUS;
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.TEST_KEYCHAIN = path.join(home, 'keychain.json');
  const key = parseRecoveryKey(TEST_KEY);
  const seenArgs: string[][] = [];
  const security: KeyContext['security'] = (args, input) => {
    seenArgs.push(args);
    return fakeSecurity(args, input);
  };
  const mac: KeyContext = { env: {}, home, platform: 'darwin', security };
  const linux: KeyContext = { env: {}, home, platform: 'linux', security: () => assert.fail('no Keychain here') };

  for (const where of [mac, linux]) {
    assert.equal(lookupKey(repo, where), undefined);
    assert.throws(() => requireKey(repo, where), { code: 'encryption_key_missing' });
  }
  assert.equal(storeKey(repo, key, mac), 'keychain');
  assert.equal(fs.existsSync(path.join(home, 'store.key')), false, 'macOS writes no key file');
  // GitHub names ignore case, so both spellings are one store.
  assert.deepEqual(lookupKey(repo.toUpperCase(), mac), { key, source: 'keychain' });
  assert.equal(lookupKey('demo/another-store', mac), undefined);
  assert.ok(!JSON.stringify(seenArgs).includes('dtk1_'), 'the key is never a process argument');

  assert.equal(storeKey(repo, key, linux), 'file');
  const file = path.join(home, 'store.key');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(lookupKey(repo, linux), { key, source: 'file' });
  for (const mode of [0o640, 0o644]) {
    fs.chmodSync(file, mode);
    assert.throws(() => lookupKey(repo, linux), { code: 'insecure_key_file' });
  }

  // The variable wins everywhere, and a broken value never falls back to another key.
  for (const where of [mac, linux]) {
    const other = lookupKey(repo, { ...where, env: { DAYTRACE_KEY: OTHER_KEY + '\n' } });
    assert.deepEqual(other, { key: parseRecoveryKey(OTHER_KEY), source: 'env' });
    assert.throws(() => lookupKey(repo, { ...where, env: { DAYTRACE_KEY: 'dtk1_short' } }), { code: 'invalid_key' });
  }
  // A locked Keychain is not the same as "no key": nobody may create a second one then.
  process.env.TEST_KEYCHAIN_STATUS = '36';
  assert.throws(() => lookupKey(repo, mac), { code: 'encryption_key_missing', message: /locked/ });
});

it('shows nothing readable in file names, contents or commit messages', (t) => {
  const hub = github(repo, { trees: true });
  const a = computer(t, hub, 'kim-macbook.corp.example');
  const ref = a.add('5f1c-session-PAY-4821', {
    repo_id: 'git.corp.example/acme-corp/billing-core',
    body: '환불 재시도 로직을 고치자 refund-retry-secret https://jira.corp.example/browse/PAY-4821',
  });
  a.push();
  const secrets = [
    'git.corp.example', 'https://jira.corp.example/browse/PAY-4821', 'jira.corp.example',
    'src/5f1c-session-PAY-4821.ts', 'feature/5f1c-session-PAY-4821', '5f1c-session-PAY-4821',
    'acme-corp', 'billing-core', 'PAY-4821', '5f1c-session', 'kim-macbook', 'corp.example',
    'refund-retry-secret', '환불', 'feature/', 'claude', 'transcripts', 'agent_session', 'workstream',
  ];
  const readable = all(hub.files);
  for (const secret of secrets.filter((s) => !['kim-macbook', 'transcripts'].includes(s)))
    assert.ok(readable.includes(secret), 'the store really holds ' + secret);

  const raw = [...hub.files].map(([file, data]) => file + '\n' + data.toString('latin1') + '\n' + data.toString()).join('\n');
  // Calls hold every requested path; commits hold what GitHub shows as history.
  const visible = raw + '\n' + hub.calls.join('\n') + '\n' + JSON.stringify(hub.commits);
  for (const secret of secrets) assert.ok(!visible.includes(secret), secret + ' is visible in the store');
  assert.deepEqual(new Set(hub.commits.map((c) => c.message)), new Set(['Sync']));

  assert.deepEqual(
    [...hub.files.keys()].map((file) => file.replace(/[0-9a-f]{32}/, '<32>').replace(/[0-9a-f]{16}/, '<16>')).sort(),
    ['blobs/<32>.enc', 'catalog.enc', 'events/<16>/2026-12.enc', 'manifest.enc', 'store.json'],
  );
  assert.ok(hub.files.has(at(ref)));
  // The only readable file says how to open the store, not what it is about.
  const verify = Buffer.from(hkdfSync('sha256', parseRecoveryKey(TEST_KEY), '', 'daytrace-v2-verify', 32));
  const { store_id, ...header } = JSON.parse(hub.files.get('store.json')!.toString());
  assert.match(store_id, /^[0-9a-f]{32}$/);
  assert.deepEqual(header, {
    schema_version: 2,
    encryption: 'aes-256-gcm-v1',
    kdf: 'hkdf-sha256',
    key_fingerprint: createHmac('sha256', verify).update(repo).digest('hex'),
  });
});

it('refuses to send plaintext whatever the caller asks for', () => {
  const hub = github(repo);
  const remote = new Remote(hub.gh, repo);
  remote.connect();
  const { enc } = deriveKeys(parseRecoveryKey(TEST_KEY));
  for (const [file, data] of [
    ['workstreams.json', Buffer.from('{}')],
    ['catalog.enc', Buffer.from('{"schema_version":1,"workstreams":[]}')],
    ['notes.json', seal(enc, 'notes.json', Buffer.from('sealed, but not an .enc name'))],
  ] as const)
    assert.throws(() => remote.update(file, () => data), { code: 'plaintext_refused' }, file);
  assert.equal(hub.counts.put, 0);
});

for (const [name, status, message] of [
  ['no key is stored', '0', /key init.*key unlock/],
  ['the Keychain is locked', '36', /locked/],
] as const)
  it('keeps everything local when ' + name + ', then uploads once there is a key', (t) => {
    process.env.TEST_KEYCHAIN_STATUS = status;
    t.after(() => delete process.env.TEST_KEYCHAIN_STATUS);
    const hub = github(repo, { trees: true });
    const a = computer(t, hub, 'mac-a', () =>
      requireKey(repo, { env: {}, platform: 'darwin', security: fakeSecurity }),
    );
    const ref = a.add('first');
    assert.match(refused(hub, a.push, 'encryption_key_missing').message, message);
    assert.deepEqual(hub.calls, [], 'GitHub is not even contacted');
    // The pending conversation survives losing its cached copy, as after any remote failure.
    fs.unlinkSync(a.local(ref));
    assert.equal(refused(hub, a.push, 'encryption_key_missing').outbox, 3);

    a.state.keys = TEST_KEY;
    assert.equal(a.push().outbox, 0);
    assert.match(text(hub.files, ref), /talk about first/);
  });

for (const trees of [true, false]) {
  const mode = trees ? '' : ' without the tree API';

  it('stops a computer with another key before it reads or writes data' + mode, (t) => {
    const hub = github(repo, { trees });
    const a = computer(t, hub, 'mac-a');
    a.add('mine');
    a.push();
    const b = computer(t, hub, 'mac-b', OTHER_KEY);
    b.add('theirs');
    assert.match(refused(hub, b.push, 'key_mismatch').message, /key verify/);
    assert.equal(b.db.listWorkstreams(-1).length, 1);

    // Losing the header does not make the store look new to the wrong key...
    const header = hub.files.get('store.json')!;
    hub.files.delete('store.json');
    refused(hub, b.push, 'key_mismatch');
    // ...while the right key restores it with its next upload.
    a.add('more');
    a.push();
    const fields = (data: Buffer) => ({ ...JSON.parse(data.toString()), store_id: undefined });
    assert.deepEqual(fields(hub.files.get('store.json')!), fields(header));
    b.state.keys = TEST_KEY;
    assert.equal(b.push().outbox, 0);
    assert.match(text(hub.files, 'workstreams.json'), /work mine.*work theirs|work theirs.*work mine/);
  });

  it('never mixes with an unencrypted or unknown store' + mode, (t) => {
    for (const old of ['manifest.json', 'workstreams.json']) {
      const hub = github(repo, { trees });
      hub.files.set(old, Buffer.from('{"schema_version":1,"machines":[],"workstreams":[]}'));
      const a = computer(t, hub, 'mac-a');
      a.add('new');
      assert.match(refused(hub, a.push, 'store_version_mismatch').message, /v1/);
      assert.equal(storeSchema(connected(a.remote())), 1);
    }
    const hub = github(repo, { trees });
    const a = computer(t, hub, 'mac-a');
    a.add('new');
    assert.equal(storeSchema(connected(a.remote())), null);
    a.push();
    assert.equal(storeSchema(connected(a.remote())), 2);
    const header = hub.files.get('store.json')!;
    a.add('next');
    for (const broken of [
      'not json',
      header.toString().replace('"schema_version": 2', '"schema_version": 3'),
      header.toString().replace('"store_id"', '"other"'),
    ]) {
      hub.files.set('store.json', Buffer.from(broken));
      refused(hub, a.push, 'store_version_mismatch');
    }
    hub.files.set('store.json', header);
    if (trees) {
      // An older daytrace on another computer wrote next to the encrypted files.
      hub.files.set('manifest.json', Buffer.from('{"schema_version":1,"machines":["old"]}'));
      assert.match(refused(hub, a.push, 'store_version_mismatch').message, /older daytrace/);
      hub.files.delete('manifest.json');
    }
    assert.equal(a.push().outbox, 0);
  });

  it('writes nothing when nothing changed, although every envelope differs' + mode, (t) => {
    const hub = github(repo, { trees });
    const a = computer(t, hub, 'mac-a');
    a.add('idle');
    assert.equal(a.push().writes, 4);
    const before = new Map(hub.files);
    hub.counts.put = 0;
    for (let i = 0; i < 3; i++) assert.equal(a.push().writes, 0);
    // A database without receipts compares decrypted content instead.
    a.db.db.exec("DELETE FROM meta WHERE key GLOB 'sent*' OR key GLOB 'pulled:*'");
    assert.equal(a.push().writes, 0);
    assert.equal(hub.counts.put, 0);
    assert.deepEqual(hub.files, before);
  });

  it('merges two computers that write at the same moment' + mode, (t) => {
    const hub = github(repo, { trees });
    const a = computer(t, hub, 'mac-a');
    const b = computer(t, hub, 'mac-b');
    a.add('one');
    b.add('two');
    // Both start the store: the second header write arrives without a SHA.
    hub.race('store.json', b.push);
    assert.equal(a.push().outbox, 0);
    assert.equal(hub.rejected[0], 422);
    for (const id of ['mac-a', 'mac-b']) assert.match(text(hub.files, 'manifest.json'), new RegExp(id));

    hub.rejected.length = 0;
    a.add('three');
    b.add('four');
    hub.race('catalog.enc', b.push);
    assert.equal(a.push().outbox, 0);
    assert.deepEqual(hub.rejected, [409]);
    for (const title of ['one', 'two', 'three', 'four'])
      assert.match(text(hub.files, 'workstreams.json'), new RegExp('"work ' + title + '"'));
    b.push();
    assert.equal(b.db.listWorkstreams(-1).length, 4);
  });

  it('leaves the store to whoever started it first when two new keys meet' + mode, (t) => {
    const hub = github(repo, { trees });
    const a = computer(t, hub, 'mac-a');
    const b = computer(t, hub, 'mac-b', OTHER_KEY);
    a.add('late');
    b.add('early');
    let first = new Map<string, Buffer>();
    hub.race('store.json', () => {
      b.push();
      first = new Map(hub.files);
    });
    assert.throws(a.push, { code: 'key_mismatch' });
    assert.ok(first.size > 1);
    assert.deepEqual(hub.files, first);
  });

  it('sends everything again to an emptied store of the same name' + mode, (t) => {
    const hub = github(repo, { trees });
    const a = computer(t, hub, 'mac-a');
    const evicted = a.add('evicted');
    a.add('kept');
    a.push();
    const before = new Set(hub.files.keys());
    // Deleted and created again on GitHub, while this database remembers the old uploads.
    hub.files.clear();
    fs.unlinkSync(a.local(evicted));
    assert.equal(a.push().outbox, 0);
    before.delete(at(evicted));
    assert.deepEqual(new Set(hub.files.keys()), before);
    assert.equal(a.push().writes, 0);
  });

  it('sends the conversations of every computer again to a recreated store' + mode, (t) => {
    const hub = github(repo, { trees });
    const [a, b] = [computer(t, hub, 'mac-a'), computer(t, hub, 'mac-b')];
    a.add('one');
    b.add('two');
    const evicted = b.add('evicted');
    for (const push of [a.push, b.push, a.push]) push();
    const before = new Set(hub.files.keys());
    const id = () => JSON.parse(hub.files.get('store.json')!.toString()).store_id;
    const old = id();

    // Only the first computer finds it empty; the others see another store_id.
    hub.files.clear();
    fs.unlinkSync(b.local(evicted));
    a.push();
    assert.notEqual(id(), old);
    assert.equal(b.push().outbox, 0);
    before.delete(at(evicted));
    assert.deepEqual(new Set(hub.files.keys()), before);

    // Checking again is a one-time cost and never rewrites what is already there.
    a.push();
    hub.counts.put = hub.calls.length = 0;
    for (const push of [a.push, b.push]) assert.equal(push().writes, 0);
    assert.equal(hub.counts.put, 0);
    assert.ok(!hub.calls.some((call) => call.includes('contents/blobs/')));
  });

  it('continues an interrupted first upload instead of checking it all again' + mode, (t) => {
    const hub = github(repo, { trees });
    const a = computer(t, hub, 'mac-a');
    for (const id of ['one', 'two', 'three']) a.add(id);
    hub.race('catalog.enc', () => {
      throw new GhError(500, 'HTTP 500');
    });
    assert.throws(a.push, /HTTP 500.*outbox=1\b/);
    hub.calls.length = 0;
    assert.equal(a.push().outbox, 0);
    assert.ok(!hub.calls.some((call) => call.includes('contents/blobs/')), 'sent conversations are not read again');
    assert.match(text(hub.files, 'workstreams.json'), /work three/);
  });
}

it('detects encrypted files that were swapped on the server', (t) => {
  const hub = github(repo, { trees: true });
  const a = computer(t, hub, 'mac-a');
  const [one, two] = [a.add('one'), a.add('two')];
  a.push();
  const [first, second] = [hub.files.get(at(one))!, hub.files.get(at(two))!];
  hub.files.set(at(one), second).set(at(two), first);
  const b = computer(t, hub, 'mac-b');
  b.push();
  assert.throws(() => showTranscript(b.db, b.cache, 'one', () => connected(b.remote())), { code: 'decrypt_failed' });
  assert.equal(fs.existsSync(b.local(one)), false);

  const events = [at('events/mac-a/2026-12.jsonl'), at('events/mac-b/2026-12.jsonl')] as const;
  b.add('three');
  b.push();
  const foreign = hub.files.get(events[0])!;
  hub.files.set(events[1], foreign);
  b.add('four');
  assert.throws(b.push, { code: 'decrypt_failed' });
  assert.equal(hub.files.get(events[1]), foreign, 'an unreadable file is never overwritten');
  assert.ok(b.db.listOutbox().some((item) => item.kind === 'event'));
});

it('restores recent conversations on a new computer only when asked', (t) => {
  const hub = github(repo, { trees: true });
  const a = computer(t, hub, 'mac-a');
  const recent = a.add('recent', { ageDays: 5 });
  const lost = a.add('lost', { ageDays: 6 });
  const old = a.add('old', { ageDays: 60 });
  a.push();
  hub.files.delete(at(lost));

  const b = computer(t, hub, 'mac-b');
  b.push();
  assert.deepEqual(fs.readdirSync(b.cache), [], 'a plain sync downloads no conversation');
  const restore = (days: number) => pullTranscripts(b.db, b.cache, connected(b.remote()), days, now.getTime());
  assert.deepEqual(restore(30), { days: 30, restored: 1, present: 0, missing: 1 });
  assert.equal(fs.existsSync(b.local(old)), false);
  assert.equal(fs.statSync(b.local(recent)).mode & 0o777, 0o600);
  assert.deepEqual(gunzipSync(fs.readFileSync(b.local(recent))), gunzipSync(fs.readFileSync(a.local(recent))));
  assert.equal(
    showTranscript(b.db, b.cache, 'recent', () => assert.fail('already local')).turns[0]?.text,
    'talk about recent',
  );
  assert.deepEqual(restore(90), { days: 90, restored: 1, present: 1, missing: 1 });
  // Restoring is not a change: nothing goes back up.
  hub.counts.put = 0;
  b.push();
  assert.equal(hub.counts.put, 0);
});

function connected(remote: Remote) {
  remote.connect();
  return remote;
}

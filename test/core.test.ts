import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  computeEventId,
  defaultPolicyForProfile,
  detectEnvKind,
  mergeEventLists,
  mergeWorkstream,
  mergeWorkstreamCatalog,
  parseEventsJsonl,
  redactText,
  redactUnknown,
  resolveDaytraceHome,
  resolveDaytracePaths,
  resolveOrCreateMachineId,
  serializeEventsJsonl,
  withEventId,
  type Workstream,
} from '../src/index.js';

describe('core/paths', () => {
  it('resolves DAYTRACE_HOME precedence (DAYTRACE_HOME > XDG_DATA_HOME > home default)', () => {
    assert.equal(
      resolveDaytraceHome({ DAYTRACE_HOME: '/custom/dt', XDG_DATA_HOME: '/xdg' }, '/home/u'),
      path.resolve('/custom/dt'),
    );
    assert.equal(
      resolveDaytraceHome({ XDG_DATA_HOME: '/xdg' }, '/home/u'),
      path.resolve('/xdg', 'daytrace'),
    );
    assert.equal(
      resolveDaytraceHome({}, '/home/u'),
      path.join('/home/u', '.local', 'share', 'daytrace'),
    );
  });

  it('applies DC-10 default sync policies by profile', () => {
    assert.equal(defaultPolicyForProfile('work'), 'summary-only');
    assert.equal(defaultPolicyForProfile('personal'), 'full');
  });

  it('persists local machine_id in config.json and generates cloud format in cloud env', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-paths-'));
    try {
      const paths = resolveDaytracePaths(tmp);
      const id1 = resolveOrCreateMachineId(paths, { env: {}, hostname: 'Work MacBook' });
      const id2 = resolveOrCreateMachineId(paths, { env: {}, hostname: 'Other Host' });
      assert.match(id1, /^work-macbook-[0-9a-f]{8}$/);
      assert.equal(id2, id1, 'Local machine_id must persist across invocations');

      const cloudDir = path.join(tmp, 'cloud');
      const cloudId = resolveOrCreateMachineId(resolveDaytracePaths(cloudDir), {
        env: { DAYTRACE_ENV: 'cloud' },
        now: new Date('2026-12-18T10:00:00Z'),
        persist: false,
      });
      assert.match(cloudId, /^cloud-20261218-[0-9a-f]{8}$/);
      assert.equal(detectEnvKind({ CODESPACES: 'true' }), 'cloud');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('core/event-id', () => {
  it('excludes timestamp for branch_seen so periodic scans do not spam duplicates', () => {
    const a = computeEventId({
      machine_id: 'mac-1',
      env: 'local',
      ts: '2026-12-18T09:00:00Z',
      kind: 'branch_seen',
      repo_id: 'github.com/acme/order-api',
      branch: 'feat/retry',
      summary: 'Active branch',
      refs: { head_sha: 'aaaa1111' },
    });
    const b = computeEventId({
      machine_id: 'mac-1',
      env: 'local',
      ts: '2026-12-18T09:05:00Z',
      kind: 'branch_seen',
      repo_id: 'github.com/acme/order-api',
      branch: 'feat/retry',
      summary: 'Active branch (5m later)',
      refs: { head_sha: 'aaaa1111' },
    });
    const c = computeEventId({
      machine_id: 'mac-1',
      env: 'local',
      ts: '2026-12-18T09:10:00Z',
      kind: 'branch_seen',
      repo_id: 'github.com/acme/order-api',
      branch: 'feat/retry',
      summary: 'HEAD advanced',
      refs: { head_sha: 'bbbb2222' },
    });

    assert.equal(a.length, 24);
    assert.equal(a, b, 'Same HEAD across periodic scans must produce identical event_id');
    assert.notEqual(a, c, 'New HEAD must produce a new event_id');
  });

  it('produces deterministic git_commit IDs across machines', () => {
    const idMac = computeEventId({
      machine_id: 'mac-a',
      env: 'local',
      ts: '2026-12-18T09:00:00Z',
      kind: 'git_commit',
      repo_id: 'github.com/acme/order-api',
      summary: 'feat: retry',
      refs: { commit_sha: 'deadbeef1234' },
    });
    const idCloud = computeEventId({
      machine_id: 'cloud-1',
      env: 'cloud',
      ts: '2026-12-18T09:01:00Z',
      kind: 'git_commit',
      repo_id: 'github.com/acme/order-api',
      summary: 'feat: retry',
      refs: { commit_sha: 'deadbeef1234' },
    });
    assert.equal(idMac, idCloud);
  });
});

describe('core/redaction', () => {
  it('masks GitHub tokens, API keys, AWS keys, JWTs, Bearer headers, and .env values recursively', () => {
    const fakeGh = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';
    const fakePat = 'github_pat_11ABCDEFG_0123456789abcdefghijklmnopqrstuvwxyz';
    const fakeSk = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';
    const fakeAws = 'AKIAIOSFODNN7EXAMPLE';
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890';
    const fakeEnv = 'UPSTASH_REDIS_REST_TOKEN="super_secret_token_value_123"';
    const fakeBearer = 'Authorization: Bearer my_secret_bearer_token_987654';

    const payload = {
      summary: `tokens: ${fakeGh} ${fakePat} ${fakeSk} ${fakeAws}`,
      tool_call: {
        name: 'run_command',
        args: {
          cmd: `curl -H "${fakeBearer}" && export ${fakeEnv}`,
          jwt: fakeJwt,
        },
      },
      nestedList: [fakePat, 42, null],
    };

    const scrubbed = redactUnknown(payload);
    const serialized = JSON.stringify(scrubbed);

    for (const secret of [fakeGh, fakePat, fakeSk, fakeAws, fakeJwt, 'super_secret_token_value_123', 'my_secret_bearer_token_987654']) {
      assert.ok(!serialized.includes(secret), `Secret leaked: ${secret}`);
    }
    assert.ok(redactText(fakeEnv).includes('UPSTASH_REDIS_REST_TOKEN=[REDACTED_ENV_VALUE]'));
    assert.equal(scrubbed.nestedList[1], 42);
    assert.equal(scrubbed.nestedList[2], null);
  });
});

describe('core/merge', () => {
  it('performs field-level union merge on concurrent updates to the same workstream_id', () => {
    const baseA: Workstream = {
      workstream_id: 'ws-retry',
      title: '결제 재시도 개선',
      status: 'active',
      summary: '백엔드 백오프 적용',
      open_items: ['알람 설정'],
      tags: ['결제', 'retry'],
      repos: ['github.com/acme/order-api'],
      branches: [
        { repo_id: 'github.com/acme/order-api', name: 'feat/retry', state: 'active', last_seen_at: 100 },
      ],
      docs: [{ repo_id: 'github.com/acme/order-api', rel_path: 'docs/DESIGN.md', kind: 'shared', mtime_ms: 100 }],
      sessions: [{ provider: 'claude', session_id: 'cl-1', last_seen_at: 100 }],
      last_activity_at: 100,
    };

    const concurrentB: Workstream = {
      workstream_id: 'ws-retry',
      title: '결제 재시도 개선 (프론트 포함)',
      status: 'merged',
      summary: 'PR #412 머지 완료',
      open_items: ['대시보드 확인'],
      tags: ['백오프'],
      repos: ['github.com/acme/checkout-web'],
      branches: [
        {
          repo_id: 'github.com/acme/order-api',
          name: 'feat/retry',
          state: 'merged_deleted',
          merged_pr: 412,
          last_seen_at: 250,
        },
      ],
      docs: [
        {
          repo_id: 'github.com/acme/order-api',
          rel_path: '.docatlas/private/retry/IMPLEMENT.md',
          kind: 'private',
          mtime_ms: 200,
        },
      ],
      sessions: [{ provider: 'antigravity', session_id: 'ag-cloud-1', transcript_ref: 'transcripts/ag-cloud-1.json.gz', last_seen_at: 250 }],
      last_activity_at: 250,
    };

    const ab = mergeWorkstream(baseA, concurrentB);
    const ba = mergeWorkstream(concurrentB, baseA);

    assert.deepEqual(ab, ba, 'Workstream merge must be commutative');
    assert.deepEqual(ab.repos, ['github.com/acme/checkout-web', 'github.com/acme/order-api']);
    assert.deepEqual(ab.open_items, ['대시보드 확인', '알람 설정']);
    assert.equal(ab.docs.length, 2);
    assert.equal(ab.sessions.length, 2);
    assert.equal(ab.branches[0]?.state, 'merged_deleted');
    assert.equal(ab.branches[0]?.merged_pr, 412);
    assert.equal(ab.title, '결제 재시도 개선 (프론트 포함)');

    const catalog = mergeWorkstreamCatalog(
      { schema_version: 1, updated_at: 100, workstreams: [baseA] },
      [concurrentB],
      300,
    );
    assert.equal(catalog.workstreams.length, 1);
    assert.equal(catalog.workstreams[0]?.sessions.length, 2);
  });
});

describe('core/jsonl', () => {
  it('parses JSONL skipping malformed lines and merges idempotently by event_id', () => {
    const e1 = withEventId({
      machine_id: 'mac-a',
      env: 'local',
      ts: '2026-12-18T01:00:00Z',
      kind: 'git_commit',
      repo_id: 'github.com/acme/order-api',
      summary: 'feat: first',
      refs: { commit_sha: '1111' },
    });
    const e2 = withEventId({
      machine_id: 'cloud-1',
      env: 'cloud',
      ts: '2026-12-18T02:00:00Z',
      kind: 'checkpoint',
      repo_id: 'github.com/acme/order-api',
      summary: 'cloud decision',
    });

    const raw = `${JSON.stringify(e1)}\n{broken partial line\n\n${JSON.stringify(e2)}\n`;
    const parsed = parseEventsJsonl(raw);
    assert.equal(parsed.events.length, 2);
    assert.equal(parsed.skippedLines, 1);

    const mergedOnce = mergeEventLists(parsed.events, [e1, e2]);
    const mergedTwice = mergeEventLists(mergedOnce, parsed.events);
    assert.equal(mergedTwice.length, 2);
    assert.equal(serializeEventsJsonl(mergedOnce), serializeEventsJsonl(mergedTwice));
  });
});

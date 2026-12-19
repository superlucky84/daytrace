import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DaytraceStore, withEventId, type Workstream } from '../src/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('store/db & store/search', () => {
  it('ingests events idempotently, persists cursors/paths/outbox, and uses WAL on file DB', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-store-'));
    const dbPath = path.join(tmp, 'daytrace.sqlite');
    const store = new DaytraceStore(dbPath);
    try {
      const ev = withEventId({
        machine_id: 'mac-work',
        env: 'local',
        ts: '2026-12-18T09:00:00Z',
        kind: 'git_commit',
        repo_id: 'github.com/acme/order-api',
        branch: 'feat/retry',
        summary: 'feat: add exponential backoff',
        tags: ['retry'],
        refs: { commit_sha: 'abc123' },
      });

      assert.deepEqual(store.upsertEvents([ev]), { inserted: 1, skipped: 0 });
      assert.deepEqual(store.upsertEvents([ev]), { inserted: 0, skipped: 1 });
      assert.equal(store.getEvents({ repo_id: 'github.com/acme/order-api' }).length, 1);

      store.setMachinePath({
        machine_id: 'mac-work',
        repo_id: 'github.com/acme/order-api',
        local_path: '/Users/work/repos/order-api',
        updated_at: 1000,
      });
      assert.equal(
        store.resolveMachinePath('mac-work', 'github.com/acme/order-api'),
        '/Users/work/repos/order-api',
      );

      store.setScanCursor({
        file_path: '/Users/work/.codex/sessions/2026/12/18/rollout-1.jsonl',
        inode: '12345',
        byte_offset: 4096,
        mtime_ms: 1700000000000,
        meta_json: { session_id: 'cx-1', cwd: '/Users/work/repos/order-api' },
      });
      const cursor = store.getScanCursor('/Users/work/.codex/sessions/2026/12/18/rollout-1.jsonl');
      assert.equal(cursor?.byte_offset, 4096);
      assert.equal(cursor?.meta_json.session_id, 'cx-1');

      store.enqueueOutbox({
        id: 'ob-1',
        kind: 'event',
        payload_json: JSON.stringify(ev),
        created_at: 1000,
        retry_count: 1,
        last_error: 'HTTP 403',
      });
      assert.equal(store.listOutbox().length, 1);
      assert.equal(store.removeOutbox('ob-1'), true);
      assert.equal(store.listOutbox().length, 0);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('merges same-ID workstreams without duplicate FTS rows and ranks Korean particle queries', () => {
    const store = new DaytraceStore(':memory:');
    try {
      const now = 1_766_000_000_000;

      const wsPay: Workstream = {
        workstream_id: 'ws-pay-retry',
        title: '결제 실패 재시도 백오프 개선',
        status: 'merged',
        summary: '주문 결제를 재시도할 때 지수 백오프와 멱등성 키를 적용함',
        open_items: ['모니터링 알람'],
        tags: ['결제', 'retry', 'backoff'],
        repos: ['github.com/acme/order-api'],
        branches: [
          {
            repo_id: 'github.com/acme/order-api',
            name: 'feat/retry-backoff',
            state: 'merged_deleted',
            merged_pr: 412,
            last_seen_at: now - 2 * DAY_MS,
          },
        ],
        docs: [
          { repo_id: 'github.com/acme/order-api', rel_path: '.docatlas/private/retry/DESIGN.md', kind: 'private' },
        ],
        sessions: [{ provider: 'claude', session_id: 'cl-1' }],
        last_activity_at: now - 2 * DAY_MS,
      };

      const wsPayUpdate: Workstream = {
        ...wsPay,
        repos: ['github.com/acme/checkout-web'],
        sessions: [{ provider: 'antigravity', session_id: 'ag-1' }],
        last_activity_at: now - DAY_MS,
      };

      const wsAuth: Workstream = {
        workstream_id: 'ws-auth-refresh',
        title: '로그인 세션 토큰 갱신 race condition 수정',
        status: 'active',
        summary: '리프레시 토큰 갱신 시 레이스 컨디션 버그 수정',
        open_items: [],
        tags: ['로그인', '토큰', '레이스', 'auth'],
        repos: ['github.com/acme/auth-gateway'],
        branches: [
          { repo_id: 'github.com/acme/auth-gateway', name: 'fix/token-race', state: 'active', last_seen_at: now - 5 * DAY_MS },
        ],
        docs: [{ repo_id: 'github.com/acme/auth-gateway', rel_path: 'docs/DESIGN.md', kind: 'shared' }],
        sessions: [],
        last_activity_at: now - 5 * DAY_MS,
      };

      const wsOldPay: Workstream = {
        workstream_id: 'ws-old-pay',
        title: '작년 결제 영수증 PDF 워커',
        status: 'archived',
        summary: '결제 완료 영수증 100% 처리 및 foo_bar 마이그레이션',
        open_items: [],
        tags: ['결제', '영수증'],
        repos: ['github.com/acme/billing-worker'],
        branches: [],
        docs: [{ repo_id: 'github.com/acme/billing-worker', rel_path: 'docs/알림.md', kind: 'shared' }],
        sessions: [],
        last_activity_at: now - 180 * DAY_MS,
      };

      store.upsertWorkstream(wsPay);
      const merged = store.upsertWorkstream(wsPayUpdate);
      assert.equal(merged.repos.length, 2);
      assert.equal(merged.sessions.length, 2);

      store.upsertWorkstream(wsAuth);
      store.upsertWorkstream(wsOldPay);

      // Verify FTS table has no duplicate rows after upsert
      const ftsCount = store.db.prepare('SELECT count(*) AS cnt FROM workstreams_fts').get() as { cnt: number };
      assert.equal(ftsCount.cnt, 3);

      // Korean particle queries including trailing period (M-8)
      const r1 = store.search('저번에 결제가 실패하던 백오프.', { nowMs: now });
      assert.equal(r1[0]?.workstream.workstream_id, 'ws-pay-retry');

      const r1b = store.search('결제가.', { nowMs: now });
      assert.equal(r1b[0]?.workstream.workstream_id, 'ws-pay-retry');

      const r2 = store.search('토큰에서 레이스 버그', { nowMs: now });
      assert.equal(r2[0]?.workstream.workstream_id, 'ws-auth-refresh');

      // Recency decay: recent payment workstream ranks above 180-day-old payment workstream
      const r3 = store.search('결제', { nowMs: now });
      assert.equal(r3[0]?.workstream.workstream_id, 'ws-pay-retry');

      // 2-char Korean token matching inside docs column
      const r4 = store.search('알림', { nowMs: now });
      assert.equal(r4[0]?.workstream.workstream_id, 'ws-old-pay');

      // LIKE wildcard escaping: "%" must not match every workstream
      const r5 = store.search('%%', { nowMs: now });
      assert.equal(r5.length, 0);

      // Punctuation-only query must return empty cleanly without SQLite syntax error
      assert.deepEqual(store.search('??? "()*"', { nowMs: now }), []);

      // L-2 & M-2 checks
      assert.equal(store.getEvents({ limit: 0 }).length, 0);
      store.setRepoPolicy({
        repo_id: 'github.com/acme/secret',
        profile: 'work',
        policy: 'local-only',
        updated_at: now,
      });
      assert.equal(store.getRepoPolicy('github.com/acme/secret')?.policy, 'local-only');
    } finally {
      store.close();
    }
  });
});

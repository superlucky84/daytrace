import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { DaytraceStore } from '../src/index.js';
import { MiB, storageReport, validateRetention } from '../src/storage.js';
import { world } from './support/machines.js';

const day = 86_400_000;
const start = Date.UTC(2026, 0, 1);

it('uses independent daily observations, including zero, and only extrapolates measured growth', (t) => {
  const store = new DaytraceStore();
  t.after(() => store.close());
  const sample = (days: number, bytes: number, remote?: number, repo = 'personal/memory') =>
    storageReport(store, { cache: { bytes }, outbox: { bytes: 0 } },
      { warning_size_mb: 1, max_local_size_mb: 2, remote_warning_size_mb: 1 }, repo, remote, start + days * day);
  assert.equal(sample(0, 0, 0).remote?.bytes, 0);
  assert.equal(sample(0.5, MiB, 0).local.forecast_1y_bytes, null);
  assert.equal(sample(1, MiB).local.growth_bytes, null);
  const report = sample(10.5, 2 * MiB, MiB);
  for (const row of [report.local, report.remote!]) {
    assert.equal(row.observed_days, 10);
    assert.equal(row.growth_bytes, MiB);
    assert.equal(row.forecast_1y_bytes, row.bytes + 36.5 * MiB);
    assert.equal(row.forecast_3y_bytes, row.bytes + 109.5 * MiB);
  }
  assert.equal(report.warnings.length, 2);
  assert.ok(report.over_limit_bytes > 0);
  assert.equal(sample(11, 0, undefined, 'other/store').remote, null);
  const cached = sample(12, 0);
  assert.deepEqual(cached.remote, report.remote);
  assert.equal(cached.remote_refreshed, false);
  assert.equal(cached.local.forecast_3y_bytes, 0);
  const old = sample(45, 0);
  assert.equal(old.remote, null);
  assert.equal(old.local.forecast_1y_bytes, null);
});

it('rejects invalid retention settings before cleanup', () => {
  for (const value of [null, [], { days: 2 }, { transcript_cache_days: 0 }, { max_local_size_mb: -1 },
    { remote_warning_size_mb: 0.1 }, { warning_size_mb: '20' }, { warning_size_mb: 3, max_local_size_mb: 2 }])
    assert.throws(() => validateRetention(value as never), /retention/);
});

it('refreshes GitHub size on request and keeps offline stats and protected Outbox files', (t) => {
  const w = world(t);
  const pc = w.computer('local');
  const home = pc.env.DAYTRACE_HOME!;
  fs.mkdirSync(path.join(home, 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(home, 'outbox/pending.json.gz'), Buffer.alloc(MiB));
  const config = path.join(home, 'config.json');
  const settings = { store_repo: 'personal/memory', fixed_store: true };
  fs.writeFileSync(config, JSON.stringify({ ...settings, retention: { max_local_size_mb: 1, remote_warning_size_mb: 1 } }));
  const local = pc.json(['stats']);
  assert.equal(local.remote, null);
  assert.ok(local.over_limit_bytes > 0);
  const human = pc.run(['stats']).out;
  assert.match(human, /1 MiB target/);
  assert.match(human, /Forecast pending/);
  assert.match(human, /Warning: Local storage/);
  assert.equal(w.calls().length, 0);
  const fresh = pc.json(['stats', '--remote']);
  assert.equal(fresh.remote.bytes, 2048 * 1024);
  assert.equal(fresh.warnings.length, 2);
  const fallback = pc.json(['stats', '--remote'], { env: { FAIL_GH: '1' } });
  assert.deepEqual(fallback.remote, fresh.remote);
  assert.equal(fallback.remote_refreshed, false);
  assert.equal(fallback.warnings.length, 3);
  const gc = pc.json(['gc']);
  assert.equal(gc.changed, 0);
  assert.ok(gc.storage.over_limit_bytes > 0);
  assert.equal(pc.json(['stats']).outbox.bytes, MiB);
  assert.ok(w.calls().every((call) => !call.put));
  fs.writeFileSync(config, JSON.stringify({ ...settings, retention: { max_local_size_mb: 0 } }));
  assert.equal(pc.json(['gc'], { code: 1 }).error, 'invalid_config');
});

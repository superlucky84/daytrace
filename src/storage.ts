import type { RetentionConfig } from './core/types.js';
import type { DaytraceStore } from './store/db.js';

export const MiB = 1024 ** 2;
const day = 86_400_000;
const fields = ['transcript_cache_days', 'max_local_size_mb', 'warning_size_mb', 'remote_warning_size_mb'];

export function validateRetention(config?: RetentionConfig) {
  if (config === undefined) return;
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw new Error('retention must be an object');
  for (const [key, value] of Object.entries(config)) {
    if (!fields.includes(key) || !Number.isSafeInteger(value) || value < 1 ||
        !Number.isSafeInteger(value * (key === 'transcript_cache_days' ? day : MiB)))
      throw new Error('Invalid retention.' + key + '. Use a positive integer for a supported setting.');
  }
  if (config.max_local_size_mb && (config.warning_size_mb ?? 0) > config.max_local_size_mb)
    throw new Error('retention.warning_size_mb exceeds max_local_size_mb');
}

// SQLite page count includes committed WAL changes exactly once. Free pages can be reused.
export function pageBytes(store: DaytraceStore, excludeFree = false) {
  const pragma = (name: string) => Number(store.db.prepare('PRAGMA ' + name).get()![name]);
  return (pragma('page_count') - (excludeFree ? pragma('freelist_count') : 0)) * pragma('page_size');
}

interface Sample { observed_at: number; bytes: number }

function trend(store: DaytraceStore, source: string, now: number, bytes?: number) {
  if (bytes !== undefined) {
    store.db.prepare(`INSERT INTO storage_samples VALUES (?,?,?,?)
      ON CONFLICT(source,day) DO UPDATE SET observed_at=excluded.observed_at, bytes=excluded.bytes
      WHERE excluded.observed_at >= observed_at`).run(source, Math.floor(now / day), now, bytes);
  }
  const samples = store.db.prepare(
    'SELECT observed_at, bytes FROM storage_samples WHERE source=? ORDER BY day',
  ).all(source) as unknown as Sample[];
  const first = samples[0], last = samples.at(-1);
  if (!first || !last) return null;
  const days = (last.observed_at - first.observed_at) / day;
  const growth = last.bytes - first.bytes;
  const estimate = (n: number) => Math.max(0, Math.round(last.bytes + n * growth / days));
  return {
    bytes: last.bytes,
    observed_at: new Date(last.observed_at).toISOString(),
    observed_days: +days.toFixed(2),
    growth_bytes: days >= 1 ? growth : null,
    forecast_1y_bytes: days >= 1 ? estimate(365) : null,
    forecast_3y_bytes: days >= 1 ? estimate(1095) : null,
  };
}

export function storageReport(
  store: DaytraceStore,
  files: { cache: { bytes: number }; outbox: { bytes: number } },
  config: RetentionConfig = {},
  repo?: string,
  remoteBytes?: number,
  now = Date.now(),
) {
  store.db.prepare('DELETE FROM storage_samples WHERE observed_at < ?').run(now - 30 * day);
  const current = pageBytes(store) + files.cache.bytes + files.outbox.bytes;
  const local = trend(store, 'local', now, current)!;
  const remote = repo ? trend(store, 'github:' + repo.toLowerCase(), now, remoteBytes) : null;
  const warnings: string[] = [];
  const excess = config.max_local_size_mb ? Math.max(0, current - config.max_local_size_mb * MiB) : 0;
  if (excess) warnings.push('Local storage exceeds target by ' + Math.ceil(excess / MiB) + ' MiB. Run daytrace gc --dry-run.');
  else if (config.warning_size_mb && current >= config.warning_size_mb * MiB)
    warnings.push('Local storage reached ' + config.warning_size_mb + ' MiB.');
  if (remote && config.remote_warning_size_mb && remote.bytes >= config.remote_warning_size_mb * MiB)
    warnings.push('GitHub storage reached ' + config.remote_warning_size_mb + ' MiB.');
  return {
    local, remote, remote_repo: repo, remote_refreshed: remoteBytes !== undefined,
    retention: { transcript_cache_days: 90, ...config }, over_limit_bytes: excess, warnings,
  };
}

export function formatStorage(report: ReturnType<typeof storageReport>) {
  const size = (bytes: number) => (bytes / MiB).toFixed(2) + ' MiB';
  const forecast = (row: NonNullable<typeof report.remote>) =>
    row.growth_bytes === null
      ? 'Forecast pending (needs observations at least 24 hours apart)'
      : 'Change over ' + row.observed_days + ' days: ' + size(row.growth_bytes) +
        ' · 1 year: ' + size(row.forecast_1y_bytes!) + ' · 3 years: ' + size(row.forecast_3y_bytes!);
  const target = report.retention.max_local_size_mb;
  return [
    'Local: ' + size(report.local.bytes) + (target ? ' / ' + target + ' MiB target' : ''),
    '  ' + forecast(report.local),
    ...(report.remote ? [
      'GitHub ' + report.remote_repo + ': ' + size(report.remote.bytes) +
        ' (' + (report.remote_refreshed ? 'observed ' : 'cached ') + report.remote.observed_at + ')',
      '  ' + forecast(report.remote),
    ] : ['GitHub: no observation. Run daytrace stats --remote with a configured store.']),
    ...report.warnings.map((message) => 'Warning: ' + message),
  ];
}

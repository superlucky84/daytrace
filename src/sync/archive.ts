import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { DistilledTranscript } from '../collectors/agents/distiller.js';
import type { SessionRef } from '../core/types.js';
import type { Remote } from './gh-api.js';

export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function unpack(data: Buffer) {
  return JSON.parse(gunzipSync(data, { maxOutputLength: 32 * 1024 ** 2 }).toString());
}

function validate(value: DistilledTranscript, session: SessionRef): DistilledTranscript {
  if (
    value.session_id !== session.session_id ||
    value.provider !== session.provider ||
    !Array.isArray(value.turns) ||
    !Number.isFinite(Date.parse(value.updated_at))
  )
    throw new Error('Invalid transcript or identity mismatch');
  return value;
}

export function decode(data: Buffer, session: SessionRef) {
  return validate(unpack(data), session);
}

// The original ref stays stable for every event and catalog replica. Only one
// indirection is allowed and the destination is derived from validated fields.
export function resolveArchive(remote: Remote, bytes: Buffer, session: SessionRef) {
  const marker = unpack(bytes);
  if (marker.archive_version === undefined)
    return { data: bytes, value: validate(marker, session), archived: false };
  if (
    marker.archive_version !== 1 ||
    !/^\d{4}$/.test(marker.year) ||
    !/^[0-9a-f]{64}$/.test(marker.digest) ||
    marker.session_id !== session.session_id ||
    marker.provider !== session.provider
  )
    throw new Error('Invalid archive pointer');
  const data = remote.read('archives/' + marker.year + '/' + marker.digest + '.json.gz')?.data;
  if (!data || digest(data) !== marker.digest) throw new Error('Missing or corrupt yearly archive');
  return { data, value: decode(data, session), archived: true };
}

export function archiveRemote(remote: Remote, ref: string, session: SessionRef, source: Buffer) {
  const value = decode(source, session);
  const year = new Date(value.updated_at).toISOString().slice(0, 4);
  const hash = digest(source);
  const dest = 'archives/' + year + '/' + hash + '.json.gz';
  remote.update(dest, (old) => {
    if (old && !old.equals(source)) throw new Error('Archive collision: ' + dest);
    return source;
  });
  if (!remote.read(dest)?.data.equals(source)) throw new Error('Archive verification failed: ' + dest);
  const marker = gzipSync(
    JSON.stringify({
      archive_version: 1,
      year,
      digest: hash,
      provider: session.provider,
      session_id: session.session_id,
    }),
  );
  // A concurrent writer must win, including on a 409/422 retry.
  return remote.update(ref, (old) => (old?.equals(source) ? marker : undefined));
}

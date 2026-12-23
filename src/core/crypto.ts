import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

export type StoreErrorCode =
  | 'encryption_key_missing'
  | 'invalid_key'
  | 'insecure_key_file'
  | 'key_mismatch'
  | 'store_version_mismatch'
  | 'decrypt_failed'
  | 'plaintext_refused';

/** A store or key problem with a stable `--json` error code. Messages never contain key material. */
export class StoreError extends Error {
  constructor(
    public code: StoreErrorCode,
    message: string,
  ) {
    super(code + ': ' + message);
  }
}

const MAGIC = Buffer.from('DT2E');
const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + 1 + IV_BYTES + TAG_BYTES;
const MAX_PLAINTEXT = 256 * 1024 ** 2;

export const KEY_BYTES = 32;
const KEY_PREFIX = 'dtk1_';

export interface StoreKeys {
  enc: Buffer;
  path: Buffer;
  verify: Buffer;
}

export function deriveKeys(master: Buffer): StoreKeys {
  if (master.length !== KEY_BYTES) throw new StoreError('invalid_key', 'the store key must be 32 bytes');
  const derive = (use: string) =>
    Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'daytrace-v2-' + use, KEY_BYTES));
  return { enc: derive('enc'), path: derive('path'), verify: derive('verify') };
}

export const generateMasterKey = () => randomBytes(KEY_BYTES);

export const formatRecoveryKey = (master: Buffer) => KEY_PREFIX + master.toString('base64url');

/** Parse a one-line recovery key. The error never repeats the input. */
export function parseRecoveryKey(text: string, source = 'recovery key'): Buffer {
  const value = text.trim();
  const master = /^dtk1_[A-Za-z0-9_-]{43}$/.test(value)
    ? Buffer.from(value.slice(KEY_PREFIX.length), 'base64url')
    : undefined;
  // A non-canonical last character would silently decode to some other text's key.
  if (master?.length !== KEY_BYTES || formatRecoveryKey(master) !== value)
    throw new StoreError('invalid_key', 'the ' + source + ' is not one complete dtk1_... line');
  return master;
}

const aad = (remotePath: string) => Buffer.from('daytrace:v2:' + remotePath, 'utf8');

export function isEnvelope(data: Buffer) {
  return data.length > HEADER_BYTES && data.subarray(0, 4).equals(MAGIC) && data[4] === VERSION;
}

/** magic(4) + version(1) + iv(12) + tag(16) + AES-256-GCM(gzip(plaintext)), bound to its remote path. */
export function seal(encKey: Buffer, remotePath: string, plaintext: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', encKey, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(remotePath));
  const body = Buffer.concat([cipher.update(gzipSync(plaintext)), cipher.final()]);
  return Buffer.concat([MAGIC, Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

export function unseal(encKey: Buffer, remotePath: string, data: Buffer): Buffer {
  if (!isEnvelope(data)) throw new StoreError('decrypt_failed', remotePath + ' is not an encrypted daytrace file');
  const iv = data.subarray(5, 5 + IV_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', encKey, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad(remotePath));
  decipher.setAuthTag(data.subarray(5 + IV_BYTES, HEADER_BYTES));
  try {
    const packed = Buffer.concat([decipher.update(data.subarray(HEADER_BYTES)), decipher.final()]);
    return gunzipSync(packed, { maxOutputLength: MAX_PLAINTEXT });
  } catch {
    throw new StoreError('decrypt_failed', remotePath + ' was changed, damaged or written with another key');
  }
}

/** Deterministic path segment: the same name always maps to the same file, readable only with the key. */
export function hmacName(pathKey: Buffer, label: string, hexChars: 16 | 32) {
  return createHmac('sha256', pathKey).update(label).digest('hex').slice(0, hexChars);
}

export function keyFingerprint(verifyKey: Buffer, repo: string) {
  return createHmac('sha256', verifyKey).update(repo.toLowerCase()).digest('hex');
}

export function sameHex(a: string, b: string) {
  const [x, y] = [Buffer.from(a, 'hex'), Buffer.from(b, 'hex')];
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

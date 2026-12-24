import { randomBytes } from 'node:crypto';
import {
  deriveKeys,
  hmacName,
  keyFingerprint,
  sameHex,
  seal,
  StoreError,
  unseal,
  type StoreKeys,
} from '../core/crypto.js';
import { gitBlobSha, type Remote } from './gh-api.js';

export const HEADER = 'store.json';
export const MANIFEST = 'manifest.enc';
export const CATALOG = 'catalog.enc';
const V1_FILES = ['manifest.json', 'workstreams.json'];
const ENCRYPTION = 'aes-256-gcm-v1';
const KDF = 'hkdf-sha256';

export interface VaultOptions {
  /** Root listing from `Remote.tree`, so presence checks cost no extra request. */
  root?: Map<string, string>;
  /** `Vault.receipt` of an earlier run. It names both the header and the key that matched it. */
  verified?: string;
}

/**
 * The encrypted store. Every read and write of a payload goes through here: names
 * become keyed hashes and contents become envelopes before they reach `Remote`.
 */
export class Vault {
  /** True until the first write creates `store.json`. */
  empty = false;
  headerSha?: string;
  private keys: StoreKeys;
  private fingerprint: string;

  constructor(
    readonly remote: Remote,
    master: Buffer,
    options: VaultOptions = {},
  ) {
    this.keys = deriveKeys(master);
    this.fingerprint = keyFingerprint(this.keys.verify, remote.repo);
    this.verify(options);
  }

  /** Changes when the store is recreated, because the header names a random `store_id`. */
  get receipt() {
    return this.headerSha && this.headerSha + ':' + this.fingerprint;
  }

  private exists(file: string, root?: Map<string, string>) {
    return root ? root.has(file) : this.remote.read(file) !== undefined;
  }

  private checkHeader(data: Buffer) {
    let header;
    try {
      header = JSON.parse(data.toString());
    } catch {
      header = undefined;
    }
    if (
      header?.schema_version !== 2 ||
      header.encryption !== ENCRYPTION ||
      header.kdf !== KDF ||
      !/^[0-9a-f]{32}$/.test(header.store_id)
    )
      throw new StoreError('store_version_mismatch', this.remote.repo + ' uses a store format this version cannot read');
    if (typeof header.key_fingerprint !== 'string' || !sameHex(header.key_fingerprint, this.fingerprint))
      throw new StoreError(
        'key_mismatch',
        'the key on this computer does not open ' + this.remote.repo + '. Nothing was written. Use the recovery key saved for this store.',
      );
    this.headerSha = gitBlobSha(data);
  }

  private verify({ root, verified }: VaultOptions) {
    const old = root && V1_FILES.find((file) => root.has(file));
    if (old && root.has(HEADER))
      throw new StoreError(
        'store_version_mismatch',
        'plaintext ' + old + ' appeared next to store.json in ' + this.remote.repo + ', so an older daytrace wrote there. Delete the plaintext files before syncing again.',
      );
    const listed = root?.get(HEADER);
    if (listed && listed + ':' + this.fingerprint === verified) {
      this.headerSha = listed;
      return;
    }
    const header = root && !listed ? undefined : this.remote.read(HEADER);
    if (header) return this.checkHeader(header.data);
    if (V1_FILES.some((file) => this.exists(file, root)))
      throw new StoreError(
        'store_version_mismatch',
        this.remote.repo + ' holds an unencrypted v1 store. Use an empty private repository; plaintext and encrypted data are never mixed.',
      );
    // Without its header, only a store this key can open may get a new one.
    for (const file of [CATALOG, MANIFEST]) {
      if (!this.exists(file, root)) continue;
      try {
        this.read(file);
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        throw new StoreError('key_mismatch', 'store.json is missing and this key does not open ' + this.remote.repo);
      }
      return;
    }
    this.empty = true;
  }

  private ensureHeader() {
    if (this.headerSha) return;
    const body = Buffer.from(
      JSON.stringify(
        {
          schema_version: 2,
          encryption: ENCRYPTION,
          kdf: KDF,
          key_fingerprint: this.fingerprint,
          // Random, so a store recreated with the same name and key is not mistaken for the old one.
          store_id: randomBytes(16).toString('hex'),
        },
        null,
        2,
      ) + '\n',
    );
    this.remote.update(HEADER, (old) => {
      // Another computer may have started the store first, possibly with another key.
      if (!old) return body;
      this.checkHeader(old);
      return undefined;
    });
    this.headerSha ??= gitBlobSha(body);
    this.empty = false;
  }

  private name(label: string, hexChars: 16 | 32) {
    return hmacName(this.keys.path, label, hexChars);
  }

  eventsPath(machine: string, month: string) {
    return 'events/' + this.name('machine:' + machine, 16) + '/' + month + '.enc';
  }

  transcriptPath(ref: string) {
    return 'blobs/' + this.name('transcript:' + ref, 32) + '.enc';
  }

  archivePath(year: string, digest: string) {
    return 'archives/' + year + '/' + this.name(digest, 32) + '.enc';
  }

  configPath(name: string) {
    return 'config/' + this.name('config:' + name, 32) + '.enc';
  }

  open(file: string, data: Buffer) {
    return unseal(this.keys.enc, file, data);
  }

  read(file: string): Buffer | undefined {
    const raw = this.remote.read(file);
    return raw && this.open(file, raw.data);
  }

  /** Read by object ID from a tree listing. */
  blob(file: string, sha: string) {
    return this.open(file, this.remote.blob(sha));
  }

  /**
   * Optimistic update of the decrypted content. Every envelope has a fresh IV, so
   * "unchanged" is decided on plaintext. `sha` names the ciphertext now stored.
   */
  update(file: string, merge: (old?: Buffer) => Buffer | undefined): { changed: boolean; sha?: string } {
    let sha: string | undefined;
    const changed = this.remote.update(file, (raw) => {
      const old = raw && this.open(file, raw);
      const next = merge(old);
      sha = raw && gitBlobSha(raw);
      if (!next || next.equals(old ?? Buffer.alloc(0))) return undefined;
      this.ensureHeader();
      const sealed = seal(this.keys.enc, file, next);
      sha = gitBlobSha(sealed);
      return sealed;
    });
    return { changed, sha };
  }
}

/** Format of a connected store, readable without a key. Null means it holds nothing yet. */
export function storeSchema(remote: Remote): 1 | 2 | null {
  const root = remote.tree();
  const has = (file: string) => (root ? root.has(file) : remote.read(file) !== undefined);
  if (has(HEADER) || has(CATALOG) || has(MANIFEST)) return 2;
  return V1_FILES.some(has) ? 1 : null;
}

/** Resolve the key for a connected store and check that it fits before anything is read or written. */
export function openVault(remote: Remote, options: VaultOptions = {}) {
  if (!remote.repo) throw new Error('Connect the store before opening it');
  return new Vault(remote, remote.key().key, options);
}

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isEnvelope, StoreError } from '../core/crypto.js';
import { requireKey, type ResolvedKey } from '../core/keychain.js';

/** Git blob object ID of bytes stored through the Contents API. */
export function gitBlobSha(data: Buffer) {
  return createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
}

interface TreeEntry {
  path: string;
  type: string;
  sha: string;
}

export type Transport = (args: string[], input?: string) => string;

export class GhError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export const GH_MISSING =
  'GitHub CLI (gh) is not installed. Install it (macOS: brew install gh, others: https://cli.github.com), then run: gh auth login';
const GH_LOGGED_OUT = 'GitHub CLI is not logged in. Run: gh auth login';

function executeGh(args: string[], input?: string, token?: string) {
  const result = spawnSync('gh', args, {
    input,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 150 * 1024 ** 2,
    env: {
      ...process.env,
      DAYTRACE_KEY: undefined,
      GH_HOST: 'github.com',
      GH_PROMPT_DISABLED: '1',
      GH_DEBUG: '',
      ...(args[0] === 'auth'
        ? { GH_TOKEN: undefined, GITHUB_TOKEN: undefined }
        : token
          ? { GH_TOKEN: token }
          : {}),
    },
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') throw new GhError(0, GH_MISSING);
  if (result.status !== 0) {
    if (/gh auth login/.test(result.stderr ?? '')) throw new GhError(0, GH_LOGGED_OUT);
    const status = Number(/HTTP (\d{3})/.exec(result.stderr ?? '')?.[1] ?? 0);
    throw new GhError(
      status,
      status ? 'HTTP ' + status : (result.error?.message ?? 'gh failed (check login and network)'),
    );
  }
  return result.stdout;
}

export const runGh: Transport = executeGh;

export function validateStore(repo?: string, account?: string) {
  if (repo !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(repo))
    throw new Error('Expected --store OWNER/REPO');
  if (account !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(account))
    throw new Error('Invalid --store-account');
}

// Resolve credentials lazily so a missing account goes through the sync outbox.
function accountTransport(account: string): Transport {
  let selected: Transport | undefined;
  return (args, input) => {
    if (!selected) {
      const loginArgs = ['api', 'user', '--jq', '.login'];
      let active = '';
      try {
        active = runGh(loginArgs).trim();
      } catch {
        /* no usable active account */
      }
      if (active.toLowerCase() === account.toLowerCase()) selected = runGh;
      else {
        let token: string;
        try {
          token = runGh(['auth', 'token', '--hostname', 'github.com', '--user', account]).trim();
        } catch (error) {
          if (error instanceof GhError && error.message === GH_MISSING) throw error;
          throw new Error(
            'GitHub CLI is not logged in as ' + account + '. Run: gh auth login (sign in as ' + account + '; gh auth status lists accounts)',
          );
        }
        if (!token) throw new Error('No GitHub credential for ' + account);
        selected = (a, body) => executeGh(a, body, token);
      }
    }
    return selected(args, input);
  };
}

interface Content {
  sha: string;
  content?: string;
  encoding?: string;
}
export class Remote {
  repo = '';
  branch = 'main';
  sizeBytes?: number;
  private gh: Transport;
  private resolved?: { id: string; value: ResolvedKey };
  constructor(
    transport?: Transport,
    private fixed?: string,
    private account?: string,
    private keyFor: (repo: string) => ResolvedKey = requireKey,
  ) {
    validateStore(fixed, account);
    this.gh = transport ?? (account ? accountTransport(account) : runGh);
  }

  connect(expected?: string, create = false) {
    const login = this.gh(['api', 'user', '--jq', '.login']).trim();
    if (!/^[a-zA-Z0-9-]+$/.test(login)) throw new Error('Invalid gh login');
    if (this.account && login.toLowerCase() !== this.account.toLowerCase())
      throw new Error('Could not authenticate as ' + this.account);
    this.repo = this.fixed ?? login + '/daytrace-store';
    if (expected && expected.toLowerCase() !== this.repo.toLowerCase())
      throw new Error('Account mismatch: expected ' + expected + ', active ' + this.repo);
    const check = () => JSON.parse(this.gh(['api', 'repos/' + this.repo]));
    let info;
    try {
      info = check();
    } catch (e) {
      if (!(e instanceof GhError && e.status === 404)) throw e;
      if (!create)
        throw new GhError(
          404,
          'HTTP 404: check access or use daytrace init --create-private to consent to creation',
        );
      if (this.repo.split('/')[0]?.toLowerCase() !== login.toLowerCase())
        throw new Error('Only the authenticated owner can create the configured store');
      this.gh(['repo', 'create', this.repo, '--private']);
      info = check();
    }
    if (info.private !== true || (info.full_name && info.full_name.toLowerCase() !== this.repo.toLowerCase()))
      throw new Error('Refusing unexpected or non-private repository');
    if (typeof info.default_branch === 'string' && info.default_branch) this.branch = info.default_branch;
    // GitHub's repository size includes Git history and may lag the latest PUT.
    this.sizeBytes = Number.isSafeInteger(info.size) && info.size >= 0 && Number.isSafeInteger(info.size * 1024)
      ? info.size * 1024 : undefined;
    return { login, repo: this.repo, permissions: info.permissions };
  }

  /** The encryption key for the connected store. Throws `encryption_key_missing` when there is none. */
  key(repo = this.repo) {
    const id = repo.toLowerCase();
    // One Keychain request per run, not one per step.
    if (this.resolved?.id !== id) this.resolved = { id, value: this.keyFor(repo) };
    return this.resolved.value;
  }

  private get<T>(endpoint: string, optional = false): T | undefined {
    try {
      return JSON.parse(this.gh(['api', 'repos/' + this.repo + '/' + endpoint]));
    } catch (e) {
      if (optional && e instanceof GhError && e.status === 404) return undefined;
      throw e;
    }
  }

  /**
   * Root entries by object SHA, so an idle sync can skip unchanged files.
   * Undefined means the tree API is unavailable and callers use per-file reads.
   */
  tree(sha = this.branch, prefix = ''): Map<string, string> | undefined {
    let listing: { tree?: TreeEntry[]; truncated?: boolean } | undefined;
    try {
      listing = this.get('git/trees/' + encodeURIComponent(sha) + (prefix ? '?recursive=1' : ''));
    } catch (e) {
      // An empty repository has no tree yet.
      if (!prefix && e instanceof GhError && e.status === 409) return new Map();
      return undefined;
    }
    if (!listing || !Array.isArray(listing.tree) || listing.truncated) return undefined;
    return new Map(
      listing.tree
        .filter((e) => typeof e?.path === 'string' && typeof e.sha === 'string' && (!prefix || e.type === 'blob'))
        .map((e) => [prefix + e.path, e.sha]),
    );
  }

  blob(sha: string) {
    const body = this.get<Content>('git/blobs/' + sha);
    if (typeof body?.content !== 'string') throw new Error('Missing blob content: ' + sha);
    return Buffer.from(body.content, 'base64');
  }

  /** Event folders, one keyed hash per machine. */
  machines(): string[] {
    const items = this.get<{ name: string; type: string }[]>('contents/events', true) ?? [];
    return items.filter((i) => i.type === 'dir' && /^[0-9a-f]{16}$/.test(i.name)).map((i) => i.name);
  }

  read(file: string) {
    const meta = this.get<Content>('contents/' + file, true);
    if (!meta) return undefined;
    if (!meta.sha) throw new Error('Missing file SHA: ' + file);
    const body =
      meta.encoding === 'none' || !meta.content ? this.get<Content>('git/blobs/' + meta.sha) : meta;
    if (typeof body?.content !== 'string') throw new Error('Missing blob content: ' + file);
    return { sha: meta.sha, data: Buffer.from(body.content, 'base64') };
  }

  update(file: string, merge: (old?: Buffer) => Buffer | undefined) {
    for (let attempt = 0; ; attempt++) {
      const old = this.read(file);
      const data = merge(old?.data);
      if (!data || data.equals(old?.data ?? Buffer.alloc(0))) return false;
      // Last line of defence, whatever the caller meant to send.
      if (file !== 'store.json' && !(file.endsWith('.enc') && isEnvelope(data)))
        throw new StoreError('plaintext_refused', 'only encrypted files may be written to ' + this.repo);
      try {
        this.gh(
          ['api', 'repos/' + this.repo + '/contents/' + file, '-X', 'PUT', '--input', '-'],
          JSON.stringify({ message: 'Sync', sha: old?.sha, content: data.toString('base64') }),
        );
        return true;
      } catch (e) {
        if (!(e instanceof GhError && [409, 422].includes(e.status)) || attempt >= 3) throw e;
      }
    }
  }
}

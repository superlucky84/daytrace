import { spawnSync } from 'node:child_process';

export type Transport = (args: string[], input?: string) => string;

export class GhError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export const runGh: Transport = (args, input) => {
  const result = spawnSync('gh', args, {
    input,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 150 * 1024 ** 2,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  if (result.status !== 0) {
    const status = Number(/HTTP (\d{3})/.exec(result.stderr ?? '')?.[1] ?? 0);
    throw new GhError(
      status,
      status ? 'HTTP ' + status : (result.error?.message ?? 'gh failed (check login and network)'),
    );
  }
  return result.stdout;
};

interface Content {
  sha: string;
  content?: string;
  encoding?: string;
}
export class Remote {
  repo = '';
  constructor(private gh: Transport = runGh) {}

  connect(expected?: string, create = false) {
    const login = this.gh(['api', 'user', '--jq', '.login']).trim();
    if (!/^[a-zA-Z0-9-]+$/.test(login)) throw new Error('Invalid gh login');
    this.repo = login + '/daytrace-store';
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
      this.gh(['repo', 'create', this.repo, '--private']);
      info = check();
    }
    if (info.private !== true || (info.full_name && info.full_name.toLowerCase() !== this.repo.toLowerCase()))
      throw new Error('Refusing unexpected or non-private repository');
    return { login, repo: this.repo, permissions: info.permissions };
  }

  private get<T>(endpoint: string, optional = false): T | undefined {
    try {
      return JSON.parse(this.gh(['api', 'repos/' + this.repo + '/' + endpoint]));
    } catch (e) {
      if (optional && e instanceof GhError && e.status === 404) return undefined;
      throw e;
    }
  }

  machines(): string[] {
    const items = this.get<{ name: string; type: string }[]>('contents/events', true) ?? [];
    return items.filter((i) => i.type === 'dir' && /^[\w-][\w.-]*$/.test(i.name)).map((i) => i.name);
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
      try {
        this.gh(
          ['api', 'repos/' + this.repo + '/contents/' + file, '-X', 'PUT', '--input', '-'],
          JSON.stringify({ message: 'Sync ' + file, sha: old?.sha, content: data.toString('base64') }),
        );
        return true;
      } catch (e) {
        if (!(e instanceof GhError && [409, 422].includes(e.status)) || attempt >= 3) throw e;
      }
    }
  }
}

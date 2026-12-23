import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readPackageVersion, runCli } from '../src/index.js';
import { guarded } from './support/env.js';

function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  return runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  }).then((code) => ({ code, stdout, stderr }));
}

describe('cli', () => {
  it('prints version and help cleanly in text and --json modes', async () => {
    const version = readPackageVersion();
    const vText = await captureCli(['--version']);
    assert.equal(vText.code, 0);
    assert.equal(vText.stdout.trim(), version);
    assert.equal(vText.stderr, '');

    const vJson = await captureCli(['--version', '--json']);
    assert.equal(vJson.code, 0);
    assert.deepEqual(JSON.parse(vJson.stdout), { name: 'daytrace', version });

    const help = await captureCli(['--help']);
    assert.equal(help.code, 0);
    assert.ok(help.stdout.includes('schedule'));
    assert.ok(help.stdout.includes('recall'));
  });

  it('returns structured errors for unknown commands and invalid arguments', async () => {
    const unknown = await captureCli(['not-a-real-cmd']);
    assert.equal(unknown.code, 1);
    assert.ok(unknown.stderr.includes('unknown command'));

    // M-7: Missing flag value must fail cleanly with JSON error, not consume --json as path
    const missingRoot = await captureCli(['scan', '--root', '--json']);
    assert.equal(missingRoot.code, 1);
    const missingParsed = JSON.parse(missingRoot.stdout) as { ok: boolean; error: string };
    assert.equal(missingParsed.ok, false);
    assert.equal(missingParsed.error, 'invalid_argument');

    // M-7: Nonexistent explicit --root must return invalid_path error
    const badRoot = await captureCli(['scan', '--root', '/definitely-does-not-exist-xyz', '--json']);
    assert.equal(badRoot.code, 1);
    const badParsed = JSON.parse(badRoot.stdout) as { ok: boolean; error: string };
    assert.equal(badParsed.ok, false);
    assert.equal(badParsed.error, 'invalid_path');
  });

  it('executes bin/daytrace.js directly with pure JSON on stdout', () => {
    const binPath = path.resolve(process.cwd(), 'bin/daytrace.js');
    const out = execFileSync(process.execPath, [binPath, '--version', '--json'], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out) as { name: string; version: string };
    assert.equal(parsed.name, 'daytrace');
    assert.equal(parsed.version, readPackageVersion());
  });
});

import fs from 'node:fs';
import os from 'node:os';

it('registers roots, diagnoses access and syncs via a fake gh executable', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh
case "$2" in
  user) echo demo ;;
  repos/demo/daytrace-store) echo '{"private":true,"permissions":{"push":true}}' ;;
  *) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [path.resolve('bin/daytrace.js'), ...args, '--json'], {
        encoding: 'utf8',
        env: guarded({ HOME: dir, DAYTRACE_HOME: dir, PATH: dir + path.delimiter + process.env.PATH }),
      }),
    );
  assert.equal(run('init', '--root', dir, '--profile', 'work').workspaces[0].profile, 'work');
  assert.equal(run('doctor').repo, 'demo/daytrace-store');
  assert.equal(run('sync').writes, 0);
});

it('rejects mistyped options before collecting or configuring anything', async () => {
  for (const argv of [
    ['scan', '--profle', 'work', '--json'],
    ['scan', '--no-agnets', '--json'],
    ['scan', 'stray', '--json'],
    ['scan', '--maintenance', '--json'],
    ['capture', '--maintenence', '--json'],
    ['capture', '--related-roots', '.', '--json'],
    ['init', '--porfile', 'work', '--json'],
    ['bootstrap', '--offlne', '--json'],
    ['doctor', '--verbose', '--json'],
    ['sync', '--force', '--json'],
  ]) {
    const result = await captureCli(argv);
    assert.equal(result.code, 1, argv.join(' '));
    assert.match(JSON.parse(result.stdout).message, /Unknown option|Unexpected argument/);
  }
});

it('fails closed on mistyped maintenance previews', async () => {
  for (const argv of [
    ['gc', '--dryrun'],
    ['--dryrun', 'archive'],
    ['compact', '--dry-run'],
    ['capture', '--scheduled', '--maintenance', '--dry-run'],
  ]) {
    assert.equal((await captureCli(argv)).code, 1);
  }
});

it('guides agents without configuring the store and rejects unknown subcommands', async () => {
  const text = await captureCli(['agents', 'help']);
  assert.equal(text.code, 0);
  for (const name of ['Claude Code', 'Codex', 'Antigravity', ' setup ', 'cloud-init', '--no-agents', 'sync.outbox'])
    assert.ok(text.stdout.includes(name));
  assert.equal((await captureCli(['agents', '--help'])).stdout, text.stdout);
  const json = await captureCli(['agents', 'help', '--json']);
  assert.equal(json.stderr, '');
  const guide = JSON.parse(json.stdout);
  assert.ok(
    guide.steps.every((s: { commands: string[] }) =>
      s.commands.every((cmd) => cmd.startsWith('npx -y @kimjinwoo/daytrace@' + readPackageVersion() + ' ')),
    ),
  );
  assert.equal((await captureCli(['agents', 'install', '--json'])).code, 1);
});

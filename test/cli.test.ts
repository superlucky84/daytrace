import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { readPackageVersion, runCli } from '../src/index.js';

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

  it('returns structured exit codes for planned vs unknown commands', async () => {
    const planned = await captureCli(['recall', '결제', '--json']);
    assert.equal(planned.code, 2);
    const parsed = JSON.parse(planned.stdout) as { ok: boolean; error: string; command: string };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, 'not_implemented');
    assert.equal(parsed.command, 'recall');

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
        env: { ...process.env, DAYTRACE_HOME: dir, PATH: dir + path.delimiter + process.env.PATH },
      }),
    );
  assert.equal(run('init', '--root', dir, '--profile', 'work').workspaces[0].profile, 'work');
  assert.equal(run('doctor').repo, 'demo/daytrace-store');
  assert.equal(run('sync').writes, 0);
});

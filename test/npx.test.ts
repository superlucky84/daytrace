import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { promisify } from 'node:util';
import { guarded } from './support/env.js';

it('bootstraps three version-pinned skills from a clean npx cache without a global CLI', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-npx-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = guarded({
    HOME: home,
    PATH: path.dirname(process.execPath) + path.delimiter + '/usr/bin:/bin',
    npm_config_cache: path.join(home, 'cache'),
    npm_config_audit: 'false',
    npm_config_update_notifier: 'false',
  });
  const packed = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', home], {
      env: { ...env, npm_config_cache: path.join(home, 'pack-cache') },
      encoding: 'utf8',
    }),
  );
  const pkg = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
  assert.equal(pkg.name, '@kimjinwoo/daytrace');
  const { version, integrity, filename } = pkg;
  const data = fs.readFileSync(path.join(home, filename));
  let downloads = 0;
  const server = createServer((req, res) => {
    if (decodeURIComponent(req.url ?? '') === '/@kimjinwoo/daytrace') {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          name: '@kimjinwoo/daytrace',
          'dist-tags': { latest: version },
          versions: {
            [version]: {
              name: '@kimjinwoo/daytrace',
              version,
              bin: { daytrace: 'bin/daytrace.js' },
              dist: { integrity, tarball: registry + filename },
            },
          },
        }),
      );
    } else if (req.url === '/' + filename) {
      downloads++;
      res.end(data);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  t.after(() => server.close());
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const registry = 'http://127.0.0.1:' + addr.port + '/';
  const run = async (...args: string[]) =>
    (
      await promisify(execFile)('npx', ['-y', ...args], {
        cwd: home,
        env: { ...env, npm_config_registry: registry },
        timeout: 30000,
      })
    ).stdout.trim();
  assert.equal(await run('@kimjinwoo/daytrace', '--version'), version);
  assert.ok(downloads > 0);
  assert.match(await run('@kimjinwoo/daytrace', '--help'), /bootstrap/);
  const guide = JSON.parse(await run('@kimjinwoo/daytrace', 'agents', 'help', '--json'));
  assert.equal(guide.command, 'agents help');
  assert.equal(guide.version, version);
  assert.equal(fs.existsSync(path.join(home, '.config/daytrace')), false);
  assert.equal(fs.existsSync(path.join(home, '.local/share/daytrace')), false);
  const result = JSON.parse(
    await run(
      '@kimjinwoo/daytrace',
      'bootstrap',
      '--offline',
      '--store',
      'personal/memory',
      '--store-account',
      'personal',
      '--json',
    ),
  );
  assert.equal(result.installed.length, 3);
  for (const file of result.installed) {
    const body = fs.readFileSync(file, 'utf8');
    assert.ok(
      body.includes('npx -y @kimjinwoo/daytrace@' + version + ' capture --maintenance --json'),
    );
  }
  assert.ok(JSON.parse(await run('@kimjinwoo/daytrace@' + version, 'recent', '--fast', '--json')).ok);
});

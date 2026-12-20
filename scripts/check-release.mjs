import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
assert.equal(pkg.name, '@kimjinwoo/daytrace');
assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'Expected a stable release version');
assert.equal(process.env.GITHUB_REF, 'refs/tags/v' + pkg.version, 'Tag must match package.json');

// Phase 0 Spike 4: gh api single-file read/write, workstreams.json SHA optimistic lock (409 retry),
// and 403/404 Outbox graceful hold (no bypass).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';

// Part 1: Live read-only gh api verification (never writes to GitHub!)
const login = execFileSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8' }).trim();
const readmeMeta = JSON.parse(
  execFileSync('gh', ['api', 'repos/superlucky84/daytrace/contents/README.md', '--jq', '{name, sha, size, encoding}'], { encoding: 'utf8' }),
);
assert.ok(login.length > 0, 'gh api user returned empty login');
assert.equal(readmeMeta.name, 'README.md');
assert.ok(readmeMeta.sha.length === 40, 'Expected 40-char Git blob SHA');

// Part 2: Local mock GitHub Contents API verifying SHA optimistic lock 409 retry + 403 Outbox hold
const files = new Map();
function blobSha(buf) {
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function putFileRaw(filePath, contentStr) {
  const buf = Buffer.from(contentStr, 'utf8');
  const sha = blobSha(buf);
  files.set(filePath, { content: buf.toString('base64'), sha });
  return sha;
}

putFileRaw('workstreams.json', JSON.stringify({ workstreams: [{ id: 'ws-1', updatedAt: 100 }] }));

let forceForbidden = false;
const server = http.createServer((req, res) => {
  if (forceForbidden) {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Resource not accessible by integration' }));
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  const filePath = decodeURIComponent(url.pathname.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, ''));

  if (req.method === 'GET') {
    const entry = files.get(filePath);
    if (!entry) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Not Found' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ path: filePath, sha: entry.sha, content: entry.content, encoding: 'base64' }));
    return;
  }

  if (req.method === 'PUT') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body);
      const current = files.get(filePath);
      if (current && payload.sha !== current.sha) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: `${filePath} does not match ${current.sha}` }));
        return;
      }
      const raw = Buffer.from(payload.content, 'base64').toString('utf8');
      const newSha = putFileRaw(filePath, raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: { path: filePath, sha: newSha } }));
    });
    return;
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}/repos/${login}/daytrace-store/contents`;

async function getJsonFile(filePath) {
  const r = await fetch(`${baseUrl}/${filePath}`);
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  const data = await r.json();
  return { sha: data.sha, value: JSON.parse(Buffer.from(data.content, 'base64').toString('utf8')) };
}

async function putJsonFile(filePath, value, sha) {
  const r = await fetch(`${baseUrl}/${filePath}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      message: `sync: update ${filePath}`,
      content: Buffer.from(JSON.stringify(value), 'utf8').toString('base64'),
      sha,
    }),
  });
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

// Idempotent merge by workstream id keeping latest updatedAt
function mergeWorkstreams(remote, localDelta) {
  const map = new Map(remote.workstreams.map((w) => [w.id, w]));
  for (const w of localDelta) {
    const prev = map.get(w.id);
    if (!prev || w.updatedAt >= prev.updatedAt) map.set(w.id, w);
  }
  return { workstreams: [...map.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

// Simulate concurrent update: Machine A reads SHA1, Machine B writes SHA2 first -> Machine A hits 409 -> retries cleanly
const snapA = await getJsonFile('workstreams.json');
const snapB = await getJsonFile('workstreams.json');
await putJsonFile('workstreams.json', mergeWorkstreams(snapB.value, [{ id: 'ws-from-B', updatedAt: 200 }]), snapB.sha);

let retries = 0;
async function pushWithOptimisticRetry(initialSnap, delta, maxRetries = 3) {
  let current = initialSnap;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const merged = mergeWorkstreams(current.value, delta);
    try {
      return await putJsonFile('workstreams.json', merged, current.sha);
    } catch (err) {
      if (err.status === 409 && attempt < maxRetries) {
        retries++;
        current = await getJsonFile('workstreams.json');
        continue;
      }
      throw err;
    }
  }
}

await pushWithOptimisticRetry(snapA, [{ id: 'ws-from-A', updatedAt: 250 }]);
const finalCatalog = await getJsonFile('workstreams.json');
assert.equal(retries, 1, 'Expected exactly 1 optimistic-lock 409 retry');
assert.deepEqual(finalCatalog.value.workstreams.map((w) => w.id), ['ws-1', 'ws-from-A', 'ws-from-B']);

// Simulate 403 sandbox block -> graceful Outbox hold without bypass
const outbox = [];
forceForbidden = true;
let warningIssued = null;
try {
  await getJsonFile('workstreams.json');
} catch (err) {
  if (err.status === 403 || err.status === 404) {
    warningIssued = `[daytrace] Access blocked (HTTP ${err.status}) for ${login}/daytrace-store — holding event in local outbox.`;
    outbox.push({ id: 'ws-cloud-pending', updatedAt: 300 });
  }
}
assert.ok(warningIssued && outbox.length === 1);

// Restore access -> flush outbox idempotently
forceForbidden = false;
const latest = await getJsonFile('workstreams.json');
await pushWithOptimisticRetry(latest, outbox);
outbox.length = 0;
const afterFlush = await getJsonFile('workstreams.json');
assert.deepEqual(afterFlush.value.workstreams.map((w) => w.id), ['ws-1', 'ws-cloud-pending', 'ws-from-A', 'ws-from-B']);

server.close();

console.log(JSON.stringify({
  spike: '04-gh-api-optimistic-lock',
  liveGhLogin: login,
  liveReadmeSha: readmeMeta.sha,
  conflict409Retries: retries,
  outboxWarning: warningIssued,
  finalWorkstreamIds: afterFlush.value.workstreams.map((w) => w.id),
  status: 'PASS',
}, null, 2));

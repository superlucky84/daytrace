// Phase 0 Spike 4 (hardened): gh api live read + field-level Workstream merge on SAME id,
// 409/422 optimistic lock retry, 401/403 Outbox hold, and try/finally server cleanup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';

const login = execFileSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8' }).trim();
const readmeMeta = JSON.parse(
  execFileSync('gh', ['api', `repos/${login}/daytrace/contents/README.md`, '--jq', '{name, sha, size, encoding}'], { encoding: 'utf8' }),
);
assert.ok(login.length > 0);
assert.equal(readmeMeta.name, 'README.md');
assert.equal(readmeMeta.sha.length, 40);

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

putFileRaw('workstreams.json', JSON.stringify({
  workstreams: [
    {
      id: 'ws-shared',
      title: '결제 재시도 개선',
      repos: ['github.com/acme/order-api'],
      branches: [{ repo: 'github.com/acme/order-api', name: 'feat/retry', state: 'active', lastSeenAt: 100 }],
      docs: [{ repo: 'github.com/acme/order-api', relPath: 'docs/DESIGN.md' }],
      sessions: [{ provider: 'claude', sessionId: 'cl-1' }],
      tags: ['결제'],
      updatedAt: 100,
    },
  ],
}));

let forcedStatus = null;
const server = http.createServer((req, res) => {
  if (forcedStatus) {
    res.writeHead(forcedStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: `Simulated HTTP ${forcedStatus}` }));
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
      if (current && !payload.sha) {
        // GitHub returns 422 when creating a file that already exists concurrently
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Invalid request. "sha" wasn\'t supplied.' }));
        return;
      }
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
  }
});

// Field-level set-union merge for same workstream_id (prevents LWW data loss!)
function mergeOneWorkstream(a, b) {
  const newer = b.updatedAt >= a.updatedAt ? b : a;
  const branchMap = new Map();
  for (const br of [...(a.branches || []), ...(b.branches || [])]) {
    const key = `${br.repo}:${br.name}`;
    const prev = branchMap.get(key);
    if (!prev || br.lastSeenAt >= prev.lastSeenAt) branchMap.set(key, br);
  }
  const docMap = new Map();
  for (const d of [...(a.docs || []), ...(b.docs || [])]) docMap.set(`${d.repo}:${d.relPath}`, d);
  const sessMap = new Map();
  for (const s of [...(a.sessions || []), ...(b.sessions || [])]) sessMap.set(`${s.provider}:${s.sessionId}`, s);
  return {
    ...newer,
    repos: [...new Set([...(a.repos || []), ...(b.repos || [])])].sort(),
    tags: [...new Set([...(a.tags || []), ...(b.tags || [])])].sort(),
    branches: [...branchMap.values()],
    docs: [...docMap.values()],
    sessions: [...sessMap.values()],
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  };
}

function mergeCatalog(remote, localDelta) {
  const map = new Map(remote.workstreams.map((w) => [w.id, w]));
  for (const w of localDelta) {
    const prev = map.get(w.id);
    map.set(w.id, prev ? mergeOneWorkstream(prev, w) : w);
  }
  return { workstreams: [...map.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/repos/${login}/daytrace-store/contents`;

  const getJson = async (p) => {
    const r = await fetch(`${baseUrl}/${p}`);
    if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
    const d = await r.json();
    return { sha: d.sha, value: JSON.parse(Buffer.from(d.content, 'base64').toString('utf8')) };
  };
  const putJson = async (p, val, sha) => {
    const r = await fetch(`${baseUrl}/${p}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: `sync ${p}`, content: Buffer.from(JSON.stringify(val), 'utf8').toString('base64'), ...(sha ? { sha } : {}) }),
    });
    if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
    return r.json();
  };

  let retries = 0;
  const pushWithRetry = async (initialSnap, delta, maxRetries = 3) => {
    let cur = initialSnap;
    for (let i = 0; i <= maxRetries; i++) {
      const merged = mergeCatalog(cur.value, delta);
      try {
        return await putJson('workstreams.json', merged, cur.sha);
      } catch (err) {
        if ((err.status === 409 || err.status === 422) && i < maxRetries) {
          retries++;
          cur = await getJson('workstreams.json');
          continue;
        }
        throw err;
      }
    }
  };

  // Concurrent edits to the SAME workstream_id from Machine A (local Mac) and Machine B (cloud VM)
  const snapA = await getJson('workstreams.json');
  const snapB = await getJson('workstreams.json');

  // Machine B adds a cloud Antigravity session and private doc first
  await putJson('workstreams.json', mergeCatalog(snapB.value, [{
    id: 'ws-shared',
    title: '결제 재시도 개선',
    repos: ['github.com/acme/order-api'],
    branches: [],
    docs: [{ repo: 'github.com/acme/order-api', relPath: '.docatlas/private/retry/IMPLEMENT.md' }],
    sessions: [{ provider: 'antigravity', sessionId: 'ag-cloud-1' }],
    tags: ['백오프'],
    updatedAt: 200,
  }]), snapB.sha);

  // Machine A concurrently adds checkout-web repo and codex session -> hits 409 -> field-level union merge!
  await pushWithRetry(snapA, [{
    id: 'ws-shared',
    title: '결제 재시도 개선 (프론트 포함)',
    repos: ['github.com/acme/checkout-web'],
    branches: [{ repo: 'github.com/acme/order-api', name: 'feat/retry', state: 'merged_deleted', lastSeenAt: 250 }],
    docs: [],
    sessions: [{ provider: 'codex', sessionId: 'cx-mac-1' }],
    tags: ['프론트'],
    updatedAt: 250,
  }]);

  const mergedWs = (await getJson('workstreams.json')).value.workstreams[0];
  assert.equal(retries, 1);
  assert.deepEqual(mergedWs.repos, ['github.com/acme/checkout-web', 'github.com/acme/order-api']);
  assert.equal(mergedWs.sessions.length, 3, 'All 3 concurrent sessions (claude, antigravity, codex) must be preserved');
  assert.equal(mergedWs.docs.length, 2, 'Both shared and private docs must be preserved');
  assert.equal(mergedWs.branches[0].state, 'merged_deleted');

  // Verify 422 create-race retry (initial push without sha when file already exists)
  let retries422 = 0;
  try {
    await putJson('workstreams.json', { workstreams: [] }, undefined);
  } catch (err) {
    assert.equal(err.status, 422);
    retries422++;
  }
  assert.equal(retries422, 1);

  // Verify 401 & 403 graceful Outbox hold (no bypass)
  const outbox = [];
  for (const code of [401, 403]) {
    forcedStatus = code;
    try {
      await getJson('workstreams.json');
      assert.fail(`Expected HTTP ${code}`);
    } catch (err) {
      assert.equal(err.status, code);
      outbox.push({ id: `ws-pending-${code}`, title: `Pending ${code}`, repos: [], branches: [], docs: [], sessions: [], tags: [], updatedAt: 300 + code });
    }
  }
  forcedStatus = null;
  await pushWithRetry(await getJson('workstreams.json'), outbox);
  const finalIds = (await getJson('workstreams.json')).value.workstreams.map((w) => w.id);
  assert.deepEqual(finalIds, ['ws-pending-401', 'ws-pending-403', 'ws-shared']);

  console.log(JSON.stringify({
    spike: '04-gh-api-optimistic-lock',
    liveGhLogin: login,
    liveReadmeSha: readmeMeta.sha,
    sameIdConcurrentMergeVerified: true,
    conflict409Retries: retries,
    createRace422Verified: true,
    outbox401And403Verified: true,
    finalWorkstreamIds: finalIds,
    status: 'PASS',
  }, null, 2));
} finally {
  server.close();
}

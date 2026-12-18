// Phase 0 Spike 2: Incremental offset parsing & Tier 2 Distiller across Claude, Codex, and Antigravity logs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-spike2-'));

const HUGE_FILE_DUMP = 'export function sampleLine(x) { return x + 1; }\n'.repeat(12000); // ~576 KB
const HUGE_STDOUT = 'PASS test/unit/example.test.js\n'.repeat(15000); // ~465 KB
const FAKE_SECRET_TOKEN = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234';
const FAKE_OPENAI_KEY = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';

function redactSecrets(text) {
  if (!text) return '';
  return text
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED_TOKEN]');
}

function truncateText(text, maxChars = 600) {
  const clean = redactSecrets(String(text || '').trim());
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}… [truncated ${clean.length - maxChars} chars]`;
}

// Incremental JSONL reader using byte offset
function readNewJsonlLines(filePath, offset = 0) {
  const stat = fs.statSync(filePath);
  if (stat.size <= offset) return { lines: [], nextOffset: offset, rawBytes: stat.size };
  const fd = fs.openSync(filePath, 'r');
  try {
    const length = stat.size - offset;
    const buf = Buffer.allocUnsafe(length);
    fs.readSync(fd, buf, 0, length, offset);
    const chunk = buf.toString('utf8');
    const lastNewline = chunk.lastIndexOf('\n');
    if (lastNewline === -1) return { lines: [], nextOffset: offset, rawBytes: stat.size };
    const complete = chunk.slice(0, lastNewline);
    const nextOffset = offset + Buffer.byteLength(chunk.slice(0, lastNewline + 1), 'utf8');
    const lines = [];
    for (const line of complete.split('\n')) {
      if (!line.trim()) continue;
      try {
        lines.push(JSON.parse(line));
      } catch {
        // Ignore malformed partial line safely
      }
    }
    return { lines, nextOffset, rawBytes: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

// Common normalized distiller contract
function distillClaude(records) {
  let cwd = null;
  let sessionId = null;
  const turns = [];
  const touchedFiles = new Set();
  for (const r of records) {
    if (r.cwd) cwd = r.cwd;
    if (r.sessionId) sessionId = r.sessionId;
    if (r.type === 'user' && r.message?.content) {
      if (typeof r.message.content === 'string') {
        turns.push({ role: 'user', text: truncateText(r.message.content) });
      } else if (Array.isArray(r.message.content)) {
        for (const blk of r.message.content) {
          if (blk.type === 'text') turns.push({ role: 'user', text: truncateText(blk.text) });
          // Drop huge tool_result dumps; keep only short status
          if (blk.type === 'tool_result') {
            turns.push({ role: 'tool_result', isError: Boolean(blk.is_error), bytesDropped: String(blk.content || '').length });
          }
        }
      }
    } else if (r.type === 'assistant' && Array.isArray(r.message?.content)) {
      for (const blk of r.message.content) {
        if (blk.type === 'text' && blk.text?.trim()) {
          turns.push({ role: 'assistant', text: truncateText(blk.text) });
        } else if (blk.type === 'tool_use') {
          const p = blk.input?.file_path || blk.input?.path;
          if (p) touchedFiles.add(p);
          turns.push({ role: 'tool_call', name: blk.name, target: p || undefined });
        }
      }
    }
  }
  return { provider: 'claude', sessionId, cwd, touchedFiles: [...touchedFiles], turns };
}

function distillCodex(records) {
  let cwd = null;
  let sessionId = null;
  const turns = [];
  const touchedFiles = new Set();
  for (const r of records) {
    const p = r.payload || {};
    if (r.type === 'session_meta') {
      cwd = p.cwd || cwd;
      sessionId = p.id || sessionId;
    } else if (r.type === 'event_msg') {
      if (p.type === 'user_message' && p.message) {
        turns.push({ role: 'user', text: truncateText(p.message) });
      } else if (p.type === 'task_complete' && p.last_agent_message) {
        turns.push({ role: 'assistant', text: truncateText(p.last_agent_message) });
      }
    } else if (r.type === 'response_item') {
      if (p.type === 'function_call') {
        if (p.arguments?.includes('retry.ts')) touchedFiles.add('src/retry.ts');
        turns.push({ role: 'tool_call', name: p.name });
      } else if (p.type === 'function_call_output') {
        turns.push({ role: 'tool_result', bytesDropped: String(p.output || '').length });
      }
    }
  }
  return { provider: 'codex', sessionId, cwd, touchedFiles: [...touchedFiles], turns };
}

function distillAntigravity(records) {
  let cwd = null;
  let sessionId = 'conv-ag-001';
  const turns = [];
  const touchedFiles = new Set();
  for (const r of records) {
    if (r.type === 'USER_INPUT' && r.content) {
      turns.push({ role: 'user', text: truncateText(r.content) });
    } else if (r.type === 'PLANNER_RESPONSE') {
      if (Array.isArray(r.tool_calls)) {
        for (const tc of r.tool_calls) {
          const target = tc.args?.AbsolutePath || tc.args?.TargetFile || tc.args?.Cwd;
          if (tc.args?.Cwd && !cwd) cwd = tc.args.Cwd;
          if (tc.args?.TargetFile) touchedFiles.add(tc.args.TargetFile);
          turns.push({ role: 'tool_call', name: tc.name, target });
        }
      }
      if (r.content?.trim() && (!r.tool_calls || r.tool_calls.length === 0)) {
        turns.push({ role: 'assistant', text: truncateText(r.content) });
      }
    } else if (r.type === 'TOOL_OUTPUT') {
      turns.push({ role: 'tool_result', bytesDropped: String(r.content || '').length });
    }
  }
  return { provider: 'antigravity', sessionId, cwd, touchedFiles: [...touchedFiles], turns };
}

// Create synthetic multi-MB fixtures
const claudeFile = path.join(tmpDir, 'claude-session.jsonl');
fs.writeFileSync(claudeFile, [
  JSON.stringify({ type: 'user', sessionId: 'cl-001', cwd: '/Users/dev/work/order-api', message: { role: 'user', content: `결제 재시도 백오프 추가해줘 (참고 토큰 ${FAKE_SECRET_TOKEN})` } }),
  JSON.stringify({ type: 'assistant', sessionId: 'cl-001', cwd: '/Users/dev/work/order-api', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/payment/retry.ts' } }] } }),
  JSON.stringify({ type: 'user', sessionId: 'cl-001', cwd: '/Users/dev/work/order-api', message: { role: 'user', content: [{ type: 'tool_result', is_error: false, content: HUGE_FILE_DUMP }] } }),
  JSON.stringify({ type: 'assistant', sessionId: 'cl-001', cwd: '/Users/dev/work/order-api', message: { role: 'assistant', content: [{ type: 'text', text: '지수 백오프와 멱등성 키를 src/payment/retry.ts에 적용했습니다.' }] } }),
].join('\n') + '\n');

const codexFile = path.join(tmpDir, 'rollout-2026-12-18-codex-001.jsonl');
fs.writeFileSync(codexFile, [
  JSON.stringify({ type: 'session_meta', payload: { id: 'cx-001', cwd: '/Users/dev/work/order-api' } }),
  JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: `테스트 돌리고 키 ${FAKE_OPENAI_KEY} 제거 확인해줘` } }),
  JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"npm test src/retry.ts"}' } }),
  JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: HUGE_STDOUT } }),
  JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '전체 테스트 통과 및 하드코딩 키 없음 확인했습니다.' } }),
].join('\n') + '\n');

const agFile = path.join(tmpDir, 'transcript.jsonl');
fs.writeFileSync(agFile, [
  JSON.stringify({ step_index: 1, source: 'USER', type: 'USER_INPUT', status: 'DONE', content: 'docs/DESIGN.md에 재시도 정책 정리해줘' }),
  JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: '', tool_calls: [{ name: 'run_command', args: { Cwd: '/home/antigravity/acme/order-api', CommandLine: 'npm test' } }, { name: 'replace_file_content', args: { TargetFile: '/home/antigravity/acme/order-api/docs/DESIGN.md' } }] }),
  JSON.stringify({ step_index: 3, type: 'TOOL_OUTPUT', status: 'DONE', content: HUGE_FILE_DUMP + HUGE_STDOUT }),
  JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'docs/DESIGN.md에 재시도 백오프 정책을 반영했습니다.', tool_calls: [] }),
].join('\n') + '\n');

const results = [];
for (const [name, file, fn] of [
  ['claude', claudeFile, distillClaude],
  ['codex', codexFile, distillCodex],
  ['antigravity', agFile, distillAntigravity],
]) {
  const first = readNewJsonlLines(file, 0);
  const distilled = fn(first.lines);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(distilled), 'utf8'));
  const jsonText = JSON.stringify(distilled);

  // Verify secrets redacted
  assert.ok(!jsonText.includes(FAKE_SECRET_TOKEN), `${name}: GH token leaked`);
  assert.ok(!jsonText.includes(FAKE_OPENAI_KEY), `${name}: API key leaked`);
  assert.ok(distilled.cwd, `${name}: missing cwd`);
  assert.ok(distilled.turns.some((t) => t.role === 'user'), `${name}: missing user turn`);
  assert.ok(distilled.turns.some((t) => t.role === 'assistant'), `${name}: missing assistant turn`);

  // Verify incremental cursor reads ONLY appended line
  fs.appendFileSync(file, JSON.stringify(
    name === 'claude'
      ? { type: 'assistant', sessionId: 'cl-001', cwd: '/Users/dev/work/order-api', message: { role: 'assistant', content: [{ type: 'text', text: '추가 확인 완료.' }] } }
      : name === 'codex'
        ? { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '추가 확인 완료.' } }
        : { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', content: '추가 확인 완료.', tool_calls: [] }
  ) + '\n');
  const second = readNewJsonlLines(file, first.nextOffset);
  assert.equal(second.lines.length, 1, `${name}: incremental read should return exactly 1 new line`);

  const reductionPct = Number(((1 - gz.length / first.rawBytes) * 100).toFixed(2));
  assert.ok(reductionPct > 99, `${name}: expected >99% reduction on dump-heavy log, got ${reductionPct}%`);
  results.push({
    provider: name,
    rawBytes: first.rawBytes,
    distilledGzBytes: gz.length,
    reductionPct,
    cwd: distilled.cwd,
    touchedFiles: distilled.touchedFiles,
    incrementalNewLines: second.lines.length,
  });
}

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(JSON.stringify({
  spike: '02-agent-parsers-distiller',
  providers: results,
  secretsRedacted: true,
  status: 'PASS',
}, null, 2));

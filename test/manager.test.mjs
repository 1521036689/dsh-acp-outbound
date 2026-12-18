import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AcpOutboundManager } from '../src/manager.js';
import { createTestEnv, delay, waitFor } from './helpers.mjs';

test('acp_run performs a fresh turn, returns only final text, and closes its child', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const { manager } = env;
  const result = await manager.run({ prompt: 'hello world' });
  assert.equal(result.ok, true);
  assert.equal(result.agent, 'mock');
  assert.equal(result.fresh, true);
  assert.equal(result.reused, false);
  assert.equal(result.resumed, false);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.text, `echo(${result.sessionId}): hello world`);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.permissions, { allowed: 0, denied: 0 });
  assert.equal(result.text.includes('THOUGHT_MUST_NOT_LEAK'), false);
  assert.equal(result.text.includes('TOOL_CARD_MUST_NOT_LEAK'), false);
  assert.equal(manager.live.size, 0);
  const list = await manager.sessions({ action: 'list' });
  assert.deepEqual(list.sessions, []);
  assert.equal(existsSync(path.join(env.dir, 'sessions.json')), false);
});

test('acp_chat reuses warm child, reaps on close, cold-resumes via session/load, and persists mapping', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const first = await env.manager.chat({ name: 'alpha', prompt: 'one' });
  assert.equal(first.ok, true);
  assert.equal(first.name, 'alpha');
  assert.equal(first.fresh, true);
  assert.equal(first.reused, false);
  assert.equal(first.resumed, false);
  const originalId = first.sessionId;
  assert.match(originalId, /^sess-\d+-1$/);
  assert.equal(env.manager.live.size, 1);
  const state = JSON.parse(readFileSync(path.join(env.dir, 'sessions.json'), 'utf8'));
  assert.equal(state.sessions[`mock/alpha`].sessionId, originalId);

  const warm = await env.manager.chat({ name: 'alpha', prompt: 'two' });
  assert.equal(warm.ok, true);
  assert.equal(warm.reused, true);
  assert.equal(warm.fresh, false);
  assert.equal(warm.resumed, false);
  assert.equal(warm.sessionId, originalId);
  assert.equal(warm.text, `echo(${originalId}): two`);

  const listed = await env.manager.sessions({ action: 'list' });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].live, true);
  assert.equal(listed.liveCount, 1);

  const closed = await env.manager.sessions({ action: 'close', name: 'alpha' });
  assert.equal(closed.ok, true);
  assert.equal(closed.closed, true);
  assert.equal(env.manager.live.size, 0);
  const afterClose = await env.manager.sessions({ action: 'list' });
  assert.equal(afterClose.sessions.length, 1);
  assert.equal(afterClose.sessions[0].live, false);
  assert.equal(afterClose.sessions[0].sessionId, originalId);

  const cold = await env.manager.chat({ name: 'alpha', prompt: 'three' });
  assert.equal(cold.ok, true);
  assert.equal(cold.reused, false);
  assert.equal(cold.fresh, false);
  assert.equal(cold.resumed, true);
  assert.equal(cold.sessionId, originalId);
  assert.equal(cold.text, `echo(${originalId},loaded): three`);

  await env.manager.dispose();
  assert.equal(env.manager.live.size, 0);
  const secondManager = new AcpOutboundManager(env.rawConfig);
  try {
    const persisted = await secondManager.chat({ name: 'alpha', prompt: 'four' });
    assert.equal(persisted.ok, true);
    assert.equal(persisted.resumed, true);
    assert.equal(persisted.fresh, false);
    assert.equal(persisted.sessionId, originalId);
    assert.equal(persisted.text, `echo(${originalId},loaded): four`);
    assert.equal(secondManager.live.size, 1);
  } finally {
    await secondManager.dispose();
  }
});

test('acp_chat falls back to a fresh session when session/load is rejected', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const first = await env.manager.chat({ name: 'beta', prompt: 'first' });
  assert.equal(first.ok, true);
  const originalId = first.sessionId;
  await env.manager.sessions({ action: 'close', name: 'beta' });

  const raw = {
    ...env.rawConfig,
    agents: {
      mock: { ...env.rawConfig.agents.mock, env: { MOCK_ACP_REJECT_LOAD: '1' } },
    },
  };
  const rejecting = new AcpOutboundManager(raw);
  try {
    const second = await rejecting.chat({ name: 'beta', prompt: 'again' });
    assert.equal(second.ok, true);
    assert.equal(second.resumed, false);
    assert.equal(second.fresh, true);
    assert.notEqual(second.sessionId, originalId);
    assert.equal(second.text, `echo(${second.sessionId}): again`);
    const listed = await rejecting.sessions({ action: 'list' });
    assert.equal(listed.sessions[0].sessionId, second.sessionId);
  } finally {
    await rejecting.dispose();
  }
});

test('permission requests default to deny and are allowed only when configured', async t => {
  const deniedEnv = createTestEnv();
  t.after(() => deniedEnv.cleanup());
  const denied = await deniedEnv.manager.run({ prompt: 'PERMISSION:edit' });
  assert.equal(denied.ok, true);
  assert.equal(denied.text, 'permission:cancelled');
  assert.deepEqual(denied.permissions, { allowed: 0, denied: 1 });

  const allowedEnv = createTestEnv({ agent: { permission: 'allow' } });
  t.after(() => allowedEnv.cleanup());
  const allowed = await allowedEnv.manager.run({ prompt: 'PERMISSION:edit' });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.text, 'permission:selected:allow-once');
  assert.deepEqual(allowed.permissions, { allowed: 1, denied: 0 });
});

test('output cap truncates assistant text by UTF-8 bytes without replacement characters', async t => {
  const env = createTestEnv({ config: { maxOutputBytes: 100 } });
  t.after(() => env.cleanup());
  const result = await env.manager.run({ prompt: 'LARGE:2000' });
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.text, 'utf8') <= 100);
  assert.equal(result.text.length, 33); // 33 × U+6C49 = 99 bytes; the next character would exceed 100.
  assert.equal(result.text.includes('\uFFFD'), false);
  assert.equal(result.text, '汉'.repeat(33));
});

test('prompt timeout escalates to kill when the child ignores session/cancel', async t => {
  const env = createTestEnv({
    agent: { timeoutMs: 150, env: { MOCK_ACP_IGNORE_CANCEL: '1' } },
    config: { cancelGraceMs: 80, killGraceMs: 200, eofGraceMs: 100 },
  });
  t.after(() => env.cleanup());
  const started = Date.now();
  const result = await env.manager.run({ prompt: 'HANG' });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'acp_timeout');
  assert.match(result.error.message, /exceeded 150 ms/);
  assert.ok(elapsed < 3000, `timeout path took ${elapsed} ms`);
  assert.equal(env.manager.live.size, 0);
  const status = await env.manager.sessions({ action: 'status' });
  assert.equal(status.liveCount, 0);
});

test('exec.signal abort rejects with AbortError and removes the live child', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const controller = new AbortController();
  const promise = env.manager.run({ prompt: 'HANG' }, { signal: controller.signal });
  assert.equal(await waitFor(() => env.manager.live.size === 1), true);
  controller.abort();
  await assert.rejects(promise, error => error.name === 'AbortError');
  assert.equal(env.manager.live.size, 0);
});

test('maxConcurrent rejects new work while the only slot is busy', async t => {
  const env = createTestEnv({ config: { maxConcurrent: 1 } });
  t.after(() => env.cleanup());
  const { manager } = env;
  const slow = manager.chat({ name: 'slow', prompt: 'SLOW:350:tail' });
  assert.equal(await waitFor(() => manager.live.get('mock/slow')?.busy === true), true);

  const rejectedRun = await manager.run({ prompt: 'second' });
  assert.equal(rejectedRun.ok, false);
  assert.equal(rejectedRun.error.code, 'acp_busy');
  const rejectedChat = await manager.chat({ name: 'slow', prompt: 'other' });
  assert.equal(rejectedChat.ok, false);
  assert.equal(rejectedChat.error.code, 'acp_busy');
  const rejectedDelete = await manager.sessions({ action: 'delete', name: 'slow' });
  assert.equal(rejectedDelete.ok, false);
  assert.equal(rejectedDelete.error.code, 'acp_busy');
  assert.equal(manager.live.size, 1);

  const finished = await slow;
  assert.equal(finished.ok, true);
  assert.equal(finished.text, 'tail');
  assert.equal(manager.live.size, 1);
  const listed = await manager.sessions({ action: 'list' });
  assert.equal(listed.sessions[0].live, true);
});

test('idle live child is evicted to make room while its saved mapping survives', async t => {
  const env = createTestEnv({ config: { maxConcurrent: 1, idleMs: 60_000 } });
  t.after(() => env.cleanup());
  const { manager } = env;
  const a = await manager.chat({ name: 'a', prompt: 'hello a' });
  assert.equal(a.ok, true);
  assert.equal(manager.live.size, 1);
  const b = await manager.chat({ name: 'b', prompt: 'hello b' });
  assert.equal(b.ok, true);
  assert.equal(manager.live.size, 1);
  assert.equal(manager.live.has('mock/a'), false);
  assert.equal(manager.live.has('mock/b'), true);
  const listed = await manager.sessions({ action: 'list' });
  assert.equal(listed.sessions.length, 2);
  assert.equal(listed.sessions.find(item => item.name === 'a').live, false);
  assert.equal(listed.sessions.find(item => item.name === 'b').live, true);
});

test('idle reaping closes children, keeps saved mapping, and next call resumes remotely', async t => {
  const env = createTestEnv({ config: { idleMs: 80 } });
  t.after(() => env.cleanup());
  const { manager } = env;
  const first = await manager.chat({ name: 'idle', prompt: 'warm' });
  assert.equal(first.ok, true);
  assert.equal(manager.live.size, 1);
  assert.equal(await waitFor(() => manager.live.size === 0, { timeout: 3000 }), true);
  const listed = await manager.sessions({ action: 'list' });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].live, false);
  assert.equal(listed.sessions[0].sessionId, first.sessionId);

  const resumed = await manager.chat({ name: 'idle', prompt: 'again' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.reused, false);
  assert.equal(resumed.sessionId, first.sessionId);
  assert.match(resumed.text, /loaded/);
});

test('maxSessions prunes least-recently-used mappings and closes their idle children', async t => {
  const env = createTestEnv({ config: { maxSessions: 2, maxConcurrent: 3, idleMs: 0 } });
  t.after(() => env.cleanup());
  const { manager } = env;
  await manager.chat({ name: 'a', prompt: 'one' });
  await delay(12);
  await manager.chat({ name: 'b', prompt: 'two' });
  await delay(12);
  const c = await manager.chat({ name: 'c', prompt: 'three' });
  assert.equal(c.ok, true);
  const listed = await manager.sessions({ action: 'list' });
  assert.deepEqual(listed.sessions.map(item => item.name).sort(), ['b', 'c']);
  assert.equal(listed.liveCount, 2);
  const state = JSON.parse(readFileSync(path.join(env.dir, 'sessions.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.sessions).sort(), ['mock/b', 'mock/c']);
});

test('process exit and malformed stdout become compact errors and clean live state', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const { manager } = env;
  const exited = await manager.run({ prompt: 'EXIT' });
  assert.equal(exited.ok, false);
  assert.equal(exited.error.code, 'acp_transport');
  assert.match(exited.error.message, /exit code 3/);
  assert.equal(manager.live.size, 0);

  const malformed = await manager.run({ prompt: 'BADJSON' });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error.code, 'acp_protocol_error');
  assert.match(malformed.error.message, /non-JSON frame/);
  assert.equal(manager.live.size, 0);
});

test('argument validation, session deletion and status stay structured', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const { manager } = env;
  const invalid = await manager.run({ prompt: '   ' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'acp_invalid_args');
  const unknown = await manager.run({ prompt: 'hi', agent: 'nope' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'acp_unknown_agent');
  const badName = await manager.chat({ name: 'bad name!', prompt: 'hi' });
  assert.equal(badName.ok, false);
  assert.equal(badName.error.code, 'acp_invalid_args');
  const tooBig = await manager.run({ prompt: 'x'.repeat(5000) });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.error.code, 'acp_invalid_args');

  const created = await manager.chat({ name: 'temp', prompt: 'keep me' });
  assert.equal(created.ok, true);
  const conflict = await manager.chat({ name: 'temp', prompt: 'change dir', cwd: 'another/dir' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'acp_session_conflict');
  const reset = await manager.chat({ name: 'temp', prompt: 'fresh start', reset: true });
  assert.equal(reset.ok, true);
  assert.equal(reset.fresh, true);
  assert.equal(reset.reused, false);
  assert.notEqual(reset.sessionId, created.sessionId);

  const status = await manager.sessions({ action: 'status' });
  assert.equal(status.ok, true);
  assert.equal(status.agents.length, 1);
  assert.equal(status.agents[0].permission, 'deny');
  assert.equal(status.limits.maxConcurrent, 2);
  assert.equal(status.liveCount, 1);

  const deleted = await manager.sessions({ action: 'delete', name: 'temp' });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deleted, true);
  assert.equal(manager.live.size, 0);
  const list = await manager.sessions({ action: 'list' });
  assert.deepEqual(list.sessions, []);
  const deletedAgain = await manager.sessions({ action: 'delete', name: 'temp' });
  assert.equal(deletedAgain.deleted, false);
});

test('empty agent configuration reports acp_not_configured instead of throwing', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(path.join(tmpdir(), 'acp-outbound-empty-'));
  const manager = new AcpOutboundManager({ stateDir: dir, agents: {} });
  try {
    const result = await manager.run({ prompt: 'hello' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'acp_not_configured');
    const status = await manager.sessions({ action: 'status' });
    assert.equal(status.ok, true);
    assert.deepEqual(status.agents, []);
    assert.equal(status.defaultAgent, null);
  } finally {
    await manager.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing call timeout is rejected before any child process starts', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const result = await env.manager.run({ prompt: 'hello', timeout_s: Number.NaN });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'acp_invalid_args');
  assert.equal(env.manager.live.size, 0);
});

test('activity digest reports tool/thought/command counts without leaking their text', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const result = await env.manager.run({ prompt: 'ACTIVITY' });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'activity done');
  assert.equal(result.text.includes('THOUGHT_MUST_NOT_LEAK'), false);
  assert.equal(result.text.includes('TOOL_CARD_MUST_NOT_LEAK'), false);
  assert.equal(result.text.includes('COMMAND_MUST_NOT_LEAK'), false);
  assert.deepEqual(result.activity, { thoughtChunks: 1, toolCalls: 1, toolUpdates: 1, commands: 1 });
});

test('configured MCP servers are passed to session/new', async t => {
  const env = createTestEnv({
    agent: {
      mcpServers: [
        { name: 'local', command: 'node', args: ['server.js'], env: { TOKEN: 'value' } },
        { name: 'remote', url: 'http://127.0.0.1:9000/mcp', headers: { Authorization: 'Bearer x' } },
      ],
    },
  });
  t.after(() => env.cleanup());
  const result = await env.manager.run({ prompt: 'MCP' });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'mcp:local,remote');
});

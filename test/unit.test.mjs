import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildChildEnv } from '../src/acp-client.js';
import { createCollector } from '../src/collector.js';
import { DEFAULTS, normalizeConfig, resolveInitialConfig } from '../src/config.js';
import { failureResult } from '../src/errors.js';
import { truncateUtf8 } from '../src/text.js';

test('config fills safe defaults and maps reject alias to deny', () => {
  const cfg = normalizeConfig({
    stateDir: 'relative-state',
    agents: {
      local: { command: 'node', args: ['agent.mjs'], permission: 'reject', env: { A: '1' } },
    },
  });
  assert.equal(cfg.permission, 'deny');
  assert.equal(cfg.agents.local.permission, 'deny');
  assert.equal(cfg.defaultAgent, 'local');
  assert.equal(cfg.maxConcurrent, DEFAULTS.maxConcurrent);
  assert.equal(cfg.maxOutputBytes, DEFAULTS.maxOutputBytes);
  assert.equal(cfg.agents.local.timeoutMs, DEFAULTS.timeoutMs);
  assert.deepEqual(cfg.agents.local.env, { A: '1' });
  assert.ok(Number.isInteger(cfg.maxSessions));
});

test('config accepts allow explicitly and empty config stays loadable', () => {
  const cfg = normalizeConfig({
    agents: { remote: { command: 'ssh', args: ['-T', 'host', 'hermes', 'acp'], permission: 'allow' } },
  });
  assert.equal(cfg.agents.remote.permission, 'allow');
  assert.equal(normalizeConfig(undefined).defaultAgent, undefined);
  assert.deepEqual(normalizeConfig({}).agents, {});
});

test('config rejects malformed or unbounded values', () => {
  const bad = [
    null,
    [],
    { agents: [] },
    { agents: { 'bad id': { command: 'x' } } },
    { agents: { a: { command: '' } } },
    { agents: { a: { command: 'x', args: [1] } } },
    { agents: { a: { command: 'x', env: { K: 1 } } } },
    { agents: { a: { command: 'x', permission: 'always' } } },
    { agents: { a: { command: 'x' } }, defaultAgent: 'missing' },
    { maxConcurrent: 0 },
    { maxConcurrent: 1.5 },
    { idleMs: -1 },
    { timeoutMs: 0 },
    { maxOutputBytes: 4 },
    { maxFrameBytes: 100 },
    { maxPromptBytes: 0 },
    { maxStderrBytes: -1 },
    { stateDir: '' },
  ];
  for (const raw of bad) {
    assert.throws(() => normalizeConfig(raw), error => error.code === 'acp_config_error', JSON.stringify(raw));
  }
});

test('resolveInitialConfig falls back to file only when inline config is empty', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'acp-outbound-config-'));
  const file = path.join(dir, 'config.json');
  try {
    writeFileSync(file, JSON.stringify({ agents: { a: { command: 'x' } } }));
    const fromFile = resolveInitialConfig({}, { env: { DSH_ACP_OUTBOUND_CONFIG: file } });
    assert.equal(fromFile.agents.a.command, 'x');
    const inline = resolveInitialConfig({ idleMs: 10 }, { env: { DSH_ACP_OUTBOUND_CONFIG: file } });
    assert.equal(inline.idleMs, 10);
    assert.equal(inline.agents, undefined);
    const warnings = [];
    writeFileSync(file, '{broken');
    const broken = resolveInitialConfig({}, { env: { DSH_ACP_OUTBOUND_CONFIG: file }, logger: { warn: m => warnings.push(m) } });
    assert.deepEqual(broken, {});
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('truncateUtf8 never splits multi-byte characters or surrogate pairs', () => {
  assert.deepEqual(truncateUtf8('汉字😀abc', 7), { text: '汉字', bytes: 6 });
  assert.deepEqual(truncateUtf8('汉字😀abc', 10), { text: '汉字😀', bytes: 10 });
  assert.deepEqual(truncateUtf8('abc', 0), { text: '', bytes: 0 });
  const cut = truncateUtf8('汉字😀abc', 4);
  assert.equal(cut.text, '汉');
  assert.equal(cut.bytes, 3);
  assert.ok(!cut.text.includes('\uFFFD'));
});

test('collector caps retained bytes and reports truncation', () => {
  const collector = createCollector(5);
  collector.push('汉字a');
  let snap = collector.snapshot();
  assert.equal(snap.text, '汉');
  assert.equal(snap.bytes, 3);
  assert.equal(snap.totalBytes, 7);
  assert.equal(snap.truncated, true);
  collector.push('more');
  snap = collector.snapshot();
  assert.equal(snap.text, '汉mo');
  assert.equal(Buffer.byteLength(snap.text, 'utf8'), 5);
  assert.equal(snap.totalBytes, 11);
  const exact = createCollector(6);
  exact.push('汉字');
  const exactSnap = exact.snapshot();
  assert.equal(exactSnap.text, '汉字');
  assert.equal(exactSnap.truncated, false);
  assert.equal(exactSnap.bytes, 6);
  assert.equal(exactSnap.totalBytes, 6);
});

test('collector records bounded activity counters without retaining non-answer text', () => {
  const collector = createCollector(100);
  collector.push('final');
  collector.note('thought');
  collector.note('tool');
  collector.note('tool-update');
  collector.note('command');
  const snap = collector.snapshot();
  assert.equal(snap.text, 'final');
  assert.deepEqual(snap.activity, { thoughtChunks: 1, toolCalls: 1, toolUpdates: 1, commands: 1 });
  assert.deepEqual(collector.snapshot().activity, snap.activity);
});

test('config accepts and validates MCP server declarations', () => {
  const cfg = normalizeConfig({
    agents: {
      a: {
        command: 'x',
        mcpServers: [
          { name: 'local', command: 'node', args: ['server.js'], env: { TOKEN: 'value' } },
          { name: 'remote', url: 'http://127.0.0.1:9000/mcp', headers: { Authorization: 'Bearer x' } },
        ],
      },
    },
  });
  assert.deepEqual(cfg.agents.a.mcpServers, [
    { name: 'local', command: 'node', args: ['server.js'], env: { TOKEN: 'value' } },
    { name: 'remote', url: 'http://127.0.0.1:9000/mcp', headers: { Authorization: 'Bearer x' } },
  ]);
  assert.throws(
    () => normalizeConfig({ agents: { a: { command: 'x', mcpServers: [{ name: 'bad', args: [1] }] } } }),
    error => error.code === 'acp_config_error',
  );
});

test('child env scrubs ambient credentials but keeps transport basics and explicit env', () => {
  const env = buildChildEnv({
    PATH: '/bin',
    SSH_AUTH_SOCK: '/agent.sock',
    DSH_HOME: '/secret/profile',
    DEEPSEEK_API_KEY: 'ambient-key',
    GITHUB_TOKEN: 'ambient-token',
    HERMES_HOME: '/home/user/.hermes',
    MY_PASSWORD: 'secret',
    NORMAL_FLAG: 'yes',
  }, {
    DEEPSEEK_API_KEY: 'explicit-key',
    EXTRA: '1',
  });
  assert.deepEqual(env, {
    PATH: '/bin',
    SSH_AUTH_SOCK: '/agent.sock',
    HERMES_HOME: '/home/user/.hermes',
    NORMAL_FLAG: 'yes',
    DEEPSEEK_API_KEY: 'explicit-key',
    EXTRA: '1',
  });
});

test('failureResult tolerates a missing start time', () => {
  const result = failureResult(new Error('boom'), undefined);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'acp_error');
  assert.equal(result.elapsedMs, 0);
});

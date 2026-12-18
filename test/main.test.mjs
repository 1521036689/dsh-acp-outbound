import assert from 'node:assert/strict';
import test from 'node:test';
import { AcpClient } from '../src/acp-client.js';
import { createAcpMainAdapter } from '../src/main/adapter.js';
import { acpPromptFromMessages, streamAcpTurn } from '../src/main/turn.js';
import { AcpOutboundManager } from '../src/manager.js';
import { createTestEnv } from './helpers.mjs';

test('acpPromptFromMessages takes only the last real human turn, not injected reminders', () => {
  const result = acpPromptFromMessages([
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }, { type: 'file', attachment: {} }] },
    { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>runtime</system-reminder>' }] },
    { role: 'user', source: { kind: 'ptc-mode' }, content: [{ type: 'text', text: '<system-reminder>ptc</system-reminder>' }] },
  ]);
  assert.deepEqual(result, [{ type: 'text', text: 'second' }]);
  assert.deepEqual(acpPromptFromMessages([]), []);
  assert.deepEqual(
    acpPromptFromMessages([{ role: 'user', content: [{ type: 'text', text: 'legacy fixture' }] }]),
    [{ type: 'text', text: 'legacy fixture' }],
  );
});

test('streamAcpTurn shows remote tool updates as non-executable reasoning notes', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const client = new AcpClient({
    command: env.rawConfig.agents.mock.command,
    args: env.rawConfig.agents.mock.args,
    env: env.rawConfig.agents.mock.env,
    spawnCwd: env.rawConfig.agents.mock.spawnCwd,
    permission: 'deny',
  });
  await client.start({ timeoutMs: 3000 });
  const sessionId = await client.newSession(env.dir, { timeoutMs: 3000 });
  const chunks = [];
  for await (const chunk of streamAcpTurn(client, sessionId, [{ type: 'text', text: 'ACTIVITY' }], {
    timeoutMs: 5000,
  })) chunks.push(chunk);
  await client.close();

  const types = chunks.map(chunk => chunk.type);
  assert.ok(types.includes('text-delta'));
  assert.ok(types.includes('reasoning-delta'));
  assert.ok(!types.includes('tool-call-delta'));
  assert.ok(!chunks.some(chunk => chunk.type === 'block-start' && chunk.blockType === 'tool-call'));
  assert.ok(!chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'));
  assert.equal(chunks.at(-1).type, 'finish');
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('');
  assert.equal(text, 'activity done');
  const toolNote = chunks
    .filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
    .map(chunk => chunk.block.text)
    .find(text => text.includes('TOOL_CARD_MUST_NOT_LEAK'));
  assert.ok(toolNote);
  assert.match(toolNote, /Hermes 远端工具/);
  assert.match(toolNote, /运行中/);
  assert.match(toolNote, /已完成/);
});

test('streamAcpTurn yields remote thoughts before the prompt settles', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const client = new AcpClient({
    command: env.rawConfig.agents.mock.command,
    args: env.rawConfig.agents.mock.args,
    env: env.rawConfig.agents.mock.env,
    spawnCwd: env.rawConfig.agents.mock.spawnCwd,
    permission: 'deny',
  });
  await client.start({ timeoutMs: 3000 });
  const sessionId = await client.newSession(env.dir, { timeoutMs: 3000 });
  const iterator = streamAcpTurn(client, sessionId, [{ type: 'text', text: 'LIVE:1500:final answer' }], {
    timeoutMs: 5000,
  });
  const chunks = [];
  try {
    const started = Date.now();
    const first = await iterator.next();
    const firstElapsedMs = Date.now() - started;
    assert.ok(first.done !== true);
    chunks.push(first.value);
    assert.ok(firstElapsedMs < 750, `first chunk waited ${firstElapsedMs} ms for a prompt that settles after 1500 ms`);
    for await (const chunk of iterator) chunks.push(chunk);
  } finally {
    await iterator.return?.();
    await client.close();
  }

  assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'reasoning' });
  assert.equal(chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join(''), 'LIVE_THOUGHT');
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'EARLY_TEXT final answer');
  assert.equal(chunks.at(-1).type, 'finish');
  assert.equal(chunks.at(-1).reason.kind, 'stop');
});

test('streamAcpTurn closes text and reasoning blocks with their accumulated content', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const client = new AcpClient({
    command: env.rawConfig.agents.mock.command,
    args: env.rawConfig.agents.mock.args,
    env: env.rawConfig.agents.mock.env,
    spawnCwd: env.rawConfig.agents.mock.spawnCwd,
    permission: 'deny',
  });
  await client.start({ timeoutMs: 3000 });
  const sessionId = await client.newSession(env.dir, { timeoutMs: 3000 });
  const chunks = [];
  for await (const chunk of streamAcpTurn(client, sessionId, [{ type: 'text', text: '你好？' }], {
    timeoutMs: 5000,
  })) chunks.push(chunk);
  await client.close();

  const startIndex = blockType => chunks.find(chunk =>
    chunk.type === 'block-start' && chunk.blockType === blockType)?.index;
  const closed = new Map(chunks
    .filter(chunk => chunk.type === 'block-end')
    .map(chunk => [chunk.index, chunk.block]));
  assert.ok(!chunks.some(chunk => chunk.type === 'block-start' && chunk.blockType === 'tool-call'));
  assert.ok(!chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'));
  assert.deepEqual(closed.get(startIndex('reasoning')), {
    type: 'reasoning',
    text: 'THOUGHT_MUST_NOT_LEAK',
  });
  assert.deepEqual(closed.get(startIndex('text')), {
    type: 'text',
    text: `echo(${sessionId}): 你好？`,
  });
});

test('AcpMainAdapter registers providers and lists one default model', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const adapter = createAcpMainAdapter(env.manager, env.manager.config);
  assert.deepEqual(await adapter.listModels('acp-mock'), [
    { provider: 'acp-mock', id: 'default', name: 'mock', inputModalities: ['text'] },
  ]);
  assert.equal(adapter.providerInfo('acp-mock').id, 'acp-mock');
  assert.equal((await adapter.resolveModel('acp-mock', 'default')).provider, 'acp-mock');
  await adapter.dispose();
});

test('AcpMainAdapter rejects prompts without a user turn', async () => {
  const env = createTestEnv();
  const adapter = createAcpMainAdapter(env.manager, env.manager.config);
  const chunks = [];
  for await (const chunk of adapter.stream({ provider: 'acp-mock', messages: [] })) chunks.push(chunk);
  assert.equal(chunks.at(-1).type, 'finish');
  assert.equal(chunks.at(-1).reason.kind, 'error');
  await env.cleanup();
  await adapter.dispose();
});

test('AcpMainAdapter fallback keeps the full DSH adapter contract without a host-provided base', async t => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const adapter = createAcpMainAdapter(env.manager, env.manager.config);
  try {
    // The desktop host does not pass its install directory to plugins. The
    // fallback must still satisfy every default method the host calls.
    assert.equal(adapter.providerRetryPolicy('acp-mock'), undefined);
    assert.equal(adapter.imageRequestPricing('acp-mock', 'default'), undefined);
    const image = { width: 640, height: 480, bytes: 1234 };
    assert.deepEqual(adapter.imageRequestTarget('acp-mock', 'default', image), {
      width: 640,
      height: 480,
      maxImageBytes: 1234,
      imageTargetBytes: 1234,
    });
    const prepared = await adapter.prepareCall('acp-mock', 'default');
    assert.deepEqual(prepared.model, { provider: 'acp-mock', id: 'default', name: 'mock', inputModalities: ['text'] });
    const chunks = [];
    for await (const chunk of prepared.stream({
      provider: 'acp-mock',
      model: 'default',
      sessionId: 'fallback-contract',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello fallback' }] }],
    })) chunks.push(chunk);
    assert.equal(chunks.at(-1).type, 'finish');
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('');
    assert.match(text, /^echo\(sess-\d+-\d+\): hello fallback$/);
  } finally {
    await adapter.dispose();
  }
});

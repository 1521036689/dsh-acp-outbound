import assert from 'node:assert/strict';
import test from 'node:test';
import { AcpClient } from '../src/acp-client.js';
import { createAcpMainAdapter } from '../src/main/adapter.js';
import { acpPromptFromMessages, streamAcpTurn } from '../src/main/turn.js';
import { AcpOutboundManager } from '../src/manager.js';
import { createTestEnv } from './helpers.mjs';

test('acpPromptFromMessages takes the last user turn only', () => {
  const result = acpPromptFromMessages([
    { role: 'user', content: [{ type: 'text', text: 'first' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { role: 'user', content: [{ type: 'text', text: 'second' }, { type: 'file', attachment: {} }] },
  ]);
  assert.deepEqual(result, [{ type: 'text', text: 'second' }]);
  assert.deepEqual(acpPromptFromMessages([]), []);
});

test('streamAcpTurn maps ACP updates into text, reasoning and tool chunks', async t => {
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
  assert.ok(types.some(type => type === 'tool-call-delta'));
  assert.equal(chunks.at(-1).type, 'finish');
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('');
  assert.equal(text, 'activity done');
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


import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply, inject, name } from '../index.js';
import { fixturePath } from './helpers.mjs';

function fakeContext() {
  const registry = new Map();
  const effects = [];
  const warnings = [];
  return {
    registry,
    effects,
    warnings,
    logger: { warn: message => warnings.push(message) },
    effect(factory) {
      effects.push(factory());
    },
    tools: {
      register(tool) {
        if (registry.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`);
        registry.set(tool.name, tool);
        return () => registry.delete(tool.name);
      },
    },
  };
}

test('host entry registers exactly three tools and runs through the config file', async () => {
  assert.equal(name, 'acp-outbound');
  assert.deepEqual(inject, ['tools']);
  const dir = mkdtempSync(path.join(tmpdir(), 'acp-outbound-plugin-'));
  const oldEnv = process.env.DSH_ACP_OUTBOUND_CONFIG;
  const configFile = path.join(dir, 'acp-outbound.json');
  writeFileSync(configFile, JSON.stringify({
    stateDir: path.join(dir, 'state'),
    timeoutMs: 5000,
    agents: {
      mock: { command: process.execPath, args: [fixturePath], cwd: dir },
    },
  }));
  process.env.DSH_ACP_OUTBOUND_CONFIG = configFile;
  try {
    const ctx = fakeContext();
    apply(ctx, {});
    assert.deepEqual([...ctx.registry.keys()].sort(), ['acp_chat', 'acp_run', 'acp_sessions']);
    assert.equal(ctx.effects.length, 1);

    const run = ctx.registry.get('acp_run');
    const chat = ctx.registry.get('acp_chat');
    const sessions = ctx.registry.get('acp_sessions');
    assert.deepEqual(run.parameters.required, ['prompt']);
    assert.equal(run.parameters.properties.prompt.type, 'string');
    assert.equal(run.parameters.additionalProperties, false);
    assert.deepEqual(chat.parameters.required, ['name', 'prompt']);
    assert.deepEqual(sessions.parameters.properties.action.enum, ['list', 'status', 'close', 'delete']);
    assert.equal(typeof run.output.render, 'function');

    const result = await run.execute({ prompt: 'through the registered tool' }, { signal: new AbortController().signal });
    assert.equal(result.ok, true);
    assert.equal(result.text, `echo(${result.sessionId}): through the registered tool`);
    const rendered = run.output.render({}, result);
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0].type, 'text');
    assert.deepEqual(JSON.parse(rendered[0].text), result);

    const status = await sessions.execute({ action: 'status' }, { signal: new AbortController().signal });
    assert.equal(status.ok, true);
    assert.equal(status.agents[0].id, 'mock');
    assert.equal(status.agents[0].permission, 'deny');
    assert.equal(status.liveCount, 0);
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_ACP_OUTBOUND_CONFIG;
    else process.env.DSH_ACP_OUTBOUND_CONFIG = oldEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host entry stays loadable without a config file and returns a structured not-configured error', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'acp-outbound-plugin-empty-'));
  const oldEnv = process.env.DSH_ACP_OUTBOUND_CONFIG;
  process.env.DSH_ACP_OUTBOUND_CONFIG = path.join(dir, 'does-not-exist.json');
  try {
    const ctx = fakeContext();
    apply(ctx, {});
    assert.equal(ctx.registry.size, 3);
    const run = ctx.registry.get('acp_run');
    const result = await run.execute({ prompt: 'hello' }, { signal: new AbortController().signal });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'acp_not_configured');
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_ACP_OUTBOUND_CONFIG;
    else process.env.DSH_ACP_OUTBOUND_CONFIG = oldEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

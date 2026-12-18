#!/usr/bin/env node
// Deterministic ACP v1 stdio fixture for tests. It is not a real model agent.
import { createInterface } from 'node:readline';

const sessions = new Map();
let sessionCounter = 0;
let serverRequestId = 1000;
let activePrompt = null;
const pendingClientResponses = new Map();
const ignoreCancel = process.env.MOCK_ACP_IGNORE_CANCEL === '1';
const rejectLoad = process.env.MOCK_ACP_REJECT_LOAD === '1';

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function textUpdate(sessionId, text) {
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    },
  });
}

function askClient(method, params) {
  const id = serverRequestId++;
  return new Promise((resolve, reject) => {
    pendingClientResponses.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function handlePrompt(id, params, session) {
  const sessionId = params?.sessionId;
  if (!session) {
    fail(id, -32000, `Unknown session ${String(sessionId)}`);
    return;
  }
  const text = Array.isArray(params.prompt)
    ? params.prompt.filter(block => block?.type === 'text').map(block => block.text).join('')
    : '';

  if (text === 'HANG' || text.startsWith('HANG')) {
    activePrompt = { id, sessionId };
    return;
  }
  if (text.startsWith('LARGE:')) {
    const count = Math.max(1, Math.min(200_000, Number(text.slice(6)) || 1));
    const payload = '汉'.repeat(count);
    for (let offset = 0; offset < payload.length; offset += 4096) {
      textUpdate(sessionId, payload.slice(offset, offset + 4096));
    }
    reply(id, { stopReason: 'end_turn' });
    return;
  }
  if (text.startsWith('LIVE:')) {
    const rest = text.slice(5);
    const separator = rest.indexOf(':');
    const delay = Math.max(0, Number(separator === -1 ? rest : rest.slice(0, separator)) || 0);
    const tail = separator === -1 ? 'done' : rest.slice(separator + 1);
    notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'LIVE_THOUGHT' } },
    });
    textUpdate(sessionId, 'EARLY_TEXT ');
    activePrompt = { id, sessionId, cancelled: false };
    setTimeout(() => {
      if (activePrompt?.id !== id || activePrompt.cancelled) return;
      activePrompt = null;
      textUpdate(sessionId, tail);
      reply(id, { stopReason: 'end_turn' });
    }, delay).unref();
    return;
  }
  if (text.startsWith('SLOW:')) {
    const rest = text.slice(5);
    const separator = rest.indexOf(':');
    const delay = Math.max(0, Number(separator === -1 ? rest : rest.slice(0, separator)) || 0);
    const tail = separator === -1 ? 'done' : rest.slice(separator + 1);
    activePrompt = { id, sessionId, cancelled: false };
    setTimeout(() => {
      if (activePrompt?.id !== id || activePrompt.cancelled) return;
      activePrompt = null;
      textUpdate(sessionId, tail);
      reply(id, { stopReason: 'end_turn' });
    }, delay).unref();
    return;
  }
  if (text.startsWith('PERMISSION')) {
    activePrompt = { id, sessionId, permission: true };
    try {
      const response = await askClient('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tool-1', title: 'Edit a scratch file', kind: 'edit' },
        options: [
          { optionId: 'deny-once', kind: 'reject_once', name: 'Reject' },
          { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'allow-always', kind: 'allow_always', name: 'Always allow' },
        ],
      });
      if (activePrompt?.id !== id) return;
      activePrompt = null;
      const outcome = response?.outcome;
      const label = outcome?.outcome === 'selected' ? `selected:${outcome.optionId}` : String(outcome?.outcome ?? 'none');
      textUpdate(sessionId, `permission:${label}`);
      reply(id, { stopReason: 'end_turn' });
    } catch (error) {
      if (activePrompt?.id === id) activePrompt = null;
      fail(id, -32603, `permission failed: ${error.message}`);
    }
    return;
  }
  if (text === 'EXIT') {
    process.exit(3);
  }
  if (text === 'ACTIVITY') {
    notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'THOUGHT_MUST_NOT_LEAK' } },
    });
    notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'TOOL_CARD_MUST_NOT_LEAK', status: 'in_progress' },
    });
    notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' },
    });
    notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'command_execution', command: 'echo COMMAND_MUST_NOT_LEAK', status: 'completed' },
    });
    textUpdate(sessionId, 'activity done');
    reply(id, { stopReason: 'end_turn' });
    return;
  }
  if (text === 'MCP') {
    const servers = Array.isArray(session?.mcpServers) ? session.mcpServers : [];
    textUpdate(sessionId, `mcp:${servers.map(server => server.name).join(',')}`);
    reply(id, { stopReason: 'end_turn' });
    return;
  }
  if (text === 'BADJSON') {
    process.stdout.write('this is not a JSON-RPC frame\n');
    return;
  }

  // Normal echo path: emit thought/tool noise and split assistant text into chunks.
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'THOUGHT_MUST_NOT_LEAK' } },
  });
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-echo',
      title: 'TOOL_CARD_MUST_NOT_LEAK',
      status: 'completed',
    },
  });
  const answer = `echo(${sessionId}${session.loaded ? ',loaded' : ''}): ${text}`;
  const middle = Math.max(1, Math.floor(answer.length / 2));
  textUpdate(sessionId, answer.slice(0, middle));
  textUpdate(sessionId, answer.slice(middle));
  reply(id, { stopReason: 'end_turn' });
}

function handleCancelledNotification(params) {
  if (!activePrompt || activePrompt.sessionId !== params?.sessionId) return;
  if (ignoreCancel || activePrompt.permission) return;
  const pending = activePrompt;
  activePrompt = null;
  if (pending.cancelled !== undefined) {
    pending.cancelled = true;
    return;
  }
  reply(pending.id, { stopReason: 'cancelled' });
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

input.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.stderr.write('mock-acp-agent: invalid input JSON\n');
    return;
  }
  if (message.method === undefined) {
    const pending = pendingClientResponses.get(message.id);
    if (!pending) return;
    pendingClientResponses.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message || 'client RPC error'));
    else pending.resolve(message.result);
    return;
  }
  const { id, method, params } = message;
  if (method === 'initialize') {
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: process.env.MOCK_ACP_NO_LOAD !== '1' },
      authMethods: [],
    });
    return;
  }
  if (method === 'session/new') {
    const sessionId = `sess-${process.pid}-${++sessionCounter}`;
    sessions.set(sessionId, { cwd: params?.cwd, mcpServers: params?.mcpServers, loaded: false });
    reply(id, { sessionId });
    return;
  }
  if (method === 'session/load') {
    if (rejectLoad || typeof params?.sessionId !== 'string' || params.sessionId.includes('rejectload')) {
      fail(id, -32002, 'Session not found');
      return;
    }
    sessions.set(params.sessionId, { cwd: params?.cwd, mcpServers: params?.mcpServers, loaded: true });
    reply(id, {});
    return;
  }
  if (method === 'session/prompt') {
    void handlePrompt(id, params, sessions.get(params?.sessionId));
    return;
  }
  if (method === 'session/cancel') {
    handleCancelledNotification(params);
    return;
  }
  if (id !== undefined) fail(id, -32601, `Unsupported method ${method}`);
});

input.on('close', () => {
  process.exit(0);
});

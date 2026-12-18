function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textOf(content) {
  if (Array.isArray(content)) return content.flatMap(textOf);
  if (isObject(content) && content.type === 'text' && typeof content.text === 'string') return [content.text];
  return [];
}

/** Build ACP text blocks from the last user turn in a DSH request. */
export function acpPromptFromMessages(messages) {
  const blocks = [];
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (!isObject(message) || message.role !== 'user') continue;
    for (const text of textOf(message.content)) blocks.push({ type: 'text', text });
    if (blocks.length > 0) break;
  }
  return blocks;
}

function toolId(value) {
  const id = String(value).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return id || 'tool';
}

/**
 * Stream one ACP turn as DSH StreamChunks in real time.
 *
 * We install a temporary notification decoder on the AcpClient for the life
 * of the prompt and feed chunks through an async queue. ACP updates arrive
 * while `client.prompt()` is still pending, so the consumer sees deltas as
 * soon as the remote agent emits them; the prompt promise only decides the
 * terminal finish reason.
 */
export async function* streamAcpTurn(client, sessionId, prompt, {
  signal,
  timeoutMs = 300_000,
  maxOutputBytes = 32_768,
  onUpdate,
} = {}) {
  const queue = [];
  let wake;
  let done = false;
  const push = (chunk) => { queue.push(chunk); if (wake) { const fn = wake; wake = undefined; fn(); } };
  const next = async () => {
    for (;;) {
      if (queue.length > 0) return queue.shift();
      if (done) return undefined;
      await new Promise((resolve) => { wake = resolve; });
    }
  };

  let textIndex;
  let reasonIndex;
  let nextIndex = 0;
  let textBytes = 0;
  const tools = new Map();
  const replies = [];

  const previousHandler = client._handleNotification.bind(client);
  client._handleNotification = (message) => {
    if (message.method === 'session/update') {
      const params = message.params;
      if (isObject(params) && params.sessionId === sessionId && isObject(params.update)) {
        const update = params.update;
        try { if (onUpdate) onUpdate(update); } catch { /* observation cannot change the stream */ }
        const chunks = decodeUpdate(update, {
          alloc: () => nextIndex++,
          getTextIndex: () => textIndex,
          setTextIndex: value => { textIndex = value; },
          getReasonIndex: () => reasonIndex,
          setReasonIndex: value => { reasonIndex = value; },
          canEmitText: bytes => textBytes + bytes <= maxOutputBytes,
          addTextBytes: bytes => { textBytes += bytes; },
          tools,
        });
        for (const chunk of chunks) push(chunk);
      }
    } else if (message.method === 'session/request_permission' && message.id !== undefined) {
      const options = Array.isArray(message.params?.options) ? message.params.options : [];
      const allow = options.find(option => isObject(option) && typeof option.optionId === 'string'
        && (option.kind === 'allow_once' || option.kind === 'allow_always'));
      const selected = allow ? allow.optionId : undefined;
      replies.push({ id: message.id, selected });
      const name = isObject(message.params?.toolCall) && typeof message.params.toolCall.title === 'string'
        ? message.params.toolCall.title : 'tool permission';
      const index = nextIndex++;
      push({ type: 'block-start', index, blockType: 'reasoning' });
      push({ type: 'reasoning-delta', index, text: `[权限请求] ${name}：${selected ? '自动允许' : '自动拒绝'}\n` });
      push({ type: 'block-end', index, block: { type: 'reasoning', text: `[权限请求] ${name}：${selected ? '自动允许' : '自动拒绝'}\n` } });
    }
    previousHandler(message);
  };

  let result;
  let error;
  try {
    result = await client.prompt(sessionId, prompt.map(block => block.text).join('\n'), {
      timeoutMs, signal, maxOutputBytes,
    });
  } catch (caught) {
    error = caught;
  } finally {
    // Let the queue drain everything that arrived before prompt settled.
    done = true;
    if (wake) { const fn = wake; wake = undefined; fn(); }
    client._handleNotification = previousHandler;
  }

  // Drain queued deltas, closing blocks at the end.
  const closing = [];
  for (;;) {
    const chunk = await next();
    if (chunk === undefined) break;
    yield chunk;
  }
  if (textIndex !== undefined) closing.push({ type: 'block-end', index: textIndex, block: { type: 'text', text: '' } });
  if (reasonIndex !== undefined) closing.push({ type: 'block-end', index: reasonIndex, block: { type: 'reasoning', text: '' } });
  for (const tool of tools.values()) {
    closing.push({ type: 'block-end', index: tool.index, block: { type: 'tool-call', id: tool.id, name: tool.name, arguments: '{}' } });
  }
  for (const chunk of closing) yield chunk;

  if (error) {
    if (error.name === 'AbortError' || (signal && signal.aborted)) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } };
    } else {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: String(error.message || error), code: error.code || 'PROVIDER' } } };
    }
    return;
  }
  if (result.stopReason === 'end_turn') yield { type: 'finish', reason: { kind: 'stop' } };
  else if (result.stopReason === 'max_tokens') yield { type: 'finish', reason: { kind: 'max-tokens' } };
  else if (result.stopReason === 'cancelled' || result.stopReason === 'aborted') {
    yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } };
  } else {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: `ACP stop reason: ${result.stopReason}`, code: 'PROVIDER' } } };
  }
}

function decodeUpdate(update, state) {
  const chunks = [];
  if (update.sessionUpdate === 'agent_message_chunk') {
    for (const text of textOf(update.content)) {
      if (!state.canEmitText(Buffer.byteLength(text, 'utf8'))) continue;
      state.addTextBytes(Buffer.byteLength(text, 'utf8'));
      if (state.getTextIndex() === undefined) {
        state.setTextIndex(state.alloc());
        chunks.push({ type: 'block-start', index: state.getTextIndex(), blockType: 'text' });
      }
      chunks.push({ type: 'text-delta', index: state.getTextIndex(), text });
    }
  } else if (update.sessionUpdate === 'agent_thought_chunk') {
    for (const text of textOf(update.content)) {
      if (state.getReasonIndex() === undefined) {
        state.setReasonIndex(state.alloc());
        chunks.push({ type: 'block-start', index: state.getReasonIndex(), blockType: 'reasoning' });
      }
      chunks.push({ type: 'reasoning-delta', index: state.getReasonIndex(), text });
    }
  } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : null;
    if (id && !state.tools.has(id)) {
      const index = state.alloc();
      const name = typeof update.title === 'string' ? update.title
        : (isObject(update.toolCall) && typeof update.toolCall.title === 'string' ? update.toolCall.title : 'tool');
      state.tools.set(id, { index, id: toolId(id), name });
      chunks.push({ type: 'block-start', index, blockType: 'tool-call' });
      chunks.push({ type: 'tool-call-delta', index, id: toolId(id), name, argumentsDelta: '' });
    }
  }
  return chunks;
}

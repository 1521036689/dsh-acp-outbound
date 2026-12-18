function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textOf(content) {
  if (Array.isArray(content)) return content.flatMap(textOf);
  if (isObject(content) && content.type === 'text' && typeof content.text === 'string') return [content.text];
  return [];
}

function isHumanUserMessage(message) {
  if (!isObject(message) || message.role !== 'user') return false;
  if (message.source === undefined) return true;
  return isObject(message.source) && message.source.kind === 'user';
}

/** Build ACP text blocks from the last real human turn, excluding injected reminders. */
export function acpPromptFromMessages(messages) {
  const blocks = [];
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (!isHumanUserMessage(message)) continue;
    for (const text of textOf(message.content)) blocks.push({ type: 'text', text });
    if (blocks.length > 0) break;
  }
  return blocks;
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
  let textContent = '';
  let reasoningContent = '';
  const remoteTools = new Map();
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
          appendText: text => { textContent += text; },
          appendReasoning: text => { reasoningContent += text; },
          remoteTools,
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
  // Start the prompt without awaiting its settlement. Remote notifications
  // wake the queue and are yielded below while the prompt is still pending.
  const operation = client.prompt(sessionId, prompt.map(block => block.text).join('\n'), {
    timeoutMs, signal, maxOutputBytes,
  }).then(
    value => { result = value; },
    caught => { error = caught; },
  ).finally(() => {
    done = true;
    if (wake) { const fn = wake; wake = undefined; fn(); }
  });

  try {
    for (;;) {
      const chunk = await next();
      if (chunk === undefined) break;
      yield chunk;
    }
  } finally {
    done = true;
    if (wake) { const fn = wake; wake = undefined; fn(); }
    client._handleNotification = previousHandler;
  }
  await operation;
  const closing = [];
  if (textIndex !== undefined) closing.push({ type: 'block-end', index: textIndex, block: { type: 'text', text: textContent } });
  if (reasonIndex !== undefined) closing.push({ type: 'block-end', index: reasonIndex, block: { type: 'reasoning', text: reasoningContent } });
  for (const tool of remoteTools.values()) {
    if (!tool.closed) {
      closing.push({ type: 'block-end', index: tool.index, block: { type: 'reasoning', text: tool.text } });
    }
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

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed']);

function toolStatusLabel(status) {
  switch (status) {
    case 'pending': return '等待中';
    case 'in_progress': return '运行中';
    case 'completed': return '已完成';
    case 'failed': return '失败';
    default: return typeof status === 'string' && status.trim() ? status.trim().slice(0, 32) : '已发起';
  }
}

function toolTitle(value, fallback) {
  const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  const title = raw || fallback;
  return title.length > 240 ? `${title.slice(0, 239)}…` : title;
}

function decodeUpdate(update, state) {
  const chunks = [];
  if (update.sessionUpdate === 'agent_message_chunk') {
    for (const text of textOf(update.content)) {
      const bytes = Buffer.byteLength(text, 'utf8');
      if (!state.canEmitText(bytes)) continue;
      state.addTextBytes(bytes);
      if (state.getTextIndex() === undefined) {
        state.setTextIndex(state.alloc());
        chunks.push({ type: 'block-start', index: state.getTextIndex(), blockType: 'text' });
      }
      state.appendText(text);
      chunks.push({ type: 'text-delta', index: state.getTextIndex(), text });
    }
  } else if (update.sessionUpdate === 'agent_thought_chunk') {
    for (const text of textOf(update.content)) {
      if (state.getReasonIndex() === undefined) {
        state.setReasonIndex(state.alloc());
        chunks.push({ type: 'block-start', index: state.getReasonIndex(), blockType: 'reasoning' });
      }
      state.appendReasoning(text);
      chunks.push({ type: 'reasoning-delta', index: state.getReasonIndex(), text });
    }
  } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : null;
    if (!id) return chunks;
    const status = typeof update.status === 'string' ? update.status : undefined;
    let tool = state.remoteTools.get(id);
    if (!tool) {
      // ACP tool calls belong to the remote agent and are executed there.
      // Surface their progress as reasoning so DSH never dispatches them locally.
      const kind = typeof update.kind === 'string' && update.kind.trim() ? `${update.kind.trim()} 工具` : '未命名工具';
      const rawTitle = typeof update.title === 'string'
        ? update.title
        : (isObject(update.toolCall) && typeof update.toolCall.title === 'string' ? update.toolCall.title : undefined);
      const title = toolTitle(rawTitle, kind);
      const note = `[Hermes 远端工具] ${title} · ${toolStatusLabel(status)}\n`;
      tool = { index: state.alloc(), text: note, lastStatus: status, closed: false };
      state.remoteTools.set(id, tool);
      chunks.push({ type: 'block-start', index: tool.index, blockType: 'reasoning' });
      chunks.push({ type: 'reasoning-delta', index: tool.index, text: note });
    } else if (status !== undefined && status !== tool.lastStatus && !tool.closed) {
      const note = `  ↳ ${toolStatusLabel(status)}\n`;
      tool.text += note;
      tool.lastStatus = status;
      chunks.push({ type: 'reasoning-delta', index: tool.index, text: note });
    }
    if (!tool.closed && TERMINAL_TOOL_STATUSES.has(tool.lastStatus)) {
      tool.closed = true;
      chunks.push({ type: 'block-end', index: tool.index, block: { type: 'reasoning', text: tool.text } });
    }
  }
  return chunks;
}

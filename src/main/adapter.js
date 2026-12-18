import { AcpClient } from '../acp-client.js';
import { acpPromptFromMessages, streamAcpTurn } from './turn.js';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function providerOf(agent) {
  return `acp-${agent.id}`;
}

/**
 * DSH LLM adapter that drives an outbound ACP agent as the main conversation
 * model. One live ACP child per DSH agent session, reused across turns.
 */
class DefaultLlmAdapter {
  providerInfo(provider) { return { id: provider, name: provider }; }
  providerRetryPolicy() { return undefined; }
  imageRequestPricing() { return undefined; }
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes };
  }
  async listModels() { return []; }
  async resolveModel(provider, model) { return { provider, id: model, name: model }; }
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) };
  }
}

export function createAcpMainAdapter(manager, config, options = {}) {
  const Base = options.LlmAdapter || DefaultLlmAdapter;
  class AcpMainAdapter extends Base {
  constructor(manager, config, { logger } = {}) {
    super();
    this.manager = manager;
    this.config = config;
    this.live = new Map();
    this.logger = logger;
  }

  agentForProvider(provider) {
    const id = trimmed(provider).replace(/^acp-/, '');
    return this.manager.config.agents[id];
  }

  providerInfo(provider) {
    const agent = this.agentForProvider(provider);
    return { id: provider, name: agent ? agent.name || agent.id : provider };
  }

  async listModels(provider) {
    const agent = this.agentForProvider(provider);
    if (!agent) return [];
    return [{ provider, id: 'default', name: agent.name || agent.id, inputModalities: ['text'] }];
  }

  async resolveModel(provider, model) {
    const agent = this.agentForProvider(provider);
    if (!agent) throw new Error(`Unknown ACP agent provider: ${provider}`);
    return { provider, id: model || 'default', name: agent.name || agent.id, inputModalities: ['text'] };
  }

  _agentContext(options) {
    const agentRef = isObject(options?.agent) ? options.agent : undefined;
    const header = isObject(agentRef?.session) ? agentRef.session.header : undefined;
    return typeof header?.cwd === 'string' ? header.cwd : undefined;
  }

  async _sessionFor(provider, options, signal) {
    const agent = this.agentForProvider(provider);
    if (!agent) throw new Error(`Unknown ACP agent provider: ${provider}`);
    const key = String(options.sessionId || 'default');
    const cwd = this._agentContext(options) || agent.cwd || process.cwd();
    let entry = this.live.get(key);
    if (entry && entry.provider !== provider) {
      await entry.client.close().catch(() => {});
      this.live.delete(key);
      entry = undefined;
    }
    if (entry && !entry.client.alive) {
      this.live.delete(key);
      entry = undefined;
    }
    if (entry) return entry;

    const client = new AcpClient({
      command: agent.command,
      args: agent.args,
      env: agent.env,
      spawnCwd: agent.spawnCwd,
      permission: agent.permission,
      maxFrameBytes: this.config.maxFrameBytes,
      maxStderrBytes: this.config.maxStderrBytes,
      cancelGraceMs: this.config.cancelGraceMs,
      eofGraceMs: agent.eofGraceMs,
      killGraceMs: agent.killGraceMs,
      onExit: () => { if (this.live.get(key) === entry) this.live.delete(key); },
    });
    await client.start({ timeoutMs: this.config.startupTimeoutMs, signal });
    const sessionId = await client.newSession(cwd, {
      timeoutMs: this.config.startupTimeoutMs,
      signal,
      mcpServers: agent.mcpServers ?? [],
    });
    entry = { provider, agent, client, sessionId, cwd };
    this.live.set(key, entry);
    return entry;
  }

  async *stream(options) {
    const provider = options?.provider;
    const signal = options?.signal;
    if (signal?.aborted) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } };
      return;
    }
    const purpose = trimmed(options?.purpose);
    if (purpose && purpose !== 'session-title') {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: `ACP provider cannot serve ${purpose}`, code: 'UNSUPPORTED' } } };
      return;
    }
    if (purpose === 'session-title') {
      const title = 'ACP 会话';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: title };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: title } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
    const prompt = acpPromptFromMessages(options?.messages);
    if (prompt.length === 0) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'No user prompt to send to ACP agent', code: 'INVALID_ARGS' } } };
      return;
    }
    try {
      const entry = await this._sessionFor(provider, options, signal);
      yield* streamAcpTurn(entry.client, entry.sessionId, prompt, {
        signal,
        timeoutMs: entry.agent.timeoutMs,
        maxOutputBytes: entry.agent.maxOutputBytes,
      });
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } };
      } else {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: String(error?.message || error), code: error?.code || 'PROVIDER' } } };
      }
    }
  }

  async dispose() {
    const entries = [...this.live.values()];
    this.live.clear();
    await Promise.allSettled(entries.map(entry => entry.client.close()));
  }
}

  return new AcpMainAdapter(manager, config, options);
}

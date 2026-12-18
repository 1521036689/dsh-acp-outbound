import { spawn } from 'node:child_process';
import { BridgeError, abortError, clipMessage, isAbortError, throwIfAborted } from './errors.js';
import { createCollector } from './collector.js';

const PROTOCOL_VERSION = 1;
const SCRUB_ENV_KEY = /^(DSH_.*|.*(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL).*)$/i;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Keep the transport essentials, drop ambient credentials, then add explicit env. */
export function buildChildEnv(baseEnv, explicit = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (typeof value === 'string' && !SCRUB_ENV_KEY.test(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(explicit || {})) env[key] = value;
  return env;
}

function rpcError(error) {
  const code = isObject(error) && typeof error.code === 'number' ? error.code : undefined;
  const message = isObject(error) && typeof error.message === 'string' ? error.message : 'unknown ACP error';
  return new BridgeError(
    'acp_rpc_error',
    `ACP RPC error${code === undefined ? '' : ` (${code})`}: ${clipMessage(message, 500)}`,
    code === undefined ? {} : { rpcCode: code },
  );
}

function extractText(content) {
  if (Array.isArray(content)) return content.flatMap(item => extractText(item));
  if (isObject(content) && content.type === 'text' && typeof content.text === 'string') return [content.text];
  return [];
}

function waitAtMost(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, Math.max(0, ms));
    promise.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

/**
 * Minimal ACP v1 client over a child process's newline-delimited JSON stdio.
 * It sends initialize/session/new/session/load/session/prompt/session/cancel,
 * folds agent_message_chunk text under a byte cap, and answers the only
 * agent-to-client request we need: session/request_permission.
 */
export class AcpClient {
  constructor({
    command,
    args = [],
    env = {},
    spawnCwd = process.cwd(),
    permission = 'deny',
    maxFrameBytes = 4 * 1024 * 1024,
    maxStderrBytes = 4096,
    cancelGraceMs = 2000,
    eofGraceMs = 1500,
    killGraceMs = 1000,
    onExit,
  }) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.spawnCwd = spawnCwd;
    this.permission = permission;
    this.maxFrameBytes = maxFrameBytes;
    this.maxStderrBytes = maxStderrBytes;
    this.cancelGraceMs = cancelGraceMs;
    this.eofGraceMs = eofGraceMs;
    this.killGraceMs = killGraceMs;
    this.onExit = onExit;

    this.child = undefined;
    this.started = false;
    this.closing = false;
    this.exitInfo = undefined;
    this.lastError = undefined;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuffer = Buffer.alloc(0);
    this.stderrBuffer = Buffer.alloc(0);
    this.agentCapabilities = {};
    this.active = undefined;
    this.permissions = { allowed: 0, denied: 0 };
    this.exitPromise = undefined;
    this.closedPromise = undefined;
  }

  get alive() {
    return Boolean(this.started && !this.exitInfo && !this.closing && !this.lastError && this.child);
  }

  /** Spawn, initialize with a bounded guard, and only then mark the client live. */
  async start({ timeoutMs = 30_000, signal } = {}) {
    throwIfAborted(signal);
    if (this.child) throw new BridgeError('acp_protocol_error', 'ACP client was already started');

    let resolveSpawn;
    let rejectSpawn;
    const spawnPromise = new Promise((resolve, reject) => {
      resolveSpawn = resolve;
      rejectSpawn = reject;
    });
    let child;
    try {
      child = spawn(this.command, this.args, {
        cwd: this.spawnCwd,
        env: buildChildEnv(process.env, this.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      throw new BridgeError('acp_spawn_failed', `Failed to spawn ACP agent (${this.command}): ${clipMessage(error.message, 300)}`, { cause: error });
    }
    this.child = child;
    this.exitPromise = new Promise((resolve) => { this._resolveExit = resolve; });

    let spawned = false;
    child.once('spawn', () => {
      spawned = true;
      resolveSpawn();
    });
    child.on('error', (error) => {
      if (!spawned) rejectSpawn(error);
      this.lastError = new BridgeError('acp_transport', `ACP process error: ${clipMessage(error.message, 300)}`, { cause: error });
      if (!this.exitInfo) this._onExit({ code: null, signal: null, error: true });
    });
    child.once('exit', (code, exitSignal) => this._onExit({ code, signal: exitSignal }));
    child.once('close', (code, exitSignal) => {
      if (!this.exitInfo) this._onExit({ code, signal: exitSignal });
    });
    child.stdout.on('data', chunk => this._onStdout(chunk));
    child.stderr.on('data', chunk => this._onStderr(chunk));
    child.stdin.on('error', () => { /* EPIPE is reported through the exit path. */ });

    let timer;
    let onAbort;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new BridgeError('acp_timeout', `ACP initialize exceeded ${timeoutMs} ms`));
      }, Math.max(1, timeoutMs));
      if (signal) {
        onAbort = () => reject(abortError());
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    const handshake = (async () => {
      try {
        await spawnPromise;
      } catch (error) {
        throw new BridgeError('acp_spawn_failed', `Failed to spawn ACP agent (${this.command}): ${clipMessage(error.message, 300)}`, { cause: error });
      }
      const init = await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      if (!isObject(init)) throw new BridgeError('acp_protocol_error', 'ACP initialize returned an invalid result');
      if (init.protocolVersion !== undefined && Number(init.protocolVersion) !== PROTOCOL_VERSION) {
        throw new BridgeError('acp_protocol_error', `Unsupported ACP protocol version ${String(init.protocolVersion)}`);
      }
      this.agentCapabilities = isObject(init.agentCapabilities) ? init.agentCapabilities : {};
      return init;
    })();

    try {
      await Promise.race([handshake, guard]);
      this.started = true;
      return this.agentCapabilities;
    } catch (error) {
      await this.terminate();
      if (isAbortError(error)) throw error;
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  get supportsLoad() {
    return this.agentCapabilities?.loadSession === true;
  }

  _readyError() {
    return this.transportError();
  }

  transportError() {
    if (this.lastError instanceof BridgeError) {
      if (this.lastError.stderrTail === undefined) this.lastError.stderrTail = this.stderrTail();
      return this.lastError;
    }
    let detail;
    if (this.exitInfo) {
      detail = `exit code ${this.exitInfo.code ?? 'null'}, signal ${this.exitInfo.signal ?? 'null'}`;
    } else if (this.lastError?.message) {
      detail = clipMessage(this.lastError.message, 300);
    } else {
      detail = 'transport closed';
    }
    const error = new BridgeError('acp_transport', `ACP process unavailable (${detail})`);
    error.stderrTail = this.stderrTail();
    return error;
  }

  _onExit(info) {
    if (this.exitInfo) return;
    this.exitInfo = info;
    this.started = false;
    this.failPending(this.transportError());
    if (this._resolveExit) this._resolveExit(info);
    try {
      if (this.onExit) this.onExit(info);
    } catch { /* observer errors never affect transport cleanup */ }
  }

  _onStderr(chunk) {
    if (this.maxStderrBytes <= 0) return;
    const combined = this.stderrBuffer.length ? Buffer.concat([this.stderrBuffer, chunk]) : chunk;
    this.stderrBuffer = combined.length > this.maxStderrBytes
      ? combined.subarray(combined.length - this.maxStderrBytes)
      : combined;
  }

  stderrTail() {
    return this.stderrBuffer.toString('utf8').trim();
  }

  _protocolFail(message) {
    const error = new BridgeError('acp_protocol_error', message);
    error.stderrTail = this.stderrTail();
    this.lastError = error;
    this.started = false;
    this.stdoutBuffer = Buffer.alloc(0);
    this.failPending(error);
    try {
      if (this.child && !this.exitInfo) this.child.kill('SIGKILL');
    } catch { /* exit path owns the outcome */ }
  }

  _onStdout(chunk) {
    try {
      this.stdoutBuffer = this.stdoutBuffer.length ? Buffer.concat([this.stdoutBuffer, chunk]) : chunk;
      for (;;) {
        const newline = this.stdoutBuffer.indexOf(0x0a);
        if (newline === -1) break;
        const line = this.stdoutBuffer.subarray(0, newline);
        this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1);
        if (line.length === 0) continue;
        if (line.length > this.maxFrameBytes) {
          this._protocolFail(`ACP frame exceeds ${this.maxFrameBytes} bytes`);
          return;
        }
        let text = line.toString('utf8');
        if (text.endsWith('\r')) text = text.slice(0, -1);
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          this._protocolFail('ACP stdout contained a non-JSON frame');
          return;
        }
        try {
          this._onMessage(message);
        } catch (error) {
          this._protocolFail(`Invalid ACP message: ${clipMessage(error.message, 200)}`);
          return;
        }
        if (this.exitInfo || this.lastError instanceof BridgeError && this.lastError.code === 'acp_protocol_error') return;
      }
      if (this.stdoutBuffer.length > this.maxFrameBytes) this._protocolFail(`ACP frame exceeds ${this.maxFrameBytes} bytes`);
    } catch (error) {
      this._protocolFail(`ACP stdout decoding failed: ${clipMessage(error.message, 200)}`);
    }
  }

  _onMessage(message) {
    if (!isObject(message)) throw new Error('message must be an object');
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) this._handleAgentRequest(message);
      else this._handleNotification(message);
      return;
    }
    if (message.id === undefined) throw new Error('response without id');
    const pending = this.pending.get(message.id);
    if (!pending) return; // response to a request we already abandoned
    this.pending.delete(message.id);
    if (message.error !== undefined && message.error !== null) pending.reject(rpcError(message.error));
    else pending.resolve(message.result);
  }

  _handleAgentRequest(message) {
    if (message.method === 'session/request_permission') {
      this._handlePermission(message.id, message.params);
      return;
    }
    this._write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
  }

  _handlePermission(id, params) {
    const options = Array.isArray(params?.options) ? params.options : [];
    if (this.permission === 'allow') {
      const allow = options.find(option =>
        isObject(option) && typeof option.optionId === 'string'
        && (option.kind === 'allow_once' || option.kind === 'allow_always'));
      if (allow) {
        this.permissions.allowed += 1;
        this._write({
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'selected', optionId: allow.optionId } },
        });
        return;
      }
    }
    this.permissions.denied += 1;
    this._write({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
  }

  _handleNotification(message) {
    if (message.method !== 'session/update') return;
    const params = message.params;
    const active = this.active;
    if (!active || !isObject(params) || params.sessionId !== active.sessionId) return;
    const update = params.update;
    if (!isObject(update)) return;
    if (update.sessionUpdate === 'agent_message_chunk') {
      for (const text of extractText(update.content)) active.collector.push(text);
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      active.collector.note('thought');
    } else if (update.sessionUpdate === 'tool_call') {
      active.collector.note('tool');
    } else if (update.sessionUpdate === 'tool_call_update') {
      active.collector.note('tool-update');
    } else if (update.sessionUpdate === 'command' || update.sessionUpdate === 'command_execution') {
      active.collector.note('command');
    }
    // Thought/tool/command text is not copied into the answer; only the small
    // activity counters above are retained.
  }

  _write(message) {
    const stdin = this.child?.stdin;
    if (this.exitInfo || !stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      if (this.exitInfo) {
        reject(this._readyError());
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, method });
      if (!this._write({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id);
        reject(this._readyError());
      }
    });
  }

  notify(method, params) {
    return this._write({ jsonrpc: '2.0', method, params });
  }

  failPending(error) {
    if (this.pending.size === 0) return;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const item of pending) item.reject(error);
  }

  async _boundedRequest(operation, { timeoutMs = 30_000, signal, label = 'ACP request' } = {}) {
    let timer;
    let onAbort;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new BridgeError('acp_timeout', `${label} exceeded ${timeoutMs} ms`)), Math.max(1, timeoutMs));
      if (signal) {
        onAbort = () => reject(abortError());
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([operation, guard]);
    } catch (error) {
      if (isAbortError(error) || error?.code === 'acp_timeout') {
        // No session id is usable before new/load succeeds; terminate to settle.
        await this.terminate();
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async newSession(cwd, options = {}) {
    const mcpServers = Array.isArray(options.mcpServers) ? options.mcpServers : [];
    const result = await this._boundedRequest(
      this.request('session/new', { cwd, mcpServers }),
      { ...options, label: 'ACP session/new' },
    );
    if (!isObject(result) || typeof result.sessionId !== 'string' || result.sessionId === '') {
      throw new BridgeError('acp_protocol_error', 'ACP session/new returned no sessionId');
    }
    return result.sessionId;
  }

  async loadSession(sessionId, cwd, options = {}) {
    const mcpServers = Array.isArray(options.mcpServers) ? options.mcpServers : [];
    await this._boundedRequest(
      this.request('session/load', { sessionId, cwd, mcpServers }),
      { ...options, label: 'ACP session/load' },
    );
  }

  /**
   * Run one prompt to completion. On timeout or abort: send session/cancel,
   * wait up to cancelGraceMs for cooperative settlement, otherwise kill. The
   * promise never settles while the prompt request is still outstanding on a
   * process we keep alive.
   */
  async prompt(sessionId, text, { timeoutMs, signal, maxOutputBytes = 32_768 } = {}) {
    throwIfAborted(signal);
    if (this.active) throw new BridgeError('acp_busy', 'ACP child already has an active prompt');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new BridgeError('acp_config_error', 'ACP prompt requires a positive finite timeoutMs');
    }
    const collector = createCollector(maxOutputBytes);
    const before = { ...this.permissions };
    this.active = { sessionId, collector };
    const operation = this.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    });
    const outcome = operation.then(result => ({ kind: 'result', result }), error => ({ kind: 'error', error }));

    let triggerResolve;
    const trigger = new Promise((resolve) => { triggerResolve = resolve; });
    let timer;
    let onAbort;
    try {
      timer = setTimeout(() => triggerResolve({ kind: 'timeout' }), Math.max(1, timeoutMs));
      if (signal) {
        onAbort = () => triggerResolve({ kind: 'abort' });
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      const first = await Promise.race([outcome, trigger]);
      if (first.kind === 'result') {
        const result = first.result;
        if (!isObject(result) || typeof result.stopReason !== 'string') {
          throw new BridgeError('acp_protocol_error', 'ACP session/prompt returned no stopReason');
        }
        const snap = collector.snapshot();
        return {
          stopReason: result.stopReason,
          text: snap.text,
          truncated: snap.truncated,
          bytes: snap.bytes,
          activity: snap.activity,
          permissions: {
            allowed: this.permissions.allowed - before.allowed,
            denied: this.permissions.denied - before.denied,
          },
        };
      }
      if (first.kind === 'error') throw first.error;

      // timeout or abort: ask the agent to stop, then enforce quiescence.
      this.notify('session/cancel', { sessionId });
      let graceTimer;
      const grace = new Promise((resolve) => {
        graceTimer = setTimeout(() => resolve({ kind: 'grace' }), Math.max(0, this.cancelGraceMs));
      });
      let settled;
      try {
        settled = await Promise.race([outcome, grace]);
      } finally {
        clearTimeout(graceTimer);
      }
      if (settled.kind === 'grace') {
        await this.terminate();
      } else if (settled.kind === 'error') {
        // The child may have died while handling cancel; exit path already rejects it.
      }
      if (first.kind === 'abort') throw abortError();
      const snap = collector.snapshot();
      const failure = new BridgeError('acp_timeout', `ACP prompt exceeded ${timeoutMs} ms`, {
        partial: { text: snap.text, truncated: snap.truncated },
      });
      failure.stderrTail = this.stderrTail();
      throw failure;
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      this.active = undefined;
    }
  }

  /** Hard stop used when cooperative cancellation misses its grace window. */
  async terminate() {
    this.closing = true;
    this.started = false;
    const child = this.child;
    if (!child || !this.exitInfo) {
      try {
        if (child && !this.exitInfo) child.kill('SIGTERM');
      } catch { /* may already have exited */ }
      let exited = this.exitInfo ? true : await waitAtMost(this.exitPromise, this.killGraceMs);
      if (!exited && !this.exitInfo) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        exited = await waitAtMost(this.exitPromise, this.killGraceMs);
      }
    }
    this.failPending(this.transportError());
  }

  /** Cooperative close: close stdin first, then escalate under bounded grace. */
  async close({ eofGraceMs = this.eofGraceMs, killGraceMs = this.killGraceMs } = {}) {
    if (this.closedPromise) return this.closedPromise;
    this.closedPromise = (async () => {
      this.closing = true;
      this.started = false;
      const child = this.child;
      if (!child) return;
      if (!this.exitInfo) {
        try { child.stdin.end(); } catch { /* ignore */ }
        let exited = this.exitInfo ? true : await waitAtMost(this.exitPromise, eofGraceMs);
        if (!exited && !this.exitInfo) {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          exited = await waitAtMost(this.exitPromise, killGraceMs);
          if (!exited && !this.exitInfo) {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
            await waitAtMost(this.exitPromise, killGraceMs);
          }
        }
      }
      this.failPending(this.transportError());
    })();
    return this.closedPromise;
  }
}

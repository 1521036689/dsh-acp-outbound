import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AcpClient } from './acp-client.js';
import { NAME_PATTERN, isPlainObject, normalizeConfig } from './config.js';
import { BridgeError, clipMessage, failureResult, isAbortError, throwIfAborted } from './errors.js';

function keyOf(agentId, name) {
  return `${agentId}/${name}`;
}

function invalidArgs(message) {
  return new BridgeError('acp_invalid_args', message);
}

/**
 * Owns configured outbound ACP agents, named saved sessions and live children.
 * Resource controls: bounded tool count is upstream; here each turn has a
 * timeout + kill ladder, live children are capped, idle children are reaped,
 * saved session ids are pruned, and answer text is byte-capped.
 */
export class AcpOutboundManager {
  constructor(rawConfig, { logger } = {}) {
    this.config = normalizeConfig(rawConfig);
    this.logger = logger;
    this.stateDir = this.config.stateDir;
    this.stateFile = path.join(this.stateDir, 'sessions.json');
    this.live = new Map();
    this.pendingSlots = 0;
    this.disposed = false;
    this.state = this._loadState();
  }

  get agentIds() {
    return Object.keys(this.config.agents);
  }

  get defaultAgent() {
    return this.config.defaultAgent;
  }

  get toolTimeoutMs() {
    const agentMax = Math.max(0, ...Object.values(this.config.agents).map(agent => agent.timeoutMs));
    return Math.max(this.config.timeoutMs, agentMax) + 15_000;
  }

  _warn(message) {
    try {
      if (this.logger && typeof this.logger.warn === 'function') this.logger.warn(`acp-outbound: ${message}`);
    } catch { /* logging must not change outcomes */ }
  }

  _loadState() {
    const empty = { version: 1, sessions: {} };
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.stateFile, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') this._warn(`ignored unreadable session state ${this.stateFile}: ${clipMessage(error.message, 160)}`);
      return empty;
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.sessions)) return empty;
    const sessions = {};
    for (const [key, record] of Object.entries(parsed.sessions)) {
      if (!isPlainObject(record)) continue;
      if (typeof record.name !== 'string' || !NAME_PATTERN.test(record.name)) continue;
      if (typeof record.agentId !== 'string' || !NAME_PATTERN.test(record.agentId)) continue;
      if (typeof record.sessionId !== 'string' || record.sessionId === '') continue;
      if (typeof record.cwd !== 'string' || record.cwd === '') continue;
      if (key !== keyOf(record.agentId, record.name)) continue;
      const now = Date.now();
      sessions[key] = {
        name: record.name,
        agentId: record.agentId,
        sessionId: record.sessionId,
        cwd: record.cwd,
        createdAt: Number.isFinite(record.createdAt) ? record.createdAt : now,
        lastUsedAt: Number.isFinite(record.lastUsedAt) ? record.lastUsedAt : 0,
      };
    }
    return { version: 1, sessions };
  }

  _pruneState() {
    const limit = this.config.maxSessions;
    const keys = Object.keys(this.state.sessions);
    if (keys.length <= limit) return;
    const busyKeys = keys.filter(key => this.live.get(key)?.busy);
    const candidates = keys
      .filter(key => !this.live.get(key)?.busy)
      .sort((left, right) => (this.state.sessions[right].lastUsedAt || 0) - (this.state.sessions[left].lastUsedAt || 0));
    const keep = Math.max(0, limit - busyKeys.length);
    for (const key of candidates.slice(keep)) {
      delete this.state.sessions[key];
      const live = this.live.get(key);
      if (live && !live.busy) void this._retire(live, 'state-limit');
    }
  }

  _persist() {
    try {
      this._pruneState();
      mkdirSync(this.stateDir, { recursive: true });
      const temp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(temp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      renameSync(temp, this.stateFile);
    } catch (error) {
      this._warn(`could not persist session state: ${clipMessage(error.message, 160)}`);
    }
  }

  _onClientExit(entry) {
    if (this.live.get(entry.key) === entry) {
      this.live.delete(entry.key);
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
  }

  _retire(entry, reason) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (this.live.get(entry.key) === entry) this.live.delete(entry.key);
    if (entry.closePromise) return entry.closePromise;
    const agent = this.config.agents[entry.agentId];
    entry.closePromise = (async () => {
      try {
        await entry.client.close({
          eofGraceMs: agent?.eofGraceMs ?? this.config.eofGraceMs,
          killGraceMs: agent?.killGraceMs ?? this.config.killGraceMs,
        });
      } catch (error) {
        this._warn(`child close during ${reason} failed: ${clipMessage(error.message, 160)}`);
      }
    })();
    return entry.closePromise;
  }

  _scheduleIdle(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (this.disposed || entry.ephemeral) return;
    const agent = this.config.agents[entry.agentId];
    const idleMs = agent?.idleMs ?? this.config.idleMs;
    if (!(idleMs > 0)) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (!entry.busy && this.live.get(entry.key) === entry) void this._retire(entry, 'idle');
    }, idleMs);
    entry.timer.unref?.();
  }

  async _reserveSlot(signal) {
    for (;;) {
      throwIfAborted(signal);
      if (this.live.size + this.pendingSlots < this.config.maxConcurrent) {
        this.pendingSlots += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          this.pendingSlots = Math.max(0, this.pendingSlots - 1);
        };
      }
      const victim = [...this.live.values()]
        .filter(entry => !entry.busy)
        .sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
      if (!victim) {
        throw new BridgeError(
          'acp_busy',
          `All ${this.config.maxConcurrent} outbound ACP process slot(s) are busy; wait for a call to finish or raise maxConcurrent`,
        );
      }
      await this._retire(victim, 'make-room');
    }
  }

  async _openClient(agentId, { signal } = {}) {
    const agent = this.config.agents[agentId];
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
      mcpServers: agent.mcpServers ?? [],
    });
    try {
      await client.start({ timeoutMs: this.config.startupTimeoutMs, signal });
      return client;
    } catch (error) {
      await client.close({ eofGraceMs: 0, killGraceMs: Math.min(agent.killGraceMs, 200) }).catch(() => {});
      throw error;
    }
  }

  _args(raw) {
    if (raw === undefined || raw === null) return {};
    if (!isPlainObject(raw)) throw invalidArgs('arguments must be an object');
    return raw;
  }

  _resolveAgent(value, fallback) {
    let id;
    if (value === undefined || value === null || value === '') id = fallback ?? this.defaultAgent;
    else if (typeof value === 'string') id = value.trim();
    else throw invalidArgs('agent must be a string');
    if (!id) {
      throw new BridgeError('acp_not_configured', 'No outbound ACP agent is configured. Create ~/.dsh/acp-outbound.json or set the plugin row config.');
    }
    const agent = this.config.agents[id];
    if (!agent) {
      const known = this.agentIds.join(', ') || '(none)';
      throw new BridgeError('acp_unknown_agent', `Unknown ACP agent ${JSON.stringify(id)}; configured agents: ${known}`);
    }
    return { id, agent };
  }

  _prompt(value) {
    if (typeof value !== 'string' || value.trim() === '') throw invalidArgs('prompt must be a non-empty string');
    if (Buffer.byteLength(value, 'utf8') > this.config.maxPromptBytes) {
      throw invalidArgs(`prompt exceeds the ${this.config.maxPromptBytes}-byte limit`);
    }
    return value;
  }

  _name(value) {
    if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
      throw invalidArgs('name must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
    }
    return value;
  }

  _cwd(value, fallback) {
    const cwd = value === undefined || value === null ? fallback : value;
    if (typeof cwd !== 'string' || cwd.trim() === '' || cwd.includes('\0') || cwd.length > 1024) {
      throw invalidArgs('cwd must be a non-empty absolute working directory on the agent machine');
    }
    return cwd;
  }

  _timeoutMs(agent, rawSeconds) {
    if (rawSeconds === undefined || rawSeconds === null) return agent.timeoutMs;
    if (typeof rawSeconds !== 'number' || !Number.isFinite(rawSeconds) || rawSeconds <= 0) {
      throw invalidArgs('timeout_s must be a positive number of seconds');
    }
    return Math.min(agent.timeoutMs, Math.max(1, Math.round(rawSeconds * 1000)));
  }

  _findRecord(name, agentValue) {
    if (agentValue !== undefined && agentValue !== null && agentValue !== '') {
      if (typeof agentValue !== 'string') throw invalidArgs('agent must be a string');
      const key = keyOf(agentValue.trim(), name);
      const record = this.state.sessions[key];
      return record ? { key, record } : undefined;
    }
    const matches = Object.entries(this.state.sessions).filter(([, record]) => record.name === name);
    if (matches.length > 1) {
      throw new BridgeError('acp_session_ambiguous', `Session name ${JSON.stringify(name)} exists for multiple agents; specify agent`);
    }
    return matches.length === 0 ? undefined : { key: matches[0][0], record: matches[0][1] };
  }

  async _promptEntry(entry, agent, prompt, timeoutMs, signal) {
    const wasBusy = entry.busy === true;
    entry.busy = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    try {
      return await entry.client.prompt(entry.sessionId, prompt, {
        timeoutMs,
        signal,
        maxOutputBytes: agent.maxOutputBytes,
      });
    } finally {
      if (!wasBusy || this.live.get(entry.key) !== entry) entry.busy = false;
      entry.lastUsedAt = Date.now();
      if (!entry.ephemeral && this.live.get(entry.key) === entry) {
        const record = this.state.sessions[entry.key];
        if (record) {
          record.lastUsedAt = entry.lastUsedAt;
          this._persist();
        }
      if (entry.client.alive) this._scheduleIdle(entry);
      else void this._retire(entry, 'exited');
    }
  }
  }

  /** One-shot outbound task: fresh session and fresh child, always closed. */
  async run(rawArgs, exec = {}) {
    const started = Date.now();
    let reserved;
    let client;
    let entry;
    try {
      if (this.disposed) throw new BridgeError('acp_disposed', 'ACP bridge is shutting down');
      const args = this._args(rawArgs);
      const { id: agentId, agent } = this._resolveAgent(args.agent);
      const prompt = this._prompt(args.prompt);
      const cwd = this._cwd(args.cwd, agent.cwd ?? process.cwd());
      const timeoutMs = this._timeoutMs(agent, args.timeout_s);
      const signal = exec?.signal;
      throwIfAborted(signal);

      reserved = await this._reserveSlot(signal);
      throwIfAborted(signal);
      client = await this._openClient(agentId, { signal });
      throwIfAborted(signal);
      const sessionId = await client.newSession(cwd, {
        timeoutMs: this.config.startupTimeoutMs,
        signal,
        mcpServers: agent.mcpServers ?? [],
      });
      throwIfAborted(signal);

      entry = {
        key: `run:${randomUUID()}`,
        agentId,
        name: null,
        ephemeral: true,
        client,
        sessionId,
        busy: true,
        lastUsedAt: Date.now(),
        timer: null,
        closePromise: null,
      };
      this.live.set(entry.key, entry);
      client.onExit = () => this._onClientExit(entry);
      if (!client.alive) this._onClientExit(entry);
      reserved();
      reserved = undefined;
      client = undefined; // owned by entry now

      const result = await this._promptEntry(entry, agent, prompt, timeoutMs, signal);
      return {
        ok: true,
        agent: agentId,
        sessionId,
        reused: false,
        resumed: false,
        fresh: true,
        stopReason: result.stopReason,
        text: result.text,
        truncated: result.truncated,
        activity: result.activity,
        elapsedMs: Date.now() - started,
        permissions: result.permissions,
      };
    } catch (error) {
      return failureResult(error, started);
    } finally {
      if (reserved) reserved();
      if (entry) await this._retire(entry, 'run-complete');
      else if (client) await client.close().catch(() => {});
    }
  }

  /** Named multi-turn conversation: warm reuse, cold session/load, or fresh. */
  async chat(rawArgs, exec = {}) {
    const started = Date.now();
    let reserved;
    let client;
    let entry;
    let agentId;
    let name;
    const flags = { reused: false, resumed: false, fresh: false };
    try {
      if (this.disposed) throw new BridgeError('acp_disposed', 'ACP bridge is shutting down');
      const args = this._args(rawArgs);
      name = this._name(args.name);
      const prompt = this._prompt(args.prompt);
      if (args.reset !== undefined && typeof args.reset !== 'boolean') throw invalidArgs('reset must be a boolean');
      const reset = args.reset === true;
      const signal = exec?.signal;
      throwIfAborted(signal);

      let found = this._findRecord(name, args.agent);
      if (reset) {
        agentId = found ? found.record.agentId : this._resolveAgent(args.agent).id;
        const key = keyOf(agentId, name);
        const live = this.live.get(key);
        if (live) {
          if (live.busy) throw new BridgeError('acp_busy', `Named ACP session ${JSON.stringify(name)} is busy`);
          await this._retire(live, 'reset');
        }
        if (this.state.sessions[key]) {
          delete this.state.sessions[key];
          this._persist();
        }
        found = undefined;
      }
      if (found) {
        agentId = found.record.agentId;
        if (!this.config.agents[agentId]) {
          throw new BridgeError('acp_unknown_agent', `Saved session ${JSON.stringify(name)} belongs to unconfigured agent ${JSON.stringify(agentId)}; delete it with acp_sessions`);
        }
      } else {
        agentId = this._resolveAgent(args.agent).id;
      }
      const agent = this.config.agents[agentId];
      const record = found?.record;
      let cwd;
      if (record) {
        if (args.cwd !== undefined && args.cwd !== null && args.cwd !== record.cwd) {
          throw new BridgeError('acp_session_conflict', 'cwd differs from the saved session; pass reset:true to start over');
        }
        cwd = record.cwd;
      } else {
        cwd = this._cwd(args.cwd, agent.cwd ?? process.cwd());
      }
      const timeoutMs = this._timeoutMs(agent, args.timeout_s);
      const key = keyOf(agentId, name);
      const existing = this.live.get(key);
      if (!reset && existing) {
        if (existing.busy) throw new BridgeError('acp_busy', `Named ACP session ${JSON.stringify(name)} is busy`);
        if (existing.client.alive) {
          flags.reused = true;
          const result = await this._promptEntry(existing, agent, prompt, timeoutMs, signal);
          return {
            ok: true,
            agent: agentId,
            name,
            sessionId: existing.sessionId,
            reused: true,
            resumed: false,
            fresh: false,
            stopReason: result.stopReason,
            text: result.text,
            truncated: result.truncated,
            elapsedMs: Date.now() - started,
            permissions: result.permissions,
          };
        }
        await this._retire(existing, 'dead');
      }

      reserved = await this._reserveSlot(signal);
      throwIfAborted(signal);
      client = await this._openClient(agentId, { signal });
      throwIfAborted(signal);

      let sessionId;
      if (record?.sessionId && client.supportsLoad) {
        try {
          await client.loadSession(record.sessionId, cwd, {
            timeoutMs: this.config.startupTimeoutMs,
            signal,
            mcpServers: agent.mcpServers ?? [],
          });
          sessionId = record.sessionId;
          flags.resumed = true;
        } catch (error) {
          if (isAbortError(error)) throw error;
          if (error?.code !== 'acp_rpc_error' && error?.code !== 'acp_protocol_error') throw error;
          this._warn(`session/load failed for ${name}; starting a new session: ${clipMessage(error.message, 200)}`);
        }
      }
      if (!sessionId) {
        sessionId = await client.newSession(cwd, {
          timeoutMs: this.config.startupTimeoutMs,
          signal,
          mcpServers: agent.mcpServers ?? [],
        });
        flags.fresh = true;
      }
      throwIfAborted(signal);

      const now = Date.now();
      this.state.sessions[key] = {
        name,
        agentId,
        sessionId,
        cwd,
        createdAt: record?.createdAt ?? now,
        lastUsedAt: now,
      };
      entry = {
        key,
        agentId,
        name,
        ephemeral: false,
        client,
        sessionId,
        busy: false,
        lastUsedAt: now,
        timer: null,
        closePromise: null,
      };
      this.live.set(key, entry);
      client.onExit = () => this._onClientExit(entry);
      if (!client.alive) this._onClientExit(entry);
      reserved();
      reserved = undefined;
      client = undefined; // owned by entry now
      this._persist();

      // Another concurrent call may have published a live child for this name
      // while this call was creating its own process. Keep exactly one owner.
      const raced = this.live.get(key);
      if (raced && raced !== entry) {
        if (raced.busy) throw new BridgeError('acp_busy', `Named ACP session ${JSON.stringify(name)} is busy`);
        if (raced.client.alive) {
          delete this.state.sessions[key];
          this._persist();
          await this._retire(entry, 'raced-start');
          entry = undefined;
          flags.reused = true;
          flags.fresh = false;
          flags.resumed = false;
          const result = await this._promptEntry(raced, agent, prompt, timeoutMs, signal);
          return {
            ok: true,
            agent: agentId,
            name,
            sessionId: raced.sessionId,
            reused: true,
            resumed: false,
            fresh: false,
            stopReason: result.stopReason,
            text: result.text,
            truncated: result.truncated,
            activity: result.activity,
            elapsedMs: Date.now() - started,
            permissions: result.permissions,
          };
        }
        await this._retire(raced, 'raced-dead');
      }

      const result = await this._promptEntry(entry, agent, prompt, timeoutMs, signal);
      return {
        ok: true,
        agent: agentId,
        name,
        sessionId,
        reused: false,
        resumed: flags.resumed,
        fresh: flags.fresh,
        stopReason: result.stopReason,
        text: result.text,
        truncated: result.truncated,
        activity: result.activity,
        elapsedMs: Date.now() - started,
        permissions: result.permissions,
      };
    } catch (error) {
      const extra = {};
      if (agentId !== undefined) extra.agent = agentId;
      if (name !== undefined) extra.name = name;
      return failureResult(error, started, extra);
    } finally {
      if (reserved) reserved();
      if (entry && !entry.busy && !entry.client.alive && this.live.get(entry.key) === entry) {
        await this._retire(entry, 'startup-failed');
      }
      if (client) await client.close().catch(() => {});
    }
  }

  /** Inspect or manage saved mappings and live children; never starts a child. */
  async sessions(rawArgs) {
    const started = Date.now();
    try {
      const args = this._args(rawArgs);
      const action = args.action === undefined ? 'list' : args.action;
      if (!['list', 'status', 'close', 'delete'].includes(action)) {
        throw invalidArgs('action must be one of: list, status, close, delete');
      }
      const limits = {
        maxConcurrent: this.config.maxConcurrent,
        maxSessions: this.config.maxSessions,
        idleMs: this.config.idleMs,
        timeoutMs: this.config.timeoutMs,
        maxOutputBytes: this.config.maxOutputBytes,
        maxPromptBytes: this.config.maxPromptBytes,
      };
      if (action === 'status') {
        const now = Date.now();
        return {
          ok: true,
          defaultAgent: this.defaultAgent ?? null,
          agents: Object.values(this.config.agents).map(agent => ({
            id: agent.id,
            permission: agent.permission,
            timeoutMs: agent.timeoutMs,
            idleMs: agent.idleMs,
            maxOutputBytes: agent.maxOutputBytes,
            cwd: agent.cwd ?? null,
          })),
          limits,
          liveCount: this.live.size,
          pendingSlots: this.pendingSlots,
          live: [...this.live.values()].map(item => ({
            agent: item.agentId,
            name: item.name,
            ephemeral: item.ephemeral,
            busy: item.busy,
            alive: item.client.alive,
            idleMs: Math.max(0, now - item.lastUsedAt),
          })),
          stateFile: this.stateFile,
        };
      }
      if (action === 'list') {
        let agentFilter;
        if (args.agent !== undefined && args.agent !== null && args.agent !== '') {
          if (typeof args.agent !== 'string') throw invalidArgs('agent must be a string');
          agentFilter = args.agent.trim();
        }
        const sessions = Object.entries(this.state.sessions)
          .filter(([, record]) => agentFilter === undefined || record.agentId === agentFilter)
          .map(([key, record]) => ({
            name: record.name,
            agent: record.agentId,
            sessionId: record.sessionId,
            cwd: record.cwd,
            lastUsedAt: new Date(record.lastUsedAt || 0).toISOString(),
            live: Boolean(this.live.get(key)?.client.alive),
          }))
          .sort((left, right) => right.lastUsedAt.localeCompare(left.lastUsedAt));
        return { ok: true, sessions, liveCount: this.live.size, limits };
      }
      const name = this._name(args.name);
      const found = this._findRecord(name, args.agent);
      if (action === 'close') {
        if (!found) return { ok: true, closed: false, name };
        const live = this.live.get(found.key);
        if (!live) return { ok: true, closed: false, name, agent: found.record.agentId };
        if (live.busy) throw new BridgeError('acp_busy', `Named ACP session ${JSON.stringify(name)} is busy`);
        await this._retire(live, 'manual-close');
        return { ok: true, closed: true, name, agent: found.record.agentId };
      }
      // delete
      if (!found) return { ok: true, deleted: false, name };
      const live = this.live.get(found.key);
      if (live) {
        if (live.busy) throw new BridgeError('acp_busy', `Named ACP session ${JSON.stringify(name)} is busy`);
        await this._retire(live, 'delete');
      }
      delete this.state.sessions[found.key];
      this._persist();
      return { ok: true, deleted: true, name, agent: found.record.agentId };
    } catch (error) {
      return failureResult(error, started);
    }
  }

  /** Close every live child; awaited by tests, fire-and-forget from plugin unload. */
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const entries = [...this.live.values()];
    await Promise.allSettled(entries.map(entry => this._retire(entry, 'dispose')));
  }
}

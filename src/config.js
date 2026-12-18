import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { BridgeError } from './errors.js';

export const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const DEFAULTS = Object.freeze({
  permission: 'deny',
  timeoutMs: 300_000,
  startupTimeoutMs: 30_000,
  idleMs: 600_000,
  maxConcurrent: 2,
  maxSessions: 32,
  maxOutputBytes: 32_768,
  maxPromptBytes: 65_536,
  maxFrameBytes: 4 * 1024 * 1024,
  maxStderrBytes: 4096,
  cancelGraceMs: 2000,
  eofGraceMs: 1500,
  killGraceMs: 1000,
});

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function configError(message) {
  return new BridgeError('acp_config_error', `acp-outbound config: ${message}`);
}

function intOption(source, key, fallback, { min, max }) {
  const value = source[key] === undefined ? fallback : source[key];
  if (!Number.isInteger(value) || value < min || value > max) {
    throw configError(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function permissionOption(value, fallback) {
  const permission = value === undefined ? fallback : value;
  if (permission === 'reject') return 'deny';
  if (permission === 'allow' || permission === 'deny') return permission;
  throw configError("permission must be 'allow' or 'deny' ('reject' is accepted as an alias of 'deny')");
}

function nonEmptyString(value, what) {
  if (typeof value !== 'string' || value.trim() === '') throw configError(`${what} must be a non-empty string`);
  return value;
}

function envOption(value, what) {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw configError(`${what} must be an object of string values`);
  const env = {};
  for (const [key, item] of Object.entries(value)) {
    if (!key || typeof item !== 'string') throw configError(`${what}.${key} must be a string`);
    env[key] = item;
  }
  return env;
}

function mcpServersOption(value, what) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw configError(`${what} must be an array of MCP server declarations`);
  const servers = [];
  for (const entry of value) {
    if (!isPlainObject(entry) || typeof entry.name !== 'string' || entry.name.trim() === '') {
      throw configError(`${what} entries require a non-empty name`);
    }
    if (entry.command !== undefined && typeof entry.command !== 'string') {
      throw configError(`${what}.${entry.name}.command must be a string`);
    }
    if (entry.args !== undefined && (!Array.isArray(entry.args) || !entry.args.every(item => typeof item === 'string'))) {
      throw configError(`${what}.${entry.name}.args must be an array of strings`);
    }
    if (entry.env !== undefined) envOption(entry.env, `${what}.${entry.name}.env`);
    if (entry.url !== undefined && typeof entry.url !== 'string') {
      throw configError(`${what}.${entry.name}.url must be a string`);
    }
    if (entry.headers !== undefined) envOption(entry.headers, `${what}.${entry.name}.headers`);
    const server = { name: entry.name };
    if (entry.command !== undefined) server.command = entry.command;
    if (entry.args !== undefined) server.args = entry.args.slice();
    if (entry.env !== undefined) server.env = envOption(entry.env, `${what}.${entry.name}.env`);
    if (entry.url !== undefined) server.url = entry.url;
    if (entry.headers !== undefined) server.headers = envOption(entry.headers, `${what}.${entry.name}.headers`);
    servers.push(server);
  }
  return servers;
}

export function defaultStateDir(env = process.env) {
  const home = env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(homedir(), '.dsh');
  return path.join(home, 'acp-outbound');
}

/** Validate and fill defaults. Unknown keys are ignored on purpose. */
export function normalizeConfig(raw) {
  if (raw === undefined) raw = {};
  if (!isPlainObject(raw)) throw configError('config must be an object');

  const permission = permissionOption(raw.permission, DEFAULTS.permission);
  const base = {
    permission,
    timeoutMs: intOption(raw, 'timeoutMs', DEFAULTS.timeoutMs, { min: 1, max: 86_400_000 }),
    startupTimeoutMs: intOption(raw, 'startupTimeoutMs', DEFAULTS.startupTimeoutMs, { min: 1, max: 600_000 }),
    idleMs: intOption(raw, 'idleMs', DEFAULTS.idleMs, { min: 0, max: 604_800_000 }),
    maxConcurrent: intOption(raw, 'maxConcurrent', DEFAULTS.maxConcurrent, { min: 1, max: 64 }),
    maxSessions: intOption(raw, 'maxSessions', DEFAULTS.maxSessions, { min: 1, max: 10_000 }),
    maxOutputBytes: intOption(raw, 'maxOutputBytes', DEFAULTS.maxOutputBytes, { min: 16, max: 16 * 1024 * 1024 }),
    maxPromptBytes: intOption(raw, 'maxPromptBytes', DEFAULTS.maxPromptBytes, { min: 1, max: 16 * 1024 * 1024 }),
    maxFrameBytes: intOption(raw, 'maxFrameBytes', DEFAULTS.maxFrameBytes, { min: 256, max: 64 * 1024 * 1024 }),
    maxStderrBytes: intOption(raw, 'maxStderrBytes', DEFAULTS.maxStderrBytes, { min: 0, max: 1024 * 1024 }),
    cancelGraceMs: intOption(raw, 'cancelGraceMs', DEFAULTS.cancelGraceMs, { min: 0, max: 600_000 }),
    eofGraceMs: intOption(raw, 'eofGraceMs', DEFAULTS.eofGraceMs, { min: 0, max: 600_000 }),
    killGraceMs: intOption(raw, 'killGraceMs', DEFAULTS.killGraceMs, { min: 0, max: 600_000 }),
  };

  let stateDir;
  if (raw.stateDir === undefined) stateDir = defaultStateDir();
  else stateDir = path.resolve(nonEmptyString(raw.stateDir, 'stateDir'));

  const agents = {};
  if (raw.agents !== undefined) {
    if (!isPlainObject(raw.agents)) throw configError('agents must be an object keyed by agent id');
    for (const [id, spec] of Object.entries(raw.agents)) {
      if (!NAME_PATTERN.test(id)) throw configError(`invalid agent id ${JSON.stringify(id)}`);
      if (!isPlainObject(spec)) throw configError(`agents.${id} must be an object`);
      const command = nonEmptyString(spec.command, `agents.${id}.command`);
      let args = [];
      if (spec.args !== undefined) {
        if (!Array.isArray(spec.args) || !spec.args.every(item => typeof item === 'string')) {
          throw configError(`agents.${id}.args must be an array of strings`);
        }
        args = spec.args.slice();
      }
      const env = envOption(spec.env, `agents.${id}.env`);
      const mcpServers = mcpServersOption(spec.mcpServers, `agents.${id}.mcpServers`);
      const cwd = spec.cwd === undefined ? undefined : nonEmptyString(spec.cwd, `agents.${id}.cwd`);
      const spawnCwd = spec.spawnCwd === undefined ? process.cwd() : nonEmptyString(spec.spawnCwd, `agents.${id}.spawnCwd`);
      agents[id] = {
        id,
        command,
        args,
        env,
        mcpServers,
        ...(cwd === undefined ? {} : { cwd }),
        spawnCwd,
        permission: permissionOption(spec.permission, permission),
        timeoutMs: intOption(spec, 'timeoutMs', base.timeoutMs, { min: 1, max: 86_400_000 }),
        idleMs: intOption(spec, 'idleMs', base.idleMs, { min: 0, max: 604_800_000 }),
        maxOutputBytes: intOption(spec, 'maxOutputBytes', base.maxOutputBytes, { min: 16, max: 16 * 1024 * 1024 }),
        eofGraceMs: intOption(spec, 'eofGraceMs', base.eofGraceMs, { min: 0, max: 600_000 }),
        killGraceMs: intOption(spec, 'killGraceMs', base.killGraceMs, { min: 0, max: 600_000 }),
      };
    }
  }

  const ids = Object.keys(agents);
  let defaultAgent;
  if (raw.defaultAgent !== undefined) {
    defaultAgent = nonEmptyString(raw.defaultAgent, 'defaultAgent');
    if (!agents[defaultAgent]) throw configError(`defaultAgent ${JSON.stringify(defaultAgent)} is not configured`);
  } else if (ids.length > 0) {
    defaultAgent = ids[0];
  }

  return {
    ...base,
    stateDir,
    agents,
    ...(defaultAgent === undefined ? {} : { defaultAgent }),
  };
}

/** Inline row config wins; otherwise read ~/.dsh/acp-outbound.json if present. */
export function resolveInitialConfig(raw, { env = process.env, logger } = {}) {
  if (isPlainObject(raw) && Object.keys(raw).length > 0) return raw;
  const home = env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(homedir(), '.dsh');
  const file = env.DSH_ACP_OUTBOUND_CONFIG
    ? path.resolve(env.DSH_ACP_OUTBOUND_CONFIG)
    : path.join(home, 'acp-outbound.json');
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed)) throw new Error('top level must be an object');
    return parsed;
  } catch (error) {
    const message = `acp-outbound: ignored invalid config file ${file}: ${error.message}`;
    if (logger && typeof logger.warn === 'function') logger.warn(message);
    return {};
  }
}

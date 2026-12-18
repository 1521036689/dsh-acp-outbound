function objectSchema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

function agentIdProperty(manager) {
  const ids = manager.agentIds;
  let description;
  if (ids.length === 0) description = 'Configured ACP agent id (none configured yet).';
  else if (ids.length === 1) description = `Configured ACP agent id: ${ids[0]}.`;
  else description = `Configured ACP agent id: ${ids.join(', ')}. Omit for the default (${manager.defaultAgent}).`;
  return { type: 'string', description };
}

function jsonResult(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

/**
 * Only three tool definitions are registered so the DSH prompt grows by a
 * small fixed amount independent of how many agents are configured.
 */
export function createTools(manager) {
  const agent = agentIdProperty(manager);
  return [
    {
      name: 'acp_run',
      description:
        'Delegate one self-contained task to a configured outbound ACP agent (for example Hermes on another machine via SSH) and get its final answer. Every call starts a fresh ACP session and closes its child process afterwards; nothing is kept for follow-up. Only final assistant text is returned, capped by the plugin. Use acp_chat for multi-turn work.',
      parameters: objectSchema({
        agent,
        prompt: { type: 'string', description: 'Self-contained task or question for the ACP agent.' },
        cwd: { type: 'string', description: 'Optional absolute working directory on the agent machine. Defaults to the agent config cwd.' },
        timeout_s: { type: 'number', description: 'Optional per-turn deadline in seconds, capped by the agent timeout.' },
      }, ['prompt']),
      output: { schema: { type: 'object', additionalProperties: true }, render: jsonResult },
      timeoutMs: manager.toolTimeoutMs,
      execute: (args, exec) => manager.run(args, { signal: exec?.signal }),
    },
    {
      name: 'acp_chat',
      description:
        'Continue a named multi-turn conversation with a configured outbound ACP agent. The live child is reused while warm and is reaped after the idle limit; after idle eviction or restart the plugin attempts ACP session/load and otherwise starts a fresh session. Saved state holds only the session mapping. Use reset:true to discard old context. Only final assistant text is returned, capped by the plugin.',
      parameters: objectSchema({
        name: { type: 'string', description: 'Stable conversation name, e.g. "release-audit". Allowed characters: letters, digits, dot, underscore, hyphen.' },
        agent,
        prompt: { type: 'string', description: 'Next message in this conversation.' },
        reset: { type: 'boolean', description: 'Discard the saved session mapping and any live child, then start over.' },
        cwd: { type: 'string', description: 'Optional absolute agent-side working directory; only valid when the named session is first created or reset.' },
        timeout_s: { type: 'number', description: 'Optional per-turn deadline in seconds, capped by the agent timeout.' },
      }, ['name', 'prompt']),
      output: { schema: { type: 'object', additionalProperties: true }, render: jsonResult },
      timeoutMs: manager.toolTimeoutMs,
      execute: (args, exec) => manager.chat(args, { signal: exec?.signal }),
    },
    {
      name: 'acp_sessions',
      description:
        'Inspect or manage outbound ACP state without starting processes. action:list returns saved named sessions; status returns configured agents, limits and live children; close stops a live child but keeps its saved session for later resume; delete removes the saved mapping and closes its child. Never deletes anything on the remote agent machine.',
      parameters: objectSchema({
        action: { type: 'string', enum: ['list', 'status', 'close', 'delete'], description: 'Operation; defaults to list.' },
        name: { type: 'string', description: 'Named session for close or delete.' },
        agent: { type: 'string', description: 'Optional agent id filter for list, or disambiguates a session name shared by multiple agents.' },
      }),
      output: { schema: { type: 'object', additionalProperties: true }, render: jsonResult },
      timeoutMs: 20_000,
      execute: args => manager.sessions(args),
    },
  ];
}

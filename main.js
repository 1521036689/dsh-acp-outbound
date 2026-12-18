import { createRequire } from 'node:module';
import { resolveInitialConfig } from './src/config.js';
import { AcpOutboundManager } from './src/manager.js';
import { createAcpMainAdapter } from './src/main/adapter.js';

function resolveLlmAdapterBase(ctx) {
  if (globalThis.DSH_LLM_ADAPTER) return globalThis.DSH_LLM_ADAPTER;
  const anchor = process.env.DSH_INSTALL_DIR;
  if (!anchor) return undefined;
  try {
    // Runtime-only resolution of the host-provided base class. Never bundled
    // as a package dependency; unit tests inject a stand-in base instead.
    const req = createRequire(anchor + '/');
    return req('@deepseek-ai/dsh-llm').LlmAdapter;
  } catch (error) {
    if (ctx?.logger?.warn) ctx.logger.warn(`acp-outbound: cannot resolve LlmAdapter base: ${error.message}`);
    return undefined;
  }
}

export const name = 'acp-outbound-main';
export const inject = ['llm'];

/** Main-conversation adapter entry: register each configured agent as a provider. */
export function apply(ctx, config = {}) {
  const initial = resolveInitialConfig(config, { env: process.env, logger: ctx.logger });
  const manager = new AcpOutboundManager(initial, { logger: ctx.logger });
  const LlmAdapterBase = resolveLlmAdapterBase(ctx);
  const adapter = createAcpMainAdapter(manager, manager.config, {
    logger: ctx.logger,
    LlmAdapter: LlmAdapterBase,
  });
  const providers = manager.agentIds.map(id => `acp-${id}`);
  let handle;
  if (providers.length > 0) handle = ctx.llm.registerAdapter(providers, adapter);
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (handle) { try { handle(); } catch { /* already disposed */ } }
      void adapter.dispose();
    });
  }
}

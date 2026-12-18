import { resolveInitialConfig } from './src/config.js';
import { AcpOutboundManager } from './src/manager.js';
import { createTools } from './src/tools.js';

export const name = 'acp-outbound';
export const inject = ['tools'];

/**
 * DSH host entry. Registers three model-facing tools and owns one manager.
 * Inline profile-row config wins; otherwise ~/.dsh/acp-outbound.json (or
 * DSH_ACP_OUTBOUND_CONFIG) is read once at load.
 */
export function apply(ctx, config = {}) {
  const initial = resolveInitialConfig(config, { env: process.env, logger: ctx.logger });
  const manager = new AcpOutboundManager(initial, { logger: ctx.logger });
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => { void manager.dispose(); });
  }
  for (const tool of createTools(manager)) ctx.tools.register(tool);
}

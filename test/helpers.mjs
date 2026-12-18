import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpOutboundManager } from '../src/manager.js';

export const fixturePath = fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url));

export function createTestEnv({ agent = {}, config = {}, agents } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'acp-outbound-test-'));
  const mockAgent = {
    command: process.execPath,
    args: [fixturePath],
    cwd: dir,
    ...agent,
  };
  const rawConfig = {
    stateDir: dir,
    timeoutMs: 5000,
    idleMs: 5000,
    startupTimeoutMs: 3000,
    cancelGraceMs: 300,
    eofGraceMs: 300,
    killGraceMs: 300,
    maxConcurrent: 2,
    maxSessions: 32,
    maxOutputBytes: 4096,
    maxPromptBytes: 4096,
    ...config,
    stateDir: dir,
    agents: agents ?? { mock: mockAgent },
  };
  const manager = new AcpOutboundManager(rawConfig);
  return {
    manager,
    dir,
    rawConfig,
    async cleanup() {
      await manager.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function waitFor(predicate, { timeout = 3000, interval = 20 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await delay(interval);
  }
}

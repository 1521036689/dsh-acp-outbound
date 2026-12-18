import { truncateUtf8 } from './text.js';

/**
 * Bounded accumulator for streamed assistant text and a small activity digest.
 * Thought text, tool cards and command cards do not become final output; they
 * are counted into a compact bounded summary so the caller can tell what the
 * remote agent did without inheriting a large transcript. Total bytes are
 * tracked so the caller can report truncation without retaining dropped text.
 */
export function createCollector(maxBytes) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  let text = '';
  let storedBytes = 0;
  let totalBytes = 0;
  const activity = { thoughtChunks: 0, toolCalls: 0, toolUpdates: 0, commands: 0 };

  return {
    push(chunk) {
      if (typeof chunk !== 'string' || chunk.length === 0) return;
      totalBytes += Buffer.byteLength(chunk, 'utf8');
      if (storedBytes >= limit) return;
      const room = limit - storedBytes;
      const part = truncateUtf8(chunk, room);
      text += part.text;
      storedBytes += part.bytes;
    },
    note(kind) {
      if (kind === 'thought') activity.thoughtChunks += 1;
      else if (kind === 'tool') activity.toolCalls += 1;
      else if (kind === 'tool-update') activity.toolUpdates += 1;
      else if (kind === 'command') activity.commands += 1;
    },
    snapshot() {
      return {
        text,
        truncated: totalBytes > storedBytes,
        bytes: storedBytes,
        totalBytes,
        activity: { ...activity },
      };
    },
  };
}

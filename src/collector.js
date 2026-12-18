import { truncateUtf8 } from './text.js';

/**
 * Bounded accumulator for streamed assistant text. Tool cards, thoughts and
 * other ACP updates never enter this buffer. Total bytes are tracked so the
 * caller can report truncation without retaining the dropped text.
 */
export function createCollector(maxBytes) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  let text = '';
  let storedBytes = 0;
  let totalBytes = 0;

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
    snapshot() {
      return {
        text,
        truncated: totalBytes > storedBytes,
        bytes: storedBytes,
        totalBytes,
      };
    },
  };
}

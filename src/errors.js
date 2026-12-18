/** Stable, serialisable error type for expected outbound ACP failures. */
export class BridgeError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/** Build the AbortError shape DSH uses for cancelled tool calls. */
export function abortError(message = 'ACP call aborted') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'abort';
  return error;
}

export function isAbortError(error) {
  return Boolean(error && error.name === 'AbortError');
}

export function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError();
}

/** One-line, bounded diagnostic text. */
export function clipMessage(value, maxChars = 600) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Turn an expected failure into a compact tool result. Aborts are re-thrown so
 * DSH reports a cancelled tool rather than a successful error payload.
 */
export function failureResult(error, startedAt, extra = {}) {
  if (isAbortError(error)) throw error;
  const code = typeof error?.code === 'string' && error.code ? error.code : 'acp_error';
  const message = clipMessage(error?.message || String(error));
  const elapsedMs = Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : 0;
  const result = {
    ok: false,
    error: { code, message },
    elapsedMs,
  };
  if (typeof error?.stderrTail === 'string' && error.stderrTail.trim()) {
    result.error.stderrTail = clipMessage(error.stderrTail, 1000);
  }
  if (error?.partial && typeof error.partial.text === 'string' && error.partial.text) {
    result.partialText = error.partial.text;
    result.truncated = Boolean(error.partial.truncated);
  }
  return { ...result, ...extra };
}

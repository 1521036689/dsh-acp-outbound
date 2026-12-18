/**
 * Return the longest prefix of `text` whose UTF-8 encoding fits `maxBytes`.
 * Iterating by code point avoids splitting a multi-byte character or a
 * surrogate pair. The input is normally bounded already, and output is capped
 * by the configured byte budget, so the loop is cheap.
 */
export function truncateUtf8(text, maxBytes) {
  if (typeof text !== 'string' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: '', bytes: 0 };
  }
  let used = 0;
  let end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8');
    if (used + size > maxBytes) break;
    used += size;
    end += character.length;
  }
  return { text: text.slice(0, end), bytes: used };
}

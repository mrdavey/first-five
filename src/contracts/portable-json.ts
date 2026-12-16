/** Canonical JSON for protocol digests. Sort keys directly (including numeric
 * strings) because JSON.stringify on a rebuilt object reorders index keys. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) throw Error('JSON nesting exceeds 64 levels.');
  const encode = (item: unknown) => canonicalJson(item, depth + 1);
  if (Array.isArray(value)) return '[' + Array.from(value, encode).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) throw Error('Expected a plain JSON object.');
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + encode((value as Record<string, unknown>)[key])).join(',') + '}';
  }
  if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw Error('Expected finite JSON numbers and safe integers.');
  }
  if (value !== null && !['number', 'string', 'boolean'].includes(typeof value)) throw Error('Expected JSON data.');
  return JSON.stringify(value);
}

/** JSON.parse validates syntax but discards duplicate members. Inspect the
 * original string tokens too, decoding escapes before comparing member names. */
export function parsePortableJson(text: string): unknown {
  const data: unknown = JSON.parse(text);
  const stack: Set<string>[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') {
      if (stack.push(new Set()) > 64) throw Error('JSON nesting exceeds 64 levels.');
    } else if (token === '}' || token === ']') stack.pop();
    else if (token.endsWith(':')) {
      const name: string = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1)!;
      if (keys.has(name)) throw Error('Duplicate JSON key.');
      keys.add(name);
    }
  }
  canonicalJson(data);
  return data;
}

export async function jsonDigest(value: unknown) {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

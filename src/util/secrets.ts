/**
 * Secret shapes shared by the tracer (masking), the config loader (refusing inline keys)
 * and tests (NFR-7, FR-O7). The pre-commit scanner (scripts/check-secrets.mjs) keeps its own copy
 * because it must run without TypeScript.
 */

export const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{16,}/g,
  /sk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{16,}/g,
  /brk_live_[A-Za-z0-9_-]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AIza[0-9A-Za-z_-]{30,}/g,
  /hf_[A-Za-z0-9]{30,}/g,
  /xai-[A-Za-z0-9]{30,}/g,
  // EVM private key (wallet). Bare 64-hex strings are cache keys and hashes, so the 0x prefix is required.
  /\b0x[0-9a-fA-F]{64}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  // Credentials inside URLs: https://user:token@host
  /(https?:\/\/[^\s:@/]+:)[^\s@/]{8,}(?=@)/g,
];

/** Masks known secret shapes in any string. */
export function maskSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, (m: string, p1: unknown) => (typeof p1 === 'string' && p1.length < m.length ? `${p1}***` : '***'));
  }
  return out;
}

/** True when the string contains something shaped like a secret. */
export function looksLikeSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

/** Keys whose values are always masked regardless of their shape. */
export const SECRET_KEY_RE = /^(api[_-]?key|authorization|password|passwd|secret|token|access[_-]?token|private[_-]?key|x-api-key)$/i;

/** Deep copy with secrets masked (strings by shape, values by key name). */
export function maskDeep(value: unknown, depth = 0): unknown {
  if (depth > 24) return value;
  if (typeof value === 'string') return maskSecrets(value);
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k)) out[k] = v ? '***' : v;
      else out[k] = maskDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

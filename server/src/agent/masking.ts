// Secret masking (spec RNF1; plan 002, RQ-13). Applied to the data sent to the model, to agent
// transcripts and to agent logs. Patterns match known prefixes and formats only: no entropy
// heuristics, so commit hashes, UUIDs and ordinary text stay intact (plan risk R-4).

interface Rule {
  kind: string;
  pattern: RegExp;
  /** String replacement (may use $1...); defaults to [masked:<kind>]. */
  replace?: string;
}

const RULES: Rule[] = [
  // PEM private keys (RSA, EC, OPENSSH, ENCRYPTED, plain PKCS#8), whole block; unterminated = rest of text.
  {
    kind: 'private-key',
    pattern: /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----[\s\S]*?(?:-----END \1PRIVATE KEY-----|$)/g,
  },
  // GitHub tokens: classic, OAuth, user-to-server, server-to-server, refresh, fine-grained.
  { kind: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g },
  // Anthropic API keys and admin keys.
  { kind: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  // AWS access key ids (long-term and temporary).
  { kind: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  // JSON Web Tokens: header.payload.signature; header and payload are base64url JSON ("eyJ").
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // Authorization header values, with or without a scheme.
  {
    kind: 'authorization',
    pattern: /\b(authorization["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|bot)\s+)?[^\s"',;]+/gi,
    replace: '$1$2 [masked:authorization]',
  },
  // Bearer credentials outside a header (case-sensitive, long value: avoids ordinary prose).
  { kind: 'bearer', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, replace: 'Bearer [masked:bearer]' },
  // Credentials inside URLs: scheme://user:password@host or scheme://token@host.
  { kind: 'url-credentials', pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, replace: '$1[masked:url-credentials]@' },
];

export const MASK_KINDS = RULES.map((r) => r.kind);

/** Returns the text with every known secret format replaced by [masked:<kind>]. */
export function mask(text: string): string {
  let out = text;
  for (const rule of RULES) out = out.replace(rule.pattern, rule.replace ?? `[masked:${rule.kind}]`);
  return out;
}

/** Masks every string inside a JSON-like value (keys included). Returns a new value. */
export function maskDeep<T>(value: T): T {
  return walk(value, new WeakSet()) as T;
}

function walk(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return mask(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => walk(v, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[mask(k)] = walk(v, seen);
  return out;
}

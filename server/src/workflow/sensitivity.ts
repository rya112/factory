// Deterministic sensitivity rules (spec RF3, decision 17; plan 004, RQ-13). An issue is sensitive
// if ANY rule matches OR the AI flagged it. Nothing automatic ever clears it: only a human, with
// `unmark-sensitive` (audited). In doubt, sensitive (fail closed).

export interface SensitivityInput {
  labels: readonly string[];
  /** Native issue type name, when the repository uses issue types. */
  issueType: string | null;
  title: string;
  body: string;
  /** Bodies of the comments the triage read (a report can arrive in a comment). */
  comments?: readonly string[];
  /** Code areas found by the triage (relative paths). */
  areas: readonly string[];
}

export interface SensitivityResult {
  sensitive: boolean;
  reasons: string[];
}

const SENSITIVE_LABELS = new Set(['security', 'factory:sensitive']);

/** Text that cites a vulnerability, a leak, credentials or unauthorized access (English and Portuguese). */
const TEXT_RULES: { reason: string; pattern: RegExp }[] = [
  { reason: 'mentions a CVE', pattern: /\bCVE-\d{4}-\d{4,}\b/i },
  { reason: 'mentions a vulnerability', pattern: /\bvulnerab(?:le|ility|ilities|ilidade|ilidades)\b/i },
  { reason: 'mentions a leak', pattern: /\b(?:leak|leaks|leaked|leaking|vazamento|vazou|vazad[oa]s?)\b/i },
  {
    reason: 'mentions credentials',
    pattern: /\b(?:credentials?|credenciais|credencial|api[ _-]?keys?|private keys?|passwords?|senhas?)\b/i,
  },
  {
    reason: 'mentions unauthorized access',
    pattern: /\b(?:unauthori[sz]ed access|privilege escalation|acesso indevido|acesso não autorizado|escalada de privilégio)\b/i,
  },
  { reason: 'mentions security', pattern: /\b(?:security|insecure|segurança|insegur[oa])\b/i },
  { reason: 'mentions an exploit', pattern: /\b(?:exploits?|exploited|exploitable|explor(?:ar|ável|ação) (?:a |uma )?falha)\b/i },
  {
    reason: 'mentions an attack class',
    pattern:
      /\b(?:XSS|CSRF|XSRF|SSRF|RCE|XXE|IDOR|(?:sql|command|code|template|header|ldap)[ -]?injection|injeção(?: de)? \w+|path traversal|remote code execution)\b/i,
  },
  { reason: 'mentions a bypass', pattern: /\b(?:bypass(?:es|ed|ing)?|contornar|burlar)\b/i },
  {
    reason: 'mentions secrets or tokens',
    pattern: /\b(?:secrets?|segredos?|(?:access|auth|bearer|api|refresh|session|personal access)[ _-]?tokens?)\b/i,
  },
];

/** Sensitive paths of the spec: auth, crypto, session, CI, infrastructure, migrations, dependencies, personal data. */
const PATH_RULES: { reason: string; pattern: RegExp }[] = [
  {
    reason: 'touches authentication or authorization',
    pattern: /(?:^|[/._-])(?:auth|authn|authz|oauth|login|permissions?|acl|rbac)(?:$|[/._-])/i,
  },
  {
    reason: 'touches cryptography',
    pattern: /(?:^|[/._-])(?:crypto|cryptography|encrypt\w*|cipher|signing|hmac|jwt|tls|certs?)(?:$|[/._-])/i,
  },
  { reason: 'touches sessions', pattern: /(?:^|[/._-])(?:sessions?|cookies?)(?:$|[/._-])/i },
  { reason: 'touches CI workflows', pattern: /(?:^|\/)\.github\/workflows(?:\/|$)/i },
  {
    reason: 'touches infrastructure',
    pattern: /(?:^|\/)(?:Dockerfile[^/]*|docker-compose[^/]*|compose\.ya?ml|[^/]+\.tf|terraform|k8s|kubernetes|helm|infra|deploy)(?:\/|$)/i,
  },
  { reason: 'touches database migrations', pattern: /(?:^|\/)migrations?(?:\/|$)/i },
  {
    reason: 'touches dependency manifests',
    pattern:
      /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|Pipfile(?:\.lock)?|go\.(?:mod|sum)|Cargo\.(?:toml|lock)|pom\.xml|build\.gradle(?:\.kts)?|Gemfile(?:\.lock)?|composer\.(?:json|lock))$/i,
  },
  { reason: 'touches personal data', pattern: /(?:^|[/._-])(?:pii|gdpr|lgpd|personal[_-]?data|privacy)(?:$|[/._-])/i },
];

export function sensitivityRules(input: SensitivityInput): SensitivityResult {
  const reasons = new Set<string>();
  for (const l of input.labels) if (SENSITIVE_LABELS.has(l.toLowerCase())) reasons.add(`label ${l.toLowerCase()}`);
  if (input.issueType && /secur|vulnerab/i.test(input.issueType)) reasons.add('security issue type');
  const text = [input.title, input.body, ...(input.comments ?? [])].join('\n');
  for (const r of TEXT_RULES) if (r.pattern.test(text)) reasons.add(r.reason);
  for (const area of input.areas) {
    const path = area.replace(/\\/g, '/').replace(/^\.\//, '');
    for (const r of PATH_RULES) if (r.pattern.test(path)) reasons.add(r.reason);
  }
  return { sensitive: reasons.size > 0, reasons: [...reasons] };
}

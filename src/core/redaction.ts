interface RedactionRule {
  pattern: RegExp;
  replacement: string;
}

const REDACTION_RULES: readonly RedactionRule[] = [
  // Daytrace recovery keys: an agent session may print or paste one.
  {
    pattern: /\bdtk1_[A-Za-z0-9_-]{16,}/g,
    replacement: '[REDACTED_DAYTRACE_KEY]',
  },
  // GitHub fine-grained & classic tokens
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: '[REDACTED_GH_TOKEN]',
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
    replacement: '[REDACTED_GH_TOKEN]',
  },
  // OpenAI / Anthropic / generic sk- keys
  {
    pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  // AWS access key IDs
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  // JWTs (header.payload.signature)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  // URL embedded credentials (https://user:pass@host)
  {
    pattern: /\b(https?:\/\/|ssh:\/\/)([^/\s:@]+:[^/\s@]+)@/gi,
    replacement: '$1[REDACTED_CRED]@',
  },
  // Authorization headers (Bearer / Basic)
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    replacement: '$1 [REDACTED_TOKEN]',
  },
  // .env-style secret assignments (bare PASSWORD=/TOKEN=/SECRET=/API_KEY= and prefixed *_KEY=/*_TOKEN=/*_SECRET=)
  {
    pattern:
      /\b((?:[A-Z0-9_]+_)?(?:TOKEN|SECRET|API_KEY|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|KEY|PASSWORD|PASSWD)(?:_[A-Z0-9_]+)?)\s*=\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`#;]+)/g,
    replacement: '$1=[REDACTED_ENV_VALUE]',
  },
];

export function redactText(text: string): string {
  if (!text) return text;
  let out = text;
  for (const rule of REDACTION_RULES) {
    out = out.replace(rule.pattern, rule.replacement);
  }
  return out;
}

/**
 * Recursively scrubs strings inside nested plain objects and arrays (e.g., tool_call args, event refs).
 * Guards against circular references and preserves Date / RegExp instances.
 */
export function redactUnknown<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value === 'string') {
    return redactText(value) as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date || value instanceof RegExp) {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]' as T;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, seen)) as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactUnknown(v, seen);
  }
  return out as T;
}

interface RedactionRule {
  pattern: RegExp;
  replacement: string;
}

const REDACTION_RULES: readonly RedactionRule[] = [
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
  // Authorization headers (Bearer / Basic)
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    replacement: '$1 [REDACTED_TOKEN]',
  },
  // .env-style secret assignments (KEY=value, TOKEN="value", PASSWORD='value')
  {
    pattern: /\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PRIVATE_KEY|ACCESS_KEY|PASSWORD|PASSWD|AUTH_KEY)[A-Z0-9_]*)\s*=\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`#;]+)/g,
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
 * Recursively scrubs strings inside nested objects and arrays (e.g., tool_call args, event refs).
 */
export function redactUnknown<T>(value: T): T {
  if (typeof value === 'string') {
    return redactText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknown(v);
    }
    return out as T;
  }
  return value;
}

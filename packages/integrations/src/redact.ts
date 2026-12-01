// Redaction (task M01, decision A08): nothing that could be a credential or buyer data may travel in an adapter error, a log line
// or a stored `last_error`. Adapters must map provider failures to fixed codes plus a SHORT, redacted message; this helper is the
// last line of defence (the AdapterError constructor always applies it), not a licence to pass raw provider text through.
// Pure and deterministic. Idempotent: redacting redacted text changes nothing.

export const MAX_MESSAGE_LENGTH = 300

type Replacer = string | ((match: string) => string)
const RULES: readonly (readonly [RegExp, Replacer])[] = [
  // Credentials in key=value or key: value form (query strings, JSON-ish dumps, header dumps).
  [/\b(access_token|refresh_token|id_token|client_secret|authorization_code|auth_code|token|secret|password|passwd|pwd|api[_-]?key|apikey|authorization|signature|credential)(["']?)\s*[:=]\s*(\[redacted\]|"[^"]*"|'[^']*'|(?:Bearer|Basic|Digest)\s+[^\s,;&]+|[^\s,;&]+)/gi, '$1=[redacted]'],
  // Authorization header schemes.
  [/\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]'],
  // JSON web tokens.
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?/g, '[token]'],
  // URL user info, then query strings and fragments (they carry codes, states and tokens).
  [/\/\/[^/\s:@]+:[^/\s@]*@/g, '//[redacted]@'],
  [/(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/g, '$1?[redacted]'],
  // Email addresses.
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, '[email]'],
  // Long digit runs (order numbers, phone numbers, card numbers), also when grouped by spaces or dashes.
  [/\d(?:[ -]?\d){7,}/g, '[number]'],
  // Well-known secret prefixes.
  [/\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|AKIA)[-_]?[A-Za-z0-9_-]{10,}/g, '[token]'],
  // Any long opaque run of token characters that mixes letters and digits (hex, base64, ids).
  [/[A-Za-z0-9_+/=-]{24,}/g, (m: string) => (/[A-Za-z]/.test(m) && /\d/.test(m) ? '[token]' : m)],
]

/** Removes control characters, masks credentials, emails, URLs' queries and long digit runs, and bounds the length. */
export function redactText(input: string, maxLength: number = MAX_MESSAGE_LENGTH): string {
  let text = String(input).replace(/[\u0000-\u001f\u007f]+/g, ' ')
  for (const [pattern, replacement] of RULES) text = typeof replacement === 'string' ? text.replace(pattern, replacement) : text.replace(pattern, replacement)
  text = text.replace(/\s{2,}/g, ' ').trim()
  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 1))}…` : text
}

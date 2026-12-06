/**
 * Provider error messages can echo (part of) an API key: OpenAI's 401 says "Incorrect API key provided: sk-proj-…abcd".
 * Every provider error goes through redactSecrets before it is stored, logged or returned.
 */

const PATTERNS: RegExp[] = [
  /\bsk-(?:[A-Za-z0-9_*…\-]|\.(?=[A-Za-z0-9_*…\-])){4,}/g, // OpenAI and Anthropic style keys, masked (*, …) or not
  /\bBearer\s+[A-Za-z0-9._~+/=\-]{6,}/gi,
  /\bAIza[0-9A-Za-z_\-]{10,}/g, // Google API keys
  /\bpplx-[A-Za-z0-9_\-]{6,}/g, // Perplexity
  /([?&](?:key|api_key|apikey|access_token)=)[^&\s"']+/gi,
];
const MAX = 500;

/** `text` without the given secrets or anything shaped like a credential, cut to 500 characters. */
export function redactSecrets(text: string, secrets: Array<string | null | undefined> = []): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join('[redacted]');
  // the query-parameter pattern keeps its `?key=` part (group 1); for the others the second argument is the offset
  for (const re of PATTERNS) out = out.replace(re, (_m, param: unknown) => (typeof param === 'string' ? `${param}[redacted]` : '[redacted]'));
  return out.length > MAX ? `${out.slice(0, MAX - 1)}…` : out;
}

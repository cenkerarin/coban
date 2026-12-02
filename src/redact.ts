// Masks secrets in text that leaves the Mac (the Telegram bridge): a worker's screen can show an API key or a token.
// Pattern-based and deliberately greedy: a masked harmless string costs little, a leaked key a lot.
export const MASK = '‹gizli›';

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g,   // PEM block (also one cut off at the end)
  /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g,            // JWT
  /\bsk-[A-Za-z0-9_-]{16,}/g,                                            // OpenAI / Anthropic style keys
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,     // GitHub tokens
  /\bxox[bpas]-[A-Za-z0-9-]{10,}/g,                                      // Slack tokens
];
// Long base64/base64url run; only masked when it mixes digits, upper and lower case (a path or a hex sha does not).
const B64 = /[A-Za-z0-9+/_-]{41,}={0,2}/g;
const looksRandom = (s: string) => /\d/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s);

export function redact(text: string): string {
  let out = text;
  for (const re of PATTERNS) out = out.replace(re, MASK);
  return out.replace(B64, (m) => (looksRandom(m) ? MASK : m));
}

// Masks secrets in text that leaves the Mac (the Telegram bridge): a worker's screen can show an API key or a token.
// Pattern-based and deliberately greedy: a masked harmless string costs little, a leaked key a lot.
export const MASK = '‹gizli›';

// JWT: eyJ…, ≥4 chars, '.', ≥4 chars, '.', the rest. Tried only where a [A-Za-z0-9_-] run starts (left boundary), each
// run taken whole once ((?=(x+))\1 is atomic): linear, where a bare /eyJ…/ is quadratic on "eyJeyJeyJ…". The run's
// first eyJ with ≥4 chars after it is where the old pattern started; what stands before it in the run is kept, so an
// adjacent or prefixed token ("xeyJ…", "a-eyJ…") is masked exactly as before.
const JWT = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*?eyJ[A-Za-z0-9_-]{4})(?=([A-Za-z0-9_-]+))\1\.(?=[A-Za-z0-9_-]{4})(?=([A-Za-z0-9_-]+))\2\.[A-Za-z0-9_-]*/g;
const jwtMask = (_m: string, head: string) => head.slice(0, head.indexOf('eyJ')) + MASK;

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g,   // PEM block (also one cut off at the end)
  JWT,
  /\bsk-[A-Za-z0-9_-]{16,}/g,                                            // OpenAI / Anthropic style keys
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,     // GitHub tokens
  /\bxox[bpas]-[A-Za-z0-9-]{10,}/g,                                      // Slack tokens
];
// Long base64/base64url run; only masked when it mixes digits, upper and lower case (a path or a hex sha does not).
const B64 = /[A-Za-z0-9+/_-]{41,}={0,2}/g;
const looksRandom = (s: string) => /\d/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s);

export function redact(text: string): string {
  let out = text;
  for (const re of PATTERNS) out = re === JWT ? out.replace(JWT, jwtMask) : out.replace(re, MASK);
  return out.replace(B64, (m) => (looksRandom(m) ? MASK : m));
}

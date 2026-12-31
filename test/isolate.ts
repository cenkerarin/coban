import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Loaded first in every test process (npm test --import, and test/helpers.ts for a single file run): no test may reach
// the real secret store. On macOS the default backend is the login Keychain, where the real `coban/telegram-bot`
// token lives; a test coban started with a `telegram` block would read it and long-poll the real bot, and the live
// hub's bridge would get 409. COBAN_SECRETS=env with every COBAN_SECRET_* removed: readSecret finds nothing, runs no
// `security`, and child processes inherit the same. A test that needs a secret sets it itself afterwards.
for (const k of Object.keys(process.env)) if (k.startsWith('COBAN_SECRET_')) delete process.env[k];
delete process.env.COBAN_SECRETS_DIR;
process.env.COBAN_SECRETS = 'env';
// Same for the event log (src/olay.ts): a hub built in a test writes its events to a temporary directory, never ~/.coban/olay.
if (!process.env.COBAN_OLAY_DIR) process.env.COBAN_OLAY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-olay-'));

// And the night shift's state (src/gece.ts), never ~/.coban/gece.json.
if (!process.env.COBAN_GECE) process.env.COBAN_GECE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coban-gece-')), 'gece.json');

// And the weekly review's files (src/retro.ts), never ~/.coban/retro.
if (!process.env.COBAN_RETRO_DIR) process.env.COBAN_RETRO_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'coban-retro-'));

export const isolatedEnv = (env: Record<string, string | undefined>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !k.startsWith('COBAN_SECRET_') && k !== 'COBAN_SECRETS_DIR') out[k] = v;
  out.COBAN_SECRETS = 'env';
  return out;
};

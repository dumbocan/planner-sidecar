import { readFile } from 'node:fs/promises';
import { phoneId } from './ycloud.js';

// Secrets live at /run/secrets/whatsapp-sidecar/{token,phone-number-id}
// (mode 600, mounted read-only), mirroring the laia-imap-sidecar pattern.
// Env vars are only a local-dev fallback, never used in the hardened compose.

const SECRETS_DIR = process.env.WHATSAPP_SECRETS_DIR ?? '/run/secrets/whatsapp-sidecar';

function clean(value) {
  return value.trim();
}

async function readSecretFile(name) {
  try {
    return clean(await readFile(`${SECRETS_DIR}/${name}`, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    // Do not leak path or message; surface only that the secret is unreadable.
    throw new Error('whatsapp_secret_unreadable');
  }
}

export async function loadConfig(env = process.env) {
  const appSecret = await readSecretFile('app-secret') ?? env.WHATSAPP_APP_SECRET ?? null;
  const verifyToken = await readSecretFile('verify-token') ?? env.WHATSAPP_VERIFY_TOKEN ?? null;
  const wabaId = env.YCLOUD_WABA_ID;
  const businessNumber = phoneId(env.YCLOUD_BUSINESS_NUMBER);
  const secret = /^\d+$/.test(wabaId ?? '') && businessNumber
    ? await readSecretFile('ycloud-signing-secret') ?? env.YCLOUD_SIGNING_SECRET
    : null;
  return { appSecret, verifyToken, ycloud: secret ? { secret, wabaId, businessNumber } : null };
}

export function configIsUsable(config) {
  return Boolean(config.token && config.phoneNumberId);
}

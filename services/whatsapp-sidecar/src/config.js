import { readFile } from 'node:fs/promises';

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
  const token = await readSecretFile('token') ?? env.WHATSAPP_TOKEN ?? null;
  const phoneNumberId = await readSecretFile('phone-number-id') ?? env.WHATSAPP_PHONE_NUMBER_ID ?? null;
  const appSecret = await readSecretFile('app-secret') ?? env.WHATSAPP_APP_SECRET ?? null;
  const verifyToken = await readSecretFile('verify-token') ?? env.WHATSAPP_VERIFY_TOKEN ?? null;
  const apiVersion = clean(env.WHATSAPP_API_VERSION ?? 'v21.0').replace(/^v/, 'v');
  if (!apiVersion.match(/^v\d+\.\d+$/)) throw new Error('invalid_whatsapp_api_version');
  return { token, phoneNumberId, appSecret, verifyToken, apiVersion };
}

export function configIsUsable(config) {
  return Boolean(config.token && config.phoneNumberId);
}

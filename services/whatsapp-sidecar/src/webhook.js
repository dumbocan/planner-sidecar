// Meta webhook receiver (Coexistence): GET challenge verification and POST
// event ingestion. Zero new npm deps: challenge compares a timing-safe
// equality, signature verification computes HMAC-SHA256 over the raw body
// with APP_SECRET and compares it to X-Hub-Signature-256.
// Fail-closed: without configured verify-token/app-secret, GET → 403 and
// POST → 401, mirroring the sidecar's fail-closed posture (spec S4/S6/S7).

import { createHmac, timingSafeEqual } from 'node:crypto';

const WEBHOOK_PATH = '/webhook';

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// GET /webhook?hub.mode=subscribe&hub.verify_token=<T>&hub.challenge=<C>
// Echo hub.challenge only when hub.verify_token matches VERIFY_TOKEN;
// otherwise 403 (spec S6, Meta's exact contract).
export function handleWebhookVerification({ url, verifyToken }) {
  const hubMode = url.searchParams.get('hub.mode');
  const hubToken = url.searchParams.get('hub.verify_token');
  const hubChallenge = url.searchParams.get('hub.challenge');
  const modeOk = hubMode === 'subscribe';
  const tokenOk = typeof verifyToken === 'string' && verifyToken.length > 0 &&
    typeof hubToken === 'string' && safeEqualHex(hubToken, verifyToken);
  if (!modeOk || !tokenOk || typeof hubChallenge !== 'string' || hubChallenge.length === 0) {
    return { status: 403, body: 'forbidden' };
  }
  return { status: 200, body: hubChallenge };
}

// POST /webhook: HMAC-SHA256 over the raw body with APP_SECRET, compared to
// X-Hub-Signature-256 ("sha256=<hex>"). Mismatch → 401 (spec S7).
export function verifyWebhookSignature({ rawBody, signatureHeader, appSecret }) {
  if (typeof appSecret !== 'string' || appSecret.length === 0) return false;
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) return false;
  const provided = signatureHeader.slice('sha256='.length).trim();
  const expected = createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return safeEqualHex(provided, expected);
}

export function webhookPath() {
  return WEBHOOK_PATH;
}

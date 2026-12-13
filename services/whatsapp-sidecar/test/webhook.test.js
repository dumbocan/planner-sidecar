import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  handleWebhookVerification,
  verifyWebhookSignature,
} from '../src/webhook.js';

const VERIFY_TOKEN = 'verify-token-0123456789abcdef0123456789';

function url({ mode = 'subscribe', token = VERIFY_TOKEN, challenge = '1234' } = {}) {
  const params = new URLSearchParams();
  if (mode !== null) params.set('hub.mode', mode);
  if (token !== null) params.set('hub.verify_token', token);
  if (challenge !== null) params.set('hub.challenge', challenge);
  return new URL(`https://sidecar/webhook?${params}`);
}

test('GET /webhook echoes hub.challenge on exact verify token', () => {
  const res = handleWebhookVerification({ url: url(), verifyToken: VERIFY_TOKEN });
  assert.equal(res.status, 200);
  assert.equal(res.body, '1234');
});

test('GET /webhook returns 403 on wrong or missing token, and bad mode', () => {
  assert.equal(handleWebhookVerification({ url: url({ token: 'wrong' }), verifyToken: VERIFY_TOKEN }).status, 403);
  assert.equal(handleWebhookVerification({ url: url({ token: null }), verifyToken: VERIFY_TOKEN }).status, 403);
  // Fail-closed: unconfigured verify token rejects everything.
  assert.equal(handleWebhookVerification({ url: url(), verifyToken: null }).status, 403);
  assert.equal(handleWebhookVerification({ url: url({ mode: 'dench' }), verifyToken: VERIFY_TOKEN }).status, 403);
  assert.equal(handleWebhookVerification({ url: url({ challenge: '' }), verifyToken: VERIFY_TOKEN }).status, 403);
});

function sign(body, secret = 'app-secret-0123456789abcdef012345') {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

test('POST /webhook signature accepts valid HMAC-SHA256', () => {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
  assert.equal(verifyWebhookSignature({ rawBody: body, signatureHeader: sign(body), appSecret: 'app-secret-0123456789abcdef012345' }), true);
});

test('POST /webhook signature rejects tampered body, wrong secret, missing/malformed header, unconfigured secret', () => {
  const body = '{"object":"whatsapp_business_account"}';
  const tampered = '{"object":"attacker"}';
  assert.equal(verifyWebhookSignature({ rawBody: tampered, signatureHeader: sign(body), appSecret: 'app-secret-0123456789abcdef012345' }), false);
  assert.equal(verifyWebhookSignature({ rawBody: body, signatureHeader: sign(body, 'other-secret-0123456789abcdef01234567'), appSecret: 'app-secret-0123456789abcdef012345' }), false);
  assert.equal(verifyWebhookSignature({ rawBody: body, signatureHeader: null, appSecret: 'app-secret-0123456789abcdef012345' }), false);
  assert.equal(verifyWebhookSignature({ rawBody: body, signatureHeader: 'md5=deadbeef', appSecret: 'app-secret-0123456789abcdef012345' }), false);
  assert.equal(verifyWebhookSignature({ rawBody: body, signatureHeader: sign(body), appSecret: null }), false);
});

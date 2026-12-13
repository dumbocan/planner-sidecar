import test from 'node:test';
import assert from 'node:assert/strict';
import { createWhatsAppClient, WhatsAppApiError } from '../src/whatsapp-client.js';

const config = { token: 'test-token', phoneNumberId: '123456789', apiVersion: 'v21.0' };

function fetchStub(status, body) {
  return async (url, init) => ({
    ok: status < 400,
    status,
    json: async () => body,
    url,
    init,
  });
}

test('sendText posts a Cloud API text message and returns the message id', async () => {
  let captured;
  const client = createWhatsAppClient({
    config,
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.XYZ' }] }) };
    },
  });
  const out = await client.sendText({ to: '5491100000000', text: 'hola' });
  assert.equal(out.messageId, 'wamid.XYZ');
  assert.equal(out.to, '+5491100000000');
  assert.equal(out.status, 'sent');
  assert.ok(captured.url.includes('/v21.0/123456789/messages'));
  const payload = JSON.parse(captured.init.body);
  assert.equal(payload.messaging_product, 'whatsapp');
  assert.equal(payload.type, 'text');
  assert.equal(payload.text.body, 'hola');
  assert.equal(payload.text.preview_url, false);
  assert.equal(captured.init.headers.Authorization, 'Bearer test-token');
});

test('sendText rejects oversized and malformed input without calling the API', async () => {
  let calls = 0;
  const client = createWhatsAppClient({ config, fetchImpl: async () => { calls += 1; throw new Error('should not fetch'); } });
  await assert.rejects(() => client.sendText({ to: '5491100000000', text: 'x'.repeat(4097) }), /invalid_text/);
  await assert.rejects(() => client.sendText({ to: '+5491100000000', text: 'hola' }), /invalid_recipient/);
  await assert.rejects(() => client.sendText({ to: 'abc', text: 'hola' }), /invalid_recipient/);
  assert.equal(calls, 0);
});

test('sendText maps API errors without leaking the response body', async () => {
  const client = createWhatsAppClient({ config, fetchImpl: fetchStub(429, { error: { code: 130429, type: 'RATE_LIMIT' } }) });
  await assert.rejects(() => client.sendText({ to: '5491100000000', text: 'hola' }), (error) => {
    assert.ok(error instanceof WhatsAppApiError);
    assert.equal(error.status, 429);
    assert.equal(error.apiCode, 130429);
    assert.equal(error.apiType, 'RATE_LIMIT');
    return true;
  });
});

test('sendText refuses to run without config', async () => {
  const client = createWhatsAppClient({ config: { token: null, phoneNumberId: null, apiVersion: 'v21.0' }, fetchImpl: async () => { throw new Error('should not fetch'); } });
  await assert.rejects(() => client.sendText({ to: '5491100000000', text: 'hola' }), /config_missing/);
});

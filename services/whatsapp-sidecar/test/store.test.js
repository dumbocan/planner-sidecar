import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openStore } from '../src/store.js';
import { processWebhookPayload } from '../src/process.js';

function tempStore() {
  return openStore(join(mkdtempSync(join(tmpdir(), 'wa-store-')), 'test.db'));
}

test('store persists inbound message, echo and status update', () => {
  const store = tempStore();
  processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ from: '34612345678', id: 'wamid.in1', timestamp: '1234567890', type: 'text', text: { body: 'Hola' } }] } }] }],
  }, store);
  processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'smb_message_echoes', value: { message_echoes: [{ from: '15550783881', to: '34612345678', id: 'wamid.echo1', timestamp: '1234567891', type: 'text', text: { body: 'Yo contesto desde la app' } }] } }] }],
  }, store);

  const rows = store.db.prepare('SELECT * FROM messages ORDER BY message_id').all();
  assert.equal(rows.length, 2);
  const inbound = rows.find((r) => r.message_id === 'wamid.in1');
  assert.equal(inbound.direction, 'in');
  assert.equal(inbound.origin, 'customer');
  assert.equal(inbound.text, 'Hola');
  assert.equal(inbound.conversation_id, '34612345678');
  const echo = rows.find((r) => r.message_id === 'wamid.echo1');
  assert.equal(echo.direction, 'out');
  assert.equal(echo.origin, 'app');
  assert.equal(echo.conversation_id, '34612345678');
  assert.equal(echo.text, 'Yo contesto desde la app');

  processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.in1', status: 'read' }] } }] }],
  }, store);
  assert.equal(store.db.prepare("SELECT status FROM messages WHERE message_id = 'wamid.in1'").get().status, 'read');
});

test('payloads tolerate history sync, media ids, duplicates and junk without crashing', () => {
  const store = tempStore();
  // History sync shape: no messages/echoes/statuses fields.
  assert.equal(processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { history_sync: { stage: 'INIT' } } }] }],
  }, store), 0);
  // Media message: media id captured.
  processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ from: '1', id: 'wamid.m1', type: 'image', image: { id: 'media-1' } }] } }] }],
  }, store);
  assert.equal(store.db.prepare("SELECT media_id FROM messages WHERE message_id = 'wamid.m1'").get().media_id, 'media-1');
  // Duplicate insert is a no-op.
  assert.equal(processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ from: '1', id: 'wamid.m1', type: 'image' }] } }] }],
  }, store), 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1);
  // Garbage payloads return without throwing.
  assert.equal(processWebhookPayload(null, store), 0);
  assert.equal(processWebhookPayload({ object: 'other' }, store), 0);
});

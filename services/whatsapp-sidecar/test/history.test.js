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

const BUSINESS = '15550783881';
const PEER = '16505551234';

function historyPayload(messages, extra = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [{
      changes: [{
        field: 'history',
        value: {
          metadata: { display_phone_number: BUSINESS },
          ...extra,
          history: [{ threads: [{ id: PEER, messages }] }],
        },
      }],
    }],
  };
}

test('history messages stored with direction from metadata side', () => {
  const store = tempStore();
  // A message the business SENT in the past: from = business number → out/app.
  // A message a customer sent: from = customer wa_id → in/customer.
  const saved = processWebhookPayload(historyPayload([
    { from: BUSINESS, id: 'wamid.h1', timestamp: '1690000000', type: 'text', text: { body: 'yo mande' } },
    { from: PEER, id: 'wamid.h2', timestamp: '1690000100', type: 'text', text: { body: 'cliente mando' } },
  ]), store);
  assert.equal(saved, 2);
  const rows = store.db.prepare('SELECT * FROM messages ORDER BY message_id').all();
  const out = rows.find((r) => r.message_id === 'wamid.h1');
  const inc = rows.find((r) => r.message_id === 'wamid.h2');
  assert.equal(out.direction, 'out');
  assert.equal(out.origin, 'app');
  assert.equal(out.conversation_id, PEER);
  assert.equal(inc.direction, 'in');
  assert.equal(inc.origin, 'customer');
  assert.equal(inc.conversation_id, PEER);
});

test('history chunks with or without messages are tolerated', () => {
  const store = tempStore();
  assert.equal(processWebhookPayload(historyPayload([]), store), 0);
  assert.equal(processWebhookPayload(historyPayload([
    { from: BUSINESS, id: 'wamid.h3', type: 'text', text: { body: 'x' } },
  ]), store), 1);
  assert.equal(processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { history: { stage: 'INIT' } } }] }],
  }, store), 0); // non-array history object: ignored, no crash
});

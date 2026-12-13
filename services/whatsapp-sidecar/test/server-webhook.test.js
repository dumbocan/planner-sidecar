import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

const VERIFY_TOKEN = 'it-verify-0123456789abcdef0123456789';
const APP_SECRET = 'it-app-secret-0123456789abcdef012345';
const dbDir = mkdtempSync(join(tmpdir(), 'wa-server-'));
const dbPath = join(dbDir, 'whatsapp.db');

process.env.PORT = '0'; // ask OS for a free port... but we need to know it
const port = 18791; // dedicated test port
const base = `http://127.0.0.1:${port}`;

const child = spawn(process.execPath, ['src/server.js'], {
  env: {
    ...process.env,
    PORT: String(port),
    WHATSAPP_DB_PATH: dbPath,
    WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
    WHATSAPP_APP_SECRET: APP_SECRET,
    WHATSAPP_SECRETS_DIR: join(dbDir, 'no-secrets'),
  },
  stdio: 'ignore',
});
after(() => { child.kill(); });

async function waitHealthy() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail('server did not become healthy');
}

function sign(body) {
  return `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
}

const inboundPayload = JSON.stringify({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ value: { messages: [{ from: '34612345678', id: 'wamid.it1', timestamp: '1234567890', type: 'text', text: { body: 'Hola desde el test' } }] } }] }],
});

test('webhook endpoints end-to-end: challenge, signature, rejection, persistence', async () => {
  await waitHealthy();
  // Challenge echo on exact token.
  const challenge = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1234`);
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), '1234');
  // Wrong token → 403.
  assert.equal((await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1234`)).status, 403);
  // Unsigned POST → 401 (fail-closed).
  assert.equal((await fetch(`${base}/webhook`, { method: 'POST', body: inboundPayload, headers: { 'content-type': 'application/json' } })).status, 401);
  // Signed POST → 200 fast, then stored asynchronously.
  const ok = await fetch(`${base}/webhook`, { method: 'POST', body: inboundPayload, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(inboundPayload) } });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'EVENT_RECEIVED');
  // Healthz still fine.
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  // The message reaches the store (processing happens after the response).
  for (let i = 0; i < 20; i += 1) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT direction, origin, text FROM messages WHERE message_id = 'wamid.it1'").get();
    db.close();
    if (row) {
      assert.equal(row.direction, 'in');
      assert.equal(row.origin, 'customer');
      assert.equal(row.text, 'Hola desde el test');
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail('message was not persisted');
});

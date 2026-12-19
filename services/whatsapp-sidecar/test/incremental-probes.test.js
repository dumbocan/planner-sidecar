import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { openStore } from '../src/store.js';
import { processWebhookPayload } from '../src/process.js';

const T0 = 1700000000;
const PEER = '12025550141';
const dir = mkdtempSync(join(tmpdir(), 'wa-probes-'));
const children = [];
after(() => { for (const child of children) child.kill(); });
const addLive = (store, id, ts = T0 + 1) => assert.equal(store.saveMessage({
  messageId: id, waId: PEER, direction: 'in', origin: 'customer',
  timestamp: ts, type: 'text', text: `Synthetic ${id}`, conversationId: PEER, status: 'received',
}), true);
const hash = (p) => existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'missing';

test('S1/S2 legacy baseline hides 60 history rows and surfaces one future or late message', () => {
  const dbFile = join(dir, 'legacy.db');
  const legacy = new DatabaseSync(dbFile);
  legacy.exec(`CREATE TABLE messages (message_id TEXT PRIMARY KEY, wa_id TEXT,
    direction TEXT NOT NULL CHECK (direction IN ('in','out')),
    origin TEXT NOT NULL CHECK (origin IN ('customer','app','api')),
    timestamp INTEGER, type TEXT, text TEXT, media_id TEXT, conversation_id TEXT, status TEXT)`);
  const ins = legacy.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < 60; i += 1) ins.run(`wamid.old${i}`, PEER, 'in', 'customer', T0 + i, 'text', `Old ${i}`, null, PEER, 'received');
  legacy.close();
  const store = openStore(dbFile);
  assert.deepEqual(store.readNewMessages({ limit: 50 }), { messages: [], lastSeq: null });
  addLive(store, 'wamid.new1', T0 - 123456);
  assert.deepEqual(store.readNewMessages({ limit: 50 }).messages.map((m) => m.message_id), ['wamid.new1']);
  assert.equal(store.ackMessages(1).ok, true);
  addLive(store, 'wamid.late', T0 - 999999);
  assert.deepEqual(store.readNewMessages({ limit: 50 }).messages.map((m) => m.message_id), ['wamid.late']);
  store.db.close();
});

test('S2 Meta history after baseline is stored but never incremental', () => {
  const store = openStore(join(dir, 'history.db'));
  addLive(store, 'wamid.live1', T0 + 10);
  assert.equal(store.ackMessages(store.readNewMessages({ limit: 20 }).lastSeq).ok, true);
  const payload = {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'history', value: {
      metadata: { display_phone_number: '12025550142' },
      history: [{ threads: [{ id: PEER, messages: [
        { from: PEER, id: 'wamid.hist', timestamp: String(T0), type: 'text', text: { body: 'Old history' } },
      ] }] }],
    } }] }],
  };
  processWebhookPayload(payload, store);
  assert.deepEqual(store.readNewMessages({ limit: 50 }), { messages: [], lastSeq: null });
  assert.deepEqual(store.listMessages({ conversationId: PEER, limit: 50 }).map((m) => m.message_id).sort(), ['wamid.hist', 'wamid.live1']);
  store.db.close();
});

test('S3 forged acks rejected without touching stored bytes; paging/restart survive without loss', () => {
  const dbFile = join(dir, 'forged.db');
  let store = openStore(dbFile);
  addLive(store, 'wamid.f1'); addLive(store, 'wamid.f2');
  const before = { db: hash(dbFile), wal: hash(`${dbFile}-wal`) };
  assert.deepEqual(store.ackMessages(1), { ok: false, reason: 'unread' });
  assert.deepEqual(store.ackMessages(2), { ok: false, reason: 'unread' });
  assert.deepEqual(store.ackMessages(3), { ok: false, reason: 'ahead' });
  assert.deepEqual({ db: hash(dbFile), wal: hash(`${dbFile}-wal`) }, before);
  assert.deepEqual(store.readNewMessages({ limit: 1 }).messages.map((m) => m.message_id), ['wamid.f1']);
  assert.deepEqual(store.ackMessages(2), { ok: false, reason: 'unread' });
  assert.equal(store.ackMessages(1).ok, true);
  store.db.close();
  store = openStore(dbFile);
  assert.deepEqual(store.readNewMessages({ limit: 1 }).messages.map((m) => m.message_id), ['wamid.f2']);
  assert.equal(store.ackMessages(2).ok, true);
  assert.deepEqual(store.ackMessages(1), { ok: true, ackedSeq: 2 });
  store.db.close();
});

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

test('S3 MCP ack rejects malformed boundary cursors', async () => {
  const port = await freePort();
  const mcpPort = await freePort();
  const child = spawn(process.execPath, ['src/server.js'], {
    env: { ...process.env, PORT: String(port), MCP_PORT: String(mcpPort), WHATSAPP_DB_PATH: join(dir, 'mcp.db'),
      WHATSAPP_SECRETS_DIR: join(dir, 'no-secrets'), WHATSAPP_VERIFY_TOKEN: 'synthetic-token', WHATSAPP_APP_SECRET: 'synthetic-secret' },
    stdio: 'ignore',
  });
  children.push(child);
  for (const base of [`http://127.0.0.1:${port}`, `http://127.0.0.1:${mcpPort}`]) {
    for (let i = 0; i < 60; i += 1) {
      try { if ((await fetch(`${base}/__ready`)).status === 404) break; } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const enc = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  for (const cursor of ['not-a-cursor', enc({ s: 0 }), enc({ s: -1 }), enc({ s: 1.5 }), enc({ s: '1' }), enc({})]) {
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whatsapp_ack_messages', arguments: { cursor } } }),
    });
    const line = (await res.text()).split('\n').find((l) => l.startsWith('data:'));
    const result = JSON.parse(line.slice(5).trim()).result;
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, 'Invalid cursor.');
  }
});

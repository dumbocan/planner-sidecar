import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

// Generate disposable credentials for the isolated child servers.
const VERIFY_TOKEN = randomBytes(24).toString('hex');
const APP_SECRET = randomBytes(32).toString('hex');
const PEER = '12025550141';
const BUSINESS = '12025550142';
const T0 = 1700000000;
const EMPTY_MEDIA_FIELDS = {
  transcript: null, transcript_status: null, attachment_path: null, attachment_status: null, original_name: null,
};

const children = [];
const dirs = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'wa-incremental-'));
  dirs.push(dir);
  return dir;
}

function boot({ port, mcpPort, dbFile, secrets = true, extraEnv = {} }) {
  const output = [];
  const child = spawn(process.execPath, ['src/server.js'], {
    env: {
      ...process.env,
      PORT: String(port),
      MCP_PORT: String(mcpPort),
      WHATSAPP_DB_PATH: dbFile,
      WHATSAPP_SECRETS_DIR: join(tempDir(), 'no-secrets'),
      ...(secrets ? { WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN, WHATSAPP_APP_SECRET: APP_SECRET } : {}),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => output.push(String(chunk)));
  child.stderr.on('data', (chunk) => output.push(String(chunk)));
  children.push({ child, output });
  return { output, publicBase: `http://127.0.0.1:${port}`, mcpBase: `http://127.0.0.1:${mcpPort}`, dbFile };
}

after(() => {
  for (const { child } of children) child.kill();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function ready({ publicBase, mcpBase, output }) {
  for (const base of [publicBase, mcpBase]) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        if ((await fetch(`${base}/__ready`)).status === 404) break;
      } catch { /* not up yet */ }
      if (attempt === 49) assert.fail(`no listener on ${base}\n${output.join('')}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

function sign(body) {
  return `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
}

async function rpc({ mcpBase }, method, params, id = 1) {
  const response = await fetch(`${mcpBase}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }),
  });
  const raw = await response.text();
  const dataLine = raw.split('\n').find((line) => line.startsWith('data:'));
  return { status: response.status, raw, body: dataLine ? JSON.parse(dataLine.slice(5).trim()) : null };
}

async function callTool(sidecar, name, args = {}) {
  const response = await rpc(sidecar, 'tools/call', { name, arguments: args });
  const result = response.body.result ?? {};
  const text = result.content?.[0]?.text;
  return {
    status: response.status,
    error: response.body.error,
    isError: result.isError === true,
    text,
    payload: text && !result.isError ? JSON.parse(text) : null,
  };
}

async function postMeta(sidecar, messages, extraChanges = []) {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      changes: [
        { field: 'messages', value: { messages } },
        ...extraChanges,
      ],
    }],
  });
  const response = await fetch(`${sidecar.publicBase}/webhook`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'EVENT_RECEIVED');
}

function metaMessage(id, timestamp, text = `Synthetic ${id}`) {
  return { from: PEER, id, timestamp: String(timestamp), type: 'text', text: { body: text } };
}

async function waitForRead(sidecar, predicate, args = {}) {
  let result;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    result = await callTool(sidecar, 'whatsapp_read_new_messages', args);
    if (result.isError === false && predicate(result.payload)) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`incremental read never matched: ${JSON.stringify(result)}`);
}

function createLegacyMessagesDb(dbFile) {
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE messages (
      message_id      TEXT PRIMARY KEY,
      wa_id           TEXT,
      direction       TEXT NOT NULL CHECK (direction IN ('in','out')),
      origin          TEXT NOT NULL CHECK (origin IN ('customer','app','api')),
      timestamp       INTEGER,
      type            TEXT,
      text            TEXT,
      media_id        TEXT,
      conversation_id TEXT,
      status          TEXT
    );
  `);
  const insert = db.prepare(`
    INSERT INTO messages (message_id, wa_id, direction, origin, timestamp, type, text, media_id, conversation_id, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run('wamid.old1', PEER, 'in', 'customer', T0, 'text', 'Old history one', null, PEER, 'received');
  insert.run('wamid.old2', BUSINESS, 'out', 'app', T0 + 10, 'text', 'Old history reply', null, PEER, 'delivered');
  db.close();
}

test('incremental retrieval starts at future messages only and preserves existing history API', async () => {
  const dir = tempDir();
  const dbFile = join(dir, 'legacy.db');
  createLegacyMessagesDb(dbFile);
  const sidecar = boot({ port: 18921, mcpPort: 18922, dbFile });
  await ready(sidecar);

  // Legacy history remains readable through the existing history tool.
  const history = await callTool(sidecar, 'whatsapp_list_messages', { conversation_id: PEER });
  assert.equal(history.isError, false);
  assert.deepEqual(history.payload.messages.map((message) => message.message_id), ['wamid.old2', 'wamid.old1']);

  // First startup does not expose or acknowledge old history.
  const initial = await callTool(sidecar, 'whatsapp_read_new_messages');
  assert.equal(initial.isError, false);
  assert.deepEqual(initial.payload, { messages: [], cursor: null });

  // A single future message returns only that message, not the old page.
  await postMeta(sidecar, [metaMessage('wamid.new1', T0 + 100)]);
  const fresh = await waitForRead(sidecar, (payload) => payload.messages?.length > 0);
  assert.equal(fresh.isError, false);
  assert.deepEqual(fresh.payload.messages, [{
    message_id: 'wamid.new1', conversation_id: PEER, direction: 'in', origin: 'customer',
    timestamp: T0 + 100, type: 'text', text: 'Synthetic wamid.new1', status: 'received',
    ...EMPTY_MEDIA_FIELDS,
  }]);
  assert.equal(typeof fresh.payload.cursor, 'string');

  // Duplicate ingestion never creates a second incremental item.
  const duplicate = await callTool(sidecar, 'whatsapp_ack_messages', { cursor: fresh.payload.cursor });
  assert.equal(duplicate.isError, false);
  await postMeta(sidecar, [metaMessage('wamid.new1', T0 + 100, 'Duplicate body must not replace')]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual((await callTool(sidecar, 'whatsapp_read_new_messages')).payload, { messages: [], cursor: null });

  // Old history stays untouched and still readable; ack did not mark WhatsApp status.
  const db = new DatabaseSync(dbFile, { readOnly: true });
  assert.equal(db.prepare("SELECT status FROM messages WHERE message_id = 'wamid.new1'").get().status, 'received');
  assert.equal(db.prepare("SELECT status FROM messages WHERE message_id = 'wamid.old2'").get().status, 'delivered');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE message_id = 'wamid.new1'").get().n, 1);
  db.close();
  const historyAfter = await callTool(sidecar, 'whatsapp_list_messages', { conversation_id: PEER });
  assert.deepEqual(historyAfter.payload.messages.map((message) => message.message_id), ['wamid.new1', 'wamid.old2', 'wamid.old1']);
});

test('incremental read is at-least-once until explicit ack and ack never skips arrivals', async () => {
  const sidecar = boot({ port: 18923, mcpPort: 18924, dbFile: join(tempDir(), 'ack.db') });
  await ready(sidecar);

  await postMeta(sidecar, [
    metaMessage('wamid.a1', T0 + 1),
    metaMessage('wamid.a2', T0 + 2),
    metaMessage('wamid.a3', T0 + 3),
  ]);
  const first = await waitForRead(sidecar, (payload) => payload.messages?.length === 3);
  const originalCursor = first.payload.cursor;
  assert.deepEqual(first.payload.messages.map((message) => message.message_id), ['wamid.a1', 'wamid.a2', 'wamid.a3']);

  // Reading again before ack returns the same rows (no implicit advance).
  const repeated = await callTool(sidecar, 'whatsapp_read_new_messages');
  assert.deepEqual(repeated.payload, first.payload);

  // A message arriving after the page read is not skipped by acking the old cursor.
  await postMeta(sidecar, [metaMessage('wamid.a4', T0 + 4)]);
  const more = await waitForRead(sidecar, (payload) => payload.messages?.length === 4);
  const pageBeforeAck = more.payload.messages.slice(0, 3);
  assert.deepEqual(pageBeforeAck.map((message) => message.message_id), ['wamid.a1', 'wamid.a2', 'wamid.a3']);

  const acked = await callTool(sidecar, 'whatsapp_ack_messages', { cursor: originalCursor });
  assert.equal(acked.isError, false);
  assert.equal(typeof acked.payload.cursor, 'string');

  // Only the not-yet-acked arrival remains.
  const afterAck = await callTool(sidecar, 'whatsapp_read_new_messages');
  assert.deepEqual(afterAck.payload.messages.map((message) => message.message_id), ['wamid.a4']);
  const secondCursor = afterAck.payload.cursor;
  assert.notEqual(secondCursor, originalCursor);

  // Ack the second cursor, then prove older ack is idempotent and never regresses.
  await callTool(sidecar, 'whatsapp_ack_messages', { cursor: secondCursor });
  const staleAck = await callTool(sidecar, 'whatsapp_ack_messages', { cursor: originalCursor });
  assert.equal(staleAck.isError, false);
  assert.equal(staleAck.payload.cursor, secondCursor);
  assert.deepEqual((await callTool(sidecar, 'whatsapp_read_new_messages')).payload, { messages: [], cursor: null });

  // Limit pages oldest-first without losing rows across ack boundaries.
  await postMeta(sidecar, [
    metaMessage('wamid.p1', T0 + 11),
    metaMessage('wamid.p2', T0 + 12),
    metaMessage('wamid.p3', T0 + 13),
  ]);
  const paged = await waitForRead(sidecar, (payload) => payload.messages?.length === 2, { limit: 2 });
  assert.deepEqual(paged.payload.messages.map((message) => message.message_id), ['wamid.p1', 'wamid.p2']);
  assert.deepEqual((await callTool(sidecar, 'whatsapp_read_new_messages', { limit: 2 })).payload, paged.payload);
  await callTool(sidecar, 'whatsapp_ack_messages', { cursor: paged.payload.cursor });
  const rest = await callTool(sidecar, 'whatsapp_read_new_messages', { limit: 2 });
  assert.deepEqual(rest.payload.messages.map((message) => message.message_id), ['wamid.p3']);

  // Ack does not touch message status.
  const db = new DatabaseSync(sidecar.dbFile, { readOnly: true });
  assert.deepEqual(
    db.prepare("SELECT DISTINCT status FROM messages WHERE message_id LIKE 'wamid.%'").all().map((row) => row.status),
    ['received'],
  );
  db.close();
});

test('late provider timestamps and duplicates are ordered by ingestion without loss', async () => {
  const sidecar = boot({ port: 18925, mcpPort: 18926, dbFile: join(tempDir(), 'late.db') });
  await ready(sidecar);

  await postMeta(sidecar, [metaMessage('wamid.late1', T0 + 5000)]);
  const first = await waitForRead(sidecar, (payload) => payload.messages?.length === 1);
  assert.equal(first.payload.messages[0].message_id, 'wamid.late1');
  await callTool(sidecar, 'whatsapp_ack_messages', { cursor: first.payload.cursor });

  // A message whose provider timestamp is older than the acked one still arrives.
  await postMeta(sidecar, [metaMessage('wamid.late2', T0 + 1)]);
  const late = await waitForRead(sidecar, (payload) => payload.messages?.length === 1);
  assert.equal(late.payload.messages[0].message_id, 'wamid.late2');
  await callTool(sidecar, 'whatsapp_ack_messages', { cursor: late.payload.cursor });

  // Duplicate delivery of the late message creates no new incremental row.
  await postMeta(sidecar, [metaMessage('wamid.late2', T0 + 1)]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual((await callTool(sidecar, 'whatsapp_read_new_messages')).payload, { messages: [], cursor: null });

  // Existing history API still orders by provider timestamp (newest first).
  const history = await callTool(sidecar, 'whatsapp_list_messages', { conversation_id: PEER });
  assert.deepEqual(history.payload.messages.map((message) => message.message_id), ['wamid.late1', 'wamid.late2']);
});

const Y_SECRET = randomBytes(32).toString('hex');
const Y_ACCOUNT = '123456789';
const Y_IN = 'whatsapp.inbound_message.received';
const Y_HISTORY = 'whatsapp.smb.history';
const ycloud = {
  YCLOUD_SIGNING_SECRET: Y_SECRET,
  YCLOUD_WABA_ID: Y_ACCOUNT,
  YCLOUD_BUSINESS_NUMBER: BUSINESS,
};

function yEvent(type, id) {
  return { type, apiVersion: 'v2', whatsappInboundMessage: {
    wabaId: Y_ACCOUNT, wamid: `wamid.${id}`, type: 'text',
    from: `+${PEER}`, to: BUSINESS,
    sendTime: new Date((T0 + Number(id.replace(/\D/g, '') || 1)) * 1000).toISOString(),
    text: { body: `Synthetic ${id}` },
  } };
}

async function yPost(sidecar, event) {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', Y_SECRET).update(`${t}.${body}`).digest('hex');
  const response = await fetch(`${sidecar.publicBase}/webhook/ycloud`, {
    method: 'POST', body, headers: { 'YCloud-Signature': `t=${t},s=${signature}` },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'EVENT_RECEIVED');
}

test('historical sync received after baseline is stored but not incremental future', async () => {
  const meta = boot({ port: 18933, mcpPort: 18934, dbFile: join(tempDir(), 'meta-history.db') });
  await ready(meta);
  const historyChange = {
    field: 'history',
    value: {
      metadata: { display_phone_number: BUSINESS },
      history: [{ threads: [{ id: PEER, messages: [
        { from: PEER, id: 'wamid.meta-hist', timestamp: String(T0), type: 'text', text: { body: 'Meta old history' } },
      ] }] }],
    },
  };
  await postMeta(meta, [], [historyChange]);
  let metaHistory;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    metaHistory = await callTool(meta, 'whatsapp_list_messages', { conversation_id: PEER });
    if (metaHistory.payload.messages.length === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(metaHistory.payload.messages.map((message) => message.message_id), ['wamid.meta-hist']);
  assert.deepEqual((await callTool(meta, 'whatsapp_read_new_messages')).payload, { messages: [], cursor: null });

  const yc = boot({ port: 18935, mcpPort: 18936, dbFile: join(tempDir(), 'ycl-history.db'), extraEnv: ycloud });
  await ready(yc);
  await yPost(yc, yEvent(Y_HISTORY, 'yhist1'));
  const yHistory = await callTool(yc, 'whatsapp_list_messages', { conversation_id: PEER });
  assert.deepEqual(yHistory.payload.messages.map((message) => message.message_id), ['wamid.yhist1']);
  assert.deepEqual((await callTool(yc, 'whatsapp_read_new_messages')).payload, { messages: [], cursor: null });
});

test('ack rejects forged in-range cursors that would skip unread messages', async () => {
  const sidecar = boot({ port: 18937, mcpPort: 18938, dbFile: join(tempDir(), 'forged.db') });
  await ready(sidecar);
  await postMeta(sidecar, [
    metaMessage('wamid.f1', T0 + 1),
    metaMessage('wamid.f2', T0 + 2),
  ]);
  const earliest = Buffer.from(JSON.stringify({ s: 1 }), 'utf8').toString('base64url');
  const beforeRead = await callTool(sidecar, 'whatsapp_ack_messages', { cursor: earliest });
  assert.equal(beforeRead.isError, true);
  assert.equal(beforeRead.text, 'Cursor has not been returned by a read.');

  const first = await waitForRead(sidecar, (payload) => payload.messages?.length === 1, { limit: 1 });
  assert.equal(first.payload.messages[0].message_id, 'wamid.f1');
  const beyondRead = Buffer.from(JSON.stringify({ s: 2 }), 'utf8').toString('base64url');
  const forged = await callTool(sidecar, 'whatsapp_ack_messages', { cursor: beyondRead });
  assert.equal(forged.isError, true);
  assert.equal(forged.text, 'Cursor has not been returned by a read.');

  // The rejected forgery left the marker unchanged; acking the real page exposes m2.
  const acked = await callTool(sidecar, 'whatsapp_ack_messages', { cursor: first.payload.cursor });
  assert.equal(acked.isError, false);
  const next = await callTool(sidecar, 'whatsapp_read_new_messages', { limit: 1 });
  assert.deepEqual(next.payload.messages.map((message) => message.message_id), ['wamid.f2']);
});

test('incremental tools validate cursors and keep fail-closed/unavailable envelopes', async () => {
  const sidecar = boot({ port: 18927, mcpPort: 18928, dbFile: join(tempDir(), 'errors.db') });
  await ready(sidecar);

  const tools = (await rpc(sidecar, 'tools/list')).body.result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), [
    'whatsapp_list_messages', 'whatsapp_read_new_messages', 'whatsapp_ack_messages', 'whatsapp_search_messages',
  ]);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.whatsapp_list_messages.annotations.readOnlyHint, true);
  assert.equal(byName.whatsapp_read_new_messages.annotations.readOnlyHint, false);
  assert.equal(byName.whatsapp_ack_messages.annotations.readOnlyHint, false);
  assert.deepEqual(Object.keys(byName.whatsapp_read_new_messages.inputSchema.properties).sort(), ['limit']);
  assert.deepEqual(Object.keys(byName.whatsapp_ack_messages.inputSchema.properties).sort(), ['cursor']);

  const invalid = await callTool(sidecar, 'whatsapp_ack_messages', { cursor: 'not-a-cursor' });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.text, 'Invalid cursor.');

  await postMeta(sidecar, [metaMessage('wamid.e1', T0 + 20)]);
  const pending = await waitForRead(sidecar, (payload) => payload.messages?.length === 1);
  const ahead = Buffer.from(JSON.stringify({ s: 999 }), 'utf8').toString('base64url');
  const rejected = await callTool(sidecar, 'whatsapp_ack_messages', { cursor: ahead });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.text, 'Cursor is ahead of stored messages.');
  // Rejected ack leaves the marker unchanged.
  assert.deepEqual((await callTool(sidecar, 'whatsapp_read_new_messages')).payload, pending.payload);

  const closed = boot({ port: 18929, mcpPort: 18930, dbFile: join(tempDir(), 'closed.db'), secrets: false });
  await ready(closed);
  assert.deepEqual((await rpc(closed, 'tools/list')).body.result.tools, []);
  const refused = await callTool(closed, 'whatsapp_ack_messages', { cursor: ahead });
  assert.equal(refused.isError, true);
  assert.equal(refused.payload, null);

  const noStore = boot({ port: 18931, mcpPort: 18932, dbFile: join(tempDir(), 'missing-dir', 'wa.db') });
  await ready(noStore);
  for (const [name, args] of [
    ['whatsapp_read_new_messages', {}],
    ['whatsapp_ack_messages', { cursor: ahead }],
  ]) {
    const failure = await callTool(noStore, name, args);
    assert.equal(failure.isError, true);
    assert.equal(failure.text, 'WhatsApp message store is unavailable.');
  }
});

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

// Synthetic participants: PEER asks, the human replies from the app, OTHER is a
// second conversation. Same timestamp for PEER's question and OTHER's message
// exercises the message_id tiebreak.
const PEER = '34612345678';
const BUSINESS = '34600000000';
const OTHER = '16505551234';
const QUESTION = 'Hola desde el test';
const ANSWER = 'Respuesta sintetica desde la app';
const OTHER_TEXT = 'Otro cliente';
const T0 = 1700000000;
const EMPTY_MEDIA_FIELDS = {
  transcript: null, transcript_status: null, attachment_path: null, attachment_status: null, original_name: null,
};

const children = [];

function boot({ port, mcpPort, dbFile, secrets = true, extraEnv = {} }) {
  const output = [];
  const child = spawn(process.execPath, ['src/server.js'], {
    env: {
      ...process.env,
      PORT: String(port),
      MCP_PORT: String(mcpPort),
      WHATSAPP_DB_PATH: dbFile,
      WHATSAPP_SECRETS_DIR: join(dbDir, 'no-secrets'),
      ...extraEnv,
      ...(secrets ? { WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN, WHATSAPP_APP_SECRET: APP_SECRET } : {}),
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
});

// Both listeners answer 404 for unknown paths, so a 404 proves that socket is up.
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

// A real MCP client accepts both content types; the SDK transport rejects POSTs
// that do not.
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

async function callTool(sidecar, args, name = 'whatsapp_list_messages') {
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

const inboundPayload = JSON.stringify({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ value: { messages: [{ from: '34612345678', id: 'wamid.it1', timestamp: '1234567890', type: 'text', text: { body: 'Hola desde el test' } }] } }] }],
});

const main = boot({ port: 18791, mcpPort: 18793, dbFile: join(dbDir, 'whatsapp.db') });

test('webhook endpoints end-to-end: challenge, signature, rejection, persistence', async () => {
  await ready(main);
  const { publicBase, dbFile } = main;
  // Challenge echo on exact token.
  const challenge = await fetch(`${publicBase}/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1234`);
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), '1234');
  // Wrong token → 403.
  assert.equal((await fetch(`${publicBase}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1234`)).status, 403);
  // Unsigned POST → 401 (fail-closed).
  assert.equal((await fetch(`${publicBase}/webhook`, { method: 'POST', body: inboundPayload, headers: { 'content-type': 'application/json' } })).status, 401);
  // Signed POST → 200 fast, then stored asynchronously.
  const ok = await fetch(`${publicBase}/webhook`, { method: 'POST', body: inboundPayload, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(inboundPayload) } });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'EVENT_RECEIVED');
  // Healthz still fine.
  assert.equal((await fetch(`${publicBase}/healthz`)).status, 200);
  // The message reaches the store (processing happens after the response).
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    const row = db.prepare("SELECT direction, origin, text FROM messages WHERE message_id = 'wamid.it1'").get();
    db.close();
    if (row) {
      assert.equal(row.direction, 'in');
      assert.equal(row.origin, 'customer');
      assert.equal(row.text, QUESTION);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('message was not persisted');
});

test('public listener refuses MCP, POST included', async () => {
  const { publicBase } = main;
  for (const method of ['GET', 'POST']) {
    const refused = await fetch(`${publicBase}/mcp`, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) } : {}),
    });
    assert.equal(refused.status, 404, `${method} /mcp must not exist on the public listener`);
    assert.equal(await refused.text(), 'not found');
  }
});

test('private listener serves POST /mcp and nothing else', async () => {
  const sidecar = boot({ port: 18795, mcpPort: 18796, dbFile: join(dbDir, 'private.db') });
  await ready(sidecar);
  const { mcpBase } = sidecar;
  for (const [method, path] of [
    ['GET', '/healthz'], ['GET', '/mcp'], ['DELETE', '/mcp'],
    ['POST', '/webhook'], ['GET', `/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1`],
  ]) {
    const refused = await fetch(`${mcpBase}${path}`, { method });
    assert.equal(refused.status, 404, `${method} ${path} must not exist on the private listener`);
    assert.equal(await refused.text(), 'not found');
  }
  const initialize = await rpc(sidecar, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'it-client', version: '1.0.0' } });
  assert.equal(initialize.status, 200);
  assert.equal(initialize.body.result.serverInfo.name, 'whatsapp-sidecar');
});

test('whatsapp_list_messages groups one participant, newest first, read-only', async () => {
  const sidecar = boot({ port: 18797, mcpPort: 18798, dbFile: join(dbDir, 'read.db') });
  await ready(sidecar);
  const { mcpBase } = sidecar;
  // Same synthetic payload for reading and grouping: PEER asks, the human
  // replies from the app, OTHER writes in the same second as PEER's question.
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      changes: [
        { field: 'messages', value: { messages: [
          { from: PEER, id: 'wamid.g1', timestamp: String(T0), type: 'text', text: { body: QUESTION } },
          { from: OTHER, id: 'wamid.g2', timestamp: String(T0), type: 'text', text: { body: OTHER_TEXT } },
        ] } },
        { field: 'smb_message_echoes', value: { message_echoes: [
          { from: BUSINESS, to: PEER, id: 'wamid.g3', timestamp: String(T0 + 300), type: 'text', text: { body: ANSWER } },
        ] } },
        { field: 'statuses', value: { statuses: [{ id: 'wamid.g1', status: 'delivered' }] } },
      ],
    }],
  });
  const accepted = await fetch(`${sidecar.publicBase}/webhook`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
  });
  assert.equal(accepted.status, 200);
  assert.equal(await accepted.text(), 'EVENT_RECEIVED');

  const tools = (await rpc(sidecar, 'tools/list')).body.result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), [
    'whatsapp_list_messages', 'whatsapp_read_new_messages', 'whatsapp_ack_messages', 'whatsapp_search_messages',
  ]);
  const listTool = tools.find((tool) => tool.name === 'whatsapp_list_messages');
  assert.equal(listTool.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(listTool.inputSchema.properties).sort(), ['conversation_id', 'cursor', 'from', 'limit', 'to']);

  // Processing runs after the 200, so poll through the public tool surface.
  let page;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    page = (await callTool(sidecar, {})).payload;
    if (page.messages.length === 3) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Newest first, identical timestamps broken by message_id (g2 before g1).
  assert.deepEqual(page.messages.map((message) => message.message_id), ['wamid.g3', 'wamid.g2', 'wamid.g1']);
  // Same input, same page: ordering is stable.
  assert.deepEqual((await callTool(sidecar, {})).payload, page);
  // Only the necessary fields leave the sidecar (legacy keys plus additive
  // attachment/transcript projections).
  assert.deepEqual(
    Object.keys(page.messages[0]).sort(),
    [
      'attachment_path', 'attachment_status', 'conversation_id', 'direction', 'message_id',
      'origin', 'original_name', 'status', 'text', 'timestamp', 'transcript', 'transcript_status', 'type',
    ],
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(page.messages[0]).filter(([key]) => key in EMPTY_MEDIA_FIELDS)),
    EMPTY_MEDIA_FIELDS,
  );
  // One participant = the question (in/customer) plus the manual reply
  // (out/app), each with its own original Meta timestamp.
  assert.deepEqual(
    (await callTool(sidecar, { conversation_id: PEER })).payload.messages
      .map((message) => [message.message_id, message.direction, message.origin, message.conversation_id, message.timestamp]),
    [['wamid.g3', 'out', 'app', PEER, T0 + 300], ['wamid.g1', 'in', 'customer', PEER, T0]],
  );
  // A different participant is a different conversation and stays out of it.
  assert.deepEqual(
    (await callTool(sidecar, { conversation_id: OTHER })).payload.messages.map((message) => [message.message_id, message.direction]),
    [['wamid.g2', 'in']],
  );
  assert.deepEqual((await callTool(sidecar, { conversation_id: '34999999999' })).payload, { messages: [] });
  // Bounded page; out-of-range input is rejected instead of clamped.
  assert.deepEqual((await callTool(sidecar, { limit: 1 })).payload.messages.map((message) => message.message_id), ['wamid.g3']);
  // Legacy unfiltered calls keep the exact old output shape: no cursor that
  // could not be continued without a conversation_id.
  assert.deepEqual((await callTool(sidecar, { limit: 1 })).payload, { messages: [page.messages[0]] });
  assert.equal((await callTool(sidecar, { limit: 51 })).isError, true);
  assert.equal((await callTool(sidecar, { conversation_id: '' })).isError, true);

  // Read-only: the calls above wrote nothing.
  const db = new DatabaseSync(sidecar.dbFile, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 3);
  assert.equal(db.prepare("SELECT status FROM messages WHERE message_id = 'wamid.g1'").get().status, 'delivered');
  db.close();
});

test('whatsapp_list_messages pages one conversation by date window and keyset cursor', async () => {
  const sidecar = boot({ port: 18811, mcpPort: 18812, dbFile: join(dbDir, 'paged.db') });
  await ready(sidecar);
  const pagedPeer = '34655111001';
  const otherPeer = '34655111002';
  // 2026-03-29 is a 23-hour Atlantic/Canary DST day: local midnight is
  // 00:00 UTC and the next local midnight is 23:00 UTC.
  const dayStart = 1774742400;
  const dayEnd = 1774825200;
  const pagedSpecs = [
    { id: 'wamid.p.before', timestamp: dayStart - 1 },
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `wamid.p.a${String(i + 1).padStart(2, '0')}`, timestamp: dayStart,
    })),
    ...Array.from({ length: 12 }, (_, i) => ({
      id: `wamid.p.b${String(i + 1).padStart(2, '0')}`, timestamp: dayStart + 3600,
    })),
    { id: 'wamid.p.after', timestamp: dayEnd },
  ];
  const pagedMessages = pagedSpecs.map((message, index) => ({
    ...message,
    direction: index % 2 === 0 ? 'in' : 'out',
    origin: index % 2 === 0 ? 'customer' : 'app',
  }));
  const expected = [...pagedMessages].sort((a, b) => b.timestamp - a.timestamp
    || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));

  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      changes: [
        { field: 'messages', value: { messages: [
          ...pagedMessages.filter((message) => message.direction === 'in').map((message) => ({
            from: pagedPeer, id: message.id, timestamp: String(message.timestamp), type: 'text', text: { body: `Synthetic ${message.id}` },
          })),
          { from: otherPeer, id: 'wamid.o1', timestamp: String(dayStart + 30), type: 'text', text: { body: 'Synthetic other inbound' } },
        ] } },
        { field: 'smb_message_echoes', value: { message_echoes: [
          ...pagedMessages.filter((message) => message.direction === 'out').map((message) => ({
            from: BUSINESS, to: pagedPeer, id: message.id, timestamp: String(message.timestamp), type: 'text', text: { body: `Synthetic ${message.id}` },
          })),
          { from: BUSINESS, to: otherPeer, id: 'wamid.o2', timestamp: String(dayStart + 40), type: 'text', text: { body: 'Synthetic other echo' } },
        ] } },
      ],
    }],
  });
  const accepted = await fetch(`${sidecar.publicBase}/webhook`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
  });
  assert.equal(accepted.status, 200);
  let stored;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    stored = (await callTool(sidecar, { conversation_id: pagedPeer, limit: 50 })).payload;
    if (stored?.messages.length === pagedSpecs.length) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(stored?.messages.length, pagedSpecs.length);
  assert.deepEqual(Object.keys(stored), ['messages']);

  // Default page is 20; the tied-timestamp group crosses the page boundary.
  const firstDefault = await callTool(sidecar, { conversation_id: pagedPeer });
  assert.deepEqual(firstDefault.payload.messages, expected.slice(0, 20).map((message) => ({
    message_id: message.id, conversation_id: pagedPeer, direction: message.direction,
    origin: message.origin, timestamp: message.timestamp, type: 'text',
    text: `Synthetic ${message.id}`, status: 'received', ...EMPTY_MEDIA_FIELDS,
  })));
  assert.equal(typeof firstDefault.payload.next_cursor, 'string');
  const secondDefault = await callTool(sidecar, { conversation_id: pagedPeer, cursor: firstDefault.payload.next_cursor });
  assert.deepEqual(secondDefault.payload.messages.map((message) => message.message_id), expected.slice(20).map((message) => message.id));
  assert.equal('next_cursor' in secondDefault.payload, false);

  // Small pages walk all rows in order with no duplicates or gaps.
  const walked = [];
  let cursor;
  let pages = 0;
  do {
    const page = await callTool(sidecar, { conversation_id: pagedPeer, limit: 7, ...(cursor ? { cursor } : {}) });
    assert.equal(page.isError, false);
    walked.push(...page.payload.messages.map((message) => message.message_id));
    cursor = page.payload.next_cursor;
    pages += 1;
    if (!cursor) assert.deepEqual(Object.keys(page.payload), ['messages']);
  } while (cursor);
  assert.equal(pages, 4);
  assert.deepEqual(walked, expected.map((message) => message.id));
  assert.equal(new Set(walked).size, walked.length);

  // [from, to): exact start is included, exact end and prior second excluded.
  const dayExpected = expected.filter((message) => message.timestamp >= dayStart && message.timestamp < dayEnd);
  const dayFirst = await callTool(sidecar, { conversation_id: pagedPeer, from: dayStart, to: dayEnd });
  assert.equal(dayFirst.isError, false);
  assert.deepEqual(dayFirst.payload.messages.map((message) => message.message_id), dayExpected.slice(0, 20).map((message) => message.id));
  assert.equal(typeof dayFirst.payload.next_cursor, 'string');
  const daySecond = await callTool(sidecar, { conversation_id: pagedPeer, from: dayStart, to: dayEnd, cursor: dayFirst.payload.next_cursor });
  const dayIds = [...dayFirst.payload.messages, ...daySecond.payload.messages].map((message) => message.message_id);
  assert.deepEqual(dayIds, dayExpected.map((message) => message.id));
  assert.ok(dayIds.includes('wamid.p.a01'));
  assert.ok(!dayIds.includes('wamid.p.before'));
  assert.ok(!dayIds.includes('wamid.p.after'));
  assert.equal('next_cursor' in daySecond.payload, false);
  assert.deepEqual(
    (await callTool(sidecar, { conversation_id: otherPeer })).payload.messages.map((message) => message.message_id),
    ['wamid.o2', 'wamid.o1'],
  );

  const missingConversation = await callTool(sidecar, { from: dayStart });
  assert.equal(missingConversation.isError, true);
  assert.equal(missingConversation.text, 'conversation_id is required for date filters and pagination.');
  const inverted = await callTool(sidecar, { conversation_id: pagedPeer, from: dayEnd, to: dayStart });
  assert.equal(inverted.isError, true);
  assert.equal(inverted.text, 'from must be less than to.');
  const badCursor = await callTool(sidecar, { conversation_id: pagedPeer, cursor: 'not-a-cursor' });
  assert.equal(badCursor.isError, true);
  assert.equal(badCursor.text, 'Invalid cursor.');

  const db = new DatabaseSync(sidecar.dbFile, { readOnly: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, pagedSpecs.length + 2);
  db.close();
});

test('without both webhook secrets the MCP surface stays fail-closed', async () => {
  // No synthetic env secrets and no secret files either (nonexistent dir).
  const sidecar = boot({ port: 18801, mcpPort: 18802, dbFile: join(dbDir, 'closed.db'), secrets: false });
  await ready(sidecar);
  assert.deepEqual((await rpc(sidecar, 'tools/list')).body.result.tools, []);
  // A call is rejected as a controlled error envelope, never as data or a crash.
  const refused = await callTool(sidecar, {});
  assert.equal(refused.status, 200);
  assert.equal(refused.isError, true);
  assert.equal(refused.payload, null);
  assert.ok(!refused.text.includes(dbDir), 'the rejection must not leak the store path');
  // No send tool exists at all, configured or not.
  assert.equal((await callTool(sidecar, {}, 'whatsapp_send_text')).isError, true);
  // Receiver stays fail-closed and the process stays alive.
  assert.equal((await fetch(`${sidecar.publicBase}/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1`)).status, 403);
  assert.equal((await fetch(`${sidecar.publicBase}/healthz`)).status, 200);
});

test('without a store the tool stays listed and answers one generic error', async () => {
  const sidecar = boot({ port: 18803, mcpPort: 18804, dbFile: join(dbDir, 'missing-dir', 'whatsapp.db') });
  await ready(sidecar);
  const tools = (await rpc(sidecar, 'tools/list')).body.result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), [
    'whatsapp_list_messages', 'whatsapp_read_new_messages', 'whatsapp_ack_messages', 'whatsapp_search_messages',
  ]);
  const failure = await callTool(sidecar, {});
  assert.equal(failure.isError, true);
  assert.equal(failure.text, 'WhatsApp message store is unavailable.');
  assert.ok(!failure.text.includes(dbDir), 'the envelope must not leak the store path');
  assert.equal((await fetch(`${sidecar.publicBase}/healthz`)).status, 200);
});

test('logs carry no message body, conversation id, or secret', async () => {
  await new Promise((resolve) => setTimeout(resolve, 200));
  const logs = children.map(({ output }) => output.join('')).join('\n');
  // Prove the capture is live before trusting an absence.
  assert.ok(logs.includes('"event":"listening"'), 'captured the public listener log');
  assert.ok(logs.includes('"event":"mcp_listening"'), 'captured the private listener log');
  assert.ok(logs.includes('"event":"whatsapp_store_unavailable"'), 'captured the store failure log');
  for (const forbidden of [QUESTION, ANSWER, OTHER_TEXT, PEER, BUSINESS, OTHER, VERIFY_TOKEN, APP_SECRET]) {
    assert.ok(!logs.includes(forbidden), `logs must not contain ${forbidden}`);
  }
});

const Y_SECRET = 'test-ycloud-signing-key';
const Y_ACCOUNT = '123456789';
const Y_IN = 'whatsapp.inbound_message.received';
const Y_OUT = 'whatsapp.smb.message.echoes';
const Y_HISTORY = 'whatsapp.smb.history';
const ycloud = {
  YCLOUD_SIGNING_SECRET: Y_SECRET,
  YCLOUD_WABA_ID: Y_ACCOUNT,
  YCLOUD_BUSINESS_NUMBER: BUSINESS,
};

function yEvent(type, key, id, extra = {}) {
  const inbound = key === 'whatsappInboundMessage';
  return { type, apiVersion: 'v2', [key]: {
    wabaId: Y_ACCOUNT, wamid: `wamid.${id}`, type: 'text',
    from: inbound ? `+${PEER}` : BUSINESS,
    to: inbound ? BUSINESS : `+${PEER}`,
    sendTime: new Date((T0 + Number(id.slice(1))) * 1000).toISOString(),
    text: { body: `Synthetic ${id}` }, ...extra,
  } };
}

async function yPost(sidecar, event, { key = Y_SECRET, skew = 0, unsigned = false } = {}) {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000) + skew;
  const signature = createHmac('sha256', key).update(`${t}.${body}`).digest('hex');
  const response = await fetch(`${sidecar.publicBase}/webhook/ycloud`, {
    method: 'POST', body,
    headers: unsigned ? {} : { 'YCloud-Signature': `t=${t},s=${signature}` },
  });
  return [response.status, await response.text()];
}

test('YCloud ingress is disabled without complete account binding', async () => {
  await ready(main);
  assert.deepEqual(await yPost(main, yEvent(Y_IN, 'whatsappInboundMessage', 'y1')), [404, 'not found']);
  assert.deepEqual((await callTool(main, { conversation_id: '15550100000' })).payload, { messages: [] });
});

test('YCloud stores inbound, handset echoes and both history directions before ack, without duplicates', async () => {
  const sidecar = boot({ port: 18805, mcpPort: 18806, dbFile: join(dbDir, 'ycloud.db'), extraEnv: ycloud });
  await ready(sidecar);
  const events = [yEvent(Y_IN, 'whatsappInboundMessage', 'y3'), yEvent(Y_OUT, 'whatsappMessage', 'y4'),
    yEvent(Y_HISTORY, 'whatsappInboundMessage', 'y1'), yEvent(Y_HISTORY, 'whatsappMessage', 'y2')];
  for (const event of events) {
    assert.deepEqual(await yPost(sidecar, event), [200, 'EVENT_RECEIVED']);
  }
  assert.deepEqual(await yPost(sidecar, yEvent(Y_HISTORY, 'whatsappInboundMessage', 'y3')), [200, 'EVENT_RECEIVED']);
  const listed = await callTool(sidecar, { conversation_id: PEER });
  assert.deepEqual(listed.payload, { messages: [4, 3, 2, 1].map((i) => ({
    message_id: `wamid.y${i}`, conversation_id: PEER, direction: i % 2 ? 'in' : 'out',
    origin: i % 2 ? 'customer' : 'app', timestamp: T0 + i, type: 'text', text: `Synthetic y${i}`, status: 'received',
    ...EMPTY_MEDIA_FIELDS,
  })) });
});

test('YCloud rejects invalid signatures and foreign accounts or numbers without writing', async () => {
  const sidecar = boot({ port: 18807, mcpPort: 18808, dbFile: join(dbDir, 'ycloud-reject.db'), extraEnv: ycloud });
  await ready(sidecar);
  const event = yEvent(Y_IN, 'whatsappInboundMessage', 'y1');
  for (const options of [{ key: APP_SECRET }, { skew: -301 }, { unsigned: true }]) {
    assert.deepEqual(await yPost(sidecar, event, options), [401, 'unauthorized']);
  }
  for (const fields of [{ wabaId: '999999999' }, { to: OTHER }]) {
    assert.deepEqual(await yPost(sidecar, yEvent(Y_IN, 'whatsappInboundMessage', 'y1', fields)), [403, 'forbidden']);
  }
  assert.deepEqual((await callTool(sidecar, {})).payload, { messages: [] });
});

test('YCloud returns retryable 503 when SQLite cannot write and stores once after recovery', async () => {
  const sidecar = boot({ port: 18809, mcpPort: 18810, dbFile: join(dbDir, 'ycloud-retry.db'), extraEnv: ycloud });
  await ready(sidecar);
  const lock = new DatabaseSync(sidecar.dbFile);
  const event = yEvent(Y_OUT, 'whatsappMessage', 'y2');
  try {
    lock.exec('BEGIN IMMEDIATE');
    assert.deepEqual(await yPost(sidecar, event), [503, 'store unavailable']);
    assert.deepEqual((await callTool(sidecar, {})).payload, { messages: [] });
  } finally {
    lock.close();
  }
  assert.deepEqual(await yPost(sidecar, event), [200, 'EVENT_RECEIVED']);
  assert.deepEqual(await yPost(sidecar, event), [200, 'EVENT_RECEIVED']);
  assert.deepEqual((await callTool(sidecar, {})).payload.messages.map((message) => message.message_id), ['wamid.y2']);
});

test('YCloud stores supported inbound media and queues only live inbound; echoes and history are not queued', async () => {
  const sidecar = boot({ port: 18813, mcpPort: 18814, dbFile: join(dbDir, 'ycloud-media.db'), extraEnv: ycloud });
  await ready(sidecar);
  const media = {
    link: 'https://api.ycloud.com/v2/whatsapp/media/synthetic-media',
    id: 'ym1', mimeType: 'image/jpeg', filename: 'synthetic.jpg', sha256: 'a'.repeat(64),
  };
  const live = yEvent(Y_IN, 'whatsappInboundMessage', 'y1', { type: 'image', image: media, text: undefined });
  assert.deepEqual(await yPost(sidecar, live), [200, 'EVENT_RECEIVED']);
  // Duplicate live event is acknowledged without a second job.
  assert.deepEqual(await yPost(sidecar, live), [200, 'EVENT_RECEIVED']);
  const echo = yEvent(Y_OUT, 'whatsappMessage', 'y2', { type: 'image', image: media, text: undefined });
  assert.deepEqual(await yPost(sidecar, echo), [200, 'EVENT_RECEIVED']);
  const history = yEvent(Y_HISTORY, 'whatsappInboundMessage', 'y3', { type: 'image', image: media, text: undefined });
  assert.deepEqual(await yPost(sidecar, history), [200, 'EVENT_RECEIVED']);
  // Unsupported media shape (no link) stays acknowledged-but-ignored like before.
  const unsupported = yEvent(Y_IN, 'whatsappInboundMessage', 'y4', { type: 'image', image: { caption: 'x' }, text: undefined });
  assert.deepEqual(await yPost(sidecar, unsupported), [200, 'EVENT_RECEIVED']);

  const listed = await callTool(sidecar, { conversation_id: PEER });
  assert.deepEqual(
    listed.payload.messages.map((message) => [
      message.message_id, message.direction, message.origin, message.type, message.text, message.status,
      message.attachment_status, message.original_name, message.transcript_status,
    ]),
    [
      ['wamid.y3', 'in', 'customer', 'image', null, 'received', null, null, null],
      ['wamid.y2', 'out', 'app', 'image', null, 'received', null, null, null],
      ['wamid.y1', 'in', 'customer', 'image', null, 'received', 'pending', 'synthetic.jpg', null],
    ],
  );
  const db = new DatabaseSync(sidecar.dbFile, { readOnly: true });
  const jobs = db.prepare('SELECT * FROM attachment_jobs ORDER BY message_id').all();
  db.close();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].message_id, 'wamid.y1');
  assert.equal(jobs[0].provider, 'ycloud');
  assert.equal(jobs[0].media_id, 'ym1');
  assert.equal(jobs[0].media_url, media.link);
  assert.equal(jobs[0].mime_type, 'image/jpeg');
  assert.equal(jobs[0].original_name, 'synthetic.jpg');
  assert.equal(jobs[0].metadata_sha256, media.sha256);
  assert.equal(jobs[0].status, 'pending');
});

test('public listener logs one privacy-safe request line with route, method, and status', async () => {
  const sidecar = boot({ port: 18817, mcpPort: 18818, dbFile: join(dbDir, 'request-log.db') });
  await ready(sidecar);
  const marker = 'marker-body-must-not-be-logged-9f2c';
  const parseRequestLogs = () => sidecar.output.join('').split('\n')
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter((entry) => entry?.event === 'whatsapp_request');
  async function waitForLog(predicate) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const matches = parseRequestLogs().filter(predicate);
      if (matches.length > 0) return matches;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`no matching whatsapp_request log\n${sidecar.output.join('')}`);
  }

  const badSignature = await fetch(`${sidecar.publicBase}/webhook`, {
    method: 'POST',
    body: JSON.stringify({ marker }),
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
  });
  assert.equal(badSignature.status, 401);
  const unauthorized = await waitForLog((entry) => entry.route === 'meta-webhook' && entry.method === 'POST' && entry.status === 401);
  assert.equal(unauthorized.length, 1);
  assert.deepEqual(unauthorized[0], { event: 'whatsapp_request', route: 'meta-webhook', method: 'POST', status: 401 });
  assert.ok(!sidecar.output.join('').includes(marker), 'request logs must not contain body text');

  const health = await fetch(`${sidecar.publicBase}/healthz`);
  assert.equal(health.status, 200);
  const healthLogs = await waitForLog((entry) => entry.route === 'health' && entry.method === 'GET' && entry.status === 200);
  assert.equal(healthLogs.length, 1);
  assert.deepEqual(healthLogs[0], { event: 'whatsapp_request', route: 'health', method: 'GET', status: 200 });

  const unknown = await fetch(`${sidecar.publicBase}/does-not-exist?token=secret-query`, { method: 'POST' });
  assert.equal(unknown.status, 404);
  const otherLogs = await waitForLog((entry) => entry.route === 'other' && entry.method === 'POST' && entry.status === 404);
  assert.equal(otherLogs.length, 1);
  assert.deepEqual(otherLogs[0], { event: 'whatsapp_request', route: 'other', method: 'POST', status: 404 });
  assert.ok(!sidecar.output.join('').includes('secret-query'), 'request logs must not contain query strings');
});

test('whatsapp_list_messages exposes additive attachment and transcript fields without changing message semantics', async () => {
  const sidecar = boot({ port: 18815, mcpPort: 18816, dbFile: join(dbDir, 'media-tool.db') });
  await ready(sidecar);
  const peer = '34655111003';
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { messages: [
      { from: peer, id: 'wamid.tool1', timestamp: String(T0), type: 'text', text: { body: 'Synthetic legacy text' } },
      { from: peer, id: 'wamid.tool2', timestamp: String(T0 + 10), type: 'image', image: {
        id: '9001', mime_type: 'image/jpeg', filename: 'synthetic.jpg',
      } },
      { from: peer, id: 'wamid.tool3', timestamp: String(T0 + 20), type: 'audio', audio: {
        id: '9002', mime_type: 'audio/ogg',
      } },
    ] } }] }],
  });
  const accepted = await fetch(`${sidecar.publicBase}/webhook`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
  });
  assert.equal(accepted.status, 200);
  let listed;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    listed = (await callTool(sidecar, { conversation_id: peer })).payload;
    if (listed.messages.length === 3) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(listed.messages.map((message) => message.message_id), ['wamid.tool3', 'wamid.tool2', 'wamid.tool1']);
  const [audioBefore, imageBefore, textRow] = listed.messages;
  assert.equal(audioBefore.type, 'audio');
  assert.equal(audioBefore.text, null);
  assert.equal(audioBefore.attachment_status, 'pending');
  assert.equal(audioBefore.attachment_path, null);
  assert.equal(audioBefore.transcript, null);
  assert.equal(audioBefore.transcript_status, null);
  assert.equal(imageBefore.type, 'image');
  assert.equal(imageBefore.attachment_status, 'pending');
  assert.equal(imageBefore.original_name, 'synthetic.jpg');
  assert.deepEqual(
    { ...textRow },
    {
      message_id: 'wamid.tool1', conversation_id: peer, direction: 'in', origin: 'customer',
      timestamp: T0, type: 'text', text: 'Synthetic legacy text', status: 'received',
      ...EMPTY_MEDIA_FIELDS,
    },
  );

  // Simulate the dedicated worker's additive rows in the same SQLite DB.
  const db = new DatabaseSync(sidecar.dbFile);
  db.prepare(`
    UPDATE attachment_jobs
       SET status = 'downloaded', attachment_path = ?, mime_type = ?, size_bytes = ?, sha256 = ?
     WHERE message_id = ?
  `).run('2023/11/wamid.tool2.jpg', 'image/jpeg', 42, 'b'.repeat(64), 'wamid.tool2');
  db.prepare(`
    UPDATE attachment_jobs
       SET status = 'downloaded', attachment_path = ?, mime_type = ?, size_bytes = ?, sha256 = ?
     WHERE message_id = ?
  `).run('2023/11/wamid.tool3.ogg', 'audio/ogg', 84, 'c'.repeat(64), 'wamid.tool3');
  db.prepare(`
    INSERT INTO message_transcripts (message_id, status, transcript, model, attempts, created_at, updated_at)
    VALUES ('wamid.tool3', 'completed', 'Synthetic transcript', 'small', 1, ?, ?)
  `).run(T0 * 1000, T0 * 1000);
  db.close();

  const updated = await callTool(sidecar, { conversation_id: peer });
  const [audio, image, text] = updated.payload.messages;
  assert.equal(audio.message_id, 'wamid.tool3');
  assert.equal(audio.direction, 'in');
  assert.equal(audio.origin, 'customer');
  assert.equal(audio.type, 'audio');
  assert.equal(audio.text, null);
  assert.equal(audio.attachment_path, '2023/11/wamid.tool3.ogg');
  assert.equal(audio.attachment_status, 'downloaded');
  assert.equal(audio.original_name, null);
  assert.equal(audio.transcript, 'Synthetic transcript');
  assert.equal(audio.transcript_status, 'completed');
  assert.equal(image.attachment_path, '2023/11/wamid.tool2.jpg');
  assert.equal(image.attachment_status, 'downloaded');
  assert.equal(image.transcript, null);
  assert.equal(image.transcript_status, null);
  assert.equal(text.text, 'Synthetic legacy text');
  assert.equal(text.attachment_status, null);

  // Pagination and date-window keyset continue to work over the joined rows.
  const firstPage = await callTool(sidecar, { conversation_id: peer, limit: 2 });
  assert.deepEqual(firstPage.payload.messages.map((message) => message.message_id), ['wamid.tool3', 'wamid.tool2']);
  assert.equal(typeof firstPage.payload.next_cursor, 'string');
  const secondPage = await callTool(sidecar, {
    conversation_id: peer, limit: 2, cursor: firstPage.payload.next_cursor,
  });
  assert.deepEqual(secondPage.payload.messages.map((message) => message.message_id), ['wamid.tool1']);
  assert.equal('next_cursor' in secondPage.payload, false);
  const windowed = await callTool(sidecar, { conversation_id: peer, from: T0 + 10, to: T0 + 20 });
  assert.deepEqual(windowed.payload.messages.map((message) => message.message_id), ['wamid.tool2']);

  const check = new DatabaseSync(sidecar.dbFile, { readOnly: true });
  const stored = check.prepare("SELECT direction, origin, type, text, status FROM messages WHERE message_id = 'wamid.tool3'").get();
  check.close();
  assert.deepEqual({ ...stored }, {
    direction: 'in', origin: 'customer', type: 'audio', text: null, status: 'received',
  });
});

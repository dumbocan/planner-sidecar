import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { openStore } from '../src/store.js';

// Generate disposable credentials for the isolated child server.
const VERIFY_TOKEN = randomBytes(24).toString('hex');
const APP_SECRET = randomBytes(32).toString('hex');
const dbDir = mkdtempSync(join(tmpdir(), 'wa-search-'));
const dbFile = join(dbDir, 'search.db');

const PEER = '12025550143';
const OTHER = '12025550144';
const T = 1700000000;
const EMPTY_MEDIA_FIELDS = {
  transcript: null, transcript_status: null, attachment_path: null, attachment_status: null, original_name: null,
};

function seed() {
  const store = openStore(dbFile);
  const add = (messageId, conversationId, direction, timestamp, text) => {
    assert.equal(store.saveMessage({
      messageId, waId: conversationId, direction,
      origin: direction === 'in' ? 'customer' : 'app',
      timestamp, type: 'text', text, conversationId, status: 'received',
    }), true);
  };
  add('wamid.s.before', PEER, 'in', T + 99, 'Before window');
  add('wamid.s1', PEER, 'in', T + 100, 'Alpha one');
  add('wamid.s2', OTHER, 'out', T + 110, 'Beta two');
  add('wamid.s3', PEER, 'out', T + 150, 'Gamma three');
  add('wamid.s.end', OTHER, 'in', T + 200, 'At end excluded');
  add('wamid.s4', OTHER, 'in', T + 300, 'Needle first');
  add('wamid.s7', OTHER, 'out', T + 320, 'no match here');
  add('wamid.s5', PEER, 'out', T + 350, 'haystack NEEDLE upper');
  add('wamid.s6', PEER, 'in', T + 400, 'Needle beyond range');
  // Tied timestamps for keyset paging across a page boundary.
  add('wamid.q.e', PEER, 'in', T + 1040, 'tie e');
  for (const suffix of ['a', 'b', 'c', 'd']) {
    add(`wamid.q.${suffix}`, PEER, 'in', T + 1050, `tie ${suffix}`);
  }
  add('wamid.q.f', OTHER, 'in', T + 1060, 'tie f');
  add('wamid.q.g', OTHER, 'in', T + 1060, 'tie g');
  // Literal quotes and LIKE wildcards; m2 would match if %/_ were unescaped.
  add('wamid.m1', PEER, 'in', T + 2001, "it's 100% _real_");
  add('wamid.m2', OTHER, 'in', T + 2002, '100X realX');
  add('wamid.m3', PEER, 'in', T + 2003, "' OR 1=1 --");
  store.db.close();
}
seed();

const output = [];
const child = spawn(process.execPath, ['src/server.js'], {
  env: {
    ...process.env,
    PORT: '18941',
    MCP_PORT: '18942',
    WHATSAPP_DB_PATH: dbFile,
    WHATSAPP_SECRETS_DIR: join(dbDir, 'no-secrets'),
    WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
    WHATSAPP_APP_SECRET: APP_SECRET,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (chunk) => output.push(String(chunk)));
child.stderr.on('data', (chunk) => output.push(String(chunk)));
const sidecar = { publicBase: 'http://127.0.0.1:18941', mcpBase: 'http://127.0.0.1:18942', output };

after(() => {
  child.kill();
  rmSync(dbDir, { recursive: true, force: true });
});

async function ready() {
  for (const base of [sidecar.publicBase, sidecar.mcpBase]) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        if ((await fetch(`${base}/__ready`)).status === 404) break;
      } catch { /* not up yet */ }
      if (attempt === 49) assert.fail(`no listener on ${base}\n${output.join('')}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function rpc(method, params, id = 1) {
  const response = await fetch(`${sidecar.mcpBase}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }),
  });
  const raw = await response.text();
  const dataLine = raw.split('\n').find((line) => line.startsWith('data:'));
  return { status: response.status, raw, body: dataLine ? JSON.parse(dataLine.slice(5).trim()) : null };
}

async function callTool(args, name = 'whatsapp_search_messages') {
  const response = await rpc('tools/call', { name, arguments: args });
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

const ids = (toolResult) => toolResult.payload.messages.map((message) => message.message_id);

test('whatsapp_search_messages is listed read-only with its filter schema', async () => {
  await ready();
  const { body } = await rpc('tools/list');
  const names = body.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('whatsapp_search_messages'));
  const tool = body.result.tools.find((entry) => entry.name === 'whatsapp_search_messages');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(
    Object.keys(tool.inputSchema.properties).sort(),
    ['conversation_id', 'cursor', 'direction', 'from', 'limit', 'text', 'to'],
  );
});

test('searches globally by date range without a conversation_id', async () => {
  await ready();
  const result = await callTool({ from: T + 100, to: T + 200 });
  assert.equal(result.isError, false);
  assert.deepEqual(ids(result), ['wamid.s3', 'wamid.s2', 'wamid.s1']);
  // Same row projection as list_messages.
  assert.deepEqual(result.payload.messages[0], {
    message_id: 'wamid.s3', conversation_id: PEER, direction: 'out', origin: 'app',
    timestamp: T + 150, type: 'text', text: 'Gamma three', status: 'received', ...EMPTY_MEDIA_FIELDS,
  });
});

test('filters case-insensitively by text inside a date range', async () => {
  await ready();
  const result = await callTool({ text: 'needle', from: T + 250, to: T + 380 });
  assert.equal(result.isError, false);
  assert.deepEqual(ids(result), ['wamid.s5', 'wamid.s4']);
});

test('combines conversation_id and text filters', async () => {
  await ready();
  const result = await callTool({ conversation_id: PEER, text: 'needle' });
  assert.equal(result.isError, false);
  assert.deepEqual(ids(result), ['wamid.s6', 'wamid.s5']);
});

test('filters by direction', async () => {
  await ready();
  assert.deepEqual(ids(await callTool({ from: T + 250, to: T + 450, direction: 'in' })), ['wamid.s6', 'wamid.s4']);
  assert.deepEqual(ids(await callTool({ from: T + 250, to: T + 450, direction: 'out' })), ['wamid.s5', 'wamid.s7']);
  assert.equal((await callTool({ from: T + 250, to: T + 450, direction: 'sideways' })).isError, true);
});

test('pages newest-first across tied timestamps with keyset cursors', async () => {
  await ready();
  const expected = [
    'wamid.q.g', 'wamid.q.f', 'wamid.q.d', 'wamid.q.c', 'wamid.q.b', 'wamid.q.a', 'wamid.q.e',
  ];
  const walked = [];
  let cursor;
  let pages = 0;
  do {
    const page = await callTool({ from: T + 1000, to: T + 1100, limit: 2, ...(cursor ? { cursor } : {}) });
    assert.equal(page.isError, false);
    walked.push(...ids(page));
    cursor = page.payload.next_cursor;
    pages += 1;
    if (!cursor) assert.deepEqual(Object.keys(page.payload), ['messages']);
  } while (cursor);
  assert.equal(pages, 4);
  assert.deepEqual(walked, expected);
  assert.equal(new Set(walked).size, walked.length);
});

test('rejects calls without from, to, text, or conversation_id', async () => {
  await ready();
  for (const args of [{}, { limit: 5 }, { direction: 'in' }, { direction: 'out', cursor: 'x' }]) {
    const result = await callTool(args);
    assert.equal(result.isError, true);
    assert.equal(result.text, 'At least one of from, to, text, or conversation_id is required.');
  }
  const inverted = await callTool({ from: T + 200, to: T + 100 });
  assert.equal(inverted.isError, true);
  assert.equal(inverted.text, 'from must be less than to.');
  const badCursor = await callTool({ from: T + 100, cursor: 'not-a-cursor' });
  assert.equal(badCursor.isError, true);
  assert.equal(badCursor.text, 'Invalid cursor.');
  assert.equal((await callTool({ from: T + 100, limit: 51 })).isError, true);
});

test('treats quotes, %, and _ in text as literals', async () => {
  await ready();
  const range = { from: T + 2000, to: T + 2100 };
  assert.deepEqual(ids(await callTool({ ...range, text: "it's" })), ['wamid.m1']);
  assert.deepEqual(ids(await callTool({ ...range, text: '%' })), ['wamid.m1']);
  assert.deepEqual(ids(await callTool({ ...range, text: '_' })), ['wamid.m1']);
  assert.deepEqual(ids(await callTool({ ...range, text: '_real_' })), ['wamid.m1']);
  assert.deepEqual(ids(await callTool({ ...range, text: "' OR 1=1 --" })), ['wamid.m3']);
});

test('search is read-only and logs neither query text nor results', async () => {
  await ready();
  const before = new DatabaseSync(dbFile, { readOnly: true });
  const beforeRows = before.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
  const beforeStatuses = before.prepare('SELECT message_id, status FROM messages ORDER BY message_id').all();
  before.close();

  const result = await callTool({ text: 'needle' });
  assert.equal(result.isError, false);
  assert.deepEqual(ids(result), ['wamid.s6', 'wamid.s5', 'wamid.s4']);

  await new Promise((resolve) => setTimeout(resolve, 200));
  const logs = output.join('');
  assert.ok(logs.includes('"event":"mcp_listening"'));
  assert.ok(!logs.toLowerCase().includes('needle'), 'query text must not reach logs');
  assert.ok(!logs.includes('Needle first'), 'result text must not reach logs');

  const afterDb = new DatabaseSync(dbFile, { readOnly: true });
  assert.equal(afterDb.prepare('SELECT COUNT(*) AS n FROM messages').get().n, beforeRows);
  assert.deepEqual(afterDb.prepare('SELECT message_id, status FROM messages ORDER BY message_id').all(), beforeStatuses);
  afterDb.close();
});

test('whatsapp_list_messages behavior is unchanged', async () => {
  await ready();
  const unfiltered = await callTool({ limit: 1 }, 'whatsapp_list_messages');
  assert.equal(unfiltered.isError, false);
  assert.deepEqual(Object.keys(unfiltered.payload), ['messages']);
  const dateWithoutConversation = await callTool({ from: T + 100 }, 'whatsapp_list_messages');
  assert.equal(dateWithoutConversation.isError, true);
  assert.equal(dateWithoutConversation.text, 'conversation_id is required for date filters and pagination.');
  const conversation = await callTool({ conversation_id: PEER, from: T + 100, to: T + 200 }, 'whatsapp_list_messages');
  assert.deepEqual(conversation.payload.messages.map((message) => message.message_id), ['wamid.s3', 'wamid.s1']);
  assert.equal('next_cursor' in conversation.payload, false);
});

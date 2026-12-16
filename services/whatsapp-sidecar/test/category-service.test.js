import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

const PEER = '34612345678';
const OTHER = '16505551234';

const roots = [];
const children = new Set();

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'wa-categories-'));
  roots.push(dir);
  return dir;
}

after(async () => {
  await Promise.all([...children].map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', resolve);
    child.kill();
  })));
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function boot({ dbPath, extraEnv = {} }) {
  const child = spawn(process.execPath, ['src/category-service.js'], {
    env: {
      ...process.env,
      PORT: '0',
      WHATSAPP_CATEGORY_DB_PATH: dbPath,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  child.stdout.on('data', (chunk) => { output += String(chunk); });
  child.stderr.on('data', (chunk) => { output += String(chunk); });

  const port = new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error(`service did not start\n${output}`)), 5000);
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      for (const line of buffer.split('\n')) {
        try {
          const event = JSON.parse(line);
          if (event.event === 'listening' && Number.isInteger(event.port)) {
            clearTimeout(timer);
            resolve(event.port);
            return;
          }
        } catch { /* partial/non-JSON log line */ }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`service exited (${code})\n${output}`));
    });
  });

  return port.then((value) => ({
    child,
    base: `http://127.0.0.1:${value}`,
    output: () => output,
  }));
}

async function stop(service) {
  const { child } = service;
  if (child.exitCode !== null || child.signalCode !== null) {
    children.delete(child);
    return;
  }
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill();
  });
  children.delete(child);
}

async function rpc(base, path, method, params, id = 1) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }),
  });
  const raw = await response.text();
  const dataLine = raw.split('\n').find((line) => line.startsWith('data:'));
  let body = null;
  try {
    body = dataLine ? JSON.parse(dataLine.slice(5).trim()) : (raw ? JSON.parse(raw) : null);
  } catch { /* non-JSON error body */ }
  return { status: response.status, raw, body };
}

async function listTools(base, path) {
  const response = await rpc(base, path, 'tools/list');
  return response.body.result.tools;
}

async function callTool(base, path, name, args) {
  const response = await rpc(base, path, 'tools/call', { name, arguments: args });
  const result = response.body?.result ?? {};
  const text = result.content?.[0]?.text;
  let payload = null;
  if (text && !result.isError) {
    try { payload = JSON.parse(text); } catch { payload = null; }
  }
  return {
    status: response.status,
    rpcError: response.body?.error,
    isError: result.isError === true,
    text,
    payload,
  };
}

function failed(call) {
  return call.isError || Boolean(call.rpcError);
}

test('read and write MCP paths expose exact isolated tool inventories', async () => {
  const service = await boot({ dbPath: join(tempDir(), 'categories.db') });
  const readTools = await listTools(service.base, '/mcp/read');
  const writeTools = await listTools(service.base, '/mcp/write');

  assert.deepEqual(readTools.map((tool) => tool.name), ['whatsapp_get_contact_category']);
  assert.deepEqual(writeTools.map((tool) => tool.name), ['whatsapp_set_contact_category']);
  assert.deepEqual(Object.keys(readTools[0].inputSchema.properties), ['participant_id']);
  assert.deepEqual(Object.keys(writeTools[0].inputSchema.properties).sort(), ['category', 'participant_id']);
  assert.deepEqual(writeTools[0].inputSchema.properties.category.enum, ['amigo', 'familiar', 'cliente']);
  assert.equal(readTools[0].annotations.readOnlyHint, true);
  assert.equal(writeTools[0].annotations.readOnlyHint, false);

  // Each private path refuses the sibling bundle's tool.
  const crossWrite = await callTool(service.base, '/mcp/read', 'whatsapp_set_contact_category', {
    participant_id: PEER, category: 'amigo',
  });
  assert.equal(failed(crossWrite), true, 'read path must not expose the set tool');
  const crossRead = await callTool(service.base, '/mcp/write', 'whatsapp_get_contact_category', {
    participant_id: PEER,
  });
  assert.equal(failed(crossRead), true, 'write path must not expose the get tool');

  const afterCross = await callTool(service.base, '/mcp/read', 'whatsapp_get_contact_category', { participant_id: PEER });
  assert.deepEqual(afterCross.payload, { participant_id: PEER, category: 'cliente' });

  for (const [path, method] of [['/mcp', 'POST'], ['/mcp/read', 'GET'], ['/mcp/write', 'GET'], ['/mcp/other', 'POST']]) {
    const response = await fetch(`${service.base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) } : {}),
    });
    assert.equal(response.status, 404, `${method} ${path} must be 404`);
    assert.equal(await response.text(), 'not found');
  }
});

test('default cliente and exact canonical participant category get/set', async () => {
  const service = await boot({ dbPath: join(tempDir(), 'categories.db') });
  const get = (participantId) => callTool(service.base, '/mcp/read', 'whatsapp_get_contact_category', {
    participant_id: participantId,
  });
  const set = (participantId, category) => callTool(service.base, '/mcp/write', 'whatsapp_set_contact_category', {
    participant_id: participantId, category,
  });

  assert.deepEqual((await get(PEER)).payload, { participant_id: PEER, category: 'cliente' });
  for (const category of ['amigo', 'familiar', 'cliente']) {
    const saved = await set(PEER, category);
    assert.equal(failed(saved), false, `set ${category} must succeed`);
    assert.deepEqual(saved.payload, { participant_id: PEER, category });
    assert.deepEqual((await get(PEER)).payload, { participant_id: PEER, category });
  }
  assert.deepEqual((await get(OTHER)).payload, { participant_id: OTHER, category: 'cliente' });

  const stored = await set(PEER, 'familiar');
  assert.equal(failed(stored), false);
  const badIds = [
    `+${PEER}`,
    `${PEER} `,
    '346 12345678',
    '3461234567a',
    '0123456789',
    '1',
    "34612345678' OR '1'='1",
  ];
  for (const badId of badIds) {
    assert.equal(failed(await get(badId)), true, `get rejects ${JSON.stringify(badId)}`);
    assert.equal(failed(await set(badId, 'amigo')), true, `set rejects ${JSON.stringify(badId)}`);
  }
  for (const badCategory of ['familia', 'amigo ', 'AMIGO', '', 'cliente; DROP TABLE contact_categories']) {
    assert.equal(failed(await set(PEER, badCategory)), true, `set rejects ${JSON.stringify(badCategory)}`);
  }
  assert.deepEqual((await get(PEER)).payload, { participant_id: PEER, category: 'familiar' });
  assert.deepEqual((await get(OTHER)).payload, { participant_id: OTHER, category: 'cliente' });
});

test('category persists in its own SQLite database and never touches the message database', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'categories.db');
  const messageDbPath = join(dir, 'messages.db');

  const first = await boot({ dbPath, extraEnv: { WHATSAPP_DB_PATH: messageDbPath } });
  const saved = await callTool(first.base, '/mcp/write', 'whatsapp_set_contact_category', {
    participant_id: PEER, category: 'amigo',
  });
  assert.equal(failed(saved), false);
  await stop(first);
  assert.equal(existsSync(dbPath), true);
  assert.equal(existsSync(messageDbPath), false);

  const second = await boot({ dbPath, extraEnv: { WHATSAPP_DB_PATH: messageDbPath } });
  const got = await callTool(second.base, '/mcp/read', 'whatsapp_get_contact_category', {
    participant_id: PEER,
  });
  assert.deepEqual(got.payload, { participant_id: PEER, category: 'amigo' });
  assert.equal(existsSync(messageDbPath), false);
});

test('two concurrent MCP sessions stay usable at the same time', async () => {
  const service = await boot({ dbPath: join(tempDir(), 'categories.db') });
  const initialize = {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'it-client', version: '1.0.0' },
  };
  const [readInit, writeInit] = await Promise.all([
    rpc(service.base, '/mcp/read', 'initialize', initialize, 1),
    rpc(service.base, '/mcp/write', 'initialize', initialize, 2),
  ]);
  assert.equal(readInit.status, 200);
  assert.equal(writeInit.status, 200);
  assert.equal(readInit.body.result.serverInfo.name, 'whatsapp-contact-categories');
  assert.equal(writeInit.body.result.serverInfo.name, 'whatsapp-contact-categories');

  const [readTools, writeTools] = await Promise.all([
    listTools(service.base, '/mcp/read'),
    listTools(service.base, '/mcp/write'),
  ]);
  assert.deepEqual(readTools.map((tool) => tool.name), ['whatsapp_get_contact_category']);
  assert.deepEqual(writeTools.map((tool) => tool.name), ['whatsapp_set_contact_category']);

  const saved = await callTool(service.base, '/mcp/write', 'whatsapp_set_contact_category', {
    participant_id: OTHER, category: 'familiar',
  });
  assert.equal(failed(saved), false);
  const got = await callTool(service.base, '/mcp/read', 'whatsapp_get_contact_category', {
    participant_id: OTHER,
  });
  assert.deepEqual(got.payload, { participant_id: OTHER, category: 'familiar' });
});

test('store failure keeps MCP initialized and returns a generic error without leaking paths', async () => {
  const dir = tempDir();
  const notADirectory = join(dir, 'blocked');
  writeFileSync(notADirectory, 'x');
  const badDbPath = join(notADirectory, 'categories.db');
  const service = await boot({ dbPath: badDbPath });

  const tools = await listTools(service.base, '/mcp/read');
  assert.deepEqual(tools.map((tool) => tool.name), ['whatsapp_get_contact_category']);
  const got = await callTool(service.base, '/mcp/read', 'whatsapp_get_contact_category', { participant_id: PEER });
  assert.equal(got.isError, true);
  assert.equal(got.text, 'WhatsApp contact category store is unavailable.');
  assert.equal(got.text.includes(badDbPath), false);
  const set = await callTool(service.base, '/mcp/write', 'whatsapp_set_contact_category', {
    participant_id: PEER, category: 'amigo',
  });
  assert.equal(set.isError, true);
  assert.equal(set.text, 'WhatsApp contact category store is unavailable.');
});

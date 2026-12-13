import { createServer } from 'node:http';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { loadConfig } from './config.js';
import { handleWebhookVerification, verifyWebhookSignature, webhookPath } from './webhook.js';
import { openStore } from './store.js';
import { processWebhookPayload } from './process.js';

const port = Number(process.env.PORT ?? 3000);

// Stateless pattern (SDK-documented): one McpServer + one transport per request.
// Config and client are loaded once at startup and shared.
const config = await loadConfig();

// Receive-only sidecar (spec S11): no send tool, no egress to
// graph.facebook.com. The MCP surface stays registered (initialize works)
// with an empty tools/list; the store is the listening record.

// Message store (spec S10): keeps saving webhook events even when no agent
// is connected. DB path is volume-backed; if it cannot open, webhook events
// still answer 200 to Meta and the store failure is logged constructor-only.
let store = null;
try {
  store = openStore(process.env.WHATSAPP_DB_PATH ?? '/var/lib/whatsapp/whatsapp.db');
} catch (error) {
  console.error(JSON.stringify({ event: 'whatsapp_store_unavailable', error: error?.constructor?.name ?? 'Error' }));
}

function createSession() {
  const server = new McpServer({ name: 'whatsapp-sidecar', version: '0.2.0' });
  // Receive-only: no tools registered (spec S11).
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  server.connect(transport);
  return { server, transport };
}

async function handleMcpRequest(req, res, body) {
  const contentType = req.headers['content-type'];
  if (!contentType?.includes('application/json')) {
    res.writeHead(415, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'unsupported media type' }, id: body?.id ?? null }));
    return;
  }
  if (body && typeof body === 'object' && 'method' in body && body.method === 'tools/list') {
    // Receive-only: always empty, with or without credentials (spec S11).
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [] } }));
    return;
  }
  const session = createSession();
  res.on('close', () => session.server.close());
  await session.transport.handleRequest(req, res, body);
}

const httpServer = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  // Meta webhook endpoints (specs S6-S9).
  if (req.method === 'GET' && req.url?.startsWith(webhookPath())) {
    const verification = handleWebhookVerification({ url: new URL(req.url, 'http://sidecar'), verifyToken: config.verifyToken });
    res.writeHead(verification.status, { 'Content-Type': 'text/plain' });
    res.end(verification.body);
    return;
  }
  if (req.method === 'POST' && req.url?.startsWith(webhookPath())) {
    let raw = Buffer.alloc(0);
    req.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (raw.length > 128 * 1024) req.destroy();
    });
    req.on('end', () => {
      if (!verifyWebhookSignature({ rawBody: raw, signatureHeader: req.headers['x-hub-signature-256'], appSecret: config.appSecret })) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('unauthorized');
        return;
      }
      // Answer 200 fast, process in the background (spec S8).
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('EVENT_RECEIVED');
      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); } catch { return; }
      setImmediate(() => {
        if (store) processWebhookPayload(payload, store);
      });
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/mcp') {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 128 * 1024) req.destroy();
    });
    req.on('end', async () => {
      try {
        const body = raw ? JSON.parse(raw) : undefined;
        await handleMcpRequest(req, res, body);
      } catch (error) {
        console.error(JSON.stringify({ event: 'mcp_request_failure', error: error?.constructor?.name ?? 'Error', message: String(error?.message ?? '').slice(0, 120) }));
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'parse error' }, id: null }));
      }
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

httpServer.listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({ event: 'listening', port, mode: 'receive-only' }));
});

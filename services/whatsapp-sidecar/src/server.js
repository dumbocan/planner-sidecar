import { createServer } from 'node:http';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { loadConfig, configIsUsable } from './config.js';
import { createWhatsAppClient } from './whatsapp-client.js';
import { handleWebhookVerification, verifyWebhookSignature, webhookPath } from './webhook.js';
import { openStore } from './store.js';
import { processWebhookPayload } from './process.js';

const port = Number(process.env.PORT ?? 3000);

function result(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function failure(toolName, error) {
  // Mirror laia-imap-sidecar: generic envelope outward, constructor-only error class in logs.
  console.error(JSON.stringify({ event: 'whatsapp_tool_failure', tool: toolName, error: error?.constructor?.name ?? 'Error' }));
  return {
    content: [{ type: 'text', text: `WhatsApp send is unavailable (${toolName}).` }],
    isError: true,
  };
}

// Stateless pattern (SDK-documented): one McpServer + one transport per request.
// Config and client are loaded once at startup and shared.
const config = await loadConfig();
const client = createWhatsAppClient({ config });
const configUsable = configIsUsable(config);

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
  const server = new McpServer({ name: 'whatsapp-sidecar', version: '0.1.0' });
  server.registerTool('whatsapp_send_text', {
    description: 'Send one outbound text message over the WhatsApp Cloud API to an E.164 recipient (digits only). Bounded to 4096 chars; preview_url disabled. Incoming messages are not supported yet.',
    inputSchema: z.object({
      to: z.string().regex(/^\d{8,20}$/),
      text: z.string().min(1).max(4096),
    }),
  }, async (input) => {
    try { return result(await client.sendText(input)); } catch (error) { return failure('whatsapp_send_text', error); }
  });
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
  if (body && typeof body === 'object' && 'method' in body && body.method === 'tools/list' && !configUsable) {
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
  console.log(JSON.stringify({ event: 'listening', port, configUsable }));
});

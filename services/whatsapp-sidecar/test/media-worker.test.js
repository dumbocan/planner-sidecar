import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openStore } from '../src/store.js';
import { processWebhookPayload } from '../src/process.js';
import {
  isAllowedMetaUrl,
  isAllowedYcloudUrl,
  loadMediaWorkerConfig,
  processNextAttachmentJob,
  processNextTranscription,
  runMediaWorkerOnce,
} from '../src/media-worker.js';

const PEER = '34612345678';
const BUSINESS = '34600000000';
const T0 = 1700000000;
const SHA = (value) => createHash('sha256').update(value).digest('hex');

function makeWorkspace(t, envOverrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wa-media-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'whatsapp.db');
  const logs = [];
  const logger = { error: (line) => logs.push(String(line)) };
  const store = openStore(dbPath, { logger });
  const attachmentsDir = join(root, 'attachments');
  const secretsDir = join(root, 'secrets');
  mkdirSync(secretsDir, { recursive: true });
  const config = loadMediaWorkerConfig({
    WHATSAPP_DB_PATH: dbPath,
    WHATSAPP_ATTACHMENTS_DIR: attachmentsDir,
    WHATSAPP_SECRETS_DIR: secretsDir,
    WHATSAPP_MAX_MEDIA_BYTES: '1024',
    WHATSAPP_MEDIA_POLL_MS: '60000',
    WHATSAPP_MEDIA_LEASE_MS: '60000',
    WHATSAPP_FETCH_TIMEOUT_MS: '5000',
    WHATSAPP_TRANSCRIBE_PYTHON: '/fake/whisper-venv/bin/python',
    WHATSAPP_TRANSCRIBE_SCRIPT: '/fake/transcribe.py',
    WHATSAPP_HF_HOME: '/fake/hf-cache',
    WHATSAPP_WHISPER_MODEL: 'small-test',
    WHATSAPP_TRANSCRIBE_TIMEOUT_MS: '1000',
    WHATSAPP_TRANSCRIBE_MAX_STDOUT_BYTES: '1024',
    ...envOverrides,
  });
  return { root, dbPath, store, db: store.db, attachmentsDir, secretsDir, logs, logger, config };
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function bytesResponse(bytes, { status = 200, headers = {} } = {}) {
  return new Response(bytes, { status, headers });
}

function mediaPayload(id, type, media, timestamp = T0) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{
      from: PEER, id, timestamp: String(timestamp), type, [type]: media,
    }] } }] }],
  };
}

function echoMediaPayload(id, type, media, timestamp = T0) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'smb_message_echoes', value: { message_echoes: [{
      from: BUSINESS, to: PEER, id, timestamp: String(timestamp), type, [type]: media,
    }] } }] }],
  };
}

function historyMediaPayload(id, type, media, timestamp = T0) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'history', value: {
      metadata: { display_phone_number: BUSINESS },
      history: [{ threads: [{ id: PEER, messages: [{
        from: PEER, id, timestamp: String(timestamp), type, [type]: media,
      }] }] }],
    } }] }],
  };
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

function metaFetch(calls, {
  mediaId = '12345',
  mediaUrl = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic',
  graphBody = null,
  graphStatus = 200,
  download = null,
  downloadStatus = 200,
  downloadHeaders = {},
} = {}) {
  return async (url, options = {}) => {
    calls.push({ url, headers: options.headers ?? {}, redirect: options.redirect });
    if (url === `https://graph.facebook.com/v23.0/${mediaId}`) {
      if (graphStatus !== 200) return new Response('provider body', { status: graphStatus });
      return jsonResponse(graphBody ?? { url: mediaUrl, mime_type: 'image/jpeg' });
    }
    if (url === mediaUrl) {
      if (downloadStatus !== 200) return new Response('provider body', { status: downloadStatus });
      if (typeof download === 'function') return download(url, options);
      return bytesResponse(download ?? Buffer.from('synthetic-media-bytes'), {
        status: 200,
        headers: downloadHeaders,
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

function seedDownloadedAudio(ws, {
  id = 'wamid.audio1',
  relPath = '2023/11/wamid.audio1.ogg',
  bytes = Buffer.from('synthetic-audio-bytes'),
  type = 'audio',
} = {}) {
  const absolute = join(ws.attachmentsDir, relPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
  ws.store.saveMessage({
    messageId: id, waId: PEER, direction: 'in', origin: 'customer',
    timestamp: T0, type, text: null, conversationId: PEER, status: 'received',
  });
  ws.db.prepare(`
    INSERT INTO attachment_jobs (
      message_id, provider, media_id, media_url, mime_type, original_name,
      metadata_sha256, status, attempts, attachment_path, size_bytes, sha256,
      created_at, updated_at
    ) VALUES (?, 'meta', '12345', NULL, 'audio/ogg', NULL, NULL, 'downloaded', 1, ?, ?, ?, ?, ?)
  `).run(id, relPath, bytes.length, SHA(bytes), T0 * 1000, T0 * 1000);
  ws.db.prepare(`
    INSERT INTO message_transcripts (message_id, status, attempts, created_at, updated_at)
    VALUES (?, 'pending', 0, ?, ?)
  `).run(id, T0 * 1000, T0 * 1000);
  return { absolute, bytes };
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

test('worker config defaults use the documented local venv, script and HF cache', () => {
  const config = loadMediaWorkerConfig({});
  assert.equal(config.dbPath, '/var/lib/whatsapp/whatsapp.db');
  assert.equal(config.attachmentsDir, '/var/lib/whatsapp/attachments');
  assert.equal(config.secretsDir, '/run/secrets/whatsapp-sidecar');
  assert.equal(config.maxBytes, 100 * 1024 * 1024);
  assert.equal(config.transcribe.command, '/home/node/.openclaw/local-tools/whisper-venv/bin/python');
  assert.equal(config.transcribe.script, '/home/node/.openclaw/local-tools/transcribe.py');
  assert.equal(config.transcribe.hfHome, '/home/node/.openclaw/local-tools/hf-cache');
  assert.equal(config.transcribe.model, 'small');
});

test('additive schema migration preserves legacy production-shape messages and columns', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wa-media-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, 'whatsapp.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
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
    CREATE INDEX idx_messages_conversation ON messages (conversation_id, timestamp);
  `);
  legacy.prepare(`
    INSERT INTO messages VALUES ('wamid.legacy1', ?, 'in', 'customer', ?, 'text', 'Synthetic legacy', NULL, ?, 'read')
  `).run(PEER, T0, PEER);
  legacy.close();

  const store = openStore(dbPath, { logger: { error() {} } });
  assert.deepEqual(
    store.db.prepare("PRAGMA table_info('messages')").all().map((column) => column.name),
    ['message_id', 'wa_id', 'direction', 'origin', 'timestamp', 'type', 'text', 'media_id', 'conversation_id', 'status'],
  );
  const legacyRow = store.db.prepare("SELECT * FROM messages WHERE message_id = 'wamid.legacy1'").get();
  assert.equal(legacyRow.text, 'Synthetic legacy');
  assert.equal(legacyRow.direction, 'in');
  assert.equal(legacyRow.status, 'read');
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  assert.ok(tables.includes('attachment_jobs'));
  assert.ok(tables.includes('message_transcripts'));
  const [listed] = store.listMessages({ limit: 10 });
  assert.deepEqual(Object.keys(listed), [
    'message_id', 'conversation_id', 'direction', 'origin', 'timestamp', 'type', 'text', 'status',
    'transcript', 'transcript_status', 'attachment_path', 'attachment_status', 'original_name',
  ]);
  assert.equal(listed.message_id, 'wamid.legacy1');
  assert.equal(listed.conversation_id, PEER);
  assert.equal(listed.transcript, null);
  assert.equal(listed.transcript_status, null);
  assert.equal(listed.attachment_path, null);
  assert.equal(listed.attachment_status, null);
  assert.equal(listed.original_name, null);
  // Existing saveMessage contract still returns true for a plain text write.
  assert.equal(store.saveMessage({
    messageId: 'wamid.legacy2', waId: PEER, direction: 'in', origin: 'customer',
    timestamp: T0 + 1, type: 'text', text: 'Synthetic new', conversationId: PEER,
  }), true);
  // Statuses are a fixed closed set enforced by the schema.
  assert.throws(() => store.db.prepare(`
    INSERT INTO attachment_jobs (message_id, provider, status, created_at, updated_at)
    VALUES ('wamid.bad', 'meta', 'bogus', 1, 1)
  `).run());
  assert.throws(() => store.db.prepare(`
    INSERT INTO message_transcripts (message_id, status, created_at, updated_at)
    VALUES ('wamid.bad', 'bogus', 1, 1)
  `).run());
  store.db.close();
});

test('Meta live inbound media queues one job; echoes, history and text do not', (t) => {
  const ws = makeWorkspace(t);
  const expectedSha = SHA('synthetic-image');
  const saved = processWebhookPayload(mediaPayload('wamid.m1', 'image', {
    id: '1001', mime_type: 'image/jpeg', filename: 'Foto 1.JPG', sha256: expectedSha,
  }), ws.store);
  assert.equal(saved, 1);
  const row = ws.db.prepare("SELECT * FROM messages WHERE message_id = 'wamid.m1'").get();
  assert.equal(row.direction, 'in');
  assert.equal(row.origin, 'customer');
  assert.equal(row.type, 'image');
  assert.equal(row.text, null);
  assert.equal(row.media_id, '1001');
  assert.equal(row.conversation_id, PEER);
  let jobs = ws.db.prepare('SELECT * FROM attachment_jobs').all();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].message_id, 'wamid.m1');
  assert.equal(jobs[0].provider, 'meta');
  assert.equal(jobs[0].media_id, '1001');
  assert.equal(jobs[0].media_url, null);
  assert.equal(jobs[0].mime_type, 'image/jpeg');
  assert.equal(jobs[0].original_name, 'Foto 1.JPG');
  assert.equal(jobs[0].metadata_sha256, expectedSha);
  assert.equal(jobs[0].status, 'pending');
  assert.equal(jobs[0].attempts, 0);

  // Duplicate webhook does not create a second job.
  assert.equal(processWebhookPayload(mediaPayload('wamid.m1', 'image', { id: '1001' }), ws.store), 1);
  assert.equal(ws.db.prepare('SELECT COUNT(*) AS n FROM attachment_jobs').get().n, 1);

  // Echo of an image: stored out/app, never queued.
  assert.equal(processWebhookPayload(echoMediaPayload('wamid.e1', 'image', { id: '2002' }), ws.store), 1);
  assert.equal(ws.db.prepare("SELECT direction, origin FROM messages WHERE message_id = 'wamid.e1'").get().direction, 'out');
  // History image: stored in/customer, never queued.
  assert.equal(processWebhookPayload(historyMediaPayload('wamid.h1', 'image', { id: '3003' }), ws.store), 1);
  assert.equal(ws.db.prepare("SELECT direction, origin FROM messages WHERE message_id = 'wamid.h1'").get().origin, 'customer');
  // Live text: unchanged behavior, no job.
  assert.equal(processWebhookPayload({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [
      { from: PEER, id: 'wamid.t1', timestamp: String(T0), type: 'text', text: { body: 'Synthetic text' } },
    ] } }] }],
  }, ws.store), 1);
  assert.equal(ws.db.prepare("SELECT text, media_id FROM messages WHERE message_id = 'wamid.t1'").get().text, 'Synthetic text');
  // Live audio queues its own job.
  assert.equal(processWebhookPayload(mediaPayload('wamid.m2', 'audio', {
    id: '4004', mime_type: 'audio/ogg',
  }), ws.store), 1);
  jobs = ws.db.prepare('SELECT message_id, provider, media_id, status FROM attachment_jobs ORDER BY message_id').all()
    .map((row) => ({ ...row }));
  assert.deepEqual(jobs, [
    { message_id: 'wamid.m1', provider: 'meta', media_id: '1001', status: 'pending' },
    { message_id: 'wamid.m2', provider: 'meta', media_id: '4004', status: 'pending' },
  ]);
  assert.equal(ws.db.prepare('SELECT COUNT(*) AS n FROM message_transcripts').get().n, 0);
});

test('Meta download validates metadata, allowlists hosts, and stores atomically with 0640', async (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-meta-token-value\n');
  processWebhookPayload(mediaPayload('wamid.meta1', 'image', {
    id: '12345', mime_type: 'image/jpeg', filename: '../fotos/Foto 1.JPG',
  }), ws.store);
  const bytes = Buffer.from('synthetic-jpeg-bytes');
  const calls = [];
  const fetchImpl = metaFetch(calls, {
    graphBody: {
      url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic',
      mime_type: 'text/plain',
    },
    download: bytes,
    downloadHeaders: { 'content-type': 'text/plain' },
  });
  const now = () => T0 * 1000;
  const result = await runMediaWorkerOnce({
    db: ws.db, config: ws.config, fetchImpl, logger: ws.logger, now,
    spawnImpl: () => { throw new Error('must not transcribe image'); },
  });
  assert.deepEqual(result, { attachments: 1, transcripts: 0 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://graph.facebook.com/v23.0/12345');
  assert.equal(calls[0].headers.Authorization, 'Bearer fake-meta-token-value');
  assert.equal(calls[0].redirect, 'manual');
  assert.equal(calls[1].url, 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic');
  assert.equal(calls[1].headers.Authorization, 'Bearer fake-meta-token-value');

  const job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.meta1'").get();
  assert.equal(job.status, 'downloaded');
  assert.equal(job.attachment_path, '2023/11/wamid.meta1.jpg');
  assert.equal(job.mime_type, 'image/jpeg');
  assert.equal(job.original_name, 'Foto 1.JPG');
  assert.equal(job.size_bytes, bytes.length);
  assert.equal(job.sha256, SHA(bytes));
  assert.equal(job.error_code, null);
  assert.equal(job.attempts, 1);
  const absolute = join(ws.attachmentsDir, job.attachment_path);
  assert.deepEqual(readFileSync(absolute), bytes);
  assert.equal(statSync(absolute).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(dirname(absolute)), ['wamid.meta1.jpg']);
  assert.equal(ws.db.prepare('SELECT COUNT(*) AS n FROM message_transcripts').get().n, 0);
  const message = ws.db.prepare("SELECT * FROM messages WHERE message_id = 'wamid.meta1'").get();
  assert.equal(message.text, null);
  assert.equal(message.direction, 'in');
  assert.equal(message.origin, 'customer');
  const logs = ws.logs.join('\n');
  for (const forbidden of ['fake-meta-token-value', 'lookaside', 'graph.facebook.com', 'synthetic-jpeg-bytes', 'Foto 1']) {
    assert.ok(!logs.includes(forbidden), `logs must not contain ${forbidden}`);
  }
});

test('allowlist accepts only https provider hosts on Meta and YCloud', () => {
  assert.equal(isAllowedMetaUrl('https://lookaside.fbsbx.com/x'), true);
  assert.equal(isAllowedMetaUrl('https://scontent.xx.fbcdn.net/x'), true);
  assert.equal(isAllowedMetaUrl('https://fbcdn.net/x'), true);
  assert.equal(isAllowedMetaUrl('https://www.facebook.com/x'), true);
  assert.equal(isAllowedMetaUrl('http://lookaside.fbsbx.com/x'), false);
  assert.equal(isAllowedMetaUrl('https://lookaside.fbsbx.com.evil.example/x'), false);
  assert.equal(isAllowedMetaUrl('https://evilfbcdn.net/x'), false);
  assert.equal(isAllowedMetaUrl('https://user@lookaside.fbsbx.com/x'), false);
  assert.equal(isAllowedMetaUrl('https://lookaside.fbsbx.com:8443/x'), false);
  assert.equal(isAllowedMetaUrl('not a url'), false);
  assert.equal(isAllowedYcloudUrl('https://api.ycloud.com/v2/whatsapp/media/abc'), true);
  assert.equal(isAllowedYcloudUrl('http://api.ycloud.com/v2/whatsapp/media/abc'), false);
  assert.equal(isAllowedYcloudUrl('https://api.ycloud.com.evil.example/abc'), false);
  assert.equal(isAllowedYcloudUrl('https://user:pass@api.ycloud.com/abc'), false);
  assert.equal(isAllowedYcloudUrl('https://api.ycloud.com:8443/abc'), false);
});

test('Meta provider failures stay unavailable or failed with generic codes and no partial files', async (t) => {
  const ws = makeWorkspace(t, { WHATSAPP_MAX_MEDIA_BYTES: '4' });
  const now = () => T0 * 1000;
  processWebhookPayload(mediaPayload('wamid.badurl', 'image', {
    id: '12345', mime_type: 'image/jpeg',
  }), ws.store);
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  const badCalls = [];
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now,
    fetchImpl: metaFetch(badCalls, { graphBody: { url: 'https://evil.example/file' } }),
  });
  let job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.badurl'").get();
  assert.equal(job.status, 'failed');
  assert.equal(job.error_code, 'url_not_allowed');
  assert.equal(badCalls.length, 1);
  assert.deepEqual(listFiles(ws.attachmentsDir), []);

  // Disallowed redirect is never fetched.
  processWebhookPayload(mediaPayload('wamid.redirect', 'image', {
    id: '12345', mime_type: 'image/jpeg',
  }), ws.store);
  const redirectCalls = [];
  const redirectFetch = metaFetch(redirectCalls, {
    download: () => new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } }),
  });
  await runMediaWorkerOnce({ db: ws.db, config: ws.config, logger: ws.logger, now, fetchImpl: redirectFetch });
  job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.redirect'").get();
  assert.equal(job.status, 'failed');
  assert.equal(job.error_code, 'url_not_allowed');
  assert.deepEqual(redirectCalls.map((call) => call.url), [
    'https://graph.facebook.com/v23.0/12345',
    'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic',
  ]);
  assert.deepEqual(listFiles(ws.attachmentsDir), []);

  // Over the byte limit: error without any partial file.
  processWebhookPayload(mediaPayload('wamid.toobig', 'image', {
    id: '12345', mime_type: 'image/png',
  }), ws.store);
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now,
    fetchImpl: metaFetch([], { download: Buffer.from('0123456789') }),
  });
  job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.toobig'").get();
  assert.equal(job.status, 'failed');
  assert.equal(job.error_code, 'payload_too_large');
  assert.deepEqual(listFiles(ws.attachmentsDir), []);

  // Unsupported MIME type fails permanently.
  processWebhookPayload(mediaPayload('wamid.badmime', 'document', {
    id: '12345', mime_type: 'application/x-msdownload',
  }), ws.store);
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now,
    fetchImpl: metaFetch([], {
      graphBody: {
        url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic',
        mime_type: 'application/x-msdownload',
      },
      download: Buffer.from('ab'),
      downloadHeaders: { 'content-type': 'text/html' },
    }),
  });
  job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.badmime'").get();
  assert.equal(job.status, 'failed');
  assert.equal(job.error_code, 'unsupported_media_type');

  // Metadata sha256 mismatch removes the download.
  const wrong = SHA('different-bytes');
  processWebhookPayload(mediaPayload('wamid.badsha', 'image', {
    id: '12345', mime_type: 'image/jpeg', sha256: wrong,
  }), ws.store);
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now,
    fetchImpl: metaFetch([], { download: Buffer.from('ab') }),
  });
  job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.badsha'").get();
  assert.equal(job.status, 'failed');
  assert.equal(job.error_code, 'checksum_mismatch');
  assert.deepEqual(listFiles(ws.attachmentsDir), []);

  // Invalid media id never reaches the network.
  processWebhookPayload(mediaPayload('wamid.badid', 'image', { id: 'not-digits' }), ws.store);
  const idCalls = [];
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now,
    fetchImpl: metaFetch(idCalls),
  });
  job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.badid'").get();
  assert.equal(job.status, 'failed');
  assert.equal(job.error_code, 'invalid_media_reference');
  assert.equal(idCalls.length, 0);

  // Provider 404 marks unavailable without retry.
  processWebhookPayload(mediaPayload('wamid.gone', 'image', { id: '12345' }), ws.store);
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now,
    fetchImpl: metaFetch([], { graphStatus: 404 }),
  });
  job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.gone'").get();
  assert.equal(job.status, 'unavailable');
  assert.equal(job.error_code, 'media_unavailable');
  assert.equal(job.next_attempt_at, null);
  assert.equal(job.lease_until, null);
});

test('missing credentials mark Meta and YCloud jobs unavailable without network', async (t) => {
  const ws = makeWorkspace(t);
  const now = () => T0 * 1000;
  processWebhookPayload(mediaPayload('wamid.notoken', 'image', { id: '12345' }), ws.store);
  let fetchCalled = 0;
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now,
    fetchImpl: async () => { fetchCalled += 1; throw new Error('no network'); },
  });
  let job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.notoken'").get();
  assert.equal(job.status, 'unavailable');
  assert.equal(job.error_code, 'credentials_unavailable');
  assert.equal(fetchCalled, 0);

  // Signing secret alone is never used as the YCloud API key.
  writeFileSync(join(ws.secretsDir, 'ycloud-signing-secret'), 'fake-signing-secret');
  ws.store.saveMessage({
    messageId: 'wamid.ycloudnokey', waId: PEER, direction: 'in', origin: 'customer',
    timestamp: T0, type: 'image', text: null, conversationId: PEER, status: 'received',
    media: {
      provider: 'ycloud', mediaId: 'm1', link: 'https://api.ycloud.com/v2/whatsapp/media/synthetic',
      mimeType: 'image/png', filename: 'synthetic.png',
    },
    queueMedia: true,
  });
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now,
    fetchImpl: async () => { fetchCalled += 1; throw new Error('no network'); },
  });
  job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.ycloudnokey'").get();
  assert.equal(job.status, 'unavailable');
  assert.equal(job.error_code, 'credentials_unavailable');
  assert.equal(fetchCalled, 0);
  assert.ok(!ws.logs.join('\n').includes('fake-signing-secret'));
});

test('transient download failures retry with bounded backoff and exhaust to failed', async (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  processWebhookPayload(mediaPayload('wamid.retry', 'image', { id: '12345' }), ws.store);
  let clock = 1_000_000_000_000;
  let attempts = 0;
  const fetchImpl = metaFetch([], { graphStatus: 503 });
  const wrappedFetch = async (...args) => { attempts += 1; return fetchImpl(...args); };
  const ctx = {
    db: ws.db, config: ws.config, logger: ws.logger, fetchImpl: wrappedFetch,
    now: () => clock,
  };
  await runMediaWorkerOnce(ctx);
  let job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.retry'").get();
  assert.equal(job.status, 'pending');
  assert.equal(job.attempts, 1);
  assert.equal(job.error_code, 'download_transient_failure');
  assert.equal(job.lease_until, null);
  assert.equal(job.next_attempt_at, clock + 60000);
  assert.ok(job.next_attempt_at >= clock && job.next_attempt_at <= clock + 3600000);

  // Not due yet: one more tick does not poll or log.
  const logsBefore = ws.logs.length;
  assert.deepEqual(await runMediaWorkerOnce(ctx), { attachments: 0, transcripts: 0 });
  assert.equal(attempts, 1);
  assert.equal(ws.logs.length, logsBefore);

  clock = job.next_attempt_at;
  await runMediaWorkerOnce(ctx);
  job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.retry'").get();
  assert.equal(job.status, 'pending');
  assert.equal(job.attempts, 2);
  assert.equal(job.next_attempt_at, clock + 120000);
  assert.ok(job.next_attempt_at <= clock + 3600000);

  clock = job.next_attempt_at;
  await runMediaWorkerOnce(ctx);
  job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.retry'").get();
  assert.equal(job.status, 'failed');
  assert.equal(job.attempts, 3);
  assert.equal(job.error_code, 'download_transient_failure');
  assert.equal(job.next_attempt_at, null);
  assert.equal(job.lease_until, null);
  assert.equal(attempts, 3);
});

test('single worker lease prevents a concurrent claim; stale lease is reclaimed', async (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  processWebhookPayload(mediaPayload('wamid.lease', 'image', {
    id: '12345', mime_type: 'image/jpeg',
  }), ws.store);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push(url);
    if (url.includes('graph.facebook.com')) {
      await gate;
      return jsonResponse({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic' });
    }
    return bytesResponse(Buffer.from('image-bytes'), { headers: { 'content-type': 'image/jpeg' } });
  };
  const ctx = {
    db: ws.db, config: ws.config, logger: ws.logger, fetchImpl, now: () => T0 * 1000,
  };
  const first = processNextAttachmentJob(ctx);
  for (let i = 0; i < 100 && calls.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(calls.length, 1);
  assert.equal(await processNextAttachmentJob(ctx), false);
  assert.equal(calls.length, 1);
  release();
  assert.equal(await first, true);
  const job = ws.db.prepare("SELECT status FROM attachment_jobs WHERE message_id = 'wamid.lease'").get();
  assert.equal(job.status, 'downloaded');

  // Simulate a crashed worker: a stale downloading lease is reclaimed.
  processWebhookPayload(mediaPayload('wamid.stale', 'image', {
    id: '12345', mime_type: 'image/jpeg',
  }), ws.store);
  ws.db.prepare(`
    UPDATE attachment_jobs
       SET status = 'downloading', attempts = 1, lease_until = 'stale-token', lease_expires_at = ?
     WHERE message_id = 'wamid.stale'
  `).run(T0 * 1000 - 1);
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000,
    fetchImpl: metaFetch([], { download: Buffer.from('image-bytes') }),
  });
  const stale = ws.db.prepare("SELECT status, attempts, attachment_path FROM attachment_jobs WHERE message_id = 'wamid.stale'").get();
  assert.equal(stale.status, 'downloaded');
  assert.equal(stale.attempts, 2);
  assert.equal(stale.attachment_path, '2023/11/wamid.stale.retry-2.jpg');
});

test('path target rejects symlinked month directories and traversal names', async (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  processWebhookPayload(mediaPayload('wamid.traversal', 'image', {
    id: '12345', mime_type: 'image/jpeg', filename: '../../etc/passwd',
  }), ws.store);
  mkdirSync(ws.attachmentsDir, { recursive: true });
  const outside = join(ws.root, 'outside');
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(ws.attachmentsDir, '2023'), { recursive: true });
  symlinkSync(outside, join(ws.attachmentsDir, '2023', '11'));

  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000,
    fetchImpl: metaFetch([], { download: Buffer.from('image-bytes') }),
  });
  const job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.traversal'").get();
  assert.equal(job.status, 'failed');
  assert.equal(job.error_code, 'unsafe_path');
  assert.equal(lstatSync(join(ws.attachmentsDir, '2023')).isDirectory(), true);
  assert.deepEqual(readdirSync(outside), []);
});

test('YCloud download requires its own API key secret and writes the attachment', async (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws.secretsDir, 'ycloud-api-key'), 'fake-ycloud-api-key');
  writeFileSync(join(ws.secretsDir, 'ycloud-signing-secret'), 'fake-signing-secret');
  ws.store.saveMessage({
    messageId: 'wamid.y1', waId: PEER, direction: 'in', origin: 'customer',
    timestamp: T0, type: 'image', text: null, conversationId: PEER, status: 'received',
    media: {
      provider: 'ycloud', mediaId: 'm1', link: 'https://api.ycloud.com/v2/whatsapp/media/synthetic',
      mimeType: 'image/png', filename: 'synthetic.png', sha256: SHA(Buffer.from('ycloud-bytes')),
    },
    queueMedia: true,
  });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, headers: options.headers ?? {}, redirect: options.redirect });
    return bytesResponse(Buffer.from('ycloud-bytes'), { headers: { 'content-type': 'application/octet-stream' } });
  };
  const result = await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000, fetchImpl,
  });
  assert.deepEqual(result, { attachments: 1, transcripts: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.ycloud.com/v2/whatsapp/media/synthetic');
  assert.equal(calls[0].headers['X-API-Key'], 'fake-ycloud-api-key');
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.equal(calls[0].redirect, 'manual');
  const job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.y1'").get();
  assert.equal(job.status, 'downloaded');
  assert.equal(job.attachment_path, '2023/11/wamid.y1.png');
  assert.equal(job.mime_type, 'image/png');
  assert.equal(job.original_name, 'synthetic.png');
  assert.equal(job.sha256, SHA(Buffer.from('ycloud-bytes')));
  assert.deepEqual(readFileSync(join(ws.attachmentsDir, job.attachment_path)), Buffer.from('ycloud-bytes'));
  assert.ok(!ws.logs.join('\n').includes('fake-ycloud-api-key'));
  assert.ok(!ws.logs.join('\n').includes('fake-signing-secret'));

  // YCloud link must stay https on api.ycloud.com.
  ws.store.saveMessage({
    messageId: 'wamid.y2', waId: PEER, direction: 'in', origin: 'customer',
    timestamp: T0, type: 'image', text: null, conversationId: PEER, status: 'received',
    media: {
      provider: 'ycloud', mediaId: 'm2', link: 'https://api.ycloud.com.evil.example/v2/media',
      mimeType: 'image/png',
    },
    queueMedia: true,
  });
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000, fetchImpl,
  });
  const bad = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.y2'").get();
  assert.equal(bad.status, 'failed');
  assert.equal(bad.error_code, 'url_not_allowed');
  assert.equal(calls.length, 1);
});

test('transcription runs local python on a temp file, stores transcript, never calls a provider', async (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  processWebhookPayload(mediaPayload('wamid.audio1', 'audio', {
    id: '12345', mime_type: 'audio/ogg',
  }), ws.store);
  const audioBytes = Buffer.from('synthetic-audio-bytes');
  const calls = [];
  const audioUrl = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=audio';
  const fetchImpl = metaFetch(calls, {
    mediaUrl: audioUrl,
    graphBody: { url: audioUrl, mime_type: 'audio/ogg' },
    download: audioBytes,
    downloadHeaders: { 'content-type': 'audio/ogg; codecs=opus' },
  });
  const spawnCalls = [];
  const spawnImpl = (command, args, options) => {
    const content = readFileSync(args[1]);
    const child = fakeChild();
    spawnCalls.push({
      command, args, options, content,
      absolute: isAbsolute(args[1]),
      existed: existsSync(args[1]),
      tempDir: dirname(args[1]),
    });
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('Hola sintetica\n'));
      child.emit('close', 0, null);
    });
    return child;
  };
  const result = await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000,
    fetchImpl, spawnImpl,
  });
  assert.deepEqual(result, { attachments: 1, transcripts: 1 });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.url.startsWith('https://graph.facebook.com/') ||
    call.url.startsWith('https://lookaside.fbsbx.com/')));
  assert.equal(spawnCalls.length, 1);
  const spawn = spawnCalls[0];
  assert.equal(spawn.command, '/fake/whisper-venv/bin/python');
  assert.deepEqual(spawn.args.slice(0, 1), ['/fake/transcribe.py']);
  assert.equal(spawn.absolute, true);
  assert.equal(spawn.existed, true);
  assert.deepEqual(spawn.content, audioBytes);
  assert.ok(spawn.args[1].startsWith(tmpdir()));
  assert.equal(spawn.options.env.HF_HOME, '/fake/hf-cache');
  assert.equal(spawn.options.env.HF_HUB_OFFLINE, '1');
  assert.equal(spawn.options.env.WHISPER_MODEL, 'small-test');
  assert.deepEqual(spawn.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(existsSync(spawn.args[1]), false);
  assert.equal(existsSync(spawn.tempDir), false);

  const transcript = ws.db.prepare("SELECT * FROM message_transcripts WHERE message_id = 'wamid.audio1'").get();
  assert.equal(transcript.status, 'completed');
  assert.equal(transcript.transcript, 'Hola sintetica');
  assert.equal(transcript.model, 'small-test');
  assert.equal(transcript.error_code, null);
  assert.equal(transcript.attempts, 1);
  const job = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.audio1'").get();
  assert.equal(job.status, 'downloaded');
  assert.equal(job.attachment_path, '2023/11/wamid.audio1.ogg');
  const message = ws.db.prepare("SELECT * FROM messages WHERE message_id = 'wamid.audio1'").get();
  assert.deepEqual(
    [message.direction, message.origin, message.type, message.text, message.status],
    ['in', 'customer', 'audio', null, 'received'],
  );
  const [listed] = ws.store.listMessages({ limit: 5 });
  assert.deepEqual({
    message_id: listed.message_id,
    conversation_id: listed.conversation_id,
    direction: listed.direction,
    origin: listed.origin,
    timestamp: listed.timestamp,
    type: listed.type,
    text: listed.text,
    status: listed.status,
    transcript: listed.transcript,
    transcript_status: listed.transcript_status,
    attachment_path: listed.attachment_path,
    attachment_status: listed.attachment_status,
    original_name: listed.original_name,
  }, {
    message_id: 'wamid.audio1', conversation_id: PEER, direction: 'in', origin: 'customer',
    timestamp: T0, type: 'audio', text: null, status: 'received',
    transcript: 'Hola sintetica', transcript_status: 'completed',
    attachment_path: '2023/11/wamid.audio1.ogg', attachment_status: 'downloaded', original_name: null,
  });
  const logs = ws.logs.join('\n');
  for (const forbidden of ['Hola sintetica', 'synthetic-audio-bytes', spawn.args[1]]) {
    assert.ok(!logs.includes(forbidden), `logs must not contain ${forbidden}`);
  }
});

test('failed audio download creates no transcript job', async (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  processWebhookPayload(mediaPayload('wamid.audiofail', 'audio', { id: '12345' }), ws.store);
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000,
    fetchImpl: metaFetch([], { graphStatus: 404 }),
  });
  const job = ws.db.prepare("SELECT status FROM attachment_jobs WHERE message_id = 'wamid.audiofail'").get();
  assert.equal(job.status, 'unavailable');
  assert.equal(ws.db.prepare('SELECT COUNT(*) AS n FROM message_transcripts').get().n, 0);
});

test('transcription failures: non-zero, timeout, stdout cap and missing attachment', async (t) => {
  const ws = makeWorkspace(t);
  const noFetch = async () => { throw new Error('transcription must not use network'); };

  // Non-zero exit -> failed generic code; stderr content never logged.
  const seeded = seedDownloadedAudio(ws);
  let childRef;
  const spawnFailure = () => {
    childRef = fakeChild();
    setImmediate(() => {
      childRef.stderr.emit('data', Buffer.from('sensitive stderr content'));
      childRef.emit('close', 1, null);
    });
    return childRef;
  };
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000,
    fetchImpl: noFetch, spawnImpl: spawnFailure,
  });
  let transcript = ws.db.prepare("SELECT * FROM message_transcripts WHERE message_id = 'wamid.audio1'").get();
  assert.equal(transcript.status, 'failed');
  assert.equal(transcript.error_code, 'transcription_failed');
  assert.equal(transcript.transcript, null);
  assert.ok(!ws.logs.join('\n').includes('sensitive stderr content'));
  assert.equal(existsSync(seeded.absolute), true, 'stored attachment is preserved on failure');

  // Timeout kills the child -> failed generic code.
  const wsTimeout = makeWorkspace(t, { WHATSAPP_TRANSCRIBE_TIMEOUT_MS: '25' });
  seedDownloadedAudio(wsTimeout, { id: 'wamid.timeout' });
  let timeoutChild;
  const spawnTimeout = () => {
    timeoutChild = fakeChild();
    return timeoutChild;
  };
  await runMediaWorkerOnce({
    db: wsTimeout.db, config: wsTimeout.config, logger: wsTimeout.logger, now: () => T0 * 1000,
    fetchImpl: noFetch, spawnImpl: spawnTimeout,
  });
  transcript = wsTimeout.db.prepare("SELECT * FROM message_transcripts WHERE message_id = 'wamid.timeout'").get();
  assert.equal(transcript.status, 'failed');
  assert.equal(transcript.error_code, 'transcription_timeout');
  assert.equal(timeoutChild.killed, true);

  // Stdout cap kills the child and fails without storing partial text.
  const wsCap = makeWorkspace(t, { WHATSAPP_TRANSCRIBE_MAX_STDOUT_BYTES: '4' });
  seedDownloadedAudio(wsCap, { id: 'wamid.cap' });
  let capChild;
  const spawnCap = () => {
    capChild = fakeChild();
    setImmediate(() => {
      capChild.stdout.emit('data', Buffer.from('0123456789'));
      capChild.emit('close', 0, null);
    });
    return capChild;
  };
  await runMediaWorkerOnce({
    db: wsCap.db, config: wsCap.config, logger: wsCap.logger, now: () => T0 * 1000,
    fetchImpl: noFetch, spawnImpl: spawnCap,
  });
  transcript = wsCap.db.prepare("SELECT * FROM message_transcripts WHERE message_id = 'wamid.cap'").get();
  assert.equal(transcript.status, 'failed');
  assert.equal(transcript.error_code, 'transcript_too_large');
  assert.equal(transcript.transcript, null);
  assert.equal(capChild.killed, true);

  // Missing stored attachment fails without spawning.
  const wsMissing = makeWorkspace(t);
  const missing = seedDownloadedAudio(wsMissing, { id: 'wamid.missing' });
  rmSync(missing.absolute);
  let spawned = 0;
  await runMediaWorkerOnce({
    db: wsMissing.db, config: wsMissing.config, logger: wsMissing.logger, now: () => T0 * 1000,
    fetchImpl: noFetch, spawnImpl: () => { spawned += 1; return fakeChild(); },
  });
  transcript = wsMissing.db.prepare("SELECT * FROM message_transcripts WHERE message_id = 'wamid.missing'").get();
  assert.equal(transcript.status, 'failed');
  assert.equal(transcript.error_code, 'missing_attachment');
  assert.equal(spawned, 0);
});

function failingBodyResponse(error) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'image/jpeg' }),
    body: {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('partial-bytes');
        throw error;
      },
    },
  };
}

test('attachment lease fence ignores stale complete and removes only its own orphan file', async (t) => {
  const ws = makeWorkspace(t, { WHATSAPP_MEDIA_LEASE_MS: '1000' });
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  processWebhookPayload(mediaPayload('wamid.fence1', 'image', {
    id: '12345', mime_type: 'image/jpeg',
  }), ws.store);
  let releaseA;
  let markStarted;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const startedA = new Promise((resolve) => { markStarted = resolve; });
  const fetchA = async (url) => {
    if (url.includes('graph.facebook.com')) {
      markStarted();
      await gateA;
      return jsonResponse({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic' });
    }
    return bytesResponse(Buffer.from('A-bytes'), { headers: { 'content-type': 'image/jpeg' } });
  };
  const fetchB = metaFetch([], { download: Buffer.from('B-bytes') });
  const base = { db: ws.db, config: ws.config, logger: ws.logger };
  const aPromise = processNextAttachmentJob({ ...base, fetchImpl: fetchA, now: () => 1000 });
  await startedA;
  assert.equal(await processNextAttachmentJob({ ...base, fetchImpl: fetchB, now: () => 3001 }), true);
  const afterB = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.fence1'").get();
  assert.equal(afterB.status, 'downloaded');
  assert.equal(afterB.attempts, 2);
  assert.equal(afterB.attachment_path, '2023/11/wamid.fence1.retry-2.jpg');
  assert.deepEqual(readFileSync(join(ws.attachmentsDir, afterB.attachment_path)), Buffer.from('B-bytes'));
  const shaB = afterB.sha256;

  releaseA();
  await aPromise;
  const afterA = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.fence1'").get();
  assert.equal(afterA.status, 'downloaded');
  assert.equal(afterA.attempts, 2);
  assert.equal(afterA.attachment_path, afterB.attachment_path);
  assert.equal(afterA.sha256, shaB);
  assert.deepEqual(readFileSync(join(ws.attachmentsDir, afterA.attachment_path)), Buffer.from('B-bytes'));
  assert.equal(existsSync(join(ws.attachmentsDir, '2023/11/wamid.fence1.jpg')), false);
  assert.deepEqual(listFiles(ws.attachmentsDir).map((file) => file.slice(ws.attachmentsDir.length + 1)), [
    '2023/11/wamid.fence1.retry-2.jpg',
  ]);
});

test('attachment lease fence ignores stale failure and cannot overwrite a reclaimed job', async (t) => {
  const ws = makeWorkspace(t, { WHATSAPP_MEDIA_LEASE_MS: '1000' });
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  processWebhookPayload(mediaPayload('wamid.fence2', 'image', {
    id: '12345', mime_type: 'image/jpeg',
  }), ws.store);
  let releaseA;
  let markStarted;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const startedA = new Promise((resolve) => { markStarted = resolve; });
  const fetchA = async (url) => {
    if (url.includes('graph.facebook.com')) {
      markStarted();
      await gateA;
      return new Response('provider body', { status: 503 });
    }
    throw new Error('stale worker must not reach download');
  };
  const fetchB = metaFetch([], { download: Buffer.from('B-wins') });
  const base = { db: ws.db, config: ws.config, logger: ws.logger };
  const aPromise = processNextAttachmentJob({ ...base, fetchImpl: fetchA, now: () => 1000 });
  await startedA;
  await processNextAttachmentJob({ ...base, fetchImpl: fetchB, now: () => 3001 });
  const afterB = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.fence2'").get();
  assert.equal(afterB.status, 'downloaded');
  assert.equal(afterB.attempts, 2);
  assert.equal(afterB.attachment_path, '2023/11/wamid.fence2.retry-2.jpg');
  releaseA();
  await aPromise;
  const afterA = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.fence2'").get();
  assert.equal(afterA.status, 'downloaded');
  assert.equal(afterA.attempts, 2);
  assert.equal(afterA.error_code, null);
  assert.equal(afterA.attachment_path, afterB.attachment_path);
  assert.deepEqual(readFileSync(join(ws.attachmentsDir, afterA.attachment_path)), Buffer.from('B-wins'));
});

test('transcript lease fence ignores stale success and stale failure results', async (t) => {
  const ws = makeWorkspace(t, { WHATSAPP_MEDIA_LEASE_MS: '1000' });
  const base = { db: ws.db, config: ws.config, logger: ws.logger };

  // Stale success after reclaim must not overwrite B's completed transcript.
  seedDownloadedAudio(ws, { id: 'wamid.tfence1' });
  let releaseA;
  let markSpawned;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const spawnedA = new Promise((resolve) => { markSpawned = resolve; });
  let childA;
  const spawnA = () => {
    childA = fakeChild();
    markSpawned();
    return childA;
  };
  const spawnB = () => {
    const child = fakeChild();
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('Hola B'));
      child.emit('close', 0, null);
    });
    return child;
  };
  const aPromise = processNextTranscription({ ...base, now: () => 1000, spawnImpl: spawnA });
  await spawnedA;
  assert.equal(await processNextTranscription({
    ...base, now: () => 3001, spawnImpl: spawnB,
    fetchImpl: async () => { throw new Error('no fetch'); },
  }), true);
  let row = ws.db.prepare("SELECT * FROM message_transcripts WHERE message_id = 'wamid.tfence1'").get();
  assert.equal(row.status, 'completed');
  assert.equal(row.transcript, 'Hola B');
  assert.equal(row.attempts, 2);
  releaseA();
  setImmediate(() => {
    childA.stdout.emit('data', Buffer.from('Hola A-stale'));
    childA.emit('close', 0, null);
  });
  await aPromise;
  row = ws.db.prepare("SELECT * FROM message_transcripts WHERE message_id = 'wamid.tfence1'").get();
  assert.equal(row.status, 'completed');
  assert.equal(row.transcript, 'Hola B');
  assert.equal(row.attempts, 2);

  // Stale failure after reclaim must not turn B's completed transcript into failed.
  seedDownloadedAudio(ws, { id: 'wamid.tfence2' });
  let releaseA2;
  let markSpawned2;
  const gateA2 = new Promise((resolve) => { releaseA2 = resolve; });
  const spawnedA2 = new Promise((resolve) => { markSpawned2 = resolve; });
  let childA2;
  const spawnA2 = () => {
    childA2 = fakeChild();
    markSpawned2();
    return childA2;
  };
  const spawnB2 = () => {
    const child = fakeChild();
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('Hola B2'));
      child.emit('close', 0, null);
    });
    return child;
  };
  const a2Promise = processNextTranscription({ ...base, now: () => 1000, spawnImpl: spawnA2 });
  await spawnedA2;
  await processNextTranscription({ ...base, now: () => 3001, spawnImpl: spawnB2 });
  let row2 = ws.db.prepare("SELECT * FROM message_transcripts WHERE message_id = 'wamid.tfence2'").get();
  assert.equal(row2.status, 'completed');
  assert.equal(row2.transcript, 'Hola B2');
  releaseA2();
  setImmediate(() => {
    childA2.stderr.emit('data', Buffer.from('stale error'));
    childA2.emit('close', 1, null);
  });
  await a2Promise;
  row2 = ws.db.prepare("SELECT * FROM message_transcripts WHERE message_id = 'wamid.tfence2'").get();
  assert.equal(row2.status, 'completed');
  assert.equal(row2.transcript, 'Hola B2');
  assert.equal(row2.error_code, null);
});

test('store waits for a concurrent worker BEGIN IMMEDIATE instead of dropping a write', async (t) => {
  const ws = makeWorkspace(t);
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(ws.dbPath)});
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('locked\\n');
    setTimeout(() => {
      db.exec('COMMIT');
      db.close();
      process.exit(0);
    }, 300);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill(); } catch { /* already exited */ } });
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(String(chunk)));
  const exitPromise = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`lock child exit ${code}`))));
  });
  await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('lock child never reported locked')), 5000);
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      if (buffer.includes('locked\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', reject);
  });
  const startedAt = Date.now();
  const saved = ws.store.saveMessage({
    messageId: 'wamid.busy', waId: PEER, direction: 'in', origin: 'customer',
    timestamp: T0, type: 'text', text: 'Synthetic busy write', conversationId: PEER,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(saved, true);
  assert.ok(elapsed >= 100, `saveMessage should wait for the worker transaction (elapsed ${elapsed}ms, ${stderr.join('')})`);
  assert.equal(
    ws.db.prepare("SELECT text FROM messages WHERE message_id = 'wamid.busy'").get().text,
    'Synthetic busy write',
  );
  await exitPromise;
});

test('colliding message ids produce distinct attachment paths without overwriting bytes', async (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  const longPrefix = `wamid.${'a'.repeat(140)}`;
  const ids = ['wamid.a/b', 'wamid.a_b', `${longPrefix}1`, `${longPrefix}2`];
  for (const id of ids) {
    processWebhookPayload(mediaPayload(id, 'image', {
      id: '12345', mime_type: 'image/jpeg',
    }), ws.store);
  }
  let downloadCount = 0;
  const fetchImpl = async (url) => {
    if (url.includes('graph.facebook.com')) {
      return jsonResponse({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic' });
    }
    downloadCount += 1;
    return bytesResponse(Buffer.from(`synthetic-bytes-${downloadCount}`), {
      headers: { 'content-type': 'image/jpeg' },
    });
  };
  const result = await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000, fetchImpl,
  });
  assert.equal(result.attachments, 4);
  assert.equal(downloadCount, 4);
  const jobs = ws.db.prepare('SELECT * FROM attachment_jobs ORDER BY message_id').all();
  assert.equal(jobs.length, 4);
  const paths = jobs.map((job) => job.attachment_path);
  assert.equal(new Set(paths).size, 4);
  assert.ok(paths.includes('2023/11/wamid.a%2Fb.jpg'));
  assert.ok(paths.includes('2023/11/wamid.a_b.jpg'));
  assert.equal(new Set(jobs.map((job) => job.sha256)).size, 4);
  for (const job of jobs) {
    assert.equal(job.status, 'downloaded');
    const bytes = readFileSync(join(ws.attachmentsDir, job.attachment_path));
    assert.equal(SHA(bytes), job.sha256);
  }
  assert.equal(listFiles(ws.attachmentsDir).length, 4);
});

test('stream/body network and abort errors retry transiently while bad data stays permanent', async (t) => {
  const ws = makeWorkspace(t);
  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-token');
  processWebhookPayload(mediaPayload('wamid.streamnet', 'image', {
    id: '12345', mime_type: 'image/jpeg',
  }), ws.store);
  processWebhookPayload(mediaPayload('wamid.streamabort', 'image', {
    id: '12345', mime_type: 'image/jpeg',
  }), ws.store);
  const graphUrl = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic';
  const clock = 2_000_000_000_000;
  const failingFetch = (error) => async (url) => {
    if (url.includes('graph.facebook.com')) return jsonResponse({ url: graphUrl, mime_type: 'image/jpeg' });
    return failingBodyResponse(error);
  };
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => clock,
    fetchImpl: failingFetch(new TypeError('network terminated')),
  });
  let net = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.streamnet'").get();
  assert.equal(net.status, 'pending');
  assert.equal(net.error_code, 'download_transient_failure');
  assert.equal(net.attempts, 1);
  assert.equal(net.next_attempt_at, clock + 60000);
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => clock,
    fetchImpl: failingFetch(new DOMException('The operation was aborted', 'AbortError')),
  });
  const aborted = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.streamabort'").get();
  assert.equal(aborted.status, 'pending');
  assert.equal(aborted.error_code, 'download_transient_failure');
  assert.equal(aborted.attempts, 1);
  assert.equal(aborted.next_attempt_at, clock + 60000);
  assert.deepEqual(listFiles(ws.attachmentsDir), []);

  // Retry attempt uses a distinct final path; initial nice path is never written.
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => clock + 60000,
    fetchImpl: metaFetch([], { download: Buffer.from('ok-bytes') }),
  });
  net = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.streamnet'").get();
  assert.equal(net.status, 'downloaded');
  assert.equal(net.attempts, 2);
  assert.equal(net.attachment_path, '2023/11/wamid.streamnet.retry-2.jpg');
  assert.equal(existsSync(join(ws.attachmentsDir, '2023/11/wamid.streamnet.jpg')), false);
  assert.deepEqual(readFileSync(join(ws.attachmentsDir, net.attachment_path)), Buffer.from('ok-bytes'));

  // Bad data/type/checksum failures stay permanent (no retry scheduled).
  const bad = makeWorkspace(t);
  writeFileSync(join(bad.secretsDir, 'system-user-token'), 'fake-token');
  processWebhookPayload(mediaPayload('wamid.badtype', 'document', {
    id: '12345', mime_type: 'application/x-msdownload',
  }), bad.store);
  processWebhookPayload(mediaPayload('wamid.badsha2', 'image', {
    id: '12345', mime_type: 'image/jpeg', sha256: SHA('other'),
  }), bad.store);
  await runMediaWorkerOnce({
    db: bad.db, config: bad.config, logger: bad.logger, now: () => T0 * 1000,
    fetchImpl: metaFetch([], {
      graphBody: {
        url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic',
        mime_type: 'application/x-msdownload',
      },
      download: Buffer.from('bad-bytes'),
      downloadHeaders: { 'content-type': 'text/html' },
    }),
  });
  for (const id of ['wamid.badtype', 'wamid.badsha2']) {
    const job = bad.db.prepare('SELECT * FROM attachment_jobs WHERE message_id = ?').get(id);
    assert.equal(job.status, 'failed');
    assert.equal(job.attempts, 1);
    assert.equal(job.next_attempt_at, null);
    assert.ok(['unsupported_media_type', 'checksum_mismatch'].includes(job.error_code));
  }
});

test('credential-unavailable jobs requeue when secrets appear, without busy-looping before', async (t) => {
  const ws = makeWorkspace(t);
  processWebhookPayload(mediaPayload('wamid.waitmeta', 'image', {
    id: '12345', mime_type: 'image/jpeg',
  }), ws.store);
  ws.store.saveMessage({
    messageId: 'wamid.waitycloud', waId: PEER, direction: 'in', origin: 'customer',
    timestamp: T0, type: 'image', text: null, conversationId: PEER, status: 'received',
    media: {
      provider: 'ycloud', mediaId: 'm1', link: 'https://api.ycloud.com/v2/whatsapp/media/synthetic',
      mimeType: 'image/jpeg', filename: 'synthetic.jpg',
    },
    queueMedia: true,
  });
  let fetchCalls = 0;
  const noNetwork = async () => { fetchCalls += 1; throw new Error('must not fetch without credentials'); };
  await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000, fetchImpl: noNetwork,
  });
  assert.equal(fetchCalls, 0);
  for (const job of ws.db.prepare('SELECT * FROM attachment_jobs').all()) {
    assert.equal(job.status, 'unavailable');
    assert.equal(job.error_code, 'credentials_unavailable');
    assert.equal(job.attempts, 1);
    assert.equal(job.lease_until, null);
  }
  const logsBefore = ws.logs.length;
  assert.deepEqual(await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000 + 5000, fetchImpl: noNetwork,
  }), { attachments: 0, transcripts: 0 });
  assert.equal(fetchCalls, 0);
  assert.equal(ws.logs.length, logsBefore);
  for (const job of ws.db.prepare('SELECT * FROM attachment_jobs').all()) {
    assert.equal(job.status, 'unavailable');
    assert.equal(job.attempts, 1);
  }

  writeFileSync(join(ws.secretsDir, 'system-user-token'), 'fake-meta-token');
  writeFileSync(join(ws.secretsDir, 'ycloud-api-key'), 'fake-ycloud-key');
  const urls = [];
  const fetchImpl = async (url, options = {}) => {
    urls.push({ url, headers: options.headers ?? {} });
    if (url.includes('graph.facebook.com')) {
      return jsonResponse({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=synthetic' });
    }
    return bytesResponse(Buffer.from('recovered-bytes'), { headers: { 'content-type': 'image/jpeg' } });
  };
  const result = await runMediaWorkerOnce({
    db: ws.db, config: ws.config, logger: ws.logger, now: () => T0 * 1000 + 10000, fetchImpl,
  });
  assert.deepEqual(result, { attachments: 2, transcripts: 0 });
  const meta = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.waitmeta'").get();
  assert.equal(meta.status, 'downloaded');
  assert.equal(meta.attempts, 1);
  assert.equal(meta.attachment_path, '2023/11/wamid.waitmeta.jpg');
  const ycloud = ws.db.prepare("SELECT * FROM attachment_jobs WHERE message_id = 'wamid.waitycloud'").get();
  assert.equal(ycloud.status, 'downloaded');
  assert.equal(ycloud.attempts, 1);
  assert.equal(ycloud.attachment_path, '2023/11/wamid.waitycloud.jpg');
  assert.equal(urls.length, 3);
  assert.ok(urls.some((call) => call.headers['X-API-Key'] === 'fake-ycloud-key'));
});

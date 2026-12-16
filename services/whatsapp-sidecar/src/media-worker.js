// Dedicated attachment download + local transcription worker. Runs as its own
// container over the shared whatsapp-state volume; never sends anything and
// never sends audio to a model provider. Logs only generic event/status/code
// fields (never URLs, tokens, filenames or content).

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const DEFAULT_DB_PATH = '/var/lib/whatsapp/whatsapp.db';
const DEFAULT_ATTACHMENTS_DIR = '/var/lib/whatsapp/attachments';
const DEFAULT_SECRETS_DIR = '/run/secrets/whatsapp-sidecar';
const DEFAULT_MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const DEFAULT_POLL_MS = 5000;
const DEFAULT_FETCH_TIMEOUT_MS = 120000;
const DEFAULT_JOB_MAX_ATTEMPTS = 3;
const DEFAULT_LEASE_MS = 60000;
const DEFAULT_TRANSCRIBE_PYTHON = '/home/node/.openclaw/local-tools/whisper-venv/bin/python';
const DEFAULT_TRANSCRIBE_SCRIPT = '/home/node/.openclaw/local-tools/transcribe.py';
const DEFAULT_HF_HOME = '/home/node/.openclaw/local-tools/hf-cache';
const DEFAULT_WHISPER_MODEL = 'small';
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 120000;
const DEFAULT_MAX_TRANSCRIPT_BYTES = 64 * 1024;
const RETRY_BASE_MS = 60000;
const RETRY_MAX_MS = 3600000;
const MAX_REDIRECTS = 3;

const MIME_EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['video/mp4', 'mp4'],
  ['video/3gpp', '3gp'],
  ['video/quicktime', 'mov'],
  ['video/webm', 'webm'],
  ['application/pdf', 'pdf'],
  ['application/msword', 'doc'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.ms-excel', 'xls'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['application/vnd.ms-powerpoint', 'ppt'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
  ['text/plain', 'txt'],
  ['text/csv', 'csv'],
  ['application/zip', 'zip'],
  ['audio/ogg', 'ogg'],
  ['audio/opus', 'opus'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp4', 'm4a'],
  ['audio/aac', 'aac'],
  ['audio/amr', 'amr'],
  ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav'],
  ['audio/webm', 'weba'],
]);

class MediaError extends Error {
  constructor(code, { retryable = false, unavailable = false } = {}) {
    super(code);
    this.code = code;
    this.retryable = retryable;
    this.unavailable = unavailable;
  }
}

function positiveInt(value, fallback) {
  const parsed = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadMediaWorkerConfig(env = process.env) {
  const secretsDir = env.WHATSAPP_SECRETS_DIR ?? DEFAULT_SECRETS_DIR;
  return {
    dbPath: env.WHATSAPP_DB_PATH ?? DEFAULT_DB_PATH,
    attachmentsDir: env.WHATSAPP_ATTACHMENTS_DIR ?? DEFAULT_ATTACHMENTS_DIR,
    secretsDir,
    metaTokenFile: join(secretsDir, 'system-user-token'),
    ycloudApiKeyFile: join(secretsDir, 'ycloud-api-key'),
    maxBytes: positiveInt(env.WHATSAPP_MAX_MEDIA_BYTES, DEFAULT_MAX_MEDIA_BYTES),
    pollMs: positiveInt(env.WHATSAPP_MEDIA_POLL_MS, DEFAULT_POLL_MS),
    fetchTimeoutMs: positiveInt(env.WHATSAPP_FETCH_TIMEOUT_MS, DEFAULT_FETCH_TIMEOUT_MS),
    jobMaxAttempts: positiveInt(env.WHATSAPP_MEDIA_MAX_ATTEMPTS, DEFAULT_JOB_MAX_ATTEMPTS),
    leaseMs: positiveInt(env.WHATSAPP_MEDIA_LEASE_MS, DEFAULT_LEASE_MS),
    transcribe: {
      command: env.WHATSAPP_TRANSCRIBE_PYTHON ?? DEFAULT_TRANSCRIBE_PYTHON,
      script: env.WHATSAPP_TRANSCRIBE_SCRIPT ?? DEFAULT_TRANSCRIBE_SCRIPT,
      hfHome: env.WHATSAPP_HF_HOME ?? DEFAULT_HF_HOME,
      model: env.WHATSAPP_WHISPER_MODEL ?? DEFAULT_WHISPER_MODEL,
      timeoutMs: positiveInt(env.WHATSAPP_TRANSCRIBE_TIMEOUT_MS, DEFAULT_TRANSCRIBE_TIMEOUT_MS),
      maxStdoutBytes: positiveInt(env.WHATSAPP_TRANSCRIBE_MAX_STDOUT_BYTES, DEFAULT_MAX_TRANSCRIPT_BYTES),
    },
  };
}

function hasNoCredentials(url) {
  return url.username === '' && url.password === '';
}

function isAllowedMetaHost(hostname) {
  const host = hostname.toLowerCase();
  return host === 'lookaside.fbsbx.com' ||
    host === 'fbcdn.net' || host.endsWith('.fbcdn.net') ||
    host === 'facebook.com' || host.endsWith('.facebook.com');
}

export function isAllowedMetaUrl(value) {
  if (typeof value !== 'string') return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && hasNoCredentials(url) &&
    (url.port === '' || url.port === '443') && isAllowedMetaHost(url.hostname);
}

function isAllowedMetaApiUrl(value) {
  if (typeof value !== 'string') return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && hasNoCredentials(url) &&
    (url.port === '' || url.port === '443') && url.hostname.toLowerCase() === 'graph.facebook.com';
}

export function isAllowedYcloudUrl(value) {
  if (typeof value !== 'string') return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && hasNoCredentials(url) &&
    (url.port === '' || url.port === '443') && url.hostname.toLowerCase() === 'api.ycloud.com';
}

function normalizeMime(value) {
  if (typeof value !== 'string') return null;
  const base = value.split(';', 1)[0].trim().toLowerCase();
  return base.length > 0 ? base : null;
}

function chooseMime(candidates) {
  for (const candidate of candidates) {
    const mime = normalizeMime(candidate);
    if (mime && MIME_EXTENSIONS.has(mime)) return mime;
  }
  return null;
}

function sanitizeOriginalName(name) {
  if (typeof name !== 'string') return null;
  const base = name.replace(/\\/g, '/').split('/').pop() ?? '';
  let clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (clean.length === 0 || clean === '.' || clean === '..') return null;
  if (clean.length > 255) clean = clean.slice(0, 255);
  return clean;
}

function safeMessageId(messageId) {
  if (typeof messageId !== 'string' || messageId.length === 0) return null;
  // Injective percent-encoding of every byte outside [A-Za-z0-9._-] keeps
  // distinct provider ids distinct on disk (no sanitization collisions or
  // traversal). Ordinary wamid ids stay human-readable.
  let safe = '';
  for (const byte of Buffer.from(messageId, 'utf8')) {
    const char = String.fromCharCode(byte);
    safe += /[A-Za-z0-9._-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  safe = safe.replace(/^\.+/, (dots) => '%2E'.repeat(dots.length));
  if (safe.length === 0 || safe === '.' || safe === '..') return null;
  if (safe.length > 120) {
    const suffix = createHash('sha256').update(messageId).digest('hex').slice(0, 12);
    safe = `${safe.slice(0, 96)}-${suffix}`;
  }
  return safe;
}

function normalizeExpectedSha256(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^[A-Za-z0-9+/]{43}=$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === 32) return decoded.toString('hex');
  }
  return null;
}

function logEvent(logger, event, fields = {}) {
  logger.error(JSON.stringify({ event, ...fields }));
}

async function readSecretFile(filePath) {
  try {
    const value = (await fs.readFile(filePath, 'utf8')).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function withImmediate(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may not have started */ }
    throw error;
  }
}

function retryDelay(attempts) {
  const delay = RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1);
  return Math.min(delay, RETRY_MAX_MS);
}

function newLeaseToken() {
  return randomBytes(16).toString('hex');
}

function claimAttachmentJob(db, now, config) {
  return withImmediate(db, () => {
    db.prepare(`
      UPDATE attachment_jobs
         SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
             error_code = CASE WHEN attempts >= ? THEN 'retry_exhausted' ELSE error_code END,
             lease_until = NULL,
             lease_expires_at = NULL,
             updated_at = ?
       WHERE status = 'downloading' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
    `).run(config.jobMaxAttempts, config.jobMaxAttempts, now, now);
    const row = db.prepare(`
      SELECT a.message_id, a.provider, a.media_id, a.media_url, a.mime_type,
             a.original_name, a.metadata_sha256, a.attempts, m.timestamp AS message_timestamp
        FROM attachment_jobs a
        LEFT JOIN messages m ON m.message_id = a.message_id
       WHERE a.status = 'pending'
         AND a.lease_until IS NULL
         AND (a.next_attempt_at IS NULL OR a.next_attempt_at <= ?)
       ORDER BY a.created_at ASC, a.message_id ASC
       LIMIT 1
    `).get(now);
    if (!row) return null;
    const attempts = row.attempts + 1;
    const leaseToken = newLeaseToken();
    db.prepare(`
      UPDATE attachment_jobs
         SET status = 'downloading', attempts = ?, lease_until = ?, lease_expires_at = ?, updated_at = ?
       WHERE message_id = ?
    `).run(attempts, leaseToken, now + config.leaseMs, now, row.message_id);
    return { ...row, attempts, lease_until: leaseToken };
  });
}

function failAttachmentJob(db, job, outcome, config, now, logger) {
  const delay = retryDelay(job.attempts);
  let status;
  let nextAttemptAt = null;
  if (outcome.retryable && job.attempts < config.jobMaxAttempts) {
    status = 'pending';
    nextAttemptAt = now + delay;
  } else if (outcome.unavailable) {
    status = 'unavailable';
  } else {
    status = 'failed';
  }
  const result = db.prepare(`
    UPDATE attachment_jobs
       SET status = ?, next_attempt_at = ?, lease_until = NULL, lease_expires_at = NULL,
           error_code = ?, updated_at = ?
     WHERE message_id = ? AND status = 'downloading' AND lease_until = ?
  `).run(status, nextAttemptAt, outcome.code, now, job.message_id, job.lease_until);
  if (result.changes === 0) return false;
  logEvent(logger, 'whatsapp_attachment_job', { status, code: outcome.code });
  return true;
}

function completeAttachmentJob(db, job, outcome, now) {
  return withImmediate(db, () => {
    const result = db.prepare(`
      UPDATE attachment_jobs
         SET status = 'downloaded', attachment_path = ?, size_bytes = ?, sha256 = ?,
             mime_type = ?, original_name = ?, error_code = NULL,
             next_attempt_at = NULL, lease_until = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE message_id = ? AND status = 'downloading' AND lease_until = ?
    `).run(
      outcome.relPath, outcome.sizeBytes, outcome.sha256, outcome.mimeType,
      outcome.originalName, now, job.message_id, job.lease_until,
    );
    if (result.changes === 0) return false;
    const message = db.prepare('SELECT type FROM messages WHERE message_id = ?').get(job.message_id);
    if (message?.type === 'audio') {
      // Only a downloaded audio attachment gets a transcript job.
      db.prepare(`
        INSERT INTO message_transcripts (message_id, status, attempts, created_at, updated_at)
        VALUES (?, 'pending', 0, ?, ?)
        ON CONFLICT(message_id) DO NOTHING
      `).run(job.message_id, now, now);
    }
    return true;
  });
}

async function cancelBody(response) {
  try { await response.body?.cancel?.(); } catch { /* ignore */ }
}

async function fetchWithRedirects(fetchImpl, url, options, validateUrl, timeoutMs) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!validateUrl(current)) throw new MediaError('url_not_allowed');
    let response;
    try {
      response = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        headers: options.headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof MediaError) throw error;
      throw new MediaError('download_transient_failure', { retryable: true });
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await cancelBody(response);
    if (!location) throw new MediaError('provider_error');
    let next;
    try { next = new URL(location, current).toString(); } catch { throw new MediaError('url_not_allowed'); }
    if (!validateUrl(next)) throw new MediaError('url_not_allowed');
    current = next;
  }
  throw new MediaError('redirect_limit');
}

function responseFailure(response) {
  if (response.status === 404 || response.status === 410) {
    return new MediaError('media_unavailable', { unavailable: true });
  }
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    return new MediaError('download_transient_failure', { retryable: true });
  }
  if (response.status === 401 || response.status === 403) {
    return new MediaError('provider_rejected');
  }
  return new MediaError('provider_error');
}

async function readJsonLimited(response, maxBytes) {
  let text;
  try {
    text = await response.text();
  } catch {
    throw new MediaError('download_transient_failure', { retryable: true });
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new MediaError('provider_error');
  try {
    return JSON.parse(text);
  } catch {
    throw new MediaError('provider_error');
  }
}

async function prepareSafeTarget(baseDir, relPath) {
  const parts = relPath.split('/');
  if (parts.length !== 3 || parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
    throw new MediaError('unsafe_path');
  }
  try {
    await fs.mkdir(baseDir, { recursive: true, mode: 0o750 });
    const baseStat = await fs.lstat(baseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) throw new MediaError('unsafe_path');
    const baseReal = await fs.realpath(baseDir);
    let current = baseReal;
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      try {
        await fs.mkdir(current, { mode: 0o750 });
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new MediaError('unsafe_path');
      const real = await fs.realpath(current);
      if (real !== current || !real.startsWith(baseReal + '/')) throw new MediaError('unsafe_path');
    }
    const target = join(current, parts[parts.length - 1]);
    if (!target.startsWith(baseReal + '/')) throw new MediaError('unsafe_path');
    try {
      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new MediaError('unsafe_path');
    } catch (error) {
      if (error instanceof MediaError) throw error;
      if (error?.code !== 'ENOENT') throw error;
    }
    return { target, baseReal };
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError('storage_failure');
  }
}

async function verifySafeStoredPath(baseDir, relPath) {
  try {
    const baseReal = await fs.realpath(baseDir);
    const parts = relPath.split('/');
    if (parts.length === 0 || parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
      throw new MediaError('unsafe_path');
    }
    const target = join(baseReal, ...parts);
    if (!target.startsWith(baseReal + '/')) throw new MediaError('unsafe_path');
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new MediaError('unsafe_path');
    const real = await fs.realpath(target);
    if (!real.startsWith(baseReal + '/')) throw new MediaError('unsafe_path');
    return { real, baseReal };
  } catch (error) {
    if (error instanceof MediaError) throw error;
    if (error?.code === 'ENOENT') throw new MediaError('missing_attachment');
    throw new MediaError('storage_failure');
  }
}

async function writeAll(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
    if (!bytesWritten) throw new MediaError('storage_failure');
    offset += bytesWritten;
  }
}

async function streamResponseToTemp(response, tmpPath, maxBytes) {
  let handle = null;
  try {
    handle = await fs.open(tmpPath, 'wx', 0o640);
  } catch {
    await fs.unlink(tmpPath).catch(() => {});
    throw new MediaError('storage_failure');
  }
  const hash = createHash('sha256');
  let size = 0;
  try {
    if (response.body) {
      for await (const chunk of response.body) {
        let buffer;
        try {
          buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        } catch {
          throw new MediaError('invalid_media_data');
        }
        size += buffer.length;
        if (size > maxBytes) throw new MediaError('payload_too_large');
        hash.update(buffer);
        try {
          await writeAll(handle, buffer);
        } catch {
          throw new MediaError('storage_failure');
        }
      }
    }
    try {
      await handle.sync();
      await handle.close();
    } catch {
      throw new MediaError('storage_failure');
    }
    handle = null;
    return { size, sha256: hash.digest('hex') };
  } catch (error) {
    if (handle) {
      try { await handle.close(); } catch { /* ignore */ }
    }
    await fs.unlink(tmpPath).catch(() => {});
    if (error instanceof MediaError) throw error;
    // Body stream/network/timeout/abort errors are transient; bad data, MIME
    // and checksum errors are thrown as permanent MediaError codes elsewhere.
    throw new MediaError('download_transient_failure', { retryable: true });
  }
}

async function persistDownload({ job, response, ctx, mimeCandidates, originalName, expectedSha256 }) {
  const { config } = ctx;
  const mimeType = chooseMime(mimeCandidates);
  if (!mimeType) {
    await cancelBody(response);
    return { ok: false, code: 'unsupported_media_type' };
  }
  const extension = MIME_EXTENSIONS.get(mimeType);
  const safeId = safeMessageId(job.message_id);
  if (!safeId) {
    await cancelBody(response);
    return { ok: false, code: 'invalid_media_reference' };
  }
  const timestampSeconds = Number.isFinite(job.message_timestamp)
    ? job.message_timestamp
    : Math.floor(ctx.now() / 1000);
  const date = new Date(timestampSeconds * 1000);
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  // First attempt keeps the canonical path; retries use an attempt-specific
  // path so a stale worker cannot overwrite a reclaimed attempt's file.
  const attemptSuffix = job.attempts > 1 ? `.retry-${job.attempts}` : '';
  const relPath = `${year}/${month}/${safeId}${attemptSuffix}.${extension}`;
  const contentLength = response.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > config.maxBytes) {
    await cancelBody(response);
    return { ok: false, code: 'payload_too_large' };
  }
  let prepared;
  try {
    prepared = await prepareSafeTarget(config.attachmentsDir, relPath);
  } catch (error) {
    await cancelBody(response);
    return { ok: false, code: error instanceof MediaError ? error.code : 'storage_failure' };
  }
  const tmpPath = join(dirname(prepared.target), `.tmp-${randomBytes(8).toString('hex')}`);
  let streamed;
  try {
    streamed = await streamResponseToTemp(response, tmpPath, config.maxBytes);
  } catch (error) {
    await cancelBody(response);
    if (error instanceof MediaError) {
      return {
        ok: false, code: error.code,
        retryable: error.retryable, unavailable: error.unavailable,
      };
    }
    return { ok: false, code: 'storage_failure' };
  }
  if (expectedSha256 && streamed.sha256 !== expectedSha256) {
    await fs.unlink(tmpPath).catch(() => {});
    return { ok: false, code: 'checksum_mismatch' };
  }
  const cleanName = sanitizeOriginalName(originalName);
  try {
    await fs.chmod(tmpPath, 0o640);
    await fs.rename(tmpPath, prepared.target);
    const verified = await verifySafeStoredPath(config.attachmentsDir, relPath);
    if (verified.real !== prepared.target) throw new MediaError('unsafe_path');
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    const code = error instanceof MediaError && error.code !== 'missing_attachment'
      ? error.code
      : 'storage_failure';
    return { ok: false, code };
  }
  return {
    ok: true,
    relPath,
    sizeBytes: streamed.size,
    sha256: streamed.sha256,
    mimeType,
    originalName: cleanName,
  };
}

function outcomeFromError(error) {
  if (error instanceof MediaError) {
    return { ok: false, code: error.code, retryable: error.retryable, unavailable: error.unavailable };
  }
  return { ok: false, code: 'internal_error' };
}

async function downloadMeta(job, ctx) {
  const token = await readSecretFile(ctx.config.metaTokenFile);
  if (!token) return { ok: false, code: 'credentials_unavailable', unavailable: true };
  if (typeof job.media_id !== 'string' || !/^\d{1,64}$/.test(job.media_id)) {
    return { ok: false, code: 'invalid_media_reference' };
  }
  const headers = { Authorization: `Bearer ${token}` };
  try {
    const metaResponse = await fetchWithRedirects(
      ctx.fetchImpl,
      `https://graph.facebook.com/v23.0/${job.media_id}`,
      { headers },
      isAllowedMetaApiUrl,
      ctx.config.fetchTimeoutMs,
    );
    if (!metaResponse.ok) {
      await cancelBody(metaResponse);
      throw responseFailure(metaResponse);
    }
    const meta = await readJsonLimited(metaResponse, 65536);
    const downloadUrl = typeof meta?.url === 'string' ? meta.url : null;
    if (!downloadUrl || !isAllowedMetaUrl(downloadUrl)) throw new MediaError('url_not_allowed');
    const downloadResponse = await fetchWithRedirects(
      ctx.fetchImpl,
      downloadUrl,
      { headers },
      isAllowedMetaUrl,
      ctx.config.fetchTimeoutMs,
    );
    if (!downloadResponse.ok) {
      await cancelBody(downloadResponse);
      throw responseFailure(downloadResponse);
    }
    const expectedSha256 = normalizeExpectedSha256(job.metadata_sha256) ??
      normalizeExpectedSha256(meta?.sha256);
    return await persistDownload({
      job,
      response: downloadResponse,
      ctx,
      mimeCandidates: [job.mime_type, meta?.mime_type, downloadResponse.headers.get('content-type')],
      originalName: job.original_name,
      expectedSha256,
    });
  } catch (error) {
    return outcomeFromError(error);
  }
}

async function downloadYcloud(job, ctx) {
  const apiKey = await readSecretFile(ctx.config.ycloudApiKeyFile);
  if (!apiKey) return { ok: false, code: 'credentials_unavailable', unavailable: true };
  if (!isAllowedYcloudUrl(job.media_url)) return { ok: false, code: 'url_not_allowed' };
  const headers = { 'X-API-Key': apiKey };
  try {
    const response = await fetchWithRedirects(
      ctx.fetchImpl,
      job.media_url,
      { headers },
      isAllowedYcloudUrl,
      ctx.config.fetchTimeoutMs,
    );
    if (!response.ok) {
      await cancelBody(response);
      throw responseFailure(response);
    }
    return await persistDownload({
      job,
      response,
      ctx,
      mimeCandidates: [job.mime_type, response.headers.get('content-type')],
      originalName: job.original_name,
      expectedSha256: normalizeExpectedSha256(job.metadata_sha256),
    });
  } catch (error) {
    return outcomeFromError(error);
  }
}

function normalizeContext(context) {
  return {
    ...context,
    fetchImpl: context.fetchImpl ?? globalThis.fetch,
    spawnImpl: context.spawnImpl ?? spawn,
    logger: context.logger ?? console,
    now: typeof context.now === 'function' ? context.now : () => context.now ?? Date.now(),
  };
}

async function removeOwnAttemptFile(baseDir, relPath) {
  try {
    const verified = await verifySafeStoredPath(baseDir, relPath);
    const expected = join(verified.baseReal, ...relPath.split('/'));
    if (verified.real !== expected) return;
    await fs.unlink(verified.real);
  } catch {
    /* missing or unsafe: nothing of ours to remove */
  }
}

export async function processNextAttachmentJob(rawContext) {
  const ctx = normalizeContext(rawContext);
  await requeueCredentialUnavailableJobs(ctx);
  const now = ctx.now();
  const job = claimAttachmentJob(ctx.db, now, ctx.config);
  if (!job) return false;
  let outcome;
  try {
    if (job.provider === 'meta') outcome = await downloadMeta(job, ctx);
    else if (job.provider === 'ycloud') outcome = await downloadYcloud(job, ctx);
    else outcome = { ok: false, code: 'invalid_media_reference' };
  } catch (error) {
    outcome = outcomeFromError(error);
  }
  if (outcome.ok) {
    let committed = false;
    let commitError = false;
    try {
      committed = completeAttachmentJob(ctx.db, job, outcome, ctx.now());
    } catch {
      commitError = true;
    }
    if (committed) {
      logEvent(ctx.logger, 'whatsapp_attachment_job', { status: 'downloaded' });
    } else {
      // Stale lease (or failed terminal commit): remove only this attempt's
      // own orphan file; another worker's state/file stays untouched.
      await removeOwnAttemptFile(ctx.config.attachmentsDir, outcome.relPath);
      if (commitError) {
        failAttachmentJob(ctx.db, job, { code: 'storage_failure' }, ctx.config, ctx.now(), ctx.logger);
      }
    }
  } else {
    failAttachmentJob(ctx.db, job, outcome, ctx.config, ctx.now(), ctx.logger);
  }
  return true;
}

function claimTranscript(db, now, config) {
  return withImmediate(db, () => {
    db.prepare(`
      UPDATE message_transcripts
         SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
             error_code = CASE WHEN attempts >= ? THEN 'transcription_retry_exhausted' ELSE error_code END,
             lease_until = NULL,
             lease_expires_at = NULL,
             updated_at = ?
       WHERE status = 'transcribing' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
    `).run(config.jobMaxAttempts, config.jobMaxAttempts, now, now);
    const row = db.prepare(`
      SELECT message_id, attempts
        FROM message_transcripts
       WHERE status = 'pending'
         AND lease_until IS NULL
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC, message_id ASC
       LIMIT 1
    `).get(now);
    if (!row) return null;
    const attempts = row.attempts + 1;
    const leaseToken = newLeaseToken();
    db.prepare(`
      UPDATE message_transcripts
         SET status = 'transcribing', attempts = ?, lease_until = ?, lease_expires_at = ?, updated_at = ?
       WHERE message_id = ?
    `).run(attempts, leaseToken, now + config.leaseMs, now, row.message_id);
    return { ...row, attempts, lease_until: leaseToken };
  });
}

function finishTranscript(db, transcript, outcome, now) {
  const statement = outcome.ok
    ? db.prepare(`
        UPDATE message_transcripts
           SET status = 'completed', transcript = ?, model = ?, error_code = NULL,
               next_attempt_at = NULL, lease_until = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE message_id = ? AND status = 'transcribing' AND lease_until = ?
      `)
    : db.prepare(`
        UPDATE message_transcripts
           SET status = 'failed', transcript = NULL, error_code = ?,
               next_attempt_at = NULL, lease_until = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE message_id = ? AND status = 'transcribing' AND lease_until = ?
      `);
  const result = outcome.ok
    ? statement.run(outcome.transcript, outcome.model, now, transcript.message_id, transcript.lease_until)
    : statement.run(outcome.code, now, transcript.message_id, transcript.lease_until);
  if (result.changes === 0) return null;
  return outcome.ok ? 'completed' : 'failed';
}

function transcribeWithSpawn(ctx, audioPath) {
  return new Promise((resolve) => {
    const { command, script, hfHome, model, timeoutMs, maxStdoutBytes } = ctx.config.transcribe;
    let child;
    try {
      child = ctx.spawnImpl(command, [script, audioPath], {
        env: {
          ...process.env,
          HF_HOME: hfHome,
          HF_HUB_OFFLINE: '1',
          WHISPER_MODEL: model,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ ok: false, code: 'transcription_failed' });
      return;
    }
    let settled = false;
    let stdoutBytes = 0;
    const chunks = [];
    let timer;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    timer = setTimeout(() => {
      try { child.kill?.('SIGKILL'); } catch { /* ignore */ }
      finish({ ok: false, code: 'transcription_timeout' });
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buffer.length;
      if (stdoutBytes > maxStdoutBytes) {
        try { child.kill?.('SIGKILL'); } catch { /* ignore */ }
        finish({ ok: false, code: 'transcript_too_large' });
        return;
      }
      chunks.push(buffer);
    });
    // Discard stderr content: never log it.
    child.stderr?.on('data', () => {});
    child.on('error', () => finish({ ok: false, code: 'transcription_failed' }));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code === 0 && signal == null) {
        finish({
          ok: true,
          transcript: Buffer.concat(chunks).toString('utf8').trim(),
          model,
        });
      } else {
        finish({ ok: false, code: 'transcription_failed' });
      }
    });
  });
}

export async function processNextTranscription(rawContext) {
  const ctx = normalizeContext(rawContext);
  const now = ctx.now();
  const transcript = claimTranscript(ctx.db, now, ctx.config);
  if (!transcript) return false;
  let outcome;
  let tempDir = null;
  try {
    const job = ctx.db.prepare(`
      SELECT attachment_path, status FROM attachment_jobs WHERE message_id = ?
    `).get(transcript.message_id);
    if (!job || job.status !== 'downloaded' || typeof job.attachment_path !== 'string') {
      throw new MediaError('missing_attachment');
    }
    const verified = await verifySafeStoredPath(ctx.config.attachmentsDir, job.attachment_path);
    tempDir = await fs.mkdtemp(join(tmpdir(), 'wa-transcribe-'));
    const extension = extname(verified.real);
    const tempAudio = join(tempDir, `audio${/^\.[A-Za-z0-9]{1,8}$/.test(extension) ? extension : ''}`);
    await fs.copyFile(verified.real, tempAudio);
    outcome = await transcribeWithSpawn(ctx, tempAudio);
  } catch (error) {
    outcome = error instanceof MediaError
      ? { ok: false, code: error.code }
      : { ok: false, code: 'transcription_failed' };
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
  const status = finishTranscript(ctx.db, transcript, outcome, ctx.now());
  if (status) {
    logEvent(ctx.logger, 'whatsapp_message_transcript', {
      status,
      ...(outcome.ok ? {} : { code: outcome.code }),
    });
  }
  return true;
}

async function requeueCredentialUnavailableJobs(ctx) {
  const metaJobs = ctx.db.prepare(`
    SELECT 1 AS present FROM attachment_jobs
     WHERE provider = 'meta' AND status = 'unavailable' AND error_code = 'credentials_unavailable'
     LIMIT 1
  `).get();
  const ycloudJobs = ctx.db.prepare(`
    SELECT 1 AS present FROM attachment_jobs
     WHERE provider = 'ycloud' AND status = 'unavailable' AND error_code = 'credentials_unavailable'
     LIMIT 1
  `).get();
  if (!metaJobs && !ycloudJobs) return;
  const metaKey = metaJobs ? await readSecretFile(ctx.config.metaTokenFile) : null;
  const ycloudKey = ycloudJobs ? await readSecretFile(ctx.config.ycloudApiKeyFile) : null;
  if (!metaKey && !ycloudKey) return;
  const now = ctx.now();
  withImmediate(ctx.db, () => {
    const requeue = (provider) => {
      ctx.db.prepare(`
        UPDATE attachment_jobs
           SET status = 'pending', attempts = 0, error_code = NULL, next_attempt_at = NULL,
               lease_until = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE provider = ? AND status = 'unavailable' AND error_code = 'credentials_unavailable'
      `).run(now, provider);
    };
    if (metaKey) requeue('meta');
    if (ycloudKey) requeue('ycloud');
  });
}

export async function runMediaWorkerOnce(rawContext) {
  const ctx = normalizeContext(rawContext);
  const result = { attachments: 0, transcripts: 0 };
  while (await processNextAttachmentJob(ctx)) result.attachments += 1;
  while (await processNextTranscription(ctx)) result.transcripts += 1;
  return result;
}

export function startMediaWorker(rawContext) {
  const ctx = normalizeContext(rawContext);
  let running = false;
  let stopped = false;
  let lastErrorName = null;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await runMediaWorkerOnce(ctx);
      lastErrorName = null;
    } catch (error) {
      const name = error?.constructor?.name ?? 'Error';
      if (name !== lastErrorName) {
        lastErrorName = name;
        logEvent(ctx.logger, 'whatsapp_media_worker_error', { error: name });
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, ctx.config.pollMs);
  void tick();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadMediaWorkerConfig(process.env);
  let db;
  try {
    db = new DatabaseSync(config.dbPath);
    db.exec('PRAGMA busy_timeout = 5000;');
  } catch (error) {
    console.error(JSON.stringify({
      event: 'whatsapp_media_worker_unavailable',
      error: error?.constructor?.name ?? 'Error',
    }));
    process.exit(1);
  }
  const worker = startMediaWorker({ db, config });
  console.log(JSON.stringify({ event: 'whatsapp_media_worker_started' }));
  const shutdown = () => {
    worker.stop();
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

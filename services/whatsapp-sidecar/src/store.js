// SQLite message store (spec S10). node:sqlite, zero new npm deps, WAL mode.
// Persists inbound messages (in/customer), app echoes (out/app) and status
// updates, keyed by message_id, regardless of any agent being connected.
// Runs in the whatsapp-state volume (/var/lib/whatsapp).

import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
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
CREATE INDEX IF NOT EXISTS idx_messages_conversation
  ON messages (conversation_id, timestamp);
CREATE TABLE IF NOT EXISTS attachment_jobs (
  message_id       TEXT PRIMARY KEY,
  provider         TEXT NOT NULL CHECK (provider IN ('meta','ycloud')),
  media_id         TEXT,
  media_url        TEXT,
  mime_type        TEXT,
  original_name    TEXT,
  metadata_sha256  TEXT,
  status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','downloading','downloaded','unavailable','failed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER,
  lease_until      TEXT,
  lease_expires_at INTEGER,
  attachment_path  TEXT,
  size_bytes       INTEGER,
  sha256           TEXT,
  error_code       TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachment_jobs_status
  ON attachment_jobs (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_attachment_jobs_lease
  ON attachment_jobs (status, lease_until);
CREATE TABLE IF NOT EXISTS message_transcripts (
  message_id       TEXT PRIMARY KEY,
  status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','transcribing','completed','failed')),
  transcript       TEXT,
  model            TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  INTEGER,
  lease_until      TEXT,
  lease_expires_at INTEGER,
  error_code       TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_transcripts_status
  ON message_transcripts (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_message_transcripts_lease
  ON message_transcripts (status, lease_until);
`;

export function openStore(dbPath, { logger = console } = {}) {
  const db = new DatabaseSync(dbPath);
  // Wait for a concurrent worker transaction instead of dropping a valid
  // webhook write on the first SQLITE_BUSY.
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);

  const insert = db.prepare(`
    INSERT INTO messages (message_id, wa_id, direction, origin, timestamp, type, text, media_id, conversation_id, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO NOTHING
  `);
  const updateStatus = db.prepare('UPDATE messages SET status = ? WHERE message_id = ?');
  const insertJob = db.prepare(`
    INSERT INTO attachment_jobs (
      message_id, provider, media_id, media_url, mime_type, original_name,
      metadata_sha256, status, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    ON CONFLICT(message_id) DO NOTHING
  `);

  function enqueueJob(record, now) {
    const media = record.media;
    if (!media || typeof media !== 'object') return;
    const provider = media.provider === 'ycloud' ? 'ycloud' : 'meta';
    const mediaId = typeof media.mediaId === 'string' && media.mediaId.length > 0 ? media.mediaId : null;
    const link = typeof media.link === 'string' && media.link.length > 0 ? media.link : null;
    if (provider === 'meta' && !mediaId) return;
    if (provider === 'ycloud' && !link) return;
    insertJob.run(
      record.messageId,
      provider,
      mediaId,
      provider === 'ycloud' ? link : null,
      typeof media.mimeType === 'string' && media.mimeType.length > 0 ? media.mimeType : null,
      typeof media.filename === 'string' && media.filename.length > 0 ? media.filename : null,
      typeof media.sha256 === 'string' && media.sha256.length > 0 ? media.sha256 : null,
      now,
      now,
    );
  }

  function saveMessage(record) {
    try {
      db.exec('BEGIN IMMEDIATE');
      const result = insert.run(
        record.messageId, record.waId ?? null, record.direction, record.origin,
        record.timestamp ?? null, record.type ?? null, record.text ?? null,
        record.mediaId ?? null, record.conversationId ?? null, record.status ?? 'received',
      );
      // Queue only a newly stored live inbound media message, in the same
      // transaction as its row so the message and job never diverge.
      if (result.changes > 0 && record.queueMedia === true &&
          record.direction === 'in' && record.origin === 'customer') {
        enqueueJob(record, Date.now());
      }
      db.exec('COMMIT');
      return true;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction may not have started */ }
      logger.error(JSON.stringify({ event: 'whatsapp_store_failure', error: error?.constructor?.name ?? 'Error' }));
      return false;
    }
  }

  function applyStatus(messageId, status) {
    try {
      updateStatus.run(status, messageId);
    } catch (error) {
      logger.error(JSON.stringify({ event: 'whatsapp_store_failure', error: error?.constructor?.name ?? 'Error' }));
    }
  }

  // Column list is the caller-visible contract: no wa_id (identical to
  // conversation_id), no media_id or provider URL. Attachment and transcript
  // columns are additive projections of the worker tables.
  function listMessages({ conversationId = null, from = null, to = null, cursor = null, limit }) {
    const clauses = [];
    const params = [];
    if (conversationId !== null) {
      clauses.push('m.conversation_id = ?');
      params.push(conversationId);
    }
    if (from !== null) {
      clauses.push('m.timestamp >= ?');
      params.push(from);
    }
    if (to !== null) {
      clauses.push('m.timestamp < ?');
      params.push(to);
    }
    if (cursor !== null) {
      // Keyset after (timestamp DESC, message_id DESC). SQLite sorts NULL
      // timestamps last, so a non-NULL cursor still lets them through next.
      if (cursor.timestamp === null) {
        clauses.push('(m.timestamp IS NULL AND m.message_id < ?)');
        params.push(cursor.messageId);
      } else {
        clauses.push('(m.timestamp < ? OR (m.timestamp = ? AND m.message_id < ?) OR m.timestamp IS NULL)');
        params.push(cursor.timestamp, cursor.timestamp, cursor.messageId);
      }
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`;
    return db.prepare(`
      SELECT m.message_id, m.conversation_id, m.direction, m.origin, m.timestamp, m.type, m.text, m.status,
             t.transcript AS transcript,
             t.status AS transcript_status,
             a.attachment_path AS attachment_path,
             a.status AS attachment_status,
             a.original_name AS original_name
      FROM messages m
      LEFT JOIN attachment_jobs a ON a.message_id = m.message_id
      LEFT JOIN message_transcripts t ON t.message_id = m.message_id
      ${where}
      ORDER BY m.timestamp DESC, m.message_id DESC
      LIMIT ?
    `).all(...params, limit);
  }

  return { db, saveMessage, applyStatus, listMessages };
}

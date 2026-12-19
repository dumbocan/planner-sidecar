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
CREATE INDEX IF NOT EXISTS idx_messages_timestamp
  ON messages (timestamp);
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
CREATE TABLE IF NOT EXISTS message_ingest (
  ingest_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS message_reader_state (
  reader     TEXT PRIMARY KEY,
  acked_seq  INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS message_reader_delivery (
  reader        TEXT PRIMARY KEY,
  delivered_seq INTEGER NOT NULL DEFAULT 0
);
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
  const insertIngest = db.prepare('INSERT INTO message_ingest (message_id) VALUES (?)');
  // Future-only initial scope: a new reader starts at the ingestion head that
  // exists at store open, never backfilling older history rows. Existing
  // reader state survives restarts unchanged.
  db.prepare(`
    INSERT INTO message_reader_state (reader, acked_seq)
    SELECT 'default', COALESCE((SELECT MAX(ingest_seq) FROM message_ingest), 0)
    WHERE NOT EXISTS (SELECT 1 FROM message_reader_state WHERE reader = 'default')
  `).run();
  // Highest sequence returned by a read, used to reject forged cursors that
  // would acknowledge messages the agent has not seen yet.
  db.prepare(`
    INSERT INTO message_reader_delivery (reader, delivered_seq)
    SELECT 'default', COALESCE((SELECT acked_seq FROM message_reader_state WHERE reader = 'default'), 0)
    WHERE NOT EXISTS (SELECT 1 FROM message_reader_delivery WHERE reader = 'default')
  `).run();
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
      // Ingestion order is assigned once on first insert; duplicates and
      // provider history sync are no-ops here, so historical messages never
      // become incremental future items.
      if (result.changes > 0 && record.history !== true &&
          typeof record.messageId === 'string' && record.messageId.length > 0) {
        insertIngest.run(record.messageId);
      }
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
  const MESSAGE_COLUMNS = `
    m.message_id, m.conversation_id, m.direction, m.origin, m.timestamp, m.type, m.text, m.status,
    t.transcript AS transcript,
    t.status AS transcript_status,
    a.attachment_path AS attachment_path,
    a.status AS attachment_status,
    a.original_name AS original_name`;

  function buildWhere({ conversationId = null, from = null, to = null, text = null, direction = null, cursor = null }) {
    const clauses = [];
    const params = [];
    if (conversationId !== null) {
      clauses.push('m.conversation_id = ?');
      params.push(conversationId);
    }
    if (direction !== null) {
      clauses.push('m.direction = ?');
      params.push(direction);
    }
    if (from !== null) {
      clauses.push('m.timestamp >= ?');
      params.push(from);
    }
    if (to !== null) {
      clauses.push('m.timestamp < ?');
      params.push(to);
    }
    if (text !== null) {
      // Escape LIKE wildcards so caller text is a literal substring.
      const escaped = text.replace(/[\\%_]/g, '\\$&');
      clauses.push("lower(m.text) LIKE lower(?) ESCAPE '\\'");
      params.push(`%${escaped}%`);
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
    return { where: clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`, params };
  }

  function listMessages({ conversationId = null, from = null, to = null, cursor = null, limit }) {
    const { where, params } = buildWhere({ conversationId, from, to, cursor });
    return db.prepare(`
      SELECT ${MESSAGE_COLUMNS}
      FROM messages m
      LEFT JOIN attachment_jobs a ON a.message_id = m.message_id
      LEFT JOIN message_transcripts t ON t.message_id = m.message_id
      ${where}
      ORDER BY m.timestamp DESC, m.message_id DESC
      LIMIT ?
    `).all(...params, limit);
  }

  function searchMessages({ conversationId = null, from = null, to = null, text = null, direction = null, cursor = null, limit }) {
    const { where, params } = buildWhere({ conversationId, from, to, text, direction, cursor });
    return db.prepare(`
      SELECT ${MESSAGE_COLUMNS}
      FROM messages m
      LEFT JOIN attachment_jobs a ON a.message_id = m.message_id
      LEFT JOIN message_transcripts t ON t.message_id = m.message_id
      ${where}
      ORDER BY m.timestamp DESC, m.message_id DESC
      LIMIT ?
    `).all(...params, limit);
  }

  function readNewMessages({ limit }) {
    const state = db.prepare("SELECT acked_seq FROM message_reader_state WHERE reader = 'default'").get();
    const rows = db.prepare(`
      SELECT ${MESSAGE_COLUMNS}, i.ingest_seq AS _ingest_seq
      FROM message_ingest i
      JOIN messages m ON m.message_id = i.message_id
      LEFT JOIN attachment_jobs a ON a.message_id = m.message_id
      LEFT JOIN message_transcripts t ON t.message_id = m.message_id
      WHERE i.ingest_seq > ?
      ORDER BY i.ingest_seq ASC
      LIMIT ?
    `).all(state?.acked_seq ?? 0, limit);
    const messages = rows.map(({ _ingest_seq, ...message }) => message);
    const lastSeq = rows.length > 0 ? rows[rows.length - 1]._ingest_seq : null;
    if (lastSeq !== null) {
      db.prepare(`
        UPDATE message_reader_delivery SET delivered_seq = ?
        WHERE reader = 'default' AND delivered_seq < ?
      `).run(lastSeq, lastSeq);
    }
    return { messages, lastSeq };
  }

  function ackMessages(seq) {
    const maxSeq = db.prepare('SELECT COALESCE(MAX(ingest_seq), 0) AS max_seq FROM message_ingest').get().max_seq;
    if (seq > maxSeq) return { ok: false, reason: 'ahead' };
    const ackedSeq = db.prepare("SELECT acked_seq FROM message_reader_state WHERE reader = 'default'").get()?.acked_seq ?? 0;
    const deliveredSeq = db.prepare("SELECT delivered_seq FROM message_reader_delivery WHERE reader = 'default'").get()?.delivered_seq ?? 0;
    if (seq > ackedSeq && seq > deliveredSeq) return { ok: false, reason: 'unread' };
    if (seq > ackedSeq) {
      db.prepare(`
        UPDATE message_reader_state SET acked_seq = ?
        WHERE reader = 'default' AND acked_seq < ?
      `).run(seq, seq);
    }
    const committed = db.prepare("SELECT acked_seq FROM message_reader_state WHERE reader = 'default'").get().acked_seq;
    return { ok: true, ackedSeq: committed };
  }

  return { db, saveMessage, applyStatus, listMessages, searchMessages, readNewMessages, ackMessages };
}

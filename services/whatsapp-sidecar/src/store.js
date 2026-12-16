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
`;

export function openStore(dbPath, { logger = console } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);

  const insert = db.prepare(`
    INSERT INTO messages (message_id, wa_id, direction, origin, timestamp, type, text, media_id, conversation_id, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO NOTHING
  `);
  const updateStatus = db.prepare('UPDATE messages SET status = ? WHERE message_id = ?');

  function saveMessage(record) {
    try {
      insert.run(
        record.messageId, record.waId ?? null, record.direction, record.origin,
        record.timestamp ?? null, record.type ?? null, record.text ?? null,
        record.mediaId ?? null, record.conversationId ?? null, record.status ?? 'received',
      );
      return true;
    } catch (error) {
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
  // conversation_id), no media_id (nothing can fetch media).
  function listMessages({ conversationId = null, from = null, to = null, cursor = null, limit }) {
    const clauses = [];
    const params = [];
    if (conversationId !== null) {
      clauses.push('conversation_id = ?');
      params.push(conversationId);
    }
    if (from !== null) {
      clauses.push('timestamp >= ?');
      params.push(from);
    }
    if (to !== null) {
      clauses.push('timestamp < ?');
      params.push(to);
    }
    if (cursor !== null) {
      // Keyset after (timestamp DESC, message_id DESC). SQLite sorts NULL
      // timestamps last, so a non-NULL cursor still lets them through next.
      if (cursor.timestamp === null) {
        clauses.push('(timestamp IS NULL AND message_id < ?)');
        params.push(cursor.messageId);
      } else {
        clauses.push('(timestamp < ? OR (timestamp = ? AND message_id < ?) OR timestamp IS NULL)');
        params.push(cursor.timestamp, cursor.timestamp, cursor.messageId);
      }
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`;
    return db.prepare(`
      SELECT message_id, conversation_id, direction, origin, timestamp, type, text, status
      FROM messages
      ${where}
      ORDER BY timestamp DESC, message_id DESC
      LIMIT ?
    `).all(...params, limit);
  }

  return { db, saveMessage, applyStatus, listMessages };
}

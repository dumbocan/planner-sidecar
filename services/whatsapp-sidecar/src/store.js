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
  // Read surface for the private MCP tool (spec S11): newest first, with a
  // message_id tiebreak so equal timestamps page deterministically. The NULL
  // guard keeps one prepared statement for the filtered and unfiltered page.
  const listPage = db.prepare(`
    SELECT message_id, conversation_id, direction, origin, timestamp, type, text, status
    FROM messages
    WHERE ? IS NULL OR conversation_id = ?
    ORDER BY timestamp DESC, message_id DESC
    LIMIT ?
  `);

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
  function listMessages({ conversationId = null, limit }) {
    return listPage.all(conversationId, conversationId, limit);
  }

  return { db, saveMessage, applyStatus, listMessages };
}

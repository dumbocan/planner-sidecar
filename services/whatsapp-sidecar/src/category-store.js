// Isolated contact-category metadata store (spec S1). Separate SQLite file from
// the message store: only participant_id and category live here, and there is
// no SQL tool or schema-mutation surface. node:sqlite keeps zero new deps.

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CATEGORIES = Object.freeze(['amigo', 'familiar', 'cliente']);
export const DEFAULT_CATEGORY = 'cliente';
// Canonical WhatsApp participant ids are exact wa_id strings: digits only, no
// leading +/zero, no spaces or local transforms (same bounds as ycloud phoneId).
export const PARTICIPANT_ID_PATTERN = /^[1-9][0-9]{1,14}$/;

const CATEGORY_SET = new Set(CATEGORIES);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS contact_categories (
  participant_id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('amigo','familiar','cliente'))
) STRICT;
`;

export class CategoryInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CategoryInputError';
  }
}

export function validateParticipantId(value) {
  if (typeof value !== 'string' || !PARTICIPANT_ID_PATTERN.test(value)) {
    throw new CategoryInputError('participant_id must be a canonical WhatsApp participant id (digits only, no + or spaces).');
  }
  return value;
}

export function validateCategory(value) {
  if (typeof value !== 'string' || !CATEGORY_SET.has(value)) {
    throw new CategoryInputError(`category must be one of: ${CATEGORIES.join(', ')}.`);
  }
  return value;
}

export function openCategoryStore(dbPath, { logger = console } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(SCHEMA);
  } catch (error) {
    db.close();
    throw error;
  }

  const selectCategory = db.prepare('SELECT category FROM contact_categories WHERE participant_id = ?');
  const upsertCategory = db.prepare(`
    INSERT INTO contact_categories (participant_id, category)
    VALUES (?, ?)
    ON CONFLICT(participant_id) DO UPDATE SET category = excluded.category
  `);

  function fail(operation, error) {
    logger.error(JSON.stringify({
      event: 'whatsapp_category_store_failure',
      operation,
      error: error?.constructor?.name ?? 'Error',
    }));
    throw error;
  }

  function getCategory(participantId) {
    const id = validateParticipantId(participantId);
    try {
      const row = selectCategory.get(id);
      return row?.category ?? DEFAULT_CATEGORY;
    } catch (error) {
      return fail('get', error);
    }
  }

  function setCategory(participantId, category) {
    const id = validateParticipantId(participantId);
    const value = validateCategory(category);
    try {
      upsertCategory.run(id, value);
      return value;
    } catch (error) {
      return fail('set', error);
    }
  }

  return { db, getCategory, setCategory };
}

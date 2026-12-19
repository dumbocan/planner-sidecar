// Webhook payload processing (spec S8/S9): map Meta's payload shapes to
// store records. messages → in/customer; smb_message_echoes → out/app (the
// messages the human sends from the WhatsApp Business app, so the agent
// keeps full context); statuses → status update by message id. History-sync
// and unknown fields are tolerated without crashing (respond-then-process
// is wired in server.js).

const MEDIA_TYPES = ['image', 'video', 'document', 'audio', 'sticker'];

function firstMediaId(entry) {
  for (const key of [...MEDIA_TYPES, 'location', 'contacts']) {
    if (entry[key]?.id) return entry[key].id;
  }
  return null;
}

function mediaRef(entry) {
  const key = MEDIA_TYPES.includes(entry.type) ? entry.type : MEDIA_TYPES.find((type) => entry[type]?.id);
  const media = key ? entry[key] : null;
  if (!media || typeof media !== 'object' || typeof media.id !== 'string' || media.id.length === 0) return null;
  return {
    provider: 'meta',
    mediaId: media.id,
    mimeType: typeof media.mime_type === 'string' ? media.mime_type : null,
    filename: typeof media.filename === 'string' ? media.filename : null,
    sha256: typeof media.sha256 === 'string' ? media.sha256 : null,
  };
}

function toRecord(message, { direction, origin, threadId, queueMedia = false }) {
  // History may omit "to"; the thread still identifies the other party.
  const waId = (direction === 'out' ? message.to ?? threadId : message.from) ?? 'unknown';
  const media = mediaRef(message);
  return {
    messageId: message.id ?? null,
    waId,
    direction,
    origin,
    timestamp: message.timestamp ? Number(message.timestamp) : null,
    type: message.type ?? null,
    text: message.text?.body ?? null,
    mediaId: firstMediaId(message),
    conversationId: waId,
    status: 'received',
    media,
    queueMedia: Boolean(queueMedia && media && direction === 'in' && origin === 'customer'),
  };
}

export function processWebhookPayload(payload, store) {
  if (!payload || payload.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return 0;
  let saved = 0;
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value ?? {};
      // a) inbound customer messages
      for (const message of value.messages ?? []) {
        store.saveMessage(toRecord(message, { direction: 'in', origin: 'customer', queueMedia: true }));
        saved += 1;
      }
      // b) echoes of messages the human sends from the WhatsApp Business app
      for (const echo of value.message_echoes ?? []) {
        store.saveMessage(toRecord(echo, { direction: 'out', origin: 'app' }));
        saved += 1;
      }
      // c) delivered / read / failed
      for (const status of value.statuses ?? []) {
        if (status.id && status.status) {
          store.applyStatus(status.id, status.status);
          saved += 1;
        }
      }
      // d) history sync (one-time snapshot accepted during Coexistence
      // onboarding): derive direction per message from the payload's
      // metadata side — messages FROM the business number are out/app,
      // messages from customers are in/customer.
      const businessNumber = value.metadata?.display_phone_number ?? null;
      for (const chunk of Array.isArray(value.history) ? value.history : []) {
        for (const thread of chunk.threads ?? []) {
          for (const message of thread.messages ?? []) {
            const isBusiness = businessNumber && message.from === businessNumber;
            const record = toRecord(message, isBusiness
              ? { direction: 'out', origin: 'app', threadId: thread.id }
              : { direction: 'in', origin: 'customer' });
            store.saveMessage({ ...record, history: true });
            saved += 1;
          }
        }
      }
    }
  }
  return saved;
}

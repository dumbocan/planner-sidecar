// Webhook payload processing (spec S8/S9): map Meta's payload shapes to
// store records. messages → in/customer; smb_message_echoes → out/app (the
// messages the human sends from the WhatsApp Business app, so the agent
// keeps full context); statuses → status update by message id. History-sync
// and unknown fields are tolerated without crashing (respond-then-process
// is wired in server.js).

function firstMediaId(entry) {
  for (const key of ['image', 'video', 'document', 'audio', 'sticker', 'location', 'contacts']) {
    if (entry[key]?.id) return entry[key].id;
  }
  return null;
}

function toRecord(message, { direction, origin }) {
  const waId = message.from ?? null;
  return {
    messageId: message.id ?? null,
    waId,
    direction,
    origin,
    timestamp: message.timestamp ? Number(message.timestamp) : null,
    type: message.type ?? null,
    text: message.text?.body ?? null,
    mediaId: firstMediaId(message),
    // 1:1 conversations are identified by the peer's wa_id.
    conversationId: waId,
    status: 'received',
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
        store.saveMessage(toRecord(message, { direction: 'in', origin: 'customer' }));
        saved += 1;
      }
      // b) echoes of messages the human sends from the WhatsApp Business app
      for (const echo of value.smb_message_echoes ?? []) {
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
      // History sync and other unknown fields: tolerated, ignored.
    }
  }
  return saved;
}

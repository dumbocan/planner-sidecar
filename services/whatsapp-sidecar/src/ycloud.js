import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_BODY = 128 * 1024;
const MAX_SIGNATURE_AGE_SECONDS = 300;
const INBOUND = 'whatsappInboundMessage';
const OUTBOUND = 'whatsappMessage';
const MEDIA_TYPES = ['image', 'video', 'document', 'audio', 'sticker'];
const LIVE_INBOUND = 'whatsapp.inbound_message.received';

function mediaRef(message) {
  if (!MEDIA_TYPES.includes(message.type)) return null;
  const media = message[message.type];
  if (!media || typeof media !== 'object' || typeof media.link !== 'string' || media.link.length === 0) return null;
  return {
    provider: 'ycloud',
    mediaId: typeof media.id === 'string' ? media.id : null,
    link: media.link,
    mimeType: typeof media.mimeType === 'string' ? media.mimeType
      : typeof media.mime_type === 'string' ? media.mime_type : null,
    filename: typeof media.filename === 'string' ? media.filename : null,
    sha256: typeof media.sha256 === 'string' ? media.sha256 : null,
  };
}

export function phoneId(value) {
  return typeof value === 'string' && /^\+?[1-9]\d{1,14}$/.test(value) ? value.replace(/^\+/, '') : null;
}

function authentic(header, rawBody, secret) {
  if (typeof header !== 'string') return false;
  let timestamp;
  const signatures = [];
  for (const part of header.split(',')) {
    const field = part.trim();
    if (/^t=\d{1,12}$/.test(field) && timestamp === undefined) timestamp = field.slice(2);
    else if (/^s=[0-9a-f]{64}$/i.test(field)) signatures.push(Buffer.from(field.slice(2), 'hex'));
    else return false;
  }
  if (timestamp === undefined || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > MAX_SIGNATURE_AGE_SECONDS) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
  return signatures.some((signature) => timingSafeEqual(signature, expected));
}

function ingest(event, config, store) {
  const inbound = event?.[INBOUND];
  const outbound = event?.[OUTBOUND];
  let isInbound;
  switch (event?.type) {
    case 'whatsapp.inbound_message.received': isInbound = true; break;
    case 'whatsapp.smb.message.echoes': isInbound = false; break;
    case 'whatsapp.smb.history':
      // A history-declined notification carries neither message object.
      if (!inbound && !outbound) return [200, 'EVENT_RECEIVED'];
      isInbound = Boolean(inbound);
      break;
    default: return [200, 'EVENT_RECEIVED'];
  }
  const message = isInbound ? inbound : outbound;
  if (!message || (inbound && outbound)) return [400, 'invalid event'];
  if (message.wabaId !== config.wabaId || phoneId(isInbound ? message.to : message.from) !== config.businessNumber) {
    return [403, 'forbidden'];
  }
  const isText = message.type === 'text';
  if (message.groupId || (!isText && !MEDIA_TYPES.includes(message.type))) return [200, 'EVENT_RECEIVED'];

  const peer = phoneId(isInbound ? message.from : message.to);
  const timestamp = typeof message.sendTime === 'string' ? Date.parse(message.sendTime) : NaN;
  // Use the WhatsApp ID, not the webhook or provider ID: live and history can
  // carry the same message under separate YCloud event IDs.
  if (!peer || !Number.isFinite(timestamp) ||
      typeof message.wamid !== 'string' || !/^wamid\.\S+$/.test(message.wamid)) return [400, 'invalid event'];
  let text = null;
  let media = null;
  if (isText) {
    if (typeof message.text?.body !== 'string') return [400, 'invalid event'];
    text = message.text.body;
  } else {
    // Supported YCloud media shape: message[type] carries an https link.
    // Other media shapes stay ignored like before (acknowledged, not stored).
    media = mediaRef(message);
    if (!media) return [200, 'EVENT_RECEIVED'];
  }
  // Only acknowledge once SQLite accepts the write (including a duplicate).
  const saved = store?.saveMessage({
    messageId: message.wamid, waId: peer, conversationId: peer,
    direction: isInbound ? 'in' : 'out', origin: isInbound ? 'customer' : 'app',
    timestamp: Math.floor(timestamp / 1000), type: message.type, text,
    mediaId: media?.mediaId ?? null, media,
    history: event.type === 'whatsapp.smb.history',
    queueMedia: Boolean(isInbound && event.type === LIVE_INBOUND && media),
  });
  return saved ? [200, 'EVENT_RECEIVED'] : [503, 'store unavailable'];
}

export function handleYcloudWebhook(req, res, config, store) {
  function reply(status, body) {
    res.writeHead(status, { 'Content-Type': 'text/plain' });
    res.end(body);
  }
  if (req.method !== 'POST' || !config) return reply(404, 'not found');

  const chunks = [];
  let size = 0;
  req.on('error', () => { /* An interrupted upload must not be stored. */ });
  req.on('data', (chunk) => {
    if (res.writableEnded) return;
    size += chunk.length;
    if (size > MAX_BODY) return reply(413, 'payload too large');
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (res.writableEnded) return;
    const raw = Buffer.concat(chunks, size);
    if (!authentic(req.headers['ycloud-signature'], raw, config.secret)) return reply(401, 'unauthorized');
    let event;
    try { event = JSON.parse(raw.toString('utf8')); } catch { return reply(400, 'invalid event'); }
    return reply(...ingest(event, config, store));
  });
}

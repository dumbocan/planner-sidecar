// WhatsApp Cloud API client. Outbound text messages only.
// Egress is restricted to graph.facebook.com (see compose networks/guardrails).

const GRAPH_BASE = 'https://graph.facebook.com';
const MAX_TEXT_CHARS = 4096; // WhatsApp Cloud API limit for body.text

export class WhatsAppApiError extends Error {
  constructor(status, code, type) {
    super(`whatsapp_api_error_${status}`);
    this.status = status;
    this.apiCode = code ?? null;
    this.apiType = type ?? null;
  }
}

function assertSendableText(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TEXT_CHARS) {
    throw new Error('invalid_text');
  }
}

export function createWhatsAppClient({ config, fetchImpl = fetch }) {
  async function sendText({ to, text }) {
    assertSendableText(text);
    if (!/^\d{8,20}$/.test(to)) throw new Error('invalid_recipient'); // E.164 digits only
    const { token, phoneNumberId, apiVersion } = config;
    if (!token || !phoneNumberId) throw new Error('config_missing');
    const response = await fetchImpl(`${GRAPH_BASE}/${apiVersion}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { preview_url: false, body: text },
      }),
    });
    if (!response.ok) {
      let apiCode = null;
      let apiType = null;
      try {
        const payload = await response.json();
        apiCode = payload?.error?.code ?? null;
        apiType = payload?.error?.type ?? null;
      } catch {
        // keep nulls; never log raw response body
      }
      throw new WhatsAppApiError(response.status, apiCode, apiType);
    }
    const payload = await response.json();
    const messageId = payload?.messages?.[0]?.id ?? null;
    return { to: `+${to}`, messageId, status: 'sent' };
  }

  return { sendText, maxTextChars: MAX_TEXT_CHARS };
}

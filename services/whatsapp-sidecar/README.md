# WhatsApp Cloud API Sidecar

Local MCP sidecar that exposes WhatsApp Cloud API tools to OpenClaw **and**
receives Meta webhooks (Coexistence mode). Outbound `text` messages plus a
webhook receiver that persists inbound messages, app echoes and delivery
statuses to SQLite — even when no agent is connected.

## Quick Path

1. Provision `whatsapp-secrets/` (mode `600`, owner `jmon`):
   - `token` — permanent access token (System User Token)
   - `phone-number-id` — the number's Phone Number ID
   - `app-secret` — App Secret (webhook signature verification)
   - `verify-token` — any random string you choose (webhook verification)
2. `docker compose -f docker-compose2.yml build whatsapp-sidecar`.
3. `docker compose -f docker-compose2.yml up -d whatsapp-sidecar`.
4. Probe: `docker run --rm --network openclaw_whatsapp-mcp-internal -v probe.mjs:/probe.mjs:ro node:24-bookworm-slim node /probe.mjs`
   (or from the gateway once it is attached to `whatsapp-mcp-internal`).

## Coexistence — MANDATORY setup, never Full Migration

> **NO HACER "Full Migration", NO HACER "Migrate number", NO dar de baja el
> número de la app.** Si el flujo pide eso, está mal: parar y usar el flujo de
> Coexistence. El número debe quedar con `is_on_biz_app = true`.

1. En developers.facebook.com, la App tipo **Business** → producto
   **WhatsApp** → **API Setup** (o el onboarding del número).
2. Conectar el número eligiendo EXPLÍCITAMENTE:
   - **"Add WhatsApp Business App number"**
   - **"Keep using the WhatsApp Business App"**
   - **"Onboard WhatsApp Business App users" / Coexistence**
   - NUNCA **"Add a new number"** ni **"Full Migration"**.
3. Confirmar en el móvil: **WhatsApp Business > Ajustes > Cuenta > Business
   Platform**.
4. Cuando pregunte por sincronizar, decidir UNA vez (luego no se puede pedir
   de nuevo sin desconectar y reconectar): **SÍ** a compartir contactos e
   historial (hasta 6 meses de chats 1 a 1, medios de los últimos 14 días;
   los grupos NO se sincronizan).
5. Guardar: `APP_ID`, `APP_SECRET`, `WHATSAPP_TOKEN` (permanente),
   `PHONE_NUMBER_ID`, `WABA_ID`, `BUSINESS_ID`.
6. **No desconectar la app: abrirla al menos una vez cada 14 días** o Meta
   desconecta Coexistence.

En Coexistence el mismo número funciona a la vez en la app del móvil y en la
API: lo enviado por API aparece en la app, y lo enviado desde la app llega al
sidecar como echo (`smb_message_echoes`, guardado como dirección `out`,
origen `app`).

## Webhook setup (in Meta App dashboard)

WhatsApp → Configuration → **Callback URL** (public HTTPS) + **Verify
Token**; subscribe to fields **messages**, **smb_message_echoes** and
**statuses**.

The public URL is not provisioned yet: the sidecar publishes only
`127.0.0.1:18792` (webhook + MCP reachable from the host). A host-side
reverse proxy or tunnel forwards public HTTPS traffic to it. Until then,
test locally with the curl recipes below.

## Local curl test recipes

```bash
# 1. Challenge verification (Meta's GET): must echo the challenge; wrong/missing token → 403
curl -s "http://127.0.0.1:18792/webhook?hub.mode=subscribe&hub.verify_token=<VERIFY_TOKEN>&hub.challenge=1234"
# → 1234

# 2. Signed event (Meta's POST): HMAC-SHA256 of the raw body with APP_SECRET
BODY='{"object":"whatsapp_business_account","entry":[{"changes":[{"value":{"messages":[{"from":"34612345678","id":"wamid.TEST1","timestamp":"1234567890","type":"text","text":{"body":"Hola"}}]}}]}]}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "<APP_SECRET>" -hex | cut -d' ' -f2)
curl -s -X POST "http://127.0.0.1:18792/webhook" \
  -H "Content-Type: application/json" \
  -H "X-Hub-Signature-256: sha256=$SIG" \
  -d "$BODY"
# → EVENT_RECEIVED (stored asynchronously in whatsapp-state/whatsapp.db)

# 3. Unsigned POST → 401 unauthorized; tampered body → 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST "http://127.0.0.1:18792/webhook" -H "Content-Type: application/json" -d "$BODY"
# → 401
```

## Purpose and Security Boundary

| Allowed | Forbidden |
|---------|-----------|
| Outbound `text` messages via `graph.facebook.com/<api-version>/<phone-number-id>/messages` (HTTPS) | Media, templates, interactive messages (not yet) |
| E.164 digits-only recipients, 1..4096 chars body, `preview_url: false` | Logging tokens, recipients, message bodies, API error bodies |
| Secrets read at boot from `/run/secrets/whatsapp-sidecar/{token,phone-number-id,app-secret,verify-token}` (mode `600`, read-only) | Credentials in `.env`, compose, state, workspace, gateway, or Engram |
| Webhook GET challenge (exact verify token) + POST HMAC-SHA256 signature check; unsigned/tampered → 401 | Any secret-echoing error message |

Without usable secrets the server boots (`healthz` 200), answers `tools/list`
with an empty list, and any `tools/call` returns the generic failure envelope
`WhatsApp send is unavailable (whatsapp_send_text).` — fail-closed, never a
crash, never a leaked reason. Webhook endpoints are fail-closed too: no
configured verify token → GET 403; no configured app secret → POST 401.

## Runtime Architecture

| Surface | Value |
|---------|-------|
| Compose service | `whatsapp-sidecar` (image `whatsapp-sidecar:local`) |
| Build context | `./services/whatsapp-sidecar` |
| User | `1000:1000`, `read_only`, `cap_drop: ALL`, `no-new-privileges` |
| Networks | `whatsapp-mcp-internal` (`internal: true`) + `whatsapp-egress` |
| Ports | `127.0.0.1:18792:3000` (host only). Public webhook URL pending ingress decision |
| Health | `GET /healthz` → `200 ok` (compose healthcheck) |
| Webhook | `GET /webhook` (challenge), `POST /webhook` (signed events) |
| Persistence | SQLite (`node:sqlite`, WAL) at `./whatsapp-state/whatsapp.db`; messages keyed by `message_id`, statuses updated in place |
| Mounts | `./whatsapp-secrets:/run/secrets/whatsapp-sidecar:ro`, `./whatsapp-state:/var/lib/whatsapp` |
| Env | `PORT` (3000), `WHATSAPP_API_VERSION` (default `v21.0`) |

## Tools

- `whatsapp_send_text({ to, text })` → `{ to, messageId, status: "sent" }`.
  One outbound text per call. Transport errors surface as controlled MCP error
  envelopes; the API error class (HTTP status + error code/type) is returned,
  never the raw response body.

## Notes

- MCP transport: StreamableHTTP, stateless (one server + transport per request).
- Webhook processing answers `200 EVENT_RECEIVED` first and processes the
  payload asynchronously; history-sync payloads are tolerated and ignored.
- Read/query API over the stored messages (conversations, search) is a
  future surface, not built yet. Templates/media sending likewise.

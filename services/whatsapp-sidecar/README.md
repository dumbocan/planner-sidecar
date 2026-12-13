# WhatsApp Cloud API Sidecar (receive-only)

Local MCP sidecar that **listens** to the WhatsApp Cloud API (Coexistence
mode) and stores what happens, without ever sending. It receives Meta
webhooks, persists inbound messages, app echoes and delivery statuses to
SQLite — even when no agent is connected — and exposes nothing but that
record to the agent (empty tools/list).

Send capability was removed on purpose (user decision 2026-12-13): the
sidecar "escucha lo que me piden y escucha lo que yo respondo" only. The
previous send implementation lives in git history (commit 02b5632d) and can
be re-added as a small change if the user ever asks.

## Quick Path

1. Provision `whatsapp-secrets/` (mode `600`, owner `jmon`), only these two:
   - `app-secret` — App Secret (webhook signature verification)
   - `verify-token` — any random string you choose (webhook verification)
2. `docker compose -f docker-compose2.yml build whatsapp-sidecar`.
3. `docker compose -f docker-compose2.yml up -d whatsapp-sidecar`.
4. Probe: `curl http://127.0.0.1:18792/healthz` → `ok`.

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
5. Guardar: `APP_SECRET` (y, si algún día se re-agrega el envío, también
   token permanente y phone number id — ver git 02b5632d).
6. **No desconectar la app: abrirla al menos una vez cada 14 días** o Meta
   desconecta Coexistence.

En Coexistence el mismo número funciona a la vez en la app del móvil y en la
API: lo enviado desde la app llega al sidecar como echo
(`smb_message_echoes`, guardado como dirección `out`, origen `app`), y lo
que escriben clientes entra como mensaje (`in/customer`).

## Webhook setup (in Meta App dashboard)

WhatsApp → Configuration → **Callback URL** + **Verify Token**; subscribe to
fields **messages**, **smb_message_echoes** and **statuses**.

### Ingress: Tailscale Funnel (decided, pending Meta step)

The sidecar publishes `127.0.0.1:18792` (host only). The public HTTPS URL
comes from **Tailscale Funnel** (user has Tailscale; no Cloudflare, no
extra domain):

```bash
# On this machine, once Meta onboarding reaches the webhook step:
tailscale serve --bg --https=443 http://127.0.0.1:18792
# or, for fully public funnel:
tailscale funnel 443/tcp --bg http://127.0.0.1:18792
```

The Meta callback URL is then
`https://<machine-name>.<tailnet-domain>.ts.net/webhook` with the
verify-token from `whatsapp-secrets/verify-token`. The HMAC signature check
stays the only gate.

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
| Receiving webhook events and storing them (in/customer, out/app, statuses) | **Any outbound message** — no send tool, no egress network |
| Webhook GET challenge (exact verify token) + POST HMAC-SHA256 signature check; unsigned/tampered → 401 | Logging tokens, recipients, message bodies, API error bodies |
| Secrets read at boot from `/run/secrets/whatsapp-sidecar/{app-secret,verify-token}` (mode `600`, read-only) | Credentials in `.env`, compose, state, workspace, gateway, or Engram |

Without the two configured secrets the server boots (`healthz` 200), answers
an empty `tools/list`, and webhook endpoints stay fail-closed: no configured
verify token → GET 403; no configured app secret → POST 401. The MCP
surface is always registered (initialize works) so the gateway keeps the
connection green.

## Runtime Architecture

| Surface | Value |
|---------|-------|
| Compose service | `whatsapp-sidecar` (image `whatsapp-sidecar:local`) |
| Build context | `./services/whatsapp-sidecar` |
| User | `1000:1000`, `read_only`, `cap_drop: ALL`, `no-new-privileges` |
| Networks | `whatsapp-mcp-internal` (`internal: true`) only — **no egress** |
| Ports | `127.0.0.1:18792:3000` (host only); public URL via Tailscale Funnel (see above) |
| Health | `GET /healthz` → `200 ok` (compose healthcheck) |
| Webhook | `GET /webhook` (challenge), `POST /webhook` (signed events) |
| Persistence | SQLite (`node:sqlite`, WAL) at `./whatsapp-state/whatsapp.db`; messages keyed by `message_id`, statuses updated in place |
| Mounts | `./whatsapp-secrets:/run/secrets/whatsapp-sidecar:ro`, `./whatsapp-state:/var/lib/whatsapp` |
| Env | `PORT` (3000) |

## Tools

- **None** — receive-only by design. The MCP server initializes (version
  0.2.0) and answers `tools/list` with an empty list; the agent reads the
  SQLite record (future read/query surface) rather than calling send tools.

## Notes

- MCP transport: StreamableHTTP, stateless (one server + transport per request).
- Webhook processing answers `200 EVENT_RECEIVED` first and processes the
  payload asynchronously; history-sync payloads are tolerated and ignored
  (the one-time history sync snapshot is NOT stored — see Log L10 follow-up).
- Read/query API over the stored messages (conversations, search) is a
  future surface, not built yet.

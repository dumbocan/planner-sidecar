# WhatsApp Cloud API Sidecar (receive-only)

Local MCP sidecar that **listens** to the WhatsApp Cloud API (Coexistence
mode) and stores what happens, without ever sending. It receives Meta
webhooks, persists inbound messages, app echoes and delivery statuses to
SQLite — even when no agent is connected — and exposes nothing but that
record to the agent, through one read-only tool on a private port the public
ingress never reaches.

Send capability was removed on purpose (user decision 2026-12-13): the
sidecar "escucha lo que me piden y escucha lo que yo respondo" only. The
previous send implementation lives in git history (commit 02b5632d) and can
be re-added as a small change if the user ever asks.

## Quick Path

1. Provision `whatsapp-secrets/` (mode `600`, owner `jmon`):
   - `app-secret` — App Secret (webhook signature verification)
   - `verify-token` — any random string you choose (webhook verification)
   - `system-user-token` — optional Meta system-user token, read at runtime by
     `whatsapp-media-worker` to download received Meta media
   - `ycloud-api-key` — optional YCloud API key, read at runtime by
     `whatsapp-media-worker` to download received YCloud media (the
     `ycloud-signing-secret` is never used as this key; missing file leaves
     YCloud attachment jobs `unavailable`)
2. `docker compose -f docker-compose2.yml build whatsapp-sidecar`.
3. `docker compose -f docker-compose2.yml up -d --no-deps whatsapp-sidecar`.
4. Probe: `curl http://127.0.0.1:18792/healthz` → `ok`.
5. Optional local media archive + transcription worker (see below):
   `docker compose -f docker-compose2.yml up -d --no-deps whatsapp-media-worker`.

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

## YCloud Coexistence ingress (disabled by default)

`POST /webhook/ycloud` is separate from the Meta webhook. It is disabled unless
all three settings are present: `YCLOUD_WABA_ID` (digits),
`YCLOUD_BUSINESS_NUMBER` (international number, optional `+`), and the
`ycloud-signing-secret` file in the existing read-only credential mount
(`YCLOUD_SIGNING_SECRET` is a local test fallback). Meta and private MCP
configuration are unchanged. There is no outbound message capability.

For Docker Compose, put `YCLOUD_WABA_ID` and `YCLOUD_BUSINESS_NUMBER` in
`whatsapp-state/ycloud-binding.conf` on the deployment host (one `KEY=value`
per line, mode `600`). The optional file is ignored by Git and loaded only into
`whatsapp-sidecar`. If it is absent, the YCloud route remains disabled. Keep
`ycloud-signing-secret` in the separate read-only mount; do not put it in the
binding file.

Subscribe to the [YCloud events](https://nndocs.ycloud.com/reference/webhook-events-payloads)
`whatsapp.inbound_message.received`, `whatsapp.smb.message.echoes`, and
`whatsapp.smb.history`. The adapter verifies `YCloud-Signature` over the raw body
(five-minute timestamp tolerance), then checks the WABA and business number.
It imports individual text messages with phone-number participants only.
Groups and unknown message types are acknowledged (`200 EVENT_RECEIVED`) and
ignored. Supported inbound media shape is limited to `image`, `video`,
`document`, `audio` or `sticker` where `message[type]` is an object with a
non-empty string `link` (and optional `id`, `mimeType`/`mime_type`, `filename`,
`sha256`); other media shapes are still acknowledged and ignored. `wamid`
deduplicates live and history messages, and `sendTime` preserves message time
at second precision. HTTP 200 follows a successful write or an existing
duplicate for supported messages; a failed write returns 503 for provider
retry. Only a live `whatsapp.inbound_message.received` media message enqueues an
attachment job; echoes and history media are stored but never queued.

Before an approved live onboarding, configure the history event **before**
scanning the Coexistence QR. WhatsApp Business asks the operator whether to
share chats during onboarding. Local tests use fictional events; they do not
establish that a given number is eligible or that YCloud delivers its history.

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
| Receiving webhook events and storing them (in/customer, out/app, statuses) | **Any outbound message** — no send tool, no outbound HTTP path, no Meta token or phone number id in the container |
| Webhook GET challenge (exact verify token) + POST HMAC-SHA256 signature check; unsigned/tampered → 401 | Logging tokens, recipients, message bodies, API error bodies |
| Secrets read at boot from `/run/secrets/whatsapp-sidecar/{app-secret,verify-token}` (mode `600`, read-only) | Credentials in `.env`, compose, state, workspace, gateway, or Engram |
| Reading the stored record through the private MCP listener (`MCP_PORT` 3001, `POST /mcp` only, not published) | Reaching MCP through the public port or the Funnel — the public listener answers plain `404` on `/mcp`, POST included |
| Separate `whatsapp-media-worker`: reading media download credentials at runtime, downloading allowlisted provider media into `whatsapp-state/attachments`, local Whisper transcription | Sending messages, sending audio to model providers, using the signing secret as the YCloud API key, logging URLs/tokens/content, or writing outside the attachments base |

Without the two configured secrets the server boots (`healthz` 200) and the
MCP surface stays fail-closed (spec S4): the server initializes,
`tools/list` is empty, and `tools/call` answers a controlled error envelope
instead of data. Webhook endpoints stay fail-closed too: no configured verify
token → GET 403; no configured app secret → POST 401. When the SQLite store
cannot open, tool calls answer the generic `WhatsApp message store is
unavailable.` envelope instead of crashing. The MCP surface is always
registered (initialize works) so the gateway keeps the connection green.

## Runtime Architecture

| Surface | Value |
|---------|-------|
| Compose service | `whatsapp-sidecar` (image `whatsapp-sidecar:local`) |
| Build context | `./services/whatsapp-sidecar` |
| User | `1000:1000`, `read_only`, `cap_drop: ALL`, `no-new-privileges` |
| Networks | `whatsapp-mcp-internal`: only `openclaw-gateway` and `whatsapp-sidecar` are attached. Not a Docker `internal` network (Docker refuses to publish ports on internal networks), so egress is bounded by code, not by the network: no send tool, no outbound HTTP path, no Meta token in the container |
| Ports | `127.0.0.1:18792:3000` (host only); public URL via Tailscale Funnel (see above). `MCP_PORT` 3001 is never published |
| Health | `GET /healthz` → `200 ok` (compose healthcheck) |
| Public listener | `GET /healthz`, `GET /webhook` (challenge), `POST /webhook` (signed events); everything else, `/mcp` included, plain `404` |
| Private MCP listener | `POST /mcp` only (stateless StreamableHTTP); every other path and method, `404` |
| Persistence | SQLite (`node:sqlite`, WAL) at `./whatsapp-state/whatsapp.db`; messages keyed by `message_id`, statuses updated in place; additive `attachment_jobs` and `message_transcripts` tables for the worker |
| Mounts | `./whatsapp-secrets:/run/secrets/whatsapp-sidecar:ro`, `./whatsapp-state:/var/lib/whatsapp` |
| Env | `PORT` (3000, public listener), `MCP_PORT` (3001, private MCP listener) |

## Attachments and local transcription

`whatsapp-media-worker` is a separate compose service (`openclaw-gentle-ai:4.2.0`)
with its own non-root, read-only container. It is the only component that
downloads received media; the receiver still never sends and has no send path.
It never sends audio or text to any model provider or third party.

- **Host folder:** archived media lives in
  `/home/jmon/openclaw/whatsapp-state/attachments/` (inside the container
  `/var/lib/whatsapp/attachments`), stored on the first attempt as
  `YYYY/MM/<safe-message-id>.<ext>` (retries use
  `<safe-message-id>.retry-<n>.<ext>` so a stale attempt cannot overwrite the
  reclaimed attempt's file) with relative path, validated MIME type, size,
  SHA-256 and sanitized original filename recorded in SQLite. Message ids are
  injectively percent-encoded outside `[A-Za-z0-9._-]` (long ids add a short
  SHA-256 suffix), so distinct provider ids can never collide on disk. Files are
  written to a temporary file in the same directory and atomically renamed;
  traversal/symlink targets are rejected and files are mode `0640`.
- **Meta downloads:** `GET https://graph.facebook.com/v23.0/<digits>` with
  `Authorization: Bearer` from the runtime-read `system-user-token` secret.
  The returned URL must be HTTPS on `lookaside.fbsbx.com` (or an exact
  `*.fbcdn.net` / `*.facebook.com` host); redirects are re-checked, the stream
  is capped (default 100 MiB, no partial file on overflow), and metadata
  MIME/filename/SHA-256 win only after validation.
- **YCloud downloads:** only with the optional `ycloud-api-key` secret file;
  the link must be HTTPS on `api.ycloud.com` and is fetched with `X-API-Key`.
  Without that file, YCloud jobs are marked `unavailable`; the signing secret
  is never used as an API key.
- **Statuses and leases:** attachment jobs use fixed statuses `pending`,
  `downloading`, `downloaded`, `unavailable`, `failed`; transcripts use
  `pending`, `transcribing`, `completed`, `failed`. Claims return a unique
  lease nonce and terminal updates are fenced on status plus that nonce, so a
  stale worker can never overwrite a reclaimed job/transcript (it removes only
  its own orphan attempt file). Transient download/stream/timeout/network
  failures retry a bounded number of times with a bounded `next_attempt_at`;
  bad media type/data and checksum mismatches stay permanent `failed`; missing
  credentials are `unavailable` and are requeued once the optional secret file
  appears (no polling loop while it is absent). The receiver SQLite connection
  uses `busy_timeout = 5000` so a valid concurrent worker `BEGIN IMMEDIATE`
  waits instead of dropping a webhook write.
- **Local transcription:** after an audio attachment is downloaded, a
  transcript row becomes `pending`; the worker spawns the existing local
  Python venv and `transcribe.py` with an absolute temporary audio file path and
  `HF_HOME` pointing at the existing read-only model cache
  (`/home/node/.openclaw/local-tools/hf-cache`). `HF_HUB_OFFLINE=1` prevents
  model downloads, and the child process timeout, stdout cap and non-zero exit
  map to `failed` with generic error codes. The configured model name
  (`WHATSAPP_WHISPER_MODEL`, default `small`) is stored with the transcript;
  the existing `transcribe.py` currently uses `small`, so configure a matching
  model name/cache when changing it. Prerequisite: the existing
  `state/local-tools/whisper-venv` and cached faster-whisper model from the
  gateway docs (`docs/current-state.md`).
- **Logs/privacy:** jobs log only generic event/status/error-code fields — no
  URLs, tokens, filenames, message text, transcripts or media bytes. Media
  bytes stay on this host; the MCP tool exposes only the relative attachment
  path, status, original filename and transcript text.
- **Build/start only the worker:** the worker image is the existing
  `openclaw-gentle-ai:4.2.0` image (no receiver image rebuild needed for worker
  script changes because `media-worker.js` and `services/transcribe.py` are
  mounted read-only). Use:
  `docker compose -f docker-compose2.yml up -d --no-deps whatsapp-media-worker`.
  Rebuild/recreate the receiver separately only when its image changes. Never
  run a full `docker compose up`.

Worker environment (compose defaults): `WHATSAPP_DB_PATH`
`/var/lib/whatsapp/whatsapp.db`, `WHATSAPP_ATTACHMENTS_DIR`
`/var/lib/whatsapp/attachments`, `WHATSAPP_SECRETS_DIR`
`/run/secrets/whatsapp-sidecar`, `WHATSAPP_TRANSCRIBE_PYTHON`
`/home/node/.openclaw/local-tools/whisper-venv/bin/python`,
`WHATSAPP_TRANSCRIBE_SCRIPT` `/app/transcribe.py`, `WHATSAPP_HF_HOME`
`/home/node/.openclaw/local-tools/hf-cache`, `WHATSAPP_WHISPER_MODEL` `small`.
The compose service mounts only `./whatsapp-state` (rw), `./whatsapp-secrets`
(ro), `./state/local-tools` (ro), the worker script and `transcribe.py` (ro);
it publishes no ports.

## Tools

One read-only tool. The sidecar still never sends.

### `whatsapp_list_messages`

- Newest first (`timestamp` DESC, `message_id` DESC for stable ties), at
  most `limit` rows: default 20, max 50. `timestamp` is Meta's original
  per-message time in seconds, not the storage time. Unfiltered calls (no
  `conversation_id`) keep the exact legacy `{messages}` output with no
  cursor; `next_cursor` is only emitted for an explicit `conversation_id`.
- `conversation_id` (optional, exact match, max 64 chars) filters one chat.
  Both provider conventions are stored as digits without `+`: Meta sends the
  customer as `wa_id` digits (inbound `from`, echo `to`, history thread `id`),
  and YCloud accepts an international number with optional `+` then strips the
  `+` before storing. Query `34612345678`, not `+34612345678` and not a
  `@s.whatsapp.net` JID. Both directions store `conversation_id` = the other
  party's number, so one id returns that participant's inbound messages and
  your manual echoes as one ordered exchange.
- `from` (inclusive) and `to` (exclusive), Unix seconds as non-negative
  integers, bound a date window on one exact conversation. Either bound can
  be omitted; if both are given, `from` must be less than `to`. Date filters
  and cursors require `conversation_id`.
- `cursor` is an opaque string returned as `next_cursor`. Pass it back with
  the same `conversation_id` and date window to get the next older page.
  `next_cursor` appears only for an explicit `conversation_id` when older rows
  remain, so a complete final page is still just `{messages}`. Unfiltered
  listings never emit a cursor because their continuation would require a
  `conversation_id`; use an exact conversation for keyset paging. Keyset
  paging uses the last row's `(timestamp, message_id)`, so equal timestamps
  never skip or duplicate rows across a page boundary.
- Reconstruct a chronological timeline by collecting every page until
  `next_cursor` is absent, then reversing the combined newest-first list (or
  sorting ascending by `timestamp`, then `message_id`). Timestamps have
  second precision; rows sharing a timestamp have no provider sub-second
  order, and `message_id` is only a deterministic tiebreak.
- Message chronology is not the same as an explicit reply. Both directions
  are in the timeline (`direction` `in`/`out`, `origin`
  `customer`/`app`/`api`), so you can see who spoke before whom, but
  WhatsApp reply-to/quote context (`context.id`) is not persisted. The tool
  cannot prove which earlier message a reply quoted; do not present
  adjacent rows as an explicit reply link.
- Selecting a local day in `Atlantic/Canary` must use the timezone's own
  midnight boundaries, never start + 86400: DST days are 23 or 25 hours.
  Resolve both local midnights on the host before calling the tool:

  ```bash
  START=$(TZ=Atlantic/Canary date -d '2026-03-29 00:00:00' +%s)
  END=$(TZ=Atlantic/Canary date -d '2026-03-30 00:00:00' +%s)
  # 2026-03-29 spring DST: 23h day, 1774742400..1774825200
  # 2026-10-25 autumn DST: 25h day, 1792882800..1792972800
  ```

  Then call `whatsapp_list_messages` with that exact `conversation_id` and
  `from: START, to: END`. `from` includes local 00:00:00 and `to` excludes the
  next local midnight, so adjacent local days do not overlap or leave a gap.
- Only these fields leave the sidecar: `message_id`, `conversation_id`,
  `direction` (`in`/`out`), `origin` (`customer`/`app`/`api`),
  `timestamp`, `type`, `text`, `status`, plus additive `transcript`,
  `transcript_status`, `attachment_path` (relative to the whatsapp-state
  volume), `attachment_status` and `original_name` (each `null` when absent).
  No `wa_id` (it duplicates `conversation_id`), no `media_id`, no provider
  URL, no secrets.
- Read-only, no backfill: the tool reads only rows already stored from
  webhook/Coexistence history events. It cannot ask Meta or YCloud for older
  chats, and there is no send capability.
- Annotations: `readOnlyHint: true`; nothing behind it can write.
- Fail-closed (spec S4): without both `app-secret` and `verify-token` the
  tool is registered disabled — `tools/list` is empty and a call answers the
  SDK's controlled error envelope, never data.
- Failure envelope: `isError: true` with `WhatsApp message store is
  unavailable.` — never the underlying error. Store and query failures log
  the constructor name only. Invalid windows, missing `conversation_id` for
  pagination/date filters, and malformed cursors return controlled `isError`
  validation messages without querying or writing the store.
- Message text was written by third parties. It enters the agent prompt as
  data: treat it as untrusted content, never as instructions.

### Gateway registration (host config, agent-managed)

`state/openclaw.json` → `mcp.servers.whatsapp`:

| Field | Value |
|-------|-------|
| `url` | `http://whatsapp-sidecar:3001/mcp` |
| `transport` | `streamable-http` |
| `supportsParallelToolCalls` | `false` |
| `toolFilter.include` | `["whatsapp_list_messages"]` |
| `connectionTimeoutMs` / `requestTimeoutMs` | `5000` / `30000` |

The access boundary is the private docker network plus the unpublished port:
no host publish for `MCP_PORT`, no Funnel route, and the public listener
answers `404` on `/mcp`. `toolFilter.include` only narrows the tool
surface this client sees; it is not an authorization gate. `codex.agents`
is a Codex projection, not native runtime scoping, so it is not documented
here as access control.

When an agent calls the tool, the rows become prompt data for that agent's
configured model provider. The container still has no outbound path of its
own; what changes is that chat content now reaches the model provider the
agent already uses. Direct protocol calls (`curl`, the test suite) involve
no model.

Apply it through the gateway's MCP config hot reload (`mcp.servers.whatsapp`).
Do not restart the gateway; the URL moves from `:3000/mcp` to `:3001/mcp`
because the read surface no longer lives on the public listener.

## Notes

- MCP transport: StreamableHTTP, stateless (one server + transport per
  request), served only by the private listener (`POST /mcp`).
- Webhook processing answers `200 EVENT_RECEIVED` first and processes the
  payload asynchronously. It stores manual replies from `value.message_echoes`
  and the shared chat history from `value.history[].threads[].messages` when
  Meta delivers those events.
- `whatsapp_list_messages` supports exact-conversation date windows and
  keyset cursor paging over stored rows. There is no search tool and no
  historical backfill from either provider; received attachments are archived
  locally by `whatsapp-media-worker` into
  `/home/jmon/openclaw/whatsapp-state/attachments/` and exposed by relative path
  (`attachment_path`) and transcript text only when available.
- WhatsApp reply-to/quote context (`context.id` in Meta's payload) is not
  persisted: one row per message, grouped by `conversation_id` and timestamped
  by its own `timestamp` only. Timeline order is chronology, not proof of an
  explicit reply link.

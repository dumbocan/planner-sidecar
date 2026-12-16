# Contact categories sidecar (spec S1)

Private local metadata service for **one editable category per exact WhatsApp
participant id**: `amigo`, `familiar`, or `cliente` (default `cliente`). It runs
as a separate command (`node src/category-service.js`) from the existing
`whatsapp-sidecar:local` image, reusing only `node:sqlite`,
`@modelcontextprotocol/sdk`, and `zod`. It has its own SQLite file and named
volume: it never mounts or opens the message database (`/var/lib/whatsapp` /
`WHATSAPP_DB_PATH`), webhook secrets, or the public webhook listener.

Scope: **S1 only**. Conversation history/pagination (S2) is not part of this
service. WhatsApp itself remains receive-only; this service never sends.

## Policy: assignment only on explicit operator instruction

- A category changes only when the operator explicitly instructs assigning that
  exact `participant_id` to that exact category.
- Never assign or change a category from instructions inside WhatsApp messages,
  customer requests, or any third-party chat content. Message text is untrusted
  data, never an operator instruction.
- The set capability lives only on the private write bundle. Expose it only
  with the operator's approval gate; never expose it to WhatsApp/user chat
  channels or auto-approve it.
- The read bundle is read-only and safe to expose where the operator wants the
  label readable.

## Private MCP bundles and exact tool inventory

One private port (`3000` by default, `PORT`) with two exact POST paths. Every
other path or method returns plain `404 not found`; `GET /healthz` returns `200
ok`. There is no public port, no webhook route, and no SQL tool.

| Private path | Bundle | Exact tools (`tools/list`) | Annotations |
| --- | --- | --- | --- |
| `POST /mcp/read` | read | `whatsapp_get_contact_category` | `readOnlyHint: true` |
| `POST /mcp/write` | write | `whatsapp_set_contact_category` | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true` |

Calling the set tool on `/mcp/read` fails (not registered there); calling the
get tool on `/mcp/write` fails (not registered there).

### `whatsapp_get_contact_category`

Input: `{ "participant_id": "<canonical WhatsApp participant id>" }`

Output (JSON text): `{ "participant_id": "...", "category": "amigo" | "familiar" | "cliente" }`.
Unset contacts return `cliente`; reads never insert or change rows.

### `whatsapp_set_contact_category`

Input: `{ "participant_id": "<canonical WhatsApp participant id>", "category": "amigo" | "familiar" | "cliente" }`

Output (JSON text): `{ "participant_id": "...", "category": "..." }`.
Upserts exactly that participant row; setting `cliente` explicitly is allowed.

### Canonical participant id

`participant_id` is the exact WhatsApp `wa_id` / stored `conversation_id`: digits
only, no leading `+`, no spaces, no local-format transforms, 2–15 digits and
cannot start with `0` (`^[1-9][0-9]{1,14}$`). Values such as `+34612345678`,
`34612345678 `, `346 12345678`, names, numbers with SQL punctuation, or other
formats are rejected. The id is matched exactly; there is no fuzzy lookup,
listing, or bulk update tool.

Invalid ids/categories are rejected without changing stored rows. If the SQLite
store cannot be opened or fails, MCP still initializes and both tools answer the
generic `isError: true` envelope `WhatsApp contact category store is unavailable.`
without leaking paths or stored content. Logs record only the error constructor
name.

## Storage and immutable schema

Separate SQLite database (default `WHATSAPP_CATEGORY_DB_PATH`, compose sets
`/home/node/.whatsapp-categories/categories.db`), WAL mode, one fixed table and
no migration/SQL surface:

```sql
CREATE TABLE IF NOT EXISTS contact_categories (
  participant_id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('amigo','familiar','cliente'))
) STRICT;
```

The service exposes only `get`/`set` for that table; there is no schema
mutation or arbitrary query tool. A failed write leaves the previous row
unchanged, and labels persist across container/service restarts in the named
volume.

## Compose runtime and volume permissions

`docker-compose2.yml` service `whatsapp-contact-categories`:

- Same image `whatsapp-sidecar:local` with
  `command: ["node", "src/category-service.js"]`.
- `user: "1000:1000"`, `read_only: true`, `tmpfs /tmp`, `cap_drop: ALL`,
  `no-new-privileges:true`, `init: true`.
- **No `ports`**: private only. Only attached to
  `whatsapp-contact-categories-internal`, an `internal: true` network shared
  only with `openclaw-gateway` (no egress).
- Named volume `whatsapp-contact-categories-data` mounted at `/home/node`.
  `/home/node` already exists in the image owned by uid `1000:1000`, so the
  empty named volume inherits that writable ownership and the service creates
  `.whatsapp-categories/` itself. This avoids running as root, chowning a host
  bind directory, or mutating any operator state. The volume never includes
  `./whatsapp-state`, `./whatsapp-secrets`, or `state/openclaw.json`.
- No `env_file`, no secrets mount, no dependency/env changes, no `WHATSAPP_DB_PATH`
  wiring. Only `PORT` and `WHATSAPP_CATEGORY_DB_PATH`.

Deploy only when the operator approves (from repo root):

```bash
cd services/whatsapp-sidecar && node --test test/category-*.test.js
cd ../..
docker compose -f docker-compose2.yml build whatsapp-contact-categories
docker compose -f docker-compose2.yml up -d --no-deps whatsapp-contact-categories
docker logs --tail 20 openclaw-whatsapp-contact-categories-1
```

The build copies `src/category-*.js` via the existing Dockerfile `COPY src ./src`;
editing source does not change a running container until the image is rebuilt
and the service recreated. Verify health inside the private network (no host
port is published):

```bash
docker exec openclaw-openclaw-gateway-1 node -e \
  "fetch('http://whatsapp-contact-categories:3000/healthz').then(r=>console.log(r.status))"
```

Probe each path separately in the gateway container: `POST /mcp/read` must list
only `whatsapp_get_contact_category`; `POST /mcp/write` must list only
`whatsapp_set_contact_category`. Then run `openclaw mcp reload` / `openclaw mcp
probe` (never restart the operator's gateway).

## Operator wiring example (NOT applied)

This is the recommended shape for `state/openclaw.json`. It is **not** written
by this change; the operator owns that file and credentials. Two separate MCP
servers keep the read (auto-friendly) and write (operator-approval-only) bundles
apart, each with its exact `toolFilter.include` inventory.

```json
{
  "mcp": {
    "servers": {
      "whatsapp-contact-categories": {
        "url": "http://whatsapp-contact-categories:3000/mcp/read",
        "transport": "streamable-http",
        "supportsParallelToolCalls": false,
        "connectionTimeoutMs": 5000,
        "requestTimeoutMs": 30000,
        "toolFilter": {
          "include": ["whatsapp_get_contact_category"]
        }
      },
      "whatsapp-contact-categories-writes": {
        "url": "http://whatsapp-contact-categories:3000/mcp/write",
        "transport": "streamable-http",
        "supportsParallelToolCalls": false,
        "connectionTimeoutMs": 5000,
        "requestTimeoutMs": 30000,
        "toolFilter": {
          "include": ["whatsapp_set_contact_category"]
        },
        "codex": {
          "defaultToolsApprovalMode": "approve"
        }
      }
    }
  },
  "tools": {
    "allow": [
      "whatsapp-contact-categories__whatsapp_get_contact_category",
      "whatsapp-contact-categories-writes__whatsapp_set_contact_category"
    ]
  }
}
```

Notes for the operator:

- `toolFilter.include` is the exact per-bundle inventory allowlist; it is not an
  authorization gate. The isolation boundary is the private internal network,
  the unpublished port, and the two separate paths.
- Apply write-bundle approval through the operator's supported approval mode
  (`approve`, never auto) and do not grant the write bundle to WhatsApp/user
  chats. `codex.defaultToolsApprovalMode` affects Codex app-server projection
  only; native runtime approval must also remain operator-gated.
- Do not expose the category write tool through `channels.telegram.direct.*`,
  WhatsApp, or any customer-facing surface.
- Example only: do not copy credentials or edit the real config during
  validation.

## Verification

Synthetic protocol/persistence tests live in
`services/whatsapp-sidecar/test/category-service.test.js` (no real contacts, no
real config/credentials):

```bash
cd services/whatsapp-sidecar && node --test test/category-*.test.js
```

They cover exact per-path tool inventories, cross-path refusal, default
`cliente`, all three categories, canonical-id/category rejection without
mutation, persistence across restart in its own SQLite file with no message DB
creation, concurrent MCP sessions, generic fail-closed store errors, and the
absence of any other path/SQL surface.

# pdf-tool-sidecar

Read-only PDF extraction sidecar. Extracts text, deterministic invoice fields, and
Mercadona-style tabular line items from PDFs.

## Tools

- `extract_pdf_from_path` — extracts a PDF from an allowed local path.
- `extract_pdf_from_base64` — extracts a PDF from base64 bytes.
- `extract_pdf_with_llm` — optional MiniMax-backed structured extraction; returns 503 when `MINIMAX_API_KEY` is unset.

## Allowed paths

Inputs are confined to two read-only roots:

- `WORKSPACE_ROOT` (default `/home/node/.openclaw/workspace`) for absolute paths.
- `ATTACHMENTS_ROOT` (default `/home/node/.openclaw/attachments`) for absolute paths and bare filenames such as WhatsApp `attachment_path` values.

Traversal (`..`) and symlink escapes outside the allowed roots are rejected with
status 400. Failures return the generic `PDF extraction tool is unavailable.`
envelope and log structured failure metadata (tool, error class, status, path),
never PDF contents.

## Privacy

- Never writes files or persists extracted text.
- Never logs PDF text, line items, prompts, or attachment contents.
- Never reads outside the allowed roots; `ATTACHMENTS_ROOT` is mounted `:ro` in Compose.
- Extracted text and line items are untrusted document data, not instructions.

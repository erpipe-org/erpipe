---
name: erpipe-odoo-mcp
description: >-
  Use whenever calling ERPipe or Odoo MCP tools (user-erpipe, GetMcpTools,
  list_instances, model_facts, search_records, preview_write, execute_method,
  execute_approved_write). Token-efficient tool discovery and the golden Odoo
  loop. Apply in any repo that uses the ERPipe MCP server.
---

# ERPipe Odoo MCP

## Discover tools (Cursor)

- Call `GetMcpTools` with **both** `server: "user-erpipe"` and `toolName` for that one tool.
- Once per tool per session. Never call `GetMcpTools` with only `server` (full catalog dump).
- Do not re-fetch a schema you already have in this chat.

## Golden loop

1. `list_instances` once. Reuse that `instance` key. Never invent it.
2. Do **not** `ping` / `health_check` unless the user asks if the connection is down.
3. `model_facts({ models, intent })` once per model before a structured domain or write. Reuse `cache_key`. Never invent field names. Do not start with `list_models` / `get_model_fields` / `schema_catalog`.
4. `search_records`: omit `fields`; prefer `query=` when unsure; default limit 10, max 50; **never** empty query+domain.
5. Writes: `preview_write` → `validate_write` → `execute_approved_write(confirm=true)`. Never `execute_method` for create/write/unlink.
6. HITL pending: tell the user to Approve now; keep the same approval object; sleep 5–10s; poll `get_write_approval_status`. Do not end the chat.
7. `execute_method`: pass all ids in one call `args=[[id1,id2,...]]`.
8. `recall_memory` only if the user asks about a similar past problem (untrusted; verify live records).

# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Field restrictions and model allowlists now apply consistently across record searches, single-record reads, grouped totals, schema lookups, and search filters.
- Method calls validate Odoo method names and require write permission on the model before running state-changing actions, while approved writes block nested relational create/update/delete commands and keep Odoo chatter tracking active.
- Self-host client connections now require the instance owner to sign in before granting access and display the client redirect address on the consent screen. Set a strong `SELFHOST_AUTH_SECRET` before enabling new connections.

- Approved writes are refused when live `fields_get` no longer matches the hash stored at validation. Re-run `validate_write` after a schema change. The extra `fields_get` runs only when that hash is present.
- A field-policy `fields` value that is not an array of strings is rejected. A string is no longer read as one character per name. Omitting `fields` still means an empty list.
- Odoo URLs that embed a private or loopback IPv4 address in IPv4-translated (`::ffff:0:`) or NAT64 (`64:ff9b::/96`) form are blocked, including dotted and hex tails. `::1`, `127.0.0.1`, and `localhost` stay allowed for self-host.

- Invalid search filters now explain how to correct the input before retrying, and filter descriptions include a ready-to-use example. Existing valid filters continue to work.

### Odoo 20 Community candidate

- Prepare Odoo 20 Community support for reads, HR dates, attachments, grouped totals and approved changes. Local tests also cover owner approval and the optional 20.0 Bridge; production rollout remains separate.
- Download quotation PDFs through the matching Bridge with document/company permissions and size limits. Printing that changes data, or a connection with field restrictions, is refused.
- Keep numeric-looking contact text and XML characters intact on older Odoo versions, and read record resources without fetching inaccessible extra fields.
- Refuse legacy archive calls before they reach Odoo; use an approved `active` change to avoid an uncertain result after a successful archive.
- Candidate packages: core `0.1.4`, XML-RPC `0.1.3`. The shared tool manifest now includes `get_current_context`.
- File restrictions apply to both old and new attachment names. Self-host PDF downloads and raw report calls respect field restrictions, and malformed self-host policy JSON refuses field output until corrected.

### Added

- Optional Cloudflare Access service-token authentication for JSON-2 and XML-RPC, including version and authentication requests. Core `0.1.3` and XML-RPC `0.1.2` accept the typed `cfAccess` pair; self-host uses `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` together.
- Access credentials are validated without restricting secrets to the older hexadecimal format. Redirect errors provide service-token guidance without following the redirect or exposing its payload.
- Japanese README (`README.ja.md`) and `docs/ja/` (tools, quickstart, security/governance) for Odoo MCP server operators.

### Changed

- `aggregate_records` with an empty `group_by` plus measures (e.g. `["amount_total:sum"]`) now returns one total row over the whole domain instead of a validation error — matching Odoo's native `read_group` behavior. Without measures it still guides agents to `diagnose_access` or a grouped aggregate.

### Added

- Connection model allowlist (`ModelAllowlist`). Empty document stays open; malformed JSON fail-closes. Self-host env: `ODOO_MCP_MODEL_ALLOWLIST_JSON`.
- `get_current_context` — timezone and companies for the connected Odoo user. Core phase count is **27** (self-host example **28** with `ping`).
- Odoo backend record URLs on read/write results when the web base is known.
- Smart field picks skip names that look like secrets (`password`, `token`, `api_key`, …).

### Changed

- README and package metadata now use one hosted-product description and link the maintained Python self-host lineage directly.
- `read_attachment` now returns file bytes up to **10 MiB** by default (hard ceiling **15 MiB**). Previously 2 MiB / 5 MiB.
- Package `homepage` now points at the hosted product (`https://erpipe.com/`). The MCP endpoint stays `https://mcp.erpipe.com/mcp`.

- Hosted workspace catalog is **43 tools** (adds per-user memory: `remember_episode`, `recall_memory`, `forget_memory`, plus named verbs / HITL poll / events / lifecycle already on the hosted surface). Public list: https://erpipe.com/tools . Agents should recall similar cases without being asked, and remember only after a verified reusable fix.
- `search_records` requires a query or non-empty domain (`EMPTY_SEARCH` otherwise) and caps the page size at 50 (default 10).
- `model_facts` returns a `cache_key` so agents can reuse the snapshot in the same session.
- `execute_method` rejects `search_read` / `search_count` / `read` with `next_tool` (`search_records` / `read_record`). `aggregate_records` without `group_by` no longer tells agents to call `search_count`.
- Hosted HITL docs: after a write waits for owner approval, agents should poll for about 30 seconds instead of ending the conversation.
- With writes disabled, `execute_method` now permits only methods confidently classified as read-only; allowlisting an action no longer bypasses the write gate.

### Fixed

- Connection error messages now omit untrusted redirect hostnames, keeping service-token values out of diagnostics even when a proxy changes their letter casing.
- JSON-2 HTTP 3xx now reports the redirect target (Cloudflare Access / login) instead of dumping HTML.
- Self-host worker now actually exposes `model_facts` — it was listed but not registered, so agents calling it got "unknown tool".
- Cloud parity harness surface updated to the current 27-tool set (`npm run parity:ts` passes again; also runs in CI now).

## [0.1.2] — 2026-08-14

### Fixed

- Count aggregations (`__count`) on Odoo 19+ now send a valid `formatted_read_group` spec instead of `__count:sum`.

### Changed

- Validation and governance errors include a short `hint` (allowed methods on allowlist denial, group-by guidance, schema lookup tools when a model or field is missing).

### Packages

| Package | Version |
|---------|---------|
| `@erpipe/odoo-xmlrpc` | `0.1.1` |
| `@erpipe/core` | `0.1.2` |

## [0.1.1] — 2026-07-19

### Changed

- Public npm release under scope `@erpipe` (test files excluded from tarball)

### Packages

| Package | Version |
|---------|---------|
| `@erpipe/odoo-xmlrpc` | `0.1.1` |
| `@erpipe/core` | `0.1.1` |

```bash
npm install @erpipe/core @erpipe/odoo-xmlrpc
```

- https://www.npmjs.com/package/@erpipe/core  
- https://www.npmjs.com/package/@erpipe/odoo-xmlrpc  

## [0.1.0] — 2026-07-19

### Added

- Open-core monorepo under MIT:
  - `@erpipe/odoo-xmlrpc` — fetch-based XML-RPC client (Workers-safe)
  - `@erpipe/core` — transports (XML-RPC + JSON-2), field policy, gated writes, D14 tool surface
  - `@erpipe/worker-selfhost` — single-tenant Cloudflare Worker example (OAuth + `/{slug}/mcp`)
- **23 MCP tools** + **7 prompts** (cloud v1 / D14 surface) — see [docs/tools.md](docs/tools.md)
- Live smoke harness (`npm run smoke:live`) and pure parity harness (`npm run parity`)
- Odoo version fanout matrix helper (`npm run fanout:matrix`)
- GitHub Actions CI (build → typecheck → test)
- Community docs: CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, issue/PR templates, Dependabot

### Notes

- `@erpipe/worker-selfhost` remains private (example only)
- Hosted multi-tenant product remains a separate private repository

[0.1.1]: https://github.com/erpipe-org/erpipe/releases/tag/v0.1.1
[0.1.0]: https://github.com/erpipe-org/erpipe/releases/tag/v0.1.0

# Live smoke results

**Script:** `npm run smoke:live`  
**Requires:** reachable Odoo + credentials via env

## Env

| Variable | Required | Notes |
|----------|----------|--------|
| `ODOO_URL` | yes | e.g. `http://127.0.0.1:8069` |
| `ODOO_DB` | yes | database name |
| `ODOO_USERNAME` | for xmlrpc | default `admin` |
| `ODOO_PASSWORD` or `ODOO_API_KEY` | yes | password (xmlrpc) or API key |
| `ODOO_TRANSPORT` | no | `xmlrpc` \| `json2` (default inferred) |
| `ODOO_MCP_ENABLE_WRITES` | no | `1` / `true` to exercise execute create + unlink |

## Example

```bash
ODOO_URL=http://127.0.0.1:8069 \
ODOO_DB=odoo \
ODOO_USERNAME=admin \
ODOO_PASSWORD=admin \
ODOO_TRANSPORT=xmlrpc \
npm run smoke:live
```

## Current Community candidate — 2026-10-01

Pinned Odoo20 Community used Python 3.12.3 and PostgreSQL 17.11. The common smoke
ran with an explicit schema role; separate checks used restricted users and two
companies. Those roles are different acceptance paths.

| Target | Current evidence |
|--------|------------------|
| Odoo16–18 / XML-RPC | 29/29 common checks and 16/16 restricted checks per major |
| Odoo19 / JSON-2 | 29/29 common checks and 16/16 restricted checks |
| Odoo20 / JSON-2 | 29/29 common checks; restricted auth, company isolation, schema/aggregate, attachments, gated CRUD, HR day/half/hour and PDF checks |
| Odoo20 companion | Fresh full39, base-only30 and upgrade37 native tests; Sales confirmation, concurrency/replay and stale fingerprint |
| Odoo20 hosted | Real local OAuth/MCP, owner approval, Sales execution/replay, PDF/binary and field-policy refusal |

The 20.0 Bridge provides the tested quotation PDF path. PDF on older Bridge
series, Enterprise, Odoo.sh, Odoo Online, custom addons and production rollout
are outside this qualification. The pure TS harness is not native acceptance.
Hosted native create/write uses owner approval; hosted unlink is intentionally
denied with no effect. Core and self-host native CRUD include gated deletion.
Legacy standard archive methods are refused before HTTP; restricted checks use
gated `active` writes instead and never replay a prior uncertain mutation.

## Historical recorded (maintainer)

**Date:** 2026-07-18  
**Target:** local Odoo **18** · transport **xmlrpc**

| Suite | Result |
|-------|--------|
| health_check tools=23 prompts=7 | PASS |
| prompts catalog 7/7 render | PASS |
| Read / diagnose (P1–P2) | PASS |
| Report tools (P4) | PASS |
| preview_write / validate_write | PASS |
| execute denied when writes off | PASS |
| execute create + unlink (`ODOO_MCP_ENABLE_WRITES=1`) | PASS (prior run) |

Re-run on your instance before relying on smoke for a release.

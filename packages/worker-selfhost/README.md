# @erpipe/worker-selfhost

Minimal **single-tenant** Cloudflare Worker that exposes ERPipe over MCP:

- OAuth 2.1 + PKCE **S256 only**
- MCP at `/{CONNECTION_SLUG}/mcp` (default slug: `default`)
- Core surface: **27 tools + 7 prompts** from `@erpipe/core` (phases 1–4) plus a small `ping` helper (**28 tools** total)

This package is an **example / self-host template** (`private: true` — not published to npm).

## Dev

```bash
# from monorepo root
npm install
npm run build
npm run dev:selfhost
```

- Home: http://127.0.0.1:8787/
- MCP: http://127.0.0.1:8787/default/mcp

## Owner authorization

Before exposing this Worker, set a random `SELFHOST_AUTH_SECRET` of at least 32 characters.
The browser prompts for username `owner` and that secret when a client asks to connect.
Missing configuration refuses consent. HTTPS is required except on loopback for local development.
OAuth requests are stored server-side and bound to the owner's browser; submitted email values
cannot change the instance identity. Existing OAuth tokens without owner authorization are refused at the MCP endpoint;
reconnect each client and approve it as the owner after upgrading.

For local development put the secret in the ignored `.dev.vars` file. For deployment:

```bash
npx wrangler secret put SELFHOST_AUTH_SECRET --config packages/worker-selfhost/wrangler.jsonc
```

## Deploy

Create a KV namespace, put the id in `wrangler.jsonc`, then:

```bash
npm run deploy:selfhost
```

## Env vars / secrets

| Var | Default | Meaning |
|-----|---------|---------|
| `SELFHOST_AUTH_SECRET` | — | Required owner password, at least 32 random characters; keep in Worker secrets |
| `CONNECTION_SLUG` | `default` | Path segment for MCP URL |
| `ODOO_URL` | — | Odoo base URL |
| `ODOO_DB` | — | Database name |
| `ODOO_API_KEY` | — | API key (JSON-2 bearer) |
| `ODOO_LOCALE` | — | Optional `context.lang` |
| `ODOO_JSON2_DB_HEADER` | `1` | Set `0` to omit `X-Odoo-Database` |
| `CF_ACCESS_CLIENT_ID` | — | Optional full Cloudflare Access service-token Client ID; requires the matching secret |
| `CF_ACCESS_CLIENT_SECRET` | — | Optional service-token secret; configure with Client ID using Worker secrets |

```bash
npx wrangler secret put ODOO_URL
npx wrangler secret put ODOO_DB
npx wrangler secret put ODOO_API_KEY
```

For Odoo behind Cloudflare Access, create a service token for the Odoo hostname and include it in an Access policy whose action is **Service Auth**. Add both values using the interactive prompts below; keep the complete Client ID, including `.access` when present. Leave both variables unset for unprotected Odoo. A partial, empty or malformed pair fails before an Odoo request is sent.

```bash
npx wrangler secret put CF_ACCESS_CLIENT_ID
npx wrangler secret put CF_ACCESS_CLIENT_SECRET
```

JSON-2 and XML-RPC send the two dedicated Access headers on every request and retain the existing Odoo authentication. Redirects are not followed. Both existing hexadecimal secrets and newer `cfast_` secrets are supported. Never put credentials in a checked-in configuration file, URL, diagnostic output or chat.

## Tools & prompts

See the monorepo catalog: [docs/tools.md](../../docs/tools.md).

Surface is assembled from `PHASE1_TOOLS` … `PHASE4_TOOLS` (27) plus `ping`. Hosted multi-instance / lifecycle / webhook tools are **not** included (private cloud only).

Optional `ODOO_MCP_MODEL_ALLOWLIST_JSON`: empty/`{}` = open (current behavior). A non-empty `models` list restricts search/read/write/`execute_method` to listed models and ops. Malformed JSON fail-closes until fixed.

`ODOO_MCP_FIELD_POLICY_JSON` uses the single-tenant `field_acl.default` namespace,
regardless of the URL slug. Malformed JSON refuses field output until corrected.
Any read restriction disables opaque PDF downloads, including raw Bridge method
calls. For `ir.attachment`, denying `datas` or `raw` blocks both content names;
a restrictive allow rule must permit both. Metadata-only reads keep their field
rules and do not fetch binary content.

## Protocol notes

See [SPIKE.md](../../SPIKE.md) for the `/{slug}/mcp` contract, PRM path, and audience binding rules.

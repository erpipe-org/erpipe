import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SelfhostMcp, createGuardedApiHandler, type Env } from "./index";

// Replace only Cloudflare host bases. The real SelfhostMcp, McpServer, core and JSON2 transport run.
vi.mock("agents/mcp", () => ({
  McpAgent: class {
    constructor(_ctx: unknown, public env: unknown) {}
    static serve() { return { fetch: async () => new Response("authorized MCP") }; }
  },
}));
// OAuthProvider is real too; its external ESM import needs the Node-only host base.
const hostHook = await vi.hoisted(async () => {
  const { registerHooks } = await import("node:module");
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") {
        return { url: "data:text/javascript,export class WorkerEntrypoint {}", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
});
afterAll(() => hostHook.deregister());

type Rule = { mode: "deny" | "allow"; fields: string[] };
const origin = "https://odoo.example.test";
const binary = "aGVsbG8=";
const pdf = btoa("%PDF-1.4\nfixture\n");
const closers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map(item => item.close()));
  vi.unstubAllGlobals();
});

async function callbacks(
  rules: Record<string, Rule> = {},
  policyJson = JSON.stringify({ field_acl: { default: rules } }),
) {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  const fetchSpy = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    expect(parsed.origin).toBe(origin);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    requests.push({ path: parsed.pathname, body });
    if (parsed.pathname === "/web/webclient/version_info") {
      return Response.json({ jsonrpc: "2.0", id: 1, result: { server_version: "20.0" } });
    }
    if (parsed.pathname === "/json/2/ir.attachment/read") {
      const record: Record<string, unknown> = {
        id: 7, name: "fixture.txt", mimetype: "text/plain", file_size: 5, type: "binary",
        raw: { content: binary, filename: "fixture.txt", size: 5 }, datas: binary,
      };
      return Response.json([Object.fromEntries((body.fields as string[]).map(name => [name, record[name] ?? null]))]);
    }
    if (parsed.pathname === "/json/2/ir.actions.report/search_read") {
      return Response.json([{ id: 9, name: "Quotation", report_name: "sale.report_saleorder", report_type: "qweb-pdf" }]);
    }
    if (parsed.pathname === "/json/2/erpipe.mcp/render_report") {
      return Response.json({ data: pdf, mimetype: "application/pdf" });
    }
    if (parsed.pathname === "/json/2/res.partner/fields_get") {
      return Response.json({
        id: { type: "integer", string: "ID" },
        name: { type: "char", string: "Name", searchable: true },
        phone: { type: "char", string: "Phone", searchable: true, store: true },
      });
    }
    if (parsed.pathname === "/json/2/res.partner/search_read") {
      return Response.json([{ id: 1, name: "Partner A", phone: "+1555000" }]);
    }
    if (parsed.pathname === "/json/2/res.partner/read") {
      return Response.json([{ id: 1, name: "Partner A", phone: "+1555000" }]);
    }
    throw new Error(`Unexpected fixture HTTP path: ${parsed.pathname}`);
  });
  vi.stubGlobal("fetch", fetchSpy);
  const env = {
    CONNECTION_SLUG: "pinned20",
    ODOO_URL: origin,
    ODOO_DB: "fixture20",
    ODOO_API_KEY: "test-only-key",
    ODOO_TRANSPORT: "json2",
    ODOO_MCP_ENABLE_WRITES: "1",
    ODOO_MCP_ALLOW_UNKNOWN_METHODS: "1",
    ODOO_MCP_FIELD_POLICY_JSON: policyJson,
  } as Env;
  const agent = new SelfhostMcp({} as DurableObjectState, env);
  closers.push(agent.server);
  await agent.init();
  const client = new Client({ name: "selfhost-policy-callback-test", version: "1.0" });
  closers.push(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([agent.server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    fetchSpy,
    requests,
    async call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      const first = result.content.find(item => item.type === "text");
      expect(first?.type).toBe("text");
      return JSON.parse((first as { text: string }).text) as Record<string, unknown>;
    },
  };
}

describe("registered SelfhostMcp field-policy callbacks", () => {
  it("refuses malformed policy at the transport boundary for employee names and version/profile output", async () => {
    const { call, fetchSpy } = await callbacks({}, "{malformed");
    for (const [name, args] of [["search_employee", { name: "Policy Test" }], ["get_odoo_profile", {}]] as const) {
      expect(await call(name, args)).toMatchObject({ success: false, code: "ACCESS_DENIED" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("fails closed for malformed policy JSON on PDF, attachment and raw Bridge callbacks", async () => {
    const { call, fetchSpy } = await callbacks({}, "{malformed");
    for (const [name, args] of [
      ["render_report", { model: "sale.order", record_id: 42, report_name: "sale.report_saleorder" }],
      ["read_attachment", { attachment_id: 7, include_datas: true }],
      ["execute_method", { model: "erpipe.mcp", method: "render_report", args: [],
        kwargs: { model: "sale.order", record_id: 42, report_name: "sale.report_saleorder" } }],
    ] as const) {
      expect(await call(name, args)).toMatchObject({ success: false, code: "FIELD_POLICY_DENIED" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["sale.order", "amount_total"],
    ["res.partner", "phone"],
  ])("denies opaque PDF with a default %s rule before calling the Bridge", async (model, field) => {
    const { call, fetchSpy } = await callbacks({ [model!]: { mode: "deny", fields: [field!] } });
    expect(await call("render_report", { model: "sale.order", record_id: 42, report_name: "sale.report_saleorder" }))
      .toMatchObject({ success: false, code: "FIELD_POLICY_DENIED" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("denies raw Bridge PDF through execute_method even with writes and unknown methods enabled", async () => {
    const { call, fetchSpy } = await callbacks({ "res.partner": { mode: "deny", fields: ["phone"] } });
    expect(await call("execute_method", {
      model: "erpipe.mcp", method: "render_report", args: [],
      kwargs: { model: "sale.order", record_id: 42, report_name: "sale.report_saleorder" },
    })).toMatchObject({ success: false, code: "FIELD_POLICY_DENIED" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "deny", fields: ["datas"] },
    { mode: "deny", fields: ["raw"] },
    { mode: "allow", fields: ["id", "name", "datas"] },
    { mode: "allow", fields: ["id", "name", "raw"] },
    { mode: "allow", fields: ["id", "name"] },
  ] satisfies Rule[])("denies attachment content before binary fetch for $mode $fields", async (rule) => {
    const { call, fetchSpy } = await callbacks({ "ir.attachment": rule });
    expect(await call("read_attachment", { attachment_id: 7, include_datas: true }))
      .toMatchObject({ success: false, code: "FIELD_POLICY_DENIED", datas_included: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reads Odoo20 raw content when the default allow rule includes both aliases", async () => {
    const { call, requests } = await callbacks({
      "ir.attachment": { mode: "allow", fields: ["name", "file_size", "type", "datas", "raw"] },
    });
    expect(await call("read_attachment", { attachment_id: 7, include_datas: true }))
      .toMatchObject({ success: true, datas_included: true, result: { id: 7, datas: binary } });
    const binaryReads = requests.filter(row => row.path === "/json/2/ir.attachment/read" && (row.body.fields as string[]).includes("raw"));
    expect(binaryReads).toHaveLength(1);
    expect(binaryReads[0]?.body.ids).toEqual([7]);
  });

  it("retains metadata-only reads when binary aliases are denied", async () => {
    const { call, requests } = await callbacks({ "ir.attachment": { mode: "deny", fields: ["datas"] } });
    expect(await call("read_attachment", { attachment_id: 7, include_datas: false }))
      .toMatchObject({ success: true, datas_included: false, result: { id: 7, datas: null } });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body.fields).not.toEqual(expect.arrayContaining(["raw"]));
    expect(requests[0]?.body.fields).not.toEqual(expect.arrayContaining(["datas"]));
  });

  it("retains unrestricted PDF callbacks with real JSON2 named Bridge arguments", async () => {
    const { call, requests } = await callbacks();
    expect(await call("render_report", { model: "sale.order", record_id: 42, report_name: "sale.report_saleorder" }))
      .toMatchObject({ success: true, datas_included: true, result: { datas: pdf } });
    expect(requests.find(row => row.path === "/json/2/erpipe.mcp/render_report")?.body)
      .toEqual({ model: "sale.order", record_id: 42, report_name: "sale.report_saleorder", max_bytes: 2097152 });
  });

  it("propagates fieldPolicy to search_records, read_record, get_model_fields, model_facts, aggregate_records, and diagnose_access", async () => {
    const { call } = await callbacks({ "res.partner": { mode: "deny", fields: ["phone"] } });

    const searched = await call("search_records", {
      model: "res.partner",
      domain: [["name", "ilike", "Partner"]],
      fields: ["id", "name", "phone"],
    });
    expect(searched.success).toBe(true);
    expect((searched.result as Record<string, unknown>[])[0]).toEqual({ id: 1, name: "Partner A" });

    const domainOracle = await call("search_records", {
      model: "res.partner",
      domain: [["phone", "ilike", "+1555"]],
    });
    expect(domainOracle).toMatchObject({ success: false, code: "FIELD_POLICY_DENIED" });

    const readRes = await call("read_record", {
      model: "res.partner",
      record_id: 1,
      fields: ["id", "name", "phone"],
    });
    expect(readRes.success).toBe(true);
    expect(readRes.result).toEqual({ id: 1, name: "Partner A" });

    const fieldsRes = await call("get_model_fields", {
      model: "res.partner",
      relevance: "full",
    });
    expect(fieldsRes.success).toBe(true);
    expect(fieldsRes.result).not.toHaveProperty("phone");

    const factsRes = await call("model_facts", {
      models: ["res.partner"],
    });
    expect(factsRes.success).toBe(true);
    const factsModel = (factsRes.models as { fields: { name: string }[] }[])[0]!;
    expect(factsModel.fields.map((f) => f.name)).not.toContain("phone");

    const aggDenied = await call("aggregate_records", {
      model: "res.partner",
      group_by: ["phone"],
    });
    expect(aggDenied).toMatchObject({ success: false, code: "FIELD_POLICY_DENIED" });

    const diagDenied = await call("diagnose_access", {
      model: "res.partner",
      domain: [["phone", "!=", false]],
    });
    expect(diagDenied).toMatchObject({ success: false, code: "FIELD_POLICY_DENIED" });
  });
});

it("rejects legacy grants at the actual MCP guard and accepts owner-authorized matching grants", async () => {
  const handler = createGuardedApiHandler("default");
  const request = new Request("https://selfhost.example/default/mcp");
  const env = {} as Env;
  for (const props of [undefined, {slug: "default"}, {slug: "default", ownerAuthVersion: 0}]) {
    expect((await handler.fetch(request, env, {props} as any)).status).toBe(401);
  }
  expect((await handler.fetch(request, env, {props: {slug: "other", ownerAuthVersion: 1}} as any)).status).toBe(403);
  const ok = await handler.fetch(request, env, {props: {slug: "default", ownerAuthVersion: 1}} as any);
  expect(ok.status).toBe(200); expect(await ok.text()).toBe("authorized MCP");
});

it("validates redirect_uri scheme/host and displays Redirect URI on consent page", async () => {
  const { createAuthApp } = await import("./auth");
  const secret = "0123456789abcdef0123456789abcdef";
  const basicAuth = `Basic ${btoa(`owner:${secret}`)}`;
  const app = createAuthApp("default");

  const makeEnv = (redirectUri: string) => ({
    SELFHOST_AUTH_SECRET: secret,
    OAUTH_KV: {
      put: vi.fn(async () => undefined),
      get: vi.fn(async () => null),
      delete: vi.fn(async () => undefined),
    },
    OAUTH_PROVIDER: {
      parseAuthRequest: vi.fn(async () => ({
        responseType: "code",
        clientId: "client-1",
        redirectUri,
        scope: ["mcp"],
        state: "st",
        codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
        codeChallengeMethod: "S256",
      })),
      lookupClient: vi.fn(async () => ({ clientId: "client-1", clientName: "Test Client" })),
    },
  });

  // Reject plain HTTP to non-loopback host
  const badHttp = await app.fetch(
    new Request("https://selfhost.example/authorize", { headers: { Authorization: basicAuth } }),
    makeEnv("http://evil.example.com/callback") as any,
  );
  expect(badHttp.status).toBe(400);

  // Reject javascript: URI
  const badJs = await app.fetch(
    new Request("https://selfhost.example/authorize", { headers: { Authorization: basicAuth } }),
    makeEnv("javascript:alert(1)") as any,
  );
  expect(badJs.status).toBe(400);

  // Accept HTTPS redirect URI and display it on consent page
  const goodHttps = await app.fetch(
    new Request("https://selfhost.example/authorize", { headers: { Authorization: basicAuth } }),
    makeEnv("https://client.example.com/oauth/callback") as any,
  );
  expect(goodHttps.status).toBe(200);
  const html = await goodHttps.text();
  expect(html).toContain("Redirect URI");
  expect(html).toContain("https://client.example.com/oauth/callback");
});

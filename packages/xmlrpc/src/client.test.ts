import { afterEach, describe, expect, it, vi } from "vitest";
import { XmlRpcClient } from "./client.js";

afterEach(() => vi.unstubAllGlobals());
const xml = "<methodResponse><params><param><value><int>7</int></value></param></params></methodResponse>";

describe("XML-RPC Access transport", () => {
  it.each(["http", "fault", "network"])("removes Access credentials from a reflected %s error", async (kind) => {
    const cfAccess = { clientId: "private-fixture.access", clientSecret: "private-fixture-secret" };
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (kind === "network") throw new Error(`network ${cfAccess.clientSecret}`);
      if (kind === "http") return new Response(`${cfAccess.clientId} ${cfAccess.clientSecret}`, { status: 403 });
      return new Response(`<methodResponse><fault><value><struct><member><name>faultCode</name><value><int>1</int></value></member><member><name>faultString</name><value><string>${cfAccess.clientSecret}</string></value></member></struct></value></fault></methodResponse>`);
    }));
    const client = new XmlRpcClient({ baseUrl: "https://odoo.example.com", cfAccess });
    const error = await client.call("/xmlrpc/2/common", "authenticate", []).catch((e: unknown) => e);
    expect(String(error)).not.toMatch(/private-fixture/);
    expect(String(error)).toContain("[redacted]");
  });
  it.each([undefined, { clientId: "fixture.access", clientSecret: "fixture-secret" }])("attaches only the configured pair on each RPC", async (cfAccess) => {
    const fetcher = vi.fn(async () => new Response(xml));
    vi.stubGlobal("fetch", fetcher);
    const client = new XmlRpcClient({ baseUrl: "https://odoo.example.com", cfAccess });
    for (const [path, method] of [["/xmlrpc/2/common", "version"], ["/xmlrpc/2/common", "authenticate"], ["/xmlrpc/2/object", "execute_kw"]]) {
      await expect(client.call(path!, method!, [])).resolves.toBe(7);
    }
    for (const call of fetcher.mock.calls as unknown as Array<[string, RequestInit]>) {
      const headers = new Headers(call[1].headers);
      expect(headers.get("CF-Access-Client-Id")).toBe(cfAccess?.clientId ?? null);
      expect(headers.get("CF-Access-Client-Secret")).toBe(cfAccess?.clientSecret ?? null);
      expect(headers.get("Content-Type")).toBe("text/xml");
      expect(call[1].redirect).toBe("manual");
    }
  });

  it.each([301, 302, 303, 307, 308])("does not follow HTTP %s or expose its body/Location payload", async (status) => {
    const fetcher = vi.fn(async () => new Response("<html>PRIVATE-BODY</html>", { status, headers: { location: "https://team.cloudflareaccess.com/path/PRIVATE-PATH?token=PRIVATE-QUERY" } }));
    vi.stubGlobal("fetch", fetcher);
    const client = new XmlRpcClient({ baseUrl: "https://odoo.example.com", cfAccess: { clientId: "fixture.access", clientSecret: "fixture-secret" } });
    const error = await client.call("/xmlrpc/2/common", "version", []).catch((e: Error) => e);
    expect(String(error)).toContain("Cloudflare Access login");
    expect(String(error)).toContain("Service Auth");
    expect(String(error)).not.toMatch(/PRIVATE|fixture-secret|<html>/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects non-http(s) schemes and embedded credentials in baseUrl", () => {
    expect(() => new XmlRpcClient({ baseUrl: "ftp://odoo.example.com" })).toThrow(/baseUrl must be http\(s\)/);
    expect(() => new XmlRpcClient({ baseUrl: "https://user:pass@odoo.example.com" })).toThrow(/userinfo/);
  });

  it("enforces maxResponseBytes on XML-RPC responses", async () => {
    const hugeXml = `<methodResponse><params><param><value><string>${"x".repeat(2048)}</string></value></param></params></methodResponse>`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(hugeXml)));
    const client = new XmlRpcClient({ baseUrl: "https://odoo.example.com", maxResponseBytes: 512 });
    await expect(client.call("/xmlrpc/2/common", "version", [])).rejects.toThrow(/XML-RPC response exceeded 512 bytes/);
  });
});

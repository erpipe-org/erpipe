import { afterEach, describe, expect, it, vi } from "vitest";
import { OdooError } from "../errors.js";
import { getCurrentContext } from "../tools/phase2.js";
import { Json2Transport } from "./json2.js";
import { XmlRpcTransport } from "./xmlrpc.js";

afterEach(() => vi.unstubAllGlobals());
const pair = { clientId: "fixture.access", clientSecret: "cfast_fixture-test-only" };
const config = { url: "https://odoo.example.com", db: "fixture", username: "service", password: "odoo-fixture", apiKey: "odoo-fixture" };

describe("core Cloudflare Access", () => {
  it.each([["json2", Json2Transport], ["xmlrpc", XmlRpcTransport]] as const)("omits reflected redirect hosts in final %s tool results", async (_name, Transport) => {
    const reflectedPair = { clientId: "Fixture.ACCESS", clientSecret: "cfast_MixedCase-Fixture" };
    const fetcher = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: `https://${reflectedPair.clientSecret}.${reflectedPair.clientId}.example.net/login?secret=${reflectedPair.clientSecret}` },
    }));
    vi.stubGlobal("fetch", fetcher);
    const result = await getCurrentContext(new Transport({ ...config, cfAccess: reflectedPair }));
    expect(result.success).toBe(false);
    expect(JSON.stringify(result).toLowerCase()).not.toContain(reflectedPair.clientSecret.toLowerCase());
    expect(JSON.stringify(result).toLowerCase()).not.toContain(reflectedPair.clientId.toLowerCase());
    expect(JSON.stringify(result)).toContain("HTTP 302 redirect");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(["http", "invalid-json", "network"])("removes Access credentials from a reflected JSON-2 %s error", async (kind) => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (kind === "network") throw new Error(`network ${pair.clientSecret}`);
      return new Response(`${pair.clientId} ${pair.clientSecret}`, { status: kind === "http" ? 403 : 200 });
    }));
    const transport = new Json2Transport({ ...config, cfAccess: pair });
    const error = await transport.connect().catch((e: unknown) => e);
    expect(String(error)).not.toContain(pair.clientId);
    expect(String(error)).not.toContain(pair.clientSecret);
    expect(String(error)).toContain("[redacted]");
  });
  it.each([undefined, pair])("includes the optional pair in JSON-2 auth and version probes", async (cfAccess) => {
    const fetcher = vi.fn(async (url: string) => Response.json(url.endsWith("/web/webclient/version_info") ? { jsonrpc: "2.0", id: 1, result: { server_version: "19.0" } } : { uid: 7 }));
    vi.stubGlobal("fetch", fetcher);
    const transport = new Json2Transport({ ...config, cfAccess });
    await transport.connect();
    await expect(transport.serverVersion()).resolves.toMatchObject({ major: 19, raw: "19.0" });
    for (const call of fetcher.mock.calls as unknown as Array<[string, RequestInit]>) {
      const headers = new Headers(call[1].headers);
      expect(headers.get("CF-Access-Client-Id")).toBe(cfAccess?.clientId ?? null);
      expect(headers.get("CF-Access-Client-Secret")).toBe(cfAccess?.clientSecret ?? null);
      expect(call[1].redirect).toBe("manual");
    }
    const first = (fetcher.mock.calls as unknown as Array<[string, RequestInit]>)[0]!;
    expect(new Headers(first[1].headers).get("Authorization")).toBe("bearer odoo-fixture");
    expect(new Headers(first[1].headers).get("X-Odoo-Database")).toBe("fixture");
  });

  it("passes the pair through XML-RPC authenticate and execute", async () => {
    const fetcher = vi.fn(async () => new Response("<methodResponse><params><param><value><int>7</int></value></param></params></methodResponse>"));
    vi.stubGlobal("fetch", fetcher);
    const transport = new XmlRpcTransport({ ...config, cfAccess: pair });
    await transport.connect();
    await transport.executeKw("res.partner", "search", [[]]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const call of fetcher.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(new Headers(call[1].headers).get("CF-Access-Client-Secret")).toBe(pair.clientSecret);
      expect(call[1].redirect).toBe("manual");
    }
  });

  it("uses the real version route/envelope and caches only a validated response", async () => {
    const fetcher = vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, result: { server_version: "19.0+e" } }));
    vi.stubGlobal("fetch", fetcher);
    const transport = new Json2Transport({ ...config, cfAccess: pair });
    await expect(transport.serverVersion()).resolves.toEqual({ major: 19, minor: 0, raw: "19.0+e" });
    await transport.serverVersion();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = (fetcher.mock.calls as unknown as Array<[string, RequestInit]>)[0]!;
    expect(url).toBe("https://odoo.example.com/web/webclient/version_info");
    expect(JSON.parse(init.body as string)).toEqual({ jsonrpc: "2.0", method: "call", params: {}, id: 1 });
  });

  it.each(["redirect", "network", "malformed"])("does not fabricate or cache a version after a %s failure", async (failure) => {
    const fetcher = vi.fn().mockImplementationOnce(async () => {
      if (failure === "network") throw new Error("network failure");
      if (failure === "redirect") return new Response(null, { status: 302, headers: { location: "https://team.cloudflareaccess.com/login" } });
      return Response.json({ result: { wrong_field: "19.0" } });
    }).mockResolvedValueOnce(Response.json({ result: { server_version: "19.0" } }));
    vi.stubGlobal("fetch", fetcher);
    const transport = new Json2Transport({ ...config, cfAccess: pair });
    await expect(transport.serverVersion()).rejects.toBeInstanceOf(OdooError);
    await expect(transport.serverVersion()).resolves.toMatchObject({ major: 19, raw: "19.0" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects a partial pair before any outbound request with a core transport error", () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    for (const Transport of [Json2Transport, XmlRpcTransport]) {
      try {
        new Transport({ ...config, cfAccess: { clientId: "fixture.access" } as never });
        expect.unreachable("invalid pair accepted");
      } catch (error) {
        expect(error).toBeInstanceOf(OdooError);
        expect((error as OdooError).code).toBe("TRANSPORT_ERROR");
      }
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects an Access redirect without following it", async () => {
    const fetcher = vi.fn(async () => new Response("PRIVATE-BODY", { status: 302, headers: { location: "https://team.cloudflareaccess.com/login?token=PRIVATE" } }));
    vi.stubGlobal("fetch", fetcher);
    const transport = new Json2Transport({ ...config, cfAccess: pair });
    await expect(transport.connect()).rejects.toThrow(/HTTP 302 redirect to Cloudflare Access login/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

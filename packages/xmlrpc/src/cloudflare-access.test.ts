import { describe, expect, it } from "vitest";
import { cloudflareAccessHeaders, normalizeCloudflareAccess, summarizeOdooRedirectLocation } from "./cloudflare-access.js";

describe("Cloudflare Access credentials", () => {
  it("omits headers when no pair is supplied", () => {
    expect(cloudflareAccessHeaders(undefined)).toEqual({});
  });

  it.each(["a".repeat(64), `cfast_${"b".repeat(48)}`])("accepts supported opaque secret forms", (secret) => {
    const headers = cloudflareAccessHeaders({ clientId: " test.access ", clientSecret: ` ${secret} `, Authorization: "injected" });
    expect(headers).toEqual({ "CF-Access-Client-Id": "test.access", "CF-Access-Client-Secret": secret });
  });

  it.each([
    null, false, [], {}, { clientId: "a.access" }, { clientSecret: "secret" },
    { clientId: "", clientSecret: "secret" }, { clientId: 42, clientSecret: "secret" },
    { clientId: "a.access", clientSecret: "x\r\nHeader: injected" },
    { clientId: "a.access", clientSecret: "secret\n" },
    { clientId: "a.access", clientSecret: "x y" },
    { clientId: "a.access", clientSecret: "x".repeat(513) },
    { clientId: "a.access", clientSecret: "秘密" },
    { clientId: "\u00a0a.access", clientSecret: "fixture" },
    { clientId: "a.access", clientSecret: "fixture\u2003" },
  ])("rejects invalid input without reflecting values", (input) => {
    expect(() => normalizeCloudflareAccess(input)).toThrow(/^Cloudflare Access requires both/);
  });

  it("matches only real Access domains and hides unknown paths, queries and fragments", () => {
    expect(summarizeOdooRedirectLocation("https://team.cloudflareaccess.com/token-in-path?secret=a#b")).toBe(" to Cloudflare Access login");
    expect(summarizeOdooRedirectLocation("/cdn-cgi/access/login/token?secret=a", "https://odoo.example.com")).toBe(" to Cloudflare Access login");
    expect(summarizeOdooRedirectLocation("https://evilcloudflareaccess.com/token-in-path?secret=a")).toBe(" to another page");
    expect(summarizeOdooRedirectLocation("javascript:secret")).toBe("");
  });
});

import { describe, expect, it } from "vitest";
import { OdooError } from "../errors";
import { buildJson2Payload, json2HttpFailure, summarizeJson2RedirectLocation } from "./json2";

describe("buildJson2Payload", () => {
  it("maps the public read_group signature for the target version", () => {
    expect(buildJson2Payload("read_group", [[], ["company_id"], ["__count"]], {}, 20)).toEqual({ domain: [], groupby: ["company_id"], aggregates: ["__count"] });
    expect(buildJson2Payload("read_group", [[], ["id:count"], ["company_id"]], {}, 19)).toEqual({ domain: [], fields: ["id:count"], groupby: ["company_id"] });
  });
  it("maps search_read positionals", () => {
    const p = buildJson2Payload("search_read", [[["name", "=", "x"]], ["name"], 0, 10], {});
    expect(p).toEqual({
      domain: [["name", "=", "x"]],
      fields: ["name"],
      offset: 0,
      limit: 10,
    });
  });

  it("rejects unknown method positionals", () => {
    expect(() => buildJson2Payload("weird_method", [1], {})).toThrow(OdooError);
  });

  it("rejects positional args for unmapped methods before any request, with a kwargs hint", () => {
    try {
      buildJson2Payload("render", [1, 2], {});
      expect.unreachable("buildJson2Payload should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(OdooError);
      const err = e as OdooError;
      expect(err.message).toContain("JSON-2 requires keyword args for method render");
      expect(err.hint).toContain("kwargs");
    }
  });

  it("rejects duplicate kwargs", () => {
    expect(() => buildJson2Payload("search", [[]], { domain: [] })).toThrow(/both positionally/);
  });
});

describe("json2HttpFailure", () => {
  it("describes a 302 without dumping HTML or Access query tokens", () => {
    const loc =
      "https://example.cloudflareaccess.com/cdn-cgi/access/login/odoo.example.com?meta=SECRET";
    expect(summarizeJson2RedirectLocation(loc)).toBe(" to Cloudflare Access login");
    const err = json2HttpFailure(
      "https://odoo.example.com/json/2/res.partner/search_read",
      302,
      loc,
      "<html>login wall</html>",
    );
    expect(err).toBeInstanceOf(OdooError);
    expect(err.code).toBe("TRANSPORT_ERROR");
    expect(err.message).toContain("HTTP 302 redirect to Cloudflare Access login");
    expect(err.message).not.toContain("SECRET");
    expect(err.message).not.toContain("<html>");
  });

  it("keeps only a known login path for ordinary redirects", () => {
    expect(summarizeJson2RedirectLocation("https://odoo.example.com/web/login?db=x")).toBe(
      " to /web/login",
    );
  });

  it("resolves a relative Location against the request URL", () => {
    const err = json2HttpFailure(
      "https://odoo.example.com/json/2/res.partner/search_read",
      302,
      "/web/login?db=secret",
      "<html>ignored</html>",
    );
    expect(err.message).toContain(" to /web/login");
    expect(err.message).not.toContain("secret");
  });
});

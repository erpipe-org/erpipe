import { describe, expect, it } from "vitest";
import {
  fetchWebBaseUrl,
  joinOdooWebRecordUrl,
  odooWebRecordUrls,
  recordIdsFromWriteResult,
} from "./odoo-web-url";
import type { OdooTransport } from "./transport/types.js";

describe("joinOdooWebRecordUrl", () => {
  it("joins origin with /odoo/{model}/{id}", () => {
    expect(joinOdooWebRecordUrl("https://odoo.example.com", "res.partner", 7)).toBe(
      "https://odoo.example.com/odoo/res.partner/7",
    );
    expect(joinOdooWebRecordUrl("https://odoo.example.com/web", "sale.order", 3)).toBe(
      "https://odoo.example.com/odoo/sale.order/3",
    );
  });

  it("returns null for missing, malformed, or unsafe bases", () => {
    expect(joinOdooWebRecordUrl(null, "res.partner", 1)).toBeNull();
    expect(joinOdooWebRecordUrl("", "res.partner", 1)).toBeNull();
    expect(joinOdooWebRecordUrl("not a url", "res.partner", 1)).toBeNull();
    expect(joinOdooWebRecordUrl("ftp://odoo.example.com", "res.partner", 1)).toBeNull();
    expect(joinOdooWebRecordUrl("https://user:pass@odoo.example.com", "res.partner", 1)).toBeNull();
    expect(joinOdooWebRecordUrl("https://odoo.example.com", "res.partner", 0)).toBeNull();
    expect(joinOdooWebRecordUrl("https://odoo.example.com", "bad model", 1)).toBeNull();
  });
});

describe("recordIdsFromWriteResult", () => {
  it("uses create result ids and write record_ids; unlink is empty", () => {
    expect(recordIdsFromWriteResult("create", [], 42)).toEqual([42]);
    expect(recordIdsFromWriteResult("create", [], [1, 2])).toEqual([1, 2]);
    expect(recordIdsFromWriteResult("write", [9, 10], true)).toEqual([9, 10]);
    expect(recordIdsFromWriteResult("unlink", [9], true)).toEqual([]);
  });
});

describe("odooWebRecordUrls", () => {
  it("skips when base is missing", () => {
    expect(odooWebRecordUrls(null, "res.partner", [1])).toEqual([]);
  });
});

describe("fetchWebBaseUrl", () => {
  it("uses kwargs on json2 and positional args on xmlrpc", async () => {
    const calls: unknown[] = [];
    const json2: OdooTransport = {
      kind: "json2",
      async executeKw(model, method, args, kwargs) {
        calls.push({ model, method, args, kwargs });
        return "https://odoo.example.com";
      },
      async serverVersion() {
        return { major: 18, minor: 0, raw: "18.0" };
      },
    };
    await expect(fetchWebBaseUrl(json2)).resolves.toBe("https://odoo.example.com");
    expect(calls[0]).toMatchObject({
      model: "ir.config_parameter",
      method: "get_param",
      args: [],
      kwargs: { key: "web.base.url" },
    });

    const xmlrpc: OdooTransport = {
      kind: "xmlrpc",
      async executeKw(_model, method, args) {
        if (method === "get_param") return args[0] === "web.base.url" ? "https://xml.example.com" : null;
        return null;
      },
      async serverVersion() {
        return { major: 17, minor: 0, raw: "17.0" };
      },
    };
    await expect(fetchWebBaseUrl(xmlrpc)).resolves.toBe("https://xml.example.com");
  });

  it("uses typed get_str on Odoo 20", async () => {
    const calls: unknown[] = [];
    const t: OdooTransport = {
      kind: "json2",
      serverVersion: async () => ({ major: 20, minor: 0, raw: "20.0" }),
      async executeKw(model, method, args, kwargs) {
        calls.push({ model, method, args, kwargs });
        return "https://odoo20.example.com";
      },
    };
    await expect(fetchWebBaseUrl(t)).resolves.toBe("https://odoo20.example.com");
    expect(calls).toEqual([{ model: "ir.config_parameter", method: "get_str", args: [], kwargs: { key: "web.base.url" } }]);
  });

  it("returns null when get_param fails", async () => {
    const t: OdooTransport = {
      kind: "xmlrpc",
      async executeKw() {
        throw new Error("ir.config_parameter missing");
      },
      async serverVersion() {
        return { major: 18, minor: 0, raw: "18.0" };
      },
    };
    await expect(fetchWebBaseUrl(t)).resolves.toBeNull();
  });
});

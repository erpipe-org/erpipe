import { describe, expect, it } from "vitest";
import { ModelAllowlist, modelOpDenied } from "./model-allowlist";

describe("ModelAllowlist", () => {
  it("empty document is open, explicit empty models array is closed", () => {
    expect(ModelAllowlist.fromDoc(null).isOpen()).toBe(true);
    expect(ModelAllowlist.fromDoc({}).isOpen()).toBe(true);
    const emptyConfigured = ModelAllowlist.fromDoc({ models: [] });
    expect(emptyConfigured.isOpen()).toBe(false);
    expect(emptyConfigured.allows("res.partner", "read")).toBe(false);
    expect(emptyConfigured.allowsModel("res.partner")).toBe(false);
    const allFalse = ModelAllowlist.fromDoc({
      models: [{ model: "res.partner", read: false, create: false, write: false, unlink: false }],
    });
    expect(allFalse.isOpen()).toBe(false);
    expect(allFalse.allowsModel("res.partner")).toBe(false);
    const open = ModelAllowlist.open();
    expect(open.allows("res.partner", "read")).toBe(true);
    expect(open.allows("res.partner", "unlink")).toBe(true);
    expect(open.allowsModel("sale.order")).toBe(true);
    expect(open.deny("res.partner", "write")).toBeNull();
  });

  it("non-empty allowlist allows listed ops only", () => {
    const p = ModelAllowlist.fromDoc({
      models: [{ model: "res.partner", read: true, create: true }],
    });
    expect(p.isOpen()).toBe(false);
    expect(p.allows("res.partner", "read")).toBe(true);
    expect(p.allows("res.partner", "create")).toBe(true);
    expect(p.allows("res.partner", "write")).toBe(false);
    expect(p.allows("res.partner", "unlink")).toBe(false);
    expect(p.allows("sale.order", "read")).toBe(false);
    expect(p.allowsModel("res.partner")).toBe(true);
    expect(p.allowsModel("sale.order")).toBe(false);
    expect(p.deny("res.partner", "write")?.code).toBe("MODEL_ALLOWLIST_DENIED");
    expect(p.denyModel("sale.order")?.model).toBe("sale.order");
  });

  it("throws on malformed documents so callers can fail closed", () => {
    expect(() => ModelAllowlist.fromDoc({ models: "nope" as unknown as never })).toThrow(
      /invalid model allowlist/,
    );
    expect(() => ModelAllowlist.fromDoc({ models: [null] })).toThrow(/invalid model allowlist/);
    expect(() => ModelAllowlist.fromDoc({ models: [{ model: "bad name!" }] })).toThrow();
  });

  it("modelOpDenied treats missing allowlist as open", () => {
    expect(modelOpDenied(undefined, "res.partner", "read")).toBeNull();
    const p = ModelAllowlist.fromDoc({
      models: [{ model: "res.partner", read: true }],
    });
    expect(modelOpDenied(p, "res.partner", "read")).toBeNull();
    expect(modelOpDenied(p, "res.partner", "write")?.code).toBe("MODEL_ALLOWLIST_DENIED");
    expect(modelOpDenied(p, "res.partner", "method")).toBeNull();
    expect(modelOpDenied(p, "sale.order", "method")?.code).toBe("MODEL_ALLOWLIST_DENIED");
  });

  it("unavailable documents fail closed", () => {
    const p = ModelAllowlist.unavailable("ODOO_MCP_MODEL_ALLOWLIST_JSON is malformed");
    expect(p.isOpen()).toBe(false);
    expect(p.allows("res.partner", "read")).toBe(false);
    expect(p.deny("res.partner", "read")?.code).toBe("MODEL_ALLOWLIST_UNAVAILABLE");
    expect(p.denyModel("res.partner")?.code).toBe("MODEL_ALLOWLIST_UNAVAILABLE");
  });

  it("round-trips listed models via toDoc", () => {
    const p = ModelAllowlist.fromDoc({
      models: [{ model: "res.partner", read: true, write: true }],
    });
    expect(p.toDoc()).toEqual({
      models: [{ model: "res.partner", read: true, create: false, write: true, unlink: false }],
    });
  });
});

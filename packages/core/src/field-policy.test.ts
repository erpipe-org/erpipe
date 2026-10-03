import { describe, expect, it } from "vitest";
import { FieldPolicy } from "./field-policy.js";

describe("FieldPolicy", () => {
  it("inactive when empty", () => {
    const p = new FieldPolicy();
    expect(p.active()).toBe(false);
    expect(p.deniedWriteFields("default", "res.partner", ["name", "email"])).toEqual([]);
    expect(p.checkWriteValues("default", "res.partner", { name: "x" })).toBeNull();
  });

  it("fromDoc parses deny and allow modes", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        default: {
          "res.partner": { mode: "deny", fields: ["vat", "email"] },
          "sale.order": { mode: "allow", fields: ["note"] },
        },
      },
    });
    expect(p.active()).toBe(true);
    expect(p.deniedWriteFields("default", "res.partner", ["name", "vat", "email"])).toEqual([
      "vat",
      "email",
    ]);
    expect(p.deniedWriteFields("default", "sale.order", ["note", "amount_total"])).toEqual([
      "amount_total",
    ]);
  });

  it("always keeps id and display_name", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        default: {
          "res.partner": { mode: "allow", fields: [] },
        },
      },
    });
    expect(p.deniedWriteFields("default", "res.partner", ["id", "display_name", "name"])).toEqual([
      "name",
    ]);
  });

  it("merges star deny with model-specific allow (intersection of allow)", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        prod: {
          "*": { mode: "deny", fields: ["secret"] },
          "res.partner": { mode: "allow", fields: ["name", "email", "secret"] },
        },
      },
    });
    // allow list includes secret but star deny still blocks it
    expect(
      p.deniedWriteFields("prod", "res.partner", ["name", "email", "secret", "phone"]),
    ).toEqual(["secret", "phone"]);
  });

  it("intersects multiple allow rules (star then model)", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        prod: {
          "*": { mode: "allow", fields: ["name", "email", "phone"] },
          "res.partner": { mode: "allow", fields: ["name", "vat"] },
        },
      },
    });
    // intersection → only name
    expect(p.deniedWriteFields("prod", "res.partner", ["name", "email", "phone", "vat"])).toEqual([
      "email",
      "phone",
      "vat",
    ]);
  });

  it("returns null from checkWriteValues when all fields allowed", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        default: {
          "res.partner": { mode: "deny", fields: ["vat"] },
        },
      },
    });
    expect(p.checkWriteValues("default", "res.partner", { name: "Acme" })).toBeNull();
  });

  it("returns human-readable message when denied", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        default: {
          "res.partner": { mode: "deny", fields: ["vat"] },
        },
      },
    });
    const msg = p.checkWriteValues("default", "res.partner", { vat: "x" });
    expect(msg).toMatch(/denies write access/);
    expect(msg).toMatch(/vat/);
    expect(msg).toMatch(/res\.partner/);
  });

  it("unknown instance or model has no effect", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        default: {
          "res.partner": { mode: "deny", fields: ["vat"] },
        },
      },
    });
    expect(p.deniedWriteFields("other", "res.partner", ["vat"])).toEqual([]);
    expect(p.deniedWriteFields("default", "sale.order", ["vat"])).toEqual([]);
  });

  it("defaults unknown mode to deny", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        default: {
          "res.partner": { mode: "weird" as "deny", fields: ["x"] },
        },
      },
    });
    expect(p.deniedWriteFields("default", "res.partner", ["x", "y"])).toEqual(["x"]);
  });

  it("redacts read records while always retaining id", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        default: {
          "res.partner": { mode: "deny", fields: ["secret"] },
        },
      },
    });
    const [records, redacted] = p.redactRecords("default", "res.partner", [
      { id: 1, name: "Azure", secret: "hidden" },
      { id: 2, name: "Bestmix", secret: "hidden" },
    ]);
    expect(records).toEqual([
      { id: 1, name: "Azure" },
      { id: 2, name: "Bestmix" },
    ]);
    expect(redacted).toEqual(["secret"]);
  });

  it("blocks aggregate fields denied by the read policy", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        east: {
          "account.move": { mode: "deny", fields: ["amount_total"] },
        },
      },
    });
    expect(p.checkAggregateFields("east", "account.move", ["state"])).toBeNull();
    expect(p.checkAggregateFields("east", "account.move", ["state", "amount_total"])).toMatch(
      /amount_total/,
    );
  });

  it("detects instance-specific restrictions for opaque reads", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: {
        east: { "res.partner": { mode: "deny", fields: ["secret"] } },
      },
    });
    expect(p.restrictsReads("east")).toBe(true);
    expect(p.restrictsReads("west")).toBe(false);
    expect(
      FieldPolicy.fromDoc({
        field_acl: { east: { "res.partner": { mode: "deny", fields: [] } } },
      }).restrictsReads("east"),
    ).toBe(false);
  });
  it("treats raw/datas as the same protected content for read and write", () => {
    for (const rule of [{ mode: "deny", fields: ["datas"] }, { mode: "deny", fields: ["raw"] }, { mode: "allow", fields: ["datas"] }, { mode: "allow", fields: ["raw"] }] as const) {
      const p = FieldPolicy.fromDoc({ field_acl: { default: { "ir.attachment": { ...rule, fields: [...rule.fields] } } } });
      expect(p.filterFields("default", "ir.attachment", ["id", "raw", "datas"])).toEqual([["id"], ["raw", "datas"]]);
      expect(p.deniedWriteFields("default", "ir.attachment", ["raw", "datas"])).toEqual(["raw", "datas"]);
    }
    const p = FieldPolicy.fromDoc({ field_acl: { default: { "ir.attachment": { mode: "allow", fields: ["raw", "datas"] } } } });
    expect(p.filterFields("default", "ir.attachment", ["raw", "datas", "name"])).toEqual([["raw", "datas"], ["name"]]);
  });

  it("rejects a fields value that is not an array of strings", () => {
    expect(() =>
      FieldPolicy.fromDoc({
        field_acl: {
          inst: { "res.partner": { mode: "deny", fields: "secret" as unknown as string[] } },
        },
      }),
    ).toThrow("field_acl.inst.res.partner.fields must be an array of strings");
    expect(() =>
      FieldPolicy.fromDoc({
        field_acl: {
          inst: { "res.partner": { mode: "deny", fields: ["secret", 1] as unknown as string[] } },
        },
      }),
    ).toThrow("field_acl.inst.res.partner.fields must be an array of strings");
  });

  it("accepts an array of field names", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: { inst: { "res.partner": { mode: "deny", fields: ["secret"] } } },
    });
    expect(p.checkWriteValues("inst", "res.partner", { secret: 1 })).toMatch(/secret/);
    expect(p.filterFields("inst", "res.partner", ["secret", "name"])).toEqual([
      ["name"],
      ["secret"],
    ]);
  });

  it("keeps an empty rule when fields is omitted", () => {
    const p = FieldPolicy.fromDoc({
      field_acl: { inst: { "res.partner": { mode: "deny" } } },
    });
    expect(p.checkWriteValues("inst", "res.partner", { secret: 1 })).toBeNull();
    expect(p.filterFields("inst", "res.partner", ["secret", "name"])).toEqual([
      ["secret", "name"],
      [],
    ]);
  });
});

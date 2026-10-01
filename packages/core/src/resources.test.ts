import { describe, expect, it } from "vitest";
import { FieldPolicy } from "./field-policy.js";
import { ModelAllowlist } from "./model-allowlist.js";
import { estimatedBase64Bytes, parseRecordFieldPath, readCloudV1Resource } from "./resources.js";
import type { OdooTransport } from "./transport/types.js";

function transport(): OdooTransport {
  return {
    kind: "xmlrpc",
    async executeKw(model, method, args = []) {
      if (model === "ir.model" && method === "search") return [1, 2];
      if (model === "ir.model" && method === "read") {
        return [
          { id: 1, model: "res.partner", name: "Contact" },
          { id: 2, model: "sale.order", name: "Sales Order" },
        ];
      }
      if (model === "ir.model" && method === "search_read") {
        return [{ id: 1, model: "res.partner", name: "Contact" }];
      }
      if (method === "fields_get") {
        return {
          name: { type: "char", string: "Name" },
          image_1920: { type: "binary", string: "Image" },
        };
      }
      if (method === "read") {
        const fields = Array.isArray(args[1]) ? (args[1] as string[]) : [];
        if (fields.includes("image_1920")) {
          return [{ id: 7, image_1920: "aGVsbG8=" }];
        }
        return [{ id: 7, name: "Azure", secret: "hidden" }];
      }
      if (method === "search_read") {
        return [{ id: 7, name: "Azure", secret: "hidden" }];
      }
      return null;
    },
    async serverVersion() {
      return { major: 18, minor: 0, raw: "18.0" };
    },
  };
}

const policy = FieldPolicy.fromDoc({
  field_acl: {
    default: {
      "res.partner": { mode: "deny", fields: ["secret"] },
    },
  },
});

describe("D14 odoo:// resources", () => {
  it("chooses policy-permitted fields before fetching a record", async () => {
    let requested: unknown;
    const t = transport(), original = t.executeKw;
    t.executeKw = async (model, method, args, kwargs) => { if (model === "res.partner" && method === "read") requested = kwargs?.fields; return original(model, method, args, kwargs); };
    await readCloudV1Resource(new URL("odoo://record/res.partner/7"), { transport: t, fieldPolicy: policy });
    expect(requested).toEqual(["id", "name"]);
  });
  it("returns the Python-compatible model catalog shape", async () => {
    const text = await readCloudV1Resource(new URL("odoo://models"), {
      transport: transport(),
    });
    expect(JSON.parse(text)).toEqual({
      model_names: ["res.partner", "sale.order"],
      models_details: {
        "res.partner": { name: "Contact" },
        "sale.order": { name: "Sales Order" },
      },
    });
  });

  it("returns model metadata with fields", async () => {
    const text = await readCloudV1Resource(new URL("odoo://model/res.partner"), {
      transport: transport(),
    });
    expect(JSON.parse(text)).toMatchObject({
      model: "res.partner",
      fields: { name: { type: "char" } },
    });
  });

  it("redacts record and search resource rows", async () => {
    const record = await readCloudV1Resource(new URL("odoo://record/res.partner/7"), {
      transport: transport(),
      fieldPolicy: policy,
    });
    expect(JSON.parse(record)).toEqual({
      id: 7,
      name: "Azure",
      _redacted_fields: ["secret"],
    });

    const domain = encodeURIComponent(JSON.stringify([["name", "ilike", "Azure"]]));
    const search = await readCloudV1Resource(new URL(`odoo://search/res.partner/${domain}`), {
      transport: transport(),
      fieldPolicy: policy,
    });
    expect(JSON.parse(search)).toEqual({
      results: [{ id: 7, name: "Azure" }],
      _redacted_fields: ["secret"],
    });
  });
});

describe("binary record field resource", () => {
  it("accepts Odoo 20 BinaryValue and enforces alias field policies", async () => {
    const calls: unknown[] = [];
    const t: OdooTransport = {
      kind: "json2", serverVersion: async () => ({ major: 20, minor: 0, raw: "20.0" }),
      async executeKw(_model, method, args) {
        calls.push({ method, args });
        if (method === "fields_get") return { raw: { type: "binary" } };
        return [{ id: 1, raw: { content: "aGVsbG8=", filename: "native20.txt", size: 5 } }];
      },
    };
    const uri = new URL("odoo://record/ir.attachment/1/datas");
    expect(JSON.parse(await readCloudV1Resource(uri, { transport: t }))).toMatchObject({ datas: "aGVsbG8=", estimated_bytes: 5, field: "datas" });
    calls.length = 0;
    for (const rule of [{ mode: "deny", fields: ["raw"] }, { mode: "deny", fields: ["datas"] }, { mode: "allow", fields: ["datas"] }, { mode: "allow", fields: ["raw"] }] as const) {
      const policy = FieldPolicy.fromDoc({ field_acl: { default: { "ir.attachment": { ...rule, fields: [...rule.fields] } } } });
      for (const alias of ["raw", "datas"]) {
        calls.length = 0;
        expect(JSON.parse(await readCloudV1Resource(new URL(`odoo://record/ir.attachment/1/${alias}`), { transport: t, fieldPolicy: policy })).error).toMatch(/field policy denies/);
        expect(calls).toHaveLength(0); // Refuse both aliases before Odoo.
      }
    }
  });
  it("parses and rejects invalid URIs", () => {
    expect(parseRecordFieldPath(["res.partner", "7", "image_1920"])).toEqual({
      model: "res.partner",
      recordId: 7,
      field: "image_1920",
    });
    expect(parseRecordFieldPath(["res.partner", "7"])).toBeNull();
    expect(parseRecordFieldPath(["res.partner", "0", "image_1920"])).toBeNull();
    expect(parseRecordFieldPath(["res.partner", "7", "bad field"])).toBeNull();
    expect(estimatedBase64Bytes("aGVsbG8=")).toBe(5);
  });

  it("returns bounded binary datas", async () => {
    const text = await readCloudV1Resource(new URL("odoo://record/res.partner/7/image_1920"), {
      transport: transport(),
    });
    expect(JSON.parse(text)).toMatchObject({
      model: "res.partner",
      id: 7,
      field: "image_1920",
      datas: "aGVsbG8=",
      datas_included: true,
    });
  });

  it("rejects non-binary fields and omits oversize payloads", async () => {
    const nonBinary = await readCloudV1Resource(new URL("odoo://record/res.partner/7/name"), {
      transport: transport(),
    });
    expect(JSON.parse(nonBinary).error).toMatch(/not binary/);

    const huge = "A".repeat(4_000_000);
    const t: OdooTransport = {
      ...transport(),
      async executeKw(model, method, args = []) {
        if (method === "read" && Array.isArray(args[1]) && (args[1] as string[]).includes("image_1920")) {
          return [{ id: 7, image_1920: huge }];
        }
        return transport().executeKw(model, method, args);
      },
    };
    const omitted = await readCloudV1Resource(new URL("odoo://record/res.partner/7/image_1920"), {
      transport: t,
      maxBinaryBytes: 1024,
    });
    const body = JSON.parse(omitted);
    expect(body.omitted).toBe(true);
    expect(body.datas).toBeUndefined();
    expect(JSON.stringify(body).length).toBeLessThan(2000);
  });

  it("denies models outside the allowlist without reading the record", async () => {
    const calls: unknown[] = [];
    const t: OdooTransport = {
      kind: "xmlrpc",
      async executeKw(model, method, args) {
        calls.push({ model, method, args });
        return transport().executeKw(model, method, args);
      },
      async serverVersion() {
        return { major: 18, minor: 0, raw: "18.0" };
      },
    };
    const text = await readCloudV1Resource(new URL("odoo://record/sale.order/1"), {
      transport: t,
      modelAllowlist: ModelAllowlist.fromDoc({
        models: [{ model: "res.partner", read: true }],
      }),
    });
    expect(JSON.parse(text).code).toBe("MODEL_ALLOWLIST_DENIED");
    expect(calls).toHaveLength(0);
  });
});

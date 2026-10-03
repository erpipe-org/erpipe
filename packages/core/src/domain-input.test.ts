import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { domainInputSchema } from "./domain-input.js";
import { normalizeDomainInput } from "./tools/helpers.js";
import { aggregateRecords, diagnoseAccess, readAttachment } from "./tools/phase2.js";
import { searchRecords } from "./tools/read.js";
import type { OdooTransport } from "./transport/types.js";

const domain = [["id", "in", [101, 102]]];
const conditions = { conditions: [{ field: "id", operator: "in", value: [101, 102] }] };

function transport() {
  return {
    kind: "xmlrpc",
    executeKw: vi.fn(async () => []),
    serverVersion: vi.fn(async () => ({ major: 18, minor: 0, raw: "18.0" })),
  } satisfies OdooTransport;
}

describe("domain input contract", () => {
  it.each([domain, JSON.stringify(domain), conditions, JSON.stringify(conditions)])(
    "preserves a supported domain form: %j", (input) => {
      expect(normalizeDomainInput(domainInputSchema.parse(input))).toEqual(domain);
    },
  );

  it.each([undefined, null, "", [], "[]"])("preserves empty input %j", (input) => {
    expect(normalizeDomainInput(domainInputSchema.parse(input))).toEqual([]);
  });

  it("preserves prefix operators and false values", () => {
    const input = ["|", ["active", "=", false], "!", ["id", "in", [101, 102]]];
    expect(normalizeDomainInput(domainInputSchema.parse(input))).toEqual(input);
  });

  it("exposes array, legacy string, conditions object and null in JSON schema", () => {
    const json = z.toJSONSchema(domainInputSchema);
    expect(json.description).toContain('[["id","in",[101,102]]]');
    expect(json.anyOf?.map((branch) => branch.type)).toEqual(["array", "string", "object", "null"]);
    expect(domainInputSchema.safeParse(42).success).toBe(false);
    expect(domainInputSchema.safeParse({ conditions: "invalid" }).success).toBe(false);
  });

  it.each([16, 21, 50])("rejects missing final bracket for %i synthetic IDs without any RPC", async (count) => {
    const t = transport();
    const ids = Array.from({ length: count }, (_, i) => i + 101);
    const input = JSON.stringify([["id", "in", ids]]).slice(0, -1);
    const result = await searchRecords(t, { model: "product.product", domain: input });
    expect(result).toMatchObject({ success: false, code: "VALIDATION_ERROR", retryable: false });
    expect(result.error).toBe("Invalid JSON in domain.");
    expect(result.hint).toContain('[["id","in",[101,102]]]');
    expect(result.hint).toContain("Correct the filter before retrying");
    expect(t.executeKw).not.toHaveBeenCalled();
    expect(t.serverVersion).not.toHaveBeenCalled();
    const corrected = await searchRecords(t, { model: "product.product", domain: [["id", "in", ids]], fields: ["id"] });
    expect(corrected.success).toBe(true);
    expect(t.executeKw).toHaveBeenCalledExactlyOnceWith("product.product", "search_read", [], {
      domain: [["id", "in", ids]], fields: ["id"], limit: 10, offset: 0,
    });
  });

  it.each(["aggregate", "access", "attachment"])("guides malformed JSON recovery for %s", async (tool) => {
    const t = transport();
    const malformed = '[["name","=","private-filter-value"]';
    const result = tool === "aggregate"
      ? await aggregateRecords(t, { model: "product.product", group_by: ["categ_id"], domain: malformed })
      : tool === "access"
        ? await diagnoseAccess(t, { model: "product.product", domain: malformed })
        : await readAttachment(t, { domain: malformed });
    expect(result).toMatchObject({ success: false, code: "VALIDATION_ERROR", retryable: false });
    expect(result.hint).toContain("native JSON array");
    expect(JSON.stringify(result)).not.toContain("private-filter-value");
    expect(t.executeKw).not.toHaveBeenCalled();
    expect(t.serverVersion).not.toHaveBeenCalled();
  });
});

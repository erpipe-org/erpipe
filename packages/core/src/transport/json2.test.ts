import { describe, expect, it } from "vitest";
import { OdooError } from "../errors";
import { buildJson2Payload } from "./json2";

describe("buildJson2Payload", () => {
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

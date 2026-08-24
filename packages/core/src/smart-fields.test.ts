import { describe, expect, it } from "vitest";
import { buildTextQueryDomain, isSensitiveFieldName, rankRelevantFields, selectSmartFields } from "./smart-fields";

const meta = {
  id: { type: "integer" },
  name: { type: "char", searchable: true, store: true },
  email: { type: "char", searchable: true, store: true },
  create_uid: { type: "many2one", relation: "res.users" },
  message_ids: { type: "one2many", relation: "mail.message" },
  binary_field: { type: "binary" },
  amount_total: { type: "monetary", store: true },
  partner_id: { type: "many2one", relation: "res.partner", store: true },
  unstored: { type: "char", compute: "x", store: false },
};

describe("selectSmartFields", () => {
  it("prefers name/email and drops technical/binary", () => {
    const fields = selectSmartFields(meta, 10);
    expect(fields[0]).toBe("id");
    expect(fields).toContain("name");
    expect(fields).toContain("email");
    expect(fields).not.toContain("create_uid");
    expect(fields).not.toContain("binary_field");
    expect(fields).not.toContain("unstored");
  });

  it("drops credential-like names unless they are forced", () => {
    const fields = selectSmartFields(
      {
        ...meta,
        password: { type: "char" },
        api_token: { type: "char" },
        oauth_access_token: { type: "char" },
        secretary_name: { type: "char", searchable: true },
      },
      15,
    );
    expect(fields).not.toContain("password");
    expect(fields).not.toContain("api_token");
    expect(fields).not.toContain("oauth_access_token");
    expect(fields).toContain("secretary_name");
    expect(selectSmartFields({ password: { type: "char" } }, 5, ["password"])).toContain("password");
  });
});

describe("isSensitiveFieldName", () => {
  it("matches whole segments, not substrings", () => {
    expect(isSensitiveFieldName("password")).toBe(true);
    expect(isSensitiveFieldName("new_password")).toBe(true);
    expect(isSensitiveFieldName("api_key")).toBe(true);
    expect(isSensitiveFieldName("private_key")).toBe(true);
    expect(isSensitiveFieldName("secretary_name")).toBe(false);
    expect(isSensitiveFieldName("login")).toBe(false);
  });
});

describe("rankRelevantFields", () => {
  it("boosts required fields", () => {
    const ranked = rankRelevantFields({
      ...meta,
      code: { type: "char", required: true, searchable: true },
    });
    expect(ranked[0]?.field).toBe("code");
  });
});

describe("buildTextQueryDomain", () => {
  it("builds OR ilike domain", () => {
    const { domain, fieldsUsed } = buildTextQueryDomain("acme", meta);
    expect(fieldsUsed).toContain("name");
    expect(domain[0]).toBe("|");
    expect(domain.some((t) => Array.isArray(t) && t[0] === "name")).toBe(true);
  });
});

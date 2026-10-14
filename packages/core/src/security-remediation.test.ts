import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryApprovalStore } from "./approval/token.js";
import { FieldPolicy } from "./field-policy.js";
import { ModelAllowlist } from "./model-allowlist.js";
import { readCloudV1Resource } from "./resources.js";
import { selectSmartFields } from "./smart-fields.js";
import { buildDomain } from "./tools/domain.js";
import { validateMethodName } from "./tools/helpers.js";
import { modelFacts } from "./tools/model-facts.js";
import {
  aggregateRecords,
  diagnoseAccess,
  diagnoseOdooCall,
  getCurrentContext,
  getOdooProfile,
  inspectModelRelationships,
  readAttachment,
  schemaCatalog,
} from "./tools/phase2.js";
import { getModelFields, readRecord, searchRecords } from "./tools/read.js";
import { businessPackReportLive, generateJson2Payload } from "./tools/reports.js";
import {
  chatterPost,
  executeApprovedWrite,
  executeMethod,
  MAX_CHATTER_BODY_LENGTH,
  previewWrite,
  validateWrite,
} from "./tools/write.js";
import { Json2Transport } from "./transport/json2.js";
import type { OdooTransport } from "./transport/types.js";
import { assertSafeOdooUrl } from "./transport/url-policy.js";
import { XmlRpcTransport } from "./transport/xmlrpc.js";

afterEach(() => vi.unstubAllGlobals());

function makeMockTransport(): OdooTransport & { calls: { model: string; method: string; args: unknown[]; kwargs: Record<string, unknown> }[] } {
  const calls: { model: string; method: string; args: unknown[]; kwargs: Record<string, unknown> }[] = [];
  return {
    kind: "json2",
    calls,
    async executeKw(model, method, args = [], kwargs = {}) {
      calls.push({ model, method, args, kwargs });
      if (method === "fields_get") {
        return {
          id: { type: "integer", string: "ID" },
          name: { type: "char", string: "Name", searchable: true },
          salary: { type: "monetary", string: "Salary", searchable: true, store: true },
          password: { type: "char", string: "Password", searchable: true },
          line_ids: { type: "one2many", relation: "account.move.line", string: "Lines" },
        };
      }
      if (method === "search_read") {
        if (model === "ir.model") {
          return [
            { model: "res.partner", name: "Contact" },
            { model: "hr.employee", name: "Employee" },
          ];
        }
        return [{ id: 1, name: "Alice", salary: 150000, password: "hash" }];
      }
      if (method === "read") {
        return [{ id: 1, name: "Alice", salary: 150000, password: "hash" }];
      }
      if (method === "formatted_read_group" || method === "read_group") {
        return [{ name: "Alice", __count: 1 }];
      }
      if (method === "search_count") {
        return 1;
      }
      if (method === "message_post") {
        return 99;
      }
      if (method === "create") {
        return 10;
      }
      if (method === "write" || method === "unlink") {
        return true;
      }
      return null;
    },
    async serverVersion() {
      return { major: 19, minor: 0, raw: "19.0" };
    },
  };
}

describe("Security Remediation Suite", () => {
  describe("[CORE-CRIT-01] Method name validation against path traversal", () => {
    it("rejects path traversal and non-identifier method names in validateMethodName", () => {
      expect(() => validateMethodName("search_read")).not.toThrow();
      expect(() => validateMethodName("_onchange_partner")).not.toThrow();
      expect(() => validateMethodName("read/../../res.users/search_read")).toThrow(/Invalid method name/);
      expect(() => validateMethodName("read?foo=bar")).toThrow(/Invalid method name/);
      expect(() => validateMethodName("read#frag")).toThrow(/Invalid method name/);
      expect(() => validateMethodName("123bad")).toThrow(/Invalid method name/);
    });

    it("rejects traversal method names in Json2Transport, XmlRpcTransport, executeMethod, diagnoseOdooCall, and generateJson2Payload", async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      const j2 = new Json2Transport({
        url: "https://odoo.example.com",
        db: "prod",
        apiKey: "secret-api-key",
      });
      await expect(j2.executeKw("res.partner", "read/../unlink", [])).rejects.toThrow(/Invalid method name/);
      expect(fetchSpy).not.toHaveBeenCalled();

      const xml = new XmlRpcTransport({
        url: "https://odoo.example.com",
        db: "prod",
        username: "user",
        password: "secret-password",
      });
      await expect(xml.executeKw("res.partner", "read/../unlink", [])).rejects.toThrow(/Invalid method name/);

      const t = makeMockTransport();
      const execRes = await executeMethod(t, {
        model: "res.partner",
        method: "action_confirm/../unlink",
        writesEnabled: true,
        allowUnknownMethods: true,
      });
      expect(execRes.success).toBe(false);
      expect(execRes.code).toBe("VALIDATION_ERROR");

      const diagRes = diagnoseOdooCall({
        model: "res.partner",
        method: "read/../../ir.config_parameter/search_read",
      });
      expect(diagRes.success).toBe(false);
      expect((diagRes.issues as { code: string }[]).some((i) => i.code === "invalid_method_name")).toBe(true);

      const genRes = generateJson2Payload({
        model: "res.partner",
        method: "read/../../ir.config_parameter/search_read",
      });
      expect(genRes.success).toBe(false);
      expect(genRes.code).toBe("VALIDATION_ERROR");
    });
  });

  describe("[CORE-CRIT-02] FieldPolicy enforcement across read, aggregate, schema, domain, and order", () => {
    const policy = FieldPolicy.fromDoc({
      field_acl: {
        default: {
          "hr.employee": { mode: "deny", fields: ["salary"] },
        },
      },
    });

    it("filters denied and sensitive fields in searchRecords, readRecord, getModelFields, modelFacts, schemaCatalog, and inspectModelRelationships", async () => {
      const t = makeMockTransport();

      const search = await searchRecords(t, {
        model: "hr.employee",
        domain: [["name", "ilike", "Alice"]],
        fields: ["id", "name", "salary"],
        fieldPolicy: policy,
      });
      expect(search.success).toBe(true);
      expect(search.fields_used).toEqual(["id", "name"]);
      expect((search.result as Record<string, unknown>[])[0]).toEqual({ id: 1, name: "Alice" });

      const wildcardSearch = await searchRecords(t, {
        model: "hr.employee",
        domain: [["name", "ilike", "Alice"]],
        fields: ["*"],
        fieldPolicy: policy,
      });
      expect(wildcardSearch.success).toBe(false);
      expect(wildcardSearch.code).toBe("FIELD_POLICY_DENIED");

      const rec = await readRecord(t, {
        model: "hr.employee",
        record_id: 1,
        fields: ["id", "name", "salary"],
        fieldPolicy: policy,
      });
      expect(rec.success).toBe(true);
      expect(rec.result).toEqual({ id: 1, name: "Alice" });

      const fieldsRes = await getModelFields(t, {
        model: "hr.employee",
        relevance: "full",
        fieldPolicy: policy,
      });
      expect(fieldsRes.success).toBe(true);
      expect(fieldsRes.result).not.toHaveProperty("salary");
      expect(fieldsRes.result).not.toHaveProperty("password");

      const factsRes = await modelFacts(t, {
        models: ["hr.employee"],
        fieldPolicy: policy,
      });
      expect(factsRes.success).toBe(true);
      const modelEntry = (factsRes.models as { fields: { name: string }[] }[])[0]!;
      expect(modelEntry.fields.map((f) => f.name)).not.toContain("salary");
      expect(modelEntry.fields.map((f) => f.name)).not.toContain("password");

      const catRes = await schemaCatalog(t, {
        models: ["hr.employee"],
        include_fields: true,
        fieldPolicy: policy,
      });
      expect(catRes.success).toBe(true);
      const hrEntry = (catRes.result as { model: string; fields: Record<string, unknown> }[]).find(
        (r) => r.model === "hr.employee",
      )!;
      expect(hrEntry.fields).not.toHaveProperty("salary");
      expect(hrEntry.fields).not.toHaveProperty("password");

      const relRes = await inspectModelRelationships(t, {
        model: "hr.employee",
        fieldPolicy: policy,
      });
      expect(relRes.success).toBe(true);
      expect((relRes.summary as { field_count: number }).field_count).toBe(4);
    });

    it("blocks oracle probing of denied, sensitive, or dotted fields in domain, order, group_by, and measures", async () => {
      const t = makeMockTransport();

      const domDenied = await searchRecords(t, {
        model: "hr.employee",
        domain: [["salary", ">", 100000]],
        fieldPolicy: policy,
      });
      expect(domDenied.success).toBe(false);
      expect(domDenied.code).toBe("FIELD_POLICY_DENIED");

      const orderDenied = await searchRecords(t, {
        model: "hr.employee",
        domain: [["name", "!=", false]],
        order: "salary desc",
        fieldPolicy: policy,
      });
      expect(orderDenied.success).toBe(false);
      expect(orderDenied.code).toBe("FIELD_POLICY_DENIED");

      const dottedDenied = await searchRecords(t, {
        model: "hr.employee",
        domain: [["user_id.name", "=", "admin"]],
        fieldPolicy: policy,
      });
      expect(dottedDenied.success).toBe(false);
      expect(dottedDenied.code).toBe("FIELD_POLICY_DENIED");

      const sensitiveDenied = await searchRecords(t, {
        model: "hr.employee",
        domain: [["password", "ilike", "$pbkdf2"]],
      });
      expect(sensitiveDenied.success).toBe(false);
      expect(sensitiveDenied.code).toBe("FIELD_POLICY_DENIED");

      const aggDenied = await aggregateRecords(t, {
        model: "hr.employee",
        group_by: ["name"],
        measures: ["salary:sum"],
        fieldPolicy: policy,
      });
      expect(aggDenied.success).toBe(false);
      expect(aggDenied.code).toBe("FIELD_POLICY_DENIED");

      const diagDenied = await diagnoseAccess(t, {
        model: "hr.employee",
        domain: [["salary", ">", 100000]],
        fieldPolicy: policy,
      });
      expect(diagDenied.success).toBe(false);
      expect(diagDenied.code).toBe("FIELD_POLICY_DENIED");

      const attachDenied = await readAttachment(t, {
        domain: [["res_id.secret", "=", 1]],
        fieldPolicy: policy,
      });
      expect(attachDenied.success).toBe(false);
      expect(attachDenied.code).toBe("FIELD_POLICY_DENIED");

      const searchUri = new URL(
        `odoo://search/hr.employee/${encodeURIComponent(JSON.stringify([["salary", ">", 100000]]))}`,
      );
      const resourceRes = JSON.parse(
        await readCloudV1Resource(searchUri, { transport: t, fieldPolicy: policy }),
      );
      expect(resourceRes.error).toMatch(/Field policy denies domain\/order access/);
    });
  });

  describe("[CORE-HIGH-01] Nested x2many command tuple rejection", () => {
    it("rejects nested x2many command codes 0, 1, 2, 5 in previewWrite and validateWrite", async () => {
      const t = makeMockTransport();
      const store = new MemoryApprovalStore();
      for (const cmd of [
        [0, 0, { name: "Injected Line" }],
        [1, 42, { name: "Modified Line" }],
        [2, 42, 0],
        [5, 0, 0],
      ]) {
        const preview = await previewWrite({
          instance: "default",
          model: "account.move",
          operation: "write",
          record_ids: [1],
          values: { line_ids: [cmd] },
        });
        expect(preview.success).toBe(false);
        expect(
          (preview.issues as { code: string }[]).some((i) => i.code === "nested_x2many_command_denied"),
        ).toBe(true);

        const validated = await validateWrite(t, store, {
          instance: "default",
          model: "account.move",
          operation: "write",
          record_ids: [1],
          values: { line_ids: [cmd] },
        });
        expect(validated.success).toBe(false);
      }

      // Safe link/replace commands (4, 6) remain allowed
      const safeLink = await previewWrite({
        instance: "default",
        model: "account.move",
        operation: "write",
        record_ids: [1],
        values: { line_ids: [[6, 0, [10, 11]]] },
      });
      expect(safeLink.success).toBe(true);
    });
  });

  describe("[CORE-HIGH-02] URL policy SSRF hardening & credential redaction", () => {
    it("blocks loopback when allowLoopback is false and blocks special-use IPv4/IPv6 ranges", () => {
      expect(() => assertSafeOdooUrl("http://127.0.0.1:8069", { allowHttp: true, allowLoopback: false })).toThrow(/loopback/);
      expect(() => assertSafeOdooUrl("http://localhost:8069", { allowHttp: true, allowLoopback: false })).toThrow(/loopback/);
      expect(() => assertSafeOdooUrl("http://[::1]:8069", { allowHttp: true, allowLoopback: false })).toThrow(/loopback/);
      expect(() => assertSafeOdooUrl("https://100.64.0.1")).toThrow(/private\/link-local IPs/);
      expect(() => assertSafeOdooUrl("https://198.18.0.1")).toThrow(/private\/link-local IPs/);
      expect(() => assertSafeOdooUrl("https://224.0.0.1")).toThrow(/private\/link-local IPs/);
      expect(() => assertSafeOdooUrl("https://[2001:0000::1]")).toThrow(/private\/link-local IPs/);
      expect(() => assertSafeOdooUrl("https://[2002:c000:0204::1]")).toThrow(/private\/link-local IPs/);
      expect(() => assertSafeOdooUrl("https://[64:ff9b:1::1]")).toThrow(/private\/link-local IPs/);
    });

    it("redacts apiKey and password from transport error messages", async () => {
      const apiKey = "super-secret-json2-key";
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(`Upstream error echoing ${apiKey}`, { status: 500 })),
      );
      const j2 = new Json2Transport({
        url: "https://odoo.example.com",
        db: "prod",
        apiKey,
      });
      const j2Err = await j2.executeKw("res.partner", "search_read", []).catch((e: unknown) => e);
      expect(String(j2Err)).not.toContain(apiKey);
      expect(String(j2Err)).toContain("[redacted]");

      const password = "super-secret-xmlrpc-pass";
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(`Upstream fault echoing ${password}`, { status: 500 })),
      );
      const xml = new XmlRpcTransport({
        url: "https://odoo.example.com",
        db: "prod",
        username: "admin",
        password,
      });
      const xmlErr = await xml.serverVersion().catch((e: unknown) => e);
      expect(String(xmlErr)).not.toContain(password);
      expect(String(xmlErr)).toContain("[redacted]");
    });
  });

  describe("[CORE-HIGH-03] ModelAllowlist enforcement on executeMethod and profile/context tools", () => {
    const readOnlyPartnerAllowlist = ModelAllowlist.fromDoc({
      models: [{ model: "res.partner", read: true, create: false, write: false, unlink: false }],
    });

    it("requires write permission on modelAllowlist for side-effect methods in executeMethod", async () => {
      const t = makeMockTransport();
      const deniedSideEffect = await executeMethod(t, {
        model: "res.partner",
        method: "action_archive",
        writesEnabled: true,
        allowUnknownMethods: true,
        modelAllowlist: readOnlyPartnerAllowlist,
      });
      expect(deniedSideEffect.success).toBe(false);
      expect(deniedSideEffect.code).toBe("MODEL_ALLOWLIST_DENIED");

      const allowedReadOnly = await executeMethod(t, {
        model: "res.partner",
        method: "name_get",
        args: [[1]],
        writesEnabled: false,
        allowUnknownMethods: true,
        modelAllowlist: readOnlyPartnerAllowlist,
      });
      expect(allowedReadOnly.success).toBe(true);
    });

    it("enforces modelAllowlist in getOdooProfile, getCurrentContext, and businessPackReportLive", async () => {
      const t = makeMockTransport();
      const prof = await getOdooProfile(t, { modelAllowlist: readOnlyPartnerAllowlist });
      expect(prof.success).toBe(false);
      expect(prof.code).toBe("MODEL_ALLOWLIST_DENIED");

      const ctx = await getCurrentContext(t, { modelAllowlist: readOnlyPartnerAllowlist });
      expect(ctx.success).toBe(false);
      expect(ctx.code).toBe("MODEL_ALLOWLIST_DENIED");

      const pack = await businessPackReportLive(t, {
        pack: "crm",
        modelAllowlist: readOnlyPartnerAllowlist,
      });
      expect(pack.success).toBe(true);
      expect(pack.installed_modules).toEqual([]);
    });
  });

  describe("[CORE-HIGH-04] Pre-read bin_size check in readBinaryField", () => {
    it("omits oversize binary fields after bin_size probe without fetching full payload", async () => {
      const calls: Record<string, unknown>[] = [];
      const t: OdooTransport = {
        kind: "json2",
        async executeKw(_model, method, _args = [], kwargs = {}) {
          calls.push({ method, kwargs });
          if (method === "fields_get") {
            return { datas: { type: "binary" } };
          }
          if (method === "read") {
            const ctx = kwargs.context as { bin_size?: boolean } | undefined;
            if (ctx?.bin_size) {
              return [{ id: 1, datas: "25.00 Mb" }];
            }
            throw new Error("Should not fetch full binary when bin_size exceeds cap");
          }
          return null;
        },
        async serverVersion() {
          return { major: 18, minor: 0, raw: "18.0" };
        },
      };
      const res = JSON.parse(
        await readCloudV1Resource(new URL("odoo://record/res.partner/1/datas"), {
          transport: t,
          maxBinaryBytes: 1024 * 1024,
        }),
      );
      expect(res.omitted).toBe(true);
      expect(res.reason).toBe("size_cap");
      expect(calls.filter((c) => c.method === "read")).toHaveLength(1);
    });
  });

  describe("[CORE-MED-02..06 & CORE-LOW-02] Context sanitization, record_ids bounds, chatter escaping, and prototype safety", () => {
    it("strips audit-disabling context keys in previewWrite and executeApprovedWrite", async () => {
      const t = makeMockTransport();
      const store = new MemoryApprovalStore();
      const validated = await validateWrite(t, store, {
        instance: "default",
        model: "res.partner",
        operation: "write",
        record_ids: [1],
        values: { name: "Tracked Update" },
        context: {
          lang: "en_US",
          tracking_disable: true,
          mail_notrack: true,
          mail_create_nolog: true,
        },
      });
      expect(validated.success).toBe(true);
      const approval = validated.approval as { context: Record<string, unknown> };
      expect(approval.context).toEqual({ lang: "en_US" });

      const executed = await executeApprovedWrite(t, store, {
        approval: validated.approval as Record<string, unknown>,
        confirm: true,
        writesEnabled: true,
      });
      expect(executed.success).toBe(true);
      const writeCall = t.calls.find((c) => c.method === "write");
      expect(writeCall?.kwargs.context).toEqual({ lang: "en_US" });
    });

    it("rejects invalid or oversized record_ids in previewWrite", async () => {
      const neg = await previewWrite({
        instance: "default",
        model: "res.partner",
        operation: "unlink",
        record_ids: [0, -5],
      });
      expect(neg.success).toBe(false);
      expect((neg.issues as { code: string }[]).some((i) => i.code === "invalid_record_ids")).toBe(true);

      const huge = await previewWrite({
        instance: "default",
        model: "res.partner",
        operation: "unlink",
        record_ids: Array.from({ length: 101 }, (_, i) => i + 1),
      });
      expect(huge.success).toBe(false);
      expect((huge.issues as { code: string }[]).some((i) => i.code === "record_ids_too_large")).toBe(true);
    });

    it("escapes HTML in chatterPost and enforces MAX_CHATTER_BODY_LENGTH", async () => {
      const t = makeMockTransport();
      const post = await chatterPost(t, {
        model: "res.partner",
        record_id: 1,
        body: '<script>alert("xss")</script> & notes',
        writesEnabled: true,
      });
      expect(post.success).toBe(true);
      const msgCall = t.calls.find((c) => c.method === "message_post");
      expect(msgCall?.kwargs.body).toBe('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; notes');

      const tooLong = await chatterPost(t, {
        model: "res.partner",
        record_id: 1,
        body: "x".repeat(MAX_CHATTER_BODY_LENGTH + 1),
        writesEnabled: true,
      });
      expect(tooLong.success).toBe(false);
      expect(tooLong.code).toBe("VALIDATION_ERROR");
    });

    it("does not treat Object.prototype keys as valid fields", async () => {
      const meta = { id: { type: "integer" }, name: { type: "char" } };
      expect(selectSmartFields(meta)).toEqual(["id", "name"]);
      const dom = buildDomain({
        conditions: [{ field: "__proto__", operator: "=", value: "x" }],
        fields_metadata: meta,
      });
      expect(dom.success).toBe(false);
      expect(dom.issues.some((i) => i.code === "unknown_field" && i.message.includes("__proto__"))).toBe(true);
    });
  });
});

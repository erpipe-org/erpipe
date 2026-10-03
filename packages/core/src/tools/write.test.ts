import { describe, expect, it } from "vitest";
import { canonicalJson } from "../approval/canonical";
import { buildApprovalToken, MemoryApprovalStore, sha256Hex } from "../approval/token";
import { FieldPolicy } from "../field-policy";
import { ModelAllowlist } from "../model-allowlist";
import type { OdooTransport } from "../transport/types";
import { executeApprovedWrite, executeMethod, previewWrite, validateWrite } from "./write";

function mockTransport(
  fields: Record<string, unknown> = {
    name: { type: "char", required: true },
    email: { type: "char" },
    secret: { type: "char" },
  },
): OdooTransport & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    kind: "xmlrpc",
    calls,
    async executeKw(model, method, args, kwargs) {
      calls.push({ model, method, args, kwargs });
      if (method === "fields_get") return fields;
      if (method === "create") return 42;
      if (method === "write") return true;
      if (method === "unlink") return true;
      if (method === "get_param") return "https://odoo.example.com";
      return null;
    },
    async serverVersion() {
      return { major: 18, minor: 0, raw: "18.0" };
    },
  };
}

describe("write gate", () => {
  it("preview → validate → execute create when writes enabled", async () => {
    const t = mockTransport();
    const store = new MemoryApprovalStore();
    const preview = await previewWrite({
      instance: "east",
      model: "res.partner",
      operation: "create",
      values: { name: "ERPipe Smoke Partner" },
    });
    expect(preview.success).toBe(true);
    const _approval = preview.approval as Record<string, unknown>;

    const validated = await validateWrite(t, store, {
      instance: "east",
      model: "res.partner",
      operation: "create",
      values: { name: "ERPipe Smoke Partner" },
    });
    expect(validated.success).toBe(true);
    expect((validated.approval_status as { stored: boolean }).stored).toBe(true);

    // approval from preview has same token as validated
    const executed = await executeApprovedWrite(t, store, {
      approval: validated.approval as Record<string, unknown>,
      confirm: true,
      writesEnabled: true,
    });
    expect(executed.success).toBe(true);
    expect(executed.result).toBe(42);
    expect(executed.web_urls).toEqual(["https://odoo.example.com/odoo/res.partner/42"]);

    // second consume fails
    const again = await executeApprovedWrite(t, store, {
      approval: validated.approval as Record<string, unknown>,
      confirm: true,
      writesEnabled: true,
    });
    expect(again.success).toBe(false);
  });

  it("denies execute when writes disabled", async () => {
    const t = mockTransport();
    const store = new MemoryApprovalStore();
    const validated = await validateWrite(t, store, {
      instance: "east",
      model: "res.partner",
      operation: "create",
      values: { name: "X" },
    });
    const executed = await executeApprovedWrite(t, store, {
      approval: validated.approval as Record<string, unknown>,
      confirm: true,
      writesEnabled: false,
    });
    expect(executed.success).toBe(false);
    expect(executed.code).toBe("WRITE_GATE_DENIED");
  });

  it("field policy blocks validate", async () => {
    const t = mockTransport();
    const store = new MemoryApprovalStore();
    const policy = FieldPolicy.fromDoc({
      field_acl: {
        default: {
          "res.partner": { mode: "deny", fields: ["secret"] },
        },
      },
    });
    const validated = await validateWrite(t, store, {
      instance: "default",
      model: "res.partner",
      operation: "create",
      values: { name: "X", secret: "nope" },
      fieldPolicy: policy,
    });
    expect(validated.success).toBe(false);
    expect(
      (validated.issues as { code: string }[]).some((i) => i.code === "field_policy_denied"),
    ).toBe(true);
  });

  it("rejects unknown fields against metadata", async () => {
    const t = mockTransport({ name: { type: "char" } });
    const store = new MemoryApprovalStore();
    const validated = await validateWrite(t, store, {
      instance: "east",
      model: "res.partner",
      operation: "create",
      values: { name: "X", not_a_field: 1 },
    });
    expect(validated.success).toBe(false);
  });

  it("denies execute_method when strict mode has an empty allowlist", async () => {
    const transport = mockTransport();
    const result = await executeMethod(transport, {
      model: "sale.order",
      method: "custom_mutation",
      writesEnabled: true,
      allowUnknownMethods: false,
      allowedMethods: [],
    });
    expect(result).toMatchObject({ success: false, code: "WRITE_GATE_DENIED" });
    expect(transport.calls).toHaveLength(0);
  });

  it("does not expose opaque Bridge PDF through a raw method when fields are restricted", async () => {
    const transport = mockTransport();
    const result = await executeMethod(transport, {
      model: "erpipe.mcp",
      method: "render_report",
      writesEnabled: true,
      allowUnknownMethods: true,
      instance: "default",
      fieldPolicy: FieldPolicy.fromDoc({
        field_acl: { default: { "res.partner": { mode: "deny", fields: ["phone"] } } },
      }),
    });
    expect(result).toMatchObject({ success: false, code: "FIELD_POLICY_DENIED" });
    expect(transport.calls).toHaveLength(0);
  });

  it("denies allowlisted side effects when writes are disabled in broad mode", async () => {
    const transport = mockTransport();
    const result = await executeMethod(transport, {
      model: "sale.order",
      method: "action_confirm",
      args: [[1]],
      writesEnabled: false,
      allowUnknownMethods: true,
      allowedMethods: ["sale.order.action_confirm"],
    });
    expect(result).toMatchObject({ success: false, code: "WRITE_GATE_DENIED" });
    expect(transport.calls).toHaveLength(0);
  });

  it("denies unknown methods when writes are disabled in broad mode", async () => {
    const transport = mockTransport();
    const result = await executeMethod(transport, {
      model: "sale.order",
      method: "custom_mutation",
      writesEnabled: false,
      allowUnknownMethods: true,
    });
    expect(result).toMatchObject({ success: false, code: "WRITE_GATE_DENIED" });
    expect(transport.calls).toHaveLength(0);
  });

  it("allowlist denial lists allowed methods for the model and says it is dashboard-managed", async () => {
    const transport = mockTransport();
    const result = await executeMethod(transport, {
      model: "stock.move",
      method: "action_cancel",
      writesEnabled: true,
      allowUnknownMethods: false,
      allowedMethods: ["stock.move.action_done", "res.partner.name_get"],
    });
    expect(result).toMatchObject({ success: false, code: "WRITE_GATE_DENIED" });
    expect(result.error).toBe("method stock.move.action_cancel not in allowlist");
    expect(result.allowed_methods).toEqual(["stock.move.action_done"]);
    expect(result.hint).toContain("dashboard");
    expect(result.hint).toContain("stock.move");
    expect(transport.calls).toHaveLength(0);
  });

  it("redirects search_read to search_records and search_count to diagnose_access", async () => {
    const transport = mockTransport();
    const listed = await executeMethod(transport, {
      model: "hr.employee",
      method: "search_read",
      writesEnabled: true,
      allowUnknownMethods: true,
    });
    expect(listed).toMatchObject({
      success: false,
      code: "WRITE_GATE_DENIED",
      next_tool: "search_records",
    });
    const counted = await executeMethod(transport, {
      model: "hr.employee",
      method: "search_count",
      writesEnabled: true,
      allowUnknownMethods: false,
      allowedMethods: [],
    });
    expect(counted.next_tool).toBe("diagnose_access");
    expect(String(counted.error)).toMatch(/visible_count/);
    expect(transport.calls).toHaveLength(0);
  });

  it("redirects create/write/unlink to gated write path with next_tool", async () => {
    const transport = mockTransport();
    const result = await executeMethod(transport, {
      model: "product.template",
      method: "create",
      writesEnabled: true,
      allowUnknownMethods: true,
    });
    expect(result).toMatchObject({
      success: false,
      code: "WRITE_GATE_DENIED",
      next_tool: "preview_write",
    });
    expect(result.next_steps).toBeDefined();
    expect(transport.calls).toHaveLength(0);
  });

  it("hints when execute_method is called with a single id", async () => {
    const transport = mockTransport();
    const result = await executeMethod(transport, {
      model: "stock.picking",
      method: "action_cancel",
      args: [[12]],
      writesEnabled: true,
      allowUnknownMethods: true,
    });
    expect(result.success).toBe(true);
    expect(result.hint).toMatch(/args=\[\[id1/);
    expect(result.ids_in_args).toBe(1);
  });

  it("denies preview/execute_method when the model allowlist blocks the op", async () => {
    const allow = ModelAllowlist.fromDoc({
      models: [{ model: "res.partner", read: true }],
    });
    const preview = await previewWrite({
      instance: "east",
      model: "res.partner",
      operation: "create",
      values: { name: "X" },
      modelAllowlist: allow,
    });
    expect(preview.success).toBe(false);
    expect(preview.code).toBe("MODEL_ALLOWLIST_DENIED");

    const t = mockTransport();
    const method = await executeMethod(t, {
      model: "sale.order",
      method: "action_confirm",
      allowUnknownMethods: true,
      modelAllowlist: allow,
    });
    expect(method.success).toBe(false);
    expect(method.code).toBe("MODEL_ALLOWLIST_DENIED");
    expect(t.calls).toHaveLength(0);
  });

  it("denies values_list fields the execute-time policy rejects without calling Odoo", async () => {
    const calls: string[] = [];
    const transport: OdooTransport = {
      kind: "xmlrpc",
      async executeKw(_model, method) {
        calls.push(method);
        return method === "create" ? 1 : true;
      },
      async serverVersion() {
        return { major: 18, minor: 0, raw: "18.0" };
      },
    };
    const store = new MemoryApprovalStore();
    const body = {
      model: "res.partner",
      operation: "create",
      record_ids: [] as number[],
      values: { name: "Synthetic" },
      values_list: [{ secret: 1 }],
      context: {},
      instance: "default",
    };
    const token = await buildApprovalToken(body);
    const approval = { ...body, token };
    await store.issue(token, approval, Date.now() + 60_000);
    const result = await executeApprovedWrite(transport, store, {
      approval,
      confirm: true,
      writesEnabled: true,
      fieldPolicy: FieldPolicy.fromDoc({
        field_acl: { default: { "res.partner": { mode: "deny", fields: ["secret"] } } },
      }),
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe("WRITE_GATE_DENIED");
    expect(result.error).toBe(
      'values_list[0]: Field policy denies write access to ["secret"] on res.partner',
    );
    expect(calls).toEqual([]);
  });

  it("executes an allowed values_list create", async () => {
    const transport = mockTransport();
    const store = new MemoryApprovalStore();
    const policy = FieldPolicy.fromDoc({
      field_acl: { default: { "res.partner": { mode: "deny", fields: ["secret"] } } },
    });
    const valuesList = [{ name: "Batch Co" }];
    const validated = await validateWrite(transport, store, {
      instance: "default",
      model: "res.partner",
      operation: "create",
      values_list: valuesList,
      fieldPolicy: policy,
    });
    expect(validated.success).toBe(true);
    const before = transport.calls.filter((c) => c.method === "create").length;
    const result = await executeApprovedWrite(transport, store, {
      approval: validated.approval as Record<string, unknown>,
      confirm: true,
      writesEnabled: true,
      fieldPolicy: policy,
    });
    expect(result.success).toBe(true);
    expect(result.result).toBe(42);
    expect(transport.calls.filter((c) => c.method === "create").length).toBe(before + 1);
  });

  it("denies execute when the stored fields_get_hash does not match live fields_get", async () => {
    const transport = mockTransport({ name: { type: "char", readonly: false } });
    const store = new MemoryApprovalStore();
    const body = {
      model: "res.partner",
      operation: "write",
      record_ids: [7],
      values: { name: "Synthetic" },
      context: {},
      instance: "inst",
    };
    const token = await buildApprovalToken(body);
    const approval = { ...body, token };
    const changedHash = await sha256Hex(canonicalJson({ name: { type: "char", readonly: true } }));
    await store.issue(token, { ...approval, fields_get_hash: changedHash }, Date.now() + 60_000);
    const result = await executeApprovedWrite(transport, store, {
      approval,
      confirm: true,
      writesEnabled: true,
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe("WRITE_GATE_DENIED");
    expect(result.error).toMatch(/re-run validate_write/);
    const methods = transport.calls.map((call) => (call as { method: string }).method);
    expect(methods).toContain("fields_get");
    expect(methods.filter((method) => method === "write")).toHaveLength(0);
  });

  it("executes when the stored fields_get_hash matches live fields_get", async () => {
    const fields = { name: { type: "char", readonly: false } };
    const transport = mockTransport(fields);
    const store = new MemoryApprovalStore();
    const body = {
      model: "res.partner",
      operation: "write",
      record_ids: [7],
      values: { name: "Synthetic" },
      context: {},
      instance: "inst",
    };
    const token = await buildApprovalToken(body);
    const approval = { ...body, token };
    await store.issue(
      token,
      { ...approval, fields_get_hash: await sha256Hex(canonicalJson(fields)) },
      Date.now() + 60_000,
    );
    const result = await executeApprovedWrite(transport, store, {
      approval,
      confirm: true,
      writesEnabled: true,
    });
    expect(result.success).toBe(true);
    const methods = transport.calls.map((call) => (call as { method: string }).method);
    expect(methods.filter((method) => method === "write")).toHaveLength(1);
  });
});

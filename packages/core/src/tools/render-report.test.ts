import { describe, expect, it } from "vitest";
import type { OdooTransport } from "../transport/types.js";
import { renderReport } from "./reports.js";
import { FieldPolicy } from "../field-policy.js";

function mockTransport(handlers: {
  search_read?: unknown;
  _render_qweb_pdf?: unknown;
}): OdooTransport {
  return {
    kind: "xmlrpc",
    async executeKw(_m, method) {
      if (method === "search_read") return handlers.search_read ?? [];
      if (method === "render_report") return handlers._render_qweb_pdf ?? null;
      return null;
    },
    async serverVersion() {
      return { major: 18, minor: 0, raw: "18.0" };
    },
  };
}

describe("renderReport", () => {
  it("refuses opaque PDF before any RPC when the instance restricts reads", async () => {
    const calls: string[] = [];
    const t = mockTransport({});
    t.executeKw = async (_model, method) => { calls.push(method); throw new Error("must not call Odoo"); };
    const fieldPolicy = FieldPolicy.fromDoc({ field_acl: { local: { "sale.order": { mode: "deny", fields: ["amount_total"] } } } });
    expect((await renderReport(t, { model: "sale.order", record_id: 1, instance: "local", fieldPolicy })).code).toBe("FIELD_POLICY_DENIED");
    expect(calls).toEqual([]);
  });
  it("accepts the exact decoded-byte boundary including base64 padding", async () => {
    const t = mockTransport({ search_read: [{ id: 1, report_name: "sale.report_saleorder" }], _render_qweb_pdf: { data: btoa("%PDF-1\n") } });
    expect((await renderReport(t, { model: "sale.order", record_id: 1, max_bytes: 7 })).success).toBe(true);
    expect((await renderReport(t, { model: "sale.order", record_id: 1, max_bytes: 6 })).code).toBe("REPORT_TOO_LARGE");
  });
  it("uses the public Bridge renderer with named arguments, never private RPC", async () => {
    const calls: unknown[] = [];
    const t = mockTransport({ search_read: [{ id: 1, report_name: "sale.report_saleorder" }], _render_qweb_pdf: { data: "JVBERi0x", mimetype: "application/pdf" } });
    const execute = t.executeKw;
    t.executeKw = async (model, method, args, kwargs) => { calls.push({ model, method, args, kwargs }); return execute(model, method, args, kwargs); };
    expect((await renderReport(t, { model: "sale.order", record_id: 42 })).success).toBe(true);
    expect(calls.at(-1)).toEqual({ model: "erpipe.mcp", method: "render_report", args: [], kwargs: { model: "sale.order", record_id: 42, report_name: "sale.report_saleorder", max_bytes: 2097152 } });
  });
  it("renders PDF base64 for a resolved report", async () => {
    const t = mockTransport({
      search_read: [
        {
          id: 1,
          name: "Quotation / Order",
          report_name: "sale.report_saleorder",
          report_type: "qweb-pdf",
        },
      ],
      // "PDF" as base64-ish short string
      _render_qweb_pdf: ["JVBERi0x", "pdf"],
    });
    const res = await renderReport(t, {
      model: "sale.order",
      record_id: 42,
    });
    expect(res.success).toBe(true);
    expect(res.datas_included).toBe(true);
    expect((res.result as { datas: string }).datas).toBe("JVBERi0x");
    expect(res.report_name).toBe("sale.report_saleorder");
  });

  it("rejects oversized PDF payload", async () => {
    const huge = "A".repeat(10_000_000);
    const t = mockTransport({
      search_read: [{ id: 1, report_name: "sale.report_saleorder", report_type: "qweb-pdf" }],
      _render_qweb_pdf: [huge, "pdf"],
    });
    const res = await renderReport(t, {
      model: "sale.order",
      record_id: 1,
      max_bytes: 1000,
    });
    expect(res.success).toBe(false);
    expect(res.code).toBe("REPORT_TOO_LARGE");
  });
});

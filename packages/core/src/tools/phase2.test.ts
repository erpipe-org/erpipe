import { describe, expect, it } from "vitest";
import type { OdooTransport } from "../transport/types.js";
import {
  aggregateRecords,
  diagnoseAccess,
  diagnoseOdooCall,
  getCurrentContext,
  getOdooProfile,
  schemaCatalog,
  searchEmployee,
  searchHolidays,
} from "./phase2.js";

function mockTransport(
  major = 18,
  handlers: Record<
    string,
    (model: string, method: string, args: unknown[], kwargs: unknown) => unknown
  > = {},
): OdooTransport & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    kind: "json2",
    calls,
    async executeKw(model, method, args, kwargs = {}) {
      calls.push({ model, method, args, kwargs });
      const key = `${model}.${method}`;
      if (handlers[key]) return handlers[key]!(model, method, args as unknown[], kwargs);
      if (handlers[method]) return handlers[method]!(model, method, args as unknown[], kwargs);
      if (method === "search_read") return [];
      if (method === "fields_get") return { name: { type: "char" } };
      if (method === "name_search") return [[1, "Alice"]];
      if (method === "context_get") return { lang: "en_US" };
      if (method === "read_group" || method === "formatted_read_group") {
        return [{ name: "A", __count: 2 }];
      }
      return null;
    },
    async serverVersion() {
      return { major, minor: 0, raw: `${major}.0` };
    },
  };
}

describe("getOdooProfile", () => {
  it("returns version and modules", async () => {
    const t = mockTransport(18, {
      "ir.module.module.search_read": () => [
        { name: "sale", shortdesc: "Sales", state: "installed" },
      ],
    });
    const res = await getOdooProfile(t, { include_modules: true });
    expect(res.success).toBe(true);
    const profile = res.profile as {
      server_version: { major: number };
      installed_module_count: number;
    };
    expect(profile.server_version.major).toBe(18);
    expect(profile.installed_module_count).toBe(1);
  });
});

describe("schemaCatalog", () => {
  it("lists ir.model rows", async () => {
    const t = mockTransport(18, {
      "ir.model.search_read": () => [{ model: "res.partner", name: "Contact" }],
    });
    const res = await schemaCatalog(t, { limit: 10 });
    expect(res.success).toBe(true);
    expect(res.count).toBe(1);
  });

  it("rejects bad model names in models filter", async () => {
    const t = mockTransport();
    const res = await schemaCatalog(t, { models: ["bad name!"] });
    expect(res.success).toBe(false);
  });
});

describe("aggregateRecords", () => {
  it("uses read_group on Odoo < 19", async () => {
    const t = mockTransport(18);
    const res = await aggregateRecords(t, {
      model: "sale.order",
      group_by: ["partner_id"],
      measures: ["amount_total:sum"],
    });
    expect(res.success).toBe(true);
    expect(res.method).toBe("read_group");
    const call = t.calls.find((c) => (c as { method: string }).method === "read_group") as {
      method: string;
    };
    expect(call).toBeTruthy();
  });

  it("uses formatted_read_group on Odoo 19+", async () => {
    const t = mockTransport(19);
    const res = await aggregateRecords(t, {
      model: "sale.order",
      group_by: ["partner_id"],
      measures: ["amount_total:sum"],
    });
    expect(res.success).toBe(true);
    expect(res.method).toBe("formatted_read_group");
  });

  it("sends literal __count to formatted_read_group on Odoo 19+", async () => {
    const t = mockTransport(19);
    const res = await aggregateRecords(t, {
      model: "account.move",
      group_by: ["state"],
      measures: ["__count"],
    });
    expect(res.success).toBe(true);
    const call = t.calls.find(
      (c) => (c as { method: string }).method === "formatted_read_group",
    ) as { kwargs: { aggregates: string[] } };
    expect(call.kwargs.aggregates).toEqual(["__count"]);
    expect(JSON.stringify(call.kwargs)).not.toContain("__count:sum");
  });

  it("collapses __count:<agg> to literal __count on Odoo 19+", async () => {
    const t = mockTransport(19);
    const res = await aggregateRecords(t, {
      model: "sale.order",
      group_by: ["state"],
      measures: ["__count:count", "amount_total:sum"],
    });
    expect(res.success).toBe(true);
    const call = t.calls.find(
      (c) => (c as { method: string }).method === "formatted_read_group",
    ) as { kwargs: { aggregates: string[] } };
    expect(call.kwargs.aggregates).toEqual(["__count", "amount_total:sum"]);
  });

  it("maps __count to id:count on Odoo < 19 (verified live: Odoo 18 rejects __count as select spec)", async () => {
    const t = mockTransport(18);
    const res = await aggregateRecords(t, {
      model: "account.move",
      group_by: ["state"],
      measures: ["__count"],
    });
    expect(res.success).toBe(true);
    expect(res.method).toBe("read_group");
    const call = t.calls.find((c) => (c as { method: string }).method === "read_group") as {
      kwargs: { fields: string[] };
    };
    expect(call.kwargs.fields).toEqual(["id:count"]);
  });

  it("maps __count:sum to id:count on Odoo < 19 as well", async () => {
    const t = mockTransport(17);
    const res = await aggregateRecords(t, {
      model: "account.move",
      group_by: [],
      measures: ["__count:sum"],
    });
    expect(res.success).toBe(true);
    const call = t.calls.find((c) => (c as { method: string }).method === "read_group") as {
      kwargs: { fields: string[] };
    };
    expect(call.kwargs.fields).toEqual(["id:count"]);
  });

  it("requires group_by or measures", async () => {
    const t = mockTransport();
    const res = await aggregateRecords(t, {
      model: "sale.order",
      group_by: [],
    });
    expect(res.success).toBe(false);
    expect(res.error).toBe("group_by must include at least one field");
    expect(res.hint).toContain("visible_count");
    expect(res.hint).toContain("diagnose_access");
    expect(res.hint).toContain('["amount_total:sum"]');
    expect(res.hint).not.toContain("search_records and read visible_count");
  });

  it("empty group_by with measures returns a single total row (Odoo < 19)", async () => {
    const t = mockTransport(18, {
      read_group: () => [{ amount_total_sum: 1500, __count: 12 }],
    });
    const res = await aggregateRecords(t, {
      model: "sale.order",
      group_by: [],
      measures: ["amount_total:sum"],
    });
    expect(res.success).toBe(true);
    expect(res.total_row).toBe(true);
    expect(res.total_row_note).toBeTruthy();
    expect(res.group_by).toEqual([]);
    expect(res.row_count).toBe(1);
    const call = t.calls[0] as { method: string; kwargs: { groupby: unknown[] } };
    expect(call.method).toBe("read_group");
    expect(call.kwargs.groupby).toEqual([]);
  });

  it("total row ignores offset/limit/order (single row over the whole domain)", async () => {
    const t = mockTransport(18, {
      read_group: () => [{ amount_total_sum: 1500, __count: 12 }],
    });
    const res = await aggregateRecords(t, {
      model: "sale.order",
      group_by: [],
      measures: ["amount_total:sum"],
      offset: 5,
      limit: 10,
      order: "id",
    });
    expect(res.success).toBe(true);
    expect(res.row_count).toBe(1);
    const call = t.calls[0] as { kwargs: Record<string, unknown> };
    expect(call.kwargs.offset).toBeUndefined();
    expect(call.kwargs.limit).toBeUndefined();
    expect(call.kwargs.orderby).toBeUndefined();
  });

  it("empty group_by with measures uses formatted_read_group on Odoo >= 19", async () => {
    const t = mockTransport(19, {
      formatted_read_group: () => [{ amount_total: 1500, __count: 12 }],
    });
    const res = await aggregateRecords(t, {
      model: "sale.order",
      group_by: undefined,
      measures: ["amount_total:sum"],
    });
    expect(res.success).toBe(true);
    expect(res.total_row).toBe(true);
    expect(res.total_row_note).toBeTruthy();
    const call = t.calls[0] as { method: string };
    expect(call.method).toBe("formatted_read_group");
  });

  it("adds schema-drift hint when Odoo rejects a model or field name", async () => {
    const t = mockTransport(18, {
      read_group: () => {
        throw new Error("Object maintenance.equipment doesn't exist");
      },
    });
    const res = await aggregateRecords(t, {
      model: "maintenance.equipment",
      group_by: ["state"],
    });
    expect(res.success).toBe(false);
    expect(res.hint).toContain("list_models");
    expect(res.hint).toContain("model_facts");
  });

  it("adds schema-drift hint for invalid field errors from Odoo", async () => {
    const t = mockTransport(19, {
      formatted_read_group: () => {
        throw new Error("Invalid field 'description_ecommerce' on 'product.template'");
      },
    });
    const res = await aggregateRecords(t, {
      model: "product.template",
      group_by: ["state"],
    });
    expect(res.success).toBe(false);
    expect(res.hint).toContain("get_model_fields");
  });

  it("rejects unsupported aggregator", async () => {
    const t = mockTransport();
    const res = await aggregateRecords(t, {
      model: "sale.order",
      group_by: ["partner_id"],
      measures: ["amount_total:median"],
    });
    expect(res.success).toBe(false);
  });
});

describe("searchEmployee / searchHolidays", () => {
  it("uses inclusive requested dates on the Odoo 20 calendar", async () => {
    const t = mockTransport(20);
    await searchHolidays(t, { start_date: "2026-10-01", end_date: "2026-10-02", employee_id: 5 });
    expect(t.calls.at(-1)).toMatchObject({ model: "hr.leave.report.calendar", method: "search_read", args: [["&", ["request_date_from", "<=", "2026-10-02"], ["request_date_to", ">=", "2026-10-01"], ["employee_id", "=", 5]]] });
  });

  it("searchEmployee maps name_search tuples", async () => {
    const t = mockTransport();
    const res = await searchEmployee(t, { name: "Ali" });
    expect(res.success).toBe(true);
    expect(res.result).toEqual([{ id: 1, name: "Alice" }]);
  });

  it("searchHolidays validates date format", async () => {
    const t = mockTransport();
    const bad = await searchHolidays(t, {
      start_date: "01-01-2026",
      end_date: "2026-01-31",
    });
    expect(bad.success).toBe(false);

    const ok = await searchHolidays(t, {
      start_date: "2026-01-01",
      end_date: "2026-01-31",
      employee_id: 5,
    });
    expect(ok.success).toBe(true);
  });
});

describe("diagnoseAccess Odoo 20", () => {
  it("reads unified access metadata and reports inaccessible metadata honestly", async () => {
    const t = mockTransport(20, {
      "ir.access.search_read": () => [{ name: "Contacts read", operation: "r", domain: "[]" }],
    });
    const result = await diagnoseAccess(t, { model: "res.partner" });
    expect(result.access_lines).toEqual([{ name: "Contacts read", operation: "r", domain: "[]" }]);
    expect(result.access_metadata).toEqual({ model: "ir.access", available: true });
    const restricted = mockTransport(20, { "ir.access.search_read": () => { throw new Error("Access denied"); } });
    const partial = await diagnoseAccess(restricted, { model: "res.partner" });
    expect(partial.success).toBe(true);
    expect(partial.access_metadata).toEqual({ model: "ir.access", available: false });
  });
});

describe("diagnoseOdooCall", () => {
  it("flags destructive methods and invalid models", () => {
    const ok = diagnoseOdooCall({
      model: "sale.order",
      method: "unlink",
    });
    expect(ok.success).toBe(true);
    expect((ok.classification as { safety: string }).safety).toBe("destructive");

    const bad = diagnoseOdooCall({
      model: "bad model!",
      method: "search_read",
    });
    expect(bad.success).toBe(false);
  });
});

describe("getCurrentContext", () => {
  it("returns tz and companies without listing modules", async () => {
    const t = mockTransport(18, {
      "res.users.context_get": () => ({
        tz: "Europe/Brussels",
        company_id: 1,
        allowed_company_ids: [1, 2],
        lang: "en_US",
      }),
      "res.company.search_read": () => [
        { id: 1, name: "Main" },
        { id: 2, name: "Branch" },
      ],
    });
    const res = await getCurrentContext(t);
    expect(res.success).toBe(true);
    expect(res.tz).toBe("Europe/Brussels");
    expect(res.active_company).toEqual({ id: 1, name: "Main" });
    expect(res.allowed_companies).toEqual([
      { id: 1, name: "Main" },
      { id: 2, name: "Branch" },
    ]);
    expect(t.calls.some((c) => (c as { model: string }).model === "ir.module.module")).toBe(false);
  });

  it("does not invent active company from allowed_company_ids", async () => {
    const t = mockTransport(18, {
      "res.users.context_get": () => ({
        tz: "UTC",
        allowed_company_ids: [9],
      }),
      "res.company.search_read": () => [{ id: 9, name: "Other" }],
    });
    const res = await getCurrentContext(t);
    expect(res.success).toBe(true);
    expect(res.active_company).toBeNull();
    expect(res.allowed_companies).toEqual([{ id: 9, name: "Other" }]);
    expect(t.calls.some((c) => (c as { model: string; method: string }).model === "res.users" && (c as { method: string }).method === "search_read")).toBe(false);
  });

  it("fills company from res.users when context_get is Odoo 19-shaped", async () => {
    const t = mockTransport(19, {
      "res.users.context_get": () => ({
        lang: "en_US",
        tz: "Europe/Brussels",
        uid: 2,
      }),
      "res.users.search_read": () => [
        { id: 2, tz: "Europe/Brussels", company_id: [1, "Main"], company_ids: [1, 2] },
      ],
      "res.company.search_read": () => [
        { id: 1, name: "Main" },
        { id: 2, name: "Branch" },
      ],
    });
    const res = await getCurrentContext(t);
    expect(res.success).toBe(true);
    expect(res.tz).toBe("Europe/Brussels");
    expect(res.active_company).toEqual({ id: 1, name: "Main" });
    expect(res.allowed_companies).toEqual([
      { id: 1, name: "Main" },
      { id: 2, name: "Branch" },
    ]);
    expect(t.calls.some((c) => (c as { model: string }).model === "ir.module.module")).toBe(false);
  });
});

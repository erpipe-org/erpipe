/**
 * Phase 2 tools: profile, schema catalog, aggregate, HR helpers, diagnostics.
 */

import { OdooError } from "../errors.js";
import { binaryBase64 } from "../binary.js";
import { FieldPolicy } from "../field-policy.js";
import { modelOpDenied, type ModelAllowlist } from "../model-allowlist.js";
import { isSensitiveFieldName } from "../smart-fields.js";
import { buildJson2Payload } from "../transport/json2.js";
import { JSON2_POSITIONAL_ARG_MAP } from "../transport/json2-map.js";
import type { OdooTransport } from "../transport/types.js";
import {
  ABS_MAX_LIMIT,
  assertDomainAndOrderAllowed,
  clampLimit,
  fail,
  fieldsGet,
  filterFieldsMetadata,
  MAX_SEARCH_LIMIT,
  normalizeDomainInput,
  type ToolResult,
  validateMethodName,
  validateModelName,
} from "./helpers.js";

export type { ToolResult };

export async function getOdooProfile(
  transport: OdooTransport,
  opts: {
    include_modules?: boolean;
    module_limit?: number;
    modelAllowlist?: ModelAllowlist;
  } = {},
): Promise<ToolResult> {
  try {
    const denied = modelOpDenied(opts.modelAllowlist, "res.users", "read");
    if (denied) return { ...denied, tool: "get_odoo_profile" };
    if (opts.include_modules === true) {
      const modDenied = modelOpDenied(opts.modelAllowlist, "ir.module.module", "read");
      if (modDenied) return { ...modDenied, tool: "get_odoo_profile" };
    }
    const includeModules =
      opts.include_modules !== false &&
      (!opts.modelAllowlist || opts.modelAllowlist.allows("ir.module.module", "read"));
    const moduleLimit = clampLimit(opts.module_limit ?? 100, ABS_MAX_LIMIT);
    const serverVersion = await transport.serverVersion();
    let userContext: unknown = null;
    try {
      userContext = await transport.executeKw("res.users", "context_get", []);
    } catch {
      userContext = { error: "context_get failed" };
    }
    let modules: unknown[] = [];
    if (includeModules) {
      modules = (await transport.executeKw(
        "ir.module.module",
        "search_read",
        [[["state", "=", "installed"]]],
        {
          fields: ["name", "shortdesc", "state"],
          limit: moduleLimit,
          order: "name ASC",
        },
      )) as unknown[];
      if (!Array.isArray(modules)) modules = [];
    }
    return {
      success: true,
      tool: "get_odoo_profile",
      profile: {
        transport: transport.kind,
        server_version: serverVersion,
        user_context: userContext,
        installed_modules: modules,
        installed_module_count: includeModules ? modules.length : null,
      },
      metadata_used: {
        live_odoo: true,
        installed_modules: includeModules,
      },
    };
  } catch (e) {
    return fail(e);
  }
}

export async function schemaCatalog(
  transport: OdooTransport,
  opts: {
    query?: string | null;
    models?: string[] | null;
    include_fields?: boolean;
    limit?: number;
    modelAllowlist?: ModelAllowlist;
    fieldPolicy?: FieldPolicy;
    instance?: string;
  } = {},
): Promise<ToolResult> {
  try {
    const limit = clampLimit(opts.limit ?? 50, ABS_MAX_LIMIT);
    const instance = opts.instance ?? "default";
    if (opts.models) {
      for (const m of opts.models) validateModelName(m);
    }
    if (opts.models?.length && opts.modelAllowlist && !opts.modelAllowlist.isOpen()) {
      for (const m of opts.models) {
        const denied = modelOpDenied(opts.modelAllowlist, m, "read");
        if (denied) return { ...denied, tool: "schema_catalog" };
      }
    }
    // Prefer server-side filter when query/models provided
    let domain: unknown[] = [];
    if (opts.models?.length) {
      domain = [["model", "in", opts.models]];
    } else if (opts.query?.trim()) {
      const q = opts.query.trim();
      domain = ["|", ["model", "ilike", q], ["name", "ilike", q]];
    }
    let rows = (await transport.executeKw("ir.model", "search_read", [domain], {
      fields: ["model", "name"],
      limit,
      order: "model ASC",
    })) as { model: string; name?: string }[];
    if (!Array.isArray(rows)) rows = [];
    if (opts.modelAllowlist && !opts.modelAllowlist.isOpen()) {
      rows = rows.filter((row) => opts.modelAllowlist!.allows(row.model, "read"));
    }
    const records: Record<string, unknown>[] = [];
    for (const row of rows) {
      const rec: Record<string, unknown> = {
        model: row.model,
        name: row.name ?? "",
      };
      if (opts.include_fields) {
        try {
          const rawFields = await fieldsGet(transport, row.model);
          const filtered = filterFieldsMetadata(rawFields, opts.fieldPolicy, instance, row.model);
          rec.fields = Object.fromEntries(
            Object.entries(filtered).filter(([k]) => !isSensitiveFieldName(k)),
          );
        } catch (e) {
          rec.fields_error = e instanceof Error ? e.message : String(e);
        }
      }
      records.push(rec);
    }
    return {
      success: true,
      tool: "schema_catalog",
      count: records.length,
      result: records,
      metadata_used: { cache_hit: false, include_fields: !!opts.include_fields },
    };
  } catch (e) {
    return fail(e);
  }
}

function asPositiveInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (Array.isArray(value) && typeof value[0] === "number" && Number.isInteger(value[0]) && value[0] > 0) {
    return value[0];
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const n = Number(value);
    return n > 0 ? n : null;
  }
  return null;
}

function parseAllowedCompanyIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids: number[] = [];
  for (const item of value) {
    const id = asPositiveInt(item);
    if (id != null && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

async function loadCompanyNames(
  transport: OdooTransport,
  ids: number[],
  modelAllowlist?: ModelAllowlist,
): Promise<Map<number, string | null>> {
  const names = new Map<number, string | null>();
  for (const id of ids) names.set(id, null);
  if (!ids.length) return names;
  if (modelAllowlist && !modelAllowlist.allows("res.company", "read")) {
    return names;
  }
  try {
    const rows = (await transport.executeKw(
      "res.company",
      "search_read",
      [],
      { domain: [["id", "in", ids]], fields: ["id", "name"], limit: ids.length },
    )) as { id?: unknown; name?: unknown }[];
    if (!Array.isArray(rows)) return names;
    for (const row of rows) {
      const id = asPositiveInt(row.id);
      if (id == null) continue;
      names.set(id, typeof row.name === "string" ? row.name : null);
    }
  } catch {
    // Best-effort names only.
  }
  return names;
}

function trimTz(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Odoo 19+ `context_get` returns lang/tz/uid only. Fill company from the user
 * record when those keys are missing. Never invent active company from allowed ids.
 */
async function loadUserCompanyFallback(
  transport: OdooTransport,
  ctx: Record<string, unknown>,
): Promise<{ tz: string | null; activeId: number | null; allowedIds: number[] }> {
  let tz = trimTz(ctx.tz);
  let activeId = asPositiveInt(ctx.company_id);
  let allowedIds = parseAllowedCompanyIds(ctx.allowed_company_ids);
  if (activeId != null && allowedIds.length) return { tz, activeId, allowedIds };

  const uid = asPositiveInt(ctx.uid);
  if (uid == null) return { tz, activeId, allowedIds };
  try {
    const rows = (await transport.executeKw("res.users", "search_read", [], {
      domain: [["id", "=", uid]],
      fields: ["id", "tz", "company_id", "company_ids"],
      limit: 1,
    })) as Record<string, unknown>[];
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row || typeof row !== "object") return { tz, activeId, allowedIds };
    if (!tz) tz = trimTz(row.tz);
    if (activeId == null) activeId = asPositiveInt(row.company_id);
    if (!allowedIds.length) allowedIds = parseAllowedCompanyIds(row.company_ids);
  } catch {
    // Best-effort; context_get already succeeded.
  }
  return { tz, activeId, allowedIds };
}

/** Lightweight per-instance context. Does not list installed modules. */
export async function getCurrentContext(
  transport: OdooTransport,
  opts: { modelAllowlist?: ModelAllowlist } = {},
): Promise<ToolResult> {
  try {
    const denied = modelOpDenied(opts.modelAllowlist, "res.users", "read");
    if (denied) return { ...denied, tool: "get_current_context" };
    const raw = await transport.executeKw("res.users", "context_get", []);
    const ctx = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const { tz, activeId, allowedIds } = await loadUserCompanyFallback(transport, ctx);
    const nameIds = [...new Set([...(activeId != null ? [activeId] : []), ...allowedIds])];
    const names = await loadCompanyNames(transport, nameIds, opts.modelAllowlist);
    const company = (id: number) => ({ id, name: names.get(id) ?? null });
    return {
      success: true,
      tool: "get_current_context",
      tz,
      active_company: activeId == null ? null : company(activeId),
      allowed_companies: allowedIds.map(company),
    };
  } catch (e) {
    return fail(e, "get_current_context");
  }
}

const ALLOWED_AGGS = new Set([
  "sum",
  "avg",
  "min",
  "max",
  "count",
  "count_distinct",
  "array_agg",
  "bool_and",
  "bool_or",
]);

function parseMeasure(spec: string): [string, string] {
  const [field, aggRaw] = spec.split(":");
  const agg = (aggRaw || "sum").toLowerCase();
  if (!field) throw new OdooError("VALIDATION_ERROR", "empty measure field");
  if (!ALLOWED_AGGS.has(agg)) {
    throw new OdooError("VALIDATION_ERROR", `unsupported aggregator: ${agg}`);
  }
  return [field, agg];
}

export async function aggregateRecords(
  transport: OdooTransport,
  opts: {
    model: string;
    group_by: string[];
    measures?: string[] | null;
    domain?: unknown;
    lazy?: boolean;
    limit?: number | null;
    offset?: number;
    order?: string | null;
    modelAllowlist?: ModelAllowlist;
    fieldPolicy?: FieldPolicy;
    instance?: string;
  },
): Promise<ToolResult> {
  try {
    validateModelName(opts.model);
    const denied = modelOpDenied(opts.modelAllowlist, opts.model, "read");
    if (denied) return { ...denied, tool: "aggregate_records" };
    const instance = opts.instance ?? "default";
    const measuresProvided = (opts.measures ?? []).some(
      (m) => typeof m === "string" && m.trim() !== "",
    );
    if (!opts.group_by?.length) {
      if (!measuresProvided) {
        throw new OdooError(
          "VALIDATION_ERROR",
          "group_by must include at least one field",
          'Aggregate needs at least one group_by field from model_facts (stored fields only). For a plain total use diagnose_access and read visible_count — do not call execute_method search_count or treat search_records.count as a total (page size, max 50). Or pass measures like ["amount_total:sum"] with an empty group_by to get one total row.',
        );
      }
      // Empty group_by + measures is a legitimate total query: Odoo read_group with
      // groupby=[] returns a single row with the aggregates over the whole domain.
    }
    const totalRow = !opts.group_by?.length && measuresProvided;
    const groupBy = opts.group_by ?? [];
    const offset = opts.offset ?? 0;
    if (offset < 0) throw new OdooError("VALIDATION_ERROR", "offset must be >= 0");
    const clampedLimit = opts.limit != null ? clampLimit(opts.limit, MAX_SEARCH_LIMIT) : null;
    const domain = normalizeDomainInput(opts.domain);
    assertDomainAndOrderAllowed(
      opts.model,
      domain,
      opts.order,
      opts.fieldPolicy,
      instance,
      opts.modelAllowlist,
    );

    const groupByFields = groupBy.map((g) => String(g).split(":")[0]!.trim()).filter(Boolean);
    const measureFields: string[] = [];
    for (const spec of opts.measures || []) {
      const [field] = parseMeasure(spec);
      if (field !== "__count") measureFields.push(field);
    }
    const allAggFields = [...new Set([...groupByFields, ...measureFields])];
    const hasPolicy = Boolean(opts.fieldPolicy?.restrictsReads(instance));
    const hasClosedAllowlist = Boolean(opts.modelAllowlist && !opts.modelAllowlist.isOpen());
    for (const f of allAggFields) {
      if (f.includes(".") && (hasPolicy || hasClosedAllowlist)) {
        throw new OdooError(
          "FIELD_POLICY_DENIED",
          `Dotted relational field '${f}' is not allowed in aggregate_records when field policy or model allowlist is active on ${opts.model}.`,
        );
      }
      const rootField = f.split(".")[0]!;
      if (isSensitiveFieldName(rootField) || isSensitiveFieldName(f)) {
        throw new OdooError(
          "FIELD_POLICY_DENIED",
          `Sensitive field '${f}' is not allowed in aggregate_records on ${opts.model}.`,
        );
      }
    }
    if (opts.fieldPolicy && allAggFields.length > 0) {
      const aggErr = opts.fieldPolicy.checkAggregateFields(
        instance,
        opts.model,
        allAggFields.map((f) => f.split(".")[0]!),
      );
      if (aggErr) {
        throw new OdooError("FIELD_POLICY_DENIED", aggErr);
      }
    }

    const version = await transport.serverVersion();
    const major = version.major;
    const normalizedMeasures: string[] = [];
    for (const spec of opts.measures || []) {
      const [field, agg] = parseMeasure(spec);
      // Odoo >= 19 formatted_read_group accepts only the literal __count aggregate;
      // __count:sum is rejected server-side with "Invalid field '__count'".
      // Odoo < 19 also rejects '__count' as a select spec in any form (verified live
      // on 18: "Invalid field '__count' for '__count:sum'") — count via the primary
      // key instead; read_group still echoes the group size under the __count key.
      if (field === "__count") {
        normalizedMeasures.push(major >= 19 ? "__count" : "id:count");
      } else {
        normalizedMeasures.push(`${field}:${agg}`);
      }
    }
    let methodUsed = "read_group";
    let rows: unknown;
    const fallbackReason: string | null = null;

    if (major >= 19) {
      methodUsed = "formatted_read_group";
      const kwargs: Record<string, unknown> = {
        domain,
        groupby: groupBy,
        aggregates: normalizedMeasures,
      };
      if (!totalRow) {
        if (offset) kwargs.offset = offset;
        if (clampedLimit != null) kwargs.limit = clampedLimit;
        if (opts.order) kwargs.order = opts.order;
      }
      rows = await transport.executeKw(opts.model, "formatted_read_group", [], kwargs);
    } else {
      const kwargs: Record<string, unknown> = {
        domain,
        fields: normalizedMeasures,
        groupby: groupBy,
        lazy: opts.lazy ?? false,
      };
      if (!totalRow) {
        if (offset) kwargs.offset = offset;
        if (clampedLimit != null) kwargs.limit = clampedLimit;
        if (opts.order) kwargs.orderby = opts.order;
      }
      rows = await transport.executeKw(opts.model, "read_group", [], kwargs);
    }

    const list = Array.isArray(rows) ? rows : [];
    return {
      success: true,
      method: methodUsed,
      major_version: major || null,
      fallback_reason: fallbackReason,
      model: opts.model,
      group_by: groupBy,
      total_row: totalRow,
      total_row_note: totalRow
        ? "Single total row over the whole domain (no grouping). Add group_by fields from model_facts for a breakdown."
        : undefined,
      measures: normalizedMeasures,
      row_count: list.length,
      rows: list,
    };
  } catch (e) {
    return fail(e);
  }
}

export async function searchEmployee(
  transport: OdooTransport,
  opts: { name: string; limit?: number; modelAllowlist?: ModelAllowlist },
): Promise<ToolResult> {
  try {
    const denied = modelOpDenied(opts.modelAllowlist, "hr.employee", "read");
    if (denied) return { ...denied, tool: "search_employee" };
    const limit = clampLimit(opts.limit ?? 20);
    const result = (await transport.executeKw("hr.employee", "name_search", [], {
      name: opts.name,
      limit,
    })) as [number, string][];
    const parsed = (Array.isArray(result) ? result : []).map((item) => ({
      id: item[0],
      name: item[1],
    }));
    return { success: true, result: parsed };
  } catch (e) {
    return fail(e);
  }
}

export async function searchHolidays(
  transport: OdooTransport,
  opts: {
    start_date: string;
    end_date: string;
    employee_id?: number | null;
    modelAllowlist?: ModelAllowlist;
  },
): Promise<ToolResult> {
  try {
    const denied = modelOpDenied(opts.modelAllowlist, "hr.leave.report.calendar", "read");
    if (denied) return { ...denied, tool: "search_holidays" };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.start_date)) {
      return { success: false, error: "Invalid start_date format. Use YYYY-MM-DD." };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.end_date)) {
      return { success: false, error: "Invalid end_date format. Use YYYY-MM-DD." };
    }
    const modern = (await transport.serverVersion()).major >= 20;
    const adjustedStart = new Date(new Date(`${opts.start_date}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
    // Odoo 20 requests carry local dates; reader-timezone clock fields are not UTC aliases.
    const domain: unknown[] = modern
      ? ["&", ["request_date_from", "<=", opts.end_date], ["request_date_to", ">=", opts.start_date]]
      : ["&", ["start_datetime", "<=", `${opts.end_date} 22:59:59`], ["stop_datetime", ">=", `${adjustedStart} 23:00:00`]];
    if (opts.employee_id) {
      domain.push(["employee_id", "=", opts.employee_id]);
    }
    const holidays = await transport.executeKw(
      "hr.leave.report.calendar",
      "search_read",
      [domain],
      {},
    );
    return { success: true, result: holidays };
  } catch (e) {
    return fail(e);
  }
}

export function diagnoseOdooCall(opts: {
  model: string;
  method: string;
  args?: unknown[] | null;
  kwargs?: Record<string, unknown> | null;
  transport?: string;
  target_version?: string | null;
  modelAllowlist?: ModelAllowlist;
}): ToolResult {
  const issues: { code: string; severity: string; message: string }[] = [];
  try {
    validateModelName(opts.model);
  } catch {
    issues.push({
      code: "invalid_model_name",
      severity: "error",
      message: "Use an Odoo technical model name like 'res.partner'.",
    });
  }
  try {
    validateMethodName(opts.method);
  } catch {
    issues.push({
      code: "invalid_method_name",
      severity: "error",
      message: "Use a valid Python identifier for method name.",
    });
  }
  const denied = issues.length ? null : modelOpDenied(opts.modelAllowlist, opts.model, "method");
  if (denied) return { ...denied, tool: "diagnose_odoo_call" };
  const args = opts.args ?? [];
  const kwargs = opts.kwargs ?? {};
  let json2: unknown = null;
  let json2Ready = issues.length === 0;
  if (json2Ready) {
    try {
      const body = buildJson2Payload(opts.method, args, kwargs, Number.parseInt(opts.target_version ?? "19", 10) || 19);
      json2 = {
        endpoint: `/json/2/${opts.model}/${opts.method}`,
        body,
      };
    } catch (e) {
      json2Ready = false;
      issues.push({
        code: "json2_positional_unsupported",
        severity: "error",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
  const destructive = new Set(["create", "write", "unlink"]);
  const safety = destructive.has(opts.method)
    ? { safety: "destructive", destructive_method: true, confidence: "high" }
    : opts.method.startsWith("action_") || opts.method.startsWith("button_")
      ? { safety: "side_effect", destructive_method: false, confidence: "medium" }
      : { safety: "likely_read", destructive_method: false, confidence: "low" };

  if (
    opts.transport === "xmlrpc" &&
    opts.target_version &&
    Number(String(opts.target_version).split(".")[0]) >= 19
  ) {
    issues.push({
      code: "deprecated_rpc_transport",
      severity: "warning",
      message: "XML-RPC/JSON-RPC are deprecated since Odoo 19; plan JSON-2 migration.",
    });
  }

  return {
    success: !issues.some((i) => i.severity === "error"),
    tool: "diagnose_odoo_call",
    model: opts.model,
    method: opts.method,
    classification: {
      ...safety,
      json2_ready: json2Ready,
      json2_mapped: Object.hasOwn(JSON2_POSITIONAL_ARG_MAP, opts.method),
    },
    issues,
    suggested_payload: {
      args,
      kwargs,
      json2: json2Ready ? json2 : null,
    },
  };
}

export async function inspectModelRelationships(
  transport: OdooTransport,
  opts: {
    model: string;
    include_readonly?: boolean;
    include_computed?: boolean;
    modelAllowlist?: ModelAllowlist;
    fieldPolicy?: FieldPolicy;
    instance?: string;
  },
): Promise<ToolResult> {
  try {
    validateModelName(opts.model);
    const denied = modelOpDenied(opts.modelAllowlist, opts.model, "read");
    if (denied) return { ...denied, tool: "inspect_model_relationships" };
    const instance = opts.instance ?? "default";
    const fieldsMetadata = filterFieldsMetadata(
      await fieldsGet(transport, opts.model),
      opts.fieldPolicy,
      instance,
      opts.model,
    );
    const includeReadonly = opts.include_readonly !== false;
    const includeComputed = opts.include_computed !== false;
    const relationships: Record<string, Record<string, unknown>[]> = {
      many2one: [],
      one2many: [],
      many2many: [],
    };
    const requiredFields: Record<string, unknown>[] = [];
    for (const [fieldName, raw] of Object.entries(fieldsMetadata).sort()) {
      if (isSensitiveFieldName(fieldName)) continue;
      if (!raw || typeof raw !== "object") continue;
      const meta = raw as Record<string, unknown>;
      const fieldType = String(meta.type ?? "");
      const readonly = Boolean(meta.readonly);
      const required = Boolean(meta.required);
      const computed = Boolean(meta.compute || meta.computed);
      if (readonly && !includeReadonly) continue;
      if (computed && !includeComputed) continue;
      if (fieldType === "many2one" || fieldType === "one2many" || fieldType === "many2many") {
        relationships[fieldType]!.push({
          name: fieldName,
          relation: meta.relation,
          string: meta.string,
          required,
          readonly,
        });
      }
      if (required && !readonly) {
        requiredFields.push({
          name: fieldName,
          type: fieldType,
          string: meta.string,
        });
      }
    }
    return {
      success: true,
      tool: "inspect_model_relationships",
      model: opts.model,
      summary: {
        field_count: Object.keys(fieldsMetadata).length,
        relationship_count:
          relationships.many2one!.length +
          relationships.one2many!.length +
          relationships.many2many!.length,
        required_count: requiredFields.length,
      },
      relationships,
      required_fields: requiredFields,
      metadata_used: { fields_get: true, source: "server" },
    };
  } catch (e) {
    return fail(e);
  }
}

export async function diagnoseAccess(
  transport: OdooTransport,
  opts: {
    model: string;
    operation?: string;
    domain?: unknown;
    record_ids?: number[] | null;
    expected_count?: number | null;
    limit?: number;
    modelAllowlist?: ModelAllowlist;
    fieldPolicy?: FieldPolicy;
    instance?: string;
  },
): Promise<ToolResult> {
  try {
    validateModelName(opts.model);
    const denied = modelOpDenied(opts.modelAllowlist, opts.model, "read");
    if (denied) return { ...denied, tool: "diagnose_access" };
    const instance = opts.instance ?? "default";
    const operation = opts.operation ?? "read";
    const limit = clampLimit(opts.limit ?? 50, ABS_MAX_LIMIT);
    let countDomain = normalizeDomainInput(opts.domain);
    if (opts.record_ids?.length) {
      countDomain = [["id", "in", opts.record_ids]];
    }
    assertDomainAndOrderAllowed(
      opts.model,
      countDomain,
      null,
      opts.fieldPolicy,
      instance,
      opts.modelAllowlist,
    );
    let visibleCount: number | null = null;
    try {
      visibleCount = Number(
        await transport.executeKw(opts.model, "search_count", [countDomain], {}),
      );
    } catch (e) {
      return {
        success: false,
        tool: "diagnose_access",
        model: opts.model,
        operation,
        error: e instanceof Error ? e.message : String(e),
        hint: "search_count failed — often ACL or model missing for this user",
      };
    }

    let modelMeta: unknown = null;
    try {
      const rows = await transport.executeKw(
        "ir.model",
        "search_read",
        [[["model", "=", opts.model]]],
        { fields: ["id", "name", "model"], limit: 1 },
      );
      modelMeta = Array.isArray(rows) ? rows[0] : null;
    } catch {
      modelMeta = null;
    }

    const unifiedAccess = (await transport.serverVersion()).major >= 20;
    const accessModel = unifiedAccess ? "ir.access" : "ir.model.access";
    let accessRows: unknown[] = [];
    let accessAvailable = false;
    try {
      accessRows = (await transport.executeKw(
        accessModel,
        "search_read",
        [[["model_id.model", "=", opts.model]]],
        {
          fields: unifiedAccess
            ? ["name", "operation", "domain", "kind", "group_id", "for_read", "for_write", "for_create", "for_unlink"]
            : ["name", "perm_read", "perm_write", "perm_create", "perm_unlink", "group_id"],
          limit,
        },
      )) as unknown[];
      if (!Array.isArray(accessRows)) accessRows = [];
      accessAvailable = true;
    } catch {
      accessRows = [];
    }

    const report: ToolResult = {
      success: true,
      tool: "diagnose_access",
      model: opts.model,
      operation,
      visible_count: visibleCount,
      expected_count: opts.expected_count ?? null,
      count_match: opts.expected_count == null ? null : visibleCount === opts.expected_count,
      model_meta: modelMeta,
      access_lines: accessRows,
      access_metadata: { model: accessModel, available: accessAvailable },
      notes: [
        "Never uses sudo; reflects current Odoo credentials only.",
        "visible_count is search_count under current ACL + record rules.",
      ],
    };
    return report;
  } catch (e) {
    return fail(e);
  }
}

/** Default max decoded attachment size (10 MiB). */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Hard ceiling even if caller asks for more (15 MiB). */
export const ABS_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

/**
 * Read an ir.attachment (or list metadata). Read-only — no write gate.
 * Returns base64 `datas` only when file_size ≤ max_bytes.
 */
export async function readAttachment(
  transport: OdooTransport,
  opts: {
    attachment_id?: number | null;
    domain?: unknown;
    limit?: number;
    max_bytes?: number;
    include_datas?: boolean;
    modelAllowlist?: ModelAllowlist;
    fieldPolicy?: FieldPolicy;
    instance?: string;
  } = {},
): Promise<ToolResult> {
  try {
    const denied = modelOpDenied(opts.modelAllowlist, "ir.attachment", "read");
    if (denied) return { ...denied, tool: "read_attachment" };
    const maxBytes = Math.min(
      Math.max(1, Math.floor(opts.max_bytes ?? DEFAULT_MAX_ATTACHMENT_BYTES)),
      ABS_MAX_ATTACHMENT_BYTES,
    );
    const includeDatas = opts.include_datas !== false;
    const policy = opts.fieldPolicy ?? new FieldPolicy();
    const instance = opts.instance ?? "default";
    if (opts.attachment_id != null && includeDatas && policy.filterFields(instance, "ir.attachment", ["datas", "raw"])[1].length) {
      return { success: false, tool: "read_attachment", code: "FIELD_POLICY_DENIED", datas_included: false, error: "Field policy denies attachment content (datas/raw)." };
    }
    const [metaFields] = policy.filterFields(instance, "ir.attachment", [
      "id",
      "name",
      "mimetype",
      "file_size",
      "type",
      "url",
      "res_model",
      "res_id",
      "create_date",
      "write_date",
    ]);

    // List mode: metadata only (never bulk-fetch datas)
    if (opts.attachment_id == null) {
      const limit = clampLimit(opts.limit ?? 20, 50);
      const domain = normalizeDomainInput(opts.domain);
      assertDomainAndOrderAllowed(
        "ir.attachment",
        domain,
        null,
        policy,
        instance,
        opts.modelAllowlist,
      );
      const rows = (await transport.executeKw("ir.attachment", "search_read", [], {
        domain,
        fields: metaFields,
        limit,
        order: "id desc",
      })) as Record<string, unknown>[];
      const list = Array.isArray(rows) ? rows : [];
      return {
        success: true,
        tool: "read_attachment",
        count: list.length,
        max_bytes: maxBytes,
        datas_included: false,
        result: list.map((r) => ({
          id: r.id,
          name: r.name,
          mimetype: r.mimetype,
          file_size: r.file_size,
          type: r.type,
          url: r.url,
          res_model: r.res_model,
          res_id: r.res_id,
          create_date: r.create_date,
          write_date: r.write_date,
        })),
        note: "List mode returns metadata only. Pass attachment_id to fetch datas (base64) within max_bytes.",
      };
    }

    const id = opts.attachment_id;
    if (!Number.isInteger(id) || id < 1) {
      throw new OdooError("VALIDATION_ERROR", "attachment_id must be a positive integer");
    }

    const metaRows = (await transport.executeKw("ir.attachment", "read", [[id]], {
      fields: metaFields,
    })) as Record<string, unknown>[];
    if (!metaRows?.length) {
      return {
        success: false,
        tool: "read_attachment",
        error: `Attachment not found: ir.attachment ID ${id}`,
      };
    }
    const meta = metaRows[0]!;
    const fileSize = Number(meta.file_size ?? 0);
    const type = String(meta.type ?? "binary");

    const [base] = policy.redactRecord(instance, "ir.attachment", {
      id: meta.id,
      name: meta.name,
      mimetype: meta.mimetype,
      file_size: fileSize,
      type,
      url: meta.url ?? null,
      res_model: meta.res_model ?? null,
      res_id: meta.res_id ?? null,
      create_date: meta.create_date ?? null,
      write_date: meta.write_date ?? null,
    });

    if (type === "url") {
      return {
        success: true,
        tool: "read_attachment",
        max_bytes: maxBytes,
        datas_included: false,
        result: { ...base, datas: null },
        note: "URL-type attachment — open url field; no binary datas stored on the record.",
      };
    }

    if (!includeDatas) {
      return {
        success: true,
        tool: "read_attachment",
        max_bytes: maxBytes,
        datas_included: false,
        result: { ...base, datas: null },
      };
    }

    if (fileSize > maxBytes) {
      return {
        success: false,
        tool: "read_attachment",
        code: "ATTACHMENT_TOO_LARGE",
        error: `Attachment is ${fileSize} bytes; max_bytes is ${maxBytes}. Raise max_bytes (cap ${ABS_MAX_ATTACHMENT_BYTES}) or download outside MCP.`,
        result: base,
        max_bytes: maxBytes,
        datas_included: false,
      };
    }

    const contentField = (await transport.serverVersion()).major >= 20 ? "raw" : "datas";
    const full = (await transport.executeKw("ir.attachment", "read", [[id]], {
      fields: [...metaFields, contentField],
    })) as Record<string, unknown>[];
    const row = full?.[0] ?? meta;
    const datas = row[contentField];
    const b64 = binaryBase64(datas);
    if (datas && !b64) throw new OdooError("TRANSPORT_ERROR", "Odoo returned an unsupported binary payload.");

    // Defense-in-depth: reject oversized base64 even if file_size was wrong
    if (b64) {
      // base64 expands ~4/3; estimate decoded size
      const approxDecoded = Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
      if (approxDecoded > maxBytes) {
        return {
          success: false,
          tool: "read_attachment",
          code: "ATTACHMENT_TOO_LARGE",
          error: `Decoded payload ~${approxDecoded} bytes exceeds max_bytes ${maxBytes}.`,
          result: base,
          max_bytes: maxBytes,
          datas_included: false,
        };
      }
    }

    return {
      success: true,
      tool: "read_attachment",
      max_bytes: maxBytes,
      datas_included: b64 != null,
      result: {
        ...base,
        datas: b64,
        datas_encoding: b64 != null ? "base64" : null,
      },
    };
  } catch (e) {
    return fail(e);
  }
}

export const PHASE2_TOOLS = [
  "aggregate_records",
  "search_employee",
  "search_holidays",
  "get_odoo_profile",
  "get_current_context",
  "schema_catalog",
  "diagnose_odoo_call",
  "diagnose_access",
  "inspect_model_relationships",
  "read_attachment",
] as const;

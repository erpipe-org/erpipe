import { OdooError } from "../errors.js";
import type { FieldPolicy } from "../field-policy.js";
import { type ModelAllowlist, modelOpDenied } from "../model-allowlist.js";
import { buildTextQueryDomain, isSensitiveFieldName, rankRelevantFields } from "../smart-fields.js";
import type { OdooTransport } from "../transport/types.js";
import { buildDomain, type DomainConditionInput } from "./domain.js";
import {
  ABS_MAX_LIMIT,
  assertDomainAndOrderAllowed,
  clampLimit,
  fail,
  fieldsGet,
  filterFieldsMetadata,
  normalizeDomainInput,
  resolveReadFields,
  SEARCH_RECORDS_DEFAULT_LIMIT,
  SEARCH_RECORDS_MAX_LIMIT,
  type ToolResult,
  validateModelName,
} from "./helpers.js";
import {
  classifyModelError,
  isInvalidFieldError,
  schemaHintForModel,
} from "./model-facts.js";

export type { ToolResult };

export async function listModels(
  transport: OdooTransport,
  opts: { query?: string | null; limit?: number; modelAllowlist?: ModelAllowlist } = {},
): Promise<ToolResult> {
  try {
    const limit = clampLimit(opts.limit ?? 100, ABS_MAX_LIMIT);
    const query = opts.query?.trim() ?? "";
    // Push limit (and optional name filter) to Odoo — avoid fetching every model id.
    const domain = query
      ? (["|", ["model", "ilike", query], ["name", "ilike", query]] as unknown[])
      : [];
    const rows = (await transport.executeKw("ir.model", "search_read", [], {
      domain,
      fields: ["model", "name"],
      limit,
      order: "model asc",
    })) as { model: string; name?: string }[];

    if (!rows?.length) {
      return {
        success: false,
        error: "No models found",
        count: 0,
        result: [],
        next_steps: ["Prefer model_facts with models=['res.partner'] when you know technical names"],
      };
    }

    let records = rows.map((r) => ({
      model: r.model,
      name: r.name ?? "",
    }));
    if (opts.modelAllowlist && !opts.modelAllowlist.isOpen()) {
      const listed = new Set(opts.modelAllowlist.listedModels());
      records = records.filter((r) => listed.has(r.model));
    }
    if (!records.length) {
      return {
        success: false,
        error: "No models found",
        count: 0,
        result: [],
        next_steps: ["Prefer model_facts with models=['res.partner'] when you know technical names"],
      };
    }
    return { success: true, count: records.length, result: records };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const denied =
      /not allowed|access denied|accesserror|you are not allowed/i.test(msg) ||
      (e instanceof OdooError && e.code === "ACCESS_DENIED");
    if (denied) {
      return {
        success: false,
        tool: "list_models",
        code: "IR_MODEL_DENIED",
        error: msg,
        next_steps: [
          "Use model_facts with technical models=['account.move', ...] instead of browsing ir.model",
        ],
      };
    }
    return fail(e);
  }
}

export async function getModelFields(
  transport: OdooTransport,
  opts: {
    model: string;
    field_names?: string[] | null;
    relevance?: string | null;
    max_fields?: number;
    modelAllowlist?: ModelAllowlist;
    fieldPolicy?: FieldPolicy;
    instance?: string;
  },
): Promise<ToolResult> {
  try {
    validateModelName(opts.model);
    const denied = modelOpDenied(opts.modelAllowlist, opts.model, "read");
    if (denied) return { ...denied, tool: "get_model_fields" };
    const relevance = opts.relevance ?? "top";
    if (relevance !== "top" && relevance !== "full") {
      throw new OdooError("VALIDATION_ERROR", 'relevance must be "top" or "full"');
    }
    const instance = opts.instance ?? "default";
    let fields = filterFieldsMetadata(
      await fieldsGet(transport, opts.model),
      opts.fieldPolicy,
      instance,
      opts.model,
    );
    if (opts.field_names?.length) {
      fields = Object.fromEntries(
        opts.field_names
          .filter((n) => Object.hasOwn(fields, n) && !isSensitiveFieldName(n))
          .map((n) => [n, fields[n]]),
      );
      return {
        success: true,
        count: Object.keys(fields).length,
        result: fields,
        relevance_applied: false,
      };
    }
    if (relevance === "top") {
      const max = opts.max_fields ?? 30;
      const ranking = rankRelevantFields(fields, max);
      const names = ranking.map((r) => r.field);
      fields = Object.fromEntries(names.map((n) => [n, fields[n]]));
      return {
        success: true,
        count: names.length,
        result: fields,
        relevance_applied: true,
        ranking,
      };
    }
    fields = Object.fromEntries(
      Object.entries(fields).filter(([n]) => !isSensitiveFieldName(n)),
    );
    return {
      success: true,
      count: Object.keys(fields).length,
      result: fields,
      relevance_applied: false,
    };
  } catch (e) {
    return fail(e);
  }
}

export async function searchRecords(
  transport: OdooTransport,
  opts: {
    model: string;
    domain?: unknown;
    fields?: string[] | null;
    limit?: number;
    offset?: number;
    order?: string | null;
    query?: string | null;
    modelAllowlist?: ModelAllowlist;
    fieldPolicy?: FieldPolicy;
    instance?: string;
  },
): Promise<ToolResult> {
  try {
    validateModelName(opts.model);
    const denied = modelOpDenied(opts.modelAllowlist, opts.model, "read");
    if (denied) return { ...denied, tool: "search_records" };
    const offset = opts.offset ?? 0;
    if (offset < 0) throw new OdooError("VALIDATION_ERROR", "offset must be >= 0");
    const instance = opts.instance ?? "default";

    const queryText = opts.query != null ? String(opts.query).trim() : "";
    const normalizedDomain = normalizeDomainInput(opts.domain);
    if (!queryText && normalizedDomain.length === 0) {
      return {
        success: false,
        tool: "search_records",
        code: "EMPTY_SEARCH",
        retryable: false,
        error:
          "search_records needs query= or a non-empty domain. An empty filter dumps the whole table.",
        next_tool: "model_facts",
        next_steps: [
          "Prefer query='customer name' when field names are unknown.",
          "Or call model_facts once, then pass a domain using only returned field names.",
        ],
      };
    }

    assertDomainAndOrderAllowed(
      opts.model,
      normalizedDomain,
      opts.order,
      opts.fieldPolicy,
      instance,
      opts.modelAllowlist,
    );

    const isWildcard = opts.fields?.length === 1 && opts.fields[0] === "*";
    if (isWildcard && opts.fieldPolicy?.restrictsReads(instance)) {
      throw new OdooError(
        "FIELD_POLICY_DENIED",
        `Wildcard fields=["*"] is not allowed when field policy restricts reads on ${opts.model}.`,
      );
    }

    const requestedLimit = opts.limit;
    const limit = clampLimit(opts.limit ?? SEARCH_RECORDS_DEFAULT_LIMIT, SEARCH_RECORDS_MAX_LIMIT);
    let domain = normalizedDomain;
    let fieldsMeta: Record<string, unknown> | null = null;
    if (opts.fields == null || queryText || isWildcard) {
      try {
        const rawMeta = await fieldsGet(transport, opts.model);
        fieldsMeta = filterFieldsMetadata(rawMeta, opts.fieldPolicy, instance, opts.model);
      } catch {
        fieldsMeta = null;
      }
    }
    let queryFieldsUsed: string[] | undefined;
    if (queryText) {
      const built = buildTextQueryDomain(queryText, fieldsMeta);
      domain = [...built.domain, ...domain];
      queryFieldsUsed = built.fieldsUsed;
    }
    const resolved = resolveReadFields(fieldsMeta, opts.fields, {
      fieldPolicy: opts.fieldPolicy,
      instance,
      model: opts.model,
    });
    const kwargs: Record<string, unknown> = {
      domain,
      limit,
      offset,
    };
    if (resolved !== null) kwargs.fields = resolved;
    if (opts.order) kwargs.order = opts.order;

    const records = await transport.executeKw(opts.model, "search_read", [], kwargs);
    let list = Array.isArray(records) ? (records as Record<string, unknown>[]) : [];
    if (opts.fieldPolicy) {
      [list] = opts.fieldPolicy.redactRecords(instance, opts.model, list);
    }
    const explicitRequested =
      opts.fields != null && !isWildcard ? new Set(resolved ?? opts.fields) : null;
    list = list.map((row) =>
      row && typeof row === "object"
        ? Object.fromEntries(
            Object.entries(row).filter(
              ([k]) => !isSensitiveFieldName(k) || (explicitRequested?.has(k) ?? false),
            ),
          )
        : row,
    );
    const report: ToolResult = {
      success: true,
      count: list.length,
      result: list,
      smart_fields_applied: opts.fields == null,
      fields_used: resolved,
      limit,
    };
    if (
      requestedLimit != null &&
      Number.isFinite(requestedLimit) &&
      requestedLimit > SEARCH_RECORDS_MAX_LIMIT
    ) {
      report.limit_capped = true;
      report.requested_limit = requestedLimit;
      report.hint = `limit capped to ${SEARCH_RECORDS_MAX_LIMIT}; omit fields unless you need extras.`;
    }
    if (queryFieldsUsed) report.query_fields_used = queryFieldsUsed;
    return report;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (isInvalidFieldError(msg)) {
      return {
        success: false,
        tool: "search_records",
        code: "FIELD_INVALID",
        error: msg,
        retryable: false,
        schema_hint: schemaHintForModel(opts.model, "search"),
        next_steps: [
          "Call model_facts for this model once, then retry search_records using only returned field names.",
          "Do not chain list_models → get_model_fields.",
          "Omit fields unless you need extras; keep limit ≤ 50.",
        ],
      };
    }
    const classified = classifyModelError(e);
    if (classified.code === "UPSTREAM_UNAVAILABLE") {
      return {
        success: false,
        tool: "search_records",
        code: "UPSTREAM_UNAVAILABLE",
        error: classified.message,
        retryable: true,
        next_steps: ["Retry the same search_records once; Odoo returned a transient upstream error."],
      };
    }
    return fail(e);
  }
}

export async function readRecord(
  transport: OdooTransport,
  opts: {
    model: string;
    record_id: number;
    fields?: string[] | null;
    modelAllowlist?: ModelAllowlist;
    fieldPolicy?: FieldPolicy;
    instance?: string;
  },
): Promise<ToolResult> {
  try {
    validateModelName(opts.model);
    const denied = modelOpDenied(opts.modelAllowlist, opts.model, "read");
    if (denied) return { ...denied, tool: "read_record" };
    if (!Number.isInteger(opts.record_id) || opts.record_id < 1) {
      throw new OdooError("VALIDATION_ERROR", "record_id must be > 0");
    }
    const instance = opts.instance ?? "default";
    const isWildcard = opts.fields?.length === 1 && opts.fields[0] === "*";
    if (isWildcard && opts.fieldPolicy?.restrictsReads(instance)) {
      throw new OdooError(
        "FIELD_POLICY_DENIED",
        `Wildcard fields=["*"] is not allowed when field policy restricts reads on ${opts.model}.`,
      );
    }
    let fieldsMeta: Record<string, unknown> | null = null;
    if (opts.fields == null || isWildcard) {
      try {
        const rawMeta = await fieldsGet(transport, opts.model);
        fieldsMeta = filterFieldsMetadata(rawMeta, opts.fieldPolicy, instance, opts.model);
      } catch {
        fieldsMeta = null;
      }
    }
    const resolved = resolveReadFields(fieldsMeta, opts.fields, {
      fieldPolicy: opts.fieldPolicy,
      instance,
      model: opts.model,
    });
    const kwargs: Record<string, unknown> = {};
    if (resolved !== null) kwargs.fields = resolved;
    const rows = (await transport.executeKw(
      opts.model,
      "read",
      [[opts.record_id]],
      kwargs,
    )) as unknown[];
    if (!rows?.length) {
      return {
        success: false,
        error: `Record not found: ${opts.model} ID ${opts.record_id}`,
      };
    }
    let row = rows[0] as Record<string, unknown>;
    if (row && typeof row === "object") {
      if (opts.fieldPolicy) {
        [row] = opts.fieldPolicy.redactRecord(instance, opts.model, row);
      }
      const explicitRequested =
        opts.fields != null && !isWildcard ? new Set(resolved ?? opts.fields) : null;
      row = Object.fromEntries(
        Object.entries(row).filter(
          ([k]) => !isSensitiveFieldName(k) || (explicitRequested?.has(k) ?? false),
        ),
      );
    }
    return {
      success: true,
      result: row,
      smart_fields_applied: opts.fields == null,
      fields_used: resolved,
    };
  } catch (e) {
    return fail(e);
  }
}

export function healthCheck(info: {
  name?: string;
  toolCount?: number;
  promptCount?: number;
  writesEnabled?: boolean;
  transport?: string | null;
  allowUnknownMethods?: boolean;
}): ToolResult {
  return {
    success: true,
    tool: "health_check",
    server: {
      name: info.name ?? "erpipe",
      tools: info.toolCount ?? 6,
      prompts: info.promptCount ?? 0,
      resources: 0,
    },
    runtime: {
      writes_enabled: info.writesEnabled ?? false,
      transport: info.transport ?? null,
      broad_side_effect_mode: info.allowUnknownMethods ?? false,
    },
    rate_limits: { enabled: false },
    plugins: { loaded: [] },
  };
}

export function buildDomainTool(input: {
  conditions: DomainConditionInput[];
  logical_operator?: string;
  fields_metadata?: Record<string, unknown> | null;
}): ToolResult {
  try {
    return buildDomain(input);
  } catch (e) {
    return fail(e);
  }
}

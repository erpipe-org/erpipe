import { isOdooError, OdooError } from "../errors.js";
import { DOMAIN_INPUT_HINT } from "../domain-input.js";
import { DEFAULT_MAX_SMART_FIELDS, selectSmartFields } from "../smart-fields.js";
import { FIELDS_GET_ATTRIBUTES } from "../transport/json2-map.js";
import type { OdooTransport } from "../transport/types.js";

const MODEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;

export const MAX_SEARCH_LIMIT = 100;
/** Agent search_records cap — smaller than aggregate/list_models. */
export const SEARCH_RECORDS_MAX_LIMIT = 50;
export const SEARCH_RECORDS_DEFAULT_LIMIT = 10;
export const ABS_MAX_LIMIT = 500;
/** Cap on bulk id reads when a tool must fan-out without a server-side limit. */
export const BULK_READ_ID_CAP = 500;
/** Default slice size for diagnostic list previews. */
export const DEFAULT_PREVIEW_SLICE = 200;
export const PREVIEW_SLICE_MED = 300;

/** Tool handlers return a loose JSON-serializable object with a success flag. */
export type ToolResult = { success: boolean } & Record<string, unknown>;

// Odoo-side schema drift (renames across versions, missing modules) surfaces as
// these upstream messages; the remediation is always the same schema lookups.
const SCHEMA_DRIFT_RE = /doesn'?t exist|Invalid field '.+' on/i;
const SCHEMA_DRIFT_HINT =
  "Check the exact model/field names for this Odoo version with list_models, get_model_fields, or model_facts before retrying.";

function synthesizedHint(message: string): string | undefined {
  return SCHEMA_DRIFT_RE.test(message) ? SCHEMA_DRIFT_HINT : undefined;
}

export function fail(error: unknown, tool?: string): ToolResult {
  if (isOdooError(error)) {
    const hint = error.hint ?? synthesizedHint(error.message);
    const base = tool
      ? { success: false as const, tool, error: error.message, code: error.code }
      : { success: false as const, error: error.message, code: error.code };
    const result = error.code === "VALIDATION_ERROR" ? { ...base, retryable: false } : base;
    return hint ? { ...result, hint } : result;
  }
  const message = error instanceof Error ? error.message : String(error);
  const hint = synthesizedHint(message);
  const base = tool
    ? { success: false as const, tool, error: message }
    : { success: false as const, error: message };
  return hint ? { ...base, hint } : base;
}

export async function fieldsGet(
  transport: OdooTransport,
  model: string,
): Promise<Record<string, unknown>> {
  const fields = await transport.executeKw(model, "fields_get", [], {
    attributes: [...FIELDS_GET_ATTRIBUTES],
  });
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) {
    throw new OdooError("TRANSPORT_ERROR", "fields_get returned unexpected shape");
  }
  if ("error" in (fields as object)) {
    throw new OdooError("TRANSPORT_ERROR", String((fields as { error: unknown }).error));
  }
  return fields as Record<string, unknown>;
}

export function validateModelName(model: string): void {
  if (!MODEL_NAME_RE.test(model)) {
    throw new OdooError("FIELD_INVALID", `Invalid model name: ${model}`);
  }
}

export function clampLimit(limit: number, maximum = MAX_SEARCH_LIMIT): number {
  if (!Number.isFinite(limit) || limit < 1) {
    throw new OdooError("LIMIT_EXCEEDED", "limit must be >= 1");
  }
  return Math.min(Math.floor(limit), maximum);
}

/**
 * Normalize domain input: array, JSON string, or { conditions: [{field,operator,value}] }.
 */
export function normalizeDomainInput(domain: unknown): unknown[] {
  if (domain == null || domain === "") return [];
  if (typeof domain === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(domain) as unknown;
    } catch {
      throw new OdooError("VALIDATION_ERROR", "Invalid JSON in domain.", DOMAIN_INPUT_HINT);
    }
    return normalizeDomainInput(parsed);
  }
  if (Array.isArray(domain)) return domain;
  if (typeof domain === "object" && domain !== null && "conditions" in domain) {
    const conditions = (domain as { conditions: unknown }).conditions;
    if (!Array.isArray(conditions)) {
      throw new OdooError("VALIDATION_ERROR", "conditions must be an array");
    }
    return conditions.map((c) => {
      if (typeof c !== "object" || c === null) {
        throw new OdooError("VALIDATION_ERROR", "invalid condition");
      }
      const o = c as Record<string, unknown>;
      return [o.field, o.operator, o.value];
    });
  }
  throw new OdooError("VALIDATION_ERROR", "domain must be a list or conditions object");
}

/** Smart-fields via field_ranking port when fields omitted. */
export function resolveReadFields(
  fieldsMeta: Record<string, unknown> | null,
  fields: string[] | null | undefined,
  maxSmart = DEFAULT_MAX_SMART_FIELDS,
): string[] | null {
  if (fields === undefined || fields === null) {
    if (!fieldsMeta) return ["id", "name", "display_name"];
    return selectSmartFields(fieldsMeta, maxSmart);
  }
  if (fields.length === 1 && fields[0] === "*") {
    return null; // all fields
  }
  return fields;
}

/**
 * Gated write tools: preview_write → validate_write → execute_approved_write.
 */

import {
  type ApprovalTokenStore,
  buildApprovalToken,
  MAX_WRITE_BATCH_SIZE,
  verifyWriteApproval,
  WRITE_APPROVAL_TTL_MS,
  WRITE_OPERATIONS,
  type WriteApproval,
} from "../approval/token.js";
import { OdooError } from "../errors.js";
import { FieldPolicy } from "../field-policy.js";
import { type ModelAllowlist, type ModelOp, modelOpDenied } from "../model-allowlist.js";
import { attachOdooWebUrls } from "../odoo-web-url.js";
import type { OdooTransport } from "../transport/types.js";
import {
  fail as failBase,
  fieldsGet,
  type ToolResult,
  validateMethodName,
  validateModelName,
} from "./helpers.js";
import { classifyMethodSafety } from "./method-safety.js";

export type { ToolResult };

export const MAX_CHATTER_BODY_LENGTH = 10_000;

const BLOCKED_CONTEXT_KEYS = new Set([
  "tracking_disable",
  "mail_notrack",
  "mail_create_nolog",
  "mail_create_nosubscribe",
  "mail_auto_subscribe_no_notify",
]);

export function sanitizeOdooContext(
  ctx: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) return {};
  return Object.fromEntries(
    Object.entries(ctx).filter(([k]) => !BLOCKED_CONTEXT_KEYS.has(k)),
  );
}

function escapeChatterHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fail(tool: string, error: unknown): ToolResult {
  return failBase(error, tool);
}

function writeOp(operation: string): ModelOp | null {
  if (operation === "create" || operation === "write" || operation === "unlink") return operation;
  return null;
}

export async function hashFieldsGet(fields: Record<string, unknown>): Promise<string> {
  const { sha256Hex } = await import("../approval/token.js");
  const { canonicalJson } = await import("../approval/canonical.js");
  return sha256Hex(canonicalJson(fields));
}

const DENIED_X2MANY_CODES = new Set<unknown>([0, 1, 2, 5, "create", "update", "delete", "clear"]);

function hasDeniedX2ManyCommand(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (const item of value) {
    if (Array.isArray(item) && item.length >= 1 && DENIED_X2MANY_CODES.has(item[0])) {
      return true;
    }
  }
  return false;
}

function metadataIssuesForValues(
  values: Record<string, unknown>,
  fieldsMetadata: Record<string, unknown>,
  label = "",
): { code: string; severity: string; message: string }[] {
  const issues: { code: string; severity: string; message: string }[] = [];
  const prefix = label ? `${label}: ` : "";
  for (const fieldName of Object.keys(values).sort()) {
    const meta = Object.hasOwn(fieldsMetadata, fieldName) ? fieldsMetadata[fieldName] : undefined;
    if (!meta || typeof meta !== "object") {
      issues.push({
        code: "unknown_field",
        severity: "error",
        message: `${prefix}${JSON.stringify(fieldName)} is not present in fields_get metadata.`,
      });
      continue;
    }
    const m = meta as Record<string, unknown>;
    if (m.readonly) {
      issues.push({
        code: "readonly_field",
        severity: "error",
        message: `${prefix}${JSON.stringify(fieldName)} is readonly in fields_get metadata.`,
      });
    }
    if (
      (m.type === "one2many" || m.type === "many2many") &&
      hasDeniedX2ManyCommand(values[fieldName])
    ) {
      const targetModel = typeof m.relation === "string" ? m.relation : "related model";
      issues.push({
        code: "nested_x2many_command_denied",
        severity: "error",
        message: `${prefix}${JSON.stringify(fieldName)} contains nested x2many create/write/unlink/clear commands (0/1/2/5). Mutate ${targetModel} via dedicated gated write calls instead.`,
      });
    }
  }
  return issues;
}

export async function previewWrite(opts: {
  model: string;
  operation: string;
  values?: Record<string, unknown> | null;
  values_list?: Record<string, unknown>[] | null;
  record_ids?: number[] | null;
  context?: Record<string, unknown> | null;
  instance: string;
  modelAllowlist?: ModelAllowlist;
}): Promise<ToolResult> {
  try {
    if (!opts.instance.trim()) throw new Error("instance is required for write approval");
    validateModelName(opts.model);
    const issues: { code: string; severity: string; message: string }[] = [];
    const operation = String(opts.operation ?? "")
      .trim()
      .toLowerCase();
    const op = writeOp(operation);
    if (op) {
      const denied = modelOpDenied(opts.modelAllowlist, opts.model, op);
      if (denied) return { ...denied, tool: "preview_write" };
    }
    if (!WRITE_OPERATIONS.has(operation)) {
      issues.push({
        code: "unsupported_write_operation",
        severity: "error",
        message: "operation must be one of create, write, or unlink.",
      });
    }
    const values = { ...(opts.values ?? {}) };
    const valuesList = opts.values_list ? opts.values_list.map((e) => ({ ...e })) : null;
    const rawRecordIds = [...(opts.record_ids ?? [])];
    const recordIds = rawRecordIds.map(Number);

    if (rawRecordIds.length > MAX_WRITE_BATCH_SIZE) {
      issues.push({
        code: "record_ids_too_large",
        severity: "error",
        message: `record_ids cap is ${MAX_WRITE_BATCH_SIZE}.`,
      });
    }
    if (recordIds.some((id) => !Number.isInteger(id) || id < 1)) {
      issues.push({
        code: "invalid_record_ids",
        severity: "error",
        message: "record_ids must contain only positive integers.",
      });
    }

    if (valuesList != null) {
      if (operation !== "create") {
        issues.push({
          code: "values_list_unsupported_operation",
          severity: "error",
          message: "values_list is only supported for create.",
        });
      }
      if (Object.keys(values).length) {
        issues.push({
          code: "values_and_values_list",
          severity: "error",
          message: "Pass either values or values_list, not both.",
        });
      }
      if (!valuesList.length) {
        issues.push({
          code: "empty_values_list",
          severity: "error",
          message: "values_list must contain at least one record.",
        });
      } else if (valuesList.length > MAX_WRITE_BATCH_SIZE) {
        issues.push({
          code: "values_list_too_large",
          severity: "error",
          message: `values_list cap is ${MAX_WRITE_BATCH_SIZE}.`,
        });
      }
    } else if (operation === "create" && !Object.keys(values).length) {
      issues.push({
        code: "missing_create_values",
        severity: "error",
        message: "create requires non-empty values.",
      });
    }
    if ((operation === "write" || operation === "unlink") && !recordIds.length) {
      issues.push({
        code: "missing_record_ids",
        severity: "error",
        message: `${operation} requires record_ids.`,
      });
    }
    if (operation === "write" && !Object.keys(values).length) {
      issues.push({
        code: "missing_write_values",
        severity: "error",
        message: "write requires non-empty values.",
      });
    }

    const checkNestedX2Many = (obj: Record<string, unknown>, prefix = "") => {
      for (const [k, v] of Object.entries(obj)) {
        if (hasDeniedX2ManyCommand(v)) {
          issues.push({
            code: "nested_x2many_command_denied",
            severity: "error",
            message: `${prefix}${JSON.stringify(k)} contains nested x2many create/write/unlink/clear commands (0/1/2/5). Mutate child records via dedicated gated write calls instead.`,
          });
        }
      }
    };
    if (valuesList) {
      for (const [i, entry] of valuesList.entries()) {
        checkNestedX2Many(entry, `values_list[${i}]: `);
      }
    } else {
      checkNestedX2Many(values);
    }

    const canonical = {
      model: opts.model,
      operation,
      record_ids: recordIds,
      values,
      context: sanitizeOdooContext(opts.context),
      instance: opts.instance.trim(),
      ...(valuesList != null ? { values_list: valuesList } : {}),
    };
    const token = await buildApprovalToken(canonical);

    return {
      success: !issues.some((i) => i.severity === "error"),
      tool: "preview_write",
      model: opts.model,
      operation,
      approval: { ...canonical, token },
      issues,
      warnings: [
        {
          code: "destructive_operation",
          message:
            "This preview does not execute. execute_approved_write requires matching token + confirm=true + writes_enabled.",
        },
      ],
    };
  } catch (e) {
    return fail("preview_write", e);
  }
}

export async function validateWrite(
  transport: OdooTransport,
  store: ApprovalTokenStore,
  opts: {
    model: string;
    operation: string;
    values?: Record<string, unknown> | null;
    values_list?: Record<string, unknown>[] | null;
    record_ids?: number[] | null;
    context?: Record<string, unknown> | null;
    instance: string;
    fieldPolicy?: FieldPolicy;
    fieldPolicyVersion?: number;
    use_live_metadata?: boolean;
    modelAllowlist?: ModelAllowlist;
  },
): Promise<ToolResult> {
  try {
    const preview = await previewWrite(opts);
    if (!preview.success) {
      return { ...preview, tool: "validate_write", approval_status: { stored: false } };
    }
    const approval = preview.approval as WriteApproval;
    const issues = [...((preview.issues as object[]) || [])] as {
      code: string;
      severity: string;
      message: string;
    }[];

    const policy = opts.fieldPolicy ?? new FieldPolicy();
    const instance = opts.instance;
    if (approval.values && Object.keys(approval.values).length) {
      const block = policy.checkWriteValues(
        instance,
        opts.model,
        approval.values as Record<string, unknown>,
      );
      if (block) {
        issues.push({
          code: "field_policy_denied",
          severity: "error",
          message: block,
        });
      }
    }
    if (approval.values_list) {
      for (const [i, entry] of approval.values_list.entries()) {
        const block = policy.checkWriteValues(instance, opts.model, entry);
        if (block) {
          issues.push({
            code: "field_policy_denied",
            severity: "error",
            message: `values_list[${i}]: ${block}`,
          });
        }
      }
    }

    let fieldsMetadata: Record<string, unknown> | null = null;
    let metadataSource = "none";
    if (opts.use_live_metadata !== false) {
      metadataSource = "server";
      fieldsMetadata = await fieldsGet(transport, opts.model);
      if (!Object.keys(fieldsMetadata).length) {
        return {
          success: false,
          tool: "validate_write",
          error: "live fields_get metadata was empty; refusing to approve writes",
          approval_status: { stored: false, source: metadataSource },
        };
      }
      if (approval.values_list) {
        for (const [i, entry] of approval.values_list.entries()) {
          issues.push(...metadataIssuesForValues(entry, fieldsMetadata, `values_list[${i}]`));
        }
      } else if (approval.values && Object.keys(approval.values).length) {
        issues.push(
          ...metadataIssuesForValues(approval.values as Record<string, unknown>, fieldsMetadata),
        );
      }
    }

    const success = !issues.some((i) => i.severity === "error");
    let stored = false;
    let validatedApproval = approval;
    if (success && fieldsMetadata) {
      const fieldsHash = await hashFieldsGet(fieldsMetadata);
      const expiresAt = Date.now() + WRITE_APPROVAL_TTL_MS;
      const full: WriteApproval = {
        ...approval,
        fields_get_hash: fieldsHash,
        field_policy_version: opts.fieldPolicyVersion ?? 1,
        expires_at: expiresAt,
      };
      await store.issue(approval.token, full, expiresAt);
      validatedApproval = full;
      stored = true;
    }

    return {
      success,
      tool: "validate_write",
      model: opts.model,
      operation: approval.operation,
      approval: validatedApproval,
      issues,
      approval_status: {
        stored,
        expires_in_seconds: WRITE_APPROVAL_TTL_MS / 1000,
        source: metadataSource,
        reason: stored ? undefined : "execute requires successful validation + live fields_get",
      },
      metadata_used: { fields_get: !!fieldsMetadata, source: metadataSource },
    };
  } catch (e) {
    return fail("validate_write", e);
  }
}

export async function executeApprovedWrite(
  transport: OdooTransport,
  store: ApprovalTokenStore,
  opts: {
    approval: WriteApproval | Record<string, unknown>;
    confirm?: boolean;
    writesEnabled?: boolean;
    fieldPolicy?: FieldPolicy;
    modelAllowlist?: ModelAllowlist;
  },
): Promise<ToolResult> {
  try {
    if (!opts.writesEnabled) {
      return {
        success: false,
        tool: "execute_approved_write",
        code: "WRITE_GATE_DENIED",
        error:
          "writes_enabled is false; set ODOO_MCP_ENABLE_WRITES=1 (or connection setting) to allow gated writes.",
      };
    }
    if (!opts.confirm) {
      return {
        success: false,
        tool: "execute_approved_write",
        code: "WRITE_GATE_DENIED",
        error: "confirm must be true",
      };
    }

    const { ok } = await verifyWriteApproval(opts.approval);
    if (!ok) {
      return {
        success: false,
        tool: "execute_approved_write",
        code: "WRITE_GATE_DENIED",
        error: "approval token does not match payload; re-run preview_write and validate_write",
      };
    }

    const token = String(opts.approval.token ?? "");
    const stored = await store.consume(token, Date.now());
    if (!stored) {
      return {
        success: false,
        tool: "execute_approved_write",
        code: "WRITE_GATE_DENIED",
        error: "approval token missing, already consumed, or expired; call validate_write first",
      };
    }

    // Re-check field policy at execute (defense in depth)
    const policy = opts.fieldPolicy ?? new FieldPolicy();
    const instance = stored.instance;
    const executeOp = writeOp(stored.operation);
    if (executeOp) {
      const denied = modelOpDenied(opts.modelAllowlist, stored.model, executeOp);
      if (denied) return { ...denied, tool: "execute_approved_write" };
    }
    if (stored.values && Object.keys(stored.values).length) {
      const block = policy.checkWriteValues(instance, stored.model, stored.values);
      if (block) {
        return {
          success: false,
          tool: "execute_approved_write",
          code: "WRITE_GATE_DENIED",
          error: block,
        };
      }
      for (const [k, v] of Object.entries(stored.values)) {
        if (hasDeniedX2ManyCommand(v)) {
          return {
            success: false,
            tool: "execute_approved_write",
            code: "WRITE_GATE_DENIED",
            error: `Field ${JSON.stringify(k)} contains nested x2many commands (0/1/2/5).`,
          };
        }
      }
    }
    if (stored.values_list) {
      for (const [i, entry] of stored.values_list.entries()) {
        const block = policy.checkWriteValues(instance, stored.model, entry);
        if (block) {
          return {
            success: false,
            tool: "execute_approved_write",
            code: "WRITE_GATE_DENIED",
            error: `values_list[${i}]: ${block}`,
          };
        }
        for (const [k, v] of Object.entries(entry)) {
          if (hasDeniedX2ManyCommand(v)) {
            return {
              success: false,
              tool: "execute_approved_write",
              code: "WRITE_GATE_DENIED",
              error: `values_list[${i}]: Field ${JSON.stringify(k)} contains nested x2many commands (0/1/2/5).`,
            };
          }
        }
      }
    }

    // One extra fields_get round trip, and only when validate stored a schema hash.
    if (stored.fields_get_hash) {
      const liveHash = await hashFieldsGet(await fieldsGet(transport, stored.model));
      if (liveHash !== stored.fields_get_hash) {
        return {
          success: false,
          tool: "execute_approved_write",
          code: "WRITE_GATE_DENIED",
          error: "fields_get schema changed since validate_write; re-run validate_write",
        };
      }
    }

    const op = stored.operation;
    const safeContext = stored.context ? sanitizeOdooContext(stored.context) : undefined;
    const contextKwarg =
      safeContext && Object.keys(safeContext).length > 0 ? { context: safeContext } : {};
    let result: unknown;
    if (op === "create") {
      if (stored.values_list?.length) {
        result = await transport.executeKw(
          stored.model,
          "create",
          [stored.values_list],
          contextKwarg,
        );
      } else {
        result = await transport.executeKw(stored.model, "create", [stored.values], contextKwarg);
      }
    } else if (op === "write") {
      result = await transport.executeKw(
        stored.model,
        "write",
        [stored.record_ids, stored.values],
        contextKwarg,
      );
    } else if (op === "unlink") {
      result = await transport.executeKw(
        stored.model,
        "unlink",
        [stored.record_ids],
        contextKwarg,
      );
    } else {
      return {
        success: false,
        tool: "execute_approved_write",
        error: `unsupported operation ${op}`,
      };
    }

    const payload: ToolResult = {
      success: true,
      tool: "execute_approved_write",
      operation: op,
      model: stored.model,
      result,
      outcome: "executed",
    };
    await attachOdooWebUrls(transport, payload, op, stored.model, stored.record_ids, result);
    return payload;
  } catch (e) {
    // Ambiguous network failures should be treated as unknown by caller;
    // here we surface as error (no auto-retry).
    return fail("execute_approved_write", e);
  }
}

/** chatter_post: writes_enabled only, no approval token (founder DECISIONS). */
export async function chatterPost(
  transport: OdooTransport,
  opts: {
    model: string;
    record_id: number;
    body: string;
    writesEnabled?: boolean;
    modelAllowlist?: ModelAllowlist;
  },
): Promise<ToolResult> {
  try {
    if (!opts.writesEnabled) {
      return {
        success: false,
        tool: "chatter_post",
        code: "WRITE_GATE_DENIED",
        error: "writes_enabled is false",
      };
    }
    validateModelName(opts.model);
    const denied = modelOpDenied(opts.modelAllowlist, opts.model, "write");
    if (denied) return { ...denied, tool: "chatter_post" };
    if (!Number.isInteger(opts.record_id) || opts.record_id < 1) {
      throw new OdooError("VALIDATION_ERROR", "record_id must be > 0");
    }
    if (typeof opts.body !== "string" || !opts.body.trim()) {
      throw new OdooError("VALIDATION_ERROR", "body must be a non-empty string");
    }
    if (opts.body.length > MAX_CHATTER_BODY_LENGTH) {
      throw new OdooError(
        "VALIDATION_ERROR",
        `body exceeds maximum length of ${MAX_CHATTER_BODY_LENGTH} characters`,
      );
    }
    const safeBody = escapeChatterHtml(opts.body);
    const result = await transport.executeKw(opts.model, "message_post", [[opts.record_id]], {
      body: safeBody,
      message_type: "comment",
      subtype_xmlid: "mail.mt_note",
    });
    return { success: true, tool: "chatter_post", result };
  } catch (e) {
    return fail("chatter_post", e);
  }
}

export async function executeMethod(
  transport: OdooTransport,
  opts: {
    model: string;
    method: string;
    args?: unknown[];
    kwargs?: Record<string, unknown>;
    writesEnabled?: boolean;
    allowUnknownMethods?: boolean;
    allowedMethods?: string[]; // "model.method" entries
    modelAllowlist?: ModelAllowlist;
    fieldPolicy?: FieldPolicy;
    instance?: string;
  },
): Promise<ToolResult> {
  try {
    validateModelName(opts.model);
    validateMethodName(opts.method);
    const denied = modelOpDenied(opts.modelAllowlist, opts.model, "method");
    if (denied) return { ...denied, tool: "execute_method" };
    const method = opts.method;
    if (
      opts.model === "erpipe.mcp" &&
      method === "render_report" &&
      opts.fieldPolicy?.restrictsReads(opts.instance ?? "default")
    ) {
      return {
        success: false,
        tool: "execute_method",
        code: "FIELD_POLICY_DENIED",
        error: "PDF reports are disabled while this instance has field restrictions.",
      };
    }
    const ormRead = new Set(["search", "search_read", "search_count", "read", "name_search", "fields_get"]);
    if (ormRead.has(method)) {
      const next_tool =
        method === "read"
          ? "read_record"
          : method === "fields_get"
            ? "model_facts"
            : method === "search_count"
              ? "diagnose_access"
              : "search_records";
      return {
        success: false,
        tool: "execute_method",
        code: "WRITE_GATE_DENIED",
        error:
          method === "search_count"
            ? "Do not call search_count via execute_method. Use diagnose_access and read visible_count. search_records.count is the page size (max 50), not the total."
            : `Do not call ${method} via execute_method. Use ${next_tool}.`,
        next_tool,
        next_steps:
          next_tool === "diagnose_access"
            ? [
                "diagnose_access({ instance, model, domain? }) and read visible_count",
                "search_records lists a page (count ≤ 50); it is not a total",
                "aggregate_records needs group_by from model_facts (stored fields only)",
              ]
            : next_tool === "search_records"
              ? [
                  "search_records({ instance, model, query }) to list rows",
                  "For a total, diagnose_access.visible_count — not search_records.count",
                  "aggregate_records needs group_by from model_facts (stored fields only)",
                ]
              : next_tool === "read_record"
                ? ["read_record({ instance, model, record_id })"]
                : ["model_facts({ models: [model], intent: 'search' | 'write' })"],
      };
    }
    const destructive = new Set(["create", "write", "unlink"]);
    if (destructive.has(method)) {
      const operation = method === "unlink" ? "unlink" : method === "write" ? "write" : "create";
      return {
        success: false,
        tool: "execute_method",
        code: "WRITE_GATE_DENIED",
        error:
          "create/write/unlink cannot run via execute_method. Use the gated write path once — do not retry execute_method.",
        next_tool: "preview_write",
        next_steps: [
          "1. preview_write({ instance, model, operation, values|values_list, record_ids? })",
          "2. validate_write({ same args as preview })",
          "3. execute_approved_write({ approval: <token from validate_write>, confirm: true })",
          "If denied with writes_enabled=false: enable Writes on the instance in the dashboard first.",
        ],
        example: {
          preview_write: {
            instance: "<instance-key>",
            model: opts.model,
            operation,
            values: operation === "create" ? { name: "Example" } : { name: "Updated" },
            ...(operation === "write" || operation === "unlink" ? { record_ids: [1] } : {}),
          },
        },
      };
    }
    const key = `${opts.model}.${method}`;
    const allowed = opts.allowedMethods ?? [];
    if (!opts.allowUnknownMethods && !allowed.includes(key)) {
      const modelAllowed = allowed.filter((m) => m.startsWith(`${opts.model}.`));
      return {
        success: false,
        tool: "execute_method",
        code: "WRITE_GATE_DENIED",
        error: `method ${key} not in allowlist`,
        allowed_methods: modelAllowed,
        hint: `Allowlist is dashboard-managed (Connections → governance). Methods currently allowed for ${opts.model}: ${modelAllowed.join(", ") || "(none)"}. Ask the workspace owner to add "${method}" if needed.`,
      };
    }
    const safety = classifyMethodSafety(method);
    const explicitlyReadOnly = safety.safety === "read_only" && safety.confidence === "high";
    const opDenied = modelOpDenied(
      opts.modelAllowlist,
      opts.model,
      explicitlyReadOnly ? "read" : "write",
    );
    if (opDenied) return { ...opDenied, tool: "execute_method" };
    if (!explicitlyReadOnly && !opts.writesEnabled) {
      return {
        success: false,
        tool: "execute_method",
        code: "WRITE_GATE_DENIED",
        error: "writes_enabled required for methods not explicitly classified read-only",
      };
    }
    const safeKwargs: Record<string, unknown> = { ...(opts.kwargs ?? {}) };
    if (safeKwargs.context && typeof safeKwargs.context === "object") {
      safeKwargs.context = sanitizeOdooContext(safeKwargs.context as Record<string, unknown>);
    }
    const result = await transport.executeKw(
      opts.model,
      method,
      opts.args ?? [],
      safeKwargs,
    );
    const idCount = countExecuteMethodIds(opts.args);
    const report: ToolResult = { success: true, tool: "execute_method", result };
    if (idCount === 1) {
      report.hint = SINGLE_ID_METHOD_HINT;
      report.ids_in_args = 1;
    }
    return report;
  } catch (e) {
    return fail("execute_method", e);
  }
}

export const PHASE3_TOOLS = [
  "preview_write",
  "validate_write",
  "execute_approved_write",
  "chatter_post",
  "execute_method",
] as const;

/** Count ids in execute_method args[0] (Odoo convention: [[id, ...]] or [id]). */
export function countExecuteMethodIds(args: unknown[] | undefined): number | null {
  if (!Array.isArray(args) || args.length === 0) return null;
  const first = args[0];
  if (Array.isArray(first)) {
    if (first.length === 0) return 0;
    const numeric = first.every(
      (x) => typeof x === "number" || (typeof x === "string" && /^\d+$/.test(x)),
    );
    return numeric ? first.length : null;
  }
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    return 1;
  }
  return null;
}

const SINGLE_ID_METHOD_HINT =
  "Pass all target ids in one call: args=[[id1, id2, ...]]. Do not loop execute_method once per id.";
